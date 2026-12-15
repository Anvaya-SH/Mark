import { randomUUID } from 'node:crypto';
import { getPreferences, logComputerUseAction } from './db.ts';
import { isComputerUseAborted } from './computerUse.ts';
import { runCuaDriver, CUA_DRIVER_ACTIONS } from './cuaDriver.ts';
import { isBrowserTaskRequest, isImplicitCuaRequest } from '../shared/cuaIntent.ts';

/**
 * Scoped /cua orchestration (Node side).
 *
 * A scoped desktop task is a durable task run whose original persisted
 * user message is either the literal command `/cua <task>` or a natural
 * desktop request recognized by `isImplicitCuaRequest` in the typed body
 * of a direct composer task. Only for such a run does Node register a
 * per-attempt random token, thread it (with `cua: true`) into the Python
 * Core request, and accept `POST /api/cua/action` calls bearing it. The
 * token exists only in memory for the life of the active run attempt: it is
 * never persisted, never logged, and revoked in the execution finally.
 *
 * The model cannot mint, widen or learn this scope: tool arguments that name
 * permission flags are stripped before the driver sees them, and every
 * action re-checks host permission + Emergency Stop at execution time.
 */

export interface CuaDriverPayload {
  action: string;
  [key: string]: unknown;
}

export interface CuaDriverResult {
  ok: boolean;
  error?: string;
  code?: string;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Command parsing (exact literal command, mirroring the composer slash menu)
// ---------------------------------------------------------------------------

const CUA_COMMAND_RE = /^\/cua(?:\s|$)/i;

export interface CuaCommandParse {
  isCua: boolean;
  /** Task text after `/cua`, trimmed. Empty when the command has no task. */
  task: string;
}

export function parseCuaCommand(content: unknown): CuaCommandParse {
  if (typeof content !== 'string') return { isCua: false, task: '' };
  const trimmed = content.trim();
  if (!CUA_COMMAND_RE.test(trimmed)) return { isCua: false, task: '' };
  return { isCua: true, task: trimmed.slice('/cua'.length).trim() };
}

/** True only for a valid /cua command with a non-empty task. */
export function isCuaTaskContent(content: unknown): boolean {
  const parsed = parseCuaCommand(content);
  return parsed.isCua && parsed.task.length > 0;
}

export interface CuaTaskParse {
  isCua: boolean;
  /** Explicit: task after `/cua`. Implicit: the raw request, verbatim. */
  task: string;
  /** True for the literal `/cua` command, false for a natural request. */
  explicit: boolean;
}

/**
 * Pure content recognition of a scoped desktop task. Admission context
 * (task mode, reply quoting, host permission) is *not* decided here —
 * `evaluateCuaGate` owns that for sends and `deriveCuaTaskForRun` owns it
 * for persisted runs. A classifier failure fails closed (not a CUA task).
 */
export function parseCuaTask(content: unknown): CuaTaskParse {
  const parsed = parseCuaCommand(content);
  if (parsed.isCua) {
    // A clear browser/Zen/URL task stays on the browser surface even when the
    // user typed the /cua prefix: the scoped desktop route cannot drive a
    // browser window (no pointer on Wayland/Niri, managed-editor attestation
    // only), so it must not trap the task. It runs as an ordinary task where
    // mark_browser_control (including its explicit Zen engine) applies.
    let browserTask = false;
    try {
      browserTask = parsed.task.length > 0 && isBrowserTaskRequest(parsed.task);
    } catch {
      browserTask = false;
    }
    if (browserTask) return { isCua: false, task: parsed.task, explicit: true };
    return { isCua: parsed.task.length > 0, task: parsed.task, explicit: true };
  }
  if (typeof content !== 'string') return { isCua: false, task: '', explicit: false };
  const trimmed = content.trim();
  if (!trimmed) return { isCua: false, task: '', explicit: false };
  let implicit = false;
  try {
    implicit = isImplicitCuaRequest(trimmed);
  } catch {
    implicit = false;
  }
  return implicit
    ? { isCua: true, task: trimmed, explicit: false }
    : { isCua: false, task: '', explicit: false };
}

// ---------------------------------------------------------------------------
// Admission gate (checked before anything is persisted)
// ---------------------------------------------------------------------------

export interface CuaGateFailure {
  status: number;
  code: string;
  message: string;
}

export type CuaGateEvaluation =
  | { isCua: false }
  | { isCua: true; task: string }
  | { isCua: true; task: string; gateError: CuaGateFailure };

export interface CuaGateState {
  hostControlAllowed: boolean;
  aborted: boolean;
}

/** Live gate inputs, read at decision time (never from user/model payloads).
 * Strict by design: only an explicit `hostControlAllowed === true` counts.
 * `fullAccess` is a separate legacy surface and never substitutes here. */
export function cuaGateState(): CuaGateState {
  const prefs = getPreferences();
  return {
    hostControlAllowed: prefs.hostControlAllowed === true,
    aborted: isComputerUseAborted(),
  };
}

export function evaluateCuaGate(input: {
  content: unknown;
  mode?: string | null;
  hostControlAllowed: boolean;
  aborted: boolean;
  /** Composer reply context, for call-site clarity only. Classification
   * always uses the typed `content` of this direct submission — a reply
   * quote does not disqualify typed text that itself qualifies, and the
   * quoted message's body is never classified here. */
  replyToMessageId?: string | null;
}): CuaGateEvaluation {
  const parsed = parseCuaTask(input.content);
  if (!parsed.isCua && !parseCuaCommand(input.content).isCua) return { isCua: false };
  if (!parsed.isCua) {
    // Browser/Zen/URL task under an explicit /cua prefix (see parseCuaTask):
    // not a scoped desktop task — pass through to the ordinary task/chat
    // surface with no Host Control or Emergency Stop gate of its own.
    if (parsed.task.length > 0) return { isCua: false };
    // Bare `/cua` with no task (explicit command, empty task text).
    return {
      isCua: true,
      task: '',
      gateError: {
        status: 400,
        code: 'cua_task_required',
        message: 'Usage: /cua <task> — describe what Mark should do on this computer.',
      },
    };
  }
  if (input.mode !== 'task') {
    if (!parsed.explicit) {
      // An ordinary (non-task) turn never gains desktop abilities — and is
      // not rejected for merely describing one.
      return { isCua: false };
    }
    return {
      isCua: true,
      task: parsed.task,
      gateError: {
        status: 400,
        code: 'cua_requires_task',
        message: '/cua runs as a durable task. Re-send it in task mode.',
      },
    };
  }
  if (!input.hostControlAllowed) {
    return {
      isCua: true,
      task: parsed.task,
      gateError: {
        status: 403,
        code: 'host_control_disabled',
        message: parsed.explicit
          ? 'Host computer control is disabled — enable explicit permission in Settings > Computer Use, then send /cua again.'
          : 'Host computer control is disabled — enable explicit permission in Settings > Computer Use, then send the desktop request again.',
      },
    };
  }
  if (input.aborted) {
    return {
      isCua: true,
      task: parsed.task,
      gateError: {
        status: 409,
        code: 'cua_aborted',
        message: parsed.explicit
          ? 'Computer Use is paused by Emergency Stop. Reset Emergency Stop, then send /cua again.'
          : 'Computer Use is paused by Emergency Stop. Reset Emergency Stop, then send the desktop request again.',
      },
    };
  }
  return { isCua: true, task: parsed.task };
}

// ---------------------------------------------------------------------------
// Per-attempt session registry (token keyed to the active run + its signal)
// ---------------------------------------------------------------------------

interface CuaSessionScope {
  token: string;
  runId: string;
  conversationId: string;
  controller: AbortController;
  /** Epoch ms at which the token stops resolving, even if the caller
   * never revokes (execution finally is the normal cleanup; this is the
   * backstop so a hung/abandoned run cannot hold a live token forever). */
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  detachTaskListener?: () => void;
}

const sessionsByToken = new Map<string, CuaSessionScope>();
const tokenByRun = new Map<string, string>();

export interface CuaSessionHandle {
  token: string;
  /** Combined signal: task cancel, Emergency Stop and revocation. */
  signal: AbortSignal;
  /** Idempotent. Always called from the execution finally. */
  revoke: () => void;
}

function revokeScope(scope: CuaSessionScope): void {
  if (scope.timer) {
    clearTimeout(scope.timer);
    scope.timer = undefined;
  }
  scope.detachTaskListener?.();
  scope.detachTaskListener = undefined;
  if (sessionsByToken.get(scope.token) === scope) sessionsByToken.delete(scope.token);
  if (tokenByRun.get(scope.runId) === scope.token) tokenByRun.delete(scope.runId);
  scope.controller.abort();
}

// Session backstop timeout: generous (1h default) so legitimate long runs
// are unaffected, but bounded so a token cannot outlive its run attempt
// indefinitely if the execution finally never fires. Server-side only —
// token holders cannot influence it. Tunable via
// MARK_CUA_SESSION_TIMEOUT_MS (clamped [10ms, 24h]).
const DEFAULT_CUA_SESSION_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CUA_SESSION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

function cuaSessionTimeoutMs(input?: number): number {
  const candidate = input !== undefined ? input : Number(process.env.MARK_CUA_SESSION_TIMEOUT_MS);
  if (!Number.isFinite(candidate) || candidate <= 0) return DEFAULT_CUA_SESSION_TIMEOUT_MS;
  return Math.min(MAX_CUA_SESSION_TIMEOUT_MS, Math.max(10, Math.floor(candidate)));
}

/**
 * Register the one live attempt for a run. Beginning a new attempt for the
 * same run revokes the previous token immediately. The returned token is
 * forwarded to Python Core only; callers must never log or persist it.
 */
export function beginCuaSession(input: {
  runId: string;
  conversationId: string;
  taskSignal?: AbortSignal;
  /** Server-side backstop lifetime for this token (ms). Defaults to
   * MARK_CUA_SESSION_TIMEOUT_MS, else 1h. Never accepted from a payload. */
  timeoutMs?: number;
}): CuaSessionHandle {
  const previousToken = tokenByRun.get(input.runId);
  if (previousToken) {
    const previous = sessionsByToken.get(previousToken);
    if (previous) revokeScope(previous);
  }
  const ttlMs = cuaSessionTimeoutMs(input.timeoutMs);
  const scope: CuaSessionScope = {
    token: randomUUID(),
    runId: input.runId,
    conversationId: input.conversationId,
    controller: new AbortController(),
    expiresAt: Date.now() + ttlMs,
  };
  sessionsByToken.set(scope.token, scope);
  tokenByRun.set(scope.runId, scope.token);

  // Backstop expiry: revoke (unregister + abort in-flight work) even when
  // the execution finally never runs.
  const timer = setTimeout(() => revokeScope(scope), ttlMs);
  try { timer.unref?.(); } catch { /* timer still fires while process runs */ }
  scope.timer = timer;

  const taskSignal = input.taskSignal;
  const onTaskAbort = () => scope.controller.abort();
  if (taskSignal) {
    scope.detachTaskListener = () => taskSignal.removeEventListener('abort', onTaskAbort);
    if (taskSignal.aborted) scope.controller.abort();
    else taskSignal.addEventListener('abort', onTaskAbort, { once: true });
  }

  let revoked = false;
  return {
    token: scope.token,
    signal: scope.controller.signal,
    revoke: () => {
      if (revoked) return;
      revoked = true;
      taskSignal?.removeEventListener('abort', onTaskAbort);
      revokeScope(scope);
    },
  };
}

/** Abort every live CUA attempt (Emergency Stop / host revocation). Tokens
 * stay registered until their execution finally revokes them, so an aborted
 * in-flight driver call settles against its own scope. */
export function abortAllCuaSessions(): number {
  let count = 0;
  for (const scope of sessionsByToken.values()) {
    scope.controller.abort();
    count += 1;
  }
  return count;
}

/** Abort the live attempt for one run, if any (task cancel path). */
export function abortCuaSessionForRun(runId: string): boolean {
  const token = tokenByRun.get(runId);
  const scope = token ? sessionsByToken.get(token) : undefined;
  if (!scope) return false;
  scope.controller.abort();
  return true;
}

/**
 * Revoke the live attempt for one run immediately: the token dies and
 * in-flight driver work is aborted, whether or not Core later confirms
 * the cancel. The execution finally's own revoke stays idempotent.
 */
export function revokeCuaSessionForRun(runId: string): boolean {
  const token = tokenByRun.get(runId);
  const scope = token ? sessionsByToken.get(token) : undefined;
  if (!scope) return false;
  revokeScope(scope);
  return true;
}

export function hasActiveCuaSession(runId: string): boolean {
  return tokenByRun.has(runId);
}

function resolveScope(token: unknown): CuaSessionScope | null {
  if (typeof token !== 'string' || !token) return null;
  const scope = sessionsByToken.get(token);
  if (!scope) return null;
  if (Date.now() >= scope.expiresAt) {
    revokeScope(scope);
    return null;
  }
  return scope;
}

// ---------------------------------------------------------------------------
// Serialized driver execution
// ---------------------------------------------------------------------------

let actionQueue: Promise<unknown> = Promise.resolve();

/** Desktop input is a single physical resource: actions from any session
 * execute one at a time, in arrival order. */
export function runCuaSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = actionQueue.then(fn, fn);
  actionQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Keys a payload may never use to widen its own scope. Stripped before the
 * driver is called; the model-facing tool arguments are untrusted here. */
const RESERVED_PAYLOAD_KEYS = new Set([
  'mode',
  'hostControlAllowed',
  'fullAccess',
  'cua',
  'cuaToken',
  'token',
  'signal',
  'taskRunId',
  'deltaX',
  'deltaY',
  // The trusted scope ID comes only from the server-side session registry
  // (passed to the driver as its third argument), never from a payload —
  // a token must not be able to aim at another task's editor window.
  'runId',
  'scopeId',
  'scopeID',
  'editorScopeId',
  'conversationId',
  '__proto__',
  'constructor',
  'prototype',
]);

// Session endpoint allowlist: exactly the driver's advertised actions.
// Driver-private cleanup (`close_editor`), internal commands (`snapshot`)
// and every unknown name are denied here and never forwarded to the driver.
const FALLBACK_DRIVER_ACTIONS = [
  'capabilities', 'open_editor', 'screenshot', 'ocr_screen', 'active_window',
  'list_windows', 'list_workspaces', 'move', 'click', 'double_click', 'type', 'key', 'scroll',
];
const DRIVER_ACTION_ALLOWLIST = new Set<string>(CUA_DRIVER_ACTIONS ?? FALLBACK_DRIVER_ACTIONS);

export function sanitizeCuaPayload(body: unknown): CuaDriverPayload | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: CuaDriverPayload = { action: '' };
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (RESERVED_PAYLOAD_KEYS.has(key)) continue;
    out[key] = value;
  }
  if (typeof out.action !== 'string') return null;
  const action = out.action.trim();
  if (!action || !DRIVER_ACTION_ALLOWLIST.has(action)) return null;
  out.action = action;
  // `open_editor` opens a new blank managed editor and takes no arguments
  // at this endpoint: every other field is dropped, never forwarded.
  if (out.action === 'open_editor') return { action: 'open_editor' };
  if (out.action === 'scroll') {
    // Scroll is pinned cross-platform at this endpoint: integer point and
    // deltas are all required (zero is valid), deltas bounded to [-100, 100],
    // and no alias/default (e.g. deltaY or an implicit dy) is ever accepted
    // or forwarded — platforms must not silently diverge on missing fields.
    const { x, y, dx, dy } = out;
    const isInteger = (value: unknown): boolean => typeof value === 'number' && Number.isInteger(value);
    if (!isInteger(x) || !isInteger(y) || !isInteger(dx) || !isInteger(dy)) return null;
    if ((dx as number) < -100 || (dx as number) > 100 || (dy as number) < -100 || (dy as number) > 100) return null;
    return { action: 'scroll', x, y, dx, dy };
  }
  return out;
}

