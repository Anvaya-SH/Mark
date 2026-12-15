import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  SovereignWorkspaceModal,
  WORKSPACE_FOCUSABLE_SELECTOR,
  WORKSPACE_TAB_VALUES,
  getWorkspaceFocusableElements,
  isWorkspaceEscapeKey,
  nextTabListIndex,
  trapWorkspaceTabIndex,
  type WorkspacePaneTab,
} from '../src/components/SovereignWorkspaceModal';
import type { UserPreferences } from '../shared/types';
import { DUR, EASE_OVERLAY_IN, EASE_OVERLAY_OUT } from '../src/lib/motion';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const src = () => read('src/components/SovereignWorkspaceModal.tsx');
const sliceBetween = (s: string, a: string, b: string) => {
  const start = s.indexOf(a);
  const end = start >= 0 ? s.indexOf(b, start) : -1;
  return start >= 0 && end > start ? s.slice(start, end) : '';
};

const noop = () => {};
const preferences = {
  name: 'Test',
  preferredHonorific: '',
  email: '',
  phone: '',
  avatarText: 'T',
  location: '',
  lat: 0,
  lon: 0,
  theme: 'dark',
  wallpaperMode: 'sky',
  skySimHour: null,
  skySimWmoCode: null,
  skySimCloud: null,
  soulPrompt: '',
  activeProvider: 'built-in',
  activeModel: '',
  apiKeys: {},
} as unknown as UserPreferences;

const render = (open: boolean, initialTab?: WorkspacePaneTab) =>
  renderToStaticMarkup(
    <SovereignWorkspaceModal
      open={open}
      onClose={noop}
      initialTab={initialTab}
      preferences={preferences}
      onUpdatePreferences={async () => {}}
    />
  );

