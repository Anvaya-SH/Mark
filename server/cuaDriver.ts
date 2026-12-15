import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { getPreferences } from './db.ts';
import { isComputerUseAborted } from './computerUse.ts';
import { requireBackendPythonBin, requireBackendScript } from './backendPath.ts';
import {
  buildSubprocessEnv,
  getManagedEditorKind,
  getManagedEditorStatus,
  openManagedEditor,
  runScratchEditorCommand,
  verifyManagedProcess,
  type ManagedEditorStatus,
} from './cuaTarget.ts';

export {
  closeScratchEditor,
  registerManagedCuaProcess,
  trackManagedCuaChild,
  unregisterManagedCuaProcess,
  isRegisteredManagedCuaProcess,
  MANAGED_EDITOR_CANDIDATES,
  resolveManagedEditorCandidate,
  resolveScratchRuntime,
  isScratchEditorAvailable,
  scratchEditorScriptPath,
  SCRATCH_EDITOR_ID,
} from './cuaTarget.ts';
export type { ManagedEditorCandidate, ManagedEditorStatus } from './cuaTarget.ts';

/**
 * Low-level Node driver for Mark's host CUA adapter (backend/mark_cua.py,
 * invoked as `--stdin`, one bounded JSON object in, one bounded JSON object
 * out) plus the managed-editor spawner (server/cuaTarget.ts). Higher layers
 * (agent tools, HTTP routes) call runCuaDriver(); this module owns the safety
 * boundary and nothing else:
 *
 * Trust rules (never weakened here):
 * - The action is allowlisted and every wire field is rebuilt server-side.
 *   Supplied mode / hostControlAllowed / targetAttestation / windowId / pid /
 *   command / appCommand / windowTitle / executable / filename in the payload
 *   are dropped, never forwarded. Payloads are never logged, and subprocess
 *   environments are allowlisted (server secrets are not inherited; only the
 *   adapter spawn that owns an attestation receives that spawn's secret).
 * - `capabilities` is exempt from the host gates (read-only metadata, plus
 *   Node-side managed-editor availability). Every other action — including
 *   `open_editor` — requires a FRESH getPreferences().hostControlAllowed ===
 *   true and !isComputerUseAborted(), checked before any spawn/delivery and,
 *   for mutating actions, again immediately before delivery.
 * - Runs are isolated by the optional third `runId` argument: a managed
 *   window registered to one run can only receive input from that same run
 *   (see cuaTarget.verifyManagedProcess). Callers that pass no runId keep the
 *   legacy unscoped behavior for manually registered processes. Capabilities
 *   remains callable as before and only reports the caller's own run status.
 * - Mutating actions (move/click/double_click/type/key/scroll) require a
 *   verified target: an internal active_window probe must return
 *   data.windowId (non-empty string) and data.pid (positive integer) that
 *   verifies as this run's managed process. Only then is a targetAttestation
 *   signed and sent; the adapter rechecks it (and that the attested window is
 *   still active) before delivering input. Key input is an editing-only
 *   allowlist (no menu/dialog/terminal/global chords, no function keys).
 * - `open_editor` launches a NEW isolated disposable blank editor via
 *   cuaTarget (allowlisted absolute executable, fixed instance flags, no
 *   shell/user command/filename, never attaches to existing windows, tracked
 *   by exact pid for the run's lifetime, never force-closed). With no
 *   external editor present it falls back to the bundled Mark scratch
 *   editor, whose text/editing keys travel over its private stdin JSON
 *   channel (acknowledged per command) — typing works on Niri/Wayland
 *   without global keystrokes. Private cleanup is NOT a driver action:
 *   runCuaDriver refuses `close_editor` payloads outright, and trusted
 *   server code calls closeScratchEditor() directly (a model must never
 *   close an unsaved window). Capabilities
 *   claim typing only when a managed editor exists
 *   (scratch channel counts, on any session) and never claim unverified
 *   Wayland pixel input.
 *
 * Attestation: {v:1, action, windowId, pid, nonce, exp, sig}. sig is
 * HMAC-SHA256 over the sorted-keys compact ASCII JSON of all other fields,
 * keyed with MARK_CUA_ATTESTATION_SECRET: a fresh random 32-byte hex string
 * (used as its UTF-8 bytes) generated per adapter spawn and passed only via
 * that child's environment. exp is epoch seconds, at most 30s ahead.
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

export const CUA_DRIVER_ACTIONS = [
  'capabilities',
  'open_editor',
  'screenshot',
  'ocr_screen',
  'active_window',
  'list_windows',
  'list_workspaces',
  'move',
  'click',
  'double_click',
  'type',
  'key',
  'scroll',
] as const;

// close_editor is NOT a driver action at all (see header): no scoped
// endpoint or model-injected payload can close an unsaved window.
const ACTION_SET = new Set<string>(CUA_DRIVER_ACTIONS);
const MUTATING_ACTIONS = new Set(['move', 'click', 'double_click', 'type', 'key', 'scroll']);
const BUTTONS = new Set(['left', 'right', 'middle']);

const HOST_DISABLED_ERROR =
  'Host computer control is disabled — enable explicit permission in Settings > Computer Use';
const ABORTED_ERROR = 'Computer Use is paused by Emergency Stop';
const TARGET_UNVERIFIED_ERROR =
  'Target window is not a verified Mark-managed window; refusing to deliver input';
const EDITOR_UNAVAILABLE_ERROR =
  'No allowlisted managed editor is available on this platform; refusing to launch anything else';

function fail(code: string, error: string): CuaDriverResult {
  return { ok: false, code, error };
}

function envIntClamped(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function adapterTimeoutMs(): number {
  return envIntClamped('MARK_CUA_TIMEOUT_MS', 15000, 50, 120000);
}

function maxStdoutBytes(): number {
  return envIntClamped('MARK_CUA_MAX_STDOUT_BYTES', 8 * 1024 * 1024, 1024, 64 * 1024 * 1024);
}

function newAttestationSecret(): string {
  return randomBytes(32).toString('hex');
}

/** Validate the optional run scope. Returns undefined when not supplied. */
function normalizeRunId(runId: unknown): string | undefined | 'invalid' {
  if (runId === undefined) return undefined;
  if (typeof runId !== 'string' || runId.trim().length === 0 || runId.length > 128) return 'invalid';
  return runId;
}

