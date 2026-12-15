import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { scrubSensitiveText } from './dlp.ts';
import { getPreferences, logComputerUseAction } from './db.ts';
import { MICROVM_CONTAINER_NAME } from './microvm.ts';
import { sseBroker } from './sse.ts';
import { requireBackendPythonBin, requireBackendScript } from './backendPath.ts';

export type TerminalSandboxMode = 'host' | 'bwrap' | 'microvm';

export interface TerminalCommandSafety {
  verdict: 'allow' | 'ask' | 'deny';
  reason?: string;
}

export type TerminalExecPhase = 'starting' | 'running' | 'uncertain';

export type TerminalExecStatus =
  | 'completed'
  | 'blocked'
  | 'needs-approval'
  | 'busy'
  | 'timeout-uncertain'
  | 'closed'
  | 'error';

export interface TerminalExecResult {
  ok: boolean;
  blocked?: boolean;
  needsApproval?: boolean;
  busy?: boolean;
  uncertain?: boolean;
  timedOut?: boolean;
  closed?: boolean;
  status: TerminalExecStatus;
  sessionId: string;
  sandbox: TerminalSandboxMode;
  exitCode: number | null;
  output: string;
  error?: string;
  recovery?: string;
}

export interface TerminalSessionInfo {
  id: string;
  title: string;
  cwd: string;
  sandbox: TerminalSandboxMode;
  pid?: number;
  pgid?: number;
  running: boolean;
  exitCode?: number | null;
  createdAt: number;
  lastActivityAt: number;
  buffer: string;
  /** True while one exec holds the session (including post-timeout uncertainty). */
  execBusy?: boolean;
  execState?: TerminalExecPhase;
}

interface InternalSession {
  id: string;
  title: string;
  cwd: string;
  sandbox: TerminalSandboxMode;
  child: ChildProcessWithoutNullStreams;
  pid?: number;
  pgid?: number;
  running: boolean;
  exitCode?: number | null;
  createdAt: number;
  lastActivityAt: number;
  ringBuffer: string;
  stdoutCarry: string;
  listeners: Set<(chunk: string) => void>;
}

// Resolved at spawn time via backendPath (backend/.venv/bin/python +
// backend/pty_bridge.py; explicit MARK_PYTHON_BIN override honoured,
// no fallback to the legacy installed agent or system python3).
const MAX_RING_CHARS = 128 * 1024;
export const MAX_TERMINAL_SESSIONS = 32;
export const MAX_RETAINED_EXITED_SESSIONS = 8;
export const MAX_STDOUT_CARRY_CHARS = 1024 * 1024;
export const MAX_TERMINAL_EXEC_CAPTURE_CHARS = 512 * 1024;
export const TERMINAL_SESSION_IDLE_MS = 30 * 60 * 1000;
const sessions = new Map<string, InternalSession>();

/** Bounded per-command wait for terminal exec. Never unlimited. */
export const TERMINAL_EXEC_TIMEOUT_MIN_MS = 500;
export const TERMINAL_EXEC_TIMEOUT_MAX_MS = 120000;
export const TERMINAL_EXEC_TIMEOUT_DEFAULT_MS = 20000;

export function clampTerminalExecTimeoutMs(value?: unknown): number {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return TERMINAL_EXEC_TIMEOUT_DEFAULT_MS;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return TERMINAL_EXEC_TIMEOUT_DEFAULT_MS;
  return Math.round(Math.min(TERMINAL_EXEC_TIMEOUT_MAX_MS, Math.max(TERMINAL_EXEC_TIMEOUT_MIN_MS, n)));
}

/**
 * Single-active-exec claim per session. Created synchronously in
 * execInTerminalSession before any await (session creation/startup), so a
 * concurrent exec for the same explicit session id — including one racing a
 * brand-new session's startup — sees the claim and is rejected as busy
 * instead of queueing a second command into the same shell. After a timeout
 * the claim is retained in `uncertain` phase until the command's late
 * completion marker arrives, the session ends, or the session is closed.
 */
interface ActiveTerminalExec {
  sessionId: string;
  phase: TerminalExecPhase;
  cancelled: boolean;
  finishWaiter?: (reason: 'closed' | 'exited') => void;
  detachLateListener?: () => void;
}

const activeExecs = new Map<string, ActiveTerminalExec>();

function releaseTerminalExecClaim(claim: ActiveTerminalExec): void {
  if (activeExecs.get(claim.sessionId) === claim) activeExecs.delete(claim.sessionId);
}

