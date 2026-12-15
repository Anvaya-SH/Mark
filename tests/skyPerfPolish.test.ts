import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computePerfProfile,
  decideTier,
  detectTier,
  getPerf,
  LOW_BATTERY_LEVEL,
  setPerfTier,
} from '../src/lib/perf';
import { bubbleTransition, DUR, EASE_SCENE, sceneTransition } from '../src/lib/motion';
import { runWithSweep } from '../src/lib/sweep';

// A11: tier-probe decision logic + sky postMessage protocol + pause/battery
// handling. Measured targets (AGENTS.md / src/lib/perf.ts):
//  high     30fps sky, 1.75 DPR, grain blend, backdrop-filter kept
//  balanced 30fps sky, 1.25 DPR, no grain blend
//  low      20fps sky, 1.0 DPR, no grain blend, solid glass (no backdrop-filter),
//           reduced motion
//  low battery (discharging, <=20%) probes as low; SkyCanvas caps at 20fps/1.0 DPR.

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

afterEach(() => {
  vi.unstubAllGlobals();
  setPerfTier('high');
});

describe('decideTier (pure tier probe)', () => {
  it('probes high only above 8 cores AND above 8GB', () => {
    expect(decideTier({ cores: 16, memoryGB: 16 })).toBe('high');
    expect(decideTier({ cores: 9, memoryGB: 9 })).toBe('high');
  });

  it('probes balanced at 8 cores or 8GB', () => {
    expect(decideTier({ cores: 8, memoryGB: 16 })).toBe('balanced');
    expect(decideTier({ cores: 16, memoryGB: 8 })).toBe('balanced');
    expect(decideTier({ cores: 6, memoryGB: 16 })).toBe('balanced');
  });

  it('probes low at <=4 cores or <=4GB', () => {
    expect(decideTier({ cores: 4, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 2, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 16, memoryGB: 4 })).toBe('low');
    expect(decideTier({ cores: 16, memoryGB: 2 })).toBe('low');
  });

  it('probes low for mobile, save-data and reduced-motion regardless of hardware', () => {
    const strong = { cores: 16, memoryGB: 16 };
    expect(decideTier({ ...strong, mobile: true })).toBe('low');
    expect(decideTier({ ...strong, saveData: true })).toBe('low');
    expect(decideTier({ ...strong, reducedMotion: true })).toBe('low');
  });

  it('falls back to 4 cores / 8GB for missing or non-finite probe values', () => {
    expect(decideTier()).toBe('low');
    expect(decideTier({})).toBe('low');
    expect(decideTier({ cores: Number.NaN, memoryGB: Number.NaN })).toBe('low');
    expect(decideTier({ cores: 16 })).toBe('balanced');
    expect(decideTier({ memoryGB: 16 })).toBe('low');
  });

  it('probes low only when discharging at or below 20% battery', () => {
    expect(LOW_BATTERY_LEVEL).toBe(0.2);
    const strong = { cores: 16, memoryGB: 16 };
    expect(decideTier({ ...strong, batteryLevel: 0.2, batteryCharging: false })).toBe('low');
    expect(decideTier({ ...strong, batteryLevel: 0.05, batteryCharging: false })).toBe('low');
    expect(decideTier({ ...strong, batteryLevel: 0.21, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: 0.1, batteryCharging: true })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: 0.1, batteryCharging: null })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: null, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: Number.NaN, batteryCharging: false })).toBe('high');
  });
});

describe('detectTier (live probe wiring)', () => {
  const navStub = (over: Record<string, unknown>) => ({
    hardwareConcurrency: 16,
    deviceMemory: 16,
    userAgent: 'Mozilla/5.0 Desktop',
    connection: { saveData: false },
    ...over,
  });

  it('reads navigator + matchMedia through decideTier', () => {
    vi.stubGlobal('navigator', navStub({}));
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    expect(detectTier()).toBe('high');

    vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
    expect(detectTier()).toBe('low');

    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    vi.stubGlobal('navigator', navStub({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }));
    expect(detectTier()).toBe('low');

    vi.stubGlobal('navigator', navStub({ hardwareConcurrency: 8 }));
    expect(detectTier()).toBe('balanced');
  });
});

