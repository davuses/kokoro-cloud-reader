import test from "node:test";
import assert from "node:assert/strict";
import { AudioChunkCache, computeCacheKey, createMemoryStore } from "../src/shared/cache.js";

test("computeCacheKey is deterministic and sensitive to provider/voice/text/speed", async () => {
  const base = {
    provider: "kokoro-fastapi",
    baseUrl: "https://kokoro.example.com/",
    model: "kokoro",
    voice: "af_heart",
    apiSpeed: 1.0,
    format: "mp3",
    wantTimestamps: true,
    text: "Hello world.",
  };
  const k1 = await computeCacheKey(base);
  const k2 = await computeCacheKey({ ...base, baseUrl: "https://kokoro.example.com" });
  const k3 = await computeCacheKey({ ...base, voice: "af_bella" });
  const k4 = await computeCacheKey({ ...base, apiSpeed: 1.25 });

  assert.equal(k1, k2, "Trailing slash must normalize identically");
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
  assert.equal(k1.length, 64);
});

test("AudioChunkCache stores, retrieves, evicts LRU over maxBytes, and expires TTL", async () => {
  let clock = 1000;
  const cache = new AudioChunkCache({
    store: createMemoryStore(),
    maxBytes: 100,
    ttlMs: 5000,
    now: () => clock,
  });

  await cache.set("a", { audioBytes: new Uint8Array(40).buffer, mimeType: "audio/mpeg", timestamps: [{ word: "a", start: 0, end: 0.2 }] });
  clock += 100;
  await cache.set("b", { audioBytes: new Uint8Array(40).buffer, mimeType: "audio/mpeg", timestamps: null });
  clock += 100;
  // Touch "a" so "b" becomes least-recently-used
  const hitA = await cache.get("a");
  assert.ok(hitA);
  assert.equal(hitA.audioBytes.byteLength, 40);
  assert.equal(hitA.timestamps[0].word, "a");

  clock += 100;
  // Adding 40 bytes pushes total to 120 > 100 -> must evict "b", keeping "a" and "c"
  await cache.set("c", { audioBytes: new Uint8Array(40).buffer, mimeType: "audio/mpeg" });
  assert.equal(await cache.get("b"), null);
  assert.ok(await cache.get("a"));
  assert.ok(await cache.get("c"));

  const st = await cache.stats();
  assert.equal(st.count, 2);
  assert.equal(st.totalBytes, 80);

  // Advance past TTL -> entries expire
  clock += 6000;
  assert.equal(await cache.get("a"), null);
});
