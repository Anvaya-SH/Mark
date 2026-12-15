import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  backendMissingMessage,
  getBackendPythonBin,
  getMarkApiPath,
} from './backendPath.ts';

const DEFAULT_PORT = 3101;

/** Durable task runs: fixed wall-clock cap (2h) and transport-idle window. Heartbeats (or any stream chunk) reset only the idle window, never the wall deadline. */
export const MARK_CORE_TASK_MAX_RUNTIME_MS = 7_200_000;
export const MARK_CORE_TASK_IDLE_MS = 60_000;
/** Upper bound for one incomplete NDJSON record carried across chunks. */
export const MARK_CORE_STREAM_MAX_RECORD_CHARS = 33_554_432;

export interface MarkCoreChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface MarkCoreChatParams {
  prompt: string;
  history?: MarkCoreChatMessage[];
  projectPath?: string;
  systemPrompt?: string;
  model?: string;
  provider?: string;
  customProviderName?: string;
  customBaseUrl?: string;
  customApiKeyEnv?: string;
  allowTools?: boolean;
  hostControlAllowed?: boolean;
  /**
   * Scoped /cua task capability. Only ever set together by server/agent.ts
   * for a verified /cua task run (token registered server-side per attempt);
   * never derived from model output. The token is a live secret: forward it
   * to Core only, never log or persist it.
   */
  cua?: boolean;
  cuaToken?: string;
  conversationId?: string;
  /** Durable task protocol (optional; Core versions without task support ignore these fields on the normal path). */
  taskRunId?: string;
  maxRuntimeMs?: number;
}

export interface MarkCoreToolEvent {
  id?: string;
  tool: string;
  label?: string;
  status?: string;
  output?: string;
  durationMs?: number;
}

/** A task-mode stream ending that is NOT a strict success. Carries the
 * Core failure code and scrub-ready evidence (partial text, whether a
 * started tool's outcome is unknown) so callers can preserve it without
 * ever mistaking the ending for completion. */
export class MarkCoreTaskIncompleteError extends Error {
  readonly code: string;
  readonly partialText?: string;
  readonly executedToolOutcomeUnknown: boolean;
  /** True when Core itself sent the terminal event (error / non-completed done). */
  readonly coreEndedStream: boolean;
  constructor(message: string, details: { code: string; partialText?: string; executedToolOutcomeUnknown?: boolean; coreEndedStream: boolean }) {
    super(message);
    this.name = 'MarkCoreTaskIncompleteError';
    this.code = details.code;
    this.partialText = details.partialText;
    this.executedToolOutcomeUnknown = details.executedToolOutcomeUnknown === true;
    this.coreEndedStream = details.coreEndedStream;
  }
}

export interface MarkCoreChatResult {
  text: string;
  toolEvents: MarkCoreToolEvent[];
  modelUsed: string;
  engine: string;
  presentation?: Record<string, unknown>;
}

export interface MarkCoreIdentity {
  agent: string;
  institute: string;
  tagline?: string;
  engine: string;
  harnessEngine?: string;
  oauthProviders?: string[];
  capabilities?: string[];
  toolsets?: string[];
  toolsCount?: number;
  skillsCount?: number;
  pluginsCount?: number;
  memoryPath?: string;
  activeBackend?: Record<string, unknown>;
  guiRemoved?: boolean;
  tuiRemoved?: boolean;
}

export interface MarkCoreStatus {
  ok: boolean;
  running: boolean;
  url: string;
  agent: string;
  institute: string;
  engine: string;
  guiRemoved: boolean;
  tuiRemoved: boolean;
  version?: string;
  // Cold-start semantics: the sidecar listens (HTTP 200, ok:true) while
  // its import warmup is still running (ready:false, warming:true). Chat
  // requests wait server-side for warmup, so Node must treat ok:true as
  // up — never as a failed/slow boot — and merely surface readiness.
  ready?: boolean;
  warming?: boolean;
  warmupError?: string | null;
  identity?: MarkCoreIdentity;
  error?: string;
}

let coreProcess: ChildProcess | null = null;
let startupPromise: Promise<void> | null = null;
let coreHealthyAtMs = 0;
let exitHooksRegistered = false;

export function getMarkCorePort(): number {
  const raw = Number(process.env.MARK_CORE_PORT || DEFAULT_PORT);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PORT;
}

export function getMarkCoreBaseUrl(): string {
  return process.env.MARK_CORE_URL || `http://127.0.0.1:${getMarkCorePort()}`;
}

