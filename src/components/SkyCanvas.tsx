import React, { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { ResolvedTheme, ThemePreference, WallpaperMode } from '@shared/types';
import { fixedWallpaperTheme } from '@shared/wallpaper';
import { LOW_BATTERY_LEVEL, usePerf, useReducedMotionPreference } from '../lib/perf';

export interface SkyTelemetry {
  lum: number;
  day: boolean;
  place: string;
  cond: string;
  tempF: number;
  cloud: number;
  hour: number;
  timeText: string;
}

interface SkyCanvasProps {
  wallpaperMode: WallpaperMode;
  grainOverlay?: boolean;
  themePreference: ThemePreference;
  simHour: number | null;
  simWmoCode: number | null;
  simCloud: number | null;
  lat: number;
  lon: number;
  onResolvedThemeChange: (resolved: ResolvedTheme) => void;
  onTelemetry?: (t: SkyTelemetry) => void;
}

const GRAIN_SVG_URI = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.82' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='220' height='220' filter='url(%23n)' opacity='0.55'/%3E%3C/svg%3E")`;

/** Non-finite telemetry values (missing/garbled sky status) fall back, never poison theme state. */
function finiteOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const clampNum = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Pause reasons tracked independently: each source sets/clears only its own. */
export interface SkyPauseReasons {
  hidden: boolean;
  blurred: boolean;
  pageHidden: boolean;
}

export function resolveSkyPaused(reasons: SkyPauseReasons): boolean {
  return reasons.hidden || reasons.blurred || reasons.pageHidden;
}

/** Pure telemetry sanitizer: non-finite/out-of-range sky values never reach theme state. */
export function sanitizeSkyTelemetry(d: Record<string, unknown>): SkyTelemetry {
  if (!d) d = {};
  return {
    lum: clampNum(finiteOr(d.lum, 0.25), 0, 1),
    day: Boolean(d.day),
    place: String(d.place || 'Anushaktinagar, Mumbai, IN'),
    cond: String(d.cond || 'Haze'),
    tempF: clampNum(finiteOr(d.tempF, 78), -100, 200),
    cloud: clampNum(finiteOr(d.cloud, 25), 0, 100),
    hour: ((finiteOr(d.hour, 7) % 24) + 24) % 24,
    timeText: String(d.timeText || ''),
  };
}

interface BatteryLike {
  level: number;
  charging: boolean;
  addEventListener: (type: string, cb: () => void) => void;
  removeEventListener: (type: string, cb: () => void) => void;
}

type SkyFrameProps = Pick<SkyCanvasProps, 'themePreference' | 'simHour' | 'simWmoCode' | 'simCloud' | 'lat' | 'lon'> & {
  night: boolean;
  onTelemetry: (telemetry: SkyTelemetry) => void;
};

function SkyFrame({ night, themePreference, simHour, simWmoCode, simCloud, lat, lon, onTelemetry }: SkyFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const { skyFps, skyDpr } = usePerf();
  const reduceMotion = useReducedMotionPreference();
  const [lowBattery, setLowBattery] = useState(false);

  // Low discharging battery: cap the sky at the low tier's 20fps / 1.0 DPR
  // until charging resumes or the level rises above the threshold.
  useEffect(() => {
    const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryLike> };
    if (typeof nav.getBattery !== 'function') return;
    let disposed = false;
    let battery: BatteryLike | null = null;
    const update = () => {
      if (battery) setLowBattery(!battery.charging && battery.level <= LOW_BATTERY_LEVEL);
    };
    nav
      .getBattery()
      .then((b) => {
        if (disposed) return;
        battery = b;
        update();
        b.addEventListener('levelchange', update);
        b.addEventListener('chargingchange', update);
      })
      .catch(() => {
        // Battery API unavailable/denied — tier profile alone governs.
      });
    return () => {
      disposed = true;
      battery?.removeEventListener('levelchange', update);
      battery?.removeEventListener('chargingchange', update);
    };
  }, []);

  const effectiveSkyFps = lowBattery ? Math.min(skyFps, 20) : skyFps;
  const effectiveSkyDpr = lowBattery ? Math.min(skyDpr, 1) : skyDpr;
  // Command-path NaN guards: a corrupt/non-finite tier value falls back
  // instead of sending NaN into the sky (child clamps are the backstop).
  const safeSkyFps = clampNum(finiteOr(effectiveSkyFps, 30), 1, 60);
  const safeSkyDpr = clampNum(finiteOr(effectiveSkyDpr, 1), 0.5, 2);
  const [ready, setReady] = useState(false);
  const send = useCallback((msg: Record<string, unknown>) => {
    // A (re)handshake ping invalidates any earlier ready state, so a
    // crashed/reloaded iframe re-earns ready and all commands re-send.
    if (msg.cmd === 'ping') setReady(false);
    iframeRef.current?.contentWindow?.postMessage({ target: 'mark-sky', ...msg }, window.location.origin);
  }, []);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (ev.source !== iframeRef.current?.contentWindow || ev.origin !== window.location.origin) return;
      const d = ev.data;
      if (!d || d.source !== 'mark-sky') return;
      if (d.type === 'config' || d.type === 'status') setReady(true);
      if (d.type === 'status') {
        onTelemetry(sanitizeSkyTelemetry(d as Record<string, unknown>));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onTelemetry]);

  // Handshake recovery: retry the ping until the child answers, so a
  // missed boot response (or a slow script) still reaches ready.
  useEffect(() => {
    if (ready) return;
    const id = window.setInterval(() => send({ cmd: 'ping' }), 1000);
    return () => window.clearInterval(id);
  }, [ready, send]);

  useEffect(() => {
    if (!ready) return;
    send({ cmd: 'setFps', value: safeSkyFps });
    send({ cmd: 'setScale', value: safeSkyDpr });
  }, [ready, send, safeSkyFps, safeSkyDpr]);

  // Stop repainting the backdrop while hidden/unfocused/page-frozen.
  // Reasons are split: focus clears only the blurred reason, pageshow
  // only the pageHidden reason, visibility only the hidden reason —
  // none can undo another source's pause.
  useEffect(() => {
    if (!ready) return;
    const reasons: SkyPauseReasons = {
      hidden: document.hidden,
      blurred: !document.hasFocus(),
      pageHidden: false,
    };
    const syncPaused = () => send({ cmd: 'setPaused', value: resolveSkyPaused(reasons) });
    const syncVisibility = (ev?: Event) => {
      if (ev?.type === 'pageshow') reasons.pageHidden = false;
      if (ev?.type === 'focus') reasons.blurred = false;
      reasons.hidden = document.hidden;
      syncPaused();
    };
    const onBlur = () => {
      reasons.blurred = true;
      syncPaused();
    };
    const onPageHide = () => {
      reasons.pageHidden = true;
      syncPaused();
    };
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', syncVisibility);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', syncVisibility);
    syncPaused();
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', syncVisibility);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', syncVisibility);
    };
  }, [ready, send]);

  useEffect(() => {
    if (!ready || night) return;
    if (simHour != null && Number.isFinite(simHour)) {
      send({ cmd: 'setHour', value: simHour, fade: true });
    } else {
      send({ cmd: 'setLive', value: true });
    }
  }, [ready, night, send, simHour]);

  useEffect(() => {
    if (ready) send({ cmd: 'setSim', value: simWmoCode != null && Number.isFinite(simWmoCode) ? simWmoCode : null });
  }, [ready, send, simWmoCode]);

  useEffect(() => {
    if (ready) send({ cmd: 'setCloud', value: simCloud != null && Number.isFinite(simCloud) ? simCloud : -1 });
  }, [ready, send, simCloud]);

  useEffect(() => {
    if (ready && Number.isFinite(lat) && Number.isFinite(lon)) send({ cmd: 'setCoords', lat, lon });
  }, [ready, send, lat, lon]);

  return (
    <>
      <div
        id="skyph"
        aria-hidden="true"
        className="absolute inset-0 [background-size:100%_100%]"
        style={{
          backgroundImage: night
            ? "url('/wallpaper/mark-night-sky.svg')"
            : themePreference === 'light'
              ? 'linear-gradient(180deg, #5d86b8 0%, #9ab4d3 48%, #d7c7be 82%, #e8c7b8 100%)'
              : 'linear-gradient(180deg, #1b3252 0%, #3d5270 38%, #6d5f72 72%, #8e696c 100%)',
        }}
      >
        {night && (
          <img
            src="/wallpaper/mark-moon.png"
            alt=""
            decoding="async"
            className="absolute left-[77%] top-[26%] w-[clamp(30px,5.5vmin,56px)] -translate-x-1/2 -translate-y-1/2"
          />
        )}
      </div>
      <iframe
        ref={iframeRef}
        onLoad={() => send({ cmd: 'ping' })}
        src={night ? '/wallpaper/sky.html?scene=night' : '/wallpaper/sky.html'}
        title={night ? 'Live Sky at Night' : 'Mark Dynamic Sky'}
        className={`absolute inset-0 h-full w-full border-0 pointer-events-none ${ready ? 'opacity-100' : 'opacity-0'} ${
          reduceMotion ? '' : 'transition-opacity duration-700 motion-reduce:transition-none'
        }`}
        tabIndex={-1}
        aria-hidden="true"
      />
    </>
  );
}

