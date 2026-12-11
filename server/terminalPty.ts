import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { scrubSensitiveText } from './dlp.ts';
import { getPreferences, logComputerUseAction } from './db.ts';
import { MICROVM_CONTAINER_NAME } from './microvm.ts';
import { sseBroker } from './sse.ts';

export type TerminalSandboxMode = 'host' | 'bwrap' | 'microvm';

export interface TerminalCommandSafety {
  verdict: 'allow' | 'ask' | 'deny';
  reason?: string;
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

const PYTHON_BIN =
  process.env.LARK_PYTHON_BIN || '/home/anvaya/.hermes/hermes-agent/venv/bin/python';
const PTY_BRIDGE_SCRIPT = path.resolve(process.cwd(), 'lark-backend/pty_bridge.py');
const MAX_RING_CHARS = 128 * 1024;
const sessions = new Map<string, InternalSession>();

const DENY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|\s])rm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/, reason: 'Recursive deletion of root or home directory is blocked' },
  { re: /(?:^|[;&|\s])rm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/(?:\s|$|\*)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$))/, reason: 'Recursive deletion of root or home directory is blocked' },
  { re: /(?:^|[;&|\s])mkfs(?:\.[a-z0-9]+)?\b/, reason: 'Filesystem formatting (mkfs) is blocked' },
  { re: /(?:^|[;&|\s])dd\s+.*\bof=\/dev\/(?:sd|nvme|vd|hd|loop|mmcblk)/, reason: 'Raw block-device write (dd of=/dev/...) is blocked' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'Shell fork bomb pattern is blocked' },
  { re: /(?:^|[;&|\s])chmod\s+-R\s+777\s+\/(?:\s|$)/, reason: 'Recursive chmod 777 on root is blocked' },
];

const ASK_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /(?:^|[;&|\s])sudo\s+/, reason: 'Elevated sudo command requires explicit approval' },
  { re: /\bgit\s+push\s+(?:.*--force\b|.*-f\b)/, reason: 'Force-pushing git history requires explicit approval' },
  { re: /\bgit\s+reset\s+--hard\b/, reason: 'Hard git reset can discard uncommitted work' },
  { re: /\bdocker\s+system\s+prune\s+-a\b/, reason: 'Global Docker prune deletes all unused images/containers' },
];

export function assessTerminalCommand(command: string): TerminalCommandSafety {
  const clean = String(command || '').trim();
  for (const rule of DENY_PATTERNS) {
    if (rule.re.test(clean)) return { verdict: 'deny', reason: rule.reason };
  }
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
  };
}

function resolveDefaultCwd(requested?: string): string {
  const candidate = requested?.trim() ? path.resolve(requested.trim()) : '/home/anvaya/Desktop';
  if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
    return candidate;
  }
  return os.homedir();
}