/* ------------------------------- gates ------------------------------- */

/** Fresh server-side gate. Returns a failure result, or null when allowed. */
function gateFailure(): CuaDriverResult | null {
  if (isComputerUseAborted()) return fail('computer_use_aborted', ABORTED_ERROR);
  if (getPreferences().hostControlAllowed !== true) {
    return fail('host_control_disabled', HOST_DISABLED_ERROR);
  }
  return null;
}

/* --------------------------- attestation --------------------------- */

function escapeAsciiJsonString(s: string): string {
  let out = '';
  for (const ch of JSON.stringify(s)) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      out += ch;
    } else if (code <= 0xffff) {
      out += '\\u' + code.toString(16).padStart(4, '0');
    } else {
      const v = code - 0x10000;
      const hi = 0xd800 + (v >> 10);
      const lo = 0xdc00 + (v & 0x3ff);
      out += '\\u' + hi.toString(16).padStart(4, '0') + '\\u' + lo.toString(16).padStart(4, '0');
    }
  }
  return out;
}

/** Sorted-keys compact ASCII JSON of the attestation fields excluding sig. */
function canonicalAttestationJson(unsigned: Record<string, string | number>): string {
  const parts = Object.keys(unsigned).sort().map((k) => {
    const v = unsigned[k];
    const encoded = typeof v === 'number' ? JSON.stringify(v) : escapeAsciiJsonString(v);
    return escapeAsciiJsonString(k) + ':' + encoded;
  });
  return '{' + parts.join(',') + '}';
}

function signTargetAttestation(
  secretHex: string,
  action: string,
  windowId: string,
  pid: number,
): Record<string, string | number> {
  const unsigned: Record<string, string | number> = {
    v: 1,
    action,
    windowId,
    pid,
    nonce: randomBytes(16).toString('hex'),
    exp: Math.floor(Date.now() / 1000) + 30,
  };
  const sig = createHmac('sha256', Buffer.from(secretHex, 'utf8'))
    .update(canonicalAttestationJson(unsigned), 'ascii')
    .digest('hex');
  return { ...unsigned, sig };
}

/* ------------------------- argument validation ------------------------- */

function finiteInRange(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
}