export const SkyCanvas: React.FC<SkyCanvasProps> = ({
  wallpaperMode,
  grainOverlay = true,
  themePreference,
  simHour,
  simWmoCode,
  simCloud,
  lat,
  lon,
  onResolvedThemeChange,
  onTelemetry,
}) => {
  const perf = usePerf();
  const [lastLum, setLastLum] = useState(0.22);
  const [resolvedLocal, setResolvedLocal] = useState<ResolvedTheme>('dark');
  const night = wallpaperMode === 'sky-night';
  const live = wallpaperMode === 'sky' || night;
  // 'system' theme must follow live OS color-scheme flips mid-session,
  // not just the value read at mount (same class as reduced-motion).
  const [systemThemeTick, bumpSystemThemeTick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (themePreference !== 'system') return;
    const query = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => bumpSystemThemeTick();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [themePreference]);

  const lastLumRef = useRef(0.22);
  const reportTelemetry = useCallback((telemetry: SkyTelemetry) => {
    if (Number.isFinite(telemetry.lum)) {
      // The sky posts status every second; only re-render when the bucketed
      // luminance (or the light/dark threshold side) actually changes, so a
      // steady sky costs zero React renders and zero root class churn.
      const prev = lastLumRef.current;
      const bucketed = Math.round(telemetry.lum * 50) / 50;
      if (bucketed !== prev || (prev >= 0.56) !== (telemetry.lum >= 0.56)) {
        lastLumRef.current = telemetry.lum;
        setLastLum(telemetry.lum);
      }
    }
    onTelemetry?.(telemetry);
  }, [onTelemetry]);

  useLayoutEffect(() => {
    const compute = (): ResolvedTheme => {
      const fixed = fixedWallpaperTheme(wallpaperMode);
      if (fixed) return fixed;
      if (themePreference === 'dark' || themePreference === 'light') return themePreference;
      if (themePreference === 'system') {
        return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      }
      return wallpaperMode === 'sky' && lastLum >= 0.56 ? 'light' : 'dark';
    };
    const resolved = compute();
    setResolvedLocal(resolved);
    onResolvedThemeChange(resolved);
    const root = document.documentElement;
    root.classList.toggle('theme-light', resolved === 'light');
    root.classList.toggle('theme-dark', resolved === 'dark');
    root.classList.toggle('dark', resolved === 'dark');
    root.dataset.theme = resolved;
    root.style.colorScheme = resolved;
  }, [wallpaperMode, themePreference, lastLum, onResolvedThemeChange, systemThemeTick]);

  const imageSrc = wallpaperMode === 'mountain'
    ? '/wallpaper/mark-light-landscape.jpg'
    : '/wallpaper/mark-ambient-bg.jpg';

  return (
    <div id="sky-root" className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none">
      {live ? (
        <SkyFrame
          key={wallpaperMode}
          night={night}
          themePreference={themePreference}
          simHour={simHour}
          simWmoCode={simWmoCode}
          simCloud={simCloud}
          lat={lat}
          lon={lon}
          onTelemetry={reportTelemetry}
        />
      ) : (
        <div className={`absolute inset-0 ${resolvedLocal === 'light' ? 'bg-[#f4eee3]' : 'bg-[#0b0c10]'}`}>
          <img
            src={imageSrc}
            alt=""
            decoding="async"
            className="h-full w-full object-cover object-center transition-all duration-700"
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 transition-opacity duration-300"
            style={{
              background:
                resolvedLocal === 'light'
                  ? 'radial-gradient(48% 36% at 18% 12%, rgba(92,162,255,0.22) 0%, transparent 72%), radial-gradient(44% 34% at 84% 14%, rgba(255,158,92,0.18) 0%, transparent 72%), radial-gradient(56% 36% at 50% 94%, rgba(120,174,255,0.16) 0%, transparent 76%), linear-gradient(to top, rgba(246,241,232,0.44) 0%, rgba(246,241,232,0.18) 32%, rgba(246,241,232,0.03) 68%, rgba(246,241,232,0.08) 100%)'
                  : 'radial-gradient(50% 34% at 16% 12%, rgba(56,128,255,0.24) 0%, transparent 70%), radial-gradient(44% 34% at 84% 14%, rgba(168,85,247,0.2) 0%, transparent 70%), radial-gradient(54% 34% at 50% 96%, rgba(14,165,233,0.18) 0%, transparent 74%), radial-gradient(95% 78% at 52% 48%, rgba(8,10,16,0.22) 0%, rgba(8,10,16,0.34) 100%), linear-gradient(to top, rgba(6,8,12,0.46) 0%, rgba(6,8,12,0.12) 28%, transparent 56%)',
            }}
          />
          {/* Subtle vector caustic arcs behind top chrome & dock so clear glass refracts crisp geometry */}
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full"
            preserveAspectRatio="none"
            viewBox="0 0 1440 900"
          >
            <path
              d="M-80 120 Q 360 36 740 128 T 1520 96"
              fill="none"
              stroke={resolvedLocal === 'light' ? 'rgba(30,90,190,0.14)' : 'rgba(130,190,255,0.18)'}
              strokeWidth="1.5"
            />
            <path
              d="M-60 820 Q 420 740 820 828 T 1500 790"
              fill="none"
              stroke={resolvedLocal === 'light' ? 'rgba(195,95,45,0.12)' : 'rgba(192,132,252,0.16)'}
              strokeWidth="1.5"
            />
          </svg>
        </div>
      )}

      {/* Organic Granular Matte Film-Grain Overlay across every backdrop */}
      {grainOverlay && (
        <div
          aria-hidden="true"
          data-testid="wallpaper-grain-overlay"
          className="pointer-events-none absolute inset-0"
          style={{
            backgroundImage: GRAIN_SVG_URI,
            backgroundRepeat: 'repeat',
            backgroundSize: '180px 180px',
            mixBlendMode: perf.grainBlend
              ? resolvedLocal === 'light'
                ? 'multiply'
                : 'soft-light'
              : 'normal',
            opacity: perf.grainBlend
              ? resolvedLocal === 'light'
                ? 0.14
                : 0.22
              : resolvedLocal === 'light'
                ? 0.07
                : 0.1,
          }}
        />
      )}
    </div>
  );
};
