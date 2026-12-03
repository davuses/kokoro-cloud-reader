// Cross-context WebExtension helpers & message protocol constants for Firefox MV3.

export const ext = globalThis.browser ?? globalThis.chrome;

export const MSG = {
  // Content/Reader -> Background
  SYNTHESIZE: "kcr:synthesize",
  CANCEL_SYNTH: "kcr:cancelSynthesize",
  FETCH_VOICES: "kcr:fetchVoices",
  TEST_CONNECTION: "kcr:testConnection",
  OPEN_READER_TAB: "kcr:openReaderTab",
  GET_READER_DOC: "kcr:getReaderDoc",
  CACHE_INFO: "kcr:cacheInfo",
  CACHE_CLEAR: "kcr:cacheClear",
  STATE_BROADCAST: "kcr:stateBroadcast",

  // Popup -> Content/Reader (or via Background)
  GET_PAGE_INFO: "kcr:getPageInfo",
  GET_PLAYBACK_STATE: "kcr:getPlaybackState",
  START_READING: "kcr:startReading",
  START_SELECTION: "kcr:startSelection",
  EXTRACT_FOR_READER: "kcr:extractForReader",
  PAUSE: "kcr:pause",
  RESUME: "kcr:resume",
  TOGGLE: "kcr:toggle",
  TOGGLE_OR_START: "kcr:toggleOrStart",
  STOP: "kcr:stop",
  NEXT: "kcr:next",
  PREV: "kcr:prev",
  SEEK_TO: "kcr:seekTo",
  SET_SPEED: "kcr:setSpeed",
  SWITCH_PROFILE: "kcr:switchProfile",
};

export const ERR_CODE = {
  CONFIG: "ERR_CONFIG",
  AUTH: "ERR_AUTH",
  RATE_LIMIT: "ERR_RATE_LIMIT",
  TIMEOUT: "ERR_TIMEOUT",
  SERVER: "ERR_SERVER",
  NETWORK: "ERR_NETWORK",
  ABORTED: "ERR_ABORTED",
};

export class TtsError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, retryable?: boolean, profileId?: string }} [opts]
   */
  constructor(message, { code = ERR_CODE.NETWORK, status = 0, retryable = false, profileId = "" } = {}) {
    super(message);
    this.name = "TtsError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.profileId = profileId;
  }

  toJSON() {
    return {
      message: this.message,
      code: this.code,
      status: this.status,
      retryable: this.retryable,
      profileId: this.profileId,
    };
  }
}

/** Normalize a base URL to an origin match pattern for browser.permissions (e.g. "https://example.com/*"). */
export function originPatternForUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return null;
  }
}

/** Safely strip trailing slashes from a base URL. */
export function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || "").trim().replace(/\/+$/, "");
}
