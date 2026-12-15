import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const recorder = vi.hoisted(() => ({
  replay: vi.fn(),
  start: vi.fn(),
  status: vi.fn(),
  stop: vi.fn(),
  cancel: vi.fn(),
  note: vi.fn(),
}));
vi.mock('../server/learnRecorder.ts', () => ({
  replayLearnedBrowserSteps: recorder.replay,
  startLearnRecording: recorder.start,
  getLearnRecordingStatus: recorder.status,
  stopLearnRecording: recorder.stop,
  cancelLearnRecording: recorder.cancel,
  addLearnRecordingNote: recorder.note,
}));

import * as core from '../server/markCoreClient';
import { app } from '../server/index';
import { db as serverDb, getMessages, getPreferences, saveMessage, setComputerUseEmergencyStopped, updatePreferences } from '../server/db';
import { runAgentTurn } from '../server/agent';
import {
  buildWorkflowContextForPrompt,
  createWorkflow,
  deleteWorkflow,
  executeLearnedWorkflow,
  getWorkflow,
  listWorkflows,
  resolveWorkflowExecution,
  searchWorkflows,
  updateWorkflow,
} from '../server/workflows';
import { createTaskRun, finalizeTaskRun, getTaskRun, listTaskRuns } from '../server/taskRuns';
import type { LearnedWorkflowStep } from '../shared/types';

vi.setConfig({ testTimeout: 20000 });

let server: Server;
let baseUrl = '';
let streamSpy: ReturnType<typeof vi.spyOn<typeof core, 'runMarkCoreTurnStream'>>;
let cancelSpy: ReturnType<typeof vi.spyOn<typeof core, 'cancelMarkCoreTask'>>;
const streamCalls: Array<Record<string, unknown>> = [];

let convSeq = 0;
function nextConv(prefix = 'wf-conv'): string {
  convSeq += 1;
  return `${prefix}-${convSeq}`;
}

function step(partial: Partial<LearnedWorkflowStep> & Pick<LearnedWorkflowStep, 'kind' | 'label'>): LearnedWorkflowStep {
  return { id: `step-${Math.random().toString(36).slice(2, 8)}`, ...partial };
}