describe('tier profiles (measured low/balanced/high values)', () => {
  it('low is 20fps / 1.0 DPR, no grain blend, solid glass, reduced motion', () => {
    setPerfTier('low');
    const p = getPerf();
    expect(p.tier).toBe('low');
    expect(p.skyFps).toBe(20);
    expect(p.skyDpr).toBe(1.0);
    expect(p.grainBlend).toBe(false);
    expect(p.reduceTransparency).toBe(true);
    expect(p.reduceMotion).toBe(true);
    expect(computePerfProfile().skyFps).toBe(20);
  });

  it('balanced is 30fps / 1.25 DPR, no grain blend, glass kept', () => {
    setPerfTier('balanced');
    const p = getPerf();
    expect(p.tier).toBe('balanced');
    expect(p.skyFps).toBe(30);
    expect(p.skyDpr).toBe(1.25);
    expect(p.grainBlend).toBe(false);
    expect(p.reduceTransparency).toBe(false);
    expect(p.reduceMotion).toBe(false);
  });

  it('high is 30fps / 1.75 DPR, grain blend, glass kept', () => {
    setPerfTier('high');
    const p = getPerf();
    expect(p.tier).toBe('high');
    expect(p.skyFps).toBe(30);
    expect(p.skyDpr).toBe(1.75);
    expect(p.grainBlend).toBe(true);
    expect(p.reduceTransparency).toBe(false);
    expect(p.reduceMotion).toBe(false);
  });

  it('persists an explicit auto choice instead of dropping back to the high default', () => {
    const src = read('src/lib/perf.ts');
    expect(src).toContain("raw === 'auto'");
    expect(src).toContain('localStorage.setItem(STORAGE_KEY, preference)');
    expect(src).not.toContain('removeItem(STORAGE_KEY)');
  });
});

describe('scene clock (one 200ms ease)', () => {
  it('sceneTransition is exactly DUR.scene=0.2 on EASE_SCENE', () => {
    expect(DUR.scene).toBe(0.2);
    expect(EASE_SCENE).toEqual([0.25, 0.1, 0.35, 0.9]);
    expect(sceneTransition()).toEqual({ duration: 0.2, ease: EASE_SCENE });
  });

  it('bubbles ride the scene ease at 400ms user / 500ms agent', () => {
    expect(bubbleTransition(true)).toEqual({ duration: 0.4, ease: EASE_SCENE });
    expect(bubbleTransition(false)).toEqual({ duration: 0.5, ease: EASE_SCENE });
  });

  it('runWithSweep applies the view change immediately and synchronously', () => {
    let calls = 0;
    runWithSweep(() => {
      calls += 1;
    }, { from: 'left', x: 10, y: 20 });
    expect(calls).toBe(1);
  });
});

