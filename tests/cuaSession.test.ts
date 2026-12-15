import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const driver = vi.hoisted(() => ({ runCuaDriver: vi.fn() }));
vi.mock('../server/cuaDriver.ts', () => ({
  runCuaDriver: driver.runCuaDriver,
  CUA_DRIVER_ACTIONS: [
    'capabilities', 'open_editor', 'screenshot', 'ocr_screen', 'active_window',
    'list_windows', 'list_workspaces', 'move', 'click', 'double_click', 'type', 'key', 'scroll',
  ],
}));

import * as core from '../server/markCoreClient';
import { MarkCoreTaskIncompleteError } from '../server/markCoreClient';
import { app } from '../server/index';
import {
  db as serverDb,
  getMessages,
  getPreferences,
  listComputerUseLogs,
  saveMessage,
  updatePreferences,
} from '../server/db';
import { isComputerUseAborted, resetComputerUseAbort } from '../server/computerUse';
import {
  abortAllCuaSessions,
  beginCuaSession,
  cuaGateState,
  evaluateCuaGate,
  executeCuaAction,
  getCuaStatus,
  hasActiveCuaSession,
  isSensitiveWriteAllowed,
  parseCuaCommand,
  parseCuaTask,
  revokeCuaSessionForRun,
  sanitizeCuaPayload,
} from '../server/cuaSession';
import {
  createResumedTaskRun,
  createTaskRun,
  deriveCuaTaskForRun,
  finalizeTaskRun,
  getTaskRun,
} from '../server/taskRuns';
import type { TaskRun } from '../shared/types';

vi.setConfig({ testTimeout: 20000 });

function setHostAllowed(on: boolean) {
  updatePreferences({
    hostControlAllowed: on,
    fullAccess: false,
    computerUseMode: on ? 'host' : 'microvm',
  });
}

// listComputerUseLogs orders by created_at DESC only, so same-ms ties are
// unordered and a plain find() can return an older log. Tests that need the
// log from one specific action snapshot ids first (cuaLogIds) and pass them
// as exclusions, so the single new entry is found regardless of tie order.
function cuaLogIds(): ReadonlySet<string> {
  return new Set(listComputerUseLogs(50).map((entry) => entry.id));
}

function latestCuaLog(excludeIds?: ReadonlySet<string>) {
  return listComputerUseLogs(50).find((entry) =>
    String(entry.action).startsWith('cua:') && !excludeIds?.has(entry.id));
}

describe('parseCuaCommand', () => {
  it('parses the exact literal command and its task', () => {
    expect(parseCuaCommand('/cua open Spotify')).toEqual({ isCua: true, task: 'open Spotify' });
    expect(parseCuaCommand('  /cua   spaced task  ')).toEqual({ isCua: true, task: 'spaced task' });
    expect(parseCuaCommand('/cua')).toEqual({ isCua: true, task: '' });
  });

  it('rejects lookalikes and non-strings', () => {
    expect(parseCuaCommand('/cuafoo bar').isCua).toBe(false);
    expect(parseCuaCommand('please /cua do it').isCua).toBe(false);
    expect(parseCuaCommand('').isCua).toBe(false);
    expect(parseCuaCommand(undefined).isCua).toBe(false);
    expect(parseCuaCommand(42).isCua).toBe(false);
  });
});

describe('evaluateCuaGate', () => {
  const base = { hostControlAllowed: true, aborted: false };

  it('passes non-cua content through untouched', () => {
    expect(evaluateCuaGate({ content: 'hello', mode: 'chat', hostControlAllowed: false, aborted: true }))
      .toEqual({ isCua: false });
  });

  it('requires a non-empty task', () => {
    const result = evaluateCuaGate({ content: '/cua', mode: 'task', ...base });
    expect(result).toMatchObject({ isCua: true, gateError: { status: 400, code: 'cua_task_required' } });
  });

  it('rejects non-task /cua sends', () => {
    for (const mode of ['chat', undefined, null] as const) {
      const result = evaluateCuaGate({ content: '/cua do it', mode, ...base });
      expect(result).toMatchObject({ isCua: true, gateError: { status: 400, code: 'cua_requires_task' } });
    }
  });

  it('requires host permission and no Emergency Stop', () => {
    expect(evaluateCuaGate({ content: '/cua do it', mode: 'task', hostControlAllowed: false, aborted: false }))
      .toMatchObject({ gateError: { status: 403, code: 'host_control_disabled' } });
    expect(evaluateCuaGate({ content: '/cua do it', mode: 'task', hostControlAllowed: true, aborted: true }))
      .toMatchObject({ gateError: { status: 409, code: 'cua_aborted' } });
    expect(evaluateCuaGate({ content: '/cua do it', mode: 'task', ...base }))
      .toEqual({ isCua: true, task: 'do it' });
  });

  it('routes explicit /cua browser tasks to the ordinary task surface', () => {
    const browserTask = '/cua open firecrawl.dev in the zen browser and sign in via google';
    const task = 'open firecrawl.dev in the zen browser and sign in via google';
    expect(parseCuaTask(browserTask)).toEqual({ isCua: false, task, explicit: true });
    // No Host Control / Emergency Stop gate of its own, in either send mode.
    expect(evaluateCuaGate({ content: browserTask, mode: 'task', hostControlAllowed: false, aborted: true }))
      .toEqual({ isCua: false });
    expect(evaluateCuaGate({ content: browserTask, mode: 'chat', ...base }))
      .toEqual({ isCua: false });
  });
});

describe('implicit desktop requests (parseCuaTask/evaluateCuaGate)', () => {
  const base = { hostControlAllowed: true, aborted: false };
  const natural = 'Open Spotify on my computer and play my Liked Songs';

  it('recognizes natural requests verbatim and keeps /cua explicit', () => {
    expect(parseCuaTask(natural)).toEqual({ isCua: true, task: natural, explicit: false });
    expect(parseCuaTask(`  ${natural}  `)).toEqual({ isCua: true, task: natural, explicit: false });
    expect(parseCuaTask('/cua open Spotify')).toEqual({ isCua: true, task: 'open Spotify', explicit: true });
    expect(parseCuaTask('/cua')).toEqual({ isCua: false, task: '', explicit: true });
    expect(parseCuaTask('Write a summary of the reports')).toEqual({ isCua: false, task: '', explicit: false });
    expect(parseCuaTask(42)).toEqual({ isCua: false, task: '', explicit: false });
  });

  it('admits only direct task-mode sends, under the same host/stop gates as /cua', () => {
    expect(evaluateCuaGate({ content: natural, mode: 'task', ...base }))
      .toEqual({ isCua: true, task: natural });

    // Ordinary turns are untouched: no privilege, and no rejection either.
    for (const mode of ['chat', undefined, null] as const) {
      expect(evaluateCuaGate({ content: natural, mode, ...base })).toEqual({ isCua: false });
    }
    expect(evaluateCuaGate({ content: 'Write a summary of the reports', mode: 'task', hostControlAllowed: false, aborted: true }))
      .toEqual({ isCua: false });

    // Direct typed task text qualifies even when sent while replying; only
    // the typed body is classified (the quoted target is never read here).
    expect(evaluateCuaGate({ content: natural, mode: 'task', replyToMessageId: 'msg-parent', ...base }))
      .toEqual({ isCua: true, task: natural });
    expect(evaluateCuaGate({ content: 'Write a summary of the reports', mode: 'task', replyToMessageId: 'msg-parent', ...base }))
      .toEqual({ isCua: false });
    expect(evaluateCuaGate({ content: '/cua open Spotify', mode: 'task', replyToMessageId: 'msg-parent', ...base }))
      .toEqual({ isCua: true, task: 'open Spotify' });

    expect(evaluateCuaGate({ content: natural, mode: 'task', hostControlAllowed: false, aborted: false }))
      .toMatchObject({ isCua: true, gateError: { status: 403, code: 'host_control_disabled' } });
    expect(evaluateCuaGate({ content: natural, mode: 'task', hostControlAllowed: true, aborted: true }))
      .toMatchObject({ isCua: true, gateError: { status: 409, code: 'cua_aborted' } });
  });
});