async function postJson(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function patchJson(path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function deleteJson(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, { method: 'DELETE', headers });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function getJson(path: string, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, { headers });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function waitFor<T>(fn: () => T | null | undefined, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const EVIL_HEADERS = { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' };

beforeAll(async () => {
  cancelSpy = vi.spyOn(core, 'cancelMarkCoreTask').mockResolvedValue({ ok: false, confirmedEnded: false, error: 'not stubbed' } as never);
  streamSpy = vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation((async (
    params: Record<string, unknown>,
    handlers?: { onDelta?: (text: string) => void },
  ) => {
    streamCalls.push(params);
    handlers?.onDelta?.('Workflow completed.');
    return { text: 'Workflow completed.', toolEvents: [], modelUsed: 'fixture', engine: 'fixture' };
  }) as never);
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

beforeEach(() => {
  setComputerUseEmergencyStopped(false);
  updatePreferences({ activeProvider: 'antigravity', hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
  recorder.replay.mockReset().mockResolvedValue({
    ok: true, completedCount: 2, logs: ['replayed ok'],
  });
  const idleState = {
    active: false, sessionId: null, startedAt: null, tabId: null, stepCount: 0, steps: [], pausedForVerification: false, error: null,
  };
  recorder.start.mockReset().mockResolvedValue({ ...idleState, active: true, sessionId: 'sess-1', startedAt: 123, tabId: 'tab-1' });
  recorder.status.mockReset().mockReturnValue({ ...idleState, active: true, sessionId: 'sess-1', startedAt: 123, tabId: 'tab-1', stepCount: 1 });
  recorder.stop.mockReset().mockResolvedValue({
    state: idleState,
    steps: [step({ kind: 'navigate', label: 'Open inbox', url: 'https://example.com/inbox' })],
    suggestedInstructions: 'Reply to the client.',
  });
  recorder.cancel.mockReset().mockReturnValue(idleState);
  recorder.note.mockReset().mockReturnValue({ ...idleState, active: true, sessionId: 'sess-1', stepCount: 2 });
});

describe('workflow CRUD, {{param}} extraction, and secret redaction', () => {
  it('creates a workflow, extracts parameters, and never persists secret step values', () => {
    const workflow = createWorkflow({
      name: 'Client Response',
      aliases: ['reply to client'],
      description: 'Reply to the client about their project',
      instructions: 'Reply to {{client}} about {{topic}}. Sign off as the team. api_key=sk-live-1234567890 should never be stored.',
      steps: [
        step({ kind: 'navigate', label: 'Open inbox', url: 'https://example.com/inbox' }),
        step({ kind: 'fill_secret', label: 'Fill password', value: 'SuperSecretPassword123', secretHint: 'password' }),
        step({
          kind: 'fill',
          label: 'Write reply for {{client}}',
          value: 'Hello {{client}}, following up on {{topic}}.',
          target: { role: 'textbox', name: 'Reply' },
        }),
      ],
    });
    expect(workflow.slug).toBe('client-response');
    expect(workflow.parameters).toEqual(['client', 'topic']);
    expect(workflow.instructions).not.toContain('sk-live-1234567890');
    const secretStep = workflow.steps.find((s) => s.kind === 'fill_secret');
    expect(secretStep?.value).toBeUndefined();
    const fillStep = workflow.steps.find((s) => s.kind === 'fill');
    expect(fillStep?.value).toContain('{{client}}');

    const row = serverDb.prepare('SELECT steps_json, instructions FROM learned_workflows WHERE id = ?').get(workflow.id) as { steps_json: string; instructions: string };
    expect(row.steps_json).not.toContain('SuperSecretPassword123');
    expect(row.instructions).not.toContain('sk-live-1234567890');

    const updated = updateWorkflow(workflow.id, {
      instructions: 'Reply to {{client}} in a {{tone}} tone about {{topic}}.',
    });
    expect(updated?.parameters).toEqual(['client', 'tone', 'topic']);
    expect(updated?.slug).toBe('client-response');

    const listed = listWorkflows({ q: 'client response', limit: 5 });
    expect(listed.workflows[0]?.id).toBe(workflow.id);

    expect(deleteWorkflow(workflow.id)).toBe(true);
    expect(getWorkflow(workflow.id)).toBeNull();
    expect(deleteWorkflow(workflow.id)).toBe(false);
  });

  it('rejects a nameless workflow and unknown sources', () => {
    expect(() => createWorkflow({ name: '   ' })).toThrow(/name is required/i);
    expect(() => createWorkflow({ name: 'Bad Source', source: 'telepathy' as never })).toThrow(/source/i);
  });

  it('drops values for widened secret shapes inspected across label and target fields', () => {
    const workflow = createWorkflow({
      name: 'Payment Form',
      instructions: 'Fill the payment form.',
      steps: [
        step({
          kind: 'fill', label: 'Card number', value: '4111-2222-3333-4444',
          target: { name: 'Card Number', cssSelector: 'input[name=card]' },
        }),
        step({
          kind: 'fill', label: 'One-time code', value: '482916',
          target: { id: 'otp-input', testId: 'otp-field' },
        }),
        step({
          kind: 'fill', label: 'Enter PIN', value: '9753',
          target: { placeholder: 'PIN digits' },
        }),
        step({
          kind: 'fill', label: 'Expiry date', value: '12/30',
          target: { label: 'Security code expiry' },
        }),
        step({
          kind: 'fill', label: 'Bank routing', value: '021000021',
          target: { cssSelector: 'input[data-field=routing]' },
        }),
        step({
          kind: 'fill', label: 'Shipping city', value: 'Mumbai',
          target: { name: 'City' },
        }),
      ],
    });
    const byLabel = (fragment: string) => workflow.steps.find((s) => s.label.includes(fragment));
    expect(byLabel('Card number')?.value).toBeUndefined();
    expect(byLabel('One-time code')?.value).toBeUndefined();
    expect(byLabel('Enter PIN')?.value).toBeUndefined();
    expect(byLabel('Expiry date')?.value).toBeUndefined();
    expect(byLabel('Bank routing')?.value).toBeUndefined();
    expect(byLabel('Shipping city')?.value).toBe('Mumbai');
    const row = serverDb.prepare('SELECT steps_json FROM learned_workflows WHERE id = ?').get(workflow.id) as { steps_json: string };
    expect(row.steps_json).not.toContain('4111-2222-3333-4444');
    expect(row.steps_json).not.toContain('482916');
    expect(row.steps_json).not.toContain('021000021');
  });

  it('enforces the step kind enum, the 250-step cap, and length bounds before write', () => {
    expect(() => createWorkflow({
      name: 'Bad Kind',
      steps: [step({ kind: 'hover' as never, label: 'Hover thing' })],
    })).toThrow(/Invalid workflow step kind/);
    expect(() => createWorkflow({
      name: 'Too Many Steps',
      steps: Array.from({ length: 251 }, (_, i) => step({ kind: 'agent_note', label: `note ${i}` })),
    })).toThrow(/capped at 250/);

    const bounded = createWorkflow({
      name: 'Bounded Workflow',
      instructions: 'workflow '.repeat(3000),
      steps: [step({
        kind: 'fill',
        label: 'label '.repeat(200),
        value: 'hello '.repeat(1000),
        url: 'https://example.com/' + 'a'.repeat(3000),
        target: { name: 'City' },
      })],
    });
    expect(bounded.instructions).toHaveLength(20000);
    expect(bounded.steps[0].label.length).toBeLessThanOrEqual(300);
    expect(bounded.steps[0].value).toHaveLength(2000);
    expect((bounded.steps[0].url ?? '').length).toBeLessThanOrEqual(2000);

    const credentialedUrl = createWorkflow({
      name: 'Credential Url',
      instructions: 'Open the thing.',
      steps: [step({ kind: 'navigate', label: 'Open', url: 'https://user:secretpass@example.com/path' })],
    });
    expect(credentialedUrl.steps[0].url).not.toContain('secretpass');
    expect(credentialedUrl.steps[0].url).toContain('[redacted]@example.com');

    expect(() => updateWorkflow(bounded.id, {
      steps: [step({ kind: 'teleport' as never, label: 'Nope' })],
    })).toThrow(/Invalid workflow step kind/);
  });
});

describe('BM25 scaling over 150+ workflows', () => {
  it('ranks relevant workflows first and returns nothing for nonsense queries', () => {
    const topics = ['invoice', 'email', 'report', 'image', 'spreadsheet'];
    for (let i = 0; i < 160; i += 1) {
      const topic = topics[i % topics.length];
      createWorkflow({
        name: `Bulk ${topic} workflow ${i}`,
        description: `Handle bulk ${topic} items number ${i}`,
        instructions: `Process the ${topic} item ${i} carefully and file it.`,
      });
    }
    const ranked = searchWorkflows('invoice filing', 5);
    expect(ranked.length).toBeGreaterThan(0);
    expect(ranked[0].workflow.name).toContain('invoice');
    expect(ranked[0].score).toBeGreaterThan(0);

    const page = listWorkflows({ q: 'invoice', limit: 5, offset: 0 });
    expect(page.workflows).toHaveLength(5);
    expect(page.total).toBeGreaterThanOrEqual(32);
    expect(page.workflows.every((w) => w.name.includes('invoice') || w.description.includes('invoice'))).toBe(true);

    const page2 = listWorkflows({ q: 'invoice', limit: 5, offset: 5 });
    expect(page2.workflows[0]?.id).not.toBe(page.workflows[0]?.id);
    expect(searchWorkflows('zzzqqqnonexistent', 5)).toEqual([]);
    expect(listWorkflows({ limit: 3 }).workflows).toHaveLength(3);
  });
});

describe('deterministic resolution', () => {
  it('resolves exact name, slug, and alias matches with args', () => {
    const workflow = createWorkflow({
      name: 'Video Creation',
      aliases: ['make a clip'],
      instructions: 'Create a short video clip from the brief.',
    });
    const byName = resolveWorkflowExecution('run the Video Creation workflow to make a clip');
    expect(byName.kind).toBe('exact');
    if (byName.kind === 'exact') {
      expect(byName.workflow.id).toBe(workflow.id);
      expect(byName.args).toContain('make a clip');
    }
    const bySlug = resolveWorkflowExecution('execute workflow video-creation');
    expect(bySlug.kind).toBe('exact');
    if (bySlug.kind === 'exact') expect(bySlug.workflow.id).toBe(workflow.id);
    const byAlias = resolveWorkflowExecution('run the make a clip workflow for the launch');
    expect(byAlias.kind).toBe('exact');
    if (byAlias.kind === 'exact') expect(byAlias.workflow.id).toBe(workflow.id);
  });

  it('does not match ordinary, how-to, CUA, learn, or Spotify prompts', () => {
    const negatives = [
      'Tell me about the Video Creation workflow.',
      'How do I run the Video Creation workflow?',
      'What is the Video Creation workflow?',
      '/learn Video Creation',
      '/cua open the Video Creation workflow app',
      'pause Spotify',
      'Write a summary of the reports',
      'run tests',
      "don't run the Video Creation workflow",
    ];
    for (const text of negatives) {
      expect(resolveWorkflowExecution(text).kind).toBe('none');
    }
  });

  it('reports ambiguous when two workflows share the exact name', () => {
    const a = createWorkflow({ name: 'Daily Cleanup', instructions: 'Clean up workspace A.' });
    const b = createWorkflow({ name: 'Daily Cleanup', instructions: 'Clean up workspace B.' });
    expect(a.slug).toBe('daily-cleanup');
    expect(b.slug).toBe('daily-cleanup-2');
    const resolution = resolveWorkflowExecution('run the Daily Cleanup workflow');
    expect(resolution.kind).toBe('ambiguous');
    if (resolution.kind === 'ambiguous') {
      expect(new Set(resolution.candidates.map((c) => c.id))).toEqual(new Set([a.id, b.id]));
    }
  });

  it('builds bounded prompt context only for prompts mentioning a workflow', () => {
    createWorkflow({
      name: 'Quarterly Review',
      description: 'Prepare the quarterly review pack',
      instructions: 'Collect metrics, draft the review summary, and list risks for {{team}}.',
    });
    const block = buildWorkflowContextForPrompt('run the Quarterly Review workflow for Ops');
    expect(block).toContain('Quarterly Review');
    expect(block).toContain('Collect metrics');
    expect(block.length).toBeLessThanOrEqual(2000);
    const mention = buildWorkflowContextForPrompt('Please summarize the Quarterly Review workflow for me');
    expect(mention).toContain('Quarterly Review');
    expect(buildWorkflowContextForPrompt('what is the weather today?')).toBe('');
    expect(buildWorkflowContextForPrompt('pause Spotify')).toBe('');
  });
});

describe('task run workflow provenance', () => {
  it('persists workflowId/workflowName on task_runs in both column spellings', () => {
    const workflow = createWorkflow({ name: 'Provenance Workflow', instructions: 'Do the provenance thing.' });
    const conv = nextConv('wf-prov');
    const userMessageId = `msg-${conv}`;
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: 'run it', createdAt: new Date().toISOString() });
    const run = createTaskRun({ conversationId: conv, userMessageId, workflowId: workflow.id, workflowName: workflow.name });
    const fetched = getTaskRun(run.id);
    expect(fetched?.workflowId).toBe(workflow.id);
    expect(fetched?.workflowName).toBe('Provenance Workflow');
    const row = serverDb.prepare('SELECT workflow_id, workflow_name, workflowId, workflowName FROM task_runs WHERE id = ?').get(run.id) as Record<string, string>;
    expect(row.workflow_id).toBe(workflow.id);
    expect(row.workflowId).toBe(workflow.id);
    expect(row.workflow_name).toBe('Provenance Workflow');
    finalizeTaskRun(run.id, { status: 'completed' });
  });
});

describe('execution engine', () => {
  it('runs a pure text workflow straight through the agent with no replay and no escalation', async () => {
    const workflow = createWorkflow({
      name: 'Friendly Reply',
      source: 'text',
      instructions: 'Write a friendly reply to {{client}} about their launch.',
      steps: [],
    });
    streamCalls.length = 0;
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-text'),
      userText: 'run the Friendly Reply workflow',
      args: { client: 'Acme' },
      model: 'some-model',
      provider: 'some-provider',
    });
    expect(result.ok).toBe(true);
    expect(result.status).toBe('completed');
    expect(result.content).toContain('Workflow completed.');
    expect(recorder.replay).not.toHaveBeenCalled();
    expect(streamCalls).toHaveLength(1);
    const params = streamCalls[0];
    expect(String(params.prompt)).toContain('Write a friendly reply');
    expect(String(params.prompt)).toContain('Acme');
    expect(params.hostControlAllowed).toBe(false);
    // model/provider opts are accepted but never forwarded as overrides.
    expect(params.model).toBe('deepseek-v4-flash:free');
    expect(params.provider).toBe('antigravity');
    expect(String(params.systemPrompt)).not.toContain('Learned workflow instructions provided because');
    expect(params.cua).toBeUndefined();
    expect((params as Record<string, unknown>).cuaToken).toBeUndefined();
    expect(getWorkflow(workflow.id)?.runCount).toBeGreaterThanOrEqual(1);
  });

  it('replays browser steps first, forwards progress, then hands off to the agent on partial failure', async () => {
    const steps: LearnedWorkflowStep[] = [
      step({ kind: 'navigate', label: 'Open inbox', url: 'https://example.com/inbox' }),
      step({ kind: 'fill', label: 'Reply to {{client}}', value: 'Hello {{client}}', target: { role: 'textbox', name: 'Reply' } }),
      step({ kind: 'click', label: 'Send reply', target: { role: 'button', name: 'Send' } }),
    ];
    const workflow = createWorkflow({
      name: 'Inbox Reply',
      source: 'mixed',
      instructions: 'Reply in the inbox and send.',
      steps,
    });
    recorder.replay.mockImplementation(async (replaySteps: LearnedWorkflowStep[], opts?: { onStep?: (...a: any[]) => void }) => {
      opts?.onStep?.(0, replaySteps[0], 'ok');
      opts?.onStep?.(1, replaySteps[1], 'failed', 'textbox moved');
      return { ok: false, completedCount: 1, failedStepIndex: 1, error: 'textbox moved', logs: ['navigated to inbox', 'fill failed: textbox moved'] };
    });
    const progress: Array<Record<string, unknown>> = [];
    streamCalls.length = 0;
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-hybrid'),
      userText: 'run the Inbox Reply workflow for Acme',
      args: 'Acme',
      onStepProgress: (receipt) => { progress.push(receipt as unknown as Record<string, unknown>); },
    });
    expect(progress.map((p) => p.status)).toEqual(['ok', 'failed']);
    expect(recorder.replay).toHaveBeenCalledTimes(1);
    const replayCall = recorder.replay.mock.calls[0] as unknown as [LearnedWorkflowStep[], { parameters?: Record<string, string> }];
    expect(replayCall[1].parameters).toEqual({ client: 'Acme' });
    expect(result.ok).toBe(true);
    expect(result.replay?.failedStepIndex).toBe(1);
    expect(streamCalls).toHaveLength(1);
    expect(String(streamCalls[0].prompt)).toContain('textbox moved');
    expect(String(streamCalls[0].prompt)).toContain('Reply in the inbox and send.');
    expect(streamCalls[0].hostControlAllowed).toBe(false);
    expect(streamCalls[0].cua).toBeUndefined();
  });

  it('agent_note-only workflows skip replay and run as text workflows', async () => {
    const workflow = createWorkflow({
      name: 'Note Only',
      source: 'text',
      instructions: 'Follow the notes.',
      steps: [step({ kind: 'agent_note', label: 'Be concise' })],
    });
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-note'),
      userText: 'run the Note Only workflow',
      args: 'please',
    });
    expect(result.ok).toBe(true);
    expect(recorder.replay).not.toHaveBeenCalled();
  });

  it('pauses cleanly for human verification in Mark Browser without calling the agent', async () => {
    const workflow = createWorkflow({
      name: 'Verify Login',
      source: 'show',
      instructions: 'Sign in and open the dashboard.',
      steps: [
        step({ kind: 'navigate', label: 'Open site', url: 'https://example.com/login' }),
        step({ kind: 'pause_for_verification', label: 'Complete verification' }),
      ],
    });
    recorder.replay.mockResolvedValue({
      ok: false, completedCount: 1, pausedForVerification: true, pausedReason: 'Complete the human verification challenge', logs: ['paused at verification'],
    });
    streamCalls.length = 0;
    const conv = nextConv('wf-pause');
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: conv,
      userText: 'run the Verify Login workflow',
    });
    expect(result.status).toBe('paused');
    expect(result.pausedForVerification).toBe(true);
    expect(result.content).toContain('Mark Browser');
    expect(result.content).toContain('Verify Login');
    expect(streamCalls).toHaveLength(0);
    const messages = getMessages(conv);
    expect(messages.some((m) => m.role === 'assistant' && m.content.includes('Mark Browser'))).toBe(true);
  });

  it('forces hostControlAllowed:false even when Full Access is on', async () => {
    updatePreferences({ fullAccess: true });
    expect(getPreferences().fullAccess).toBe(true);
    expect(getPreferences().hostControlAllowed).toBe(true);
    const workflow = createWorkflow({
      name: 'Full Access Guard',
      instructions: 'Do the guarded thing.',
      steps: [],
    });
    streamCalls.length = 0;
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-fullaccess'),
      userText: 'run the Full Access Guard workflow',
    });
    expect(result.ok).toBe(true);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0].hostControlAllowed).toBe(false);
    expect(streamCalls[0].cua).toBeUndefined();
    expect((streamCalls[0] as Record<string, unknown>).cuaToken).toBeUndefined();
  });

  it('never pastes secret-keyed args into the prompt, while replay still receives them', async () => {
    const workflow = createWorkflow({
      name: 'Code Entry',
      source: 'mixed',
      instructions: 'Reply to {{client}} and enter the verification code.',
      steps: [
        step({ kind: 'fill', label: 'Verification code', value: '{{verificationCode}}', target: { name: 'Code' } }),
      ],
    });
    expect(workflow.parameters).toContain('verificationCode');
    streamCalls.length = 0;
    const result = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-secretargs'),
      userText: 'run the Code Entry workflow',
      args: { client: 'Acme', verificationCode: '482916-secret', password: 'hunter2-secret' },
    });
    expect(result.ok).toBe(true);
    expect(streamCalls).toHaveLength(1);
    const prompt = String(streamCalls[0].prompt);
    expect(prompt).not.toContain('482916-secret');
    expect(prompt).not.toContain('hunter2-secret');
    expect(prompt).toContain('Acme');
    expect(prompt).toContain('[redacted]');
    const replayCall = recorder.replay.mock.calls[0] as unknown as [unknown, { parameters?: Record<string, string> }];
    expect(replayCall[1].parameters?.verificationCode).toBe('482916-secret');
    expect(replayCall[1].parameters?.password).toBe('hunter2-secret');
    expect(replayCall[1].parameters?.client).toBe('Acme');
  });

  it('pauses terminally for secret input (flagged and onStep-paused shapes) with zero agent calls', async () => {
    const workflow = createWorkflow({
      name: 'Secret Gate',
      source: 'show',
      instructions: 'Sign in with the secret.',
      steps: [
        step({ kind: 'navigate', label: 'Open login', url: 'https://example.com/login' }),
        step({ kind: 'fill_secret', label: 'Fill password', secretHint: 'password' }),
      ],
    });

    recorder.replay.mockResolvedValue({
      ok: false, completedCount: 1, pausedForSecret: true,
      pausedReason: 'Secret input required for the password field', logs: ['paused at secret'],
    });
    streamCalls.length = 0;
    const flagged = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-secretpause'),
      userText: 'run the Secret Gate workflow',
    });
    expect(flagged.status).toBe('paused');
    expect(flagged.pausedForSecret).toBe(true);
    expect(flagged.pauseKind).toBe('secret');
    expect(flagged.content).toContain('Mark Browser');
    expect(streamCalls).toHaveLength(0);

    // The shipped recorder pauses secret steps via onStep('paused') with a
    // reason and no flag — that shape must also stop terminally.
    recorder.replay.mockImplementation(async (replaySteps: LearnedWorkflowStep[], opts?: { onStep?: (...a: any[]) => void }) => {
      opts?.onStep?.(1, replaySteps[1], 'paused', 'Secret input required for the password field');
      return { ok: false, completedCount: 1, pausedReason: 'Secret input required for the password field', logs: ['paused at secret'] };
    });
    const viaStep = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-secretpause2'),
      userText: 'run the Secret Gate workflow',
    });
    expect(viaStep.status).toBe('paused');
    expect(viaStep.pausedForSecret).toBe(true);
    expect(streamCalls).toHaveLength(0);
  });

  it('stops terminally on replay abort flag, aborted signal, and pre-replay Emergency Stop', async () => {
    const workflow = createWorkflow({
      name: 'Abort Gate',
      source: 'show',
      instructions: 'Do abortable things.',
      steps: [
        step({ kind: 'navigate', label: 'Open site', url: 'https://example.com/' }),
        step({ kind: 'click', label: 'Click thing', target: { role: 'button', name: 'Go' } }),
      ],
    });

    recorder.replay.mockResolvedValue({ ok: false, completedCount: 0, aborted: true, logs: ['Replay aborted'] });
    streamCalls.length = 0;
    const byFlag = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-abortflag'),
      userText: 'run the Abort Gate workflow',
    });
    expect(byFlag.status).toBe('aborted');
    expect(byFlag.content).toContain('Emergency Stop');
    expect(streamCalls).toHaveLength(0);

    recorder.replay.mockResolvedValue({ ok: true, completedCount: 2, logs: ['replayed ok'] });
    const controller = new AbortController();
    controller.abort();
    const bySignal = await executeLearnedWorkflow({
      workflowId: workflow.id,
      conversationId: nextConv('wf-abortsignal'),
      userText: 'run the Abort Gate workflow',
      signal: controller.signal,
    });
    expect(bySignal.status).toBe('aborted');
    expect(streamCalls).toHaveLength(0);

    recorder.replay.mockClear();
    setComputerUseEmergencyStopped(true);
    try {
      const byStop = await executeLearnedWorkflow({
        workflowId: workflow.id,
        conversationId: nextConv('wf-abortstop'),
        userText: 'run the Abort Gate workflow',
      });
      expect(byStop.status).toBe('aborted');
      expect(recorder.replay).not.toHaveBeenCalled();
      expect(streamCalls).toHaveLength(0);
    } finally {
      setComputerUseEmergencyStopped(false);
    }
  });

  it('fails cleanly for an unknown workflow id', async () => {
    const result = await executeLearnedWorkflow({ workflowId: 'wf-does-not-exist', conversationId: nextConv('wf-missing'), userText: 'run it' });
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('not found');
  });
});