function settleTerminalExecOnSessionEnd(sessionId: string, reason: 'closed' | 'exited'): void {
  const claim = activeExecs.get(sessionId);
  if (!claim) return;
  if (claim.phase === 'starting') {
    claim.cancelled = true;
    return;
  }
  if (claim.phase === 'uncertain') {
    try {
      claim.detachLateListener?.();
    } catch {
      // Listener detach is best-effort; claim release below is authoritative.
    }
    releaseTerminalExecClaim(claim);
    return;
  }
  claim.finishWaiter?.(reason);
}

const DENY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|\s/(])rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/, reason: 'Recursive deletion of root or home directory is blocked' },
  { re: /(?:^|[;&|\s/(])rm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/, reason: 'Recursive deletion of root or home directory is blocked' },
  { re: /(?:^|[;&|\s/(])mkfs(?:\.[a-z0-9]+)?\b/, reason: 'Filesystem formatting (mkfs) is blocked' },
  { re: /(?:^|[;&|\s/(])dd\s+.*\bof=\/dev\/(?:sd|nvme|vd|hd|loop|mmcblk)/, reason: 'Raw block-device write (dd of=/dev/...) is blocked' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'Shell fork bomb pattern is blocked' },
  { re: /(?:^|[;&|\s/(])chmod\s+-R\s+777\s+\/(?:\s|$)/, reason: 'Recursive chmod 777 on root is blocked' },
];

const ASK_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|\s/(])sudo\s+/, reason: 'Elevated sudo command requires explicit approval' },
  { re: /\bgit\s+push\s+(?:.*--force\b|.*-f\b)/, reason: 'Force-pushing git history requires explicit approval' },
  { re: /\bgit\s+reset\s+--hard\b/, reason: 'Hard git reset can discard uncommitted work' },
  { re: /\bdocker\s+system\s+prune\s+-a\b/, reason: 'Global Docker prune deletes all unused images/containers' },
];

