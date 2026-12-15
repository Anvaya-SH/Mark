import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  SEARCH_FOCUSABLE_SELECTOR,
  SearchModal,
  clampFocusIndex,
  getFocusableElements,
  isDialogEscapeKey,
  nextSearchIndex,
  trapTabIndex,
} from '../src/components/SearchModal';
import { DUR, EASE_OVERLAY_IN, EASE_OVERLAY_OUT } from '../src/lib/motion';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const src = () => read('src/components/SearchModal.tsx');
const tokens = () => read('src/styles/tokens.css');

const noop = () => {};
const render = (open: boolean) =>
  renderToStaticMarkup(
    <SearchModal open={open} onClose={noop} onJumpToMessage={noop} onOpenProject={noop} />
  );

describe('search dialog a11y round 2 — pure index helpers', () => {
  it('exports the additive helper surface', () => {
    expect(typeof trapTabIndex).toBe('function');
    expect(typeof nextSearchIndex).toBe('function');
    expect(typeof clampFocusIndex).toBe('function');
    expect(typeof getFocusableElements).toBe('function');
    expect(typeof isDialogEscapeKey).toBe('function');
    expect(SEARCH_FOCUSABLE_SELECTOR).toContain('button:not([disabled])');
    expect(SEARCH_FOCUSABLE_SELECTOR).toContain('input:not([disabled])');
  });

  it('cycles Tab forward/backward through the whole panel (wrapping math)', () => {
    const forward: number[] = [];
    let i = 0;
    for (let n = 0; n < 5; n++) {
      i = trapTabIndex(4, i, false);
      forward.push(i);
    }
    expect(forward).toEqual([1, 2, 3, 0, 1]);
    const backward: number[] = [];
    i = 0;
    for (let n = 0; n < 5; n++) {
      i = trapTabIndex(4, i, true);
      backward.push(i);
    }
    expect(backward).toEqual([3, 2, 1, 0, 3]);
  });

  it('cycles out-of-range indices modulo count (stale index after results change)', () => {
    expect(trapTabIndex(3, 3, false)).toBe(1);
    expect(trapTabIndex(3, 3, true)).toBe(2);
    expect(trapTabIndex(3, 5, false)).toBe(0);
    expect(trapTabIndex(3, 5, true)).toBe(1);
    expect(trapTabIndex(3, -1, false)).toBe(0);
    expect(trapTabIndex(3, -1, true)).toBe(2);
    expect(trapTabIndex(0, 0, false)).toBe(-1);
  });

  it('clamps arrow indices without wrapping, including stale indices', () => {
    expect(clampFocusIndex(4, 3, 1)).toBe(3);
    expect(clampFocusIndex(4, 0, -1)).toBe(0);
    expect(clampFocusIndex(4, 99, 1)).toBe(3);
    expect(clampFocusIndex(4, 99, -1)).toBe(3);
    expect(clampFocusIndex(4, -99, 1)).toBe(0);
    expect(clampFocusIndex(4, -99, -1)).toBe(3);
    expect(clampFocusIndex(0, 0, 1)).toBe(-1);
    expect(clampFocusIndex(1, 0, 1)).toBe(0);
  });

  it('nextSearchIndex: Home/End jump within results, arrows clamp, others -1', () => {
    expect(nextSearchIndex(4, 2, 'Home')).toBe(0);
    expect(nextSearchIndex(4, 2, 'End')).toBe(3);
    expect(nextSearchIndex(4, 0, 'ArrowDown')).toBe(1);
    expect(nextSearchIndex(4, 3, 'ArrowDown')).toBe(3);
    expect(nextSearchIndex(4, 0, 'ArrowUp')).toBe(0);
    expect(nextSearchIndex(4, 3, 'ArrowUp')).toBe(2);
    expect(nextSearchIndex(1, 0, 'ArrowDown')).toBe(0);
    expect(nextSearchIndex(1, 0, 'End')).toBe(0);
  });

  it('nextSearchIndex: unknown focus and empty results are honest -1/ends', () => {
    expect(nextSearchIndex(4, -1, 'ArrowDown')).toBe(0);
    expect(nextSearchIndex(4, -1, 'ArrowUp')).toBe(3);
    expect(nextSearchIndex(4, -1, 'Home')).toBe(0);
    expect(nextSearchIndex(4, -1, 'End')).toBe(3);
    expect(nextSearchIndex(4, 1, 'Enter')).toBe(-1);
    expect(nextSearchIndex(4, 1, 'Tab')).toBe(-1);
    expect(nextSearchIndex(4, 1, '')).toBe(-1);
    expect(nextSearchIndex(0, 0, 'Home')).toBe(-1);
    expect(nextSearchIndex(0, -1, 'End')).toBe(-1);
    expect(nextSearchIndex(-2, 0, 'ArrowDown')).toBe(-1);
  });

  it('re-queries focusables each call, so dynamically added results join the trap', () => {
    const fakeEl = () => ({
      disabled: false,
      tabIndex: 0,
      getAttribute: () => null,
      getClientRects: () => [{}],
    });
    const input = fakeEl();
    const first = fakeEl();
    const second = fakeEl();
    let calls = 0;
    const container = {
      querySelectorAll: () => {
        calls++;
        return calls === 1 ? [input] : [input, first, second];
      },
    } as unknown as ParentNode;
    const before = getFocusableElements(container);
    expect(before).toHaveLength(1);
    expect(trapTabIndex(before.length, 0, false)).toBe(0);
    const after = getFocusableElements(container);
    expect(after).toEqual([input, first, second]);
    expect(trapTabIndex(after.length, 0, false)).toBe(1);
    expect(trapTabIndex(after.length, 2, false)).toBe(0);
  });
});

