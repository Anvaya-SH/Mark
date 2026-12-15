import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../shared/types';
import {
  RUN_ERROR_NOTIFY_GRACE_MS,
  TASK_NOTIFY_SUPPRESS_MS,
  mergeSnapshotMessages,
  parseAppRoute,
  resolveShellViewport,
} from '../src/App';
import { ComposerSurprise } from '../src/components/ComposerSurprise';

// App shell round 2 (slice B06). Round 1 lives in appShellPolish.test.tsx;
// these pin the follow-up hunts: segment-exact popstate routing, panned
// visualViewport, newer-local SSE merge, snapshot-seeded chime ref,
// wider Cmd/Ctrl+K guards and open-only modal Suspense fallbacks.

function appSource(): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');
}
function msg(id: string, extra: Record<string, unknown> = {}): ChatMessage {
  return { id, conversationId: 'c1', ...extra } as unknown as ChatMessage;
}

describe('parseAppRoute round 2 (segment-exact popstate routing)', () => {
  it('keeps every settings section addressable by URL (wallet/profile/data/security regressed to hub)', () => {
    expect(parseAppRoute('/settings/wallet')).toEqual({ tab: 'settings', section: 'wallet' });
    expect(parseAppRoute('/settings/profile')).toEqual({ tab: 'settings', section: 'profile' });
    expect(parseAppRoute('/settings/data')).toEqual({ tab: 'settings', section: 'data' });
    expect(parseAppRoute('/settings/security')).toEqual({ tab: 'settings', section: 'security' });
    expect(parseAppRoute('/settings/plans')).toEqual({ tab: 'settings', section: 'plans' });
    expect(parseAppRoute('/settings/connected-cards')).toEqual({ tab: 'settings', section: 'wallet' });
  });

  it('matches segments exactly, not substrings or prefixes', () => {
    expect(parseAppRoute('/settings/theme-park')).toEqual({ tab: 'settings', section: 'hub' });
    expect(parseAppRoute('/settingsXYZ')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/projectsXYZ')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/settings/theme/extra')).toEqual({ tab: 'settings', section: 'theme' });
  });

  it('cuts ids at the next slash and decodes them (trailing msg segments survive)', () => {
    expect(parseAppRoute('/project/abc-123/msg-9')).toEqual({ tab: 'projects', projectId: 'abc-123' });
    expect(parseAppRoute('/site/proj-9/comments')).toEqual({ tab: 'site', siteProjectId: 'proj-9' });
    expect(parseAppRoute('/project/a%20b')).toEqual({ tab: 'projects', projectId: 'a b' });
    expect(parseAppRoute('/site/a%20b')).toEqual({ tab: 'site', siteProjectId: 'a b' });
  });

  it('falls back safely on empty site ids and malformed escapes', () => {
    expect(parseAppRoute('/site/')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/site')).toEqual({ tab: 'chat' });
    expect(parseAppRoute('/project/%E0%A4%A')).toEqual({ tab: 'projects', projectId: '%E0%A4%A' });
  });

  it('bare /projects is the list route with no selection', () => {
    const route = parseAppRoute('/projects');
    expect(route.tab).toBe('projects');
    if (route.tab === 'projects') expect(route.projectId).toBeUndefined();
  });
});

describe('mergeSnapshotMessages round 2 (newer local row wins, order stays snapshot)', () => {
  it('prefers a local row with a newer updatedAt over the stale snapshot row', () => {
    const snap = [msg('a', { content: 'old', updatedAt: '2026-01-01T00:00:00Z' }), msg('b')];
    const local = [msg('a', { content: 'new', updatedAt: '2026-01-01T00:01:00Z' })];
    const merged = mergeSnapshotMessages(snap, local);
    expect(merged.map((m) => m.id)).toEqual(['a', 'b']);
    expect(merged[0].content).toBe('new');
  });

  it('keeps the snapshot row (referentially) when local is not newer', () => {
    const snap = [msg('a', { content: 'snap', updatedAt: '2026-01-01T00:02:00Z' })];
    expect(mergeSnapshotMessages(snap, [msg('a', { content: 'stale', updatedAt: '2026-01-01T00:01:00Z' })])).toBe(snap);
    const localSame = msg('a', { content: 'snap', updatedAt: '2026-01-01T00:02:00Z' });
    const mergedSame = mergeSnapshotMessages(snap, [localSame]);
    expect(mergedSame[0]).toBe(localSame);
    expect(mergedSame).toEqual(snap);
  });

  it('still appends just-sent local-only rows after an upgraded snapshot', () => {
    const snap = [msg('a', { content: 'old', updatedAt: '2026-01-01T00:00:00Z' })];
    const local = [msg('a', { content: 'new', updatedAt: '2026-01-01T00:01:00Z' }), msg('c')];
    const merged = mergeSnapshotMessages(snap, local);
    expect(merged.map((m) => m.id)).toEqual(['a', 'c']);
    expect(merged[0].content).toBe('new');
  });
});

