import { describe, expect, it } from 'vitest';
import {
  createInMemoryDreamRunStore,
  createKvDreamRunStore,
  registerDreamRuns,
  type DreamRunInput,
  type DreamRunKv,
} from '../server/dreamStore.ts';

const zeroSummary = { memories: 0, panels: 0, followups: 0, briefing: 0, skills: 0 };

function makeInput(overrides: Partial<DreamRunInput> = {}): DreamRunInput {
  return {
    ranAt: '2026-12-14T03:00:00.000Z',
    trigger: 'nightly',
    stats: { conversations: 26, messages: 328 },
    planSummary: { memories: 1, panels: 2, followups: 3, briefing: 4, skills: 5 },
    applied: { memories: 1, panels: 1, followups: 0, briefing: 1, skills: 0 },
    rejectedCount: 2,
    durationMs: 1234,
    ...overrides,
  };
}

function fakeKv() {
  const data = new Map<string, unknown>();
  const kv: DreamRunKv = {
    get: (key) => data.get(key),
    set: (key, value) => {
      data.set(key, value);
    },
  };
  return { data, kv };
}

function fakeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

type Handler = (req: unknown, res: unknown) => void;

function fakeApp() {
  const handlers: Record<string, Handler> = {};
  const app = {
    get: (path: string, fn: Handler) => {
      handlers[path] = fn;
    },
  };
  return { app, handlers };
}

