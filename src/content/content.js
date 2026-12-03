// Kokoro Cloud Reader — Content Script (Mobile-First Firefox Android + Desktop)
// Manages article extraction, adaptive batching, CSS.highlights sentence+word sync,
// Shadow DOM floating edge trigger, bottom selection pill, and thumb-friendly bottom mini-player.
import { ext, MSG } from "../shared/protocol.js";
import {
  DEFAULT_SETTINGS,
  getSettings,
  saveSettings,
  getActiveProfile,
  isProfileConfigured,
  onSettingsChanged,
  estimateCost,
} from "../shared/settings.js";
import { buildAdaptiveBatches } from "../shared/chunker.js";
import { createExtractor, rangeForNodes, rangeForSlice } from "../shared/extractor.js";
import { RemoteAudioPlayer } from "../shared/audio-player.js";

const HOST_TAG = "kokoro-cloud-ui";
const HL_CURRENT = "kcr-current";
const HL_BLOCK = "kcr-block";
const HL_WORD = "kcr-word";
const HL_CURRENT_DARK = "kcr-current-dark";
const HL_BLOCK_DARK = "kcr-block-dark";
const HL_WORD_DARK = "kcr-word-dark";
const SPEED_STEPS = [0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

{
  const prev = window.__kokoroCloudInstance;
  let alive = false;
  try {
    alive = Boolean(prev && prev.alive());
  } catch {}
  if (!alive) {
    try {
      prev?.teardown?.();
    } catch {}
    main();
  }
}

function main() {
  const ac = new AbortController();
  const { signal } = ac;
  const isAlive = () => {
    try {
      return Boolean(ext.runtime?.id);
    } catch {
      return false;
    }
  };

  let settings = { ...DEFAULT_SETTINGS };
  let docModel = null; // { blocks, sentences, batches, totalChars }
  let currentHighlightSentenceIdx = -1;
  let userScrolledAway = false;
  let lastAutoScrollAt = 0;
  let triggerDismissedForPage = false;
  let profileTrayOpen = false;
  let selectionDebounce = null;
  let lastPageMeta = null;

  const currentDomain = (() => {
    try {
      return window.location.hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      return "";
    }
  })();

  const clearHighlights = () => {
    currentHighlightSentenceIdx = -1;
    try {
      CSS.highlights?.delete(HL_CURRENT);
      CSS.highlights?.delete(HL_BLOCK);
      CSS.highlights?.delete(HL_WORD);
      CSS.highlights?.delete(HL_CURRENT_DARK);
      CSS.highlights?.delete(HL_BLOCK_DARK);
      CSS.highlights?.delete(HL_WORD_DARK);
    } catch {}
  };

  const clearWordHighlight = () => {
    try {
      CSS.highlights?.delete(HL_WORD);
      CSS.highlights?.delete(HL_WORD_DARK);
    } catch {}
  };

  const player = new RemoteAudioPlayer({
    allowFrameFallback: true,
    onState: (state) => {
      if (state.status === "idle" || state.status === "done") {
        clearHighlights();
        userScrolledAway = false;
      }
      renderUi(state);
    },
    onWordCue: ({ batchIdx, cue, batch }) => {
      if (!docModel || !batch) {
        clearHighlights();
        return;
      }
      applyHighlights(batch, cue, batchIdx);
    },
  });

  const instance = {
    alive: isAlive,
    teardown() {
      ac.abort();
      clearTimeout(selectionDebounce);
      player.destroy();
      clearHighlights();
      document.querySelectorAll(HOST_TAG).forEach((n) => n.remove());
    },
  };
  window.__kokoroCloudInstance = instance;

  // =====================================================================
  // Surface polarity & Highlight rendering
  // =====================================================================
  function isDarkSurface(el) {
    const start = el?.nodeType === Node.ELEMENT_NODE ? el : el?.parentElement;
    let n = start;
    while (n) {
      const bg = getComputedStyle(n).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) {
        const alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
        if (alpha > 0.15) {
          const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
          return lum < 128;
        }
      }
      n = n.parentElement;
    }
    if (start) {
      const fg = getComputedStyle(start).color;
      const m = fg && fg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const fgLum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
        return fgLum > 140;
      }
    }
    return false;
  }

  function scrollRangeIntoView(range) {
    if (!settings.autoScroll || userScrolledAway || !range) return;
    try {
      const rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return;
      const vh = window.innerHeight || 800;
      const topSafe = vh * 0.14;
      const bottomSafe = vh * 0.64; // leave room for bottom mobile mini-player
      if (rect.top < topSafe || rect.bottom > bottomSafe) {
        lastAutoScrollAt = Date.now();
        const targetY = window.scrollY + rect.top - vh * 0.28;
        window.scrollTo({ top: Math.max(0, targetY), behavior: "smooth" });
      }
    } catch {}
  }

  function applyHighlights(batch, cue) {
    if (!settings.highlight || !docModel || typeof Highlight === "undefined" || !CSS.highlights) {
      clearHighlights();
      return;
    }

    const activeSeg =
      (cue && batch.segments.find((s) => s.sentenceIdx === cue.sentenceIdx)) ||
      batch.segments[0];
    const primaryBlock = docModel.blocks[activeSeg.blockIdx];
    if (!primaryBlock) return;
    const dark = isDarkSurface(primaryBlock.el);

    // 1. Highlight sentence(s)
    const sentRanges = [];
    if (cue) {
      // Exact active sentence inside the batch!
      const r = rangeForSlice(primaryBlock, activeSeg.start, activeSeg.end);
      if (r) sentRanges.push(r);
    } else {
      // Non-timestamped provider (e.g. OpenAI): highlight all sentences in active batch cleanly
      for (const seg of batch.segments) {
        const b = docModel.blocks[seg.blockIdx];
        const r = b && rangeForSlice(b, seg.start, seg.end);
        if (r) sentRanges.push(r);
      }
    }

    if (sentRanges.length) {
      CSS.highlights.delete(dark ? HL_CURRENT : HL_CURRENT_DARK);
      CSS.highlights.set(dark ? HL_CURRENT_DARK : HL_CURRENT, new Highlight(...sentRanges));
      try {
        const br = rangeForNodes(primaryBlock);
        CSS.highlights.delete(dark ? HL_BLOCK : HL_BLOCK_DARK);
        CSS.highlights.set(dark ? HL_BLOCK_DARK : HL_BLOCK, new Highlight(br));
      } catch {}

      if (activeSeg.sentenceIdx !== currentHighlightSentenceIdx) {
        currentHighlightSentenceIdx = activeSeg.sentenceIdx;
        scrollRangeIntoView(sentRanges[0]);
      }
    }

    // 2. Highlight active word if timestamped cue is present and enabled
    if (cue && settings.wordHighlight) {
      const wb = docModel.blocks[cue.blockIdx];
      const wr = wb && rangeForSlice(wb, cue.domStart, cue.domEnd);
      if (wr) {
        CSS.highlights.delete(dark ? HL_WORD : HL_WORD_DARK);
        CSS.highlights.set(dark ? HL_WORD_DARK : HL_WORD, new Highlight(wr));
      }
    } else {
      clearWordHighlight();
    }
  }

  function markUserScrolled() {
    const st = player.getState();
    if (!st.active || Date.now() - lastAutoScrollAt < 650) return;
    if (!userScrolledAway) {
      userScrolledAway = true;
      renderUi(st);
    }
  }
  window.addEventListener("wheel", markUserScrolled, { passive: true, signal });
  window.addEventListener("touchmove", markUserScrolled, { passive: true, signal });

  // =====================================================================
  // Article extraction helpers
  // =====================================================================
  function extractDoc({ mode = null, selectionOnly = false } = {}) {
    const extractor = createExtractor(document, {
      hostTag: HOST_TAG,
      readCode: Boolean(settings.readCode),
      skipCitations: settings.skipCitations !== false,
    });
    const blocks = selectionOnly
      ? extractor.extractSelection()
      : extractor.extractPage(mode || settings.extraction || "smart");
    if (!blocks || !blocks.length) return null;
    const { sentences, batches, totalChars } = buildAdaptiveBatches(blocks, {
      adaptive: settings.adaptiveChunking !== false,
      skipCitations: settings.skipCitations !== false,
    });
    if (!batches.length) return null;
    return { blocks, sentences, batches, totalChars, extractor };
  }

  async function startReading({ selectionOnly = false, mode = null, startIdx = 0 } = {}) {
    settings = await getSettings();
    const extracted = extractDoc({ mode, selectionOnly });
    if (!extracted) {
      showToast(selectionOnly ? "Select a sentence or paragraph first." : "No readable article text found on this page.");
      return { ok: false, error: "No readable text found" };
    }
    docModel = extracted;
    userScrolledAway = false;
    profileTrayOpen = false;
    hideSelectionPill();

    const profile = getActiveProfile(settings);
    await player.start({
      batches: extracted.batches,
      title: document.title || currentDomain || "Web Article",
      siteName: currentDomain || "Firefox",
      totalChars: extracted.totalChars,
      profile,
      settings,
      startIdx,
    });
    return { ok: true, state: player.getState() };
  }

  async function openInReaderTab() {
    settings = await getSettings();
    const currentState = player.getState();
    const source = docModel || extractDoc();
    if (!source) {
      showToast("No readable article found for Reader Tab.");
      return { ok: false };
    }
    const startBatchIdx = currentState.active ? currentState.batchIdx : 0;
    const article = source.extractor.serializeForReader(source.blocks, {
      title: document.title,
      url: window.location.href,
      startBatchIdx,
    });
    player.stop();
    const res = await ext.runtime.sendMessage({ type: MSG.OPEN_READER_TAB, article });
    return res;
  }

  // =====================================================================
  // Shadow DOM Mobile-First UI (Edge Trigger + Selection Pill + Mini-Player)
  // =====================================================================
  const host = document.createElement(HOST_TAG);
  host.style.cssText = "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;";
  const shadow = host.attachShadow({ mode: "open" });

  shadow.innerHTML = `
    <style>
      :host {
        --kcr-bg: #14171d;
        --kcr-bg-elev: #1c2028;
        --kcr-border: rgba(255, 255, 255, 0.14);
        --kcr-ink: #f4f5f7;
        --kcr-muted: #a6adb9;
        --kcr-accent: #ef5a38;
        --kcr-accent-hover: #f57052;
        --kcr-warn-bg: rgba(245, 158, 11, 0.22);
        --kcr-warn-ink: #fcd34d;
        --kcr-err-bg: #2a1619;
        --kcr-err-ink: #fca5a5;
        --kcr-font: "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        --kcr-safe-b: env(safe-area-inset-bottom, 0px);
        font-family: var(--kcr-font);
      }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      button {
        font-family: inherit;
        border: 0;
        background: transparent;
        color: inherit;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        touch-action: manipulation;
      }

      /* Floating Edge Trigger */
      .edge-trigger {
        pointer-events: auto;
        position: fixed;
        right: 0;
        top: 72%;
        transform: translateY(-50%);
        width: 46px;
        height: 48px;
        border-radius: 16px 0 0 16px;
        background: var(--kcr-bg);
        border: 1px solid var(--kcr-border);
        border-right: 0;
        color: var(--kcr-ink);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.36);
        display: flex;
        align-items: center;
        justify-content: center;
        transition: transform 170ms cubic-bezier(0.22, 1, 0.36, 1), background 150ms ease;
        user-select: none;
        touch-action: none;
      }
      .edge-trigger.left {
        left: 0;
        right: auto;
        border-radius: 0 16px 16px 0;
        border-right: 1px solid var(--kcr-border);
        border-left: 0;
      }
      .edge-trigger:active {
        transform: translateY(-50%) scale(0.94);
      }
      .edge-dot {
        width: 30px;
        height: 30px;
        border-radius: 999px;
        background: var(--kcr-accent);
        color: #fff;
        display: grid;
        place-items: center;
      }

      /* Selection Toast Pill (bottom-docked so it never collides with Android Copy/Share menu) */
      .sel-pill {
        pointer-events: auto;
        position: fixed;
        left: 50%;
        bottom: calc(18px + var(--kcr-safe-b));
        transform: translateX(-50%);
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 5px 6px 5px 12px;
        border-radius: 999px;
        background: var(--kcr-bg);
        border: 1px solid var(--kcr-border);
        color: var(--kcr-ink);
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
        max-width: calc(100vw - 24px);
      }
      .sel-play {
        display: flex;
        align-items: center;
        gap: 8px;
        min-height: 38px;
        padding: 0 10px 0 4px;
        font-size: 13px;
        font-weight: 600;
        color: var(--kcr-ink);
        white-space: nowrap;
      }
      .sel-play-dot {
        width: 26px;
        height: 26px;
        border-radius: 999px;
        background: var(--kcr-accent);
        display: grid;
        place-items: center;
        color: #fff;
        flex: 0 0 auto;
      }
      .sel-close {
        width: 34px;
        height: 34px;
        border-radius: 999px;
        color: var(--kcr-muted);
        display: grid;
        place-items: center;
      }

      /* Transient Toast */
      .toast {
        pointer-events: auto;
        position: fixed;
        left: 50%;
        bottom: calc(20px + var(--kcr-safe-b));
        transform: translateX(-50%);
        background: var(--kcr-bg);
        color: var(--kcr-ink);
        border: 1px solid var(--kcr-border);
        border-radius: 12px;
        padding: 10px 14px;
        font-size: 13px;
        font-weight: 500;
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.42);
        max-width: calc(100vw - 24px);
      }

      /* Thumb-Friendly Bottom Mini-Player */
      .player {
        pointer-events: auto;
        position: fixed;
        left: 50%;
        bottom: calc(10px + var(--kcr-safe-b));
        transform: translateX(-50%);
        width: min(460px, calc(100vw - 16px));
        background: var(--kcr-bg);
        color: var(--kcr-ink);
        border: 1px solid var(--kcr-border);
        border-radius: 18px;
        box-shadow: 0 18px 44px rgba(0, 0, 0, 0.48), inset 0 1px 0 rgba(255, 255, 255, 0.08);
        overflow: hidden;
      }
      .progress-wrap {
        width: 100%;
        padding: 12px 14px 10px;
        cursor: pointer;
      }
      .progress-track {
        width: 100%;
        height: 5px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.14);
        overflow: hidden;
      }
      .progress-fill {
        height: 100%;
        width: 0%;
        background: var(--kcr-accent);
        border-radius: 999px;
        transition: width 200ms ease;
      }
      .meta-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 2px 14px 4px;
        font-size: 12px;
      }
      .meta-left {
        display: flex;
        align-items: center;
        gap: 6px;
        min-width: 0;
      }
      .profile-chip {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 3px 8px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.09);
        color: var(--kcr-ink);
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
        max-width: 150px;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .status-text {
        color: var(--kcr-muted);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .status-text.waking {
        color: var(--kcr-warn-ink);
        font-weight: 600;
      }
      .back-btn {
        padding: 4px 9px;
        border-radius: 999px;
        background: rgba(239, 90, 56, 0.22);
        color: #ff9c84;
        font-size: 11px;
        font-weight: 600;
        white-space: nowrap;
      }

      .controls {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 4px 10px 10px;
        gap: 4px;
      }
      .ctrl-group {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .icon-btn {
        min-width: 44px;
        min-height: 44px;
        border-radius: 12px;
        display: grid;
        place-items: center;
        color: var(--kcr-ink);
        transition: background 140ms ease, transform 120ms ease;
      }
      .icon-btn:active {
        transform: scale(0.94);
        background: rgba(255, 255, 255, 0.12);
      }
      .icon-btn.muted {
        color: var(--kcr-muted);
      }
      .play-btn {
        min-width: 48px;
        min-height: 48px;
        border-radius: 999px;
        background: var(--kcr-accent);
        color: #fff;
        display: grid;
        place-items: center;
        box-shadow: 0 4px 14px rgba(239, 90, 56, 0.38);
      }
      .play-btn:active {
        transform: scale(0.95);
        background: var(--kcr-accent-hover);
      }
      .speed-btn {
        min-width: 48px;
        min-height: 44px;
        padding: 0 10px;
        border-radius: 12px;
        background: rgba(255, 255, 255, 0.08);
        font-size: 13px;
        font-weight: 700;
        font-variant-numeric: tabular-nums;
      }

      /* Error / Manual-Only Failover Drawer */
      .error-box {
        margin: 0 10px 10px;
        padding: 10px 12px;
        border-radius: 12px;
        background: var(--kcr-err-bg);
        border: 1px solid rgba(239, 68, 68, 0.28);
        color: var(--kcr-err-ink);
        font-size: 12.5px;
        line-height: 1.4;
      }
      .error-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        margin-top: 8px;
      }
      .pill-action {
        min-height: 36px;
        padding: 0 11px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.14);
        color: #fff;
        font-size: 12px;
        font-weight: 600;
      }
      .pill-action.primary {
        background: var(--kcr-accent);
      }

      /* Inline Profile Switch Tray */
      .profile-tray {
        border-top: 1px solid var(--kcr-border);
        padding: 8px 10px 10px;
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        background: var(--kcr-bg-elev);
      }
      .profile-opt {
        min-height: 36px;
        padding: 0 12px;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.08);
        color: var(--kcr-ink);
        font-size: 12px;
        font-weight: 600;
      }
      .profile-opt.active {
        background: var(--kcr-accent);
        color: #fff;
      }

      /* Desktop hover polish (fine pointer / hover-capable devices only) */
      @media (hover: hover) {
        .edge-trigger:hover {
          background: rgba(24, 24, 30, 0.96);
          transform: translateY(-50%) translateX(-2px);
        }
        .edge-trigger.left:hover {
          transform: translateY(-50%) translateX(2px);
        }
        .progress-wrap:hover .progress-track {
          height: 7px;
          background: rgba(255, 255, 255, 0.22);
        }
        .icon-btn:hover {
          background: rgba(255, 255, 255, 0.11);
          color: var(--kcr-ink);
        }
        .play-btn:hover {
          background: var(--kcr-accent-hover);
          transform: scale(1.04);
        }
        .speed-btn:hover {
          background: rgba(255, 255, 255, 0.15);
        }
        .profile-chip:hover {
          background: rgba(255, 255, 255, 0.16);
        }
        .back-btn:hover {
          background: rgba(239, 90, 56, 0.34);
        }
        .sel-play:hover {
          color: #fff;
        }
        .sel-close:hover {
          background: rgba(255, 255, 255, 0.12);
          color: var(--kcr-ink);
        }
        .pill-action:hover {
          background: rgba(255, 255, 255, 0.22);
        }
        .pill-action.primary:hover {
          background: var(--kcr-accent-hover);
        }
        .profile-opt:hover {
          background: rgba(255, 255, 255, 0.16);
        }
      }
    </style>

    <button class="edge-trigger" id="edgeTrigger" hidden aria-label="Read article aloud" title="Read article aloud">
      <span class="edge-dot">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z"/>
        </svg>
      </span>
    </button>

    <div class="sel-pill" id="selPill" hidden role="region" aria-label="Read selected text">
      <button class="sel-play" id="selPlayBtn">
        <span class="sel-play-dot">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>
        </span>
        <span id="selLabel">Read selection</span>
      </button>
      <button class="sel-close" id="selCloseBtn" aria-label="Dismiss selection button">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>

    <div class="toast" id="toast" hidden role="status"></div>

    <section class="player" id="playerCard" hidden role="region" aria-label="Kokoro Cloud audio player">
      <div class="progress-wrap" id="progressWrap" role="slider" aria-label="Reading progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="progress-track"><div class="progress-fill" id="progressFill"></div></div>
      </div>

      <div class="meta-row">
        <div class="meta-left">
          <button class="profile-chip" id="profileChip" title="Switch TTS profile">GCP Kokoro</button>
          <span class="status-text" id="statusText">0 / 0</span>
        </div>
        <button class="back-btn" id="backBtn" hidden>Back to text</button>
      </div>

      <div class="controls">
        <div class="ctrl-group">
          <button class="speed-btn" id="speedBtn" aria-label="Playback speed" title="Playback speed ([ slower · ] faster)">1.0×</button>
        </div>

        <div class="ctrl-group">
          <button class="icon-btn" id="prevBtn" aria-label="Previous passage" title="Previous passage (←)">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>
          </button>
          <button class="play-btn" id="playBtn" aria-label="Play or pause" title="Play / Pause (Space)">
            <svg id="playIcon" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path id="playIconPath" d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>
          </button>
          <button class="icon-btn" id="nextBtn" aria-label="Next passage" title="Next passage (→)">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M16 6h2v12h-2zM6 18l8.5-6L6 6z"/></svg>
          </button>
        </div>

        <div class="ctrl-group">
          <button class="icon-btn muted" id="readerTabBtn" aria-label="Open in Reader Tab" title="Open in Distraction-Free Reader Tab (Alt+Shift+D)">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5Z"/>
              <path d="M8 7h8M8 11h8M8 15h5"/>
            </svg>
          </button>
          <button class="icon-btn muted" id="closeBtn" aria-label="Stop and close" title="Stop and close (Esc)">
            <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>

      <div class="error-box" id="errorBox" hidden>
        <div id="errorMsg"></div>
        <div class="error-actions" id="errorActions"></div>
      </div>

      <div class="profile-tray" id="profileTray" hidden></div>
    </section>
  `;

  (document.documentElement || document.body).appendChild(host);

  const $ = (id) => shadow.getElementById(id);
  const edgeTrigger = $("edgeTrigger");
  const selPill = $("selPill");
  const selPlayBtn = $("selPlayBtn");
  const selCloseBtn = $("selCloseBtn");
  const selLabel = $("selLabel");
  const toastEl = $("toast");
  const playerCard = $("playerCard");
  const progressWrap = $("progressWrap");
  const progressFill = $("progressFill");
  const profileChip = $("profileChip");
  const statusText = $("statusText");
  const backBtn = $("backBtn");
  const speedBtn = $("speedBtn");
  const prevBtn = $("prevBtn");
  const playBtn = $("playBtn");
  const playIconPath = $("playIconPath");
  const nextBtn = $("nextBtn");
  const readerTabBtn = $("readerTabBtn");
  const closeBtn = $("closeBtn");
  const errorBox = $("errorBox");
  const errorMsg = $("errorMsg");
  const errorActions = $("errorActions");
  const profileTray = $("profileTray");

  let toastTimer = null;
  function showToast(msg) {
    clearTimeout(toastTimer);
    toastEl.textContent = msg;
    toastEl.hidden = false;
    toastTimer = setTimeout(() => {
      toastEl.hidden = true;
    }, 3200);
  }

  function hideSelectionPill() {
    selPill.hidden = true;
  }

  function refreshFloatingTrigger(playerState = player.getState()) {
    const muted = settings.mutedDomains?.includes(currentDomain);
    const shouldShow =
      Boolean(settings.floatingTrigger) &&
      !muted &&
      !triggerDismissedForPage &&
      !playerState.active &&
      (lastPageMeta?.totalChars || 0) >= 220;

    edgeTrigger.hidden = !shouldShow;
    edgeTrigger.classList.toggle("left", settings.triggerSide === "left");
    edgeTrigger.style.top = `${settings.triggerTopPct || 72}%`;
  }

  function renderProfileTray(activeId) {
    profileTray.hidden = !profileTrayOpen;
    if (!profileTrayOpen) return;
    profileTray.textContent = "";
    for (const p of settings.profiles || []) {
      const btn = document.createElement("button");
      btn.className = `profile-opt${p.id === activeId ? " active" : ""}`;
      btn.textContent = p.name;
      btn.addEventListener("click", async () => {
        profileTrayOpen = false;
        await saveSettings({ activeProfileId: p.id });
        settings = await getSettings();
        const fresh = settings.profiles.find((x) => x.id === p.id) || p;
        await player.switchProfile(fresh, { autoPlay: true });
      });
      profileTray.appendChild(btn);
    }
  }

  function renderUi(state) {
    refreshFloatingTrigger(state);
    playerCard.hidden = !state.active;
    if (!state.active) return;

    const pct = state.totalBatches > 0 ? Math.round(((state.batchIdx + 1) / state.totalBatches) * 100) : 0;
    progressFill.style.width = `${pct}%`;
    progressWrap.setAttribute("aria-valuenow", String(pct));

    profileChip.textContent = state.profileName || "Profile";
    speedBtn.textContent = `${Number(state.speed || 1).toFixed(2).replace(/\.00$/, ".0").replace(/(\.\d)0$/, "$1")}×`;
    backBtn.hidden = !userScrolledAway;

    statusText.classList.toggle("waking", state.status === "waking");
    if (state.status === "waking") {
      statusText.textContent = `Waking server… (${state.wakingSec}s)`;
    } else if (state.status === "loading") {
      statusText.textContent = `Fetching ${state.batchIdx + 1}/${state.totalBatches}…`;
    } else if (state.status === "done") {
      statusText.textContent = "Finished";
    } else if (state.status === "error") {
      statusText.textContent = "Paused · Error";
    } else {
      const cacheTag = state.fromCache ? " · Cached" : "";
      const tsTag = state.hasWordTimestamps ? "" : " · Sentence";
      statusText.textContent = `${state.batchIdx + 1} / ${state.totalBatches}${cacheTag}${tsTag}`;
    }

    const isBusyOrPlaying = state.status === "playing" || state.status === "loading" || state.status === "waking";
    playIconPath.setAttribute(
      "d",
      isBusyOrPlaying
        ? "M6 5h4v14H6zm8 0h4v14h-4z"
        : "M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z",
    );

    if (state.status === "error" && state.error) {
      errorBox.hidden = false;
      errorMsg.textContent = state.error.message || "TTS request failed.";
      errorActions.textContent = "";

      if (state.cspBlocked) {
        const readerBtn = document.createElement("button");
        readerBtn.className = "pill-action primary";
        readerBtn.textContent = "Open in Reader Tab";
        readerBtn.addEventListener("click", () => openInReaderTab());
        errorActions.appendChild(readerBtn);
      } else {
        const retryBtn = document.createElement("button");
        retryBtn.className = "pill-action primary";
        retryBtn.textContent = "Retry";
        retryBtn.addEventListener("click", () => player.resume());
        errorActions.appendChild(retryBtn);

        // Explicit manual-only profile switch buttons (never silently bills a paid backup!)
        for (const p of settings.profiles || []) {
          if (p.id === state.profileId || !isProfileConfigured(p)) continue;
          const sw = document.createElement("button");
          sw.className = "pill-action";
          sw.textContent = `Switch to ${p.name}`;
          sw.addEventListener("click", async () => {
            await saveSettings({ activeProfileId: p.id });
            settings = await getSettings();
            await player.switchProfile(p, { autoPlay: true });
          });
          errorActions.appendChild(sw);
        }
      }
    } else {
      errorBox.hidden = true;
    }

    renderProfileTray(state.profileId);
  }

  // ---- Interactive bindings ----
  // Vertically draggable floating trigger
  let dragStartY = 0;
  let dragMoved = false;
  edgeTrigger.addEventListener("pointerdown", (e) => {
    dragStartY = e.clientY;
    dragMoved = false;
    edgeTrigger.setPointerCapture(e.pointerId);
  });
  edgeTrigger.addEventListener("pointermove", (e) => {
    if (!edgeTrigger.hasPointerCapture(e.pointerId)) return;
    if (Math.abs(e.clientY - dragStartY) > 8) dragMoved = true;
    if (dragMoved) {
      const pct = Math.max(12, Math.min(86, Math.round((e.clientY / window.innerHeight) * 100)));
      edgeTrigger.style.top = `${pct}%`;
      settings.triggerTopPct = pct;
    }
  });
  edgeTrigger.addEventListener("pointerup", (e) => {
    if (edgeTrigger.hasPointerCapture(e.pointerId)) edgeTrigger.releasePointerCapture(e.pointerId);
    if (dragMoved) {
      saveSettings({ triggerTopPct: settings.triggerTopPct }).catch(() => {});
    } else {
      startReading({ selectionOnly: false });
    }
  });

  selPlayBtn.addEventListener("click", () => startReading({ selectionOnly: true }));
  selCloseBtn.addEventListener("click", () => hideSelectionPill());

  playBtn.addEventListener("click", () => player.toggle());
  prevBtn.addEventListener("click", () => player.prev());
  nextBtn.addEventListener("click", () => player.next());
  closeBtn.addEventListener("click", () => {
    profileTrayOpen = false;
    player.stop();
  });
  readerTabBtn.addEventListener("click", () => openInReaderTab());
  profileChip.addEventListener("click", () => {
    profileTrayOpen = !profileTrayOpen;
    renderProfileTray(player.getState().profileId);
  });
  speedBtn.addEventListener("click", () => {
    const cur = player.speed;
    const next = SPEED_STEPS.find((s) => s > cur + 0.01) || SPEED_STEPS[0];
    player.setSpeed(next);
    saveSettings({ speed: next }).catch(() => {});
  });
  backBtn.addEventListener("click", () => {
    userScrolledAway = false;
    const st = player.getState();
    const batch = docModel?.batches?.[st.batchIdx];
    const seg = batch?.segments?.[0];
    const block = seg && docModel?.blocks?.[seg.blockIdx];
    const r = block && rangeForSlice(block, seg.start, seg.end);
    scrollRangeIntoView(r);
    renderUi(st);
  });
  progressWrap.addEventListener("click", (e) => {
    const st = player.getState();
    if (!st.totalBatches) return;
    const rect = progressWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.min(st.totalBatches - 1, Math.floor(ratio * st.totalBatches));
    player.seekTo(idx);
  });

  // ---- Desktop Keyboard Shortcuts (active only while player is open & focus isn't in an editable field) ----
  const isEditableTarget = (t) => {
    if (!t || t.nodeType !== Node.ELEMENT_NODE) return false;
    const tag = t.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || Boolean(t.isContentEditable);
  };

  async function stepSpeed(delta) {
    const cur = player.speed || settings.speed || 1.0;
    let idx = SPEED_STEPS.findIndex((s) => Math.abs(s - cur) < 0.02);
    if (idx === -1) idx = SPEED_STEPS.findIndex((s) => s > cur);
    if (idx === -1) idx = SPEED_STEPS.length - 1;
    const nextIdx = Math.max(0, Math.min(SPEED_STEPS.length - 1, idx + delta));
    const next = SPEED_STEPS[nextIdx];
    settings = await saveSettings({ speed: next });
    player.setSpeed(next);
    showToast(`Speed ${next.toFixed(2).replace(/\.00$/, ".0").replace(/0$/, "")}×`);
  }

  document.addEventListener(
    "keydown",
    (e) => {
      if (!isAlive() || !player.getState().active) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      if (e.code === "Space") {
        e.preventDefault();
        player.toggle();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        player.next();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        player.prev();
      } else if (e.key === "]") {
        e.preventDefault();
        stepSpeed(1);
      } else if (e.key === "[") {
        e.preventDefault();
        stepSpeed(-1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        player.stop();
      }
    },
    { signal },
  );

  // ---- Desktop Alt+Click any paragraph on the page to start/jump directly there ----
  document.addEventListener(
    "click",
    (e) => {
      if (!isAlive() || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.target === host || host.contains(e.target)) return;
      if (isEditableTarget(e.target)) return;

      const model = docModel || extractDoc();
      if (!model?.blocks?.length || !model?.batches?.length) return;
      const targetNode = e.target;
      const blockIdx = model.blocks.findIndex((b) => b.el && (b.el === targetNode || b.el.contains(targetNode)));
      if (blockIdx < 0) return;

      const batchIdx = model.batches.findIndex((bt) => bt.segments.some((s) => s.blockIdx === blockIdx));
      if (batchIdx < 0) return;

      e.preventDefault();
      e.stopPropagation();
      userScrolledAway = false;
      if (player.getState().active && docModel === model) {
        player.seekTo(batchIdx);
      } else {
        startReading({ selectionOnly: false, startIdx: batchIdx });
      }
    },
    { capture: true, signal },
  );

  // ---- Selection Pill observer ----
  document.addEventListener(
    "selectionchange",
    () => {
      if (!isAlive()) return instance.teardown();
      clearTimeout(selectionDebounce);
      selectionDebounce = setTimeout(() => {
        if (!settings.selectionPill || player.getState().active) {
          hideSelectionPill();
          return;
        }
        const sel = window.getSelection();
        const text = sel && !sel.isCollapsed ? sel.toString().trim() : "";
        if (text.length >= 12) {
          selLabel.textContent = `Read selection · ${text.length.toLocaleString()} chars`;
          selPill.hidden = false;
        } else {
          hideSelectionPill();
        }
      }, 240);
    },
    { signal },
  );

  // ---- Initial scan for Floating Trigger ----
  async function init() {
    settings = await getSettings();
    onSettingsChanged((next) => {
      settings = next;
      if (!settings.highlight) clearHighlights();
      else if (!settings.wordHighlight) clearWordHighlight();
      refreshFloatingTrigger();
    });

    // Defer initial readability probe slightly so SPAs finish first paint
    setTimeout(() => {
      if (!isAlive()) return;
      const probe = extractDoc();
      lastPageMeta = probe
        ? { totalChars: probe.totalChars, totalBatches: probe.batches.length }
        : { totalChars: 0, totalBatches: 0 };
      refreshFloatingTrigger();
    }, 350);
  }
  init().catch(() => {});

  // ---- Popup <-> Content Script message bridge (Chrome + Firefox MV3 compatible) ----
  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== "object" || !isAlive()) return false;
    const handle = async () => {
      switch (msg.type) {
        case MSG.GET_PAGE_INFO: {
          settings = await getSettings();
          const probe = extractDoc();
          const selText = window.getSelection()?.toString().trim() || "";
          const profile = getActiveProfile(settings);
          const chars = probe?.totalChars || 0;
          lastPageMeta = { totalChars: chars, totalBatches: probe?.batches?.length || 0 };
          refreshFloatingTrigger();
          return {
            ok: true,
            title: document.title || currentDomain || "Web Page",
            domain: currentDomain,
            totalChars: chars,
            totalBatches: probe?.batches?.length || 0,
            costEstimate: estimateCost(profile, chars),
            hasSelection: selText.length >= 6,
            selectionChars: selText.length,
            isMutedDomain: settings.mutedDomains.includes(currentDomain),
            playback: player.getState(),
          };
        }
        case MSG.GET_PLAYBACK_STATE:
          return { ok: true, playback: player.getState() };
        case MSG.START_READING:
          return startReading({ selectionOnly: false, mode: msg.mode || null, startIdx: msg.startIdx || 0 });
        case MSG.START_SELECTION:
          return startReading({ selectionOnly: true });
        case MSG.EXTRACT_FOR_READER:
          return openInReaderTab();
        case MSG.PAUSE:
          player.pause();
          return { ok: true, playback: player.getState() };
        case MSG.RESUME:
          await player.resume();
          return { ok: true, playback: player.getState() };
        case MSG.TOGGLE:
          player.toggle();
          return { ok: true, playback: player.getState() };
        case MSG.TOGGLE_OR_START: {
          if (player.getState().active) {
            player.toggle();
            return { ok: true, playback: player.getState() };
          }
          const selText = window.getSelection()?.toString().trim() || "";
          return startReading({ selectionOnly: selText.length >= 6 });
        }
        case MSG.STOP:
          player.stop();
          return { ok: true, playback: player.getState() };
        case MSG.NEXT:
          player.next();
          return { ok: true, playback: player.getState() };
        case MSG.PREV:
          player.prev();
          return { ok: true, playback: player.getState() };
        case MSG.SEEK_TO:
          player.seekTo(Number(msg.index) || 0);
          return { ok: true, playback: player.getState() };
        case MSG.SET_SPEED:
          player.setSpeed(Number(msg.speed) || 1.0);
          return { ok: true, playback: player.getState() };
        case MSG.SWITCH_PROFILE: {
          settings = await getSettings();
          const p = settings.profiles.find((x) => x.id === msg.profileId) || getActiveProfile(settings);
          if (player.getState().active) {
            await player.switchProfile(p, { autoPlay: Boolean(msg.autoPlay) });
          }
          return { ok: true, playback: player.getState() };
        }
        default:
          return undefined;
      }
    };

    handle()
      .then((res) => {
        if (res !== undefined) sendResponse(res);
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err?.message || "Content script error" });
      });
    return true;
  });
}
