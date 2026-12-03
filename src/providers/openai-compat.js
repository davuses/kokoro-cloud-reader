// OpenAI-compatible TTS adapter covering both:
//  - Self-hosted GCP Kokoro-FastAPI (/dev/captioned_speech, /v1/audio/speech, /v1/audio/voices)
//  - OpenAI TTS (/v1/audio/speech, /v1/models)
import { ERR_CODE, TtsError, normalizeBaseUrl } from "../shared/protocol.js";
import {
  CURATED_KOKORO_VOICES,
  CURATED_OPENAI_VOICES,
  PROVIDER_TYPES,
  composeKokoroVoice,
} from "../shared/settings.js";
import { base64ToArrayBuffer, detectAudioMime, normalizeKokoroTimestamps } from "./timestamps.js";

// Tracks endpoints confirmed not to implement /dev/captioned_speech so we don't waste a 404 round-trip on every chunk
const captionedUnsupported = new Set();

function buildAuthHeaders(profile) {
  const headers = { "Content-Type": "application/json" };
  const key = (profile.apiKey || "").trim();
  if (key) {
    const headerName = (profile.authHeader || "Authorization").trim() || "Authorization";
    const prefix = profile.authPrefix ?? (headerName.toLowerCase() === "authorization" ? "Bearer " : "");
    headers[headerName] = `${prefix}${key}`;
  }
  return headers;
}

async function parseErrorDetail(res) {
  try {
    const text = await res.text();
    if (!text) return res.statusText || `HTTP ${res.status}`;
    try {
      const j = JSON.parse(text);
      return j?.error?.message || j?.detail?.message || j?.detail || j?.message || text.slice(0, 200);
    } catch {
      return text.slice(0, 200);
    }
  } catch {
    return res.statusText || `HTTP ${res.status}`;
  }
}

export function classifyHttpError(status, detail, profileId) {
  if (status === 401 || status === 403) {
    return new TtsError(`Authentication failed (${status}): ${detail}`, {
      code: ERR_CODE.AUTH,
      status,
      retryable: false,
      profileId,
    });
  }
  if (status === 429) {
    return new TtsError(`Rate limit or quota reached (429): ${detail}`, {
      code: ERR_CODE.RATE_LIMIT,
      status,
      retryable: false,
      profileId,
    });
  }
  if (status === 502 || status === 503 || status === 504) {
    return new TtsError(`Server temporarily unavailable (${status}): ${detail}`, {
      code: ERR_CODE.SERVER,
      status,
      retryable: true,
      profileId,
    });
  }
  return new TtsError(`TTS request failed (${status}): ${detail}`, {
    code: ERR_CODE.SERVER,
    status,
    retryable: false,
    profileId,
  });
}

export async function fetchWithTimeoutAndRetry(
  url,
  init,
  { timeoutMs = 20000, profileId = "", fetchImpl = globalThis.fetch, signal = null, maxRetries = 1, retryDelayMs = 1500, readResponse = null } = {},
) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ac = new AbortController();
    let timedOut = false;
    const onOuterAbort = () => ac.abort();
    if (signal) {
      if (signal.aborted) {
        throw new TtsError("Request aborted", { code: ERR_CODE.ABORTED, profileId });
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);

    try {
      const res = await fetchImpl(url, { ...init, signal: ac.signal });
      if (res.ok) {
        if (readResponse) {
          const parsed = await readResponse(res);
          clearTimeout(timer);
          signal?.removeEventListener("abort", onOuterAbort);
          return parsed;
        }
        clearTimeout(timer);
        signal?.removeEventListener("abort", onOuterAbort);
        return res;
      }
      const detail = await parseErrorDetail(res);
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
      const err = classifyHttpError(res.status, detail, profileId);
      if (!err.retryable || attempt >= maxRetries) throw err;
      lastErr = err;
    } catch (e) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onOuterAbort);
      if (e instanceof TtsError) {
        if (!e.retryable || attempt >= maxRetries) throw e;
        lastErr = e;
      } else if (timedOut) {
        const err = new TtsError(`Request timed out after ${Math.round(timeoutMs / 1000)}s (server may still be cold-starting)`, {
          code: ERR_CODE.TIMEOUT,
          retryable: false,
          profileId,
        });
        throw err;
      } else if (signal?.aborted) {
        throw new TtsError("Request aborted", { code: ERR_CODE.ABORTED, profileId });
      } else {
        const err = new TtsError(`Network error: ${e?.message || "Failed to reach TTS server"}`, {
          code: ERR_CODE.NETWORK,
          retryable: attempt < maxRetries,
          profileId,
        });
        if (attempt >= maxRetries) throw err;
        lastErr = err;
      }
    }

    // Backoff before retrying transient 502/503/504 or brief network hiccup
    await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  throw lastErr;
}

