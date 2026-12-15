import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  SovereignWorkspaceModal,
  isRestorableOutsideFocus,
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
const basePreferences = {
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

const render = (open: boolean, initialTab?: WorkspacePaneTab, preferences: UserPreferences = basePreferences) =>
  renderToStaticMarkup(
    <SovereignWorkspaceModal
      open={open}
      onClose={noop}
      initialTab={initialTab}
      preferences={preferences}
      onUpdatePreferences={async () => {}}
    />
  );

describe('workspace modal round 2 — aria dialog wiring (exact id matching)', () => {
  it('aria-labelledby/aria-describedby point at ids that exist with the right text', () => {
    const html = render(true);
    const labelledBy = html.match(/aria-labelledby="([^"]+)"/)?.[1];
    const describedBy = html.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(labelledBy).toBeTruthy();
    expect(describedBy).toBeTruthy();
    expect(html).toContain(`id="${labelledBy}"`);
    expect(html).toContain(`id="${describedBy}"`);
    // The labelledby target carries the dialog name; describedby the pane summary.
    expect(html).toMatch(new RegExp(`id="${labelledBy}"[^>]*>Sovereign Workspace`));
    expect(html).toContain('Terminal PTY');
    expect(html).toContain('Model-Blind Security Vault');
  });

  it('each rendered tabpanel is labelled by its own tab id and owns the matching panel id', () => {
    for (const value of ['terminal', 'browser', 'host-vault'] as const) {
      const html = render(true, value);
      const panelId = html.match(new RegExp(`id="([^"]*-panel-${value})"`))?.[1];
      expect(panelId, value).toBeTruthy();
      expect(html).toContain(`aria-labelledby="${panelId!.replace('-panel-', '-tab-')}"`);
      expect(html).toContain(`role="tabpanel"`);
    }
  });
});

describe('workspace modal round 2 — focus restore on every close path', () => {
  it('captures the opener at open time when it was never focusin-recorded (mouse/programmatic open)', () => {
    // Pure candidate logic: only a connected non-body element outside the panel qualifies.
    const body = { nodeName: 'BODY' };
    const doc = { body };
    const fakeEl = (inside: boolean, isBody = false) =>
      ({
        ownerDocument: doc,
        ...(isBody ? body : {}),
      }) as unknown as HTMLElement;
    const panel = { contains: (el: unknown) => (el as { inside?: boolean }).inside === true } as unknown as ParentNode;
    const outside = Object.assign(fakeEl(false), { inside: false });
    const insideEl = Object.assign(fakeEl(true), { inside: true });
    const bodyEl = Object.assign(body, { ownerDocument: doc, inside: false }) as unknown as HTMLElement;
    expect(isRestorableOutsideFocus(outside, panel)).toBe(true);
    expect(isRestorableOutsideFocus(insideEl, panel)).toBe(false);
    expect(isRestorableOutsideFocus(bodyEl, panel)).toBe(false);
    expect(isRestorableOutsideFocus(null, panel)).toBe(false);
    expect(isRestorableOutsideFocus(outside, null)).toBe(true);
    // The open transition records that candidate before moving focus into the panel.
    const s = src();
    expect(s).toContain('isRestorableOutsideFocus(activeEl, panel)');
    expect(s).toContain('outsideFocusRef.current = activeEl');
  });

  it('routes the shared Dialog close (backdrop click / its Escape) through handleClose, not raw onClose', () => {
    const s = src();
    expect(s).toContain('onOpenChange={(next) => {');
    expect(s).toContain('if (!next) handleClose();');
    // The old bypass (backdrop restoring only via the open=false effect) is gone.
    expect(s).not.toContain('onOpenChange={(next) => !next && onClose()}');
    // Escape still closes through the same guarded path, and the close button too.
    expect(s).toContain('handleClose()');
    expect(s).toContain('onClick={handleClose}');
  });

  it('trap wraps at two-element edges and from outside in both directions', () => {
    expect(trapWorkspaceTabIndex(2, 1, false)).toBe(0);
    expect(trapWorkspaceTabIndex(2, 0, true)).toBe(1);
    expect(trapWorkspaceTabIndex(5, -1, true)).toBe(4);
    expect(trapWorkspaceTabIndex(5, -1, false)).toBe(0);
    expect(trapWorkspaceTabIndex(0, 0, false)).toBe(-1);
    expect(isWorkspaceEscapeKey('Escape')).toBe(true);
  });
});

