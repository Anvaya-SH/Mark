import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, readlinkSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getBackendPythonBin } from './backendPath.ts';

/**
 * Managed desktop target ownership + spawner for Mark's /cua driver.
 *
 * The only window Mark may ever send input to is a NEW, isolated, disposable
 * editor that Mark itself spawned for the current task run:
 *
 * - Launch: an OS-native, allowlisted ABSOLUTE executable path with fixed,
 *   instance-isolating flags (see MANAGED_EDITOR_CANDIDATES). No shell, no
 *   user-supplied command, executable, or filename is ever accepted; a blank
 *   document is opened by passing no file arguments. Existing user windows
 *   are never attached to.
 * - Ownership: the spawned pid is registered (exact pid, OS-resolved
 *   executable snapshot) under the owning runId and tracked for its lifetime;
 *   exit/error unregisters it automatically. Mark never closes or kills the
 *   editor (unsaved work is the user's); "disposable" means the user closes
 *   it, after which tracking drops it and the next open_editor spawns fresh.
 * - Run isolation: each runId gets at most one tracked editor via this
 *   module, and verification (verifyManagedProcess) requires the caller's
 *   runId to match the registered owner. A legacy unscoped registration
 *   (ownerRunId null, explicit register/track calls by server code) is only
 *   usable by callers that pass no runId. Concurrent runs therefore cannot
 *   interact with each other's windows through runCuaDriver.
 * - Child dialogs / unrelated windows: input binds to the exact attested
 *   (windowId, pid). A dialog owned by a different (child) pid is not the
 *   registered pid and fails verification; the adapter rechecks the attested
 *   window is still active before delivery.
 * - Subprocess env is allowlisted (buildSubprocessEnv): secrets from the
 *   server's environment (API keys, the per-spawn attestation secret, ...)
 *   are never inherited by the editor or adapter children beyond the single
 *   adapter spawn that owns the attestation secret.
 *
 * Platform notes/limitations:
 * - Linux: mousepad --disable-server (independent instance), kate -n
 *   (new instance process), gnome-text-editor --standalone, gedit
 *   --standalone, or leafpad, in that priority order, /usr/bin then
 *   /usr/local/bin. VS Code is deliberately NOT allowlisted: it reuses a
 *   single running process, so its pid/window cannot be isolated from the
 *   user's existing instance.
 * - macOS: TextEdit binary spawned directly (new process per spawn). A
 *   direct exec needs a GUI session; TextEdit may show its open panel
 *   depending on user prefs.
 * - Windows: Notepad from %SystemRoot%\System32 (fallback C:\Windows).
 *   Windows 11 Notepad forwards to a running instance (tabs), so the spawned
 *   pid may exit quickly — tracking then drops it and input fails closed
 *   rather than attaching to a pre-existing Notepad window.
 * - Wayland: launching is fine, but keyboard/click delivery to a specific
 *   window cannot be verified from here, so capabilities report
 *   inputVerified=false (keyboard/click unsupported) on Wayland sessions.
 * - Bundled scratch fallback: when no external editor exists, a fixed
 *   Mark-owned scratch editor (server/cuaScratchEditor.py, PyQt6 via the
 *   system python or tkinter via the backend python — whichever toolkit
 *   metadata is present; the backend venv ships no GUI toolkit) is spawned
 *   instead. Text/editing keys go over its private stdin JSON channel with
 *   per-command acknowledgements — never as global keystrokes — so typing
 *   works even on Niri. Only that exact owned child/run may be addressed.
 */

export interface ManagedEditorCandidate {
  id: string;
  executable: string;
  args: readonly string[];
}

const LINUX_CANDIDATES: ManagedEditorCandidate[] = [
  { id: 'mousepad', executable: '/usr/bin/mousepad', args: ['--disable-server'] },
  { id: 'mousepad', executable: '/usr/local/bin/mousepad', args: ['--disable-server'] },
  { id: 'kate', executable: '/usr/bin/kate', args: ['-n'] },
  { id: 'kate', executable: '/usr/local/bin/kate', args: ['-n'] },
  { id: 'gnome-text-editor', executable: '/usr/bin/gnome-text-editor', args: ['--standalone'] },
  { id: 'gnome-text-editor', executable: '/usr/local/bin/gnome-text-editor', args: ['--standalone'] },
  { id: 'gedit', executable: '/usr/bin/gedit', args: ['--standalone'] },
  { id: 'gedit', executable: '/usr/local/bin/gedit', args: ['--standalone'] },
  { id: 'leafpad', executable: '/usr/bin/leafpad', args: [] },
  { id: 'leafpad', executable: '/usr/local/bin/leafpad', args: [] },
];

