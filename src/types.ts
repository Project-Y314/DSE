/**
 * Shared types and constants used by the content script and the popup.
 * Cue itself lives in parsers/subtitleParser.ts as required.
 */
import type { Cue } from "./parsers/subtitleParser";

export type TrackSource = "network" | "track" | "local";

export interface TrackMeta {
  /** Stable identifier built from URL + cue count. */
  id: string;
  url: string;
  label: string;
  lang: string;
  cueCount: number;
  source: TrackSource;
}

export interface StoredTrack extends TrackMeta {
  cues: Cue[];
}

export interface Settings {
  enabled: boolean;
  hideNative: boolean;
  /** Pause playback while the pointer rests on a subtitle line. */
  pauseOnHover: boolean;
  fontSizePx: number;
  textColor: string;
  backgroundOpacity: number;
  bottomOffsetPx: number;
  primaryOffset: number;
  secondaryOffset: number;
  primaryTrackId: string | null;
  secondaryTrackId: string | null;
}

export const SETTINGS_KEY = "dualsub.settings";
export const LOCAL_TRACKS_KEY = "dualsub.localTracks";
export const TRACKS_UPDATED_MESSAGE = "DUALSUB_TRACKS_UPDATED";
export const CONTENT_READY_MESSAGE = "DUALSUB_CONTENT_READY";
export const TRACK_CAPTURED_MESSAGE = "DUALSUB_TRACK_CAPTURED";

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  hideNative: true,
  pauseOnHover: true,
  fontSizePx: 20,
  textColor: "#ffffff",
  backgroundOpacity: 0.55,
  bottomOffsetPx: 48,
  primaryOffset: 0,
  secondaryOffset: 0,
  primaryTrackId: null,
  secondaryTrackId: null,
};

/** Small, stable FNV-1a hash used to build track identifiers. */
export function hashString(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Stable identifier derived from the cue content itself.
 *
 * Using content rather than the URL means the same subtitle file discovered via
 * fetch, XHR, a <track> element, or a different frame origin collapses into one
 * entry instead of appearing as duplicates in the popup.
 */
export function makeTrackIdFromCues(cues: readonly Cue[]): string {
  const fingerprint = cues
    .map((cue) => `${cue.start.toFixed(3)}\u0001${cue.end.toFixed(3)}\u0001${cue.text}`)
    .join("\u0002");
  return `net-${hashString(fingerprint)}`;
}

export function makeLocalTrackId(fileName: string, cueCount: number, rawText: string): string {
  return `local-${hashString(`${fileName}|${cueCount}|${rawText}`)}`;
}

export const SETTINGS_LIMITS = {
  fontSizePx: { min: 12, max: 48, step: 1 },
  backgroundOpacity: { min: 0, max: 1, step: 0.05 },
  bottomOffsetPx: { min: 0, max: 320, step: 2 },
  offset: { min: -5, max: 5, step: 0.1 },
} as const;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundToStep(value: number, step: number): number {
  return Math.round(value / step) * step;
}

export function sanitiseSettings(input: Partial<Settings>): Settings {
  const merged = { ...DEFAULT_SETTINGS, ...input };
  return {
    enabled: Boolean(merged.enabled),
    hideNative: Boolean(merged.hideNative),
    pauseOnHover: Boolean(merged.pauseOnHover),
    fontSizePx: clamp(
      roundToStep(Number(merged.fontSizePx), SETTINGS_LIMITS.fontSizePx.step),
      SETTINGS_LIMITS.fontSizePx.min,
      SETTINGS_LIMITS.fontSizePx.max,
    ),
    textColor: /^#[0-9a-f]{6}$/i.test(merged.textColor) ? merged.textColor : DEFAULT_SETTINGS.textColor,
    backgroundOpacity: clamp(
      roundToStep(Number(merged.backgroundOpacity), SETTINGS_LIMITS.backgroundOpacity.step),
      SETTINGS_LIMITS.backgroundOpacity.min,
      SETTINGS_LIMITS.backgroundOpacity.max,
    ),
    bottomOffsetPx: clamp(
      roundToStep(Number(merged.bottomOffsetPx), SETTINGS_LIMITS.bottomOffsetPx.step),
      SETTINGS_LIMITS.bottomOffsetPx.min,
      SETTINGS_LIMITS.bottomOffsetPx.max,
    ),
    primaryOffset: clamp(
      roundToStep(Number(merged.primaryOffset), SETTINGS_LIMITS.offset.step),
      SETTINGS_LIMITS.offset.min,
      SETTINGS_LIMITS.offset.max,
    ),
    secondaryOffset: clamp(
      roundToStep(Number(merged.secondaryOffset), SETTINGS_LIMITS.offset.step),
      SETTINGS_LIMITS.offset.min,
      SETTINGS_LIMITS.offset.max,
    ),
    primaryTrackId: typeof merged.primaryTrackId === "string" ? merged.primaryTrackId : null,
    secondaryTrackId: typeof merged.secondaryTrackId === "string" ? merged.secondaryTrackId : null,
  };
}

/** Snapshot returned by the content script to the popup via chrome.scripting. */
export interface FrameSnapshot {
  tracks: TrackMeta[];
  settings: Settings;
  videoFound: boolean;
  frameUrl: string;
}

/** Message shape sent from inject.ts (MAIN world) to content.ts. */
export interface CapturedTrackMessage {
  type: typeof TRACK_CAPTURED_MESSAGE;
  url: string;
  contentType: string;
  rawText: string;
  langGuess: string;
  label?: string;
  source?: TrackSource;
}

/** Payload broadcast from the popup to every frame in the active tab. */
export type TabMessage =
  | { type: "DUALSUB_UPDATE_SETTINGS"; settings: Partial<Settings> }
  | { type: "DUALSUB_SET_ACTIVE"; primaryTrackId: string | null; secondaryTrackId: string | null }
  | { type: "DUALSUB_ADD_LOCAL_TRACK"; track: StoredTrack }
  | { type: "DUALSUB_GET_SNAPSHOT" }
  // Spec-compatible aliases also accepted by content.ts.
  | { type: "GET_TRACKS" }
  | { type: "SET_ACTIVE_TRACKS"; primaryTrackId?: string | null; secondaryTrackId?: string | null }
  | { type: "UPDATE_SETTINGS"; settings: Partial<Settings> };
