import { describe, expect, it } from 'vitest';
import {
  MAX_PENDING_INBOX,
  computePriority,
  createInMemoryProactivityInboxStore,
  createKvProactivityInboxStore,
  normalizeInboxTitle,
  type AddInboxItemInput,
  type ProactivityInboxKv,
} from '../server/proactivityInbox.ts';

const T0 = new Date('2026-12-12T10:00:00.000Z');
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs).toISOString();

function input(overrides: Partial<AddInboxItemInput> = {}): AddInboxItemInput {
  return {
    kind: 'proactive',
    title: 'Bill due',
    salience: 0.8,
    urgency: 0.5,
    confidence: 0.25,
    nowIso: at(0),
    ...overrides,
  };
}

class FakeKv implements ProactivityInboxKv {
  private data = new Map<string, unknown>();
  get(key: string): unknown {
    const value = this.data.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }
  set(key: string, value: unknown): void {
    this.data.set(key, structuredClone(value));
  }
}

describe('computePriority', () => {
  it('weights salience 0.5, urgency 0.3, confidence 0.2', () => {
    expect(computePriority({ salience: 0, urgency: 0, confidence: 0 })).toBe(0);
    expect(computePriority({ salience: 1, urgency: 1, confidence: 1 })).toBe(1);
    // 0.5*0.8 + 0.3*0.5 + 0.2*0.25 = 0.4 + 0.15 + 0.05
    expect(computePriority({ salience: 0.8, urgency: 0.5, confidence: 0.25 })).toBe(0.6);
    expect(computePriority({ salience: 1, urgency: 0, confidence: 0 })).toBe(0.5);
    expect(computePriority({ salience: 0, urgency: 1, confidence: 0 })).toBe(0.3);
    expect(computePriority({ salience: 0, urgency: 0, confidence: 1 })).toBe(0.2);
  });

  it('rounds to 4 decimal places', () => {
    // 0.5 * 0.12345 = 0.061725 -> 0.0617
    expect(computePriority({ salience: 0.12345, urgency: 0, confidence: 0 })).toBe(0.0617);
    expect(computePriority({ salience: 0.12349, urgency: 0, confidence: 0 })).toBe(0.0617);
    expect(computePriority({ salience: 0.12351, urgency: 0, confidence: 0 })).toBe(0.0618);
  });

  it('clamps each input to 0..1', () => {
    // salience clamps to 1, urgency clamps to 0: 0.5 + 0 + 0.2*0.5
    expect(computePriority({ salience: 2, urgency: -1, confidence: 0.5 })).toBe(0.6);
    expect(computePriority({ salience: -0.5, urgency: 99, confidence: -3 })).toBe(0.3);
  });

  it('treats non-finite inputs as 0', () => {
    expect(computePriority({ salience: Number.NaN, urgency: 0.5, confidence: 0.5 })).toBe(0.25);
    expect(computePriority({ salience: 1, urgency: Number.POSITIVE_INFINITY, confidence: 1 })).toBe(0.7);
    expect(computePriority({ salience: Number.NEGATIVE_INFINITY, urgency: 0, confidence: 1 })).toBe(0.2);
    expect(computePriority({ salience: Number.NaN, urgency: Number.NaN, confidence: Number.NaN })).toBe(0);
  });
});

describe('normalizeInboxTitle', () => {
  it('lowercases, collapses whitespace and punctuation, and trims', () => {
    expect(normalizeInboxTitle('  Bill   Due! ')).toBe('bill due');
    expect(normalizeInboxTitle('BILL DUE')).toBe('bill due');
    expect(normalizeInboxTitle('Flight \u2014 gate changed')).toBe('flight gate changed');
    expect(normalizeInboxTitle('')).toBe('');
  });
});

