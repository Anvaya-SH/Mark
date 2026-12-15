import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({ replay: vi.fn() }));
vi.mock('../server/learnRecorder.ts', () => ({
  replayLearnedBrowserSteps: recorder.replay,
  startLearnRecording: vi.fn(),
  getLearnRecordingStatus: vi.fn(() => ({
    active: false, sessionId: null, startedAt: null, tabId: null, stepCount: 0, steps: [], pausedForVerification: false, error: null,
  })),
  stopLearnRecording: vi.fn(),
  cancelLearnRecording: vi.fn(),
  addLearnRecordingNote: vi.fn(),
  recordUserBrowserActionFallback: vi.fn(() => false),
}));

import { db, saveMessage, setComputerUseEmergencyStopped } from '../server/db';
import {
  TaskRunConflictError,
  buildTaskResumePrompt,
  checkpointTaskRunSteps,
  createResumedTaskRun,
  createTaskRun,
  dedupeActiveTaskRuns,
  executeTaskRun,
  finalizeTaskRun,
  getActiveTaskRun,
  getTaskRun,
  interruptStaleTaskRuns,
  scrubTaskText,
} from '../server/taskRuns';
import { resolveSchedule, repairSchedule, scheduledTaskInput } from '../server/schedule';
import { DEFAULT_STALE_TTL_MS, describeSkip, nextRunFor, stalenessDecision } from '../server/schedulePolicy';
import { createWorkflow, executeLearnedWorkflow, scrubSecretText } from '../server/workflows';
import type { ScheduledTaskItem, TaskRun } from '../shared/types';

