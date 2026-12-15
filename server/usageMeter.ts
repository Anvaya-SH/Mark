// Usage metering + Mark-correct plans + auto-topup guard (Slice F).
//
// Local metering policy, not Mark-published prices: SUBSYSTEM_COSTS is
// Mark's own per-subsystem credit table. 'message' = 4 preserves the flat
// +4/turn charge previously hard-coded in server/agent.ts bumpCredits().
// 'browser_session' = 2 per step-batch (one recorded batch of browser steps).
//
// Plan table matches Mark pricing (the Card article footnote confirms the
// Pro4 tier exists): free $0/1x, Pro2 $20/2x, Pro3 $100/10x, Pro4 $200/20x,
// on a 1000-credit base. Paid tiers imply 1 credit = 1 cent ($10 per 1000
// credits), which is the conversion auto-topup uses below.
//
// Pure apart from the injected UsageStore port. The default store is the
// module-level in-memory instance; central integration is expected to
// supply a db-backed store, fix the plan map in POST /api/billing/plan in
// server/index.ts, and call checkUsage() before a turn and recordUsage()
// after it (recordUsage itself is unconditional ledger accounting — the
// gate is checkUsage, mirroring how bumpCredits charged after the turn).

import type { Express } from 'express';

/** Meter subsystems, verbatim from the kr enum in server/mark.ts (MARK_CONTRACT.meterSubsystems). */
export type MeterSubsystem =
  | 'message'
  | 'browser_session'
  | 'research'
  | 'voice_live'
  | 'voice_ambient'
  | 'website_builder'
  | 'scheduled_task'
  | 'widget'
  | 'proactivity'
  | 'memory_dream';

export const METER_SUBSYSTEMS: readonly MeterSubsystem[] = [
  'message',
  'browser_session',
  'research',
  'voice_live',
  'voice_ambient',
  'website_builder',
  'scheduled_task',
  'widget',
  'proactivity',
  'memory_dream',
];

/** Local metering policy: credits charged per unit (qty) of each subsystem. */
export const SUBSYSTEM_COSTS: Record<MeterSubsystem, number> = {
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
};

export function isMeterSubsystem(value: unknown): value is MeterSubsystem {
  return typeof value === 'string' && (METER_SUBSYSTEMS as readonly string[]).includes(value);
}

export function costForSubsystem(subsystem: MeterSubsystem): number {
  return SUBSYSTEM_COSTS[subsystem];
}

export type MarkPlanId = 'free' | 'pro2' | 'pro3' | 'pro4';

export interface MarkPlanDefinition {
  id: MarkPlanId;
  priceMonthly: number;
  /** Numeric multiplier over the 1000-credit base (BillingSummary uses '1x' strings). */
  multiplier: number;
  baseCredits: number;
}

export const MARK_PLANS: Record<MarkPlanId, MarkPlanDefinition> = {
  free: { id: 'free', priceMonthly: 0, multiplier: 1, baseCredits: 1000 },
  pro2: { id: 'pro2', priceMonthly: 20, multiplier: 2, baseCredits: 2000 },
  pro3: { id: 'pro3', priceMonthly: 100, multiplier: 10, baseCredits: 10000 },
  pro4: { id: 'pro4', priceMonthly: 200, multiplier: 20, baseCredits: 20000 },
};

/** Pre-fix ids still sitting in stored billing rows: legacy 'pro' was the $20 tier, 'scale' the $100 tier. */
const LEGACY_PLAN_ALIASES: Record<string, MarkPlanId> = {
  pro: 'pro2',
  scale: 'pro3',
};

/** Resolve any stored/legacy plan id to a Mark plan id; unknown ids fall back to free (never over-grant). */
export function resolvePlanId(planId: string): MarkPlanId {
  const direct = LEGACY_PLAN_ALIASES[planId] ?? planId;
  return direct in MARK_PLANS ? (direct as MarkPlanId) : 'free';
}

export function planCredits(planId: string): number {
  return MARK_PLANS[resolvePlanId(planId)].baseCredits;
}

