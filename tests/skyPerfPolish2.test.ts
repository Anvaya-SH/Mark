import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decideTier,
  getPerf,
  initPerf,
  LOW_BATTERY_LEVEL,
  setPerfTier,
} from '../src/lib/perf';
import { resolveSkyPaused, sanitizeSkyTelemetry } from '../src/components/SkyCanvas';
import { bubbleTransition, DUR, EASE_SCENE, sceneTransition } from '../src/lib/motion';
import { runWithSweep } from '../src/lib/sweep';

// B13 round 2: pure decideTier correctness (incl. known-zero probes and the
// <=20% discharging-battery low cap), persisted 'auto' resolution, telemetry
// finite/clamped values, pagehide+ping handshake recovery, sky.html
// origin+source validation (never '*'), SkyCanvas NaN command guards, live
// reduced-motion re-probe, and split pause reasons (hidden/blurred/pageHidden
// in the parent; host/document-hidden in sky.html).
// Measured invariants: scene clock 200ms single ease; mode/theme crossfade
// .8s cubic-bezier(0.45,0,0.55,1) (tokens.css); tiers high/balanced/low with
// low = 20fps sky, 1.0 DPR, no backdrop-filter, reduced motion.

function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

afterEach(() => {
  vi.unstubAllGlobals();
  setPerfTier('high');
});

describe('decideTier round-2 table (battery/GPU/memory/reduced-motion)', () => {
  const strong = { cores: 16, memoryGB: 16 };

  it('battery: discharging at exactly 20% caps even strong hardware to low', () => {
    expect(LOW_BATTERY_LEVEL).toBe(0.2);
    expect(decideTier({ ...strong, batteryLevel: 0.2, batteryCharging: false })).toBe('low');
    expect(decideTier({ ...strong, batteryLevel: 0.19, batteryCharging: false })).toBe('low');
    expect(decideTier({ ...strong, batteryLevel: 0, batteryCharging: false })).toBe('low');
  });

  it('battery: above 20%, charging, unknown-charging, or unknown-level never cap', () => {
    expect(decideTier({ ...strong, batteryLevel: 0.2001, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: 0.21, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: 0.1, batteryCharging: true })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: 0.1, batteryCharging: null })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: null, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: Number.NaN, batteryCharging: false })).toBe('high');
    expect(decideTier({ ...strong, batteryLevel: Number.POSITIVE_INFINITY, batteryCharging: false })).toBe('high');
  });

  it('battery: low-battery cap overrides balanced hardware, lifts above 20%', () => {
    expect(decideTier({ cores: 8, memoryGB: 8, batteryLevel: 0.15, batteryCharging: false })).toBe('low');
    expect(decideTier({ cores: 8, memoryGB: 8, batteryLevel: 0.21, batteryCharging: false })).toBe('balanced');
  });

  it('known zero/negative probes are real bad readings, not missing data', () => {
    expect(decideTier({ cores: 16, memoryGB: 0 })).toBe('low');
    expect(decideTier({ cores: 0, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: -2, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 16, memoryGB: -1 })).toBe('low');
  });

  it('missing/non-finite probes still fall back to 4 cores / 8GB', () => {
    expect(decideTier({})).toBe('low');
    expect(decideTier({ cores: 16 })).toBe('balanced');
    expect(decideTier({ memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: Number.NaN, memoryGB: Number.NaN })).toBe('low');
    expect(decideTier({ cores: Number.POSITIVE_INFINITY, memoryGB: 16 })).toBe('low');
    expect(decideTier({ cores: 16, memoryGB: Number.NaN })).toBe('balanced');
  });

  it('hardware boundaries: >8 cores AND >8GB high, <=8 either balanced, <=4 either low', () => {
    expect(decideTier({ cores: 9, memoryGB: 9 })).toBe('high');
    expect(decideTier({ cores: 8, memoryGB: 9 })).toBe('balanced');
    expect(decideTier({ cores: 9, memoryGB: 8 })).toBe('balanced');
    expect(decideTier({ cores: 5, memoryGB: 5 })).toBe('balanced');
    expect(decideTier({ cores: 4, memoryGB: 32 })).toBe('low');
    expect(decideTier({ cores: 32, memoryGB: 4 })).toBe('low');
    expect(decideTier({ cores: 5, memoryGB: 32 })).toBe('balanced');
    expect(decideTier({ cores: 32, memoryGB: 5 })).toBe('balanced');
  });

  it('reduced-motion, save-data and mobile force low regardless of hardware/battery', () => {
    expect(decideTier({ ...strong, reducedMotion: true })).toBe('low');
    expect(decideTier({ ...strong, saveData: true })).toBe('low');
    expect(decideTier({ ...strong, mobile: true })).toBe('low');
    expect(decideTier({ cores: 8, memoryGB: 8, reducedMotion: true, batteryLevel: 0.9, batteryCharging: false })).toBe('low');
  });
});

