/**
 * ISOLATED-world content script.
 *
 * - Receives captured subtitle payloads from inject.ts via window.postMessage.
 * - Owns the active tracks, persisted settings and native-caption visibility.
 * - Renders a Shadow-DOM overlay inside the video's positioned container.
 * - Pauses playback when the pointer hovers a line, so the viewer can study
 *   the words, copy the lines, and resume deliberately.
 * - Exposes a small bridge so the popup can query every frame via
 *   chrome.scripting.executeScript.
 */
import { ext } from "./ext";
import {
  CONTENT_READY_MESSAGE,
  DEFAULT_SETTINGS,
  LOCAL_TRACKS_KEY,
  SETTINGS_KEY,
  TRACKS_UPDATED_MESSAGE,
  TRACK_CAPTURED_MESSAGE,
  hashString,
  makeTrackIdFromCues,
  sanitiseSettings,
  type CapturedTrackMessage,
  type FrameSnapshot,
  type Settings,
  type StoredTrack,
  type TabMessage,
  type TrackMeta,
  type TrackSource,
} from "./types";
import { parseSubtitles, type Cue } from "./parsers/subtitleParser";

interface Track extends TrackMeta {
  cues: Cue[];
}

interface Bridge {
  getSnapshot(): FrameSnapshot;
  apply(action: TabMessage): void;
}

declare global {
  interface Window {
    __DUALSUB_BRIDGE__?: Bridge;
  }
}

const BUILT = "__DUALSUB_CONTENT_BOOTED__";
const MAX_CAPTURE_CHARS = 6 * 1024 * 1024;
const MAX_TRACKS = 300;

const tracks = new Map<string, Track>();
const fetchedTrackUrls = new Set<string>();
let settings: Settings = { ...DEFAULT_SETTINGS };
let videoEl: HTMLVideoElement | null = null;
let host: HTMLDivElement | null = null;
let shadow: ShadowRoot | null = null;
let primarySlot: HTMLDivElement | null = null;
let secondarySlot: HTMLDivElement | null = null;
let studyBar: HTMLDivElement | null = null;
let studyText: HTMLSpanElement | null = null;
let copyButton: HTMLButtonElement | null = null;
let rafHandle = 0;
let lastTime = Number.NaN;
let lastPrimary = "\u0000";
let lastSecondary = "\u0000";
let renderVersion = -1;
let version = 0;
let scanQueued = false;
let hostUsesPopover = false;
let studyPaused = false;
let copyResetTimer = 0;
const nativeModes = new WeakMap<TextTrack, TextTrackMode>();

/* -------------------------------------------------------------------------- */
/* Track bookkeeping                                                          */
/* -------------------------------------------------------------------------- */

function labelFromUrl(url: string): string {
  try {
    const parsed = new URL(url, location.href);
    const name = parsed.pathname.split("/").filter(Boolean).pop() ?? parsed.hostname;
    return decodeURIComponent(name) || "subtitle";
  } catch {
    return "subtitle";
  }
}

function bumpVersion(): void {
  version += 1;
}

function notifyTracksUpdated(): void {
  try {
    void ext.runtime.sendMessage({ type: TRACKS_UPDATED_MESSAGE }).catch(() => {
      // Popup closed or extension reloading.
    });
  } catch {
    // Popup closed or extension reloading.
  }
}

function addTrack(input: {
  id?: string;
  url: string;
  label: string;
  lang: string;
  cues: Cue[];
  source: TrackSource;
}): Track | null {
  if (!Array.isArray(input.cues) || input.cues.length === 0) return null;
  const id = input.id ?? makeTrackIdFromCues(input.cues);
  const existing = tracks.get(id);
  if (existing) return existing;
  if (tracks.size >= MAX_TRACKS) return null;

  const track: Track = {
    id,
    url: input.url,
    label: input.label || labelFromUrl(input.url),
    lang: input.lang || "",
    cueCount: input.cues.length,
    source: input.source,
    cues: input.cues,
  };
  tracks.set(id, track);
  onTracksMutated();
  return track;
}

function onTracksMutated(): void {
  bumpVersion();
  notifyTracksUpdated();
  applyNativeVisibility();
  renderOverlay(true);
}

