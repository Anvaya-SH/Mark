import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Round-2 token contracts for src/styles/tokens.css.
// Contrast ratios are COMPUTED from the actual token values: translucent
// surfaces are composited over the theme --bg, then the (translucent) text
// token is composited over that surface and compared with WCAG luminance.
//
// Dec-14 fix under re-verification here: light --text-secondary alpha
// .55 -> .62 (>= 4.84:1 over the darkest real light surface) and
// --text-tertiary .35 -> .40 (>= 2.51:1). Dark ramp is LOCKED to Mark's
// measured values (primary rgb(247,248,250), secondary 50%, tertiary 30%)
// and must not move in this round.

function css(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/styles/tokens.css'), 'utf8');
}

type RGBA = [number, number, number, number];
type RGB = [number, number, number];

function parseColor(value: string): RGBA {
  const v = value.trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(v);
  if (hex) {
    const h = hex[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const fn = /^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[,/ ]+([\d.]+))?\)$/.exec(v);
  if (!fn) throw new Error('unparseable color: ' + v);
  return [Number(fn[1]), Number(fn[2]), Number(fn[3]), fn[4] === undefined ? 1 : Number(fn[4])];
}

function parseTheme(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
  return out;
}

function themes(): { dark: Map<string, string>; light: Map<string, string> } {
  const t = css();
  const darkBlock = /:root,\s*\.theme-dark,\s*\.dark\s*\{([^}]*)\}/.exec(t)?.[1];
  const lightBlock = /\n\.theme-light\s*\{([^}]*)\}/.exec(t)?.[1];
  if (!darkBlock || !lightBlock) throw new Error('theme blocks not found');
  return { dark: parseTheme(darkBlock), light: parseTheme(lightBlock) };
}

function alphaOf(theme: Map<string, string>, token: string): number {
  return parseColor(theme.get(token) ?? '')[3];
}

function composite(fg: RGBA, bg: RGB): RGB {
  const a = fg[3];
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a)];
}

function luminance(rgb: RGB): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
}

function ratio(a: RGB, b: RGB): number {
  const [hi, lo] = luminance(a) >= luminance(b) ? [luminance(a), luminance(b)] : [luminance(b), luminance(a)];
  return (hi + 0.05) / (lo + 0.05);
}

function surfaceRGB(theme: Map<string, string>, token: string): RGB {
  const bg = parseColor(theme.get('--bg') ?? '') as RGB;
  const c = parseColor(theme.get(token) ?? '');
  return c[3] < 1 ? composite(c, bg) : ([c[0], c[1], c[2]] as RGB);
}

function textRatio(theme: Map<string, string>, colorToken: string, surfaceToken: string): number {
  const surface = surfaceRGB(theme, surfaceToken);
  const color = parseColor(theme.get(colorToken) ?? '');
  const fg = color[3] < 1 ? composite(color, surface) : ([color[0], color[1], color[2]] as RGB);
  return ratio(fg, surface);
}

// Real light surfaces: opaque bases plus every translucent fill composited
// over --bg (white). --surface-secondary (#eef1f7) is the darkest of these
// and sets the Dec-14 minima (secondary 4.84:1, tertiary 2.51:1).
const LIGHT_SURFACES = [
  '--bg',
  '--surface-secondary',
  '--regular-bg',
  '--regular-solid-bg',
  '--regular-opaque-bg',
  '--cell-bg',
  '--composer-bg',
  '--thin-bg',
  '--bubble-agent-bg',
  '--bubble-user-bg',
  '--bubble-tuck-bg',
  '--badge-bg',
  '--connector-cell-bg',
  '--overlay-surface',
  '--accent-fill-paper',
] as const;

const ANIMATED_CLASSES = [
  'mark-bubble-in',
  'mark-view-in',
  'mark-orb-float',
  'mark-shimmer-band',
  'mark-popover-in',
  'mark-pill-slide',
  'mark-panel-reveal',
  'mark-shimmer-pulse',
  'mark-wave-bar',
  'mark-typing-dot',
  'mark-thinking-shimmer',
  'mark-text-shimmer',
  'mark-circle-spin',
  'mark-circle-arc',
  'cursor-press-pulse',
  'cursor-press-pop',
] as const;

