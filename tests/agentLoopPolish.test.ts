import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConversation,
  getBilling,
  getMessages,
  getSessionPrecis,
  saveMessage,
  updateBilling,
  updatePreferences,
} from '../server/db';
import {
  AGENT_EXTERNAL_PROVIDER_TIMEOUT_MS,
  AGENT_SYSTEM_PROMPT_HOOK_MAX_CHARS,
  AGENT_TOOL_EVENT_EMIT_MIN_INTERVAL_MS,
  MARK_TOOL_NAMES,
  humanAgentErrorMessage,
  resolveTaskMaxRuntimeMs,
  runAgentTurn,
  setAgentSystemPromptHook,
} from '../server/agent';
import { MARK_CORE_TASK_MAX_RUNTIME_MS, MarkCoreTaskIncompleteError } from '../server/markCoreClient';
import * as core from '../server/markCoreClient';
import { sseBroker } from '../server/sse';

/**
 * Agent-loop polish: honest step outcomes/durations, cause-preserving
 * errors, deadline honesty, streamed-draft settling, tool-event fan-out
 * bounds, and the orchestrator system-prompt (vibe) hook seam.
 */
describe('agent loop polish', () => {
  beforeEach(() => {
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'test-model', dailyMemoryAutoExtract: false });
    updateBilling({ totalCredits: 1000, usedCredits: 0, usagePercent: 0 });
    setAgentSystemPromptHook(null);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    setAgentSystemPromptHook(null);
  });

  function seedConversation(conv: string, userText: string, userMessageId = 'u1') {
    createConversation({ id: conv, title: 'Loop Polish' });
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: userText, createdAt: new Date().toISOString() });
    return userMessageId;
  }

  it('resolveTaskMaxRuntimeMs: invalid means Core default, valid is clamped to the fixed 2h cap', () => {
    expect(MARK_CORE_TASK_MAX_RUNTIME_MS).toBe(7_200_000);
    expect(resolveTaskMaxRuntimeMs(undefined)).toBeUndefined();
    expect(resolveTaskMaxRuntimeMs(Number.NaN)).toBeUndefined();
    expect(resolveTaskMaxRuntimeMs(0)).toBeUndefined();
    expect(resolveTaskMaxRuntimeMs(-5)).toBeUndefined();
    expect(resolveTaskMaxRuntimeMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(resolveTaskMaxRuntimeMs(5_000)).toBe(5_000);
    expect(resolveTaskMaxRuntimeMs(7_200_000)).toBe(7_200_000);
    expect(resolveTaskMaxRuntimeMs(99_000_000)).toBe(7_200_000);
  });

  it('humanAgentErrorMessage maps known shapes without echoing raw provider bodies', () => {
    expect(humanAgentErrorMessage(new Error('Mark Core HTTP 401: bad key BODY-SECRET')))
      .toBe('The provider rejected the API key. Check it in Settings, then retry.');
    expect(humanAgentErrorMessage(new Error('HTTP 401'))).not.toContain('BODY-SECRET');
    expect(humanAgentErrorMessage(new Error('provider replied HTTP 404 model_missing')))
      .toContain('model or endpoint');
    expect(humanAgentErrorMessage(new Error('HTTP 429 too many requests')))
      .toContain('rate limited');
    expect(humanAgentErrorMessage(new Error('HTTP 503 upstream down')))
      .toContain('server error');
    expect(humanAgentErrorMessage(new Error('The operation timed out after 95000ms')))
      .toContain('timed out');
    expect(humanAgentErrorMessage(new TypeError('fetch failed')))
      .toContain("Couldn't reach the model provider");
    // Crafted in-file messages pass through untouched.
    const crafted = 'The model did not return a response. It finished without a reply. Check your provider and model in Settings — or that Mark Core is running — then retry.';
    expect(humanAgentErrorMessage(new Error(crafted))).toBe(crafted);
    // Unknown errors keep the long-standing generic fallback.
    expect(humanAgentErrorMessage(new Error('weird')))
      .toBe('No model response. Check your provider in Settings and retry.');
  });

  it('keeps the measured bounds: 95s external deadline, 50ms tool-event cadence, 2000-char hook cap, catalog intact', () => {
    expect(AGENT_EXTERNAL_PROVIDER_TIMEOUT_MS).toBe(95_000);
    expect(AGENT_TOOL_EVENT_EMIT_MIN_INTERVAL_MS).toBe(50);
    expect(AGENT_SYSTEM_PROMPT_HOOK_MAX_CHARS).toBe(2000);
    expect(new Set(MARK_TOOL_NAMES).size).toBe(MARK_TOOL_NAMES.length);
    expect(MARK_TOOL_NAMES).toContain('terminal');
    expect(MARK_TOOL_NAMES).toContain('mark_browser_control');
    expect(MARK_TOOL_NAMES).toContain('kanban_complete');
  });

  it('failed Core step is settled as error (never done/running) with the cause preserved and the draft précis settled once', async () => {
    const conv = 'conv-loop-core-fail';
    const userMessageId = seedConversation(conv, 'Question that fails mid stream');
    const emit = vi.spyOn(sseBroker, 'emit');
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (_req, handlers) => {
      handlers?.onDelta?.('Partial answer before the failure');
      throw new Error('Mark Core HTTP 503: upstream exploded\nsecond line SECRET-BODY');
    });

    let caught: unknown;
    try {
      await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Question that fails mid stream' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain('did not return a response');
    expect(message).toContain('Mark Core failed (Mark Core HTTP 503: upstream exploded)');
    expect(message).not.toContain('SECRET-BODY');

    // The partial draft survives (existing behavior) but its tool steps are
    // settled honestly: the failed generation step is 'error', not a
    // still-running spinner and not a green 'done'.
    const partial = getMessages(conv).find((m) => m.role === 'assistant');
    expect(partial?.content).toContain('Partial answer before the failure');
    const coreStep = partial?.toolRuns?.find((s) => s.id === 'step-mark-core');
    expect(coreStep?.status).toBe('error');
    expect(coreStep?.output).toContain('503');
    expect(typeof coreStep?.durationMs).toBe('number');
    expect(coreStep!.durationMs!).toBeGreaterThanOrEqual(1);
    expect(partial?.toolRuns?.every((s) => s.status !== 'running')).toBe(true);
    expect(getSessionPrecis(conv)?.messageCount).toBe(2);

    const runError = emit.mock.calls.find((c) => c[1] === 'run_error');
    expect(String((runError?.[2] as { message?: string })?.message || '')).toContain('did not return a response');
  });

  it('tool-syntax leak reply is discarded honestly and persists no fake assistant draft', async () => {
    const conv = 'conv-loop-leak';
    const userMessageId = seedConversation(conv, 'Do the thing with tools');
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async () => ({
      text: '<invoke name="terminal">run it</invoke>',
      modelUsed: 'test',
      engine: 'test',
      toolEvents: [],
    }));

    let caught: unknown;
    try {
      await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Do the thing with tools' });
    } catch (err) {
      caught = err;
    }
    const message = caught instanceof Error ? caught.message : '';
    expect(message).toContain('did not return a response');
    expect(message).toContain('tool-call syntax instead of running tools');
    expect(getMessages(conv).some((m) => m.role === 'assistant')).toBe(false);
  });

  it('task turn ending empty over a finished stream surfaces MarkCoreTaskIncompleteError with clamped budget', async () => {
    const conv = 'conv-loop-task-empty';
    const userMessageId = seedConversation(conv, 'Run the durable task');
    let seenMaxRuntimeMs: number | undefined;
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (req) => {
      seenMaxRuntimeMs = req.maxRuntimeMs;
      return { text: '', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });

    let caught: unknown;
    try {
      await runAgentTurn({
        conversationId: conv,
        userMessageId,
        userText: 'Run the durable task',
        taskRunId: 'task-loop-1',
        taskMaxRuntimeMs: 99_000_000,
      });
    } catch (err) {
      caught = err;
    }
    expect(seenMaxRuntimeMs).toBe(7_200_000);
    expect(caught).toBeInstanceOf(MarkCoreTaskIncompleteError);
    const incomplete = caught as MarkCoreTaskIncompleteError;
    expect(incomplete.code).toBe('task_not_completed');
    expect(incomplete.coreEndedStream).toBe(true);
    expect(incomplete.executedToolOutcomeUnknown).toBe(false);
    expect(incomplete.message).toContain('did not return a response');
  });

  it('direct provider HTTP failure is reported with status + Settings hint, never the API key', async () => {
    updatePreferences({ activeProvider: 'openai', activeModel: 'gpt-test', apiKeys: { openai: 'sk-test-secret-key' } });
    const conv = 'conv-loop-openai-401';
    const userMessageId = seedConversation(conv, 'Hello via direct provider');
    vi.stubGlobal('fetch', vi.fn(async () => (
      { ok: false, status: 401, statusText: 'Unauthorized' } as Response
    )));

    let caught: unknown;
    try {
      await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Hello via direct provider' });
    } catch (err) {
      caught = err;
    }
    const message = caught instanceof Error ? caught.message : '';
    expect(message).toContain('The selected provider (openai) did not return a response.');
    expect(message).toContain('Provider failed (Provider returned HTTP 401');
    expect(message).toContain('check your API key in Settings');
    expect(message).toContain('Check the model and API key in Settings');
    expect(message).not.toContain('sk-test-secret-key');
  });

  it('direct provider call is bounded by the 95s deadline and aborts with a human timeout', async () => {
    vi.useFakeTimers();
    updatePreferences({ activeProvider: 'openai', activeModel: 'gpt-test', apiKeys: { openai: 'sk-test-secret-key' } });
    const conv = 'conv-loop-openai-timeout';
    const userMessageId = seedConversation(conv, 'Hello that hangs');
    vi.stubGlobal('fetch', vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })));

    const turn = runAgentTurn({ conversationId: conv, userMessageId, userText: 'Hello that hangs' });
    const assertion = expect(turn).rejects.toThrow('timed out after 95000ms');
    await vi.advanceTimersByTimeAsync(AGENT_EXTERNAL_PROVIDER_TIMEOUT_MS);
    await assertion;
  });

  it('system-prompt hook appends a bounded fragment, exposes a minimal context, and a throwing hook never breaks the turn', async () => {
    const conv = 'conv-loop-vibe';
    const userMessageId = seedConversation(conv, 'Give me the vibe check');
    let capturedSystemPrompt = '';
    let capturedCtx: unknown;
    setAgentSystemPromptHook((ctx) => {
      capturedCtx = ctx;
      return 'VIBE-TONE: crisp and warm';
    });
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (req) => {
      capturedSystemPrompt = req.systemPrompt || '';
      return { text: 'Vibe reply', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });

    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
    expect(reply.content).toBe('Vibe reply');
    expect(capturedSystemPrompt).toContain('VIBE-TONE: crisp and warm');
    expect(capturedSystemPrompt).toContain('[Current conversation ID: conv-loop-vibe]');
    expect(capturedCtx).toEqual({
      conversationId: conv,
      userText: 'Give me the vibe check',
      isTaskRun: false,
      hasProjectWorkspace: false,
    });

    // Oversize fragments are capped at 2000 chars (chars past the cap drop).
    setAgentSystemPromptHook(() => 'x'.repeat(1999) + 'B' + 'C'.repeat(500));
    await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
    expect(capturedSystemPrompt).toContain('B');
    expect(capturedSystemPrompt).not.toContain('CCC');

    // A throwing hook is ignored: the turn still completes normally.
    setAgentSystemPromptHook(() => { throw new Error('hook boom'); });
    const reply2 = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
    expect(reply2.content).toBe('Vibe reply');
    expect(capturedSystemPrompt).not.toContain('VIBE-TONE');
  });

  it('tool-event live fan-out is coalesced to ~50ms while every step is still merged into the final message', async () => {
    const conv = 'conv-loop-tool-storm';
    const userMessageId = seedConversation(conv, 'Storm of tool events');
    const onTaskSteps = vi.fn();
    const stormEvents = Array.from({ length: 20 }, (_, i) => ({ id: 'tool-' + i, tool: 'terminal', label: 'Tool ' + i, status: 'running' }));
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (_req, handlers) => {
      for (const ev of stormEvents) {
        handlers?.onTool?.(ev);
      }
      return { text: 'Storm reply', modelUsed: 'test', engine: 'test', toolEvents: stormEvents.map((e) => ({ ...e, status: 'done' })) };
    });

    const reply = await runAgentTurn({
      conversationId: conv,
      userMessageId,
      userText: 'Storm of tool events',
      taskRunId: 'task-loop-storm',
      onTaskSteps,
    });
    expect(reply.content).toBe('Storm reply');
    // All 20 tool steps survive in the settled message…
    const toolSteps = (reply.toolRuns || []).filter((s) => s.id.startsWith('tool-'));
    expect(toolSteps).toHaveLength(20);
    // …but live checkpoint fan-out was coalesced far below one call per event.
    expect(onTaskSteps.mock.calls.length).toBeLessThan(20);
    expect(onTaskSteps.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('billing percent never becomes NaN when totalCredits is 0', async () => {
    updateBilling({ totalCredits: 0, usedCredits: 0, usagePercent: 0 });
    const conv = 'conv-loop-billing';
    const userMessageId = seedConversation(conv, 'Billing zero check');
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async () => ({
      text: 'Billing reply',
      modelUsed: 'test',
      engine: 'test',
      toolEvents: [],
    }));

    await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Billing zero check' });
    const billing = getBilling();
    expect(Number.isFinite(billing.usagePercent)).toBe(true);
    expect(billing.usagePercent).toBe(0);
    expect(billing.usedCredits).toBe(0);
  });
});
