/**
 * Extension popup.
 *
 * Reads a snapshot from every frame of the active tab via
 * chrome.scripting.executeScript, aggregates captured tracks, and broadcasts
 * setting/track changes to all frames with chrome.tabs.sendMessage.
 */
import { parseSubtitles, type Cue } from "../parsers/subtitleParser";
import {
  DEFAULT_SETTINGS,
  LOCAL_TRACKS_KEY,
  SETTINGS_KEY,
  TRACKS_UPDATED_MESSAGE,
  makeLocalTrackId,
  sanitiseSettings,
  type FrameSnapshot,
  type Settings,
  type StoredTrack,
  type TabMessage,
  type TrackMeta,
} from "../types";

/* -------------------------------------------------------------------------- */
/* DOM                                                                        */
/* -------------------------------------------------------------------------- */

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Dual Subtitles popup: missing #${id}`);
  return node as T;
}

const els = {
  refresh: byId<HTMLButtonElement>("refresh"),
  status: byId<HTMLParagraphElement>("status"),
  trackCount: byId<HTMLSpanElement>("track-count"),
  primarySelect: byId<HTMLSelectElement>("primary-select"),
  secondarySelect: byId<HTMLSelectElement>("secondary-select"),
  enabled: byId<HTMLInputElement>("enabled"),
  hideNative: byId<HTMLInputElement>("hide-native"),
  primaryOffsetValue: byId<HTMLOutputElement>("primary-offset-value"),
  secondaryOffsetValue: byId<HTMLOutputElement>("secondary-offset-value"),
  primaryOffsetDown: byId<HTMLButtonElement>("primary-offset-down"),
  primaryOffsetUp: byId<HTMLButtonElement>("primary-offset-up"),
  secondaryOffsetDown: byId<HTMLButtonElement>("secondary-offset-down"),
  secondaryOffsetUp: byId<HTMLButtonElement>("secondary-offset-up"),
  fontSize: byId<HTMLInputElement>("font-size"),
  fontSizeValue: byId<HTMLOutputElement>("font-size-value"),
  textColor: byId<HTMLInputElement>("text-color"),
  bgOpacity: byId<HTMLInputElement>("bg-opacity"),
  bgOpacityValue: byId<HTMLOutputElement>("bg-opacity-value"),
  bottomOffset: byId<HTMLInputElement>("bottom-offset"),
  bottomOffsetValue: byId<HTMLOutputElement>("bottom-offset-value"),
  uploadPrimary: byId<HTMLButtonElement>("upload-primary"),
  uploadSecondary: byId<HTMLButtonElement>("upload-secondary"),
  fileInput: byId<HTMLInputElement>("file-input"),
};

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

interface SnapshotResult {
  frameId: number;
  snapshot: FrameSnapshot | null;
}

interface AggregatedTrack {
  meta: TrackMeta;
  frameIds: number[];
}

type UploadTarget = "primary" | "secondary";

let currentSettings: Settings = { ...DEFAULT_SETTINGS };
let activeTabId: number | null = null;
let aggregated = new Map<string, AggregatedTrack>();
let pendingPatch: Partial<Settings> = {};
let commitTimer: number | undefined;
let refreshTimer: number | undefined;
let uploadTarget: UploadTarget = "primary";

/* -------------------------------------------------------------------------- */
/* Formatting helpers                                                         */
/* -------------------------------------------------------------------------- */

let languageNames: Intl.DisplayNames | null = null;
try {
  languageNames = new Intl.DisplayNames(["en"], { type: "language" });
} catch {
  languageNames = null;
}

function prettyLanguage(code: string): string {
  if (!code) return "";
  const key = code.toLowerCase();
  try {
    return languageNames?.of(key) ?? key.toUpperCase();
  } catch {
    return key.toUpperCase();
  }
}

const COMMON_LANGUAGES = new Set([
  "en", "es", "fr", "de", "it", "pt", "ru", "ja", "ko", "zh", "ar", "hi",
  "tr", "pl", "nl", "sv", "da", "fi", "no", "cs", "sk", "sl", "hr", "sr",
  "ro", "hu", "bg", "el", "he", "th", "vi", "id", "ms", "uk", "ca",
]);

function languageFromFilename(name: string): string {
  const base = name.replace(/\.[^.]+$/, "");
  const candidates = base.split(/[._\-\s()[\]]+/);
  for (const candidate of candidates) {
    const lower = candidate.toLowerCase();
    if (COMMON_LANGUAGES.has(lower)) return lower;
  }
  return "";
}

