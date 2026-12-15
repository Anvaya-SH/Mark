import { describe, expect, it } from 'vitest';
import {
  buildBriefingPreamble,
  createInMemoryDreamBriefingStore,
  createKvDreamBriefingStore,
  normalizeBriefingTitle,
  type BriefingItem,
} from '../server/dreamBriefing.ts';

const T0 = '2026-12-14T07:30:00.000Z';
const T1 = '2026-12-14T07:31:00.000Z';
const T2 = '2026-12-14T07:32:00.000Z';
const CLAIMED_AT = '2026-12-14T08:00:00.000Z';
const HEADER = 'While you were away (Mark worked overnight):';
const EM_DASH = '\u2014';

function item(partial: Partial<BriefingItem> & { title: string }): BriefingItem {
  return {
    id: partial.id ?? 'briefing-test-1',
    kind: partial.kind ?? 'dream',
    createdAt: partial.createdAt ?? T0,
    ...partial,
  };
}

/** Map-backed kv port mirroring db.ts kv_store semantics (values cloned). */
function fakeKv(initial: Record<string, unknown> = {}) {
  const backing = new Map<string, unknown>(Object.entries(initial));
  return {
    backing,
    get: (key: string) => backing.get(key) ?? null,
    set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
  };
}

function storedItems(kv: ReturnType<typeof fakeKv>, key = 'dreamBriefing'): BriefingItem[] {
  const raw = kv.backing.get(key) as { items: BriefingItem[] };
  return raw.items;
}

describe('normalizeBriefingTitle', () => {
  it('lowercases and strips non-alphanumerics', () => {
    expect(normalizeBriefingTitle('  Hello, World! 123 ')).toBe('helloworld123');
    expect(normalizeBriefingTitle('Ship-Portfolio (v2)')).toBe('shipportfoliov2');
    expect(normalizeBriefingTitle('SHIP   PORTFOLIO')).toBe(normalizeBriefingTitle('ship portfolio!'));
    expect(normalizeBriefingTitle('')).toBe('');
    expect(normalizeBriefingTitle('!!!')).toBe('');
  });
});

describe('enqueue + dedupe', () => {
  it('adds items, dedupes by normalized title among undelivered, and skips empty titles', () => {
    const store = createInMemoryDreamBriefingStore();
    const added = store.enqueue(
      [
        { kind: 'task', title: 'Ship Portfolio', detail: 'Homepage needs screenshots', prompt: 'Show the portfolio checklist' },
        { title: 'ship portfolio!' },
        { title: '  SHIP   PORTFOLIO  ' },
        { title: '' },
        { title: '   ' },
        { kind: 'system', title: 'Book flights' },
      ],
      T0,
    );
    expect(added).toBe(2);

    const pending = store.pending();
    expect(pending.map((i) => i.title)).toEqual(['Ship Portfolio', 'Book flights']);
    expect(pending[0]).toMatchObject({
      kind: 'task',
      detail: 'Homepage needs screenshots',
      prompt: 'Show the portfolio checklist',
      createdAt: T0,
    });
    expect(pending[0].id).toBeTruthy();
    expect(pending[0].deliveredAt).toBeUndefined();
    expect(pending[1].kind).toBe('system');
    expect(new Set(pending.map((i) => i.id)).size).toBe(2);

    // Same normalized title while still undelivered adds nothing.
    expect(store.enqueue([{ title: 'book-flights' }], T1)).toBe(0);
    expect(store.enqueue([], T1)).toBe(0);
    expect(store.pending()).toHaveLength(2);
  });

  it('defaults kind to dream and allows the same title again after delivery', () => {
    const store = createInMemoryDreamBriefingStore();
    expect(store.enqueue([{ title: 'Dream finding' }], T0)).toBe(1);
    expect(store.pending()[0].kind).toBe('dream');

    store.claim(CLAIMED_AT);
    // Delivered items no longer block dedupe.
    expect(store.enqueue([{ title: 'Dream finding' }], T1)).toBe(1);
    expect(store.pending().map((i) => i.title)).toEqual(['Dream finding']);
    expect(store.pending()[0].createdAt).toBe(T1);
  });

  it('returns deep copies: mutating pending() output does not corrupt the store', () => {
    const store = createInMemoryDreamBriefingStore();
    store.enqueue([{ title: 'Original' }], T0);
    const leaked = store.pending();
    leaked[0].title = 'Mutated';
    expect(store.pending()[0].title).toBe('Original');
  });

  it('seeds from initial items (array or {items}) and dedupes against them', () => {
    const seeded = item({ title: 'Seeded', createdAt: T0 });
    const fromArray = createInMemoryDreamBriefingStore([seeded]);
    expect(fromArray.enqueue([{ title: 'seeded' }], T1)).toBe(0);
    expect(fromArray.pending()).toHaveLength(1);

    const fromShape = createInMemoryDreamBriefingStore({ items: [seeded] });
    expect(fromShape.pending().map((i) => i.title)).toEqual(['Seeded']);
  });
});