describe('live reduced-motion re-probe (auto preference follows OS flips)', () => {
  const richStubs = () => {
    const query = {
      matches: false,
      listeners: [] as Array<(e: { matches: boolean }) => void>,
      addEventListener: (_type: string, cb: (e: { matches: boolean }) => void) => {
        query.listeners.push(cb);
      },
      removeEventListener: () => {},
    };
    vi.stubGlobal('window', { matchMedia: () => query });
    vi.stubGlobal('navigator', {
      hardwareConcurrency: 16,
      deviceMemory: 16,
      userAgent: 'Mozilla/5.0 Desktop',
      connection: { saveData: false },
    });
    return query;
  };

  it('auto tier drops to low when OS reduced-motion turns on mid-session, and recovers', () => {
    const query = richStubs();
    initPerf();
    setPerfTier('auto');
    expect(getPerf().tier).toBe('high');
    expect(query.listeners.length).toBeGreaterThan(0);

    query.matches = true;
    for (const cb of query.listeners) cb({ matches: true });
    expect(getPerf().tier).toBe('low');
    expect(getPerf().skyFps).toBe(20);
    expect(getPerf().skyDpr).toBe(1.0);
    expect(getPerf().reduceMotion).toBe(true);
    expect(getPerf().reduceTransparency).toBe(true);

    query.matches = false;
    for (const cb of query.listeners) cb({ matches: false });
    expect(getPerf().tier).toBe('high');
    expect(getPerf().skyFps).toBe(30);
  });

  it('explicit tiers are not overridden by the OS flip (hook ORs OS state instead)', () => {
    const query = richStubs();
    initPerf();
    setPerfTier('high');
    query.matches = true;
    for (const cb of query.listeners) cb({ matches: true });
    expect(getPerf().tier).toBe('high');
    expect(getPerf().preference).toBe('high');
  });
});

describe('persisted preference resolution (fresh module, stubbed storage)', () => {
  async function freshPerf(stored: string | null, navOver: Record<string, unknown>, rmMatches: boolean) {
    vi.resetModules();
    const store = new Map<string, string>();
    if (stored !== null) store.set('mark.perf.tier', stored);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
    });
    vi.stubGlobal('navigator', {
      hardwareConcurrency: 16,
      deviceMemory: 16,
      userAgent: 'Mozilla/5.0 Desktop',
      connection: { saveData: false },
      ...navOver,
    });
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: rmMatches, addEventListener: () => {}, removeEventListener: () => {} }),
    });
    const perf = await import('../src/lib/perf');
    return { perf, store };
  }

  it('no stored choice resolves to the high default', async () => {
    const { perf } = await freshPerf(null, {}, false);
    expect(perf.computePerfProfile().preference).toBe('high');
    expect(perf.computePerfProfile().tier).toBe('high');
  });

  it("persisted 'auto' resolves through the capability probe", async () => {
    const strong = await freshPerf('auto', {}, false);
    expect(strong.perf.computePerfProfile().preference).toBe('auto');
    expect(strong.perf.computePerfProfile().tier).toBe('high');

    const weak = await freshPerf('auto', { hardwareConcurrency: 2 }, false);
    expect(weak.perf.computePerfProfile().preference).toBe('auto');
    expect(weak.perf.computePerfProfile().tier).toBe('low');

    const rm = await freshPerf('auto', {}, true);
    expect(rm.perf.computePerfProfile().tier).toBe('low');
  });

  it('garbage stored values fall back to the high default', async () => {
    const { perf } = await freshPerf('ultra-mega', {}, false);
    expect(perf.computePerfProfile().preference).toBe('high');
  });

  it('persisted explicit tiers resolve directly', async () => {
    const bal = await freshPerf('balanced', {}, false);
    expect(bal.perf.computePerfProfile().tier).toBe('balanced');
    expect(bal.perf.computePerfProfile().skyDpr).toBe(1.25);
    const low = await freshPerf('low', {}, false);
    expect(low.perf.computePerfProfile().tier).toBe('low');
    expect(low.perf.computePerfProfile().skyFps).toBe(20);
  });

  it("setPerfTier('auto') persists 'auto' explicitly for reload resolution", async () => {
    const { perf, store } = await freshPerf(null, {}, false);
    perf.setPerfTier('auto');
    expect(store.get('mark.perf.tier')).toBe('auto');
    perf.setPerfTier('balanced');
    expect(store.get('mark.perf.tier')).toBe('balanced');
  });
});