export async function synthesizeOpenAiCompat(
  profile,
  { text, speed = 1.0, wantTimestamps = false, fetchImpl = globalThis.fetch, signal = null, retryDelayMs = 1500 } = {},
) {
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  if (!baseUrl) {
    throw new TtsError(`Profile "${profile.name}" is missing a Base URL. Open Settings to configure it.`, {
      code: ERR_CODE.CONFIG,
      profileId: profile.id,
    });
  }
  if (profile.provider === PROVIDER_TYPES.OPENAI && !(profile.apiKey || "").trim()) {
    throw new TtsError(`Profile "${profile.name}" is missing an OpenAI API key. Open Settings to add it.`, {
      code: ERR_CODE.CONFIG,
      profileId: profile.id,
    });
  }

  const isKokoro = profile.provider === PROVIDER_TYPES.KOKORO_FASTAPI;
  const voice = isKokoro ? composeKokoroVoice(profile.voice, profile.blendVoice, profile.blendRatio) : profile.voice;
  const format = profile.format || "mp3";
  const apiSpeed = profile.useApiSpeed ? Math.max(0.5, Math.min(2.0, Number(speed) || 1.0)) : 1.0;
  const headers = buildAuthHeaders(profile);
  const timeoutMs = Number(profile.timeoutMs) || (isKokoro ? 35000 : 15000);

  // Try Kokoro-FastAPI /dev/captioned_speech when timestamps are desired
  const tryCaptioned = isKokoro && wantTimestamps && profile.useTimestamps !== false && !captionedUnsupported.has(baseUrl);
  if (tryCaptioned) {
    const captionedUrl = `${baseUrl}/dev/captioned_speech`;
    const body = JSON.stringify({
      model: profile.model || "kokoro",
      input: text,
      voice,
      speed: apiSpeed,
      response_format: format,
      stream: false,
    });
    try {
      const parsed = await fetchWithTimeoutAndRetry(
        captionedUrl,
        { method: "POST", headers, body },
        {
          timeoutMs,
          profileId: profile.id,
          fetchImpl,
          signal,
          maxRetries: 1,
          retryDelayMs,
          readResponse: async (res) => {
            const contentType = (res.headers.get("content-type") || "").toLowerCase();
            if (contentType.includes("application/json")) {
              const json = await res.json();
              const audioB64 = json?.audio || json?.audio_base64 || "";
              const audioBytes = base64ToArrayBuffer(audioB64);
              if (audioBytes.byteLength > 0) {
                return {
                  audioBytes,
                  mimeType: detectAudioMime(audioBytes, json?.audio_format || format),
                  timestamps: normalizeKokoroTimestamps(json?.timestamps),
                  endpointUsed: "/dev/captioned_speech",
                };
              }
              return null;
            }
            const audioBytes = await res.arrayBuffer();
            return {
              audioBytes,
              mimeType: detectAudioMime(audioBytes, format),
              timestamps: null,
              endpointUsed: "/dev/captioned_speech",
            };
          },
        },
      );
      if (parsed) return parsed;
    } catch (e) {
      // Only fall back to /v1/audio/speech on 404/405 (endpoint not implemented); propagate auth/timeout/5xx!
      if (e instanceof TtsError && (e.status === 404 || e.status === 405)) {
        captionedUnsupported.add(baseUrl);
      } else {
        throw e;
      }
    }
  }

  // Standard OpenAI-compatible POST /v1/audio/speech
  const speechUrl = baseUrl.endsWith("/v1") ? `${baseUrl}/audio/speech` : `${baseUrl}/v1/audio/speech`;
  const payload = {
    model: profile.model || (isKokoro ? "kokoro" : "gpt-4o-mini-tts"),
    input: text,
    voice,
    response_format: format,
    speed: apiSpeed,
  };
  const audioBytes = await fetchWithTimeoutAndRetry(
    speechUrl,
    { method: "POST", headers, body: JSON.stringify(payload) },
    {
      timeoutMs,
      profileId: profile.id,
      fetchImpl,
      signal,
      maxRetries: 1,
      retryDelayMs,
      readResponse: (res) => res.arrayBuffer(),
    },
  );
  if (!audioBytes.byteLength) {
    throw new TtsError("TTS server returned empty audio", { code: ERR_CODE.SERVER, profileId: profile.id });
  }
  return {
    audioBytes,
    mimeType: detectAudioMime(audioBytes, format),
    timestamps: null,
    endpointUsed: "/v1/audio/speech",
  };
}