const BARE_KEYS = new Set([
  'enter', 'return', 'tab', 'backspace', 'delete', 'del', 'escape', 'esc', 'space',
  'home', 'end', 'pageup', 'pagedown',
  'up', 'down', 'left', 'right', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
]);
const EDITING_CTRL_CHARS = new Set(['a', 'c', 'x', 'v', 'z', 'y']);

/**
 * Editing-only key allowlist: bare keys and plain-text/editing chords only.
 * Alt/Meta/Super chords (menus, terminals, global shortcuts), dialog chords
 * (Ctrl+S/O/P/F…), window-closing chords and function keys are refused, so
 * key input into the managed editor cannot open shell/dialog/menu surfaces
 * or affect unrelated windows. The editor is never force-closed.
 */
function isAllowedKey(key: string): boolean {
  const tokens = key.toLowerCase().split('+').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.length === 1) {
    const t = tokens[0];
    return t.length === 1 || BARE_KEYS.has(t);
  }
  const mods = tokens.slice(0, -1);
  const last = tokens[tokens.length - 1];
  if (mods.some((m) => m !== 'ctrl' && m !== 'control' && m !== 'shift')) return false;
  const hasCtrl = mods.includes('ctrl') || mods.includes('control');
  const hasShift = mods.includes('shift');
  if (last.length === 1) {
    if (!hasCtrl) return true;
    return hasShift ? last === 'z' : EDITING_CTRL_CHARS.has(last);
  }
  if (!BARE_KEYS.has(last)) return false;
  if (last === 'tab') return hasShift && !hasCtrl;
  if (last === 'enter' || last === 'return' || last === 'escape' || last === 'esc' || last === 'space') return false;
  return true;
}

type FieldBuild = { fields: Record<string, unknown> } | { error: string };

function buildWireFields(action: string, payload: CuaDriverPayload): FieldBuild {
  const fields: Record<string, unknown> = {};
  const coord = (v: unknown) => finiteInRange(v, -32768, 32768);

  switch (action) {
    case 'move':
    case 'click':
    case 'double_click': {
      if (!coord(payload.x) || !coord(payload.y)) {
        return { error: action + ' requires numeric x and y' };
      }
      fields.x = payload.x;
      fields.y = payload.y;
      if (action !== 'move' && payload.button !== undefined) {
        if (typeof payload.button !== 'string' || !BUTTONS.has(payload.button)) {
          return { error: 'button must be left, right, or middle' };
        }
        fields.button = payload.button;
      }
      return { fields };
    }
    case 'type': {
      if (typeof payload.text !== 'string' || payload.text.length === 0 || payload.text.length > 8192) {
        return { error: 'type requires a non-empty text string (max 8192 chars)' };
      }
      // Plain text only (tab/newline allowed): control/escape sequences could
      // drive terminal or menu surfaces in the target and are refused.
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(payload.text)) {
        return { error: 'type requires plain text without control characters' };
      }
      fields.text = payload.text;
      return { fields };
    }
    case 'key': {
      if (typeof payload.key !== 'string' || payload.key.length === 0 || payload.key.length > 128) {
        return { error: 'key requires a non-empty key string (max 128 chars)' };
      }
      if (!isAllowedKey(payload.key)) {
        return { error: 'key is not an allowed editing key (menus, dialogs, terminals, function keys and global chords are refused)' };
      }
      fields.key = payload.key;
      return { fields };
    }
    case 'scroll': {
      const dy = payload.dy !== undefined ? payload.dy : payload.deltaY;
      const hasDx = payload.dx !== undefined;
      const hasDy = dy !== undefined;
      if (!hasDx && !hasDy) return { error: 'scroll requires dx and/or dy' };
      if (hasDx && !finiteInRange(payload.dx, -100000, 100000)) {
        return { error: 'scroll dx must be a finite number' };
      }
      if (hasDy && !finiteInRange(dy, -100000, 100000)) {
        return { error: 'scroll dy must be a finite number' };
      }
      if (hasDx) fields.dx = payload.dx;
      if (hasDy) fields.dy = dy;
      if (payload.x !== undefined || payload.y !== undefined) {
        if (!coord(payload.x) || !coord(payload.y)) {
          return { error: 'scroll position requires numeric x and y together' };
        }
        fields.x = payload.x;
        fields.y = payload.y;
      }
      return { fields };
    }
    case 'screenshot':
    case 'ocr_screen': {
      if (payload.region !== undefined) {
        const r = payload.region as Record<string, unknown> | null;
        if (!r || typeof r !== 'object' || Array.isArray(r)
          || !coord(r.x) || !coord(r.y)
          || !finiteInRange(r.width, 1, 32768) || !finiteInRange(r.height, 1, 32768)) {
          return { error: 'region requires numeric x, y, width (>0) and height (>0)' };
        }
        fields.region = { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      return { fields };
    }
    default:
      // capabilities / open_editor / active_window / list_windows /
      // list_workspaces: no wire args (open_editor is handled Node-side and
      // never reaches the adapter; supplied paths/commands are ignored).
      return { fields };
  }
}

/* --------------------------- adapter process --------------------------- */

function normalizeAdapterResult(parsed: Record<string, unknown>): CuaDriverResult {
  const out: CuaDriverResult = { ...parsed, ok: parsed.ok === true };
  if (typeof parsed.code === 'string' && parsed.code.length > 0) {
    out.code = parsed.code;
  } else {
    delete out.code;
  }
  if (typeof parsed.error === 'string' && parsed.error.length > 0) {
    out.error = parsed.error;
  } else if (out.ok) {
    delete out.error;
  } else {
    out.error = 'CUA adapter failed';
  }
  return out;
}

function parseAdapterStdout(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const lastBrace = trimmed.lastIndexOf('\n{');
  if (lastBrace >= 0) candidates.push(trimmed.slice(lastBrace + 1).trim());
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* try next candidate */ }
  }
  return null;
}