function getPythonBin(): string {
  return getBackendPythonBin();
}

function getApiScriptPath(): string {
  return getMarkApiPath();
}

export function stopMarkCore(): void {
  coreHealthyAtMs = 0;
  if (!coreProcess) return;
  const proc = coreProcess;
  coreProcess = null;
  try {
    if (proc.pid && !proc.killed) {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore cleanup errors
  }
}

function registerExitHooks(): void {
  if (exitHooksRegistered) return;
  exitHooksRegistered = true;
  process.once('exit', () => {
    stopMarkCore();
  });
}

export const MARK_CORE_STARTUP_BASE_BACKOFF_MS = 100;
export const MARK_CORE_STARTUP_MAX_BACKOFF_MS = 1000;

/** Capped exponential startup polling: 100, 200, 400, 800, then 1000ms. */
export function markCoreStartupBackoffMs(attempt: number): number {
  const step = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(
    MARK_CORE_STARTUP_MAX_BACKOFF_MS,
    MARK_CORE_STARTUP_BASE_BACKOFF_MS * 2 ** step,
  );
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[redacted]');
  }
  return out;
}

/** Redact secrets from an error and its `cause` chain (bounded depth). */
function redactErrorSecrets(err: unknown, secrets: readonly string[]): void {
  if (!secrets.some((s) => s)) return;
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    current.message = redactSecrets(current.message, secrets);
    current = (current as { cause?: unknown }).cause;
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 5000,
  secretsToRedact: readonly string[] = []
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const callerSignal = init.signal ?? undefined;
  const onCallerAbort = () => controller.abort();
  if (callerSignal) {
    if (callerSignal.aborted) controller.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const detail = redactSecrets(body || res.statusText, secretsToRedact).slice(0, 500);
      throw new Error(`Mark Core HTTP ${res.status}: ${detail}`);
    }
    return (await res.json()) as T;
  } catch (err) {
    // Any failure invalidates the cached health stamp so the next turn
    // re-probes (and restarts) Core instead of trusting a dead socket for
    // the rest of the 10s cache window. No blind retry here: a request
    // that may already have reached Core is never silently re-sent.
    coreHealthyAtMs = 0;
    if (err instanceof Error && err.message.startsWith('Mark Core HTTP ')) throw err;
    if (timedOut) throw new Error(`Mark Core request timed out after ${timeoutMs}ms`);
    if (callerSignal?.aborted) throw new Error('Mark Core request aborted');
    redactErrorSecrets(err, secretsToRedact);
    throw err;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

async function probeHealth(timeoutMs = 800): Promise<Record<string, unknown> | null> {
  try {
    return await fetchJsonWithTimeout<Record<string, unknown>>(
      `${getMarkCoreBaseUrl()}/health`,
      { method: 'GET' },
      timeoutMs
    );
  } catch {
    return null;
  }
}

export async function ensureMarkCoreRunning(): Promise<void> {
  if (process.env.VITEST || process.env.MARK_DISABLE_PYTHON_CORE === '1') {
    return;
  }

  if (coreHealthyAtMs && Date.now() - coreHealthyAtMs < 10_000) return;
  if (startupPromise) return startupPromise;

  startupPromise = (async () => {
    if ((await probeHealth(700))?.ok) {
      coreHealthyAtMs = Date.now();
      return;
    }

    // A custom remote endpoint cannot be repaired by starting a local Python process.
    const port = getMarkCorePort();
    const endpoint = new URL(getMarkCoreBaseUrl());
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
        endpoint.protocol !== 'http:' || Number(endpoint.port || 80) !== port) {
      throw new Error('Configured Mark Core endpoint is unavailable.');
    }
    // A busy or still-loading sidecar may miss a probe. Retain ownership
    // instead of starting a duplicate process on the same port.
    if (!coreProcess) startCoreProcess(port);
    const deadline = Date.now() + 6000;
    let attempt = 0;
    while (Date.now() < deadline) {
      if ((await probeHealth(500))?.ok) {
        coreHealthyAtMs = Date.now();
        return;
      }
      if (!coreProcess) throw new Error('Mark Core exited before it became available.');
      await new Promise((resolve) => setTimeout(resolve, markCoreStartupBackoffMs(attempt)));
      attempt += 1;
    }
    throw new Error('Mark Core did not answer its startup health check.');
  })().finally(() => {
    startupPromise = null;
  });
  return startupPromise;
}

