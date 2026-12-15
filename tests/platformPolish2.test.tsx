import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MarkCheckIcon,
  MarkCircleLoader,
  MarkCloseIcon,
} from '../src/components/MarkIcons';
import { generateSquirclePath, generateSquircleRingPath } from '../src/lib/squircle';
import {
  AgentCursorArrow,
  AGENT_CURSOR_GLIDE_MS,
  clampCursorFraction,
} from '../src/components/AgentCursor';
import { EASE_SCENE } from '../src/lib/motion';

function attr(html: string, name: string): string | undefined {
  const m = html.match(new RegExp(name + '="([^"]*)"'));
  return m ? m[1] : undefined;
}
function classTokens(html: string): string[] {
  return (attr(html, 'class') ?? '').split(/\s+/).filter(Boolean);
}
function read(rel: string): string {
  return fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
}

// ---------------------------------------------------------------- icons

describe('platform2 icons — size resolution table', () => {
  it('keeps every finite positive size (incl. fractional) as a square box', () => {
    for (const size of [1, 12, 14, 15.5, 16, 20, 48]) {
      const html = renderToStaticMarkup(<MarkCheckIcon size={size} />);
      expect(attr(html, 'width'), String(size)).toBe(String(size));
      expect(attr(html, 'height'), String(size)).toBe(String(size));
      expect(attr(html, 'viewBox')).toBe('0 0 16 16');
    }
  });

  it('falls back to 16 for 0 / negative / NaN / ±Infinity / non-number sizes', () => {
    for (const size of [0, -4, NaN, Infinity, -Infinity, -0] as const) {
      const html = renderToStaticMarkup(<MarkCheckIcon size={size} />);
      expect(attr(html, 'width'), String(size)).toBe('16');
      expect(attr(html, 'height'), String(size)).toBe('16');
    }
    const undef = renderToStaticMarkup(<MarkCheckIcon size={undefined} />);
    expect(attr(undef, 'width')).toBe('16');
  });
});