describe('dream run store', () => {
  it('append assigns a dreamrun- id and preserves an explicit id', () => {
    const store = createInMemoryDreamRunStore();
    const rec = store.append(makeInput());
    expect(rec.id).toMatch(/^dreamrun-/);
    expect(rec.trigger).toBe('nightly');
    expect(rec.durationMs).toBe(1234);
    expect('error' in rec).toBe(false);

    const custom = store.append(makeInput({ id: 'custom-run-1' }));
    expect(custom.id).toBe('custom-run-1');
    expect(store.list()).toHaveLength(2);
  });

  it('latest/list are newest-first and empty store reads null/[]', () => {
    const store = createInMemoryDreamRunStore();
    expect(store.latest()).toBeNull();
    expect(store.list()).toEqual([]);

    store.append(makeInput({ id: 'run-a', ranAt: '2026-12-12T03:00:00.000Z', stats: { n: 1 } }));
    store.append(makeInput({ id: 'run-b', ranAt: '2026-12-13T03:00:00.000Z', stats: { n: 2 } }));
    store.append(makeInput({ id: 'run-c', ranAt: '2026-12-14T03:00:00.000Z', stats: { n: 3 } }));

    expect(store.latest()?.id).toBe('run-c');
    expect(store.latest()?.stats).toEqual({ n: 3 });
    expect(store.list().map((r) => r.id)).toEqual(['run-c', 'run-b', 'run-a']);
    expect(store.list(2).map((r) => r.id)).toEqual(['run-c', 'run-b']);
    expect(store.list(0)).toEqual([]);
  });

  it('deep-copy isolation: input, returned, listed and initial records cannot mutate stored state', () => {
    const store = createInMemoryDreamRunStore();
    const input = makeInput({ id: 'iso-1' });
    const returned = store.append(input);

    input.stats.messages = 999;
    input.planSummary.panels = 999;
    returned.stats.conversations = 999;
    returned.planSummary.memories = 999;
    returned.rejectedCount = 999;

    const listed = store.list();
    listed[0].stats.messages = 111;
    listed[0].applied.skills = 111;

    const again = store.latest();
    expect(again?.id).toBe('iso-1');
    expect(again?.stats).toEqual({ conversations: 26, messages: 328 });
    expect(again?.planSummary.memories).toBe(1);
    expect(again?.planSummary.panels).toBe(2);
    expect(again?.applied.skills).toBe(0);
    expect(again?.rejectedCount).toBe(2);

    const initial = [{ ...makeInput(), id: 'init-1' }];
    const seeded = createInMemoryDreamRunStore(initial);
    initial[0].stats.messages = 999;
    initial[0].planSummary.panels = 999;
    expect(seeded.latest()?.stats.messages).toBe(328);
    expect(seeded.latest()?.planSummary.panels).toBe(2);
  });

  it('kv roundtrip with a fake kv, default and custom keys', () => {
    const { data, kv } = fakeKv();
    const first = createKvDreamRunStore(kv);
    first.append(makeInput({ id: 'kv-1', stats: { n: 1 } }));
    first.append(makeInput({ id: 'kv-2', stats: { n: 2 } }));

    expect(Array.isArray(data.get('dreamRuns'))).toBe(true);
    expect((data.get('dreamRuns') as unknown[]).length).toBe(2);

    const second = createKvDreamRunStore(kv);
    expect(second.list().map((r) => r.id)).toEqual(['kv-2', 'kv-1']);
    expect(second.latest()?.id).toBe('kv-2');
    expect(second.latest()?.stats).toEqual({ n: 2 });

    const custom = createKvDreamRunStore(kv, 'customRuns');
    custom.append(makeInput({ id: 'custom-1' }));
    expect(data.has('customRuns')).toBe(true);
    expect(createKvDreamRunStore(kv, 'customRuns').latest()?.id).toBe('custom-1');
    expect(createKvDreamRunStore(kv).latest()?.id).toBe('kv-2');
  });

  it('retention keeps only the newest 30 runs', () => {
    const store = createInMemoryDreamRunStore();
    for (let i = 0; i < 35; i += 1) {
      store.append(makeInput({ stats: { i } }));
    }
    const runs = store.list();
    expect(runs).toHaveLength(30);
    expect(runs[0].stats.i).toBe(34);
    expect(runs[29].stats.i).toBe(5);
    expect(store.latest()?.stats.i).toBe(34);
  });

  it('append sanitizes: unknown keys dropped, stats coerced finite, counts clamped, error truncated', () => {
    const store = createInMemoryDreamRunStore();
    const rec = store.append({
      id: 'dirty-1',
      ranAt: 'not-a-date',
      trigger: 'whenever',
      stats: { a: '12', b: 'nope', c: Infinity, d: NaN, e: null },
      planSummary: { memories: -5, panels: 1500, followups: '3', briefing: NaN, skills: 2.9, evil: 999 },
      applied: { memories: 9, evil: 1 },
      rejectedCount: 9999,
      durationMs: -1,
      error: 'x'.repeat(600),
      evilTopLevel: 'drop me',
    } as unknown as DreamRunInput);

    expect(rec.id).toBe('dirty-1');
    expect(rec.trigger).toBe('manual');
    expect(Number.isFinite(Date.parse(rec.ranAt))).toBe(true);
    expect(rec.stats).toEqual({ a: 12, b: 0, c: 0, d: 0, e: 0 });
    expect(rec.planSummary).toEqual({ memories: 0, panels: 1000, followups: 3, briefing: 0, skills: 2 });
    expect(rec.applied).toEqual({ ...zeroSummary, memories: 9 });
    expect(rec.rejectedCount).toBe(1000);
    expect(rec.error).toHaveLength(500);
    expect(rec.error).toBe('x'.repeat(500));
    expect('durationMs' in rec).toBe(false);
    expect('evilTopLevel' in rec).toBe(false);
    expect('evil' in rec.planSummary).toBe(false);
    expect('evil' in rec.applied).toBe(false);
    expect(Object.keys(rec).sort()).toEqual(
      ['applied', 'error', 'id', 'planSummary', 'ranAt', 'rejectedCount', 'stats', 'trigger'].sort(),
    );
    // Sanitized form is what is stored, not the raw dirty input.
    expect(store.latest()).toEqual(rec);
  });

  it('routes: runs last, with limit default/clamp, via a minimal fake express app', () => {
    const store = createInMemoryDreamRunStore();
    const { app, handlers } = fakeApp();
    const returned = registerDreamRuns(app as never, { store });
    expect(returned).toBe(store);

    const lastEmpty = fakeRes();
    handlers['/api/memory/dream/last']!({}, lastEmpty);
    expect(lastEmpty.body).toEqual({ run: null });

    const runsEmpty = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: {} }, runsEmpty);
    expect(runsEmpty.body).toEqual({ runs: [] });

    store.append(makeInput({ id: 'route-1', stats: { n: 1 } }));
    store.append(makeInput({ id: 'route-2', stats: { n: 2 } }));
    store.append(makeInput({ id: 'route-3', stats: { n: 3 } }));

    const runsDefault = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: {} }, runsDefault);
    expect((runsDefault.body as { runs: Array<{ id: string }> }).runs.map((r) => r.id)).toEqual([
      'route-3',
      'route-2',
      'route-1',
    ]);

    const runsLimited = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: { limit: '2' } }, runsLimited);
    expect((runsLimited.body as { runs: unknown[] }).runs).toHaveLength(2);

    const runsClampedHigh = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: { limit: '999' } }, runsClampedHigh);
    expect((runsClampedHigh.body as { runs: unknown[] }).runs).toHaveLength(3);

    const runsClampedLow = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: { limit: '0' } }, runsClampedLow);
    expect((runsClampedLow.body as { runs: unknown[] }).runs).toHaveLength(1);

    const runsInvalid = fakeRes();
    handlers['/api/memory/dream/runs']!({ query: { limit: 'abc' } }, runsInvalid);
    expect((runsInvalid.body as { runs: unknown[] }).runs).toHaveLength(3);

    const last = fakeRes();
    handlers['/api/memory/dream/last']!({}, last);
    const lastBody = last.body as { run: { id: string; stats: Record<string, number> } | null };
    expect(lastBody.run?.id).toBe('route-3');
    expect(lastBody.run?.stats).toEqual({ n: 3 });
  });
});