function prettyTrackLabel(meta: TrackMeta): string {
  const label =
    meta.label.replace(/\.[a-z0-9]{2,4}$/i, "").trim() || "subtitle";
  const lang = prettyLanguage(meta.lang);
  const prefix = lang ? `${lang} · ` : "";
  return `${prefix}${label} · ${meta.cueCount} cues`;
}

function formatOffset(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}s`;
}

function setStatus(
  text: string,
  tone: "default" | "success" | "error" = "default",
): void {
  els.status.textContent = text;
  if (tone === "default") {
    delete els.status.dataset.tone;
  } else {
    els.status.dataset.tone = tone;
  }
}

/* -------------------------------------------------------------------------- */
/* Storage & messaging                                                        */
/* -------------------------------------------------------------------------- */

function storageGet(keys: string[]): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (items) => {
      resolve(items as Record<string, unknown>);
    });
  });
}

async function loadSettings(): Promise<Settings> {
  const items = await storageGet([SETTINGS_KEY]);
  return sanitiseSettings((items[SETTINGS_KEY] as Partial<Settings> | undefined) ?? {});
}

async function persistSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] ?? null;
}

function isInjectableUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^(https?|file):/i.test(url);
}

function pageSnapshot(): FrameSnapshot | null {
  const bridge = (
    window as unknown as {
      __DUALSUB_BRIDGE__?: { getSnapshot(): FrameSnapshot };
    }
  ).__DUALSUB_BRIDGE__;
  return bridge ? bridge.getSnapshot() : null;
}

async function queryFrames(tabId: number): Promise<SnapshotResult[]> {
  const execute = (
    allFrames: boolean,
  ): Promise<chrome.scripting.InjectionResult<unknown>[]> =>
    chrome.scripting.executeScript({
      target: allFrames ? { tabId, allFrames: true } : { tabId },
      func: pageSnapshot,
    });

  let results: chrome.scripting.InjectionResult<unknown>[];
  try {
    results = await execute(true);
  } catch {
    results = await execute(false);
  }

  return results.map((result) => ({
    frameId: result.frameId,
    snapshot: (result.result as FrameSnapshot | null | undefined) ?? null,
  }));
}

async function broadcast(action: TabMessage): Promise<void> {
  if (activeTabId === null) return;
  try {
    await chrome.tabs.sendMessage(activeTabId, action);
  } catch {
    // No content script in the tab (yet); persisted state will apply on load.
  }
}

/* -------------------------------------------------------------------------- */
/* UI rendering                                                               */
/* -------------------------------------------------------------------------- */

function updateControls(): void {
  const settings = currentSettings;
  els.enabled.checked = settings.enabled;
  els.hideNative.checked = settings.hideNative;
  els.fontSize.value = String(settings.fontSizePx);
  els.fontSizeValue.textContent = `${settings.fontSizePx}px`;
  els.textColor.value = settings.textColor;
  els.bgOpacity.value = String(settings.backgroundOpacity);
  els.bgOpacityValue.textContent = `${Math.round(settings.backgroundOpacity * 100)}%`;
  els.bottomOffset.value = String(settings.bottomOffsetPx);
  els.bottomOffsetValue.textContent = `${settings.bottomOffsetPx}px`;
  els.primaryOffsetValue.textContent = formatOffset(settings.primaryOffset);
  els.secondaryOffsetValue.textContent = formatOffset(settings.secondaryOffset);
}

function renderTrackSelect(
  select: HTMLSelectElement,
  selectedId: string | null,
): void {
  select.replaceChildren(new Option("None", ""));
  const entries = [...aggregated.values()].sort((a, b) => {
    const left = `${a.meta.lang} ${a.meta.label}`.toLowerCase();
    const right = `${b.meta.lang} ${b.meta.label}`.toLowerCase();
    return left.localeCompare(right);
  });

  for (const entry of entries) {
    const option = new Option(prettyTrackLabel(entry.meta), entry.meta.id);
    option.title = entry.meta.url;
    select.add(option);
  }

  select.value = selectedId && aggregated.has(selectedId) ? selectedId : "";
}

function renderTracks(): void {
  els.trackCount.textContent = String(aggregated.size);
  renderTrackSelect(els.primarySelect, currentSettings.primaryTrackId);
  renderTrackSelect(els.secondarySelect, currentSettings.secondaryTrackId);
}

function updateSummary(results: SnapshotResult[]): void {
  const valid = results.filter((result) => result.snapshot !== null);
  const videoFrames = valid.filter((result) => result.snapshot?.videoFound).length;
  const total = aggregated.size;

  if (results.length === 0 || valid.length === 0) {
    setStatus("Content script is starting — give the page a second, then refresh.");
    return;
  }
  if (total === 0 && videoFrames === 0) {
    setStatus("No <video> element found on this page.");
    return;
  }
  if (total === 0) {
    setStatus(
      `Player found in ${videoFrames} frame(s) — switch on the site's captions to capture tracks.`,
    );
    return;
  }
  setStatus(`${total} track(s) detected across ${valid.length} frame(s).`, "success");
}

