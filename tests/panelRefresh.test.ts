import { describe, expect, it, vi } from 'vitest';
import {
  backoffMultiplier,
  createInMemoryPanelRefreshStore,
  createKvPanelRefreshStore,
  dueSpecs,
  isDue,
  nextRefreshAtFor,
  runDuePanelRefreshes,
  type PanelRefreshKv,
  type PanelRefreshSpec,
} from '../server/panelRefresh.ts';

const T0 = new Date('2026-12-14T10:00:00.000Z');
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs);
const iso = (offsetMs: number) => at(offsetMs).toISOString();

function makeSpec(overrides: Partial<PanelRefreshSpec> & { panelId: string }): PanelRefreshSpec {
  return {
    title: overrides.panelId,
    intervalMs: 60_000,
    nextRefreshAt: T0.toISOString(),
    failures: 0,
    ...overrides,
  };
}

class FakeKv implements PanelRefreshKv {
  map = new Map<string, unknown>();
  get(key: string): unknown {
    return this.map.get(key);
  }
  set(key: string, value: unknown): void {
    this.map.set(key, value);
  }
}

describe('isDue', () => {
  it('is false before nextRefreshAt and true at and after the boundary', () => {
    const spec = makeSpec({ panelId: 'hn', nextRefreshAt: iso(60_000) });
    expect(isDue(spec, at(59_999))).toBe(false);
    expect(isDue(spec, at(60_000))).toBe(true);
    expect(isDue(spec, at(60_001))).toBe(true);
  });
});

describe('backoffMultiplier / nextRefreshAtFor', () => {
  it('is 1, 2, 4, 8, 8 for failures 0..4 (capped at 8)', () => {
    expect([0, 1, 2, 3, 4, 10].map((f) => backoffMultiplier(f))).toEqual([1, 2, 4, 8, 8, 8]);
  });

  it('ok uses the plain interval; failure uses the post-increment failures count', () => {
    const fresh = makeSpec({ panelId: 'hn', intervalMs: 60_000, failures: 0 });
    expect(nextRefreshAtFor(fresh, T0, true)).toBe(iso(60_000));
    expect(nextRefreshAtFor(fresh, T0, false)).toBe(iso(120_000));
    expect(nextRefreshAtFor(makeSpec({ panelId: 'hn', failures: 1 }), T0, false)).toBe(iso(240_000));
    expect(nextRefreshAtFor(makeSpec({ panelId: 'hn', failures: 2 }), T0, false)).toBe(iso(480_000));
    expect(nextRefreshAtFor(makeSpec({ panelId: 'hn', failures: 3 }), T0, false)).toBe(iso(480_000));
    expect(nextRefreshAtFor(makeSpec({ panelId: 'hn', failures: 9 }), T0, false)).toBe(iso(480_000));
  });
});

