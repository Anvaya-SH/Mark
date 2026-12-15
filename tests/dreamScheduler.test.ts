import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DREAM_SETTINGS,
  decideDreamDue,
  nextNightlyAt,
  parseNightlyTime,
  todaysNightlyAt,
} from '../server/dreamScheduler.ts';

// Local-time constructors (month is 0-based: 5 = June) so tests are timezone-independent.
const local = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m, d, h, min, 0, 0);
const iso = (d: Date) => d.toISOString();

describe('DEFAULT_DREAM_SETTINGS', () => {
  it('matches the audit section 2 Trigger defaults', () => {
    expect(DEFAULT_DREAM_SETTINGS).toEqual({
      enabled: true,
      nightlyTime: '03:00',
      minNewMessages: 5,
      idleMs: 7200000,
      catchUpAfterMs: 86400000,
    });
  });
});

describe('parseNightlyTime', () => {
  it('parses strict two-digit HH:MM', () => {
    expect(parseNightlyTime('03:00')).toEqual({ hour: 3, minute: 0 });
    expect(parseNightlyTime('00:00')).toEqual({ hour: 0, minute: 0 });
    expect(parseNightlyTime('23:59')).toEqual({ hour: 23, minute: 59 });
  });

  it('rejects out-of-range and malformed values', () => {
    for (const bad of ['24:00', '3:00', '03:30junk', '', '03:60', ' 03:00', '03:0', '12:345', 'ab:cd']) {
      expect(parseNightlyTime(bad), bad).toBeNull();
    }
  });
});

describe('nextNightlyAt / todaysNightlyAt', () => {
  it('returns today when the nightly time is still in the future', () => {
    const now = local(2026, 5, 15, 2, 0);
    expect(nextNightlyAt(now, '03:00')).toEqual(local(2026, 5, 15, 3, 0));
  });

  it('returns tomorrow once todays nightly time has passed', () => {
    const now = local(2026, 5, 15, 4, 0);
    expect(nextNightlyAt(now, '03:00')).toEqual(local(2026, 5, 16, 3, 0));
  });

  it('todaysNightlyAt is today regardless of past/future; invalid inputs give null', () => {
    const now = local(2026, 5, 15, 12, 0);
    expect(todaysNightlyAt(now, '03:00')).toEqual(local(2026, 5, 15, 3, 0));
    expect(todaysNightlyAt(now, '24:00')).toBeNull();
    expect(nextNightlyAt(now, '3:00')).toBeNull();
    expect(nextNightlyAt(now, '')).toBeNull();
  });
});

describe('decideDreamDue', () => {
  const enough = { newMessagesSinceLastRun: 10 };

  it('is nightly due at 03:30 when last run was yesterday (within the catch-up gap)', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 3, 30),
      lastRunAtIso: iso(local(2026, 5, 14, 10, 0)),
      ...enough,
    });
    expect(decision).toEqual({ due: true, trigger: 'nightly', shortened: false, reason: 'nightly_due' });
  });

  it('is not nightly due at 02:00, before the nightly time', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 2, 0),
      lastRunAtIso: iso(local(2026, 5, 14, 10, 0)),
      ...enough,
    });
    expect(decision).toEqual({ due: false, trigger: null, shortened: false, reason: 'not_due' });
  });

  it('is not due again the same night after a 03:10 run', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 4, 0),
      lastRunAtIso: iso(local(2026, 5, 15, 3, 10)),
      ...enough,
    });
    expect(decision).toEqual({ due: false, trigger: null, shortened: false, reason: 'not_due' });
  });

  it('runs a shortened catch-up after a 30h gap at noon (catch-up precedes nightly)', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 12, 0),
      lastRunAtIso: iso(local(2026, 5, 14, 6, 0)),
      ...enough,
    });
    expect(decision).toEqual({ due: true, trigger: 'catchup', shortened: true, reason: 'catchup_after_gap' });
  });

  it('runs a shortened catch-up when Dream has never run, or the watermark is invalid', () => {
    const now = local(2026, 5, 15, 12, 0);
    const expected = { due: true, trigger: 'catchup', shortened: true, reason: 'never_ran' };
    expect(decideDreamDue({ now, lastRunAtIso: null, ...enough })).toEqual(expected);
    expect(decideDreamDue({ now, ...enough })).toEqual(expected);
    expect(decideDreamDue({ now, lastRunAtIso: 'not-a-date', ...enough })).toEqual(expected);
  });

  it('a gap of exactly catchUpAfterMs is not a catch-up (strict >)', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 12, 0),
      lastRunAtIso: iso(local(2026, 5, 14, 12, 0)),
      ...enough,
    });
    expect(decision).toEqual({ due: true, trigger: 'nightly', shortened: false, reason: 'nightly_due' });
  });

  it('is idle due after >=idleMs foreground idle and >=idleMs since last run', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 12, 0),
      lastRunAtIso: iso(local(2026, 5, 15, 9, 0)),
      foregroundIdleMs: 7200000,
      ...enough,
    });
    expect(decision).toEqual({ due: true, trigger: 'idle', shortened: false, reason: 'idle_due' });
  });

  it('is not idle due when foreground idle is below idleMs', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 12, 0),
      lastRunAtIso: iso(local(2026, 5, 15, 9, 0)),
      foregroundIdleMs: 1000,
      ...enough,
    });
    expect(decision).toEqual({ due: false, trigger: null, shortened: false, reason: 'not_due' });
  });

  it('the min-messages gate blocks every non-force trigger (default 0)', () => {
    const blocked = { due: false, trigger: null, shortened: false, reason: 'not_enough_new_messages' };
    // Nightly would otherwise be due.
    expect(decideDreamDue({
      now: local(2026, 5, 15, 3, 30),
      lastRunAtIso: iso(local(2026, 5, 14, 10, 0)),
      newMessagesSinceLastRun: 4,
    })).toEqual(blocked);
    // Catch-up (never ran) is gated too, and omitted count defaults to 0.
    expect(decideDreamDue({ now: local(2026, 5, 15, 12, 0), lastRunAtIso: null })).toEqual(blocked);
  });

  it('disabled blocks even an otherwise-due dream', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 3, 30),
      lastRunAtIso: iso(local(2026, 5, 14, 10, 0)),
      settings: { enabled: false },
      ...enough,
    });
    expect(decision).toEqual({ due: false, trigger: null, shortened: false, reason: 'disabled' });
  });

  it('force overrides disabled and the min-messages gate', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 12, 0),
      lastRunAtIso: null,
      newMessagesSinceLastRun: 0,
      settings: { enabled: false },
      force: true,
    });
    expect(decision).toEqual({ due: true, trigger: 'idle', shortened: false, reason: 'forced' });
  });

  it('partial settings override the defaults (custom nightly time + lower gate)', () => {
    const decision = decideDreamDue({
      now: local(2026, 5, 15, 23, 0),
      lastRunAtIso: iso(local(2026, 5, 15, 10, 0)),
      newMessagesSinceLastRun: 1,
      settings: { nightlyTime: '22:30', minNewMessages: 1 },
    });
    expect(decision).toEqual({ due: true, trigger: 'nightly', shortened: false, reason: 'nightly_due' });
  });
});