describe('dark text ramp is locked to Mark measured values', () => {
  it('keeps dark primary/secondary/tertiary byte-identical (247,248,250 / 245,245,247 @ .5 / .3)', () => {
    const { dark } = themes();
    expect(dark.get('--text-primary')).toBe('rgb(247, 248, 250)');
    expect(dark.get('--text-secondary')).toBe('rgba(245, 245, 247, 0.5)');
    expect(dark.get('--text-tertiary')).toBe('rgba(245, 245, 247, 0.3)');
    expect(alphaOf(dark, '--text-secondary')).toBeCloseTo(0.5, 5);
    expect(alphaOf(dark, '--text-tertiary')).toBeCloseTo(0.3, 5);
  });
});

describe('light text ramp contrast over real light surfaces (Dec-14 fix)', () => {
  it('keeps the Dec-14 light alphas: secondary .62, tertiary .40', () => {
    const { light } = themes();
    expect(light.get('--text-secondary')).toBe('rgba(18, 22, 32, 0.62)');
    expect(light.get('--text-tertiary')).toBe('rgba(18, 22, 32, 0.4)');
    expect(alphaOf(light, '--text-secondary')).toBeCloseTo(0.62, 5);
    expect(alphaOf(light, '--text-tertiary')).toBeCloseTo(0.4, 5);
  });

  it('holds light secondary >= 4.5:1 on every real light surface', () => {
    const { light } = themes();
    for (const surface of LIGHT_SURFACES) {
      const r = textRatio(light, '--text-secondary', surface);
      expect(r, 'light secondary on ' + surface + ' = ' + r.toFixed(2) + ':1').toBeGreaterThanOrEqual(4.5);
    }
  });

  it('holds light tertiary >= 2.5:1 on every real light surface (large/meta text only)', () => {
    const { light } = themes();
    for (const surface of LIGHT_SURFACES) {
      const r = textRatio(light, '--text-tertiary', surface);
      expect(r, 'light tertiary on ' + surface + ' = ' + r.toFixed(2) + ':1').toBeGreaterThanOrEqual(2.5);
    }
  });

  it('keeps the minima on the darkest light surface (--surface-secondary)', () => {
    const { light } = themes();
    const sec = textRatio(light, '--text-secondary', '--surface-secondary');
    const ter = textRatio(light, '--text-tertiary', '--surface-secondary');
    // Dec-14 measured minima were 4.84:1 / 2.51:1 on this surface.
    expect(sec, 'secondary on --surface-secondary = ' + sec.toFixed(2) + ':1').toBeGreaterThanOrEqual(4.84);
    expect(ter, 'tertiary on --surface-secondary = ' + ter.toFixed(2) + ':1').toBeGreaterThanOrEqual(2.51);
    expect(sec).toBeGreaterThan(ter);
  });

  it('keeps light primary >= 7:1 and ramp order on every light surface', () => {
    const { light } = themes();
    for (const surface of LIGHT_SURFACES) {
      const p = textRatio(light, '--text-primary', surface);
      const s = textRatio(light, '--text-secondary', surface);
      const t = textRatio(light, '--text-tertiary', surface);
      expect(p, 'primary on ' + surface).toBeGreaterThanOrEqual(7);
      expect(p).toBeGreaterThan(s);
      expect(s).toBeGreaterThan(t);
    }
  });
});

