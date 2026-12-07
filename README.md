# Dual Subtitles Extension (DSE)

A Manifest V3 extension for Chrome/Chromium that displays **two subtitle tracks at
once** on any HTML5 video — including players embedded in nested cross-origin
iframes.

![permissions](https://img.shields.io/badge/permissions-storage%20%7C%20activeTab%20%7C%20scripting-blue)
![manifest](https://img.shields.io/badge/manifest-v3-green)

## What it does

- **Captures subtitle tracks** from the page's own network traffic (`fetch` and
  `XMLHttpRequest`), from `<track>` elements, and from local files you upload.
- **Parses** WebVTT, SRT, TTML/DFXP and YouTube `timedtext` responses
  (JSON `fmt=json3` and XML `<text>` formats) into a common cue model.
- **Renders a dual overlay** in Shadow DOM: primary track on top, secondary
  below, each with its own ±5.0 s offset in 0.1 s steps.
- **Works across frames.** The interceptor and overlay are injected into every
  frame, so a player inside a cross-origin iframe (common on streaming sites and
  embed hosts) is handled exactly like a top-level page.
- **Hides native captions** (optional) by setting `<track>.mode = "hidden"` so
  the site's own subtitles don't overlap the overlay.
- **Survives fullscreen** by moving/requesting fullscreen on the container that
  hosts the overlay.
- **Persists everything** in `chrome.storage.local`: selected tracks, offsets,
  font size, colours, opacity and bottom offset.

Everything runs locally. No data is sent anywhere and there is no analytics or
remote code.

## Requirements

- Node.js 20+ and npm (tested with Node 24, npm 11)
- Chrome/Chromium 111+ (Manifest V3 `world: "MAIN"` content scripts)
- Windows, macOS or Linux

## Build

```bash
npm install
npm run build
```

The build:

1. type-checks the whole project (`tsc --noEmit`);
2. bundles three separate IIFE targets with Vite —
   `inject.js` (MAIN world), `content.js` (ISOLATED world) and
   `popup/popup.js` — because extension content scripts cannot be ES modules;
3. copies `manifest.json` and the popup assets into `dist/`;
4. generates the PNG icons (16/48/128) without any binary dependency.

Output lands in `dist/`.

## Load in Chrome/Chromium

1. Open `chrome://extensions/`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the **`dist/`** folder (not the repo root).
4. Pin the extension so its toolbar icon is visible.

After rebuilding, press the reload button on the extension card, then reload the
video page.

## Usage

1. Open a page with an HTML5 `<video>` and start playback.
2. **Enable the site's subtitles once.** The extension can only capture a track
   after the player has fetched it. On YouTube, turn on CC for one language, then
   switch language and turn CC off/on as needed; on other sites, pick a subtitle
   language in the player menu.
3. Click the DSE toolbar icon.
4. Choose a **Track A** (primary) and **Track B** (secondary) from the dropdowns.
   Each entry shows the language and cue count.
5. Adjust:
   - **Overlay** on/off
   - **Hide native captions** on/off
   - font size, text colour, background opacity, bottom offset
   - independent **±0.1 s** sync buttons for each track (range ±5 s)
6. If a site does not expose captions at all, use **Upload** to load a local
   `.srt`/`.vtt`/`.ttml`/`.dfxp` file as Track A or Track B. Uploaded tracks are
   stored in `chrome.storage.local` and reused across tabs.

The **Refresh** button re-scans every frame of the active tab and rebuilds the
track list; the list also refreshes automatically when the content script
reports newly captured tracks.

## How it works

```
page (MAIN world)                     content script (ISOLATED)          popup
─────────────────                     ─────────────────────────          ─────
inject.ts                             content.ts                         popup.ts
  fetch ─┐                              track store ◄── postMessage        executes
  XHR   ─┼─► capture VTT/SRT/TTML ────► parse + dedupe                     getSnapshot()
  <track>┘   postMessage                Shadow DOM overlay                 in all frames
  MutationObserver                      rAF sync with video.currentTime
                                        chrome.runtime / storage
```

- `inject.ts` patches `window.fetch` and `XMLHttpRequest.prototype.open/send`
  non-destructively (it always forwards to the original implementation), detects
  subtitle URLs/content types, buffers what it captured, and replays the buffer
  when the isolated content script announces it is ready. It also watches the
  DOM for new `<video>`/`<track>` elements.
- `content.ts` deduplicates tracks with stable FNV-1a IDs derived from the
  parsed cue content (so the same file captured via fetch, XHR, `<track>` or a
  different frame origin collapses to one entry), persists the state, and runs a
  `requestAnimationFrame` loop that binary-searches the active cues using
  `video.currentTime + offset`.
- The overlay is a Shadow DOM host (`#dualsub-overlay-host`) inserted into the
  nearest positioned ancestor of the video, so player controls and page CSS do
  not interfere with it. It re-attaches after `fullscreenchange` and when the
  video element is replaced.
- The popup reads a snapshot from **every frame** with
  `chrome.scripting.executeScript({ allFrames: true })` and broadcasts changes
  back with `chrome.tabs.sendMessage` (content scripts in all frames receive
  it). Local uploads are also written to storage so they survive reloads.

## Project structure

```
manifest.json                 MV3 manifest (copied to dist/)
src/
  inject.ts                   MAIN-world network/DOM interceptor
  content.ts                  isolated-world overlay + sync engine
  types.ts                    shared settings/message contracts, ID helpers
  parsers/
    subtitleParser.ts         WebVTT / SRT / TTML / YouTube timedtext parsers
  popup/
    popup.html                popup markup
    popup.css                 dark popup styling
    popup.ts                  popup logic
scripts/
  build.mjs                   clean + per-target Vite build + assets + icons
  verify.mjs                  manifest/bundle/icon checks + parser smoke tests
  smoke-test.mjs              real-Chrome end-to-end test (headless)
tsconfig.json
vite.config.ts
```

## Development scripts

| Command | Description |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`). |
| `npm run build` | Type-check + production build into `dist/`. |
| `npm run verify` | Validate `dist/`: manifest references, self-contained bundles, icons, parser unit tests. Requires a build first. |
| `npm test` | `build` + `verify`. |
| `npm run smoke` | Real-Chrome end-to-end test. Requires `dist/` and a Chrome binary. |

### End-to-end smoke test

`npm run smoke` starts a local HTTP server with a positioned `<video>`
(including a cross-origin `localhost` ↔ `127.0.0.1` iframe), fetches WebVTT,
SRT, TTML and YouTube-style timedtext payloads over both `fetch` and XHR, adds a
`<track>` element, then verifies through the Chrome DevTools Protocol that:

- tracks are captured and parsed in the top frame **and** in the cross-origin
  iframe;
- the Shadow DOM overlay is attached inside the player container;
- primary/secondary cues render at the mocked `currentTime`;
- native captions are set to `hidden`;
- a local uploaded track can be added and rendered;
- the overlay can be disabled.

Headless **branded** Chrome (137+) ignores `--load-extension`; the script uses
Chrome for Testing when available:

```bash
npx @puppeteer/browsers install chrome@stable --path .chrome-test
npm run smoke
```

or point it at any Chrome/Chromium binary with the `DSE_CHROME` environment
variable. `.chrome-test/` is git-ignored.

## Limitations

- Subtitle discovery relies on the page actually requesting a subtitle resource
  or exposing a `<track>`; tracks delivered inside DRM/EME-encrypted media or
  drawn directly into a canvas/video texture cannot be extracted.
- Sites that render subtitles as plain DOM text (not a track resource) are not
  scraped; use the local upload feature instead.
- YouTube may rotate signed `timedtext` URLs; the extension captures the
  response the player already fetched, so enabling CC once per language is
  enough for that page.
- The overlay is per-frame; on pages with several videos, the track list merges
  all of them and selections apply to every frame that has the matching track
  ID.

## Repository

Source: <https://github.com/Project-Y314/DSE>