const DARWIN_CANDIDATES: ManagedEditorCandidate[] = [
  { id: 'textedit', executable: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', args: [] },
  { id: 'textedit', executable: '/Applications/TextEdit.app/Contents/MacOS/TextEdit', args: [] },
];

const WIN32_CANDIDATES: ManagedEditorCandidate[] = [
  { id: 'notepad', executable: 'C:\\Windows\\System32\\notepad.exe', args: [] },
];

export const MANAGED_EDITOR_CANDIDATES: Record<string, ManagedEditorCandidate[]> = {
  linux: LINUX_CANDIDATES,
  darwin: DARWIN_CANDIDATES,
  win32: WIN32_CANDIDATES,
};

type ExistsFn = (p: string) => boolean;

/**
 * Resolve the first available allowlisted editor for a platform. Pure given
 * (platform, exists, env) so every OS branch is unit-testable without the
 * real filesystem. Returns null when nothing allowlisted exists.
 */
export function resolveManagedEditorCandidate(
  platform: string = process.platform,
  exists: ExistsFn = existsSync,
  env: Record<string, string | undefined> = process.env,
): ManagedEditorCandidate | null {
  let candidates: ManagedEditorCandidate[];
  if (platform === 'win32') {
    const systemRoot = (env.SystemRoot || env.windir || '').trim().replace(/\\+$/, '');
    const fromEnv = systemRoot
      ? [{ id: 'notepad', executable: systemRoot + '\\System32\\notepad.exe', args: [] as readonly string[] }]
      : [];
    const seen = new Set<string>();
    candidates = [...fromEnv, ...WIN32_CANDIDATES].filter((c) => {
      const key = c.executable.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } else {
    candidates = MANAGED_EDITOR_CANDIDATES[platform] ?? [];
  }
  for (const candidate of candidates) {
    try {
      if (exists(candidate.executable)) return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

export function isWaylandSession(env: Record<string, string | undefined> = process.env): boolean {
  return (env.XDG_SESSION_TYPE || '').trim().toLowerCase() === 'wayland'
    || Boolean((env.WAYLAND_DISPLAY || '').trim());
}

/* ---------------------- bundled scratch editor ---------------------- */

export const SCRATCH_EDITOR_ID = 'mark-scratch-editor';

export function scratchEditorScriptPath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'cuaScratchEditor.py');
}

export interface ScratchRuntime {
  python: string;
  toolkit: 'pyqt6' | 'tkinter';
}

const PYQT6_MARKERS = [
  '/usr/lib/python3.14/site-packages/PyQt6',
  '/usr/lib/python3/dist-packages/PyQt6',
  '/usr/local/lib/python3.14/site-packages/PyQt6',
  '/usr/local/lib/python3/dist-packages/PyQt6',
];

const LIBTK_MARKERS = [
  '/usr/lib/x86_64-linux-gnu/libtk8.6.so',
  '/usr/lib/aarch64-linux-gnu/libtk8.6.so',
  '/usr/lib/libtk8.6.so',
  '/usr/local/lib/libtk8.6.so',
];

/**
 * Resolve a scratch-editor runtime from filesystem metadata only (no import
 * probes, no launches): system python + PyQt6 markers first, then a PyQt6
 * inside the backend venv, then backend python + a native libtk. Pure given
 * (exists, backendPython) for tests.
 */
export function resolveScratchRuntime(
  exists: (p: string) => boolean = existsSync,
  backendPython: string = getBackendPythonBin(),
): ScratchRuntime | null {
  const has = (p: string) => { try { return exists(p); } catch { return false; } };
  if (has('/usr/bin/python3') && PYQT6_MARKERS.some((m) => has(m))) {
    return { python: '/usr/bin/python3', toolkit: 'pyqt6' };
  }
  const venvLib = path.join(path.dirname(path.dirname(backendPython)), 'lib');
  const venvPyqt = ['python3.14', 'python3.13', 'python3.12', 'python3.11']
    .map((v) => path.join(venvLib, v, 'site-packages', 'PyQt6'));
  if (has(backendPython) && venvPyqt.some((m) => has(m))) {
    return { python: backendPython, toolkit: 'pyqt6' };
  }
  if (has(backendPython) && LIBTK_MARKERS.some((m) => has(m))) {
    return { python: backendPython, toolkit: 'tkinter' };
  }
  return null;
}

export function isScratchEditorAvailable(
  exists: (p: string) => boolean = existsSync,
  backendPython: string = getBackendPythonBin(),
): boolean {
  try {
    return resolveScratchRuntime(exists, backendPython) !== null && exists(scratchEditorScriptPath());
  } catch {
    return false;
  }
}

/* ------------------------- subprocess environment ------------------------- */

const SUBPROCESS_ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'DISPLAY', 'WAYLAND_DISPLAY', 'QT_QPA_PLATFORM',
  'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP',
  'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'NIRI_SOCKET',
  'TMPDIR', 'TEMP', 'TMP',
  // Windows session basics for GUI launches / identity resolution.
  'SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
] as const;

/**
 * Minimal environment for spawned children: only session/GUI basics are
 * copied from the server env. API keys and any MARK_CUA attestation secret
 * in the server env are NOT inherited; callers add exactly what a spawn
 * needs via `extra` (the adapter spawn adds its own attestation secret).
 */
export function buildSubprocessEnv(extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SUBPROCESS_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) out[key] = value;
  }
  if (extra) Object.assign(out, extra);
  return out;
}

/* --------------------- managed-process registry --------------------- */

interface ManagedProcessIdentity {
  executable: string | null;
  profileDir: string | null;
  ownerRunId: string | null;
}

const managedProcesses = new Map<number, ManagedProcessIdentity>();

export function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function normalizeRunId(v: unknown): string | null | undefined {
  // undefined = invalid when a runId was supplied; null = unscoped/legacy.
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 128) return undefined;
  return v;
}

