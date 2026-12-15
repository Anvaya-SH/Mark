import type { ResolvedTheme, WallpaperMode } from './types.ts';

/** Every wallpaper mode the host UI can select (SettingsView options). */
export const WALLPAPER_MODES: readonly WallpaperMode[] = ['mountain', 'twilight', 'sky', 'sky-night'];

export function isWallpaperMode(mode: unknown): mode is WallpaperMode {
  return typeof mode === 'string' && (WALLPAPER_MODES as readonly string[]).includes(mode);
}

export function normalizeWallpaperMode(mode: unknown, theme: unknown): WallpaperMode {
  if (isWallpaperMode(mode)) return mode;
  // Legacy 'ambient' (and a missing mode) follow the saved appearance;
  // anything else unknown falls back to twilight, never a broken frame.
  if (mode === 'ambient' || mode === null || mode === undefined) {
    return theme === 'light' ? 'mountain' : 'twilight';
  }
  return 'twilight';
}

export function fixedWallpaperTheme(mode: unknown): ResolvedTheme | undefined {
  if (mode === 'mountain') return 'light';
  if (mode === 'sky-night') return 'dark';
}

/* ------------------------------------------------------------------ */
/* Wire protocol between the host (SkyCanvas) and public/wallpaper/    */
/* sky.html. Host-to-frame messages carry a target field, frame-to-   */
/* host messages carry a source field; both values are 'mark-sky'.    */
/* The frame only accepts commands from its direct parent on the same */
/* origin, and the host only accepts telemetry from its own iframe.   */
/* ------------------------------------------------------------------ */

export const WALLPAPER_HOST_TARGET = 'mark-sky';
export const WALLPAPER_FRAME_SOURCE = 'mark-sky';

export type WallpaperHostCommand =
  | { cmd: 'ping' }
  | { cmd: 'refreshWeather' }
  | { cmd: 'setPaused'; value: boolean }
  | { cmd: 'setFps'; value: number }
  | { cmd: 'setScale'; value: number }
  | { cmd: 'setLive'; value: boolean }
  | { cmd: 'setHour'; value: number; fade?: boolean }
  | { cmd: 'setSim'; value: number | null }
  | { cmd: 'setCloud'; value: number }
  | { cmd: 'setCoords'; lat: number; lon: number }
  | { cmd: 'applyScene'; index: number };

export type WallpaperHostMessage = {
  target: typeof WALLPAPER_HOST_TARGET;
  appearanceChange?: boolean;
} & WallpaperHostCommand;

/** Host-side telemetry derived from a frame status message (SkyCanvas). */
export interface WallpaperSkyTelemetry {
  lum: number;
  day: boolean;
  place: string;
  cond: string;
  tempF: number;
  cloud: number;
  hour: number;
  timeText: string;
}

export interface WallpaperConfigMessage {
  source: typeof WALLPAPER_FRAME_SOURCE;
  type: 'config';
  sims: Array<{ label: string; code: number }>;
  scenes: string[];
  presets: string[];
}

export interface WallpaperStatusMessage extends WallpaperSkyTelemetry {
  source: typeof WALLPAPER_FRAME_SOURCE;
  type: 'status';
  mph?: number;
  dir?: string;
  aqi?: number;
  live?: boolean;
  sim?: number;
  simActive?: boolean;
  online?: boolean;
  windKmh?: number;
  windAuto?: boolean;
  aqiVal?: number;
  aqiAuto?: boolean;
  aodVal?: number;
  aodAuto?: boolean;
  cloudAuto?: boolean;
  dateSim?: string;
  flow?: number;
  scene?: string;
  dot?: number[];
  glow?: number;
  turb?: number;
  seed?: number;
  sunAlt?: number;
  polar?: number;
  aureole?: number;
  whiten?: number;
  purple?: number;
  crep?: number;
  dust?: number;
  lit?: number;
  tintHi?: number[];
  floorZ?: number[];
  floorH?: number[];
  dogs?: number[];
  corona?: number[];
  redF?: number;
  glowCol?: number[];
  det?: number;
}

export type WallpaperFrameMessage =
  | WallpaperConfigMessage
  | WallpaperStatusMessage
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'png'; name: string; data: string }
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'pngfail' }
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'tap' | 'dbltap' | 'poke' }
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'toast'; msg: string }
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'results'; token: unknown; list: unknown[] }
  | { source: typeof WALLPAPER_FRAME_SOURCE; type: 'jserror'; msg: string };
