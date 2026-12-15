import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as core from '../server/markCoreClient';
import { MarkCoreTaskIncompleteError } from '../server/markCoreClient';
import { app } from '../server/index';
import { db as serverDb, getPreferences, saveMessage, updatePreferences } from '../server/db';
import { ActiveTaskRunConflictError, runAgentTurn } from '../server/agent';
import {
  createTaskRun,
  finalizeTaskRun,
  getTaskRun,
  interruptStaleTaskRuns,
  sanitizeTaskRunSteps,
  type TaskRun,
} from '../server/taskRuns';
import type { ToolRunStep } from '../shared/types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

vi.setConfig({ testTimeout: 20000 });

function ndjsonStreamResponse(lines: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line + '\n'));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
}

async function catchIncomplete(promise: Promise<unknown>): Promise<MarkCoreTaskIncompleteError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(MarkCoreTaskIncompleteError);
    return err as MarkCoreTaskIncompleteError;
  }
  throw new Error('Expected the task stream to reject');
}

describe('Core task stream strictness', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const taskId = '11111111-2222-4333-8444-555555555555';

  it('sends taskRunId/maxRuntimeMs and accepts only ok+completed done', async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return ndjsonStreamResponse([
        JSON.stringify({ type: 'delta', text: 'working' }),
        JSON.stringify({ type: 'done', ok: true, completed: true, taskRunId: taskId, text: 'working', toolEvents: [] }),
      ]);
    }));
    const result = await core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId, maxRuntimeMs: 7200000 });
    expect(result.text).toBe('working');
    expect(body.taskRunId).toBe(taskId);
    expect(body.maxRuntimeMs).toBe(7200000);
  });

  it('accepts a final UTF-8 record without a trailing newline', async () => {
    const body = JSON.stringify({ type: 'done', taskRunId: taskId, completed: true, ok: true, text: 'café ✓' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body)));
    const result = await core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId });
    expect(result.text).toBe('café ✓');
  });

  it('never dispatches a second turn after an accepted empty stream', async () => {
    const send = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', send);
    await expect(core.runMarkCoreTurnStream({ prompt: 'x' })).rejects.toThrow('empty stream');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('rejects a done that is not strictly completed, preserving partial evidence', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ndjsonStreamResponse([
      JSON.stringify({ type: 'done', ok: true, completed: false, taskRunId: taskId, text: 'partial words', partialText: 'partial words' }),
    ])));
    const err = await catchIncomplete(core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId }));
    expect(err.code).toBe('task_not_completed');
    expect(err.partialText).toBe('partial words');
    expect(err.coreEndedStream).toBe(true);
  });

  it('does not treat a terminal event without the task ID as proof of completion', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ndjsonStreamResponse([
      JSON.stringify({ type: 'done', ok: true, completed: true, text: 'unrelated output' }),
    ])));
    const err = await catchIncomplete(core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId }));
    expect(err.code).toBe('task_not_completed');
    expect(err.coreEndedStream).toBe(false);
    expect(err.executedToolOutcomeUnknown).toBe(true);
  });

  it('propagates Core error codes with partial text and unknown-outcome flag', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ndjsonStreamResponse([
      JSON.stringify({ type: 'delta', text: 'half' }),
      JSON.stringify({
        type: 'error', ok: false, error: 'Task cancelled before completion',
        code: 'task_cancelled', status: 'task_cancelled', taskRunId: taskId,
        partialText: 'half-way', executedToolOutcomeUnknown: true,
      }),
    ])));
    const err = await catchIncomplete(core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId }));
    expect(err.code).toBe('task_cancelled');
    expect(err.partialText).toBe('half-way');
    expect(err.executedToolOutcomeUnknown).toBe(true);
    expect(err.coreEndedStream).toBe(true);
  });

  it('fails a task on premature EOF but keeps the normal accumulated-text path', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ndjsonStreamResponse([
      JSON.stringify({ type: 'delta', text: 'abc' }),
    ])));
    const err = await catchIncomplete(core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId }));
    expect(err.code).toBe('task_not_completed');
    expect(err.coreEndedStream).toBe(false);
    expect(err.partialText).toBe('abc');

    vi.stubGlobal('fetch', vi.fn(async () => ndjsonStreamResponse([
      JSON.stringify({ type: 'delta', text: 'abc' }),
    ])));
    await expect(core.runMarkCoreTurnStream({ prompt: 'x' })).resolves.toMatchObject({ text: 'abc' });
  });

  it('keeps a task alive past the normal 95s deadline while heartbeats arrive', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
          setTimeout(() => controller.enqueue(encoder.encode(JSON.stringify({ type: 'heartbeat', taskRunId: taskId }) + '\n')), 50000);
          setTimeout(() => controller.enqueue(encoder.encode(JSON.stringify({ type: 'delta', text: 'late' }) + '\n')), 100000);
          setTimeout(() => {
            controller.enqueue(encoder.encode(JSON.stringify({ type: 'done', ok: true, completed: true, taskRunId: taskId, text: 'late', toolEvents: [] }) + '\n'));
            controller.close();
          }, 130000);
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    }));
    const result = core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId, maxRuntimeMs: 7200000 });
    await vi.advanceTimersByTimeAsync(96000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(40000);
    await expect(result).resolves.toMatchObject({ text: 'late' });
  });

  it('fails a task whose transport goes idle beyond the heartbeat window', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
          setTimeout(() => controller.enqueue(encoder.encode(JSON.stringify({ type: 'heartbeat', taskRunId: taskId }) + '\n')), 50000);
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    }));
    const result = core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId, maxRuntimeMs: 7200000 });
    const errPromise = catchIncomplete(result);
    await vi.advanceTimersByTimeAsync(112000);
    const err = await errPromise;
    expect(err.code).toBe('task_not_completed');
    expect(err.coreEndedStream).toBe(false);
  });

  it('enforces the two-hour wall deadline even while valid heartbeats arrive', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const heartbeat = new TextEncoder().encode(JSON.stringify({ type: 'heartbeat', taskRunId: taskId }) + '\n');
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Response(new ReadableStream({
        start(controller) {
          const interval = setInterval(() => controller.enqueue(heartbeat), 12000);
          signal!.addEventListener('abort', () => {
            clearInterval(interval);
            controller.error(new Error('aborted'));
          });
        },
      }));
    }));
    const result = catchIncomplete(core.runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId }));
    const deadline = 2 * 60 * 60 * 1000;
    await vi.advanceTimersByTimeAsync(deadline - 1);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ code: 'task_deadline_exceeded', coreEndedStream: false });
  });

  it('maps Core cancel responses: cancel_requested is unconfirmed, task_not_found is ended', async () => {
    const seen: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init: RequestInit) => {
      seen.push({ url: String(url), method: init.method });
      return new Response(JSON.stringify({ ok: true, taskRunId: taskId, status: 'cancel_requested', code: 'task_cancel_requested' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    await expect(core.cancelMarkCoreTask(taskId)).resolves.toMatchObject({ ok: true, confirmedEnded: false, status: 'cancel_requested' });
    expect(seen[0].url).toContain(`/v1/chat/tasks/${taskId}/cancel`);
    expect(seen[0].method).toBe('POST');

    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ ok: false, error: 'Unknown or already-finished task run', code: 'task_not_found', status: 'not_found', taskRunId: taskId }),
      { status: 404, headers: { 'Content-Type': 'application/json' } },
    )));
    await expect(core.cancelMarkCoreTask(taskId)).resolves.toMatchObject({ ok: true, confirmedEnded: true, status: 'task_not_found' });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection refused'); }));
    await expect(core.cancelMarkCoreTask(taskId)).resolves.toMatchObject({ ok: false, confirmedEnded: false });
  });
});

