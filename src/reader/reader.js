// Distraction-Free Reader Tab Controller (100% extension-origin, CSP-immune, survives tab switches).
import { ext, MSG } from "../shared/protocol.js";
import {
  getSettings,
  saveSettings,
  getActiveProfile,
  isProfileConfigured,
  estimateCost,
} from "../shared/settings.js";
import { buildAdaptiveBatches } from "../shared/chunker.js";
import { RemoteAudioPlayer } from "../shared/audio-player.js";

const HL_SENT = "kcr-reader-sent";
const HL_WORD = "kcr-reader-word";
const SPEED_STEPS = [0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

const siteLabel = document.getElementById("siteLabel");
const profileSelect = document.getElementById("profileSelect");
const articleTitle = document.getElementById("articleTitle");
const sourceLink = document.getElementById("sourceLink");
const charMeta = document.getElementById("charMeta");
const costMeta = document.getElementById("costMeta");
const articleBody = document.getElementById("articleBody");
const emptyState = document.getElementById("emptyState");
const emptyMsg = document.getElementById("emptyMsg");
const progressWrap = document.getElementById("progressWrap");
const progressFill = document.getElementById("progressFill");
const statusBadge = document.getElementById("statusBadge");
const batchCounter = document.getElementById("batchCounter");
const speedBtn = document.getElementById("speedBtn");
const prevBtn = document.getElementById("prevBtn");
const playBtn = document.getElementById("playBtn");
const playIconPath = document.getElementById("playIconPath");
const nextBtn = document.getElementById("nextBtn");
const optionsBtn = document.getElementById("optionsBtn");
const errorBanner = document.getElementById("errorBanner");
const errorText = document.getElementById("errorText");
const errorActions = document.getElementById("errorActions");
const fontDec = document.getElementById("fontDec");
const fontInc = document.getElementById("fontInc");
const themeButtons = [...document.querySelectorAll(".theme-btn")];

let settings = null;
let articleDoc = null;
let domBlocks = []; // { el, textNode, text, kind }
let batches = [];
let totalChars = 0;
let lastHighlightedBlock = -1;

const clearHighlights = () => {
  try {
    CSS.highlights?.delete(HL_SENT);
    CSS.highlights?.delete(HL_WORD);
  } catch {}
  domBlocks.forEach((b) => b.el.classList.remove("active-block"));
  lastHighlightedBlock = -1;
};

const player = new RemoteAudioPlayer({
  allowFrameFallback: false, // extension page is already CSP-immune
  onState: (state) => {
    if (state.status === "idle" || state.status === "done") clearHighlights();
    renderTransport(state);
  },
  onWordCue: ({ batch, cue }) => {
    if (!batch) {
      clearHighlights();
      return;
    }
    applyHighlight(batch, cue);
  },
});

function rangeInBlock(blockIdx, start, end) {
  const b = domBlocks[blockIdx];
  if (!b || !b.textNode) return null;
  const len = b.text.length;
  const s = Math.max(0, Math.min(len - 1, start));
  const e = Math.max(s + 1, Math.min(len, end));
  try {
    const r = new Range();
    r.setStart(b.textNode, s);
    r.setEnd(b.textNode, e);
    return r;
  } catch {
    return null;
  }
}

function applyHighlight(batch, cue) {
  if (!settings?.highlight) {
    clearHighlights();
    return;
  }
  const activeSeg = (cue && batch.segments.find((s) => s.sentenceIdx === cue.sentenceIdx)) || batch.segments[0];
  const blockIdx = activeSeg.blockIdx;

  if (blockIdx !== lastHighlightedBlock) {
    if (lastHighlightedBlock >= 0 && domBlocks[lastHighlightedBlock]) {
      domBlocks[lastHighlightedBlock].el.classList.remove("active-block");
    }
    lastHighlightedBlock = blockIdx;
    const el = domBlocks[blockIdx]?.el;
    if (el) {
      el.classList.add("active-block");
      if (settings.autoScroll) {
        if (blockIdx === 0) window.scrollTo({ top: 0, behavior: "smooth" });
        else el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }
  }

  if (typeof Highlight === "undefined" || !CSS.highlights) return;
  const sentRanges = [];
  if (cue) {
    const r = rangeInBlock(activeSeg.blockIdx, activeSeg.start, activeSeg.end);
    if (r) sentRanges.push(r);
  } else {
    for (const seg of batch.segments) {
      const r = rangeInBlock(seg.blockIdx, seg.start, seg.end);
      if (r) sentRanges.push(r);
    }
  }
  if (sentRanges.length) CSS.highlights.set(HL_SENT, new Highlight(...sentRanges));

  if (cue && settings.wordHighlight) {
    const wr = rangeInBlock(cue.blockIdx, cue.domStart, cue.domEnd);
    if (wr) CSS.highlights.set(HL_WORD, new Highlight(wr));
  } else {
    CSS.highlights.delete(HL_WORD);
  }
}

function applyReaderTheme(theme) {
  document.body.dataset.theme = theme;
  themeButtons.forEach((btn) => btn.classList.toggle("active", btn.dataset.theme === theme));
}

function applyFontSize(px) {
  document.documentElement.style.setProperty("--reader-font-size", `${px}px`);
}

function renderProfiles() {
  profileSelect.textContent = "";
  for (const p of settings.profiles) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.name;
    opt.selected = p.id === settings.activeProfileId;
    profileSelect.appendChild(opt);
  }
  const active = getActiveProfile(settings);
  costMeta.textContent = estimateCost(active, totalChars).label;
}

function renderTransport(state) {
  const pct = state.totalBatches > 0 ? Math.round(((state.batchIdx + 1) / state.totalBatches) * 100) : 0;
  progressFill.style.width = `${pct}%`;
  progressWrap.setAttribute("aria-valuenow", String(pct));
  batchCounter.textContent = `${state.active ? state.batchIdx + 1 : 0} / ${batches.length}`;
  speedBtn.textContent = `${Number(state.speed || settings?.speed || 1).toFixed(2).replace(/\.00$/, ".0").replace(/(\.\d)0$/, "$1")}×`;

  statusBadge.classList.toggle("waking", state.status === "waking");
  if (state.status === "waking") statusBadge.textContent = `Waking server… (${state.wakingSec}s)`;
  else if (state.status === "loading") statusBadge.textContent = "Fetching audio…";
  else if (state.status === "playing") statusBadge.textContent = state.fromCache ? "Playing · Cached" : "Playing";
  else if (state.status === "paused") statusBadge.textContent = "Paused";
  else if (state.status === "done") statusBadge.textContent = "Finished";
  else if (state.status === "error") statusBadge.textContent = "Error · Paused";
  else statusBadge.textContent = "Ready";

  const activeNow = state.status === "playing" || state.status === "loading" || state.status === "waking";
  playIconPath.setAttribute(
    "d",
    activeNow
      ? "M6 5h4v14H6zm8 0h4v14h-4z"
      : "M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z",
  );

  if (state.status === "error" && state.error) {
    errorBanner.hidden = false;
    errorText.textContent = state.error.message || "Synthesis error";
    errorActions.textContent = "";
    const retry = document.createElement("button");
    retry.className = "err-pill primary";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => player.resume());
    errorActions.appendChild(retry);

    for (const p of settings.profiles) {
      if (p.id === state.profileId || !isProfileConfigured(p)) continue;
      const btn = document.createElement("button");
      btn.className = "err-pill";
      btn.textContent = `Switch to ${p.name}`;
      btn.addEventListener("click", async () => {
        settings = await saveSettings({ activeProfileId: p.id });
        renderProfiles();
        await player.switchProfile(p, { autoPlay: true });
      });
      errorActions.appendChild(btn);
    }
  } else {
    errorBanner.hidden = true;
  }
}

