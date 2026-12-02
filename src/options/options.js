// Options Page Controller: Profile CRUD, Test/Wake Server, Live Voice Fetch, Voice Blend, JSON Transfer & Cache.
import { ext, MSG, originPatternForUrl } from "../shared/protocol.js";
import {
  PROVIDER_TYPES,
  CURATED_KOKORO_VOICES,
  CURATED_OPENAI_VOICES,
  CURATED_ELEVENLABS_VOICES,
  createPresetProfile,
  composeKokoroVoice,
  exportConfigJson,
  parseConfigJson,
  getSettings,
  saveSettings,
} from "../shared/settings.js";

const $ = (id) => document.getElementById(id);

const addPresetSelect = $("addPresetSelect");
const addProfileBtn = $("addProfileBtn");
const profileTabs = $("profileTabs");
const profileForm = $("profileForm");
const pName = $("pName");
const pProvider = $("pProvider");
const pBaseUrl = $("pBaseUrl");
const baseUrlHint = $("baseUrlHint");
const pApiKey = $("pApiKey");
const toggleKeyBtn = $("toggleKeyBtn");
const pModel = $("pModel");
const pFormat = $("pFormat");
const pVoiceSelect = $("pVoiceSelect");
const pVoiceCustom = $("pVoiceCustom");
const fetchVoicesBtn = $("fetchVoicesBtn");
const blendPanel = $("blendPanel");
const blendPreview = $("blendPreview");
const pBlendVoice = $("pBlendVoice");
const pBlendRatio = $("pBlendRatio");
const blendRatioLabel = $("blendRatioLabel");
const tsToggleRow = $("tsToggleRow");
const pUseTimestamps = $("pUseTimestamps");
const pUseApiSpeed = $("pUseApiSpeed");
const pAuthHeader = $("pAuthHeader");
const pAuthPrefix = $("pAuthPrefix");
const pTimeoutSec = $("pTimeoutSec");
const pCostRate = $("pCostRate");
const testConnBtn = $("testConnBtn");
const setActiveBtn = $("setActiveBtn");
const deleteProfileBtn = $("deleteProfileBtn");
const profileStatus = $("profileStatus");

const includeKeysCheck = $("includeKeysCheck");
const copyConfigBtn = $("copyConfigBtn");
const importJsonArea = $("importJsonArea");
const importConfigBtn = $("importConfigBtn");
const transferStatus = $("transferStatus");

const optFloatingTrigger = $("optFloatingTrigger");
const optSelectionPill = $("optSelectionPill");
const optAdaptiveChunking = $("optAdaptiveChunking");
const optSkipCitations = $("optSkipCitations");
const optWordHighlight = $("optWordHighlight");
const optHighlight = $("optHighlight");
const optReadCode = $("optReadCode");
const optExtraction = $("optExtraction");
const optTriggerSide = $("optTriggerSide");
const optLookahead = $("optLookahead");
const mutedDomainsWrap = $("mutedDomainsWrap");
const mutedDomainsList = $("mutedDomainsList");

const optCacheEnabled = $("optCacheEnabled");
const cacheStatsText = $("cacheStatsText");
const clearCacheBtn = $("clearCacheBtn");

let settings = null;
let selectedProfileId = null;
const liveVoicesByProfile = new Map();

function showBanner(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.hidden = !text;
}

function curatedVoicesFor(provider) {
  if (provider === PROVIDER_TYPES.OPENAI) return CURATED_OPENAI_VOICES;
  if (provider === PROVIDER_TYPES.ELEVENLABS) return CURATED_ELEVENLABS_VOICES;
  return CURATED_KOKORO_VOICES;
}

function getSelectedProfile() {
  return settings.profiles.find((p) => p.id === selectedProfileId) || settings.profiles[0];
}

function readDraftFromForm() {
  const existing = getSelectedProfile();
  return {
    ...existing,
    name: pName.value.trim() || existing.name,
    provider: pProvider.value,
    baseUrl: pBaseUrl.value.trim(),
    apiKey: pApiKey.value,
    model: pModel.value.trim() || existing.model,
    format: pFormat.value,
    voice: pVoiceCustom.value.trim() || pVoiceSelect.value || existing.voice,
    blendVoice: pProvider.value === PROVIDER_TYPES.KOKORO_FASTAPI ? pBlendVoice.value : "",
    blendRatio: Number(pBlendRatio.value) / 100,
    useTimestamps: pUseTimestamps.checked,
    useApiSpeed: pUseApiSpeed.checked,
    authHeader: pAuthHeader.value.trim() || (pProvider.value === PROVIDER_TYPES.ELEVENLABS ? "xi-api-key" : "Authorization"),
    authPrefix: pAuthPrefix.value,
    timeoutMs: Math.max(5, Math.min(120, Number(pTimeoutSec.value) || 35)) * 1000,
    costPer1MChars: Math.max(0, Number(pCostRate.value) || 0),
  };
}

