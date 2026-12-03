// Shared remote-TTS playback engine for both Content Script (in-page) and Reader Tab:
//  - Single reused <audio> element (preserves Android AudioFocus & lock-screen MediaSession across batches)
//  - Rolling lookahead prefetch queue (absorbs cellular jitter & screen-off timer throttling)
//  - Hybrid speed control (instant $0 playbackRate by default; API native speed only if profile enables it)
//  - Cloud Run cold-start "waking" feedback (> 2.5s latency)
//  - Manual-only failover on errors (never silently switches to a paid provider)
//  - Automatic Tier-2 moz-extension:// player-frame fallback if a webpage's media-src CSP blocks blob: audio
import { ext, MSG } from "./protocol.js";
import { alignTimestampsToBatch, base64ToArrayBuffer, findCueAtTime } from "../providers/timestamps.js";
import { computeInterBatchPauseMs } from "./chunker.js";

const WAKE_HINT_MS = 2500;

/**
 * Generate a tiny 10-second silent 8 kHz 8-bit PCM WAV Blob URL (~80 KB).
 * Looping this silently while playback is active keeps Firefox for Android's
 * foreground MediaSession & AudioFocus alive across batch swaps and cellular fetches
 * when the screen is off.
 */
function createSilentWavBlobUrl(durationSec = 10, sampleRate = 8000) {
  const numSamples = durationSec * sampleRate;
  const buf = new ArrayBuffer(44 + numSamples);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true); // ByteRate = sampleRate * 1 * 1
  view.setUint16(32, 1, true); // BlockAlign
  view.setUint16(34, 8, true); // 8-bit unsigned PCM
  writeStr(36, "data");
  view.setUint32(40, numSamples, true);
  new Uint8Array(buf, 44).fill(0x80); // 0x80 = exact digital silence in 8-bit unsigned PCM
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

/**
 * Hidden moz-extension:// iframe playback sink used ONLY when a host webpage's strict
 * Content-Security-Policy (media-src) blocks blob: URLs on in-page <audio>.
 */
class FrameAudioSink {
  constructor() {
    this.iframe = null;
    this.readyPromise = null;
    this.listeners = { timeupdate: [], ended: [], error: [], playing: [] };
    this.currentTime = 0;
    this.duration = 0;
    this._onMsg = this._handleMessage.bind(this);
  }

  _handleMessage(ev) {
    if (!this.iframe || ev.source !== this.iframe.contentWindow) return;
    const d = ev.data;
    if (!d || d.ns !== "kcr-player-frame") return;
    if (d.type === "ready") {
      this._resolveReady?.();
    } else if (d.type === "timeupdate") {
      this.currentTime = d.currentTime || 0;
      this.duration = d.duration || 0;
      this.listeners.timeupdate.forEach((fn) => fn(this.currentTime, this.duration));
    } else if (d.type === "ended") {
      this.listeners.ended.forEach((fn) => fn());
    } else if (d.type === "playing") {
      this.listeners.playing.forEach((fn) => fn());
    } else if (d.type === "error") {
      this.listeners.error.forEach((fn) => fn(new Error(d.message || "Frame audio error")));
    }
  }

  async init() {
    if (this.readyPromise) return this.readyPromise;
    window.addEventListener("message", this._onMsg);
    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      const timer = setTimeout(() => {
        reject(new Error("CSP_FRAME_BLOCKED"));
      }, 2200);
      const origResolve = resolve;
      this._resolveReady = () => {
        clearTimeout(timer);
        origResolve();
      };
      const frame = document.createElement("iframe");
      frame.src = ext.runtime.getURL("player-frame/player-frame.html");
      frame.setAttribute("aria-hidden", "true");
      frame.allow = "autoplay";
      frame.style.cssText =
        "position:fixed;width:1px;height:1px;opacity:0;pointer-events:none;border:0;left:-9999px;top:-9999px;";
      (document.body || document.documentElement).appendChild(frame);
      this.iframe = frame;
    });
    return this.readyPromise;
  }

  post(msg, transfer = []) {
    this.iframe?.contentWindow?.postMessage({ ns: "kcr-player-frame", ...msg }, "*", transfer);
  }

  async playBuffer(arrayBuffer, mimeType, { speed = 1.0, volume = 1.0 } = {}) {
    await this.init();
    const copy = arrayBuffer.slice(0);
    this.currentTime = 0;
    this.post({ type: "loadAndPlay", audioBytes: copy, mimeType, speed, volume }, [copy]);
  }

  pause() {
    this.post({ type: "pause" });
  }

  resume() {
    this.post({ type: "resume" });
  }

  stop() {
    this.post({ type: "stop" });
  }

  setRate(rate) {
    this.post({ type: "setRate", rate });
  }

  setVolume(volume) {
    this.post({ type: "setVolume", volume });
  }

  on(ev, fn) {
    this.listeners[ev]?.push(fn);
  }

  destroy() {
    window.removeEventListener("message", this._onMsg);
    this.iframe?.remove();
    this.iframe = null;
    this.readyPromise = null;
  }
}