vi.setConfig({ testTimeout: 20000 });

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
let seq = 0;
const conv = (prefix: string) => { seq += 1; return `${prefix}-${seq}`; };
const trackedRuns: string[] = [];
function makeRun(conversationId: string, userMessageId: string, extra?: { workflowId?: string; workflowName?: string }): TaskRun {
  const run = createTaskRun({ conversationId, userMessageId, ...extra });
  trackedRuns.push(run.id);
  return run;
}
function rawInsertRun(id: string, conversationId: string, status: string, createdAt: string): void {
  db.prepare(`
    INSERT INTO task_runs (id, conversationId, status, createdAt, updatedAt, startedAt, userMessageId)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, status, createdAt, createdAt, createdAt, `msg-${id}`);
}

beforeEach(() => {
  setComputerUseEmergencyStopped(false);
  recorder.replay.mockReset();
});

afterEach(() => {
  for (const id of trackedRuns.splice(0)) {
    try { finalizeTaskRun(id, { status: 'failed', error: 'test cleanup' }); } catch { /* already terminal */ }
  }
});

// ---------------------------------------------------------------------------
// Schedule resolution: exact boundaries, no catch-up bursts
// ---------------------------------------------------------------------------

describe('resolveSchedule exact boundaries', () => {
  it('daily: a slot exactly at now rolls to tomorrow; 1ms before fires at the slot', () => {
    const slot = new Date(2026, 11, 14, 9, 0, 0, 0);
    const at = resolveSchedule('daily:09:00', slot);
    expect(at).not.toBeNull();
    const atDate = new Date(at!.nextRunAt);
    expect(atDate.getTime()).toBeGreaterThan(slot.getTime());
    expect(atDate.getDate()).toBe(slot.getDate() + 1);
    expect([atDate.getHours(), atDate.getMinutes(), atDate.getSeconds(), atDate.getMilliseconds()]).toEqual([9, 0, 0, 0]);

    const before = resolveSchedule('daily:09:00', new Date(slot.getTime() - 1));
    expect(before!.nextRunAt).toBe(slot.toISOString());
  });

  it('weekly: exact slot rolls a full week; the next weekday is the next day', () => {
    const mondayNine = new Date(2026, 0, 5, 9, 0, 0, 0); // Mon 2026-01-05
    expect(mondayNine.getDay()).toBe(1);
    const sameDay = resolveSchedule('weekly:mon:09:00', mondayNine);
    const sameDate = new Date(sameDay!.nextRunAt);
    expect(sameDate.getDay()).toBe(1);
    expect(sameDate.getDate()).toBe(12);
    expect(sameDate.getTime() - mondayNine.getTime()).toBeGreaterThan(6 * DAY_MS);
    expect(sameDate.getTime() - mondayNine.getTime()).toBeLessThan(8 * DAY_MS);

    const tuesday = resolveSchedule('weekly:tuesday:09:00', mondayNine);
    const tueDate = new Date(tuesday!.nextRunAt);
    expect(tueDate.getDay()).toBe(2);
    expect(tueDate.getDate()).toBe(6);
    expect(tueDate.getHours()).toBe(9);
  });

  it('interval: exact period boundary takes the following slot, never the current instant', () => {
    const anchor = '2026-01-01T00:00:00.000Z';
    const anchorMs = Date.parse(anchor);
    expect(resolveSchedule('interval:60m', new Date(anchorMs + 60 * 60000), anchor)!.nextRunAt)
      .toBe(new Date(anchorMs + 120 * 60000).toISOString());
    expect(resolveSchedule('interval:60m', new Date(anchorMs + 59 * 60000), anchor)!.nextRunAt)
      .toBe(new Date(anchorMs + 60 * 60000).toISOString());
    expect(resolveSchedule('every 2 hours', new Date(anchorMs), anchor)!.nextRunAt)
      .toBe(new Date(anchorMs + 120 * 60000).toISOString());
  });

  it('missed slots never burst: resolution jumps straight to the next future slot', () => {
    const anchor = '2026-01-01T00:00:00.000Z';
    const anchorMs = Date.parse(anchor);
    const now = new Date(anchorMs + 30 * DAY_MS + 17 * 60000);
    const resolved = resolveSchedule('interval:60m', now, anchor)!;
    const nextMs = Date.parse(resolved.nextRunAt);
    expect(nextMs).toBeGreaterThan(now.getTime());
    expect(nextMs - now.getTime()).toBeLessThanOrEqual(60 * 60000);
    expect((nextMs - anchorMs) % (60 * 60000)).toBe(0);

    // Daily slot missed 3 days ago: next is the upcoming slot only (today past
    // the hour -> tomorrow), not a replay of the missed days.
    const missedNow = new Date(2026, 11, 14, 10, 0, 0, 0);
    const daily = resolveSchedule('daily:09:00', missedNow)!;
    const dailyDate = new Date(daily.nextRunAt);
    expect(dailyDate.getDate()).toBe(15);
    expect(dailyDate.getTime() - missedNow.getTime()).toBeLessThan(DAY_MS);
  });

  it('nextRunFor: interval anchored long ago still resolves strictly in the future', () => {
    const anchor = new Date(Date.now() - 30 * DAY_MS).toISOString();
    const now = new Date();
    const next = nextRunFor('interval:15m', now, anchor);
    expect(next).not.toBeNull();
    const nextMs = Date.parse(next!.nextRunAt);
    expect(nextMs).toBeGreaterThan(now.getTime());
    expect(nextMs - now.getTime()).toBeLessThanOrEqual(15 * 60000);
    expect(nextRunFor('interval:15m', now, 'not-a-date')).toBeNull();
    expect(nextRunFor('daily:99:99', now)).toBeNull();
  });
});

describe('DST wall-clock behaviour (America/New_York subprocess)', () => {
  it('keeps daily/weekly wall times across spring-forward and fall-back', () => {
    const schedUrl = new URL('../server/schedule.ts', import.meta.url).href;
    const script = `
      const m = await import(${JSON.stringify(schedUrl)});
      const out = {
        springDaily0230: m.resolveSchedule('daily:02:30', new Date(2026, 2, 7, 3, 0, 0)).nextRunAt,
        springWeeklySun0900: m.resolveSchedule('weekly:sun:09:00', new Date(2026, 2, 7, 10, 0, 0)).nextRunAt,
        springDaily0900Exact: m.resolveSchedule('daily:09:00', new Date(2026, 2, 8, 9, 0, 0)).nextRunAt,
        fallDaily0900: m.resolveSchedule('daily:09:00', new Date(2026, 9, 31, 10, 0, 0)).nextRunAt,
        fallDaily0900Exact: m.resolveSchedule('daily:09:00', new Date(2026, 10, 1, 9, 0, 0)).nextRunAt,
        fallDaily0130: m.resolveSchedule('daily:01:30', new Date(2026, 10, 1, 0, 30, 0)).nextRunAt,
      };
      console.log(JSON.stringify(out));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, TZ: 'America/New_York' },
    });
    expect(child.status, child.stderr).toBe(0);
    const out = JSON.parse(child.stdout.trim()) as Record<string, string>;
    // 2026-03-08 02:30 does not exist (spring forward): rolls to 03:30 EDT.
    expect(out.springDaily0230).toBe('2026-03-08T07:30:00.000Z');
    // Weekly Sunday 09:00 survives the transition at 09:00 EDT.
    expect(out.springWeeklySun0900).toBe('2026-03-08T13:00:00.000Z');
    // Exact slot on transition day rolls to the next day at 09:00 EDT.
    expect(out.springDaily0900Exact).toBe('2026-03-09T13:00:00.000Z');
    // Fall-back: Sunday 09:00 is EST (UTC-5) after the 02:00 repeat.
    expect(out.fallDaily0900).toBe('2026-11-01T14:00:00.000Z');
    expect(out.fallDaily0900Exact).toBe('2026-11-02T14:00:00.000Z');
    // Ambiguous 01:30 resolves to the first (EDT) occurrence.
    expect(out.fallDaily0130).toBe('2026-11-01T05:30:00.000Z');
  });
});

