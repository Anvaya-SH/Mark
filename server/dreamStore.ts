import type { Express } from 'express';

/**
 * Dream run history (A02) — auditable record of each Dream pass.
 *
 * Dream v2 (docs/mark-autonomy-audit.md section 2) must be replayable:
 * every run appends one sanitized DreamRunRecord retaining the newest 30.
 * Follows the pacedFollowUps store-port pattern: an in-memory store for
 * tests/defaults and a KV-backed store over any {get,set} port, with
 * structuredClone deep copies so callers can never mutate stored state
 * by aliasing. Pure/injectable: no model, network, or real-db access here;
 * the KV port and clock-bearing inputs are supplied by the caller.
 */

export type DreamRunTrigger = 'nightly' | 'idle' | 'manual' | 'catchup';

export interface DreamPlanSummary {
  memories: number;
  panels: number;
  followups: number;
  briefing: number;
  skills: number;
}

export interface DreamRunRecord {
  id: string;
  ranAt: string;
  trigger: DreamRunTrigger;
  stats: Record<string, number>;
  planSummary: DreamPlanSummary;
  applied: DreamPlanSummary;
  rejectedCount: number;
  durationMs?: number;
  error?: string;
}

export type DreamRunInput = Omit<DreamRunRecord, 'id'> & { id?: string };

export interface DreamRunStore {
  append(rec: DreamRunInput): DreamRunRecord;
  list(limit?: number): DreamRunRecord[];
  latest(): DreamRunRecord | null;
}

export interface DreamRunKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface RegisterDreamRunsDeps {
  store?: DreamRunStore;
}

export const MAX_DREAM_RUNS = 30;
export const DREAM_RUNS_KV_KEY = 'dreamRuns';

const MAX_SUMMARY_COUNT = 1000;
const MAX_ERROR_CHARS = 500;
const MAX_ID_CHARS = 200;
const TRIGGERS = new Set<string>(['nightly', 'idle', 'manual', 'catchup']);

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function toFiniteNumber(value: unknown): number {
  try {
    const n = typeof value === 'number' ? value : Number(value as never);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

/** Counts are floored and clamped to 0..1000; non-finite input becomes 0. */
function clampCount(value: unknown): number {
  return Math.min(MAX_SUMMARY_COUNT, Math.max(0, Math.floor(toFiniteNumber(value))));
}

function sanitizeSummary(raw: unknown): DreamPlanSummary {
  const src =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    memories: clampCount(src.memories),
    panels: clampCount(src.panels),
    followups: clampCount(src.followups),
    briefing: clampCount(src.briefing),
    skills: clampCount(src.skills),
  };
}

function sanitizeStats(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    // Dropping prototype-polluting keys keeps the record a plain safe object.
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
    out[key] = toFiniteNumber(value);
  }
  return out;
}

function sanitizeTrigger(raw: unknown): DreamRunTrigger {
  return typeof raw === 'string' && TRIGGERS.has(raw) ? (raw as DreamRunTrigger) : 'manual';
}

function sanitizeRanAt(raw: unknown): string {
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw).toISOString();
  return new Date().toISOString();
}

function sanitizeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const id = raw.trim().slice(0, MAX_ID_CHARS);
  return id ? id : undefined;
}

function sanitizeDurationMs(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    const n = typeof raw === 'number' ? raw : Number(raw as never);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeError(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const text = (typeof raw === 'string' ? raw : String(raw)).slice(0, MAX_ERROR_CHARS);
  return text ? text : undefined;
}

/**
 * Build a clean record from untrusted input: unknown keys are dropped at
 * every level, stats values are coerced to finite numbers, summary and
 * rejected counts are clamped to 0..1000, and error is truncated to 500
 * chars. A missing/blank id gets a fresh `dreamrun-...` id.
 */
function sanitizeRecord(raw: unknown): DreamRunRecord {
  const src =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : ({} as Record<string, unknown>);
  const record: DreamRunRecord = {
    id: sanitizeId(src.id) ?? uid('dreamrun'),
    ranAt: sanitizeRanAt(src.ranAt),
    trigger: sanitizeTrigger(src.trigger),
    stats: sanitizeStats(src.stats),
    planSummary: sanitizeSummary(src.planSummary),
    applied: sanitizeSummary(src.applied),
    rejectedCount: clampCount(src.rejectedCount),
  };
  const durationMs = sanitizeDurationMs(src.durationMs);
  if (durationMs !== undefined) record.durationMs = durationMs;
  const error = sanitizeError(src.error);
  if (error !== undefined) record.error = error;
  return structuredClone(record);
}

function sanitizeList(raw: unknown): DreamRunRecord[] {
  if (!Array.isArray(raw)) return [];
  // Sanitizing preserves existing ids, so load/save round-trips are stable.
  return raw.map((entry) => sanitizeRecord(entry)).slice(-MAX_DREAM_RUNS);
}

function normalizeListLimit(limit?: number): number | undefined {
  if (limit === undefined || limit === null) return undefined;
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n)) return undefined;
  return Math.min(MAX_DREAM_RUNS, Math.max(0, n));
}

/** Shared core: stored oldest-first (append order), presented newest-first. */
function createStore(
  load: () => DreamRunRecord[],
  save: (runs: DreamRunRecord[]) => void,
): DreamRunStore {
  return {
    append: (rec) => {
      const clean = sanitizeRecord(rec);
      const runs = load();
      runs.push(clean);
      const trimmed = runs.slice(-MAX_DREAM_RUNS);
      save(structuredClone(trimmed));
      return structuredClone(clean);
    },
    list: (limit) => {
      const newestFirst = [...load()].reverse();
      const n = normalizeListLimit(limit);
      return structuredClone(n === undefined ? newestFirst : newestFirst.slice(0, n));
    },
    latest: () => {
      const runs = load();
      return runs.length ? structuredClone(runs[runs.length - 1]) : null;
    },
  };
}

/** In-memory DreamRunStore (default). Initial records are sanitized and deep-copied. */
export function createInMemoryDreamRunStore(initial: DreamRunRecord[] = []): DreamRunStore {
  let runs = sanitizeList(initial);
  return createStore(
    () => structuredClone(runs),
    (next) => {
      runs = structuredClone(next);
    },
  );
}

/**
 * KV-backed DreamRunStore over any {get,set} port (e.g. db.ts kv_store).
 * Retains only the newest MAX_DREAM_RUNS records.
 */
export function createKvDreamRunStore(kv: DreamRunKv, key: string = DREAM_RUNS_KV_KEY): DreamRunStore {
  return createStore(
    () => sanitizeList(kv.get(key)),
    (runs) => kv.set(key, structuredClone(runs)),
  );
}

/**
 * HTTP surface: run history for the Settings "Last Dream" report.
 * GET /api/memory/dream/runs?limit= clamps limit to 1..30 (default 10)
 * and returns { runs } newest-first; GET /api/memory/dream/last returns
 * { run } (null when no dream has run yet). Returns the store in use.
 */
export function registerDreamRuns(app: Express, deps: RegisterDreamRunsDeps = {}): DreamRunStore {
  const store = deps.store ?? createInMemoryDreamRunStore();

  app.get('/api/memory/dream/runs', (req, res) => {
    const rawLimit = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    let limit = 10;
    if (rawLimit !== undefined) {
      const n = Math.floor(Number(rawLimit));
      if (Number.isFinite(n)) limit = Math.min(MAX_DREAM_RUNS, Math.max(1, n));
    }
    res.json({ runs: store.list(limit) });
  });

  app.get('/api/memory/dream/last', (_req, res) => {
    res.json({ run: store.latest() });
  });

  return store;
}