export class RemoteAudioPlayer {
  /**
   * @param {object} opts
   * @param {(state:object)=>void} opts.onState
   * @param {(cueInfo:{batchIdx:number, cue:object|null, batch:object})=>void} opts.onWordCue
   * @param {boolean} [opts.allowFrameFallback]
   */
  constructor({ onState, onWordCue, allowFrameFallback = true } = {}) {
    this.onState = onState || (() => {});
    this.onWordCue = onWordCue || (() => {});
    this.allowFrameFallback = allowFrameFallback;

    // Single persistent <audio> element (keeps Android MediaSession & AudioFocus alive across chunks)
    this.audio = new Audio();
    this.audio.preload = "auto";
    try {
      this.audio.preservesPitch = true;
      this.audio.mozPreservesPitch = true;
    } catch {}

    this.frameSink = null;
    this.usingFrameSink = false;
    this.currentBlobUrl = null;
    this.keepAliveAudio = null;
    this.keepAliveUrl = null;

    this.session = null; // { batches, title, siteName, totalChars, profile, settings }
    this.sessionId = 0;
    this.epoch = 0;
    this.batchIdx = 0;
    this.status = "idle"; // idle | loading | waking | playing | paused | error | done
    this.error = null;
    this.cspBlocked = false;
    this.wakingSec = 0;
    this.wakeTimer = null;
    this.pauseTimer = null;
    this.seekTimer = null;
    this.pendingNextBatchIdx = null;
    this.pausedWhileLoading = false;
    this.speed = 1.0;
    this.volume = 1.0;

    // Rolling prefetch cache: batchIdx -> { promise, ready, blobUrl, audioBytes, mimeType, cues, fromCache }
    this.prefetch = new Map();
    this.activeCues = null;
    this.lastCueIdx = -1;
    this.rafId = 0;
    this._bindAudioEvents();
  }

  _bindAudioEvents() {
    this.audio.addEventListener("ended", () => {
      if (this.usingFrameSink) return;
      this._onBatchEnded();
    });
    this.audio.addEventListener("timeupdate", () => {
      if (this.usingFrameSink) return;
      this._syncWordCue(this.audio.currentTime);
    });
    this.audio.addEventListener("playing", () => {
      if (this.usingFrameSink) return;
      this._clearWakeTimer();
      if (this.status === "loading" || this.status === "waking") {
        this.status = "playing";
        this._updateMediaSessionState("playing");
        this._emit();
      }
      this._startRaf();
    });
    this.audio.addEventListener("error", () => {
      if (this.usingFrameSink || !this.session || this.status === "idle" || this.status === "paused") return;
      this._handleAudioElementFailure(this.audio.error);
    });
  }