function startCoreProcess(port: number) {
  const scriptPath = getApiScriptPath();
  const pythonBin = getPythonBin();
  if (!fs.existsSync(scriptPath) || !fs.existsSync(pythonBin)) {
    throw new Error(backendMissingMessage(!fs.existsSync(scriptPath) ? scriptPath : pythonBin));
  }
  registerExitHooks();
  const child = spawn(pythonBin, [scriptPath], {
    cwd: path.dirname(scriptPath),
    env: { ...process.env, MARK_CORE_PORT: String(port), PYTHONUNBUFFERED: '1' },
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  coreProcess = child;
  const release = () => {
    if (coreProcess === child) {
      coreProcess = null;
      coreHealthyAtMs = 0;
    }
  };
  child.once('exit', release);
  child.once('error', release);
}

export async function getMarkCoreStatus(): Promise<MarkCoreStatus> {
  const url = getMarkCoreBaseUrl();
  if (process.env.VITEST || process.env.MARK_DISABLE_PYTHON_CORE === '1') {
    return {
      ok: false,
      running: false,
      url,
      agent: 'Mark',
      institute: 'Anvaya.sh',
      engine: 'mark-core',
      guiRemoved: true,
      tuiRemoved: true,
      ready: false,
      warming: false,
      warmupError: null,
      error: 'Disabled in test environment',
    };
  }

  const health = await probeHealth(1200);
  if (!health || !health.ok) {
    coreHealthyAtMs = 0;
    const scriptPath = getApiScriptPath();
    const pythonBin = getPythonBin();
    const notProvisioned = !fs.existsSync(scriptPath) || !fs.existsSync(pythonBin);
    return {
      ok: false,
      running: false,
      url,
      agent: 'Mark',
      institute: 'Anvaya.sh',
      engine: 'mark-core',
      guiRemoved: true,
      tuiRemoved: true,
      ready: false,
      warming: false,
      warmupError: null,
      error: notProvisioned
        ? backendMissingMessage(!fs.existsSync(scriptPath) ? scriptPath : pythonBin)
        : 'Mark Core sidecar is not listening',
    };
  }

  let identity: MarkCoreIdentity | undefined;
  try {
    identity = await fetchJsonWithTimeout<MarkCoreIdentity>(
      `${url}/v1/identity`,
      { method: 'GET' },
      2000
    );
  } catch {
    // identity endpoint optional if health succeeded
  }

  return {
    ok: true,
    running: true,
    url,
    agent: String(health.agent || 'Mark'),
    institute: String(health.institute || 'Anvaya.sh'),
    engine: String(health.engine || 'mark-core'),
    guiRemoved: Boolean(health.guiRemoved ?? true),
    tuiRemoved: Boolean(health.tuiRemoved ?? true),
    version: health.version ? String(health.version) : '1.0.0',
    ready: Boolean(health.ready),
    warming: Boolean(health.warming),
    warmupError: typeof health.warmupError === 'string' ? health.warmupError : null,
    identity,
  };
}

export async function runMarkCoreTurn(
  params: MarkCoreChatParams
): Promise<MarkCoreChatResult> {
  await ensureMarkCoreRunning();
  const payload: MarkCoreChatParams = {
    prompt: params.prompt,
    history: params.history ?? [],
    projectPath: params.projectPath,
    systemPrompt: params.systemPrompt,
    model: params.model,
    provider: params.provider,
    customProviderName: params.customProviderName,
    customBaseUrl: params.customBaseUrl,
    customApiKeyEnv: params.customApiKeyEnv,
    allowTools: params.allowTools ?? true,
    hostControlAllowed: params.hostControlAllowed ?? false,
    conversationId: params.conversationId,
    ...(params.taskRunId ? { taskRunId: params.taskRunId, maxRuntimeMs: params.maxRuntimeMs ?? MARK_CORE_TASK_MAX_RUNTIME_MS } : {}),
    ...(params.cua === true && typeof params.cuaToken === 'string' && params.cuaToken ? { cua: true, cuaToken: params.cuaToken } : {}),
  };
  const result = await fetchJsonWithTimeout<MarkCoreChatResult>(
    `${getMarkCoreBaseUrl()}/v1/chat`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    params.taskRunId ? (params.maxRuntimeMs ?? MARK_CORE_TASK_MAX_RUNTIME_MS) : 95000,
    params.cuaToken ? [params.cuaToken] : []
  );
  return {
    text: result.text || '',
    toolEvents: Array.isArray(result.toolEvents) ? result.toolEvents : [],
    modelUsed: result.modelUsed || 'mark-core',
    engine: result.engine || 'mark-core',
    ...(result.presentation ? { presentation: result.presentation } : {}),
  };
}

export async function runMarkCoreTurnStream(
  params: MarkCoreChatParams,
  handlers: {
    onDelta?: (deltaText: string) => void;
    onTool?: (event: MarkCoreToolEvent) => void;
    /** Task mode only: Core liveness pings during long work. */
    onHeartbeat?: (event: { taskRunId?: string }) => void;
    /** Task mode only: local cancellation from the task-run engine. */
    signal?: AbortSignal;
  } = {}
): Promise<MarkCoreChatResult> {
  await ensureMarkCoreRunning();
  const isTask = Boolean(params.taskRunId);
  const maxRuntimeMs = params.maxRuntimeMs ?? MARK_CORE_TASK_MAX_RUNTIME_MS;
  const payload: MarkCoreChatParams = {
    prompt: params.prompt,
    history: params.history ?? [],
    projectPath: params.projectPath,
    systemPrompt: params.systemPrompt,
    model: params.model,
    provider: params.provider,
    customProviderName: params.customProviderName,
    customBaseUrl: params.customBaseUrl,
    customApiKeyEnv: params.customApiKeyEnv,
    allowTools: params.allowTools ?? true,
    hostControlAllowed: params.hostControlAllowed ?? false,
    conversationId: params.conversationId,
    ...(isTask ? { taskRunId: params.taskRunId, maxRuntimeMs } : {}),
    ...(params.cua === true && typeof params.cuaToken === 'string' && params.cuaToken ? { cua: true, cuaToken: params.cuaToken } : {}),
  };

  const controller = new AbortController();
  let abortReason: string | null = null;
  let abortCode: string | undefined;
  let lastAccumulatedText = '';
  // Normal turns keep the exact 95s deadline (with the Prime extension below).
  // Task turns instead run under a fixed wall deadline (maxRuntimeMs); the
  // separate idle window only aborts when the transport goes silent for
  // MARK_CORE_TASK_IDLE_MS with neither data nor heartbeat traffic.
  let timer = setTimeout(() => {
    if (isTask) { abortReason = `Mark Core task exceeded its ${maxRuntimeMs}ms wall-clock deadline; the task outcome may be imprecise and was not retried.`; abortCode = 'task_deadline_exceeded'; }
    else { abortReason = 'Mark Core stream timed out after 95000ms; no complete response was received and any partial response was not treated as complete.'; abortCode = 'stream_timeout'; }
    controller.abort();
  }, isTask ? maxRuntimeMs : 95000);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (!isTask) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      abortReason = 'Mark Core task stream went idle for over 60s with no data or heartbeat; the task outcome may be imprecise and was not retried.';
      abortCode = 'task_not_completed';
      controller.abort();
    }, MARK_CORE_TASK_IDLE_MS);
  };
  resetIdleTimer();
  const onExternalAbort = () => {
    abortReason = abortReason ?? (isTask
      ? 'Mark Core task stream aborted locally (cancel requested); the task outcome may be imprecise.'
      : 'Mark Core stream aborted locally.');
    abortCode = abortCode ?? 'task_cancelled';
    controller.abort();
  };
  handlers.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    if (handlers.signal?.aborted) {
      abortReason = isTask
        ? 'Mark Core task stream aborted locally before it started (cancel requested).'
        : 'Mark Core stream aborted locally before it started.';
      abortCode = 'task_cancelled';
      throw new Error(abortReason);
    }
    const res = await fetch(`${getMarkCoreBaseUrl()}/v1/chat/stream`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      // Task mode never falls back to a second transport: without Core task
      // streaming support the run fails plainly instead of re-asking elsewhere.
      if (isTask) throw new MarkCoreTaskIncompleteError('Mark Core task streaming is unavailable (HTTP 404 or empty body); task mode requires Core task support and does not fall back to another model or transport.', { code: 'task_not_completed', executedToolOutcomeUnknown: false, coreEndedStream: false });
      return await runMarkCoreTurn(params);
    }
    if (!res.ok) {
      if (isTask) {
        await res.body?.cancel().catch(() => undefined);
        throw new MarkCoreTaskIncompleteError(`Mark Core rejected the task (HTTP ${res.status}).`, {
          code: 'task_request_failed',
          executedToolOutcomeUnknown: res.status >= 500 || res.status === 409,
          coreEndedStream: false,
        });
      }
      const body = await res.text().catch(() => '');
      const detail = redactSecrets(body || res.statusText, params.cuaToken ? [params.cuaToken] : []).slice(0, 500);
      throw new Error(`Mark Core HTTP ${res.status}: ${detail}`);
    }

    // An accepted request without a body may already have performed work.
    if (!res.body) throw new Error('Mark Core returned an empty stream.');
    const reader = res.body.getReader();
    streamReader = reader;
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulatedText = '';
    let finalResult: MarkCoreChatResult | null = null;
    const collectedTools: MarkCoreToolEvent[] = [];

    while (true) {
      const { value, done } = await reader.read();
      // EOF also terminates the last NDJSON record, even without a trailing LF.
      buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
      resetIdleTimer();
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            const ev = JSON.parse(line) as {
              type?: string;
              ok?: unknown;
              completed?: unknown;
              code?: string;
              status?: string;
              partialText?: string;
              executedToolOutcomeUnknown?: unknown;
              taskRunId?: string;
              text?: string;
              event?: MarkCoreToolEvent;
              error?: string;
              toolEvents?: MarkCoreToolEvent[];
              modelUsed?: string;
              engine?: string;
              presentation?: Record<string, unknown>;
            };
            if (isTask && (ev.type === 'done' || ev.type === 'error') && ev.taskRunId !== params.taskRunId) {
              throw new MarkCoreTaskIncompleteError('Mark Core returned a terminal event without a matching task ID.', {
                code: 'task_not_completed',
                partialText: accumulatedText || undefined,
                executedToolOutcomeUnknown: true,
                coreEndedStream: false,
              });
            }
            if (ev.type === 'delta' && ev.text && !finalResult) {
              accumulatedText += ev.text;
              lastAccumulatedText = accumulatedText;
              handlers.onDelta?.(ev.text);
            } else if (ev.type === 'heartbeat' && isTask && ev.taskRunId === params.taskRunId) {
              handlers.onHeartbeat?.({ ...(typeof ev.taskRunId === 'string' ? { taskRunId: ev.taskRunId } : {}) });
            } else if (ev.type === 'tool' && ev.event && !finalResult) {
              if (!isTask && ev.event.tool === 'mark_prime_agent' && ev.event.status === 'running') {
                // Allow the delegate's 70s limit and a final model response,
                // even if the model took time to decide to call it.
                clearTimeout(timer);
                timer = setTimeout(() => { abortReason = 'Mark Core stream timed out after 120000ms; no complete response was received and any partial response was not treated as complete.'; abortCode = 'stream_timeout'; controller.abort(); }, 120000);
              }
              collectedTools.push(ev.event);
              handlers.onTool?.(ev.event);
            } else if (ev.type === 'error' && !finalResult) {
              if (isTask) {
                throw new MarkCoreTaskIncompleteError(ev.error || 'Mark Core task stream error', {
                  code: (typeof ev.code === 'string' && ev.code) || (typeof ev.status === 'string' && ev.status) || 'task_failed',
                  partialText: typeof ev.partialText === 'string' ? ev.partialText : typeof ev.text === 'string' && ev.text ? ev.text : accumulatedText || undefined,
                  executedToolOutcomeUnknown: ev.executedToolOutcomeUnknown === true,
                  coreEndedStream: true,
                });
              }
              throw new Error(ev.error || 'Mark Core stream error');
            } else if (ev.type === 'done') {
              if (isTask) {
                // Strict completion: only an explicit ok+completed done for
                // this very taskRunId counts as success. Anything else over
                // a done-shaped ending is an incomplete result (budget,
                // stop, unknown) and must never read as false success.
                if (ev.ok !== true || ev.completed !== true) {
                  throw new MarkCoreTaskIncompleteError(typeof ev.error === 'string' && ev.error ? ev.error : 'Mark Core task ended without a strict completion confirmation; the outcome is not treated as success.', {
                    code: (typeof ev.code === 'string' && ev.code) || (typeof ev.status === 'string' && ev.status) || 'task_not_completed',
                    partialText: typeof ev.partialText === 'string' ? ev.partialText : typeof ev.text === 'string' && ev.text ? ev.text : accumulatedText || undefined,
                    executedToolOutcomeUnknown: ev.executedToolOutcomeUnknown === true,
                    coreEndedStream: true,
                  });
                }
              }
              if (!finalResult) {
                finalResult = {
                  text: typeof ev.text === 'string' ? ev.text : accumulatedText,
                  toolEvents: Array.isArray(ev.toolEvents) ? ev.toolEvents : collectedTools,
                  modelUsed: ev.modelUsed || 'mark-core',
                  engine: ev.engine || 'mark-core',
                  ...(ev.presentation ? { presentation: ev.presentation } : {}),
                };
              }
            }
          } catch (parseErr) {
            // Only JSON syntax errors are framing problems. Intentional
            // stream errors (task-incomplete, Core error events, handler
            // throws) must propagate untouched. Non-JSON keepalive lines
            // are skipped, but nl must be recomputed first: a bare
            // 'continue' would reuse the stale index into the shortened
            // buffer and corrupt the next record.
            if (!(parseErr instanceof SyntaxError)) throw parseErr;
            if (!line.startsWith('{')) {
              nl = buffer.indexOf('\n');
              continue;
            }
            throw parseErr;
          }
        }
        nl = buffer.indexOf('\n');
      }
      if (buffer.length > MARK_CORE_STREAM_MAX_RECORD_CHARS) {
        throw new Error('Mark Core stream record exceeded the maximum record size; the stream was aborted and was not retried.');
      }
      if (done) break;
    }

    if (finalResult) return finalResult;
    // Premature EOF on a task is a failure, not a success: partial text over
    // a dropped stream is imprecise, and silently accepting it would hide
    // lost tool side effects. Normal turns keep their accumulated-text path.
    if (isTask) throw new MarkCoreTaskIncompleteError('Mark Core task stream ended prematurely without a completion event; the task outcome may be imprecise and was not retried.', { code: 'task_not_completed', partialText: accumulatedText || undefined, executedToolOutcomeUnknown: true, coreEndedStream: false });
    return {
      text: accumulatedText,
      toolEvents: collectedTools,
      modelUsed: params.model || 'mark-core',
      engine: 'mark-core',
    };
  } catch (err) {
    if (!(err instanceof MarkCoreTaskIncompleteError)) coreHealthyAtMs = 0;
    // A CUA token must never surface through a Core error body/message.
    if (err instanceof Error && params.cuaToken) {
      err.message = redactSecrets(err.message, [params.cuaToken]);
    }
    if (abortReason) {
      // Local abort (wall deadline / idle / cancel): Core never confirmed
      // an ending, so a started tool's outcome stays unknown. Normal turns
      // keep the plain-Error contract their callers fall back from.
      if (!isTask) throw new Error(abortReason);
      throw new MarkCoreTaskIncompleteError(abortReason, { code: abortCode ?? 'unknown_result', partialText: lastAccumulatedText || undefined, executedToolOutcomeUnknown: true, coreEndedStream: false });
    }
    if (isTask && !(err instanceof MarkCoreTaskIncompleteError)) {
      throw new MarkCoreTaskIncompleteError('The Mark Core task connection failed before completion. An external step may have started.', {
        code: 'task_transport_error',
        partialText: lastAccumulatedText || undefined,
        executedToolOutcomeUnknown: true,
        coreEndedStream: false,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (idleTimer) clearTimeout(idleTimer);
    handlers.signal?.removeEventListener('abort', onExternalAbort);
    // Release the body reader on every exit path (done, Core error
    // event, parse failure, abort): cancel settles any pending read,
    // then the lock can be released without throwing.
    if (streamReader) {
      const readerToRelease = streamReader;
      streamReader = null;
      try {
        void readerToRelease.cancel().catch(() => undefined).finally(() => {
          try { readerToRelease.releaseLock(); } catch { /* already released */ }
        });
      } catch {
        try { readerToRelease.releaseLock(); } catch { /* already released */ }
      }
    }
    controller.abort();
  }
}

export interface MarkCoreTaskCancelResult {
  ok: boolean;
  /** True only when Core explicitly confirmed the task has ended. */
  confirmedEnded: boolean;
  status?: string;
  error?: string;
}

/**
 * Cooperative Core cancel for a durable task run. Never throws: an
 * unreachable or not-yet-supported Core simply leaves the run unconfirmed
 * (the caller keeps it in `stopping`) rather than pretending it ended.
 */
export async function cancelMarkCoreTask(taskRunId: string): Promise<MarkCoreTaskCancelResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${getMarkCoreBaseUrl()}/v1/chat/tasks/${encodeURIComponent(taskRunId)}/cancel`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const text = await res.text().catch(() => '');
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') body = parsed;
    } catch { /* non-JSON body: fall through with status-only handling */ }
    const status = typeof body.status === 'string' ? body.status : typeof body.state === 'string' ? body.state : undefined;
    const code = typeof body.code === 'string' ? body.code : undefined;
    // Core has burned this taskRunId for its process lifetime and no longer
    // has it: unknown/already-finished means there is nothing left running
    // on the Core side to reconcile against.
    if (res.status === 404 && (code === 'task_not_found' || status === 'task_not_found' || status === 'not_found')) {
      return { ok: true, confirmedEnded: true, status: 'task_not_found' };
    }
    if (!res.ok) {
      return {
        ok: false,
        confirmedEnded: false,
        ...(status ? { status } : {}),
        error: `Core cancel could not be confirmed (HTTP ${res.status}${code ? ` ${code}` : ''})`,
      };
    }
    // 200 cancel_requested is cooperative recording only — the task ends
    // when its stream terminates, which is what the caller waits for.
    const confirmedEnded =
      body.ended === true ||
      body.confirmedEnded === true ||
      (status !== undefined && ['ended', 'cancelled', 'canceled', 'completed', 'failed', 'interrupted'].includes(status));
    return {
      ok: true,
      confirmedEnded,
      ...(status ? { status } : {}),
      ...(confirmedEnded ? {} : { error: `Core recorded the cancel request (${status ?? code ?? 'cancel_requested'}) but has not confirmed the task ended` }),
    };
  } catch (err) {
    const detail = controller.signal.aborted ? 'timed out' : err instanceof Error ? err.message : 'unavailable';
    return {
      ok: false,
      confirmedEnded: false,
      error: `Core cancel could not be confirmed (${detail.slice(0, 240)})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function callMarkCoreMemoryExtract<T = Record<string, unknown>>(
  payload: Record<string, unknown> = {}
): Promise<T> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getMarkCoreBaseUrl()}/v1/memory/extract`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    20000
  );
}

export async function callMarkCoreComputerUse<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getMarkCoreBaseUrl()}/v1/computer-use`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function callMarkCoreBrowserCdp<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getMarkCoreBaseUrl()}/v1/browser/cdp`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function runMarkHandoffBatch<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getMarkCoreBaseUrl()}/v1/handoff/batch`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function syncMarkSpecialty<T = Record<string, unknown>>(
  payload?: Record<string, unknown>
): Promise<T> {
  await ensureMarkCoreRunning();
  if (payload && payload.name) {
    return fetchJsonWithTimeout<T>(
      `${getMarkCoreBaseUrl()}/v1/specialties`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      15000
    );
  }
  return fetchJsonWithTimeout<T>(
    `${getMarkCoreBaseUrl()}/v1/specialties`,
    { method: 'GET' },
    15000
  );
}

