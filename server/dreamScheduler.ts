// Dream scheduler trigger (audit section 2 Trigger) — pure local-time decision core.
// No model, network, or db access: callers inject now and watermarks.

export type DreamTrigger = 'nightly' | 'idle' | 'catchup';

export interface DreamScheduleSettings {
  enabled: boolean;
  nightlyTime: string;
  minNewMessages: number;
  idleMs: number;
  catchUpAfterMs: number;
}

export const DEFAULT_DREAM_SETTINGS: DreamScheduleSettings = {
  enabled: true,
  nightlyTime: '03:00',
  minNewMessages: 5,
  idleMs: 7200000,
  catchUpAfterMs: 86400000,
};

/** Strict HH:MM (two-digit hour 00-23, colon, two-digit minute 00-59) or null. */
export function parseNightlyTime(v: string): { hour: number; minute: number } | null {
  if (typeof v !== 'string') return null;
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function atLocalDayOffset(now: Date, hour: number, minute: number, dayOffset: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, minute, 0, 0);
}

/** Today at nightlyTime (local), regardless of whether it has passed. Null on invalid time/now. */
export function todaysNightlyAt(now: Date, nightlyTime: string): Date | null {
  const parsed = parseNightlyTime(nightlyTime);
  if (!parsed || !Number.isFinite(now.getTime())) return null;
  return atLocalDayOffset(now, parsed.hour, parsed.minute, 0);
}

/** Next nightlyTime strictly after now (local): today if future, else tomorrow. */
export function nextNightlyAt(now: Date, nightlyTime: string): Date | null {
  const parsed = parseNightlyTime(nightlyTime);
  if (!parsed || !Number.isFinite(now.getTime())) return null;
  const today = atLocalDayOffset(now, parsed.hour, parsed.minute, 0);
  return today.getTime() > now.getTime()
    ? today
    : atLocalDayOffset(now, parsed.hour, parsed.minute, 1);
}

export interface DreamDueInput {
  now: Date;
  lastRunAtIso?: string | null;
  newMessagesSinceLastRun?: number;
  foregroundIdleMs?: number;
  settings?: Partial<DreamScheduleSettings>;
  force?: boolean;
}

export interface DreamDueDecision {
  due: boolean;
  trigger: DreamTrigger | null;
  shortened: boolean;
  reason: string;
}

function notDue(reason: string): DreamDueDecision {
  return { due: false, trigger: null, shortened: false, reason };
}

function parseLastRun(v: string | null | undefined): Date | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t) : null;
}

/**
 * Decide whether Dream is due. Precedence: force > disabled > min-messages
 * gate (all non-force) > catchup (never ran / invalid watermark / gap) >
 * nightly > idle. Catch-up runs are shortened; nightly/idle runs are not.
 */
export function decideDreamDue(input: DreamDueInput): DreamDueDecision {
  if (input.force) {
    return { due: true, trigger: 'idle', shortened: false, reason: 'forced' };
  }

  const settings: DreamScheduleSettings = { ...DEFAULT_DREAM_SETTINGS };
  if (input.settings) {
    for (const key of Object.keys(settings) as Array<keyof DreamScheduleSettings>) {
      const value = input.settings[key];
      if (value !== undefined) (settings as unknown as Record<string, unknown>)[key] = value;
    }
  }

  if (!settings.enabled) return notDue('disabled');

  const newMessages = Number.isFinite(input.newMessagesSinceLastRun)
    ? (input.newMessagesSinceLastRun as number)
    : 0;
  if (newMessages < settings.minNewMessages) return notDue('not_enough_new_messages');

  const nowMs = input.now.getTime();
  // Invalid/absent watermark is treated as never ran (same catch-up path).
  const lastRun = parseLastRun(input.lastRunAtIso);
  if (!lastRun) {
    return { due: true, trigger: 'catchup', shortened: true, reason: 'never_ran' };
  }
  const lastRunMs = lastRun.getTime();

  if (nowMs - lastRunMs > settings.catchUpAfterMs) {
    return { due: true, trigger: 'catchup', shortened: true, reason: 'catchup_after_gap' };
  }

  const todays = todaysNightlyAt(input.now, settings.nightlyTime);
  if (todays && nowMs >= todays.getTime() && lastRunMs < todays.getTime()) {
    return { due: true, trigger: 'nightly', shortened: false, reason: 'nightly_due' };
  }

  const foregroundIdleMs = Number.isFinite(input.foregroundIdleMs) ? (input.foregroundIdleMs as number) : 0;
  if (foregroundIdleMs >= settings.idleMs && nowMs - lastRunMs >= settings.idleMs) {
    return { due: true, trigger: 'idle', shortened: false, reason: 'idle_due' };
  }

  return notDue('not_due');
}