/** $10 per 1000 credits on every paid tier, i.e. 1 credit = 1 cent. */
export const CENTS_PER_CREDIT = 1;
export const CREDITS_PER_CENT = 1;

export interface AutoTopupConfig {
  enabled: boolean;
  amountCents: number;
  /** Cumulative auto-topup spend ceiling for the period, in cents (see considerAutoTopup). */
  ceilingCents: number;
  lastTopupAt?: string;
}

export interface UsageState {
  usedCredits: number;
  planId: MarkPlanId;
  /** Event/unit counts per subsystem (sum of qty recorded), not credits. Credit spend per subsystem = counters[s] * SUBSYSTEM_COSTS[s]. */
  counters: Record<MeterSubsystem, number>;
  autoTopup: AutoTopupConfig;
  /**
   * Extra credits granted by successful auto-topups; effective total is
   * planCredits(planId) + bonusCredits. Optional so minimal stores written
   * against the 4-field shape keep working (treated as 0).
   */
  bonusCredits?: number;
  /**
   * Own-API usage is not plan-metered: effective total is infinite, the
   * quota gate always allows, and percent stays 0. Optional (treated as
   * false) so older stored states keep their finite behaviour.
   */
  unlimited?: boolean;
}

export interface UsageStore {
  getState(): UsageState;
  save(state: UsageState): void;
}

function emptyCounters(): Record<MeterSubsystem, number> {
  const counters = {} as Record<MeterSubsystem, number>;
  for (const subsystem of METER_SUBSYSTEMS) counters[subsystem] = 0;
  return counters;
}

function filledCounters(partial?: Partial<Record<MeterSubsystem, number>>): Record<MeterSubsystem, number> {
  const counters = emptyCounters();
  if (partial) {
    for (const subsystem of METER_SUBSYSTEMS) {
      const value = partial[subsystem];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) counters[subsystem] = Math.trunc(value);
    }
  }
  return counters;
}

/** Credit amounts are integers (costs x integer qty); fractional stored values floor to 0-ish honesty instead of propagating. */
function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function mergedAutoTopup(partial?: Partial<AutoTopupConfig>): AutoTopupConfig {
  // Sanitize runtime shapes (DB JSON may carry strings/floats): only a real
  // boolean enables, amounts are non-negative integer cents, and a
  // non-string/empty lastTopupAt is dropped rather than snapshot as-is.
  return {
    enabled: partial?.enabled === true,
    amountCents: nonNegativeFinite(partial?.amountCents),
    ceilingCents: nonNegativeFinite(partial?.ceilingCents),
    ...(typeof partial?.lastTopupAt === 'string' && partial.lastTopupAt ? { lastTopupAt: partial.lastTopupAt } : {}),
  };
}

function normalizeState(partial?: Partial<UsageState>): UsageState {
  return {
    usedCredits: nonNegativeFinite(partial?.usedCredits),
    planId: resolvePlanId(partial?.planId ?? 'free'),
    counters: filledCounters(partial?.counters),
    autoTopup: mergedAutoTopup(partial?.autoTopup),
    bonusCredits: nonNegativeFinite(partial?.bonusCredits),
    unlimited: partial?.unlimited === true,
  };
}

function cloneState(state: UsageState): UsageState {
  return {
    usedCredits: state.usedCredits,
    planId: state.planId,
    counters: { ...state.counters },
    autoTopup: { ...state.autoTopup },
    bonusCredits: state.bonusCredits ?? 0,
    unlimited: state.unlimited === true,
  };
}

/** In-memory UsageStore (tests, and the module-level default port instance). getState returns a copy. */
export function createInMemoryUsageStore(initial?: Partial<UsageState>): UsageStore {
  let stored = normalizeState(initial);
  return {
    getState: () => cloneState(stored),
    save: (state: UsageState) => {
      stored = normalizeState(state);
    },
  };
}

