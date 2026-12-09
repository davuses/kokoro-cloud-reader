import test from "node:test";
import assert from "node:assert/strict";
import {
  splitSentences,
  chunkText,
  buildSpeechMapping,
  toSpeechText,
  buildAdaptiveBatches,
  computeInterBatchPauseMs,
} from "../src/shared/chunker.js";
import {
  DEFAULT_SETTINGS,
  composeKokoroVoice,
  estimateCost,
  exportConfigJson,
  parseConfigJson,
} from "../src/shared/settings.js";

test("splitSentences respects abbreviations, decimals, initials, and splits cleanly after decades like 1980s.", () => {
  const s = "Dr. J. K. Rowling published 3.14 editions in the U.S. in the 1980s. It sold out fast!";
  const spans = splitSentences(s);
  assert.equal(spans.length, 2);
  assert.equal(s.slice(spans[0].start, spans[0].end), "Dr. J. K. Rowling published 3.14 editions in the U.S. in the 1980s.");
  assert.equal(s.slice(spans[1].start, spans[1].end), "It sold out fast!");
});

test("buildSpeechMapping strips citations & parenthesized URLs while keeping exact raw offsets", () => {
  const raw = "Firefox Android[12] runs Gecko (https://mozilla.org/en-US/firefox/) smoothly in [2026].";
  const { speechText, speechToRaw } = buildSpeechMapping(raw, { skipCitations: true });
  assert.equal(speechText, "Firefox Android runs Gecko smoothly in [2026].");
  assert.equal(speechToRaw.length, speechText.length);
  // Check word "smoothly" maps back to exact raw index
  const idx = speechText.indexOf("smoothly");
  assert.equal(raw.slice(speechToRaw[idx].start, speechToRaw[idx + 7].end), "smoothly");
});

test("toSpeechText converts bare URLs to readable hostnames", () => {
  const spoken = toSpeechText("Read the docs at https://www.example.com/some/deep/path today");
  assert.equal(spoken, "Read the docs at example dot com today.");
});

test("buildAdaptiveBatches keeps Batch 0 short for fast TTFA and groups later sentences into ~350-500 char batches", () => {
  const blocks = [
    { kind: "heading", text: "Cloud Audio Architecture" },
    {
      kind: "paragraph",
      text: "First paragraph opens with a concise lead sentence for rapid startup. Then a second sentence expands on mobile network behavior on cellular links. A third sentence explains how lookahead buffering avoids pauses when the phone screen locks.",
    },
    {
      kind: "paragraph",
      text: "Short follow-up paragraph adds more context about Android MediaSession controls. Bluetooth buttons trigger next and previous cleanly without waking the display.",
    },
    { kind: "heading", text: "Cost Guardrails" },
    {
      kind: "paragraph",
      text: "Local caching prevents paying twice when you rewind a passage or switch to Reader Tab.",
    },
  ];

  const { sentences, batches, totalChars } = buildAdaptiveBatches(blocks, { adaptive: true });
  assert.ok(sentences.length >= 6);
  // Batch 0 is the first heading alone (fast TTFA)
  assert.equal(batches[0].segments.length, 1);
  assert.equal(batches[0].kind, "heading");
  assert.equal(batches[0].rawText, "Cloud Audio Architecture");

  // Middle prose sentences across paragraphs 1 & 2 get grouped into compact ~260-300 char batches
  const proseBatches = batches.filter((b) => b.kind === "paragraph" && b.index > 0 && b.index < batches.length - 1);
  assert.ok(proseBatches.length >= 1);
  assert.ok(proseBatches.some((b) => b.segments.length >= 2), "Expected multi-sentence grouping");
  assert.ok(proseBatches.every((b) => b.charCount <= 315), "Batch exceeded hard cap");

  // Second heading stands alone (never merged into adjacent prose)
  const heading2 = batches.find((b) => b.rawText === "Cost Guardrails");
  assert.ok(heading2);
  assert.equal(heading2.segments.length, 1);
  assert.ok(totalChars > 200);
});