describe('sanitizeCuaPayload', () => {
  it('strips every scope-widening key the model might supply', () => {
    const payload = sanitizeCuaPayload({
      action: 'click',
      x: 10,
      text: 'kept for the driver, never for logs',
      mode: 'host',
      hostControlAllowed: true,
      fullAccess: true,
      cua: true,
      cuaToken: 'model-guessed-token',
      token: 'also-guessed',
      taskRunId: 'forged-run',
      runId: 'victim-run',
      scopeId: 'victim-scope',
    });
    expect(payload).toEqual({ action: 'click', x: 10, text: 'kept for the driver, never for logs' });
  });

  it('open_editor takes no arguments at the scoped endpoint', () => {
    expect(sanitizeCuaPayload({
      action: 'open_editor',
      path: '/etc/whatever',
      text: 'seeded content',
      windowId: 'victim-window',
      pid: 4242,
      runId: 'victim-run',
    })).toEqual({ action: 'open_editor' });
  });

  it('denies internal-only and unknown actions at sanitize time', () => {
    expect(sanitizeCuaPayload({ action: 'close_editor' })).toBeNull();
    expect(sanitizeCuaPayload({ action: 'snapshot' })).toBeNull();
    expect(sanitizeCuaPayload({ action: 'launch_app' })).toBeNull();
    expect(sanitizeCuaPayload({ action: 'bogus_action' })).toBeNull();
    expect(sanitizeCuaPayload({ action: 'CLOSE_EDITOR' })).toBeNull();
  });

  it('scroll requires integer x, y, dx, dy in [-100, 100] and forwards nothing else', () => {
    expect(sanitizeCuaPayload({ action: 'scroll', x: 0, y: 0, dx: 0, dy: 0 }))
      .toEqual({ action: 'scroll', x: 0, y: 0, dx: 0, dy: 0 });
    expect(sanitizeCuaPayload({ action: 'scroll', x: 10, y: 20, dx: -100, dy: 100, deltaY: 999, text: 'ignored' }))
      .toEqual({ action: 'scroll', x: 10, y: 20, dx: -100, dy: 100 });

    const invalid: unknown[] = [
      { action: 'scroll', x: 1, y: 2, dx: 0 },                    // no dy (no default)
      { action: 'scroll', x: 1, y: 2, dy: 0 },                    // no dx
      { action: 'scroll', y: 2, dx: 0, dy: 0 },                   // no x
      { action: 'scroll', x: 1, dx: 0, dy: 0 },                   // no y
      { action: 'scroll', x: 1, y: 2, dx: 0, deltaY: -3 },        // alias is not dy
      { action: 'scroll', x: 1, y: 2, dx: 101, dy: 0 },
      { action: 'scroll', x: 1, y: 2, dx: 0, dy: -101 },
      { action: 'scroll', x: 1, y: 2, dx: 1.5, dy: 0 },
      { action: 'scroll', x: 1, y: 2, dx: 0, dy: '3' },
      { action: 'scroll', x: 10.5, y: 2, dx: 0, dy: 0 },
      { action: 'scroll', x: 1, y: 2, dx: true, dy: 0 },
      { action: 'scroll', x: 1, y: 2, dx: 0, dy: null },
    ];
    for (const body of invalid) expect(sanitizeCuaPayload(body)).toBeNull();
  });

  it('requires a non-empty string action', () => {
    expect(sanitizeCuaPayload({})).toBeNull();
    expect(sanitizeCuaPayload({ action: '  ' })).toBeNull();
    expect(sanitizeCuaPayload({ action: 7 })).toBeNull();
    expect(sanitizeCuaPayload(null)).toBeNull();
    expect(sanitizeCuaPayload(['click'])).toBeNull();
  });
});

