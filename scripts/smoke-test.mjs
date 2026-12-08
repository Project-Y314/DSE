/**
 * End-to-end smoke test in real Chrome (headless):
 *  - loads dist/chromium through the CDP Extensions.loadUnpacked command
 *  - serves a page with a positioned <video> and an SRT-like VTT pair
 *  - verifies network capture, parsing, shadow-DOM overlay rendering
 *  - verifies hover-to-pause/study controls and track offsets
 *  - verifies injection into a cross-origin (127.0.0.1 -> localhost) iframe
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = process.cwd();
const DIST = join(ROOT, "dist", "chromium");

function findChrome() {
  if (process.env.DSE_CHROME) return process.env.DSE_CHROME;
  // Chrome for Testing installed with `npx @puppeteer/browsers install`.
  const cache = join(ROOT, ".chrome-test", "chrome");
  if (existsSync(cache)) {
    for (const version of readdirSync(cache)) {
      for (const candidate of [
        join(cache, version, "chrome-win64", "chrome.exe"),
        join(cache, version, "chrome-linux64", "chrome"),
        join(cache, version, "chrome-mac-x64", "Google Chrome for Testing.app", "Contents", "MacOS", "Google Chrome for Testing"),
      ]) {
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  const installed = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
  ];
  for (const candidate of installed) {
    if (existsSync(candidate)) return candidate;
  }
  return "chrome";
}

const CHROME = findChrome();
const PORT = 8123;
const DEBUG_PORT = 9333;
const HEADLESS = process.env.DSE_HEADFUL !== "1";

const VTT_EN = `WEBVTT

00:00:00.000 --> 00:00:10.000
Hello world

00:00:10.000 --> 00:00:20.000
Second English cue`;

const VTT_ES = `WEBVTT

00:00:00.000 --> 00:00:10.000
Hola mundo

00:00:10.000 --> 00:00:20.000
Segunda frase`;

const SRT_IT = `1
00:00:00,000 --> 00:00:10,000
Ciao mondo

2
00:00:10,000 --> 00:00:20,000
Seconda frase`;

const TTML_FR = `<?xml version="1.0" encoding="utf-8"?>
<tt xmlns="http://www.w3.org/ns/ttml">
  <body><div>
    <p begin="00:00:00.000" end="00:00:10.000">Bonjour <span>monde</span></p>
    <p begin="00:00:10.000" end="00:00:20.000">Deuxième phrase</p>
  </div></body>
</tt>`;

const YT_DE = JSON.stringify({
  events: [
    { tStartMs: 0, dDurationMs: 10000, segs: [{ utf8: "Hallo" }, { utf8: " Welt" }] },
    { tStartMs: 10000, dDurationMs: 10000, segs: [{ utf8: "Zweiter Satz" }] },
  ],
});

const EXPECTED_TRACKS = 6;

function playerHtml(id, extra = "") {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>DSE smoke ${id}</title>
<style>
  html,body { margin:0; background:#111; }
  #player { position: relative; width: 640px; height: 360px; background: #000; margin: 16px; overflow: hidden; }
  video { width: 640px; height: 360px; display: block; background: #000; }
</style></head>
<body>
  <div id="player">
    <video id="video" muted playsinline>
      <track kind="subtitles" src="/subs/pt.vtt" srclang="pt" label="Portuguese" />
    </video>
  </div>
  ${extra}
  <script>
    (function () {
      window.__replaceVideo = function () {
        const old = document.getElementById('video');
        const next = document.createElement('video');
        next.id = 'video';
        next.muted = true;
        next.setAttribute('playsinline', '');
        old.replaceWith(next);
        return true;
      };
      fetch('/subs/en.vtt');
      fetch('/subs/es.vtt');
      fetch('/subs/fr.ttml');
      fetch('/api/timedtext?lang=de&fmt=json3');
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/subs/it.srt');
      xhr.send();
    })();
  </script>
</body></html>`;
}

const server = http.createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/subs/en.vtt") {
    res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
    res.end(VTT_EN);
    return;
  }
  if (url === "/subs/es.vtt") {
    res.writeHead(200, { "content-type": "text/vtt; charset=utf-8", "content-language": "es" });
    res.end(VTT_ES);
    return;
  }
  if (url === "/subs/pt.vtt") {
    res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
    res.end(`WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nOlá mundo`);
    return;
  }
  if (url === "/subs/it.srt") {
    res.writeHead(200, { "content-type": "application/x-subrip; charset=utf-8" });
    res.end(SRT_IT);
    return;
  }
  if (url === "/subs/fr.ttml") {
    res.writeHead(200, { "content-type": "application/ttml+xml; charset=utf-8" });
    res.end(TTML_FR);
    return;
  }
  if (url.startsWith("/api/timedtext")) {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(YT_DE);
    return;
  }
  if (url === "/frame.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(playerHtml("iframe"));
    return;
  }
  if (url === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      playerHtml(
        "top",
        `<iframe src="http://localhost:${PORT}/frame.html" style="width:650px;height:400px;border:0"></iframe>`,
      ),
    );
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.contexts = new Map();
    this.events = [];
    this.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (entry) {
          this.pending.delete(message.id);
          if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
          else entry.resolve(message.result);
        }
        return;
      }
      this.events.push(message);
      if (message.method === "Runtime.executionContextCreated") {
        this.contexts.set(message.params.context.id, message.params.context);
      } else if (message.method === "Runtime.executionContextDestroyed") {
        this.contexts.delete(message.params.executionContextId);
      }
    });
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", () => reject(new Error("CDP websocket error")));
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, contextId) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "evaluation failed",
      );
    }
    return result.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function targets() {
  try {
    const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    return await response.json();
  } catch {
    return [];
  }
}

async function findBridgeContexts(cdp) {
  const found = [];
  for (const context of cdp.contexts.values()) {
    try {
      const hasBridge = await cdp.evaluate(
        "typeof window.__DUALSUB_BRIDGE__ === 'object' && window.__DUALSUB_BRIDGE__ !== null",
        context.id,
      );
      if (hasBridge) found.push(context.id);
    } catch {
      // Navigation or restricted context.
    }
  }
  return found;
}

async function inspectTarget(target, results) {
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  try {
    await cdp.open();
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await delay(1500);

    const bridgeContexts = await findBridgeContexts(cdp);
    for (const bridgeContext of bridgeContexts) {
      let snapshot = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        snapshot = await cdp.evaluate(
          "window.__DUALSUB_BRIDGE__.getSnapshot()",
          bridgeContext,
        );
        if (snapshot?.tracks?.length >= EXPECTED_TRACKS) break;
        await delay(400);
      }
      results.push({ target, cdp, bridgeContext, snapshot });
    }
  } catch (error) {
    results.push({ target, error: String(error) });
  }
}

/**
 * Opens the real popup page in a background tab, keeping the video page as the
 * active tab so the popup scans it through chrome.scripting.
 */
