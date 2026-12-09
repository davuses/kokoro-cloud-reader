// Self-contained Cloud Run Kokoro-82M TTS server (Kokoro-FastAPI compatible).
// - Runs on native multi-threaded onnxruntime-node (~0.30x RTF on 4 vCPU, ~1.1s model load)
// - Built-in constant-time Bearer / X-API-Key auth via KOKORO_API_KEY env var
// - Endpoints:
//     GET  /health               (unauthenticated Cloud Run liveness/startup probe)
//     GET  /v1/audio/voices      (54 Kokoro voices)
//     POST /dev/captioned_speech (base64 MP3/Opus/WAV + exact neural word timestamps)
//     POST /v1/audio/speech      (binary MP3/Opus/WAV)
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import { phonemizeWithWords, loadLexicon, setLexiconLoader } from "./engine/phonemize.js";
import { SAMPLE_RATE, trimSilenceWithOffset, encodeWav, computePauseSec } from "./engine/audio.js";
import { splitSentences, splitClauses } from "./engine/chunker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "0.0.0.0";
const API_KEY = (process.env.KOKORO_API_KEY || "").trim();
const MODEL_PATH = process.env.KOKORO_MODEL_PATH || path.join(__dirname, "models", "model_quantized.onnx");
const MODEL_URL =
  process.env.KOKORO_MODEL_URL ||
  "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX-timestamped/resolve/main/onnx/model_quantized.onnx";
const STYLE_DIM = 256;
const MAX_TOKENS = 509;
const MAX_INPUT_CHARS = 4000;

const VOCAB = Object.freeze({
  $: 0, ";": 1, ":": 2, ",": 3, ".": 4, "!": 5, "?": 6, "—": 9, "…": 10, '"': 11,
  "(": 12, ")": 13, "“": 14, "”": 15, " ": 16, "\u0303": 17, "ʣ": 18, "ʥ": 19, "ʦ": 20, "ʨ": 21,
  "ᵝ": 22, "ꭧ": 23, A: 24, I: 25, O: 31, Q: 33, S: 35, T: 36, W: 39, Y: 41,
  "ᵊ": 42, a: 43, b: 44, c: 45, d: 46, e: 47, f: 48, h: 50, i: 51, j: 52,
  k: 53, l: 54, m: 55, n: 56, o: 57, p: 58, q: 59, r: 60, s: 61, t: 62,
  u: 63, v: 64, w: 65, x: 66, y: 67, z: 68, "ɑ": 69, "ɐ": 70, "ɒ": 71, "æ": 72,
  "β": 75, "ɔ": 76, "ɕ": 77, "ç": 78, "ɖ": 80, "ð": 81, "ʤ": 82, "ə": 83, "ɚ": 85, "ɛ": 86,
  "ɜ": 87, "ɟ": 90, "ɡ": 92, "ɥ": 99, "ɨ": 101, "ɪ": 102, "ʝ": 103, "ɯ": 110, "ɰ": 111, "ŋ": 112,
  "ɳ": 113, "ɲ": 114, "ɴ": 115, "ø": 116, "ɸ": 118, "θ": 119, "œ": 120, "ɹ": 123, "ɾ": 125, "ɻ": 126,
  "ʁ": 128, "ɽ": 129, "ʂ": 130, "ʃ": 131, "ʈ": 132, "ʧ": 133, "ʊ": 135, "ʋ": 136, "ʌ": 138, "ɣ": 139,
  "ɤ": 140, "χ": 142, "ʎ": 143, "ʒ": 147, "ʔ": 148, "ˈ": 156, "ˌ": 157, "ː": 158, "ʰ": 162, "ʲ": 164,
  "↓": 169, "→": 171, "↗": 172, "↘": 173, "ᵻ": 177,
});

function tokenizePhonemes(phonemes, wordSpans = []) {
  const ids = [0];
  const charToTok = new Int32Array(phonemes.length + 1);
  for (let i = 0; i < phonemes.length && ids.length <= MAX_TOKENS; i++) {
    charToTok[i] = ids.length;
    const id = VOCAB[phonemes[i]];
    if (id !== undefined) ids.push(id);
  }
  const endTok = ids.length;
  for (let i = phonemes.length; i >= 0 && charToTok[i] === 0 && i > 0; i--) {
    charToTok[i] = endTok;
  }
  charToTok[phonemes.length] = endTok;
  ids.push(0);

  const tokenWords = [];
  for (const w of wordSpans) {
    const psStart = Math.max(0, Math.min(w.psStart, phonemes.length));
    const psEnd = Math.max(psStart, Math.min(w.psEnd, phonemes.length));
    const tokStart = charToTok[psStart] || 1;
    const tokEnd = charToTok[psEnd] || endTok;
    if (tokEnd > tokStart && tokStart < ids.length - 1) {
      tokenWords.push({ s: w.charStart, e: w.charEnd, tokStart, tokEnd });
    }
  }

  const arr = new BigInt64Array(ids.length);
  for (let i = 0; i < ids.length; i++) arr[i] = BigInt(ids[i]);
  return { tokenIds: arr, tokenWords };
}