describe('platform2 icons — style and className size escapes are ignored', () => {
  it('strips box-driving style keys but keeps other styles', () => {
    const html = renderToStaticMarkup(
      <MarkCheckIcon
        size={14}
        style={{
          width: 99,
          height: 7,
          minWidth: 40,
          maxWidth: 9,
          minHeight: 30,
          maxHeight: 8,
          aspectRatio: '2 / 1',
          color: 'red',
          opacity: 0.5,
        }}
      />,
    );
    expect(attr(html, 'width')).toBe('14');
    expect(attr(html, 'height')).toBe('14');
    const style = attr(html, 'style') ?? '';
    expect(style).not.toMatch(/width|height|aspect-ratio/);
    expect(style).toContain('color:red');
    expect(style).toContain('opacity:0.5');
  });

  it('strips width/height/size utility classes but keeps colour/opacity classes', () => {
    const html = renderToStaticMarkup(
      <MarkCheckIcon
        size={14}
        className="w-[99px] h-7 size-8 min-w-2 max-w-9 min-h-3 max-h-4 [width:99px] sm:w-6 md:size-6 text-red-500 opacity-60"
      />,
    );
    expect(attr(html, 'width')).toBe('14');
    expect(attr(html, 'height')).toBe('14');
    const tokens = classTokens(html);
    expect(tokens).toContain('shrink-0');
    expect(tokens).toContain('text-red-500');
    expect(tokens).toContain('opacity-60');
    for (const t of tokens) {
      expect(t, t).not.toMatch(/^(size|min-w|max-w|min-h|max-h|w|h)-|^\[/);
    }
  });

  it('keeps Check/Close swaps on an identical box even under escape attempts', () => {
    const escapes = {
      style: { width: 99, height: 3 },
      className: 'w-24 h-2 size-[42px]',
    } as const;
    const box = (html: string) =>
      [attr(html, 'width'), attr(html, 'height'), attr(html, 'viewBox'), classTokens(html).join(' ')].join('|');
    const check = box(renderToStaticMarkup(<MarkCheckIcon size={18} {...escapes} />));
    const close = box(renderToStaticMarkup(<MarkCloseIcon size={18} {...escapes} />));
    expect(close).toBe(check);
    expect(check.startsWith('18|18|0 0 16 16|shrink-0')).toBe(true);
  });

  it('does not treat caller children as an accessible name (glyph paths render instead)', () => {
    const html = renderToStaticMarkup(<MarkCheckIcon>{'Done'}</MarkCheckIcon>);
    expect(attr(html, 'aria-hidden')).toBe('true');
    expect(attr(html, 'role')).toBeUndefined();
  });

  it('applies the same class sanitisation to MarkCircleLoader', () => {
    const html = renderToStaticMarkup(
      <MarkCircleLoader size={20} className="w-8 h-2 size-9 opacity-60" />,
    );
    expect(attr(html, 'width')).toBe('20');
    expect(attr(html, 'height')).toBe('20');
    const tokens = classTokens(html);
    expect(tokens).toContain('shrink-0');
    expect(tokens).toContain('opacity-60');
    expect(tokens).not.toContain('w-8');
    expect(tokens).not.toContain('h-2');
    expect(tokens).not.toContain('size-9');
  });
});

// -------------------------------------------------------------- squircle

describe('platform2 squircle — degenerate radius table', () => {
  const rect = 'M 0 0 h 100 v 100 h -100 Z';

  it('returns the square rect for 0 / negative / NaN / non-number radii', () => {
    for (const r of [0, -5, -Infinity, 0.5, NaN] as const) {
      expect(generateSquirclePath(0, 0, 100, 100, r), String(r)).toBe(rect);
    }
    for (const r of ['22', 'abc', true, undefined, null, {}, []] as unknown[]) {
      expect(
        generateSquirclePath(0, 0, 100, 100, r as number),
        String(r),
      ).toBe(rect);
    }
  });

  it('clamps huge and infinite radii to half the smaller side', () => {
    const half = generateSquirclePath(0, 0, 100, 100, 50);
    expect(generateSquirclePath(0, 0, 100, 100, 1e9)).toBe(half);
    expect(generateSquirclePath(0, 0, 100, 100, Infinity)).toBe(half);
    expect(generateSquirclePath(0, 0, 100, 100, 1e308)).toBe(half);
  });

  it('returns empty (never a zero-token path) for non-number / non-finite boxes', () => {
    const bad = [NaN, Infinity, -Infinity, '100', null, undefined, {}] as unknown[];
    for (const v of bad) {
      expect(generateSquirclePath(v as number, 0, 100, 100, 10), `x=${String(v)}`).toBe('');
      expect(generateSquirclePath(0, v as number, 100, 100, 10), `y=${String(v)}`).toBe('');
      expect(generateSquirclePath(0, 0, v as number, 100, 10), `w=${String(v)}`).toBe('');
      expect(generateSquirclePath(0, 0, 100, v as number, 10), `h=${String(v)}`).toBe('');
    }
    expect(generateSquirclePath(1e308, 0, 1e308, 100, 10)).toBe('');
    expect(generateSquirclePath(0, 0, 0, 100, 10)).toBe('');
    expect(generateSquirclePath(0, 0, 100, -1, 10)).toBe('');
  });

  it('never emits NaN/Infinity/-0 tokens across a degenerate sweep', () => {
    const radii = [0, -1, NaN, Infinity, -Infinity, 0.51, 22, 1e9, 'x', undefined] as unknown[];
    const sizes = [1, 10, 100, 320];
    for (const w of sizes) {
      for (const h of sizes) {
        for (const r of radii) {
          const p = generateSquirclePath(0, 0, w, h, r as number);
          expect(p, `${w}x${h} r=${String(r)}`).not.toMatch(/NaN|Infinity/);
          expect(p, `${w}x${h} r=${String(r)}`).not.toMatch(/(^| )-0(?!\.\d)( |$)/);
          expect(p.startsWith('M ')).toBe(true);
          expect(p.endsWith('Z')).toBe(true);
        }
      }
    }
    expect(generateSquirclePath(-0.004, -0.004, 10, 10, 0)).toBe('M 0 0 h 10 v 10 h -10 Z');
    expect(generateSquirclePath(-0, -0, 100, 100, 10)).not.toMatch(/(^| )-0( |$)/);
  });
});

describe('platform2 squircle ring — stroke clamping table', () => {
  const outer = generateSquirclePath(0, 0, 100, 100, 20);

  it('returns only the outer path for zero/negative/NaN/non-number/infinite strokes', () => {
    for (const sw of [0, -1, NaN, Infinity, -Infinity, 1e308] as const) {
      expect(generateSquircleRingPath(100, 100, 20, sw), String(sw)).toBe(outer);
    }
    for (const sw of ['2', 'abc', true, null] as unknown[]) {
      expect(generateSquircleRingPath(100, 100, 20, sw as number), String(sw)).toBe(outer);
    }
    // Explicit undefined triggers the default parameter (1px ring).
    expect(generateSquircleRingPath(100, 100, 20, undefined)).toBe(
      generateSquircleRingPath(100, 100, 20, 1),
    );
  });

  it('keeps a finite in-range stroke as outer + inner subpaths, no bad tokens', () => {
    const ring = generateSquircleRingPath(100, 100, 20, 2);
    expect(ring.split('M ').length).toBe(3);
    expect(ring).not.toMatch(/NaN|Infinity/);
    const squareRing = generateSquircleRingPath(100, 100, 'abc' as unknown as number, 1);
    expect(squareRing.startsWith('M 0 0 h 100 v 100 h -100 Z')).toBe(true);
    expect(squareRing.split('M ').length).toBe(3);
  });

  it('returns empty for degenerate outer boxes regardless of stroke', () => {
    expect(generateSquircleRingPath(0, 100, 10, 1)).toBe('');
    expect(generateSquircleRingPath(100, NaN, 10, 1)).toBe('');
    expect(generateSquircleRingPath('100' as unknown as number, 100, 10, 1)).toBe('');
  });
});

// ------------------------------------------------------------ agent cursor

describe('platform2 agent cursor — fraction clamping and hiding', () => {
  it('clamps finite fractions into [0, 1] (incl. -0 -> +0)', () => {
    expect(clampCursorFraction(-100)).toBe(0);
    expect(Object.is(clampCursorFraction(-0), 0)).toBe(true);
    expect(clampCursorFraction(0)).toBe(0);
    expect(clampCursorFraction(0.5)).toBe(0.5);
    expect(clampCursorFraction(1)).toBe(1);
    expect(clampCursorFraction(100)).toBe(1);
  });

  it('rejects NaN/±Infinity/non-numbers so the caller hides the cursor', () => {
    for (const v of [NaN, Infinity, -Infinity] as const) {
      expect(clampCursorFraction(v), String(v)).toBeNull();
    }
    for (const v of ['0.5', undefined, null, {}, [], true] as unknown[]) {
      expect(clampCursorFraction(v as number), String(v)).toBeNull();
    }
  });

  it('renders nothing for any non-finite fraction combination', () => {
    const bad = [NaN, Infinity, -Infinity, 1 / 0, 0 / 0] as const;
    for (const fx of bad) {
      expect(renderToStaticMarkup(<AgentCursorArrow fx={fx} fy={0.5} />)).toBe('');
    }
    for (const fy of bad) {
      expect(renderToStaticMarkup(<AgentCursorArrow fx={0.5} fy={fy} />)).toBe('');
    }
  });

  it('clamps rendered transforms to the edges via cqw/cqh, 600ms scene ease', () => {
    const html = renderToStaticMarkup(<AgentCursorArrow fx={-3} fy={7} />);
    expect(html).toContain('translate(calc(0 * 100cqw), calc(1 * 100cqh))');
    expect(html).toContain('container-type:size');
    const ease = `cubic-bezier(${EASE_SCENE.join(', ')})`;
    expect(html).toContain(`transition:transform ${AGENT_CURSOR_GLIDE_MS}ms ${ease}`);
    expect(AGENT_CURSOR_GLIDE_MS).toBe(600);
  });

  it('shows press pop/pulse only for a finite positive pressedAt', () => {
    const pressed = renderToStaticMarkup(
      <AgentCursorArrow fx={0.5} fy={0.5} pressedAt={1700000000000} />,
    );
    expect(pressed).toContain('cursor-press-pulse');
    expect(pressed).toContain('cursor-press-pop');
    for (const p of [0, -5, NaN, Infinity, -Infinity] as const) {
      const html = renderToStaticMarkup(<AgentCursorArrow fx={0.5} fy={0.5} pressedAt={p} />);
      expect(html, String(p)).not.toContain('cursor-press-pulse');
      expect(html, String(p)).not.toContain('cursor-press-pop');
    }
    const str = renderToStaticMarkup(
      <AgentCursorArrow fx={0.5} fy={0.5} pressedAt={'1700000000000' as unknown as number} />,
    );
    expect(str).not.toContain('cursor-press-pulse');
  });

  it('guards CSS.supports and gates all motion on reduced-motion (source)', () => {
    const src = read('src/components/AgentCursor.tsx');
    expect(src).toContain("CSS.supports('width: 1cqw')");
    expect(src).toMatch(/try \{[\s\S]*?CSS\.supports\('width: 1cqw'\)[\s\S]*?\} catch \{[\s\S]*?containerUnitsSupported = false/);
    expect(src).toMatch(/transition: reduceMotion \? 'none' : glide/);
    expect(src).toMatch(/pressKey !== null && !reduceMotion/);
    expect(src).not.toContain('setTimeout');
    expect(src).not.toContain('getBoundingClientRect');
  });
});

// ------------------------------------------------------------------ boot

interface BootEnv {
  classes: Set<string>;
  dataset: Record<string, string>;
  style: Record<string, string>;
}
function runBootScript(stored: string | null, opts: { storageThrows?: boolean; domThrows?: boolean } = {}): BootEnv {
  const html = read('index.html');
  const match = html.match(/<script>\s*([\s\S]*?)<\/script>/);
  expect(match, 'inline boot script').toBeTruthy();
  const classes = new Set<string>();
  const dataset: Record<string, string> = {};
  const style: Record<string, string> = {};
  const documentStub = {
    documentElement: {
      classList: {
        toggle: (cls: string, force?: boolean) => {
          if (opts.domThrows) throw new Error('dom unavailable');
          if (force) classes.add(cls); else classes.delete(cls);
        },
      },
      dataset,
      style,
    },
  };
  const localStorageStub = {
    getItem: () => {
      if (opts.storageThrows) throw new Error('storage unavailable');
      return stored;
    },
  };
  new Function('document', 'localStorage', match![1])(documentStub, localStorageStub);
  return { classes, dataset, style };
}

describe('platform2 boot — theme script validation and failure paths', () => {
  it('defaults corrupt/absent stored themes to dark without crashing', () => {
    for (const bad of [null, '', 'system', 'auto', 'blue', 'LIGHT', 'Dark', ' light', 'dark ']) {
      const env = runBootScript(bad);
      expect(env.dataset.theme, String(bad)).toBe('dark');
      expect(env.style.colorScheme, String(bad)).toBe('dark');
      expect([...env.classes].sort()).toEqual(['dark', 'theme-dark']);
    }
  });

  it('honours exact stored light/dark only', () => {
    expect(runBootScript('light').dataset.theme).toBe('light');
    expect(runBootScript('dark').dataset.theme).toBe('dark');
  });

  it('applies the dark default even when storage throws (catch path sets theme)', () => {
    const env = runBootScript('light', { storageThrows: true });
    expect(env.dataset.theme).toBe('dark');
    expect(env.style.colorScheme).toBe('dark');
    expect([...env.classes].sort()).toEqual(['dark', 'theme-dark']);
  });

  it('never throws when both storage and DOM writes fail', () => {
    expect(() => runBootScript(null, { storageThrows: true, domThrows: true })).not.toThrow();
    expect(() => runBootScript('dark', { domThrows: true })).not.toThrow();
  });

  it('runs the blocking theme script before fonts and the module entry', () => {
    const html = read('index.html');
    const bootAt = html.indexOf("localStorage.getItem('mark.theme')");
    expect(bootAt).toBeGreaterThan(-1);
    expect(bootAt).toBeLessThan(html.indexOf('fonts.googleapis.com/css2'));
    expect(bootAt).toBeLessThan(html.indexOf('/src/main.tsx'));
    expect(html.indexOf('background-color: #000')).toBeLessThan(html.indexOf('/src/main.tsx'));
  });

  it('keeps async font swap with noscript and #root Loading fallback', () => {
    const html = read('index.html');
    expect(html).toMatch(/rel="stylesheet"\s+media="print"\s+onload="this\.media='all'"/);
    expect(html).toMatch(/<noscript>\s*<link[^>]*fonts\.googleapis\.com\/css2/);
    expect(html).toContain('&display=swap');
    expect(html).toMatch(/<div id="root">\s*<div class="boot-fallback" role="status">Loading Mark…<\/div>/);
    expect(html).toMatch(/<noscript>[\s\S]*Mark needs JavaScript to run\./);
  });
});

describe('platform2 boot — main.tsx ordering, guard and recovery', () => {
  it('runs guarded initPerf() before createRoot/render', () => {
    const main = read('src/main.tsx');
    const initAt = main.indexOf('initPerf();');
    expect(initAt).toBeGreaterThan(-1);
    expect(main.indexOf('createRoot')).toBeGreaterThan(initAt);
    expect(main).toMatch(/try \{\s*initPerf\(\);\s*\} catch/);
  });

  it('wraps App in BootErrorBoundary whose Reload actually reloads', () => {
    const main = read('src/main.tsx');
    expect(main).toContain('class BootErrorBoundary extends React.Component');
    expect(main).toMatch(/<BootErrorBoundary>\s*<App \/>\s*<\/BootErrorBoundary>/);
    expect(main).toContain('window.location.reload()');
    expect(main).toContain('role="alert"');
  });

  it('restores the boot fallback if synchronous mounting throws', () => {
    const main = read('src/main.tsx');
    expect(main).toContain('rootEl.replaceChildren()');
    expect(main).toMatch(/try \{\s*ReactDOM\.createRoot\(rootEl\)\.render\(/);
    expect(main).toContain("fallback.className = 'boot-fallback'");
    expect(main).toContain('rootEl.replaceChildren(fallback)');
    expect(main).toContain('#root element not found');
  });
});