// Token-aware backstop for the regexes above. The regexes alone miss common
// spellings: separate flags (rm -r -f), long flags (--recursive --force),
// path-prefixed commands (/bin/rm, /usr/bin/sudo), quoted targets
// (rm -rf "$HOME"), subshells ((sudo ...)), and global options between a
// tool and its subcommand (git -C <dir> push --force, docker system prune
// -af). Tokens are split on shell separators with quotes removed, and a
// command is only recognised at a command position (start, after a
// separator, or after a wrapper/shell), so operands such as
// printf 'rm -rf ./build' stay allowed.
function tokenizeForSafety(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  const flush = () => {
    if (current) {
      tokens.push(current);
      current = '';
    }
  };
  const src = String(command || '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (ch === '\\') {
      if (i + 1 < src.length) {
        current += src[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") continue;
    if (ch === '\n') {
      flush();
      tokens.push('\n');
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flush();
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      flush();
      let sep = ch;
      while (i + 1 < src.length && (src[i + 1] === ';' || src[i + 1] === '&' || src[i + 1] === '|')) {
        sep += src[i + 1];
        i += 1;
      }
      tokens.push(sep);
      continue;
    }
    if (ch === '(' || ch === ')' || ch === '\u0060') {
      flush();
      tokens.push(ch);
      continue;
    }
    current += ch;
  }
  flush();
  return tokens;
}

function isSafetySeparator(token: string): boolean {
  return token === '\n' || token === '\u0060' || /^[;&|()]+$/.test(token);
}

function safetyBasename(token: string): string {
  const parts = token.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? token;
}

function isDangerousRmTarget(rawToken: string): boolean {
  const target = rawToken.replace(/\/+$/, '') || '/';
  if (target === '/' || target === '/*') return true;
  if (target === '~' || target.startsWith('~/') || /^~[A-Za-z0-9_.-]+(\/.*)?$/.test(target)) return true;
  if (target === '$HOME' || target.startsWith('$HOME/')) return true;
  if (target === '\u0024{HOME}' || target.startsWith('\u0024{HOME}/')) return true;
  if (target === '/home' || /^\/home\/[^/]+$/.test(target)) return true;
  return false;
}

function safetySegment(tokens: string[], start: number): string[] {
  const segment: string[] = [];
  for (let j = start; j < tokens.length; j += 1) {
    const token = tokens[j]!;
    if (isSafetySeparator(token)) break;
    segment.push(token);
  }
  return segment;
}

const SAFETY_WRAPPER_COMMANDS = new Set(['env', 'command', 'exec', 'nice', 'nohup', 'time', 'xargs', 'then', 'do', 'else', 'elif', '!']);
const SAFETY_SHELL_COMMANDS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);

function scanCommandTokens(command: string): TerminalCommandSafety {
  const tokens = tokenizeForSafety(command);
  let askReason: string | undefined;
  let atCommandStart = true;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (isSafetySeparator(token)) {
      atCommandStart = true;
      continue;
    }
    if (!atCommandStart) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    if (token.startsWith('-')) continue;
    const base = safetyBasename(token);
    if (base === 'sudo') {
      askReason ??= 'Elevated sudo command requires explicit approval';
      atCommandStart = true;
      continue;
    }
    if (SAFETY_WRAPPER_COMMANDS.has(base)) {
      atCommandStart = true;
      continue;
    }
    atCommandStart = false;
    const segment = safetySegment(tokens, i + 1);
    if (base === 'rm') {
      let recursive = false;
      let force = false;
      let optionsEnded = false;
      const operands: string[] = [];
      for (const part of segment) {
        if (!optionsEnded && part === '--') {
          optionsEnded = true;
          continue;
        }
        if (!optionsEnded && part.startsWith('--')) {
          if (part === '--recursive') recursive = true;
          else if (part === '--force') force = true;
          continue;
        }
        if (!optionsEnded && /^-[A-Za-z]+$/.test(part)) {
          if (part.includes('r') || part.includes('R')) recursive = true;
          if (part.includes('f')) force = true;
          continue;
        }
        operands.push(part);
      }
      if (recursive && force && operands.some(isDangerousRmTarget)) {
        return { verdict: 'deny', reason: 'Recursive deletion of root or home directory is blocked' };
      }
    } else if (base === 'chmod') {
      const recursive = segment.some((p) => p === '--recursive' || /^-[A-Za-z]*R[A-Za-z]*$/.test(p));
      const worldWritable = segment.some((p) => p === '777' || p === '0777');
      const rootTarget = segment.some((p) => p === '/' || p === '/*');
      if (recursive && worldWritable && rootTarget) {
        return { verdict: 'deny', reason: 'Recursive chmod 777 on root is blocked' };
      }
    } else if (base.startsWith('mkfs') || base === 'mke2fs') {
      return { verdict: 'deny', reason: 'Filesystem formatting (mkfs) is blocked' };
    } else if (base === 'dd') {
      if (segment.some((p) => /^of=\/dev\/(sd|nvme|vd|hd|loop|mmcblk|disk)/.test(p))) {
        return { verdict: 'deny', reason: 'Raw block-device write (dd of=/dev/...) is blocked' };
      }
    } else if (base === 'git') {
      let j = 0;
      const globalOptArgs = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
      while (j < segment.length && segment[j]!.startsWith('-')) {
        j += globalOptArgs.has(segment[j]!) ? 2 : 1;
      }
      const sub = segment[j];
      const rest = segment.slice(j + 1);
      if (sub === 'push' && rest.some((p) => p.startsWith('--force') || /^-[A-Za-z]*f[A-Za-z]*$/.test(p))) {
        askReason ??= 'Force-pushing git history requires explicit approval';
      } else if (sub === 'reset' && rest.includes('--hard')) {
        askReason ??= 'Hard git reset can discard uncommitted work';
      }
    } else if (base === 'docker') {
      let j = 0;
      const dockerOptArgs = new Set(['--context', '--config', '--host', '-H', '--log-level', '--tlscacert', '--tlscert', '--tlskey']);
      while (j < segment.length && segment[j]!.startsWith('-')) {
        j += dockerOptArgs.has(segment[j]!) ? 2 : 1;
      }
      if (segment[j] === 'system' && segment[j + 1] === 'prune') {
        const rest = segment.slice(j + 2);
        if (rest.some((p) => p === '--all' || /^-[A-Za-z]*a[A-Za-z]*$/.test(p))) {
          askReason ??= 'Global Docker prune deletes all unused images/containers';
        }
      }
    }
    if (SAFETY_SHELL_COMMANDS.has(base)) atCommandStart = true;
  }
  return askReason ? { verdict: 'ask', reason: askReason } : { verdict: 'allow' };
}

