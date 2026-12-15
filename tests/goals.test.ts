import { describe, expect, it } from 'vitest';
import {
  GOALS_KV_KEY,
  createInMemoryGoalsStore,
  createKvGoalsStore,
  deriveOpenLoops,
  normalizeGoalTitle,
  type GoalsKv,
  type StructuralMessage,
} from '../server/goals.ts';

const T0 = '2026-12-12T10:00:00.000Z';
const T1 = '2026-12-12T11:00:00.000Z';
const T2 = '2026-12-12T12:00:00.000Z';

class FakeKv implements GoalsKv {
  map = new Map<string, unknown>();
  get(key: string): unknown {
    return this.map.get(key);
  }
  set(key: string, value: unknown): void {
    this.map.set(key, value);
  }
}

describe('normalizeGoalTitle', () => {
  it('lowercases, collapses whitespace, trims and strips trailing punctuation', () => {
    expect(normalizeGoalTitle('  Ship   Portfolio!! ')).toBe('ship portfolio');
    expect(normalizeGoalTitle('Book flights.')).toBe('book flights');
    expect(normalizeGoalTitle('Watch Titan prices < ₹2,500?')).toBe('watch titan prices < ₹2,500');
    expect(normalizeGoalTitle('   ')).toBe('');
  });
});

describe('deriveOpenLoops', () => {
  it('derives mixed done/open from actionItems and timeline, last occurrence wins per normalized title', () => {
    const messages: StructuralMessage[] = [
      {
        id: 'm1',
        conversationId: 'conv-1',
        presentation: {
          actionItems: [
            { title: 'Book flights', done: false },
            { title: 'Send invoice', done: true },
          ],
          timeline: [
            { title: 'Research hotels', status: 'done' },
            { title: 'Pack bags', status: 'pending' },
          ],
        },
      },
      {
        id: 'm2',
        conversationId: 'conv-2',
        presentation: {
          actionItems: [{ title: 'book   FLIGHTS.', done: true }],
          timeline: [{ title: 'Research Hotels', status: 'in-progress' }],
        },
      },
      { id: 'm3', conversationId: 'conv-3', presentation: null },
      { id: 'm4' },
    ];
    const derived = deriveOpenLoops(messages);
    expect(derived).toHaveLength(4);
    expect(Object.fromEntries(derived.map((d) => [normalizeGoalTitle(d.title), d.state]))).toEqual({
      'book flights': 'done',
      'send invoice': 'done',
      'research hotels': 'open',
      'pack bags': 'open',
    });
    const flights = derived.find((d) => normalizeGoalTitle(d.title) === 'book flights');
    expect(flights).toMatchObject({ title: 'book   FLIGHTS.', conversationId: 'conv-2', state: 'done' });
    const hotels = derived.find((d) => normalizeGoalTitle(d.title) === 'research hotels');
    expect(hotels).toMatchObject({ conversationId: 'conv-2', state: 'open' });
    const invoice = derived.find((d) => normalizeGoalTitle(d.title) === 'send invoice');
    expect(invoice).toMatchObject({ conversationId: 'conv-1', state: 'done' });
  });

  it('skips sensitive, empty and over-160-char titles', () => {
    const derived = deriveOpenLoops([
      {
        id: 'm1',
        conversationId: 'conv-1',
        presentation: {
          actionItems: [
            { title: 'Use sk-abcdefghij1234567890 key', done: false },
            { title: '   ', done: false },
            { title: '!!!', done: false },
            { title: 'x'.repeat(161), done: false },
            { title: 'Legitimate task', done: false },
          ],
          timeline: [{ title: 'y'.repeat(160), status: 'pending' }],
        },
      },
    ]);
    expect(derived.map((d) => d.title)).toEqual(['Legitimate task', 'y'.repeat(160)]);
  });

  it('returns [] for non-array input', () => {
    expect(deriveOpenLoops(undefined as unknown as StructuralMessage[])).toEqual([]);
  });
});

