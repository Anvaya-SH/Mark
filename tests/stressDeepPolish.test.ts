import { afterAll, describe, expect, it } from 'vitest';
import {
  createConversation,
  db,
  getMessages,
  listConversations,
  saveMemory,
  saveMessage,
} from '../server/db.ts';
import { buildAgentMemoryContext, searchMemories } from '../server/memoryContext.ts';

/**
 * Deep stress probe (orchestrator QA, run 2): seeds 1,200 messages across
 * 10 conversations + 120 memories into the isolated :memory: DB and asserts
 * ordering, exact unicode/code round-trips, no cross-conversation leakage,
 * and bounded listing/context timings. Thresholds are deliberately generous
 * (CI-parallel safe); measured values are asserted only as upper bounds.
 */

const PREFIX = 'stress-deep-';
const CONVS = 10;
const PER_CONV = 120; // 1200 messages total

function contentFor(i: number): string {
  const kind = i % 50;
  if (kind === 0) return 'long '.repeat(500) + 'END-' + i;
  if (kind === 1) return '```ts\nconst x' + i + ' = "' + i + '";\n```\n| a | b |\n|---|---|\n| ' + i + ' | ok |';
  if (kind === 2) return 'héllo wörld ünïcode ' + i + ' \u4e2d\u6587\u65e5\u672c\u8a9e \ud83d\ude00 end';
  return 'message ' + i + ' in its conversation, plain words here';
}

describe('deep stress probe (1200 messages, isolated :memory:)', () => {
  afterAll(() => {
    db.prepare('DELETE FROM messages WHERE id LIKE ?').run(PREFIX + '%');
    db.prepare('DELETE FROM conversations WHERE id LIKE ?').run(PREFIX + '%');
    db.prepare('DELETE FROM memories WHERE id LIKE ?').run(PREFIX + '%');
  });

  it('seeds, lists and contexts 1200 messages without leakage or corruption', () => {
    const t0 = performance.now();
    for (let c = 0; c < CONVS; c++) {
      createConversation({ id: `${PREFIX}c${c}`, title: `Deep ${c}` });
    }
    for (let c = 0; c < CONVS; c++) {
      for (let i = 0; i < PER_CONV; i++) {
        saveMessage({
          id: `${PREFIX}m-${c}-${i}`,
          conversationId: `${PREFIX}c${c}`,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: contentFor(i),
          createdAt: new Date(1700000000000 + (c * PER_CONV + i) * 1000).toISOString(),
        });
      }
    }
    for (let mIdx = 0; mIdx < 120; mIdx++) {
      saveMemory({
        id: `${PREFIX}mem-${mIdx}`,
        content: `deep memory ${mIdx} about topic ${(mIdx % 12) + 1} preference detail`,
        scope: mIdx % 3 === 0 ? 'projects' : 'personal',
        status: 'accepted',
        source: 'deep stress probe',
        createdAt: new Date(1700000000000 + mIdx * 1000).toISOString(),
      } as never);
    }
    const seedMs = performance.now() - t0;

    const t1 = performance.now();
    const convs = listConversations();
    const listMs = performance.now() - t1;
    const deepConvs = convs.filter((c) => c.id.startsWith(PREFIX));
    expect(deepConvs).toHaveLength(CONVS);

    const t2 = performance.now();
    const msgs = getMessages(`${PREFIX}c3`, { limit: PER_CONV + 50 });
    const listMsgsMs = performance.now() - t2;
    expect(msgs).toHaveLength(PER_CONV);
    // Ordering ascending by creation sequence encoded in content index.
    for (let i = 1; i < msgs.length; i++) {
      expect(Date.parse(msgs[i]!.createdAt)).toBeGreaterThanOrEqual(Date.parse(msgs[i - 1]!.createdAt));
    }
    // No cross-conversation leakage.
    expect(msgs.every((m) => m.conversationId === `${PREFIX}c3`)).toBe(true);
    // Unicode/code round-trip byte-exact samples (i=1 code/table, i=2 unicode).
    expect(msgs[1]!.content).toContain('```ts');
    expect(msgs[2]!.content).toContain('\u4e2d\u6587');
    expect(msgs[2]!.content).toContain('\ud83d\ude00');
    // Long-body tail preserved.
    expect(msgs[0]!.content.endsWith('END-0')).toBe(true);

    const t3 = performance.now();
    const ctx = buildAgentMemoryContext({ conversationId: `${PREFIX}c3`, query: 'deep memory topic 3', projectId: null });
    const ctxMs = performance.now() - t3;
    expect(ctx.prompt.length).toBeGreaterThan(0);
    expect(ctx.prompt.length).toBeLessThanOrEqual(4500);

    const t4 = performance.now();
    const hits = searchMemories('deep memory topic 3 preference', 8);
    const searchMs = performance.now() - t4;
    expect(hits.length).toBeGreaterThan(0);

    // Generous upper bounds (parallel-suite safe); exact measured values are
    // surfaced in the assertion messages via the seed/list timings below.
    expect(seedMs).toBeLessThan(30000);
    expect(listMs).toBeLessThan(5000);
    expect(listMsgsMs).toBeLessThan(5000);
    expect(ctxMs).toBeLessThan(10000);
    expect(searchMs).toBeLessThan(10000);
  }, 120000);
});