function updateBlendPreview() {
  const pct = Number(pBlendRatio.value) || 50;
  blendRatioLabel.textContent = `${pct}%`;
  const v = pVoiceCustom.value.trim() || pVoiceSelect.value || "af_heart";
  blendPreview.textContent = composeKokoroVoice(v, pBlendVoice.value, pct / 100);
}

function populateVoiceSelectors(provider, currentVoice, currentBlend) {
  const voices = liveVoicesByProfile.get(selectedProfileId) || curatedVoicesFor(provider);
  pVoiceSelect.textContent = "";
  let matched = false;
  for (const v of voices) {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = v.label === v.id ? v.id : `${v.label} (${v.id})`;
    if (v.id === currentVoice) {
      opt.selected = true;
      matched = true;
    }
    pVoiceSelect.appendChild(opt);
  }
  if (!matched && currentVoice) {
    const custom = document.createElement("option");
    custom.value = currentVoice;
    custom.textContent = `Custom (${currentVoice})`;
    custom.selected = true;
    pVoiceSelect.appendChild(custom);
  }
  pVoiceCustom.value = currentVoice || "";

  pBlendVoice.textContent = "";
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "None (single voice)";
  pBlendVoice.appendChild(noneOpt);
  for (const v of voices) {
    const opt = document.createElement("option");
    opt.value = v.id;
    opt.textContent = v.label === v.id ? v.id : `${v.label} (${v.id})`;
    if (v.id === currentBlend) opt.selected = true;
    pBlendVoice.appendChild(opt);
  }
  updateBlendPreview();
}

function renderProfileTabs() {
  profileTabs.textContent = "";
  for (const p of settings.profiles) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = `profile-tab${p.id === selectedProfileId ? " selected" : ""}`;
    if (p.id === settings.activeProfileId) {
      const dot = document.createElement("span");
      dot.className = "active-dot";
      dot.title = "Active profile";
      btn.appendChild(dot);
    }
    const label = document.createElement("span");
    label.textContent = p.name;
    btn.appendChild(label);
    btn.addEventListener("click", () => {
      selectedProfileId = p.id;
      showBanner(profileStatus, "");
      renderProfileTabs();
      renderProfileEditor();
    });
    profileTabs.appendChild(btn);
  }
}

function renderProviderVisibility(provider) {
  const isKokoro = provider === PROVIDER_TYPES.KOKORO_FASTAPI;
  const isOpenAI = provider === PROVIDER_TYPES.OPENAI;
  blendPanel.hidden = !isKokoro;
  tsToggleRow.hidden = isOpenAI;
  fetchVoicesBtn.hidden = isOpenAI;
  baseUrlHint.textContent = isKokoro
    ? "Your Google Cloud Run / Kokoro-FastAPI root URL (e.g. https://kokoro-tts-xxxx.a.run.app)."
    : isOpenAI
      ? "Default: https://api.openai.com (or any OpenAI-compatible proxy)."
      : "Default: https://api.elevenlabs.io.";
}

function renderProfileEditor() {
  const p = getSelectedProfile();
  selectedProfileId = p.id;
  pName.value = p.name;
  pProvider.value = p.provider;
  pBaseUrl.value = p.baseUrl;
  pApiKey.value = p.apiKey;
  pApiKey.type = "password";
  toggleKeyBtn.textContent = "Show";
  pModel.value = p.model;

  if (![...pFormat.options].some((o) => o.value === p.format)) {
    const opt = document.createElement("option");
    opt.value = p.format;
    opt.textContent = p.format;
    pFormat.appendChild(opt);
  }
  pFormat.value = p.format;
  pUseTimestamps.checked = p.useTimestamps !== false;
  pUseApiSpeed.checked = Boolean(p.useApiSpeed);
  pAuthHeader.value = p.authHeader;
  pAuthPrefix.value = p.authPrefix;
  pTimeoutSec.value = Math.round((p.timeoutMs || 35000) / 1000);
  pCostRate.value = p.costPer1MChars ?? 0;
  pBlendRatio.value = Math.round((p.blendRatio ?? 0.5) * 100);

  renderProviderVisibility(p.provider);
  populateVoiceSelectors(p.provider, p.voice, p.blendVoice);

  setActiveBtn.disabled = p.id === settings.activeProfileId;
  setActiveBtn.textContent = p.id === settings.activeProfileId ? "Active Profile ✓" : "Set Active";
  deleteProfileBtn.disabled = settings.profiles.length <= 1;
}

