import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Token contrast + invariant contracts for src/styles/tokens.css.
// Ratios are computed from the actual token values: every translucent
// surface is composited over the theme --bg (the scene base), then the
// (possibly translucent) text color is composited over that surface and
// compared with WCAG relative-luminance contrast.
//
// Thresholds: primary = AAA body text (7:1), secondary = AA body text
// (4.5:1), tertiary = decorative/meta floor (2.3:1) — Mark's measured
// 30% rung is sub-AA by design and must never carry essential text.
// Hairlines are decorative separators (Mark measured 0.14/0.09 alpha);
// the focus ring and scrollbars are functional and held to 3:1+.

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

/** Contrast of a (translucent) text token rendered on a surface token. */
function textRatio(theme: Map<string, string>, textToken: string, surfaceToken: string): number {
  const surface = surfaceRGB(theme, surfaceToken);
  const text = parseColor(theme.get(textToken) ?? '');
  const fg = text[3] < 1 ? composite(text, surface) : ([text[0], text[1], text[2]] as RGB);
  return ratio(fg, surface);
}

const SURFACES = [
  '--bg',
  '--surface-secondary',
  '--bubble-agent-bg',
  '--bubble-user-bg',
  '--bubble-tuck-bg',
  '--composer-bg',
  '--thin-bg',
  '--regular-bg',
  '--regular-solid-bg',
  '--regular-opaque-bg',
  '--cell-bg',
  '--badge-bg',
  '--connector-cell-bg',
  '--overlay-surface',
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

describe('token text ramp contrast (computed from token values)', () => {
  it('keeps Mark measured dark rungs: secondary 50%, tertiary 30%', () => {
    const { dark } = themes();
    expect(alphaOf(dark, '--text-secondary')).toBeCloseTo(0.5, 5);
    expect(alphaOf(dark, '--text-tertiary')).toBeCloseTo(0.3, 5);
  });

  it('holds primary >= 7:1, secondary >= 4.5:1, tertiary >= 2.3:1 on every surface, both themes', () => {
    const { dark, light } = themes();
    for (const [name, theme] of [['dark', dark], ['light', light]] as const) {
      for (const surface of SURFACES) {
        const primary = textRatio(theme, '--text-primary', surface);
        const secondary = textRatio(theme, '--text-secondary', surface);
        const tertiary = textRatio(theme, '--text-tertiary', surface);
        expect(primary, name + ' primary on ' + surface).toBeGreaterThanOrEqual(7);
        expect(secondary, name + ' secondary on ' + surface).toBeGreaterThanOrEqual(4.5);
        expect(tertiary, name + ' tertiary on ' + surface).toBeGreaterThanOrEqual(2.3);
        // Hierarchy never inverts on any real surface.
        expect(primary, name + ' primary>secondary on ' + surface).toBeGreaterThan(secondary);
        expect(secondary, name + ' secondary>tertiary on ' + surface).toBeGreaterThan(tertiary);
      }
    }
  });

  it('keeps the named --text-N ramp monotonic with cross-theme alpha parity', () => {
    const { dark, light } = themes();
    const steps = ['--text-5', '--text-10', '--text-15', '--text-20', '--text-30', '--text-40', '--text-50', '--text-60', '--text-70', '--text-80', '--text-85', '--text-90'];
    for (const theme of [dark, light]) {
      const alphas = steps.map((s) => alphaOf(theme, s));
      for (let i = 1; i < alphas.length; i++) expect(alphas[i]).toBeGreaterThan(alphas[i - 1]);
    }
    for (const step of steps) {
      expect(Math.abs(alphaOf(dark, step) - alphaOf(light, step)), step + ' cross-theme delta').toBeLessThanOrEqual(0.05);
    }
  });

  it('declares color-scheme per theme', () => {
    const t = css();
    const darkBlock = /:root,\s*\.theme-dark,\s*\.dark\s*\{([^}]*)\}/.exec(t)?.[1] ?? '';
    const lightBlock = /\n\.theme-light\s*\{([^}]*)\}/.exec(t)?.[1] ?? '';
    expect(darkBlock).toContain('color-scheme: dark;');
    expect(lightBlock).toContain('color-scheme: light;');
  });
});

