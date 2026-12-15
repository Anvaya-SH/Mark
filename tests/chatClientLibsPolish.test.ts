import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { readableStepLabel, readableToolLabel } from '../src/lib/toolActivity';
import {
  readConversationSelection,
  resolveConversationSelection,
  saveConversationSelection,
} from '../src/lib/conversationSelection';
import { isWithinBottomMargin, nextTranscriptFollowing } from '../src/lib/useTranscriptScroll';
import type { ConversationSummaryItem, ProjectItem } from '../shared/types';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const conversation = (id: string, projectId: string | null = null, updatedAt = '') =>
  ({ id, projectId, updatedAt } as ConversationSummaryItem);
const project = (id: string) => ({ id } as ProjectItem);

describe('tool activity labels (A30)', () => {
  it('never shows provider correlation IDs as labels', () => {
    expect(readableToolLabel('call_00_yf47x9', 'web_search')).toBe('web_search');
    expect(readableToolLabel('toolu_01Hxyz987', 'web_search')).toBe('web_search');
    expect(readableToolLabel('fc_123456789', 'web_search')).toBe('web_search');
    expect(readableToolLabel('550e8400-e29b-41d4-a716-446655440000', 'memory')).toBe('memory');
    expect(readableToolLabel('a94a8fe5ccb19ba61c4c0873d391e987982fbbd3', 'memory')).toBe('memory');
    expect(readableToolLabel('call_abc')).toBe('Tool action');
    expect(readableToolLabel('run_command')).toBe('run_command');
  });

  it('does not render status-only text as a (fake) running/error label', () => {
    expect(readableToolLabel('running', 'web_search')).toBe('web_search');
    expect(readableToolLabel('Running', 'done')).toBe('Tool action');
    expect(readableToolLabel('pending')).toBe('Tool action');
    expect(readableToolLabel('unknown', 'memory')).toBe('memory');
    expect(readableToolLabel('Tool action', 'browser_control')).toBe('browser_control');
    expect(readableToolLabel(' \u2014 ')).toBe('Tool action');
    expect(readableToolLabel('null', 'calendar')).toBe('calendar');
  });

  it('strips leading status words already conveyed by the status dot', () => {
    expect(readableToolLabel('Running web_search')).toBe('web_search');
    expect(readableToolLabel('running: Reading memory')).toBe('Reading memory');
    expect(readableToolLabel('Error: connection refused')).toBe('connection refused');
    expect(readableToolLabel('Error handling guide')).toBe('Error handling guide');
    expect(readableToolLabel('Reading context & memory')).toBe('Reading context & memory');
  });

  it('normalizes whitespace and tolerates nullish runtime data', () => {
    expect(readableToolLabel('  Reading   \n context  ')).toBe('Reading context');
    expect(readableToolLabel(null, undefined, '  ')).toBe('Tool action');
    expect(readableStepLabel(undefined, 'web_search')).toBe('web_search');
    expect(readableStepLabel(null, null)).toBe('Tool action');
    expect(readableStepLabel('call_old', 'terminal')).toBe('Tool action');
    expect(readableStepLabel('call_old', 'Terminal')).toBe('Tool action');
    expect(readableStepLabel('call_old', 'call')).toBe('Tool action');
    expect(readableStepLabel('', 'terminal')).toBe('Tool action');
  });
});

