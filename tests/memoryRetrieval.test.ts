import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryItem } from '../shared/types.ts';
import { rankMemories } from '../server/memoryRetrieval.ts';

const fixtures = vi.hoisted(() => ({ memories: [] as import('../shared/types.ts').MemoryItem[] }));
vi.mock('../server/db.ts', () => ({
  getMemories: () => fixtures.memories,
  getConversationPrecisIndex: () => [],
  getMessages: () => [],
  getSessionPrecis: () => undefined,
  bumpMemoryAccess: vi.fn(),
}));
import { buildAgentMemoryContext, searchMemories } from '../server/memoryContext.ts';

function memory(id: string, content: string, extra: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id, content, scope: 'personal', status: 'accepted', source: 'test', kind: 'fact',
    createdAt: '2026-01-01T00:00:00.000Z', ...extra,
  };
}

describe('memory retrieval relevance', () => {
  const order = memory('related', 'The user placed a bicycle order', { createdAt: '2020-01-01' });
  const unrelated = memory('unrelated', 'The user has a green umbrella', {
    createdAt: '2026-01-01', importance: 1, accessCount: 100,
  });
  const pinned = memory('pinned', 'A pinned unrelated astronomy fact', { pinned: true });

  beforeEach(() => { fixtures.memories = []; });

  it('keeps lexical and synonym matches, but not an unrelated recent, important memory', () => {
    const ids = rankMemories([unrelated, order], 'buy bicycle', { now: Date.parse('2026-01-01') })
      .map((result) => result.memory.id);
    expect(ids).toEqual(['related']);
  });

  it('keeps a subject-key match and an unrelated pinned memory', () => {
    const byKey = memory('key', 'Likes quiet evenings', { subjectKey: 'pref:bicycle' });
    const ids = rankMemories([unrelated, byKey, pinned], 'bicycle').map((result) => result.memory.id);
    expect(ids).toEqual(expect.arrayContaining(['key', 'pinned']));
    expect(ids).not.toContain('unrelated');
  });

  it('keeps the existing empty-query behavior but does not treat stopword-only text as a match', () => {
    expect(rankMemories([unrelated, pinned], '').map((result) => result.memory.id))
      .toEqual(expect.arrayContaining(['unrelated', 'pinned']));
    expect(rankMemories([unrelated, pinned], 'the').map((result) => result.memory.id)).toEqual(['pinned']);
  });

  it('retains the profile and pinned context while omitting unrelated non-profile facts', () => {
    const profile = memory('profile', 'Prefers quiet rooms', { kind: 'preference', scope: 'preferences' });
    fixtures.memories = [unrelated, order, pinned, profile];
    const context = buildAgentMemoryContext({ query: 'buy bicycle', trackAccess: false });
    expect(context.prompt).toContain(profile.content.replace('Prefers ', ''));
    expect(context.prompt).toContain(order.content);
    expect(context.prompt).toContain(pinned.content);
    expect(context.prompt).not.toContain(unrelated.content);
    expect(searchMemories('buy bicycle').map((item) => item.id)).not.toContain('unrelated');
  });
});
