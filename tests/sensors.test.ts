import { describe, expect, it } from 'vitest';
import {
  evaluateSensors,
  isQuietHours,
  nextUnquietAt,
  type SensorEvent,
  type SensorRule,
} from '../server/sensors.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

// Local noon: quiet-hours tests construct their own local times, while the
// relative offsets below are absolute and timezone-independent.
const now = new Date(2026, 0, 15, 12, 0, 0);
const inMs = (ms: number) => new Date(now.getTime() + ms).toISOString();

const calendarRule: SensorRule = {
  id: 'cal-60m',
  kind: 'calendar',
  enabled: true,
  withinMs: 60 * MIN,
  minImportance: 0.5,
};

function calendarEvent(partial: Partial<SensorEvent> = {}): SensorEvent {
  return {
    kind: 'calendar',
    title: 'Design review',
    atIso: inMs(30 * MIN),
    importance: 0.9,
    ...partial,
  };
}

describe('isQuietHours', () => {
  const overnight = { startHour: 23, endHour: 7 };

  it('supports overnight wrap: 02:00 is quiet, 12:00 is not', () => {
    expect(isQuietHours(new Date(2026, 0, 15, 2, 0), overnight)).toBe(true);
    expect(isQuietHours(new Date(2026, 0, 15, 12, 0), overnight)).toBe(false);
  });

  it('treats the start hour as inclusive and the end hour as exclusive', () => {
    expect(isQuietHours(new Date(2026, 0, 15, 23, 0), overnight)).toBe(true);
    expect(isQuietHours(new Date(2026, 0, 15, 6, 59), overnight)).toBe(true);
    expect(isQuietHours(new Date(2026, 0, 15, 7, 0), overnight)).toBe(false);
  });

  it('supports a same-day window', () => {
    const day = { startHour: 9, endHour: 17 };
    expect(isQuietHours(new Date(2026, 0, 15, 12, 0), day)).toBe(true);
    expect(isQuietHours(new Date(2026, 0, 15, 8, 0), day)).toBe(false);
    expect(isQuietHours(new Date(2026, 0, 15, 17, 0), day)).toBe(false);
  });

  it('is never quiet when startHour equals endHour', () => {
    const never = { startHour: 7, endHour: 7 };
    expect(isQuietHours(new Date(2026, 0, 15, 7, 0), never)).toBe(false);
    expect(isQuietHours(new Date(2026, 0, 15, 3, 0), never)).toBe(false);
    expect(isQuietHours(new Date(2026, 0, 15, 19, 0), never)).toBe(false);
  });
});

describe('nextUnquietAt', () => {
  const overnight = { startHour: 23, endHour: 7 };

  it('returns today end hour for the after-midnight side of an overnight window', () => {
    const at2am = new Date(2026, 0, 15, 2, 30);
    expect(nextUnquietAt(at2am, overnight)?.getTime()).toBe(new Date(2026, 0, 15, 7, 0).getTime());
  });

  it('returns tomorrow end hour for the before-midnight side', () => {
    const at1130pm = new Date(2026, 0, 15, 23, 30);
    expect(nextUnquietAt(at1130pm, overnight)?.getTime()).toBe(new Date(2026, 0, 16, 7, 0).getTime());
  });

  it('returns same-day end hour inside a same-day window', () => {
    const at10am = new Date(2026, 0, 15, 10, 15);
    expect(nextUnquietAt(at10am, { startHour: 9, endHour: 17 })?.getTime()).toBe(
      new Date(2026, 0, 15, 17, 0).getTime(),
    );
  });

  it('returns null when not configured, never quiet, or not currently quiet', () => {
    expect(nextUnquietAt(new Date(2026, 0, 15, 2, 0), null)).toBeNull();
    expect(nextUnquietAt(new Date(2026, 0, 15, 7, 0), { startHour: 7, endHour: 7 })).toBeNull();
    expect(nextUnquietAt(new Date(2026, 0, 15, 12, 0), overnight)).toBeNull();
    expect(nextUnquietAt(new Date(2026, 0, 15, 7, 0), overnight)).toBeNull();
  });
});

