import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../shared/types';
import {
  HIGHLIGHT_CLEAR_MS,
  RUN_ERROR_NOTIFY_GRACE_MS,
  SHELL_KEYBOARD_OPEN_RATIO,
  TASK_NOTIFY_SUPPRESS_MS,
  mergeSnapshotMessages,
  parseAppRoute,
  resolveShellViewport,
} from '../src/App';
import { ComposerSurprise, isSurprise, type Surprise } from '../src/components/ComposerSurprise';
import { DUR } from '../src/lib/motion';

// App shell + composer flow (slice A04). Pure logic is exercised directly;
// effect wiring that needs a DOM/SSE server is pinned at source level, in
// the style of tests/premiumMotion.test.ts. Measured constants come from
// docs/premium-polish-goal.md / AGENTS.md (200ms scene clock etc.).

function appSource(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
}
function msg(id: string): ChatMessage {
  return { id, conversationId: 'c1' } as unknown as ChatMessage;
}

describe('parseAppRoute (first load + Back/Forward share one parser)', () => {
  it('routes chat and nested chat paths to chat', () => {
    expect(parseAppRoute('/')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/chat')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/chat/msg-1')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/anything-else')).toEqual({ tab: 'chat' });
  });

  it('routes projects, including the new-project draft', () => {
    expect(parseAppRoute('/projects')).toEqual({ tab: 'projects', projectId: undefined });
    expect(parseAppRoute('/projects/new')).toEqual({ tab: 'projects', projectId: null });
    expect(parseAppRoute('/project/abc-123')).toEqual({ tab: 'projects', projectId: 'abc-123' });
    expect(parseAppRoute('/project/')).toEqual({ tab: 'projects', projectId: null });
  });

  it('routes site pages', () => {
    expect(parseAppRoute('/site/proj-9')).toEqual({ tab: 'site', siteProjectId: 'proj-9' });
  });

  it('routes plans and every settings section in mount order', () => {
    expect(parseAppRoute('/plans')).toEqual({ tab: 'settings', section: 'plans' });
    expect(parseAppRoute('/settings')).toEqual({ tab: 'settings', section: 'hub' });
    expect(parseAppRoute('/settings/scheduled-tasks')).toEqual({ tab: 'settings', section: 'scheduled-tasks' });
    expect(parseAppRoute('/settings/connected-accounts')).toEqual({ tab: 'settings', section: 'connected-accounts' });
    expect(parseAppRoute('/settings/connected-cards')).toEqual({ tab: 'settings', section: 'wallet' });
    expect(parseAppRoute('/settings/theme')).toEqual({ tab: 'settings', section: 'theme' });
    expect(parseAppRoute('/settings/memory')).toEqual({ tab: 'settings', section: 'memory' });
    expect(parseAppRoute('/settings/computer-use')).toEqual({ tab: 'settings', section: 'computer-use' });
    expect(parseAppRoute('/settings/soul')).toEqual({ tab: 'settings', section: 'soul' });
    expect(parseAppRoute('/settings/api-keys')).toEqual({ tab: 'settings', section: 'api-keys' });
    expect(parseAppRoute('/settings/nope')).toEqual({ tab: 'settings', section: 'hub' });
  });
});