describe('goals store: upsert dedupe', () => {
  it('dedupes by normalized title preserving id/createdAt, merging provided fields only', () => {
    const store = createInMemoryGoalsStore();
    const first = store.upsertGoal({ title: 'Ship Portfolio', nextStep: 'Draft outline', nowIso: T0 });
    expect(first.id).toMatch(/^goal-/);
    expect(first.state).toBe('active');
    expect(first.createdAt).toBe(T0);
    expect(first.updatedAt).toBe(T0);

    const second = store.upsertGoal({
      title: '  ship   portfolio!! ',
      state: 'blocked',
      sourceEvidence: 'message:m1',
      nowIso: T1,
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(T0);
    expect(second.updatedAt).toBe(T1);
    expect(second.state).toBe('blocked');
    expect(second.nextStep).toBe('Draft outline');
    expect(second.sourceEvidence).toBe('message:m1');
    expect(store.listGoals()).toHaveLength(1);
  });

  it('rejects empty, overlong and sensitive goal/loop titles', () => {
    const store = createInMemoryGoalsStore();
    expect(() => store.upsertGoal({ title: '  ' })).toThrow(/title is required/);
    expect(() => store.upsertGoal({ title: 'x'.repeat(161) })).toThrow(/at most 160/);
    expect(() => store.upsertGoal({ title: 'Use sk-abcdefghij1234567890 key' })).toThrow(/sensitive/);
    expect(() => store.upsertLoop({ title: 'Use sk-abcdefghij1234567890 key' })).toThrow(/sensitive/);
    expect(store.listGoals()).toHaveLength(0);
    expect(store.listLoops()).toHaveLength(0);
  });

  it('returns deep copies that cannot mutate stored state', () => {
    const store = createInMemoryGoalsStore();
    store.upsertGoal({ title: 'Ship portfolio', nowIso: T0 });
    const listed = store.listGoals();
    listed[0].title = 'Mutated';
    listed[0].state = 'dropped';
    expect(store.listGoals()[0]).toMatchObject({ title: 'Ship portfolio', state: 'active' });
  });
});

describe('goals store: transitions and heartbeat', () => {
  it('transitions goal state, heartbeats, and returns null for unknown ids', () => {
    const store = createInMemoryGoalsStore();
    const goal = store.upsertGoal({ title: 'Ship portfolio', nowIso: T0 });

    const blocked = store.setGoalState(goal.id, 'blocked', T1);
    expect(blocked).toMatchObject({ id: goal.id, state: 'blocked', createdAt: T0, updatedAt: T1 });

    const beat = store.heartbeatGoal(goal.id, T2);
    expect(beat).toMatchObject({ state: 'blocked', lastHeartbeatAt: T2, updatedAt: T2, createdAt: T0 });

    const done = store.setGoalState(goal.id, 'done', T2);
    expect(done?.state).toBe('done');
    expect(store.listGoals()[0].lastHeartbeatAt).toBe(T2);

    expect(store.setGoalState('goal-missing', 'done', T2)).toBeNull();
    expect(store.heartbeatGoal('goal-missing', T2)).toBeNull();
  });

  it('transitions loop state and filters listLoops by state', () => {
    const store = createInMemoryGoalsStore();
    const a = store.upsertLoop({ title: 'Book flights', conversationId: 'conv-1', nowIso: T0 });
    const b = store.upsertLoop({ title: 'Send invoice', state: 'done', source: 'dream', nowIso: T0 });
    expect(a).toMatchObject({ title: 'Book flights', conversationId: 'conv-1', state: 'open', source: 'manual', createdAt: T0 });
    expect(b).toMatchObject({ state: 'done', source: 'dream' });

    const dropped = store.setLoopState(a.id, 'dropped', T1);
    expect(dropped).toMatchObject({ id: a.id, state: 'dropped', updatedAt: T1, createdAt: T0 });
    expect(store.setLoopState('loop-missing', 'open', T1)).toBeNull();

    expect(store.listLoops('dropped').map((l) => l.id)).toEqual([a.id]);
    expect(store.listLoops('done').map((l) => l.id)).toEqual([b.id]);
    expect(store.listLoops('open')).toEqual([]);
    expect(store.listLoops()).toHaveLength(2);
  });
});

describe('mergeDerivedLoops', () => {
  const messages: StructuralMessage[] = [
    {
      id: 'm1',
      conversationId: 'conv-1',
      presentation: {
        actionItems: [
          { title: 'Book flights', done: false },
          { title: 'Send invoice', done: true },
        ],
      },
    },
  ];

  it('adds new loops, then is idempotent, then counts only real changes', () => {
    const store = createInMemoryGoalsStore();
    expect(store.mergeDerivedLoops(messages, T0)).toEqual({ added: 2, updated: 0 });
    expect(store.listLoops()).toMatchObject([
      { title: 'Book flights', conversationId: 'conv-1', state: 'open', source: 'turn', createdAt: T0, updatedAt: T0 },
      { title: 'Send invoice', conversationId: 'conv-1', state: 'done', source: 'turn', createdAt: T0, updatedAt: T0 },
    ]);

    expect(store.mergeDerivedLoops(messages, T1)).toEqual({ added: 0, updated: 0 });
    expect(store.listLoops().every((l) => l.updatedAt === T0)).toBe(true);

    const changed: StructuralMessage[] = [
      {
        id: 'm2',
        conversationId: 'conv-1',
        presentation: {
          actionItems: [
            { title: 'Book flights', done: true },
            { title: 'Pack bags', done: false },
          ],
        },
      },
    ];
    expect(store.mergeDerivedLoops(changed, T2)).toEqual({ added: 1, updated: 1 });
    const loops = store.listLoops();
    expect(loops).toHaveLength(3);
    expect(loops.find((l) => l.title === 'Book flights')).toMatchObject({ state: 'done', updatedAt: T2 });
    expect(loops.find((l) => l.title === 'Pack bags')).toMatchObject({ state: 'open', source: 'turn', createdAt: T2 });
    expect(loops.find((l) => l.title === 'Send invoice')).toMatchObject({ state: 'done', updatedAt: T0 });
  });
});

describe('kv goals store', () => {
  it('round-trips goals and loops through a second store instance over the same kv', () => {
    const kv = new FakeKv();
    const first = createKvGoalsStore(kv);
    const goal = first.upsertGoal({ title: 'Ship portfolio', nextStep: 'Draft outline', nowIso: T0 });
    first.heartbeatGoal(goal.id, T1);
    first.upsertLoop({ title: 'Book flights', conversationId: 'conv-1', nowIso: T0 });

    const raw = kv.get(GOALS_KV_KEY) as { goals: unknown[]; loops: unknown[] };
    expect(raw.goals).toHaveLength(1);
    expect(raw.loops).toHaveLength(1);
    expect(GOALS_KV_KEY).toBe('goalsStoreV1');

    const second = createKvGoalsStore(kv);
    expect(second.listGoals()).toEqual(first.listGoals());
    expect(second.listGoals()[0]).toMatchObject({ title: 'Ship portfolio', lastHeartbeatAt: T1 });
    expect(second.listLoops()).toEqual(first.listLoops());

    second.setGoalState(goal.id, 'done', T2);
    expect(first.listGoals()[0].state).toBe('done');
  });

  it('honours a custom kv key', () => {
    const kv = new FakeKv();
    const store = createKvGoalsStore(kv, 'customGoalsKey');
    store.upsertGoal({ title: 'Ship portfolio', nowIso: T0 });
    expect(kv.get('customGoalsKey')).toBeTruthy();
    expect(kv.get(GOALS_KV_KEY)).toBeUndefined();
  });
});