/**
 * Spawn backend/mark_cua.py --stdin once, exchange one JSON object, bounded
 * stdout, timeout + AbortSignal cancellation (child killed, never retried).
 * The wire object is serialized verbatim; nothing from it is logged. The
 * child env is allowlisted session basics plus this spawn's attestation
 * secret — server secrets are not inherited.
 */
function invokeAdapter(
  wire: Record<string, unknown>,
  secretHex: string,
  signal?: AbortSignal,
): Promise<CuaDriverResult> {
  let python: string;
  let script: string;
  try {
    python = requireBackendPythonBin();
    script = requireBackendScript('mark_cua.py');
  } catch {
    return Promise.resolve(fail('adapter_unavailable', 'CUA adapter backend is not provisioned'));
  }
  if (signal?.aborted) return Promise.resolve(fail('aborted', 'CUA operation aborted'));

  return new Promise<CuaDriverResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(python, [script, '--stdin'], {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: buildSubprocessEnv({ MARK_CUA_ATTESTATION_SECRET: secretHex }),
      });
    } catch {
      resolve(fail('adapter_unavailable', 'CUA adapter could not be started'));
      return;
    }

    let settled = false;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const cap = maxStdoutBytes();

    const settle = (result: CuaDriverResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const killChild = () => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const onAbort = () => {
      killChild();
      settle(fail('aborted', 'CUA operation aborted'));
    };
    const timer = setTimeout(() => {
      killChild();
      settle(fail('adapter_timeout', 'CUA adapter timed out'));
    }, adapterTimeoutMs());

    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > cap) {
        killChild();
        settle(fail('adapter_output_too_large', 'CUA adapter output exceeded size limit'));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    // Drain stderr with a hard bound; its content is never surfaced or logged
    // (it may echo input), so a chatty adapter cannot grow memory either.
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 64 * 1024) {
        try { child.stderr?.destroy(); } catch { /* already gone */ }
      }
    });
    child.stdin?.on('error', () => {
      killChild();
      settle(fail('adapter_error', 'CUA adapter rejected input'));
    });
    child.on('error', () => {
      settle(fail('adapter_unavailable', 'CUA adapter could not be started'));
    });
    child.on('close', (code) => {
      if (settled) return;
      const parsed = parseAdapterStdout(Buffer.concat(chunks).toString('utf8'));
      if (!parsed) {
        settle(fail('adapter_error', 'CUA adapter returned invalid output'));
        return;
      }
      if (code !== 0 && parsed.ok !== false) {
        settle(fail('adapter_error', 'CUA adapter exited with an error'));
        return;
      }
      settle(normalizeAdapterResult(parsed));
    });

    try {
      child.stdin?.write(JSON.stringify(wire));
      child.stdin?.end();
    } catch {
      killChild();
      settle(fail('adapter_error', 'CUA adapter rejected input'));
    }
  });
}

