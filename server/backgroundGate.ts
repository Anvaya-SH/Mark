/**
 * Bounded idle gate for background model calls.
 *
 * Per-turn follow-ups (chat title, Home panel analysis, model memory
 * extraction) all call the configured provider — the same provider and
 * model a foreground chat turn uses. Launching them the instant a reply
 * lands lets up to three background calls contend with the user's next
 * turn on quota-limited providers (notably free tiers). This gate keeps
 * that work, but starts it politely:
 *
 * - FIFO queue, one background call at a time (no parallel burst on the
 *   same provider). Queued work is never dropped while the process lives;
 *   it is in-memory only, exactly like the previous fire-and-forget
 *   promises, so a process exit abandons the queue either way.
 * - A queued call may start only when no foreground turn is active AND
 *   the foreground has been idle for `idleMs` (default 2000ms) — a quick
 *   follow-up message therefore pre-empts still-queued background work.
 * - Bounded delay: if a task has waited `maxWaitMs` (default 30000ms) it
 *   starts even while the foreground is busy, so continuous rapid turns
 *   cannot starve background work forever. Delay per task is thus at most
 *   maxWaitMs plus the runtime of tasks queued ahead of it.
 * - Foreground turns never wait on this gate: agent.ts wraps each turn in
 *   `runForeground`, which only reports activity. A background call
 *   already running when a foreground turn starts is not aborted — there
 *   is no abort plumbing through the provider clients — it simply
 *   finishes while no new one starts.
 * - No speculative work: the gate creates no tasks; it only delays tasks
 *   the existing follow-up paths already requested. It delays only the
 *   model call itself — callers' local pre-checks and heuristic/local
 *   saves run immediately as before.
 * - No polling: every progress edge (enqueue, foreground start/end, task
 *   settlement) calls pump() directly. When the head task is not yet
 *   eligible, pump arms a single timeout for the earliest deadline — the
 *   remaining idle window (foreground inactive only) or the remaining
 *   max-wait — whichever comes first. Foreground edges re-arm it.
 *
 * Durations for the shared `backgroundGate` singleton are resolved from
 * the environment at schedule time (MARK_BACKGROUND_IDLE_MS,
 * MARK_BACKGROUND_MAX_WAIT_MS), falling back to the defaults below.
 * `createBackgroundGate` with explicit options is used by tests.
 */

export interface BackgroundGateDurations {
  idleMs: number;
  maxWaitMs: number;
}

export const DEFAULT_BACKGROUND_IDLE_MS = 2000;
export const DEFAULT_BACKGROUND_MAX_WAIT_MS = 30000;

function parseDurationMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveBackgroundDurationsFromEnv(
  env: Record<string, string | undefined> = process.env,
): BackgroundGateDurations {
  return {
    idleMs: parseDurationMs(env.MARK_BACKGROUND_IDLE_MS, DEFAULT_BACKGROUND_IDLE_MS),
    maxWaitMs: parseDurationMs(env.MARK_BACKGROUND_MAX_WAIT_MS, DEFAULT_BACKGROUND_MAX_WAIT_MS),
  };
}

interface QueuedTask {
  enqueuedAt: number;
  /**
   * Run the task, settle its caller-visible promise with the outcome, then
   * report settlement via onSettled exactly once. Never rejects itself, so
   * the gate can fire-and-forget it without unhandled rejections.
   */
  start: (onSettled: () => void) => Promise<void>;
}

export interface BackgroundGateOptions {
  idleMs?: number;
  maxWaitMs?: number;
  /** Resolve durations dynamically (singleton env support); takes precedence over idleMs/maxWaitMs. */
  durations?: () => BackgroundGateDurations;
}

export class BackgroundGate {
  private queue: QueuedTask[] = [];
  private running = false;
  private foregroundCount = 0;
  private lastForegroundEndedAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly fixed: BackgroundGateDurations | undefined;
  private readonly dynamic: (() => BackgroundGateDurations) | undefined;

  constructor(opts: BackgroundGateOptions = {}) {
    this.dynamic = opts.durations;
    this.fixed = this.dynamic
      ? undefined
      : {
          idleMs: opts.idleMs ?? DEFAULT_BACKGROUND_IDLE_MS,
          maxWaitMs: opts.maxWaitMs ?? DEFAULT_BACKGROUND_MAX_WAIT_MS,
        };
  }

  private durations(): BackgroundGateDurations {
    return this.fixed ?? this.dynamic?.() ?? resolveBackgroundDurationsFromEnv();
  }

  /** Queue a background model call. Resolves/rejects with the call's own outcome. */
  schedule<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        enqueuedAt: Date.now(),
        start: async (onSettled) => {
          try {
            resolve(await run());
          } catch (err) {
            reject(err);
          } finally {
            onSettled();
          }
        },
      });
      this.pump();
    });
  }

  /**
   * Run a foreground turn, reporting its activity to the gate. This is the
   * only foreground API: turns never wait on queued background work, they
   * only defer its start (see module doc).
   */
  async runForeground<T>(fn: () => Promise<T>): Promise<T> {
    this.foregroundCount += 1;
    this.pump();
    try {
      return await fn();
    } finally {
      this.foregroundCount = Math.max(0, this.foregroundCount - 1);
      this.lastForegroundEndedAt = Date.now();
      this.pump();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private armTimer(delayMs: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, Math.max(1, delayMs));
    // A pending background delay must not keep the process alive on shutdown.
    const handle = this.timer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  }

  private pump(): void {
    if (this.running || this.queue.length === 0) return;
    const head = this.queue[0];
    const { idleMs, maxWaitMs } = this.durations();
    const now = Date.now();
    const waited = now - head.enqueuedAt;
    const maxWaitDue = waited >= maxWaitMs;
    const idleDue = this.foregroundCount === 0 && now - this.lastForegroundEndedAt >= idleMs;

    if (!maxWaitDue && !idleDue) {
      // Single timeout at the earliest deadline: remaining max-wait, and
      // (only while foreground is inactive) the remaining idle window.
      let delay = maxWaitMs - waited;
      if (this.foregroundCount === 0) {
        delay = Math.min(delay, idleMs - (now - this.lastForegroundEndedAt));
      }
      this.armTimer(delay);
      return;
    }

    this.clearTimer();
    this.queue.shift();
    this.running = true;
    void head.start(() => {
      this.running = false;
      this.pump();
    });
  }
}

export function createBackgroundGate(opts: BackgroundGateOptions = {}): BackgroundGate {
  return new BackgroundGate(opts);
}

/** Shared gate for per-turn follow-up analysis (see agent.ts). */
export const backgroundGate = new BackgroundGate({
  durations: () => resolveBackgroundDurationsFromEnv(),
});