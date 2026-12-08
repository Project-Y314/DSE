# Dual Subtitles Extension (DSE)

A Manifest V3 extension for **Chromium and Firefox** that displays **two
subtitle tracks at once** on any HTML5 video — including players embedded in
nested cross-origin iframes.

![permissions](https://img.shields.io/badge/permissions-storage%20%7C%20activeTab%20%7C%20scripting-blue)
![manifest](https://img.shields.io/badge/manifest-v3-green)
![browsers](https://img.shields.io/badge/browsers-Chromium%20%7C%20Firefox-7c5cff)

## What it does

- **Captures subtitle tracks** from the page's own network traffic (`fetch` and
  `XMLHttpRequest`), from `<track>` elements, and from local files you upload.
- **Parses** WebVTT, SRT, TTML/DFXP (including frame- and tick-based timing) and
  YouTube `timedtext` responses (JSON `fmt=json3` and XML `<text>` / srv3).
- **Renders a dual overlay** in Shadow DOM: primary track on top, secondary
  below, each with its own ±5.0 s offset in 0.1 s steps.
- **Pauses on hover.** Rest the pointer on a subtitle line and playback freezes
  so you can read it, look up a word, or press **Copy** in the reader bar. Press
  **Resume** (or play the video) to continue.
- **Works across frames.** The interceptor and overlay are injected into every
  frame, so a player inside a cross-origin iframe (common on streaming sites and
  embed hosts) is handled exactly like a top-level page.
- **Hides native captions** (optional) by setting `<track>.mode = "hidden"` so
  the site's own subtitles do not overlap the overlay.
- **Survives fullscreen.** The overlay re-homes into the fullscreen subtree. If
  the `<video>` itself is fullscreen, it uses the browser's top layer where
  available instead of exiting or stealing the site's fullscreen session.
- **Persists everything** in `chrome.storage.local` (the same API exposed as
  `browser.storage.local` in Firefox): selected tracks, offsets, font size,
  colours, opacity, bottom offset and the pause-on-hover preference.

Everything runs locally. No data is sent anywhere and there is no analytics or
remote code.

## Requirements

- Node.js 20+ and npm to build from source
- Chromium/Chrome 111+ or Firefox 140+
- Windows, macOS or Linux

## Build

```bash
npm install
npm run build
```

The build:

1. type-checks the whole project (`tsc --noEmit`);
2. bundles three self-contained IIFE targets with Vite — `inject.js` (MAIN
   world), `content.js` (ISOLATED world) and `popup/popup.js` — because
   extension content scripts cannot be ES modules;
3. repeats the bundle pass for both store targets;
4. copies `manifest.json` or `manifest.firefox.json`, the popup assets and
   generated PNG icons (16/48/128) into the matching folder.

Output:

```
dist/chromium/   load unpacked in Chrome/Chromium or upload to the Chrome Web Store
dist/firefox/    load as a temporary add-on in Firefox or upload to AMO
```

Create store-ready ZIP archives with the manifest at the archive root:

```bash
npm run package
```

This writes `release/dualsub-chromium-v<version>.zip` and
`release/dualsub-firefox-v<version>.zip`.

## Load in Chrome/Chromium

1. Open `chrome://extensions/`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select **`dist/chromium`** (not the repo root).
4. Pin the extension so its toolbar icon is visible.

After rebuilding, press the reload button on the extension card, then reload the
video page.

## Load in Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…**.
3. Select **`dist/firefox/manifest.json`**.
4. The extension stays loaded until Firefox restarts. Reload the video page
   after rebuilding.

For permanent installation, sign the ZIP in the
[Add-on Developer Hub](https://addons.mozilla.org/developers/) or submit it to
AMO. The build declares a stable Gecko ID (`dualsub@project-y314.dev`) and the
required `data_collection_permissions: ["none"]` declaration.

## Usage

1. Open a page with an HTML5 `<video>` and start playback.
2. **Enable the site's subtitles once.** The extension can only capture a track
   after the player has fetched it. On YouTube, turn on CC for one language, then
   switch language and turn CC off/on as needed; on other sites, pick a subtitle
   language in the player menu.
3. Click the DSE toolbar icon.
4. Choose a **Track A** (primary) and **Track B** (secondary) from the dropdowns.
   Each entry shows the language and cue count; open **Detected subtitle files**
   to see the filename, source and how many frames share the track.
5. Adjust:
   - **Show overlay** on/off
   - **Hide native captions** on/off
   - **Pause on subtitle hover** on/off
   - font size, text colour, background opacity, bottom offset
   - independent **±0.1 s** steppers and **±5 s** sliders for each track
6. For research, hover a rendered line. The player pauses and a **Paused for
   study** bar appears with **Copy** and **Resume**. Copying takes both visible
   lines, one per line. Playback can also be resumed normally with the site's
   controls.
7. If a site does not expose captions at all, use **Upload** to load a local
   `.srt`/`.vtt`/`.ttml`/`.dfxp` file as Track A or Track B. Uploaded tracks are
   stored in `chrome.storage.local` and reused across tabs. Files are limited to
   3 MB; older uploads are pruned automatically to stay below the storage quota.

The **Refresh** button re-scans every frame of the active tab and rebuilds the
track list; the list also refreshes automatically when the content script
reports newly captured tracks.

## Permissions

The manifest requests exactly three permissions, with no background service
worker:

| Permission | Why |
| --- | --- |
| `storage` | Persist settings and local subtitle uploads. |
| `activeTab` | Read the current tab only after you open the popup. |
| `scripting` | Ask every frame for its captured tracks. |
| `<all_urls>` host access | Inject the interceptor into all frames, including cross-origin players. |

## How it works

```
page (MAIN world)                     content script (ISOLATED)          popup
─────────────────                     ─────────────────────────          ─────
inject.ts                             content.ts                         popup.ts
  fetch ─┐                              track store ◄── postMessage        executes
  XHR   ─┼─► capture VTT/SRT/TTML ────► parse + dedupe                     getSnapshot()
  <track>┘   postMessage                Shadow DOM overlay                 in all frames
  MutationObserver                      rAF sync with video.currentTime
                                        runtime / storage APIs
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
  video element is replaced. Subtitle lines accept pointer events; the rest of
  the host is transparent to the player.
- Hovering a line calls the native `pause()` and shows the study bar. The bar is
  part of the same Shadow DOM, so it works in fullscreen and inside iframes.
- The popup reads a snapshot from **every frame** with
  `chrome.scripting.executeScript({ allFrames: true })` and broadcasts changes
  back with `chrome.tabs.sendMessage` (content scripts in all frames receive
  it). `src/ext.ts` selects Firefox's promise-based `browser` namespace when
  present and falls back to Chromium's `chrome`, keeping one promise-based call
  site in both builds. Local uploads are also written to storage so they survive
  reloads.

## Project structure

```
manifest.json                 MV3 manifest for Chromium
manifest.firefox.json         MV3 manifest for Firefox (Gecko ID, AMO metadata)
src/
  inject.ts                   MAIN-world network/DOM interceptor
  content.ts                  isolated-world overlay, hover study mode + sync
  ext.ts                      cross-browser promise API handle
  types.ts                    shared settings/message contracts, ID helpers
  parsers/
    subtitleParser.ts         WebVTT / SRT / TTML / YouTube timedtext parsers
  popup/
    popup.html                popup markup
    popup.css                 dark popup styling
    popup.ts                  popup logic
scripts/
  build.mjs                   clean + dual-browser Vite build + assets + icons
  package.mjs                 store ZIP archives in release/
  verify.mjs                  manifest/bundle/icon checks + parser unit tests
  smoke-test.mjs              real-Chrome end-to-end test (headless)
tsconfig.json
vite.config.ts
```

## Development scripts

| Command | Description |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`). |
| `npm run build` | Type-check + production bundles in `dist/chromium` and `dist/firefox`. |
| `npm run verify` | Validate both builds: manifest references, self-contained bundles, icons, parser tests. Requires a build first. |
| `npm test` | `build` + `verify`. |
| `npm run package` | `build` + store ZIPs in `release/`. |
| `npm run smoke` | Real-Chrome end-to-end test. Requires a build and a Chrome binary. |

### End-to-end smoke test

`npm run smoke` starts a local HTTP server with a positioned `<video>`
(including a cross-origin `localhost` ↔ `127.0.0.1` iframe), fetches WebVTT,
SRT, TTML and YouTube-style timedtext payloads over both `fetch` and XHR, adds a
`<track>` element, then verifies through the Chrome DevTools Protocol that:

- tracks are captured and parsed in the top frame **and** in the cross-origin
  iframe;
- the Shadow DOM overlay is attached inside the player container;
- primary/secondary cues render at the mocked `currentTime`;
- hover pauses playback only when enabled, the study bar appears with Copy and
  Resume, and Resume continues playback;
- native captions are set to `hidden`;
- independent offsets shift only the intended track;
- a local uploaded track can be added and rendered;
- popup selections persist and the overlay can be disabled.

The test loads the extension through the DevTools `Extensions.loadUnpacked`
command, which also works in headless Chrome. If Chrome is not found
automatically, install Chrome for Testing or point at a binary:

```bash
npx @puppeteer/browsers install chrome@stable --path .chrome-test
npm run smoke

# or
DSE_CHROME="/path/to/chrome" npm run smoke
```

`.chrome-test/` is git-ignored. Set `DSE_HEADFUL=1` to watch the test in a
visible window; requestAnimationFrame is throttled in occluded windows, so the
test polls for expected state instead of assuming a frame rate.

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
- Firefox temporary add-ons are removed when the browser restarts. Use AMO
  signing for a permanent install.
- Subtitle text is rendered as text (not HTML), so styling embedded in subtitle
  files is intentionally discarded.

## Repository

Source: <https://github.com/Project-Y314/DSE>