describe('mergeSnapshotMessages (stale snapshot must not erase a just-sent message)', () => {
  it('returns the snapshot untouched when there is nothing local', () => {
    const snap = [msg('a'), msg('b')];
    expect(mergeSnapshotMessages(snap, [])).toBe(snap);
  });

  it('returns the snapshot untouched when local rows are all in it', () => {
    const snap = [msg('a'), msg('b')];
    const localB = msg('b');
    const localA = msg('a');
    const merged = mergeSnapshotMessages(snap, [localB, localA]);
    expect(merged.map((m) => m.id)).toEqual(['a', 'b']);
    // Unchanged rows reuse LOCAL object identity so memoised MessageRows
    // stay referentially stable across snapshots (B05 perf report).
    expect(merged[0]).toBe(localA);
    expect(merged[1]).toBe(localB);
  });

  it('appends local-only rows after the authoritative snapshot, in local order', () => {
    const snap = [msg('a'), msg('b')];
    const merged = mergeSnapshotMessages(snap, [msg('a'), msg('c'), msg('b'), msg('d')]);
    expect(merged.map((m) => m.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps snapshot order authoritative over local order', () => {
    const merged = mergeSnapshotMessages([msg('b'), msg('a')], [msg('a'), msg('b')]);
    expect(merged.map((m) => m.id)).toEqual(['b', 'a']);
  });
});

describe('resolveShellViewport (mobile keyboard must not cover the composer)', () => {
  it('keeps 100dvh on desktop and on URL-bar-only shrinks', () => {
    expect(SHELL_KEYBOARD_OPEN_RATIO).toBe(0.75);
    expect(resolveShellViewport(900, 900, 0)).toBeNull();
    expect(resolveShellViewport(900, 810, 0)).toBeNull();
    // Exactly at the ratio is still treated as chrome resize, not keyboard.
    expect(resolveShellViewport(800, 600, 0)).toBeNull();
  });

  it('pins the shell to the visual viewport when the keyboard is open', () => {
    expect(resolveShellViewport(900, 450, 0)).toEqual({ heightPx: 450, offsetYPx: 0 });
    expect(resolveShellViewport(844, 500, 120)).toEqual({ heightPx: 500, offsetYPx: 120 });
    expect(resolveShellViewport(800, 599, 0)).toEqual({ heightPx: 599, offsetYPx: 0 });
  });

  it('rejects invalid geometry and clamps a negative offset', () => {
    expect(resolveShellViewport(0, 400, 0)).toBeNull();
    expect(resolveShellViewport(900, 0, 0)).toBeNull();
    expect(resolveShellViewport(Number.NaN, 400, 0)).toBeNull();
    expect(resolveShellViewport(900, Number.POSITIVE_INFINITY, 0)).toBeNull();
    expect(resolveShellViewport(900, 450, -20)).toEqual({ heightPx: 450, offsetYPx: 0 });
  });
});

describe('shell timing constants (measured values)', () => {
  it('pins highlight, notify grace/suppression and the 200ms scene clock', () => {
    expect(HIGHLIGHT_CLEAR_MS).toBe(2600);
    expect(RUN_ERROR_NOTIFY_GRACE_MS).toBe(300);
    expect(TASK_NOTIFY_SUPPRESS_MS).toBe(8000);
    expect(DUR.scene).toBe(0.2);
    expect(DUR.enter).toBe(0.24);
    expect(DUR.placeholderOut).toBe(0.7);
  });
});

describe('ComposerSurprise', () => {
  it('recognises exactly the three hidden commands (prototype-safe)', () => {
    expect(isSurprise('/pspsps')).toBe(true);
    expect(isSurprise('/wish')).toBe(true);
    expect(isSurprise('/fly')).toBe(true);
    expect(isSurprise('toString')).toBe(false);
    expect(isSurprise('constructor')).toBe(false);
    expect(isSurprise('__proto__')).toBe(false);
    expect(isSurprise('hasOwnProperty')).toBe(false);
  });

  it('is an exact-match contract: callers trim + lowercase first', () => {
    expect(isSurprise('/WISH')).toBe(false);
    expect(isSurprise('/wish ')).toBe(false);
    expect(isSurprise(' /wish')).toBe(false);
    expect(isSurprise('wish')).toBe(false);
    expect(isSurprise('')).toBe(false);
  });

  const descriptions: Record<Surprise, string> = {
    '/pspsps': 'A curious cat peeks over the message box.',
    '/wish': 'Three shooting stars cross the sky.',
    '/fly': 'A paper airplane takes a loop above the message box.',
  };
  for (const name of Object.keys(descriptions) as Surprise[]) {
    it(`renders ${name} as a decorative, pointer-transparent, announced status`, () => {
      const html = renderToStaticMarkup(React.createElement(ComposerSurprise, { name }));
      expect(html).toContain(descriptions[name]);
      expect(html).toContain('role="status"');
      expect(html).toContain('pointer-events-none');
      expect(html).toContain('bottom-full');
      expect(html).toContain('aria-hidden="true"');
      expect(html).toContain('sr-only');
    });
  }
});

describe('App shell wiring (source contracts)', () => {
  it('restores routes on Back/Forward via popstate, with cleanup', () => {
    const src = appSource();
    expect(src).toContain("window.addEventListener('popstate', onPop)");
    expect(src).toContain("window.removeEventListener('popstate', onPop)");
    expect(src).toContain('applyAppRoute(parseAppRoute(p))');
    expect(src).toContain('applyAppRoute(parseAppRoute(window.location.pathname))');
  });

  it('guards Cmd/Ctrl+K against repeat/composing and keyboard-owning modals', () => {
    const src = appSource();
    expect(src).toContain('e.repeat || e.isComposing || e.altKey');
    expect(src).toContain('if (workspaceOpen || liveModalOpen) return;');
    expect(src).toContain("[workspaceOpen, liveModalOpen]");
  });

  it('tracks visualViewport for the keyboard and keeps h-dvh as fallback', () => {
    const src = appSource();
    expect(src).toContain('window.visualViewport');
    expect(src).toContain("vv.addEventListener('resize', update)");
    expect(src).toContain("vv.addEventListener('scroll', update)");
    expect(src).toContain("vv.removeEventListener('scroll', update)");
    expect(src).toContain('h-dvh w-full overflow-hidden');
    expect(src).toContain('style={shellStyle}');
  });

  it('merges snapshots instead of overwriting local messages', () => {
    expect(appSource()).toContain('mergeSnapshotMessages(history, prev.messages, deletedMessageIdsRef.current)');
  });

  it('suppresses the agent-response chime when run_error follows run_state', () => {
    const src = appSource();
    expect(src).toMatch(/addEventListener\('run_error'[\s\S]{0,500}clearReplyChime/);
    expect(src).toContain('RUN_ERROR_NOTIFY_GRACE_MS);');
    expect(src).toContain('TASK_NOTIFY_SUPPRESS_MS');
  });

  it('keeps notify wiring for tasks, dreams and agent replies', () => {
    const src = appSource();
    expect(src).toContain("kind: 'agent_response'");
    expect(src).toContain("kind: 'task_finished'");
    expect(src).toContain("kind: 'task_failed'");
    expect(src).toContain("kind: 'dream_done'");
    expect(src).toContain('loadNotifyPrefs()');
  });

  it('queues one trailing task-run read instead of dropping mid-flight refreshes', () => {
    expect(appSource()).toContain('taskFetchPendingRef.current.add(convId)');
  });

  it('guards double new-chat submits and stale highlight timers', () => {
    const src = appSource();
    expect(src).toContain('if (newChatInFlightRef.current) return;');
    expect(src).toContain('window.clearTimeout(highlightTimerRef.current);');
    expect(src).toContain('HIGHLIGHT_CLEAR_MS');
  });

  it('surfaces connector failures instead of throwing past the caller', () => {
    expect(appSource()).toContain('Could not update account');
  });

  it('shows a loading status for lazy views and startup, never a blank shell', () => {
    const src = appSource();
    expect(src.match(/fallback=\{lazyViewFallback\}/g)).toHaveLength(3);
    // Closed modals stay fallback-free so no overlay flashes while closed
    // (conditional fallback only engages while the modal is open).
    expect(src.match(/fallback=\{(searchOpen|liveModalOpen|workspaceOpen) \? lazyViewFallback : null\}/g)).toHaveLength(3);
    expect(src.match(/fallback=\{null\}/g) ?? []).toHaveLength(0);
    expect(src.match(/role="status"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('Loading…');
    expect(src).toContain('Reconnecting to Mark…');
  });
});
