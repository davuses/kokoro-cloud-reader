// Multi-profile settings schema, defaults, cost estimation, and JSON import/export for mobile transfer.
import { ext } from "./protocol.js";

export const PROVIDER_TYPES = {
  KOKORO_FASTAPI: "kokoro-fastapi",
  OPENAI: "openai",
  ELEVENLABS: "elevenlabs",
};

export const CURATED_KOKORO_VOICES = [
  { id: "af_heart", label: "Heart (US Female)" },
  { id: "af_bella", label: "Bella (US Female)" },
  { id: "af_sarah", label: "Sarah (US Female)" },
  { id: "af_sky", label: "Sky (US Female)" },
  { id: "bf_emma", label: "Emma (UK Female)" },
  { id: "bf_isabella", label: "Isabella (UK Female)" },
  { id: "am_michael", label: "Michael (US Male)" },
  { id: "am_fenrir", label: "Fenrir (US Male)" },
  { id: "am_puck", label: "Puck (US Male)" },
  { id: "bm_george", label: "George (UK Male)" },
  { id: "bm_fable", label: "Fable (UK Male)" },
];

export const CURATED_OPENAI_VOICES = [
  { id: "coral", label: "Coral" },
  { id: "nova", label: "Nova" },
  { id: "alloy", label: "Alloy" },
  { id: "ash", label: "Ash" },
  { id: "ballad", label: "Ballad" },
  { id: "echo", label: "Echo" },
  { id: "fable", label: "Fable" },
  { id: "onyx", label: "Onyx" },
  { id: "sage", label: "Sage" },
  { id: "shimmer", label: "Shimmer" },
  { id: "verse", label: "Verse" },
];

export const CURATED_ELEVENLABS_VOICES = [
  { id: "21m00Tcm4TlvDq8ikWAM", label: "Rachel" },
  { id: "EXAVITQu4vr4xnSDxMaL", label: "Bella" },
  { id: "ErXwobaYiN019PkySvjV", label: "Antoni" },
  { id: "TxGEqnHWrfWFTfGW9XjX", label: "Josh" },
  { id: "pNInz6obpgDQGcFmaJgB", label: "Adam" },
  { id: "Xb7hH8MSUJpSbSDYk0k2", label: "Alice" },
];

export function createPresetProfile(providerType, overrides = {}) {
  const id = overrides.id || `${providerType}-${Date.now().toString(36)}`;
  if (providerType === PROVIDER_TYPES.OPENAI) {
    return {
      id,
      name: "OpenAI TTS",
      provider: PROVIDER_TYPES.OPENAI,
      baseUrl: "https://api.openai.com",
      apiKey: "",
      authHeader: "Authorization",
      authPrefix: "Bearer ",
      model: "gpt-4o-mini-tts",
      voice: "coral",
      blendVoice: "",
      blendRatio: 0.5,
      format: "mp3",
      useTimestamps: false,
      useApiSpeed: false,
      timeoutMs: 15000,
      costPer1MChars: 15,
      ...overrides,
    };
  }
  if (providerType === PROVIDER_TYPES.ELEVENLABS) {
    return {
      id,
      name: "ElevenLabs",
      provider: PROVIDER_TYPES.ELEVENLABS,
      baseUrl: "https://api.elevenlabs.io",
      apiKey: "",
      authHeader: "xi-api-key",
      authPrefix: "",
      model: "eleven_flash_v2_5",
      voice: "21m00Tcm4TlvDq8ikWAM",
      blendVoice: "",
      blendRatio: 0.5,
      format: "mp3_44100_128",
      useTimestamps: true,
      useApiSpeed: false,
      timeoutMs: 18000,
      costPer1MChars: 150,
      ...overrides,
    };
  }
  // Default: GCP Kokoro-FastAPI
  return {
    id,
    name: "GCP Kokoro",
    provider: PROVIDER_TYPES.KOKORO_FASTAPI,
    baseUrl: "",
    apiKey: "",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    model: "kokoro",
    voice: "af_heart",
    blendVoice: "",
    blendRatio: 0.5,
    format: "opus",
    useTimestamps: true,
    useApiSpeed: false,
    timeoutMs: 35000,
    costPer1MChars: 0,
    ...overrides,
  };
}

export const DEFAULT_PROFILES = [
  createPresetProfile(PROVIDER_TYPES.KOKORO_FASTAPI, { id: "gcp-kokoro", name: "GCP Kokoro" }),
  createPresetProfile(PROVIDER_TYPES.OPENAI, { id: "openai-tts", name: "OpenAI TTS" }),
  createPresetProfile(PROVIDER_TYPES.ELEVENLABS, { id: "elevenlabs", name: "ElevenLabs" }),
];