describe('HTTP workflow routes', () => {
  it('creates, lists, patches, and deletes workflows; cross-origin writes are refused', async () => {
    const created = await postJson('/api/workflows', {
      name: 'HTTP Workflow',
      instructions: 'Do HTTP things for {{target}}.',
      steps: [step({ kind: 'fill_secret', label: 'Fill token', value: 'token=HTTPSECRET99', secretHint: 'token' })],
    });
    expect(created.status).toBe(201);
    expect(created.body.workflow.parameters).toEqual(['target']);
    expect(JSON.stringify(created.body.workflow)).not.toContain('HTTPSECRET99');
    const id = created.body.workflow.id as string;

    const evilCreate = await postJson('/api/workflows', { name: 'Evil Workflow', instructions: 'nope' }, EVIL_HEADERS);
    expect(evilCreate.status).toBe(403);
    expect(evilCreate.body.code).toBe('sensitive_write_forbidden');
    expect(getWorkflow(id)?.name).toBe('HTTP Workflow');

    const list = await getJson('/api/workflows?q=HTTP%20Workflow&limit=5');
    expect(list.status).toBe(200);
    expect(list.body.workflows.some((w: any) => w.id === id)).toBe(true);

    const patched = await patchJson(`/api/workflows/${id}`, { description: 'Updated description' });
    expect(patched.status).toBe(200);
    expect(patched.body.workflow.description).toBe('Updated description');

    const evilPatch = await patchJson(`/api/workflows/${id}`, { name: 'Hacked' }, EVIL_HEADERS);
    expect(evilPatch.status).toBe(403);
    expect(getWorkflow(id)?.name).toBe('HTTP Workflow');

    const evilDelete = await deleteJson(`/api/workflows/${id}`, EVIL_HEADERS);
    expect(evilDelete.status).toBe(403);
    expect(getWorkflow(id)).not.toBeNull();

    const missing = await patchJson('/api/workflows/wf-nope', { name: 'Nope' });
    expect(missing.status).toBe(404);

    const deleted = await deleteJson(`/api/workflows/${id}`);
    expect(deleted.status).toBe(200);
    expect(getWorkflow(id)).toBeNull();
  });

  it('validates workflow create bodies', async () => {
    const res = await postJson('/api/workflows', { instructions: 'no name' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workflow_invalid');

    const badKind = await postJson('/api/workflows', {
      name: 'Bad Kind HTTP',
      steps: [{ id: 's-1', kind: 'hover', label: 'Hover' }],
    });
    expect(badKind.status).toBe(400);
    expect(badKind.body.code).toBe('workflow_invalid');

    const tooMany = await postJson('/api/workflows', {
      name: 'Too Many HTTP',
      steps: Array.from({ length: 251 }, (_, i) => ({ id: `s-${i}`, kind: 'agent_note', label: `note ${i}` })),
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('workflow_invalid');
  });

  it('refuses cross-site reads of workflows and recording status', async () => {
    const evilList = await getJson('/api/workflows', EVIL_HEADERS);
    expect(evilList.status).toBe(403);
    expect(evilList.body.code).toBe('sensitive_write_forbidden');

    const evilStatus = await getJson('/api/learn/recording/status', EVIL_HEADERS);
    expect(evilStatus.status).toBe(403);
    expect(evilStatus.body.code).toBe('sensitive_write_forbidden');

    const sameSiteList = await getJson('/api/workflows?limit=1', { 'sec-fetch-site': 'same-site' });
    expect(sameSiteList.status).toBe(200);
    const plainStatus = await getJson('/api/learn/recording/status');
    expect(plainStatus.status).toBe(200);
  });
});

describe('HTTP recording routes', () => {
  it('starts, reports, stops, notes, and cancels a recording via the recorder', async () => {
    const status = await getJson('/api/learn/recording/status');
    expect(status.status).toBe(200);
    expect(status.body.state.active).toBe(true);
    expect(status.body.active).toBe(true);

    const started = await postJson('/api/learn/recording/start', { tabId: 'tab-9' });
    expect(started.status).toBe(200);
    expect(recorder.start).toHaveBeenCalledWith({ tabId: 'tab-9' });

    const noteEmpty = await postJson('/api/learn/recording/note', { note: '  ' });
    expect(noteEmpty.status).toBe(400);

    const noted = await postJson('/api/learn/recording/note', { note: '  check the inbox  ' });
    expect(noted.status).toBe(200);
    expect(recorder.note).toHaveBeenCalledWith('check the inbox');

    const stopped = await postJson('/api/learn/recording/stop', {});
    expect(stopped.status).toBe(200);
    expect(stopped.body.suggestedInstructions).toBe('Reply to the client.');
    expect(stopped.body.steps).toHaveLength(1);

    const cancelled = await postJson('/api/learn/recording/cancel', {});
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.state.active).toBe(false);
  });

  it('refuses cross-origin recording writes with 403', async () => {
    recorder.start.mockClear();
    recorder.stop.mockClear();
    recorder.cancel.mockClear();
    recorder.note.mockClear();
    for (const path of ['/api/learn/recording/start', '/api/learn/recording/stop', '/api/learn/recording/cancel']) {
      const res = await postJson(path, {}, EVIL_HEADERS);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('sensitive_write_forbidden');
    }
    const noteRes = await postJson('/api/learn/recording/note', { note: 'evil note' }, EVIL_HEADERS);
    expect(noteRes.status).toBe(403);
    expect(recorder.start).not.toHaveBeenCalled();
    expect(recorder.stop).not.toHaveBeenCalled();
    expect(recorder.cancel).not.toHaveBeenCalled();
    expect(recorder.note).not.toHaveBeenCalled();
  });
});

describe('composer workflow context gate in agent.ts', () => {
  const uniqueInstructions = 'Collect zebra metrics for the context gate pack.';
  let gateWorkflowId = '';

  async function sendTurn(
    text: string,
    extra: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const conv = nextConv('wf-contextgate');
    const userMessageId = `msg-${conv}`;
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: text, createdAt: new Date().toISOString() });
    streamCalls.length = 0;
    await runAgentTurn({ conversationId: conv, userText: text, userMessageId, ...extra } as never);
    expect(streamCalls).toHaveLength(1);
    return streamCalls[0];
  }

  it('injects workflow context only for direct composer turns', async () => {
    const workflow = createWorkflow({
      name: 'Context Gate Review',
      instructions: uniqueInstructions,
    });
    gateWorkflowId = workflow.id;
    const text = 'run the Context Gate Review workflow for Ops';

    const fromComposer = await sendTurn(text, { fromComposer: true });
    expect(String(fromComposer.systemPrompt)).toContain(uniqueInstructions);

    const noFlag = await sendTurn(text, {});
    expect(String(noFlag.systemPrompt)).not.toContain(uniqueInstructions);

    const explicitFalse = await sendTurn(text, { fromComposer: false });
    expect(String(explicitFalse.systemPrompt)).not.toContain(uniqueInstructions);
    expect(gateWorkflowId).toBeTruthy();
  });

  it('never injects workflow context into a scoped CUA turn', async () => {
    const params = await sendTurn('run the Context Gate Review workflow for Ops', {
      fromComposer: true,
      taskRunId: 'cua-context-run',
      cuaToken: 'scoped-token-for-test',
    });
    expect(params.cua).toBe(true);
    expect(String(params.systemPrompt)).not.toContain(uniqueInstructions);
    expect(String(params.systemPrompt)).not.toContain('Learned workflow instructions provided because');
  });
});

describe('composer workflow triggering', () => {
  it('runs an exact workflow match as a durable task run from a direct task send', async () => {
    const workflow = createWorkflow({
      name: 'Launch Checklist',
      instructions: 'Work through the launch checklist for {{project}} and confirm each item.',
    });
    streamCalls.length = 0;
    const conv = nextConv('wf-http-exact');
    const res = await postJson(`/api/conversations/${conv}/messages`, {
      content: 'run the Launch Checklist workflow for Apollo',
      mode: 'task',
    });
    expect(res.status).toBe(202);
    expect(res.body.taskRun.workflowId).toBe(workflow.id);
    expect(res.body.taskRun.workflowName).toBe('Launch Checklist');
    const finished = await waitFor(() => {
      const run = getTaskRun(res.body.taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
    expect(finished.workflowId).toBe(workflow.id);
    expect(streamCalls.length).toBeGreaterThanOrEqual(1);
    const prompt = String(streamCalls[0].prompt);
    expect(prompt).toContain('Work through the launch checklist');
    expect(prompt).toContain('Apollo');
    expect(streamCalls[0].hostControlAllowed).toBe(false);
    expect(getWorkflow(workflow.id)?.runCount).toBeGreaterThanOrEqual(1);
  });

  it('runs an explicit workflowId from the UI Run button, even with empty content', async () => {
    const workflow = createWorkflow({
      name: 'Button Workflow',
      instructions: 'Button workflow instructions for {{item}}.',
      steps: [],
    });
    const conv = nextConv('wf-http-button');
    const res = await postJson(`/api/conversations/${conv}/messages`, {
      content: '',
      mode: 'task',
      workflowId: workflow.id,
      args: { item: 'report' },
    });
    expect(res.status).toBe(202);
    expect(res.body.taskRun.workflowId).toBe(workflow.id);
    expect(res.body.userMessage.content).toContain('Button Workflow');
    await waitFor(() => {
      const run = getTaskRun(res.body.taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
    const missing = await postJson(`/api/conversations/${nextConv('wf-http-missing')}/messages`, {
      content: 'run something',
      workflowId: 'wf-not-real',
    });
    expect(missing.status).toBe(404);
  });

  it('asks for clarification on ambiguous matches and persists both messages without guessing', async () => {
    createWorkflow({ name: 'Weekly Sweep', instructions: 'Sweep area one.' });
    createWorkflow({ name: 'Weekly Sweep', instructions: 'Sweep area two.' });
    streamCalls.length = 0;
    const conv = nextConv('wf-http-ambig');
    const res = await postJson(`/api/conversations/${conv}/messages`, {
      content: 'run the Weekly Sweep workflow',
      mode: 'task',
    });
    expect(res.status).toBe(202);
    expect(res.body.ambiguous).toBe(true);
    expect(res.body.workflowCandidates).toHaveLength(2);
    expect(res.body.assistantMessage.content).toContain('Weekly Sweep');
    expect(res.body.taskRun).toBeUndefined();
    const messages = getMessages(conv);
    expect(messages).toHaveLength(2);
    expect(messages[0].role).toBe('user');
    expect(messages[1].role).toBe('assistant');
    expect(streamCalls).toHaveLength(0);
  });

  it('leaves ordinary, how-to, and /learn prompts on the normal chat path', async () => {
    const conv = nextConv('wf-http-plain');
    const ordinary = await postJson(`/api/conversations/${conv}/messages`, {
      content: 'How do I run the Launch Checklist workflow?',
    });
    expect(ordinary.status).toBe(202);
    expect(ordinary.body.taskRun).toBeUndefined();
    await waitFor(() => (getMessages(conv).filter((m) => m.role === 'assistant').length > 0 ? true : null));

    const conv2 = nextConv('wf-http-learnslash');
    const learn = await postJson(`/api/conversations/${conv2}/messages`, { content: '/learn Launch Checklist' });
    expect(learn.status).toBe(202);
    expect(learn.body.taskRun).toBeUndefined();
    await waitFor(() => (getMessages(conv2).filter((m) => m.role === 'assistant').length > 0 ? true : null));
  });

  it('never hijacks a programmatic chat send into a durable workflow task', async () => {
    const workflow = createWorkflow({
      name: 'Chat Guard Workflow',
      instructions: 'Guarded chat instructions.',
      steps: [],
    });
    const runsBefore = getWorkflow(workflow.id)?.runCount ?? 0;
    streamCalls.length = 0;
    const conv = nextConv('wf-http-chatguard');
    const res = await postJson(`/api/conversations/${conv}/messages`, {
      content: 'run the Chat Guard Workflow please',
      mode: 'chat',
    });
    expect(res.status).toBe(202);
    expect(res.body.taskRun).toBeUndefined();
    expect(res.body.workflow).toBeUndefined();
    await waitFor(() => (getMessages(conv).filter((m) => m.role === 'assistant').length > 0 ? true : null));
    expect(listTaskRuns(conv)).toHaveLength(0);
    expect(getWorkflow(workflow.id)?.runCount).toBe(runsBefore);
    expect(streamCalls).toHaveLength(1);
    expect(String(streamCalls[0].prompt)).toContain('run the Chat Guard Workflow please');

    // An explicit workflowId still enters the branch from chat mode.
    const conv2 = nextConv('wf-http-chatguard2');
    streamCalls.length = 0;
    const explicit = await postJson(`/api/conversations/${conv2}/messages`, {
      content: '',
      mode: 'chat',
      workflowId: workflow.id,
    });
    expect(explicit.status).toBe(202);
    expect(explicit.body.taskRun.workflowId).toBe(workflow.id);
    await waitFor(() => {
      const run = getTaskRun(explicit.body.taskRun.id);
      return run?.status === 'completed' ? run : null;
    });
  });

  it('gates natural and explicit workflow execution cross-site with 403 before persisting', async () => {
    const workflow = createWorkflow({
      name: 'Gated Workflow',
      instructions: 'Gated instructions.',
      steps: [],
    });
    streamCalls.length = 0;

    const naturalConv = nextConv('wf-http-gated-natural');
    const natural = await postJson(`/api/conversations/${naturalConv}/messages`, {
      content: 'run the Gated Workflow please',
      mode: 'task',
    }, EVIL_HEADERS);
    expect(natural.status).toBe(403);
    expect(natural.body.code).toBe('sensitive_write_forbidden');
    expect(getMessages(naturalConv)).toHaveLength(0);
    expect(listTaskRuns(naturalConv)).toHaveLength(0);

    const explicitConv = nextConv('wf-http-gated-explicit');
    const explicit = await postJson(`/api/conversations/${explicitConv}/messages`, {
      content: 'run it',
      mode: 'task',
      workflowId: workflow.id,
    }, EVIL_HEADERS);
    expect(explicit.status).toBe(403);
    expect(explicit.body.code).toBe('sensitive_write_forbidden');
    expect(getMessages(explicitConv)).toHaveLength(0);
    expect(listTaskRuns(explicitConv)).toHaveLength(0);

    const bogusConv = nextConv('wf-http-gated-bogus');
    const bogus = await postJson(`/api/conversations/${bogusConv}/messages`, {
      content: 'run it',
      mode: 'task',
      workflowId: 'wf-not-real',
    }, EVIL_HEADERS);
    expect(bogus.status).toBe(403);
    expect(streamCalls).toHaveLength(0);
  });

  it('does not let a CUA-gated send become a workflow run', async () => {
    updatePreferences({ hostControlAllowed: false, fullAccess: false });
    const conv = nextConv('wf-http-cua');
    const res = await postJson(`/api/conversations/${conv}/messages`, {
      content: '/cua run the Launch Checklist workflow on my computer',
      mode: 'task',
    });
    expect(res.status).toBe(403);
    expect(getMessages(conv)).toHaveLength(0);
  });
});

describe('workflow task pause, abort, and resume status', () => {
  const terminalStatuses = ['completed', 'failed', 'cancelled', 'interrupted'];

  async function startWorkflowTask(conv: string, content: string) {
    const res = await postJson(`/api/conversations/${conv}/messages`, { content, mode: 'task' });
    expect(res.status).toBe(202);
    return res.body.taskRun.id as string;
  }

  it('marks a verification-paused run failed with verification_required, never completed', async () => {
    createWorkflow({
      name: 'Pause Gate Workflow',
      source: 'show',
      instructions: 'Open and verify.',
      steps: [
        step({ kind: 'navigate', label: 'Open site', url: 'https://example.com/' }),
        step({ kind: 'pause_for_verification', label: 'Complete verification' }),
      ],
    });
    recorder.replay.mockResolvedValue({
      ok: false, completedCount: 1, pausedForVerification: true,
      pausedReason: 'Complete verification', logs: ['paused at gate'],
    });
    streamCalls.length = 0;
    const conv = nextConv('wf-http-verify-pause');
    const runId = await startWorkflowTask(conv, 'run the Pause Gate Workflow please');
    const finished = await waitFor(() => {
      const run = getTaskRun(runId);
      return run && terminalStatuses.includes(run.status) ? run : null;
    });
    expect(finished.status).toBe('failed');
    expect(finished.code).toBe('verification_required');
    expect(finished.error).toContain('Mark Browser');
    expect(streamCalls).toHaveLength(0);
    expect(getMessages(conv).some((m) => m.role === 'assistant' && m.content.includes('Mark Browser'))).toBe(true);
  });

  it('marks a secret-paused run failed with secret_required', async () => {
    createWorkflow({
      name: 'Secret Pause Workflow',
      source: 'show',
      instructions: 'Sign in.',
      steps: [
        step({ kind: 'navigate', label: 'Open login', url: 'https://example.com/login' }),
        step({ kind: 'fill_secret', label: 'Fill password', secretHint: 'password' }),
      ],
    });
    recorder.replay.mockResolvedValue({
      ok: false, completedCount: 1, pausedForSecret: true,
      pausedReason: 'Secret input required for the password field', logs: ['paused at secret'],
    });
    streamCalls.length = 0;
    const conv = nextConv('wf-http-secret-pause');
    const runId = await startWorkflowTask(conv, 'run the Secret Pause Workflow please');
    const finished = await waitFor(() => {
      const run = getTaskRun(runId);
      return run && terminalStatuses.includes(run.status) ? run : null;
    });
    expect(finished.status).toBe('failed');
    expect(finished.code).toBe('secret_required');
    expect(streamCalls).toHaveLength(0);
  });

  it('marks an Emergency-Stop-aborted run cancelled without replay or agent call', async () => {
    createWorkflow({
      name: 'Abort Status Workflow',
      source: 'show',
      instructions: 'Open things.',
      steps: [step({ kind: 'navigate', label: 'Open site', url: 'https://example.com/' })],
    });
    recorder.replay.mockClear();
    streamCalls.length = 0;
    setComputerUseEmergencyStopped(true);
    try {
      const conv = nextConv('wf-http-abort-status');
      const runId = await startWorkflowTask(conv, 'run the Abort Status Workflow please');
      const finished = await waitFor(() => {
        const run = getTaskRun(runId);
        return run && terminalStatuses.includes(run.status) ? run : null;
      });
      expect(finished.status).toBe('cancelled');
      expect(recorder.replay).not.toHaveBeenCalled();
      expect(streamCalls).toHaveLength(0);
    } finally {
      setComputerUseEmergencyStopped(false);
    }
  });

  it('gates workflow resume cross-site and preserves provenance on a same-origin resume', async () => {
    const workflow = createWorkflow({
      name: 'Resume Gate Workflow',
      source: 'show',
      instructions: 'Resume gate instructions.',
      steps: [step({ kind: 'navigate', label: 'Open site', url: 'https://example.com/' })],
    });
    // A failed (secret-paused) run is resumable; a completed one is not.
    recorder.replay.mockResolvedValue({
      ok: false, completedCount: 0, pausedForSecret: true,
      pausedReason: 'Secret input required', logs: ['paused'],
    });
    const conv = nextConv('wf-http-resume');
    const firstRunId = await startWorkflowTask(conv, 'run the Resume Gate Workflow please');
    const first = await waitFor(() => {
      const run = getTaskRun(firstRunId);
      return run?.status === 'failed' ? run : null;
    });
    expect(first.code).toBe('secret_required');
    expect(listTaskRuns(conv)).toHaveLength(1);

    const evil = await postJson(`/api/conversations/${conv}/task-runs/${firstRunId}/resume`, {}, EVIL_HEADERS);
    expect(evil.status).toBe(403);
    expect(evil.body.code).toBe('sensitive_write_forbidden');
    expect(listTaskRuns(conv)).toHaveLength(1);

    recorder.replay.mockResolvedValue({ ok: true, completedCount: 1, logs: ['replayed ok'] });
    const legit = await postJson(`/api/conversations/${conv}/task-runs/${firstRunId}/resume`, {});
    expect(legit.status).toBe(202);
    expect(legit.body.run.workflowId).toBe(workflow.id);
    expect(legit.body.run.resumedFrom).toBe(firstRunId);
    await waitFor(() => {
      const run = getTaskRun(legit.body.run.id);
      return run?.status === 'completed' ? run : null;
    });
  });
});