describe('scheduledTaskInput / repairSchedule', () => {
  const baseTask = (over: Partial<ScheduledTaskItem>): ScheduledTaskItem => ({
    id: 'sched-polish-1',
    name: 'Morning check',
    prompt: 'Check things',
    scheduleDescribe: 'Every day at 09:00',
    cronOrInterval: 'daily:09:00',
    enabled: true,
    nextRunAt: new Date(Date.now() + DAY_MS).toISOString(),
    runs: [],
    ...over,
  });

  it('pausing preserves nextRunAt exactly; re-enabling recomputes a future slot (no burst)', () => {
    const pastSlot = new Date(Date.now() - 3 * DAY_MS).toISOString();
    const paused = baseTask({ enabled: false, nextRunAt: pastSlot });
    const resumed = scheduledTaskInput({ enabled: true }, paused);
    expect(resumed).not.toBeNull();
    expect(resumed!.enabled).toBe(true);
    expect(Date.parse(resumed!.nextRunAt)).toBeGreaterThan(Date.now() - 1000);

    const enabled = baseTask({ enabled: true });
    const pausedAgain = scheduledTaskInput({ enabled: false }, enabled);
    expect(pausedAgain!.enabled).toBe(false);
    expect(pausedAgain!.nextRunAt).toBe(enabled.nextRunAt);
  });

  it('repairSchedule keeps an aligned slot untouched and repairs a misaligned one', () => {
    const now = new Date(2026, 11, 14, 8, 0, 0, 0);
    const aligned = new Date(2026, 11, 14, 9, 0, 0, 0);
    const alignedTask = baseTask({ nextRunAt: aligned.toISOString() });
    expect(repairSchedule(alignedTask, now)).toBe(alignedTask);

    const misaligned = baseTask({ nextRunAt: new Date(2026, 11, 14, 10, 0, 0, 0).toISOString() });
    const repaired = repairSchedule(misaligned, now);
    expect(repaired).not.toBe(misaligned);
    const repairedDate = new Date(repaired.nextRunAt);
    expect(repairedDate.getTime()).toBeGreaterThan(now.getTime());
    expect([repairedDate.getHours(), repairedDate.getMinutes()]).toEqual([9, 0]);
  });
});