/** Default port instance used when registerUsageMeter deps omit a store. Not persistent — integration should inject a db-backed store. */
export const defaultUsageStore: UsageStore = createInMemoryUsageStore({ unlimited: true });

export function effectiveCreditTotal(state: UsageState): number {
  if (state.unlimited === true) return Infinity;
  return planCredits(state.planId) + nonNegativeFinite(state.bonusCredits);
}

export function remainingCredits(state: UsageState): number {
  return Math.max(0, effectiveCreditTotal(state) - nonNegativeFinite(state.usedCredits));
}

/** Raw percent of the effective total consumed (unrounded; may exceed 100 after unconditional post-hoc recording). */
export function usagePercentOf(state: UsageState): number {
  const total = effectiveCreditTotal(state);
  return total > 0 ? (nonNegativeFinite(state.usedCredits) / total) * 100 : 100;
}

function assertSubsystem(subsystem: unknown): asserts subsystem is MeterSubsystem {
  if (!isMeterSubsystem(subsystem)) throw new TypeError('unknown meter subsystem: ' + String(subsystem));
}

function assertQty(qty: number): void {
  if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty < 1) {
    throw new RangeError('qty must be a positive integer, got ' + String(qty));
  }
}

export type UsageCheckResult =
  | { allowed: true; subsystem: MeterSubsystem; cost: number; needed: number; remaining: number }
  | { allowed: false; reason: 'quota_exceeded'; subsystem: MeterSubsystem; cost: number; needed: number; remaining: number };

/**
 * Pre-action quota gate. Blocks when used + needed exceeds the effective
 * total. Never auto-approves over quota — callers may offer auto-topup,
 * then re-check.
 */
export function checkUsage(subsystem: MeterSubsystem, store: UsageStore, qty = 1): UsageCheckResult {
  assertSubsystem(subsystem);
  assertQty(qty);
  const state = store.getState();
  const cost = SUBSYSTEM_COSTS[subsystem];
  const needed = cost * qty;
  const remaining = remainingCredits(state);
  if (needed > remaining) {
    return { allowed: false, reason: 'quota_exceeded', subsystem, cost, needed, remaining };
  }
  return { allowed: true, subsystem, cost, needed, remaining };
}

export interface RecordUsageResult {
  subsystem: MeterSubsystem;
  qty: number;
  cost: number;
  charged: number;
  usedCredits: number;
  percent: number;
  remainingCredits: number;
}

export interface RecordUsageOptions {
  /**
   * Caller-supplied key (HTTP body/header): a retry with the same key for
   * the same store returns the original charge against the current ledger
   * position instead of double-charging. Keys are kept per store instance
   * in memory (bounded FIFO) — this dedupes client retries, it is not a
   * durable ledger.
   */
  idempotencyKey?: string;
}

const idempotencyByStore = new WeakMap<UsageStore, Map<string, RecordUsageResult>>();
const MAX_IDEMPOTENCY_KEYS = 1000;

/**
 * Ledger accounting: increments counters[subsystem] by qty and usedCredits
 * by cost * qty, then saves. Deliberately unconditional (post-hoc charging,
 * like the old bumpCredits) — gate with checkUsage() before acting.
 *
 * Builds the next state without mutating the fetched one, so a save()
 * failure leaves the store untouched (no phantom charge) and a retry
 * charges exactly once.
 */