describe('sanitizeSkyTelemetry (pure finite/clamped telemetry)', () => {
  it('passes sane values through (with hour wrap)', () => {
    const t = sanitizeSkyTelemetry({ lum: 0.42, day: true, place: 'Pune', cond: 'Clear', tempF: 81, cloud: 55, hour: 13.5, timeText: '1:30 PM' });
    expect(t).toEqual({ lum: 0.42, day: true, place: 'Pune', cond: 'Clear', tempF: 81, cloud: 55, hour: 13.5, timeText: '1:30 PM' });
  });

  it('lum: non-finite -> 0.25, out-of-range clamped to 0..1, numeric strings coerced', () => {
    expect(sanitizeSkyTelemetry({ lum: Number.NaN }).lum).toBe(0.25);
    expect(sanitizeSkyTelemetry({ lum: Number.POSITIVE_INFINITY }).lum).toBe(0.25);
    expect(sanitizeSkyTelemetry({ lum: undefined }).lum).toBe(0.25);
    expect(sanitizeSkyTelemetry({ lum: 2 }).lum).toBe(1);
    expect(sanitizeSkyTelemetry({ lum: -1 }).lum).toBe(0);
    expect(sanitizeSkyTelemetry({ lum: '0.5' }).lum).toBe(0.5);
  });

  it('cloud clamped 0..100 with 25 fallback; tempF clamped -100..200 with 78 fallback', () => {
    expect(sanitizeSkyTelemetry({ cloud: Number.NaN }).cloud).toBe(25);
    expect(sanitizeSkyTelemetry({ cloud: 150 }).cloud).toBe(100);
    expect(sanitizeSkyTelemetry({ cloud: -5 }).cloud).toBe(0);
    expect(sanitizeSkyTelemetry({ tempF: Number.NaN }).tempF).toBe(78);
    expect(sanitizeSkyTelemetry({ tempF: 9999 }).tempF).toBe(200);
    expect(sanitizeSkyTelemetry({ tempF: -999 }).tempF).toBe(-100);
  });

  it('hour wraps into 0..24 with 7 fallback', () => {
    expect(sanitizeSkyTelemetry({ hour: -1 }).hour).toBe(23);
    expect(sanitizeSkyTelemetry({ hour: 25 }).hour).toBe(1);
    expect(sanitizeSkyTelemetry({ hour: 24 }).hour).toBe(0);
    expect(sanitizeSkyTelemetry({ hour: Number.NaN }).hour).toBe(7);
  });

  it('missing fields fall back instead of propagating undefined/NaN', () => {
    const t = sanitizeSkyTelemetry({});
    expect(t.lum).toBe(0.25);
    expect(t.cloud).toBe(25);
    expect(t.tempF).toBe(78);
    expect(t.hour).toBe(7);
    expect(t.day).toBe(false);
    expect(t.place).toBe('Anushaktinagar, Mumbai, IN');
    expect(t.cond).toBe('Haze');
    expect(t.timeText).toBe('');
    expect(Number.isFinite(t.lum)).toBe(true);
    expect(Number.isFinite(t.tempF)).toBe(true);
  });

  it('null payload sanitizes to full defaults (defensive)', () => {
    const t = sanitizeSkyTelemetry(null as unknown as Record<string, unknown>);
    expect(t.lum).toBe(0.25);
    expect(t.hour).toBe(7);
  });
});