interface OsProcessIdentity {
  executable: string | null;
  cmdline: string | null;
  cmdlineSupported: boolean;
}

/** OS-reported identity for a pid. Fails soft to nulls; callers fail closed. */
function resolveOsProcessIdentity(pid: number): OsProcessIdentity {
  try {
    if (process.platform === 'linux') {
      let executable: string | null = null;
      try {
        executable = readlinkSync('/proc/' + pid + '/exe').replace(/ \(deleted\)$/, '') || null;
      } catch { /* process gone or unreadable */ }
      let cmdline: string | null = null;
      try {
        cmdline = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean).join(' ');
      } catch { /* process gone or unreadable */ }
      return { executable, cmdline, cmdlineSupported: true };
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
        encoding: 'utf8', timeout: 3000, maxBuffer: 64 * 1024,
      }).trim();
      if (!out) return { executable: null, cmdline: null, cmdlineSupported: true };
      return { executable: out.split(/\s+/)[0] || null, cmdline: out, cmdlineSupported: true };
    }
    if (process.platform === 'win32') {
      // pid is a validated positive integer, so interpolation is safe.
      const out = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '(Get-Process -Id ' + pid + ' -ErrorAction Stop).Path',
      ], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 }).trim();
      return { executable: out || null, cmdline: null, cmdlineSupported: false };
    }
  } catch { /* fall through to nulls */ }
  return { executable: null, cmdline: null, cmdlineSupported: process.platform !== 'win32' };
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
  }
}

function exeEqual(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Register a pid that Mark's parent itself spawned (dedicated controlled app,
 * separate process/profile), optionally owned by a runId. Snapshots the
 * OS-resolved executable now so a later pid reuse by an unrelated process
 * cannot pass verification. Never register pids supplied by an agent, a
 * payload, or user flags.
 */
