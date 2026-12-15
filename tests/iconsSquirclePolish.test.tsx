import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import * as Icons from '../src/components/MarkIcons';
import {
  MarkBackIcon,
  MarkCheckIcon,
  MarkCircleLoader,
  MarkCloseIcon,
  MarkScrollDownIcon,
  MarkSparkleIcon,
} from '../src/components/MarkIcons';
import { generateSquirclePath, generateSquircleRingPath } from '../src/lib/squircle';

function attr(html: string, name: string): string | undefined {
  const m = html.match(new RegExp(name + '="([^"]*)"'));
  return m ? m[1] : undefined;
}

function classTokens(html: string): string[] {
  return (attr(html, 'class') ?? '').split(/\s+/).filter(Boolean);
}

const glyphIcons = Object.entries(Icons)
  .filter(([name, component]) => name.endsWith('Icon') && typeof component === 'function')
  .sort(([a], [b]) => a.localeCompare(b));

describe('MarkIcons — uniform 16-unit box, no layout shift on swap', () => {
  it('exports the full 30-glyph set', () => {
    expect(glyphIcons.length).toBe(30);
  });

  it('renders every glyph at 16x16 with the 0 0 16 16 viewBox, shrink-0 and focusable=false', () => {
    for (const [name, Component] of glyphIcons) {
      const C = Component as React.FC<Icons.MarkIconProps>;
      const html = renderToStaticMarkup(<C />);
      expect(attr(html, 'width'), name).toBe('16');
      expect(attr(html, 'height'), name).toBe('16');
      expect(attr(html, 'viewBox'), name).toBe('0 0 16 16');
      expect(attr(html, 'data-slot'), name).toBe('icon');
      expect(attr(html, 'focusable'), name).toBe('false');
      expect(classTokens(html), name).toContain('shrink-0');
    }
  });

  it('keeps data-scroll-down-icon on the scroll-down glyph only', () => {
    expect(renderToStaticMarkup(<MarkScrollDownIcon />)).toContain('data-scroll-down-icon="true"');
    expect(renderToStaticMarkup(<MarkCheckIcon />)).not.toContain('data-scroll-down-icon');
  });

  it('gives Check/Close/Sparkle swaps at the same size an identical box', () => {
    const box = (html: string) =>
      [attr(html, 'width'), attr(html, 'height'), attr(html, 'viewBox'), classTokens(html).join(' ')].join('|');
    const expected = box(renderToStaticMarkup(<MarkCheckIcon size={14} />));
    expect(box(renderToStaticMarkup(<MarkCloseIcon size={14} />))).toBe(expected);
    expect(box(renderToStaticMarkup(<MarkSparkleIcon size={14} />))).toBe(expected);
    expect(attr(renderToStaticMarkup(<MarkCheckIcon size={14} />), 'width')).toBe('14');
  });

  it('preserves fractional sizes and caller className', () => {
    const html = renderToStaticMarkup(<MarkCheckIcon size={15.5} className="text-emerald-600" />);
    expect(attr(html, 'width')).toBe('15.5');
    expect(attr(html, 'height')).toBe('15.5');
    expect(classTokens(html)).toContain('text-emerald-600');
    expect(classTokens(html)).toContain('shrink-0');
  });

  it('falls back to 16 for size 0, negative, NaN and Infinity instead of collapsing', () => {
    for (const size of [0, -4, NaN, Infinity, -Infinity]) {
      const html = renderToStaticMarkup(<MarkCheckIcon size={size} />);
      expect(attr(html, 'width'), String(size)).toBe('16');
      expect(attr(html, 'height'), String(size)).toBe('16');
    }
  });

  it('ignores caller width/height/viewBox overrides that would distort or crop the glyph', () => {
    const html = renderToStaticMarkup(
      <MarkCheckIcon size={14} width={99} height={7} viewBox="0 0 24 24" fill="red" />
    );
    expect(attr(html, 'width')).toBe('14');
    expect(attr(html, 'height')).toBe('14');
    expect(attr(html, 'viewBox')).toBe('0 0 16 16');
    expect(attr(html, 'fill')).toBe('none');
  });
});

