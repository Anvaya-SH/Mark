import { resolveSchedule } from './schedule.ts';

/**
 * Schedule staleness policy (audit §4.8).
 *
 * Pure/injectable: no I/O, no model, no db. The integrator calls
 * stalenessDecision before runScheduledTaskWithSilence; on 'skip_stale' it
 * advances nextRunAt via nextRunFor and records describeSkip(kind) as the
 * run summary instead of executing a stale catch-up. A missed slot therefore
 * runs at most once, soon after its time — never hours/days late.
 */

export type ScheduleTaskKind = 'briefing' | 'watch' | 'check' | 'task' | 'custom';

export const DEFAULT_STALE_TTL_MS: Record<ScheduleTaskKind, number> = {
  briefing: 2 * 60 * 60 * 1000,
  watch: 24 * 60 * 60 * 1000,
  check: 6 * 60 * 60 * 1000,
  task: 7 * 24 * 60 * 60 * 1000,
  custom: 24 * 60 * 60 * 1000,
};

export interface StalenessDecisionInput {
  kind: ScheduleTaskKind | string;
  scheduledForIso: string;
  now?: Date;
  ttlMs?: number;
}

export interface StalenessDecision {
  action: 'run' | 'skip_stale';
  ageMs: number;
  ttlMs: number;
  reason: string;
}

export interface NextRunForResult {
  nextRunAt: string;
  describe: string;
}

function kindKey(kind: ScheduleTaskKind | string): string {
  return typeof kind === 'string' && kind.trim() ? kind.trim().toLowerCase() : 'custom';
}

function resolveTtlMs(kind: string, ttlMs?: number): number {
  if (ttlMs != null && Number.isFinite(ttlMs) && ttlMs >= 0) return ttlMs;
  return DEFAULT_STALE_TTL_MS[kind as ScheduleTaskKind] ?? DEFAULT_STALE_TTL_MS.custom;
}

/**
 * Decide whether a due scheduled slot is too stale to run as a catch-up.
 * Unparseable or future scheduled times always run (never skip on bad data);
 * age exactly equal to the TTL still runs — only age > ttlMs skips.
 */
export function stalenessDecision(input: StalenessDecisionInput): StalenessDecision {
  const kind = kindKey(input.kind);
  const ttlMs = resolveTtlMs(kind, input.ttlMs);
  const scheduledMs = Date.parse(input.scheduledForIso);
  if (!Number.isFinite(scheduledMs)) {
    return { action: 'run', ageMs: 0, ttlMs, reason: 'scheduled_time_unparseable_ran' };
  }
  const nowMs = input.now?.getTime() ?? new Date().getTime();
  const effectiveNowMs = Number.isFinite(nowMs) ? nowMs : new Date().getTime();
  if (scheduledMs > effectiveNowMs) {
    return { action: 'run', ageMs: 0, ttlMs, reason: 'scheduled_in_future_ran' };
  }
  const ageMs = effectiveNowMs - scheduledMs;
  if (ageMs > ttlMs) {
    return { action: 'skip_stale', ageMs, ttlMs, reason: 'stale_' + kind };
  }
  return { action: 'run', ageMs, ttlMs, reason: 'within_stale_ttl_ran' };
}

/**
 * Next run after fromDate for a cron/interval string, wrapping
 * resolveSchedule. Returns null on any parse failure — including a resolved
 * nextRunAt that does not parse or is not strictly after fromDate — rather
 * than echoing unusable input back to the caller.
 */
export function nextRunFor(
  cronOrInterval: string,
  fromDate: Date,
  anchorIso?: string,
): NextRunForResult | null {
  const fromMs = fromDate?.getTime();
  if (!Number.isFinite(fromMs)) return null;
  try {
    const resolved = resolveSchedule(cronOrInterval, fromDate, anchorIso);
    if (!resolved) return null;
    const nextMs = Date.parse(resolved.nextRunAt);
    if (!Number.isFinite(nextMs) || nextMs <= fromMs) return null;
    return { nextRunAt: resolved.nextRunAt, describe: resolved.scheduleDescribe };
  } catch {
    return null;
  }
}

/** One-line explanation recorded when a stale slot is skipped. */
export function describeSkip(kind: ScheduleTaskKind | string): string {
  switch (kindKey(kind)) {
    case 'briefing':
      return 'Skipped a stale briefing catch-up; the next one runs on schedule.';
    case 'watch':
      return 'Skipped a stale watch catch-up; the next one runs on schedule.';
    case 'check':
      return 'Skipped a stale check catch-up; the next one runs on schedule.';
    case 'task':
      return 'Skipped a stale task catch-up; the next one runs on schedule.';
    default:
      return 'Skipped a stale scheduled catch-up; the next one runs on schedule.';
  }
}