export function registerManagedCuaProcess(
  pid: number,
  identity?: { executable?: string; profileDir?: string },
  ownerRunId?: string | null,
): boolean {
  if (!isPositiveInt(pid)) return false;
  const owner = normalizeRunId(ownerRunId);
  if (owner === undefined) return false;
  const executable = identity?.executable?.trim()
    ? identity.executable.trim()
    : resolveOsProcessIdentity(pid).executable;
  managedProcesses.set(pid, {
    executable: executable || null,
    profileDir: identity?.profileDir?.trim() ? identity.profileDir.trim() : null,
    ownerRunId: owner,
  });
  return true;
}

/**
 * Track a child process Mark just spawned: registers its exact pid (under
 * ownerRunId when given) and unregisters it when the child exits. Returns
 * the pid, or null if the child has no usable pid.
 */
export function trackManagedCuaChild(
  child: { pid?: number; once?: (event: string, listener: () => void) => unknown },
  identity?: { executable?: string; profileDir?: string },
  ownerRunId?: string | null,
): number | null {
  const pid = child?.pid;
  if (!isPositiveInt(pid)) return null;
  if (!registerManagedCuaProcess(pid, identity, ownerRunId)) return null;
  const entry = managedProcesses.get(pid);
  const drop = () => {
    // A stale exit/close from this child must not unregister a newer
    // registration that reused the pid in the meantime.
    if (entry && managedProcesses.get(pid) === entry) managedProcesses.delete(pid);
  };
  try {
    child.once?.('exit', drop);
    child.once?.('close', drop);
  } catch { /* tracking listener is best-effort; liveness is rechecked anyway */ }
  return pid;
}

export function unregisterManagedCuaProcess(pid: number): void {
  managedProcesses.delete(pid);
}

export function isRegisteredManagedCuaProcess(pid: number): boolean {
  return isPositiveInt(pid) && managedProcesses.has(pid);
}

/**
 * Verify (pid) is still the registered Mark-managed process for the calling
 * run: registered, owned by `runId` (an owned registration requires an exact
 * matching runId; a legacy unscoped registration requires no runId), still
 * alive, same OS executable as at registration (both must be positively
 * known and equal), and — when a
 * profileDir was registered and the platform reports command lines — launched
 * with that profile. Title/app strings are never consulted.
 */
export function verifyManagedProcess(pid: number, runId?: string): boolean {
  const entry = managedProcesses.get(pid);
  if (!entry) return false;
  if (entry.ownerRunId !== null) {
    if (runId === undefined || entry.ownerRunId !== runId) return false;
  } else if (runId !== undefined) {
    return false;
  }
  if (!processAlive(pid)) {
    managedProcesses.delete(pid);
    return false;
  }
  const current = resolveOsProcessIdentity(pid);
  // Positive ID only: both the registration snapshot and the current
  // OS-reported executable must be known and equal. An unknown snapshot
  // (identity resolution failed at registration) must not degrade to a
  // liveness-only check — after pid reuse that would attest whichever
  // unrelated process now owns the pid. Refuse rather than guess.
  if (!entry.executable || !current.executable || !exeEqual(current.executable, entry.executable)) return false;
  if (entry.profileDir && current.cmdlineSupported) {
    if (!current.cmdline || !current.cmdline.includes(entry.profileDir)) return false;
  }
  return true;
}

/* --------------------------- editor sessions --------------------------- */

interface ExternalEditorSession {
  kind: 'external';
  pid: number;
  editorId: string;
  executable: string;
}

interface ScratchPending {
  finish: (result: ScratchSendResult) => void;
}

interface ScratchEditorSession {
  kind: 'scratch';
  pid: number;
  editorId: string;
  executable: string;
  managedEntry?: ManagedProcessIdentity;
  child: ChildProcess;
  nextId: number;
  pending: Map<number, ScratchPending>;
  buffer: string;
  dead: boolean;
}

type EditorSession = ExternalEditorSession | ScratchEditorSession;

const editorSessions = new Map<string, EditorSession>();

function sessionKey(runId?: string): string {
  return runId === undefined ? '\0unscoped' : 'run:' + runId;
}

function runningSession(key: string): EditorSession | null {
  const session = editorSessions.get(key);
  if (!session) return null;
  const entry = managedProcesses.get(session.pid);
  const runId = key === '\0unscoped' ? undefined : key.slice('run:'.length);
  // Full positive-ID verification, not liveness alone: a dead editor whose
  // pid was reused by an unrelated process must read as "no session" here
  // (callers then refuse/spawn fresh) instead of still claiming the stale
  // pid as this run's live editor.
  if (!entry || !verifyManagedProcess(session.pid, runId)) {
    editorSessions.delete(key);
    if (entry && managedProcesses.get(session.pid) === entry) managedProcesses.delete(session.pid);
    return null;
  }
  return session;
}

