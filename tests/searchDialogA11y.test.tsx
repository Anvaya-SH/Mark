import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  SearchModal,
  clampFocusIndex,
  getFocusableElements,
  isDialogEscapeKey,
  trapTabIndex,
} from '../src/components/SearchModal';
import { DUR, EASE_OVERLAY_IN, EASE_OVERLAY_OUT } from '../src/lib/motion';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

const noop = () => {};
const render = (open: boolean) =>
  renderToStaticMarkup(
    <SearchModal open={open} onClose={noop} onJumpToMessage={noop} onOpenProject={noop} />
  );

describe('search dialog a11y — named modal panel', () => {
  it('renders a labelled modal dialog naming the search surface', () => {
    const html = render(true);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="search-modal-title"');
    expect(html).toContain('aria-describedby="search-modal-description"');
    expect(html).toContain('id="search-modal-title"');
    expect(html).toContain('id="search-modal-description"');
    expect(html).toContain('Search Mark');
    expect(html).toContain('Search across messages, projects, and captured links.');
    expect(html).toContain('data-testid="search-modal"');
    // Search input carries its own accessible name.
    expect(html).toContain('aria-label="Search Mark"');
    expect(html).toContain('placeholder="Search messages, projects, and links…"');
  });

  it('renders nothing when closed', () => {
    const html = render(false);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('search-modal-title');
  });

  it('keeps the 620px Mark pill width, phone-safe at 100vw-2rem', () => {
    const src = read('src/components/SearchModal.tsx');
    expect(src).toContain('w-[min(620px,calc(100vw-2rem))]');
    expect(src).toContain('!max-w-[620px]');
    const html = render(true);
    expect(html).toContain('620px');
  });

  it('gives phone results 44px tap targets and a 16px input (no iOS focus zoom)', () => {
    expect(read('src/components/SearchModal.tsx')).toContain('[&_button]:min-h-[44px]');
    expect(read('src/components/SearchModal.tsx')).toContain('max-sm:[&_input]:text-[16px]');
    const html = render(true);
    expect(html).toContain('min-h-[44px]');
  });
});

describe('search dialog a11y — focus trap math', () => {
  it('moves within the panel and wraps at both ends', () => {
    expect(trapTabIndex(3, 0, false)).toBe(1);
    expect(trapTabIndex(3, 1, false)).toBe(2);
    expect(trapTabIndex(3, 2, false)).toBe(0);
    expect(trapTabIndex(3, 2, true)).toBe(1);
    expect(trapTabIndex(3, 0, true)).toBe(2);
  });

  it('wraps a single focusable (input only, no results) onto itself', () => {
    expect(trapTabIndex(1, 0, false)).toBe(0);
    expect(trapTabIndex(1, 0, true)).toBe(0);
  });

  it('pulls focus that is outside the panel in at the correct end', () => {
    expect(trapTabIndex(3, -1, false)).toBe(0);
    expect(trapTabIndex(3, -1, true)).toBe(2);
  });

  it('returns -1 when there is nothing to trap', () => {
    expect(trapTabIndex(0, -1, false)).toBe(-1);
    expect(trapTabIndex(0, 0, true)).toBe(-1);
    expect(trapTabIndex(-1, 0, false)).toBe(-1);
  });
});

describe('search dialog a11y — arrow keys and escape', () => {
  it('clamps arrow movement between result buttons without wrapping', () => {
    expect(clampFocusIndex(4, 0, 1)).toBe(1);
    expect(clampFocusIndex(4, 3, 1)).toBe(3);
    expect(clampFocusIndex(4, 0, -1)).toBe(0);
    expect(clampFocusIndex(4, 3, -1)).toBe(2);
    expect(clampFocusIndex(0, 0, 1)).toBe(-1);
    expect(clampFocusIndex(4, -1, 1)).toBe(0);
    expect(clampFocusIndex(4, -1, -1)).toBe(3);
  });

  it('recognises Escape/Escape variants only', () => {
    expect(isDialogEscapeKey('Escape')).toBe(true);
    expect(isDialogEscapeKey('Esc')).toBe(true);
    expect(isDialogEscapeKey('Enter')).toBe(false);
    expect(isDialogEscapeKey('Tab')).toBe(false);
    expect(isDialogEscapeKey('escape')).toBe(false);
  });

  it('wires the trap, Escape close and focus restore in SearchModal only', () => {
    const src = read('src/components/SearchModal.tsx');
    expect(src).toContain("document.addEventListener('keydown', onKeyDown, true)");
    expect(src).toContain("document.addEventListener('focusin', onFocusIn, true)");
    expect(src).toContain('e.stopPropagation()');
    expect(src).toContain('handleClose()');
    expect(src).toContain('restoreFocus');
    expect(src).toContain('target.focus({ preventScroll: true })');
    // Result-button arrow navigation lives here; input arrows stay in shared Search.
    expect(src).toContain("e.key === 'ArrowDown'");
    expect(src).toContain('clampFocusIndex(focusables.length, idx');
    expect(read('src/components/ui/overlays.tsx')).toContain("e.key === 'ArrowDown'");
  });
});

describe('search dialog a11y — focusable collection', () => {
  type Fake = {
    disabled: boolean;
    tabIndex: number;
    getAttribute: (name: string) => string | null;
    getClientRects: () => unknown[];
  };
  const fake = (over: Partial<{ disabled: boolean; tabIndex: number; ariaHidden: boolean; rects: number }>): Fake => ({
    disabled: over.disabled ?? false,
    tabIndex: over.tabIndex ?? 0,
    getAttribute: (name) => (name === 'aria-hidden' && over.ariaHidden ? 'true' : null),
    getClientRects: () => Array.from({ length: over.rects ?? 1 }, () => ({})),
  });

  it('keeps enabled visible focusables and drops disabled/tabindex=-1/hidden ones', () => {
    const input = fake({});
    const disabledBtn = fake({ disabled: true });
    const negative = fake({ tabIndex: -1 });
    const ariaHidden = fake({ ariaHidden: true });
    const noRects = fake({ rects: 0 });
    const resultBtn = fake({ tabIndex: 0 });
    const container = {
      querySelectorAll: (sel: string) => {
        expect(sel).toContain('button:not([disabled])');
        expect(sel).toContain('input:not([disabled])');
        expect(sel).not.toContain('[tabindex="0"]');
        return [input, disabledBtn, negative, ariaHidden, noRects, resultBtn];
      },
    } as unknown as ParentNode;
    expect(getFocusableElements(container)).toEqual([input, resultBtn]);
  });

  it('returns [] for a null container', () => {
    expect(getFocusableElements(null)).toEqual([]);
  });
});

describe('search dialog a11y — Mark measured motion/backdrop (shared primitives)', () => {
  it('uses 320ms overshoot enter and flat 200ms exit tokens', () => {
    expect(DUR.overlayIn).toBe(0.32);
    expect(DUR.overlayOut).toBe(0.2);
    expect(DUR.scene).toBe(0.2);
    // Overshoot: the enter curve's second control point exceeds 1 (spring settle).
    expect(EASE_OVERLAY_IN[3]).toBeGreaterThan(1);
    expect(EASE_OVERLAY_OUT[3]).toBeLessThan(1);
  });

  it('blurs the scene behind the shared dialog panel', () => {
    const overlays = read('src/components/ui/overlays.tsx');
    expect(overlays).toContain("backdropFilter: 'blur(6px)'");
    expect(overlays).toContain('overlayPanelVariants');
    expect(overlays).toContain('role="dialog"');
    expect(overlays).toContain('aria-modal="true"');
  });
});