describe('MarkIcons — aria-hidden correctness', () => {
  it('hides decorative glyphs from assistive tech by default', () => {
    const html = renderToStaticMarkup(<MarkCheckIcon />);
    expect(attr(html, 'aria-hidden')).toBe('true');
    expect(attr(html, 'role')).toBeUndefined();
    expect(attr(html, 'aria-label')).toBeUndefined();
  });

  it('cannot be un-hidden by a caller aria-hidden={false} on a decorative glyph', () => {
    const html = renderToStaticMarkup(<MarkCloseIcon aria-hidden={false} />);
    expect(attr(html, 'aria-hidden')).toBe('true');
  });

  it('exposes role="img" and drops aria-hidden when an accessible name is supplied', () => {
    const labelled = renderToStaticMarkup(<MarkCheckIcon aria-label="Done" />);
    expect(attr(labelled, 'role')).toBe('img');
    expect(attr(labelled, 'aria-label')).toBe('Done');
    expect(attr(labelled, 'aria-hidden')).toBeUndefined();

    const byRef = renderToStaticMarkup(<MarkCheckIcon aria-labelledby="done-label" />);
    expect(attr(byRef, 'role')).toBe('img');
    expect(attr(byRef, 'aria-labelledby')).toBe('done-label');
    expect(attr(byRef, 'aria-hidden')).toBeUndefined();
  });

  it('treats a blank aria-label as decorative', () => {
    const html = renderToStaticMarkup(<MarkCheckIcon aria-label="  " />);
    expect(attr(html, 'aria-hidden')).toBe('true');
    expect(attr(html, 'role')).toBeUndefined();
  });

  it('keeps an explicit caller role when labelled', () => {
    const html = renderToStaticMarkup(<MarkBackIcon aria-label="Back" role="button" />);
    expect(attr(html, 'role')).toBe('button');
    expect(attr(html, 'aria-hidden')).toBeUndefined();
  });
});

describe('MarkCircleLoader — named spinner, decorative when unlabelled', () => {
  it('defaults to a labelled 16x16 img spinner', () => {
    const html = renderToStaticMarkup(<MarkCircleLoader />);
    expect(attr(html, 'width')).toBe('16');
    expect(attr(html, 'height')).toBe('16');
    expect(attr(html, 'viewBox')).toBe('0 0 100 100');
    expect(attr(html, 'role')).toBe('img');
    expect(attr(html, 'aria-label')).toBe('Working');
    expect(attr(html, 'aria-hidden')).toBeUndefined();
    expect(attr(html, 'focusable')).toBe('false');
    expect(classTokens(html)).toContain('shrink-0');
  });

  it('honours size/label/className and falls back to 16 for invalid sizes', () => {
    const html = renderToStaticMarkup(<MarkCircleLoader size={20} label="Thinking" className="opacity-60" />);
    expect(attr(html, 'width')).toBe('20');
    expect(attr(html, 'aria-label')).toBe('Thinking');
    expect(classTokens(html)).toContain('opacity-60');

    for (const size of [0, -1, NaN, Infinity]) {
      expect(attr(renderToStaticMarkup(<MarkCircleLoader size={size} />), 'width')).toBe('16');
    }
  });

  it('hides itself when given a blank label instead of an unnamed img', () => {
    const html = renderToStaticMarkup(<MarkCircleLoader label="" />);
    expect(attr(html, 'aria-hidden')).toBe('true');
    expect(attr(html, 'role')).toBeUndefined();
    expect(attr(html, 'aria-label')).toBeUndefined();
  });
});

describe('squircle — sane geometry unchanged', () => {
  it('keeps the measured 320x120 r22 continuous-corner path', () => {
    const p = generateSquirclePath(0, 0, 320, 120, 22);
    expect(p.startsWith('M 33.63 0')).toBe(true);
    expect(p).toContain(' A ');
    expect(p).toContain(' C ');
    expect(p.endsWith('Z')).toBe(true);
  });

  it('keeps the ring as outer + 1px-inset inner subpaths', () => {
    const ring = generateSquircleRingPath(320, 120, 22, 1);
    expect(ring.split('M ').length).toBe(3);
    expect(generateSquircleRingPath(100, 100, 20, 1)).toContain('M 30.04 1');
  });
});

describe('squircle — radius edge cases (0 / tiny / huge)', () => {
  const rect = 'M 0 0 h 100 v 100 h -100 Z';

  it('returns the plain rect for zero, negative and sub-pixel radii', () => {
    for (const r of [0, -5, -Infinity, 0.4, 0.5]) {
      expect(generateSquirclePath(0, 0, 100, 100, r), String(r)).toBe(rect);
    }
  });

  it('keeps r=0.51 curved (threshold is <= 0.5)', () => {
    const p = generateSquirclePath(0, 0, 100, 100, 0.51);
    expect(p).not.toBe(rect);
    expect(p).toContain(' A 0.51 0.51 ');
  });

  it('clamps huge and infinite radii to half the smaller side', () => {
    const half = generateSquirclePath(0, 0, 100, 100, 50);
    expect(generateSquirclePath(0, 0, 100, 100, 1e9)).toBe(half);
    expect(generateSquirclePath(0, 0, 100, 100, Infinity)).toBe(half);
    expect(half.startsWith('M 50 0')).toBe(true);
    // Wide/thin boxes clamp on the short side, not the long one.
    expect(generateSquirclePath(0, 0, 1000, 10, 500)).toBe(generateSquirclePath(0, 0, 1000, 10, 5));
  });

  it('treats a NaN radius as square instead of emitting NaN tokens', () => {
    expect(generateSquirclePath(0, 0, 100, 100, NaN)).toBe(rect);
  });
});

