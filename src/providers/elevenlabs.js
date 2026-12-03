// ElevenLabs TTS adapter:
//  - POST /v1/text-to-speech/{voice_id}/with-timestamps (base64 audio + char alignment -> word timestamps)
//  - POST /v1/text-to-speech/{voice_id} (raw binary audio when word highlight is off)
//  - GET  /v1/voices (live voice discovery + $0 key test)
import { ERR_CODE, TtsError, normalizeBaseUrl } from "../shared/protocol.js";
import { CURATED_ELEVENLABS_VOICES } from "../shared/settings.js";
import { fetchWithTimeoutAndRetry } from "./openai-compat.js";
import { base64ToArrayBuffer, detectAudioMime, normalizeElevenLabsAlignment } from "./timestamps.js";

function buildHeaders(profile) {
  const headers = { "Content-Type": "application/json" };
  const key = (profile.apiKey || "").trim();
  if (key) {
    const headerName = (profile.authHeader || "xi-api-key").trim() || "xi-api-key";
    const prefix = profile.authPrefix ?? "";
    headers[headerName] = `${prefix}${key}`;
  }
  return headers;
}

export async function synthesizeElevenLabs(
  profile,
  { text, speed = 1.0, wantTimestamps = false, fetchImpl = globalThis.fetch, signal = null, retryDelayMs = 1500 } = {},
) {
  const baseUrl = normalizeBaseUrl(profile.baseUrl || "https://api.elevenlabs.io");
  if (!(profile.apiKey || "").trim()) {
    throw new TtsError(`Profile "${profile.name}" is missing an ElevenLabs API key. Open Settings to add it.`, {
      code: ERR_CODE.CONFIG,
      profileId: profile.id,
    });
  }
  const voiceId = encodeURIComponent(String(profile.voice || "21m00Tcm4TlvDq8ikWAM").trim());
  const format = encodeURIComponent(profile.format || "mp3_44100_128");
  const useTs = Boolean(wantTimestamps && profile.useTimestamps !== false);
  const root = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const url = `${root}/text-to-speech/${voiceId}${useTs ? "/with-timestamps" : ""}?output_format=${format}`;

  const bodyObj = {
    text,
    model_id: profile.model || "eleven_flash_v2_5",
  };
  if (profile.useApiSpeed && Number(speed) && Math.abs(Number(speed) - 1.0) > 0.01) {
    bodyObj.voice_settings = { speed: Math.max(0.7, Math.min(1.2, Number(speed))) };
  }

  const bodyResult = await fetchWithTimeoutAndRetry(
    url,
    {
      method: "POST",
      headers: buildHeaders(profile),
      body: JSON.stringify(bodyObj),
    },
    {
      timeoutMs: Number(profile.timeoutMs) || 18000,
      profileId: profile.id,
      fetchImpl,
      signal,
      maxRetries: 1,
      retryDelayMs,
      readResponse: (res) => (useTs ? res.json() : res.arrayBuffer()),
    },
  );

  if (useTs) {
    const json = bodyResult;
    const audioBytes = base64ToArrayBuffer(json?.audio_base64 || "");
    if (!audioBytes.byteLength) {
      throw new TtsError("ElevenLabs returned empty audio_base64 payload", {
        code: ERR_CODE.SERVER,
        profileId: profile.id,
      });
    }
    const alignment = json?.alignment || json?.normalized_alignment || null;
    return {
      audioBytes,
      mimeType: detectAudioMime(audioBytes, profile.format || "mp3"),
      timestamps: normalizeElevenLabsAlignment(alignment),
      endpointUsed: "/v1/text-to-speech/{id}/with-timestamps",
    };
  }

  const audioBytes = bodyResult;
  if (!audioBytes.byteLength) {
    throw new TtsError("ElevenLabs returned empty audio", { code: ERR_CODE.SERVER, profileId: profile.id });
  }
  return {
    audioBytes,
    mimeType: detectAudioMime(audioBytes, profile.format || "mp3"),
    timestamps: null,
    endpointUsed: "/v1/text-to-speech/{id}",
  };
}

export async function fetchElevenLabsVoices(profile, { fetchImpl = globalThis.fetch } = {}) {
  const baseUrl = normalizeBaseUrl(profile.baseUrl || "https://api.elevenlabs.io");
  if (!(profile.apiKey || "").trim()) {
    return { voices: CURATED_ELEVENLABS_VOICES, live: false };
  }
  const root = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
  const res = await fetchWithTimeoutAndRetry(
    `${root}/voices`,
    { method: "GET", headers: buildHeaders(profile) },
    { timeoutMs: Number(profile.timeoutMs) || 15000, profileId: profile.id, fetchImpl, maxRetries: 0 },
  );
  const json = await res.json();
  const list = Array.isArray(json?.voices) ? json.voices : [];
  const voices = list
    .map((v) => ({
      id: String(v.voice_id || v.id || ""),
      label: v.category ? `${v.name} (${v.category})` : String(v.name || v.voice_id || ""),
    }))
    .filter((v) => v.id);
  return { voices: voices.length ? voices : CURATED_ELEVENLABS_VOICES, live: voices.length > 0 };
}

export async function testElevenLabsConnection(profile, { fetchImpl = globalThis.fetch } = {}) {
  const t0 = Date.now();
  if (!(profile.apiKey || "").trim()) {
    throw new TtsError("Enter an ElevenLabs API key before testing.", { code: ERR_CODE.CONFIG, profileId: profile.id });
  }
  const { voices } = await fetchElevenLabsVoices(profile, { fetchImpl });
  return {
    ok: true,
    elapsedMs: Date.now() - t0,
    message: `Connected (${voices.length} voices, $0 check) in ${Date.now() - t0} ms`,
    voiceCount: voices.length,
  };
}