describe('cua sessions and executeCuaAction', () => {
  afterEach(() => {
    abortAllCuaSessions();
    resetComputerUseAbort();
    setHostAllowed(false);
    driver.runCuaDriver.mockReset();
  });

  it('registers one live token per run, replaces on re-begin, and revokes idempotently', () => {
    const first = beginCuaSession({ runId: 'run-unit-1', conversationId: 'conv-unit' });
    expect(hasActiveCuaSession('run-unit-1')).toBe(true);
    const second = beginCuaSession({ runId: 'run-unit-1', conversationId: 'conv-unit' });
    expect(second.token).not.toBe(first.token);
    expect(first.signal.aborted).toBe(true);
    second.revoke();
    second.revoke();
    expect(hasActiveCuaSession('run-unit-1')).toBe(false);
    first.revoke();
  });

  it('propagates the task signal into the session signal', () => {
    const task = new AbortController();
    const handle = beginCuaSession({ runId: 'run-unit-2', conversationId: 'conv-unit', taskSignal: task.signal });
    task.abort();
    expect(handle.signal.aborted).toBe(true);
    handle.revoke();
  });

  it('rejects missing and unknown tokens without calling the driver', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    for (const token of [undefined, null, '', 'not-a-real-token']) {
      const outcome = await executeCuaAction({ token, body: { action: 'click' } });
      expect(outcome.status).toBe(401);
      expect(outcome.body).toMatchObject({ ok: false, code: 'cua_unauthorized' });
    }
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
  });

  it('executes with a sanitized payload + session signal and audits action/status only', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true, width: 800 });
    const handle = beginCuaSession({ runId: 'run-unit-3', conversationId: 'conv-unit' });
    const logIdsBefore = cuaLogIds();

    const outcome = await executeCuaAction({
      token: handle.token,
      body: {
        action: 'type',
        text: 'SECRET_TYPED_TEXT',
        hostControlAllowed: true,
        cuaToken: 'forged',
        screenshotBase64: 'SECRET_IMAGE',
      },
    });
    expect(outcome.status).toBe(200);
    expect(outcome.body).toMatchObject({ ok: true, width: 800 });

    const [payload, signal, scopeRunId] = driver.runCuaDriver.mock.calls.at(-1) as unknown as [Record<string, unknown>, AbortSignal, string];
    expect(payload).toEqual({ action: 'type', text: 'SECRET_TYPED_TEXT', screenshotBase64: 'SECRET_IMAGE' });
    expect(signal).toBe(handle.signal);
    // Trusted scope is the session's own run, passed as the third argument.
    expect(scopeRunId).toBe('run-unit-3');

    const log = latestCuaLog(logIdsBefore);
    expect(log?.action).toBe('cua:type');
    expect(log?.detailJson).toBe(JSON.stringify({ action: 'type' }));
    expect(log?.detailJson).not.toContain('SECRET_TYPED_TEXT');
    expect(log?.detailJson).not.toContain('SECRET_IMAGE');
    expect(log?.detailJson).not.toContain(handle.token);
    expect(log?.resultSummary).toBe('ok');
    handle.revoke();
  });

  it('revoked tokens stop working immediately', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-unit-4', conversationId: 'conv-unit' });
    handle.revoke();
    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'click' } });
    expect(outcome.status).toBe(401);
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
  });

  it('re-checks host permission at execution time', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-unit-5', conversationId: 'conv-unit' });
    setHostAllowed(false);
    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'click' } });
    expect(outcome.status).toBe(403);
    expect(outcome.body).toMatchObject({ code: 'host_control_disabled' });
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
    handle.revoke();
  });

  it('never echoes driver exception text back or into the audit log', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockRejectedValue(new Error('boom SECRET_DRIVER_TEXT'));
    const handle = beginCuaSession({ runId: 'run-unit-6', conversationId: 'conv-unit' });
    const logIdsBefore = cuaLogIds();
    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'click' } });
    expect(outcome.status).toBe(502);
    expect(JSON.stringify(outcome.body)).not.toContain('SECRET_DRIVER_TEXT');
    expect(latestCuaLog(logIdsBefore)?.resultSummary).toContain('cua_driver_error');
    expect(latestCuaLog(logIdsBefore)?.detailJson).not.toContain('SECRET_DRIVER_TEXT');
    handle.revoke();
  });

  it('open_editor is allowed scoped, argument-free, and confined to the session run', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true, windowId: 'editor-window-1' });
    const handle = beginCuaSession({ runId: 'run-unit-editor', conversationId: 'conv-unit' });

    const outcome = await executeCuaAction({
      token: handle.token,
      body: {
        action: 'open_editor',
        path: '/victim/file',
        text: 'must not be forwarded',
        runId: 'some-other-task-run',
        windowId: 'victim-window',
      },
    });
    expect(outcome.status).toBe(200);
    const [payload, , scopeRunId] = driver.runCuaDriver.mock.calls.at(-1) as unknown as [Record<string, unknown>, AbortSignal, string];
    expect(payload).toEqual({ action: 'open_editor' });
    expect(scopeRunId).toBe('run-unit-editor');
    handle.revoke();
  });

  it('Emergency Stop aborts an in-flight driver operation via the session signal', async () => {
    setHostAllowed(true);
    let sawAbort = false;
    driver.runCuaDriver.mockImplementation((_payload: unknown, signal?: AbortSignal) => new Promise((resolve) => {
      signal?.addEventListener('abort', () => {
        sawAbort = true;
        resolve({ ok: false, code: 'aborted', error: 'CUA operation aborted' });
      }, { once: true });
    }));
    const handle = beginCuaSession({ runId: 'run-unit-inflight', conversationId: 'conv-unit' });

    const pending = executeCuaAction({ token: handle.token, body: { action: 'click', x: 1, y: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(driver.runCuaDriver).toHaveBeenCalledTimes(1);
    expect(sawAbort).toBe(false);

    abortAllCuaSessions();
    const outcome = await pending;
    expect(sawAbort).toBe(true);
    expect(outcome.body).toMatchObject({ ok: false, code: 'aborted' });
    handle.revoke();
  });

  it('valid token cannot reach internal-only or unknown actions; driver is never called', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-unit-forbidden', conversationId: 'conv-unit' });

    for (const action of ['close_editor', 'snapshot', 'launch_app', 'bogus_action', 'CLOSE_EDITOR']) {
      const outcome = await executeCuaAction({
        token: handle.token,
        body: { action, runId: 'victim-run', text: 'must not reach the driver' },
      });
      expect(outcome.status).toBe(403);
      expect(outcome.body).toMatchObject({ ok: false, code: 'cua_forbidden_action' });
    }
    expect(driver.runCuaDriver).not.toHaveBeenCalled();

    const log = listComputerUseLogs(50).find((entry) => entry.action === 'cua:close_editor');
    expect(log?.allowed).toBe(false);
    expect(log?.detailJson).toBe(JSON.stringify({ action: 'close_editor' }));
    expect(log?.resultSummary).toBe('error:cua_forbidden_action');
    handle.revoke();
  });

  it('valid scroll reaches the driver clean, scoped to the session run', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-unit-scroll', conversationId: 'conv-unit' });
    const outcome = await executeCuaAction({
      token: handle.token,
      body: { action: 'scroll', x: 12, y: 34, dx: -5, dy: 0, deltaY: 999, runId: 'victim-run' },
    });
    expect(outcome.status).toBe(200);
    const [payload, , scopeRunId] = driver.runCuaDriver.mock.calls.at(-1) as unknown as [Record<string, unknown>, AbortSignal, string];
    expect(payload).toEqual({ action: 'scroll', x: 12, y: 34, dx: -5, dy: 0 });
    expect(scopeRunId).toBe('run-unit-scroll');
    handle.revoke();
  });

  it('invalid scroll is rejected before the driver with a coded 400', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-unit-scroll-bad', conversationId: 'conv-unit' });
    const logIdsBefore = cuaLogIds();
    const outcome = await executeCuaAction({
      token: handle.token,
      body: { action: 'scroll', x: 12, y: 34, dx: 0 },
    });
    expect(outcome.status).toBe(400);
    expect(outcome.body).toMatchObject({ ok: false, code: 'cua_invalid_args' });
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
    const log = latestCuaLog(logIdsBefore);
    expect(log?.action).toBe('cua:scroll');
    expect(log?.detailJson).toBe(JSON.stringify({ action: 'scroll' }));
    expect(log?.resultSummary).toBe('error:cua_invalid_args');
    handle.revoke();
  });

  it('serializes driver execution and aborts queued actions on Emergency Stop', async () => {
    setHostAllowed(true);
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    driver.runCuaDriver.mockImplementation(async (payload: { action: string }) => {
      order.push(`start:${payload.action}`);
      if (payload.action === 'screenshot') await firstGate;
      order.push(`end:${payload.action}`);
      return { ok: true };
    });
    const handle = beginCuaSession({ runId: 'run-unit-7', conversationId: 'conv-unit' });

    const first = executeCuaAction({ token: handle.token, body: { action: 'screenshot' } });
    const second = executeCuaAction({ token: handle.token, body: { action: 'click', x: 1, y: 2 } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(['start:screenshot']);

    abortAllCuaSessions();
    releaseFirst();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome.status).toBe(200);
    expect(secondOutcome.status).toBe(409);
    expect(secondOutcome.body).toMatchObject({ code: 'cua_aborted' });
    expect(order).not.toContain('start:click');
    handle.revoke();
  });
});