/* -------------------------------------------------------------------------- */
/* Data loading                                                               */
/* -------------------------------------------------------------------------- */

async function refresh(options: { quiet?: boolean } = {}): Promise<void> {
  if (!options.quiet) setStatus("Scanning page…");

  const tab = await getActiveTab();
  activeTabId = tab?.id ?? null;
  aggregated = new Map();

  if (!tab || tab.id === undefined) {
    setStatus("No active tab.", "error");
    renderTracks();
    return;
  }
  if (!isInjectableUrl(tab.url)) {
    setStatus("This page does not allow extensions.", "error");
    renderTracks();
    return;
  }

  let results: SnapshotResult[];
  try {
    results = await queryFrames(tab.id);
  } catch {
    setStatus("Content script unavailable — reload the page once.", "error");
    renderTracks();
    return;
  }

  for (const result of results) {
    const snapshot = result.snapshot;
    if (!snapshot) continue;
    for (const meta of snapshot.tracks) {
      if (!meta || typeof meta.id !== "string") continue;
      const existing = aggregated.get(meta.id);
      if (existing) {
        if (!existing.frameIds.includes(result.frameId)) {
          existing.frameIds.push(result.frameId);
        }
      } else {
        aggregated.set(meta.id, { meta, frameIds: [result.frameId] });
      }
    }
  }

  renderTracks();
  if (!options.quiet) updateSummary(results);

  // If the persisted selection no longer exists, fall back to None so the
  // UI does not claim a track is active when it is not.
  if (currentSettings.primaryTrackId && !aggregated.has(currentSettings.primaryTrackId)) {
    currentSettings = { ...currentSettings, primaryTrackId: null };
    els.primarySelect.value = "";
  }
  if (currentSettings.secondaryTrackId && !aggregated.has(currentSettings.secondaryTrackId)) {
    currentSettings = { ...currentSettings, secondaryTrackId: null };
    els.secondarySelect.value = "";
  }
}

/* -------------------------------------------------------------------------- */
/* Settings changes                                                           */
/* -------------------------------------------------------------------------- */

async function commitSettings(
  patch: Partial<Settings>,
  broadcastAction?: TabMessage,
): Promise<void> {
  currentSettings = sanitiseSettings({ ...currentSettings, ...patch });
  updateControls();
  try {
    await persistSettings(currentSettings);
  } catch {
    // Ignore transient storage errors.
  }
  await broadcast(
    broadcastAction ?? { type: "DUALSUB_UPDATE_SETTINGS", settings: patch },
  );
}

function schedulePatch(patch: Partial<Settings>): void {
  pendingPatch = { ...pendingPatch, ...patch };
  currentSettings = sanitiseSettings({ ...currentSettings, ...pendingPatch });
  updateControls();
  window.clearTimeout(commitTimer);
  commitTimer = window.setTimeout(() => {
    void flushPatch();
  }, 160);
}

async function flushPatch(): Promise<void> {
  window.clearTimeout(commitTimer);
  commitTimer = undefined;
  const patch = pendingPatch;
  pendingPatch = {};
  if (Object.keys(patch).length === 0) return;
  await commitSettings(patch);
}

async function updateTrackSelection(): Promise<void> {
  const primaryTrackId = els.primarySelect.value || null;
  const secondaryTrackId = els.secondarySelect.value || null;
  await commitSettings(
    { primaryTrackId, secondaryTrackId },
    { type: "DUALSUB_SET_ACTIVE", primaryTrackId, secondaryTrackId },
  );
}

function nudgeOffset(which: "primary" | "secondary", delta: number): void {
  const current =
    which === "primary" ? currentSettings.primaryOffset : currentSettings.secondaryOffset;
  const next = Math.min(5, Math.max(-5, Math.round((current + delta) * 10) / 10));
  const patch: Partial<Settings> =
    which === "primary" ? { primaryOffset: next } : { secondaryOffset: next };
  void commitSettings(patch);
}

/* -------------------------------------------------------------------------- */
/* Local file upload                                                          */
/* -------------------------------------------------------------------------- */

function contentTypeForFile(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".vtt")) return "text/vtt";
  if (lower.endsWith(".srt")) return "application/x-subrip";
  if (lower.endsWith(".ttml") || lower.endsWith(".dfxp") || lower.endsWith(".xml")) {
    return "application/ttml+xml";
  }
  return "text/plain";
}