describe('add', () => {
  it('stores a pending item with clamped scores, computed priority, and injected createdAt', () => {
    const store = createInMemoryProactivityInboxStore();
    const result = store.add(
      input({ title: '  Bill due  ', detail: '  Electricity ', prompt: ' Pay it ', salience: 2, urgency: -1 }),
    );
    expect(result.added).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.item).toMatchObject({
      kind: 'proactive',
      title: 'Bill due',
      detail: 'Electricity',
      prompt: 'Pay it',
      salience: 1,
      urgency: 0,
      confidence: 0.25,
      // 0.5*1 + 0.3*0 + 0.2*0.25
      priority: 0.55,
      dedupeKey: 'bill due',
      state: 'pending',
      createdAt: at(0),
    });
    expect(result.item?.id).toMatch(/^inbox-/);
    expect(store.pendingCount()).toBe(1);
  });

  it('omits empty detail/prompt and derives dedupeKey from the normalized title when none is given', () => {
    const store = createInMemoryProactivityInboxStore();
    const result = store.add(input({ detail: '   ', prompt: '' }));
    expect(result.added).toBe(true);
    expect(result.item?.detail).toBeUndefined();
    expect(result.item?.prompt).toBeUndefined();
    expect(result.item?.dedupeKey).toBe('bill due');
  });

  it('refuses a blank title without storing anything', () => {
    const store = createInMemoryProactivityInboxStore();
    const result = store.add(input({ title: '   ' }));
    expect(result).toEqual({ added: false, item: null, reason: 'invalid_title' });
    expect(store.pendingCount()).toBe(0);
    expect(store.listPending(at(0))).toEqual([]);
  });
});

describe('dedupe', () => {
  it('dedupes by explicit dedupeKey even when titles differ', () => {
    const store = createInMemoryProactivityInboxStore();
    expect(store.add(input({ title: 'First wording', dedupeKey: 'bill-123' })).added).toBe(true);
    const dup = store.add(input({ title: 'Different wording', dedupeKey: 'bill-123' }));
    expect(dup).toEqual({ added: false, item: null, reason: 'duplicate' });
    expect(store.pendingCount()).toBe(1);
  });

  it('dedupes by normalized title when no dedupeKey is given', () => {
    const store = createInMemoryProactivityInboxStore();
    expect(store.add(input({ title: 'Bill due!' })).added).toBe(true);
    expect(store.add(input({ title: '  BILL   DUE ' })).added).toBe(false);
    expect(store.add(input({ title: 'bill due' })).added).toBe(false);
    expect(store.pendingCount()).toBe(1);
  });

  it('dedupes by normalized title even when a different dedupeKey is supplied', () => {
    const store = createInMemoryProactivityInboxStore();
    expect(store.add(input({ title: 'Bill due', dedupeKey: 'key-a' })).added).toBe(true);
    const dup = store.add(input({ title: 'Bill Due', dedupeKey: 'key-b' }));
    expect(dup.added).toBe(false);
    expect(dup.reason).toBe('duplicate');
    expect(store.pendingCount()).toBe(1);
  });

  it('still dedupes against a snoozed (hidden) pending item', () => {
    const store = createInMemoryProactivityInboxStore();
    const first = store.add(input({ title: 'Snoozed item' }));
    expect(first.added).toBe(true);
    store.snooze(first.item!.id, at(3_600_000));
    expect(store.listPending(at(60_000))).toEqual([]);
    expect(store.add(input({ title: 'Snoozed item' })).added).toBe(false);
    expect(store.pendingCount()).toBe(1);
  });

  it('allows the same title/key again once the original is acted or dismissed', () => {
    const store = createInMemoryProactivityInboxStore();
    const first = store.add(input({ title: 'Once', dedupeKey: 'once-key' }));
    expect(first.added).toBe(true);
    store.act(first.item!.id, at(1_000));
    expect(store.add(input({ title: 'Once again', dedupeKey: 'once-key' })).added).toBe(true);

    const second = store.add(input({ title: 'Dismiss me', dedupeKey: 'bye' }));
    expect(second.added).toBe(true);
    store.dismiss(second.item!.id, at(2_000));
    expect(store.add(input({ title: 'dismiss me' })).added).toBe(true);
  });
});

