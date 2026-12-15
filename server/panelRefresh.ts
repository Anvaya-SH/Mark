// A06 — Living panels: per-panel refresh specs (audit section 4.3).
//
// Panels created from templates (homePanels.ts: Hacker News, hydration,
// checklist, ...) fetch once at build time and then freeze. This module is
// the bookkeeping such panels were missing: a refresh spec per panel
// (interval, next due time, last outcome) plus a tick runner that executes
// due refreshes through an injected refresh function.
//
// Scope / honesty:
// - Pure and injectable core only. No live model, network, or real-db access
//   in this module: the caller injects `now` and the `refresh(panelId)`
//   connector (orchestrator wires the actual HN/weather/price fetches and
//   the scheduler tick centrally) and injects persistence via the store
//   factories (in-memory or any {get,set} KV port, e.g. db.ts kv_store).
// - A failed refresh never invents success: failures increments, lastStatus
//   becomes 'error', lastError records the (truncated) reason, and the next
//   attempt is pushed back by an exponential backoff multiplier (capped 8x)
//   so a stale badge can be shown instead of hammering a broken connector.
// - No HTTP surface in this slice; central integration owns routes/tick.

export interface PanelRefreshSpec {
  panelId: string;
  title?: string;
  intervalMs: number;
  nextRefreshAt: string;
  lastRefreshAt?: string;
  lastStatus?: 'ok' | 'error';
  failures: number;
  lastError?: string;
}

export interface PanelRefreshStore {
  list(): PanelRefreshSpec[];
  upsert(spec: PanelRefreshSpec): PanelRefreshSpec;
  remove(panelId: string): boolean;
  recordResult(panelId: string, ok: boolean, now: Date, error?: string): PanelRefreshSpec | null;
}

export interface PanelRefreshKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export const PANEL_REFRESH_KV_KEY = 'panelRefreshSpecs';
export const DEFAULT_PANEL_REFRESH_LIMIT = 3;

function normalizeFailures(failures: unknown): number {
  return typeof failures === 'number' && Number.isFinite(failures)
    ? Math.max(0, Math.floor(failures))
    : 0;
}

function normalizeLimit(limit: number): number {
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_PANEL_REFRESH_LIMIT;
}

function normalizeSpec(spec: PanelRefreshSpec): PanelRefreshSpec {
  const cloned = structuredClone(spec);
  cloned.failures = normalizeFailures(cloned.failures);
  cloned.intervalMs = Number.isFinite(cloned.intervalMs) ? cloned.intervalMs : 0;
  return cloned;
}

function parseTimeMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * Exponential backoff multiplier for a consecutive-failure count:
 * 2^min(failures, 3), capped at 8. I.e. 0 failures -> 1, 1 -> 2, 2 -> 4,
 * 3 -> 8, and anything >= 3 stays at 8.
 */
export function backoffMultiplier(failures: number): number {
  const clamped = Math.min(normalizeFailures(failures), 3);
  return Math.min(2 ** clamped, 8);
}

/**
 * Next refresh time after an attempt at `from`.
 *
 * - ok=true: `from + intervalMs` (multiplier 1, regardless of failures).
 * - ok=false: `from + intervalMs * backoffMultiplier(spec.failures + 1)`.
 *   IMPORTANT: `spec.failures` here is the PRE-increment count (the value
 *   stored before this attempt is recorded). The +1 is the failure from
 *   this attempt, applied because recordResult increments failures on a
 *   failure. Examples with intervalMs=60_000:
 *     failures=0 (pre) -> multiplier backoff(1)=2 -> +120_000
 *     failures=1 (pre) -> multiplier backoff(2)=4 -> +240_000
 *     failures=2 (pre) -> multiplier backoff(3)=8 -> +480_000
 *     failures=3 (pre) -> multiplier backoff(4)=8 (capped) -> +480_000
 */
