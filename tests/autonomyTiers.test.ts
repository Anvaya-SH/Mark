import { describe, expect, it } from 'vitest';
import {
  DECISION_BY_TIER,
  DEFAULT_TIER_BY_ACTION,
  TIER_LABELS,
  backgroundBudgetCheck,
  classifyAction,
  type ActionClass,
} from '../server/autonomyTiers.ts';

describe('tier tables', () => {
  it('DEFAULT_TIER_BY_ACTION matches the §4.7 table exactly', () => {
    expect(DEFAULT_TIER_BY_ACTION).toEqual({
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
    });
  });

  it('TIER_LABELS and DECISION_BY_TIER are the Auto/Propose/Approve mapping', () => {
    expect(TIER_LABELS).toEqual({ 1: 'Auto', 2: 'Propose', 3: 'Approve' });
    expect(DECISION_BY_TIER).toEqual({ 1: 'allow', 2: 'propose', 3: 'approve' });
  });
});

describe('classifyAction defaults', () => {
  it('classifies every action class at its default tier with the matching decision', () => {
    for (const [actionClass, tier] of Object.entries(DEFAULT_TIER_BY_ACTION) as Array<[ActionClass, 1 | 2 | 3]>) {
      // Reason strings differ by rule (safety_floor / payment_* / default_tier)
      // and are asserted in their dedicated describes below.
      expect(classifyAction({ actionClass }), actionClass).toMatchObject({
        tier,
        decision: DECISION_BY_TIER[tier],
      });
    }
  });

  it('spot checks: read auto, panel_create propose, payment approve', () => {
    expect(classifyAction({ actionClass: 'read' })).toMatchObject({ tier: 1, decision: 'allow' });
    expect(classifyAction({ actionClass: 'panel_create' })).toMatchObject({ tier: 2, decision: 'propose' });
    expect(classifyAction({ actionClass: 'payment' })).toMatchObject({ tier: 3, decision: 'approve' });
  });
});

describe('classifyAction source downgrade', () => {
  it('downgrades panel_create to tier 1 only when source is user', () => {
    expect(classifyAction({ actionClass: 'panel_create', source: 'user' })).toEqual({
      tier: 1,
      decision: 'allow',
      reason: 'user_panel_create_downgrade',
    });
    for (const source of ['dream', 'proactive', 'sensor'] as const) {
      expect(classifyAction({ actionClass: 'panel_create', source })).toMatchObject({ tier: 2, decision: 'propose' });
    }
    expect(classifyAction({ actionClass: 'panel_create' })).toMatchObject({ tier: 2 });
  });

  it('does not downgrade other tier-2 classes for user source', () => {
    expect(classifyAction({ actionClass: 'schedule_create', source: 'user' })).toMatchObject({ tier: 2 });
    expect(classifyAction({ actionClass: 'paced_create', source: 'user' })).toMatchObject({ tier: 2 });
    expect(classifyAction({ actionClass: 'browser_write', source: 'user' })).toMatchObject({ tier: 2 });
  });
});

describe('classifyAction config overrides', () => {
  it('honours a valid config override for non-payment, non-floor classes', () => {
    expect(classifyAction({ actionClass: 'read', config: { read: 3 } })).toEqual({
      tier: 3,
      decision: 'approve',
      reason: 'config_override',
    });
    expect(classifyAction({ actionClass: 'browser_write', config: { browser_write: 1 } })).toMatchObject({
      tier: 1,
      decision: 'allow',
    });
  });

  it('config override takes precedence over the user panel_create downgrade', () => {
    expect(classifyAction({ actionClass: 'panel_create', source: 'user', config: { panel_create: 3 } })).toMatchObject({
      tier: 3,
      decision: 'approve',
    });
    expect(classifyAction({ actionClass: 'panel_create', source: 'user', config: { panel_create: 2 } })).toMatchObject({
      tier: 2,
      decision: 'propose',
    });
  });

  it('ignores invalid config values and falls back to the default', () => {
    expect(classifyAction({ actionClass: 'read', config: { read: 99 } })).toMatchObject({ tier: 1 });
    expect(classifyAction({ actionClass: 'read', config: { read: '1' } })).toMatchObject({ tier: 1 });
    expect(classifyAction({ actionClass: 'panel_create', config: { panel_create: 0 } })).toMatchObject({ tier: 2 });
  });
});

describe('classifyAction safety floor', () => {
  const floor: ActionClass[] = ['message_send', 'call_place', 'delete_data', 'host_code_exec', 'secret_fill'];

  it('always returns tier 3, ignoring config downgrades and user source', () => {
    for (const actionClass of floor) {
      expect(classifyAction({ actionClass, source: 'user', config: { [actionClass]: 1 } }), actionClass).toEqual({
        tier: 3,
        decision: 'approve',
        reason: 'safety_floor',
      });
    }
  });

  it('secret_fill with config {secret_fill: 1} stays tier 3 approve', () => {
    expect(classifyAction({ actionClass: 'secret_fill', config: { secret_fill: 1 } })).toMatchObject({
      tier: 3,
      decision: 'approve',
    });
  });

  it('fails closed at tier 3 for an unknown action class', () => {
    expect(classifyAction({ actionClass: 'bogus' as ActionClass })).toEqual({
      tier: 3,
      decision: 'approve',
      reason: 'unknown_action_class',
    });
  });
});