describe('--focus-ring token', () => {
  it('exists in both themes at solid strength (.9 alpha)', () => {
    const { dark, light } = themes();
    expect(dark.get('--focus-ring')).toBe('rgba(255, 255, 255, 0.9)');
    expect(light.get('--focus-ring')).toBe('rgba(18, 22, 32, 0.9)');
  });

  it('holds >= 3:1 on --bg/--regular-bg/--composer-bg/--bubble-agent-bg in both themes', () => {
    const { dark, light } = themes();
    for (const [name, theme] of [['dark', dark], ['light', light]] as const) {
      for (const surface of ['--bg', '--regular-bg', '--composer-bg', '--bubble-agent-bg'] as const) {
        const r = textRatio(theme, '--focus-ring', surface);
        expect(r, name + ' focus-ring on ' + surface + ' = ' + r.toFixed(2) + ':1').toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('is the single outline source: global :focus-visible and .mark-range:focus-visible', () => {
    const t = css();
    expect(t).toContain(':focus-visible:not(input):not(textarea):not([contenteditable="true"]) {\n  outline: 2px solid var(--focus-ring);\n  outline-offset: 2px;\n}');
    expect(t).toContain('.mark-range:focus-visible {\n  outline: 2px solid var(--focus-ring);\n  outline-offset: 2px;\n}');
    expect(t.split('var(--focus-ring)').length - 1).toBe(2);
  });
});

describe('scrollbar tokens (thin, theme-aware)', () => {
  it('declares rest/hover thumb tokens in both themes, hover stronger than rest', () => {
    const { dark, light } = themes();
    expect(dark.get('--scrollbar-thumb')).toBe('rgba(255, 255, 255, 0.38)');
    expect(dark.get('--scrollbar-thumb-hover')).toBe('rgba(255, 255, 255, 0.5)');
    expect(light.get('--scrollbar-thumb')).toBe('rgba(18, 22, 32, 0.45)');
    expect(light.get('--scrollbar-thumb-hover')).toBe('rgba(18, 22, 32, 0.58)');
    for (const theme of [dark, light]) {
      expect(alphaOf(theme, '--scrollbar-thumb-hover')).toBeGreaterThan(alphaOf(theme, '--scrollbar-thumb'));
    }
  });

  it('holds rest >= 2.8:1 and hover >= 4:1 on --bg and --regular-bg, both themes', () => {
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      for (const surface of ['--bg', '--regular-bg'] as const) {
        const rest = textRatio(theme, '--scrollbar-thumb', surface);
        const hover = textRatio(theme, '--scrollbar-thumb-hover', surface);
        expect(rest, 'thumb rest on ' + surface + ' = ' + rest.toFixed(2) + ':1').toBeGreaterThanOrEqual(2.8);
        expect(hover, 'thumb hover on ' + surface + ' = ' + hover.toFixed(2) + ':1').toBeGreaterThanOrEqual(4);
        expect(hover).toBeGreaterThan(rest);
      }
    }
  });

  it('wires tokens into .mark-scroll (Firefox thin + WebKit 6px), chat scrollbars hidden', () => {
    const t = css();
    expect(t).toContain('.mark-scroll {\n  scrollbar-width: thin;\n  scrollbar-color: var(--scrollbar-thumb) transparent;\n}');
    expect(t).toContain('.mark-scroll::-webkit-scrollbar {\n  width: 6px;\n  height: 6px;\n}');
    expect(t).toContain('background: var(--scrollbar-thumb);');
    expect(t).toContain('background: var(--scrollbar-thumb-hover);');
    expect(t).toContain('scrollbar-width: none;');
  });
});

describe('range thumb token colours (no hardcoded colour literals)', () => {
  it('paints webkit + moz thumbs from --fill-primary / --fill-primary-on / --range-thumb-shadow', () => {
    const t = css();
    const webkit = t.slice(t.indexOf('.mark-range::-webkit-slider-thumb'));
    const moz = t.slice(t.indexOf('.mark-range::-moz-range-thumb'));
    for (const block of [webkit.split('}')[0], moz.split('}')[0]]) {
      expect(block).toContain('background: var(--fill-primary);');
      expect(block).toContain('border: 1px solid var(--fill-primary-on);');
      expect(block).toContain('box-shadow: var(--range-thumb-shadow);');
      // No raw colour literal inside the thumb rules themselves.
      expect(block).not.toMatch(/rgba?\(|#[0-9a-fA-F]{3,8}\b/);
    }
    expect(t).toContain('--range-thumb-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);');
  });

  it('keeps thumb border vs fill >= 10:1 in both themes (visible on both track halves)', () => {
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      const border = parseColor(theme.get('--fill-primary-on') ?? '') as RGB;
      const fill = parseColor(theme.get('--fill-primary') ?? '') as RGB;
      expect(ratio(border, fill)).toBeGreaterThanOrEqual(10);
    }
  });
});

describe('surface-overlay token correctness', () => {
  it('keeps normal overlay translucent in both themes (neither opaque nor clear)', () => {
    const { dark, light } = themes();
    expect(alphaOf(dark, '--overlay-surface')).toBeGreaterThan(0);
    expect(alphaOf(dark, '--overlay-surface')).toBeLessThan(1);
    expect(alphaOf(light, '--overlay-surface')).toBeGreaterThan(0);
    expect(alphaOf(light, '--overlay-surface')).toBeLessThan(1);
    expect(alphaOf(dark, '--overlay-surface')).toBeCloseTo(0.9, 5);
    expect(alphaOf(light, '--overlay-surface')).toBeCloseTo(0.94, 5);
  });

  it('backs .surface-overlay with the token and keeps primary >= 7:1 on it', () => {
    const t = css();
    expect(t).toContain('.surface-overlay {\n  background-color: var(--overlay-surface);');
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      expect(textRatio(theme, '--text-primary', '--overlay-surface')).toBeGreaterThanOrEqual(7);
    }
  });
});

describe('reduced motion completeness', () => {
  it('stills every tokens.css animation under both prefers-reduced-motion and perf-reduce-motion', () => {
    const t = css();
    const mediaAt = t.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    const perfAt = t.indexOf('html.perf-reduce-motion .mark-bubble-in');
    expect(mediaAt).toBeGreaterThan(-1);
    expect(perfAt).toBeGreaterThan(-1);
    const mediaBlock = t.slice(mediaAt, perfAt);
    const perfBlock = t.slice(perfAt);
    expect(mediaBlock).toContain('animation: none;');
    for (const cls of ANIMATED_CLASSES) {
      expect(mediaBlock, cls + ' in media block').toContain('.' + cls);
      expect(perfBlock, cls + ' in perf block').toContain('html.perf-reduce-motion .' + cls);
    }
    expect(t).toContain('.mark-shimmer-surface::after { animation: none; opacity: 0; }');
    expect(t).toContain('html.perf-reduce-motion .mark-shimmer-surface::after { animation: none; opacity: 0; }');
    expect(mediaBlock).toContain('.press-scale:active:not(:disabled)');
    expect(mediaBlock).toContain('transform: none;');
  });

  it('also stills the ._19hvse3 row hover transition in both reduced-motion blocks', () => {
    const t = css();
    const mediaAt = t.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    const perfAt = t.indexOf('html.perf-reduce-motion .mark-bubble-in');
    const mediaBlock = t.slice(mediaAt, perfAt);
    const perfBlock = t.slice(perfAt);
    expect(mediaBlock).toContain('._19hvse3');
    expect(perfBlock).toContain('html.perf-reduce-motion ._19hvse3');
  });

  it('keeps no-preference guards on decorative one-shot animations', () => {
    const t = css();
    expect(t).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(t).toContain('.mark-work-tiles');
    expect(t).toContain('.composer-surprise');
  });
});

describe('reduced transparency + low tier (glass falls back, no backdrop-filter)', () => {
  it('solidifies translucent surfaces and drops backdrop blur under prefers-reduced-transparency', () => {
    const t = css();
    const at = t.lastIndexOf('@media (prefers-reduced-transparency: reduce)');
    expect(at).toBeGreaterThan(-1);
    const block = t.slice(at);
    for (const redefined of [
      '--regular-bg: var(--regular-opaque-bg);',
      '--thin-bg: var(--regular-opaque-bg);',
      '--composer-bg: var(--regular-opaque-bg);',
      '--bubble-user-bg: var(--bubble-tuck-bg);',
      '--bubble-agent-bg: var(--bubble-tuck-bg);',
      '--cell-bg: var(--surface-secondary);',
      '--connector-cell-bg: var(--surface-secondary);',
      '--badge-bg: var(--regular-opaque-bg);',
      '--rail-scrim: var(--regular-solid-bg);',
      '--overlay-surface: var(--regular-opaque-bg);',
    ]) {
      expect(block, redefined).toContain(redefined);
    }
    expect(block).toContain('.lite-blur');
    expect(block).toContain('[data-feather-blur]');
    expect(block).toContain('.creating-panel-stage-blur');
    expect(block).toContain('backdrop-filter: none;');
  });

  it('drops backdrop-filter on the low tier for every backdrop blur in this file', () => {
    const t = css();
    expect(t).toContain("html[data-perf='low'] .lite-blur {\n  -webkit-backdrop-filter: none;\n  backdrop-filter: none;\n}");
    expect(t).toContain("html[data-perf='low'] [data-feather-blur] {\n  -webkit-backdrop-filter: none;\n  backdrop-filter: none;\n}");
    // Regression pin: the stage-blur low rule previously kept its base
    // backdrop-filter blur(10px) (only the filter property was reduced),
    // violating the low tier no-backdrop-filter contract.
    expect(t).toContain("html[data-perf='low'] .creating-panel-stage-blur {\n  filter: blur(8px);\n  -webkit-backdrop-filter: none;\n  backdrop-filter: none;\n}");
  });
});

describe('shared scene clock', () => {
  it('keeps the 200ms scene clock and .8s mode crossfade tokens', () => {
    const t = css();
    expect(t).toContain('--dur-scene: .2s;');
    expect(t).toContain('--mode-dur: .8s;');
    expect(t).toContain('--mode-ease: cubic-bezier(0.45, 0, 0.55, 1);');
  });
});