async function openPopup(extensionId, activePageUrl) {
  const versionResponse = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
  const version = await versionResponse.json();
  const browser = new Cdp(version.webSocketDebuggerUrl);
  await browser.open();

  const created = await browser.send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/popup/popup.html`,
    background: true,
  });

  const list = await targets();
  const videoTab = list.find(
    (target) => target.type === "page" && target.url.startsWith(activePageUrl),
  );
  if (videoTab) {
    await browser.send("Target.activateTarget", { targetId: videoTab.id });
  }
  browser.close();

  let popupTarget = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    popupTarget = (await targets()).find((target) => target.id === created.targetId);
    if (popupTarget?.webSocketDebuggerUrl) break;
    await delay(200);
  }
  if (!popupTarget) throw new Error("popup target did not appear");

  const cdp = new Cdp(popupTarget.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  return cdp;
}

let chrome;
let userDataDir;
let uploadDir;

try {
  if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}`);
  if (!existsSync(join(DIST, "manifest.json"))) throw new Error("dist/chromium/manifest.json missing — run npm run build");

  await new Promise((resolve) => server.listen(PORT, "0.0.0.0", resolve));

  userDataDir = mkdtempSync(join(tmpdir(), "dse-chrome-"));
  chrome = spawn(
    CHROME,
    [
      ...(HEADLESS ? ["--headless=new"] : []),
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--enable-logging=stderr",
      // Chrome 137+ ignores --load-extension in branded builds. The CDP
      // Extensions domain is the supported automation path.
      "--enable-unsafe-extension-debugging",
      `--remote-debugging-port=${DEBUG_PORT}`,
      `--user-data-dir=${userDataDir}`,
      "--window-size=1200,900",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let chromeLog = "";
  chrome.stdout.on("data", (chunk) => {
    chromeLog += chunk.toString();
  });
  chrome.stderr.on("data", (chunk) => {
    chromeLog += chunk.toString();
  });

  let version = null;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      version = await response.json();
      break;
    } catch {
      await delay(300);
    }
  }
  if (!version?.webSocketDebuggerUrl) throw new Error("Chrome DevTools endpoint did not start");

  const browserCdp = new Cdp(version.webSocketDebuggerUrl);
  await browserCdp.open();
  const loaded = await browserCdp.send("Extensions.loadUnpacked", { path: DIST });
  console.log(`Unpacked extension loaded through CDP: ${loaded.id}`);
  await browserCdp.send("Target.createTarget", {
    url: `http://127.0.0.1:${PORT}/`,
  });
  browserCdp.close();

  let pageTargets = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    const list = await targets();
    pageTargets = list.filter(
      (target) =>
        target.type === "page" || target.type === "iframe" || target.type === "other",
    );
    if (pageTargets.some((target) => target.url.includes(`127.0.0.1:${PORT}`))) break;
    await delay(300);
  }

  // OOPIF targets can appear a moment after the parent document loads.
  await delay(2500);
  const laterTargets = await targets();
  console.log("All targets:");
  for (const target of laterTargets) {
    console.log(`  · ${target.type} ${target.url}`);
  }
  const targetMap = new Map();
  for (const target of [...pageTargets, ...laterTargets]) {
    if (target.webSocketDebuggerUrl) targetMap.set(target.webSocketDebuggerUrl, target);
  }
  pageTargets = [...targetMap.values()];

  const relevant = pageTargets.filter((target) =>
    target.url.includes(`:${PORT}/`),
  );
  console.log(`Chrome targets matching test server: ${relevant.length}`);

  const results = [];
  for (const target of relevant) {
    // eslint-disable-next-line no-await-in-loop
    await inspectTarget(target, results);
  }

  let passed = 0;
  let failed = 0;
  const check = (label, condition, detail = "") => {
    if (condition) {
      passed++;
      console.log(`  ✓ ${label}`);
    } else {
      failed++;
      console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ""}`);
    }
  };

  console.log("\nFrame inspection");
  const snapshots = results.filter((entry) => entry.snapshot);
  for (const entry of snapshots) {
    console.log(
      `  · frame ${entry.snapshot.frameUrl} — ${entry.snapshot.tracks.length} track(s), video=${entry.snapshot.videoFound}`,
    );
  }
  check("at least one frame exposes the content bridge", snapshots.length > 0, JSON.stringify(results.map((r) => r.error ?? r.target.url)));

  const top = snapshots.find((entry) => entry.snapshot.frameUrl.includes("127.0.0.1"));
  check("top frame snapshot captured tracks", (top?.snapshot.tracks.length ?? 0) >= EXPECTED_TRACKS, JSON.stringify(top?.snapshot ?? null));

  const iframe = snapshots.find((entry) => entry.snapshot.frameUrl.includes("localhost"));
  check("cross-origin iframe exposes the bridge", Boolean(iframe), "no localhost iframe bridge found");
  check("cross-origin iframe captured tracks", (iframe?.snapshot.tracks.length ?? 0) >= EXPECTED_TRACKS, JSON.stringify(iframe?.snapshot ?? null));

  if (top) {
    const tracks = top.snapshot.tracks;
    const languages = new Set(tracks.map((track) => track.lang));
    check("WebVTT tracks captured", languages.has("en") && languages.has("es"), JSON.stringify([...languages]));
    check("TTML track parsed", languages.has("fr"), JSON.stringify([...languages]));
    check("YouTube timedtext JSON parsed", languages.has("de"), JSON.stringify([...languages]));
    check("XHR SRT captured", languages.has("it"), JSON.stringify([...languages]));
    check("HTML <track> element captured", languages.has("pt"), JSON.stringify([...languages]));
    check(
      "track label preserved",
      tracks.some((track) => track.label.toLowerCase().includes("portuguese")),
      JSON.stringify(tracks.map((track) => track.label)),
    );
  }

  if (top) {
    const host = await top.cdp.evaluate(
      `(function () {
        const host = document.getElementById('dualsub-overlay-host');
        return host ? { parentId: host.parentElement?.id ?? '', hasShadow: !!host.shadowRoot } : null;
      })()`,
    );
    check("overlay host exists in main DOM", Boolean(host), JSON.stringify(host));
    check("overlay host sits in positioned #player container", host?.parentId === "player", JSON.stringify(host));

    const en = top.snapshot.tracks.find((track) => track.lang === "en");
    const es = top.snapshot.tracks.find((track) => track.lang === "es");
    check("language guessed EN", Boolean(en), JSON.stringify(top.snapshot.tracks));
    check("language guessed ES", Boolean(es), JSON.stringify(top.snapshot.tracks));

    if (en && es) {
      await top.cdp.evaluate(
        `window.__DUALSUB_BRIDGE__.apply({ type: 'DUALSUB_SET_ACTIVE', primaryTrackId: ${JSON.stringify(en.id)}, secondaryTrackId: ${JSON.stringify(es.id)} })`,
        top.bridgeContext,
      );
      await delay(800);
      const text = await top.cdp.evaluate(
        `(function () {
          const root = document.getElementById('dualsub-overlay-host')?.shadowRoot;
          return {
            primary: root?.querySelector('.dualsub-slot.primary')?.textContent ?? '',
            secondary: root?.querySelector('.dualsub-slot.secondary')?.textContent ?? ''
          };
        })()`,
      );
      check("primary overlay renders EN cue", text?.primary === "Hello world", JSON.stringify(text));
      check("secondary overlay renders ES cue", text?.secondary === "Hola mundo", JSON.stringify(text));
    }

    const nativeMode = await top.cdp.evaluate(
      `(function () {
        const video = document.getElementById('video');
        return video && video.textTracks && video.textTracks.length
          ? video.textTracks[0].mode
          : 'no-tracks';
      })()`,
    );
    check("native caption mode is hidden", nativeMode === "hidden", String(nativeMode));

    await top.cdp.evaluate(
      `window.__DUALSUB_BRIDGE__.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { hideNative: false } })`,
      top.bridgeContext,
    );
    await delay(300);
    const restoredMode = await top.cdp.evaluate(
      `document.getElementById('video')?.textTracks?.[0]?.mode ?? 'no-tracks'`,
    );
    check(
      "native caption mode restored when hiding is off",
      restoredMode === "disabled",
      String(restoredMode),
    );
    await top.cdp.evaluate(
      `window.__DUALSUB_BRIDGE__.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { hideNative: true } })`,
      top.bridgeContext,
    );
    await delay(200);

    /* ------------------------------------------------------------------ */
    /* Real popup UI                                                      */
    /* ------------------------------------------------------------------ */

    const extensionId = await top.cdp.evaluate(
      "chrome.runtime.id",
      top.bridgeContext,
    );
    check(
      "extension id resolved from content script",
      typeof extensionId === "string" && /^[a-p]{32}$/.test(extensionId),
      String(extensionId),
    );

    if (extensionId && en && es) {
      // Start from a clean selection, then drive everything through the popup.
      await top.cdp.evaluate(
        `window.__DUALSUB_BRIDGE__.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { enabled: true, primaryTrackId: null, secondaryTrackId: null } })`,
        top.bridgeContext,
      );

      const popup = await openPopup(extensionId, `http://127.0.0.1:${PORT}/`);
      await delay(2800);

      const popupState = await popup.evaluate(
        `(function () {
          return {
            trackCount: document.getElementById('track-count')?.textContent ?? '',
            primaryOptions: document.getElementById('primary-select')?.options.length ?? 0,
            secondaryOptions: document.getElementById('secondary-select')?.options.length ?? 0,
            status: document.getElementById('status')?.textContent ?? '',
            enabled: document.getElementById('enabled')?.checked ?? null,
            fontValue: document.getElementById('font-size-value')?.textContent ?? ''
          };
        })()`,
      );
      check(
        "popup lists tracks from the active tab",
        popupState?.trackCount === String(EXPECTED_TRACKS),
        JSON.stringify(popupState),
      );
      check(
        "popup fills both dropdowns plus None",
        popupState?.primaryOptions === EXPECTED_TRACKS + 1 &&
          popupState?.secondaryOptions === EXPECTED_TRACKS + 1,
        JSON.stringify(popupState),
      );
      check(
        "popup reports detected tracks",
        /6 track\(s\) detected/i.test(popupState?.status ?? ""),
        popupState?.status,
      );
      check("popup initialises appearance controls", popupState?.fontValue === "20px", popupState?.fontValue);

      const selection = await popup.evaluate(
        `(function () {
          const primary = document.getElementById('primary-select');
          const secondary = document.getElementById('secondary-select');
          primary.value = ${JSON.stringify(en.id)};
          primary.dispatchEvent(new Event('change', { bubbles: true }));
          secondary.value = ${JSON.stringify(es.id)};
          secondary.dispatchEvent(new Event('change', { bubbles: true }));
          return { primary: primary.value, secondary: secondary.value };
        })()`,
      );
      check(
        "popup selects primary and secondary tracks",
        selection?.primary === en.id && selection?.secondary === es.id,
        JSON.stringify(selection),
      );

      await delay(1200);
      const popupText = await top.cdp.evaluate(
        `(function () {
          const root = document.getElementById('dualsub-overlay-host')?.shadowRoot;
          return {
            primary: root?.querySelector('.dualsub-slot.primary')?.textContent ?? '',
            secondary: root?.querySelector('.dualsub-slot.secondary')?.textContent ?? ''
          };
        })()`,
      );
      check(
        "popup selection renders both cues on the page",
        popupText?.primary === "Hello world" && popupText?.secondary === "Hola mundo",
        JSON.stringify(popupText),
      );

      const persisted = await popup.evaluate(
        `chrome.storage.local.get('dualsub.settings')`,
      );
      check(
        "popup persists the selection",
        persisted?.["dualsub.settings"]?.primaryTrackId === en.id &&
          persisted?.["dualsub.settings"]?.secondaryTrackId === es.id,
        JSON.stringify(persisted),
      );

      // The content script lives in an isolated world, so the currentTime mock
      // must be installed on that world's wrapper (page expandos are invisible
      // to it).
      const setTime = async (value) =>
        top.cdp.evaluate(
          `(function () {
            window.__dseTime = ${value};
            const video = document.querySelector('video');
            if (!window.__dseTimeMocked) {
              window.__dseTimeMocked = true;
              Object.defineProperty(video, 'currentTime', {
                configurable: true,
                get() { return window.__dseTime; }
              });
            }
            return video.currentTime;
          })()`,
          top.bridgeContext,
        );
      check("video clock mock installed", (await setTime(12)) === 12);

      // Occluded/headless windows throttle requestAnimationFrame to roughly
      // 1 fps, so poll instead of assuming one frame has run after a delay.
      const readOverlay = () =>
        top.cdp.evaluate(
          `(function () {
            const root = document.getElementById('dualsub-overlay-host')?.shadowRoot;
            return {
              primary: root?.querySelector('.dualsub-slot.primary')?.textContent ?? '',
              secondary: root?.querySelector('.dualsub-slot.secondary')?.textContent ?? ''
            };
          })()`,
        );
      let secondCue = null;
      for (let attempt = 0; attempt < 20; attempt++) {
        secondCue = await readOverlay();
        if (
          secondCue?.primary === "Second English cue" &&
          secondCue?.secondary === "Segunda frase"
        ) {
          break;
        }
        await delay(300);
      }
      check(
        "overlay follows video.currentTime",
        secondCue?.primary === "Second English cue" &&
          secondCue?.secondary === "Segunda frase",
        JSON.stringify(secondCue),
      );

      // The served video has no media source, so mock the playback state in
      // the content-script world to exercise the hover-to-pause wiring.
      const hover = await top.cdp.evaluate(
        `(function () {
          window.__dsePaused = true;
          const video = document.querySelector('video');
          if (!window.__dsePausedMocked && video) {
            window.__dsePausedMocked = true;
            Object.defineProperty(video, 'paused', {
              configurable: true,
              get() { return window.__dsePaused; }
            });
            video.pause = function () { window.__dsePaused = true; };
            video.play = function () {
              window.__dsePaused = false;
              return Promise.resolve();
            };
          }

          const bridge = window.__DUALSUB_BRIDGE__;
          const root = document.getElementById('dualsub-overlay-host')?.shadowRoot;
          const slot = root?.querySelector('.dualsub-slot.primary');
          const dispatchHover = () => {
            slot?.dispatchEvent(new MouseEvent('mouseenter'));
          };

          bridge.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { pauseOnHover: false } });
          window.__dsePaused = false;
          dispatchHover();
          const pausedWhenDisabled = window.__dsePaused;

          bridge.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { pauseOnHover: true } });
          window.__dsePaused = false;
          dispatchHover();
          const pausedWhenEnabled = window.__dsePaused;
          const barVisible = !!root?.querySelector('.dualsub-study.visible');

          root?.querySelector('.dualsub-study-button.resume')?.click();
          return {
            pausedWhenDisabled,
            pausedWhenEnabled,
            barVisible,
            resumed: window.__dsePaused === false,
            barHiddenAfterResume: !root?.querySelector('.dualsub-study.visible')
          };
        })()`,
        top.bridgeContext,
      );
      check(
        "hover pause respects the setting",
        hover?.pausedWhenDisabled === false && hover?.pausedWhenEnabled === true,
        JSON.stringify(hover),
      );
      check(
        "study bar offers Copy/Resume and hides after Resume",
        hover?.barVisible === true &&
          hover?.resumed === true &&
          hover?.barHiddenAfterResume === true,
        JSON.stringify(hover),
      );

      // 10.05s is still in cue 2; shifting the primary back by 0.1s must
      // select cue 1 while the secondary stays on cue 2.
      await setTime(10.05);
      await delay(300);
      const stepped = await popup.evaluate(
        `(function () {
          document.getElementById('primary-offset-down').click();
          return document.getElementById('primary-offset-value')?.textContent ?? '';
        })()`,
      );
      check("popup offset steps by 0.1s", stepped === "-0.1s", stepped);
      await delay(1200);
      const shifted = await top.cdp.evaluate(
        `(function () {
          const root = document.getElementById('dualsub-overlay-host')?.shadowRoot;
          return {
            primary: root?.querySelector('.dualsub-slot.primary')?.textContent ?? '',
            secondary: root?.querySelector('.dualsub-slot.secondary')?.textContent ?? ''
          };
        })()`,
      );
      check(
        "per-track offset shifts primary only",
        shifted?.primary === "Hello world" && shifted?.secondary === "Segunda frase",
        JSON.stringify(shifted),
      );

      await popup.evaluate(
        `document.getElementById('primary-offset-up').click()`,
      );
      await setTime(2);
      await delay(800);

      uploadDir = mkdtempSync(join(tmpdir(), "dse-upload-"));
      const uploadPath = join(uploadDir, "nl-upload.srt");
      writeFileSync(
        uploadPath,
        "1\n00:00:00,000 --> 00:00:10,000\nLokaal twee\n",
        "utf8",
      );
      const documentTree = await popup.send("DOM.getDocument");
      const fileInput = await popup.send("DOM.querySelector", {
        nodeId: documentTree.root.nodeId,
        selector: "#file-input",
      });
      await popup.send("DOM.setFileInputFiles", {
        files: [uploadPath],
        nodeId: fileInput.nodeId,
      });
      await popup.evaluate(
        `document.getElementById('file-input').dispatchEvent(new Event('change', { bubbles: true }))`,
      );
      await delay(2200);

      const uploadedSettings = await popup.evaluate(
        `chrome.storage.local.get(['dualsub.settings', 'dualsub.localTracks'])`,
      );
      const localTracks = uploadedSettings?.["dualsub.localTracks"];
      const isUploaded =
        Array.isArray(localTracks) &&
        localTracks.length === 1 &&
        localTracks[0]?.label === "nl-upload" &&
        localTracks[0]?.cues?.length === 1;
      check("popup upload stores a local track", isUploaded, JSON.stringify(uploadedSettings));

      const uploadedId = uploadedSettings?.["dualsub.settings"]?.primaryTrackId;
      check(
        "popup upload selects the local track as primary",
        typeof uploadedId === "string" && uploadedId.startsWith("local-"),
        String(uploadedId),
      );

      const uploadStatus = await popup.evaluate(
        `document.getElementById('status')?.textContent ?? ''`,
      );
      check(
        "popup reports a successful upload",
        /Loaded nl-upload \(1 cues\) as the primary track/.test(uploadStatus),
        uploadStatus,
      );

      const uploadSnapshot = await top.cdp.evaluate(
        "window.__DUALSUB_BRIDGE__.getSnapshot()",
        top.bridgeContext,
      );
      check(
        "uploaded track is registered in the page",
        uploadSnapshot.tracks.some(
          (track) => track.id === uploadedId && track.source === "local",
        ),
        JSON.stringify(uploadSnapshot.tracks.map((track) => track.id)),
      );

      const uploadText = await top.cdp.evaluate(
        `document.getElementById('dualsub-overlay-host')?.shadowRoot?.querySelector('.dualsub-slot.primary')?.textContent ?? ''`,
      );
      check(
        "uploaded cue renders from the popup flow",
        uploadText === "Lokaal twee",
        JSON.stringify(uploadText),
      );

      const popupExceptions = popup.events.filter(
        (event) => event.method === "Runtime.exceptionThrown",
      );
      check(
        "popup has no uncaught exceptions",
        popupExceptions.length === 0,
        JSON.stringify(popupExceptions.slice(0, 2)),
      );

      // Players often recreate their <video>; the overlay must follow it.
      const replaced = await top.cdp.evaluate("window.__replaceVideo()");
      check("test page replaced its video element", replaced === true, String(replaced));
      await delay(1200);
      const afterReplace = await top.cdp.evaluate(
        `(function () {
          const video = document.querySelector('video');
          const host = document.getElementById('dualsub-overlay-host');
          return {
            videoId: video?.id ?? '',
            parentId: host?.parentElement?.id ?? '',
            primary: host?.shadowRoot?.querySelector('.dualsub-slot.primary')?.textContent ?? ''
          };
        })()`,
      );
      check(
        "overlay re-attaches after video replacement",
        afterReplace?.videoId === "video" &&
          afterReplace?.parentId === "player" &&
          afterReplace?.primary === "Lokaal twee",
        JSON.stringify(afterReplace),
      );
      const replacedSnapshot = await top.cdp.evaluate(
        "window.__DUALSUB_BRIDGE__.getSnapshot()",
        top.bridgeContext,
      );
      check(
        "snapshot tracks the replacement video",
        replacedSnapshot?.videoFound === true,
        JSON.stringify(replacedSnapshot),
      );
    }

    const localTrack = {
      id: "local-smoke",
      url: "local-smoke.srt",
      label: "Local smoke",
      lang: "nl",
      cueCount: 1,
      source: "local",
      cues: [{ start: 0, end: 10, text: "Lokaal" }],
    };
    await top.cdp.evaluate(
      `window.__DUALSUB_BRIDGE__.apply(${JSON.stringify({ type: "DUALSUB_ADD_LOCAL_TRACK", track: localTrack })})`,
      top.bridgeContext,
    );
    await top.cdp.evaluate(
      `window.__DUALSUB_BRIDGE__.apply(${JSON.stringify({ type: "DUALSUB_SET_ACTIVE", primaryTrackId: "local-smoke", secondaryTrackId: null })})`,
      top.bridgeContext,
    );
    await delay(500);
    const afterLocal = await top.cdp.evaluate(
      "window.__DUALSUB_BRIDGE__.getSnapshot()",
      top.bridgeContext,
    );
    check(
      "local uploaded track added",
      afterLocal.tracks.some((track) => track.id === "local-smoke" && track.source === "local"),
      JSON.stringify(afterLocal.tracks.map((track) => track.id)),
    );
    const localText = await top.cdp.evaluate(
      `document.getElementById('dualsub-overlay-host')?.shadowRoot?.querySelector('.dualsub-slot.primary')?.textContent ?? ''`,
    );
    check("local track cue renders", localText === "Lokaal", JSON.stringify(localText));

    await top.cdp.evaluate(
      `window.__DUALSUB_BRIDGE__.apply({ type: 'DUALSUB_UPDATE_SETTINGS', settings: { enabled: false } })`,
      top.bridgeContext,
    );
    await delay(200);
    const overlayDisplay = await top.cdp.evaluate(
      `document.getElementById('dualsub-overlay-host')?.style.display ?? ''`,
    );
    check("overlay can be disabled", overlayDisplay === "none", JSON.stringify(overlayDisplay));
  }

  if (iframe) {
    const iframeHost = await iframe.cdp.evaluate(
      "!!document.getElementById('dualsub-overlay-host')",
      iframe.bridgeContext,
    );
    check("overlay host exists inside cross-origin iframe", iframeHost === true, String(iframeHost));
  }

  const manifestErrors = chromeLog
    .split(/\r?\n/)
    .filter((line) => /manifest|extension.*(error|failed)|failed to load extension/i.test(line));
  if (manifestErrors.length > 0) {
    console.log("\nChrome log warnings:");
    for (const line of manifestErrors.slice(0, 10)) console.log(`  ${line}`);
  }

  console.log(`\nSmoke result: ${passed} passed, ${failed} failed.`);
  for (const entry of results) entry.cdp?.close();
  process.exitCode = failed === 0 ? 0 : 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (chrome) {
    try {
      chrome.kill();
    } catch {
      // ignore
    }
  }
  server.close();
  if (userDataDir) {
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // Chrome may still hold files briefly.
    }
  }
  if (uploadDir) {
    try {
      rmSync(uploadDir, { recursive: true, force: true });
    } catch {
      // Ignore.
    }
  }
}
