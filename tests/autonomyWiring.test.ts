import { describe, expect, it } from 'vitest';
import {
  createConversation,
  getHomeCards,
  saveMemory,
  saveMessage,
} from '../server/db.ts';
import {
  dreamRunStore,
  goalsStore,
  notificationStore,
  runDreamNow,
} from '../server/autonomyStores.ts';
import { buildAgentMemoryContext } from '../server/memoryContext.ts';
import { defaultUsageStore, usageSnapshot } from '../server/usageMeter.ts';

const PLAN = JSON.stringify({
  memoryCandidates: [{ content: 'Prefers morning planning sessions', kind: 'preference', scope: 'preferences', confidence: 0.8 }],
  panelProposals: [{ title: 'Dream wiring checklist', items: [{ label: 'Step one' }, { label: 'Step two' }] }],
  followUpProposals: [],
  briefingBullets: ['Dream wiring found open loops worth surfacing'],
  skillProposals: [],
});

describe('autonomy wiring (dream v2 end to end)', () => {
  it('consolidates, applies plan, briefs exactly once, records run + usage + notification', async () => {
    const convA = createConversation({ title: 'Wiring chat A' });
    const convB = createConversation({ title: 'Wiring chat B' });
    saveMessage({
      id: 'wire-u1', conversationId: convA.id, role: 'user',
      content: 'Please help me plan the launch checklist for next week.',
      createdAt: new Date().toISOString(),
    } as never);
    saveMessage({
      id: 'wire-a1', conversationId: convA.id, role: 'assistant',
      content: 'Here is the plan.',
      createdAt: new Date().toISOString(),
      presentation: {
        kind: 'text',
        actionItems: [{ title: 'Ship the dream wiring test', done: false }],
      },
    } as never);
    saveMessage({
      id: 'wire-u2', conversationId: convB.id, role: 'user',
      content: 'What did we decide about the pricing page last time?',
      createdAt: new Date().toISOString(),
    } as never);

    for (const id of ['wire-dup-1', 'wire-dup-2']) {
      saveMemory({
        id, content: 'Duplicate wiring memory entry', scope: 'personal', status: 'accepted',
        source: 'heuristic:test', sourceType: 'conversation', createdAt: new Date().toISOString(),
      } as never);
    }

    const result = await runDreamNow({ decide: async () => PLAN, trigger: 'manual' });

    expect(result.consolidatedCount).toBeGreaterThanOrEqual(1);
    expect(result.candidatesCreated).toBe(1);
    expect(result.proactivityCardId).toBe('hc-memory-dream');
    expect(getHomeCards().some((c) => c.id === 'hc-memory-dream')).toBe(true);

    const latest = dreamRunStore.latest();
    expect(latest?.id).toBe(result.id);
    expect(latest?.trigger).toBe('manual');

    const notes = notificationStore.list({ limit: 10 });
    expect(notes.some((n) => n.kind === 'dream_done')).toBe(true);

    const snap = usageSnapshot(defaultUsageStore.getState()) as unknown as { creditsBySubsystem: Record<string, number> };
    expect(snap.creditsBySubsystem.memory_dream ?? 0).toBeGreaterThanOrEqual(12);

    const loops = goalsStore.listLoops('open').map((l) => l.title);
    expect(loops).toContain('Ship the dream wiring test');

    const first = buildAgentMemoryContext({ conversationId: convB.id, query: 'pricing page', includeBriefing: true });
    expect(first.prompt).toContain('While you were away');
    expect(first.prompt).toContain('Dream wiring found open loops');

    const second = buildAgentMemoryContext({ conversationId: convB.id, query: 'pricing page', includeBriefing: true });
    expect(second.prompt).not.toContain('While you were away');

    // Idempotency: same plan again must not duplicate the pending memory or panel.
    const again = await runDreamNow({ decide: async () => PLAN, trigger: 'manual' });
    expect(again.candidatesCreated).toBe(0);
    const panelTitles = getHomeCards()
      .filter((c) => c.kind === 'widget')
      .map((c) => c.presentation?.header?.title ?? '');
    expect(panelTitles.filter((t) => t === 'Dream wiring checklist').length).toBeLessThanOrEqual(1);
  });
});