const SAFE_CODE_RE = /^[a-z0-9_:-]{1,64}$/i;

function safeCode(code: unknown): string | undefined {
  return typeof code === 'string' && SAFE_CODE_RE.test(code) ? code : undefined;
}

/** Audit carries the action name and outcome status only — never payload
 * text, coordinates, screenshots, errors verbatim, or the token. */
function auditCuaAction(action: string, allowed: boolean, ok: boolean, code?: string): void {
  try {
    logComputerUseAction({
      mode: 'host',
      action: `cua:${action}`,
      detail: { action },
      allowed,
      ok,
      resultSummary: ok ? 'ok' : code ? `error:${code}` : 'error',
    });
  } catch {
    // Audit failure must never change the action outcome.
  }
}

export interface CuaActionOutcome {
  status: number;
  body: Record<string, unknown>;
}

function actionFailure(status: number, error: string, code: string): CuaActionOutcome {
  return { status, body: { ok: false, error, code } };
}

/**
 * Execute one token-scoped action. Authorization is re-checked here (live
 * registry entry, host permission, Emergency Stop) so a token cannot outlive
 * revocation, task cancel, or a settings toggle. The driver receives the
 * session signal, so cancel/Emergency Stop interrupt in-flight work.
 */
export async function executeCuaAction(input: {
  token: unknown;
  body: unknown;
}): Promise<CuaActionOutcome> {
  const payload = sanitizeCuaPayload(input.body);
  const requestedAction = (() => {
    if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) return '';
    const action = (input.body as Record<string, unknown>).action;
    return typeof action === 'string' ? action.trim() : '';
  })();
  const actionName = payload?.action
    || (requestedAction && /^[a-z0-9_]{1,64}$/i.test(requestedAction) ? requestedAction : 'invalid');
  const scope = resolveScope(input.token);
  if (!scope) {
    auditCuaAction(actionName, false, false, 'cua_unauthorized');
    return actionFailure(401, 'Missing or expired CUA token.', 'cua_unauthorized');
  }
  if (!payload) {
    if (requestedAction === 'scroll') {
      auditCuaAction(actionName, true, false, 'cua_invalid_args');
      return actionFailure(400, 'Scroll requires integer x, y, dx and dy, with dx/dy in [-100, 100].', 'cua_invalid_args');
    }
    if (requestedAction && !DRIVER_ACTION_ALLOWLIST.has(requestedAction)) {
      // Internal-only (close_editor), internal-command (snapshot) and
      // unknown actions never reach the driver through this endpoint.
      auditCuaAction(actionName, false, false, 'cua_forbidden_action');
      return actionFailure(403, 'That CUA action is not available through this endpoint.', 'cua_forbidden_action');
    }
    auditCuaAction(actionName, true, false, 'cua_action_required');
    return actionFailure(400, 'A CUA action is required.', 'cua_action_required');
  }
  const gate = cuaGateState();
  if (!gate.hostControlAllowed) {
    auditCuaAction(actionName, false, false, 'host_control_disabled');
    return actionFailure(403, 'Host computer control is disabled.', 'host_control_disabled');
  }

  const outcome = await runCuaSerialized(async (): Promise<CuaActionOutcome> => {
    // Re-validate inside the queue: cancel/revoke/Emergency Stop — and a
    // host-permission toggle — may have landed while this action waited
    // its turn. A queued action must never reach the driver on a gate
    // that was only satisfied when it was enqueued.
    if (sessionsByToken.get(scope.token) !== scope || scope.controller.signal.aborted || isComputerUseAborted()) {
      auditCuaAction(actionName, true, false, 'cua_aborted');
      return actionFailure(409, 'CUA action aborted.', 'cua_aborted');
    }
    if (!cuaGateState().hostControlAllowed) {
      auditCuaAction(actionName, true, false, 'host_control_disabled');
      return actionFailure(403, 'Host computer control is disabled.', 'host_control_disabled');
    }
    let result: CuaDriverResult;
    try {
      // The session signal interrupts in-flight work on task cancel /
      // Emergency Stop; the runId is the trusted scope the driver uses to
      // confine editor windows to this task (never payload-supplied).
      const raw = await runCuaDriver(payload, scope.controller.signal, scope.runId);
      if (!raw || typeof raw !== 'object') throw new Error('invalid driver result');
      result = raw as CuaDriverResult;
    } catch {
      auditCuaAction(actionName, true, false, 'cua_driver_error');
      return actionFailure(502, 'CUA driver failed.', 'cua_driver_error');
    }
    const ok = result.ok === true;
    const code = safeCode(result.code);
    auditCuaAction(actionName, true, ok, code);
    const body: Record<string, unknown> = { ...result, ok };
    if (typeof body.error === 'string') body.error = body.error.slice(0, 500);
    if (code) body.code = code;
    else delete body.code;
    return { status: ok ? 200 : 400, body };
  });
  return outcome;
}