describe('resolveSkyPaused (split pause reasons)', () => {
  it('no reasons held -> running', () => {
    expect(resolveSkyPaused({ hidden: false, blurred: false, pageHidden: false })).toBe(false);
  });

  it('each reason independently pauses', () => {
    expect(resolveSkyPaused({ hidden: true, blurred: false, pageHidden: false })).toBe(true);
    expect(resolveSkyPaused({ hidden: false, blurred: true, pageHidden: false })).toBe(true);
    expect(resolveSkyPaused({ hidden: false, blurred: false, pageHidden: true })).toBe(true);
    expect(resolveSkyPaused({ hidden: true, blurred: true, pageHidden: true })).toBe(true);
  });

  it('clearing one reason does not clear another (focus cannot undo pagehide)', () => {
    const afterBlurCleared = { hidden: false, blurred: false, pageHidden: true };
    expect(resolveSkyPaused(afterBlurCleared)).toBe(true);
    const afterHiddenCleared = { hidden: false, blurred: true, pageHidden: false };
    expect(resolveSkyPaused(afterHiddenCleared)).toBe(true);
  });
});

describe('SkyCanvas source: handshake recovery, command NaN guards, split pauses', () => {
  const src = () => read('src/components/SkyCanvas.tsx');

  it('ping invalidates ready so a reloaded/crashed iframe re-earns it and commands re-send', () => {
    const s = src();
    expect(s).toContain("if (msg.cmd === 'ping') setReady(false);");
    expect(s).toContain("onLoad={() => send({ cmd: 'ping' })}");
  });

  it('retries ping every 1s while not ready and cleans up the interval', () => {
    const s = src();
    expect(s).toContain("window.setInterval(() => send({ cmd: 'ping' }), 1000)");
    expect(s).toContain('window.clearInterval(id)');
  });

  it('command path guards non-finite sim values before sending', () => {
    const s = src();
    expect(s).toContain('simHour != null && Number.isFinite(simHour)');
    expect(s).toContain('Number.isFinite(simWmoCode) ? simWmoCode : null');
    expect(s).toContain('Number.isFinite(simCloud) ? simCloud : -1');
    expect(s).toContain('clampNum(finiteOr(effectiveSkyFps, 30), 1, 60)');
    expect(s).toContain('clampNum(finiteOr(effectiveSkyDpr, 1), 0.5, 2)');
    expect(s).toContain('Number.isFinite(lat) && Number.isFinite(lon)');
  });

  it('pause reasons are split per-source in the effect', () => {
    const s = src();
    expect(s).toContain('const reasons: SkyPauseReasons = {');
    expect(s).toContain("if (ev?.type === 'pageshow') reasons.pageHidden = false;");
    expect(s).toContain("if (ev?.type === 'focus') reasons.blurred = false;");
    expect(s).toContain('reasons.pageHidden = true;');
    expect(s).toContain('reasons.blurred = true;');
    expect(s).toContain("window.addEventListener('pagehide', onPageHide)");
    expect(s).toContain("window.addEventListener('pageshow', syncVisibility)");
    expect(s).toContain("document.addEventListener('visibilitychange', syncVisibility)");
  });

  it('system theme follows live OS color-scheme changes', () => {
    const s = src();
    expect(s).toContain("window.matchMedia('(prefers-color-scheme: light)')");
    expect(s).toContain("query.addEventListener('change', onChange)");
    expect(s).toContain('bumpSystemThemeTick');
    expect(s).toContain('systemThemeTick]');
  });

  it('still only accepts messages from its own iframe on its own origin', () => {
    const s = src();
    expect(s).toContain('ev.source !== iframeRef.current?.contentWindow');
    expect(s).toContain('ev.origin !== window.location.origin');
    expect(s).toContain("postMessage({ target: 'mark-sky', ...msg }, window.location.origin)");
  });
});