describe('recordResult backoff via repeated failures', () => {
  it('walks delays 2x, 4x, 8x, 8x the interval and increments failures each time', () => {
    const store = createInMemoryPanelRefreshStore([
      makeSpec({ panelId: 'hn', intervalMs: 60_000, failures: 0 }),
    ]);

    const first = store.recordResult('hn', false, T0, 'boom-1');
    expect(first).toMatchObject({ failures: 1, lastStatus: 'error', lastError: 'boom-1', lastRefreshAt: T0.toISOString() });
    expect(first?.nextRefreshAt).toBe(iso(120_000));

    const second = store.recordResult('hn', false, at(120_000), 'boom-2');
    expect(second?.failures).toBe(2);
    expect(second?.nextRefreshAt).toBe(iso(120_000 + 240_000));

    const third = store.recordResult('hn', false, at(360_000), 'boom-3');
    expect(third?.failures).toBe(3);
    expect(third?.nextRefreshAt).toBe(iso(360_000 + 480_000));

    const fourth = store.recordResult('hn', false, at(840_000), 'boom-4');
    expect(fourth?.failures).toBe(4);
    expect(fourth?.nextRefreshAt).toBe(iso(840_000 + 480_000));
  });

  it('success resets failures, clears lastError, and reschedules at the plain interval', () => {
    const store = createInMemoryPanelRefreshStore([
      makeSpec({ panelId: 'hn', intervalMs: 60_000, failures: 3, lastStatus: 'error', lastError: 'boom' }),
    ]);
    const ok = store.recordResult('hn', true, at(5_000));
    expect(ok).toMatchObject({ failures: 0, lastStatus: 'ok', lastRefreshAt: iso(5_000) });
    expect(ok?.lastError).toBeUndefined();
    expect(ok?.nextRefreshAt).toBe(iso(5_000 + 60_000));
    expect(store.list()[0].failures).toBe(0);
  });

  it('truncates lastError to 200 chars on failure and returns null for an unknown panel', () => {
    const store = createInMemoryPanelRefreshStore([makeSpec({ panelId: 'hn' })]);
    const failed = store.recordResult('hn', false, T0, 'x'.repeat(300));
    expect(failed?.lastError).toHaveLength(200);
    expect(failed?.lastError).toBe('x'.repeat(200));
    expect(store.recordResult('missing', true, T0)).toBeNull();
  });
});

describe('store upsert/remove/list', () => {
  it('upserts by panelId (replace, not duplicate), removes, and deep-copies', () => {
    const store = createInMemoryPanelRefreshStore();
    const input = makeSpec({ panelId: 'hn', title: 'Hacker News' });
    const stored = store.upsert(input);
    expect(stored).toEqual(input);

    input.failures = 99;
    stored.failures = 88;
    expect(store.list()[0].failures).toBe(0);

    store.upsert(makeSpec({ panelId: 'hn', title: 'HN v2', intervalMs: 30_000 }));
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]).toMatchObject({ title: 'HN v2', intervalMs: 30_000 });

    expect(store.remove('hn')).toBe(true);
    expect(store.remove('hn')).toBe(false);
    expect(store.list()).toEqual([]);
  });
});

describe('dueSpecs', () => {
  it('returns only due specs sorted by nextRefreshAt ascending, capped at the limit', () => {
    const specs = [
      makeSpec({ panelId: 'late', nextRefreshAt: iso(-1_000) }),
      makeSpec({ panelId: 'future', nextRefreshAt: iso(60_000) }),
      makeSpec({ panelId: 'earliest', nextRefreshAt: iso(-120_000) }),
      makeSpec({ panelId: 'boundary', nextRefreshAt: T0.toISOString() }),
    ];
    expect(dueSpecs(specs, T0).map((s) => s.panelId)).toEqual(['earliest', 'late', 'boundary']);
    expect(dueSpecs(specs, T0, 2).map((s) => s.panelId)).toEqual(['earliest', 'late']);
    expect(dueSpecs(specs, T0, 0)).toEqual([]);
    expect(specs.map((s) => s.panelId)).toEqual(['late', 'future', 'earliest', 'boundary']);
  });
});