describe('claim (deliver-once)', () => {
  it('marks all undelivered delivered, returns oldest-first, and a second claim is []', () => {
    const store = createInMemoryDreamBriefingStore();
    // Enqueued out of chronological order on purpose.
    store.enqueue([{ title: 'Later item' }], T2);
    store.enqueue([{ title: 'Earlier item' }], T0);
    store.enqueue([{ title: 'Middle item' }], T1);

    const claimed = store.claim(CLAIMED_AT);
    expect(claimed.map((i) => i.title)).toEqual(['Earlier item', 'Middle item', 'Later item']);
    expect(claimed.every((i) => i.deliveredAt === CLAIMED_AT)).toBe(true);

    expect(store.pending()).toEqual([]);
    expect(store.claim(T2)).toEqual([]);
    expect(buildBriefingPreamble(store.pending())).toBeNull();
  });

  it('claim with no injected time stamps a parseable ISO deliveredAt', () => {
    const store = createInMemoryDreamBriefingStore();
    const before = Date.now();
    store.enqueue([{ title: 'Now item' }]);
    const claimed = store.claim();
    expect(claimed).toHaveLength(1);
    const parsed = Date.parse(claimed[0].deliveredAt ?? '');
    expect(Number.isFinite(parsed)).toBe(true);
    expect(parsed).toBeGreaterThanOrEqual(before - 1000);
    expect(Number.isFinite(Date.parse(claimed[0].createdAt))).toBe(true);
  });

  it('pending is oldest-first by createdAt', () => {
    const store = createInMemoryDreamBriefingStore();
    store.enqueue([{ title: 'Second' }], T1);
    store.enqueue([{ title: 'First' }], T0);
    expect(store.pending().map((i) => i.title)).toEqual(['First', 'Second']);
  });
});

describe('buildBriefingPreamble', () => {
  it('returns null for empty input', () => {
    expect(buildBriefingPreamble([])).toBeNull();
    expect(buildBriefingPreamble([], 1200)).toBeNull();
    expect(buildBriefingPreamble([item({ title: '   ' })])).toBeNull();
  });

  it('formats the header and "- title" / "- title — detail" lines exactly', () => {
    const preamble = buildBriefingPreamble([
      item({ title: 'Portfolio shipped', detail: 'Homepage screenshots added', prompt: 'must not leak' }),
      item({ title: 'Flights booked', id: 'briefing-test-2', kind: 'task' }),
      item({ title: 'Quiet night', detail: '   ', id: 'briefing-test-3' }),
    ]);
    expect(preamble).toBe(
      [HEADER, '- Portfolio shipped ' + EM_DASH + ' detail placeholder', '- Flights booked', '- Quiet night'].join('\n').replace('detail placeholder', 'Homepage screenshots added'),
    );
    expect(preamble?.startsWith(HEADER + '\n')).toBe(true);
    expect(preamble).not.toContain('must not leak');
  });

  it('drops trailing lines to respect maxChars and never exceeds it', () => {
    const items = Array.from({ length: 30 }, (_, i) =>
      item({ title: `Item number ${i} with a reasonably long title`, detail: `detail ${i}`, id: `b-${i}` }),
    );
    const preamble = buildBriefingPreamble(items, 200);
    expect(preamble).not.toBeNull();
    expect(preamble!.length).toBeLessThanOrEqual(200);
    expect(preamble!.startsWith(HEADER)).toBe(true);
    const lines = preamble!.split('\n');
    expect(lines[0]).toBe(HEADER);
    // Every surviving line is complete (no truncated partial line).
    expect(lines.slice(1).every((l) => l.startsWith('- Item number '))).toBe(true);
    expect(preamble).not.toContain('Item number 29');
    expect(preamble!.length).toBeGreaterThan(HEADER.length);
  });

  it('respects tiny bounds and the default 1200-char bound', () => {
    const items = Array.from({ length: 100 }, (_, i) =>
      item({ title: `t-${i}-${'x'.repeat(40)}`, id: `b-${i}` }),
    );
    const bounded = buildBriefingPreamble(items);
    expect(bounded!.length).toBeLessThanOrEqual(1200);
    expect(buildBriefingPreamble(items, 10)!.length).toBeLessThanOrEqual(10);
  });
});

