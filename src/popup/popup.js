// Toolbar Popup controller — full-width mobile Firefox Android + Desktop compatible.
import { ext, MSG } from "../shared/protocol.js";
import {
  getSettings,
  saveSettings,
  getActiveProfile,
  isProfileConfigured,
  estimateCost,
} from "../shared/settings.js";

const SPEED_OPTIONS = [0.85, 1.0, 1.25, 1.5, 1.75, 2.0];

const openOptionsBtn = document.getElementById("openOptionsBtn");
const profileSelect = document.getElementById("profileSelect");
const configPill = document.getElementById("configPill");
const setupCallout = document.getElementById("setupCallout");
const setupMsg = document.getElementById("setupMsg");
const setupBtn = document.getElementById("setupBtn");
const pageTitle = document.getElementById("pageTitle");
const pageStats = document.getElementById("pageStats");
const costBadge = document.getElementById("costBadge");
const readPageBtn = document.getElementById("readPageBtn");
const readerTabBtn = document.getElementById("readerTabBtn");
const readSelBtn = document.getElementById("readSelBtn");
const playbackCard = document.getElementById("playbackCard");
const pbStatus = document.getElementById("pbStatus");
const pbCounter = document.getElementById("pbCounter");
const pbFill = document.getElementById("pbFill");
const prevBtn = document.getElementById("prevBtn");
const toggleBtn = document.getElementById("toggleBtn");
const toggleIconPath = document.getElementById("toggleIconPath");
const nextBtn = document.getElementById("nextBtn");
const stopBtn = document.getElementById("stopBtn");
const speedVal = document.getElementById("speedVal");
const speedPills = document.getElementById("speedPills");
const domainFooter = document.getElementById("domainFooter");
const muteLabel = document.getElementById("muteLabel");
const siteTriggerToggle = document.getElementById("siteTriggerToggle");
const noticeBox = document.getElementById("noticeBox");

let settings = null;
let activeTab = null;
let pageInfo = null;

function showNotice(text) {
  noticeBox.textContent = text;
  noticeBox.hidden = !text;
}

function fmtSpeed(s) {
  return `${Number(s).toFixed(2).replace(/\.00$/, ".0").replace(/(\.\d)0$/, "$1")}×`;
}

function renderSpeedPills() {
  speedVal.textContent = fmtSpeed(settings.speed);
  speedPills.textContent = "";
  for (const val of SPEED_OPTIONS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `speed-chip${Math.abs(settings.speed - val) < 0.03 ? " active" : ""}`;
    btn.textContent = `${val}×`;
    btn.addEventListener("click", async () => {
      settings = await saveSettings({ speed: val });
      renderSpeedPills();
      if (activeTab?.id) {
        ext.tabs.sendMessage(activeTab.id, { type: MSG.SET_SPEED, speed: val }).catch(() => {});
      }
    });
    speedPills.appendChild(btn);
  }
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
  const configured = isProfileConfigured(active);
  configPill.textContent = configured ? "Ready" : "Setup";
  configPill.classList.toggle("warn", !configured);
  setupCallout.hidden = configured;
  if (!configured) {
    setupMsg.textContent =
      active.provider === "kokoro-fastapi"
        ? `Add your Google Cloud Kokoro Base URL for "${active.name}" in Settings.`
        : `Add your API key for "${active.name}" in Settings.`;
  }

  if (pageInfo) {
    costBadge.textContent = estimateCost(active, pageInfo.totalChars).label;
  }
}

function renderPlayback(pb) {
  if (!pb || !pb.active) {
    playbackCard.hidden = true;
    return;
  }
  playbackCard.hidden = false;
  const pct = pb.totalBatches > 0 ? Math.round(((pb.batchIdx + 1) / pb.totalBatches) * 100) : 0;
  pbFill.style.width = `${pct}%`;
  pbCounter.textContent = `${pb.batchIdx + 1} / ${pb.totalBatches}`;
  if (pb.status === "waking") pbStatus.textContent = `Waking server… (${pb.wakingSec}s)`;
  else if (pb.status === "loading") pbStatus.textContent = "Fetching audio…";
  else if (pb.status === "error") pbStatus.textContent = pb.error?.message || "Playback error";
  else if (pb.status === "paused") pbStatus.textContent = "Paused";
  else if (pb.status === "done") pbStatus.textContent = "Finished";
  else pbStatus.textContent = pb.fromCache ? "Playing · Cached" : "Playing";

  const activeNow = pb.status === "playing" || pb.status === "loading" || pb.status === "waking";
  toggleIconPath.setAttribute(
    "d",
    activeNow
      ? "M6 5h4v14H6zm8 0h4v14h-4z"
      : "M8 5.14v13.72a1 1 0 0 0 1.52.85l11.14-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z",
  );
}