describe('inverted primary (no black-on-black trap)', () => {
  it('pairs fill-primary with a >= 10:1 on-color, both themes', () => {
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      const fill = parseColor(theme.get('--fill-primary') ?? '') as RGB;
      for (const onToken of ['--fill-primary-on', '--text-primary-on']) {
        const on = parseColor(theme.get(onToken) ?? '');
        const fg = on[3] < 1 ? composite(on, fill) : ([on[0], on[1], on[2]] as RGB);
        expect(ratio(fg, fill), onToken + ' on --fill-primary').toBeGreaterThanOrEqual(10);
      }
      // Secondary text on the primary pill also stays AA.
      expect(textRatio(theme, '--text-secondary-on', '--fill-primary')).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('hairline strokes', () => {
  it('keeps identical stroke alphas across themes, primary > secondary, composer >= primary', () => {
    const { dark, light } = themes();
    for (const token of ['--stroke-primary', '--stroke-secondary', '--stroke-composer', '--stroke-primary-on']) {
      expect(alphaOf(dark, token), token + ' dark alpha').toBeCloseTo(alphaOf(light, token), 5);
    }
    for (const theme of [dark, light]) {
      expect(alphaOf(theme, '--stroke-primary')).toBeGreaterThan(alphaOf(theme, '--stroke-secondary'));
      expect(alphaOf(theme, '--stroke-composer')).toBeGreaterThanOrEqual(alphaOf(theme, '--stroke-primary'));
      // Decorative hairline floor against the scene base (Mark restraint:
      // the 0.14 rung measures ~1.34:1; it must not fade below that).
      const stroke = parseColor(theme.get('--stroke-primary') ?? '');
      const bg = parseColor(theme.get('--bg') ?? '') as RGB;
      expect(ratio(composite(stroke, bg), bg)).toBeGreaterThanOrEqual(1.3);
    }
  });
});

describe('focus rings', () => {
  it('uses a dedicated >= 3:1 focus-ring token on 2px solid both themes', () => {
    const { dark, light } = themes();
    const t = css();
    expect(t).toContain(':focus-visible:not(input):not(textarea):not([contenteditable="true"]) {\n  outline: 2px solid var(--focus-ring);\n  outline-offset: 2px;\n}');
    for (const theme of [dark, light]) {
      for (const surface of ['--bg', '--regular-bg', '--composer-bg', '--bubble-agent-bg'] as const) {
        expect(textRatio(theme, '--focus-ring', surface), '--focus-ring on ' + surface).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('gives the range slider (excluded input) its own visible focus ring', () => {
    const t = css();
    expect(t).toContain('.mark-range:focus-visible {\n  outline: 2px solid var(--focus-ring);\n  outline-offset: 2px;\n}');
  });

  it('renders range thumbs opposite-filled with a solid opposite border (visible on both track halves)', () => {
    const t = css();
    expect(t).toContain('background: var(--fill-primary);\n  border: 1px solid var(--fill-primary-on);');
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      const border = parseColor(theme.get('--fill-primary-on') ?? '') as RGB;
      const fill = parseColor(theme.get('--fill-primary') ?? '') as RGB;
      expect(ratio(border, fill)).toBeGreaterThanOrEqual(10);
    }
  });
});

describe('scrollbars', () => {
  it('holds rest >= 2.8:1 and hover >= 4:1 against --bg and --regular-bg, both themes', () => {
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      for (const surface of ['--bg', '--regular-bg'] as const) {
        const rest = textRatio(theme, '--scrollbar-thumb', surface);
        const hover = textRatio(theme, '--scrollbar-thumb-hover', surface);
        expect(rest, 'thumb rest on ' + surface).toBeGreaterThanOrEqual(2.8);
        expect(hover, 'thumb hover on ' + surface).toBeGreaterThanOrEqual(4);
        expect(hover).toBeGreaterThan(rest);
      }
    }
  });

  it('wires the tokens into webkit + Firefox scrollbar styling at 6px, keeping chat scrollbars hidden', () => {
    const t = css();
    expect(t).toContain('background: var(--scrollbar-thumb);');
    expect(t).toContain('background: var(--scrollbar-thumb-hover);');
    expect(t).toContain('scrollbar-color: var(--scrollbar-thumb) transparent;');
    expect(t).toContain('.mark-scroll::-webkit-scrollbar {\n  width: 6px;\n  height: 6px;\n}');
    expect(t).toContain("html:has([data-active-tab='chat'])");
    expect(t).toContain('scrollbar-width: none;');
  });
});

describe('status colors used as text', () => {
  it('keeps system-green / system-orange / color-attention >= 4.5:1 on --bg, --regular-bg, --surface-secondary', () => {
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      for (const token of ['--system-green', '--system-orange', '--color-attention']) {
        for (const surface of ['--bg', '--regular-bg', '--surface-secondary'] as const) {
          expect(textRatio(theme, token, surface), token + ' on ' + surface).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe('overlay surface', () => {
  it('gives .surface-overlay its token background and primary text stays >= 7:1 on it', () => {
    const t = css();
    expect(t).toContain('.surface-overlay {\n  background-color: var(--overlay-surface);');
    const { dark, light } = themes();
    for (const theme of [dark, light]) {
      expect(textRatio(theme, '--text-primary', '--overlay-surface')).toBeGreaterThanOrEqual(7);
    }
  });
});

describe('reduced motion + transparency', () => {
  it('stills every tokens.css animation under prefers-reduced-motion and the perf-reduce-motion class', () => {
    const t = css();
    const mediaAt = t.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    expect(mediaAt).toBeGreaterThan(-1);
    const perfAt = t.indexOf('html.perf-reduce-motion .mark-bubble-in');
    expect(perfAt).toBeGreaterThan(-1);
    const mediaBlock = t.slice(mediaAt, perfAt);
    const perfBlock = t.slice(perfAt);
    expect(mediaBlock).toContain('animation: none;');
    for (const cls of ANIMATED_CLASSES) {
      expect(mediaBlock, cls + ' in media block').toContain('.' + cls);
      expect(perfBlock, cls + ' in perf block').toContain('html.perf-reduce-motion .' + cls);
    }
    // Frozen sweep graphics must disappear, not park mid-panel.
    expect(css()).toContain('.mark-shimmer-surface::after { animation: none; opacity: 0; }');
    expect(css()).toContain('html.perf-reduce-motion .mark-shimmer-band { opacity: 0; }');
    // Press-scale feedback is motion too.
    expect(mediaBlock).toContain('.press-scale:active:not(:disabled)');
    expect(mediaBlock).toContain('transform: none;');
  });

  it('keeps the no-preference guards for decorative one-shot animations', () => {
    const t = css();
    expect(t).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(t).toContain('.mark-work-tiles');
    expect(t).toContain('.composer-surprise');
  });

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
      '--overlay-surface: var(--regular-opaque-bg);',
    ]) {
      expect(block, redefined).toContain(redefined);
    }
    expect(block).toContain('backdrop-filter: none;');
    expect(block).toContain('[data-feather-blur]');
  });

  it('drops the feather backdrop blur on the low perf tier (no backdrop-filter there)', () => {
    const t = css();
    expect(t).toContain("html[data-perf='low'] [data-feather-blur]");
    expect(t).toContain("html[data-perf='low'] .lite-blur");
  });

  it('keeps the shared scene clock and mode crossfade tokens', () => {
    const t = css();
    expect(t).toContain('--dur-scene: .2s;');
    expect(t).toContain('--mode-dur: .8s;');
    expect(t).toContain('--mode-ease: cubic-bezier(0.45, 0, 0.55, 1);');
  });
});