function renderGeneralPrefs() {
  optFloatingTrigger.checked = Boolean(settings.floatingTrigger);
  optSelectionPill.checked = Boolean(settings.selectionPill);
  optAdaptiveChunking.checked = settings.adaptiveChunking !== false;
  optSkipCitations.checked = settings.skipCitations !== false;
  optWordHighlight.checked = Boolean(settings.wordHighlight);
  optHighlight.checked = Boolean(settings.highlight);
  optReadCode.checked = Boolean(settings.readCode);
  optExtraction.value = settings.extraction || "smart";
  optTriggerSide.value = settings.triggerSide || "right";
  optLookahead.value = String(settings.lookahead || 2);
  optCacheEnabled.checked = settings.cacheEnabled !== false;

  const muted = settings.mutedDomains || [];
  mutedDomainsWrap.hidden = muted.length === 0;
  mutedDomainsList.textContent = "";
  for (const domain of muted) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "domain-chip";
    chip.textContent = `${domain} ×`;
    chip.title = `Re-enable floating button on ${domain}`;
    chip.addEventListener("click", async () => {
      const next = (settings.mutedDomains || []).filter((d) => d !== domain);
      settings = await saveSettings({ mutedDomains: next });
      renderGeneralPrefs();
    });
    mutedDomainsList.appendChild(chip);
  }
}

async function refreshCacheStats() {
  const res = await ext.runtime.sendMessage({ type: MSG.CACHE_INFO }).catch(() => null);
  if (!res || !res.ok) {
    cacheStatsText.textContent = "Cache status unavailable";
    return;
  }
  const mb = (res.totalBytes / (1024 * 1024)).toFixed(2);
  const maxMb = Math.round((res.maxBytes || 52428800) / (1024 * 1024));
  cacheStatsText.textContent = `${res.count} cached chunks · ${mb} MB / ${maxMb} MB`;
}

/** Defensive Firefox MV3 origin permission check (in case user restricted <all_urls> on Android). */
async function ensureOriginPermission(baseUrl) {
  const pattern = originPatternForUrl(baseUrl);
  if (!pattern || !ext.permissions?.contains) return true;
  try {
    const has = await ext.permissions.contains({ origins: [pattern] });
    if (has) return true;
    return await ext.permissions.request({ origins: [pattern] });
  } catch {
    return true;
  }
}

async function persistDraftProfile() {
  const draft = readDraftFromForm();
  const nextProfiles = settings.profiles.map((p) => (p.id === draft.id ? draft : p));
  settings = await saveSettings({ profiles: nextProfiles });
  renderProfileTabs();
  renderProfileEditor();
  return draft;
}

// ---- Event listeners ----
profileForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const draft = await persistDraftProfile();
  await ensureOriginPermission(draft.baseUrl);
  showBanner(profileStatus, `Saved "${draft.name}".`);
});

pProvider.addEventListener("change", () => {
  const preset = createPresetProfile(pProvider.value);
  if (!pBaseUrl.value.trim() || pBaseUrl.value.includes("api.openai.com") || pBaseUrl.value.includes("api.elevenlabs.io")) {
    pBaseUrl.value = preset.baseUrl;
  }
  pModel.value = preset.model;
  pFormat.value = preset.format;
  pAuthHeader.value = preset.authHeader;
  pAuthPrefix.value = preset.authPrefix;
  pTimeoutSec.value = Math.round(preset.timeoutMs / 1000);
  pCostRate.value = preset.costPer1MChars;
  pUseTimestamps.checked = preset.useTimestamps;
  renderProviderVisibility(pProvider.value);
  populateVoiceSelectors(pProvider.value, preset.voice, "");
});

pVoiceSelect.addEventListener("change", () => {
  pVoiceCustom.value = pVoiceSelect.value;
  updateBlendPreview();
});
pVoiceCustom.addEventListener("input", updateBlendPreview);
pBlendVoice.addEventListener("change", updateBlendPreview);
pBlendRatio.addEventListener("input", updateBlendPreview);

toggleKeyBtn.addEventListener("click", () => {
  const showing = pApiKey.type === "text";
  pApiKey.type = showing ? "password" : "text";
  toggleKeyBtn.textContent = showing ? "Show" : "Hide";
});

addProfileBtn.addEventListener("click", async () => {
  const type = addPresetSelect.value;
  const fresh = createPresetProfile(type, { name: `${createPresetProfile(type).name} ${settings.profiles.length + 1}` });
  settings = await saveSettings({ profiles: [...settings.profiles, fresh] });
  selectedProfileId = fresh.id;
  renderProfileTabs();
  renderProfileEditor();
  showBanner(profileStatus, `Created "${fresh.name}". Enter URL/key and click Save.`);
});

setActiveBtn.addEventListener("click", async () => {
  const draft = await persistDraftProfile();
  settings = await saveSettings({ activeProfileId: draft.id });
  renderProfileTabs();
  renderProfileEditor();
  showBanner(profileStatus, `"${draft.name}" is now your active TTS profile.`);
});