export function nextRefreshAtFor(
  spec: Pick<PanelRefreshSpec, 'intervalMs' | 'failures'>,
  from: Date,
  ok: boolean,
): string {
  const intervalMs =
    Number.isFinite(spec.intervalMs) && spec.intervalMs > 0 ? spec.intervalMs : 0;
  const multiplier = ok ? 1 : backoffMultiplier(normalizeFailures(spec.failures) + 1);
  return new Date(from.getTime() + intervalMs * multiplier).toISOString();
}

/** Due when nextRefreshAt <= now (boundary inclusive). An unparseable
 *  nextRefreshAt cannot prove "not due", so it counts as due; the refresh
 *  attempt then reschedules it with a parseable time. */
export function isDue(spec: Pick<PanelRefreshSpec, 'nextRefreshAt'>, now: Date): boolean {
  const dueMs = Date.parse(spec.nextRefreshAt);
  if (!Number.isFinite(dueMs)) return true;
  return dueMs <= now.getTime();
}

/** Due specs sorted by nextRefreshAt ascending (panelId tie-break for
 *  determinism), capped at `limit` (default 3). Returns deep copies and
 *  does not mutate the input array or its order. */
export function dueSpecs(
  specs: readonly PanelRefreshSpec[],
  now: Date,
  limit = DEFAULT_PANEL_REFRESH_LIMIT,
): PanelRefreshSpec[] {
  const capped = normalizeLimit(limit);
  if (capped <= 0) return [];
  return specs
    .filter((spec) => isDue(spec, now))
    .sort((a, b) => parseTimeMs(a.nextRefreshAt) - parseTimeMs(b.nextRefreshAt) || a.panelId.localeCompare(b.panelId))
    .slice(0, capped)
    .map((spec) => structuredClone(spec));
}

/**
 * Apply one refresh outcome to a (mutable, internally stored) spec.
 * The next time is always computed from the PRE-recording spec, so a
 * failure's backoff uses failures+1 (see nextRefreshAtFor). On success
 * failures resets to 0 and lastError is cleared; on failure failures
 * increments and lastError is the error truncated to 200 chars (or a
 * generic 'refresh failed' when no error string was supplied).
 */
function applyRecordResult(
  spec: PanelRefreshSpec,
  ok: boolean,
  now: Date,
  error?: string,
): PanelRefreshSpec {
  const nextRefreshAt = nextRefreshAtFor(spec, now, ok);
  spec.failures = ok ? 0 : normalizeFailures(spec.failures) + 1;
  spec.lastStatus = ok ? 'ok' : 'error';
  spec.lastRefreshAt = now.toISOString();
  spec.nextRefreshAt = nextRefreshAt;
  if (ok) {
    delete spec.lastError;
  } else {
    spec.lastError = String(error ?? 'refresh failed').slice(0, 200);
  }
  return spec;
}

function upsertInto(specs: PanelRefreshSpec[], spec: PanelRefreshSpec): PanelRefreshSpec {
  if (!spec || typeof spec.panelId !== 'string' || !spec.panelId.trim()) {
    throw new Error('panelId is required');
  }
  const stored = normalizeSpec(spec);
  const index = specs.findIndex((entry) => entry.panelId === stored.panelId);
  if (index >= 0) specs[index] = stored;
  else specs.push(stored);
  return structuredClone(stored);
}

function removeFrom(specs: PanelRefreshSpec[], panelId: string): boolean {
  const index = specs.findIndex((entry) => entry.panelId === panelId);
  if (index < 0) return false;
  specs.splice(index, 1);
  return true;
}

function recordResultIn(
  specs: PanelRefreshSpec[],
  panelId: string,
  ok: boolean,
  now: Date,
  error?: string,
): PanelRefreshSpec | null {
  const spec = specs.find((entry) => entry.panelId === panelId);
  if (!spec) return null;
  applyRecordResult(spec, ok, now, error);
  return structuredClone(spec);
}

/** In-memory PanelRefreshStore (default). Deep-copies on the way in and out
 *  so callers cannot mutate stored state by aliasing. */