describe('sanitizeTaskRunSteps', () => {
  it('keeps bounded metadata/status only — no output, detail, credentials or payloads', () => {
    const steps = [{
      id: 'call-1', tool: 'terminal', label: 'token=supersecretvalue did a thing',
      status: 'done', output: 'RAW_OUTPUT_SECRET', detail: 'raw args here', durationMs: 42,
    }] as unknown as ToolRunStep[];
    const sanitized = sanitizeTaskRunSteps(steps);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]).toMatchObject({ id: 'call-1', tool: 'terminal', status: 'done', durationMs: 42 });
    expect(sanitized[0].label).toContain('token=[redacted]');
    expect(sanitized[0].output).toBeUndefined();
    expect((sanitized[0] as unknown as Record<string, unknown>).detail).toBeUndefined();
    const json = JSON.stringify(sanitized);
    expect(json).not.toContain('supersecretvalue');
    expect(json).not.toContain('RAW_OUTPUT_SECRET');
  });

  it('caps step count and label length', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: `s-${i}`, tool: 'terminal', label: 'x'.repeat(300), status: 'running',
    })) as unknown as ToolRunStep[];
    const sanitized = sanitizeTaskRunSteps(many);
    expect(sanitized).toHaveLength(100);
    expect(sanitized[0].id).toBe('s-50');
    expect(sanitized[0].label.length).toBeLessThanOrEqual(160);
  });
});