async function handleFile(file: File): Promise<void> {
  setStatus(`Parsing ${file.name}…`);

  let raw = "";
  try {
    raw = await file.text();
  } catch {
    setStatus(`Could not read ${file.name}.`, "error");
    return;
  }

  let cues: Cue[];
  try {
    cues = parseSubtitles(raw, contentTypeForFile(file.name), file.name);
  } catch {
    cues = [];
  }
  if (cues.length === 0) {
    setStatus(`Could not parse ${file.name} as a subtitle file.`, "error");
    return;
  }

  const id = makeLocalTrackId(file.name, cues.length, raw);
  const stored: StoredTrack = {
    id,
    url: file.name,
    label: file.name.replace(/\.[^.]+$/, ""),
    lang: languageFromFilename(file.name),
    cueCount: cues.length,
    source: "local",
    cues,
  };

  const items = await storageGet([LOCAL_TRACKS_KEY]);
  const existing = Array.isArray(items[LOCAL_TRACKS_KEY])
    ? (items[LOCAL_TRACKS_KEY] as StoredTrack[])
    : [];
  const next = existing.filter((track) => track && track.id !== id).concat(stored);
  try {
    await chrome.storage.local.set({ [LOCAL_TRACKS_KEY]: next });
  } catch {
    // Content still receives the track through the broadcast below.
  }

  await broadcast({ type: "DUALSUB_ADD_LOCAL_TRACK", track: stored });

  const primaryTrackId =
    uploadTarget === "primary" ? id : currentSettings.primaryTrackId;
  const secondaryTrackId =
    uploadTarget === "secondary" ? id : currentSettings.secondaryTrackId;

  await commitSettings(
    { primaryTrackId, secondaryTrackId },
    { type: "DUALSUB_SET_ACTIVE", primaryTrackId, secondaryTrackId },
  );

  await refresh({ quiet: true });
  setStatus(
    `Loaded ${stored.label} (${cues.length} cues) as the ${uploadTarget} track.`,
    "success",
  );
}

function triggerUpload(target: UploadTarget): void {
  uploadTarget = target;
  els.fileInput.value = "";
  els.fileInput.click();
}

/* -------------------------------------------------------------------------- */
/* Events                                                                     */
/* -------------------------------------------------------------------------- */

els.refresh.addEventListener("click", () => {
  void refresh();
});
els.enabled.addEventListener("change", () => {
  void commitSettings({ enabled: els.enabled.checked });
});
els.hideNative.addEventListener("change", () => {
  void commitSettings({ hideNative: els.hideNative.checked });
});
els.primarySelect.addEventListener("change", () => {
  void updateTrackSelection();
});
els.secondarySelect.addEventListener("change", () => {
  void updateTrackSelection();
});
els.fontSize.addEventListener("input", () => {
  schedulePatch({ fontSizePx: Number(els.fontSize.value) });
});
els.bgOpacity.addEventListener("input", () => {
  schedulePatch({ backgroundOpacity: Number(els.bgOpacity.value) });
});
els.bottomOffset.addEventListener("input", () => {
  schedulePatch({ bottomOffsetPx: Number(els.bottomOffset.value) });
});
els.textColor.addEventListener("input", () => {
  schedulePatch({ textColor: els.textColor.value });
});
els.fontSize.addEventListener("change", () => void flushPatch());
els.bgOpacity.addEventListener("change", () => void flushPatch());
els.bottomOffset.addEventListener("change", () => void flushPatch());
els.textColor.addEventListener("change", () => void flushPatch());

els.primaryOffsetDown.addEventListener("click", () => nudgeOffset("primary", -0.1));
els.primaryOffsetUp.addEventListener("click", () => nudgeOffset("primary", 0.1));
els.secondaryOffsetDown.addEventListener("click", () => nudgeOffset("secondary", -0.1));
els.secondaryOffsetUp.addEventListener("click", () => nudgeOffset("secondary", 0.1));

els.uploadPrimary.addEventListener("click", () => triggerUpload("primary"));
els.uploadSecondary.addEventListener("click", () => triggerUpload("secondary"));
els.fileInput.addEventListener("change", () => {
  const file = els.fileInput.files?.[0];
  if (file) void handleFile(file);
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  const typed = message as { type?: string } | null;
  if (!typed || typed.type !== TRACKS_UPDATED_MESSAGE) return;
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    void refresh({ quiet: true });
  }, 250);
});

/* -------------------------------------------------------------------------- */
/* Init                                                                       */
/* -------------------------------------------------------------------------- */

async function init(): Promise<void> {
  try {
    currentSettings = await loadSettings();
  } catch {
    currentSettings = { ...DEFAULT_SETTINGS };
  }
  updateControls();
  await refresh();
}

void init().catch(() => {
  setStatus("Failed to initialise the popup.", "error");
});