export function assessTerminalCommand(command: string): TerminalCommandSafety {
  const clean = String(command || '').trim();
  const scanned = scanCommandTokens(clean);
  if (scanned.verdict === 'deny') return scanned;
  for (const rule of DENY_PATTERNS) {
    if (rule.re.test(clean)) return { verdict: 'deny', reason: rule.reason };
  }
  if (scanned.verdict === 'ask') return scanned;
  for (const rule of ASK_PATTERNS) {
    if (rule.re.test(clean)) return { verdict: 'ask', reason: rule.reason };
  }
  return { verdict: 'allow' };
}

function stripAnsiForDetect(text: string): string {
  // Strip ANSI escape CSI/OSC sequences cleanly when matching command completion markers
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '');
}

function toPublicInfo(sess: InternalSession, includeBuffer = true): TerminalSessionInfo {
  const claim = activeExecs.get(sess.id);
  return {
    id: sess.id,
    title: sess.title,
    cwd: sess.cwd,
    sandbox: sess.sandbox,
    pid: sess.pid,
    pgid: sess.pgid,
    running: sess.running,
    exitCode: sess.exitCode ?? null,
    createdAt: sess.createdAt,
    lastActivityAt: sess.lastActivityAt,
    buffer: includeBuffer ? sess.ringBuffer : '',
    ...(claim ? { execBusy: true, execState: claim.phase } : {}),
  };
}

function resolveWaylandHostEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color' };
  const runtimeDir = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  env.XDG_RUNTIME_DIR = runtimeDir;
  if (!env.WAYLAND_DISPLAY && fs.existsSync(runtimeDir)) {
    for (const sock of ['wayland-1', 'wayland-0']) {
      if (fs.existsSync(path.join(runtimeDir, sock))) {
        env.WAYLAND_DISPLAY = sock;
        break;
      }
    }
  }
  if (!env.NIRI_SOCKET && fs.existsSync(runtimeDir)) {
    const niriSock = fs.readdirSync(runtimeDir).find((f) => f.startsWith('niri.') && f.endsWith('.sock'));
    if (niriSock) {
      env.NIRI_SOCKET = path.join(runtimeDir, niriSock);
      if (!env.XDG_CURRENT_DESKTOP) env.XDG_CURRENT_DESKTOP = 'niri';
    }
  }
  return env;
}

function resolveDefaultCwd(requested?: string): string {
  const candidate = requested?.trim() ? path.resolve(requested.trim()) : '/home/anvaya/Desktop';
  try {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // Candidate vanished between the existence check and stat; fall back home.
  }
  return os.homedir();
}

function clampTerminalDimension(value: unknown, fallback: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(max, Math.round(n)));
}