describe('evaluateSensors calendar timing', () => {
  it('passes a calendar event soon within the rule window with urgency 0.9', () => {
    const event = calendarEvent({ detail: 'Bring the prototype' });
    const { candidates, suppressed } = evaluateSensors({ events: [event], rules: [calendarRule], now });
    expect(suppressed).toEqual([]);
    expect(candidates).toEqual([
      {
        kind: 'sensor',
        title: 'Design review',
        detail: 'Bring the prototype',
        salience: 0.9,
        urgency: 0.9,
        confidence: 1,
        dedupeKey: 'sensor:calendar:designreview',
      },
    ]);
  });

  it('suppresses a calendar event beyond the rule window as too_far', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [calendarEvent({ atIso: inMs(2 * HOUR) })],
      rules: [calendarRule],
      now,
    });
    expect(candidates).toEqual([]);
    expect(suppressed).toEqual([{ title: 'Design review', kind: 'calendar', reason: 'too_far' }]);
  });

  it('suppresses past calendar events, including exactly now', () => {
    const past = evaluateSensors({
      events: [calendarEvent({ atIso: inMs(-MIN) })],
      rules: [calendarRule],
      now,
    });
    expect(past.candidates).toEqual([]);
    expect(past.suppressed.map((s) => s.reason)).toEqual(['past']);

    const atNow = evaluateSensors({ events: [calendarEvent({ atIso: inMs(0) })], rules: [calendarRule], now });
    expect(atNow.suppressed.map((s) => s.reason)).toEqual(['past']);
  });

  it('suppresses an event with no usable time when the rule sets withinMs', () => {
    const missing = evaluateSensors({
      events: [calendarEvent({ atIso: undefined })],
      rules: [calendarRule],
      now,
    });
    expect(missing.candidates).toEqual([]);
    expect(missing.suppressed.map((s) => s.reason)).toEqual(['no_time']);

    const invalid = evaluateSensors({
      events: [calendarEvent({ atIso: 'not-a-date' })],
      rules: [calendarRule],
      now,
    });
    expect(invalid.suppressed.map((s) => s.reason)).toEqual(['no_time']);
  });

  it('without withinMs: future within 24h is urgency 0.6, later or undated is 0.4', () => {
    const rule: SensorRule = { id: 'cal-any', kind: 'calendar', enabled: true, minImportance: 0.5 };
    const soon = evaluateSensors({ events: [calendarEvent({ atIso: inMs(12 * HOUR) })], rules: [rule], now });
    expect(soon.candidates.map((c) => c.urgency)).toEqual([0.6]);

    const far = evaluateSensors({ events: [calendarEvent({ atIso: inMs(48 * HOUR) })], rules: [rule], now });
    expect(far.candidates.map((c) => c.urgency)).toEqual([0.4]);

    const undated = evaluateSensors({ events: [calendarEvent({ atIso: undefined })], rules: [rule], now });
    expect(undated.candidates.map((c) => c.urgency)).toEqual([0.4]);
  });
});

describe('evaluateSensors rules, mutes, and thresholds', () => {
  it('skips empty titles', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [calendarEvent({ title: '   ' })],
      rules: [calendarRule],
      now,
    });
    expect(candidates).toEqual([]);
    expect(suppressed).toEqual([{ title: '   ', kind: 'calendar', reason: 'empty_title' }]);
  });

  it('suppresses muted kinds whether given as an array or a Set', () => {
    const mail: SensorEvent = { kind: 'mail', title: 'Invoice due', importance: 0.9 };
    const rules: SensorRule[] = [
      calendarRule,
      { id: 'mail-rule', kind: 'mail', enabled: true, minImportance: 0.5 },
    ];
    const byArray = evaluateSensors({ events: [calendarEvent(), mail], rules, now, mutedKinds: ['mail'] });
    expect(byArray.candidates.map((c) => c.title)).toEqual(['Design review']);
    expect(byArray.suppressed).toEqual([{ title: 'Invoice due', kind: 'mail', reason: 'muted' }]);

    const bySet = evaluateSensors({ events: [mail], rules, now, mutedKinds: new Set(['mail'] as const) });
    expect(bySet.suppressed.map((s) => s.reason)).toEqual(['muted']);
  });

  it('reports no_rule when no enabled rule matches the kind', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [{ kind: 'git', title: 'CI failed', importance: 0.9 }],
      rules: [calendarRule],
      now,
    });
    expect(candidates).toEqual([]);
    expect(suppressed).toEqual([{ title: 'CI failed', kind: 'git', reason: 'no_rule' }]);

    const disabledOnly = evaluateSensors({
      events: [calendarEvent()],
      rules: [{ ...calendarRule, enabled: false }],
      now,
    });
    expect(disabledOnly.suppressed.map((s) => s.reason)).toEqual(['no_rule']);
  });

  it('suppresses events below the matching rule threshold', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [calendarEvent({ importance: 0.4 })],
      rules: [calendarRule],
      now,
    });
    expect(candidates).toEqual([]);
    expect(suppressed.map((s) => s.reason)).toEqual(['below_threshold']);
  });

  it('uses the most permissive enabled rule: lowest minImportance wins, disabled rules ignored', () => {
    const permissive: SensorRule = { id: 'cal-loose', kind: 'calendar', enabled: true, minImportance: 0.3 };
    const disabledLooser: SensorRule = { id: 'cal-off', kind: 'calendar', enabled: false, minImportance: 0.1 };
    const { candidates, suppressed } = evaluateSensors({
      events: [calendarEvent({ importance: 0.6, atIso: undefined })],
      rules: [calendarRule, disabledLooser, permissive],
      now,
    });
    // Enabled permissive rule (0.3) admits 0.6; it has no withinMs, so the
    // undated event passes with urgency 0.4 instead of calendarRule's no_time.
    expect(suppressed).toEqual([]);
    expect(candidates.map((c) => c.salience)).toEqual([0.6]);
    expect(candidates.map((c) => c.urgency)).toEqual([0.4]);
  });

  it('clamps importance into 0..1 salience', () => {
    const rule: SensorRule = { id: 'mail-any', kind: 'mail', enabled: true, minImportance: 0 };
    const over = evaluateSensors({
      events: [{ kind: 'mail', title: 'Over', importance: 1.7 }],
      rules: [rule],
      now,
    });
    expect(over.candidates.map((c) => c.salience)).toEqual([1]);

    const under = evaluateSensors({
      events: [{ kind: 'mail', title: 'Under', importance: -0.5 }],
      rules: [rule],
      now,
    });
    expect(under.candidates.map((c) => c.salience)).toEqual([0]);
  });
});