async function startAtBatch(idx = 0) {
  if (!batches.length) return;
  const profile = getActiveProfile(settings);
  await player.start({
    batches,
    title: articleDoc.title,
    siteName: articleDoc.siteName,
    totalChars,
    profile,
    settings,
    startIdx: idx,
  });
}

async function boot() {
  settings = await getSettings();
  applyReaderTheme(settings.readerTheme || "light");
  applyFontSize(settings.readerFontSize || 18);

  const params = new URLSearchParams(window.location.search);
  const docId = params.get("id");
  const res = docId ? await ext.runtime.sendMessage({ type: MSG.GET_READER_DOC, id: docId }) : null;

  if (!res || !res.ok || !res.doc?.blocks?.length) {
    articleTitle.textContent = "Kokoro Cloud Reader";
    emptyState.hidden = false;
    if (res?.error) emptyMsg.textContent = res.error;
    renderProfiles();
    return;
  }

  articleDoc = res.doc;
  document.title = `${articleDoc.title} — Kokoro Cloud Reader`;
  articleTitle.textContent = articleDoc.title;
  siteLabel.textContent = articleDoc.siteName || "Reader Tab";
  if (articleDoc.url) {
    sourceLink.href = articleDoc.url;
    sourceLink.textContent = articleDoc.siteName || "Original page";
  } else {
    sourceLink.hidden = true;
  }

  // Render clean blocks with exact text nodes for CSS.highlights & tap-to-jump
  // If block 0 duplicates the hero article title, bind the hero <h1> directly as block 0 to avoid rendering the title twice!
  articleBody.textContent = "";
  domBlocks = [];
  const normCmp = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const firstMatchesTitle =
    articleDoc.blocks.length > 0 &&
    articleDoc.blocks[0].kind === "heading" &&
    normCmp(articleDoc.blocks[0].text) === normCmp(articleDoc.title);

  articleDoc.blocks.forEach((b, bi) => {
    if (bi === 0 && firstMatchesTitle) {
      articleTitle.textContent = "";
      articleTitle.classList.add("reader-block");
      const textNode = document.createTextNode(b.text);
      articleTitle.appendChild(textNode);
      articleTitle.addEventListener("click", () => {
        if (player.getState().active) player.seekTo(0);
        else startAtBatch(0);
      });
      domBlocks.push({ el: articleTitle, textNode, text: b.text, kind: "heading" });
      return;
    }
    const tag = b.kind === "heading" ? "h2" : b.kind === "quote" ? "blockquote" : "p";
    const el = document.createElement(tag);
    el.className = `reader-block ${b.kind || "paragraph"}`;
    const textNode = document.createTextNode(b.text);
    el.appendChild(textNode);
    el.addEventListener("click", () => {
      const targetBatch = batches.findIndex((bt) => bt.segments.some((s) => s.blockIdx === bi));
      if (targetBatch >= 0) {
        if (player.getState().active) player.seekTo(targetBatch);
        else startAtBatch(targetBatch);
      }
    });
    articleBody.appendChild(el);
    domBlocks.push({ el, textNode, text: b.text, kind: b.kind || "paragraph" });
  });

  const built = buildAdaptiveBatches(domBlocks, {
    adaptive: settings.adaptiveChunking !== false,
    skipCitations: settings.skipCitations !== false,
  });
  batches = built.batches;
  totalChars = built.totalChars;

  charMeta.textContent = `${totalChars.toLocaleString()} chars · ${batches.length} chunks`;
  renderProfiles();
  renderTransport(player.getState());

  // Auto-start from handed-off position if user launched Reader Tab mid-article
  const startIdx = Math.max(0, Math.min(batches.length - 1, Number(articleDoc.startBatchIdx) || 0));
  if (startIdx > 0 || params.get("autoplay") === "1") {
    startAtBatch(startIdx);
  }
}