function handleCaptured(message: CapturedTrackMessage): void {
  if (typeof message.rawText !== "string" || !message.rawText.trim()) return;
  if (message.rawText.length > MAX_CAPTURE_CHARS) return;
  if (typeof message.url !== "string" || message.url.length === 0) return;
  const cues = parseSubtitles(message.rawText, message.contentType ?? "", message.url);
  if (cues.length === 0) return;
  addTrack({
    url: message.url,
    label: (message.label ?? "").trim() || labelFromUrl(message.url),
    lang: message.langGuess ?? "",
    cues,
    source: message.source ?? "network",
  });
}

async function fetchTrack(url: string, element: HTMLTrackElement): Promise<void> {
  if (fetchedTrackUrls.has(url)) return;
  fetchedTrackUrls.add(url);
  try {
    const response = await fetch(url);
    const text = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    handleCaptured({
      type: TRACK_CAPTURED_MESSAGE,
      url,
      contentType,
      rawText: text,
      langGuess: "",
      label: element.label || labelFromUrl(url),
      source: "track",
    });
  } catch {
    // Ignore network errors.
  }
}

function addStoredTrack(stored: StoredTrack): void {
  if (!stored || typeof stored !== "object") return;
  if (!Array.isArray(stored.cues) || stored.cues.length === 0) return;
  const cues = stored.cues
    .filter(
      (cue) =>
        cue &&
        Number.isFinite(cue.start) &&
        Number.isFinite(cue.end) &&
        typeof cue.text === "string",
    )
    .map((cue) => ({ start: cue.start, end: cue.end, text: cue.text }));
  if (cues.length === 0) return;

  const id = stored.id || `local-${hashString(`${stored.label}|${stored.cueCount}`)}`;
  addTrack({
    id,
    url: stored.url || id,
    label: stored.label || "local subtitle",
    lang: stored.lang || "",
    cues,
    source: "local",
  });
}