describe('runDuePanelRefreshes', () => {
  it('runs due panels sequentially, records ok/false/thrown outcomes, and reschedules', async () => {
    const store = createInMemoryPanelRefreshStore([
      makeSpec({ panelId: 'good', nextRefreshAt: iso(-120_000) }),
      makeSpec({ panelId: 'refused', nextRefreshAt: iso(-60_000) }),
      makeSpec({ panelId: 'thrower', nextRefreshAt: T0.toISOString() }),
      makeSpec({ panelId: 'future', nextRefreshAt: iso(3_600_000) }),
    ]);
    const events: string[] = [];
    const refresh = vi.fn(async (panelId: string) => {
      events.push('start:' + panelId);
      await Promise.resolve();
      events.push('end:' + panelId);
      if (panelId === 'thrower') throw new Error('provider down');
      return panelId === 'good';
    });

    const result = await runDuePanelRefreshes({ store, now: T0, refresh });

    expect(result.ran).toEqual([
      { panelId: 'good', ok: true },
      { panelId: 'refused', ok: false },
      { panelId: 'thrower', ok: false },
    ]);
    expect(result.deferredCount).toBe(0);
    expect(events).toEqual([
      'start:good', 'end:good',
      'start:refused', 'end:refused',
      'start:thrower', 'end:thrower',
    ]);

    const byId = Object.fromEntries(store.list().map((s) => [s.panelId, s]));
    expect(byId.good).toMatchObject({ failures: 0, lastStatus: 'ok', nextRefreshAt: iso(60_000) });
    expect(byId.good.lastError).toBeUndefined();
    expect(byId.refused).toMatchObject({ failures: 1, lastStatus: 'error', nextRefreshAt: iso(120_000) });
    expect(byId.thrower).toMatchObject({ failures: 1, lastStatus: 'error', lastError: 'provider down', nextRefreshAt: iso(120_000) });
    expect(byId.future).toMatchObject({ failures: 0, nextRefreshAt: iso(3_600_000) });
    expect(byId.future.lastStatus).toBeUndefined();
  });

  it('defers due panels beyond limitPerTick and counts them, leaving them untouched', async () => {
    const store = createInMemoryPanelRefreshStore(
      ['p1', 'p2', 'p3', 'p4', 'p5'].map((panelId, i) =>
        makeSpec({ panelId, nextRefreshAt: iso(-(5 - i) * 60_000) }),
      ),
    );
    const refresh = vi.fn(async () => true);

    const result = await runDuePanelRefreshes({ store, now: T0, refresh, limitPerTick: 2 });

    expect(refresh).toHaveBeenCalledTimes(2);
    expect(result.ran).toEqual([
      { panelId: 'p1', ok: true },
      { panelId: 'p2', ok: true },
    ]);
    expect(result.deferredCount).toBe(3);
    const byId = Object.fromEntries(store.list().map((s) => [s.panelId, s]));
    expect(byId.p1.lastStatus).toBe('ok');
    expect(byId.p3.lastStatus).toBeUndefined();
    expect(byId.p5.lastStatus).toBeUndefined();
  });

  it('defaults to at most 3 runs per tick', async () => {
    const store = createInMemoryPanelRefreshStore(
      ['a', 'b', 'c', 'd'].map((panelId) => makeSpec({ panelId, nextRefreshAt: iso(-1_000) })),
    );
    const refresh = vi.fn(async () => true);
    const result = await runDuePanelRefreshes({ store, now: T0, refresh });
    expect(result.ran).toHaveLength(3);
    expect(result.deferredCount).toBe(1);
  });
});

describe('KV store', () => {
  it('round-trips upsert, recordResult, and remove through the kv port under the default key', () => {
    const kv = new FakeKv();
    const store = createKvPanelRefreshStore(kv);
    store.upsert(makeSpec({ panelId: 'weather', title: 'Weather', intervalMs: 300_000 }));

    const reloaded = createKvPanelRefreshStore(kv);
    expect(reloaded.list()).toEqual([makeSpec({ panelId: 'weather', title: 'Weather', intervalMs: 300_000 })]);
    expect(Array.isArray(kv.map.get('panelRefreshSpecs'))).toBe(true);

    const failed = reloaded.recordResult('weather', false, T0, 'fetch failed');
    expect(failed).toMatchObject({ failures: 1, lastStatus: 'error', lastError: 'fetch failed', nextRefreshAt: iso(600_000) });

    const again = createKvPanelRefreshStore(kv);
    expect(again.list()[0]).toMatchObject({ failures: 1, lastError: 'fetch failed' });
    expect(again.remove('weather')).toBe(true);
    expect(createKvPanelRefreshStore(kv).list()).toEqual([]);
    expect(again.recordResult('weather', true, T0)).toBeNull();
  });
});