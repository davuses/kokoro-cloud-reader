import test from "node:test";
import assert from "node:assert/strict";
import { buildAdaptiveBatches } from "../src/shared/chunker.js";
import {
  detectAudioMime,
  normalizeKokoroTimestamps,
  normalizeElevenLabsAlignment,
  alignTimestampsToBatch,
  findCueAtTime,
} from "../src/providers/timestamps.js";

test("detectAudioMime inspects magic bytes accurately", () => {
  assert.equal(detectAudioMime(new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer, "mp3"), "audio/wav");
  assert.equal(detectAudioMime(new Uint8Array([0x4f, 0x67, 0x67, 0x53]).buffer, "mp3"), "audio/ogg");
  assert.equal(detectAudioMime(new Uint8Array([0x49, 0x44, 0x33, 0x04]).buffer, "wav"), "audio/mpeg");
  assert.equal(detectAudioMime(new Uint8Array([0x00, 0x00, 0x00, 0x00]).buffer, "opus"), "audio/ogg");
});

test("normalizeElevenLabsAlignment merges character arrays into word timestamps", () => {
  const text = "Hello world!";
  const chars = [...text];
  const starts = chars.map((_, i) => i * 0.05);
  const ends = chars.map((_, i) => (i + 1) * 0.05);
  const words = normalizeElevenLabsAlignment({
    characters: chars,
    character_start_times_seconds: starts,
    character_end_times_seconds: ends,
  });
  assert.equal(words.length, 2);
  assert.equal(words[0].word, "Hello");
  assert.ok(Math.abs(words[0].start - 0.0) < 1e-6);
  assert.ok(Math.abs(words[0].end - 0.25) < 1e-6);
  assert.equal(words[1].word, "world!");
  assert.ok(Math.abs(words[1].start - 0.30) < 1e-6);
  assert.ok(Math.abs(words[1].end - 0.60) < 1e-6);
});

test("alignTimestampsToBatch maps word timings accurately across stripped citations and multiple blocks", () => {
  const blocks = [
    { kind: "heading", text: "Intro" },
    { kind: "paragraph", text: "Mobile browsers[12] throttle timers quickly." },
    { kind: "paragraph", text: "Prefetching keeps audio smooth." },
  ];
  const { batches } = buildAdaptiveBatches(blocks, { adaptive: true });
  // Batch 1 groups both prose paragraphs
  const batch = batches[1];
  assert.equal(batch.segments.length, 2);

  const rawKokoro = normalizeKokoroTimestamps([
    { word: "", start_time: 0.0, end_time: 0.05 }, // pause token ignored
    { word: "Mobile", start_time: 0.05, end_time: 0.30 },
    { word: "browsers", start_time: 0.32, end_time: 0.65 },
    { word: "throttle", start_time: 0.68, end_time: 0.95 },
    { word: "timers", start_time: 0.98, end_time: 1.25 },
    { word: "quickly.", start_time: 1.28, end_time: 1.60 },
    { word: "Prefetching", start_time: 1.70, end_time: 2.10 },
    { word: "keeps", start_time: 2.12, end_time: 2.35 },
    { word: "audio", start_time: 2.38, end_time: 2.65 },
    { word: "smooth.", start_time: 2.68, end_time: 3.00 },
  ]);

  const cues = alignTimestampsToBatch(rawKokoro, batch);
  assert.equal(cues.length, 9);

  // Verify "throttle" skipped past "[12]" in original block 1 DOM text!
  const throttleCue = cues.find((c) => c.word === "throttle");
  assert.equal(throttleCue.blockIdx, 1);
  assert.equal(blocks[1].text.slice(throttleCue.domStart, throttleCue.domEnd), "throttle");

  // Verify "Prefetching" mapped into block 2 cleanly!
  const prefetchCue = cues.find((c) => c.word === "Prefetching");
  assert.equal(prefetchCue.blockIdx, 2);
  assert.equal(blocks[2].text.slice(prefetchCue.domStart, prefetchCue.domEnd), "Prefetching");

  // Binary search finds cue at midpoint & sticky inter-word gap
  const hit = findCueAtTime(cues, 1.85);
  assert.equal(hit.cue.word, "Prefetching");
  const gapHit = findCueAtTime(cues, 0.31);
  assert.equal(gapHit.cue.word, "Mobile");
});