export const DEFAULT_SETTINGS = {
  schemaVersion: 1,
  activeProfileId: "gcp-kokoro",
  profiles: DEFAULT_PROFILES,
  speed: 1.0,
  volume: 1.0,
  highlight: true,
  wordHighlight: true,
  autoScroll: true,
  floatingTrigger: true,
  triggerSide: "right", // "right" | "left"
  triggerTopPct: 72,
  selectionPill: true,
  mutedDomains: [],
  extraction: "smart", // "smart" | "all"
  readCode: false,
  skipCitations: true,
  adaptiveChunking: true,
  lookahead: 2,
  cacheEnabled: true,
  readerTheme: "light", // "light" | "sepia" | "dark"
  readerFontSize: 18,
};

const STORAGE_KEY = "kcr_settings";

function normalizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const provider = Object.values(PROVIDER_TYPES).includes(raw.provider)
    ? raw.provider
    : PROVIDER_TYPES.KOKORO_FASTAPI;
  const base = createPresetProfile(provider, { id: String(raw.id || `${provider}-${Math.random().toString(36).slice(2, 7)}`) });
  return {
    ...base,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : base.name,
    baseUrl: typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : base.baseUrl,
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : base.apiKey,
    authHeader: typeof raw.authHeader === "string" && raw.authHeader.trim() ? raw.authHeader.trim() : base.authHeader,
    authPrefix: typeof raw.authPrefix === "string" ? raw.authPrefix : base.authPrefix,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : base.model,
    voice: typeof raw.voice === "string" && raw.voice.trim() ? raw.voice.trim() : base.voice,
    blendVoice: typeof raw.blendVoice === "string" ? raw.blendVoice.trim() : "",
    blendRatio: Number.isFinite(Number(raw.blendRatio)) ? Math.max(0, Math.min(1, Number(raw.blendRatio))) : 0.5,
    format: typeof raw.format === "string" && raw.format.trim() ? raw.format.trim() : base.format,
    useTimestamps: raw.useTimestamps !== undefined ? Boolean(raw.useTimestamps) : base.useTimestamps,
    useApiSpeed: raw.useApiSpeed !== undefined ? Boolean(raw.useApiSpeed) : base.useApiSpeed,
    timeoutMs: Number.isFinite(Number(raw.timeoutMs)) ? Math.max(3000, Math.min(120000, Number(raw.timeoutMs))) : base.timeoutMs,
    costPer1MChars: Number.isFinite(Number(raw.costPer1MChars)) ? Math.max(0, Number(raw.costPer1MChars)) : base.costPer1MChars,
  };
}