// ---------------------------------------------------------------------------
// Staleness TTL edges
// ---------------------------------------------------------------------------

describe('stalenessDecision exact-boundary edges', () => {
  const NOW = new Date('2026-12-14T12:00:00.000Z');
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

  it('age == TTL runs; age == TTL + 1ms skips', () => {
    const ttl = DEFAULT_STALE_TTL_MS.briefing;
    expect(stalenessDecision({ kind: 'briefing', scheduledForIso: ago(ttl), now: NOW }))
      .toMatchObject({ action: 'run', ageMs: ttl });
    expect(stalenessDecision({ kind: 'briefing', scheduledForIso: ago(ttl + 1), now: NOW }))
      .toMatchObject({ action: 'skip_stale', ageMs: ttl + 1 });
  });

  it('ttlMs override of 0 skips any positive age but runs age 0', () => {
    expect(stalenessDecision({ kind: 'task', scheduledForIso: ago(0), now: NOW, ttlMs: 0 }))
      .toMatchObject({ action: 'run', ageMs: 0, ttlMs: 0 });
    expect(stalenessDecision({ kind: 'task', scheduledForIso: ago(1), now: NOW, ttlMs: 0 }))
      .toMatchObject({ action: 'skip_stale', ageMs: 1, ttlMs: 0 });
  });

  it('invalid ttlMs overrides (NaN, negative) fall back to the kind default', () => {
    for (const bad of [Number.NaN, -5, Number.POSITIVE_INFINITY]) {
      expect(stalenessDecision({ kind: 'briefing', scheduledForIso: ago(3 * HOUR_MS), now: NOW, ttlMs: bad }))
        .toMatchObject({ action: 'skip_stale', ttlMs: DEFAULT_STALE_TTL_MS.briefing });
    }
  });

  it('kind matching is case/whitespace-insensitive (canonical TTL + reason)', () => {
    expect(stalenessDecision({ kind: ' Briefing ', scheduledForIso: ago(3 * HOUR_MS), now: NOW }))
      .toEqual({ action: 'skip_stale', ageMs: 3 * HOUR_MS, ttlMs: 2 * HOUR_MS, reason: 'stale_briefing' });
    expect(stalenessDecision({ kind: 'TASK', scheduledForIso: ago(8 * DAY_MS), now: NOW }))
      .toMatchObject({ action: 'skip_stale', ttlMs: 7 * DAY_MS, reason: 'stale_task' });
    expect(describeSkip('Watch')).toBe('Skipped a stale watch catch-up; the next one runs on schedule.');
    expect(describeSkip('  CHECK ')).toBe('Skipped a stale check catch-up; the next one runs on schedule.');
  });
});

// ---------------------------------------------------------------------------
// One-active-run uniqueness
// ---------------------------------------------------------------------------