describe('sky.html source: origin+source validation, telemetry, pause seeds', () => {
  const html = () => read('public/wallpaper/sky.html');

  it('posts to parentOrigin and never falls back to *', () => {
    const h = html();
    expect(h).toContain('const parentOrigin');
    expect(h).toContain('? location.origin : null;');
    expect(h).toContain('if (parentOrigin && window.parent');
    expect(h).toContain('}, parentOrigin);');
    expect(h).not.toContain('? location.origin : "*"');
    expect(h).not.toContain('postMessage({ source: "mark-sky", ...m }, "*")');
  });

  it('inbound: direct parent only, strict origin equality (empty origin rejected)', () => {
    const h = html();
    expect(h).toContain('if (ev.source !== window.parent) return;');
    expect(h).toContain('if (location.origin !== "null" && ev.origin !== location.origin) return;');
    expect(h).toContain('ev.origin !== "null" && ev.origin !== ""');
    expect(h).not.toContain('if (ev.origin && location.origin');
  });

  it('lum telemetry is finite-checked and clamped 0..1 at the source', () => {
    const h = html();
    expect(h).toContain('const lum = Number.isFinite(lumRaw) ? clamp(lumRaw, 0, 1) : 0.25;');
  });

  it('setFps additionally floors the frame time at 1000ms (no multi-second frames)', () => {
    const h = html();
    expect(h).toContain('Math.min(1000, Math.round(1000 / Math.min(v, 60)))');
    expect(h).toContain('Math.min(v, 60)');
  });

  it('seeds the document-hidden pause reason at boot before starting the loop', () => {
    const h = html();
    expect(h).toContain('seed the hidden reason before the loop starts');
    expect(h).toContain('setDocumentHiddenPause(document.hidden);');
  });

  it('host vs document-hidden pause reasons remain independent', () => {
    const h = html();
    expect(h).toContain('let hostPaused = false;');
    expect(h).toContain('let documentHiddenPause = false;');
    expect(h).toContain('const paused = hostPaused || documentHiddenPause;');
    expect(h).toContain('function setSkyPaused(paused)');
    expect(h).toContain('function setDocumentHiddenPause(hidden)');
  });

  it('ping still answers with a status tick (handshake recovery)', () => {
    expect(html()).toContain('else if (d.cmd === "ping") tick();');
  });

  it('live reduced-motion listener with legacy addListener fallback', () => {
    const h = html();
    expect(h).toContain("motionQuery.addEventListener('change'");
    expect(h).toContain('else if (motionQuery.addListener) motionQuery.addListener');
    expect(h).toContain('state.speed = e.matches ? 0.08 : 2.5;');
  });

  it('33^3 LUT strip and solar/lunar helpers untouched', () => {
    const h = html();
    expect(h).toContain('new Uint8Array(1089 * 33 * 4)');
    expect(h).toContain('function moonIllum(){');
    expect(h).toContain('function identityLutPixels(){');
  });
});

describe('perf.ts source: probe fallback, live watcher, legacy listener', () => {
  const src = () => read('src/lib/perf.ts');

  it('known-zero probes no longer fall back to balanced-ceiling defaults', () => {
    const s = src();
    expect(s).toContain('Number.isFinite(input.cores) ? (input.cores as number) : 4');
    expect(s).toContain('Number.isFinite(input.memoryGB) ? (input.memoryGB as number) : 8');
    expect(s).not.toContain('(input.cores as number) > 0');
  });

  it('system-motion watch is installed from initPerf and setPerfTier', () => {
    const s = src();
    expect(s).toContain('function ensureSystemMotionWatch()');
    expect(s).toContain("query.addEventListener('change', onChange)");
    expect(s.split('ensureSystemMotionWatch();').length).toBeGreaterThanOrEqual(3);
  });

  it('subscribeSystemMotion supports legacy addListener lists', () => {
    const s = src();
    expect(s).toContain('query.addListener(listener);');
    expect(s).toContain('query.removeListener(listener);');
  });

  it('auto re-probe is gated on the auto preference', () => {
    const s = src();
    expect(s).toContain("if (getPreference() !== 'auto') return;");
  });
});

describe('measured motion invariants (round-2 confirmation)', () => {
  it('scene clock is a single 200ms ease shared by transitions and bubbles', () => {
    expect(DUR.scene).toBe(0.2);
    expect(EASE_SCENE).toEqual([0.25, 0.1, 0.35, 0.9]);
    expect(sceneTransition()).toEqual({ duration: 0.2, ease: EASE_SCENE });
    expect(bubbleTransition(true).duration).toBe(0.4);
    expect(bubbleTransition(false).duration).toBe(0.5);
    expect(bubbleTransition(true).ease).toEqual(EASE_SCENE);
  });

  it('mode/theme crossfade token is .8s cubic-bezier(0.45,0,0.55,1)', () => {
    const css = read('src/styles/tokens.css');
    expect(css).toContain('--mode-ease: cubic-bezier(0.45, 0, 0.55, 1);');
    expect(css).toContain('--mode-dur: .8s;');
  });

  it('runWithSweep stays immediate and synchronous', () => {
    let calls = 0;
    runWithSweep(() => { calls += 1; }, { from: 'right' });
    expect(calls).toBe(1);
  });
});
