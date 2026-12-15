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
  deriveCuaTaskForRun,
  finalizeTaskRun,
  getActiveTaskRun,
  getTaskRun,
  listTaskRuns,
} from '../server/taskRuns';
import { resolveSchedule } from '../server/schedule';
import { DEFAULT_STALE_TTL_MS, nextRunFor, stalenessDecision } from '../server/schedulePolicy';
import { createWorkflow, deleteWorkflow, getWorkflow, resolveWorkflowExecution } from '../server/workflows';
import type { TaskRun } from '../shared/types';

vi.setConfig({ testTimeout: 20000 });

let seq = 0;
const conv = (prefix: string) => { seq += 1; return `${prefix}-${seq}`; };
const trackedRuns: string[] = [];
const trackedWorkflows: string[] = [];
function makeRun(conversationId: string, userMessageId: string): TaskRun {
  const run = createTaskRun({ conversationId, userMessageId });
  trackedRuns.push(run.id);
  return run;
}
function rawInsertRun(id: string, conversationId: string, status: string, createdAt: string): void {
  db.prepare(`
    INSERT INTO task_runs (id, conversationId, status, createdAt, updatedAt, startedAt, userMessageId)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId, status, createdAt, createdAt, createdAt, `msg-${id}`);
}
function makeWorkflow(input: Parameters<typeof createWorkflow>[0]) {
  const wf = createWorkflow(input);
  trackedWorkflows.push(wf.id);
  return wf;
}

beforeEach(() => {
  setComputerUseEmergencyStopped(false);
  recorder.replay.mockReset();
});

afterEach(() => {
  for (const id of trackedRuns.splice(0)) {
    try { finalizeTaskRun(id, { status: 'failed', error: 'test cleanup' }); } catch { /* already terminal */ }
  }
  for (const id of trackedWorkflows.splice(0)) {
    try { deleteWorkflow(id); } catch { /* already gone */ }
  }
});

describe('concurrent task-run starts (round 2)', () => {
  it('24 racing claims produce exactly one winner; the rest are typed conflicts naming it', async () => {
    const c = conv('polish2-race');
    const attempts = Array.from({ length: 24 }, (_, i) => i);
    const results = await Promise.allSettled(
      attempts.map((i) => Promise.resolve().then(() => createTaskRun({
        conversationId: c,
        userMessageId: `msg-race-${i}`,
      }))),
    );
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<TaskRun> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(23);
    const winner = fulfilled[0].value;
    trackedRuns.push(winner.id);
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(TaskRunConflictError);
      expect((r.reason as TaskRunConflictError).code).toBe('task_run_active');
      expect((r.reason as TaskRunConflictError).activeRun?.id).toBe(winner.id);
    }
    expect(getActiveTaskRun(c)?.id).toBe(winner.id);
    expect(listTaskRuns(c, 50).filter((r) => r.status === 'running')).toHaveLength(1);
    expect(() => rawInsertRun('race-raw-dup', c, 'running', new Date().toISOString()))
      .toThrowError(/unique|constraint/i);
  });
});

describe('staleness TTL exact-ms boundary (round 2)', () => {
  const NOW = new Date('2026-12-14T12:00:00.000Z');
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

  it('age == TTL runs and age == TTL + 1ms skips, for every kind default', () => {
    for (const [kind, ttl] of Object.entries(DEFAULT_STALE_TTL_MS)) {
      expect(stalenessDecision({ kind, scheduledForIso: ago(ttl), now: NOW }))
        .toMatchObject({ action: 'run', ageMs: ttl, ttlMs: ttl });
      expect(stalenessDecision({ kind, scheduledForIso: ago(ttl + 1), now: NOW }))
        .toMatchObject({ action: 'skip_stale', ageMs: ttl + 1, ttlMs: ttl });
      expect(stalenessDecision({ kind, scheduledForIso: ago(ttl - 1), now: NOW }))
        .toMatchObject({ action: 'run', ageMs: ttl - 1, ttlMs: ttl });
    }
  });
});

describe('resume walk cycles (round 2)', () => {
  it('A<->B cycle terminates with A goal as Original goal and B note as Latest user note', () => {
    const c = conv('polish2-cycle');
    saveMessage({ id: 'msg-p2-cycle-goal', conversationId: c, role: 'user', content: 'Original shelves goal: sort the archive boxes', createdAt: new Date().toISOString() });
    saveMessage({ id: 'msg-p2-cycle-note', conversationId: c, role: 'user', content: 'Resume note: start with the top shelf only', createdAt: new Date().toISOString() });
    const a = makeRun(c, 'msg-p2-cycle-goal');
    finalizeTaskRun(a.id, { status: 'failed', error: 'boom' });
    const b = createResumedTaskRun(a, 'msg-p2-cycle-note');
    trackedRuns.push(b.id);
    finalizeTaskRun(b.id, { status: 'failed', error: 'boom again' });
    db.prepare('UPDATE task_runs SET resumedFrom = ? WHERE id = ?').run(b.id, a.id);

    const prompt = buildTaskResumePrompt(getTaskRun(b.id)!);
    expect(prompt).toContain('Original goal:\nOriginal shelves goal: sort the archive boxes');
    expect(prompt).toContain('Latest user note:\nResume note: start with the top shelf only');
    expect(deriveCuaTaskForRun(getTaskRun(b.id)!)).toEqual({ isCua: false, task: '' });
  });

  it('self-loop terminates, keeps its own goal, and never derives CUA from a cyclic chain', () => {
    const c = conv('polish2-selfloop');
    saveMessage({ id: 'msg-p2-self-goal', conversationId: c, role: 'user', content: '/cua tidy the shelves please', createdAt: new Date().toISOString() });
    const run = makeRun(c, 'msg-p2-self-goal');
    finalizeTaskRun(run.id, { status: 'failed', error: 'boom' });
    db.prepare('UPDATE task_runs SET resumedFrom = ? WHERE id = ?').run(run.id, run.id);

    const stored = getTaskRun(run.id)!;
    expect(deriveCuaTaskForRun(stored)).toEqual({ isCua: false, task: '' });
    const prompt = buildTaskResumePrompt(stored);
    expect(prompt).toContain('Original goal:\n/cua tidy the shelves please');
  });

  it('acyclic chain C->B->A still resolves to the true original goal', () => {
    const c = conv('polish2-chain');
    saveMessage({ id: 'msg-p2-chain-goal', conversationId: c, role: 'user', content: 'Paint the fence on the hill', createdAt: new Date().toISOString() });
    saveMessage({ id: 'msg-p2-chain-note', conversationId: c, role: 'user', content: 'Second attempt note: use the blue paint', createdAt: new Date().toISOString() });
    const a = makeRun(c, 'msg-p2-chain-goal');
    finalizeTaskRun(a.id, { status: 'failed', error: 'boom' });
    const b = createResumedTaskRun(a, 'msg-p2-chain-goal');
    trackedRuns.push(b.id);
    finalizeTaskRun(b.id, { status: 'failed', error: 'boom' });
    const cc = createResumedTaskRun(b, 'msg-p2-chain-note');
    trackedRuns.push(cc.id);
    finalizeTaskRun(cc.id, { status: 'failed', error: 'boom' });

    const prompt = buildTaskResumePrompt(getTaskRun(cc.id)!);
    expect(prompt).toContain('Original goal:\nPaint the fence on the hill');
    expect(prompt).toContain('Latest user note:\nSecond attempt note: use the blue paint');
  });
});

describe('checkpoint secret scrubbing persistence (round 2)', () => {
  it('JSON-quoted secrets, quoted Bearer tokens and secret-shaped step ids never persist', () => {
    const run = makeRun(conv('polish2-scrub'), 'msg-p2-scrub-1');
    checkpointTaskRunSteps(run.id, [
      {
        id: 'token=idsecretword99', tool: 'terminal', status: 'done', durationMs: 7,
        label: '{"password": "jsonsecretword phrase", "api_key": "apikeysecretword"}',
        output: 'RAWOUTPUTSECRET', detail: 'raw detail secret',
      } as never,
      {
        id: 's2', tool: 'browse_page', status: 'running',
        label: 'Authorization Bearer "alpha bravosecretword end"',
      },
      {
        id: 's3', tool: 'browse_page', status: 'error',
        label: "api_key = 'apikeyquotedsecret phrase' failed",
      },
    ], { force: true });

    const raw = db.prepare('SELECT stepsJson FROM task_runs WHERE id = ?').get(run.id) as { stepsJson: string };
    for (const secret of ['idsecretword99', 'jsonsecretword', 'apikeysecretword', 'bravosecretword', 'apikeyquotedsecret', 'RAWOUTPUTSECRET', 'raw detail secret']) {
      expect(raw.stepsJson).not.toContain(secret);
    }
    const stored = getTaskRun(run.id);
    const json = JSON.stringify(stored?.steps ?? []);
    for (const secret of ['idsecretword99', 'jsonsecretword', 'bravosecretword']) {
      expect(json).not.toContain(secret);
    }
    expect(stored?.steps?.[0].id).toBe('token=[redacted]');
    expect(stored?.steps?.[0].label).toContain('password=[redacted]');
    expect(stored?.steps?.[1].label).not.toContain('bravosecretword');
    expect(stored?.steps?.[0]).toMatchObject({ status: 'done', durationMs: 7 });
  });

  it('finalizeTaskRun sanitizes secret-shaped steps on the terminal write too', () => {
    const run = makeRun(conv('polish2-finscrub'), 'msg-p2-scrub-2');
    const finished = finalizeTaskRun(run.id, {
      status: 'failed', error: 'done',
      steps: [{
        id: 'secret=finalsecretword', tool: 'terminal', status: 'error',
        label: '{"token": "finaltokensecretword"}',
      } as never],
    });
    const raw = db.prepare('SELECT stepsJson FROM task_runs WHERE id = ?').get(run.id) as { stepsJson: string };
    expect(raw.stepsJson).not.toContain('finalsecretword');
    expect(raw.stepsJson).not.toContain('finaltokensecretword');
    expect(finished?.steps?.[0].id).toBe('secret=[redacted]');
    expect(finished?.steps?.[0].label).toContain('token=[redacted]');
  });

  it('workflow step ids are scrubbed before persist', () => {
    const wf = makeWorkflow({
      name: 'Polish2 Step Scrub',
      instructions: 'Do the polish2 step scrub thing.',
      steps: [{ id: 'token=wfstepsecretword', kind: 'agent_note', label: 'A harmless note' }],
    });
    const stored = getWorkflow(wf.id);
    expect(JSON.stringify(stored?.steps ?? [])).not.toContain('wfstepsecretword');
    expect(stored?.steps?.[0].id).toBe('token=[redacted]');
  });
});

describe('schedule cadence after long work (round 2)', () => {
  const ANCHOR = '2026-01-01T00:00:00.000Z';
  const anchorMs = Date.parse(ANCHOR);
  const PERIOD = 15 * 60 * 1000;

  it('next run stays on the anchor grid after work spanning multiple periods', () => {
    const finish = new Date(anchorMs + 47 * 60 * 1000);
    const resolved = resolveSchedule('interval:15m', finish, ANCHOR)!;
    expect(resolved.nextRunAt).toBe(new Date(anchorMs + 60 * 60 * 1000).toISOString());
    expect((Date.parse(resolved.nextRunAt) - anchorMs) % PERIOD).toBe(0);
    expect(Date.parse(resolved.nextRunAt) - finish.getTime()).toBe(13 * 60 * 1000);

    const slotAnchor = new Date(anchorMs + 15 * 60 * 1000).toISOString();
    expect(resolveSchedule('interval:15m', finish, slotAnchor)!.nextRunAt).toBe(resolved.nextRunAt);
    expect(nextRunFor('interval:15m', finish, ANCHOR)?.nextRunAt).toBe(resolved.nextRunAt);
  });

  it('finish exactly on a slot skips to the following slot; 1ms before takes that slot', () => {
    const onSlot = new Date(anchorMs + 45 * 60 * 1000);
    expect(resolveSchedule('interval:15m', onSlot, ANCHOR)!.nextRunAt)
      .toBe(new Date(anchorMs + 60 * 60 * 1000).toISOString());
    const beforeSlot = new Date(anchorMs + 45 * 60 * 1000 - 1);
    expect(resolveSchedule('interval:15m', beforeSlot, ANCHOR)!.nextRunAt)
      .toBe(onSlot.toISOString());
  });

  it('invalid now / non-string rule resolve to null instead of throwing', () => {
    expect(resolveSchedule('daily:09:00', new Date('bogus'))).toBeNull();
    expect(resolveSchedule('interval:15m', new Date('bogus'), ANCHOR)).toBeNull();
    expect(resolveSchedule(undefined as never, new Date(anchorMs))).toBeNull();
    expect(nextRunFor('daily:09:00', new Date('bogus'))).toBeNull();
  });
});

describe('leap-date traversal (round 2)', () => {
  const parts = (iso: string) => {
    const d = new Date(iso);
    return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()];
  };

  it('daily crosses Feb 29 in a leap year and Mar 1 in a non-leap year', () => {
    expect(parts(resolveSchedule('daily:09:00', new Date(2024, 1, 28, 10, 0))!.nextRunAt)).toEqual([2024, 1, 29, 9, 0]);
    expect(parts(resolveSchedule('daily:09:00', new Date(2024, 1, 29, 8, 0))!.nextRunAt)).toEqual([2024, 1, 29, 9, 0]);
    expect(parts(resolveSchedule('daily:09:00', new Date(2024, 1, 29, 9, 0))!.nextRunAt)).toEqual([2024, 2, 1, 9, 0]);
    expect(parts(resolveSchedule('daily:09:00', new Date(2026, 1, 28, 10, 0))!.nextRunAt)).toEqual([2026, 2, 1, 9, 0]);
  });

  it('weekly Thursday lands on Feb 29, then the following Thursday', () => {
    expect(new Date(2024, 1, 29).getDay()).toBe(4);
    expect(parts(resolveSchedule('weekly:thu:09:00', new Date(2024, 1, 28, 10, 0))!.nextRunAt)).toEqual([2024, 1, 29, 9, 0]);
    expect(parts(resolveSchedule('weekly:thursday:09:00', new Date(2024, 1, 29, 10, 0))!.nextRunAt)).toEqual([2024, 2, 7, 9, 0]);
  });
});

describe('DST nonexistent / ambiguous wall times (America/New_York subprocess)', () => {
  it('nonexistent 02:30 rolls forward to 03:30 EDT and stays strictly future; ambiguous 01:30 takes the first occurrence', () => {
    const schedUrl = new URL('../server/schedule.ts', import.meta.url).href;
    const script = `
      const m = await import(${JSON.stringify(schedUrl)});
      const cases = {
        springBeforeGapDaily0230: ['daily:02:30', new Date(2026, 2, 8, 1, 0, 0)],
        springAfterGapDaily0230: ['daily:02:30', new Date(2026, 2, 8, 3, 15, 0)],
        springWeeklySun0230: ['weekly:sun:02:30', new Date(2026, 2, 7, 12, 0, 0)],
        fallBeforeRepeatDaily0130: ['daily:01:30', new Date(2026, 10, 1, 0, 30, 0)],
        fallFirst0130Daily0130: ['daily:01:30', new Date(2026, 10, 1, 1, 15, 0)],
      };
      const out = {};
      for (const [k, [rule, now]] of Object.entries(cases)) {
        out[k] = { now: now.toISOString(), next: m.resolveSchedule(rule, now).nextRunAt };
      }
      console.log(JSON.stringify(out));
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 30000,
      env: { ...process.env, TZ: 'America/New_York' },
    });
    expect(child.status, child.stderr).toBe(0);
    const out = JSON.parse(child.stdout.trim()) as Record<string, { now: string; next: string }>;
    for (const c of Object.values(out)) {
      expect(Date.parse(c.next)).toBeGreaterThan(Date.parse(c.now));
    }
    expect(out.springBeforeGapDaily0230.next).toBe('2026-03-08T07:30:00.000Z');
    expect(out.springAfterGapDaily0230.next).toBe('2026-03-08T07:30:00.000Z');
    expect(out.springWeeklySun0230.next).toBe('2026-03-08T07:30:00.000Z');
    expect(out.fallBeforeRepeatDaily0130.next).toBe('2026-11-01T05:30:00.000Z');
    expect(out.fallFirst0130Daily0130.next).toBe('2026-11-01T05:30:00.000Z');
  });
});

