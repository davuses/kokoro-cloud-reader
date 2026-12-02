// Local mock TTS server simulating:
//  - GCP Kokoro-FastAPI (/v1/audio/voices, /dev/captioned_speech, /v1/audio/speech)
//  - OpenAI TTS (/v1/audio/speech)
//  - ElevenLabs (/v1/voices, /v1/text-to-speech/:id, /v1/text-to-speech/:id/with-timestamps)
// Plus realistic playable WAV audio, word/char timestamps, Cloud Run cold-start delays, and error injection.
import http from "node:http";
import { fileURLToPath } from "node:url";

/** Generate a valid, playable 16-bit PCM mono WAV buffer whose duration matches the spoken word count. */
export function synthToneWav(durationSec, freqHz = 330, sampleRate = 16000) {
  const dur = Math.max(0.25, Math.min(8, Number(durationSec) || 0.6));
  const numSamples = Math.floor(sampleRate * dur);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const fade = Math.min(1, t / 0.02, (dur - t) / 0.02);
    // Gentle low-volume harmonic pulse so playback is audible but non-harsh in tests
    const env = 0.08 * fade * (0.65 + 0.35 * Math.sin(2 * Math.PI * 3.5 * t));
    const sample = Math.sin(2 * Math.PI * freqHz * t) * env;
    buf.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return buf;
}

function buildWordTimings(text, secPerWord = 0.16) {
  const words = [];
  const re = /\S+/g;
  let m;
  let t = 0.03;
  while ((m = re.exec(text)) !== null) {
    const w = m[0];
    const dur = Math.max(0.08, Math.min(0.45, secPerWord * (0.6 + w.length * 0.08)));
    words.push({
      word: w,
      start_time: Number(t.toFixed(3)),
      end_time: Number((t + dur).toFixed(3)),
    });
    t += dur + 0.02;
  }
  return { timestamps: words, totalSec: Math.max(0.3, t + 0.05) };
}

