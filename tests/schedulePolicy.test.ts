import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STALE_TTL_MS,
  describeSkip,
  nextRunFor,
  stalenessDecision,
} from '../server/schedulePolicy.ts';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const hoursAgoIso = (hours: number) => new Date(NOW.getTime() - hours * HOUR_MS).toISOString();
const daysAgoIso = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();

describe('DEFAULT_STALE_TTL_MS', () => {
  it('has the exact per-kind TTLs in ms', () => {
    expect(DEFAULT_STALE_TTL_MS).toEqual({
      briefing: 2 * HOUR_MS,
      watch: 24 * HOUR_MS,
      check: 6 * HOUR_MS,
      task: 7 * DAY_MS,
      custom: 24 * HOUR_MS,
    });
  });
});

describe('stalenessDecision', () => {
  it('skips a briefing 3h stale (past the 2h TTL)', () => {
    const d = stalenessDecision({ kind: 'briefing', scheduledForIso: hoursAgoIso(3), now: NOW });
    expect(d).toEqual({
      action: 'skip_stale',
      ageMs: 3 * HOUR_MS,
      ttlMs: 2 * HOUR_MS,
      reason: 'stale_briefing',
    });
  });

  it('runs a briefing 1h stale (within the 2h TTL)', () => {
    const d = stalenessDecision({ kind: 'briefing', scheduledForIso: hoursAgoIso(1), now: NOW });
    expect(d.action).toBe('run');
    expect(d.ageMs).toBe(HOUR_MS);
    expect(d.ttlMs).toBe(2 * HOUR_MS);
    expect(d.reason).toBe('within_stale_ttl_ran');
  });

  it('runs a briefing exactly at the TTL boundary (only age > ttl skips)', () => {
    const d = stalenessDecision({ kind: 'briefing', scheduledForIso: hoursAgoIso(2), now: NOW });
    expect(d.action).toBe('run');
    expect(d.ageMs).toBe(2 * HOUR_MS);
  });

  it('runs a watch 3h stale (within the 24h TTL)', () => {
    const d = stalenessDecision({ kind: 'watch', scheduledForIso: hoursAgoIso(3), now: NOW });
    expect(d.action).toBe('run');
    expect(d.ageMs).toBe(3 * HOUR_MS);
    expect(d.ttlMs).toBe(24 * HOUR_MS);
  });

  it('skips a check 7h stale and a custom task 25h stale', () => {
    expect(stalenessDecision({ kind: 'check', scheduledForIso: hoursAgoIso(7), now: NOW })).toMatchObject({
      action: 'skip_stale', ttlMs: 6 * HOUR_MS, reason: 'stale_check',
    });
    expect(stalenessDecision({ kind: 'custom', scheduledForIso: hoursAgoIso(25), now: NOW })).toMatchObject({
      action: 'skip_stale', ttlMs: 24 * HOUR_MS, reason: 'stale_custom',
    });
  });

  it('runs a task 3d stale and skips it 8d stale (7d TTL)', () => {
    expect(stalenessDecision({ kind: 'task', scheduledForIso: daysAgoIso(3), now: NOW })).toMatchObject({
      action: 'run', ageMs: 3 * DAY_MS, ttlMs: 7 * DAY_MS,
    });
    expect(stalenessDecision({ kind: 'task', scheduledForIso: daysAgoIso(8), now: NOW })).toEqual({
      action: 'skip_stale', ageMs: 8 * DAY_MS, ttlMs: 7 * DAY_MS, reason: 'stale_task',
    });
  });

  it('honours a ttlMs override in both directions', () => {
    // Longer override rescues a briefing that the default 2h TTL would skip.
    expect(stalenessDecision({
      kind: 'briefing', scheduledForIso: hoursAgoIso(3), now: NOW, ttlMs: 4 * HOUR_MS,
    })).toMatchObject({ action: 'run', ttlMs: 4 * HOUR_MS });
    // Shorter override skips a briefing the default would run.
    expect(stalenessDecision({
      kind: 'briefing', scheduledForIso: hoursAgoIso(1), now: NOW, ttlMs: 30 * 60 * 1000,
    })).toMatchObject({ action: 'skip_stale', ttlMs: 30 * 60 * 1000, reason: 'stale_briefing' });
  });

  it('runs (never skips) on an unparseable scheduled time', () => {
    const d = stalenessDecision({ kind: 'briefing', scheduledForIso: 'not-a-real-time', now: NOW });
    expect(d).toEqual({
      action: 'run', ageMs: 0, ttlMs: 2 * HOUR_MS, reason: 'scheduled_time_unparseable_ran',
    });
  });

  it('runs a future scheduled time with age clamped to 0', () => {
    const future = new Date(NOW.getTime() + HOUR_MS).toISOString();
    const d = stalenessDecision({ kind: 'briefing', scheduledForIso: future, now: NOW });
    expect(d).toEqual({
      action: 'run', ageMs: 0, ttlMs: 2 * HOUR_MS, reason: 'scheduled_in_future_ran',
    });
  });

  it('falls back to the custom TTL for an unknown kind', () => {
    expect(stalenessDecision({ kind: 'mystery', scheduledForIso: hoursAgoIso(23), now: NOW })).toMatchObject({
      action: 'run', ttlMs: 24 * HOUR_MS,
    });
    expect(stalenessDecision({ kind: 'mystery', scheduledForIso: hoursAgoIso(25), now: NOW })).toMatchObject({
      action: 'skip_stale', ttlMs: 24 * HOUR_MS, reason: 'stale_mystery',
    });
  });
});

describe('nextRunFor', () => {
  it('returns a parseable future daily run at the requested local hour', () => {
    const from = new Date(2026, 11, 14, 10, 0, 0); // local time
    const next = nextRunFor('daily:07:30', from);
    expect(next).not.toBeNull();
    const parsed = new Date(Date.parse(next!.nextRunAt));
    expect(Number.isFinite(parsed.getTime())).toBe(true);
    expect(parsed.getTime()).toBeGreaterThan(from.getTime());
    expect(parsed.getHours()).toBe(7);
    expect(parsed.getMinutes()).toBe(30);
    expect(next!.describe).toBe('Every day at 07:30');
  });

  it('returns null for garbage schedule input', () => {
    expect(nextRunFor('not-a-schedule', NOW)).toBeNull();
  });

  it('returns null for an invalid fromDate', () => {
    expect(nextRunFor('daily:07:30', new Date('bogus'))).toBeNull();
  });
});

describe('describeSkip', () => {
  it('has the exact briefing one-liner', () => {
    expect(describeSkip('briefing')).toBe(
      'Skipped a stale briefing catch-up; the next one runs on schedule.',
    );
  });

  it('gives a one-liner for every other kind, including unknown kinds', () => {
    for (const kind of ['watch', 'check', 'task', 'custom', 'mystery'] as const) {
      const line = describeSkip(kind);
      expect(line).toContain('stale');
      expect(line).not.toContain('\n');
      expect(line.endsWith('.')).toBe(true);
    }
    expect(describeSkip('watch')).toBe('Skipped a stale watch catch-up; the next one runs on schedule.');
    expect(describeSkip('mystery')).toBe('Skipped a stale scheduled catch-up; the next one runs on schedule.');
  });
});