  _startRaf() {
    if (this.rafId) return;
    const tick = () => {
      this.rafId = 0;
      if (this.status !== "playing") return;
      const t = this.usingFrameSink ? this.frameSink?.currentTime || 0 : this.audio.currentTime;
      this._syncWordCue(t);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  _stopRaf() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  _syncWordCue(timeSec) {
    if (!this.session || !this.activeCues) return;
    const batch = this.session.batches[this.batchIdx];
    if (!batch) return;
    const hit = findCueAtTime(this.activeCues, timeSec);
    const idx = hit ? hit.index : -1;
    if (idx !== this.lastCueIdx) {
      this.lastCueIdx = idx;
      this.onWordCue({ batchIdx: this.batchIdx, cue: hit ? hit.cue : null, batch });
    }
  }

  _clearWakeTimer() {
    if (this.wakeTimer) {
      clearInterval(this.wakeTimer);
      this.wakeTimer = null;
    }
    this.wakingSec = 0;
  }

  _startWakeTimer(epoch) {
    this._clearWakeTimer();
    const startedAt = Date.now();
    this.wakeTimer = setInterval(() => {
      if (epoch !== this.epoch || (this.status !== "loading" && this.status !== "waking")) {
        this._clearWakeTimer();
        return;
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= WAKE_HINT_MS) {
        this.status = "waking";
        this.wakingSec = Math.floor(elapsed / 1000);
        this._emit();
      }
    }, 500);
  }

  _revokeAllPrefetch() {
    for (const item of this.prefetch.values()) {
      if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
    }
    this.prefetch.clear();
    if (this.currentBlobUrl) {
      URL.revokeObjectURL(this.currentBlobUrl);
      this.currentBlobUrl = null;
    }
  }

  _setupMediaSession() {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator) || !this.session) return;
    try {
      const artworkUrl = ext?.runtime?.getURL ? ext.runtime.getURL("icons/icon128.png") : "";
      navigator.mediaSession.metadata = new MediaMetadata({
        title: this.session.title || "Web Article",
        artist: this.session.profile?.name || "Kokoro Cloud Reader",
        album: this.session.siteName || "Firefox Reader",
        artwork: artworkUrl ? [{ src: artworkUrl, sizes: "128x128", type: "image/png" }] : [],
      });
      const safeSet = (action, handler) => {
        try {
          navigator.mediaSession.setActionHandler(action, handler);
        } catch {}
      };
      safeSet("play", () => this.resume());
      safeSet("pause", () => this.pause());
      safeSet("stop", () => this.stop());
      safeSet("previoustrack", () => this.prev());
      safeSet("nexttrack", () => this.next());
      safeSet("seekbackward", () => this.prev());
      safeSet("seekforward", () => this.next());
    } catch {}
  }