function buildCharAlignment(text, secPerChar = 0.025) {
  const characters = [...text];
  const starts = [];
  const ends = [];
  let t = 0.02;
  for (const ch of characters) {
    const dur = /\s/.test(ch) ? 0.015 : secPerChar;
    starts.push(Number(t.toFixed(4)));
    ends.push(Number((t + dur).toFixed(4)));
    t += dur;
  }
  return {
    alignment: {
      characters,
      character_start_times_seconds: starts,
      character_end_times_seconds: ends,
    },
    totalSec: Math.max(0.3, t + 0.05),
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

export async function startMockTtsServer({ port = 0, host = "127.0.0.1" } = {}) {
  const state = {
    delayMs: 0,
    forceStatus: 0,
    failNextCount: 0,
    failNextStatus: 503,
    disableCaptioned: false,
    requireBearer: "",
    requireXiApiKey: "",
    secPerWord: 0.14,
    requests: [],
  };

  function reset() {
    state.delayMs = 0;
    state.forceStatus = 0;
    state.failNextCount = 0;
    state.failNextStatus = 503;
    state.disableCaptioned = false;
    state.requireBearer = "";
    state.requireXiApiKey = "";
    state.secPerWord = 0.14;
    state.requests = [];
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${host}`);
    const pathname = url.pathname;

    // CORS headers for direct inspection/browser debugging
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-API-Key, xi-api-key");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Control plane endpoints for tests
    if (pathname === "/__reset" && req.method === "POST") {
      reset();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (pathname === "/__control" && req.method === "POST") {
      const patch = await readJsonBody(req);
      Object.assign(state, patch);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, state: { ...state, requests: state.requests.length } }));
      return;
    }
    if (pathname === "/__requests" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ requests: state.requests }));
      return;
    }

    let body = null;
    if (req.method === "POST") {
      try {
        body = await readJsonBody(req);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Invalid JSON body" }));
        return;
      }
    }

    state.requests.push({
      ts: Date.now(),
      method: req.method,
      path: pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: {
        authorization: req.headers["authorization"] || "",
        "x-api-key": req.headers["x-api-key"] || "",
        "xi-api-key": req.headers["xi-api-key"] || "",
      },
      body,
    });

    if (state.delayMs > 0) {
      await new Promise((r) => setTimeout(r, state.delayMs));
    }

    if (state.forceStatus > 0) {
      res.writeHead(state.forceStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Forced mock HTTP ${state.forceStatus}` } }));
      return;
    }

    if (state.failNextCount > 0) {
      state.failNextCount--;
      res.writeHead(state.failNextStatus, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `Transient cold-start error (${state.failNextStatus})` } }));
      return;
    }

    // --- Kokoro-FastAPI: GET /v1/audio/voices ---
    if (req.method === "GET" && pathname === "/v1/audio/voices") {
      if (state.requireBearer && req.headers["authorization"] !== `Bearer ${state.requireBearer}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ voices: ["af_heart", "af_bella", "af_sarah", "bf_emma", "am_michael", "bm_george"] }));
      return;
    }

    // --- Kokoro-FastAPI: POST /dev/captioned_speech ---
    if (req.method === "POST" && pathname === "/dev/captioned_speech") {
      if (state.disableCaptioned) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Not Found" }));
        return;
      }
      if (state.requireBearer && req.headers["authorization"] !== `Bearer ${state.requireBearer}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      const input = String(body?.input || "");
      const speed = Math.max(0.5, Math.min(2.5, Number(body?.speed) || 1));
      const { timestamps, totalSec } = buildWordTimings(input, state.secPerWord / speed);
      const wav = synthToneWav(totalSec, 340);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        audio: wav.toString("base64"),
        audio_format: "wav",
        timestamps,
      }));
      return;
    }

    // --- OpenAI / Kokoro-FastAPI: POST /v1/audio/speech ---
    if (req.method === "POST" && pathname === "/v1/audio/speech") {
      if (state.requireBearer && req.headers["authorization"] !== `Bearer ${state.requireBearer}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Incorrect API key provided" } }));
        return;
      }
      const input = String(body?.input || "");
      const speed = Math.max(0.5, Math.min(2.5, Number(body?.speed) || 1));
      const { totalSec } = buildWordTimings(input, state.secPerWord / speed);
      const wav = synthToneWav(totalSec, 390);
      res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": String(wav.length) });
      res.end(wav);
      return;
    }

    // --- ElevenLabs: GET /v1/voices ---
    if (req.method === "GET" && pathname === "/v1/voices") {
      if (state.requireXiApiKey && req.headers["xi-api-key"] !== state.requireXiApiKey) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid API key" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        voices: [
          { voice_id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel", category: "premade" },
          { voice_id: "EXAVITQu4vr4xnSDxMaL", name: "Bella", category: "premade" },
          { voice_id: "ErXwobaYiN019PkySvjV", name: "Antoni", category: "premade" },
        ],
      }));
      return;
    }

    // --- ElevenLabs: POST /v1/text-to-speech/:voiceId[/with-timestamps] ---
    const elMatch = pathname.match(/^\/v1\/text-to-speech\/([^/]+?)(\/with-timestamps)?$/);
    if (req.method === "POST" && elMatch) {
      if (state.requireXiApiKey && req.headers["xi-api-key"] !== state.requireXiApiKey) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: { status: "invalid_api_key", message: "Invalid ElevenLabs key" } }));
        return;
      }
      const withTimestamps = Boolean(elMatch[2]);
      const text = String(body?.text || "");
      const { alignment, totalSec } = buildCharAlignment(text, 0.022);
      const wav = synthToneWav(totalSec, 440);
      if (withTimestamps) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          audio_base64: wav.toString("base64"),
          alignment,
        }));
      } else {
        res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": String(wav.length) });
        res.end(wav);
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Unknown mock route: ${req.method} ${pathname}` }));
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  const baseUrl = `http://${host}:${addr.port}`;
  return {
    server,
    baseUrl,
    port: addr.port,
    state,
    reset,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT || 8880);
  const mock = await startMockTtsServer({ port });
  console.log(`Mock TTS Server listening on ${mock.baseUrl}`);
  console.log("  Kokoro-FastAPI: POST /dev/captioned_speech, /v1/audio/speech, GET /v1/audio/voices");
  console.log("  OpenAI TTS:     POST /v1/audio/speech");
  console.log("  ElevenLabs:     POST /v1/text-to-speech/:voiceId[/with-timestamps], GET /v1/voices");
}