export function recordUsage(subsystem: MeterSubsystem, store: UsageStore, qty = 1, options: RecordUsageOptions = {}): RecordUsageResult {
  assertSubsystem(subsystem);
  assertQty(qty);
  const idempotencyKey =
    typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
      ? options.idempotencyKey.trim().slice(0, 200)
      : undefined;
  if (idempotencyKey) {
    const hit = idempotencyByStore.get(store)?.get(idempotencyKey);
    if (hit) {
      const current = store.getState();
      return {
        ...hit,
        usedCredits: nonNegativeFinite(current.usedCredits),
        percent: usagePercentOf(current),
        remainingCredits: remainingCredits(current),
      };
    }
  }
  const state = store.getState();
  const cost = SUBSYSTEM_COSTS[subsystem];
  const charged = cost * qty;
  const counters = filledCounters(state.counters);
  counters[subsystem] += qty;
  const next: UsageState = {
    ...state,
    counters,
    autoTopup: mergedAutoTopup(state.autoTopup),
    bonusCredits: nonNegativeFinite(state.bonusCredits),
    usedCredits: nonNegativeFinite(state.usedCredits) + charged,
  };
  store.save(next);
  const result: RecordUsageResult = {
    subsystem,
    qty,
    cost,
    charged,
    usedCredits: next.usedCredits,
    percent: usagePercentOf(next),
    remainingCredits: remainingCredits(next),
  };
  if (idempotencyKey) {
    let seen = idempotencyByStore.get(store);
    if (!seen) {
      seen = new Map();
      idempotencyByStore.set(store, seen);
    }
    seen.set(idempotencyKey, { ...result });
    while (seen.size > MAX_IDEMPOTENCY_KEYS) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }
  return result;
}

/** Returns an error message, or null when the config is valid. Runtime-shaped (unknown fields) so HTTP input can reuse it. */
export function validateAutoTopupConfig(cfg: { enabled: unknown; amountCents: unknown; ceilingCents: unknown }): string | null {
  if (typeof cfg.enabled !== 'boolean') return 'enabled must be a boolean';
  const amount = cfg.amountCents;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0) {
    return 'amountCents must be a non-negative integer';
  }
  const ceiling = cfg.ceilingCents;
  if (typeof ceiling !== 'number' || !Number.isInteger(ceiling) || ceiling < 0) {
    return 'ceilingCents must be a non-negative integer';
  }
  if (ceiling < amount) return 'ceilingCents must be >= amountCents';
  if (cfg.enabled && amount <= 0) return 'amountCents must be > 0 when auto-topup is enabled';
  return null;
}

export type ApplyTopupFn = (amountCents: number) => boolean | void | Promise<boolean | void>;

export interface ConsiderAutoTopupOptions {
  now?: () => string | Date;
  /** Subsystem whose next charge the remaining balance must cover. Defaults to 'message'. */
  subsystem?: MeterSubsystem;
}

export type AutoTopupResult =
  | {
      toppedUp: true;
      amountCents: number;
      creditedCredits: number;
      usedCredits: number;
      remainingCredits: number;
      percent: number;
      lastTopupAt: string;
    }
  | { toppedUp: false; reason: 'disabled' | 'invalid_config' | 'not_needed' | 'ceiling' | 'apply_failed'; message: string };

/**
 * Auto-topup guard, in credit terms: when enabled and the remaining
 * balance cannot cover the next message charge (which on every plan here
 * implies usage well above 90%), charge amountCents via the injected
 * applyTopup and grant that many bonus credits (1c = 1cr).
 *
 * Ceiling semantics: ceilingCents caps cumulative auto-topup spend for
 * the period, measured as already-granted bonus credits converted at
 * 1c/credit plus this charge — the store port carries no wallet balance,
 * so lifetime topup spend is the honest balance-equivalent available.
 * Approve-before-charge: nothing is charged unless this returns and the
 * injected applyTopup confirms; a false return or a throw is
 * 'apply_failed' and records nothing.
 */
const topupChainByStore = new WeakMap<UsageStore, Promise<unknown>>();

/** Serialized per store: concurrent top-ups must not both pass the ceiling
 *  check and double-charge. The lock is keyed by store instance (the live
 *  defaultUsageStore is a singleton); distinct store instances wrapping one
 *  database are not covered by it. */
export function considerAutoTopup(
  store: UsageStore,
  applyTopup: ApplyTopupFn,
  options: ConsiderAutoTopupOptions = {},
): Promise<AutoTopupResult> {
  const prev = topupChainByStore.get(store) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(() => considerAutoTopupLocked(store, applyTopup, options));
  topupChainByStore.set(store, run.then(() => undefined, () => undefined));
  return run;
}