function syncLocalTracks(list: unknown): void {
  if (!Array.isArray(list)) return;
  const keep = new Set<string>();
  for (const item of list as StoredTrack[]) {
    addStoredTrack(item);
    if (item && typeof item.id === "string") keep.add(item.id);
  }
  let removed = false;
  for (const [id, track] of [...tracks.entries()]) {
    if (track.source === "local" && !keep.has(id)) {
      tracks.delete(id);
      removed = true;
    }
  }
  if (removed) onTracksMutated();
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

function persistSettings(): void {
  try {
    void ext.storage.local.set({ [SETTINGS_KEY]: settings }).catch(() => {
      // Storage can be unavailable during extension shutdown.
    });
  } catch {
    // Storage can be unavailable during extension shutdown.
  }
}

function applySettings(next: Partial<Settings>, persist: boolean): void {
  settings = sanitiseSettings(next);
  bumpVersion();
  applyOverlayStyle();
  applyNativeVisibility();
  renderOverlay(true);
  if (persist) persistSettings();
}

function hasSelectedTrackInFrame(): boolean {
  const primary = settings.primaryTrackId ? tracks.get(settings.primaryTrackId) : undefined;
  const secondary = settings.secondaryTrackId ? tracks.get(settings.secondaryTrackId) : undefined;
  return Boolean(primary || secondary);
}

function applyNativeVisibility(): void {
  if (!videoEl) return;
  const hide = settings.enabled && settings.hideNative && hasSelectedTrackInFrame();
  const textTracks = Array.from(videoEl.textTracks ?? []);

  for (const textTrack of textTracks) {
    if (hide) {
      if (!nativeModes.has(textTrack) && textTrack.mode !== "hidden") {
        nativeModes.set(textTrack, textTrack.mode);
      }
      textTrack.mode = "hidden";
    } else if (nativeModes.has(textTrack)) {
      textTrack.mode = nativeModes.get(textTrack) ?? "disabled";
      nativeModes.delete(textTrack);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Overlay                                                                    */
/* -------------------------------------------------------------------------- */

function applyOverlayStyle(): void {
  if (!host) return;
  host.style.bottom = `${settings.bottomOffsetPx}px`;
  host.style.display = settings.enabled ? "flex" : "none";
  host.style.setProperty("--dualsub-color", settings.textColor);
  host.style.setProperty("--dualsub-bg", String(settings.backgroundOpacity));
  host.style.setProperty("--dualsub-primary-size", `${settings.fontSizePx}px`);
  host.style.setProperty(
    "--dualsub-secondary-size",
    `${Math.max(12, Math.round(settings.fontSizePx * 0.82))}px`,
  );
  updateStudyControls();
}

function updateStudyControls(): void {
  const active = studyPaused && settings.enabled;
  studyBar?.classList.toggle("visible", active);
  if (studyText) studyText.textContent = "Paused for study";
  host?.toggleAttribute("data-study-paused", active);
}

function pauseForStudy(): void {
  if (
    !settings.enabled ||
    !settings.pauseOnHover ||
    !videoEl ||
    videoEl.paused ||
    videoEl.ended
  ) {
    return;
  }
  try {
    videoEl.pause();
  } catch {
    return;
  }
  if (videoEl.paused) {
    studyPaused = true;
    updateStudyControls();
  }
}

function resumeFromStudy(): void {
  const video = videoEl;
  studyPaused = false;
  updateStudyControls();
  if (!video) return;
  void video.play().catch(() => {
    // Browser autoplay policy or the site refused playback. The native
    // controls remain available so the viewer can resume manually.
  });
}

function clearStudyPause(): void {
  if (!studyPaused) return;
  studyPaused = false;
  updateStudyControls();
}

function visibleSubtitleText(): string {
  return [primarySlot?.textContent ?? "", secondarySlot?.textContent ?? ""]
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
}

function legacyCopy(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText =
      "position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;font-size:16px;";
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand("copy");
    area.remove();
    return copied;
  } catch {
    return false;
  }
}

function flashCopyLabel(label: string): void {
  if (!copyButton) return;
  window.clearTimeout(copyResetTimer);
  copyButton.textContent = label;
  copyButton.dataset.copied = "true";
  copyResetTimer = window.setTimeout(() => {
    if (!copyButton) return;
    copyButton.textContent = "Copy";
    delete copyButton.dataset.copied;
  }, 1200);
}

async function copyStudyLines(): Promise<void> {
  const text = visibleSubtitleText();
  if (!text) {
    flashCopyLabel("No lines");
    return;
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      flashCopyLabel("Copied");
      return;
    }
  } catch {
    // Fall back to a selection-based copy below.
  }
  flashCopyLabel(legacyCopy(text) ? "Copied" : "Copy failed");
}

interface OverlayPlacement {
  container: HTMLElement;
  topLayer: boolean;
  fixed: boolean;
}

function supportsPopover(): boolean {
  const prototype = HTMLElement.prototype as HTMLElement & {
    showPopover?: () => void;
  };
  return typeof prototype.showPopover === "function";
}

function findPositionedAncestor(video: HTMLVideoElement): HTMLElement {
  let element: HTMLElement | null = video.parentElement;
  while (element && element !== document.body && element !== document.documentElement) {
    if (window.getComputedStyle(element).position !== "static") return element;
    element = element.parentElement;
  }

  const fallback = video.parentElement ?? document.body;
  if (fallback && window.getComputedStyle(fallback).position === "static") {
    fallback.style.position = "relative";
  }
  return fallback;
}

function findOverlayPlacement(video: HTMLVideoElement): OverlayPlacement {
  const fullscreen = document.fullscreenElement;

  if (fullscreen instanceof HTMLElement) {
    if (fullscreen === video) {
      // The browser does not render fallback children of a fullscreen video.
      // A top-layer popover keeps the overlay visible without stealing the
      // site's fullscreen session or requesting fullscreen a second time.
      return {
        container: document.body || document.documentElement,
        topLayer: supportsPopover(),
        fixed: true,
      };
    }
    if (fullscreen.contains(video)) {
      return { container: fullscreen, topLayer: false, fixed: true };
    }
  }

  return { container: findPositionedAncestor(video), topLayer: false, fixed: false };
}

function createOverlay(placement: OverlayPlacement): void {
  destroyOverlay();

  const element = document.createElement("div");
  element.id = "dualsub-overlay-host";
  element.setAttribute("part", "dualsub-overlay");
  element.style.cssText = [
    "inset:auto",
    `position:${placement.fixed ? "fixed" : "absolute"}`,
    "left:50%",
    "transform:translateX(-50%)",
    "width:92%",
    "max-width:calc(100% - 16px)",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "gap:4px",
    "margin:0",
    "padding:0",
    "border:0",
    "background:transparent",
    "overflow:visible",
    "pointer-events:none",
    "z-index:2147483647",
    "text-align:center",
  ].join(";");

  if (placement.topLayer) {
    element.setAttribute("popover", "manual");
  }

  const root = element.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    .dualsub-slot {
      display: none;
      max-width: 100%;
      box-sizing: border-box;
      padding: 0.1em 0.45em;
      border-radius: 5px;
      color: var(--dualsub-color, #fff);
      background: rgba(0, 0, 0, var(--dualsub-bg, 0.55));
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
      text-align: center;
      line-height: 1.32;
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9), 0 0 4px rgba(0, 0, 0, 0.6);
      overflow-wrap: anywhere;
      white-space: pre-line;
      -webkit-box-decoration-break: clone;
      box-decoration-break: clone;
      pointer-events: auto;
      cursor: text;
      user-select: text;
      -webkit-user-select: text;
    }
    .dualsub-slot.visible { display: block; }
    .dualsub-slot.primary {
      font-size: var(--dualsub-primary-size, 20px);
      font-weight: 700;
    }
    .dualsub-slot.secondary {
      font-size: var(--dualsub-secondary-size, 16px);
      font-weight: 500;
      opacity: 0.96;
    }
    .dualsub-study {
      display: none;
      align-items: center;
      gap: 4px;
      max-width: 100%;
      box-sizing: border-box;
      margin-bottom: 3px;
      padding: 5px 6px 5px 11px;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 999px;
      background: rgba(9, 12, 18, 0.94);
      color: #eef2f8;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif;
      font-size: 12px;
      line-height: 1;
      pointer-events: auto;
      user-select: none;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    }
    .dualsub-study.visible { display: flex; }
    .dualsub-study-text {
      white-space: nowrap;
      font-weight: 650;
      letter-spacing: 0.01em;
    }
    .dualsub-study-button {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      color: #fff;
      font: inherit;
      font-weight: 650;
      padding: 5px 9px;
      cursor: pointer;
    }
    .dualsub-study-button:hover { background: rgba(255, 255, 255, 0.16); }
    .dualsub-study-button:focus-visible {
      outline: 2px solid #7aa2ff;
      outline-offset: 1px;
    }
    .dualsub-study-button[data-copied="true"] {
      border-color: rgba(99, 209, 158, 0.5);
      color: #9ef0c7;
    }
    .dualsub-study-button.resume {
      border-color: rgba(122, 162, 255, 0.5);
      background: rgba(77, 125, 255, 0.28);
    }
    .dualsub-study-button.resume:hover { background: rgba(77, 125, 255, 0.42); }
  `;

  const controls = document.createElement("div");
  controls.className = "dualsub-study";
  controls.setAttribute("role", "group");
  controls.setAttribute("aria-label", "Playback paused for subtitle study");

  const status = document.createElement("span");
  status.className = "dualsub-study-text";
  status.textContent = "Paused for study";

  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "dualsub-study-button";
  copy.textContent = "Copy";

  const resume = document.createElement("button");
  resume.type = "button";
  resume.className = "dualsub-study-button resume";
  resume.textContent = "Resume";

  controls.append(status, copy, resume);

  const primary = document.createElement("div");
  primary.className = "dualsub-slot primary";
  primary.title = "Hover to pause playback · select the text to copy it";
  const secondary = document.createElement("div");
  secondary.className = "dualsub-slot secondary";
  secondary.title = primary.title;

  const stopOverlayEvent = (event: Event): void => {
    event.stopPropagation();
  };

  for (const slot of [primary, secondary]) {
    slot.addEventListener("mouseenter", pauseForStudy);
    slot.addEventListener("pointerdown", stopOverlayEvent);
    slot.addEventListener("click", stopOverlayEvent);
  }
  for (const node of [controls, copy, resume]) {
    node.addEventListener("click", stopOverlayEvent);
    node.addEventListener("pointerdown", stopOverlayEvent);
  }
  copy.addEventListener("click", () => {
    void copyStudyLines();
  });
  resume.addEventListener("click", () => {
    resumeFromStudy();
  });

  root.append(style, controls, primary, secondary);

  placement.container.appendChild(element);
  host = element;
  shadow = root;
  primarySlot = primary;
  secondarySlot = secondary;
  studyBar = controls;
  studyText = status;
  copyButton = copy;

  applyOverlayStyle();

  if (placement.topLayer) {
    try {
      element.showPopover();
      hostUsesPopover = true;
    } catch {
      // Older Chromium or a page style conflict: keep the fixed fallback.
      hostUsesPopover = false;
      element.removeAttribute("popover");
    }
  }

  renderOverlay(true);
}

function destroyOverlay(): void {
  if (host) {
    if (hostUsesPopover) {
      try {
        host.hidePopover();
      } catch {
        // Already closed or unsupported.
      }
    }
    host.remove();
  }
  host = null;
  hostUsesPopover = false;
  shadow = null;
  primarySlot = null;
  secondarySlot = null;
  studyBar = null;
  studyText = null;
  copyButton = null;
  window.clearTimeout(copyResetTimer);
  lastPrimary = "\u0000";
  lastSecondary = "\u0000";
  renderVersion = -1;
}

function attachOverlay(force = false): void {
  if (!videoEl) {
    destroyOverlay();
    return;
  }
  const placement = findOverlayPlacement(videoEl);
  const stylePosition = host?.style.position;
  if (
    !force &&
    host &&
    host.isConnected &&
    host.parentElement === placement.container &&
    hostUsesPopover === placement.topLayer &&
    stylePosition === (placement.fixed ? "fixed" : "absolute")
  ) {
    applyOverlayStyle();
    return;
  }
  createOverlay(placement);
}

/* -------------------------------------------------------------------------- */
/* Cue lookup & rendering                                                     */
/* -------------------------------------------------------------------------- */

function activeCueText(track: Track | null, time: number): string {
  if (!track || track.cues.length === 0) return "";
  const cues = track.cues;

  // Binary-search the last cue starting at/before `time`, then scan backwards
  // a little for the rare overlapping cues present in SRT files.
  let low = 0;
  let high = cues.length - 1;
  let index = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const cue = cues[mid];
    if (!cue) break;
    if (cue.start <= time) {
      index = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (index < 0) return "";

  const active: string[] = [];
  const limit = Math.max(0, index - 24);
  for (let i = index; i >= limit; i--) {
    const cue = cues[i];
    if (!cue) continue;
    if (cue.start <= time && time < cue.end) active.unshift(cue.text);
  }
  return active.join("\n");
}

function renderOverlay(force = false): void {
  if (!host) return;
  if (!settings.enabled) {
    host.style.display = "none";
    primarySlot?.classList.remove("visible");
    secondarySlot?.classList.remove("visible");
    lastPrimary = "\u0000";
    lastSecondary = "\u0000";
    return;
  }
  host.style.display = "flex";
  if (!videoEl) return;

  const primaryTrack = settings.primaryTrackId
    ? tracks.get(settings.primaryTrackId) ?? null
    : null;
  const secondaryTrack = settings.secondaryTrackId
    ? tracks.get(settings.secondaryTrackId) ?? null
    : null;

  const time = videoEl.currentTime;
  const primaryText = primaryTrack
    ? activeCueText(primaryTrack, time + settings.primaryOffset)
    : "";
  const secondaryText =
    secondaryTrack && secondaryTrack.id !== primaryTrack?.id
      ? activeCueText(secondaryTrack, time + settings.secondaryOffset)
      : "";

  if (force || primaryText !== lastPrimary) {
    lastPrimary = primaryText;
    if (primarySlot) {
      primarySlot.textContent = primaryText;
      primarySlot.classList.toggle("visible", primaryText.length > 0);
    }
  }
  if (force || secondaryText !== lastSecondary) {
    lastSecondary = secondaryText;
    if (secondarySlot) {
      secondarySlot.textContent = secondaryText;
      secondarySlot.classList.toggle("visible", secondaryText.length > 0);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Video discovery & fullscreen                                               */
/* -------------------------------------------------------------------------- */

function pickVideo(): HTMLVideoElement | null {
  const all = Array.from(document.querySelectorAll("video"));
  if (all.length === 0) return null;
  const visible = all.filter((video) => {
    const rect = video.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  });
  const pool = visible.length > 0 ? visible : all;
  let best: HTMLVideoElement = pool[0] as HTMLVideoElement;
  let bestScore = -1;
  for (const video of pool) {
    const rect = video.getBoundingClientRect();
    const score = rect.width * rect.height;
    if (score > bestScore) {
      best = video;
      bestScore = score;
    }
  }
  return best;
}

function ensureVideo(): void {
  const next = pickVideo();
  if (next === videoEl) {
    if (videoEl) attachOverlay();
    return;
  }

  videoEl = next;
  studyPaused = false;
  bumpVersion();
  if (!videoEl) {
    destroyOverlay();
    return;
  }

  try {
    videoEl.textTracks?.addEventListener("addtrack", () => applyNativeVisibility());
    videoEl.addEventListener("loadedmetadata", () => {
      applyNativeVisibility();
      attachOverlay(true);
      renderOverlay(true);
    });
    videoEl.addEventListener("play", () => {
      clearStudyPause();
      renderOverlay(true);
    });
  } catch {
    // Some exotic players expose non-standard textTracks.
  }

  attachOverlay(true);
  applyNativeVisibility();
  renderOverlay(true);
}

function onFullscreenChange(): void {
  // Re-home the overlay into the fullscreen subtree. When the video element
  // itself is fullscreen we use a top-layer popover instead, leaving the
  // site's own fullscreen session and gesture handling untouched.
  attachOverlay(true);
  applyNativeVisibility();
  renderOverlay(true);
}

function queueVideoScan(): void {
  if (scanQueued) return;
  scanQueued = true;
  window.setTimeout(() => {
    scanQueued = false;
    ensureVideo();
  }, 250);
}

function installDomWatchers(): void {
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type !== "childList") continue;
      for (const node of mutation.addedNodes) {
        if (node instanceof HTMLTrackElement && node.src && !fetchedTrackUrls.has(node.src)) {
          void fetchTrack(node.src, node);
        } else if (node instanceof Element) {
          const trackEls = node.querySelectorAll("track[src]");
          for (const t of trackEls) {
            const src = (t as HTMLTrackElement).src;
            if (src && !fetchedTrackUrls.has(src)) {
              void fetchTrack(src, t as HTMLTrackElement);
            }
          }
        }
        if (node instanceof HTMLVideoElement) {
          queueVideoScan();
          return;
        }
        if (node instanceof Element && node.querySelector("video")) {
          queueVideoScan();
          return;
        }
      }
      for (const node of mutation.removedNodes) {
        if (node === videoEl) {
          queueVideoScan();
          return;
        }
        if (node instanceof Element && videoEl && node.contains(videoEl)) {
          queueVideoScan();
          return;
        }
      }
    }
  });

  observer.observe(document.documentElement ?? document, {
    childList: true,
    subtree: true,
  });

  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  document.addEventListener(
    "play",
    (event) => {
      if (event.target instanceof HTMLVideoElement) {
        ensureVideo();
        if (event.target === videoEl) clearStudyPause();
      }
    },
    true,
  );

  // Safety net for players that swap their <video> without a childList
  // mutation our observer can see.
  window.setInterval(ensureVideo, 4000);
}

/* -------------------------------------------------------------------------- */
/* Popup bridge & messaging                                                   */
/* -------------------------------------------------------------------------- */

function snapshot(): FrameSnapshot {
  return {
    tracks: [...tracks.values()].map((track) => ({
      id: track.id,
      url: track.url,
      label: track.label,
      lang: track.lang,
      cueCount: track.cueCount,
      source: track.source,
    })),
    settings: { ...settings },
    videoFound: Boolean(videoEl),
    frameUrl: location.href,
  };
}

function applyAction(message: TabMessage): void {
  switch (message.type) {
    case "DUALSUB_UPDATE_SETTINGS":
    case "UPDATE_SETTINGS":
      applySettings({ ...settings, ...message.settings }, true);
      break;
    case "DUALSUB_SET_ACTIVE":
      applySettings(
        {
          ...settings,
          primaryTrackId: message.primaryTrackId,
          secondaryTrackId: message.secondaryTrackId,
        },
        true,
      );
      break;
    case "SET_ACTIVE_TRACKS":
      applySettings(
        {
          ...settings,
          primaryTrackId:
            message.primaryTrackId !== undefined
              ? message.primaryTrackId
              : settings.primaryTrackId,
          secondaryTrackId:
            message.secondaryTrackId !== undefined
              ? message.secondaryTrackId
              : settings.secondaryTrackId,
        },
        true,
      );
      break;
    case "DUALSUB_ADD_LOCAL_TRACK":
      addStoredTrack(message.track);
      break;
    case "DUALSUB_GET_SNAPSHOT":
    case "GET_TRACKS":
      break;
  }
}

window.__DUALSUB_BRIDGE__ = {
  getSnapshot: snapshot,
  apply: applyAction,
};

ext.runtime.onMessage.addListener(
  (
    message: TabMessage,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ) => {
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      return false;
    }
    applyAction(message);
    sendResponse(snapshot());
    return false;
  },
);

ext.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  const settingsChange = changes[SETTINGS_KEY];
  if (settingsChange && settingsChange.newValue !== undefined) {
    applySettings(settingsChange.newValue as Settings, false);
  }
  const localTracksChange = changes[LOCAL_TRACKS_KEY];
  if (localTracksChange && localTracksChange.newValue !== undefined) {
    syncLocalTracks(localTracksChange.newValue);
  }
});

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

function requestReplay(): void {
  try {
    window.postMessage({ type: CONTENT_READY_MESSAGE }, "*");
  } catch {
    // Ignore.
  }
}

async function boot(): Promise<void> {
  if ((window as unknown as Record<string, unknown>)[BUILT]) return;
  (window as unknown as Record<string, unknown>)[BUILT] = true;

  window.addEventListener("message", (event: MessageEvent) => {
    if (event.source !== window) return;
    const data = event.data as Partial<CapturedTrackMessage> | null;
    if (!data || data.type !== TRACK_CAPTURED_MESSAGE) return;
    if (typeof data.rawText !== "string" || typeof data.url !== "string") return;
    handleCaptured({
      type: TRACK_CAPTURED_MESSAGE,
      url: data.url,
      contentType: data.contentType ?? "",
      rawText: data.rawText,
      langGuess: data.langGuess ?? "",
      label: data.label,
      source: data.source === "track" ? "track" : "network",
    });
  });

  // Ask inject.ts to replay anything captured before document_idle.
  requestReplay();
  window.setTimeout(requestReplay, 1000);
  window.setTimeout(requestReplay, 4000);

  try {
    const result = await ext.storage.local.get([SETTINGS_KEY, LOCAL_TRACKS_KEY]);
    if (result[SETTINGS_KEY]) {
      settings = sanitiseSettings(result[SETTINGS_KEY] as Partial<Settings>);
    }
    syncLocalTracks(result[LOCAL_TRACKS_KEY]);
  } catch {
    settings = { ...DEFAULT_SETTINGS };
  }

  // Remove a stale host left behind when the extension itself was reloaded.
  // Any host found before ensureVideo() runs belongs to the previous instance.
  for (const stale of document.querySelectorAll("#dualsub-overlay-host")) {
    stale.remove();
  }

  installDomWatchers();
  ensureVideo();
  bumpVersion();

  const loop = (): void => {
    rafHandle = window.requestAnimationFrame(loop);
    if (!videoEl) return;
    if (document.visibilityState === "hidden") return;
    if (videoEl.currentTime === lastTime && renderVersion === version) return;
    lastTime = videoEl.currentTime;
    renderVersion = version;
    renderOverlay();
  };
  rafHandle = window.requestAnimationFrame(loop);
}

void boot();
