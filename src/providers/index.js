// Unified TTS provider facade dispatching across GCP Kokoro-FastAPI, OpenAI, and ElevenLabs.
import { PROVIDER_TYPES, composeKokoroVoice } from "../shared/settings.js";
import { computeCacheKey } from "../shared/cache.js";
import {
  synthesizeOpenAiCompat,
  fetchOpenAiCompatVoices,
  testOpenAiCompatConnection,
} from "./openai-compat.js";
import {
  synthesizeElevenLabs,
  fetchElevenLabsVoices,
  testElevenLabsConnection,
} from "./elevenlabs.js";

export async function cacheKeyForRequest(profile, { text, speed = 1.0, wantTimestamps = false }) {
  const isKokoro = profile.provider === PROVIDER_TYPES.KOKORO_FASTAPI;
  const effectiveVoice = isKokoro ? composeKokoroVoice(profile.voice, profile.blendVoice, profile.blendRatio) : profile.voice;
  const effectiveApiSpeed = profile.useApiSpeed ? Number(speed) || 1.0 : 1.0;
  const effectiveTs = Boolean(
    wantTimestamps &&
      profile.useTimestamps !== false &&
      (profile.provider === PROVIDER_TYPES.KOKORO_FASTAPI || profile.provider === PROVIDER_TYPES.ELEVENLABS),
  );
  return computeCacheKey({
    provider: profile.provider,
    baseUrl: profile.baseUrl,
    model: profile.model,
    voice: effectiveVoice,
    apiSpeed: effectiveApiSpeed,
    format: profile.format,
    wantTimestamps: effectiveTs,
    text,
  });
}

export async function synthesizeWithProvider(profile, opts) {
  if (profile.provider === PROVIDER_TYPES.ELEVENLABS) {
    return synthesizeElevenLabs(profile, opts);
  }
  return synthesizeOpenAiCompat(profile, opts);
}

export async function fetchProviderVoices(profile, opts) {
  if (profile.provider === PROVIDER_TYPES.ELEVENLABS) {
    return fetchElevenLabsVoices(profile, opts);
  }
  return fetchOpenAiCompatVoices(profile, opts);
}

export async function testProviderConnection(profile, opts) {
  if (profile.provider === PROVIDER_TYPES.ELEVENLABS) {
    return testElevenLabsConnection(profile, opts);
  }
  return testOpenAiCompatConnection(profile, opts);
}