describe('search dialog a11y round 2 — trap listeners (capture phase)', () => {
  it('traps Tab and focusin in capture phase with matching cleanup', () => {
    const s = src();
    expect(s).toContain("document.addEventListener('keydown', onKeyDown, true)");
    expect(s).toContain("document.addEventListener('focusin', onFocusIn, true)");
    expect(s).toContain("document.removeEventListener('keydown', onKeyDown, true)");
    expect(s).toContain("document.removeEventListener('focusin', onFocusIn, true)");
    expect(s).toContain('getFocusableElements(panel)');
    expect(s).toContain('panel.contains(t)');
    expect(s).toContain('panel.contains(active)');
  });

  it('routes Escape through handleClose only (single parent-close call site)', () => {
    const s = src();
    const start = s.indexOf('if (isDialogEscapeKey(e.key))');
    const escapeBlock = s.slice(start, s.indexOf('const panel = panelRef.current;', start));
    expect(escapeBlock).toContain('e.preventDefault();');
    expect(escapeBlock).toContain('e.stopPropagation();');
    expect(escapeBlock).toContain('handleClose();');
    expect(s.split('onCloseRef.current()')).toHaveLength(2);
    expect(isDialogEscapeKey('Escape')).toBe(true);
    expect(isDialogEscapeKey('Esc')).toBe(true);
    expect(isDialogEscapeKey('Enter')).toBe(false);
  });

  it('wires Arrow/Home/End navigation over result buttons, input arrows untouched', () => {
    const s = src();
    expect(s).toContain("e.key === 'ArrowDown'");
    expect(s).toContain("e.key === 'ArrowUp'");
    expect(s).toContain('clampFocusIndex(focusables.length, idx');
    expect(s).toContain("e.key === 'Home' || e.key === 'End'");
    expect(s).toContain("focusables.filter((el) => el.tagName === 'BUTTON')");
    expect(s).toContain('nextSearchIndex(results.length, results.indexOf(active), e.key)');
    expect(s).toContain("active.tagName !== 'BUTTON'");
  });
});