// ---------------------------------------------------------------------------
// Sensitive-write request context (loopback + same-origin browser context)
// ---------------------------------------------------------------------------

export interface SensitiveWriteContext {
  headers: Record<string, string | string[] | undefined>;
  /** Socket remote address; undefined for in-process legitimate callers. */
  remoteAddress?: string;
}

function firstHeaderValue(headers: SensitiveWriteContext['headers'], name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function isLoopbackAddress(address: string): boolean {
  const bare = address.trim().toLowerCase().replace(/^::ffff:/, '');
  if (bare === '::1') return true;
  const parts = bare.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
    ? parts[0] === '127'
    : false;
}

function urlHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  } catch {
    return null;
  }
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.');
}

/**
 * Gate for sensitive writes (host/fullAccess preference changes, CUA abort
 * reset, scoped actions, /cua send+resume, host actions):
 * - Browser context (Origin / Sec-Fetch-Site / Referer present): must be
 *   same-origin (`sec-fetch-site: same-origin` when sent), a loopback
 *   Origin (the dev Vite origin `localhost:5173` counts — it proxies /api
 *   same-origin), and a loopback remote. Cross-site, same-site-only,
 *   `none`, remote origins and non-loopback remotes are refused.
 * - No browser headers (local Node/Python/tests): allowed only from a
 *   loopback remote (or an unknown in-process remote).
 */
