/**
 * Extension popup.
 *
 * Reads a snapshot from every frame of the active tab via
 * chrome.scripting.executeScript, aggregates captured tracks, and broadcasts
 * setting/track changes to all frames with chrome.tabs.sendMessage.
 */
import { ext } from "../ext";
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
  trackList: byId<HTMLUListElement>("track-list"),
  enabled: byId<HTMLInputElement>("enabled"),
  hideNative: byId<HTMLInputElement>("hide-native"),
  pauseOnHover: byId<HTMLInputElement>("pause-on-hover"),
  primaryOffsetValue: byId<HTMLOutputElement>("primary-offset-value"),
  secondaryOffsetValue: byId<HTMLOutputElement>("secondary-offset-value"),
  primaryOffset: byId<HTMLInputElement>("primary-offset"),
  secondaryOffset: byId<HTMLInputElement>("secondary-offset"),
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

// chrome.storage.local is 10 MB by default when unlimitedStorage is not
// requested. Keep enough headroom for settings and the active file while
// pruning older uploads automatically.
const MAX_LOCAL_FILE_BYTES = 3 * 1024 * 1024;
const MAX_STORED_LOCAL_TRACKS = 4;
const MAX_STORED_LOCAL_BYTES = 7 * 1024 * 1024;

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

async function storageGet(keys: string[]): Promise<Record<string, unknown>> {
  return (await ext.storage.local.get(keys)) as Record<string, unknown>;
}

async function loadSettings(): Promise<Settings> {
  const items = await storageGet([SETTINGS_KEY]);
  return sanitiseSettings((items[SETTINGS_KEY] as Partial<Settings> | undefined) ?? {});
}

async function persistSettings(settings: Settings): Promise<void> {
  await ext.storage.local.set({ [SETTINGS_KEY]: settings });
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await ext.tabs.query({ active: true, currentWindow: true });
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
    ext.scripting.executeScript({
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
    await ext.tabs.sendMessage(activeTabId, action);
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
  els.pauseOnHover.checked = settings.pauseOnHover;
  els.fontSize.value = String(settings.fontSizePx);
  els.fontSizeValue.textContent = `${settings.fontSizePx}px`;
  els.textColor.value = settings.textColor;
  els.bgOpacity.value = String(settings.backgroundOpacity);
  els.bgOpacityValue.textContent = `${Math.round(settings.backgroundOpacity * 100)}%`;
  els.bottomOffset.value = String(settings.bottomOffsetPx);
  els.bottomOffsetValue.textContent = `${settings.bottomOffsetPx}px`;
  els.primaryOffset.value = String(settings.primaryOffset);
  els.secondaryOffset.value = String(settings.secondaryOffset);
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

function sourceLabel(source: TrackMeta["source"]): string {
  if (source === "local") return "local file";
  if (source === "track") return "<track> element";
  return "network";
}

function renderTrackList(): void {
  const entries = [...aggregated.values()].sort((a, b) => {
    const left = `${a.meta.lang} ${a.meta.label}`.toLowerCase();
    const right = `${b.meta.lang} ${b.meta.label}`.toLowerCase();
    return left.localeCompare(right);
  });

  els.trackList.replaceChildren();
  if (entries.length === 0) {
    const empty = document.createElement("li");
    empty.className = "track-empty";
    empty.textContent = "No tracks detected yet. Start the video and turn on the site's captions.";
    els.trackList.append(empty);
    return;
  }

  for (const entry of entries) {
    const meta = entry.meta;
    const item = document.createElement("li");
    item.className = "track-item";

    const title = document.createElement("strong");
    title.className = "track-title";
    const language = prettyLanguage(meta.lang);
    title.textContent = language ? `${language} — ${meta.label}` : meta.label;

    const detail = document.createElement("span");
    detail.className = "track-meta";
    const frameCount = entry.frameIds.length;
    detail.textContent = [
      `${meta.cueCount} cues`,
      sourceLabel(meta.source),
      frameCount > 1 ? `${frameCount} frames` : "1 frame",
    ].join(" · ");

    item.append(title, detail);
    els.trackList.append(item);
  }
}

function renderTracks(): void {
  els.trackCount.textContent = String(aggregated.size);
  renderTrackSelect(els.primarySelect, currentSettings.primaryTrackId);
  renderTrackSelect(els.secondarySelect, currentSettings.secondaryTrackId);
  renderTrackList();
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
  if (file.size > MAX_LOCAL_FILE_BYTES) {
    setStatus(
      `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB. Local uploads are limited to 3 MB.`,
      "error",
    );
    return;
  }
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

  // Keep the newest uploads and stay comfortably below the 10 MB quota.
  // JSON size is measured in UTF-8 bytes, not JavaScript string length.
  const encodedSize = (): number =>
    new TextEncoder().encode(JSON.stringify(next)).length;
  while (next.length > MAX_STORED_LOCAL_TRACKS) next.shift();
  while (next.length > 1 && encodedSize() > MAX_STORED_LOCAL_BYTES) {
    next.shift();
  }

  try {
    await ext.storage.local.set({ [LOCAL_TRACKS_KEY]: next });
  } catch {
    setStatus(
      "The subtitle was parsed, but browser storage is full. Remove a local track and try again.",
      "error",
    );
    return;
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
els.pauseOnHover.addEventListener("change", () => {
  void commitSettings({ pauseOnHover: els.pauseOnHover.checked });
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
els.primaryOffset.addEventListener("input", () => {
  schedulePatch({ primaryOffset: Number(els.primaryOffset.value) });
});
els.secondaryOffset.addEventListener("input", () => {
  schedulePatch({ secondaryOffset: Number(els.secondaryOffset.value) });
});
els.primaryOffset.addEventListener("change", () => void flushPatch());
els.secondaryOffset.addEventListener("change", () => void flushPatch());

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

ext.runtime.onMessage.addListener((message: unknown) => {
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