export interface ManagedEditorStatus {
  available: boolean;
  editorId: string | null;
  kind: 'external' | 'scratch' | null;
  scratchAvailable: boolean;
  platform: string;
  running: boolean;
  pid?: number;
  session: 'wayland' | 'other';
  input: {
    keyboard: boolean | null;
    click: boolean | null;
    reason: string;
  };
}

/**
 * Availability/status for capabilities reporting, scoped to one run: another
 * run's editor pid/running state is never exposed. Keyboard is claimed only
 * via the scratch editor's private channel (works on any session, Niri
 * included); click is claimed only for an external editor off Wayland
 * (null = not claimed by this driver; see the adapter's capabilities).
 */
export function getManagedEditorStatus(runId?: string): ManagedEditorStatus {
  const candidate = resolveManagedEditorCandidate();
  const scratchAvailable = isScratchEditorAvailable();
  const session = runningSession(sessionKey(runId));
  const wayland = isWaylandSession();
  return {
    available: candidate !== null || scratchAvailable,
    editorId: candidate?.id ?? (scratchAvailable ? SCRATCH_EDITOR_ID : null),
    kind: candidate !== null ? 'external' : scratchAvailable ? 'scratch' : null,
    scratchAvailable,
    platform: process.platform,
    running: session !== null,
    ...(session ? { pid: session.pid } : {}),
    session: wayland ? 'wayland' : 'other',
    input: scratchAvailable
      ? {
          keyboard: true,
          click: candidate !== null && !wayland ? null : false,
          reason: 'scratch_editor_channel',
        }
      : candidate === null
        ? { keyboard: false, click: false, reason: 'no_managed_editor' }
        : wayland
          ? { keyboard: false, click: false, reason: 'wayland_unverified_input' }
          : { keyboard: null, click: null, reason: 'not_verified_by_driver' },
  };
}

export type OpenManagedEditorResult =
  | { status: 'opened' | 'already_open'; kind: 'external' | 'scratch'; pid: number; editorId: string; executable: string }
  | { status: 'unavailable' | 'spawn_failed' | 'aborted' };

export type ScratchEditorCommand =
  | { type: 'insert'; text: string }
  | { type: 'key'; key: string };

export type ScratchSendResult =
  | { ok: true; text?: string; cursor?: number }
  | { ok: false; code: string; error: string };

const SCRATCH_UNVERIFIED_ERROR =
  'Scratch editor is not the live managed editor for this run';

function failAllScratchPending(session: ScratchEditorSession, result: ScratchSendResult): void {
  const pending = [...session.pending.values()];
  session.pending.clear();
  for (const entry of pending) entry.finish(result);
}

function cleanupScratchSession(session: ScratchEditorSession, key: string): void {
  if (editorSessions.get(key) === session) editorSessions.delete(key);
  if (!session.managedEntry || managedProcesses.get(session.pid) === session.managedEntry) {
    managedProcesses.delete(session.pid);
  }
  if (!session.dead) {
    session.dead = true;
    failAllScratchPending(session, {
      ok: false, code: 'scratch_editor_exited', error: 'Scratch editor exited',
    });
  }
}

function attachScratchIo(session: ScratchEditorSession, key: string): void {
  const child = session.child;
  child.stdout?.on('data', (chunk: Buffer) => {
    const text = session.buffer + chunk.toString('utf8');
    if (text.length > 65536) {
      session.buffer = '';
      failAllScratchPending(session, {
        ok: false, code: 'scratch_editor_error', error: 'Scratch editor protocol error',
      });
      return;
    }
    const lines = text.split('\n');
    session.buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = parsed.id;
      if (typeof id !== 'number') continue;
      const entry = session.pending.get(id);
      if (!entry) continue;
      session.pending.delete(id);
      entry.finish(parsed.ok === true
        ? {
            ok: true,
            ...(typeof parsed.text === 'string' ? { text: parsed.text } : {}),
            ...(typeof parsed.cursor === 'number' ? { cursor: parsed.cursor } : {}),
          }
        : { ok: false, code: 'scratch_editor_error', error: 'Scratch editor rejected the command' });
    }
  });
  const gone = () => { cleanupScratchSession(session, key); };
  try {
    child.once('exit', gone);
    child.once('close', gone);
    child.on('error', gone);
  } catch { /* lifetime checks also run on every use */ }
  try { child.stdin?.on('error', gone); } catch { /* best-effort */ }
}