describe('classifyAction payment spend limit', () => {
  it('defaults to approve without a limit and amount', () => {
    expect(classifyAction({ actionClass: 'payment' })).toEqual({
      tier: 3,
      decision: 'approve',
      reason: 'payment_requires_approval',
    });
  });

  it('allows a payment at or under an explicit finite limit', () => {
    expect(classifyAction({ actionClass: 'payment', amountCents: 500, spendAutoApproveLimitCents: 1000 })).toEqual({
      tier: 1,
      decision: 'allow',
      reason: 'payment_under_spend_auto_approve_limit',
    });
    expect(classifyAction({ actionClass: 'payment', amountCents: 1000, spendAutoApproveLimitCents: 1000 })).toMatchObject({
      tier: 1,
      decision: 'allow',
    });
    expect(classifyAction({ actionClass: 'payment', amountCents: 0, spendAutoApproveLimitCents: 0 })).toMatchObject({
      tier: 1,
    });
  });

  it('still approves a payment over the limit', () => {
    expect(classifyAction({ actionClass: 'payment', amountCents: 1001, spendAutoApproveLimitCents: 1000 })).toEqual({
      tier: 3,
      decision: 'approve',
      reason: 'payment_over_spend_auto_approve_limit',
    });
  });

  it('approves when the limit or amount is missing or non-finite', () => {
    expect(classifyAction({ actionClass: 'payment', amountCents: 100 })).toMatchObject({ tier: 3 });
    expect(classifyAction({ actionClass: 'payment', spendAutoApproveLimitCents: 1000 })).toMatchObject({ tier: 3 });
    expect(
      classifyAction({ actionClass: 'payment', amountCents: 100, spendAutoApproveLimitCents: Number.NaN }),
    ).toMatchObject({ tier: 3 });
    expect(
      classifyAction({ actionClass: 'payment', amountCents: Number.POSITIVE_INFINITY, spendAutoApproveLimitCents: 1000 }),
    ).toMatchObject({ tier: 3 });
    expect(classifyAction({ actionClass: 'payment', amountCents: 100, spendAutoApproveLimitCents: -1 })).toMatchObject({
      tier: 3,
    });
  });

  it('ignores config for payment entirely, in both directions', () => {
    expect(classifyAction({ actionClass: 'payment', amountCents: 5000, config: { payment: 1 } })).toMatchObject({
      tier: 3,
      decision: 'approve',
    });
    expect(
      classifyAction({ actionClass: 'payment', amountCents: 100, spendAutoApproveLimitCents: 1000, config: { payment: 3 } }),
    ).toMatchObject({ tier: 1, decision: 'allow' });
  });
});

describe('backgroundBudgetCheck', () => {
  it('allows an exact-fit estimate with zero remaining', () => {
    expect(backgroundBudgetCheck({ spentTodayCredits: 400, budgetCredits: 1000, estimatedCredits: 600 })).toEqual({
      allowed: true,
      remaining: 0,
      reason: 'within_background_budget',
    });
  });

  it('allows a within-budget estimate and reports the remainder', () => {
    expect(backgroundBudgetCheck({ spentTodayCredits: 400, budgetCredits: 1000, estimatedCredits: 250 })).toEqual({
      allowed: true,
      remaining: 350,
      reason: 'within_background_budget',
    });
    expect(backgroundBudgetCheck({ spentTodayCredits: 0, budgetCredits: 100, estimatedCredits: 0 })).toEqual({
      allowed: true,
      remaining: 100,
      reason: 'within_background_budget',
    });
  });

  it('denies an over-budget estimate with the pre-check remaining', () => {
    expect(backgroundBudgetCheck({ spentTodayCredits: 400, budgetCredits: 1000, estimatedCredits: 601 })).toEqual({
      allowed: false,
      remaining: 600,
      reason: 'insufficient_background_budget',
    });
  });

  it('denies when spend already exceeds the budget, remaining floored at 0', () => {
    expect(backgroundBudgetCheck({ spentTodayCredits: 1200, budgetCredits: 1000, estimatedCredits: 1 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: 'insufficient_background_budget',
    });
  });

  it('denies a zero (or negative) budget as background_budget_disabled', () => {
    expect(backgroundBudgetCheck({ spentTodayCredits: 0, budgetCredits: 0, estimatedCredits: 1 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: 'background_budget_disabled',
    });
    expect(backgroundBudgetCheck({ spentTodayCredits: 0, budgetCredits: -100, estimatedCredits: 0 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: 'background_budget_disabled',
    });
  });

  it('denies a non-finite estimate', () => {
    for (const estimatedCredits of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(backgroundBudgetCheck({ spentTodayCredits: 100, budgetCredits: 1000, estimatedCredits })).toEqual({
        allowed: false,
        remaining: 900,
        reason: 'invalid_estimated_credits',
      });
    }
  });
});