export function isSensitiveWriteAllowed(input: SensitiveWriteContext): boolean {
  const remote = input.remoteAddress;
  const loopbackRemote = !remote || isLoopbackAddress(remote);
  const secFetchSite = firstHeaderValue(input.headers, 'sec-fetch-site')?.trim().toLowerCase();
  const origin = firstHeaderValue(input.headers, 'origin');
  const referer = firstHeaderValue(input.headers, 'referer');
  const isBrowserContext = secFetchSite !== undefined || origin !== undefined || referer !== undefined;

  if (!isBrowserContext) return loopbackRemote;
  if (!loopbackRemote) return false;
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin') return false;
  if (origin !== undefined) {
    const hostname = urlHostname(origin);
    if (!hostname || !isLoopbackHostname(hostname)) return false;
  } else if (secFetchSite === undefined && referer !== undefined) {
    const hostname = urlHostname(referer);
    if (!hostname || !isLoopbackHostname(hostname)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Safe capability status for the UI (no token, no paths, no payloads)
// ---------------------------------------------------------------------------

export interface CuaStatusBody {
  ok: boolean;
  platform: string;
  actions: string[];
  hostControlAllowed: boolean;
  aborted: boolean;
  error?: string;
}

const KNOWN_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
// The Python adapter names platforms 'linux' | 'windows' | 'macos'; map to
// the Node process.platform spelling the status contract uses.
const PLATFORM_ALIASES: Record<string, string> = { windows: 'win32', macos: 'darwin' };

function normalizePlatform(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const mapped = PLATFORM_ALIASES[value] ?? value;
  return KNOWN_PLATFORMS.has(mapped) ? mapped : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function advertisedActions(result: CuaDriverResult): unknown {
  if (Array.isArray(result.actions)) return result.actions;
  const data = asRecord(result.data);
  return Array.isArray(data?.actions) ? data.actions : undefined;
}

function managedEditorInfo(result: CuaDriverResult): { editingSupported: boolean; session?: string } {
  const data = asRecord(result.data);
  const managed = asRecord(result.managedEditor) ?? asRecord(data?.managedEditor);
  const editingSupported = result.managedEditorAvailable !== false && (result.managedEditorAvailable === true || managed?.available === true);
  const session = typeof managed?.session === 'string' ? managed.session : undefined;
  return { editingSupported, session };
}

function sanitizeActions(value: unknown, info: { editingSupported: boolean; session?: string }): string[] {
  if (!Array.isArray(value)) return [];
  const drop = new Set<string>();
  if (!info.editingSupported) { drop.add('type'); drop.add('key'); }
  // Mirror the driver's own Wayland exclusion for pixel input.
  if (info.session === 'wayland') {
    for (const action of ['move', 'click', 'double_click', 'scroll']) drop.add(action);
  }
  const actions: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry || entry.length > 64) continue;
    if (!DRIVER_ACTION_ALLOWLIST.has(entry) || drop.has(entry)) continue;
    if (!actions.includes(entry)) actions.push(entry);
  }
  return actions.slice(0, 64);
}

/**
 * Capabilities come from the driver itself (`action: 'capabilities'` ->
 * `{ok, platform?, actions?}`). Any failure degrades to a plain
 * unavailable status; driver error text is never echoed to the UI.
 */
export async function getCuaStatus(): Promise<CuaStatusBody> {
  const gate = cuaGateState();
  const base = {
    platform: normalizePlatform(process.platform) ?? 'unknown',
    hostControlAllowed: gate.hostControlAllowed,
    aborted: gate.aborted,
  };
  try {
    const raw = await runCuaDriver({ action: 'capabilities' });
    if (!raw || typeof raw !== 'object') throw new Error('invalid driver result');
    const result = raw as CuaDriverResult;
    const ok = result.ok === true;
    return {
      ok,
      platform: normalizePlatform(result.platform) ?? base.platform,
      actions: ok ? sanitizeActions(advertisedActions(result), managedEditorInfo(result)) : [],
      hostControlAllowed: base.hostControlAllowed,
      aborted: base.aborted,
      ...(ok ? {} : { error: 'CUA driver reports unavailable.' }),
    };
  } catch {
    return { ok: false, ...base, actions: [], error: 'CUA driver unavailable.' };
  }
}