describe('resolveShellViewport round 2 (panned visual viewport pins the shell)', () => {
  it('pins above the 0.75 ratio when the visual viewport is panned (offsetTop > 0)', () => {
    expect(resolveShellViewport(900, 810, 40)).toEqual({ heightPx: 810, offsetYPx: 40 });
    // Same shrink with no pan is still URL-bar chrome only.
    expect(resolveShellViewport(900, 810, 0)).toBeNull();
  });

  it('clamps offsetTop so the shell bottom never passes the layout viewport', () => {
    expect(resolveShellViewport(900, 450, 600)).toEqual({ heightPx: 450, offsetYPx: 450 });
    expect(resolveShellViewport(844, 500, 120)).toEqual({ heightPx: 500, offsetYPx: 120 });
  });

  it('treats a non-shrunk visual viewport as desktop', () => {
    expect(resolveShellViewport(900, 900, 0)).toBeNull();
    expect(resolveShellViewport(900, 950, 10)).toBeNull();
  });
});

describe('ComposerSurprise round 2 (absolute overlay = no composer layout shift)', () => {
  it('mounts out of flow above the composer for every surprise', () => {
    for (const name of ['/pspsps', '/wish', '/fly'] as const) {
      const html = renderToStaticMarkup(React.createElement(ComposerSurprise, { name }));
      expect(html).toContain('absolute inset-x-0 bottom-full');
      expect(html).toContain('pointer-events-none');
      expect(html).toContain('aria-hidden="true"');
    }
  });
});

describe('App shell wiring round 2 (source contracts)', () => {
  it('popstate bootstrap race: saved-selection restore yields to mid-load navigation', () => {
    const src = appSource();
    expect(src).toContain('const navigatedDuringLoad = window.location.pathname !== p;');
    expect(src).toContain("!navigatedDuringLoad && p === '/'");
    expect(src).toContain("!navigatedDuringLoad && p.startsWith('/project/')");
  });

  it('bare /projects clears the stale project selection on Back/Forward', () => {
    const src = appSource();
    expect(src).toContain('// Bare /projects (Back to the list) clears any stale selection.');
    expect(src).toContain('setActiveProjectId(null);');
  });

  it('ProjectsView onOpenConnectors reaches Settings via a pushed route (Back returns)', () => {
    const src = appSource();
    expect(src).toMatch(/onOpenConnectors=\{\(\) => \{\s+setSettingsSection\('connected-accounts'\);\s+setActiveTab\('settings'\);\s+navigateRoute\('\/settings\/connected-accounts'\);/);
  });

  it('visualViewport update dedupes identical geometry and also listens to window resize', () => {
    const src = appSource();
    expect(src).toContain('prev.heightPx === next.heightPx && prev.offsetYPx === next.offsetYPx');
    expect(src).toContain("window.addEventListener('resize', update)");
    expect(src).toContain("window.removeEventListener('resize', update)");
    expect(src).toContain("vv.removeEventListener('resize', update)");
    expect(src).toContain("vv.removeEventListener('scroll', update)");
  });

  it('SSE snapshot merge keeps historyLength in step with merged rows', () => {
    const src = appSource();
    expect(src).toContain('const merged = mergeSnapshotMessages(history, prev.messages, deletedMessageIdsRef.current);');
    expect(src).toContain('historyLength: merged.length');
  });

  it('message_updated and run_state transitions bump the poll revision', () => {
    const src = appSource();
    expect(src).toMatch(/addEventListener\('message_updated'[\s\S]{0,400}messageRevision\.current\+\+/);
    expect(src).toMatch(/addEventListener\('run_state'[\s\S]{0,600}wasActive !== isActive\) messageRevision\.current\+\+/);
  });

  it('snapshot seeds the live-run ref so a finish after reload still chimes', () => {
    const src = appSource();
    expect(src).toContain('if (data.liveRun) {');
    expect(src).toContain('liveRunActiveRef.current[convId] = liveRun.active === true;');
    expect(src).toMatch(/else if \(wasActive\) scheduleReplyChime\(\);/);
  });

  it('300ms run_error grace uses one shared helper; 8s task suppression kept', () => {
    const src = appSource();
    expect(src).toMatch(/addEventListener\('run_error'[\s\S]{0,400}clearReplyChime\(\);/);
    expect(src).toMatch(/const scheduleReplyChime[\s\S]{0,600}RUN_ERROR_NOTIFY_GRACE_MS\)/);
    expect(src).toContain('Date.now() - lastTaskNotifyAtRef.current > TASK_NOTIFY_SUPPRESS_MS');
    expect(src).toContain('agent_response');
    expect(RUN_ERROR_NOTIFY_GRACE_MS).toBe(300);
    expect(TASK_NOTIFY_SUPPRESS_MS).toBe(8000);
  });

  it('Cmd/Ctrl+K guards repeat, IME (isComposing + 229), Alt and Shift combos, keyboard-owning modals', () => {
    const src = appSource();
    expect(src).toContain('e.repeat || e.isComposing || e.altKey || e.shiftKey || e.keyCode === 229');
    expect(src).toContain('if (workspaceOpen || liveModalOpen) return;');
    expect(src).toContain('[workspaceOpen, liveModalOpen]');
  });

  it('lazy views keep the Loading fallback; modals fall back only while open (no blank, no closed flash)', () => {
    const src = appSource();
    expect(src.match(/fallback=\{lazyViewFallback\}/g)).toHaveLength(3);
    expect(src).toContain('fallback={searchOpen ? lazyViewFallback : null}');
    expect(src).toContain('fallback={liveModalOpen ? lazyViewFallback : null}');
    expect(src).toContain('fallback={workspaceOpen ? lazyViewFallback : null}');
    expect(src.match(/fallback=\{null\}/g)).toBeNull();
    expect(src).toContain('role="status"');
    expect(src).toContain('Loading…');
  });
});