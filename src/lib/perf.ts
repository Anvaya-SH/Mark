/**
 * Mark performance governor.
 *
 * The UI's cost is dominated by two things: the full-screen WebGL sky (a
 * fragment shader repainting every frame) and `backdrop-filter` glass, which
 * re-resolves whenever the sky behind it changes. On modest hardware that both
 * burns GPU/CPU and stutters. This module detects a device tier once, then
 * drives sky rate/scale, glass blur, grain blending and motion from it, so the
 * app stays smooth instead of fighting the machine.
 *
 * The default preference (no stored choice) is 'high' — full fidelity.
 * 'auto' remains an opt-in capability detection, still available in Settings.
 *
 * Tiers:
 *  - high:     strong desktop GPU; full fidelity (30fps sky, 1.75 DPR, full blur, grain blend).
 *  - balanced: mid hardware; lighter blur, lower sky DPR, cheap grain.
 *  - low:      weak/CPU-bound or reduced-motion; 20fps sky at 1.0 DPR, glass
 *              becomes solid (no backdrop-filter), reduced motion.
 */
import { useSyncExternalStore } from 'react';

export type PerfTier = 'high' | 'balanced' | 'low';
export type PerfTierPreference = PerfTier | 'auto';

export interface PerfProfile {
  tier: PerfTier;
  preference: PerfTierPreference;
  /** Sky shader frames per second cap. */
  skyFps: number;
  /** Sky backing-store device-pixel-ratio cap. */
  skyDpr: number;
  /** Blend the film-grain overlay (expensive full-screen blend) or not. */
  grainBlend: boolean;
  /** When true, glass surfaces drop backdrop-filter and use a solid tint. */
  reduceTransparency: boolean;
  /** When true, framer-motion and CSS motion are reduced. */
  reduceMotion: boolean;
}

const STORAGE_KEY = 'mark.perf.tier';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

/** Default preference when the user has not picked a tier: High fidelity. */
export const DEFAULT_PERF_PREFERENCE: PerfTierPreference = 'high';

const TIER_PROFILES: Record<PerfTier, Omit<PerfProfile, 'tier' | 'preference'>> = {
  high: { skyFps: 30, skyDpr: 1.75, grainBlend: true, reduceTransparency: false, reduceMotion: false },
  balanced: { skyFps: 30, skyDpr: 1.25, grainBlend: false, reduceTransparency: false, reduceMotion: false },
  low: { skyFps: 20, skyDpr: 1.0, grainBlend: false, reduceTransparency: true, reduceMotion: true },
};

let current: PerfProfile | null = null;
let activePreference: PerfTierPreference | null = null;
const listeners = new Set<(p: PerfProfile) => void>();

function readPreference(): PerfTierPreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'high' || raw === 'balanced' || raw === 'low' || raw === 'auto') return raw;
  } catch {
    // private mode / no storage
  }
  return DEFAULT_PERF_PREFERENCE;
}

/** The in-memory preference is authoritative; storage is only for reloads. */
function getPreference(): PerfTierPreference {
  if (!activePreference) activePreference = readPreference();
  return activePreference;
}

export interface PerfProbeInput {
  cores?: number;
  memoryGB?: number;
  mobile?: boolean;
  saveData?: boolean;
  reducedMotion?: boolean;
  /** Battery charge fraction 0–1, when known (Battery API is async, so the
      synchronous probe in detectTier leaves this unset; SkyCanvas applies
      the live low-battery cap at the point it sends fps/DPR to the sky). */
  batteryLevel?: number | null;
  batteryCharging?: boolean | null;
}

/** Discharging at or below this fraction (20%) probes as the low tier. */
export const LOW_BATTERY_LEVEL = 0.2;

/**
 * Pure tier decision — conservative, biased toward a smooth app, not max
 * fidelity. Missing/non-finite probe values fall back to the historical
 * defaults (4 cores → low, 8GB → balanced ceiling); a known 0/negative
 * probe value is a real (bad) reading, not missing data, and probes low.
 */
export function decideTier(input: PerfProbeInput = {}): PerfTier {
  const cores = Number.isFinite(input.cores) ? (input.cores as number) : 4;
  const mem = Number.isFinite(input.memoryGB) ? (input.memoryGB as number) : 8;
  const lowBattery =
    input.batteryLevel != null &&
    Number.isFinite(input.batteryLevel) &&
    input.batteryCharging === false &&
    input.batteryLevel <= LOW_BATTERY_LEVEL;
  if (input.saveData || input.reducedMotion || input.mobile || cores <= 4 || mem <= 4 || lowBattery) return 'low';
  if (cores <= 8 || mem <= 8) return 'balanced';
  return 'high';
}