describe('cap', () => {
  it('refuses beyond MAX_PENDING_INBOX with reason inbox_full, and frees a slot on act', () => {
    const store = createInMemoryProactivityInboxStore();
    for (let i = 0; i < MAX_PENDING_INBOX; i += 1) {
      expect(store.add(input({ title: `Item ${i}`, dedupeKey: `item-${i}` })).added).toBe(true);
    }
    expect(store.pendingCount()).toBe(MAX_PENDING_INBOX);
    const over = store.add(input({ title: 'One too many' }));
    expect(over).toEqual({ added: false, item: null, reason: 'inbox_full' });
    expect(store.pendingCount()).toBe(MAX_PENDING_INBOX);

    const [first] = store.listPending(at(0));
    store.act(first.id, at(1_000));
    expect(store.pendingCount()).toBe(MAX_PENDING_INBOX - 1);
    expect(store.add(input({ title: 'One too many' })).added).toBe(true);
    expect(store.pendingCount()).toBe(MAX_PENDING_INBOX);
  });
});

describe('listPending ordering', () => {
  it('sorts by priority desc, then createdAt desc', () => {
    const store = createInMemoryProactivityInboxStore();
    // priority 0.2, oldest
    store.add(input({ title: 'Low older', salience: 0, urgency: 0, confidence: 1, nowIso: at(0) }));
    // priority 0.9
    store.add(input({ title: 'High', salience: 1, urgency: 1, confidence: 0.5, nowIso: at(1_000) }));
    // priority 0.2, newer than Low older -> wins the tie
    store.add(input({ title: 'Low newer', salience: 0, urgency: 0, confidence: 1, nowIso: at(2_000) }));
    // priority 0.5, newest overall but below High
    store.add(input({ title: 'Mid newest', salience: 1, urgency: 0, confidence: 0, nowIso: at(3_000) }));

    const titles = store.listPending(at(4_000)).map((item) => item.title);
    expect(titles).toEqual(['High', 'Mid newest', 'Low newer', 'Low older']);
  });
});

describe('snooze', () => {
  it('hides the item until snoozeUntil, then reveals it (boundary inclusive)', () => {
    const store = createInMemoryProactivityInboxStore();
    const added = store.add(input({ title: 'Later please' }));
    const until = at(3_600_000);
    const snoozed = store.snooze(added.item!.id, until);
    expect(snoozed).toMatchObject({ state: 'pending', snoozeUntil: until });

    expect(store.listPending(at(0)).map((i) => i.title)).toEqual([]);
    expect(store.listPending(at(3_599_999)).map((i) => i.title)).toEqual([]);
    expect(store.listPending(until).map((i) => i.title)).toEqual(['Later please']);
    expect(store.listPending(at(7_200_000)).map((i) => i.title)).toEqual(['Later please']);
    // Snoozed still counts as pending for count/cap purposes.
    expect(store.pendingCount()).toBe(1);
  });

  it('returns null for an unknown id or an invalid untilIso, leaving the item untouched', () => {
    const store = createInMemoryProactivityInboxStore();
    const added = store.add(input({ title: 'Still here' }));
    expect(store.snooze('inbox-nope', at(1_000))).toBeNull();
    expect(store.snooze(added.item!.id, 'not-a-date')).toBeNull();
    expect(store.listPending(at(99_000)).map((i) => i.title)).toEqual(['Still here']);
  });
});

