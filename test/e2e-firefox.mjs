// Automated End-to-End Firefox Verification & Mobile/Desktop Visual QA Harness.
// Runs against real Mozilla Firefox via Marionette + local Mock TTS Server + Article & Strict-CSP Fixture Server.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startMockTtsServer } from "./mock-tts-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const distDir = path.join(rootDir, "dist");
const EXT_ID = "kokoro-cloud-reader@sakana.local";
const EXT_UUID = "11111111-2222-3333-4444-555555555555";
const EXT_ORIGIN = `moz-extension://${EXT_UUID}`;
const SHOT_DIR = process.env.SHOT_DIR || path.join(rootDir, "test", "screenshots");

function findFirefoxBinary() {
  const candidates = [
    process.env.FIREFOX_BIN,
    "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
    "C:\\Program Files (x86)\\Mozilla Firefox\\firefox.exe",
    "/usr/bin/firefox",
    "/Applications/Firefox.app/Contents/MacOS/firefox",
  ].filter(Boolean);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error("Firefox binary not found. Set FIREFOX_BIN env var.");
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on("error", reject);
  });
}

// ---- Fixture Web Server (Standard Article + Strict CSP Page) ----
const ARTICLE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Building Reliable Mobile Cloud TTS on Firefox Android</title>
  <style>
    body { margin: 0; font-family: Georgia, serif; background: #faf9f6; color: #1a1c20; line-height: 1.7; }
    nav { background: #111; color: #fff; padding: 12px 16px; font-family: sans-serif; font-size: 13px; }
    .layout { max-width: 780px; margin: 0 auto; padding: 18px 16px 120px; }
    aside.sidebar { background: #eee; padding: 12px; margin-bottom: 16px; font-size: 13px; font-family: sans-serif; }
    article h1 { font-family: sans-serif; font-size: 26px; line-height: 1.25; margin: 0 0 14px; }
    article h2 { font-family: sans-serif; font-size: 20px; margin: 24px 0 10px; }
    article p { margin: 0 0 16px; font-size: 17px; }
    .related-stories a { display: block; margin: 6px 0; color: #b91c1c; }
  </style>
</head>
<body>
  <nav>NAV_BOILERPLATE Home · Tech · Podcasts · Sign In</nav>
  <div class="layout">
    <aside class="sidebar">SIDEBAR_BOILERPLATE Subscribe to our weekly digest for 50% off!</aside>
    <article>
      <figure><figcaption>CAPTION_BOILERPLATE Nathan Road in Kowloon, Hong Kong, in 2006. Photographer: Per-Andre Hoffmann/Picture Press/Redux</figcaption></figure>
      <h1>Building Reliable Mobile Cloud TTS on Firefox Android</h1>
      <p>Reading long web essays on a phone works best when neural voices stream smoothly from your own cloud server<sup class="reference"><a href="#fn1">[1]</a></sup> without draining battery.</p>
      <p>Adaptive chunking keeps the opening sentence short for quick startup (https://example.com/specs/adaptive-tts), then groups later prose into balanced passages. Prefetching two chunks ahead lets playback continue cleanly even when the screen locks and Bluetooth controls take over.</p>
      <p>Local caching ensures that rewinding a tricky paragraph or detaching into the distraction-free Reader Tab costs zero extra API calls. Live speed controls adjust playback rate instantaneously without invalidating cached audio.</p>
      <h2>Adaptive Highlighting</h2>
      <p>When your Kokoro or ElevenLabs endpoint supplies timing alignment, each spoken word lights up in exact lockstep with the narration. Providers without word timing adapt seamlessly to crisp sentence highlighting.</p>
      <h2>Related Articles</h2>
      <div class="related-stories">
        <a href="#r1">RELATED_BOILERPLATE Ten Tricks for Mobile CSS</a>
        <a href="#r2">RELATED_BOILERPLATE Why WebExtensions Matter</a>
        <a href="#r3">RELATED_BOILERPLATE Comparing Audio Codecs</a>
      </div>
    </article>
  </div>
</body>
</html>`;

async function startFixtureServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/article.html") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(ARTICLE_HTML);
      return;
    }
    if (url.pathname === "/strict-csp.html") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": "default-src 'self' 'unsafe-inline'; media-src 'none'; frame-src 'none';",
      });
      res.end(ARTICLE_HTML.replace("Building Reliable Mobile Cloud TTS on Firefox Android", "Strict CSP Security Test Page"));
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---- Minimal Zero-Dependency Marionette Client ----
class MarionetteClient {
  constructor(port) {
    this.port = port;
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.pending = new Map();
    this.seq = 1;
    this.gotHello = false;
  }

  async connect() {
    for (let i = 0; i < 60; i++) {
      try {
        this.sock = await new Promise((resolve, reject) => {
          const s = net.createConnection({ host: "127.0.0.1", port: this.port }, () => resolve(s));
          s.once("error", reject);
        });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (!this.sock) throw new Error("Could not connect to Firefox Marionette");

    let helloResolve;
    const helloPromise = new Promise((r) => (helloResolve = r));
    this.sock.on("data", (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      while (true) {
        const colon = this.buf.indexOf(0x3a);
        if (colon < 0) break;
        const len = parseInt(this.buf.subarray(0, colon).toString("ascii"), 10);
        if (this.buf.length < colon + 1 + len) break;
        const raw = this.buf.subarray(colon + 1, colon + 1 + len).toString("utf8");
        this.buf = this.buf.subarray(colon + 1 + len);
        const msg = JSON.parse(raw);
        if (!this.gotHello) {
          this.gotHello = true;
          helloResolve(msg);
        } else if (Array.isArray(msg) && msg[0] === 1) {
          const p = this.pending.get(msg[1]);
          if (p) {
            this.pending.delete(msg[1]);
            if (msg[2]) p.reject(new Error(`${msg[2].error}: ${msg[2].message}`));
            else p.resolve(msg[3]);
          }
        }
      }
    });
    await helloPromise;
  }

  cmd(name, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.seq++;
      this.pending.set(id, { resolve, reject });
      const json = JSON.stringify([0, id, name, params]);
      this.sock.write(`${Buffer.byteLength(json)}:${json}`);
    });
  }

  async evalContent(script, args = []) {
    const res = await this.cmd("WebDriver:ExecuteScript", { script, args });
    return res?.value;
  }

  async evalAsync(script, args = []) {
    const res = await this.cmd("WebDriver:ExecuteAsyncScript", { script, args });
    return res?.value;
  }

  async setViewport(width, height) {
    // Size outer browser window so content viewport closely matches target width/height
    await this.cmd("Marionette:SetContext", { value: "chrome" });
    await this.cmd("WebDriver:ExecuteScript", {
      script: `
        const win = Services.wm.getMostRecentWindow("navigator:browser");
        const dw = Math.max(0, win.outerWidth - win.innerWidth);
        const dh = Math.max(0, win.outerHeight - win.innerHeight);
        win.resizeTo(arguments[0] + dw, arguments[1] + dh);
      `,
      args: [width, height],
    });
    await this.cmd("Marionette:SetContext", { value: "content" });
    await sleep(220);
  }

  async openTrustedTab(url) {
    await this.cmd("Marionette:SetContext", { value: "chrome" });
    await this.cmd("WebDriver:ExecuteScript", {
      script: `
        const win = Services.wm.getMostRecentWindow("navigator:browser");
        const tab = win.gBrowser.addTab(arguments[0], {
          triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
        });
        win.gBrowser.selectedTab = tab;
      `,
      args: [url],
    });
    await this.cmd("Marionette:SetContext", { value: "content" });
    await sleep(700);
    const handles = await this.cmd("WebDriver:GetWindowHandles", {});
    await this.cmd("WebDriver:SwitchToWindow", { handle: handles[handles.length - 1] });
    return handles[handles.length - 1];
  }

  async screenshot(name, full = false) {
    await mkdir(SHOT_DIR, { recursive: true });
    const res = await this.cmd("WebDriver:TakeScreenshot", { full });
    const file = path.join(SHOT_DIR, `${name}.png`);
    await writeFile(file, Buffer.from(res.value, "base64"));
    console.log(`  [shot] ${file}`);
    return file;
  }

  close() {
    this.sock?.destroy();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 120, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`);
}

async function run() {
  const mock = await startMockTtsServer({ port: 0 });
  const fixture = await startFixtureServer();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), "kcr-ff-e2e-"));
  const mPort = await getFreePort();
  let ff = null;
  let client = null;

  try {
    await writeFile(
      path.join(profileDir, "user.js"),
      `
user_pref("marionette.port", ${mPort});
user_pref("extensions.webextensions.uuids", "{\\"${EXT_ID}\\":\\"${EXT_UUID}\\"}");
user_pref("media.autoplay.default", 0);
user_pref("media.autoplay.blocking_policy", 0);
user_pref("dom.audiochannel.mutedByDefault", false);
user_pref("extensions.webextensions.restrictedDomains", "");
`,
    );

    const ffBin = findFirefoxBinary();
    console.log(`Launching Firefox (${ffBin}) with Marionette port ${mPort}...`);
    ff = spawn(ffBin, ["--headless", "--no-remote", "-marionette", "-profile", profileDir], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
    });

    client = new MarionetteClient(mPort);
    await client.connect();
    await client.cmd("WebDriver:NewSession", {});
    await client.cmd("WebDriver:SetTimeouts", { script: 15000 });

    const install = await client.cmd("Addon:Install", { path: distDir, temporary: true });
    assert.equal(install.value, EXT_ID, "Extension failed to install");
    console.log(`✓ Installed MV3 add-on: ${install.value}`);

    // =========================================================================
    // 1. OPTIONS PAGE: Profile config, Test/Wake, Fetch Voices, Blend, JSON Transfer
    // =========================================================================
    console.log("\n[1/7] Testing Options Page (Profiles, Test/Wake, Fetch Voices, JSON Transfer)...");
    await client.setViewport(390, 844);
    await client.openTrustedTab(`${EXT_ORIGIN}/options/options.html`);
    await waitFor(() => client.evalContent("return document.querySelectorAll('.profile-tab').length >= 3;"), { label: "options tabs" });

    // Configure GCP Kokoro -> mock server + voice blend
    await client.evalContent(`
      const base = arguments[0];
      const setVal = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
      setVal('pBaseUrl', base);
      setVal('pBlendVoice', 'af_bella');
      setVal('pBlendRatio', '35');
      document.getElementById('saveProfileBtn').click();
    `, [mock.baseUrl]);

    await waitFor(() => client.evalContent("return document.getElementById('profileStatus').textContent.includes('Saved');"), { label: "save kokoro" });
    const blendPreview = await client.evalContent("return document.getElementById('blendPreview').textContent;");
    assert.equal(blendPreview, "af_heart(65)+af_bella(35)");

    // Test Connection / Wake Server
    await client.evalContent("document.getElementById('testConnBtn').click();");
    const connText = await waitFor(
      () => client.evalContent("const t = document.getElementById('profileStatus').textContent; return t.includes('Connected') ? t : '';"),
      { label: "test connection" },
    );
    console.log(`  ✓ Test/Wake Server: ${connText}`);

    // Fetch live voices
    await client.evalContent("document.getElementById('fetchVoicesBtn').click();");
    const voicesText = await waitFor(
      () => client.evalContent("const t = document.getElementById('profileStatus').textContent; return t.includes('live voices') ? t : '';"),
      { label: "fetch live voices" },
    );
    console.log(`  ✓ Fetch Live Voices: ${voicesText}`);

    await client.screenshot("01_options_mobile", false);
    await client.setViewport(1080, 840);
    await client.screenshot("02_options_desktop", false);
    await client.setViewport(390, 844);

    // Configure OpenAI & ElevenLabs profiles pointing to mock server too (for manual failover test)
    await client.evalContent(`
      const base = arguments[0];
      const tabs = [...document.querySelectorAll('.profile-tab')];
      const setVal = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };

      tabs.find(t => t.textContent.includes('OpenAI')).click();
      setVal('pBaseUrl', base);
      setVal('pApiKey', 'sk-mock-key');
      document.getElementById('saveProfileBtn').click();
    `, [mock.baseUrl]);
    await sleep(250);

    await client.evalContent(`
      const base = arguments[0];
      const tabs = [...document.querySelectorAll('.profile-tab')];
      const setVal = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };

      tabs.find(t => t.textContent.includes('ElevenLabs')).click();
      setVal('pBaseUrl', base);
      setVal('pApiKey', 'xi-mock-key');
      document.getElementById('saveProfileBtn').click();
    `, [mock.baseUrl]);
    await sleep(250);

    // Test JSON Export -> Import round-trip
    await client.evalContent("document.getElementById('copyConfigBtn').click();");
    await sleep(200);
    const exportedLen = await client.evalContent("return document.getElementById('importJsonArea').value.length;");
    assert.ok(exportedLen > 200, "Expected exported config JSON");
    await client.evalContent("document.getElementById('importConfigBtn').click();");
    const importMsg = await waitFor(
      () => client.evalContent("const t = document.getElementById('transferStatus').textContent; return t.includes('Imported 3 profiles') ? t : '';"),
      { label: "json import" },
    );
    console.log(`  ✓ JSON Transfer round-trip: ${importMsg}`);

    // =========================================================================
    // 2. ARTICLE PAGE: Floating Edge Trigger, Selection Pill, Highlighting, MediaSession
    // =========================================================================
    console.log("\n[2/7] Testing Article Page at 390×844 (Trigger, Selection Pill, Word Highlight, MediaSession)...");
    mock.reset();
    mock.state.secPerWord = 0.28; // give enough duration to catch live word highlighting cleanly
    await client.openTrustedTab(`${fixture.baseUrl}/article.html`);

    await waitFor(
      () =>
        client.evalContent(`
          const host = document.querySelector('kokoro-cloud-ui');
          const btn = host?.shadowRoot?.getElementById('edgeTrigger');
          return Boolean(btn && !btn.hidden);
        `),
      { label: "floating edge trigger" },
    );
    console.log("  ✓ Floating edge trigger visible on article");
    await client.screenshot("03_article_trigger_mobile", false);

    // Select a paragraph -> verify bottom Selection Pill appears
    await client.evalContent(`
      const p = document.querySelector('article p');
      const r = document.createRange();
      r.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    `);
    const selLabel = await waitFor(
      () =>
        client.evalContent(`
          const host = document.querySelector('kokoro-cloud-ui');
          const pill = host?.shadowRoot?.getElementById('selPill');
          return (pill && !pill.hidden) ? host.shadowRoot.getElementById('selLabel').textContent : '';
        `),
      { label: "selection pill" },
    );
    console.log(`  ✓ Bottom selection pill visible: "${selLabel}"`);
    await client.screenshot("04_article_selection_pill_mobile", false);

    // Clear selection & tap Floating Edge Trigger to start reading
    await client.evalContent(`
      window.getSelection().removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      const btn = document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('edgeTrigger');
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientY: 500, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientY: 500, pointerId: 1 }));
    `);

    const playingState = await waitFor(
      () =>
        client.evalContent(`
          const sr = document.querySelector('kokoro-cloud-ui')?.shadowRoot;
          const card = sr?.getElementById('playerCard');
          const status = sr?.getElementById('statusText')?.textContent || '';
          const hasSent = Boolean(CSS.highlights?.has('kcr-current'));
          const hasWord = Boolean(CSS.highlights?.has('kcr-word'));
          const msTitle = navigator.mediaSession?.metadata?.title || '';
          return (card && !card.hidden && hasSent && hasWord)
            ? { status, hasSent, hasWord, msTitle }
            : null;
        `),
      { label: "active playback + CSS.highlights sentence & word", timeoutMs: 10000 },
    );
    assert.equal(playingState.msTitle, "Building Reliable Mobile Cloud TTS on Firefox Android");
    console.log(`  ✓ Playing with CSS.highlights (sentence+word) & MediaSession: ${JSON.stringify(playingState)}`);
    await client.screenshot("05_article_playing_highlight_mobile", false);

    // Verify 3-stage guarded article extractor dropped NAV, SIDEBAR, and RELATED boilerplate
    const allSpokenInputs = mock.state.requests.map((r) => r.body?.input || "").join(" ");
    assert.ok(!allSpokenInputs.includes("NAV_BOILERPLATE"), "Nav boilerplate leaked!");
    assert.ok(!allSpokenInputs.includes("SIDEBAR_BOILERPLATE"), "Sidebar boilerplate leaked!");
    assert.ok(!allSpokenInputs.includes("RELATED_BOILERPLATE"), "Related Articles boilerplate leaked!");
    assert.ok(!allSpokenInputs.includes("CAPTION_BOILERPLATE"), "Figure caption / photo credit leaked!");
    assert.ok(!allSpokenInputs.includes("https://example.com"), "Parenthesized URL was not stripped!");
    assert.ok(!allSpokenInputs.includes("[1]"), "Footnote citation [1] was not stripped!");
    console.log("  ✓ Verified 3-stage extractor & citation/URL cleaner excluded all boilerplate");

    // =========================================================================
    // 3. ZERO-COST SPEED SCRUBBING + CACHE HIT ON REWIND
    // =========================================================================
    console.log("\n[3/7] Testing $0 client-side speed scrubbing & IndexedDB cache hit on rewind...");
    await sleep(400); // let initial lookahead settle
    const reqsBeforeSpeed = mock.state.requests.length;
    await client.evalContent(`
      const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
      sr.getElementById('speedBtn').click();
      sr.getElementById('speedBtn').click();
    `);
    await sleep(300);
    const speedLabel = await client.evalContent("return document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('speedBtn').textContent;");
    assert.equal(speedLabel, "1.25×");
    assert.equal(mock.state.requests.length, reqsBeforeSpeed, "Speed change must trigger 0 extra API calls!");
    console.log(`  ✓ Speed changed to ${speedLabel} with 0 extra API requests`);

    // Seek to batch 1 then back to batch 0 -> must hit IndexedDB cache!
    await client.evalContent("document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('nextBtn').click();");
    await sleep(450);
    const reqsBeforeRewind = mock.state.requests.length;
    await client.evalContent("document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('prevBtn').click();");
    const cachedStatus = await waitFor(
      () =>
        client.evalContent(`
          const t = document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('statusText').textContent;
          return t.includes('1 /') ? t : '';
        `),
      { label: "rewind to batch 0" },
    );
    assert.equal(mock.state.requests.length, reqsBeforeRewind, "Rewind must hit cache with 0 API calls!");
    console.log(`  ✓ Rewind hit local cache (${cachedStatus}) with 0 extra API requests`);

    // =========================================================================
    // 4. CLOUD RUN COLD-START "WAKING SERVER..." STATE
    // =========================================================================
    console.log("\n[4/7] Testing Cloud Run cold-start waking UI (>2.5s delay)...");
    mock.state.delayMs = 3300;
    // Jump to last uncached chunk
    await client.evalContent(`
      const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
      const pw = sr.getElementById('progressWrap');
      const rect = pw.getBoundingClientRect();
      pw.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: rect.left + rect.width * 0.95 }));
    `);
    const wakingText = await waitFor(
      () =>
        client.evalContent(`
          const st = document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('statusText');
          return st.classList.contains('waking') ? st.textContent : '';
        `),
      { label: "waking server state", timeoutMs: 6000 },
    );
    console.log(`  ✓ Cold-start waking banner displayed: "${wakingText}"`);
    await client.screenshot("06_article_waking_mobile", false);
    mock.state.delayMs = 0;

    // =========================================================================
    // 5. HARD 401 ERROR -> MANUAL-ONLY FAILOVER TO ELEVENLABS
    // =========================================================================
    console.log("\n[5/7] Testing hard 401 error -> manual-only failover (no silent billing)...");
    // Clear cache via switching to uncached OpenAI profile first, force 401
    mock.state.forceStatus = 401;
    const reqsBefore401 = mock.state.requests.length;
    await client.evalContent(`
      const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
      sr.getElementById('profileChip').click();
      const opts = [...sr.querySelectorAll('.profile-opt')];
      opts.find(o => o.textContent.includes('OpenAI')).click();
    `);
    const errInfo = await waitFor(
      () =>
        client.evalContent(`
          const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
          const box = sr.getElementById('errorBox');
          if (!box || box.hidden) return null;
          return {
            msg: sr.getElementById('errorMsg').textContent,
            actions: [...sr.querySelectorAll('#errorActions button')].map(b => b.textContent),
          };
        `),
      { label: "401 error banner" },
    );
    assert.ok(errInfo.actions.some((a) => a.includes("Switch to ElevenLabs")), `Missing manual switch button: ${errInfo.actions}`);
    assert.equal(mock.state.requests.length - reqsBefore401, 1, "Must fail fast on 401 with zero silent retries or failover");
    console.log(`  ✓ Hard 401 paused cleanly with manual switch actions: ${JSON.stringify(errInfo.actions)}`);
    await client.screenshot("07_article_error_failover_mobile", false);

    // Now clear 401 and explicitly tap "Switch to ElevenLabs"
    mock.state.forceStatus = 0;
    await client.evalContent(`
      const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
      const btn = [...sr.querySelectorAll('#errorActions button')].find(b => b.textContent.includes('ElevenLabs'));
      btn.click();
    `);
    await waitFor(
      () =>
        client.evalContent(`
          const sr = document.querySelector('kokoro-cloud-ui').shadowRoot;
          return sr.getElementById('errorBox').hidden && sr.getElementById('profileChip').textContent === 'ElevenLabs' && CSS.highlights?.has('kcr-word');
        `),
      { label: "ElevenLabs manual failover playback + word highlights", timeoutMs: 8000 },
    );
    console.log("  ✓ Manual switch to ElevenLabs resumed with live word highlighting");

    // =========================================================================
    // 6. 1-TAP DISTRACTION-FREE READER TAB (Light / Sepia / Dark)
    // =========================================================================
    console.log("\n[6/7] Testing 1-tap Distraction-Free Reader Tab (Light/Sepia/Dark)...");
    const handlesBeforeReader = (await client.cmd("WebDriver:GetWindowHandles", {})).length;
    await client.evalContent("document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('readerTabBtn').click();");
    await waitFor(
      async () => (await client.cmd("WebDriver:GetWindowHandles", {})).length > handlesBeforeReader,
      { label: "Reader Tab creation" },
    );
    const allHandles = await client.cmd("WebDriver:GetWindowHandles", {});
    await client.cmd("WebDriver:SwitchToWindow", { handle: allHandles[allHandles.length - 1] });

    await waitFor(
      () => client.evalContent("return location.href.includes('reader/reader.html') && document.querySelectorAll('.reader-block').length >= 4;"),
      { label: "Reader Tab article render" },
    );
    const readerText = await client.evalContent("return document.getElementById('articleBody').textContent;");
    assert.ok(!readerText.includes("NAV_BOILERPLATE") && !readerText.includes("RELATED_BOILERPLATE"));

    // Click first paragraph to play in Reader Tab -> verify CSS.highlights works
    await client.evalContent("document.querySelector('.reader-block').click();");
    await waitFor(() => client.evalContent("return Boolean(CSS.highlights?.has('kcr-reader-sent'));"), { label: "Reader Tab highlight" });
    await client.screenshot("08_reader_light_mobile", false);

    await client.evalContent("document.querySelector('[data-theme=\"sepia\"]').click();");
    await sleep(200);
    await client.screenshot("09_reader_sepia_mobile", false);

    await client.evalContent("document.querySelector('[data-theme=\"dark\"]').click();");
    await sleep(200);
    await client.screenshot("10_reader_dark_mobile", false);
    console.log("  ✓ Distraction-Free Reader Tab rendered, played, highlighted, and themed (Light/Sepia/Dark)");

    // =========================================================================
    // 7. STRICT-CSP SITE RESILIENCE & TOOLBAR POPUP
    // =========================================================================
    console.log("\n[7/7] Testing Strict CSP (media-src 'none'; frame-src 'none') resilience & Toolbar Popup...");
    await client.openTrustedTab(`${fixture.baseUrl}/strict-csp.html`);
    await waitFor(
      () => client.evalContent("const b = document.querySelector('kokoro-cloud-ui')?.shadowRoot?.getElementById('edgeTrigger'); return Boolean(b && !b.hidden);"),
      { label: "strict CSP trigger" },
    );
    await client.evalContent(`
      const btn = document.querySelector('kokoro-cloud-ui').shadowRoot.getElementById('edgeTrigger');
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientY: 500, pointerId: 1 }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientY: 500, pointerId: 1 }));
    `);
    const cspResult = await waitFor(
      () =>
        client.evalContent(`
          const sr = document.querySelector('kokoro-cloud-ui')?.shadowRoot;
          const card = sr?.getElementById('playerCard');
          if (!card || card.hidden) return null;
          const errBox = sr.getElementById('errorBox');
          if (errBox && !errBox.hidden) {
            return { mode: 'fallback', actions: [...sr.querySelectorAll('#errorActions button')].map(b => b.textContent) };
          }
          if (CSS.highlights?.has('kcr-current')) {
            return { mode: 'native-play', status: sr.getElementById('statusText').textContent };
          }
          return null;
        `),
      { label: "strict CSP playback or fallback", timeoutMs: 10000 },
    );
    if (cspResult.mode === "fallback") {
      assert.ok(cspResult.actions.includes("Open in Reader Tab"), `Expected Reader Tab fallback, got ${cspResult.actions}`);
      console.log(`  ✓ Strict CSP fell back cleanly to Reader Tab prompt: ${JSON.stringify(cspResult.actions)}`);
    } else {
      console.log(`  ✓ Strict CSP (media-src 'none'; frame-src 'none') played natively via extension principal: ${JSON.stringify(cspResult)}`);
    }
    await client.screenshot("11_strict_csp_mobile", false);

    // Toolbar Popup visual render (Mobile + Desktop widths)
    await client.openTrustedTab(`${EXT_ORIGIN}/popup/popup.html`);
    await waitFor(() => client.evalContent("return document.getElementById('profileSelect').options.length >= 3;"), { label: "popup render" });
    await client.setViewport(390, 680);
    await client.screenshot("12_popup_mobile", false);
    await client.setViewport(360, 560);
    await client.screenshot("13_popup_desktop", false);
    console.log("  ✓ Toolbar Popup rendered cleanly at mobile & desktop sizes");

    console.log("\nALL 7 FIREFOX E2E SCENARIOS PASSED!");
  } finally {
    try {
      await client?.cmd("WebDriver:DeleteSession", {});
    } catch {}
    client?.close();
    ff?.kill();
    await sleep(500);
    await mock.close();
    await fixture.close();
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

run().catch((err) => {
  console.error("\nE2E FAILED:", err);
  process.exit(1);
});