describe('SkyCanvas parent protocol + pause/battery', () => {
  const src = () => read('src/components/SkyCanvas.tsx');

  it('only accepts messages from its own iframe on its own origin', () => {
    const s = src();
    expect(s).toContain("ev.source !== iframeRef.current?.contentWindow");
    expect(s).toContain('ev.origin !== window.location.origin');
    expect(s).toContain("postMessage({ target: 'mark-sky', ...msg }, window.location.origin)");
  });

  it('sanitizes telemetry numbers instead of propagating NaN', () => {
    const s = src();
    expect(s).toContain('clampNum(finiteOr(d.lum, 0.25), 0, 1)');
    expect(s).toContain('clampNum(finiteOr(d.cloud, 25), 0, 100)');
    expect(s).toContain('((finiteOr(d.hour, 7) % 24) + 24) % 24');
    expect(s).not.toContain('lum: Number(d.lum');
  });

  it('pauses on hidden, blur and pagehide; resumes via pageshow/focus sync', () => {
    const s = src();
    expect(s).toContain("window.addEventListener('pagehide', onPageHide)");
    expect(s).toContain("window.addEventListener('pageshow', syncVisibility)");
    expect(s).toContain("document.addEventListener('visibilitychange', syncVisibility)");
    expect(s).toContain("window.addEventListener('blur', onBlur)");
    expect(s).toContain("window.removeEventListener('pagehide', onPageHide)");
  });

  it('caps sky fps/DPR at the low tier while discharging on low battery', () => {
    const s = src();
    expect(s).toContain('getBattery');
    expect(s).toContain('LOW_BATTERY_LEVEL');
    expect(s).toContain("addEventListener('levelchange', update)");
    expect(s).toContain("addEventListener('chargingchange', update)");
    expect(s).toContain('Math.min(skyFps, 20)');
    expect(s).toContain('Math.min(skyDpr, 1)');
  });

  it('re-handshakes on iframe load and follows live OS reduced-motion', () => {
    const s = src();
    expect(s).toContain("onLoad={() => send({ cmd: 'ping' })}");
    expect(s).toContain('useReducedMotionPreference()');
  });

  it('does not send non-finite coordinates to the sky', () => {
    expect(src()).toContain('Number.isFinite(lat) && Number.isFinite(lon)');
  });
});

describe('sky.html child protocol + pause reasons', () => {
  const html = () => read('public/wallpaper/sky.html');

  it('posts to the same-origin parent with a targeted origin, not "*"', () => {
    const h = html();
    expect(h).toContain('const parentOrigin');
    expect(h).toContain('}, parentOrigin);');
    expect(h).not.toContain('window.parent.postMessage({ source: "mark-sky", ...m }, "*")');
  });

  it('only accepts commands from the direct parent on this origin', () => {
    const h = html();
    expect(h).toContain('if (ev.source !== window.parent) return;');
    expect(h).toContain('ev.origin !== location.origin');
  });

  it('answers a ping with a status tick so a missed boot handshake recovers', () => {
    expect(html()).toContain('else if (d.cmd === "ping") tick();');
  });

  it('keeps host pause and document-hidden pause as separate reasons', () => {
    const h = html();
    expect(h).toContain('let hostPaused = false;');
    expect(h).toContain('let documentHiddenPause = false;');
    expect(h).toContain('const paused = hostPaused || documentHiddenPause;');
    expect(h).toContain('setDocumentHiddenPause(document.hidden)');
    expect(h).not.toContain('else { setSkyPaused(false); fetchWeather(); }');
  });

  it('does not run the 1s status tick or weather fetch while hidden/paused', () => {
    const h = html();
    expect(h).toContain('setInterval(() => { if (!document.hidden && !skyPaused) tick(); }, 1000);');
    expect(h).toContain('setInterval(() => { if (!document.hidden && !skyPaused) fetchWeather(); }, 10 * 60 * 1000);');
  });

  it('rejects non-finite/out-of-range command values instead of poisoning state', () => {
    const h = html();
    expect(h).toContain('Math.min(v, 60)'); // setFps ceiling
    expect(h).toContain('if (!Number.isFinite(hour)) return;'); // setHour
    expect(h).toContain('if (!Number.isFinite(n)) return;'); // setCloud / setTimeFlow family
    expect(h).toContain('Math.abs(la) > 90 || Math.abs(lo) > 180'); // setCoords
    expect(h).toContain('if (code !== null && !Number.isFinite(Number(code))) return;'); // setSim
  });

  it('follows live reduced-motion changes instead of only the boot snapshot', () => {
    const h = html();
    expect(h).toContain("motionQuery.addEventListener('change'");
    expect(h).toContain('state.speed = e.matches ? 0.08 : 2.5;');
  });
});