async function sendToTab(msg) {
  if (!activeTab?.id) return null;
  try {
    return await ext.tabs.sendMessage(activeTab.id, msg);
  } catch {
    // Try injecting content script on tabs opened before extension install
    try {
      await ext.scripting.insertCSS({ target: { tabId: activeTab.id }, files: ["content.css"] });
      await ext.scripting.executeScript({ target: { tabId: activeTab.id }, files: ["content.js"] });
      return await ext.tabs.sendMessage(activeTab.id, msg);
    } catch {
      return null;
    }
  }
}

async function init() {
  settings = await getSettings();
  renderProfiles();
  renderSpeedPills();

  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs?.[0] || null;
  const url = activeTab?.url || "";
  const isHttp = /^https?:\/\//i.test(url);

  if (!isHttp) {
    pageTitle.textContent = activeTab?.title || "Browser page";
    pageStats.textContent = "Open any web article (http/https) to read aloud";
    costBadge.textContent = "—";
    readPageBtn.disabled = true;
    readerTabBtn.disabled = true;
    return;
  }

  const info = await sendToTab({ type: MSG.GET_PAGE_INFO });
  if (!info || !info.ok) {
    pageTitle.textContent = activeTab?.title || url;
    pageStats.textContent = "Reload the page if this tab was open before install";
    readPageBtn.disabled = true;
    readerTabBtn.disabled = true;
    return;
  }

  pageInfo = info;
  pageTitle.textContent = info.title;
  pageStats.textContent = `${info.totalChars.toLocaleString()} chars · ${info.totalBatches} chunks`;
  costBadge.textContent = estimateCost(getActiveProfile(settings), info.totalChars).label;
  readPageBtn.disabled = info.totalChars === 0;
  readerTabBtn.disabled = info.totalChars === 0;

  if (info.hasSelection) {
    readSelBtn.hidden = false;
    readSelBtn.textContent = `Selection (${info.selectionChars})`;
  }
  if (info.domain) {
    domainFooter.hidden = false;
    muteLabel.textContent = `Floating button on ${info.domain}`;
    siteTriggerToggle.checked = !info.isMutedDomain;
  }
  renderPlayback(info.playback);
}

openOptionsBtn.addEventListener("click", () => {
  ext.runtime.openOptionsPage();
  window.close();
});
setupBtn.addEventListener("click", () => {
  ext.runtime.openOptionsPage();
  window.close();
});

profileSelect.addEventListener("change", async () => {
  settings = await saveSettings({ activeProfileId: profileSelect.value });
  renderProfiles();
  const res = await sendToTab({ type: MSG.SWITCH_PROFILE, profileId: settings.activeProfileId, autoPlay: true });
  if (res?.playback) renderPlayback(res.playback);
});

readPageBtn.addEventListener("click", async () => {
  showNotice("");
  const active = getActiveProfile(settings);
  if (!isProfileConfigured(active)) {
    ext.runtime.openOptionsPage();
    window.close();
    return;
  }
  const res = await sendToTab({ type: MSG.START_READING });
  if (res?.ok) {
    renderPlayback(res.state);
    window.close();
  } else {
    showNotice(res?.error || "Could not start reading this page.");
  }
});

readSelBtn.addEventListener("click", async () => {
  showNotice("");
  const res = await sendToTab({ type: MSG.START_SELECTION });
  if (res?.ok) window.close();
  else showNotice(res?.error || "No text selected.");
});

readerTabBtn.addEventListener("click", async () => {
  showNotice("");
  const res = await sendToTab({ type: MSG.EXTRACT_FOR_READER });
  if (res?.ok) window.close();
  else showNotice("Could not open Reader Tab for this page.");
});

toggleBtn.addEventListener("click", async () => {
  const res = await sendToTab({ type: MSG.TOGGLE });
  if (res?.playback) renderPlayback(res.playback);
});
prevBtn.addEventListener("click", async () => {
  const res = await sendToTab({ type: MSG.PREV });
  if (res?.playback) renderPlayback(res.playback);
});
nextBtn.addEventListener("click", async () => {
  const res = await sendToTab({ type: MSG.NEXT });
  if (res?.playback) renderPlayback(res.playback);
});
stopBtn.addEventListener("click", async () => {
  const res = await sendToTab({ type: MSG.STOP });
  if (res?.playback) renderPlayback(res.playback);
});

siteTriggerToggle.addEventListener("change", async () => {
  if (!pageInfo?.domain) return;
  const muted = new Set(settings.mutedDomains || []);
  if (siteTriggerToggle.checked) muted.delete(pageInfo.domain);
  else muted.add(pageInfo.domain);
  settings = await saveSettings({ mutedDomains: [...muted] });
});

init().catch((err) => showNotice(err?.message || "Failed to initialize popup."));
