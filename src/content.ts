/**
 * ISOLATED-world content script.
 *
 * - Receives captured subtitle payloads from inject.ts via window.postMessage.
 * - Owns the active tracks, persisted settings and native-caption visibility.
 * - Renders a Shadow-DOM overlay inside the video's positioned container.
 * - Exposes a small bridge so the popup can query every frame via
 *   chrome.scripting.executeScript.
 */
import {
  CONTENT_READY_MESSAGE,
  DEFAULT_SETTINGS,
  LOCAL_TRACKS_KEY,
  SETTINGS_KEY,
  TRACKS_UPDATED_MESSAGE,
  TRACK_CAPTURED_MESSAGE,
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

const tracks = new Map<string, Track>();
let settings: Settings = { ...DEFAULT_SETTINGS };
let videoEl: HTMLVideoElement | null = null;
let host: HTMLDivElement | null = null;
let shadow: ShadowRoot | null = null;
let primarySlot: HTMLDivElement | null = null;
let secondarySlot: HTMLDivElement | null = null;
let rafHandle = 0;
let lastTime = Number.NaN;
let lastPrimary = "\u0000";
let lastSecondary = "\u0000";
let renderVersion = -1;
let version = 0;
let switchingFullscreen = false;
let scanQueued = false;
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
    chrome.runtime.sendMessage({ type: TRACKS_UPDATED_MESSAGE }, () => {
      void chrome.runtime.lastError;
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
  const id =
    input.id ??
    `net-${hashString(`${input.url}|${input.cues.length}`)}`;
  const existing = tracks.get(id);
  if (existing) return existing;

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

function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function handleCaptured(message: CapturedTrackMessage): void {
  if (typeof message.rawText !== "string" || !message.rawText.trim()) return;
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
    void chrome.storage.local.set({ [SETTINGS_KEY]: settings });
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
}

function findOverlayContainer(video: HTMLVideoElement): HTMLElement {
  const fullscreen = document.fullscreenElement;
  if (
    fullscreen instanceof HTMLElement &&
    fullscreen !== video &&
    fullscreen.contains(video)
  ) {
    return fullscreen;
  }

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

function createOverlay(container: HTMLElement): void {
  destroyOverlay();

  const element = document.createElement("div");
  element.id = "dualsub-overlay-host";
  element.setAttribute("part", "dualsub-overlay");
  element.style.cssText = [
    "position:absolute",
    "left:50%",
    "transform:translateX(-50%)",
    "width:92%",
    "display:flex",
    "flex-direction:column",
    "align-items:center",
    "gap:4px",
    "pointer-events:none",
    "z-index:2147483647",
    "text-align:center",
  ].join(";");

  const root = element.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = `
    :host { all: initial; }
    .dualsub-slot {
      display: none;
      white-space: pre-line;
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
      -webkit-box-decoration-break: clone;
      box-decoration-break: clone;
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
  `;

  const primary = document.createElement("div");
  primary.className = "dualsub-slot primary";
  const secondary = document.createElement("div");
  secondary.className = "dualsub-slot secondary";
  root.append(style, primary, secondary);

  container.appendChild(element);
  host = element;
  shadow = root;
  primarySlot = primary;
  secondarySlot = secondary;

  applyOverlayStyle();
  renderOverlay(true);
}

function destroyOverlay(): void {
  host?.remove();
  host = null;
  shadow = null;
  primarySlot = null;
  secondarySlot = null;
  lastPrimary = "\u0000";
  lastSecondary = "\u0000";
  renderVersion = -1;
}

function attachOverlay(force = false): void {
  if (!videoEl) {
    destroyOverlay();
    return;
  }
  const container = findOverlayContainer(videoEl);
  if (!force && host && host.parentElement === container) {
    applyOverlayStyle();
    return;
  }
  createOverlay(container);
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
    videoEl.addEventListener("play", () => renderOverlay(true));
  } catch {
    // Some exotic players expose non-standard textTracks.
  }

  attachOverlay(true);
  applyNativeVisibility();
  renderOverlay(true);
}

function onFullscreenChange(): void {
  if (!videoEl) return;
  const fullscreen = document.fullscreenElement;

  // If the <video> itself went fullscreen its fallback children are not
  // rendered, so promote the nearest player container (which hosts our
  // overlay) to the fullscreen element instead.
  if (fullscreen === videoEl && !switchingFullscreen) {
    const container = findOverlayContainer(videoEl);
    if (container && container !== videoEl) {
      switchingFullscreen = true;
      void document
        .exitFullscreen()
        .then(() => container.requestFullscreen())
        .catch(() => {
          // Site may forbid switching; leave native fullscreen untouched.
        })
        .finally(() => {
          switchingFullscreen = false;
        });
      return;
    }
  }

  attachOverlay(true);
  applyNativeVisibility();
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
      }
    },
    true,
  );

  // Safety net for players that replace their <video> without DOM mutations
  // visible to our subtree filter (e.g. inside shadow roots).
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

chrome.runtime.onMessage.addListener(
  (message: TabMessage, _sender, sendResponse: (response?: unknown) => void) => {
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      return false;
    }
    applyAction(message);
    sendResponse(snapshot());
    return false;
  },
);

chrome.storage.onChanged.addListener((changes, areaName) => {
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

function boot(): void {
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

  chrome.storage.local.get([SETTINGS_KEY, LOCAL_TRACKS_KEY], (result) => {
    try {
      if (result[SETTINGS_KEY]) {
        settings = sanitiseSettings(result[SETTINGS_KEY] as Partial<Settings>);
      }
      syncLocalTracks(result[LOCAL_TRACKS_KEY]);
    } catch {
      settings = { ...DEFAULT_SETTINGS };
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
  });
}

boot();
