import { randomUUID } from 'node:crypto';
import { db, getMessageById, getProject, saveMessage } from './db.ts';
import { hasActiveAgentTurn, runAgentTurn, setActiveTaskProbe, UnsupportedTaskProviderError } from './agent.ts';
import * as markCoreClient from './markCoreClient.ts';
import { sseBroker } from './sse.ts';
import { notificationStore } from './autonomyKv.ts';
import {
  abortCuaSessionForRun,
  beginCuaSession,
  cuaGateState,
  parseCuaTask,
  revokeCuaSessionForRun,
  type CuaSessionHandle,
} from './cuaSession.ts';
import type { ChatMessage, TaskRun, TaskRunStatus, ToolRunStep } from '../shared/types.ts';
import { executeLearnedWorkflow, getWorkflow, type ExecuteLearnedWorkflowResult } from './workflows.ts';
export type { TaskRun, TaskRunStatus } from '../shared/types.ts';

/**
 * Durable chat task runs.
 *
 * A task run is claimed in SQLite *before* its user message is persisted, so
 * a conversation can never accumulate a second user message (or a second
 * generation) while a run is active. The partial unique index below is the
 * race-safe claim: exactly one running/stopping row per conversation.
 *
 * Progress checkpoints store only bounded, sanitized tool metadata/status
 * (id, tool, label, status, durationMs). Raw tool arguments, outputs,
 * credentials and screenshots are never copied into the checkpoint.
 */

export const TASK_RUN_TERMINAL_STATUSES: TaskRunStatus[] = ['completed', 'failed', 'interrupted', 'cancelled'];
export const TASK_RUN_ACTIVE_STATUSES: TaskRunStatus[] = ['running', 'stopping'];
/** Runs that may be resumed by an explicit user action (never automatically). */
export const TASK_RUN_RESUMABLE_STATUSES: TaskRunStatus[] = ['interrupted', 'failed', 'cancelled'];

export class TaskRunConflictError extends Error {
  readonly code: 'task_run_active' | 'conversation_turn_active';
  activeRun?: TaskRun;
  constructor(message: string, activeRun?: TaskRun) {
    super(message);
    this.name = 'TaskRunConflictError';
    this.activeRun = activeRun;
    this.code = activeRun ? 'task_run_active' : 'conversation_turn_active';
  }
}

/**
 * Legacy databases created before the one-active-run partial unique index
 * existed can hold duplicate running/stopping rows for one conversation,
 * which would make index creation throw and crash-loop the server at boot.
 * Keep the newest active row per conversation and interrupt the rest
 * (honestly unknown outcome) before the unique index is created.
 */
export function dedupeActiveTaskRuns(): number {
  const rows = db.prepare(
    "SELECT id, conversationId FROM task_runs WHERE status IN ('running', 'stopping') ORDER BY conversationId ASC, createdAt DESC, id DESC"
  ).all() as Array<{ id: string; conversationId: string }>;
  if (rows.length === 0) return 0;
  const now = new Date().toISOString();
  const seen = new Set<string>();
  let changed = 0;
  const interrupt = db.prepare(`
    UPDATE task_runs
    SET status = 'interrupted', finishedAt = COALESCE(finishedAt, ?), updatedAt = ?,
        code = COALESCE(code, 'task_interrupted'), executedToolOutcomeUnknown = 1
    WHERE id = ? AND status IN ('running', 'stopping')
  `);
  for (const row of rows) {
    if (!seen.has(row.conversationId)) {
      seen.add(row.conversationId);
      continue;
    }
    changed += Number(interrupt.run(now, now, row.id).changes);
  }
  return changed;
}

function ensureTaskRunsSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_runs (
      id TEXT PRIMARY KEY,
      conversationId TEXT NOT NULL,
      status TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      startedAt TEXT,
      finishedAt TEXT,
      userMessageId TEXT NOT NULL,
      messageId TEXT,
      stepsJson TEXT,
      error TEXT,
      resumedFrom TEXT,
      code TEXT,
      partialText TEXT,
      executedToolOutcomeUnknown INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_task_runs_conv ON task_runs(conversationId, createdAt DESC);
  `);
  // Same ensure-column pattern as server/db.ts for databases created
  // before the evidence columns existed.
  const cols = db.prepare('PRAGMA table_info(task_runs)').all() as Array<{ name: string }>;
  const additions: Array<[string, string]> = [
    ['code', 'TEXT'],
    ['partialText', 'TEXT'],
    ['executedToolOutcomeUnknown', 'INTEGER'],
    ['workflow_id', 'TEXT'],
    ['workflow_name', 'TEXT'],
    ['workflowId', 'TEXT'],
    ['workflowName', 'TEXT'],
  ];
  for (const [name, definition] of additions) {
    if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE task_runs ADD COLUMN ${name} ${definition}`);
  }
  // Dedupe (and the unique index over it) runs after the evidence columns
  // exist, so pre-evidence legacy databases cannot crash-loop on boot.
  dedupeActiveTaskRuns();
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_runs_one_active
      ON task_runs(conversationId) WHERE status IN ('running', 'stopping');
  `);
}

ensureTaskRunsSchema();

function rowToTaskRun(row: Record<string, unknown>): TaskRun {
  let steps: ToolRunStep[] | undefined;
  if (row.stepsJson) {
    try {
      const parsed = JSON.parse(String(row.stepsJson)) as ToolRunStep[];
      steps = Array.isArray(parsed) ? parsed : undefined;
    } catch {
      steps = undefined;
    }
  }
  return {
    id: String(row.id),
    conversationId: String(row.conversationId),
    status: row.status as TaskRunStatus,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    startedAt: row.startedAt ? String(row.startedAt) : undefined,
    finishedAt: row.finishedAt ? String(row.finishedAt) : undefined,
    userMessageId: String(row.userMessageId),
    messageId: row.messageId ? String(row.messageId) : undefined,
    steps,
    error: row.error ? String(row.error) : undefined,
    resumedFrom: row.resumedFrom ? String(row.resumedFrom) : undefined,
    workflowId: row.workflowId ? String(row.workflowId) : row.workflow_id ? String(row.workflow_id) : undefined,
    workflowName: row.workflowName ? String(row.workflowName) : row.workflow_name ? String(row.workflow_name) : undefined,
    code: row.code ? String(row.code) : undefined,
    partialText: row.partialText ? String(row.partialText) : undefined,
    executedToolOutcomeUnknown: row.executedToolOutcomeUnknown ? true : undefined,
  };
}

export function getTaskRun(id: string): TaskRun | null {
  const row = db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToTaskRun(row) : null;
}

export function listTaskRuns(conversationId: string, limit = 50): TaskRun[] {
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 50));
  const rows = db.prepare(
    'SELECT * FROM task_runs WHERE conversationId = ? ORDER BY createdAt DESC, id DESC LIMIT ?'
  ).all(conversationId, safeLimit) as Record<string, unknown>[];
  return rows.map(rowToTaskRun);
}

export function getActiveTaskRun(conversationId: string): TaskRun | null {
  const row = db.prepare(
    "SELECT * FROM task_runs WHERE conversationId = ? AND status IN ('running', 'stopping') ORDER BY createdAt DESC LIMIT 1"
  ).get(conversationId) as Record<string, unknown> | undefined;
  return row ? rowToTaskRun(row) : null;
}

function emitTaskRunUpdated(run: TaskRun): void {
  sseBroker.emit(`conv:${run.conversationId}`, 'task_run_updated', {
    conversationId: run.conversationId,
    run,
  });
}

export function createTaskRun(input: {
  conversationId: string;
  userMessageId: string;
  resumedFrom?: string;
  workflowId?: string;
  workflowName?: string;
}): TaskRun {
  const active = getActiveTaskRun(input.conversationId);
  if (active) {
    throw new TaskRunConflictError(
      'A task is already running in this conversation.',
      active,
    );
  }
  if (hasActiveAgentTurn(input.conversationId)) {
    throw new TaskRunConflictError('Wait for the current reply before starting a task in this conversation.');
  }
  const now = new Date().toISOString();
  const workflowId = input.workflowId ? String(input.workflowId) : undefined;
  let workflowName = input.workflowName ? String(input.workflowName) : undefined;
  if (workflowId && !workflowName) {
    try { workflowName = getWorkflow(workflowId)?.name; } catch { workflowName = undefined; }
  }
  const run: TaskRun = {
    id: randomUUID(),
    conversationId: input.conversationId,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    userMessageId: input.userMessageId,
    resumedFrom: input.resumedFrom,
    workflowId,
    workflowName,
  };
  try {
    db.prepare(`
      INSERT INTO task_runs (id, conversationId, status, createdAt, updatedAt, startedAt, finishedAt, userMessageId, messageId, stepsJson, error, resumedFrom, workflow_id, workflow_name, workflowId, workflowName)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      run.id, run.conversationId, run.status, run.createdAt, run.updatedAt,
      run.startedAt ?? null, null, run.userMessageId, null, null, null,
      run.resumedFrom ?? null,
      run.workflowId ?? null, run.workflowName ?? null, run.workflowId ?? null, run.workflowName ?? null,
    );
  } catch (err) {
    // The partial unique index is the arbiter under a real race.
    const raced = getActiveTaskRun(input.conversationId);
    if (raced) throw new TaskRunConflictError('A task is already running in this conversation.', raced);
    throw err;
  }
  emitTaskRunUpdated(run);
  return run;
}

export function createResumedTaskRun(source: TaskRun, userMessageId: string): TaskRun {
  return createTaskRun({
    conversationId: source.conversationId,
    userMessageId,
    resumedFrom: source.id,
    workflowId: source.workflowId,
    workflowName: source.workflowName,
  });
}

// ---------------------------------------------------------------------------
// Sanitized progress checkpoints
// ---------------------------------------------------------------------------

const ALLOWED_STEP_TOOLS = new Set([
  'web_search', 'browse_page', 'terminal', 'generate_widget', 'create_page',
  'memory', 'call', 'calendar', 'connector',
]);
const MAX_CHECKPOINT_STEPS = 100;
const MAX_LABEL_CHARS = 160;
const MAX_ID_CHARS = 128;