/* --------------------------- capabilities --------------------------- */

/**
 * Merge Node-side managed-editor availability into a capabilities result.
 * Availability reflects an actually-present allowlisted executable on this
 * OS; running/pid reflect only the caller's own run scope. On Wayland,
 * keyboard/click are explicitly unsupported (never claimed).
 */
function dropUnsupportedClaims(actions: unknown, managedEditor: ManagedEditorStatus): unknown {
  if (!Array.isArray(actions)) return actions;
  const drop = new Set<string>();
  if (!managedEditor.available) { drop.add('type'); drop.add('key'); }
  if (managedEditor.session === 'wayland') {
    for (const a of ['move', 'click', 'double_click', 'scroll']) drop.add(a);
  }
  const out = drop.size === 0
    ? [...actions]
    : actions.filter((a) => typeof a !== 'string' || !drop.has(a));
  // open_editor is a Node-only action the Python adapter never advertises;
  // claim it here whenever a managed editor actually exists so status and
  // scoped-tool capabilities list it (route allowlist already permits it).
  if (managedEditor.available && !out.includes('open_editor')) {
    const idx = out.indexOf('capabilities');
    out.splice(idx >= 0 ? idx + 1 : 0, 0, 'open_editor');
  }
  return out;
}

function augmentCapabilities(result: CuaDriverResult, runId?: string): CuaDriverResult {
  const managedEditor = getManagedEditorStatus(runId);
  const out: CuaDriverResult = { ...result, managedEditor, managedEditorAvailable: managedEditor.available };
  if (Array.isArray(out.actions)) out.actions = dropUnsupportedClaims(out.actions, managedEditor);
  const data = result.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const merged: Record<string, unknown> = { ...(data as Record<string, unknown>), managedEditor };
    if (Array.isArray(merged.actions)) merged.actions = dropUnsupportedClaims(merged.actions, managedEditor);
    out.data = merged;
  } else if (data === undefined) {
    out.data = { managedEditor };
  } else {
    out.data = { managedEditor, value: data };
  }
  return out;
}

/* ------------------------------ entry point ------------------------------ */

/**
 * Run one allowlisted CUA action. `runId` (optional) scopes managed-window
 * ownership: mutating actions only reach a window owned by the same run, and
 * open_editor launches/returns only that run's editor. Omitting runId keeps
 * the legacy unscoped behavior. Never throws for expected failures; the
 * result carries a stable machine-readable `code` on failure.
 */