deleteProfileBtn.addEventListener("click", async () => {
  if (settings.profiles.length <= 1) return;
  const target = getSelectedProfile();
  const remaining = settings.profiles.filter((p) => p.id !== target.id);
  const nextActive = settings.activeProfileId === target.id ? remaining[0].id : settings.activeProfileId;
  settings = await saveSettings({ profiles: remaining, activeProfileId: nextActive });
  selectedProfileId = remaining[0].id;
  renderProfileTabs();
  renderProfileEditor();
  showBanner(profileStatus, `Deleted "${target.name}".`);
});

testConnBtn.addEventListener("click", async () => {
  const draft = readDraftFromForm();
  await ensureOriginPermission(draft.baseUrl);
  testConnBtn.disabled = true;
  showBanner(profileStatus, "Connecting / waking server…");
  try {
    const res = await ext.runtime.sendMessage({ type: MSG.TEST_CONNECTION, profile: draft });
    if (res?.ok) {
      showBanner(profileStatus, res.message || `Connected in ${res.elapsedMs} ms`);
    } else {
      showBanner(profileStatus, res?.error?.message || "Connection test failed", true);
    }
  } catch (err) {
    showBanner(profileStatus, err?.message || "Connection test failed", true);
  } finally {
    testConnBtn.disabled = false;
  }
});

fetchVoicesBtn.addEventListener("click", async () => {
  const draft = readDraftFromForm();
  await ensureOriginPermission(draft.baseUrl);
  fetchVoicesBtn.disabled = true;
  showBanner(profileStatus, "Fetching voices…");
  try {
    const res = await ext.runtime.sendMessage({ type: MSG.FETCH_VOICES, profile: draft });
    if (res?.ok && Array.isArray(res.voices)) {
      liveVoicesByProfile.set(draft.id, res.voices);
      populateVoiceSelectors(draft.provider, draft.voice, draft.blendVoice);
      showBanner(profileStatus, `Loaded ${res.voices.length} ${res.live ? "live" : "curated"} voices.`);
    } else {
      showBanner(profileStatus, res?.error?.message || "Could not fetch voices", true);
    }
  } catch (err) {
    showBanner(profileStatus, err?.message || "Could not fetch voices", true);
  } finally {
    fetchVoicesBtn.disabled = false;
  }
});

// ---- Config Transfer ----
copyConfigBtn.addEventListener("click", async () => {
  const json = exportConfigJson(settings, { includeKeys: includeKeysCheck.checked });
  importJsonArea.value = json;
  try {
    await navigator.clipboard.writeText(json);
    showBanner(
      transferStatus,
      includeKeysCheck.checked
        ? "Copied full config WITH API keys to clipboard."
        : "Copied config template (API keys redacted) to clipboard.",
    );
  } catch {
    showBanner(transferStatus, "Config JSON placed in box below — select and copy it.");
  }
});

importConfigBtn.addEventListener("click", async () => {
  try {
    const parsed = parseConfigJson(importJsonArea.value, settings);
    settings = await saveSettings(parsed);
    selectedProfileId = settings.activeProfileId;
    renderProfileTabs();
    renderProfileEditor();
    renderGeneralPrefs();
    showBanner(transferStatus, `Imported ${settings.profiles.length} profiles successfully.`);
  } catch (err) {
    showBanner(transferStatus, err?.message || "Import failed", true);
  }
});

// ---- General preferences bindings ----
const bindPref = (el, key, getVal) => {
  el.addEventListener("change", async () => {
    settings = await saveSettings({ [key]: getVal(el) });
    renderGeneralPrefs();
  });
};
bindPref(optFloatingTrigger, "floatingTrigger", (e) => e.checked);
bindPref(optSelectionPill, "selectionPill", (e) => e.checked);
bindPref(optAdaptiveChunking, "adaptiveChunking", (e) => e.checked);
bindPref(optSkipCitations, "skipCitations", (e) => e.checked);
bindPref(optWordHighlight, "wordHighlight", (e) => e.checked);
bindPref(optHighlight, "highlight", (e) => e.checked);
bindPref(optReadCode, "readCode", (e) => e.checked);
bindPref(optExtraction, "extraction", (e) => e.value);
bindPref(optTriggerSide, "triggerSide", (e) => e.value);
bindPref(optLookahead, "lookahead", (e) => Number(e.value));
bindPref(optCacheEnabled, "cacheEnabled", (e) => e.checked);

clearCacheBtn.addEventListener("click", async () => {
  await ext.runtime.sendMessage({ type: MSG.CACHE_CLEAR });
  await refreshCacheStats();
});

async function init() {
  settings = await getSettings();
  selectedProfileId = settings.activeProfileId;
  renderProfileTabs();
  renderProfileEditor();
  renderGeneralPrefs();
  await refreshCacheStats();
}

init().catch((err) => showBanner(profileStatus, err?.message || "Failed to load settings", true));
