/**
 * Autonomy trust tiers (audit §4.7, §2 Dream routing template).
 *
 * Pure classifier: no store, no model, no clock. Maps an action class to a
 * tier -- 1 Auto (allow), 2 Propose, 3 Approve -- subject to a
 * non-configurable safety floor, a payment spend limit, optional per-action
 * config overrides, and one narrow user-source downgrade. Also provides the
 * nightly background-budget gate (§4.7 / §2 cost guard).
 */

export type ActionClass =
  | 'read'
  | 'summarize'
  | 'memory_pending_write'
  | 'panel_create'
  | 'panel_update'
  | 'panel_refresh_update'
  | 'schedule_create'
  | 'paced_create'
  | 'message_send'
  | 'call_place'
  | 'payment'
  | 'delete_data'
  | 'host_code_exec'
  | 'browser_write'
  | 'secret_fill';

export type Tier = 1 | 2 | 3;

export type ActionSource = 'user' | 'dream' | 'proactive' | 'sensor';

export type TierDecision = 'allow' | 'propose' | 'approve';

export const DEFAULT_TIER_BY_ACTION: Record<ActionClass, Tier> = {
  read: 1,
  summarize: 1,
  memory_pending_write: 1,
  panel_update: 1,
  panel_refresh_update: 1,
  panel_create: 2,
  schedule_create: 2,
  paced_create: 2,
  browser_write: 2,
  message_send: 3,
  call_place: 3,
  payment: 3,
  delete_data: 3,
  host_code_exec: 3,
  secret_fill: 3,
};

export const TIER_LABELS: Record<Tier, string> = {
  1: 'Auto',
  2: 'Propose',
  3: 'Approve',
};

export const DECISION_BY_TIER: Record<Tier, TierDecision> = {
  1: 'allow',
  2: 'propose',
  3: 'approve',
};

/**
 * Safety floor: always tier 3, regardless of config or source. Config may
 * never downgrade these (raising is moot -- 3 is the maximum tier).
 */
const SAFETY_FLOOR_ACTIONS: ReadonlySet<ActionClass> = new Set<ActionClass>([
  'message_send',
  'call_place',
  'delete_data',
  'host_code_exec',
  'secret_fill',
]);

export interface ClassifyActionInput {
  actionClass: ActionClass;
  source?: ActionSource;
  /** Payment amount in cents; only consulted for payment. */
  amountCents?: number;
  /**
   * Per-action tier overrides (e.g. from Settings). Values are validated at
   * runtime -- only 1 | 2 | 3 counts. Ignored entirely for payment (the
   * spend-limit rule below is the only way payment leaves tier 3) and for
   * safety-floor actions.
   */
  config?: Partial<Record<ActionClass, unknown>>;
  /** Auto-approve cap for payments, in cents. Only consulted for payment. */
  spendAutoApproveLimitCents?: number;
}

export interface ClassifyActionResult {
  tier: Tier;
  decision: TierDecision;
  reason: string;
}

function isTier(value: unknown): value is Tier {
  return value === 1 || value === 2 || value === 3;
}

function result(tier: Tier, reason: string): ClassifyActionResult {
  return { tier, decision: DECISION_BY_TIER[tier], reason };
}

/**
 * Classify one action into its autonomy tier.
 *
 * Order of rules:
 * 1. Safety floor (message_send, call_place, delete_data, host_code_exec,
 *    secret_fill) -- always tier 3.
 * 2. payment -- tier 3, unless a finite spendAutoApproveLimitCents >= 0 and
 *    a finite amountCents >= 0 with amountCents <= limit, which is tier 1.
 *    Config overrides are ignored entirely for payment: config can neither
 *    lower payment below this rule nor block a within-limit payment.
 * 3. Valid config[actionClass] override (1 | 2 | 3).
 * 4. panel_create from source user downgrades to tier 1 (the user asked for
 *    the panel directly; dream/proactive/sensor creations stay tier 2).
 * 5. DEFAULT_TIER_BY_ACTION. Unknown action classes (untrusted runtime
 *    input) fail closed at tier 3.
 */
export function classifyAction(input: ClassifyActionInput): ClassifyActionResult {
  const actionClass = (input as ClassifyActionInput | null | undefined)?.actionClass;

  if (actionClass != null && SAFETY_FLOOR_ACTIONS.has(actionClass)) {
    return result(3, 'safety_floor');
  }

  if (actionClass === 'payment') {
    const amountCents = input?.amountCents;
    const spendAutoApproveLimitCents = input?.spendAutoApproveLimitCents;
    const hasLimit =
      typeof spendAutoApproveLimitCents === 'number' &&
      Number.isFinite(spendAutoApproveLimitCents) &&
      spendAutoApproveLimitCents >= 0;
    const hasAmount =
      typeof amountCents === 'number' && Number.isFinite(amountCents) && amountCents >= 0;
    if (hasLimit && hasAmount && (amountCents as number) <= (spendAutoApproveLimitCents as number)) {
      return result(1, 'payment_under_spend_auto_approve_limit');
    }
    if (hasLimit && hasAmount) {
      return result(3, 'payment_over_spend_auto_approve_limit');
    }
    return result(3, 'payment_requires_approval');
  }

  const configured = input?.config?.[actionClass as ActionClass];
  if (isTier(configured)) {
    return result(configured, 'config_override');
  }

  if (actionClass === 'panel_create' && input?.source === 'user') {
    return result(1, 'user_panel_create_downgrade');
  }

  const fallback = actionClass != null ? DEFAULT_TIER_BY_ACTION[actionClass as ActionClass] : undefined;
  if (fallback == null) {
    return result(3, 'unknown_action_class');
  }
  return result(fallback, 'default_tier');
}

export interface BackgroundBudgetCheckInput {
  spentTodayCredits: number;
  budgetCredits: number;
  estimatedCredits: number;
}

export interface BackgroundBudgetCheckResult {
  allowed: boolean;
  remaining: number;
  reason: string;
}

/**
 * Nightly background-work budget gate (audit §4.7 / §2 cost guard).
 * A non-positive (or non-finite) budget disables background work outright.
 * A non-finite or negative estimate is denied. Otherwise the estimate must
 * fit in budgetCredits - spentTodayCredits; an exact fit is allowed.
 */
export function backgroundBudgetCheck(input: BackgroundBudgetCheckInput): BackgroundBudgetCheckResult {
  const { spentTodayCredits, budgetCredits, estimatedCredits } =
    input ?? ({} as BackgroundBudgetCheckInput);

  if (!Number.isFinite(budgetCredits) || budgetCredits <= 0) {
    return { allowed: false, remaining: 0, reason: 'background_budget_disabled' };
  }

  const spent = Number.isFinite(spentTodayCredits) ? spentTodayCredits : 0;
  const remainingBefore = Math.max(0, budgetCredits - spent);

  if (!Number.isFinite(estimatedCredits) || estimatedCredits < 0) {
    return { allowed: false, remaining: remainingBefore, reason: 'invalid_estimated_credits' };
  }

  if (!Number.isFinite(spentTodayCredits)) {
    return { allowed: false, remaining: 0, reason: 'invalid_spent_credits' };
  }

  if (estimatedCredits > budgetCredits - spentTodayCredits) {
    return { allowed: false, remaining: remainingBefore, reason: 'insufficient_background_budget' };
  }

  return {
    allowed: true,
    remaining: budgetCredits - spentTodayCredits - estimatedCredits,
    reason: 'within_background_budget',
  };
}