describe('createKvDreamBriefingStore', () => {
  it('round-trips through kv under the default key with the {items} shape', () => {
    const kv = fakeKv();
    const store = createKvDreamBriefingStore(kv);
    expect(store.enqueue([{ title: 'Persisted finding', detail: 'from the dream' }], T0)).toBe(1);
    expect(kv.backing.has('dreamBriefing')).toBe(true);
    expect(Array.isArray(storedItems(kv))).toBe(true);

    const reopened = createKvDreamBriefingStore(kv);
    expect(reopened.pending().map((i) => i.title)).toEqual(['Persisted finding']);

    const claimed = reopened.claim(CLAIMED_AT);
    expect(claimed).toHaveLength(1);
    expect(claimed[0].deliveredAt).toBe(CLAIMED_AT);

    const after = createKvDreamBriefingStore(kv);
    expect(after.pending()).toEqual([]);
    expect(after.claim(T1)).toEqual([]);
    const stored = storedItems(kv);
    expect(stored).toHaveLength(1);
    expect(stored[0].deliveredAt).toBe(CLAIMED_AT);
    expect(stored[0].detail).toBe('from the dream');
  });

  it('honours a custom key', () => {
    const kv = fakeKv();
    const store = createKvDreamBriefingStore(kv, 'customBriefing');
    store.enqueue([{ title: 'Custom key item' }], T0);
    expect(kv.backing.has('customBriefing')).toBe(true);
    expect(kv.backing.has('dreamBriefing')).toBe(false);
    expect(createKvDreamBriefingStore(kv, 'customBriefing').pending()).toHaveLength(1);
  });

  it('tolerates malformed stored values as empty', () => {
    const kv = fakeKv({ dreamBriefing: 'not json at all {{{' });
    expect(createKvDreamBriefingStore(kv).pending()).toEqual([]);
    kv.backing.set('dreamBriefing', { bogus: true });
    expect(createKvDreamBriefingStore(kv).pending()).toEqual([]);
    kv.backing.set('dreamBriefing', null);
    const store = createKvDreamBriefingStore(kv);
    expect(store.enqueue([{ title: 'Recovered' }], T0)).toBe(1);
    expect(store.pending().map((i) => i.title)).toEqual(['Recovered']);
  });
});

describe('delivered retention prune', () => {
  it('kv store keeps at most 20 delivered automatically and pruneDelivered(keep) keeps the newest', () => {
    const kv = fakeKv();
    const store = createKvDreamBriefingStore(kv);
    const batch = Array.from({ length: 25 }, (_, i) => ({ title: `Finding ${i + 1}` }));
    expect(store.enqueue(batch, T0)).toBe(25);

    const claimed = store.claim(CLAIMED_AT);
    expect(claimed).toHaveLength(25);

    // Automatic retention: storage keeps only the newest 20 delivered.
    let stored = storedItems(kv);
    expect(stored.filter((i) => i.deliveredAt)).toHaveLength(20);
    expect(stored.map((i) => i.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => `Finding ${i + 6}`),
    );

    store.pruneDelivered(5);
    stored = storedItems(kv);
    expect(stored.map((i) => i.title)).toEqual(['Finding 21', 'Finding 22', 'Finding 23', 'Finding 24', 'Finding 25']);

    store.pruneDelivered(0);
    expect(storedItems(kv)).toEqual([]);
  });

  it('pruneDelivered never removes undelivered items', () => {
    const store = createInMemoryDreamBriefingStore();
    store.enqueue([{ title: 'First batch' }], T0);
    store.claim(CLAIMED_AT);
    store.enqueue([{ title: 'Still pending' }], T1);

    store.pruneDelivered(0);
    expect(store.pending().map((i) => i.title)).toEqual(['Still pending']);

    // Default prune keeps up to 20 delivered but leaves pending untouched.
    store.pruneDelivered();
    expect(store.pending().map((i) => i.title)).toEqual(['Still pending']);
  });
});