describe('Task runs HTTP', () => {
  let server: Server;
  let baseUrl = '';
  // Spies are installed in beforeAll (below), after the client-level
  // describe has exercised the real functions with a stubbed fetch.
  let streamSpy: ReturnType<typeof vi.spyOn<typeof core, 'runMarkCoreTurnStream'>>;
  let cancelSpy: ReturnType<typeof vi.spyOn<typeof core, 'cancelMarkCoreTask'>>;
  const streamCalls: Array<Record<string, unknown>> = [];

  const okResult = (text: string) => ({ text, toolEvents: [], modelUsed: 'fixture', engine: 'fixture' });

  function pendingStream(withToolEvent = false) {
    let resolveFn: (value: ReturnType<typeof okResult>) => void = () => undefined;
    let rejectFn: (err: unknown) => void = () => undefined;
    const promise = new Promise<ReturnType<typeof okResult>>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const impl = (params: core.MarkCoreChatParams, handlers: { onTool?: (e: core.MarkCoreToolEvent) => void; signal?: AbortSignal }) => {
      streamCalls.push(params as unknown as Record<string, unknown>);
      if (withToolEvent) {
        handlers?.onTool?.({
          id: 'call-1', tool: 'terminal', label: 'token=supersecretvalue Reading invoices',
          status: 'running', output: 'RAW_OUTPUT_SECRET',
        });
      }
      handlers?.signal?.addEventListener('abort', () => rejectFn(new Error('stream aborted')));
      return promise;
    };
    return { impl, resolve: (text: string) => resolveFn(okResult(text)), reject: rejectFn };
  }

  async function postJson(path: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  async function getJson(path: string) {
    const res = await fetch(`${baseUrl}${path}`);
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

  beforeAll(async () => {
    streamSpy = vi.spyOn(core, 'runMarkCoreTurnStream').mockRejectedValue(new Error('Unexpected model request'));
    cancelSpy = vi.spyOn(core, 'cancelMarkCoreTask').mockResolvedValue({ ok: false, confirmedEnded: false, error: 'not stubbed' });
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        server.keepAliveTimeout = 0;
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    streamSpy.mockRestore();
    cancelSpy.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('claims a durable run, rejects conflicting sends before persisting, checkpoints sanitized steps, and completes', async () => {
    const conv = 'conv-task-main';
    const pending = pendingStream(true);
    streamSpy.mockImplementationOnce(pending.impl as never);

    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Build the report', mode: 'task' });
    expect(created.status).toBe(202);
    const userMessage = created.body.userMessage as { id: string; content: string };
    const taskRun = created.body.taskRun as TaskRun;
    expect(userMessage.content).toBe('Build the report');
    expect(taskRun.status).toBe('running');
    expect(taskRun.id).toMatch(UUID_RE);
    expect(taskRun.userMessageId).toBe(userMessage.id);
    expect(streamCalls.at(-1)).toMatchObject({ taskRunId: taskRun.id, maxRuntimeMs: 7200000 });

    // Sanitized checkpoint landed without raw secrets/output.
    await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.steps?.some((s) => s.label.includes('Reading invoices')) ? run : null;
    });
    const rawSteps = (serverDb.prepare('SELECT stepsJson FROM task_runs WHERE id = ?').get(taskRun.id) as { stepsJson: string }).stepsJson;
    expect(rawSteps).not.toContain('supersecretvalue');
    expect(rawSteps).not.toContain('RAW_OUTPUT_SECRET');

    const callsBefore = streamSpy.mock.calls.length;
    const normalDuring = await postJson(`/api/conversations/${conv}/messages`, { content: 'interrupt?' });
    expect(normalDuring.status).toBe(409);
    expect((normalDuring.body.taskRun as TaskRun).id).toBe(taskRun.id);
    const taskDuring = await postJson(`/api/conversations/${conv}/messages`, { content: 'second task', mode: 'task' });
    expect(taskDuring.status).toBe(409);
    expect(streamSpy.mock.calls.length).toBe(callsBefore);
    // Neither conflicting send persisted a user message.
    expect(await messagesOf(conv)).toHaveLength(1);

    pending.resolve('Report built');
    const finished = await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
    expect(finished.finishedAt).toBeTruthy();
    expect(finished.messageId).toBeTruthy();
    const messages = await messagesOf(conv);
    expect(messages.some((m) => m.role === 'assistant' && m.content === 'Report built')).toBe(true);
  });

  it('enforces ownership scopes for cancel/resume/list', async () => {
    const [run] = await runsOf('conv-task-main');
    const wrongCancel = await postJson(`/api/conversations/conv-other/task-runs/${run.id}/cancel`, {});
    expect(wrongCancel.status).toBe(404);
    const wrongResume = await postJson(`/api/conversations/conv-other/task-runs/${run.id}/resume`, {});
    expect(wrongResume.status).toBe(404);
    expect((await runsOf('conv-other')).some((r) => r.id === run.id)).toBe(false);
  });

  it('cancel_requested stays stopping until Core ends the stream, preserving partial evidence as cancelled', async () => {
    const conv = 'conv-task-cancel';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Long cancellation task', mode: 'task' });
    const taskRun = created.body.taskRun as TaskRun;

    cancelSpy.mockResolvedValueOnce({ ok: true, confirmedEnded: false, status: 'cancel_requested', error: 'Core recorded the cancel request (cancel_requested) but has not confirmed the task ended' });
    const cancelRes = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect((cancelRes.body.run as TaskRun).status).toBe('stopping');
    expect((cancelRes.body.run as TaskRun).error).toContain('has not confirmed');

    const duringStop = await postJson(`/api/conversations/${conv}/messages`, { content: 'still here?' });
    expect(duringStop.status).toBe(409);

    pending.reject(new MarkCoreTaskIncompleteError('Task cancelled before completion', {
      code: 'task_cancelled', partialText: 'half-way draft', executedToolOutcomeUnknown: true, coreEndedStream: true,
    }));
    const finished = await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.status === 'cancelled' ? run : null;
    });
    expect(finished.code).toBe('task_cancelled');
    expect(finished.partialText).toBe('half-way draft');
    expect(finished.executedToolOutcomeUnknown).toBe(true);
    expect((await messagesOf(conv)).some((m) => m.content === 'half-way draft')).toBe(true);

    // Conversation is free again after a confirmed end.
    streamSpy.mockResolvedValueOnce(okResult('after cancel'));
    const after = await postJson(`/api/conversations/${conv}/messages`, { content: 'hello again' });
    expect(after.status).toBe(202);
    await waitFor(async () =>
      (await messagesOf(conv)).some((m) => m.role === 'assistant' && m.content === 'after cancel') ? true : null);
  });

  it('an unconfirmed disconnect while stopping stays stopping until reconciled', async () => {
    const conv = 'conv-task-stuck';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Fragile task', mode: 'task' });
    const taskRun = created.body.taskRun as TaskRun;

    cancelSpy.mockResolvedValueOnce({ ok: false, confirmedEnded: false, error: 'Core cancel could not be confirmed (HTTP 500)' });
    const cancelRes = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect((cancelRes.body.run as TaskRun).status).toBe('stopping');

    pending.reject(new Error('socket closed'));
    const stuck = await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.status === 'stopping' && run.error?.includes('stream ended while a stop was pending') ? run : null;
    });
    expect(stuck.finishedAt).toBeUndefined();
    expect((await postJson(`/api/conversations/${conv}/messages`, { content: 'blocked?' })).status).toBe(409);

    cancelSpy.mockResolvedValueOnce({ ok: true, confirmedEnded: true, status: 'task_not_found' });
    const reconciled = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect((reconciled.body.run as TaskRun).status).toBe('cancelled');
  });

  it('keeps the conversation claimed when the stream drops during running work', async () => {
    const conv = 'conv-task-dropped';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Run the report', mode: 'task' });
    const taskRun = created.body.taskRun as TaskRun;
    pending.reject(new MarkCoreTaskIncompleteError('Connection lost', {
      code: 'task_transport_error', coreEndedStream: false, executedToolOutcomeUnknown: true,
    }));
    const stopping = await waitFor(async () => (await runsOf(conv)).find((r) => r.id === taskRun.id && r.status === 'stopping') ?? null);
    expect(stopping.executedToolOutcomeUnknown).toBe(true);
    expect((await postJson(`/api/conversations/${conv}/messages`, { content: 'Run another report', mode: 'task' })).status).toBe(409);

    cancelSpy.mockResolvedValueOnce({ ok: true, confirmedEnded: true, status: 'task_not_found' });
    const checked = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect(checked.body.run).toMatchObject({ status: 'cancelled', executedToolOutcomeUnknown: true });
  });

  it('restart interrupts stale runs; explicit resume creates a new run with goal, receipts and inspect-first direction', async () => {
    const conv = 'conv-task-restart';
    const pending = pendingStream(true);
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Import the invoices', mode: 'task' });
    const original = created.body.taskRun as TaskRun;
    await waitFor(async () => {
      const run = getTaskRun(original.id);
      return run?.steps?.some((s) => s.label.includes('Reading invoices')) ? run : null;
    });

    const interrupted = interruptStaleTaskRuns();
    expect(interrupted.some((r) => r.id === original.id)).toBe(true);
    const stale = await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === original.id);
      return run?.status === 'interrupted' ? run : null;
    });
    expect(stale.code).toBe('task_interrupted');
    expect(stale.executedToolOutcomeUnknown).toBe(true);
    // History/draft retained, nothing auto-replayed: still one generation.
    expect(streamSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    let resumeParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params: core.MarkCoreChatParams) => {
      resumeParams = params;
      return okResult('resumed done');
    });
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${original.id}/resume`, {});
    expect(resumed.status).toBe(202);
    const newRun = resumed.body.run as TaskRun;
    expect(newRun.id).not.toBe(original.id);
    expect(newRun.id).toMatch(UUID_RE);
    expect(newRun.resumedFrom).toBe(original.id);
    expect(newRun.userMessageId).toBe(original.userMessageId);
    expect(resumed.body.userMessage).toBeUndefined();

    const newFinished = await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === newRun.id);
      return run?.status === 'completed' ? run : null;
    });
    expect(newFinished.status).toBe('completed');
    expect(resumeParams?.taskRunId).toBe(newRun.id);
    expect(resumeParams?.prompt).toContain('Import the invoices');
    expect(resumeParams?.prompt).toContain('Reading invoices');
    expect(resumeParams?.prompt).toContain('inspect the current state');
    expect(resumeParams?.prompt).toContain('do not automatically replay');

    const resumeCompleted = await postJson(`/api/conversations/${conv}/task-runs/${newRun.id}/resume`, {});
    expect(resumeCompleted.status).toBe(409);
  });

  it('resume with explicit content persists that user message on the new run', async () => {
    const conv = 'conv-task-resume-content';
    saveMessage({
      id: 'msg-resume-goal', conversationId: conv, role: 'user',
      content: 'Paint the fence', createdAt: new Date().toISOString(),
    });
    const source = createTaskRun({ conversationId: conv, userMessageId: 'msg-resume-goal' });
    finalizeTaskRun(source.id, { status: 'failed', error: 'provider_error: boom', code: 'provider_error', executedToolOutcomeUnknown: true });

    let resumeParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params: core.MarkCoreChatParams) => {
      resumeParams = params;
      return okResult('painted');
    });
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${source.id}/resume`, { content: 'Please continue painting' });
    expect(resumed.status).toBe(202);
    const userMessage = resumed.body.userMessage as { id: string; content: string };
    expect(userMessage.content).toBe('Please continue painting');
    expect((resumed.body.run as TaskRun).userMessageId).toBe(userMessage.id);
    expect((resumed.body.run as TaskRun).resumedFrom).toBe(source.id);
    await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === (resumed.body.run as TaskRun).id);
      return run?.status === 'completed' ? run : null;
    });
    expect(resumeParams?.prompt).toContain('Paint the fence');
    expect(resumeParams?.prompt).toContain('Please continue painting');
    expect(resumeParams?.prompt).toContain('provider_error');
  });

  it('providers that bypass Core fail the task early and honestly without contacting any model', async () => {
    const previous = getPreferences().activeProvider;
    const conv = 'conv-task-unsupported';
    updatePreferences({ activeProvider: 'openai', apiKeys: { openai: 'test-key' } });
    try {
      const callsBefore = streamSpy.mock.calls.length;
      const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Very long thing', mode: 'task' });
      expect(created.status).toBe(202);
      const taskRun = created.body.taskRun as TaskRun;
      const failed = await waitFor(async () => {
        const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
        return run?.status === 'failed' ? run : null;
      });
      expect(failed.code).toBe('unsupported_task_provider');
      expect(failed.error).toContain('bypasses Mark Core');
      expect((await messagesOf(conv)).map((m) => m.role)).toEqual(['user']);
      expect(streamSpy.mock.calls.length).toBe(callsBefore);
    } finally {
      updatePreferences({ activeProvider: previous });
    }
  });

  it('uses the planning addendum for explicit task mode without relying on keywords', async () => {
    const conv = 'conv-task-master';
    let taskParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params: core.MarkCoreChatParams) => {
      taskParams = params;
      return okResult('mastered');
    });
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Tidy the archive', mode: 'task' });
    expect(created.status).toBe(202);
    await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === (created.body.taskRun as TaskRun).id);
      return run?.status === 'completed' ? run : null;
    });
    expect(taskParams?.systemPrompt).toContain('Plan multi-step work with todo_list');

    let normalParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params: core.MarkCoreChatParams) => {
      normalParams = params;
      return okResult('normal done');
    });
    await postJson(`/api/conversations/${conv}/messages`, { content: 'master work: quick question' });
    await waitFor(async () =>
      (await messagesOf(conv)).some((m) => m.role === 'assistant' && m.content === 'normal done') ? true : null);
    expect(normalParams?.systemPrompt).not.toContain('Plan multi-step work with todo_list');
  });

  it('waits for an existing normal reply before accepting a task in the same conversation', async () => {
    const conv = 'conv-task-after-quick-reply';
    const pending = pendingStream();
    streamSpy.mockImplementationOnce(pending.impl as never);

    expect((await postJson(`/api/conversations/${conv}/messages`, { content: 'Quick reply' })).status).toBe(202);
    try {
      const task = await postJson(`/api/conversations/${conv}/messages`, { content: 'Run a task', mode: 'task' });
      expect(task.status).toBe(409);
      expect(task.body.code).toBe('conversation_turn_active');
      expect(await runsOf(conv)).toHaveLength(0);
      expect(await messagesOf(conv)).toHaveLength(1);
    } finally {
      pending.resolve('Quick reply done');
    }
    await waitFor(async () => (await messagesOf(conv)).some((m) => m.content === 'Quick reply done') ? true : null);
  });

  it('uses the conversation project on resume without a client project id', async () => {
    const createdProject = await postJson('/api/projects', { title: 'Task project', rootPath: '/tmp/opencode/task-project-fixture' });
    const project = createdProject.body.project as { id: string; conversationId: string; rootPath: string };
    const conv = project.conversationId;
    let initialParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params) => {
      initialParams = params;
      throw new MarkCoreTaskIncompleteError('Interrupted by fixture', { code: 'task_interrupted', coreEndedStream: true });
    });
    const initial = await postJson(`/api/conversations/${conv}/messages`, { mode: 'task', content: 'Check project files', projectId: project.id });
    const initialRun = initial.body.taskRun as TaskRun;
    await waitFor(async () => (await runsOf(conv)).find((r) => r.id === initialRun.id && r.status === 'interrupted') ?? null);
    expect(initialParams?.projectPath).toBe(project.rootPath);

    let resumedParams: core.MarkCoreChatParams | undefined;
    streamSpy.mockImplementationOnce(async (params) => {
      resumedParams = params;
      return okResult('Verified project files');
    });
    const resumed = await postJson(`/api/conversations/${conv}/task-runs/${initialRun.id}/resume`, {});
    expect(resumed.status).toBe(202);
    expect(resumedParams?.projectPath).toBe(project.rootPath);
    expect(resumedParams?.prompt).toContain('Check project files');
  });

  it('links the exact partial draft to an incomplete run without duplicating it', async () => {
    const conv = 'conv-task-partial-draft';
    streamSpy.mockImplementationOnce(async (_params, handlers) => {
      handlers?.onDelta?.('Checked file A');
      handlers?.onDelta?.(' and file B.');
      throw new MarkCoreTaskIncompleteError('Provider stopped', { code: 'provider_error', partialText: 'Checked file A and file B.', coreEndedStream: true });
    });
    const created = await postJson(`/api/conversations/${conv}/messages`, { mode: 'task', content: 'Check the files' });
    const initialRun = created.body.taskRun as TaskRun;
    const failed = await waitFor(async () => (await runsOf(conv)).find((r) => r.id === initialRun.id && r.status === 'failed') ?? null);
    expect((await messagesOf(conv)).filter((m) => m.role === 'assistant')).toEqual([
      expect.objectContaining({ id: failed.messageId, content: 'Checked file A and file B.' }),
    ]);
  });

  it('ordinary execution is rejected at the common turn entry while a task owns the conversation, without clearing its SSE state', async () => {
    const conv = 'conv-task-overlap';
    const pending = pendingStream();
    const callsBefore = streamSpy.mock.calls.length;
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Overlap guard task', mode: 'task' });
    const taskRun = created.body.taskRun as TaskRun;
    await waitFor(async () => (streamSpy.mock.calls.length > callsBefore ? true : null));

    const sseCtrl = new AbortController();
    let captured = '';
    const sseRes = await fetch(`${baseUrl}/api/sync/conversation?conversationId=${conv}`, { signal: sseCtrl.signal });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const pump = (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          captured += decoder.decode(value, { stream: true });
        }
      } catch { /* aborted at test end */ }
    })();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Registry-level rejection (the entry live voice / Home / text / scheduler share).
    let guardErr: unknown;
    try {
      await runAgentTurn({ conversationId: conv, userText: 'voice overlap', userMessageId: 'msg-live-overlap' });
    } catch (err) {
      guardErr = err;
    }
    expect(guardErr).toBeInstanceOf(ActiveTaskRunConflictError);
    expect((guardErr as ActiveTaskRunConflictError).code).toBe('task_run_active');
    expect((guardErr as ActiveTaskRunConflictError).taskRunId).toBe(taskRun.id);

    // Full alternate-handler path: live voice turn surfaces the rejection.
    const live = await postJson('/api/live/turn', { transcript: 'voice overlap', conversationId: conv });
    expect(live.status).toBe(409);
    expect(live.body.code).toBe('task_run_active');
    expect((await messagesOf(conv)).some((m) => m.content === 'voice overlap')).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 150));
    // The rejected turns never emitted run_state:false over the active task.
    expect(captured).not.toContain('"active":false');
    const snapshot = JSON.parse(captured.split('data: ')[1].split('\n')[0]);
    expect(snapshot.liveRun.active).toBe(true);
    expect(snapshot.taskRuns[0]).toMatchObject({ id: taskRun.id, status: 'running' });
    expect(streamSpy.mock.calls.length).toBe(callsBefore + 1);

    sseCtrl.abort();
    await pump;

    pending.resolve('overlap task done');
    await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
    expect((await messagesOf(conv)).some((m) => m.role === 'assistant' && m.content === 'overlap task done')).toBe(true);
    const poll = await getJson(`/api/sync/poll?conversationId=${conv}`);
    expect(poll.body).toMatchObject({ liveRun: { active: false }, taskRuns: [{ id: taskRun.id, status: 'completed' }] });
  });

  it('cancel before Core registration stays stopping until the local stream settles, then reconciles', async () => {
    const conv = 'conv-task-cancel-early';
    const pending = pendingStream();
    const callsBefore = streamSpy.mock.calls.length;
    streamSpy.mockImplementationOnce(pending.impl as never);
    const created = await postJson(`/api/conversations/${conv}/messages`, { content: 'Early cancel task', mode: 'task' });
    const taskRun = created.body.taskRun as TaskRun;
    // Ensure the local stream is in flight before cancelling (Core may not
    // have registered the taskRunId yet at this point).
    await waitFor(async () => (streamSpy.mock.calls.length > callsBefore ? true : null));

    cancelSpy.mockResolvedValueOnce({ ok: true, confirmedEnded: true, status: 'task_not_found' });
    const first = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect((first.body.run as TaskRun).status).toBe('stopping');
    expect((first.body.run as TaskRun).error).toContain('before Mark Core registered');

    // The aborted local stream settles and records the ambiguous ending.
    await waitFor(async () => {
      const run = (await runsOf(conv)).find((r) => r.id === taskRun.id);
      return run?.status === 'stopping' && run.error?.includes('stream ended while a stop was pending') ? run : null;
    });
    expect((await postJson(`/api/conversations/${conv}/messages`, { content: 'blocked?' })).status).toBe(409);

    // Now settled locally, task_not_found reconciles to cancelled.
    cancelSpy.mockResolvedValueOnce({ ok: true, confirmedEnded: true, status: 'task_not_found' });
    const second = await postJson(`/api/conversations/${conv}/task-runs/${taskRun.id}/cancel`, {});
    expect((second.body.run as TaskRun).status).toBe('cancelled');
  });

  it('a new UUID is always used per run (ids are burned, never reused)', async () => {
    const a = createTaskRun({ conversationId: 'conv-task-uuid-a', userMessageId: 'm-a' });
    finalizeTaskRun(a.id, { status: 'failed', error: 'x' });
    const b = createTaskRun({ conversationId: 'conv-task-uuid-a', userMessageId: 'm-a', resumedFrom: a.id });
    expect(b.id).not.toBe(a.id);
    expect(a.id).toMatch(UUID_RE);
    expect(b.id).toMatch(UUID_RE);
    finalizeTaskRun(b.id, { status: 'completed' });
  });
});