async function considerAutoTopupLocked(
  store: UsageStore,
  applyTopup: ApplyTopupFn,
  options: ConsiderAutoTopupOptions = {},
): Promise<AutoTopupResult> {
  const state = store.getState();
  const cfg: AutoTopupConfig = mergedAutoTopup(state.autoTopup);
  if (!cfg.enabled) {
    return { toppedUp: false, reason: 'disabled', message: 'auto-topup is disabled' };
  }
  const invalid = validateAutoTopupConfig(cfg);
  if (invalid) {
    return { toppedUp: false, reason: 'invalid_config', message: invalid };
  }
  const trigger: MeterSubsystem = isMeterSubsystem(options.subsystem) ? options.subsystem : 'message';
  const remaining = remainingCredits(state);
  if (remaining >= SUBSYSTEM_COSTS[trigger]) {
    return {
      toppedUp: false,
      reason: 'not_needed',
      message: 'remaining credits cover the next ' + trigger + ' charge',
    };
  }
  const alreadyToppedCents = nonNegativeFinite(state.bonusCredits) * CENTS_PER_CREDIT;
  if (alreadyToppedCents + cfg.amountCents > cfg.ceilingCents) {
    return { toppedUp: false, reason: 'ceiling', message: 'auto-topup would exceed ceilingCents' };
  }
  // Timestamp at approval time, before the charge: if the injected clock
  // throws after applyTopup succeeded the customer must still be credited.
  let lastTopupAt: string;
  try {
    const nowValue = options.now ? options.now() : new Date().toISOString();
    lastTopupAt = nowValue instanceof Date ? nowValue.toISOString() : String(nowValue);
  } catch {
    lastTopupAt = new Date().toISOString();
  }
  let applied: boolean;
  try {
    applied = (await applyTopup(cfg.amountCents)) !== false;
  } catch {
    applied = false;
  }
  if (!applied) {
    return { toppedUp: false, reason: 'apply_failed', message: 'applyTopup did not confirm the charge' };
  }
  const creditedCredits = cfg.amountCents * CREDITS_PER_CENT;
  // Re-read after the await: charges recorded while applyTopup was in
  // flight (e.g. a memory_dream) must not be clobbered by this save. The
  // credited amount is what was actually charged (cfg above); config
  // fields reflect the freshest stored config.
  const fresh = store.getState();
  const next: UsageState = {
    ...fresh,
    counters: filledCounters(fresh.counters),
    autoTopup: { ...mergedAutoTopup(fresh.autoTopup), lastTopupAt },
    bonusCredits: nonNegativeFinite(fresh.bonusCredits) + creditedCredits,
  };
  store.save(next);
  return {
    toppedUp: true,
    amountCents: cfg.amountCents,
    creditedCredits,
    usedCredits: nonNegativeFinite(next.usedCredits),
    remainingCredits: remainingCredits(next),
    percent: usagePercentOf(next),
    lastTopupAt,
  };
}

export interface UsageSnapshot {
  planId: MarkPlanId;
  plan: MarkPlanDefinition;
  /** Null when unlimited (own-API usage has no cap); JSON-safe counterpart of the infinite effective total. */
  totalCredits: number | null;
  baseCredits: number;
  bonusCredits: number;
  usedCredits: number;
  remainingCredits: number | null;
  unlimited: boolean;
  percent: number;
  /** Rounded percent, matching BillingSummary.usagePercent convention. */
  usagePercent: number;
  counters: Record<MeterSubsystem, number>;
  creditsBySubsystem: Record<MeterSubsystem, number>;
  /** Sum of creditsBySubsystem. Equals usedCredits for state written through recordUsage; divergence means externally seeded/imported inconsistent state. */
  counterCreditsTotal: number;
  costs: Record<MeterSubsystem, number>;
  autoTopup: AutoTopupConfig;
}