describe('workspace modal round 2 — tablist keyboard correctness', () => {
  it('Home/End work from outside the list; Down/Up wrap on a five-tab list; Page keys are ignored', () => {
    expect(nextTabListIndex(5, -1, 'Home')).toBe(0);
    expect(nextTabListIndex(5, -1, 'End')).toBe(4);
    expect(nextTabListIndex(5, 4, 'ArrowDown')).toBe(0);
    expect(nextTabListIndex(5, 0, 'ArrowUp')).toBe(4);
    expect(nextTabListIndex(5, 2, 'PageDown')).toBe(-1);
    expect(nextTabListIndex(5, 2, 'PageUp')).toBe(-1);
    expect(nextTabListIndex(1, 0, 'Home')).toBe(0);
    expect(nextTabListIndex(1, 0, 'End')).toBe(0);
  });

  it('single-option sandbox control is not left advertising dangling tab semantics', () => {
    const s = src();
    // The sandbox Tabs primitive renders role=tab with no tabpanel; the owned
    // roving effect strips tab semantics and exposes a pressed toggle instead.
    expect(s).toContain("el.removeAttribute('role')");
    expect(s).toContain("el.removeAttribute('aria-selected')");
    expect(s).toContain("el.setAttribute('aria-pressed'");
    // Workspace tabs keep real tab semantics + roving tabindex + aria-controls.
    expect(s).toContain('el.tabIndex = value === tab ? 0 : -1');
    expect(s).toContain("el.setAttribute('aria-controls'");
  });

  it('terminal session list is a labelled group with arrow-key travel and pressed state', () => {
    const s = src();
    const list = sliceBetween(s, 'modeSessions.length > 0', 'terminal-output-view');
    expect(list).toContain('aria-label="Terminal sessions"');
    expect(list).toContain('data-session-select={s.id}');
    expect(list).toContain('aria-pressed={s.id === activeSession?.id}');
    expect(list).toContain("querySelectorAll<HTMLElement>('[data-session-select]')");
    expect(list).toContain('nextTabListIndex(items.length');
    expect(list).toContain('e.preventDefault()');
    // Phone session chips keep 44px targets (select + icon-only close alike).
    expect(list).toContain('max-sm:[&_button]:min-h-11');
    expect(list).toContain('max-sm:[&_button]:min-w-11');
  });
});

describe('workspace modal round 2 — phone layout and vault overflow', () => {
  it('tabs row is start-aligned on phones so a centred overflow cannot clip the first tab unreachable', () => {
    const topBar = sliceBetween(src(), 'data-testid="overlay-top-bar"', 'Pane Content');
    expect(topBar).toContain('justify-start');
    expect(topBar).toContain('sm:justify-center');
    expect(topBar).toContain('w-full');
    expect(topBar).toContain('overflow-x-auto');
    // Row 1 at 320px: 48px close + flexible Emergency Stop, no fixed 224px slot.
    expect(topBar).toContain('w-12');
    expect(topBar).toContain('min-w-0 flex-1');
    expect(topBar).toContain('sm:w-56');
  });

  it('host-vault groups can wrap instead of overflowing the card at 320px', () => {
    const s = src();
    expect(s).toContain('className="max-w-full flex-wrap justify-start max-sm:[&_button]:min-h-11" aria-label="Host computer diagnostics"');
    expect(s).toContain('className="max-w-full flex-wrap justify-start max-sm:[&_button]:min-h-11" aria-label={`Blind-fill ${sec.label}`}');
    // Short phone labels for the three fill targets keep the group on one row
    // at 320px; the full "Fill <target>" text remains for sm+ and for AT.
    expect(s).toContain('aria-label={`Blind-fill into ${tgt}`}');
    const blindFill = sliceBetween(s, 'Blind-fill into', 'Save Blind Login');
    expect(blindFill).toContain('hidden sm:inline');
    expect(blindFill).toContain('Fill {tgt}');
    // Long mono handles/masked values truncate inside their min-w-0 column.
    const vaultList = sliceBetween(s, 'No Vault logins yet', 'Save Blind Login');
    expect(vaultList).toContain('truncate');
    expect(vaultList).toContain('max-sm:w-full');
  });

  it('approvals row wraps its actions below the title on narrow widths', () => {
    const s = src();
    const approvals = sliceBetween(s, 'Pending Vault / Action Approvals', 'Zero-Knowledge Security Vault');
    expect(approvals).toContain('flex flex-wrap items-center justify-between gap-3');
    expect(approvals).toContain('max-w-full flex-wrap');
  });

  it('preserves Emergency Stop, session testids and host-shell mode rendering', () => {
    const html = render(true, 'terminal');
    expect(html).toContain('data-testid="workspace-emergency-stop"');
    expect(html).toContain('Emergency Stop');
    expect(html).toContain('data-testid="new-terminal-session-btn"');
    expect(html).toContain('data-testid="terminal-command-input"');
    expect(html).toContain('data-testid="terminal-output-view"');
    const s = src();
    const stop = sliceBetween(s, 'handleEmergencyStop', 'browserEngine');
    expect(stop).toContain('api.abortComputerUse()');
    expect(s).toContain('onConfirm={handleEmergencyStop}');
    // Host-only prefs replace the sandbox control with the labelled span.
    const hostPrefs = { ...basePreferences, fullAccess: true, hostControlAllowed: true } as unknown as UserPreferences;
    expect(render(true, 'terminal', hostPrefs)).toContain('data-testid="host-shell-mode"');
  });

  it('keeps measured motion tokens: 200ms scene, 320ms overshoot in, 200ms out, 120ms press', () => {
    expect(DUR.scene).toBe(0.2);
    expect(DUR.overlayIn).toBe(0.32);
    expect(DUR.overlayOut).toBe(0.2);
    expect(DUR.press).toBe(0.12);
    expect(EASE_OVERLAY_IN[3]).toBeGreaterThan(1);
    expect(EASE_OVERLAY_OUT[3]).toBeLessThan(1);
  });
});
