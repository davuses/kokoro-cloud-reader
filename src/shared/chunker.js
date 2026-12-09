// Sentence splitting, citation/URL cleaning with character-exact span alignment,
// and Adaptive Batching (short 1st sentence for fast TTFA -> ~350-500 char multi-sentence batches).

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "sgt", "col", "gen", "rep", "sen", "gov", "lt", "maj", "capt",
  "st", "mt", "ft", "etc", "co", "inc", "ltd", "corp", "dept", "vs", "no", "fig", "figs", "eq", "approx", "est",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "mon", "tue", "tues", "wed", "thu", "thur", "thurs", "fri", "sat", "sun", "e.g", "i.e", "u.s", "u.k", "ph.d", "a.m", "p.m",
]);

const MAX_SENTENCE_CHUNK = 400;
const MIN_MERGE = 40;
const SENTENCE_END = /[.!?…]+["'”’)\]]*/g;

function isAbbreviation(text, endIdx) {
  let i = endIdx - 1;
  while (i >= 0 && /[.!?…"'”’)\]]/.test(text[i])) i--;
  let j = i;
  while (j >= 0 && /[A-Za-z0-9.]/.test(text[j]) && !/\s/.test(text[j])) j--;
  const word = text.slice(j + 1, i + 1).toLowerCase().replace(/\.$/, "");
  if (!word) return false;
  if (ABBREVIATIONS.has(word)) return true;
  if (word.length === 1 && /[a-z]/.test(word)) return true;
  return false;
}

/** Returns sentence spans [{start, end}] for text (end exclusive). */
export function splitSentences(text) {
  const spans = [];
  let start = 0;
  SENTENCE_END.lastIndex = 0;
  let m;
  while ((m = SENTENCE_END.exec(text)) !== null) {
    const end = m.index + m[0].length;
    const punct = m[0][0];
    const next = text.slice(end).match(/^\s*(\S)?/);
    const nextChar = next && next[1];
    const atEnd = end >= text.length || !nextChar;
    if (!atEnd) {
      if (!/\s/.test(text[end])) continue;
      if (punct === "." && isAbbreviation(text, end)) continue;
      if (punct === "." && /[a-z]/.test(nextChar)) continue;
    }
    spans.push({ start, end });
    start = end;
    if (atEnd) break;
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans
    .map(({ start: s, end: e }) => {
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      return { start: s, end: e };
    })
    .filter((s) => s.end > s.start);
}

/** Split an over-long span at natural pause points. */
export function hardSplit(text, span, maxLen = MAX_SENTENCE_CHUNK) {
  const out = [];
  let { start, end } = span;
  while (end - start > maxLen) {
    const window = text.slice(start, start + maxLen);
    let cut = -1;
    for (const re of [/[;:—–]\s[^;:—–]*$/, /,\s[^,]*$/, /\s\S*$/]) {
      const mm = window.match(re);
      if (mm && mm.index > maxLen * 0.4) {
        cut = mm.index + (re.source.startsWith("\\s") ? 0 : 1);
        break;
      }
    }
    if (cut <= 0) cut = maxLen;
    let e = start + cut;
    while (e > start && /\s/.test(text[e - 1])) e--;
    out.push({ start, end: e });
    start = start + cut;
    while (start < end && /\s/.test(text[start])) start++;
  }
  if (end > start) out.push({ start, end });
  return out;
}

/**
 * Chunk a single block of text into sentence-sized units.
 * @returns {{start:number,end:number,text:string}[]}
 */
export function chunkText(text, maxLen = MAX_SENTENCE_CHUNK) {
  const sentences = splitSentences(text).flatMap((s) => (s.end - s.start > maxLen ? hardSplit(text, s, maxLen) : [s]));
  const chunks = [];
  let cur = null;
  for (const s of sentences) {
    if (cur && cur.end - cur.start < MIN_MERGE && s.end - cur.start <= maxLen) {
      cur.end = s.end;
    } else {
      if (cur) chunks.push(cur);
      cur = { start: s.start, end: s.end };
    }
  }
  if (cur) chunks.push(cur);
  return chunks
    .map((c) => ({ ...c, text: text.slice(c.start, c.end) }))
    .filter((c) => /[\p{L}\p{N}]/u.test(c.text));
}

// Inline citation brackets: [1], [12, 14], [3–5], [citation needed], [note 2], [edit], [a]
const INLINE_CITATION_RE =
  /\s*\[(?:\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*|[a-z]|citation needed|note\s*\d+|clarification needed|verification needed|edit|ref\.?\s*\d*)\]/gi;
const PAREN_URL_RE = /\s*\((?:https?:\/\/|www\.)[^\s)]+\)/gi;
const BARE_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()[\]"']+/gi;

/** Return character-exact replacement spans for stripped citations and URLs. */
export function cleanSpeechSpans(text, { skipCitations = true } = {}) {
  if (!skipCitations) return [];
  const edits = [];
  const addMatch = (re, replacer) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (edits.some((e) => start < e.end && end > e.start)) continue;
      edits.push({ start, end, replace: replacer(m[0]) });
    }
  };
  addMatch(PAREN_URL_RE, () => "");
  addMatch(INLINE_CITATION_RE, () => "");
  addMatch(BARE_URL_RE, (raw) => {
    try {
      const u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
      return u.hostname.replace(/^www\./i, "").replace(/\./g, " dot ");
    } catch {
      return "";
    }
  });
  edits.sort((a, b) => a.start - b.start);
  return edits;
}

/**
 * Clean spoken text AND build a mapping array `speechToRaw[i] -> { start, end }`
 * from every character index in `speechText` back to its raw source span in `text`.
 */
export function buildSpeechMapping(text, { skipCitations = true, isFinal = true } = {}) {
  const edits = cleanSpeechSpans(text, { skipCitations });
  const rawChars = [];
  const rawStarts = [];
  const rawEnds = [];

  let cursor = 0;
  for (const e of edits) {
    for (let i = cursor; i < e.start; i++) {
      rawChars.push(text[i]);
      rawStarts.push(i);
      rawEnds.push(i + 1);
    }
    for (let k = 0; k < e.replace.length; k++) {
      rawChars.push(e.replace[k]);
      rawStarts.push(e.start);
      rawEnds.push(e.end);
    }
    cursor = e.end;
  }
  for (let i = cursor; i < text.length; i++) {
    rawChars.push(text[i]);
    rawStarts.push(i);
    rawEnds.push(i + 1);
  }

  // Collapse whitespace & trim while maintaining character-exact raw mapping
  const outChars = [];
  const speechToRaw = [];
  let inSpace = true;
  for (let i = 0; i < rawChars.length; i++) {
    const ch = rawChars[i];
    if (/\s/.test(ch)) {
      if (!inSpace) {
        outChars.push(" ");
        speechToRaw.push({ start: rawStarts[i], end: rawEnds[i] });
        inSpace = true;
      }
    } else {
      outChars.push(ch);
      speechToRaw.push({ start: rawStarts[i], end: rawEnds[i] });
      inSpace = false;
    }
  }
  while (outChars.length && outChars[outChars.length - 1] === " ") {
    outChars.pop();
    speechToRaw.pop();
  }

  let speechText = outChars.join("");
  if (speechText && !/[.!?…:;,]["'”’)\]]*$/.test(speechText)) {
    const lastMap = speechToRaw[speechToRaw.length - 1] || { start: Math.max(0, text.length - 1), end: text.length };
    speechText += isFinal ? "." : ",";
    speechToRaw.push({ start: lastMap.start, end: lastMap.end });
  }
  return { speechText, speechToRaw };
}

/** Text as sent to the remote TTS API. */
export function toSpeechText(text, { skipCitations = true } = {}) {
  return buildSpeechMapping(text, { skipCitations }).speechText;
}

/**
 * Build sentence units and adaptive TTS batches from extracted blocks.
 * - Batch 0 is kept short (<= firstMax) for fastest time-to-first-audio (TTFA).
 * - Subsequent prose sentences group into ~targetMin..targetMax char batches (up to hardMax)
 *   for smooth prosody, fewer cellular HTTP requests, and rock-solid screen-off playback.
 * - Headings always stand alone so they receive crisp cadence pauses.
 *
 * @param {Array<{text:string, kind?:string, el?:Element}>} blocks
 * @param {object} [opts]
 */
export function buildAdaptiveBatches(
  blocks,
  {
    adaptive = true,
    firstMax = 100,
    rampMax = 140,
    targetMax = 260,
    hardMax = 400,
    skipCitations = true,
  } = {},
) {
  const sentences = [];
  blocks.forEach((b, blockIdx) => {
    const kind = b.kind || (/^H[1-6]$/.test(b.el?.tagName || "") ? "heading" : b.el?.tagName === "P" ? "paragraph" : "other");
    const list = chunkText(b.text, MAX_SENTENCE_CHUNK);
    list.forEach((c, ci) => {
      sentences.push({
        index: sentences.length,
        blockIdx,
        start: c.start,
        end: c.end,
        text: c.text,
        kind,
        isBlockEnd: ci === list.length - 1,
      });
    });
  });

  // If sentence 0 is longer than firstMax and adaptive is on, split just sentence 0 at a clause boundary for fast TTFA.
  if (adaptive && sentences.length > 0 && sentences[0].text.length > firstMax) {
    const s0 = sentences[0];
    const parts = hardSplit(s0.text, { start: 0, end: s0.text.length }, firstMax);
    if (parts.length > 1) {
      const expanded = parts.map((p, idx) => ({
        index: idx,
        blockIdx: s0.blockIdx,
        start: s0.start + p.start,
        end: s0.start + p.end,
        text: s0.text.slice(p.start, p.end),
        kind: s0.kind,
        isBlockEnd: idx === parts.length - 1 ? s0.isBlockEnd : false,
        isFinal: idx === parts.length - 1,
      }));
      sentences.splice(0, 1, ...expanded);
      sentences.forEach((s, idx) => {
        s.index = idx;
      });
    }
  }

  const batches = [];
  let curGroup = [];
  let curLen = 0;

  const flush = () => {
    if (!curGroup.length) return;
    const segments = [];
    const pieces = [];
    let offset = 0;
    for (let i = 0; i < curGroup.length; i++) {
      const s = curGroup[i];
      if (i > 0) {
        pieces.push(" ");
        offset += 1;
      }
      const segStart = offset;
      pieces.push(s.text);
      offset += s.text.length;
      segments.push({
        sentenceIdx: s.index,
        blockIdx: s.blockIdx,
        start: s.start,
        end: s.end,
        text: s.text,
        batchCharStart: segStart,
        batchCharEnd: offset,
      });
    }
    const rawText = pieces.join("");
    const isFinal = curGroup[curGroup.length - 1]?.isFinal !== false;
    const { speechText, speechToRaw } = buildSpeechMapping(rawText, { skipCitations, isFinal });
    if (speechText && /[\p{L}\p{N}]/u.test(speechText)) {
      batches.push({
        index: batches.length,
        sentenceIndices: curGroup.map((s) => s.index),
        segments,
        rawText,
        speechText,
        speechToRaw,
        charCount: speechText.length,
        blockIdx: curGroup[0].blockIdx,
        lastBlockIdx: curGroup[curGroup.length - 1].blockIdx,
        endsBlock: Boolean(curGroup[curGroup.length - 1].isBlockEnd),
        isFinal,
        kind: curGroup[0].kind,
      });
    }
    curGroup = [];
    curLen = 0;
  };

  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i];
    // Non-adaptive mode: strict 1 sentence per batch
    if (!adaptive) {
      curGroup = [s];
      flush();
      continue;
    }
    // Batch 0 is always solo for minimal TTFA
    if (batches.length === 0 && curGroup.length === 0) {
      curGroup = [s];
      flush();
      continue;
    }
    // Headings always stand alone
    if (s.kind === "heading") {
      flush();
      curGroup = [s];
      flush();
      continue;
    }
    // Ramp Batch 1 at a compact size (~140 chars) so it finishes while short Batch 0 plays,
    // then Batches 2..N target ~260 chars (1:1 with a single Kokoro inference call — zero server double-splitting).
    const batchTarget = batches.length === 1 ? Math.min(rampMax, targetMax) : targetMax;
    const batchHard = batches.length === 1 ? Math.min(rampMax + 60, hardMax) : hardMax;
    const projected = curLen + (curGroup.length ? 1 : 0) + s.text.length;
    if (curGroup.length > 0 && projected > batchTarget) {
      // Allow slight overflow up to batchHard ONLY if the current batch is still small
      if (curLen < batchTarget * 0.55 && projected <= batchHard) {
        curGroup.push(s);
        curLen = projected;
        flush();
      } else {
        flush();
        curGroup = [s];
        curLen = s.text.length;
      }
    } else {
      curGroup.push(s);
      curLen = projected;
      if (curLen >= batchTarget) flush();
    }
  }
  flush();

  const totalChars = batches.reduce((acc, b) => acc + b.charCount, 0);
  return { sentences, batches, totalChars };
}

