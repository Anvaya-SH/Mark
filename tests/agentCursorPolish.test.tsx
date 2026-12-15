import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AgentCursorArrow,
  AGENT_CURSOR_GLIDE_MS,
  AGENT_CURSOR_SIZE_PX,
  AGENT_CURSOR_TIP_X_PX,
  AGENT_CURSOR_TIP_Y_PX,
  clampCursorFraction,
} from '../src/components/AgentCursor';
import { EASE_SCENE } from '../src/lib/motion';

const source = () =>
  fs.readFileSync(path.join(process.cwd(), 'src/components/AgentCursor.tsx'), 'utf8');

const render = (props: { fx: number; fy: number; pressedAt?: number | null; testId?: string }) =>
  renderToStaticMarkup(<AgentCursorArrow {...props} />);

describe('agent cursor fraction validation', () => {
  it('keeps in-range fractions and clamps finite out-of-range ones to the edge', () => {
    expect(clampCursorFraction(0)).toBe(0);
    expect(clampCursorFraction(0.25)).toBe(0.25);
    expect(clampCursorFraction(1)).toBe(1);
    expect(clampCursorFraction(-0.2)).toBe(0);
    expect(clampCursorFraction(1.4)).toBe(1);
    expect(clampCursorFraction(-0)).toBe(0);
  });

  it('rejects non-finite and non-number fractions so the cursor hides', () => {
    expect(clampCursorFraction(NaN)).toBeNull();
    expect(clampCursorFraction(Infinity)).toBeNull();
    expect(clampCursorFraction(-Infinity)).toBeNull();
    expect(clampCursorFraction('0.5' as unknown as number)).toBeNull();
    expect(clampCursorFraction(undefined as unknown as number)).toBeNull();
  });

  it('renders nothing for a zero-height preview (y / 0) instead of pinning to 0,0', () => {
    // AgentBrowserView guards width > 0 only; height 0 yields Infinity/NaN.
    expect(render({ fx: 0.5, fy: 5 / 0 })).toBe('');
    expect(render({ fx: 0 / 0, fy: 0.5 })).toBe('');
    expect(render({ fx: NaN, fy: NaN, pressedAt: 123 })).toBe('');
  });
});

describe('agent cursor positioning math', () => {
  it('pins the 15px tip (6.5, 2.5 of 24) exactly on the reported point', () => {
    expect(AGENT_CURSOR_SIZE_PX).toBe(15);
    expect(AGENT_CURSOR_TIP_X_PX).toBeCloseTo((6.5 * 15) / 24, 10);
    expect(AGENT_CURSOR_TIP_Y_PX).toBeCloseTo((2.5 * 15) / 24, 10);
    const html = render({ fx: 0.25, fy: 0.5 });
    expect(html).toContain('viewBox="0 0 24 24"');
    expect(html).toContain('M6.5 2.5');
    expect(html).toContain('margin-left:-4.0625px');
    expect(html).toContain('margin-top:-1.5625px');
  });

  it('positions by transform over a size container, not animated left/top', () => {
    const html = render({ fx: 0.25, fy: 0.5 });
    expect(html).toContain('container-type:size');
    expect(html).toContain('translate(calc(0.25 * 100cqw), calc(0.5 * 100cqh))');
    expect(html).not.toContain('left:25%');
    expect(html).not.toContain('top:50%');
    const ease = `cubic-bezier(${EASE_SCENE.join(', ')})`;
    expect(html).toContain(`transition:transform ${AGENT_CURSOR_GLIDE_MS}ms ${ease}`);
    expect(AGENT_CURSOR_GLIDE_MS).toBe(600);
    expect(EASE_SCENE).toEqual([0.25, 0.1, 0.35, 0.9]);
  });

  it('clamps rendered points to the preview edges', () => {
    expect(render({ fx: 1.4, fy: -0.2 })).toContain(
      'translate(calc(1 * 100cqw), calc(0 * 100cqh))',
    );
    expect(render({ fx: 0, fy: 1 })).toContain(
      'translate(calc(0 * 100cqw), calc(1 * 100cqh))',
    );
  });

  it('is pointer-transparent, aria-hidden, and honours the custom testId', () => {
    const html = render({ fx: 0.5, fy: 0.5, testId: 'computer-card-cursor' });
    expect(html).toContain('data-testid="computer-card-cursor-wrap"');
    expect(html).toContain('data-testid="computer-card-cursor"');
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('pointer-events-none');
  });
});

describe('agent cursor press feedback', () => {
  it('pulses and pops only on a real press', () => {
    const pressed = render({ fx: 0.5, fy: 0.5, pressedAt: 1700000000000 });
    expect(pressed).toContain('cursor-press-pulse');
    expect(pressed).toContain('cursor-press-pop');

    const idle = render({ fx: 0.5, fy: 0.5 });
    expect(idle).not.toContain('cursor-press-pulse');
    // No pop replay on mount for static cards that never reported a press.
    expect(idle).not.toContain('cursor-press-pop');

    expect(render({ fx: 0.5, fy: 0.5, pressedAt: 0 })).not.toContain('cursor-press-pulse');
    expect(render({ fx: 0.5, fy: 0.5, pressedAt: NaN })).not.toContain('cursor-press-pulse');
    expect(render({ fx: 0.5, fy: 0.5, pressedAt: null })).not.toContain('cursor-press-pulse');
  });
});

describe('agent cursor reduced motion, perf and cleanup contracts', () => {
  it('gates glide, pop and pulse on the shared reduced-motion preference', () => {
    const src = source();
    expect(src).toContain("from '../lib/perf'");
    expect(src).toContain('useReducedMotionPreference()');
    expect(src).toMatch(/transition: reduceMotion \? 'none' : glide/);
    expect(src).toMatch(/pressKey !== null && !reduceMotion/);
    expect(src).toContain('cursor-press-pulse');
  });

  it('adds no timers, listeners, observers or layout reads of its own', () => {
    const src = source();
    // useReducedMotionPreference owns its matchMedia subscription and
    // unsubscribes on unmount; container units need no resize observer.
    expect(src).not.toContain('addEventListener');
    expect(src).not.toContain('removeEventListener');
    expect(src).not.toContain('setInterval');
    expect(src).not.toContain('setTimeout');
    expect(src).not.toContain('ResizeObserver');
    expect(src).not.toContain('getBoundingClientRect');
    expect(src).not.toContain('offsetWidth');
    expect(src).not.toContain('clientWidth');
    expect(src).not.toContain('will-change');
  });

  it('keeps a percentage left/top fallback only behind container-unit support', () => {
    const src = source();
    expect(src).toContain("CSS.supports('width: 1cqw')");
    expect(src).toContain('100cqw');
    expect(src).toContain('100cqh');
    expect(src).toContain("containerType: 'size'");
  });
});