export function createTerminalSession(opts?: {
  id?: string;
  title?: string;
  cwd?: string;
  sandbox?: TerminalSandboxMode;
  cols?: number;
  rows?: number;
}): TerminalSessionInfo {
  const existing = opts?.id ? sessions.get(opts.id) : undefined;
  if (existing && existing.running) {
    return toPublicInfo(existing);
  }

  const prefs = getPreferences();
  const requestedSandbox: TerminalSandboxMode =
    opts?.sandbox || (prefs.hostControlAllowed ? 'host' : 'bwrap');
  const sandbox: TerminalSandboxMode =
    requestedSandbox === 'host' && !prefs.hostControlAllowed && !fs.existsSync('/usr/bin/bwrap')
      ? 'host'
      : requestedSandbox;

  const cwd = resolveDefaultCwd(opts?.cwd);
  const id = opts?.id || `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const python = fs.existsSync(PYTHON_BIN) ? PYTHON_BIN : 'python3';

  const child = spawn(
    python,
    [
      PTY_BRIDGE_SCRIPT,
      '--cwd',
      cwd,
      '--sandbox',
      sandbox,
      '--container',
      MICROVM_CONTAINER_NAME,
      '--cols',
      String(opts?.cols || 110),
      '--rows',
      String(opts?.rows || 30),
    ],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TERM: 'xterm-256color' },
    },
  );

  const sess: InternalSession = {
    id,
    title: opts?.title?.trim() || `${sandbox === 'bwrap' ? 'Sandbox' : sandbox === 'microvm' ? 'Micro-VM' : 'Host'} Shell`,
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
          sess.running = false;
          sess.exitCode = typeof ev.code === 'number' ? ev.code : 0;
          sseBroker.emit('terminal', 'terminal_exit', {
            sessionId: sess.id,
            exitCode: sess.exitCode,
          });
        }
      } catch {
        pushChunk(line + '\n');
      }
    }
  });

  child.stderr.on('data', (buf: Buffer) => {
    pushChunk(buf.toString('utf8'));
  });

  child.on('close', (code) => {
    if (sess.running) {
      sess.running = false;
      sess.exitCode = code ?? 0;
      sseBroker.emit('terminal', 'terminal_exit', {
        sessionId: sess.id,
        exitCode: sess.exitCode,
      });
    }
  });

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

export function writeTerminalInput(sessionId: string, data: string): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  s.lastActivityAt = Date.now();
  s.child.stdin.write(JSON.stringify({ type: 'input', data }) + '\n');
  return true;
}

export function resizeTerminalSession(sessionId: string, cols: number, rows: number): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  s.child.stdin.write(JSON.stringify({ type: 'resize', cols, rows }) + '\n');
  return true;
}

export function signalTerminalSession(sessionId: string, sig: 'SIGINT' | 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): boolean {
  const s = sessions.get(sessionId);
  if (!s || !s.running) return false;
  s.child.stdin.write(JSON.stringify({ type: 'signal', sig }) + '\n');
  return true;
}

export function closeTerminalSession(sessionId: string): boolean {
  const s = sessions.get(sessionId);
  if (!s) return false;
  if (s.running) {
    try {
      s.child.stdin.write(JSON.stringify({ type: 'signal', sig: 'SIGTERM' }) + '\n');
    } catch {
      // Ignore
    }
    setTimeout(() => {
      if (s.running) {
        try {
          s.child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
    }, 300);
  }
  s.running = false;
  sessions.delete(sessionId);
  sseBroker.emit('terminal', 'terminal_closed', { sessionId });
  return true;
}

export function closeAllTerminalSessions(): void {
  for (const id of Array.from(sessions.keys())) {
    signalTerminalSession(id, 'SIGTERM');
  }
}

export async function execInTerminalSession(params: {
  sessionId?: string;
  cwd?: string;
  sandbox?: TerminalSandboxMode;
  command: string;
  timeoutMs?: number;
  approveElevated?: boolean;
}): Promise<{
  ok: boolean;
  blocked?: boolean;
  needsApproval?: boolean;
  sessionId: string;
  sandbox: TerminalSandboxMode;
  exitCode: number | null;
  output: string;
  error?: string;
}> {
  const cmd = String(params.command || '').trim();
  const safety = assessTerminalCommand(cmd);
  if (safety.verdict === 'deny') {
    return {
      ok: false,
      blocked: true,
      sessionId: params.sessionId || 'blocked',
      sandbox: params.sandbox || 'bwrap',
      exitCode: 126,
      output: '',
      error: safety.reason,
    };
  }
  if (safety.verdict === 'ask' && !params.approveElevated) {
    return {
      ok: false,
      needsApproval: true,
      sessionId: params.sessionId || 'pending',
      sandbox: params.sandbox || 'bwrap',
      exitCode: 126,
      output: '',
      error: safety.reason,
    };
  }

  let sess = params.sessionId ? sessions.get(params.sessionId) : undefined;
  if (!sess || !sess.running) {
    const created = createTerminalSession({
      id: params.sessionId,
      cwd: params.cwd,
      sandbox: params.sandbox,
    });
    sess = sessions.get(created.id)!;
    // Allow brief shell startup settle
    await new Promise((r) => setTimeout(r, 180));
  }

  const marker = `__LARK_DONE_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}__`;
  const timeoutMs = Math.max(500, Math.min(120000, params.timeoutMs ?? 20000));

  return new Promise((resolve) => {
    let captured = '';
    let settled = false;
    const finish = (exitCode: number | null, err?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sess!.listeners.delete(onChunk);
      const cleaned = stripAnsiForDetect(captured)
        .replace(new RegExp(`printf '\\\\n${marker}:%d\\\\n' \\$\\?`, 'g'), '')
        .replace(new RegExp(`${marker}:\\d+`, 'g'), '')
        .trim();
      logComputerUseAction({
        mode: sess!.sandbox === 'host' ? 'host' : 'microvm',
        action: `terminal:${cmd.slice(0, 64)}`,
        allowed: true,
        ok: exitCode === 0 && !err,
        resultSummary: err || `exit ${exitCode} in ${sess!.sandbox} (${cleaned.length} chars)`,
      });
      resolve({
        ok: exitCode === 0 && !err,
        sessionId: sess!.id,
        sandbox: sess!.sandbox,
        exitCode,
        output: scrubSensitiveText(cleaned),
        ...(err ? { error: err } : {}),
      });
    };

    const onChunk = (chunk: string) => {
      captured += chunk;
      const plain = stripAnsiForDetect(captured);
      const m = plain.match(new RegExp(`${marker}:(\\d+)`));
      if (m) {
        finish(Number(m[1]));
      }
    };

    const timer = setTimeout(() => {
      finish(null, `Terminal command timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    sess!.listeners.add(onChunk);
    const wrapped = `${cmd}\nprintf '\\n${marker}:%d\\n' $?\n`;
    writeTerminalInput(sess!.id, wrapped);
  });
}