function timingSafeEquals(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAuthorized(req) {
  if (!API_KEY) return true;
  const auth = String(req.headers["authorization"] || "").trim();
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  const xKey = String(req.headers["x-api-key"] || "").trim();
  return timingSafeEquals(bearer, API_KEY) || timingSafeEquals(xKey, API_KEY);
}

setLexiconLoader(async (lang) => {
  const gz = await readFile(path.join(__dirname, "engine", "lexicons", `${lang}.json.gz`));
  return JSON.parse(gunzipSync(gz).toString("utf8"));
});
await loadLexicon("a");

const voicesDir = path.join(__dirname, "voices");
const availableVoices = (await readdir(voicesDir))
  .filter((f) => f.endsWith(".bin"))
  .map((f) => f.replace(/\.bin$/, ""))
  .sort();
const voiceCache = new Map();

async function getVoice(id) {
  const clean = id.replace(/[^a-z0-9_-]/gi, "");
  if (voiceCache.has(clean)) return voiceCache.get(clean);
  const fpath = path.join(voicesDir, `${clean}.bin`);
  if (!existsSync(fpath)) throw new Error(`Voice "${id}" not found`);
  const b = await readFile(fpath);
  const arr = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4).slice();
  voiceCache.set(clean, arr);
  return arr;
}

if (!existsSync(MODEL_PATH)) {
  await mkdir(path.dirname(MODEL_PATH), { recursive: true });
  console.log(`[kokoro] Downloading model from ${MODEL_URL}...`);
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`Model download failed: ${res.status}`);
  await writeFile(MODEL_PATH, Buffer.from(await res.arrayBuffer()));
}

const cpuCount = os.cpus().length || 4;
const intraThreads = Number(process.env.ORT_THREADS) || Math.max(2, Math.min(8, cpuCount));
const tLoad = performance.now();
console.log(`[kokoro] Loading ${MODEL_PATH} (onnxruntime-node, ${intraThreads} threads, auth=${API_KEY ? "enabled" : "open"})...`);
const session = await ort.InferenceSession.create(MODEL_PATH, {
  executionProviders: ["cpu"],
  intraOpNumThreads: intraThreads,
  interOpNumThreads: 1,
  graphOptimizationLevel: "all",
  enableCpuMemArena: true,
  enableMemPattern: true,
});
console.log(`[kokoro] Ready in ${((performance.now() - tLoad) / 1000).toFixed(2)}s (${availableVoices.length} voices)`);

async function generateSentence(
  text,
  { voice = "af_heart", blendVoice = null, blendRatio = 0.5, speed = 1.0, isFinal = true, styleIndex = null },
) {
  const lang = voice.startsWith("b") ? "b" : "a";
  const { phonemes, wordSpans } = await phonemizeWithWords(text, lang, { skipCitations: false, isFinal });
  if (!phonemes) return { audio: new Float32Array(0), words: [] };

  const { tokenIds, tokenWords } = tokenizePhonemes(phonemes, wordSpans);
  const styleIdx =
    Number.isFinite(styleIndex) && styleIndex >= 0
      ? Math.min(Math.round(styleIndex), MAX_TOKENS)
      : Math.min(Math.max(tokenIds.length - 2, 0), MAX_TOKENS);
  const offset = styleIdx * STYLE_DIM;

  let style = (await getVoice(voice)).slice(offset, offset + STYLE_DIM);
  if (blendVoice && blendVoice !== "none" && blendVoice !== voice && blendRatio > 0) {
    const other = (await getVoice(blendVoice)).slice(offset, offset + STYLE_DIM);
    const r = Math.min(1, Math.max(0, blendRatio));
    const mixed = new Float32Array(STYLE_DIM);
    for (let i = 0; i < STYLE_DIM; i++) mixed[i] = style[i] * (1 - r) + other[i] * r;
    style = mixed;
  }

  const feeds = {
    input_ids: new ort.Tensor("int64", tokenIds, [1, tokenIds.length]),
    style: new ort.Tensor("float32", style, [1, STYLE_DIM]),
    speed: new ort.Tensor("float32", new Float32Array([speed]), [1]),
  };
  const out = await session.run(feeds);
  const waveform = out.waveform || out[Object.keys(out)[0]];
  const predDur = out.pred_dur || out.durations || null;
  const raw = waveform.data instanceof Float32Array ? waveform.data : Float32Array.from(waveform.data);
  const { audio, trimStartSec } = trimSilenceWithOffset(raw);

  const words = [];
  if (predDur?.data?.length && tokenWords.length && raw.length > 0) {
    const durs = predDur.data;
    const n = durs.length;
    const cum = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + Math.max(0, Number(durs[i]) || 0);
    const totalFrames = cum[n];
    if (totalFrames > 0) {
      const secPerFrame = raw.length / SAMPLE_RATE / totalFrames;
      const audioDurSec = audio.length / SAMPLE_RATE;
      for (const w of tokenWords) {
        const i0 = Math.min(w.tokStart, n);
        const i1 = Math.min(w.tokEnd, n);
        const t0 = Math.max(0, Math.min(audioDurSec, cum[i0] * secPerFrame - trimStartSec));
        const t1 = Math.max(t0, Math.min(audioDurSec, cum[i1] * secPerFrame - trimStartSec));
        words.push({ s: w.s, e: w.e, t0: Number(t0.toFixed(3)), t1: Number(t1.toFixed(3)) });
      }
    }
  }
  return { audio, words };
}