describe('sensitive write context + strict host gate', () => {
  afterEach(() => {
    abortAllCuaSessions();
    resetComputerUseAbort();
    setHostAllowed(false);
    driver.runCuaDriver.mockReset();
  });

  it('allows loopback non-browser callers and refuses non-loopback ones', () => {
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: '127.0.0.1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: '::ffff:127.0.0.1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: '::1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: undefined })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: '192.168.1.20' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: {}, remoteAddress: '203.0.113.9' })).toBe(false);
  });

  it('browser context must be same-origin loopback (dev Vite origin allowed)', () => {
    const vite = { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5173' };
    expect(isSensitiveWriteAllowed({ headers: vite, remoteAddress: '127.0.0.1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:3100' }, remoteAddress: '::1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: { origin: 'http://localhost:5173' }, remoteAddress: '127.0.0.1' })).toBe(true);
    expect(isSensitiveWriteAllowed({ headers: { referer: 'http://localhost:5173/chat' }, remoteAddress: '127.0.0.1' })).toBe(true);

    expect(isSensitiveWriteAllowed({ headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, remoteAddress: '127.0.0.1' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: { 'sec-fetch-site': 'same-site', origin: 'http://localhost:5173' }, remoteAddress: '127.0.0.1' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: { 'sec-fetch-site': 'none' }, remoteAddress: '127.0.0.1' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: { 'sec-fetch-site': 'same-origin', origin: 'https://evil.example' }, remoteAddress: '127.0.0.1' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: vite, remoteAddress: '203.0.113.9' })).toBe(false);
    expect(isSensitiveWriteAllowed({ headers: { origin: 'https://evil.example' }, remoteAddress: '127.0.0.1' })).toBe(false);
  });

  it('fullAccess alone does not satisfy the strict hostControlAllowed gate', async () => {
    updatePreferences({ fullAccess: true });
    updatePreferences({ hostControlAllowed: false });
    expect(getPreferences().fullAccess).toBe(true);
    expect(getPreferences().hostControlAllowed).toBe(false);
    expect(cuaGateState().hostControlAllowed).toBe(false);
    expect(evaluateCuaGate({ content: '/cua do it', mode: 'task', ...cuaGateState() }))
      .toMatchObject({ gateError: { status: 403, code: 'host_control_disabled' } });

    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-strict-gate', conversationId: 'conv-unit' });
    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'click' } });
    expect(outcome.status).toBe(403);
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
    handle.revoke();
  });

  it('revokeCuaSessionForRun kills the token immediately and idempotently', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({ ok: true });
    const handle = beginCuaSession({ runId: 'run-revoke-early', conversationId: 'conv-unit' });
    expect(revokeCuaSessionForRun('run-revoke-early')).toBe(true);
    expect(handle.signal.aborted).toBe(true);
    expect(hasActiveCuaSession('run-revoke-early')).toBe(false);
    expect(revokeCuaSessionForRun('run-revoke-early')).toBe(false);

    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'click' } });
    expect(outcome.status).toBe(401);
    expect(driver.runCuaDriver).not.toHaveBeenCalled();
    handle.revoke();
  });
});

describe('getCuaStatus action filtering', () => {
  afterEach(() => {
    setHostAllowed(false);
    resetComputerUseAbort();
    driver.runCuaDriver.mockReset();
  });

  it('exposes only driver-implemented actions, dropping type/key without managed editing support', async () => {
    setHostAllowed(true);
    driver.runCuaDriver.mockResolvedValue({
      ok: true,
      platform: 'windows',
      actions: ['screenshot', 'type', 'key', 'click', 'scroll', 'open_editor', 'bogus_action'],
      managedEditorAvailable: false,
      managedEditor: { available: false },
    });
    const status = await getCuaStatus();
    expect(status).toMatchObject({ ok: true, platform: 'win32', hostControlAllowed: true, aborted: false });
    expect(status.actions).toEqual(['screenshot', 'click', 'scroll', 'open_editor']);
  });

  it('keeps type/key only with positive managed-editor evidence (top-level or nested)', async () => {
    driver.runCuaDriver.mockResolvedValue({
      ok: true,
      platform: 'macos',
      actions: ['type', 'key', 'screenshot'],
      managedEditorAvailable: true,
    });
    let status = await getCuaStatus();
    expect(status.platform).toBe('darwin');
    expect(status.actions).toEqual(['type', 'key', 'screenshot']);

    driver.runCuaDriver.mockResolvedValue({
      ok: true,
      data: { actions: ['key', 'screenshot'], managedEditor: { available: true } },
    });
    status = await getCuaStatus();
    expect(status.actions).toEqual(['key', 'screenshot']);
  });

  it('fails closed on type/key when no editing-support signal is present, and mirrors Wayland pixel exclusion', async () => {
    driver.runCuaDriver.mockResolvedValue({
      ok: true,
      actions: ['type', 'key', 'move', 'click', 'double_click', 'scroll', 'screenshot'],
    });
    let status = await getCuaStatus();
    expect(status.actions).toEqual(['move', 'click', 'double_click', 'scroll', 'screenshot']);

    driver.runCuaDriver.mockResolvedValue({
      ok: true,
      actions: ['move', 'click', 'scroll', 'type', 'key', 'screenshot'],
      managedEditor: { available: true, session: 'wayland' },
    });
    status = await getCuaStatus();
    expect(status.actions).toEqual(['type', 'key', 'screenshot']);
  });
});