  _updateMediaSessionState(playbackState) {
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playbackState;
      if (playbackState === "playing" && !this.usingFrameSink && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        navigator.mediaSession.setPositionState?.({
          duration: this.audio.duration,
          playbackRate: this.audio.playbackRate || 1,
          position: Math.min(this.audio.currentTime || 0, this.audio.duration),
        });
      }
    } catch {}
  }

  /** Send MSG.SYNTHESIZE with a hard client-side watchdog (protects against Firefox MV3 Event Page kills/dropped replies). */
  _sendSynthesizeWithWatchdog(payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject({
          message: `Server response timed out after ${Math.round(timeoutMs / 1000)}s`,
          code: "ERR_TIMEOUT",
          retryable: true,
        });
      }, timeoutMs);

      Promise.resolve(ext.runtime.sendMessage(payload))
        .then((res) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(res);
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject({
            message: err?.message || "Extension background connection lost",
            code: "ERR_NETWORK",
            retryable: true,
          });
        });
    });
  }

  /** Request synthesis for `idx` via background proxy (with IndexedDB cache & zombie-promise recovery). */
  _ensurePrefetch(idx, epoch) {
    if (!this.session || idx < 0 || idx >= this.session.batches.length) return null;
    const sessionId = this.sessionId;
    const profile = this.session.profile;
    const watchdogMs = Math.min(Math.max(Number(profile?.timeoutMs) || 30000, 15000) + 5000, 40000);
    const existing = this.prefetch.get(idx);
    const isStalePending = existing && !existing.ready && !existing.error && Date.now() - (existing.startedAt || 0) > watchdogMs;
    if (existing && !existing.error && !existing.cancelled && !isStalePending) return existing;
    if (existing) {
      if (existing.blobUrl) URL.revokeObjectURL(existing.blobUrl);
      this.prefetch.delete(idx);
    }

    const batch = this.session.batches[idx];
    const settings = this.session.settings;
    const item = { promise: null, ready: null, blobUrl: null, error: null, cancelled: false, startedAt: Date.now() };
    const basePayload = {
      type: MSG.SYNTHESIZE,
      profileId: profile.id,
      text: batch.speechText,
      speed: profile.useApiSpeed ? this.speed : 1.0,
      wantTimestamps: Boolean(settings.wordHighlight),
    };

    const runFetch = async () => {
      let res;
      try {
        res = await this._sendSynthesizeWithWatchdog(basePayload, watchdogMs);
      } catch (firstErr) {
        // Auto-recover once if Firefox MV3 suspended/restarted the background Event Page mid-request
        if (sessionId !== this.sessionId) {
          item.cancelled = true;
          if (this.prefetch.get(idx) === item) this.prefetch.delete(idx);
          return null;
        }
        if (firstErr?.retryable && epoch === this.epoch) {
          res = await this._sendSynthesizeWithWatchdog({ ...basePayload, bypassInFlight: true }, watchdogMs);
        } else {
          throw firstErr;
        }
      }
      if (sessionId !== this.sessionId) {
        item.cancelled = true;
        if (this.prefetch.get(idx) === item) this.prefetch.delete(idx);
        return null;
      }
      if (!res || !res.ok) {
        const err = res?.error || { message: "Synthesis failed", code: "ERR_NETWORK" };
        if (err.code === "ERR_ABORTED") {
          item.cancelled = true;
          if (this.prefetch.get(idx) === item) this.prefetch.delete(idx);
          return null;
        }
        item.error = err;
        throw err;
      }
      const bytes = res.audioBase64
        ? base64ToArrayBuffer(res.audioBase64)
        : res.audioBytes instanceof ArrayBuffer
          ? res.audioBytes
          : res.audioBytes?.buffer
            ? res.audioBytes.buffer.slice(res.audioBytes.byteOffset, res.audioBytes.byteOffset + res.audioBytes.byteLength)
            : new ArrayBuffer(0);
      const mimeType = res.mimeType || "audio/mpeg";
      const blob = new Blob([bytes], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      const cues = alignTimestampsToBatch(res.timestamps, batch);
      item.blobUrl = blobUrl;
      item.ready = {
        audioBytes: bytes,
        mimeType,
        blobUrl,
        cues,
        fromCache: Boolean(res.fromCache),
        profileName: res.profileName || profile.name,
      };
      return item.ready;
    };

    item.promise = runFetch().catch((err) => {
      item.error = err;
      if (this.prefetch.get(idx) === item) this.prefetch.delete(idx);
      throw err;
    });

    // Prevent unhandled rejections on speculative lookahead fetches
    item.promise.catch(() => {});
    this.prefetch.set(idx, item);
    return item;
  }

  async _scheduleLookahead(fromIdx, epoch) {
    if (!this.session) return;
    // Release blob URLs far behind current index to keep mobile RAM low
    for (const [k, item] of this.prefetch.entries()) {
      if (k < fromIdx - 2) {
        if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
        this.prefetch.delete(k);
      }
    }
    // Sequential lookahead: finish N+1 before starting N+2 so single-worker / GPU / Cloud Run
    // concurrency=1 backends never queue N+2 behind N+1 and hit client timeouts.
    const lookahead = Math.max(1, Math.min(4, Number(this.session.settings?.lookahead) || 2));
    const maxIdx = Math.min(this.session.batches.length - 1, fromIdx + lookahead);
    for (let i = fromIdx + 1; i <= maxIdx; i++) {
      if (epoch !== this.epoch || !this.session) return;
      const item = this._ensurePrefetch(i, epoch);
      if (!item) return;
      if (!item.ready) {
        try {
          await item.promise;
        } catch {
          return;
        }
      }
    }
  }

  async _handleAudioElementFailure(mediaErr) {
    const item = this.prefetch.get(this.batchIdx);
    const ready = item?.ready;
    // Try Tier-2 moz-extension:// player-frame fallback if page CSP blocked blob: media
    if (this.allowFrameFallback && !this.usingFrameSink && ready?.audioBytes) {
      try {
        if (!this.frameSink) {
          this.frameSink = new FrameAudioSink();
          this.frameSink.on("ended", () => this._onBatchEnded());
          this.frameSink.on("timeupdate", (t) => this._syncWordCue(t));
          this.frameSink.on("playing", () => {
            this._clearWakeTimer();
            if (this.status === "loading" || this.status === "waking") {
              this.status = "playing";
              this._emit();
            }
            this._startRaf();
          });
          this.frameSink.on("error", (err) => {
            this._failPlayback({ message: err.message, code: "ERR_CSP" }, true);
          });
        }
        await this.frameSink.init();
        this.usingFrameSink = true;
        const rate = this.session?.profile?.useApiSpeed ? 1.0 : this.speed;
        await this.frameSink.playBuffer(ready.audioBytes, ready.mimeType, { speed: rate, volume: this.volume });
        this.status = "playing";
        this._emit();
        return;
      } catch {
        this._failPlayback(
          {
            message: "This site's security policy blocks inline audio. Open in Reader Tab for uninterrupted listening.",
            code: "ERR_CSP",
          },
          true,
        );
        return;
      }
    }
    this._failPlayback(
      {
        message: mediaErr?.message || "Audio playback failed on this page. Try Open in Reader Tab.",
        code: "ERR_AUDIO",
      },
      true,
    );
  }

  _startKeepAlive() {
    if (typeof Audio === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) return;
    try {
      if (!this.keepAliveUrl) {
        this.keepAliveUrl = createSilentWavBlobUrl(10, 8000);
      }
      if (!this.keepAliveAudio) {
        this.keepAliveAudio = new Audio();
        this.keepAliveAudio.loop = true;
        this.keepAliveAudio.preload = "auto";
        this.keepAliveAudio.src = this.keepAliveUrl;
      }
      if (this.keepAliveAudio.paused) {
        this.keepAliveAudio.play().catch(() => {});
      }
    } catch {}
  }

  _stopKeepAlive() {
    try {
      if (this.keepAliveAudio && !this.keepAliveAudio.paused) {
        this.keepAliveAudio.pause();
      }
    } catch {}
  }

  _failPlayback(errorObj, cspBlocked = false) {
    this._clearWakeTimer();
    this._stopRaf();
    this._stopKeepAlive();
    this.status = "error";
    this.error = errorObj;
    this.cspBlocked = cspBlocked;
    this._updateMediaSessionState("paused");
    this._emit();
  }

  async _playBatch(idx, epoch) {
    if (!this.session || epoch !== this.epoch) return;
    if (idx < 0 || idx >= this.session.batches.length) {
      this._clearWakeTimer();
      this._stopRaf();
      this._stopKeepAlive();
      this.status = "done";
      this.activeCues = null;
      this.onWordCue({ batchIdx: this.batchIdx, cue: null, batch: null });
      this._updateMediaSessionState("none");
      this._emit();
      return;
    }

    this.batchIdx = idx;
    this.error = null;
    this.cspBlocked = false;
    this.activeCues = null;
    this.lastCueIdx = -1;

    const item = this._ensurePrefetch(idx, epoch);
    let ready = item.ready || null;
    let earlyPrefetchTimer = null;
    if (!ready) {
      this.status = "loading";
      this.onWordCue({ batchIdx: idx, cue: null, batch: this.session.batches[idx] });
      this._startWakeTimer(epoch);
      this._emit();
      // Stagger Batch N+1 prefetch by 350ms so Batch N enters the server first while
      // Batch N+1 warms/synthesizes in parallel (eliminates post-headline pauses).
      if (idx + 1 < this.session.batches.length && !this.prefetch.get(idx + 1)?.ready) {
        earlyPrefetchTimer = setTimeout(() => {
          earlyPrefetchTimer = null;
          if (epoch === this.epoch && this.session && (this.status === "loading" || this.status === "waking" || this.status === "playing")) {
            this._ensurePrefetch(idx + 1, epoch);
          }
        }, 350);
      }
      try {
        ready = await item.promise;
      } catch (err) {
        if (earlyPrefetchTimer) clearTimeout(earlyPrefetchTimer);
        if (epoch !== this.epoch) return;
        this._failPlayback(err, false);
        return;
      } finally {
        if (earlyPrefetchTimer) clearTimeout(earlyPrefetchTimer);
      }
      // If a previously-aborted prefetch resolved to null while this epoch is still active, re-fetch cleanly once!
      if (!ready && epoch === this.epoch) {
        this.prefetch.delete(idx);
        const fresh = this._ensurePrefetch(idx, epoch);
        try {
          ready = await fresh.promise;
        } catch (err) {
          if (epoch !== this.epoch) return;
          this._failPlayback(err, false);
          return;
        }
      }
    }
    if (!ready || epoch !== this.epoch) {
      if (epoch === this.epoch) this._clearWakeTimer();
      return;
    }

    this._clearWakeTimer();
    this.activeCues = ready.cues;
    this.onWordCue({ batchIdx: idx, cue: null, batch: this.session.batches[idx] });

    // Kick off rolling lookahead immediately while this batch plays
    this._scheduleLookahead(idx, epoch);

    const effectiveRate = this.session.profile?.useApiSpeed ? 1.0 : this.speed;

    if (this.usingFrameSink && this.frameSink) {
      this.status = "playing";
      this._emit();
      await this.frameSink.playBuffer(ready.audioBytes, ready.mimeType, { speed: effectiveRate, volume: this.volume });
      this._startRaf();
      return;
    }

    // Reuse the exact same <audio> element synchronously (no await before .play() when prefetched!)
    // so Firefox Android / GeckoView keeps AudioFocus & MediaSession intact with the screen off.
    this.audio.src = ready.blobUrl;
    this.audio.playbackRate = effectiveRate;
    this.audio.volume = this.volume;
    try {
      const playPromise = this.audio.play();
      this._updateMediaSessionState("playing");
      await playPromise;
      if (epoch !== this.epoch) return;
      this.status = "playing";
      this._updateMediaSessionState("playing");
      this._emit();
      this._startRaf();
    } catch (err) {
      if (epoch !== this.epoch) return;
      if (err?.name === "AbortError") return;
      await this._handleAudioElementFailure(err);
    }
  }

  _clearPauseTimer(clearPending = true) {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
    if (clearPending) this.pendingNextBatchIdx = null;
  }

  _onBatchEnded() {
    if (!this.session || this.status !== "playing") return;
    this._stopRaf();
    this._clearPauseTimer();
    const curBatch = this.session.batches[this.batchIdx];
    const nextIdx = this.batchIdx + 1;
    if (nextIdx >= this.session.batches.length) {
      this._stopKeepAlive();
      this.status = "done";
      this.activeCues = null;
      this.onWordCue({ batchIdx: this.batchIdx, cue: null, batch: null });
      this._updateMediaSessionState("none");
      this._emit();
      return;
    }
    const nextBatch = this.session.batches[nextIdx];
    const pauseMs =
      typeof document !== "undefined" && document.hidden
        ? 0
        : computeInterBatchPauseMs(curBatch, nextBatch, this.speed);
    if (pauseMs > 0) {
      const epoch = this.epoch;
      this.pendingNextBatchIdx = nextIdx;
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = null;
        this.pendingNextBatchIdx = null;
        if (epoch !== this.epoch || !this.session || this.status !== "playing") return;
        this._playBatch(nextIdx, epoch);
      }, pauseMs);
    } else {
      this._playBatch(nextIdx, this.epoch);
    }
  }

  _clearSeekTimer() {
    if (this.seekTimer) {
      clearTimeout(this.seekTimer);
      this.seekTimer = null;
    }
  }

  async start({ batches, title, siteName, totalChars, profile, settings, startIdx = 0 }) {
    this.stop(false);
    this.sessionId++;
    this.epoch++;
    const epoch = this.epoch;
    this.session = { batches, title, siteName, totalChars, profile, settings };
    this.speed = Number(settings?.speed) || 1.0;
    this.volume = Number(settings?.volume ?? 1.0);
    this.batchIdx = Math.max(0, Math.min(batches.length - 1, startIdx));
    this._setupMediaSession();
    this._startKeepAlive();
    await this._playBatch(this.batchIdx, epoch);
  }

  pause() {
    if (!this.session || (this.status !== "playing" && this.status !== "loading" && this.status !== "waking")) return;
    const wasLoading = this.status === "loading" || this.status === "waking";
    this._clearWakeTimer();
    this._clearPauseTimer(false);
    this._clearSeekTimer();
    this._stopRaf();
    this._stopKeepAlive();
    if (wasLoading) {
      // Cancel any wedged in-flight wait so Resume triggers a clean fresh request
      this.epoch++;
      this.pausedWhileLoading = true;
      const cur = this.prefetch.get(this.batchIdx);
      if (cur && !cur.ready) {
        if (cur.blobUrl) URL.revokeObjectURL(cur.blobUrl);
        this.prefetch.delete(this.batchIdx);
      }
    } else {
      this.pausedWhileLoading = false;
    }
    if (this.usingFrameSink) this.frameSink?.pause();
    else this.audio.pause();
    this.status = "paused";
    this._updateMediaSessionState("paused");
    this._emit();
  }

  async resume() {
    if (!this.session) return;
    if (this.status === "error" || this.status === "done") {
      this._startKeepAlive();
      await this._playBatch(this.status === "done" ? 0 : this.batchIdx, this.epoch);
      return;
    }
    if (this.status !== "paused") return;
    this._startKeepAlive();
    if (this.pausedWhileLoading) {
      this.pausedWhileLoading = false;
      await this._playBatch(this.batchIdx, this.epoch);
      return;
    }
    if (this.pendingNextBatchIdx != null) {
      const nextIdx = this.pendingNextBatchIdx;
      this.pendingNextBatchIdx = null;
      await this._playBatch(nextIdx, this.epoch);
      return;
    }
    if (this.usingFrameSink) {
      this.frameSink?.resume();
      this.status = "playing";
      this._emit();
      this._startRaf();
      return;
    }
    if (!this.audio.src) {
      await this._playBatch(this.batchIdx, this.epoch);
      return;
    }
    try {
      await this.audio.play();
      this.status = "playing";
      this._updateMediaSessionState("playing");
      this._emit();
      this._startRaf();
    } catch (err) {
      await this._handleAudioElementFailure(err);
    }
  }

  toggle() {
    if (this.status === "playing" || this.status === "loading" || this.status === "waking") this.pause();
    else this.resume();
  }

  seekTo(idx) {
    if (!this.session) return;
    const clamped = Math.max(0, Math.min(this.session.batches.length - 1, idx));
    this.epoch++;
    const epoch = this.epoch;
    this._clearWakeTimer();
    this._clearPauseTimer();
    this._clearSeekTimer();
    this.pausedWhileLoading = false;
    if (this.usingFrameSink) this.frameSink?.stop();
    else this.audio.pause();

    this.batchIdx = clamped;
    this.error = null;
    this.activeCues = null;
    this.lastCueIdx = -1;
    this.onWordCue({ batchIdx: clamped, cue: null, batch: this.session.batches[clamped] });

    // If the target batch is already prefetched, play immediately with zero delay
    if (this.prefetch.get(clamped)?.ready) {
      this._startKeepAlive();
      this._playBatch(clamped, epoch);
      return;
    }

    // For uncached jumps, debounce rapid Next/Prev taps (260ms) and cancel stale in-flight fetches
    // so intermediate skipped batches never pile up on Cloud Run!
    this.status = "loading";
    this._emit();
    try {
      ext.runtime?.sendMessage?.({ type: MSG.CANCEL_SYNTH })?.catch?.(() => {});
    } catch {}
    this.seekTimer = setTimeout(() => {
      this.seekTimer = null;
      if (epoch !== this.epoch || !this.session) return;
      this._startKeepAlive();
      this._playBatch(clamped, epoch);
    }, 260);
  }

  next() {
    if (!this.session) return;
    this.seekTo(this.batchIdx + 1);
  }

  prev() {
    if (!this.session) return;
    // If more than 2.5s into current batch, restart current batch first; otherwise go previous
    const t = this.usingFrameSink ? this.frameSink?.currentTime || 0 : this.audio.currentTime || 0;
    if (t > 2.5 && this.status === "playing") {
      if (!this.usingFrameSink) {
        this.audio.currentTime = 0;
        return;
      }
    }
    this.seekTo(this.batchIdx - 1);
  }

  setSpeed(newSpeed) {
    const clamped = Math.max(0.5, Math.min(2.5, Number(newSpeed) || 1.0));
    this.speed = clamped;
    if (this.session) {
      this.session.settings = { ...this.session.settings, speed: clamped };
      if (this.session.profile?.useApiSpeed) {
        // Invalidate only future prefetches; keep currently playing chunk smooth
        for (const [k, item] of this.prefetch.entries()) {
          if (k > this.batchIdx) {
            if (item.blobUrl) URL.revokeObjectURL(item.blobUrl);
            this.prefetch.delete(k);
          }
        }
        this._scheduleLookahead(this.batchIdx, this.epoch);
      } else {
        if (this.usingFrameSink) this.frameSink?.setRate(clamped);
        else this.audio.playbackRate = clamped;
      }
    }
    this._emit();
  }

  /** Switch active profile (e.g. manual-only failover after an error) and retry current batch. */
  async switchProfile(newProfile, { autoPlay = true } = {}) {
    if (!this.session || !newProfile) return;
    this.sessionId++;
    this.epoch++;
    this._clearWakeTimer();
    this._clearPauseTimer();
    this._clearSeekTimer();
    this.pendingNextBatchIdx = null;
    this.pausedWhileLoading = false;
    this._revokeAllPrefetch();
    this.session.profile = newProfile;
    this.error = null;
    if (autoPlay) {
      await this._playBatch(this.batchIdx, this.epoch);
    } else {
      this._emit();
    }
  }

  stop(emit = true) {
    this.sessionId++;
    this.epoch++;
    this._clearWakeTimer();
    this._clearPauseTimer();
    this._clearSeekTimer();
    this._stopRaf();
    this._stopKeepAlive();
    try {
      ext.runtime?.sendMessage?.({ type: MSG.CANCEL_SYNTH })?.catch?.(() => {});
    } catch {}
    if (this.usingFrameSink) {
      this.frameSink?.stop();
    } else {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
    this.pendingNextBatchIdx = null;
    this.pausedWhileLoading = false;
    this._revokeAllPrefetch();
    this.session = null;
    this.status = "idle";
    this.error = null;
    this.cspBlocked = false;
    this.activeCues = null;
    this.lastCueIdx = -1;
    this._updateMediaSessionState("none");
    if (emit) this._emit();
  }

  destroy() {
    this.stop(false);
    if (this.keepAliveAudio) {
      this.keepAliveAudio.removeAttribute("src");
      this.keepAliveAudio.load();
      this.keepAliveAudio = null;
    }
    if (this.keepAliveUrl) {
      URL.revokeObjectURL(this.keepAliveUrl);
      this.keepAliveUrl = null;
    }
    this.frameSink?.destroy();
    this.frameSink = null;
  }

  getState() {
    const batches = this.session?.batches || [];
    const currentBatch = batches[this.batchIdx] || null;
    const readyItem = this.prefetch.get(this.batchIdx)?.ready || null;
    return {
      status: this.status,
      active: Boolean(this.session && this.status !== "idle"),
      batchIdx: this.batchIdx,
      totalBatches: batches.length,
      totalChars: this.session?.totalChars || 0,
      title: this.session?.title || "",
      speed: this.speed,
      wakingSec: this.wakingSec,
      fromCache: Boolean(readyItem?.fromCache),
      hasWordTimestamps: Boolean(this.activeCues && this.activeCues.length > 0),
      profileId: this.session?.profile?.id || "",
      profileName: this.session?.profile?.name || "",
      provider: this.session?.profile?.provider || "",
      error: this.error,
      cspBlocked: this.cspBlocked,
      usingFrameSink: this.usingFrameSink,
      currentTextPreview: currentBatch?.rawText?.slice(0, 120) || "",
    };
  }

  _emit() {
    this.onState(this.getState());
  }
}
