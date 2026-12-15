import { describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { MARK_CONTRACT } from '../server/mark.ts';
import {
  MARK_PLANS,
  METER_SUBSYSTEMS,
  SUBSYSTEM_COSTS,
  checkUsage,
  considerAutoTopup,
  createInMemoryUsageStore,
  defaultUsageStore,
  effectiveCreditTotal,
  planCredits,
  recordUsage,
  registerUsageMeter,
  remainingCredits,
  resolvePlanId,
  usagePercentOf,
  usageSnapshot,
} from '../server/usageMeter.ts';

const FIXED_NOW = '2026-12-12T00:00:00.000Z';

describe('MARK_PLANS / planCredits', () => {
  it('matches Mark pricing: free $0/1x, pro2 $20/2x, pro3 $100/10x, pro4 $200/20x', () => {
    expect(MARK_PLANS.free).toMatchObject({ priceMonthly: 0, multiplier: 1, baseCredits: 1000 });
    expect(MARK_PLANS.pro2).toMatchObject({ priceMonthly: 20, multiplier: 2, baseCredits: 2000 });
    expect(MARK_PLANS.pro3).toMatchObject({ priceMonthly: 100, multiplier: 10, baseCredits: 10000 });
    expect(MARK_PLANS.pro4).toMatchObject({ priceMonthly: 200, multiplier: 20, baseCredits: 20000 });
    expect(Object.keys(MARK_PLANS).sort()).toEqual(['free', 'pro2', 'pro3', 'pro4']);
  });

  it('planCredits returns the multiplier-scaled credits', () => {
    expect(planCredits('free')).toBe(1000);
    expect(planCredits('pro2')).toBe(2000);
    expect(planCredits('pro3')).toBe(10000);
    expect(planCredits('pro4')).toBe(20000);
  });

  it('resolves legacy stored ids (pro=$20 tier, scale=$100 tier) and falls back to free', () => {
    expect(resolvePlanId('pro')).toBe('pro2');
    expect(resolvePlanId('scale')).toBe('pro3');
    expect(planCredits('pro')).toBe(2000);
    expect(resolvePlanId('bogus')).toBe('free');
    expect(planCredits('bogus')).toBe(1000);
  });

  it('subsystem list matches the mark.ts kr enum and costs match the local policy table', () => {
    expect([...METER_SUBSYSTEMS]).toEqual(MARK_CONTRACT.meterSubsystems);
    expect(SUBSYSTEM_COSTS).toEqual({
      message: 4,
      browser_session: 2,
      research: 20,
      voice_live: 10,
      voice_ambient: 2,
      website_builder: 15,
      scheduled_task: 4,
      widget: 6,
      proactivity: 4,
      memory_dream: 12,
    });
  });
});

describe('recordUsage / checkUsage', () => {
  it('charges the subsystem cost and increments the counter (message = 4)', () => {
    const store = createInMemoryUsageStore();
    const result = recordUsage('message', store);
    expect(result.charged).toBe(4);
    expect(result.usedCredits).toBe(4);
    expect(result.percent).toBeCloseTo(0.4);
    expect(result.remainingCredits).toBe(996);
    const state = store.getState();
    expect(state.counters.message).toBe(1);
    expect(state.usedCredits).toBe(4);
  });

  it('scales by qty and charges per-subsystem costs', () => {
    const store = createInMemoryUsageStore();
    const result = recordUsage('research', store, 2);
    expect(result.charged).toBe(40);
    expect(result.usedCredits).toBe(40);
    expect(store.getState().counters.research).toBe(2);
    expect(store.getState().counters.message).toBe(0);
  });

  it('allows a charge that exactly fits the remaining balance', () => {
    const store = createInMemoryUsageStore({ usedCredits: 996 });
    expect(checkUsage('message', store)).toMatchObject({ allowed: true, needed: 4, remaining: 4 });
  });

  it('blocks over quota with reason quota_exceeded and honest needed/remaining', () => {
    const store = createInMemoryUsageStore({ usedCredits: 998 });
    expect(checkUsage('message', store)).toEqual({
      allowed: false,
      reason: 'quota_exceeded',
      subsystem: 'message',
      cost: 4,
      needed: 4,
      remaining: 2,
    });
  });

  it('records honestly past quota when called post-hoc (gate is checkUsage, not recordUsage)', () => {
    const store = createInMemoryUsageStore({ usedCredits: 1000 });
    const result = recordUsage('message', store);
    expect(result.usedCredits).toBe(1004);
    expect(result.percent).toBeCloseTo(100.4);
    expect(store.getState().counters.message).toBe(1);
  });

  it('rejects invalid qty', () => {
    const store = createInMemoryUsageStore();
    expect(() => recordUsage('message', store, 0)).toThrow(RangeError);
    expect(() => checkUsage('message', store, 1.5)).toThrow(RangeError);
  });
});

describe('considerAutoTopup', () => {
  it('is a no-op with reason disabled when auto-topup is off, even at zero balance', async () => {
    const store = createInMemoryUsageStore({ usedCredits: 1000 });
    const apply = vi.fn(() => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({ toppedUp: false, reason: 'disabled' });
    expect(apply).not.toHaveBeenCalled();
    expect(store.getState().autoTopup.lastTopupAt).toBeUndefined();
  });

  it('does not top up when remaining credits cover the next message', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 100,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    const apply = vi.fn(() => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({ toppedUp: false, reason: 'not_needed' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects invalid config (ceiling < amount) without charging', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 400 },
    });
    const apply = vi.fn(() => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({ toppedUp: false, reason: 'invalid_config' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects enabled config with a zero amount', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 0, ceilingCents: 0 },
    });
    const apply = vi.fn(() => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({ toppedUp: false, reason: 'invalid_config' });
    expect(apply).not.toHaveBeenCalled();
  });

  it('ceiling guard blocks when cumulative topup spend would exceed ceilingCents', async () => {
    const store = createInMemoryUsageStore({
      // Effective total is 1400 (1000 plan + 400 bonus); remaining 1 < message cost, so a topup is needed.
      usedCredits: 1399,
      bonusCredits: 400,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 500 },
    });
    const apply = vi.fn(() => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({ toppedUp: false, reason: 'ceiling' });
    expect(apply).not.toHaveBeenCalled();
    expect(store.getState().bonusCredits).toBe(400);
    expect(store.getState().autoTopup.lastTopupAt).toBeUndefined();
  });

  it('charges via applyTopup, records lastTopupAt (injected clock) and grants bonus credits', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    const apply = vi.fn(async (_amountCents: number) => true);
    const result = await considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    expect(result).toMatchObject({
      toppedUp: true,
      amountCents: 500,
      creditedCredits: 500,
      lastTopupAt: FIXED_NOW,
      remainingCredits: 500,
    });
    expect(apply).toHaveBeenCalledWith(500);
    const state = store.getState();
    expect(state.autoTopup.lastTopupAt).toBe(FIXED_NOW);
    expect(state.bonusCredits).toBe(500);
    expect(checkUsage('message', store).allowed).toBe(true);
  });

  it('returns apply_failed and records nothing when applyTopup declines or throws', async () => {
    const declining = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    const refused = await considerAutoTopup(declining, () => false, { now: () => FIXED_NOW });
    expect(refused).toMatchObject({ toppedUp: false, reason: 'apply_failed' });
    expect(declining.getState().autoTopup.lastTopupAt).toBeUndefined();
    expect(declining.getState().bonusCredits).toBe(0);

    const throwing = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    const exploded = await considerAutoTopup(
      throwing,
      () => {
        throw new Error('payment declined');
      },
      { now: () => FIXED_NOW },
    );
    expect(exploded).toMatchObject({ toppedUp: false, reason: 'apply_failed' });
    expect(throwing.getState().bonusCredits).toBe(0);
  });
});

describe('in-memory store', () => {
  it('getState returns a copy that cannot mutate stored state', () => {
    const store = createInMemoryUsageStore({ usedCredits: 10 });
    const snapshot = store.getState();
    snapshot.usedCredits = 999;
    snapshot.counters.message = 99;
    snapshot.autoTopup.enabled = true;
    const after = store.getState();
    expect(after.usedCredits).toBe(10);
    expect(after.counters.message).toBe(0);
    expect(after.autoTopup.enabled).toBe(false);
  });
});

// --- HTTP layer via a fake Express app (handlers captured by route key) ---

type FakeHandler = (req: any, res: any) => void;

interface FakeResponse {
  statusCode: number;
  body: any;
  status(code: number): FakeResponse;
  json(payload: unknown): FakeResponse;
}

function makeFakeResponse(): FakeResponse {
  const res = { statusCode: 200, body: undefined } as FakeResponse;
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload: unknown) => {
    res.body = payload;
    return res;
  };
  return res;
}

function mount(store = createInMemoryUsageStore()) {
  const routes = new Map<string, FakeHandler>();
  const app = {
    get: (path: string, handler: FakeHandler) => routes.set('GET ' + path, handler),
    post: (path: string, handler: FakeHandler) => routes.set('POST ' + path, handler),
    put: (path: string, handler: FakeHandler) => routes.set('PUT ' + path, handler),
  };
  const registration = registerUsageMeter(app as unknown as Express, { store });
  return { routes, store, registration };
}

function call(routes: Map<string, FakeHandler>, key: string, body?: unknown): FakeResponse {
  const handler = routes.get(key);
  if (!handler) throw new Error('missing route ' + key);
  const res = makeFakeResponse();
  handler({ body }, res);
  return res;
}

describe('registerUsageMeter routes', () => {
  it('falls back to the module-level default store when no store is injected', () => {
    const { registration } = mount();
    expect(registration.store).toBeDefined();
    const bareRoutes = new Map<string, FakeHandler>();
    const bareApp = {
      get: (path: string, handler: FakeHandler) => bareRoutes.set('GET ' + path, handler),
      post: (path: string, handler: FakeHandler) => bareRoutes.set('POST ' + path, handler),
      put: (path: string, handler: FakeHandler) => bareRoutes.set('PUT ' + path, handler),
    };
    const bare = registerUsageMeter(bareApp as unknown as Express);
    expect(bare.store).toBe(defaultUsageStore);
  });

  it('GET /api/usage/meter returns plan, counters and creditsBySubsystem snapshot', () => {
    const store = createInMemoryUsageStore({
      usedCredits: 40,
      planId: 'pro3',
      counters: { message: 10 },
    });
    const { routes } = mount(store);
    const res = call(routes, 'GET /api/usage/meter');
    expect(res.statusCode).toBe(200);
    expect(res.body.planId).toBe('pro3');
    expect(res.body.totalCredits).toBe(10000);
    expect(res.body.usedCredits).toBe(40);
    expect(res.body.percent).toBeCloseTo(0.4);
    expect(res.body.counters.message).toBe(10);
    expect(res.body.creditsBySubsystem.message).toBe(40);
    expect(res.body.costs.message).toBe(4);
    expect(res.body.plan.multiplier).toBe(10);
  });

  it('POST /api/usage/record charges and persists; unknown subsystem and bad qty are 400', () => {
    const { routes, store } = mount();
    const ok = call(routes, 'POST /api/usage/record', { subsystem: 'message' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.charged).toBe(4);
    expect(ok.body.quotaExceeded).toBe(false);
    expect(store.getState().usedCredits).toBe(4);
    expect(store.getState().counters.message).toBe(1);

    const badSubsystem = call(routes, 'POST /api/usage/record', { subsystem: 'nope' });
    expect(badSubsystem.statusCode).toBe(400);
    expect(badSubsystem.body.error).toBe('unknown_subsystem');
    expect(store.getState().usedCredits).toBe(4);

    const badQty = call(routes, 'POST /api/usage/record', { subsystem: 'message', qty: 0 });
    expect(badQty.statusCode).toBe(400);
    expect(badQty.body.error).toBe('invalid_qty');
    expect(store.getState().counters.message).toBe(1);
  });

  it('PUT /api/usage/auto-topup validates and persists; ceiling < amount is rejected', () => {
    const { routes, store } = mount();
    const ok = call(routes, 'PUT /api/usage/auto-topup', { enabled: true, amountCents: 500, ceilingCents: 1000 });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.autoTopup).toMatchObject({ enabled: true, amountCents: 500, ceilingCents: 1000 });
    expect(store.getState().autoTopup).toMatchObject({ enabled: true, amountCents: 500, ceilingCents: 1000 });

    const invalid = call(routes, 'PUT /api/usage/auto-topup', { enabled: true, amountCents: 500, ceilingCents: 100 });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body.error).toBe('invalid_auto_topup_config');
    expect(store.getState().autoTopup).toMatchObject({ enabled: true, amountCents: 500, ceilingCents: 1000 });
  });
});
describe('unlimited (own-API) usage', () => {
  it('effective total is infinite and the gate always allows, even far past any plan cap', () => {
    const store = createInMemoryUsageStore({ unlimited: true, planId: 'pro2', usedCredits: 999_999 });
    expect(effectiveCreditTotal(store.getState())).toBe(Infinity);
    expect(remainingCredits(store.getState())).toBe(Infinity);
    expect(checkUsage('research', store, 10_000).allowed).toBe(true);
    expect(usagePercentOf(store.getState())).toBe(0);
  });

  it('snapshot is JSON-safe: null totals, unlimited flag, zero percent', () => {
    const store = createInMemoryUsageStore({ unlimited: true, planId: 'pro2', usedCredits: 1234 });
    const snap = usageSnapshot(store.getState());
    expect(snap.unlimited).toBe(true);
    expect(snap.totalCredits).toBeNull();
    expect(snap.remainingCredits).toBeNull();
    expect(snap.percent).toBe(0);
    expect(snap.usagePercent).toBe(0);
    expect(() => JSON.stringify(snap)).not.toThrow();
    expect(JSON.stringify(snap)).not.toContain('nullx'); // sanity: serializes
  });

  it('recordUsage keeps counting used credits with percent 0 and never quota-blocks', () => {
    const store = createInMemoryUsageStore({ unlimited: true, planId: 'free' });
    const r1 = recordUsage('message', store);
    expect(r1.usedCredits).toBe(4);
    expect(r1.percent).toBe(0);
    expect(r1.remainingCredits).toBe(Infinity);
    const snap = usageSnapshot(store.getState());
    expect(snap.usedCredits).toBe(4);
    expect(snap.unlimited).toBe(true);
  });

  it('finite stores are unaffected (unlimited defaults false)', () => {
    const store = createInMemoryUsageStore({ planId: 'free', usedCredits: 999_999 });
    expect(store.getState().unlimited).toBe(false);
    expect(effectiveCreditTotal(store.getState())).toBe(1000);
    expect(checkUsage('message', store).allowed).toBe(false);
    const snap = usageSnapshot(store.getState());
    expect(snap.unlimited).toBe(false);
    expect(snap.totalCredits).toBe(1000);
  });

  it('the module default store (agent path) starts unlimited', () => {
    expect(defaultUsageStore.getState().unlimited).toBe(true);
  });
});