describe('deriveCuaTaskForRun (resume derivation)', () => {
  afterEach(() => setHostAllowed(false));

  function seedRun(conv: string, content: string, opts?: { role?: 'user' | 'assistant'; replyToMessageId?: string; messageConversationId?: string }) {
    const userMessage = {
      id: `msg-${conv}-user`,
      conversationId: opts?.messageConversationId ?? conv,
      role: (opts?.role ?? 'user') as 'user' | 'assistant',
      content,
      ...(opts?.replyToMessageId ? { replyToMessageId: opts.replyToMessageId } : {}),
      createdAt: new Date().toISOString(),
    };
    saveMessage(userMessage);
    const run = createTaskRun({ conversationId: conv, userMessageId: userMessage.id });
    return { userMessage, run };
  }

  it('derives /cua from the original persisted message across a resume chain', () => {
    const conv = 'conv-cua-resume-derive';
    const { run } = seedRun(conv, '/cua organize the desktop');
    finalizeTaskRun(run.id, { status: 'interrupted', error: 'stopped' });

    const note = {
      id: 'msg-cua-resume-note',
      conversationId: conv,
      role: 'user' as const,
      content: 'just continue, mode was chat',
      createdAt: new Date().toISOString(),
    };
    saveMessage(note);
    const resumed = createResumedTaskRun(run, note.id);
    expect(deriveCuaTaskForRun(resumed)).toEqual({ isCua: true, task: 'organize the desktop' });
    finalizeTaskRun(resumed.id, { status: 'cancelled', error: 'cleanup' });
  });

  it('does not derive /cua for plain tasks', () => {
    const conv = 'conv-plain-resume-derive';
    const { run } = seedRun(conv, 'Summarize the reports');
    expect(deriveCuaTaskForRun(run)).toEqual({ isCua: false, task: '' });
    finalizeTaskRun(run.id, { status: 'cancelled', error: 'cleanup' });
  });

  it('does not derive a scoped desktop task for a /cua browser task', () => {
    const conv = 'conv-cua-browser-derive';
    const { run } = seedRun(conv, '/cua open firecrawl.dev in the zen browser and sign in via google');
    expect(deriveCuaTaskForRun(run)).toEqual({ isCua: false, task: '' });
    finalizeTaskRun(run.id, { status: 'cancelled', error: 'cleanup' });
  });

  it('starts a fresh token per resumed attempt', () => {
    const handle = beginCuaSession({ runId: 'run-resume-fresh', conversationId: 'conv-cua-resume-derive' });
    const again = beginCuaSession({ runId: 'run-resume-fresh', conversationId: 'conv-cua-resume-derive' });
    expect(again.token).not.toBe(handle.token);
    again.revoke();
  });

  it('derives an implicit desktop task from the original message across a resume chain', () => {
    const natural = 'Open Spotify on my computer and play my Liked Songs';
    const conv = 'conv-implicit-resume-derive';
    const { run } = seedRun(conv, natural);
    finalizeTaskRun(run.id, { status: 'interrupted', error: 'stopped' });

    const note = {
      id: 'msg-implicit-resume-note',
      conversationId: conv,
      role: 'user' as const,
      content: 'keep going',
      createdAt: new Date().toISOString(),
    };
    saveMessage(note);
    const resumed = createResumedTaskRun(run, note.id);
    expect(deriveCuaTaskForRun(resumed)).toEqual({ isCua: true, task: natural });
    finalizeTaskRun(resumed.id, { status: 'cancelled', error: 'cleanup' });
  });

  it('never promotes from a resume note, model output, or another conversation', () => {
    const natural = 'Open Spotify on my computer and play my Liked Songs';

    // Plain original + implicit resume note: the note contributes nothing.
    const plainConv = 'conv-plain-note-derive';
    const plain = seedRun(plainConv, 'Summarize the reports');
    finalizeTaskRun(plain.run.id, { status: 'interrupted', error: 'stopped' });
    saveMessage({
      id: 'msg-plain-implicit-note',
      conversationId: plainConv,
      role: 'user',
      content: natural,
      createdAt: new Date().toISOString(),
    });
    const plainResumed = createResumedTaskRun(plain.run, 'msg-plain-implicit-note');
    expect(deriveCuaTaskForRun(plainResumed)).toEqual({ isCua: false, task: '' });
    finalizeTaskRun(plainResumed.id, { status: 'cancelled', error: 'cleanup' });


    // Implicit text that is model output, not a user message.
    const modelConv = 'conv-implicit-model-derive';
    const modelRun = seedRun(modelConv, natural, { role: 'assistant' });
    expect(deriveCuaTaskForRun(modelRun.run)).toEqual({ isCua: false, task: '' });
    finalizeTaskRun(modelRun.run.id, { status: 'cancelled', error: 'cleanup' });

    // Implicit text belonging to a different conversation.
    const crossConv = 'conv-implicit-cross-derive';
    const crossRun = seedRun(crossConv, natural, { messageConversationId: 'conv-implicit-other' });
    expect(deriveCuaTaskForRun(crossRun.run)).toEqual({ isCua: false, task: '' });
    finalizeTaskRun(crossRun.run.id, { status: 'cancelled', error: 'cleanup' });
  });

  it('derives an originally eligible direct typed reply across a resume chain', () => {
    const typed = 'List my open windows';
    const conv = 'conv-implicit-reply-derive';
    const { run } = seedRun(conv, typed, { replyToMessageId: 'msg-some-parent' });
    expect(deriveCuaTaskForRun(run)).toEqual({ isCua: true, task: typed });
    finalizeTaskRun(run.id, { status: 'interrupted', error: 'stopped' });

    saveMessage({
      id: 'msg-implicit-reply-note',
      conversationId: conv,
      role: 'user',
      content: 'keep going',
      createdAt: new Date().toISOString(),
    });
    const resumed = createResumedTaskRun(run, 'msg-implicit-reply-note');
    expect(deriveCuaTaskForRun(resumed)).toEqual({ isCua: true, task: typed });
    finalizeTaskRun(resumed.id, { status: 'cancelled', error: 'cleanup' });
  });
});