export function normalizeSettings(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === "object" ? raw : {}) };
  const profiles = Array.isArray(merged.profiles)
    ? merged.profiles.map(normalizeProfile).filter(Boolean)
    : [];
  const finalProfiles = profiles.length ? profiles : DEFAULT_PROFILES.map((p) => ({ ...p }));
  const activeExists = finalProfiles.some((p) => p.id === merged.activeProfileId);
  return {
    ...DEFAULT_SETTINGS,
    ...merged,
    profiles: finalProfiles,
    activeProfileId: activeExists ? merged.activeProfileId : finalProfiles[0].id,
    speed: Math.max(0.5, Math.min(2.5, Number(merged.speed) || 1.0)),
    volume: Math.max(0, Math.min(1, Number(merged.volume ?? 1.0))),
    triggerTopPct: Math.max(10, Math.min(88, Number(merged.triggerTopPct) || 72)),
    lookahead: Math.max(1, Math.min(5, Math.round(Number(merged.lookahead) || 2))),
    readerFontSize: Math.max(14, Math.min(28, Math.round(Number(merged.readerFontSize) || 18))),
    mutedDomains: Array.isArray(merged.mutedDomains)
      ? [...new Set(merged.mutedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
      : [],
  };
}

export function getActiveProfile(settings) {
  const s = normalizeSettings(settings);
  return s.profiles.find((p) => p.id === s.activeProfileId) || s.profiles[0];
}

export function isProfileConfigured(profile) {
  if (!profile) return false;
  if (profile.provider === PROVIDER_TYPES.KOKORO_FASTAPI) {
    return /^https?:\/\/.+/i.test(profile.baseUrl || "");
  }
  return /^https?:\/\/.+/i.test(profile.baseUrl || "") && Boolean((profile.apiKey || "").trim());
}

/** Compose Kokoro-FastAPI voice string (supports native blending syntax e.g. "af_heart(70)+af_bella(30)"). */
export function composeKokoroVoice(voice, blendVoice, blendRatio = 0.5) {
  const v1 = String(voice || "af_heart").trim();
  const v2 = String(blendVoice || "").trim();
  if (!v2 || v2 === "none" || v2 === v1) return v1;
  const r = Math.max(0, Math.min(1, Number(blendRatio) || 0.5));
  if (r <= 0.01) return v1;
  if (r >= 0.99) return v2;
  const w2 = Math.round(r * 100);
  const w1 = 100 - w2;
  return `${v1}(${w1})+${v2}(${w2})`;
}

/** Rough cost estimate for transparency before synthesizing long articles. */
export function estimateCost(profile, charCount) {
  const chars = Math.max(0, Number(charCount) || 0);
  const rate = Number(profile?.costPer1MChars) || 0;
  if (rate <= 0) {
    return { usd: 0, label: "Self-hosted" };
  }
  const usd = (chars / 1_000_000) * rate;
  if (usd < 0.005) return { usd, label: "<$0.01" };
  return { usd, label: `~$${usd.toFixed(2)}` };
}

/** Serialize settings for mobile copy/paste transfer (optionally stripping API keys). */
export function exportConfigJson(settings, { includeKeys = false } = {}) {
  const norm = normalizeSettings(settings);
  const payload = {
    kokoroCloudReaderConfig: 1,
    activeProfileId: norm.activeProfileId,
    profiles: norm.profiles.map((p) => ({
      ...p,
      apiKey: includeKeys ? p.apiKey : "",
    })),
    speed: norm.speed,
    highlight: norm.highlight,
    wordHighlight: norm.wordHighlight,
    autoScroll: norm.autoScroll,
    floatingTrigger: norm.floatingTrigger,
    selectionPill: norm.selectionPill,
    extraction: norm.extraction,
    readCode: norm.readCode,
    skipCitations: norm.skipCitations,
    adaptiveChunking: norm.adaptiveChunking,
    lookahead: norm.lookahead,
    cacheEnabled: norm.cacheEnabled,
    readerTheme: norm.readerTheme,
    readerFontSize: norm.readerFontSize,
    mutedDomains: norm.mutedDomains,
  };
  return JSON.stringify(payload, null, 2);
}

/** Parse and validate pasted config JSON. Preserves existing API keys when imported keys are blank. */
export function parseConfigJson(jsonText, currentSettings = DEFAULT_SETTINGS) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || ""));
  } catch (e) {
    throw new Error(`Invalid JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.profiles) || !parsed.profiles.length) {
    throw new Error("Config JSON must contain a non-empty 'profiles' array.");
  }
  const existing = normalizeSettings(currentSettings);
  const existingById = new Map(existing.profiles.map((p) => [p.id, p]));
  const mergedProfiles = parsed.profiles
    .map((raw) => {
      const p = normalizeProfile(raw);
      if (!p) return null;
      if (!p.apiKey && existingById.has(p.id)) {
        p.apiKey = existingById.get(p.id).apiKey;
      }
      return p;
    })
    .filter(Boolean);

  if (!mergedProfiles.length) {
    throw new Error("No valid profiles found in config JSON.");
  }
  return normalizeSettings({
    ...existing,
    ...parsed,
    profiles: mergedProfiles,
  });
}

/** Redact API keys before sending settings to webpage content scripts. */
export function redactSettingsForContent(settings) {
  const norm = normalizeSettings(settings);
  return {
    ...norm,
    profiles: norm.profiles.map(({ apiKey, ...safe }) => ({
      ...safe,
      hasApiKey: Boolean((apiKey || "").trim()),
      configured: isProfileConfigured({ ...safe, apiKey }),
    })),
  };
}

export async function getSettings() {
  const stored = await ext.storage.local.get(STORAGE_KEY);
  return normalizeSettings(stored?.[STORAGE_KEY]);
}

export async function saveSettings(patch) {
  const current = await getSettings();
  const next = normalizeSettings({ ...current, ...patch });
  await ext.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

export function onSettingsChanged(callback) {
  ext.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[STORAGE_KEY]) {
      callback(normalizeSettings(changes[STORAGE_KEY].newValue));
    }
  });
}