/** Conservative capability probe — biased toward a smooth app, not max fidelity. */
export function detectTier(): PerfTier {
  try {
    const nav = navigator as Navigator & { deviceMemory?: number; connection?: { saveData?: boolean } };
    const ua = nav.userAgent || '';
    return decideTier({
      cores: nav.hardwareConcurrency,
      memoryGB: nav.deviceMemory,
      saveData: nav.connection?.saveData === true,
      mobile: /Android|iPhone|iPad|iPod|Mobile|Tablet/i.test(ua),
      reducedMotion: window.matchMedia(REDUCED_MOTION_QUERY).matches,
    });
  } catch {
    return 'balanced';
  }
}

export function computePerfProfile(): PerfProfile {
  const preference = getPreference();
  const tier = preference === 'auto' ? detectTier() : preference;
  return { tier, preference, ...TIER_PROFILES[tier] };
}

export function getPerf(): PerfProfile {
  if (!current) current = computePerfProfile();
  return current;
}

export function subscribePerf(cb: (p: PerfProfile) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Apply the tier to the document root so CSS can switch on it. */
export function applyPerf(profile: PerfProfile = getPerf()): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.perf = profile.tier;
  root.classList.toggle('perf-low', profile.tier === 'low');
  root.classList.toggle('perf-balanced', profile.tier === 'balanced');
  root.classList.toggle('perf-high', profile.tier === 'high');
  root.classList.toggle('perf-reduce-motion', profile.reduceMotion);
}

let systemMotionWatchInstalled = false;

/**
 * Live OS reduced-motion for the 'auto' preference: detectTier reads the
 * media query at probe time only, so mid-session flips must re-probe here
 * or the tier (sky fps/DPR, glass, grain) stays stale. Explicit tiers are
 * deliberately untouched — useReducedMotionPreference() ORs the live OS
 * state on top of them. Registration is idempotent and legacy
 * addListener-based MediaQueryLists are supported.
 */
function ensureSystemMotionWatch(): void {
  if (systemMotionWatchInstalled || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
  try {
    const query = window.matchMedia(REDUCED_MOTION_QUERY);
    const onChange = () => {
      if (getPreference() !== 'auto') return;
      const next = computePerfProfile();
      if (current && current.tier === next.tier) return;
      current = next;
      applyPerf(current);
      for (const cb of listeners) cb(current);
    };
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      systemMotionWatchInstalled = true;
    } else if (typeof query.addListener === 'function') {
      query.addListener(onChange);
      systemMotionWatchInstalled = true;
    }
  } catch {
    // no usable matchMedia (tests/SSR): live re-probe unavailable
  }
}

export function setPerfTier(preference: PerfTierPreference): PerfProfile {
  ensureSystemMotionWatch();
  activePreference = preference;
  try {
    // Store 'auto' explicitly: removing the key would fall back to the
    // default 'high' on reload and silently lose the auto choice.
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {
    // ignore storage failures (private mode / tests)
  }
  current = computePerfProfile();
  applyPerf(current);
  for (const cb of listeners) cb(current);
  return current;
}

/** Call once, before first paint, to avoid a flash of high-fidelity chrome. */
export function initPerf(): PerfProfile {
  ensureSystemMotionWatch();
  const profile = computePerfProfile();
  current = profile;
  applyPerf(profile);
  return profile;
}

/** React binding: re-renders when the tier changes. */
export function usePerf(): PerfProfile {
  return useSyncExternalStore(
    (cb) => subscribePerf(() => cb()),
    getPerf,
    getPerf
  );
}

function subscribeSystemMotion(listener: () => void): () => void {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  if (typeof query.addEventListener === 'function') {
    query.addEventListener('change', listener);
    return () => query.removeEventListener('change', listener);
  }
  query.addListener(listener);
  return () => query.removeListener(listener);
}

/** Includes OS changes while a view is already open. */
export function useReducedMotionPreference(): boolean {
  const { reduceMotion } = usePerf();
  const systemReduced = useSyncExternalStore(
    subscribeSystemMotion,
    () => window.matchMedia(REDUCED_MOTION_QUERY).matches,
    () => false,
  );
  return reduceMotion || systemReduced;
}