describe('squircle — non-finite / degenerate boxes', () => {
  it('returns empty for non-positive or non-finite w/h', () => {
    for (const [w, h] of [[0, 100], [100, 0], [-5, 100], [100, -5], [NaN, 100], [100, NaN], [Infinity, 100], [100, Infinity]] as const) {
      expect(generateSquirclePath(0, 0, w, h, 10), `${w}x${h}`).toBe('');
    }
  });

  it('returns empty for non-finite origins and overflowing extents', () => {
    expect(generateSquirclePath(NaN, 0, 100, 100, 10)).toBe('');
    expect(generateSquirclePath(0, Infinity, 100, 100, 10)).toBe('');
    expect(generateSquirclePath(1e308, 0, 1e308, 100, 10)).toBe('');
  });

  it('never emits -0 tokens', () => {
    expect(generateSquirclePath(-0.001, -0.001, 10, 10, 0)).toBe('M 0 0 h 10 v 10 h -10 Z');
    expect(generateSquirclePath(-0.004, 0, 100, 100, 10)).not.toMatch(/(^| )-0( |$)/);
  });

  it('keeps every number finite and in-bounds across a size/radius sweep', () => {
    const sizes = [0.6, 1.1, 2, 3, 10, 24, 100, 320];
    const radii = [0, 0.4, 0.5, 0.51, 1, 5, 12, 50, 1e6, Infinity, NaN, -3];
    const failures: string[] = [];
    for (const w of sizes) {
      for (const h of sizes) {
        for (const r of radii) {
          const p = generateSquirclePath(0, 0, w, h, r);
          const label = `${w}x${h} r=${r}`;
          if (/NaN|Infinity/.test(p)) failures.push(`${label}: non-finite token`);
          if (!p.startsWith('M ')) failures.push(`${label}: no M`);
          if (!p.endsWith('Z')) failures.push(`${label}: no Z`);
          const nums = [...p.matchAll(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)].map((m) => parseFloat(m[0]));
          if (nums.length === 0) failures.push(`${label}: no numbers`);
          // Rect paths use relative h/v offsets (negative by design); curved
          // paths are absolute and must stay inside the box.
          const isRect = p.includes(' h ');
          const hi = Math.max(w, h) + 0.011;
          for (const n of nums) {
            if (!Number.isFinite(n)) failures.push(`${label}: non-finite ${n}`);
            if (!isRect && n < -0.011) failures.push(`${label}: below box ${n}`);
            if (n > hi) failures.push(`${label}: above box ${n} > ${hi}`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

describe('squircle ring — stroke edge cases', () => {
  const outer = generateSquirclePath(0, 0, 100, 100, 20);

  it('returns only the outer path for zero, negative, NaN and oversized strokes', () => {
    for (const sw of [0, -1, -Infinity, NaN, Infinity, 50, 60]) {
      const ring = generateSquircleRingPath(100, 100, 20, sw);
      expect(ring, String(sw)).toBe(outer);
      expect(ring, String(sw)).not.toMatch(/NaN|Infinity|-1 | 101/);
    }
  });

  it('does not duplicate the outer subpath at stroke 0 (evenodd would cancel it)', () => {
    expect(generateSquircleRingPath(100, 100, 20, 0).split('M ').length).toBe(2);
  });

  it('returns empty when the outer box is degenerate', () => {
    expect(generateSquircleRingPath(0, 0, 10, 1)).toBe('');
    expect(generateSquircleRingPath(NaN, 100, 10, 1)).toBe('');
  });

  it('falls back to a square ring for a NaN radius instead of NaN tokens', () => {
    const ring = generateSquircleRingPath(100, 100, NaN, 1);
    expect(ring).not.toMatch(/NaN|Infinity/);
    expect(ring.startsWith('M 0 0 h 100 v 100 h -100 Z')).toBe(true);
    expect(ring.split('M ').length).toBe(3);
  });
});