export function createInMemoryPanelRefreshStore(
  initial: readonly PanelRefreshSpec[] = [],
): PanelRefreshStore {
  const specs: PanelRefreshSpec[] = initial.map((spec) => normalizeSpec(spec));
  return {
    list: () => structuredClone(specs),
    upsert: (spec) => upsertInto(specs, spec),
    remove: (panelId) => removeFrom(specs, panelId),
    recordResult: (panelId, ok, now, error) => recordResultIn(specs, panelId, ok, now, error),
  };
}

function loadSpecs(kv: PanelRefreshKv, key: string): PanelRefreshSpec[] {
  const raw = kv.get(key);
  if (!Array.isArray(raw)) return [];
  return (structuredClone(raw) as PanelRefreshSpec[]).map((spec) => normalizeSpec(spec));
}

function saveSpecs(kv: PanelRefreshKv, key: string, specs: PanelRefreshSpec[]): void {
  kv.set(key, structuredClone(specs));
}

/**
 * KV-backed PanelRefreshStore over any {get,set} port (e.g. db.ts kv_store).
 * The integrator wires this port from the exported db handle; persistence is
 * a plain PanelRefreshSpec[] under `key` (default 'panelRefreshSpecs').
 */
export function createKvPanelRefreshStore(
  kv: PanelRefreshKv,
  key: string = PANEL_REFRESH_KV_KEY,
): PanelRefreshStore {
  return {
    list: () => loadSpecs(kv, key),
    upsert: (spec) => {
      const specs = loadSpecs(kv, key);
      const stored = upsertInto(specs, spec);
      saveSpecs(kv, key, specs);
      return stored;
    },
    remove: (panelId) => {
      const specs = loadSpecs(kv, key);
      if (!removeFrom(specs, panelId)) return false;
      saveSpecs(kv, key, specs);
      return true;
    },
    recordResult: (panelId, ok, now, error) => {
      const specs = loadSpecs(kv, key);
      const recorded = recordResultIn(specs, panelId, ok, now, error);
      if (!recorded) return null;
      saveSpecs(kv, key, specs);
      return recorded;
    },
  };
}

export interface RunDuePanelRefreshesOptions {
  store: PanelRefreshStore;
  now?: Date;
  refresh: (panelId: string) => Promise<boolean>;
  limitPerTick?: number;
}

export interface PanelRefreshRun {
  panelId: string;
  ok: boolean;
}

export interface RunDuePanelRefreshesResult {
  ran: PanelRefreshRun[];
  deferredCount: number;
}

/**
 * Run due refreshes sequentially in due order (nextRefreshAt ascending),
 * at most `limitPerTick` (default 3) per tick. Due specs beyond the limit
 * are counted in deferredCount and left untouched for the next tick.
 * A refresh that returns false or throws both record ok=false (a throw
 * records its message as lastError); the tick itself never throws because
 * of a single panel. Non-due specs are neither run nor counted deferred.
 */
export async function runDuePanelRefreshes(
  opts: RunDuePanelRefreshesOptions,
): Promise<RunDuePanelRefreshesResult> {
  const now = opts.now ?? new Date();
  const limit = normalizeLimit(opts.limitPerTick ?? DEFAULT_PANEL_REFRESH_LIMIT);
  const allDue = dueSpecs(opts.store.list(), now, Number.MAX_SAFE_INTEGER);
  const toRun = allDue.slice(0, limit);
  const ran: PanelRefreshRun[] = [];

  for (const spec of toRun) {
    let ok = false;
    let error: string | undefined;
    try {
      ok = Boolean(await opts.refresh(spec.panelId));
    } catch (err) {
      ok = false;
      error = err instanceof Error ? err.message : String(err);
    }
    opts.store.recordResult(spec.panelId, ok, now, error);
    ran.push({ panelId: spec.panelId, ok });
  }

  return { ran, deferredCount: allDue.length - toRun.length };
}