/** Strip credential-shaped / payload-shaped fragments from a short label. */
export function scrubTaskText(text: string): string {
  return String(text)
    .replace(/data:[^\s"']+/gi, '[redacted]')
    .replace(/Bearer\s+(?:"[^"]+"|'[^']*'|\S+)/gi, 'Bearer [redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@')
    .replace(/["']?(api[_-]?key|access[_-]?token|password|passwd|pwd|passphrase|secret|token|authorization|cookie|otp|passcode|pin|ssn|cvv|cvc)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1=[redacted]')
    .replace(/[A-Za-z0-9+/=_.-]{80,}/g, '[redacted]');
}

/**
 * Reduce tool steps to bounded metadata/status only: no `output`, no
 * `detail`, nothing that could carry raw arguments, credentials or
 * screenshot payloads into the durable checkpoint.
 */
export function sanitizeTaskRunSteps(steps: readonly ToolRunStep[]): ToolRunStep[] {
  return steps.slice(-MAX_CHECKPOINT_STEPS).map((step, index) => {
    const tool = ALLOWED_STEP_TOOLS.has(String(step?.tool)) ? (step.tool as ToolRunStep['tool']) : 'terminal';
    const label = scrubTaskText(String(step?.label || tool)).trim().slice(0, MAX_LABEL_CHARS) || tool;
    const status = step?.status === 'error' || step?.status === 'done' ? step.status : 'running';
    const durationMs = typeof step?.durationMs === 'number' && Number.isFinite(step.durationMs)
      ? Math.max(0, Math.round(step.durationMs))
      : undefined;
    return {
      id: scrubTaskText(String(step?.id || `step-${index}`)).slice(0, MAX_ID_CHARS),
      tool,
      label,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  });
}

const lastCheckpointAt = new Map<string, number>();
const CHECKPOINT_MIN_INTERVAL_MS = 250;
const pendingCheckpoints = new Map<string, ToolRunStep[]>();
const checkpointTimers = new Map<string, ReturnType<typeof setTimeout>>();

export function checkpointTaskRunSteps(
  runId: string,
  steps: readonly ToolRunStep[],
  opts?: { force?: boolean },
): TaskRun | null {
  const nowMs = Date.now();
  if (!opts?.force) {
    const last = lastCheckpointAt.get(runId) ?? 0;
    const elapsed = nowMs - last;
    if (elapsed < CHECKPOINT_MIN_INTERVAL_MS) {
      // Trailing write: throttled checkpoints are delayed, never dropped —
      // a tool event landing right after the previous write must still be
      // recorded while the run is in flight.
      pendingCheckpoints.set(runId, [...steps]);
      if (!checkpointTimers.has(runId)) {
        const timer = setTimeout(() => {
          checkpointTimers.delete(runId);
          const pending = pendingCheckpoints.get(runId);
          pendingCheckpoints.delete(runId);
          if (pending) checkpointTaskRunSteps(runId, pending, { force: true });
        }, CHECKPOINT_MIN_INTERVAL_MS - elapsed + 5);
        (timer as unknown as { unref?: () => void }).unref?.();
        checkpointTimers.set(runId, timer);
      }
      return getTaskRun(runId);
    }
  }
  const pendingTimer = checkpointTimers.get(runId);
  if (pendingTimer) {
    clearTimeout(pendingTimer);
    checkpointTimers.delete(runId);
  }
  pendingCheckpoints.delete(runId);
  lastCheckpointAt.set(runId, nowMs);
  const result = db.prepare(`
    UPDATE task_runs SET stepsJson = ?, updatedAt = ?
    WHERE id = ? AND status IN ('running', 'stopping')
  `).run(JSON.stringify(sanitizeTaskRunSteps(steps)), new Date().toISOString(), runId);
  if (Number(result.changes) === 0) return getTaskRun(runId);
  const run = getTaskRun(runId);
  if (run) emitTaskRunUpdated(run);
  return run;
}

const lastTouchAt = new Map<string, number>();

export function touchTaskRun(runId: string): TaskRun | null {
  const nowMs = Date.now();
  if (nowMs - (lastTouchAt.get(runId) ?? 0) < 1000) return getTaskRun(runId);
  lastTouchAt.set(runId, nowMs);
  const result = db.prepare(`
    UPDATE task_runs SET updatedAt = ?
    WHERE id = ? AND status IN ('running', 'stopping')
  `).run(new Date().toISOString(), runId);
  if (Number(result.changes) === 0) return getTaskRun(runId);
  const run = getTaskRun(runId);
  if (run) emitTaskRunUpdated(run);
  return run;
}

// ---------------------------------------------------------------------------
// Optimistic transitions (claim / stop / finalise are single conditional
// UPDATEs; a racing transition simply matches zero rows and the loser
// re-reads the winning state instead of overwriting it).
// ---------------------------------------------------------------------------

export interface TaskRunEvidence {
  code?: string;
  partialText?: string;
  executedToolOutcomeUnknown?: boolean;
}

function sanitizeEvidence(evidence?: TaskRunEvidence): { code: string | null; partialText: string | null; unknown: number | null } {
  return {
    code: evidence?.code ? scrubTaskText(evidence.code).slice(0, 80) : null,
    // Partial evidence is preserved bounded + scrubbed: raw sensitive
    // payloads (credentials, data URIs, long tokens) never persist.
    partialText: evidence?.partialText ? scrubTaskText(evidence.partialText).slice(0, 2000) : null,
    unknown: evidence?.executedToolOutcomeUnknown === undefined ? null : evidence.executedToolOutcomeUnknown ? 1 : 0,
  };
}

export function finalizeTaskRun(
  runId: string,
  patch: { status: Exclude<TaskRunStatus, 'running' | 'stopping'>; messageId?: string; error?: string; steps?: readonly ToolRunStep[] } & TaskRunEvidence,
): TaskRun | null {
  if (!TASK_RUN_TERMINAL_STATUSES.includes(patch.status)) {
    throw new TypeError(`finalizeTaskRun requires a terminal status, got ${String(patch.status)}`);
  }
  const now = new Date().toISOString();
  const evidence = sanitizeEvidence(patch);
  const safeError = patch.error ? scrubTaskText(patch.error).trim().slice(0, 600) || undefined : undefined;
  const latestSteps = patch.steps ?? pendingCheckpoints.get(runId);
  const result = db.prepare(`
    UPDATE task_runs
    SET status = ?, finishedAt = ?, updatedAt = ?,
        messageId = COALESCE(?, messageId),
        error = COALESCE(?, error),
        stepsJson = COALESCE(?, stepsJson),
        code = COALESCE(?, code),
        partialText = COALESCE(?, partialText),
        executedToolOutcomeUnknown = COALESCE(?, executedToolOutcomeUnknown)
    WHERE id = ? AND status IN ('running', 'stopping')
  `).run(
    patch.status, now, now,
    patch.messageId ?? null,
    safeError ?? null,
    latestSteps ? JSON.stringify(sanitizeTaskRunSteps(latestSteps)) : null,
    evidence.code,
    evidence.partialText,
    evidence.unknown,
    runId,
  );
  lastCheckpointAt.delete(runId);
  lastTouchAt.delete(runId);
  pendingCheckpoints.delete(runId);
  const pendingTimer = checkpointTimers.get(runId);
  if (pendingTimer) { clearTimeout(pendingTimer); checkpointTimers.delete(runId); }
  const run = getTaskRun(runId);
  if (run && Number(result.changes) > 0) {
    emitTaskRunUpdated(run);
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'interrupted') {
      sseBroker.broadcastUserEvent('task_run_finished', { status: run.status });
      try {
        notificationStore.push({
          kind: run.status === 'completed' ? 'task_finished' : 'task_failed',
          title: run.status === 'completed' ? 'Task completed' : run.status === 'failed' ? 'Task failed' : 'Task interrupted',
          body: (run.error ?? '').slice(0, 140) || undefined,
          conversationId: run.conversationId,
        });
      } catch { /* notification logging is best-effort */ }
    }
  }
  return run;
}

function recordRunWhileStopping(runId: string, error: string, evidence?: TaskRunEvidence, messageId?: string): TaskRun | null {
  const safeError = scrubTaskText(error).trim().slice(0, 600);
  const sanitized = sanitizeEvidence(evidence);
  const result = db.prepare(`
    UPDATE task_runs SET error = ?, updatedAt = ?,
        messageId = COALESCE(?, messageId),
        code = COALESCE(?, code),
        partialText = COALESCE(?, partialText),
        executedToolOutcomeUnknown = COALESCE(?, executedToolOutcomeUnknown)
    WHERE id = ? AND status = 'stopping'
  `).run(safeError, new Date().toISOString(), messageId ?? null, sanitized.code, sanitized.partialText, sanitized.unknown, runId);
  const run = getTaskRun(runId);
  if (run && Number(result.changes) > 0) emitTaskRunUpdated(run);
  return run;
}

/**
 * Production restart lifecycle: any run left running/stopping by a previous
 * process becomes `interrupted`. History and streamed drafts are retained;
 * nothing is replayed automatically — resuming is an explicit user action.
 */
export function interruptStaleTaskRuns(
  reason = 'Interrupted by a server restart. Any external work may or may not have completed; resume explicitly to continue.',
): TaskRun[] {
  const stale = db.prepare(
    "SELECT * FROM task_runs WHERE status IN ('running', 'stopping') ORDER BY createdAt ASC"
  ).all() as Record<string, unknown>[];
  if (stale.length === 0) return [];
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE task_runs
    SET status = 'interrupted', finishedAt = ?, updatedAt = ?,
        error = COALESCE(error, ?), code = COALESCE(code, 'task_interrupted'),
        executedToolOutcomeUnknown = 1
    WHERE status IN ('running', 'stopping')
  `).run(now, now, scrubTaskText(reason).slice(0, 600));
  const interrupted: TaskRun[] = [];
  for (const row of stale) {
    const id = String(row.id);
    const entry = activeExecutions.get(id);
    if (entry) {
      entry.controller.abort();
      activeExecutions.delete(id);
    }
    lastCheckpointAt.delete(id);
    lastTouchAt.delete(id);
    pendingCheckpoints.delete(id);
    const pendingTimer = checkpointTimers.get(id);
    if (pendingTimer) { clearTimeout(pendingTimer); checkpointTimers.delete(id); }
    const run = getTaskRun(id);
    if (run && run.status === 'interrupted') {
      interrupted.push(run);
      emitTaskRunUpdated(run);
    }
  }
  return interrupted;
}

// ---------------------------------------------------------------------------
// In-process execution registry + cooperative cancellation
// ---------------------------------------------------------------------------

interface ActiveTaskExecution {
  controller: AbortController;
  coreCancelConfirmed: boolean;
}

const activeExecutions = new Map<string, ActiveTaskExecution>();

// Registry-level admission guard for runAgentTurn: ordinary execution in a
// conversation with an active run is rejected before it can start a second
// generation or disturb the task's SSE stream. Unrelated conversations
// probe null and proceed unchanged.
setActiveTaskProbe((conversationId) => {
  const run = getActiveTaskRun(conversationId);
  return run ? { taskRunId: run.id, status: run.status } : null;
});

/** Cooperative stop: persist `stopping`, ask Core to cancel, and only abort
 * the local stream + finalise once Core has confirmed the task ended.
 * Until then the run stays `stopping` (blocking new runs) with the reason
 * recorded plainly — disconnected ambiguous work is never silently freed. */
export async function requestTaskCancel(runId: string): Promise<TaskRun | null> {
  let run = getTaskRun(runId);
  if (!run) return null;
  if (TASK_RUN_TERMINAL_STATUSES.includes(run.status)) return run;

  if (run.status === 'running') {
    db.prepare(`
      UPDATE task_runs SET status = 'stopping', updatedAt = ?
      WHERE id = ? AND status = 'running'
    `).run(new Date().toISOString(), runId);
    run = getTaskRun(runId);
    if (run) emitTaskRunUpdated(run);
    if (!run || TASK_RUN_TERMINAL_STATUSES.includes(run.status)) return run;
  }

  // Revoke the scoped CUA capability immediately — before the Core RPC and
  // regardless of whether Core confirms the stop. Even an unconfirmed stop
  // leaves this run stopping, but its CUA token is dead and in-flight
  // driver work is aborted via the session signal. The local Core stream
  // itself is still only aborted after Core confirmation (below).
  revokeCuaSessionForRun(runId);

  const result: markCoreClient.MarkCoreTaskCancelResult = await markCoreClient.cancelMarkCoreTask(runId).catch((err) => ({
    ok: false,
    confirmedEnded: false,
    error: err instanceof Error ? err.message : 'Core cancel failed',
  }));

  const entry = activeExecutions.get(runId);
  if (result.confirmedEnded && entry && result.status === 'task_not_found') {
    // Cancel-before-registration: Core does not know this run yet (its
    // stream request is still in flight locally), so task_not_found cannot
    // confirm the end. Abort locally so no generation can start or
    // continue, but stay `stopping` until the local stream settles — a
    // follow-up cancel then reconciles against the settled state.
    entry.controller.abort();
    abortCuaSessionForRun(runId);
    recordRunWhileStopping(
      runId,
      'Stopping requested before Mark Core registered this task (Core reports task_not_found); the local stream was aborted and the run stays stopping until it settles — re-request stop to reconcile.',
      { code: 'task_not_found', executedToolOutcomeUnknown: true },
      run.messageId,
    );
    return getTaskRun(runId);
  }
  if (result.confirmedEnded) {
    if (entry) {
      entry.coreCancelConfirmed = true;
      entry.controller.abort();
    }
    abortCuaSessionForRun(runId);
    return finalizeTaskRun(runId, { status: 'cancelled', error: 'Cancelled by user.' }) ?? getTaskRun(runId);
  }

  const note = scrubTaskText(result.error || 'Core has not confirmed cancellation').slice(0, 300);
  recordRunWhileStopping(
    runId,
    `Stopping requested, but Mark Core has not confirmed the task ended (${note}). External work may still be running; this conversation stays blocked until the task ends or cancellation is confirmed.`,
  );
  return getTaskRun(runId);
}

// ---------------------------------------------------------------------------
// Resume prompt: original goal + retained draft + latest receipt states.
// ---------------------------------------------------------------------------

/**
 * Scoped-desktop derivation for a run: walk the resume chain to the
 * original run and parse *only* its persisted user message — an explicit
 * `/cua <task>` or a natural desktop request submitted as that original
 * composer task. The resume note, the request mode/body, and model output
 * never contribute. Fail-closed: a broken or cyclic resume chain, or a
 * missing/non-user/cross-conversation original message, yields no
 * capability. An originally eligible direct typed task keeps deriving on
 * resume even if it was sent while replying — only its persisted typed
 * content is classified, never the quoted reply target or an attachment.
 */
export function deriveCuaTaskForRun(run: TaskRun): { isCua: boolean; task: string } {
  let original = run;
  const seen = new Set<string>();
  while (original.resumedFrom) {
    if (seen.has(original.id)) return { isCua: false, task: '' };
    seen.add(original.id);
    const previous = getTaskRun(original.resumedFrom);
    if (!previous || previous.conversationId !== run.conversationId) return { isCua: false, task: '' };
    original = previous;
  }
  const originalMessage = getMessageById(original.userMessageId);
  if (!originalMessage || originalMessage.role !== 'user' || originalMessage.conversationId !== run.conversationId) {
    return { isCua: false, task: '' };
  }
  const parsed = parseCuaTask(originalMessage.content);
  if (!parsed.isCua) return { isCua: false, task: '' };
  return { isCua: true, task: parsed.task };
}

export function isCuaTaskRun(run: TaskRun): boolean {
  return deriveCuaTaskForRun(run).isCua;
}

export function buildTaskResumePrompt(source: TaskRun): string | null {
  let original = source;
  // Stop before stepping onto an already-seen run: a corrupt cycle
  // (A->B->A) settles on its pre-cycle head instead of relabelling the
  // resume note as the original goal.
  const seen = new Set<string>([source.id]);
  while (original.resumedFrom && !seen.has(original.resumedFrom)) {
    const previous = getTaskRun(original.resumedFrom);
    if (!previous || previous.conversationId !== source.conversationId) break;
    seen.add(previous.id);
    original = previous;
  }
  const goalMessage = getMessageById(original.userMessageId);
  const goal = goalMessage && goalMessage.role === 'user' && goalMessage.conversationId === source.conversationId
    ? goalMessage.content
    : undefined;
  if (!goal) return null;
  const noteMessage = source.userMessageId !== original.userMessageId ? getMessageById(source.userMessageId) : undefined;
  const lastNote = noteMessage && noteMessage.conversationId === source.conversationId ? noteMessage.content : undefined;
  const draftMessage = source.messageId ? getMessageById(source.messageId) : undefined;
  const draft = draftMessage && draftMessage.conversationId === source.conversationId ? draftMessage : undefined;
  const stepLines = (source.steps ?? []).slice(-20).map((step) =>
    `- ${scrubTaskText(String(step.label ?? '')).slice(0, 160)} [${step.status}]${step.durationMs !== undefined ? ` (${step.durationMs}ms)` : ''}`,
  );
  return [
    `Resume the interrupted task from a previous run (${source.id}, ended as "${source.status}"). This resume is an explicit user confirmation to continue — but do not automatically replay anything.`,
    `Original goal:\n${goal.slice(0, 4000)}`,
    lastNote ? `Latest user note:\n${lastNote.slice(0, 2000)}` : null,
    source.error ? `Why the previous run ended: ${scrubTaskText(source.error).slice(0, 600)}` : null,
    source.code ? `Previous run failure code: ${source.code}` : null,
    source.executedToolOutcomeUnknown ? 'A tool started in the previous run may have external effects whose outcome is unknown — verify before repeating it.' : null,
    stepLines.length > 0
      ? `Latest known tool receipts from the previous run (metadata/status only — raw arguments and outputs were not retained):\n${stepLines.join('\n')}`
      : 'No tool receipts were recorded for the previous run.',
    draft?.content
      ? `Latest assistant draft retained from the previous run:\n${draft.content.slice(0, 2000)}`
      : null,
    'Before repeating any side-effecting or ambiguous step, inspect the current state first (files, browser, panels, external systems) and verify whether that step already happened. Do not assume an interrupted step failed or succeeded. Continue from the verified state, and finish by reporting what you confirmed and what you did.',
  ].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------------------
// Execution: one Core generation per claimed run, finalized exactly once.
// ---------------------------------------------------------------------------

function safeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return scrubTaskText(raw).trim().slice(0, 600) || 'Task failed.';
}

export async function executeTaskRun(
  runId: string,
  opts: { userText: string; userMessageId: string; workflowArgs?: string | Record<string, string> },
): Promise<TaskRun | null> {
  const run0 = getTaskRun(runId);
  if (!run0) return null;
  if (TASK_RUN_TERMINAL_STATUSES.includes(run0.status)) return run0;
  if (activeExecutions.has(runId)) return run0;

  const entry: ActiveTaskExecution = { controller: new AbortController(), coreCancelConfirmed: false };
  activeExecutions.set(runId, entry);

  let assistantMsg: ChatMessage | undefined;
  let thrown: unknown;
  let workflowResult: ExecuteLearnedWorkflowResult | undefined;
  let cuaHandle: CuaSessionHandle | undefined;
  try {
    const owner = db.prepare('SELECT projectId FROM conversations WHERE id = ?').get(run0.conversationId);
    const projectId = typeof owner?.projectId === 'string' ? owner.projectId : undefined;
    if (projectId && !getProject(projectId)) throw new Error('The task’s project is no longer available.');
    // Learned-workflow runs execute through the workflow engine (browser
    // replay first, then a scoped agent handoff) and never derive a CUA
    // session or token, even if the originating text looks desktop-y.
    let workflowHandled = false;
    const workflowSteps: ToolRunStep[] = [];
    if (run0.workflowId) {
      workflowHandled = true;
      const wfResult = await executeLearnedWorkflow({
        workflowId: run0.workflowId,
        userText: opts.userText,
        args: opts.workflowArgs,
        conversationId: run0.conversationId,
        taskRunId: runId,
        userMessageId: opts.userMessageId,
        signal: entry.controller.signal,
        onTaskSteps: (steps) => { checkpointTaskRunSteps(runId, steps); },
        onTaskHeartbeat: () => { touchTaskRun(runId); },
        onTaskDraft: (messageId) => {
          db.prepare(`UPDATE task_runs SET messageId = ? WHERE id = ? AND status IN ('running', 'stopping')`).run(messageId, runId);
        },
        onStepProgress: (receipt) => {
          const stepId = `wf-step-${receipt.index ?? workflowSteps.length}`;
          const nextStep: ToolRunStep = {
            id: stepId,
            tool: 'terminal',
            label: receipt.label || (receipt.step ? `${receipt.step.kind}: ${receipt.step.label}` : 'Workflow step'),
            status: receipt.status === 'failed' ? 'error' : receipt.status === 'ok' ? 'done' : 'running',
          };
          const existingIndex = workflowSteps.findIndex((s) => s.id === stepId);
          if (existingIndex >= 0) workflowSteps[existingIndex] = nextStep;
          else workflowSteps.push(nextStep);
          checkpointTaskRunSteps(runId, [...workflowSteps]);
          touchTaskRun(runId);
        },
      });
      workflowResult = wfResult;
      if (wfResult.message) assistantMsg = wfResult.message;
      if (!wfResult.ok && wfResult.status !== 'paused' && wfResult.status !== 'aborted') {
        thrown = new Error(wfResult.error || 'Learned workflow execution failed.');
      }
    }
    // Scoped desktop attempt (explicit /cua or implicit original composer
    // task): derivation comes from the original persisted user message only.
    // The gate is re-checked here so a run whose host
    // permission was revoked (or Emergency Stop pressed) before execution
    // fails closed instead of reaching Core unscoped.
    if (!workflowHandled && deriveCuaTaskForRun(run0).isCua) {
      const gate = cuaGateState();
      if (!gate.hostControlAllowed) {
        throw new Error('Host computer control is disabled — enable explicit permission in Settings > Computer Use, then resume the task.');
      }
      if (gate.aborted) {
        throw new Error('Computer Use is paused by Emergency Stop. Reset Emergency Stop, then resume the task.');
      }
      cuaHandle = beginCuaSession({
        runId,
        conversationId: run0.conversationId,
        taskSignal: entry.controller.signal,
      });
    }
    if (!workflowHandled) assistantMsg = await runAgentTurn({
      conversationId: run0.conversationId,
      userText: opts.userText,
      userMessageId: opts.userMessageId,
      projectId,
      taskRunId: runId,
      ...(cuaHandle ? { cuaToken: cuaHandle.token } : {}),
      taskMaxRuntimeMs: markCoreClient.MARK_CORE_TASK_MAX_RUNTIME_MS,
      taskSignal: entry.controller.signal,
      onTaskSteps: (steps) => { checkpointTaskRunSteps(runId, steps); },
      onTaskHeartbeat: () => { touchTaskRun(runId); },
      onTaskDraft: (messageId) => {
        db.prepare(`UPDATE task_runs SET messageId = ? WHERE id = ? AND status IN ('running', 'stopping')`).run(messageId, runId);
      },
    });
  } catch (err) {
    thrown = err;
  }

  try {
    const pendingSteps = pendingCheckpoints.get(runId);
    if (pendingSteps) checkpointTaskRunSteps(runId, pendingSteps, { force: true });
    const current = getTaskRun(runId);
    if (!current) return null;
    // A racing cancel/restart may already have finalized this run; the
    // conditional finalization below then matches zero rows and the
    // winning state stands.
    if (TASK_RUN_TERMINAL_STATUSES.includes(current.status)) return current;

    if (thrown instanceof UnsupportedTaskProviderError) {
      return finalizeTaskRun(runId, {
        status: 'failed',
        error: thrown.message,
        steps: current.steps,
        code: 'unsupported_task_provider',
      }) ?? getTaskRun(runId);
    }

    // Workflow terminal pauses/aborts are never silently "completed": a
    // verification/secret pause fails with a typed code so the UI shows it
    // is waiting on the user, and an Emergency-Stop abort cancels.
    if (workflowResult?.status === 'paused') {
      const pauseError = scrubTaskText(
        workflowResult.content ||
        workflowResult.pausedReason ||
        (workflowResult.pausedForSecret
          ? 'Paused — provide the required secret in Mark Browser, then resume the workflow.'
          : 'Paused — complete verification in Mark Browser, then resume the workflow.'),
      ).trim().slice(0, 600);
      return finalizeTaskRun(runId, {
        status: 'failed',
        messageId: workflowResult.message?.id ?? current.messageId,
        error: pauseError,
        steps: current.steps,
        code: workflowResult.pausedForSecret ? 'secret_required' : 'verification_required',
      }) ?? getTaskRun(runId);
    }
    if (workflowResult?.status === 'aborted') {
      return finalizeTaskRun(runId, {
        status: 'cancelled',
        messageId: workflowResult.message?.id ?? current.messageId,
        error: workflowResult.error || 'Computer Use is paused by Emergency Stop. Reset Emergency Stop, then resume the workflow.',
        steps: current.steps,
        code: 'aborted',
      }) ?? getTaskRun(runId);
    }

    if (!thrown && assistantMsg) {
      // A completed stream is proof Core ended the turn, so a stop that was
      // requested mid-flight settles as cancelled rather than completed.
      return finalizeTaskRun(runId, current.status === 'stopping'
        ? { status: 'cancelled', messageId: assistantMsg.id, error: 'Cancelled by user; the task ended after the stop was requested.', steps: assistantMsg.toolRuns }
        : { status: 'completed', messageId: assistantMsg.id, steps: assistantMsg.toolRuns },
      ) ?? getTaskRun(runId);
    }

    const incomplete = thrown instanceof markCoreClient.MarkCoreTaskIncompleteError ? thrown : undefined;
    const evidence: TaskRunEvidence = incomplete
      ? { code: incomplete.code, partialText: incomplete.partialText, executedToolOutcomeUnknown: incomplete.executedToolOutcomeUnknown }
      : {};
    const baseMsg = safeErrorMessage(thrown);
    const errMsg = incomplete ? `${incomplete.code}: ${baseMsg}` : baseMsg;

    // Preserve partial evidence in the chat (bounded + scrubbed) when Core
    // sent partial text that streaming did not already persist as a draft.
    let partialMessageId = current.messageId;
    if (!partialMessageId && incomplete?.partialText?.trim()) {
      const scrubbedPartial = scrubTaskText(incomplete.partialText).trim().slice(0, 2000);
      if (scrubbedPartial) {
        const partialMsg: ChatMessage = {
          id: `msg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
          conversationId: current.conversationId,
          role: 'assistant',
          content: scrubbedPartial,
          createdAt: new Date().toISOString(),
        };
        saveMessage(partialMsg);
        sseBroker.emit(`conv:${current.conversationId}`, 'message_added', partialMsg);
        partialMessageId = partialMsg.id;
      }
    }

    if (current.status === 'stopping') {
      // Core ended the stream itself (explicit error / non-completed done)
      // or confirmed the cancel: that is a confirmed end, so settle as
      // cancelled with the evidence preserved — never as success.
      if (entry.coreCancelConfirmed || incomplete?.coreEndedStream) {
        return finalizeTaskRun(runId, {
          status: 'cancelled',
          messageId: partialMessageId,
          error: incomplete?.code === 'task_cancelled' ? 'Cancelled by user.' : `Cancelled by user. ${errMsg}`,
          ...evidence,
        }) ?? getTaskRun(runId);
      }
      // Stream died while stopping without Core confirming the end: the
      // external outcome is ambiguous, so stay in `stopping` (blocking new
      // runs) and say so plainly instead of freeing the conversation.
      recordRunWhileStopping(
        runId,
        `The task stream ended while a stop was pending, but Mark Core has not confirmed the task ended (${errMsg}). External work may have completed in the background; re-request stop to reconcile, or restart the server to mark it interrupted.`,
        evidence,
        partialMessageId,
      );
      return getTaskRun(runId);
    }
    if (incomplete && !incomplete.coreEndedStream && incomplete.executedToolOutcomeUnknown) {
      // The transport stopped talking before Core confirmed it stopped
      // working. Keep this conversation claimed until Core confirms the
      // old attempt has ended; a lost connection is not a retry signal.
      db.prepare(`UPDATE task_runs SET status = 'stopping' WHERE id = ? AND status = 'running'`).run(runId);
      return recordRunWhileStopping(
        runId,
        `Mark Core did not confirm the task ended (${errMsg}). Check stop before starting another run. An external action may have occurred.`,
        evidence,
        partialMessageId,
      );
    }
    if (incomplete?.code === 'task_cancelled') {
      return finalizeTaskRun(runId, { status: 'cancelled', messageId: partialMessageId, error: 'Cancelled by user.', ...evidence }) ?? getTaskRun(runId);
    }
    if (incomplete?.code === 'task_interrupted') {
      return finalizeTaskRun(runId, { status: 'interrupted', messageId: partialMessageId, error: errMsg, ...evidence }) ?? getTaskRun(runId);
    }
    return finalizeTaskRun(runId, { status: 'failed', messageId: partialMessageId, error: errMsg, ...evidence }) ?? getTaskRun(runId);
  } finally {
    // The per-attempt CUA token dies with the attempt, on every outcome.
    cuaHandle?.revoke();
    if (activeExecutions.get(runId) === entry) activeExecutions.delete(runId);
  }
}

// Production lifecycle: this module is loaded at server startup (via
// server/index.ts), so runs left active by a previous process are marked
// interrupted exactly once, here. Tests may call interruptStaleTaskRuns()
// explicitly to simulate a restart.
try {
  interruptStaleTaskRuns();
} catch (err) {
  console.error('Failed to interrupt stale task runs on startup:', err);
}