describe('act / dismiss', () => {
  it('marks acted with actedAt, removes it from pending, and ignores a second act', () => {
    const store = createInMemoryProactivityInboxStore();
    const added = store.add(input({ title: 'Do it' }));
    const acted = store.act(added.item!.id, at(5_000));
    expect(acted).toMatchObject({ state: 'acted', actedAt: at(5_000) });
    expect(store.listPending(at(6_000))).toEqual([]);
    expect(store.pendingCount()).toBe(0);

    const again = store.act(added.item!.id, at(9_000));
    expect(again).toMatchObject({ state: 'acted', actedAt: at(5_000) });
  });

  it('marks dismissed with dismissedAt and removes it from pending', () => {
    const store = createInMemoryProactivityInboxStore();
    const added = store.add(input({ title: 'Not now, ever' }));
    const dismissed = store.dismiss(added.item!.id, at(7_000));
    expect(dismissed).toMatchObject({ state: 'dismissed', dismissedAt: at(7_000) });
    expect(store.listPending(at(8_000))).toEqual([]);
    expect(store.pendingCount()).toBe(0);
  });

  it('returns null for unknown ids', () => {
    const store = createInMemoryProactivityInboxStore();
    expect(store.act('inbox-nope', at(0))).toBeNull();
    expect(store.dismiss('inbox-nope', at(0))).toBeNull();
  });
});

describe('copy isolation', () => {
  it('mutating returned items does not corrupt stored state', () => {
    const store = createInMemoryProactivityInboxStore();
    const added = store.add(input({ title: 'Immutable-ish' }));
    added.item!.title = 'Hacked';
    added.item!.state = 'dismissed';
    const listed = store.listPending(at(0));
    expect(listed).toHaveLength(1);
    expect(listed[0].title).toBe('Immutable-ish');
    listed[0].title = 'Hacked again';
    expect(store.listPending(at(0))[0].title).toBe('Immutable-ish');
  });
});

describe('kv store', () => {
  it('round-trips items across instances sharing one kv (default key, { items } shape)', () => {
    const kv = new FakeKv();
    const first = createKvProactivityInboxStore(kv);
    const a = first.add(input({ title: 'Persisted one', salience: 1, urgency: 0, confidence: 0 }));
    const b = first.add(input({ title: 'Persisted two', salience: 0, urgency: 1, confidence: 0, nowIso: at(1_000) }));
    expect(a.added && b.added).toBe(true);
    first.snooze(b.item!.id, at(3_600_000));

    const raw = kv.get('proactivityInbox') as { items: unknown[] };
    expect(Array.isArray(raw.items)).toBe(true);
    expect(raw.items).toHaveLength(2);

    const second = createKvProactivityInboxStore(kv);
    expect(second.pendingCount()).toBe(2);
    expect(second.listPending(at(0)).map((i) => i.title)).toEqual(['Persisted one']);
    expect(second.listPending(at(3_600_000)).map((i) => i.title)).toEqual(['Persisted one', 'Persisted two']);
    // Dedupe sees the first instance's writes.
    expect(second.add(input({ title: 'Persisted one' })).added).toBe(false);
    // Transitions persist back the other way too.
    second.act(a.item!.id, at(5_000));
    expect(first.pendingCount()).toBe(1);
    expect(first.listPending(at(3_600_000)).map((i) => i.title)).toEqual(['Persisted two']);
  });

  it('keeps custom keys isolated', () => {
    const kv = new FakeKv();
    const main = createKvProactivityInboxStore(kv);
    const other = createKvProactivityInboxStore(kv, 'otherInbox');
    main.add(input({ title: 'Only in main' }));
    expect(other.pendingCount()).toBe(0);
    expect(other.add(input({ title: 'Only in main' })).added).toBe(true);
    expect(main.pendingCount()).toBe(1);
    expect(other.pendingCount()).toBe(1);
  });

  it('treats a missing or malformed kv value as an empty inbox', () => {
    const kv = new FakeKv();
    kv.set('proactivityInbox', { nonsense: true });
    const store = createKvProactivityInboxStore(kv);
    expect(store.pendingCount()).toBe(0);
    expect(store.add(input({ title: 'Fresh start' })).added).toBe(true);
    expect(store.pendingCount()).toBe(1);
  });
});
