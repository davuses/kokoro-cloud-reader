import test from "node:test";
import assert from "node:assert/strict";
import { startMockTtsServer } from "./mock-tts-server.mjs";
import { createPresetProfile, PROVIDER_TYPES } from "../src/shared/settings.js";
import { ERR_CODE } from "../src/shared/protocol.js";
import {
  cacheKeyForRequest,
  synthesizeWithProvider,
  fetchProviderVoices,
  testProviderConnection,
} from "../src/providers/index.js";
import { resetCaptionedFallbackCache } from "../src/providers/openai-compat.js";

let mock;

test.before(async () => {
  mock = await startMockTtsServer({ port: 0 });
});

test.after(async () => {
  await mock.close();
});

test.beforeEach(() => {
  mock.reset();
  resetCaptionedFallbackCache();
});

test("GCP Kokoro-FastAPI: captioned speech returns playable WAV + word timestamps + voice blend", async () => {
  mock.state.requireBearer = "gcp-secret";
  const profile = createPresetProfile(PROVIDER_TYPES.KOKORO_FASTAPI, {
    baseUrl: mock.baseUrl,
    apiKey: "gcp-secret",
    voice: "af_heart",
    blendVoice: "af_bella",
    blendRatio: 0.4,
    useTimestamps: true,
    useApiSpeed: true,
  });

  const res = await synthesizeWithProvider(profile, {
    text: "Cloud Kokoro reads smoothly.",
    speed: 1.25,
    wantTimestamps: true,
    retryDelayMs: 20,
  });

  assert.equal(res.endpointUsed, "/dev/captioned_speech");
  assert.equal(res.mimeType, "audio/wav");
  assert.ok(res.audioBytes.byteLength > 1000);
  assert.equal(res.timestamps.length, 4);
  assert.equal(res.timestamps[0].word, "Cloud");

  const req = mock.state.requests[0];
  assert.equal(req.headers.authorization, "Bearer gcp-secret");
  assert.equal(req.body.voice, "af_heart(60)+af_bella(40)");
  assert.equal(req.body.speed, 1.25);

  const voicesRes = await fetchProviderVoices(profile);
  assert.equal(voicesRes.live, true);
  assert.ok(voicesRes.voices.some((v) => v.id === "af_heart"));

  const conn = await testProviderConnection(profile);
  assert.equal(conn.ok, true);
});

test("GCP Kokoro-FastAPI: falls back cleanly from 404 /dev/captioned_speech to /v1/audio/speech", async () => {
  mock.state.disableCaptioned = true;
  const profile = createPresetProfile(PROVIDER_TYPES.KOKORO_FASTAPI, {
    baseUrl: mock.baseUrl,
    useTimestamps: true,
  });

  const res1 = await synthesizeWithProvider(profile, { text: "First sentence.", wantTimestamps: true });
  assert.equal(res1.endpointUsed, "/v1/audio/speech");
  assert.equal(res1.timestamps, null);
  assert.equal(mock.state.requests.length, 2); // 404 + fallback

  // Second request remembers 404 and hits /v1/audio/speech directly (1 HTTP call)
  const res2 = await synthesizeWithProvider(profile, { text: "Second sentence.", wantTimestamps: true });
  assert.equal(res2.endpointUsed, "/v1/audio/speech");
  assert.equal(mock.state.requests.length, 3);
});

test("GCP Kokoro-FastAPI: retries transient Cloud Run 503 cold-start once and succeeds", async () => {
  mock.state.failNextCount = 1;
  mock.state.failNextStatus = 503;
  const profile = createPresetProfile(PROVIDER_TYPES.KOKORO_FASTAPI, {
    baseUrl: mock.baseUrl,
    useTimestamps: true,
  });

  const res = await synthesizeWithProvider(profile, {
    text: "Waking container.",
    wantTimestamps: true,
    retryDelayMs: 25,
  });
  assert.ok(res.audioBytes.byteLength > 1000);
  assert.equal(mock.state.requests.length, 2);
});

test("OpenAI TTS: fails fast on 401/429 without retrying and uses client-side speed by default", async () => {
  mock.state.requireBearer = "sk-valid";
  const badProfile = createPresetProfile(PROVIDER_TYPES.OPENAI, {
    baseUrl: mock.baseUrl,
    apiKey: "sk-wrong",
  });
  await assert.rejects(
    () => synthesizeWithProvider(badProfile, { text: "Hello", retryDelayMs: 10 }),
    (err) => err.code === ERR_CODE.AUTH && err.status === 401,
  );
  assert.equal(mock.state.requests.length, 1, "Must NOT retry 401");

  mock.reset();
  mock.state.forceStatus = 429;
  const goodProfile = createPresetProfile(PROVIDER_TYPES.OPENAI, {
    baseUrl: mock.baseUrl,
    apiKey: "sk-valid",
  });
  await assert.rejects(
    () => synthesizeWithProvider(goodProfile, { text: "Hello", retryDelayMs: 10 }),
    (err) => err.code === ERR_CODE.RATE_LIMIT && err.status === 429,
  );
  assert.equal(mock.state.requests.length, 1, "Must NOT retry 429");

  // Hybrid speed check: useApiSpeed=false keeps API speed at 1.0 and identical cache keys across playbackRate changes
  mock.reset();
  mock.state.requireBearer = "sk-valid";
  const res = await synthesizeWithProvider(goodProfile, { text: "Fast reading.", speed: 1.75, wantTimestamps: true });
  assert.equal(res.timestamps, null);
  assert.equal(mock.state.requests[0].body.speed, 1.0);
  const k1 = await cacheKeyForRequest(goodProfile, { text: "Fast reading.", speed: 1.0, wantTimestamps: true });
  const k2 = await cacheKeyForRequest(goodProfile, { text: "Fast reading.", speed: 1.75, wantTimestamps: true });
  assert.equal(k1, k2);
});

test("ElevenLabs: /with-timestamps returns playable audio + normalized word timings, and plain mode skips timestamps", async () => {
  mock.state.requireXiApiKey = "xi-secret";
  const profile = createPresetProfile(PROVIDER_TYPES.ELEVENLABS, {
    baseUrl: mock.baseUrl,
    apiKey: "xi-secret",
    voice: "21m00Tcm4TlvDq8ikWAM",
  });

  const tsRes = await synthesizeWithProvider(profile, {
    text: "ElevenLabs speaks clearly.",
    wantTimestamps: true,
  });
  assert.equal(tsRes.mimeType, "audio/wav");
  assert.ok(tsRes.audioBytes.byteLength > 1000);
  assert.equal(tsRes.timestamps.length, 3);
  assert.equal(tsRes.timestamps[0].word, "ElevenLabs");
  assert.equal(mock.state.requests[0].headers["xi-api-key"], "xi-secret");

  const plainRes = await synthesizeWithProvider(profile, {
    text: "ElevenLabs binary mode.",
    wantTimestamps: false,
  });
  assert.equal(plainRes.timestamps, null);
  assert.ok(plainRes.audioBytes.byteLength > 1000);

  const conn = await testProviderConnection(profile);
  assert.equal(conn.ok, true);
  assert.equal(conn.voiceCount, 3);
});

test("Timeout produces ERR_TIMEOUT cleanly", async () => {
  mock.state.delayMs = 350;
  const profile = createPresetProfile(PROVIDER_TYPES.KOKORO_FASTAPI, {
    baseUrl: mock.baseUrl,
    timeoutMs: 80,
  });
  await assert.rejects(
    () => synthesizeWithProvider(profile, { text: "Slow cold start.", wantTimestamps: true }),
    (err) => err.code === ERR_CODE.TIMEOUT,
  );
});