describe('workflow resolution ambiguity honesty (round 2)', () => {
  it('identical fuzzy scores with full coverage resolve ambiguous, never the tie-broken first', () => {
    const instructions = 'Clean the zephyr harbor shelves and sort the cleanup boxes.';
    const a = makeWorkflow({ name: 'Zephyr Harbor Cleanup Alpha', description: 'Zephyr harbor cleanup shelves task', instructions });
    const b = makeWorkflow({ name: 'Zephyr Harbor Cleanup Beta', description: 'Zephyr harbor cleanup shelves task', instructions });
    const resolution = resolveWorkflowExecution('run the Zephyr Harbor Cleanup workflow');
    expect(resolution.kind).toBe('ambiguous');
    if (resolution.kind === 'ambiguous') {
      expect(new Set(resolution.candidates.map((c) => c.id))).toEqual(new Set([a.id, b.id]));
      expect(resolution.scores).toHaveLength(2);
      expect(Math.abs(resolution.scores[0] - resolution.scores[1])).toBe(0);
      expect(resolution.scores[0]).toBeGreaterThan(0);
    }
  });

  it('two workflows sharing the exact name resolve ambiguous with both candidates', () => {
    const a = makeWorkflow({ name: 'Zephyr Daily Cleanup', instructions: 'Clean up workspace A.' });
    const b = makeWorkflow({ name: 'Zephyr Daily Cleanup', instructions: 'Clean up workspace B.' });
    const resolution = resolveWorkflowExecution('run the Zephyr Daily Cleanup workflow');
    expect(resolution.kind).toBe('ambiguous');
    if (resolution.kind === 'ambiguous') {
      expect(new Set(resolution.candidates.map((c) => c.id))).toEqual(new Set([a.id, b.id]));
    }
  });

  it('a single clear winner resolves exact; a low-coverage query resolves none', () => {
    const wf = makeWorkflow({
      name: 'Zephyr Lantern Report',
      description: 'Compile the zephyr lantern report pack',
      instructions: 'Compile the zephyr lantern report and summarise the lantern figures.',
    });
    const clear = resolveWorkflowExecution('run the Zephyr Lantern workflow');
    expect(clear.kind).toBe('exact');
    if (clear.kind === 'exact') expect(clear.workflow.id).toBe(wf.id);

    const lowCoverage = resolveWorkflowExecution('run the Zephyr Lantern Missingword Otherword Extraa workflow');
    expect(lowCoverage.kind).toBe('none');
  });
});