describe('search dialog a11y round 2 — focus restore on every close path', () => {
  it('handleClose is single-shot: guard, then restore, then parent close', () => {
    const s = src();
    const start = s.indexOf('const handleClose');
    const block = s.slice(start, s.indexOf('}, [restoreFocus]);', start));
    const guard = block.indexOf('if (closingRef.current) return;');
    const setClosing = block.indexOf('closingRef.current = true;');
    const restore = block.indexOf('restoreFocus();');
    const parentClose = block.indexOf('onCloseRef.current();');
    expect(guard).toBeGreaterThan(-1);
    expect(setClosing).toBeGreaterThan(guard);
    expect(restore).toBeGreaterThan(setClosing);
    expect(parentClose).toBeGreaterThan(restore);
    expect(s).toContain('target.isConnected');
    expect(s).toContain('target.focus({ preventScroll: true })');
  });

  it('every close path funnels into handleClose or the programmatic restore', () => {
    const s = src();
    const ocIndex = s.indexOf('onOpenChange={(next) => {');
    expect(s.slice(ocIndex, ocIndex + 120)).toContain('if (!next) handleClose();');
    const action = s.slice(s.indexOf('onAction={(item, layer) => {'));
    expect(action).toContain('handleClose();');
    expect(action.indexOf('handleClose();')).toBeGreaterThan(action.indexOf('onJumpToMessage'));
    expect(action.indexOf('handleClose();')).toBeGreaterThan(action.indexOf('onOpenProject'));
    const progStart = s.indexOf('if (wasOpenRef.current) {');
    const prog = s.slice(progStart, progStart + 320);
    expect(prog).toContain('restoreFocus();');
    expect(prog).toContain('wasOpenRef.current = false;');
    expect(s).toContain('outsideFocusRef.current = e.target');
  });
});

describe('search dialog a11y round 2 — aria naming and honest empty states', () => {
  it('wires aria-labelledby/describedby to the rendered title/description ids', () => {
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
    const s = src();
    expect(s).toContain('<DialogTitle id="search-modal-title"');
    expect(s).toContain('<DialogDescription id="search-modal-description"');
  });

  it('empty query renders no fake rows and no fake no-matches claim', () => {
    const html = render(true);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('No matches found');
    expect(html).toContain('placeholder="Search messages, projects, and links…"');
  });

  it('empty results use the honest empty copy; empty query short-circuits to empty arrays', () => {
    const s = src();
    expect(s).toContain('empty="No matches found. Try another keyword."');
    expect(s).toContain('if (!trimmed)');
    expect(s).toContain('links: [], messages: [], projects: []');
  });
});

describe('search dialog a11y round 2 — measured values, scrollers, themes', () => {
  it('keeps the 620px pill, 44px rows, 16px phone input, 120ms buttons', () => {
    const s = src();
    expect(s).toContain('w-[min(620px,calc(100vw-2rem))]');
    expect(s).toContain('!max-w-[620px]');
    expect(s).toContain('[&_button]:min-h-[44px]');
    expect(s).toContain('max-sm:[&_input]:text-[16px]');
    expect(s).toContain('[&_button]:duration-[120ms]');
    expect(DUR.press).toBe(0.12);
    expect(tokens()).toContain('scale 0.12s ease-out');
  });

  it('contains overscroll on the panel, trap wrapper, and results scroller', () => {
    const s = src();
    expect(s).toContain('overflow-visible overscroll-contain');
    expect(s).toContain('<div ref={panelRef} className="overscroll-contain">');
    expect(s).toContain('[&>div]:overscroll-contain');
    expect(render(true)).toContain('overscroll-contain');
  });

  it('gives result buttons a focus-visible ring from the shared focus token', () => {
    const s = src();
    expect(s).toContain('[&_button]:focus-visible:outline-2');
    expect(s).toContain('[&_button]:focus-visible:outline-offset-2');
    const t = tokens();
    expect(t).toContain(':focus-visible:not(input):not(textarea)');
    expect((t.match(/--focus-ring:/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('keeps 320ms overshoot enter / 200ms flat exit and the 200ms scene clock', () => {
    expect(DUR.overlayIn).toBe(0.32);
    expect(DUR.overlayOut).toBe(0.2);
    expect(DUR.scene).toBe(0.2);
    expect(EASE_OVERLAY_IN[3]).toBeGreaterThan(1);
    expect(EASE_OVERLAY_OUT[3]).toBeLessThan(1);
    expect(tokens()).toContain('--dur-scene: .2s');
    expect(read('src/components/ui/overlays.tsx')).toContain("backdropFilter: 'blur(6px)'");
  });

  it('respects reduced-motion and low-perf tier tokens', () => {
    const t = tokens();
    expect(t).toContain('@media (prefers-reduced-motion: reduce)');
    expect(t).toContain("html[data-perf='low']");
  });
});