describe('workspace modal — named dialog and tabpanels', () => {
  it('renders a labelled modal dialog naming the workspace', () => {
    const html = render(true);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby=');
    expect(html).toContain('aria-describedby=');
    expect(html).toContain('Sovereign Workspace');
    expect(html).toContain('data-testid="sovereign-workspace-modal"');
    expect(html).toContain('data-testid="sovereign-workspace-panel"');
  });

  it('renders nothing when closed', () => {
    const html = render(false);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('sovereign-workspace-modal');
  });

  it('wires each pane as a tabpanel labelled by its tab (no inset/height jump on switch)', () => {
    const terminal = render(true, 'terminal');
    expect(terminal).toContain('data-testid="workspace-terminal-pane"');
    expect(terminal).toContain('role="tabpanel"');
    expect(terminal).toContain('-panel-terminal');
    expect(terminal).toContain('-tab-terminal');
    expect(terminal).toContain('aria-label="Terminal command"');
    expect(terminal).not.toContain('workspace-browser-pane');

    const browser = render(true, 'browser');
    expect(browser).toContain('data-testid="workspace-browser-pane"');
    expect(browser).toContain('-panel-browser');

    const vault = render(true, 'host-vault');
    expect(vault).toContain('data-testid="workspace-host-vault-pane"');
    expect(vault).toContain('-panel-host-vault');
    expect(vault).toContain('Model-Blind Security Vault');
    expect(vault).toContain('aria-label="Password or Secret"');
    expect(vault).not.toContain('workspace-terminal-pane');
  });

  it('keeps the fixed modal height and unified pane padding so switching cannot shift layout', () => {
    const s = src();
    // Fixed-height shell (980px max, min(90dvh,840px)) is unchanged.
    expect(s).toContain('style={{ maxWidth: 980 }}');
    expect(s).toContain('h-[min(90dvh,840px)]');
    // All three panes share the same phone/desktop insets.
    const panes = s.match(/p-3[^"]*sm:p-5/g) ?? [];
    expect(panes.length).toBeGreaterThanOrEqual(3);
    expect(s).not.toContain('p-5 max-sm:p-3');
    // Flat themed tokens on the chrome (both themes via CSS variables).
    const topBar = sliceBetween(s, 'overlay-top-bar', 'workspace-emergency-stop');
    expect(topBar).toContain('border-[var(--stroke-secondary)]');
    expect(topBar).not.toContain('#');
  });
});

describe('workspace modal — focus trap, Escape and restore (SearchModal contract)', () => {
  it('traps Tab at both ends and wraps outside focus in', () => {
    expect(trapWorkspaceTabIndex(3, 0, false)).toBe(1);
    expect(trapWorkspaceTabIndex(3, 1, false)).toBe(2);
    expect(trapWorkspaceTabIndex(3, 2, false)).toBe(0);
    expect(trapWorkspaceTabIndex(3, 2, true)).toBe(1);
    expect(trapWorkspaceTabIndex(3, 0, true)).toBe(2);
    expect(trapWorkspaceTabIndex(1, 0, false)).toBe(0);
    expect(trapWorkspaceTabIndex(3, -1, false)).toBe(0);
    expect(trapWorkspaceTabIndex(3, -1, true)).toBe(2);
    expect(trapWorkspaceTabIndex(0, -1, false)).toBe(-1);
    expect(trapWorkspaceTabIndex(-1, 0, true)).toBe(-1);
  });

  it('recognises Escape variants only', () => {
    expect(isWorkspaceEscapeKey('Escape')).toBe(true);
    expect(isWorkspaceEscapeKey('Esc')).toBe(true);
    expect(isWorkspaceEscapeKey('Enter')).toBe(false);
    expect(isWorkspaceEscapeKey('Tab')).toBe(false);
  });

  it('wires capture-phase trap + focusin guard + restore in this file only', () => {
    const s = src();
    expect(s).toContain("document.addEventListener('keydown', onKeyDown, true)");
    expect(s).toContain("document.addEventListener('focusin', onFocusIn, true)");
    expect(s).toContain('e.stopPropagation()');
    expect(s).toContain('handleClose()');
    expect(s).toContain('restoreFocus');
    expect(s).toContain('target.focus({ preventScroll: true })');
    // Opening lands on the selected tab; closing (even via backdrop) restores.
    expect(s).toContain('[role="tab"][aria-selected="true"]');
    expect(s).toContain('onClick={handleClose}');
  });

  it('collects only enabled, visible, tabbable focusables (roving tabs excluded)', () => {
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
    const closeBtn = fake({});
    const disabledBtn = fake({ disabled: true });
    const rovingTab = fake({ tabIndex: -1 });
    const ariaHidden = fake({ ariaHidden: true });
    const noRects = fake({ rects: 0 });
    const selectedTab = fake({ tabIndex: 0 });
    const container = {
      querySelectorAll: (sel: string) => {
        expect(sel).toBe(WORKSPACE_FOCUSABLE_SELECTOR);
        expect(sel).toContain('button:not([disabled])');
        expect(sel).toContain('[tabindex]:not([tabindex="-1"])');
        return [closeBtn, disabledBtn, rovingTab, ariaHidden, noRects, selectedTab];
      },
    } as unknown as ParentNode;
    expect(getWorkspaceFocusableElements(container)).toEqual([closeBtn, selectedTab]);
    expect(getWorkspaceFocusableElements(null)).toEqual([]);
  });
});

describe('workspace modal — tab keyboard navigation (roving tabindex + arrows)', () => {
  it('wraps ArrowRight/Left (and Down/Up) around the tab list', () => {
    expect(nextTabListIndex(3, 0, 'ArrowRight')).toBe(1);
    expect(nextTabListIndex(3, 2, 'ArrowRight')).toBe(0);
    expect(nextTabListIndex(3, 0, 'ArrowLeft')).toBe(2);
    expect(nextTabListIndex(3, 2, 'ArrowLeft')).toBe(1);
    expect(nextTabListIndex(3, 1, 'ArrowDown')).toBe(2);
    expect(nextTabListIndex(3, 1, 'ArrowUp')).toBe(0);
    expect(nextTabListIndex(1, 0, 'ArrowRight')).toBe(0);
  });

  it('jumps Home/End and ignores non-navigation keys', () => {
    expect(nextTabListIndex(3, 2, 'Home')).toBe(0);
    expect(nextTabListIndex(3, 0, 'End')).toBe(2);
    expect(nextTabListIndex(3, 1, 'Enter')).toBe(-1);
    expect(nextTabListIndex(3, 1, 'a')).toBe(-1);
    expect(nextTabListIndex(0, 0, 'ArrowRight')).toBe(-1);
    expect(nextTabListIndex(3, -1, 'ArrowRight')).toBe(0);
    expect(nextTabListIndex(3, -1, 'ArrowLeft')).toBe(2);
  });

  it('declares the three panes in order and applies roving tabindex + aria-controls in-file', () => {
    expect(WORKSPACE_TAB_VALUES).toEqual(['terminal', 'browser', 'host-vault']);
    const s = src();
    expect(s).toContain('el.tabIndex = value === tab ? 0 : -1');
    expect(s).toContain("el.setAttribute('aria-controls'");
    expect(s).toContain('nextTabListIndex(tabs.length, tabs.indexOf(active), e.key)');
    expect(s).toContain('workspaceTabsRef');
    expect(s).toContain('sandboxTabsRef');
  });
});

describe('workspace modal — phone usability (320px top bar, 44px targets)', () => {
  it('keeps close + Emergency Stop on row 1 and tabs full-width on row 2 at phone widths', () => {
    const topBar = sliceBetween(src(), 'data-testid="overlay-top-bar"', 'Pane Content');
    expect(topBar).toContain('px-3 py-2.5');
    expect(topBar).toContain('sm:justify-between sm:px-5 sm:py-3.5');
    // Tabs drop to their own full-width row on phones, centred slot from sm up.
    expect(topBar).toContain('order-3');
    expect(topBar).toContain('w-full');
    expect(topBar).toContain('sm:order-2');
    // Emergency Stop flexes into the remaining row-1 width on phones (was fixed w-56 shrink-0).
    expect(topBar).toContain('order-2');
    expect(topBar).toContain('flex-1');
    expect(topBar).toContain('sm:w-56');
    expect(topBar).toContain('sm:order-3');
    // Close stays the 48px Mark circle.
    expect(topBar).toContain('w-12');
  });

  it('uses short tab labels on phones instead of hiding icons or shrinking text', () => {
    const topBar = sliceBetween(src(), 'data-testid="overlay-top-bar"', 'Pane Content');
    expect(topBar).toContain('sm:hidden');
    expect(topBar).toContain('hidden sm:inline');
    expect(topBar).toContain('Browser &amp; Zen');
    expect(topBar).toContain('Host &amp; Vault');
    // The old hack (hide every button span, 12px text, 8px padding) is gone;
    // lg tabs keep Mark geometry: h-11 (44px) / 15px / px-5 from the primitive.
    expect(topBar).not.toContain('[&_button>span]:hidden');
    expect(topBar).not.toContain('!text-xs');
    expect(topBar).not.toContain('!px-2');
    const html = render(true);
    expect(html).toContain('Browser');
    expect(html).toContain('Vault');
    expect(html).toContain('Terminal');
    expect(html).toContain('Emergency Stop');
  });

  it('gives phone controls 44px targets and 16px inputs (no iOS focus zoom)', () => {
    const s = src();
    // Small buttons/groups that were 28-32px tall.
    expect(s).toContain('max-sm:min-h-11');
    expect(s).toContain('max-sm:[&_button]:min-h-11');
    expect(s).toContain('max-sm:w-11');
    // Vault md inputs (40px/14px) grow to 44px/16px on phones; terminal lg stays 48px.
    expect(s).toContain('className="max-sm:h-11"');
    expect(s).toContain('inputClassName="max-sm:text-[16px]"');
    const html = render(true, 'host-vault');
    expect(html).toContain('max-sm:h-11');
    expect(html).toContain('max-sm:text-[16px]');
  });

  it('keeps the shared dialog motion on the measured 320ms-in / 200ms-out scene tokens', () => {
    expect(DUR.scene).toBe(0.2);
    expect(DUR.overlayIn).toBe(0.32);
    expect(DUR.overlayOut).toBe(0.2);
    expect(EASE_OVERLAY_IN[3]).toBeGreaterThan(1);
    expect(EASE_OVERLAY_OUT[3]).toBeLessThan(1);
  });
});