export async function runCuaDriver(
  payload: CuaDriverPayload,
  signal?: AbortSignal,
  runId?: string,
): Promise<CuaDriverResult> {
  const scopedRunId = normalizeRunId(runId);
  if (scopedRunId === 'invalid') {
    return fail('invalid_args', 'runId must be a non-empty string (max 128 chars)');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return fail('invalid_args', 'payload must be an object with an action');
  }
  const action = payload.action;
  if (typeof action !== 'string' || !ACTION_SET.has(action)) {
    return fail('unsupported_action', 'Unsupported CUA action');
  }
  if (signal?.aborted) return fail('aborted', 'CUA operation aborted');

  const built = buildWireFields(action, payload);
  if ('error' in built) return fail('invalid_args', built.error);

  const isCapabilities = action === 'capabilities';
  const mutating = MUTATING_ACTIONS.has(action);

  if (!isCapabilities) {
    const gate = gateFailure();
    if (gate) return gate;
  }

  if (action === 'open_editor') {
    if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
    const opened = openManagedEditor({ runId: scopedRunId, signal });
    switch (opened.status) {
      case 'aborted':
        return fail('aborted', 'CUA operation aborted');
      case 'unavailable':
        return fail('editor_unavailable', EDITOR_UNAVAILABLE_ERROR);
      case 'spawn_failed':
        return fail('editor_spawn_failed', 'Managed editor could not be started');
      default:
        return {
          ok: true,
          action: 'open_editor',
          data: {
            editorId: opened.editorId,
            kind: opened.kind,
            pid: opened.pid,
            alreadyOpen: opened.status === 'already_open',
            platform: process.platform,
            session: getManagedEditorStatus(scopedRunId).session,
          },
        };
    }
  }

  if (!mutating) {
    // First-capture guard: when this run has a live managed editor, capture
    // may only proceed while that editor is still the verified active target.
    // A changed target (dialog, unrelated or same-pid other window) refuses.
    if ((action === 'screenshot' || action === 'ocr_screen')
      && scopedRunId !== undefined
      && getManagedEditorStatus(scopedRunId).running) {
      if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
      const captureProbe = await invokeAdapter(
        { mode: 'host', action: 'active_window', hostControlAllowed: true },
        newAttestationSecret(),
        signal,
      );
      if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
      const pdata = captureProbe.ok ? captureProbe.data as Record<string, unknown> | undefined : undefined;
      const ppid = pdata?.pid;
      const pwindowId = pdata?.windowId;
      if (!captureProbe.ok || typeof pwindowId !== 'string' || pwindowId.length === 0 || pwindowId.length > 256
        || typeof ppid !== 'number' || !Number.isInteger(ppid) || ppid <= 0
        || !verifyManagedProcess(ppid, scopedRunId)) {
        return fail('target_unverified', TARGET_UNVERIFIED_ERROR);
      }
    }
    const wire: Record<string, unknown> = {
      mode: 'host',
      action,
      hostControlAllowed: isCapabilities ? false : true,
      ...built.fields,
    };
    const result = await invokeAdapter(wire, newAttestationSecret(), signal);
    return isCapabilities ? augmentCapabilities(result, scopedRunId) : result;
  }

  // Scratch-editor target: text/editing keys travel over the private stdin
  // channel of the exact owned child (no global keystrokes; works where OS
  // input cannot be attested, e.g. Niri). Pointer actions are refused.
  const targetKind = getManagedEditorKind(scopedRunId);
  if (targetKind === 'scratch' && (action === 'type' || action === 'key')) {
    if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
    const freshGate = gateFailure();
    if (freshGate) return freshGate;
    const sent = await runScratchEditorCommand(
      scopedRunId,
      action === 'type'
        ? { type: 'insert', text: payload.text as string }
        : { type: 'key', key: payload.key as string },
      signal,
    );
    if (!sent.ok) return fail(sent.code, sent.error);
    return { ok: true, action, data: { editorId: 'mark-scratch-editor', channel: 'stdin-json' } };
  }
  if (targetKind === 'scratch') {
    return fail(
      'action_not_supported_for_scratch_editor',
      'The managed scratch editor accepts only text and editing keys over its private channel',
    );
  }

  // Mutating: internal probe first — the target comes only from the adapter,
  // never from the payload, and must verify as this run's managed process
  // before signing (another run's window fails here even with a valid pid).
  const probe = await invokeAdapter(
    { mode: 'host', action: 'active_window', hostControlAllowed: true },
    newAttestationSecret(),
    signal,
  );
  if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
  if (!probe.ok) return fail('target_unverified', TARGET_UNVERIFIED_ERROR);
  const data = probe.data as Record<string, unknown> | undefined;
  const windowId = data?.windowId;
  const pid = data?.pid;
  if (typeof windowId !== 'string' || windowId.length === 0 || windowId.length > 256
    || typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0
    || !verifyManagedProcess(pid, scopedRunId)) {
    return fail('target_unverified', TARGET_UNVERIFIED_ERROR);
  }
  const verifiedPid = pid;

  // Fresh gate immediately before delivery: preferences/abort are re-read
  // server-side now, not reused from function entry.
  if (signal?.aborted) return fail('aborted', 'CUA operation aborted');
  const freshGate = gateFailure();
  if (freshGate) return freshGate;

  // Positive-ID recheck immediately before signing/delivery: the probe
  // result may already be stale (managed editor exited and its pid was
  // reused by an unrelated process in the meantime). Never sign an
  // attestation for a pid that no longer verifies as this run's editor.
  if (!verifyManagedProcess(verifiedPid, scopedRunId)) {
    return fail('target_unverified', TARGET_UNVERIFIED_ERROR);
  }

  const secret = newAttestationSecret();
  const wire: Record<string, unknown> = {
    mode: 'host',
    action,
    hostControlAllowed: true,
    ...built.fields,
    targetAttestation: signTargetAttestation(secret, action, windowId, verifiedPid),
  };
  return invokeAdapter(wire, secret, signal);
}