export async function fetchOpenAiCompatVoices(profile, { fetchImpl = globalThis.fetch } = {}) {
  if (profile.provider === PROVIDER_TYPES.OPENAI) {
    return { voices: CURATED_OPENAI_VOICES, live: false };
  }
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  if (!baseUrl) {
    return { voices: CURATED_KOKORO_VOICES, live: false };
  }
  const url = baseUrl.endsWith("/v1") ? `${baseUrl}/audio/voices` : `${baseUrl}/v1/audio/voices`;
  const res = await fetchWithTimeoutAndRetry(
    url,
    { method: "GET", headers: buildAuthHeaders(profile) },
    { timeoutMs: Math.min(Number(profile.timeoutMs) || 35000, 35000), profileId: profile.id, fetchImpl, maxRetries: 0 },
  );
  const json = await res.json();
  const list = Array.isArray(json?.voices) ? json.voices : Array.isArray(json) ? json : [];
  const voices = list
    .map((v) => {
      if (typeof v === "string") return { id: v, label: v };
      if (v && typeof v === "object") return { id: String(v.id || v.voice_id || v.name || ""), label: String(v.name || v.label || v.id || "") };
      return null;
    })
    .filter((v) => v && v.id);
  return { voices: voices.length ? voices : CURATED_KOKORO_VOICES, live: voices.length > 0 };
}

export async function testOpenAiCompatConnection(profile, { fetchImpl = globalThis.fetch } = {}) {
  const t0 = Date.now();
  const baseUrl = normalizeBaseUrl(profile.baseUrl);
  if (!baseUrl) {
    throw new TtsError("Enter a Base URL before testing.", { code: ERR_CODE.CONFIG, profileId: profile.id });
  }
  if (profile.provider === PROVIDER_TYPES.KOKORO_FASTAPI) {
    try {
      const { voices } = await fetchOpenAiCompatVoices(profile, { fetchImpl });
      return {
        ok: true,
        elapsedMs: Date.now() - t0,
        message: `Connected (${voices.length} voices ready) in ${Date.now() - t0} ms`,
        voiceCount: voices.length,
      };
    } catch (e) {
      if (e instanceof TtsError && e.status === 404) {
        // Fallback: minimal speech test
        await synthesizeOpenAiCompat(profile, { text: "Ready.", wantTimestamps: false, fetchImpl });
        return { ok: true, elapsedMs: Date.now() - t0, message: `Connected (speech OK) in ${Date.now() - t0} ms` };
      }
      throw e;
    }
  }
  // OpenAI: synthesize a 2-char ping OR hit /v1/models? On api.openai.com, /v1/models checks key for $0.
  if (!(profile.apiKey || "").trim()) {
    throw new TtsError("Enter an API key before testing.", { code: ERR_CODE.CONFIG, profileId: profile.id });
  }
  const modelsUrl = baseUrl.endsWith("/v1") ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
  try {
    await fetchWithTimeoutAndRetry(
      modelsUrl,
      { method: "GET", headers: buildAuthHeaders(profile) },
      { timeoutMs: Number(profile.timeoutMs) || 15000, profileId: profile.id, fetchImpl, maxRetries: 0 },
    );
    return { ok: true, elapsedMs: Date.now() - t0, message: `API key verified ($0 check) in ${Date.now() - t0} ms` };
  } catch (e) {
    if (e instanceof TtsError && e.status === 404) {
      await synthesizeOpenAiCompat(profile, { text: "Hi.", wantTimestamps: false, fetchImpl });
      return { ok: true, elapsedMs: Date.now() - t0, message: `Connected (speech OK) in ${Date.now() - t0} ms` };
    }
    throw e;
  }
}

export function resetCaptionedFallbackCache() {
  captionedUnsupported.clear();
}