test("buildAdaptiveBatches splits an over-long opening sentence for low TTFA without synthetic period", () => {
  const longOpening =
    "When designing a mobile text-to-speech reader for Firefox on Android over variable cellular connections, splitting the very first sentence at a natural clause boundary ensures the user hears audio rapidly, while subsequent batches group sentences for smooth cadence.";
  const { batches } = buildAdaptiveBatches([{ kind: "paragraph", text: longOpening }], { adaptive: true, firstMax: 160 });
  assert.ok(batches[0].rawText.length <= 160, `Expected <= 160 chars, got ${batches[0].rawText.length}`);
  assert.equal(batches[0].isFinal, false);
  assert.ok(!batches[0].speechText.endsWith("."), `Non-final Batch 0 must not end with synthetic period: ${batches[0].speechText}`);
  assert.ok(batches.length >= 2);
});

test("buildAdaptiveBatches with adaptive=false keeps strict 1-sentence batches", () => {
  const blocks = [
    { kind: "paragraph", text: "Sentence one is completely clear. Sentence two follows right after. Sentence three wraps up." },
  ];
  const { sentences, batches } = buildAdaptiveBatches(blocks, { adaptive: false });
  assert.equal(batches.length, sentences.length);
  assert.ok(batches.every((b) => b.segments.length === 1));
});

test("settings helpers: Kokoro voice blending, cost estimator, and redacted JSON round-trip", () => {
  assert.equal(composeKokoroVoice("af_heart", "", 0.5), "af_heart");
  assert.equal(composeKokoroVoice("af_heart", "af_bella", 0.3), "af_heart(70)+af_bella(30)");
  assert.equal(estimateCost({ costPer1MChars: 0 }, 10000).label, "Self-hosted");
  assert.equal(estimateCost({ costPer1MChars: 15 }, 4000).label, "~$0.06");

  const withSecret = {
    ...DEFAULT_SETTINGS,
    profiles: DEFAULT_SETTINGS.profiles.map((p) => (p.id === "openai-tts" ? { ...p, apiKey: "sk-secret-123" } : p)),
  };
  const redactedJson = exportConfigJson(withSecret, { includeKeys: false });
  assert.ok(!redactedJson.includes("sk-secret-123"));
  // Importing redacted template over existing settings must preserve existing API key!
  const imported = parseConfigJson(redactedJson, withSecret);
  assert.equal(imported.profiles.find((p) => p.id === "openai-tts").apiKey, "sk-secret-123");
});

test("computeInterBatchPauseMs differentiates heading, paragraph, sentence, and clause beats and scales as 1/speed", () => {
  const heading = { kind: "heading", blockIdx: 0, lastBlockIdx: 0, endsBlock: true, isFinal: true };
  const p1a = { kind: "paragraph", blockIdx: 1, lastBlockIdx: 1, endsBlock: false, isFinal: true };
  const p1b = { kind: "paragraph", blockIdx: 1, lastBlockIdx: 1, endsBlock: true, isFinal: true };
  const p2 = { kind: "paragraph", blockIdx: 2, lastBlockIdx: 2, endsBlock: true, isFinal: true };
  const clauseComma = { kind: "paragraph", blockIdx: 1, lastBlockIdx: 1, endsBlock: false, isFinal: false, rawText: "Opening clause," };
  const clauseSpace = { kind: "paragraph", blockIdx: 1, lastBlockIdx: 1, endsBlock: false, isFinal: false, rawText: "Opening clause" };

  assert.equal(computeInterBatchPauseMs(heading, p1a, 1.0), 730);
  assert.equal(computeInterBatchPauseMs(p1a, p1b, 1.0), 430);
  assert.equal(computeInterBatchPauseMs(p1b, p2, 1.0), 650);
  assert.equal(computeInterBatchPauseMs(p2, heading, 1.0), 730);
  assert.equal(computeInterBatchPauseMs(clauseComma, p1b, 1.0), 290);
  assert.equal(computeInterBatchPauseMs(clauseSpace, p1b, 1.0), 30);
  // Faster playback scales proportionally as 1/speed minus 30ms trim pad
  assert.equal(computeInterBatchPauseMs(p1b, p2, 1.5), Math.round(680 / 1.5 - 30));
});