describe('evaluateSensors quiet hours', () => {
  const quietHours = { startHour: 23, endHour: 7 };
  const nightNow = new Date(2026, 0, 15, 2, 0);
  const mailRule: SensorRule = { id: 'mail-rule', kind: 'mail', enabled: true, minImportance: 0.5 };
  const mailEvent = (importance: number): SensorEvent => ({ kind: 'mail', title: 'VIP mail', importance });

  it('suppresses importance below 0.8 during quiet hours', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [mailEvent(0.79)],
      rules: [mailRule],
      now: nightNow,
      quietHours,
    });
    expect(candidates).toEqual([]);
    expect(suppressed).toEqual([{ title: 'VIP mail', kind: 'mail', reason: 'quiet_hours' }]);
  });

  it('lets importance at or above 0.8 pass during quiet hours', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [mailEvent(0.8), mailEvent(0.95)],
      rules: [mailRule],
      now: nightNow,
      quietHours,
    });
    expect(suppressed).toEqual([]);
    expect(candidates).toHaveLength(2);
  });

  it('does not suppress during quiet hours outside the window', () => {
    const { candidates, suppressed } = evaluateSensors({
      events: [mailEvent(0.6)],
      rules: [mailRule],
      now,
      quietHours,
    });
    expect(suppressed).toEqual([]);
    expect(candidates).toHaveLength(1);
  });
});

describe('evaluateSensors dedupe keys and ordering', () => {
  it('is stable across case and punctuation differences in the title', () => {
    const rule: SensorRule = { id: 'cal-any', kind: 'calendar', enabled: true, minImportance: 0.5 };
    const a = evaluateSensors({ events: [calendarEvent({ title: 'Team Sync @ 10!', atIso: undefined })], rules: [rule], now });
    const b = evaluateSensors({ events: [calendarEvent({ title: 'team sync 10', atIso: undefined })], rules: [rule], now });
    expect(a.candidates[0].dedupeKey).toBe('sensor:calendar:teamsync10');
    expect(b.candidates[0].dedupeKey).toBe(a.candidates[0].dedupeKey);
  });

  it('keeps input order across mixed candidates and suppressions', () => {
    const rule: SensorRule = { id: 'mail-any', kind: 'mail', enabled: true, minImportance: 0.5 };
    const { candidates, suppressed } = evaluateSensors({
      events: [
        { kind: 'mail', title: 'First', importance: 0.9 },
        { kind: 'mail', title: 'Quiet one', importance: 0.2 },
        { kind: 'battery', title: 'Low battery', importance: 0.9 },
        { kind: 'mail', title: 'Second', importance: 0.7 },
      ],
      rules: [rule],
      now,
    });
    expect(candidates.map((c) => c.title)).toEqual(['First', 'Second']);
    expect(suppressed.map((s) => s.reason)).toEqual(['below_threshold', 'no_rule']);
  });
});