playBtn.addEventListener("click", () => {
  if (!player.getState().active) startAtBatch(Number(articleDoc?.startBatchIdx) || 0);
  else player.toggle();
});
prevBtn.addEventListener("click", () => player.prev());
nextBtn.addEventListener("click", () => player.next());
speedBtn.addEventListener("click", async () => {
  const cur = player.speed || settings?.speed || 1.0;
  const next = SPEED_STEPS.find((s) => s > cur + 0.01) || SPEED_STEPS[0];
  settings = await saveSettings({ speed: next });
  player.setSpeed(next);
  renderTransport(player.getState());
});
progressWrap.addEventListener("click", (e) => {
  if (!batches.length) return;
  const rect = progressWrap.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  const idx = Math.min(batches.length - 1, Math.floor(ratio * batches.length));
  if (player.getState().active) player.seekTo(idx);
  else startAtBatch(idx);
});
profileSelect.addEventListener("change", async () => {
  settings = await saveSettings({ activeProfileId: profileSelect.value });
  renderProfiles();
  if (player.getState().active) {
    await player.switchProfile(getActiveProfile(settings), { autoPlay: true });
  }
});
themeButtons.forEach((btn) => {
  btn.addEventListener("click", async () => {
    const theme = btn.dataset.theme;
    applyReaderTheme(theme);
    settings = await saveSettings({ readerTheme: theme });
  });
});
fontDec.addEventListener("click", async () => {
  const next = Math.max(14, (settings?.readerFontSize || 18) - 2);
  applyFontSize(next);
  settings = await saveSettings({ readerFontSize: next });
});
fontInc.addEventListener("click", async () => {
  const next = Math.min(28, (settings?.readerFontSize || 18) + 2);
  applyFontSize(next);
  settings = await saveSettings({ readerFontSize: next });
});
optionsBtn.addEventListener("click", () => ext.runtime.openOptionsPage());

// Desktop keyboard shortcuts inside Distraction-Free Reader Tab
document.addEventListener("keydown", async (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
  if (e.code === "Space") {
    e.preventDefault();
    if (!player.getState().active) startAtBatch(Number(articleDoc?.startBatchIdx) || 0);
    else player.toggle();
  } else if (e.key === "ArrowRight") {
    e.preventDefault();
    if (player.getState().active) player.next();
  } else if (e.key === "ArrowLeft") {
    e.preventDefault();
    if (player.getState().active) player.prev();
  } else if (e.key === "]" || e.key === "[") {
    e.preventDefault();
    const cur = player.speed || settings?.speed || 1.0;
    let idx = SPEED_STEPS.findIndex((s) => Math.abs(s - cur) < 0.02);
    if (idx === -1) idx = SPEED_STEPS.findIndex((s) => s > cur);
    if (idx === -1) idx = SPEED_STEPS.length - 1;
    const next = SPEED_STEPS[Math.max(0, Math.min(SPEED_STEPS.length - 1, idx + (e.key === "]" ? 1 : -1)))];
    settings = await saveSettings({ speed: next });
    player.setSpeed(next);
    renderTransport(player.getState());
  } else if (e.key === "Escape") {
    if (player.getState().active) {
      e.preventDefault();
      player.stop();
    }
  }
});

boot().catch((err) => {
  emptyState.hidden = false;
  emptyMsg.textContent = err?.message || "Failed to load article.";
});
