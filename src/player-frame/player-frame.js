// Extension-origin (moz-extension://) audio playback frame used ONLY when a webpage's
// strict Content-Security-Policy (media-src) blocks blob: URLs in the host page DOM.
(() => {
  const audio = new Audio();
  audio.preload = "auto";
  try {
    audio.preservesPitch = true;
    audio.mozPreservesPitch = true;
  } catch {}

  let currentUrl = null;
  const reply = (msg) => window.parent.postMessage({ ns: "kcr-player-frame", ...msg }, "*");

  audio.addEventListener("timeupdate", () => {
    reply({ type: "timeupdate", currentTime: audio.currentTime || 0, duration: audio.duration || 0 });
  });
  audio.addEventListener("playing", () => reply({ type: "playing" }));
  audio.addEventListener("ended", () => reply({ type: "ended" }));
  audio.addEventListener("error", () => reply({ type: "error", message: audio.error?.message || "Media decode error" }));

  window.addEventListener("message", async (ev) => {
    const d = ev.data;
    if (!d || d.ns !== "kcr-player-frame") return;
    if (d.type === "loadAndPlay") {
      if (currentUrl) URL.revokeObjectURL(currentUrl);
      const blob = new Blob([d.audioBytes], { type: d.mimeType || "audio/mpeg" });
      currentUrl = URL.createObjectURL(blob);
      audio.src = currentUrl;
      audio.playbackRate = Number(d.speed) || 1.0;
      audio.volume = Number(d.volume ?? 1.0);
      try {
        await audio.play();
      } catch (e) {
        reply({ type: "error", message: e?.message || "Playback blocked" });
      }
    } else if (d.type === "pause") {
      audio.pause();
    } else if (d.type === "resume") {
      audio.play().catch((e) => reply({ type: "error", message: e?.message || "Resume failed" }));
    } else if (d.type === "stop") {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        currentUrl = null;
      }
    } else if (d.type === "setRate") {
      audio.playbackRate = Number(d.rate) || 1.0;
    } else if (d.type === "setVolume") {
      audio.volume = Number(d.volume ?? 1.0);
    }
  });

  reply({ type: "ready" });
})();
