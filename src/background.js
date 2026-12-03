// Stateless Firefox MV3 Event Page:
//  - Holds API keys exclusively in browser.storage.local (never exposed to webpage content scripts)
//  - Proxies CORS-free remote TTS fetches to GCP Kokoro-FastAPI, OpenAI, and ElevenLabs
//  - Manages IndexedDB SHA-256 audio chunk cache
//  - Launches Distraction-Free Reader Tabs and relays popup commands safely
import { ext, MSG, ERR_CODE, TtsError } from "./shared/protocol.js";
import { getSettings, getActiveProfile } from "./shared/settings.js";
import { AudioChunkCache } from "./shared/cache.js";
import {
  cacheKeyForRequest,
  synthesizeWithProvider,
  fetchProviderVoices,
  testProviderConnection,
} from "./providers/index.js";
import { arrayBufferToBase64 } from "./providers/timestamps.js";

// Chrome MV3 JSON-serializes runtime.sendMessage responses (turning ArrayBuffer into {}),
// whereas Firefox uses structured clone. Send base64 on Chrome and zero-copy ArrayBuffer on Firefox.
const NEEDS_BASE64_IPC = typeof globalThis.browser === "undefined";

function packAudioPayload(audioBytes) {
  if (NEEDS_BASE64_IPC) {
    return { audioBase64: arrayBufferToBase64(audioBytes) };
  }
  return { audioBytes: audioBytes.slice(0) };
}

const cache = new AudioChunkCache();
const inFlight = new Map(); // cacheKey -> Promise<providerResult> (single-flight dedup)
const READER_PREFIX = "kcr_reader_doc_";
const MAX_READER_DOCS = 8;

function isExtensionPage(sender) {
  try {
    const extRoot = ext.runtime.getURL("");
    return Boolean(sender?.url && sender.url.startsWith(extRoot));
  } catch {
    return false;
  }
}

function serializeError(err, profileId = "") {
  if (err instanceof TtsError) return err.toJSON();
  return {
    message: err?.message || "Unexpected TTS error",
    code: ERR_CODE.NETWORK,
    status: 0,
    retryable: false,
    profileId,
  };
}

async function handleSynthesize(msg, sender) {
  const settings = await getSettings();
  const profile =
    (msg.profileId && settings.profiles.find((p) => p.id === msg.profileId)) ||
    getActiveProfile(settings);
  const text = String(msg.text || "").trim();
  if (!text) {
    return { ok: false, error: serializeError(new TtsError("Empty text chunk", { code: ERR_CODE.CONFIG }), profile?.id) };
  }

  const tabId = sender?.tab?.id ?? -1;
  const speed = Number(msg.speed ?? settings.speed ?? 1.0);
  const wantTimestamps = Boolean(msg.wantTimestamps ?? settings.wordHighlight);
  const t0 = Date.now();

  try {
    const key = await cacheKeyForRequest(profile, { text, speed, wantTimestamps });
    if (settings.cacheEnabled && !msg.bypassCache) {
      const hit = await cache.get(key);
      if (hit && hit.audioBytes?.byteLength > 0) {
        return {
          ok: true,
          ...packAudioPayload(hit.audioBytes),
          mimeType: hit.mimeType,
          timestamps: hit.timestamps,
          fromCache: true,
          profileId: profile.id,
          profileName: profile.name,
          provider: profile.provider,
          elapsedMs: Date.now() - t0,
        };
      }
    }

    const profileTimeoutMs = Number(profile.timeoutMs) || 35000;
    const hardDeadlineMs = Math.max(profileTimeoutMs + 10000, 30000);
    const existing = !msg.bypassInFlight ? inFlight.get(key) : null;
    const isFresh = existing && !existing.ac?.signal?.aborted && Date.now() - existing.startedAt < hardDeadlineMs;
    let entry = isFresh ? existing : null;
    if (!entry) {
      const ac = new AbortController();
      let deadlineTimer;
      const promise = Promise.race([
        synthesizeWithProvider(profile, { text, speed, wantTimestamps, signal: ac.signal }),
        new Promise((_, reject) => {
          deadlineTimer = setTimeout(() => {
            ac.abort();
            reject(
              new TtsError(`Request timed out after ${Math.round(hardDeadlineMs / 1000)}s`, {
                code: ERR_CODE.TIMEOUT,
                retryable: false,
                profileId: profile.id,
              }),
            );
          }, hardDeadlineMs);
        }),
      ])
        .then((res) => {
          if (settings.cacheEnabled && res.audioBytes?.byteLength > 0) {
            cache.set(key, {
              audioBytes: res.audioBytes,
              mimeType: res.mimeType,
              timestamps: res.timestamps,
            });
          }
          return res;
        })
        .finally(() => {
          clearTimeout(deadlineTimer);
          if (inFlight.get(key) === entry) inFlight.delete(key);
        });
      entry = { promise, startedAt: Date.now(), ac, tabId };
      inFlight.set(key, entry);
    }
    const res = await entry.promise;
    return {
      ok: true,
      ...packAudioPayload(res.audioBytes),
      mimeType: res.mimeType,
      timestamps: res.timestamps,
      fromCache: false,
      profileId: profile.id,
      profileName: profile.name,
      provider: profile.provider,
      elapsedMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      ok: false,
      error: serializeError(err, profile?.id),
      profileId: profile?.id || "",
      profileName: profile?.name || "",
    };
  }
}