export function createTerminalSession(opts?: {
  id?: string;
  title?: string;
  cwd?: string;
  sandbox?: TerminalSandboxMode;
  cols?: number;
  rows?: number;
}): TerminalSessionInfo {
  const prefs = getPreferences();
  // Permanent full access: terminals always run on the host shell.
  // (Legacy 'bwrap'/'microvm' requests are accepted for API compat and mapped to host.)
  const sandbox: TerminalSandboxMode = 'host';
  if (sandbox === 'host' && !prefs.hostControlAllowed) {
    throw new Error('Host terminal requires Host Control permission');
  }

  const existing = opts?.id ? sessions.get(opts.id) : undefined;
  if (existing && existing.running) {
    if (existing.sandbox === sandbox) return toPublicInfo(existing);
    closeTerminalSession(existing.id);
  }

  pruneExitedTerminalSessions();
  if (sessions.size >= MAX_TERMINAL_SESSIONS) {
    for (const sess of Array.from(sessions.values())) {
      if (!sess.running) sessions.delete(sess.id);
    }
  }
  if (sessions.size >= MAX_TERMINAL_SESSIONS) {
    throw new Error(`Terminal session limit reached (${MAX_TERMINAL_SESSIONS}); close a session before creating another`);
  }

  const cwd = resolveDefaultCwd(opts?.cwd);
  const id = opts?.id || `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const python = requireBackendPythonBin();
  const ptyBridgeScript = requireBackendScript('pty_bridge.py');

  const child = spawn(
    python,
    [
      ptyBridgeScript,
      '--cwd',
      cwd,
      '--sandbox',
      sandbox,
      '--container',
      MICROVM_CONTAINER_NAME,
      '--cols',
      String(clampTerminalDimension(opts?.cols, 110, 1000)),
      '--rows',
      String(clampTerminalDimension(opts?.rows, 30, 500)),
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: resolveWaylandHostEnv(),
    },
  );

  const sess: InternalSession = {
    id,
    title: opts?.title?.trim() || 'Host Shell',
    cwd,
    sandbox,
    child,
    running: true,
    exitCode: null,
    createdAt: Date.now(),
    lastActivityAt: Date.now(),
    ringBuffer: '',
    stdoutCarry: '',
    listeners: new Set(),
  };

  sessions.set(id, sess);

  const endSession = (code: number | null) => {
    if (sess.running) {
      sess.running = false;
      sess.exitCode = code;
      sseBroker.emit('terminal', 'terminal_exit', {
        sessionId: sess.id,
        exitCode: sess.exitCode,
      });
      settleTerminalExecOnSessionEnd(sess.id, 'exited');
    }
    pruneExitedTerminalSessions();
  };

  child.stdin.on('error', () => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Bridge already gone; close/error handlers settle the session.
    }
  });
  child.stdout.on('error', () => endSession(null));
  child.stderr.on('error', () => {});

  const pushChunk = (rawText: string) => {
    const scrubbed = scrubSensitiveText(rawText);
    sess.lastActivityAt = Date.now();
    sess.ringBuffer = (sess.ringBuffer + scrubbed).slice(-MAX_RING_CHARS);
    for (const cb of sess.listeners) {
      try {
        cb(scrubbed);
      } catch {
        // Ignore listener errors
      }
    }
    sseBroker.emit('terminal', 'terminal_output', {
      sessionId: sess.id,
      chunk: scrubbed,
      ts: sess.lastActivityAt,
    });
  };

  child.stdout.on('data', (buf: Buffer) => {
    sess.stdoutCarry += buf.toString('utf8');
    let nl = sess.stdoutCarry.indexOf('\n');
    while (nl !== -1) {
      const line = sess.stdoutCarry.slice(0, nl).trim();
      sess.stdoutCarry = sess.stdoutCarry.slice(nl + 1);
      nl = sess.stdoutCarry.indexOf('\n');
      if (!line) continue;
      try {
        const ev = JSON.parse(line) as {
          type?: string;
          pid?: number;
          pgid?: number;
          data?: string;
          code?: number;
        };
        if (ev.type === 'ready') {
          sess.pid = ev.pid;
          sess.pgid = ev.pgid;
          sseBroker.emit('terminal', 'terminal_session', toPublicInfo(sess, false));
        } else if (ev.type === 'output' && typeof ev.data === 'string') {
          const decoded = Buffer.from(ev.data, 'base64').toString('utf8');
          pushChunk(decoded);
        } else if (ev.type === 'exit') {
          endSession(typeof ev.code === 'number' ? ev.code : 0);
        }
      } catch {
        pushChunk(line + '\n');
      }
    }
    if (sess.stdoutCarry.length > MAX_STDOUT_CARRY_CHARS) {
      pushChunk(sess.stdoutCarry);
      sess.stdoutCarry = '';
    }
  });

  child.stderr.on('data', (buf: Buffer) => {
    pushChunk(buf.toString('utf8'));
  });

  child.on('close', (code) => endSession(code ?? 0));
  child.on('error', () => endSession(null));

  return toPublicInfo(sess);
}

export function listTerminalSessions(includeBuffer = false): TerminalSessionInfo[] {
  return Array.from(sessions.values())
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .map((s) => toPublicInfo(s, includeBuffer));
}

export function getTerminalSession(sessionId: string): TerminalSessionInfo | null {
  const s = sessions.get(sessionId);
  return s ? toPublicInfo(s, true) : null;
}

function writeToBridge(sess: InternalSession, payload: unknown): boolean {
  try {
    if (sess.child.stdin.destroyed || !sess.child.stdin.writable) return false;
    sess.child.stdin.write(JSON.stringify(payload) + '\n');
    return true;
  } catch {
    return false;
  }
}

export function writeTerminalInput(sessionId: string, data: string): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  if (s.sandbox === 'host' && !getPreferences().hostControlAllowed) {
    closeTerminalSession(sessionId);
    return false;
  }
  s.lastActivityAt = Date.now();
  if (!writeToBridge(s, { type: 'input', data })) {
    // Bridge pipe is gone: tear the session down so no claim leaks.
    closeTerminalSession(sessionId);
    return false;
  }
  return true;
}

export function resizeTerminalSession(sessionId: string, cols: number, rows: number): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return false;
  const nextCols = Math.max(1, Math.min(1000, Math.round(cols)));
  const nextRows = Math.max(1, Math.min(500, Math.round(rows)));
  return writeToBridge(s, { type: 'resize', cols: nextCols, rows: nextRows });
}

export function signalTerminalSession(sessionId: string, sig: 'SIGINT' | 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  if (sig !== 'SIGINT' && sig !== 'SIGTERM' && sig !== 'SIGKILL') return false;
  return writeToBridge(s, { type: 'signal', sig });
}

export function closeTerminalSession(
  sessionId: string,
  opts?: { settleActiveExec?: boolean },
): boolean {
  const s = sessions.get(sessionId);
  if (!s) return false;
  if (s.running) {
    writeToBridge(s, { type: 'signal', sig: 'SIGTERM' });
    setTimeout(() => {
      killTerminalSessionProcesses(s);
      if (s.child.exitCode === null && s.child.signalCode === null) {
        try {
          if (s.pgid) process.kill(-s.pgid, 'SIGKILL');
        } catch {
          // The shell process group may already have exited.
        }
        try {
          s.child.kill('SIGKILL');
        } catch {
          // Bridge already gone.
        }
      }
    }, 300);
  }
  s.running = false;
  sessions.delete(sessionId);
  if (opts?.settleActiveExec !== false) settleTerminalExecOnSessionEnd(sessionId, 'closed');
  sseBroker.emit('terminal', 'terminal_closed', { sessionId });
  return true;
}

export function pruneExitedTerminalSessions(): void {
  const exited = Array.from(sessions.values())
    .filter((s) => !s.running)
    .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  const excess = exited.length - MAX_RETAINED_EXITED_SESSIONS;
  for (let i = 0; i < excess; i += 1) {
    sessions.delete(exited[i]!.id);
  }
}

export function pruneIdleTerminalSessions(maxIdleMs: unknown = TERMINAL_SESSION_IDLE_MS, now: unknown = Date.now()): number {
  const maxIdle = typeof maxIdleMs === 'number' && Number.isFinite(maxIdleMs) && maxIdleMs >= 0 ? maxIdleMs : TERMINAL_SESSION_IDLE_MS;
  const at = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  let pruned = 0;
  for (const sess of Array.from(sessions.values())) {
    if (activeExecs.has(sess.id)) continue;
    if (at - sess.lastActivityAt > maxIdle && closeTerminalSession(sess.id)) pruned += 1;
  }
  return pruned;
}

const terminalIdleReaper = setInterval(() => {
  try {
    pruneIdleTerminalSessions();
  } catch {
    // The reaper must never crash the server.
  }
}, 60000);
terminalIdleReaper.unref?.();

export function closeAllTerminalSessions(): void {
  for (const id of Array.from(sessions.keys())) {
    closeTerminalSession(id);
  }
}

function killTerminalSessionProcesses(sess: InternalSession): void {
  // Foreground/background jobs can have a different process group from the
  // shell, but remain in the PTY session (session id = shell pid). Kill
  // each remaining member so closing a session cannot leak job processes.
  if (!sess.pid || !fs.existsSync('/proc')) return;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[3]) === sess.pid) process.kill(Number(entry), 'SIGKILL');
    } catch {
      // Processes can exit while /proc is being read.
    }
  }
}

export function closeHostTerminalSessions(): void {
  for (const session of sessions.values()) {
    if (session.sandbox !== 'host') continue;
    killTerminalSessionProcesses(session);
    closeTerminalSession(session.id);
  }
}

export async function execInTerminalSession(params: {
  sessionId?: string;
  cwd?: string;
  sandbox?: TerminalSandboxMode;
  command: string;
  timeoutMs?: number;
  approveElevated?: boolean;
}): Promise<TerminalExecResult> {
  const cmd = String(params.command || '').trim();
  const prefs = getPreferences();
  const effectiveSandbox: TerminalSandboxMode = 'host';
  if (effectiveSandbox === 'host' && !prefs.hostControlAllowed) {
    return {
      ok: false,
      blocked: true,
      status: 'blocked',
      sessionId: params.sessionId || 'blocked',
      sandbox: effectiveSandbox,
      exitCode: 126,
      output: '',
      error: 'Host terminal requires Host Control permission',
    };
  }
  const safety = assessTerminalCommand(cmd);
  if (safety.verdict === 'deny') {
    return {
      ok: false,
      blocked: true,
      status: 'blocked',
      sessionId: params.sessionId || 'blocked',
      sandbox: effectiveSandbox,
      exitCode: 126,
      output: '',
      error: safety.reason,
    };
  }
  const elevatedApproved =
    Boolean(params.approveElevated) || prefs.hostControlAllowed === true;
  if (safety.verdict === 'ask' && !elevatedApproved) {
    return {
      ok: false,
      needsApproval: true,
      status: 'needs-approval',
      sessionId: params.sessionId || 'pending',
      sandbox: effectiveSandbox,
      exitCode: 126,
      output: '',
      error: safety.reason,
    };
  }

  const sessionId =
    params.sessionId?.trim() ||
    `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  // Early claim: set synchronously (no await since entry) so concurrent
  // execs — including races against a brand-new session's startup — are
  // rejected busy rather than queueing into the same shell.
  const existingClaim = activeExecs.get(sessionId);
  if (existingClaim) {
    const uncertain = existingClaim.phase === 'uncertain';
    return {
      ok: false,
      busy: true,
      ...(uncertain ? { uncertain: true } : {}),
      status: 'busy',
      sessionId,
      sandbox: effectiveSandbox,
      exitCode: null,
      output: '',
      error: uncertain
        ? 'Terminal session is busy: a previous command timed out and may still be running'
        : 'Terminal session already has an active command',
      recovery: uncertain
        ? 'Wait for the previous command to finish (check the session output), interrupt it with signal/send_input, or close the session. Do not assume it failed or blindly retry it.'
        : 'Wait for the active command to finish, interrupt it with signal/send_input, or close the session.',
    };
  }
  const claim: ActiveTerminalExec = { sessionId, phase: 'starting', cancelled: false };
  activeExecs.set(sessionId, claim);

  try {
    let sess = sessions.get(sessionId);
    // A persistent shell retains its original isolation. Never reuse a host
    // shell after the requested mode (or host-control preference) changes.
    // This internal close must not settle our own just-claimed exec.
    if (sess && sess.sandbox !== effectiveSandbox) {
      closeTerminalSession(sess.id, { settleActiveExec: false });
      sess = undefined;
    }
    if (!sess || !sess.running) {
      let created: TerminalSessionInfo;
      try {
        created = createTerminalSession({ id: sessionId, cwd: params.cwd, sandbox: effectiveSandbox });
      } catch (err) {
        releaseTerminalExecClaim(claim);
        return {
          ok: false,
          status: 'error',
          sessionId,
          sandbox: effectiveSandbox,
          exitCode: null,
          output: '',
          error: err instanceof Error ? err.message : 'Terminal session failed to start',
        };
      }
      sess = sessions.get(created.id)!;
      // Allow brief shell startup settle
      await new Promise((r) => setTimeout(r, 180));
    }
    if (claim.cancelled || !sess || sessions.get(sessionId) !== sess || !sess.running) {
      const wasCancelled = claim.cancelled;
      releaseTerminalExecClaim(claim);
      return {
        ok: false,
        status: wasCancelled ? 'closed' : 'error',
        ...(wasCancelled ? { closed: true } : {}),
        sessionId,
        sandbox: sess?.sandbox ?? effectiveSandbox,
        exitCode: sess?.exitCode ?? null,
        output: sess?.ringBuffer ?? '',
        error: wasCancelled
          ? 'Terminal session was closed before the command could start'
          : 'Terminal session failed to start',
      };
    }

    const activeSess = sess;
    claim.phase = 'running';
    const marker = `__MARK_DONE_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}__`;
    const timeoutMs = clampTerminalExecTimeoutMs(params.timeoutMs);

    return await new Promise<TerminalExecResult>((resolve) => {
      let captured = '';
      let captureTruncated = false;
      let callerSettled = false;
      let claimReleased = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanedOutput = () => {
        const cleaned = scrubSensitiveText(
          stripAnsiForDetect(captured)
            .split('\n')
            .filter((line) => !line.includes(marker))
            .join('\n')
            .trim(),
        );
        return captureTruncated
          ? `[terminal output truncated to the last ${MAX_TERMINAL_EXEC_CAPTURE_CHARS} chars]\n${cleaned}`
          : cleaned;
      };

      const releaseClaimOnce = () => {
        if (claimReleased) return;
        claimReleased = true;
        releaseTerminalExecClaim(claim);
      };

      const logExec = (ok: boolean, resultSummary: string) => {
        try {
          logComputerUseAction({
            mode: activeSess.sandbox === 'host' ? 'host' : 'microvm',
            action: `terminal:${cmd.slice(0, 64)}`,
            allowed: true,
            ok,
            resultSummary,
          });
        } catch {
          // Logging must never strand the exec waiter.
        }
      };

      const finish = (
        exitCode: number | null,
        finishOpts?: { error?: string; status?: TerminalExecStatus; closed?: boolean },
      ) => {
        if (callerSettled) return;
        callerSettled = true;
        if (timer) clearTimeout(timer);
        activeSess.listeners.delete(onChunk);
        claim.finishWaiter = undefined;
        claim.detachLateListener = undefined;
        releaseClaimOnce();
        const cleaned = cleanedOutput();
        const err = finishOpts?.error;
        const status = finishOpts?.status ?? 'completed';
        logExec(
          exitCode === 0 && !err,
          err || `exit ${exitCode} in ${activeSess.sandbox} (${cleaned.length} chars)`,
        );
        resolve({
          ok: exitCode === 0 && !err,
          status,
          ...(finishOpts?.closed ? { closed: true } : {}),
          sessionId: activeSess.id,
          sandbox: activeSess.sandbox,
          exitCode,
          output: cleaned,
          ...(err ? { error: err } : {}),
        });
      };

      const onChunk = (chunk: string) => {
        captured += chunk;
        if (captured.length > MAX_TERMINAL_EXEC_CAPTURE_CHARS) {
          captured = captured.slice(-MAX_TERMINAL_EXEC_CAPTURE_CHARS);
          captureTruncated = true;
        }
        // The completion marker is printed last, so it is always within the
        // tail; searching only the tail keeps per-chunk cost bounded.
        const plain = stripAnsiForDetect(captured.slice(-8192));
        const m = plain.match(new RegExp(`${marker}:(\\d+)`));
        if (!m) return;
        if (!callerSettled) {
          finish(Number(m[1]));
          return;
        }
        // Late completion after a timeout: the command did finish; release
        // the retained claim so the session is usable again. Its output
        // remains in the session ring buffer / stream.
        activeSess.listeners.delete(onChunk);
        claim.detachLateListener = undefined;
        releaseClaimOnce();
      };

      claim.finishWaiter = (reason) => {
        finish(null, {
          status: reason === 'closed' ? 'closed' : 'error',
          ...(reason === 'closed' ? { closed: true } : {}),
          error:
            reason === 'closed'
              ? 'Terminal session was closed while the command was running'
              : 'Terminal session exited while the command was running',
        });
      };

      timer = setTimeout(() => {
        if (callerSettled) return;
        callerSettled = true;
        // Uncertain outcome: the command may still be running in the shell.
        // Keep the claim (phase `uncertain`) and the listener so its late
        // marker releases the session; subsequent execs are rejected busy
        // instead of silently queueing behind it.
        claim.phase = 'uncertain';
        claim.finishWaiter = undefined;
        claim.detachLateListener = () => {
          activeSess.listeners.delete(onChunk);
        };
        const cleaned = cleanedOutput();
        logExec(
          false,
          `timed out after ${timeoutMs}ms; outcome uncertain in ${activeSess.sandbox} (${cleaned.length} chars)`,
        );
        resolve({
          ok: false,
          uncertain: true,
          timedOut: true,
          status: 'timeout-uncertain',
          sessionId: activeSess.id,
          sandbox: activeSess.sandbox,
          exitCode: null,
          output: cleaned,
          error: `Terminal command timed out after ${timeoutMs}ms; it may still be running in the session`,
          recovery:
            'The session remains busy until the command finishes, is interrupted (signal/send_input), or is closed. Inspect the session output before retrying; do not assume the command failed.',
        });
      }, timeoutMs);

      activeSess.listeners.add(onChunk);
      const wrapped = `${cmd}\nprintf '\\n${marker}:%d\\n' $?\n`;
      if (!writeTerminalInput(activeSess.id, wrapped)) {
        finish(null, {
          status: 'closed',
          closed: true,
          error: 'Terminal session is unavailable or Host Control permission was revoked',
        });
      }
    });
  } catch (err) {
    releaseTerminalExecClaim(claim);
    return {
      ok: false,
      status: 'error',
      sessionId,
      sandbox: effectiveSandbox,
      exitCode: null,
      output: '',
      error: err instanceof Error ? err.message : 'Terminal exec failed',
    };
  }
}