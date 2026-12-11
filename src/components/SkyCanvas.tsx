import React, { useEffect, useRef, useState } from 'react';
import type { ResolvedTheme, ThemePreference } from '@shared/types';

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
  wallpaperMode: 'ambient' | 'sky' | 'twilight' | 'kerr';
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
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [skyReady, setSkyReady] = useState(false);
  const [lastLum, setLastLum] = useState(0.22);
  const [resolvedLocal, setResolvedLocal] = useState<ResolvedTheme>('dark');

  const sendSky = (msg: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ target: 'lark-sky', ...msg }, '*');
  };

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data;
      if (!d || d.source !== 'lark-sky') return;
      if (d.type === 'config') {
        setSkyReady(true);
      } else if (d.type === 'status') {
        setSkyReady(true);
        if (typeof d.lum === 'number') setLastLum(d.lum);
        onTelemetry?.({
          lum: Number(d.lum ?? 0.25),
          day: Boolean(d.day),
          place: String(d.place || 'Thane'),
          cond: String(d.cond || 'Haze'),
          tempF: Number(d.tempF ?? 78),
          cloud: Number(d.cloud ?? 25),
          hour: Number(d.hour ?? 7),
          timeText: String(d.timeText || ''),
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onTelemetry]);

  // Compute resolved theme from preference + sky telemetry / OS color scheme
  useEffect(() => {
    const compute = (): ResolvedTheme => {
      if (themePreference === 'dark') return 'dark';
      if (themePreference === 'light') return 'light';
      if (themePreference === 'system') {
        return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
      }
      if (wallpaperMode === 'ambient' || wallpaperMode === 'twilight' || wallpaperMode === 'kerr') {
        return 'dark';
      }
      // Auto mode for WebGL physical sky: dark smoked glass in dawn/twilight/night, crisp light in bright daylight
      return lastLum >= 0.56 ? 'light' : 'dark';
    };

    const resolved = compute();
    setResolvedLocal(resolved);
    onResolvedThemeChange(resolved);
    const root = document.documentElement;
    root.classList.remove('theme-light', 'theme-dark');
    root.classList.add(resolved === 'light' ? 'theme-light' : 'theme-dark');
    root.classList.toggle('dark', resolved === 'dark');
    root.setAttribute('data-theme', resolved);
    root.style.colorScheme = resolved;
  }, [wallpaperMode, themePreference, lastLum, onResolvedThemeChange]);

  // Sync wallpaper hour & weather overrides smoothly when theme or simulator changes
  useEffect(() => {
    if (!skyReady) return;
    if (simHour !== null) {
      sendSky({ cmd: 'setHour', value: simHour, fade: true, appearanceChange: true });
    } else if (themePreference === 'light') {
      sendSky({ cmd: 'setHour', value: 12.8, fade: true, appearanceChange: true });
    } else if (themePreference === 'dark') {
      sendSky({ cmd: 'setHour', value: 21.5, fade: true, appearanceChange: true });
    } else if (themePreference === 'system') {
      const sysLight = window.matchMedia('(prefers-color-scheme: light)').matches;
      sendSky({ cmd: 'setHour', value: sysLight ? 12.8 : 21.5, fade: true, appearanceChange: true });
    } else {
      sendSky({ cmd: 'setLive', value: true, appearanceChange: true });
    }
  }, [skyReady, themePreference, simHour]);

  useEffect(() => {
    if (!skyReady) return;
    sendSky({ cmd: 'setSim', value: simWmoCode });
  }, [skyReady, simWmoCode]);

  useEffect(() => {
    if (!skyReady) return;
    sendSky({ cmd: 'setCloud', value: simCloud ?? -1 });
  }, [skyReady, simCloud]);

  useEffect(() => {
    if (!skyReady) return;
    sendSky({ cmd: 'setCoords', lat, lon });
  }, [skyReady, lat, lon]);

  const imageSrc =
    wallpaperMode === 'kerr'
      ? resolvedLocal === 'light'
        ? '/wallpaper/lark-light-blackhole.jpg'
        : '/wallpaper/lark-dark-celestial.jpg'
      : wallpaperMode === 'twilight'
        ? '/wallpaper/lark-ambient-bg.jpg'
        : resolvedLocal === 'light'
          ? '/wallpaper/lark-light-landscape.jpg'
          : '/wallpaper/lark-dark-blackhole.jpg';

  return (
    <div id="sky-root" className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none">
      {wallpaperMode !== 'sky' ? (
        <div className={`absolute inset-0 ${resolvedLocal === 'light' ? 'bg-[#f4eee3]' : 'bg-[#0b0c10]'}`}>
          <img
            src={imageSrc}
            alt=""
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
      ) : (
        <>
          <div
            id="skyph"
            aria-hidden="true"
            className="absolute inset-0 transition-opacity duration-700"
            style={{
              opacity: skyReady ? 0 : 1,
              background:
                themePreference === 'light'
                  ? 'linear-gradient(180deg, #5d86b8 0%, #9ab4d3 48%, #d7c7be 82%, #e8c7b8 100%)'
                  : 'linear-gradient(180deg, #1b3252 0%, #3d5270 38%, #6d5f72 72%, #8e696c 100%)',
            }}
          />
          <iframe
            ref={iframeRef}
            src="/wallpaper/sky.html"
            title="Lark Dynamic Sky"
            className="h-full w-full border-0 block pointer-events-none"
            tabIndex={-1}
            aria-hidden="true"
          />
        </>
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
            mixBlendMode: resolvedLocal === 'light' ? 'multiply' : 'soft-light',
            opacity: resolvedLocal === 'light' ? 0.14 : 0.22,
          }}
        />
      )}
    </div>
  );
};
