/**
 * Sensors (A07, audit §4.1) — pure, injectable evaluation of typed trigger
 * events (calendar, mail, files, battery, git) into candidate evidence.
 *
 * This module does no I/O and never talks to connectors, the filesystem, or
 * a model: callers collect SensorEvents, declare SensorRules, and pass an
 * explicit `now`. Events that do not qualify are reported as suppressed with
 * a machine-readable reason instead of being dropped silently, so the
 * unified inbox / scheduler integration can log or learn from them.
 */

export type SensorKind = 'calendar' | 'mail' | 'file' | 'battery' | 'git';

export interface SensorEvent {
  kind: SensorKind;
  title: string;
  detail?: string;
  atIso?: string;
  importance: number;
}

export interface SensorRule {
  id: string;
  kind: SensorKind;
  enabled: boolean;
  withinMs?: number;
  minImportance: number;
  label?: string;
}

export interface QuietHours {
  /** Local hour at which quiet hours start (inclusive), 0-23. */
  startHour: number;
  /** Local hour at which quiet hours end (exclusive), 0-23. */
  endHour: number;
}

export interface SensorCandidate {
  kind: 'sensor';
  title: string;
  detail?: string;
  salience: number;
  urgency: number;
  confidence: number;
  dedupeKey: string;
}

export type SensorSuppressionReason =
  | 'empty_title'
  | 'muted'
  | 'no_rule'
  | 'below_threshold'
  | 'no_time'
  | 'past'
  | 'too_far'
  | 'quiet_hours';

export interface SuppressedSensor {
  title: string;
  kind: SensorKind;
  reason: SensorSuppressionReason;
}

export interface EvaluateSensorsInput {
  events: SensorEvent[];
  rules: SensorRule[];
  now: Date;
  quietHours?: QuietHours | null;
  mutedKinds?: Iterable<SensorKind>;
}

export interface EvaluateSensorsResult {
  candidates: SensorCandidate[];
  suppressed: SuppressedSensor[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const QUIET_IMPORTANCE_FLOOR = 0.8;

function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function normalizeHour(hour: number): number {
  if (!Number.isFinite(hour)) return 0;
  return ((Math.trunc(hour) % 24) + 24) % 24;
}

function toTimeMs(now: Date): number {
  return now instanceof Date ? now.getTime() : new Date(now as unknown as string).getTime();
}

/**
 * Whether `now` falls in quiet hours, using local hours.
 * Overnight windows wrap (start > end, e.g. 23-7 covers 23:00-06:59).
 * The start hour is inclusive and the end hour exclusive. A window with
 * start == end is never quiet.
 */
export function isQuietHours(now: Date, quiet: QuietHours): boolean {
  if (!quiet) return false;
  const start = normalizeHour(quiet.startHour);
  const end = normalizeHour(quiet.endHour);
  if (start === end) return false;
  const hour = now.getHours();
  if (!Number.isFinite(hour)) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * The next local moment quiet hours end, or null when quiet hours are not
 * configured, never apply (start == end), or `now` is not currently quiet.
 */
export function nextUnquietAt(now: Date, quiet: QuietHours | null): Date | null {
  if (!quiet) return null;
  const end = normalizeHour(quiet.endHour);
  if (normalizeHour(quiet.startHour) === end) return null;
  if (!isQuietHours(now, quiet)) return null;
  const nowMs = toTimeMs(now);
  const next = new Date(nowMs);
  next.setHours(end, 0, 0, 0);
  if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1);
  return next;
}

function normalizedTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Evaluate sensor events against rules, mutes, and quiet hours.
 *
 * Per event, in order: empty title, muted kind, no enabled matching rule,
 * below the most permissive (lowest minImportance) enabled rule's threshold,
 * time-window checks when that rule sets withinMs (missing/invalid time,
 * past, or too far ahead), then quiet hours (importance < 0.8 suppressed,
 * >= 0.8 passes). Survivors become SensorCandidates with salience clamped
 * to 0..1, confidence 1, and urgency 0.9 inside a rule window, 0.6 for a
 * future timestamp within 24h when the rule has no window, otherwise 0.4.
 * Output order follows input order.
 */
export function evaluateSensors(input: EvaluateSensorsInput): EvaluateSensorsResult {
  const candidates: SensorCandidate[] = [];
  const suppressed: SuppressedSensor[] = [];
  const nowMs = toTimeMs(input.now);
  const muted = new Set<SensorKind>(input.mutedKinds ?? []);
  const quiet = input.quietHours ?? null;
  const quietNow = quiet ? isQuietHours(new Date(nowMs), quiet) : false;

  for (const event of input.events ?? []) {
    const rawTitle = typeof event.title === 'string' ? event.title : '';
    const title = rawTitle.trim();
    if (!title) {
      suppressed.push({ title: rawTitle, kind: event.kind, reason: 'empty_title' });
      continue;
    }
    if (muted.has(event.kind)) {
      suppressed.push({ title: rawTitle, kind: event.kind, reason: 'muted' });
      continue;
    }

    let rule: SensorRule | undefined;
    for (const candidate of input.rules ?? []) {
      if (!candidate.enabled || candidate.kind !== event.kind) continue;
      if (!rule || candidate.minImportance < rule.minImportance) rule = candidate;
    }
    if (!rule) {
      suppressed.push({ title: rawTitle, kind: event.kind, reason: 'no_rule' });
      continue;
    }

    const salience = clamp01(event.importance);
    if (salience < rule.minImportance) {
      suppressed.push({ title: rawTitle, kind: event.kind, reason: 'below_threshold' });
      continue;
    }

    const atMs = event.atIso != null ? Date.parse(event.atIso) : Number.NaN;
    const hasTime = Number.isFinite(atMs);
    if (rule.withinMs != null) {
      if (!hasTime) {
        suppressed.push({ title: rawTitle, kind: event.kind, reason: 'no_time' });
        continue;
      }
      if (atMs <= nowMs) {
        suppressed.push({ title: rawTitle, kind: event.kind, reason: 'past' });
        continue;
      }
      if (atMs > nowMs + rule.withinMs) {
        suppressed.push({ title: rawTitle, kind: event.kind, reason: 'too_far' });
        continue;
      }
    }

    if (quietNow && salience < QUIET_IMPORTANCE_FLOOR) {
      suppressed.push({ title: rawTitle, kind: event.kind, reason: 'quiet_hours' });
      continue;
    }

    const urgency =
      hasTime && rule.withinMs != null
        ? 0.9
        : hasTime && atMs >= nowMs && atMs - nowMs <= DAY_MS
          ? 0.6
          : 0.4;

    const candidate: SensorCandidate = {
      kind: 'sensor',
      title,
      salience,
      urgency,
      confidence: 1,
      dedupeKey: `sensor:${event.kind}:${normalizedTitle(title)}`,
    };
    if (typeof event.detail === 'string') candidate.detail = event.detail;
    candidates.push(candidate);
  }

  return { candidates, suppressed };
}