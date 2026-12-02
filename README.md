# Kokoro Cloud Reader

A mobile-first **Firefox for Android (140+) & Firefox Desktop** Manifest V3 add-on that reads web articles aloud via remote TTS APIs — designed around self-hosted **Google Cloud Kokoro-FastAPI**, **OpenAI TTS**, and **ElevenLabs**.

## Features

- **Multi-Provider Profiles & 1-Tap Switching:** Configure unlimited profiles across **GCP Kokoro-FastAPI** (OpenAI-compatible `/v1/audio/speech` + `/dev/captioned_speech` + native voice blending e.g. `af_heart(65)+af_bella(35)`), **OpenAI TTS**, and **ElevenLabs** (`/with-timestamps`). Manual-only failover on errors so a failed self-hosted call never silently bills a paid API.
- **3-Stage Guarded Article Extraction:** Ported from `kokoro-reader` — strips navigation, sidebars, cookie banners, trailing "Related Articles" blocks, inline `[1]` footnote markers, and raw URLs.
- **Adaptive Chunking & Offline Cache:** Keeps the opening sentence short for minimal time-to-first-audio (TTFA), then groups subsequent prose into ~350–500 character batches for smooth cellular streaming and screen-off playback. Caches audio & timestamps locally in IndexedDB (SHA-256 keyed, 50 MB LRU) so rewinds and Reader Tab handoffs cost \$0.
- **Adaptive Highlighting (`CSS.highlights`):** Sentence highlighting everywhere + true word-by-word highlighting automatically on timestamped endpoints (Kokoro captioned & ElevenLabs).
- **Screen-Off & Bluetooth Lock-Screen Controls:** Reuses a single `<audio>` element with `lookahead = 2` prefetching and `navigator.mediaSession` metadata + Play/Pause/Prev/Next bindings.
- **Hybrid Speed Control:** Instant client-side `playbackRate` (`preservesPitch = true`) for \$0 live speed scrubbing, plus an optional per-profile *Send playback speed to API* toggle for native neural cadence.
- **Mobile-First Triggers & Distraction-Free Reader Tab:** Vertically draggable floating edge button (toggleable per-domain), bottom-docked *"Read selection"* toast pill (avoids colliding with Android's Copy menu), thumb-friendly bottom mini-player, and 1-tap **Distraction-Free Reader Tab** (Light / Sepia / Dark, CSP-immune, survives tab switches).
- **Cloud Run Cold-Start Ready:** Configurable timeout (35s default for GCP Kokoro), automatic 1x retry on transient `502`/`503`/`504`, live *"Waking server…"* indicator after 2.5s, and a **Test / Wake Server** button.
- **PC ↔ Android Config Transfer:** Export settings as JSON (with optional API key redaction) on desktop and paste straight into Firefox for Android.

---

## Development & Testing

```bash
npm install
npm run build        # Bundles MV3 extension into ./dist
npm run watch        # Rebuild on file changes
npm test             # Runs 18 unit/provider tests + build + web-ext lint
npm run test:e2e     # Runs real Firefox Marionette E2E suite against mock TTS & strict-CSP server
npm run mock:server  # Starts local mock Kokoro/OpenAI/ElevenLabs server on http://127.0.0.1:8880
```

---

## Installing on Firefox for Android

Standard Firefox for Android does not allow installing unsigned `.xpi` files permanently. Use either **Unlisted AMO self-signing** (permanent personal install) or **USB ADB** (temporary dev reload).

### Option 1: Permanent Personal Install (Unlisted AMO Signed `.xpi`)

1. Create free API credentials at [addons.mozilla.org/developers/addon/api/key/](https://addons.mozilla.org/developers/addon/api/key/).
2. Build and sign an unlisted `.xpi` (validates cleanly with `web-ext lint` — 0 errors, 0 warnings):
   ```bash
   npm run build
   npx web-ext sign --channel=unlisted --source-dir dist --artifacts-dir web-ext-artifacts --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
   ```
3. Copy the signed `.xpi` from `web-ext-artifacts/` to your Android phone.
4. On **Firefox for Android**:
   - Open **Settings → About Firefox** and tap the **Firefox logo 5 times** to unlock Developer options.
   - Return to **Settings → Install extension from file** and select the signed `.xpi`.
5. Configure your GCP Kokoro / OpenAI / ElevenLabs profiles on desktop, click **Copy Config JSON** in Settings, and paste it into the extension Settings on Android.

### Option 2: Live USB Development via ADB

1. Enable **USB Debugging** on Android and **Settings → Remote debugging via USB** in Firefox for Android.
2. Connect via USB and run:
   ```bash
   npm run build
   npm run android:run
   ```

---

## Connecting to GCP Kokoro-FastAPI

When deploying [`remsky/Kokoro-FastAPI`](https://github.com/remsky/Kokoro-FastAPI) (for example on Google Cloud Run with scale-to-zero):

1. Open **Settings → GCP Kokoro** profile.
2. Set **Base URL** to your service root URL (e.g. `https://kokoro-tts-xxxx-uc.a.run.app`, without trailing slash).
3. If your endpoint is behind a Bearer token or API-key proxy, enter the secret in **API Key / Bearer Token** (customize header name/prefix under *Advanced Auth* if using `X-API-Key`).
4. Leave **Timeout** at `35s` (or `45s` for CPU cold starts) and **Word-level timestamps** enabled (`/dev/captioned_speech` automatically falls back to `/v1/audio/speech` if unavailable).
5. Tap **Test / Wake Server** and **Fetch Live Voices**.