function parseVoiceSpec(rawVoice) {
  const s = String(rawVoice || "af_heart").trim();
  const parts = s.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) {
    const id = s.replace(/\([^)]*\)/g, "").trim() || "af_heart";
    return { voice: id, blendVoice: null, blendRatio: 0 };
  }
  const parsePart = (part) => {
    const m = part.match(/^([a-z0-9_-]+)(?:\(([\d.]+)\))?$/i);
    return { id: m?.[1] || "af_heart", weight: m?.[2] ? Number(m[2]) : 1 };
  };
  const a = parsePart(parts[0]);
  const b = parsePart(parts[1]);
  const total = Math.max(0.001, a.weight + b.weight);
  return { voice: a.id, blendVoice: b.id, blendRatio: b.weight / total };
}

function transcodeAudio(wavBuffer, format) {
  const fmt = String(format || "mp3").toLowerCase();
  if (fmt === "wav" || fmt === "pcm") {
    return Promise.resolve({ bytes: wavBuffer, mimeType: "audio/wav", format: "wav" });
  }
  const args =
    fmt === "opus"
      ? ["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-c:a", "libopus", "-b:a", "48k", "-vbr", "on", "-application", "voip", "-f", "ogg", "pipe:1"]
      : ["-hide_banner", "-loglevel", "error", "-f", "wav", "-i", "pipe:0", "-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3", "pipe:1"];
  const mimeType = fmt === "opus" ? "audio/ogg" : "audio/mpeg";
  return new Promise((resolve) => {
    const ff = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "ignore"] });
    const out = [];
    ff.stdout.on("data", (d) => out.push(d));
    ff.on("error", () => resolve({ bytes: wavBuffer, mimeType: "audio/wav", format: "wav" }));
    ff.on("close", (code) => {
      if (code === 0 && out.length) {
        resolve({ bytes: Buffer.concat(out), mimeType, format: fmt === "opus" ? "opus" : "mp3" });
      } else {
        resolve({ bytes: wavBuffer, mimeType: "audio/wav", format: "wav" });
      }
    });
    ff.stdin.end(wavBuffer);
  });
}

let inferQueue = Promise.resolve();
function enqueueSynthesis(task) {
  const next = inferQueue.then(task, task);
  inferQueue = next.catch(() => {});
  return next;
}

const MAX_SERVER_CHUNK_CHARS = 400;

function buildServerItems(text, finalOfInput = true) {
  const rawSentences = splitSentences(text)
    .map((s) => text.slice(s.start, s.end))
    .filter((s) => /[\p{L}\p{N}]/u.test(s));
  const items = [];
  for (let si = 0; si < rawSentences.length; si++) {
    const sentence = rawSentences[si];
    const clauses = splitClauses(sentence, MAX_SERVER_CHUNK_CHARS);
    const sentenceStyleIdx = clauses.length > 1 ? Math.min(MAX_TOKENS, sentence.length) : null;
    for (let ci = 0; ci < clauses.length; ci++) {
      const isLastClause = ci === clauses.length - 1;
      const isLastOverall = si === rawSentences.length - 1 && isLastClause;
      items.push({
        text: clauses[ci].text,
        boundary: clauses[ci].boundary,
        isLastOfChunk: isLastClause,
        isFinal: isLastOverall ? finalOfInput : isLastClause,
        styleIndex: sentenceStyleIdx,
      });
    }
  }
  return items;
}