describe('task run uniqueness under race', () => {
  it('second claim while running (and while stopping) is a typed conflict naming the active run', () => {
    const c = conv('polish-uniq');
    const first = makeRun(c, 'msg-uniq-1');
    let err: unknown;
    try { makeRun(c, 'msg-uniq-2'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TaskRunConflictError);
    expect((err as TaskRunConflictError).code).toBe('task_run_active');
    expect((err as TaskRunConflictError).activeRun?.id).toBe(first.id);

    finalizeTaskRun(first.id, { status: 'completed' });
    const second = makeRun(c, 'msg-uniq-2');

    // A stopping run still owns the conversation.
    db.prepare("UPDATE task_runs SET status = 'stopping' WHERE id = ?").run(second.id);
    expect(getActiveTaskRun(c)?.id).toBe(second.id);
    expect(() => makeRun(c, 'msg-uniq-3')).toThrowError(TaskRunConflictError);
    finalizeTaskRun(second.id, { status: 'cancelled', error: 'Cancelled by user.' });
    expect(getActiveTaskRun(c)).toBeNull();
  });

  it('the partial unique index itself rejects a raw duplicate active insert', () => {
    const c = conv('polish-index');
    const first = makeRun(c, 'msg-idx-1');
    expect(() => rawInsertRun('raw-dup-1', c, 'running', new Date().toISOString()))
      .toThrowError(/unique|constraint/i);
    finalizeTaskRun(first.id, { status: 'completed' });
  });

  it('dedupeActiveTaskRuns interrupts legacy duplicate actives, keeping the newest', () => {
    const c = conv('polish-dedupe');
    db.exec('DROP INDEX IF EXISTS idx_task_runs_one_active');
    try {
      rawInsertRun('dedupe-old', c, 'running', '2026-01-01T00:00:00.000Z');
      rawInsertRun('dedupe-new', c, 'running', '2026-01-02T00:00:00.000Z');
      expect(dedupeActiveTaskRuns()).toBe(1);
      const kept = getTaskRun('dedupe-new');
      const dropped = getTaskRun('dedupe-old');
      expect(kept?.status).toBe('running');
      expect(dropped?.status).toBe('interrupted');
      expect(dropped?.code).toBe('task_interrupted');
      expect(dropped?.executedToolOutcomeUnknown).toBe(true);
      expect(dropped?.finishedAt).toBeTruthy();
    } finally {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_task_runs_one_active
        ON task_runs(conversationId) WHERE status IN ('running', 'stopping')`);
      db.prepare('DELETE FROM task_runs WHERE id IN (?, ?)').run('dedupe-old', 'dedupe-new');
    }
  });
});

// ---------------------------------------------------------------------------
// Finalize + checkpoint sanitization
// ---------------------------------------------------------------------------

describe('finalizeTaskRun honesty', () => {
  it('first terminal write wins; a racing second finalize cannot overwrite it', () => {
    const run = makeRun(conv('polish-final'), 'msg-final-1');
    const first = finalizeTaskRun(run.id, { status: 'failed', error: 'first failure' });
    expect(first).toMatchObject({ status: 'failed', error: 'first failure' });
    const raced = finalizeTaskRun(run.id, { status: 'completed', error: 'second' });
    expect(raced).toMatchObject({ status: 'failed', error: 'first failure' });
    expect(getTaskRun(run.id)?.status).toBe('failed');
  });

  it('rejects non-terminal statuses instead of resurrecting a run', () => {
    const run = makeRun(conv('polish-guard'), 'msg-guard-1');
    expect(() => finalizeTaskRun(run.id, { status: 'running' as never })).toThrowError(TypeError);
    expect(() => finalizeTaskRun(run.id, { status: 'stopping' as never })).toThrowError(TypeError);
    expect(getTaskRun(run.id)?.status).toBe('running');
  });

  it('scrubs and caps persisted errors (quoted secrets never reach the DB row)', () => {
    const run = makeRun(conv('polish-err'), 'msg-err-1');
    const finished = finalizeTaskRun(run.id, {
      status: 'failed',
      error: `token="hunter2 secret phrase" blew up ${'x'.repeat(900)}`,
    });
    expect(finished?.error).not.toContain('hunter2');
    expect(finished?.error).toContain('token=[redacted]');
    expect((finished?.error ?? '').length).toBeLessThanOrEqual(600);
    const raw = db.prepare('SELECT error FROM task_runs WHERE id = ?').get(run.id) as { error: string };
    expect(raw.error).not.toContain('hunter2');
  });
});

describe('checkpoint sanitization', () => {
  it('quoted credential values, JWTs and URL userinfo never persist in steps', () => {
    const run = makeRun(conv('polish-scrub'), 'msg-scrub-1');
    const jwt = `${'a'.repeat(50)}.${'b'.repeat(50)}.${'c'.repeat(50)}`;
    checkpointTaskRunSteps(run.id, [
      {
        id: 's1', tool: 'terminal', status: 'done', durationMs: 12,
        label: 'password: "hunter 2 phrase" did a login',
        output: 'RAW_OUTPUT_SECRET', detail: 'raw detail secret',
      } as never,
      { id: 's2', tool: 'browse_page', status: 'running', label: `opened token ${jwt}` },
      { id: 's3', tool: 'browse_page', status: 'error', label: 'failed at https://user:hunter2@example.com/panel' },
    ], { force: true });
    const stored = getTaskRun(run.id);
    const json = JSON.stringify(stored?.steps ?? []);
    expect(json).not.toContain('hunter');
    expect(json).not.toContain('RAW_OUTPUT_SECRET');
    expect(json).not.toContain('raw detail secret');
    expect(json).not.toContain(jwt);
    expect(stored?.steps?.[0].label).toContain('password=[redacted]');
    expect(stored?.steps?.[2].label).toContain('[redacted]@example.com');
    expect(stored?.steps?.[0]).toMatchObject({ status: 'done', durationMs: 12 });
    expect(stored?.steps?.[2].status).toBe('error');
  });

  it('scrubTaskText handles Bearer, data URIs and single-quoted assignments', () => {
    const out = scrubTaskText("Authorization: Bearer abc.def.ghi api_key = 'k3y w1th spaces' data:image/png;base64,AAAA");
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('k3y');
    expect(out).not.toContain('base64,AAAA');
    // Bearer redacts first, then the authorization assignment redacts the rest.
    expect(out).toContain('Authorization=[redacted]');
  });
});

// ---------------------------------------------------------------------------
// Interrupt + resume correctness
// ---------------------------------------------------------------------------

describe('interruptStaleTaskRuns', () => {
  it('interrupts actives exactly once, retains steps, and later checkpoints cannot resurrect it', () => {
    const c = conv('polish-interrupt');
    const run = makeRun(c, 'msg-int-1');
    checkpointTaskRunSteps(run.id, [
      { id: 's1', tool: 'terminal', status: 'done', label: 'Reading invoices', durationMs: 42 },
    ], { force: true });

    const interrupted = interruptStaleTaskRuns('Server restart (polish test).');
    const mine = interrupted.find((r) => r.id === run.id);
    expect(mine).toMatchObject({ status: 'interrupted', code: 'task_interrupted', executedToolOutcomeUnknown: true });
    expect(mine?.steps?.some((s) => s.label.includes('Reading invoices'))).toBe(true);
    const finishedAt = mine?.finishedAt;
    expect(finishedAt).toBeTruthy();

    checkpointTaskRunSteps(run.id, [
      { id: 's2', tool: 'terminal', status: 'done', label: 'SHOULD NOT PERSIST' },
    ], { force: true });
    const after = getTaskRun(run.id);
    expect(after?.status).toBe('interrupted');
    expect(JSON.stringify(after?.steps ?? [])).not.toContain('SHOULD NOT PERSIST');

    const again = interruptStaleTaskRuns('Server restart (polish test).');
    expect(again.some((r) => r.id === run.id)).toBe(false);
    expect(getTaskRun(run.id)?.finishedAt).toBe(finishedAt);
  });
});

describe('buildTaskResumePrompt hardening', () => {
  it('terminates on a cyclic resume chain and still returns the original goal', () => {
    const c = conv('polish-cycle');
    saveMessage({ id: 'msg-cycle-goal', conversationId: c, role: 'user', content: 'Check the archive shelves', createdAt: new Date().toISOString() });
    const a = makeRun(c, 'msg-cycle-goal');
    finalizeTaskRun(a.id, { status: 'failed', error: 'boom' });
    const b = createResumedTaskRun(a, 'msg-cycle-goal');
    trackedRuns.push(b.id);
    finalizeTaskRun(b.id, { status: 'failed', error: 'boom again' });
    db.prepare('UPDATE task_runs SET resumedFrom = ? WHERE id = ?').run(b.id, a.id);
    const prompt = buildTaskResumePrompt(getTaskRun(b.id)!);
    expect(prompt).toContain('Check the archive shelves');
  });

  it('never pulls a cross-conversation draft or legacy unsanitized step labels into the prompt', () => {
    const c = conv('polish-xdraft');
    const other = conv('polish-xdraft-other');
    saveMessage({ id: 'msg-xd-goal', conversationId: c, role: 'user', content: 'Paint the fence on the hill', createdAt: new Date().toISOString() });
    saveMessage({ id: 'msg-xd-draft', conversationId: other, role: 'assistant', content: 'SECRET CROSS CONV DRAFT', createdAt: new Date().toISOString() });
    const run = makeRun(c, 'msg-xd-goal');
    db.prepare('UPDATE task_runs SET messageId = ?, stepsJson = ? WHERE id = ?').run(
      'msg-xd-draft',
      JSON.stringify([{ id: 's1', tool: 'terminal', label: 'token=legacyleak123 did a thing', status: 'done' }]),
      run.id,
    );
    const prompt = buildTaskResumePrompt(getTaskRun(run.id)!);
    expect(prompt).toContain('Paint the fence');
    expect(prompt).not.toContain('SECRET CROSS CONV DRAFT');
    expect(prompt).not.toContain('legacyleak123');
    expect(prompt).toContain('token=[redacted]');
  });
});

// ---------------------------------------------------------------------------
// Workflow step failure / pause honesty
// ---------------------------------------------------------------------------

describe('workflow pause classification + accumulated task steps', () => {
  it('a paused pause_for_verification step (no flag) is verification, and the task run keeps every receipt', async () => {
    const workflow = createWorkflow({
      name: 'Polish Verify Gate',
      source: 'show',
      instructions: 'Sign in and open the dashboard.',
      steps: [
        { id: 'acc-1', kind: 'navigate', label: 'Open accum site', url: 'https://example.com/login' },
        { id: 'acc-2', kind: 'pause_for_verification', label: 'Complete verification' },
      ],
    });
    recorder.replay.mockImplementation(async (
      steps: Array<{ kind: string }>,
      opts?: { onStep?: (index: number, step: never, status: 'ok' | 'paused' | 'failed', note?: string) => void },
    ) => {
      opts?.onStep?.(0, steps[0] as never, 'ok');
      opts?.onStep?.(1, steps[1] as never, 'paused', 'Complete the human verification challenge');
      return {
        ok: false, completedCount: 1,
        pausedReason: 'Complete the human verification challenge',
        logs: ['paused at verification'],
      };
    });

    const direct = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: conv('polish-wf-direct'),
      userText: 'run the Polish Verify Gate workflow',
    });
    expect(direct.status).toBe('paused');
    expect(direct.pauseKind).toBe('verification');
    expect(direct.pausedForVerification).toBe(true);
    expect(direct.pausedForSecret).toBeFalsy();

    const c = conv('polish-wf-task');
    const run = makeRun(c, 'msg-wf-accum', { workflowId: workflow.id, workflowName: workflow.name });
    const finished = await executeTaskRun(run.id, { userText: 'run the Polish Verify Gate workflow', userMessageId: 'msg-wf-accum' });
    expect(finished).toMatchObject({ status: 'failed', code: 'verification_required' });
    const labels = (finished?.steps ?? []).map((s) => s.label);
    expect(labels.some((l) => l.includes('Open accum site'))).toBe(true);
    expect(labels.some((l) => l.includes('Complete verification'))).toBe(true);
  });

  it('scrubSecretText redacts quoted secret values but preserves {{params}}', () => {
    const out = scrubSecretText('password: "hunter 2 phrase" and token=\'abc def\' password="{{password}}"');
    expect(out).not.toContain('hunter');
    expect(out).not.toContain('abc def');
    expect(out).toContain('password=[redacted]');
    expect(out).toContain('password={{password}}');
  });
});