async function resolveProfileForExtensionPage(msg, sender) {
  if (msg.profile && isExtensionPage(sender)) {
    return msg.profile;
  }
  const settings = await getSettings();
  return (msg.profileId && settings.profiles.find((p) => p.id === msg.profileId)) || getActiveProfile(settings);
}

async function handleOpenReaderTab(article) {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const key = `${READER_PREFIX}${id}`;
  await ext.storage.local.set({ [key]: article });

  // Prune older stored reader snapshots so local storage stays tidy
  try {
    const all = await ext.storage.local.get(null);
    const entries = Object.entries(all)
      .filter(([k]) => k.startsWith(READER_PREFIX))
      .sort((a, b) => (b[1]?.extractedAt || 0) - (a[1]?.extractedAt || 0));
    if (entries.length > MAX_READER_DOCS) {
      const toRemove = entries.slice(MAX_READER_DOCS).map(([k]) => k);
      await ext.storage.local.remove(toRemove);
    }
  } catch {}

  const url = ext.runtime.getURL(`reader/reader.html?id=${encodeURIComponent(id)}`);
  const tab = await ext.tabs.create({ url });
  return { ok: true, id, tabId: tab?.id ?? null };
}

async function handleGetReaderDoc(id) {
  if (!id) return { ok: false, error: "Missing reader document id" };
  const key = `${READER_PREFIX}${id}`;
  const stored = await ext.storage.local.get(key);
  const doc = stored?.[key] || null;
  if (!doc) return { ok: false, error: "Article snapshot expired or not found" };
  return { ok: true, doc };
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object" || typeof msg.type !== "string") return false;

  const dispatch = async () => {
    switch (msg.type) {
      case MSG.SYNTHESIZE:
        return handleSynthesize(msg, sender);

      case MSG.CANCEL_SYNTH: {
        const tabId = sender?.tab?.id ?? -1;
        let cancelled = 0;
        for (const [k, entry] of inFlight.entries()) {
          if (entry.tabId === tabId) {
            try {
              entry.ac?.abort();
            } catch {}
            inFlight.delete(k);
            cancelled++;
          }
        }
        return { ok: true, cancelled };
      }

      case MSG.FETCH_VOICES:
        try {
          const profile = await resolveProfileForExtensionPage(msg, sender);
          const res = await fetchProviderVoices(profile);
          return { ok: true, ...res };
        } catch (err) {
          return { ok: false, error: serializeError(err) };
        }

      case MSG.TEST_CONNECTION:
        try {
          const profile = await resolveProfileForExtensionPage(msg, sender);
          return await testProviderConnection(profile);
        } catch (err) {
          return { ok: false, error: serializeError(err) };
        }

      case MSG.OPEN_READER_TAB:
        return handleOpenReaderTab(msg.article).catch((err) => ({ ok: false, error: err?.message || "Failed to open Reader Tab" }));

      case MSG.GET_READER_DOC:
        return handleGetReaderDoc(msg.id);

      case MSG.CACHE_INFO:
        return { ok: true, ...(await cache.stats()) };

      case MSG.CACHE_CLEAR:
        await cache.clear();
        return { ok: true };

      default:
        return undefined;
    }
  };

  dispatch()
    .then((result) => {
      if (result !== undefined) sendResponse(result);
    })
    .catch((err) => {
      sendResponse({ ok: false, error: serializeError(err) });
    });
  return true;
});

// ---- Desktop Context Menu & Keyboard Commands (safely no-op on Firefox for Android) ----
function setupContextMenus() {
  if (!ext.contextMenus?.create) return;
  const createAll = () => {
    const items = [
      { id: "kcr-read-selection", title: "Read selection with Kokoro", contexts: ["selection"] },
      { id: "kcr-read-page", title: "Read article with Kokoro", contexts: ["page"] },
      { id: "kcr-open-reader", title: "Open in Kokoro Reader Tab", contexts: ["page", "selection"] },
    ];
    for (const item of items) {
      try {
        ext.contextMenus.create(item);
      } catch {}
    }
  };
  try {
    ext.contextMenus.removeAll(() => createAll());
  } catch {
    createAll();
  }
}

ext.runtime?.onInstalled?.addListener?.(() => setupContextMenus());
ext.runtime?.onStartup?.addListener?.(() => setupContextMenus());

ext.contextMenus?.onClicked?.addListener?.((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === "kcr-read-selection") {
    ext.tabs.sendMessage(tab.id, { type: MSG.START_SELECTION }).catch(() => {});
  } else if (info.menuItemId === "kcr-read-page") {
    ext.tabs.sendMessage(tab.id, { type: MSG.START_READING }).catch(() => {});
  } else if (info.menuItemId === "kcr-open-reader") {
    ext.tabs.sendMessage(tab.id, { type: MSG.EXTRACT_FOR_READER }).catch(() => {});
  }
});

ext.commands?.onCommand?.addListener?.(async (command) => {
  try {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    if (command === "read-page") {
      await ext.tabs.sendMessage(tab.id, { type: MSG.TOGGLE_OR_START }).catch(() => {});
    } else if (command === "open-reader") {
      await ext.tabs.sendMessage(tab.id, { type: MSG.EXTRACT_FOR_READER }).catch(() => {});
    }
  } catch {}
});
