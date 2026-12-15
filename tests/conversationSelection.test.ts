import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationSummaryItem, ProjectItem } from '../shared/types';
import { readConversationSelection, resolveConversationSelection, saveConversationSelection } from '../src/lib/conversationSelection';

const conversation = (id: string, projectId: string | null = null) => ({ id, projectId } as ConversationSummaryItem);
const project = (id: string) => ({ id } as ProjectItem);

describe('conversation selection', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('persists the selected main chat and project separately', () => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    });
    const selected = { mainId: 'chat-2', last: { kind: 'project' as const, projectId: 'project-1' } };
    saveConversationSelection(selected);
    expect(readConversationSelection()).toEqual(selected);
    expect(resolveConversationSelection(selected, [conversation('chat-2')], [project('project-1')])).toEqual(selected);
  });

  it('falls back to an existing main chat when a saved chat is missing or belongs to a project', () => {
    const saved = { mainId: 'old', last: { kind: 'main' as const } };
    expect(resolveConversationSelection(saved, [conversation('old', 'p'), conversation('new')], [])).toEqual({ mainId: 'new', last: { kind: 'main' } });
    expect(resolveConversationSelection(saved, [], [])).toEqual({ mainId: 'conv-main', last: { kind: 'main' } });
  });

  it('discards a deleted project but does not discard saved IDs on a fetch failure', () => {
    const saved = { mainId: 'chat-2', last: { kind: 'project' as const, projectId: 'gone' } };
    expect(resolveConversationSelection(saved, [conversation('chat-2')], [])).toEqual({ mainId: 'chat-2', last: { kind: 'main' } });
    expect(resolveConversationSelection(saved, null, null)).toEqual(saved);
  });

  it('uses the latest existing main chat when storage is empty or invalid', () => {
    vi.stubGlobal('localStorage', { getItem: () => null });
    const available = [conversation('project-chat', 'p'), conversation('latest'), conversation('conv-main')];
    expect(resolveConversationSelection(readConversationSelection(), available, [])).toEqual({ mainId: 'latest', last: { kind: 'main' } });
    expect(resolveConversationSelection({ mainId: 'conv-main', last: { kind: 'main' } }, available, []).mainId).toBe('conv-main');
    expect(resolveConversationSelection(null, null, []).mainId).toBe('conv-main');
  });

  it('handles unavailable and malformed storage', () => {
    vi.stubGlobal('localStorage', { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } });
    expect(readConversationSelection()).toBeNull();
    expect(resolveConversationSelection(readConversationSelection(), [conversation('latest')], []).mainId).toBe('latest');
    expect(() => saveConversationSelection({ mainId: 'chat', last: { kind: 'main' } })).not.toThrow();
    vi.stubGlobal('localStorage', { getItem: () => '{bad json' });
    expect(readConversationSelection()).toBeNull();
  });
});