/**
 * Compute extra inter-batch silence (ms) layered on top of the server's 30 ms (2 x 15 ms) RMS trim pad:
 *  - After/before a heading: 760 ms total at 1.0x (~730 ms extra)
 *  - Across a paragraph/block boundary: 680 ms total at 1.0x (~650 ms extra)
 *  - Between sentences in the same paragraph: 460 ms total at 1.0x (~430 ms extra)
 *  - Across a non-final mid-sentence clause split: 370 ms strong / 320 ms comma / 60 ms space at 1.0x
 * Scales proportionally as 1 / speed (matching Timbre's calibrated pause engine).
 */
export function computeInterBatchPauseMs(curBatch, nextBatch, speed = 1.0) {
  if (!curBatch || !nextBatch) return 0;
  const TRIM_PAD_TOTAL_MS = 30;
  let targetMs = 460;
  if (curBatch.isFinal === false) {
    const trimmed = String(curBatch.rawText || "").trimEnd().replace(/["'”’)\]]+$/, "");
    if (/[;:—–]$/.test(trimmed)) targetMs = 370;
    else if (trimmed.endsWith(",")) targetMs = 320;
    else targetMs = 60;
  } else if (curBatch.kind === "heading" || nextBatch.kind === "heading") {
    targetMs = 760;
  } else {
    const curLastBlock = curBatch.lastBlockIdx ?? curBatch.blockIdx;
    if (curBatch.endsBlock || (curLastBlock != null && nextBatch.blockIdx != null && curLastBlock !== nextBatch.blockIdx)) {
      targetMs = 680;
    }
  }
  const safeSpeed = Math.max(0.5, Math.min(2.5, Number(speed) || 1.0));
  return Math.max(0, Math.round(targetMs / safeSpeed - TRIM_PAD_TOTAL_MS));
}