describe('/cua HTTP orchestration', () => {
  let server: Server;
  let baseUrl = '';
  let streamSpy: ReturnType<typeof vi.spyOn<typeof core, 'runMarkCoreTurnStream'>>;
  let cancelSpy: ReturnType<typeof vi.spyOn<typeof core, 'cancelMarkCoreTask'>>;
  const streamCalls: Array<Record<string, unknown>> = [];

  const okResult = (text: string) => ({ text, toolEvents: [], modelUsed: 'fixture', engine: 'fixture' });

  function pendingStream() {
    let resolveFn: (value: ReturnType<typeof okResult>) => void = () => undefined;
    let rejectFn: (err: unknown) => void = () => undefined;
    const promise = new Promise<ReturnType<typeof okResult>>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const impl = (params: core.MarkCoreChatParams, handlers: { signal?: AbortSignal }) => {
      streamCalls.push(params as unknown as Record<string, unknown>);
      handlers?.signal?.addEventListener('abort', () => rejectFn(new Error('stream aborted')));
      return promise;
    };
    return { impl, resolve: (text: string) => resolveFn(okResult(text)), reject: rejectFn };
  }

  async function postJson(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  async function getJson(path: string, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${path}`, { headers });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const value = await fn();
      if (value) return value;
      if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const runsOf = async (conv: string): Promise<TaskRun[]> =>
    ((await getJson(`/api/conversations/${conv}/task-runs`)).body.runs as TaskRun[]) ?? [];
  const messagesOf = async (conv: string) =>
    (((await getJson(`/api/conversations/${conv}/messages`)).body.messages ?? []) as Array<Record<string, unknown>>);
  const findRun = async (conv: string, runId: string) =>
    (await runsOf(conv)).find((r) => r.id === runId);

  beforeAll(async () => {
    streamSpy = vi.spyOn(core, 'runMarkCoreTurnStream').mockRejectedValue(new Error('Unexpected model request'));
    cancelSpy = vi.spyOn(core, 'cancelMarkCoreTask').mockResolvedValue({ ok: false, confirmedEnded: false, error: 'not stubbed' });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        server.keepAliveTimeout = 0;
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}` as string;
        resolve();
      });
    });
  });

  afterAll(async () => {
    streamSpy.mockRestore();
    cancelSpy.mockRestore();
    resetComputerUseAbort();
    setHostAllowed(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    driver.runCuaDriver.mockReset();
    driver.runCuaDriver.mockResolvedValue({ ok: true, platform: 'linux', actions: ['screenshot', 'click'] });
    resetComputerUseAbort();
  });

  afterEach(() => {
    setHostAllowed(false);
    resetComputerUseAbort();
  });

  it('rejects /cua without a task before persisting anything', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-empty';
    const res = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua', mode: 'task' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'cua_task_required' });
    expect(await messagesOf(conv)).toHaveLength(0);
    expect(await runsOf(conv)).toHaveLength(0);
  });

  it('rejects non-task /cua sends before persisting anything', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-chatmode';
    const res = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua do it', mode: 'chat' });
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'cua_requires_task' });
    expect(await messagesOf(conv)).toHaveLength(0);
    expect(await runsOf(conv)).toHaveLength(0);
  });

  it('rejects /cua when host permission is off', async () => {
    setHostAllowed(false);
    const conv = 'conv-cua-hostoff';
    const res = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua do it', mode: 'task' });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'host_control_disabled' });
    expect(await messagesOf(conv)).toHaveLength(0);
  });

  it('rejects /cua while Emergency Stop is active', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-aborted';
    const abort = await postJson('/api/computer-use/abort', {});
    expect(abort.status).toBe(200);
    const res = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua do it', mode: 'task' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'cua_aborted' });
    expect(await messagesOf(conv)).toHaveLength(0);
  });

  it('GET /api/cua/status returns only the safe capability shape', async () => {
    setHostAllowed(true);
    const res = await getJson('/api/cua/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      platform: 'linux',
      actions: ['screenshot', 'click'],
      hostControlAllowed: true,
      aborted: false,
    });
    expect(driver.runCuaDriver.mock.calls.at(-1)?.[0]).toEqual({ action: 'capabilities' });

    driver.runCuaDriver.mockRejectedValue(new Error('driver died SECRET'));
    const down = await getJson('/api/cua/status');
    expect(down.body).toMatchObject({ ok: false, actions: [], error: 'CUA driver unavailable.' });
    expect(JSON.stringify(down.body)).not.toContain('SECRET');
  });

  it('threads a per-attempt token for /cua tasks, serves scoped actions, then revokes it', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-flow';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);

    const created = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua open the thing', mode: 'task' });
    expect(created.status).toBe(202);
    const taskRun = created.body.taskRun as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === taskRun.id ? call : null;
    });
    expect(params).toMatchObject({ cua: true, taskRunId: taskRun.id, hostControlAllowed: true });
    const token = params.cuaToken as string;
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(10);
    // The raw literal command is the persisted user message.
    expect((await messagesOf(conv)).at(0)).toMatchObject({ content: '/cua open the thing' });

    const noToken = await postJson('/api/cua/action', { action: 'screenshot' });
    expect(noToken.status).toBe(401);

    const crossSite = await postJson('/api/cua/action', { action: 'screenshot' }, {
      'x-mark-cua-token': token,
      'sec-fetch-site': 'cross-site',
    });
    expect(crossSite.status).toBe(403);

    driver.runCuaDriver.mockResolvedValue({ ok: true, width: 640 });
    const acted = await postJson('/api/cua/action', {
      action: 'screenshot',
      hostControlAllowed: true,
      cuaToken: 'model-forged',
    }, { 'x-mark-cua-token': token });
    expect(acted.status).toBe(200);
    expect(acted.body).toMatchObject({ ok: true, width: 640 });
    const driverPayload = driver.runCuaDriver.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(driverPayload).toEqual({ action: 'screenshot' });

    pending.resolve('done with the thing');
    await waitFor(async () => {
      const run = await findRun(conv, taskRun.id);
      return run?.status === 'completed' ? run : null;
    });

    const afterRevoke = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': token });
    expect(afterRevoke.status).toBe(401);

    const row = serverDb.prepare('SELECT stepsJson, error FROM task_runs WHERE id = ?').get(taskRun.id) as { stepsJson: string; error: string | null };
    expect(row.stepsJson).not.toContain(token);
    expect(row.error ?? '').not.toContain(token);
  });

  it('sends no cua fields for ordinary tasks', async () => {
    setHostAllowed(true);
    const conv = 'conv-plain-task';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Write a summary', mode: 'task' });
    expect(created.status).toBe(202);
    const taskRun = created.body.taskRun as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === taskRun.id ? call : null;
    });
    expect(params.cua).toBeUndefined();
    expect(params.cuaToken).toBeUndefined();
    // Host permission alone never implies Core host/yolo on ordinary turns.
    expect(params.hostControlAllowed).toBe(false);
    pending.resolve('summary');
    await waitFor(async () => {
      const run = await findRun(conv, taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('threads a scoped token for implicit desktop tasks, serves scoped actions, then revokes it', async () => {
    setHostAllowed(true);
    const conv = 'conv-implicit-flow';
    const natural = 'Open Spotify on my computer and play my Liked Songs';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);

    const created = await postJson(`/api/conversations/${conv}/messages`, { content: natural, mode: 'task' });
    expect(created.status).toBe(202);
    const taskRun = created.body.taskRun as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === taskRun.id ? call : null;
    });
    expect(params).toMatchObject({ cua: true, taskRunId: taskRun.id, hostControlAllowed: true });
    const token = params.cuaToken as string;
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(10);
    // The raw natural request is the persisted user message (no /cua prefix).
    expect((await messagesOf(conv)).at(0)).toMatchObject({ content: natural });

    driver.runCuaDriver.mockResolvedValue({ ok: true, width: 640 });
    const acted = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': token });
    expect(acted.status).toBe(200);
    expect(acted.body).toMatchObject({ ok: true, width: 640 });

    pending.resolve('playing the liked songs');
    await waitFor(async () => {
      const run = await findRun(conv, taskRun.id);
      return run?.status === 'completed' ? run : null;
    });

    const afterRevoke = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': token });
    expect(afterRevoke.status).toBe(401);

    const row = serverDb.prepare('SELECT stepsJson, error FROM task_runs WHERE id = ?').get(taskRun.id) as { stepsJson: string; error: string | null };
    expect(row.stepsJson).not.toContain(token);
    expect(row.error ?? '').not.toContain(token);
  });

  it('rejects implicit desktop tasks on host-off, Emergency Stop, and cross-site sends before persisting', async () => {
    const natural = 'Open Spotify on my computer and play my Liked Songs';

    setHostAllowed(false);
    const hostOffConv = 'conv-implicit-hostoff';
    const hostOff = await postJson(`/api/conversations/${hostOffConv}/messages`, { content: natural, mode: 'task' });
    expect(hostOff.status).toBe(403);
    expect(hostOff.body).toMatchObject({ code: 'host_control_disabled' });
    expect(await messagesOf(hostOffConv)).toHaveLength(0);
    expect(await runsOf(hostOffConv)).toHaveLength(0);

    setHostAllowed(true);
    const abort = await postJson('/api/computer-use/abort', {});
    expect(abort.status).toBe(200);
    const abortedConv = 'conv-implicit-aborted';
    const aborted = await postJson(`/api/conversations/${abortedConv}/messages`, { content: natural, mode: 'task' });
    expect(aborted.status).toBe(409);
    expect(aborted.body).toMatchObject({ code: 'cua_aborted' });
    expect(await messagesOf(abortedConv)).toHaveLength(0);
    expect(await runsOf(abortedConv)).toHaveLength(0);

    const crossConv = 'conv-implicit-cross-site';
    const crossSite = await postJson(`/api/conversations/${crossConv}/messages`, { content: natural, mode: 'task' }, {
      'sec-fetch-site': 'cross-site',
      origin: 'https://evil.example',
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.body).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(await messagesOf(crossConv)).toHaveLength(0);
    expect(await runsOf(crossConv)).toHaveLength(0);
  });

  it('promotes only direct typed task text: replying typed qualifies, quoted, attachment, and chat text never do', async () => {
    setHostAllowed(true);
    const natural = 'Open Spotify on my computer and play my Liked Songs';
    const typed = 'List my open windows';

    // Normal chat: typed text that would qualify in task mode stays ordinary.
    const chatConv = 'conv-implicit-chatmode';
    const chatStart = streamCalls.length;
    const chatPending = pendingStream();
    streamSpy.mockImplementationOnce(chatPending.impl as never);
    const chatCreated = await postJson(`/api/conversations/${chatConv}/messages`, { content: natural, mode: 'chat' });
    expect(chatCreated.status).toBe(202);
    expect(chatCreated.body.taskRun).toBeUndefined();
    const chatParams = await waitFor(async () => (streamCalls.length > chatStart ? streamCalls[chatStart] : null));
    expect(chatParams.cua).toBeUndefined();
    expect(chatParams.cuaToken).toBeUndefined();
    chatPending.resolve('just chatting about Spotify');

    // Direct typed task sent while replying: the typed literal qualifies,
    // regardless of the quoted parent (whose own body would also qualify).
    const replyConv = 'conv-implicit-reply-http';
    saveMessage({
      id: 'msg-implicit-reply-parent',
      conversationId: replyConv,
      role: 'assistant',
      content: natural,
      createdAt: new Date().toISOString(),
    });
    const replyPending = pendingStream();
    streamSpy.mockImplementationOnce(replyPending.impl as never);
    const replyCreated = await postJson(`/api/conversations/${replyConv}/messages`, {
      content: typed,
      mode: 'task',
      replyToMessageId: 'msg-implicit-reply-parent',
    });
    expect(replyCreated.status).toBe(202);
    const replyRun = replyCreated.body.taskRun as TaskRun;
    const replyParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === replyRun.id ? call : null;
    });
    expect(replyParams).toMatchObject({ cua: true, taskRunId: replyRun.id });
    expect(typeof replyParams.cuaToken).toBe('string');
    // Persistence keeps the raw typed text (with its reply link) only.
    const replyMessages = await messagesOf(replyConv);
    expect(replyMessages).toContainEqual(expect.objectContaining({
      content: typed,
      replyToMessageId: 'msg-implicit-reply-parent',
    }));
    replyPending.resolve('listed the windows');
    await waitFor(async () => {
      const run = await findRun(replyConv, replyRun.id);
      return run?.status === 'completed' ? run : null;
    });

    // Quoted body only: the parent qualifies but the typed body does not.
    const quotedConv = 'conv-implicit-quoted-http';
    saveMessage({
      id: 'msg-implicit-quoted-parent',
      conversationId: quotedConv,
      role: 'assistant',
      content: natural,
      createdAt: new Date().toISOString(),
    });
    const quotedPending = pendingStream();
    streamSpy.mockImplementationOnce(quotedPending.impl as never);
    const quotedCreated = await postJson(`/api/conversations/${quotedConv}/messages`, {
      content: 'Thanks, and what about tomorrow?',
      mode: 'task',
      replyToMessageId: 'msg-implicit-quoted-parent',
    });
    expect(quotedCreated.status).toBe(202);
    const quotedRun = quotedCreated.body.taskRun as TaskRun;
    const quotedParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === quotedRun.id ? call : null;
    });
    expect(quotedParams.cua).toBeUndefined();
    expect(quotedParams.cuaToken).toBeUndefined();
    quotedPending.resolve('quoted task done');
    await waitFor(async () => {
      const run = await findRun(quotedConv, quotedRun.id);
      return run?.status === 'completed' ? run : null;
    });

    // Attachment only: a qualifying attachment *name* is never classified;
    // the persisted typed content is the attachment placeholder.
    const attConv = 'conv-implicit-attachment-http';
    const attPending = pendingStream();
    streamSpy.mockImplementationOnce(attPending.impl as never);
    const attCreated = await postJson(`/api/conversations/${attConv}/messages`, {
      content: '',
      mode: 'task',
      attachments: [{
        id: 'att-implicit-1',
        name: 'Open Spotify on my computer and play my Liked Songs.png',
        url: 'http://127.0.0.1:3100/uploads/att-implicit-1.png',
      }],
    });
    expect(attCreated.status).toBe(202);
    const attRun = attCreated.body.taskRun as TaskRun;
    const attParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === attRun.id ? call : null;
    });
    expect(attParams.cua).toBeUndefined();
    expect(attParams.cuaToken).toBeUndefined();
    expect(await messagesOf(attConv)).toContainEqual(expect.objectContaining({ content: 'Shared attachment' }));
    attPending.resolve('attachment task done');
    await waitFor(async () => {
      const run = await findRun(attConv, attRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('resume of an implicit run re-gates, derives only from the original message, and mints a fresh token', async () => {
    setHostAllowed(true);
    const conv = 'conv-implicit-resume-http';
    const natural = 'Open Spotify on my computer and play my Liked Songs';
    const first = pendingStream();
    streamSpy.mockImplementationOnce(first.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: natural, mode: 'task' });
    const firstRun = created.body.taskRun as TaskRun;
    const firstParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === firstRun.id ? call : null;
    });
    const firstToken = firstParams.cuaToken as string;
    first.reject(new MarkCoreTaskIncompleteError('task interrupted by fixture', {
      code: 'task_interrupted',
      executedToolOutcomeUnknown: false,
      coreEndedStream: true,
    }));
    await waitFor(async () => {
      const run = await findRun(conv, firstRun.id);
      return run?.status === 'interrupted' ? run : null;
    });

    setHostAllowed(false);
    const refused = await postJson(`/api/conversations/${conv}/task-runs/${firstRun.id}/resume`, { content: 'continue please' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'host_control_disabled' });
    expect(await runsOf(conv)).toHaveLength(1);

    setHostAllowed(true);
    const second = pendingStream();
    streamSpy.mockImplementationOnce(second.impl as never);
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${firstRun.id}/resume`, {
      content: 'continue please',
      cua: false,
      cuaToken: 'user-forged-token',
    });
    expect(resumed.status).toBe(202);
    const secondRun = resumed.body.run as TaskRun;
    const secondParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === secondRun.id ? call : null;
    });
    expect(secondParams).toMatchObject({ cua: true });
    expect(secondParams.cuaToken).not.toBe(firstToken);
    expect(secondParams.cuaToken).not.toBe('user-forged-token');

    const stale = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': firstToken });
    expect(stale.status).toBe(401);

    second.resolve('resumed and done');
    await waitFor(async () => {
      const run = await findRun(conv, secondRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('resume of a /cua run re-gates on live permission and mints a fresh token', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-resume-http';
    const first = pendingStream();
    streamSpy.mockImplementationOnce(first.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua tidy the desktop', mode: 'task' });
    const firstRun = created.body.taskRun as TaskRun;
    const firstParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === firstRun.id ? call : null;
    });
    const firstToken = firstParams.cuaToken as string;
    first.reject(new MarkCoreTaskIncompleteError('task interrupted by fixture', {
      code: 'task_interrupted',
      executedToolOutcomeUnknown: false,
      coreEndedStream: true,
    }));
    await waitFor(async () => {
      const run = await findRun(conv, firstRun.id);
      return run?.status === 'interrupted' ? run : null;
    });

    // Host permission revoked: resume must refuse before creating a run.
    setHostAllowed(false);
    const refused = await postJson(`/api/conversations/${conv}/task-runs/${firstRun.id}/resume`, { content: 'continue please' });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'host_control_disabled' });
    expect(await runsOf(conv)).toHaveLength(1);

    // Permission restored: resume derives /cua from the original message,
    // ignoring hostile body flags, and the new attempt gets a fresh token.
    setHostAllowed(true);
    const second = pendingStream();
    streamSpy.mockImplementationOnce(second.impl as never);
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${firstRun.id}/resume`, {
      content: 'continue please',
      mode: 'chat',
      cua: false,
      cuaToken: 'user-forged-token',
    });
    expect(resumed.status).toBe(202);
    const secondRun = resumed.body.run as TaskRun;
    const secondParams = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === secondRun.id ? call : null;
    });
    expect(secondParams).toMatchObject({ cua: true });
    expect(secondParams.cuaToken).not.toBe(firstToken);
    expect(secondParams.cuaToken).not.toBe('user-forged-token');

    // The stale first-attempt token is dead; the fresh one works.
    const stale = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': firstToken });
    expect(stale.status).toBe(401);
    expect(getTaskRun(firstRun.id)?.status).toBe('interrupted');

    second.resolve('resumed and done');
    await waitFor(async () => {
      const run = await findRun(conv, secondRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('ordinary turns send hostControlAllowed only under explicit Full Access', async () => {
    updatePreferences({ fullAccess: true });
    const conv = 'conv-fullaccess-ordinary';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Legacy full access task', mode: 'task' });
    expect(created.status).toBe(202);
    const taskRun = created.body.taskRun as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === taskRun.id ? call : null;
    });
    expect(params.hostControlAllowed).toBe(true);
    expect(params.cua).toBeUndefined();
    expect(params.cuaToken).toBeUndefined();
    pending.resolve('done');
    await waitFor(async () => {
      const run = await findRun(conv, taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('unconfirmed cancel revokes the CUA token before Core confirms the stop', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-unconfirmed-cancel';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua do the desktop thing', mode: 'task' });
    expect(created.status).toBe(202);
    const taskRun = created.body.taskRun as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === taskRun.id ? call : null;
    });
    const token = params.cuaToken as string;

    // Default cancel spy: Core does NOT confirm the task ended.
    const cancelled = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect((cancelled.body.run as TaskRun).status).toBe('stopping');

    // Token is already dead even though the run is unconfirmed/stopping.
    const callsBefore = driver.runCuaDriver.mock.calls.length;
    const acted = await postJson('/api/cua/action', { action: 'screenshot' }, { 'x-mark-cua-token': token });
    expect(acted.status).toBe(401);
    expect(driver.runCuaDriver.mock.calls.length).toBe(callsBefore);

    pending.resolve('ended after stop');
    await waitFor(async () => {
      const run = await findRun(conv, taskRun.id);
      return run?.status === 'cancelled' ? run : null;
    });
  });

  it('cross-site sensitive writes are refused; same-origin Vite context is allowed', async () => {
    const evil = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' };
    const vite = { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5173' };

    setHostAllowed(false);
    const patchEvil = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...evil },
      body: JSON.stringify({ hostControlAllowed: true }),
    });
    expect(patchEvil.status).toBe(403);
    expect(await patchEvil.json()).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(getPreferences().hostControlAllowed).toBe(false);

    const patchVite = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...vite },
      body: JSON.stringify({ hostControlAllowed: true }),
    });
    expect(patchVite.status).toBe(200);
    expect(getPreferences().hostControlAllowed).toBe(true);

    // Reset-abort: cross-site refused (abort stays in force), legit works.
    const abortedNow = await postJson('/api/computer-use/abort', {});
    expect(abortedNow.status).toBe(200);
    expect(isComputerUseAborted()).toBe(true);
    const resetEvil = await postJson('/api/computer-use/reset-abort', {}, evil);
    expect(resetEvil.status).toBe(403);
    expect(isComputerUseAborted()).toBe(true);
    const resetOk = await postJson('/api/computer-use/reset-abort', {}, vite);
    expect(resetOk.status).toBe(200);
    expect(isComputerUseAborted()).toBe(false);

    // Host actions: cross-site refused at the context gate; a legitimate
    // local non-browser call reaches the legacy permission gate instead.
    setHostAllowed(false);
    const hostEvil = await postJson('/api/computer-use/action', { mode: 'host', action: 'screenshot' }, evil);
    expect(hostEvil.status).toBe(403);
    expect(hostEvil.body).toMatchObject({ code: 'sensitive_write_forbidden' });
    const hostLocal = await postJson('/api/computer-use/action', { mode: 'host', action: 'screenshot' });
    expect(hostLocal.status).toBe(403);
    expect(String(hostLocal.body.error || '')).toContain('disabled');

    // /cua send: cross-site refused before persist even with permission on.
    setHostAllowed(true);
    const conv = 'conv-cua-cross-site-send';
    const sendEvil = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua do it', mode: 'task' }, evil);
    expect(sendEvil.status).toBe(403);
    expect(sendEvil.body).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(await messagesOf(conv)).toHaveLength(0);
  });

  it('cross-site resume of a /cua run is refused before creating a run', async () => {
    setHostAllowed(true);
    const conv = 'conv-cua-cross-site-resume';
    const first = pendingStream();
    streamSpy.mockImplementationOnce(first.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: '/cua tidy up', mode: 'task' });
    const firstRun = created.body.taskRun as TaskRun;
    first.reject(new MarkCoreTaskIncompleteError('task interrupted by fixture', {
      code: 'task_interrupted',
      executedToolOutcomeUnknown: false,
      coreEndedStream: true,
    }));
    await waitFor(async () => {
      const run = await findRun(conv, firstRun.id);
      return run?.status === 'interrupted' ? run : null;
    });

    const refused = await postJson(
      `/api/conversations/${conv}/task-runs/${firstRun.id}/resume`,
      { content: 'continue' },
      { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    );
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(await runsOf(conv)).toHaveLength(1);
  });

  it('resume of a plain task is not host-gated', async () => {
    setHostAllowed(false);
    const conv = 'conv-plain-resume-http';
    const first = pendingStream();
    streamSpy.mockImplementationOnce(first.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Plain resumable task', mode: 'task' });
    const firstRun = created.body.taskRun as TaskRun;
    first.reject(new MarkCoreTaskIncompleteError('task interrupted by fixture', {
      code: 'task_interrupted',
      executedToolOutcomeUnknown: false,
      coreEndedStream: true,
    }));
    await waitFor(async () => {
      const run = await findRun(conv, firstRun.id);
      return run?.status === 'interrupted' ? run : null;
    });

    const second = pendingStream();
    streamSpy.mockImplementationOnce(second.impl as never);
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${firstRun.id}/resume`, {});
    expect(resumed.status).toBe(202);
    const secondRun = resumed.body.run as TaskRun;
    const params = await waitFor(async () => {
      const call = streamCalls.at(-1);
      return call?.taskRunId === secondRun.id ? call : null;
    });
    expect(params.cua).toBeUndefined();
    expect(params.cuaToken).toBeUndefined();
    second.resolve('pass two');
    await waitFor(async () => {
      const run = await findRun(conv, secondRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('scheduled prompts never gain scoped desktop abilities', async () => {
    setHostAllowed(true);
    const start = streamCalls.length;
    streamSpy.mockImplementation((async (params: core.MarkCoreChatParams) => {
      streamCalls.push(params as unknown as Record<string, unknown>);
      return okResult('scheduled done');
    }) as never);

    const created = await postJson('/api/scheduled-tasks', {
      name: 'Implicit desktop schedule',
      prompt: 'Open Spotify on my computer and play my Liked Songs',
      scheduleDescribe: 'Every day at 09:00',
    });
    expect(created.status).toBe(201);
    const taskId = (created.body.task as { id: string }).id;

    const ran = await postJson(`/api/scheduled-tasks/${taskId}/run`, {});
    expect(ran.status).toBe(200);

    const calls = streamCalls.slice(start);
    expect(calls.length).toBeGreaterThan(0);
    for (const params of calls) {
      expect(params.cua).toBeUndefined();
      expect(params.cuaToken).toBeUndefined();
    }
  });
});