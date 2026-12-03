// Audio MIME detection, base64 decoding, and word-timestamp normalization & DOM offset alignment.

export function arrayBufferToBase64(arrayBuffer) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer || 0);
  if (!bytes.byteLength) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "");
  if (!clean) return new ArrayBuffer(0);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(clean, "base64");
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/** Detect actual audio MIME from magic bytes, falling back to requested format. */
export function detectAudioMime(arrayBuffer, fallbackFormat = "mp3") {
  const u8 = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer || 0);
  if (u8.length >= 4) {
    // RIFF....WAVE
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return "audio/wav";
    // OggS (Opus/Vorbis)
    if (u8[0] === 0x4f && u8[1] === 0x67 && u8[2] === 0x67 && u8[3] === 0x53) return "audio/ogg";
    // fLaC
    if (u8[0] === 0x66 && u8[1] === 0x4c && u8[2] === 0x61 && u8[3] === 0x43) return "audio/flac";
    // ID3 or MPEG frame sync
    if (
      (u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33) ||
      (u8[0] === 0xff && (u8[1] & 0xe0) === 0xe0)
    ) {
      return "audio/mpeg";
    }
    // WebM/Matroska
    if (u8[0] === 0x1a && u8[1] === 0x45 && u8[2] === 0xdf && u8[3] === 0xa3) return "audio/webm";
  }
  const fmt = String(fallbackFormat || "mp3").toLowerCase();
  if (fmt.includes("wav") || fmt.includes("pcm")) return "audio/wav";
  if (fmt.includes("opus") || fmt.includes("ogg")) return "audio/ogg";
  if (fmt.includes("flac")) return "audio/flac";
  return "audio/mpeg";
}

/** Normalize Kokoro-FastAPI `/dev/captioned_speech` timestamps into `[{ word, start, end }]`. */
export function normalizeKokoroTimestamps(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return null;
  const out = [];
  for (const item of rawList) {
    const word = String(item?.word ?? "").trim();
    const start = Number(item?.start_time ?? item?.start);
    const end = Number(item?.end_time ?? item?.end);
    if (!word || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    out.push({ word, start, end });
  }
  return out.length ? out : null;
}

/**
 * Merge ElevenLabs character-level alignment arrays into word-level `{ word, start, end }` spans.
 * @param {{ characters?: string[], character_start_times_seconds?: number[], character_end_times_seconds?: number[] }} alignment
 */
export function normalizeElevenLabsAlignment(alignment) {
  const chars = alignment?.characters;
  const starts = alignment?.character_start_times_seconds;
  const ends = alignment?.character_end_times_seconds;
  if (!Array.isArray(chars) || !Array.isArray(starts) || !Array.isArray(ends) || !chars.length) return null;

  const n = Math.min(chars.length, starts.length, ends.length);
  const words = [];
  let buf = "";
  let wStart = null;
  let wEnd = null;

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed && Number.isFinite(wStart) && Number.isFinite(wEnd) && wEnd > wStart) {
      words.push({ word: trimmed, start: wStart, end: wEnd });
    }
    buf = "";
    wStart = null;
    wEnd = null;
  };

  for (let i = 0; i < n; i++) {
    const ch = String(chars[i] ?? "");
    const st = Number(starts[i]);
    const en = Number(ends[i]);
    if (!ch || /^\s+$/.test(ch)) {
      flush();
      continue;
    }
    if (wStart === null && Number.isFinite(st)) wStart = st;
    if (Number.isFinite(en)) wEnd = en;
    buf += ch;
  }
  flush();
  return words.length ? words : null;
}

function normToken(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/**
 * Align normalized `{ word, start, end }` timestamps back to exact DOM block/offset coordinates
 * inside an Adaptive Batch (even across stripped citations/URLs and multi-sentence/multi-block batches).
 *
 * @param {Array<{word:string, start:number, end:number}>|null} timestamps
 * @param {{ rawText:string, speechText:string, speechToRaw:Array<{start:number,end:number}>, segments:Array<any> }} batch
 * @returns {Array<{start:number, end:number, word:string, sentenceIdx:number, blockIdx:number, domStart:number, domEnd:number}>|null}
 */
export function alignTimestampsToBatch(timestamps, batch) {
  if (!Array.isArray(timestamps) || !timestamps.length || !batch?.speechText || !batch?.segments?.length) {
    return null;
  }

  // Extract token spans from batch.speechText
  const speechTokens = [];
  const tokenRe = /\S+/g;
  let m;
  while ((m = tokenRe.exec(batch.speechText)) !== null) {
    speechTokens.push({
      raw: m[0],
      norm: normToken(m[0]),
      sStart: m.index,
      sEnd: m.index + m[0].length,
    });
  }
  if (!speechTokens.length) return null;

  const findSegment = (rawStart) => {
    for (const seg of batch.segments) {
      if (rawStart >= seg.batchCharStart && rawStart < seg.batchCharEnd) return seg;
    }
    return batch.segments[batch.segments.length - 1];
  };

  const cues = [];
  let cursor = 0;

  for (const ts of timestamps) {
    const targetNorm = normToken(ts.word);
    if (!targetNorm) continue;

    // Look ahead up to 6 tokens in speechText for exact/substring token match
    let matchedIdx = -1;
    const limit = Math.min(speechTokens.length, cursor + 7);
    for (let i = cursor; i < limit; i++) {
      const cand = speechTokens[i].norm;
      if (!cand) continue;
      if (cand === targetNorm || (targetNorm.length >= 2 && (cand.includes(targetNorm) || targetNorm.includes(cand)))) {
        matchedIdx = i;
        break;
      }
    }
    if (matchedIdx < 0) continue;

    const tok = speechTokens[matchedIdx];
    cursor = matchedIdx + 1;

    const mapStart = batch.speechToRaw?.[tok.sStart];
    const mapEnd = batch.speechToRaw?.[Math.max(tok.sStart, tok.sEnd - 1)];
    if (!mapStart || !mapEnd) continue;

    const rawStart = mapStart.start;
    const rawEnd = Math.max(rawStart + 1, mapEnd.end);
    const seg = findSegment(rawStart);
    const localStart = Math.max(0, rawStart - seg.batchCharStart);
    const localEnd = Math.max(localStart + 1, Math.min(seg.end - seg.start, rawEnd - seg.batchCharStart));

    cues.push({
      start: ts.start,
      end: ts.end,
      word: ts.word,
      sentenceIdx: seg.sentenceIdx,
      blockIdx: seg.blockIdx,
      domStart: seg.start + localStart,
      domEnd: seg.start + localEnd,
    });
  }

  return cues.length ? cues : null;
}

/** Binary search for the active word cue at playback time `timeSec`. */
export function findCueAtTime(cues, timeSec) {
  if (!Array.isArray(cues) || !cues.length) return null;
  let lo = 0;
  let hi = cues.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = cues[mid];
    if (timeSec < c.start) {
      hi = mid - 1;
    } else if (timeSec > c.end) {
      lo = mid + 1;
    } else {
      return { cue: c, index: mid };
    }
  }
  // Keep previous cue sticky during tiny inter-word gaps (up to 180ms) to avoid highlight flicker
  if (hi >= 0 && timeSec - cues[hi].end <= 0.18) {
    return { cue: cues[hi], index: hi };
  }
  return null;
}