function sendScratchCommand(
  session: ScratchEditorSession,
  base: ScratchEditorCommand | { type: 'close' } | { type: 'snapshot' },
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<ScratchSendResult> {
  return new Promise<ScratchSendResult>((resolve) => {
    if (session.dead) {
      resolve({ ok: false, code: 'target_unverified', error: SCRATCH_UNVERIFIED_ERROR });
      return;
    }
    if (signal?.aborted) {
      resolve({ ok: false, code: 'aborted', error: 'CUA operation aborted' });
      return;
    }
    if (!session.child.stdin) {
      resolve({ ok: false, code: 'scratch_editor_error', error: 'Scratch editor channel unavailable' });
      return;
    }
    const id = session.nextId;
    session.nextId += 1;
    let settled = false;
    const finish = (result: ScratchSendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      session.pending.delete(id);
      finish({ ok: false, code: 'aborted', error: 'CUA operation aborted' });
    };
    const timer = setTimeout(() => {
      session.pending.delete(id);
      finish({ ok: false, code: 'scratch_editor_timeout', error: 'Scratch editor did not acknowledge in time' });
    }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    session.pending.set(id, { finish });
    try {
      session.child.stdin.write(JSON.stringify({ id, ...base }) + '\n');
    } catch {
      session.pending.delete(id);
      finish({ ok: false, code: 'scratch_editor_error', error: 'Scratch editor channel unavailable' });
    }
  });
}

/**
 * Send one text/editing-key command to the caller's live scratch editor over
 * its private stdin channel. The session is bound to the exact owned child
 * process and run scope; anything else fails closed as target_unverified.
 */
export async function runScratchEditorCommand(
  runId: string | undefined,
  cmd: ScratchEditorCommand,
  signal?: AbortSignal,
): Promise<ScratchSendResult> {
  const session = runningSession(sessionKey(runId));
  if (!session || session.kind !== 'scratch') {
    return { ok: false, code: 'target_unverified', error: SCRATCH_UNVERIFIED_ERROR };
  }
  return sendScratchCommand(session, cmd, signal);
}

/**
 * Internal snapshot of the caller's scratch editor widget text/cursor.
 * QA/cleanup verification only — deliberately NOT a runCuaDriver action.
 */
export async function runScratchEditorSnapshot(
  runId: string | undefined,
  signal?: AbortSignal,
): Promise<ScratchSendResult> {
  const session = runningSession(sessionKey(runId));
  if (!session || session.kind !== 'scratch') {
    return { ok: false, code: 'target_unverified', error: SCRATCH_UNVERIFIED_ERROR };
  }
  return sendScratchCommand(session, { type: 'snapshot' }, signal);
}

/** Kind of the caller's live managed editor session, or null when none. */
export function getManagedEditorKind(runId?: string): 'external' | 'scratch' | null {
  const session = runningSession(sessionKey(runId));
  return session ? session.kind : null;
}

/**
 * Close the caller's scratch editor via its own close command (ack awaited,
 * stdin ended, session/registry cleaned up). External editors are never
 * closed by Mark. Returns false when no scratch session exists for the run.
 */
export async function closeScratchEditor(runId?: string): Promise<boolean> {
  const key = sessionKey(runId);
  const session = runningSession(key);
  if (!session || session.kind !== 'scratch') return false;
  try {
    await sendScratchCommand(session, { type: 'close' }, undefined, 2000);
  } catch { /* stdin end below still asks the editor to quit */ }
  try { session.child.stdin?.end(); } catch { /* already gone */ }
  cleanupScratchSession(session, key);
  return true;
}

function spawnScratchEditorSession(key: string, runId?: string): OpenManagedEditorResult {
  const runtime = resolveScratchRuntime();
  if (!runtime) return { status: 'unavailable' };
  const script = scratchEditorScriptPath();
  let child: ChildProcess;
  try {
    child = spawn(runtime.python, [script], {
      shell: false,
      detached: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: false,
      env: buildSubprocessEnv(),
    });
  } catch {
    return { status: 'spawn_failed' };
  }
  const pid = child.pid;
  if (!isPositiveInt(pid)) return { status: 'spawn_failed' };
  const snapshotExe = resolveOsProcessIdentity(pid).executable ?? runtime.python;
  if (trackManagedCuaChild(child, { executable: snapshotExe }, runId) === null) {
    return { status: 'spawn_failed' };
  }
  const session: ScratchEditorSession = {
    kind: 'scratch',
    pid,
    editorId: SCRATCH_EDITOR_ID,
    executable: script,
    managedEntry: managedProcesses.get(pid),
    child,
    nextId: 1,
    pending: new Map(),
    buffer: '',
    dead: false,
  };
  editorSessions.set(key, session);
  attachScratchIo(session, key);
  return { status: 'opened', kind: 'scratch', pid, editorId: SCRATCH_EDITOR_ID, executable: script };
}

/**
 * Launch a NEW isolated blank editor for the caller's run (or return the
 * run's already-open one). External allowlisted editors are preferred; the
 * bundled Mark scratch editor is the fallback when none exists (or before
 * claiming any typing support where OS input cannot be attested). No shell,
 * no user command/filename, fixed allowlisted executable + flags (fixed
 * bundled script for the scratch editor), allowlisted env. External
 * editors are detached and never killed/closed by Mark; the scratch editor
 * is owned over its stdin channel and closes only via closeScratchEditor.
 * A second call for a DIFFERENT run launches that run's own editor instead
 * of attaching to the first run's.
 */
export function openManagedEditor(opts?: { runId?: string; signal?: AbortSignal }): OpenManagedEditorResult {
  if (opts?.signal?.aborted) return { status: 'aborted' };
  const key = sessionKey(opts?.runId);
  const existing = runningSession(key);
  if (existing) {
    return {
      status: 'already_open', kind: existing.kind, pid: existing.pid,
      editorId: existing.editorId, executable: existing.executable,
    };
  }
  const candidate = resolveManagedEditorCandidate();
  if (!candidate) return spawnScratchEditorSession(key, opts?.runId);
  if (isWaylandSession() && isScratchEditorAvailable()) {
    // OS-level keyboard/click delivery to a specific window cannot be
    // attested on Wayland (Niri captures break attestation): prefer the
    // scratch editor's private stdin channel — the calibrated fallback
    // that positively targets only our exact owned child — over an
    // external window whose input we cannot verify. Falls through to
    // the external candidate only if the scratch spawn itself fails.
    const scratch = spawnScratchEditorSession(key, opts?.runId);
    if (scratch.status === 'opened' || scratch.status === 'already_open') return scratch;
  }

  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(candidate.executable, [...candidate.args], {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: buildSubprocessEnv(),
    });
  } catch {
    return { status: 'spawn_failed' };
  }
  const pid = child.pid;
  if (!isPositiveInt(pid)) return { status: 'spawn_failed' };

  const snapshotExe = resolveOsProcessIdentity(pid).executable ?? candidate.executable;
  const tracked = trackManagedCuaChild(child, { executable: snapshotExe }, opts?.runId);
  if (tracked === null) return { status: 'spawn_failed' };

  const session: ExternalEditorSession = {
    kind: 'external', pid, editorId: candidate.id, executable: candidate.executable,
  };
  editorSessions.set(key, session);
  const registeredEntry = managedProcesses.get(pid);
  const cleanup = () => {
    if (editorSessions.get(key) === session) editorSessions.delete(key);
    if (!registeredEntry || managedProcesses.get(pid) === registeredEntry) {
      managedProcesses.delete(pid);
    }
  };
  try {
    child.once('exit', cleanup);
    child.once('close', cleanup);
    child.on('error', cleanup);
  } catch { /* lifetime checks also run on every use */ }
  try { child.unref(); } catch { /* detached stdio already; unref is best-effort */ }

  return { status: 'opened', kind: 'external', pid, editorId: candidate.id, executable: candidate.executable };
}