export async function getMarkCoreOAuthStatus(): Promise<Record<string, unknown>> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getMarkCoreBaseUrl()}/v1/oauth/antigravity/status`,
    { method: 'GET' },
    8000
  );
}

export async function startMarkCoreOAuth(redirectUri: string): Promise<Record<string, unknown>> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getMarkCoreBaseUrl()}/v1/oauth/antigravity/start`,
    { method: 'POST', body: JSON.stringify({ redirectUri }) },
    8000
  );
}

export async function completeMarkCoreOAuth(payload: {
  code: string;
  redirectUri?: string;
  state?: string;
}): Promise<Record<string, unknown>> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getMarkCoreBaseUrl()}/v1/oauth/antigravity/callback`,
    { method: 'POST', body: JSON.stringify(payload) },
    15000
  );
}

export async function importMarkCoreOAuth(input: string, redirectUri?: string): Promise<Record<string, unknown>> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getMarkCoreBaseUrl()}/v1/oauth/antigravity/import`,
    { method: 'POST', body: JSON.stringify({ input, redirectUri }) },
    15000
  );
}

export async function logoutMarkCoreOAuth(): Promise<Record<string, unknown>> {
  await ensureMarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getMarkCoreBaseUrl()}/v1/oauth/antigravity/logout`,
    { method: 'POST', body: JSON.stringify({}) },
    8000
  );
}