async function synthesizeText({ text, voiceSpec, speed = 1.0, format = "mp3", isFinal = true }) {
  return enqueueSynthesis(async () => {
    const t0 = performance.now();
    const { voice, blendVoice, blendRatio } = parseVoiceSpec(voiceSpec);
    const clampedSpeed = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));
    const items = buildServerItems(text, isFinal);
    const parts = [];
    const timestamps = [];
    let timeOffsetSec = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const res = await generateSentence(item.text, {
        voice,
        blendVoice,
        blendRatio,
        speed: clampedSpeed,
        isFinal: item.isFinal,
        styleIndex: item.styleIndex,
      });
      if (!res.audio.length) continue;

      for (const w of res.words || []) {
        const word = item.text.slice(w.s, w.e).trim();
        if (!word) continue;
        timestamps.push({
          word,
          start_time: Number((timeOffsetSec + w.t0).toFixed(3)),
          end_time: Number((timeOffsetSec + w.t1).toFixed(3)),
        });
      }

      parts.push(res.audio);
      timeOffsetSec += res.audio.length / SAMPLE_RATE;
      if (i < items.length - 1) {
        const gapSec = computePauseSec(item, clampedSpeed);
        if (gapSec > 0) {
          const gapSamples = Math.round(SAMPLE_RATE * gapSec);
          parts.push(new Float32Array(gapSamples));
          timeOffsetSec += gapSamples / SAMPLE_RATE;
        }
      }
    }

    const totalLen = parts.reduce((n, p) => n + p.length, 0);
    const merged = new Float32Array(totalLen);
    let off = 0;
    for (const p of parts) {
      merged.set(p, off);
      off += p.length;
    }

    const wavBuf = Buffer.from(encodeWav(merged, SAMPLE_RATE));
    const encoded = await transcodeAudio(wavBuf, format);
    const ms = Math.round(performance.now() - t0);
    const audioSec = totalLen / SAMPLE_RATE;
    const rtf = audioSec > 0 ? (ms / 1000 / audioSec).toFixed(2) : "0.00";
    console.log(
      `[synth] ${text.length}c -> ${audioSec.toFixed(2)}s ${encoded.format} (${(encoded.bytes.length / 1024).toFixed(1)} KB, ${timestamps.length}w) in ${ms}ms (RTF ${rtf}x) [${voiceSpec}]`,
    );
    return { ...encoded, timestamps };
  });
}

function readJson(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limitBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const s = Buffer.concat(chunks).toString("utf8");
        resolve(s ? JSON.parse(s) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-API-Key");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  // Cloud Run liveness/startup probe (no auth)
  if (req.method === "GET" && (p === "/health" || p === "/")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, model: "kokoro-82m-q8", voices: availableVoices.length }));
    return;
  }

  if (!isAuthorized(req)) {
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Unauthorized: invalid or missing API key" } }));
    return;
  }

  try {
    if (req.method === "GET" && (p === "/v1/audio/voices" || p === "/audio/voices")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ voices: availableVoices }));
      return;
    }

    if (req.method === "POST" && (p === "/dev/captioned_speech" || p === "/v1/audio/speech" || p === "/audio/speech")) {
      const body = await readJson(req);
      const input = String(body?.input || "").trim();
      if (!input) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Empty input" } }));
        return;
      }
      if (input.length > MAX_INPUT_CHARS) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: `Input exceeds ${MAX_INPUT_CHARS} chars` } }));
        return;
      }

      const result = await synthesizeText({
        text: input,
        voiceSpec: body?.voice || "af_heart",
        speed: body?.speed ?? 1.0,
        format: body?.response_format || "mp3",
        isFinal: body?.is_final !== false,
      });

      if (p === "/dev/captioned_speech") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            audio: result.bytes.toString("base64"),
            audio_format: result.format,
            timestamps: result.timestamps,
          }),
        );
      } else {
        res.writeHead(200, {
          "Content-Type": result.mimeType,
          "Content-Length": String(result.bytes.length),
        });
        res.end(result.bytes);
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: `Not found: ${req.method} ${p}` } }));
  } catch (err) {
    console.error("[error]", err);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: err?.message || "Internal synthesis error" } }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[kokoro] Listening on http://${HOST}:${PORT}`);
});