export function usageSnapshot(state: UsageState): UsageSnapshot {
  const planId = resolvePlanId(state.planId);
  const plan = MARK_PLANS[planId];
  const counters = filledCounters(state.counters);
  const creditsBySubsystem = emptyCounters();
  for (const subsystem of METER_SUBSYSTEMS) {
    creditsBySubsystem[subsystem] = counters[subsystem] * SUBSYSTEM_COSTS[subsystem];
  }
  const used = nonNegativeFinite(state.usedCredits);
  const counterCreditsTotal = METER_SUBSYSTEMS.reduce((sum, s) => sum + creditsBySubsystem[s], 0);
  const bonus = nonNegativeFinite(state.bonusCredits);
  const unlimited = state.unlimited === true;
  const total = unlimited ? Infinity : plan.baseCredits + bonus;
  const percent = total > 0 ? (used / total) * 100 : 100;
  return {
    planId,
    plan: { ...plan },
    totalCredits: unlimited ? null : total,
    baseCredits: plan.baseCredits,
    bonusCredits: bonus,
    usedCredits: used,
    remainingCredits: unlimited ? null : Math.max(0, total - used),
    unlimited,
    percent,
    usagePercent: Math.round(percent),
    counters,
    creditsBySubsystem,
    counterCreditsTotal,
    costs: { ...SUBSYSTEM_COSTS },
    autoTopup: mergedAutoTopup(state.autoTopup),
  };
}

export interface UsageMeterDeps {
  store?: UsageStore;
}

/**
 * Registers GET /api/usage/meter, POST /api/usage/record and
 * PUT /api/usage/auto-topup. Returns the store in use (the injected one,
 * or defaultUsageStore) so central integration can wire the same instance
 * into the agent turn. POST /record is ledger recording (unconditional,
 * with a quotaExceeded flag); it does not trigger any charge — auto-topup
 * stays an explicit considerAutoTopup() call by the integrator.
 */
export function registerUsageMeter(app: Express, deps: UsageMeterDeps = {}): { store: UsageStore } {
  const store = deps.store ?? defaultUsageStore;

  app.get('/api/usage/meter', (_req, res) => {
    res.json(usageSnapshot(store.getState()));
  });

  app.post('/api/usage/record', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const subsystem = body.subsystem;
    if (!isMeterSubsystem(subsystem)) {
      res.status(400).json({ error: 'unknown_subsystem', subsystem: subsystem ?? null, allowed: [...METER_SUBSYSTEMS] });
    } else {
      const qty = body.qty ?? 1;
      if (typeof qty !== 'number' || !Number.isInteger(qty) || qty < 1) {
        res.status(400).json({ error: 'invalid_qty', qty: qty ?? null });
      } else {
        const headerKey = req.headers?.['idempotency-key'];
        const idempotencyKey =
          (typeof body.idempotencyKey === 'string' && body.idempotencyKey) ||
          (typeof body.requestId === 'string' && body.requestId) ||
          (typeof headerKey === 'string' && headerKey) ||
          undefined;
        const result = recordUsage(subsystem, store, qty, idempotencyKey ? { idempotencyKey } : {});
        const snapshot = usageSnapshot(store.getState());
        res.json({
          ...result,
          quotaExceeded: snapshot.totalCredits === null ? false : snapshot.usedCredits > snapshot.totalCredits,
          snapshot,
        });
      }
    }
  });

  app.put('/api/usage/auto-topup', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = store.getState();
    const candidate: AutoTopupConfig = {
      ...current.autoTopup,
      enabled: 'enabled' in body ? (body.enabled as boolean) : current.autoTopup.enabled,
      amountCents: 'amountCents' in body ? (body.amountCents as number) : current.autoTopup.amountCents,
      ceilingCents: 'ceilingCents' in body ? (body.ceilingCents as number) : current.autoTopup.ceilingCents,
    };
    const invalid = validateAutoTopupConfig(candidate);
    if (invalid) {
      res.status(400).json({ error: 'invalid_auto_topup_config', message: invalid });
    } else {
      store.save({ ...current, autoTopup: candidate });
      res.json({ autoTopup: { ...candidate } });
    }
  });

  return { store };
}