describe('conversation selection hardening (A30)', () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubStorage = (initial?: string) => {
    const data = new Map<string, string>(initial !== undefined ? [['mark.conversationSelection', initial]] : []);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    });
    return data;
  };

  it('rejects blank or non-object stored selections instead of trusting them', () => {
    stubStorage(JSON.stringify({ mainId: '   ', last: { kind: 'project', projectId: 'p1' } }));
    expect(readConversationSelection()).toBeNull();
    stubStorage(JSON.stringify(['chat-1']));
    expect(readConversationSelection()).toBeNull();
    stubStorage(JSON.stringify({ mainId: ' chat-1 ', last: { kind: 'project', projectId: '  ' } }));
    expect(readConversationSelection()).toEqual({ mainId: 'chat-1', last: { kind: 'main' } });
  });

  it('refuses to overwrite a stored selection with a blank transient ID', () => {
    const data = stubStorage(JSON.stringify({ mainId: 'good', last: { kind: 'main' } }));
    saveConversationSelection({ mainId: '   ', last: { kind: 'project', projectId: 'p1' } });
    expect(readConversationSelection()).toEqual({ mainId: 'good', last: { kind: 'main' } });
    saveConversationSelection({ mainId: ' next ', last: { kind: 'project', projectId: ' ' } });
    expect(data.get('mark.conversationSelection')).toBe(JSON.stringify({ mainId: 'next', last: { kind: 'main' } }));
  });

  it('preserves saved IDs when lists are unavailable (null or undefined)', () => {
    const saved = { mainId: 'chat-2', last: { kind: 'project' as const, projectId: 'gone' } };
    expect(resolveConversationSelection(saved, null, null)).toEqual(saved);
    expect(resolveConversationSelection(saved, undefined as never, undefined as never)).toEqual(saved);
    expect(resolveConversationSelection({ mainId: '  ', last: { kind: 'main' } }, null, null)).toEqual({
      mainId: 'conv-main',
      last: { kind: 'main' },
    });
  });

  it('picks the most recently updated main chat even if the list is reordered', () => {
    const reordered = [
      conversation('older', null, '2026-01-01T00:00:00.000Z'),
      conversation('newer', null, '2026-12-01T00:00:00.000Z'),
      conversation('project-chat', 'p1', '2026-12-20T00:00:00.000Z'),
    ];
    expect(resolveConversationSelection(null, reordered, [])).toEqual({ mainId: 'newer', last: { kind: 'main' } });
    const undated = [conversation('first'), conversation('second')];
    expect(resolveConversationSelection(null, undated, []).mainId).toBe('first');
    expect(resolveConversationSelection(null, [conversation('  '), conversation('real')], []).mainId).toBe('real');
  });

  it('still discards a deleted project once projects have loaded', () => {
    const saved = { mainId: 'chat-2', last: { kind: 'project' as const, projectId: 'gone' } };
    expect(resolveConversationSelection(saved, [conversation('chat-2')], [])).toEqual({
      mainId: 'chat-2',
      last: { kind: 'main' },
    });
    expect(resolveConversationSelection(saved, [conversation('chat-2')], [project('gone')])).toEqual(saved);
  });
});

describe('transcript follow-state anchoring (A30)', () => {
  it('measures the 24px bottom margin', () => {
    expect(isWithinBottomMargin(976, 1000)).toBe(true);
    expect(isWithinBottomMargin(975, 1000)).toBe(false);
    expect(isWithinBottomMargin(0, 0)).toBe(true);
  });

  it('keeps following through streaming growth (no movement reading)', () => {
    expect(nextTranscriptFollowing({ following: true, top: 1000, previousTop: 1000, maxTop: 2000 })).toBe(true);
  });

  it('never hijacks a reader who scrolled up when content grows', () => {
    expect(nextTranscriptFollowing({ following: false, top: 1000, previousTop: 1000, maxTop: 5000 })).toBe(false);
    expect(nextTranscriptFollowing({ following: false, top: 1000, previousTop: 1000, maxTop: 1010 })).toBe(false);
  });

  it('unfollows on any upward movement, including 1px steps the old epsilon swallowed', () => {
    expect(nextTranscriptFollowing({ following: true, top: 999, previousTop: 1000, maxTop: 1000 })).toBe(false);
    expect(nextTranscriptFollowing({ following: true, top: 500, previousTop: 1000, maxTop: 2000 })).toBe(false);
  });

  it('re-follows only when scrolling down into the bottom margin', () => {
    expect(nextTranscriptFollowing({ following: false, top: 980, previousTop: 900, maxTop: 1000 })).toBe(true);
    expect(nextTranscriptFollowing({ following: false, top: 981, previousTop: 980, maxTop: 1000 })).toBe(true);
    expect(nextTranscriptFollowing({ following: false, top: 900, previousTop: 800, maxTop: 1000 })).toBe(false);
  });

  it('survives the browser clamp after content shrinks while pinned to the bottom', () => {
    expect(nextTranscriptFollowing({ following: true, top: 900, previousTop: 900, maxTop: 900 })).toBe(true);
  });
});

describe('transcript scroll listener lifecycle (A30, source)', () => {
  const src = () => read('src/lib/useTranscriptScroll.ts');

  it('registers gesture-intent listeners and removes every one of them', () => {
    const source = src();
    for (const event of ['wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'scrollend', 'scroll']) {
      expect(source).toContain('addEventListener(' + String.fromCharCode(39) + event + String.fromCharCode(39));
      expect(source).toContain('removeEventListener(' + String.fromCharCode(39) + event + String.fromCharCode(39));
    }
    expect(source).toContain('observer.disconnect()');
    expect(source).toContain('cancelAnimationFrame');
  });

  it('releases follow on wheel-up / finger-down gestures during reveal', () => {
    const source = src();
    expect(source).toContain('event.deltaY < 0');
    expect(source).toContain('y - touchStartY > 8');
    expect(source).toContain('revealing = !instant.current');
  });

  it('only clears controls it installed, so a remount cannot be clobbered', () => {
    expect(src()).toContain('controls.current === myControls');
  });
});
