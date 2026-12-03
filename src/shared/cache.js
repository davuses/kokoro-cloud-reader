// Deterministic SHA-256 keyed TTS chunk cache with IndexedDB persistence (and memory backend for Node tests).
// Prevents double-billing on rewind, Reader Tab handoff, or re-reading recent articles.

const DB_NAME = "kokoro_cloud_reader_cache_v1";
const STORE_NAME = "chunks";
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** Deterministic SHA-256 hex digest for cache keys. */
export async function computeCacheKey({
  provider,
  baseUrl,
  model,
  voice,
  apiSpeed,
  format,
  wantTimestamps,
  text,
}) {
  const canonical = JSON.stringify([
    provider || "",
    String(baseUrl || "").replace(/\/+$/, ""),
    model || "",
    voice || "",
    Number(apiSpeed || 1).toFixed(2),
    format || "mp3",
    Boolean(wantTimestamps),
    text || "",
  ]);
  const data = new TextEncoder().encode(canonical);
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** In-memory storage driver (used in unit tests or if IndexedDB is unavailable). */
export function createMemoryStore() {
  const map = new Map();
  return {
    async get(key) {
      return map.get(key) || null;
    },
    async put(entry) {
      map.set(entry.key, entry);
    },
    async delete(key) {
      map.delete(key);
    },
    async clear() {
      map.clear();
    },
    async getAllMeta() {
      return [...map.values()].map(({ key, byteLength, lastUsedAt, createdAt }) => ({
        key,
        byteLength,
        lastUsedAt,
        createdAt,
      }));
    },
  };
}

/** IndexedDB driver for Firefox background / extension contexts. */
export function createIndexedDbStore() {
  let dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("lastUsedAt", "lastUsedAt", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = null;
        };
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error);
      };
      req.onblocked = () => {
        dbPromise = null;
        reject(new Error("IndexedDB open blocked"));
      };
    });
    return dbPromise;
  }

  function tx(mode, fn, timeoutMs = 2500) {
    return Promise.race([
      openDb().then(
        (db) =>
          new Promise((resolve, reject) => {
            try {
              const transaction = db.transaction(STORE_NAME, mode);
              const store = transaction.objectStore(STORE_NAME);
              const req = fn(store);
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
              transaction.onabort = () => reject(transaction.error || new Error("IDB transaction aborted"));
            } catch (err) {
              dbPromise = null;
              reject(err);
            }
          }),
      ),
      new Promise((_, reject) => setTimeout(() => reject(new Error("IDB timeout")), timeoutMs)),
    ]);
  }

  return {
    get: (key) => tx("readonly", (s) => s.get(key)),
    put: (entry) => tx("readwrite", (s) => s.put(entry)),
    delete: (key) => tx("readwrite", (s) => s.delete(key)),
    clear: () => tx("readwrite", (s) => s.clear()),
    async getAllMeta() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const out = [];
        const transaction = db.transaction(STORE_NAME, "readonly");
        const req = transaction.objectStore(STORE_NAME).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return resolve(out);
          const v = cur.value;
          out.push({
            key: v.key,
            byteLength: v.byteLength || 0,
            lastUsedAt: v.lastUsedAt || 0,
            createdAt: v.createdAt || 0,
          });
          cur.continue();
        };
        req.onerror = () => reject(req.error);
      });
    },
  };
}

export class AudioChunkCache {
  constructor({ store = null, maxBytes = DEFAULT_MAX_BYTES, ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
    this.store = store || (typeof indexedDB !== "undefined" ? createIndexedDbStore() : createMemoryStore());
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  async get(key) {
    try {
      const entry = await this.store.get(key);
      if (!entry) return null;
      const now = this.now();
      if (this.ttlMs > 0 && now - (entry.createdAt || 0) > this.ttlMs) {
        await this.store.delete(key).catch(() => {});
        return null;
      }
      // Touch LRU timestamp asynchronously
      const touched = { ...entry, lastUsedAt: now };
      this.store.put(touched).catch(() => {});
      return {
        audioBytes: entry.audioBytes,
        mimeType: entry.mimeType,
        timestamps: entry.timestamps || null,
      };
    } catch {
      return null;
    }
  }

  async set(key, { audioBytes, mimeType, timestamps = null }) {
    try {
      const buf = audioBytes instanceof ArrayBuffer ? audioBytes : audioBytes.buffer.slice(audioBytes.byteOffset, audioBytes.byteOffset + audioBytes.byteLength);
      const byteLength = buf.byteLength;
      if (byteLength <= 0 || byteLength > this.maxBytes) return;
      const now = this.now();
      await this.store.put({
        key,
        audioBytes: buf,
        mimeType,
        timestamps,
        byteLength,
        createdAt: now,
        lastUsedAt: now,
      });
      await this.evictIfNeeded();
    } catch {
      // Cache failures must never break audio playback
    }
  }

  async evictIfNeeded() {
    const metas = await this.store.getAllMeta();
    const now = this.now();
    let total = 0;
    const alive = [];
    for (const m of metas) {
      if (this.ttlMs > 0 && now - (m.createdAt || 0) > this.ttlMs) {
        await this.store.delete(m.key);
      } else {
        total += m.byteLength;
        alive.push(m);
      }
    }
    if (total <= this.maxBytes) return;
    // Evict least-recently-used first
    alive.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    for (const m of alive) {
      if (total <= this.maxBytes) break;
      await this.store.delete(m.key);
      total -= m.byteLength;
    }
  }

  async stats() {
    try {
      const metas = await this.store.getAllMeta();
      const totalBytes = metas.reduce((n, m) => n + (m.byteLength || 0), 0);
      return { count: metas.length, totalBytes, maxBytes: this.maxBytes };
    } catch {
      return { count: 0, totalBytes: 0, maxBytes: this.maxBytes };
    }
  }

  async clear() {
    await this.store.clear();
  }
}
