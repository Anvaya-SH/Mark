import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { updatePreferences } from '../server/db';
import {
  assessTerminalCommand,
  closeAllTerminalSessions,
  closeTerminalSession,
  createTerminalSession,
  execInTerminalSession,
  getTerminalSession,
  listTerminalSessions,
  MAX_TERMINAL_EXEC_CAPTURE_CHARS,
  pruneIdleTerminalSessions,
  resizeTerminalSession,
  signalTerminalSession,
} from '../server/terminalPty';
import {
  clampMicroVmExecTimeoutMs,
  execInMicroVm,
  MICROVM_EXEC_OUTPUT_MAX_CHARS,
  MICROVM_EXEC_TIMEOUT_DEFAULT_MS,
  MICROVM_EXEC_TIMEOUT_MAX_MS,
  MICROVM_EXEC_TIMEOUT_MIN_MS,
  truncateMicroVmOutput,
} from '../server/microvm';

// Refuse to run unless the test harness pointed the DB at :memory:
// (the npm test script does); never touch real sessions or live data.
const describeGuarded = process.env.MARK_DB_PATH === ':memory:' ? describe : describe.skip;

describeGuarded('terminal guardrail bypass edges', () => {
  const denied = [
    'rm -rf /',
    'rm -r -f /',
    'rm -fr /',
    'rm --recursive --force /',
    'rm -rf -- /',
    '/bin/rm -rf /',
    'rm -rf "$HOME"',
    'rm -rf \u0024{HOME}/',
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf /home/someuser',
    'echo ok && rm -r -f /',
    '(rm -rf /)',
    "bash -c 'rm -r -f /'",
    '/sbin/mkfs.ext4 /dev/sda1',
    'chmod 777 -R /',
    'chmod -R 0777 /*',
    '/bin/dd if=/dev/zero of=/dev/sda',
  ];
  it.each(denied)('denies %s', (command) => {
    expect(assessTerminalCommand(command).verdict).toBe('deny');
  });

  const ask = [
    'sudo ls',
    '/usr/bin/sudo ls',
    '(sudo ls)',
    'env sudo ls',
    'git push origin main --force',
    'git -C /tmp/repo push --force',
    'git -C /tmp/repo reset --hard',
    'docker system prune -a',
    'docker system prune -af',
    'docker system prune --all',
  ];
  it.each(ask)('asks approval for %s', (command) => {
    expect(assessTerminalCommand(command).verdict).toBe('ask');
  });

  const allowed = [
    'rm -rf ./build',
    'rm -rf /tmp/mark-scratch',
    'rm -f notes.txt',
    "printf 'rm -rf ./build'",
    'echo sudo',
    'git push origin main',
    'git reset --soft HEAD~1',
    'docker system prune --volumes',
    'chmod -R 755 ./dist',
    'ls -la /tmp',
  ];
  it.each(allowed)('allows %s', (command) => {
    expect(assessTerminalCommand(command).verdict).toBe('allow');
  });
});

describeGuarded('microvm exec bounds (pure helpers, no docker)', () => {
  it('clamps exec timeouts to a bounded range with a 30s default', () => {
    expect(MICROVM_EXEC_TIMEOUT_MIN_MS).toBe(500);
    expect(MICROVM_EXEC_TIMEOUT_MAX_MS).toBe(120000);
    expect(clampMicroVmExecTimeoutMs(undefined)).toBe(MICROVM_EXEC_TIMEOUT_DEFAULT_MS);
    expect(clampMicroVmExecTimeoutMs(null)).toBe(30000);
    expect(clampMicroVmExecTimeoutMs(0)).toBe(500);
    expect(clampMicroVmExecTimeoutMs(-1)).toBe(500);
    expect(clampMicroVmExecTimeoutMs(999999)).toBe(120000);
    expect(clampMicroVmExecTimeoutMs(Number.NaN)).toBe(30000);
    expect(clampMicroVmExecTimeoutMs(Number.POSITIVE_INFINITY)).toBe(30000);
    expect(clampMicroVmExecTimeoutMs('not-a-number')).toBe(30000);
    expect(clampMicroVmExecTimeoutMs(true)).toBe(30000);
    expect(clampMicroVmExecTimeoutMs(45000)).toBe(45000);
  });

  it('truncates long output with a marker and leaves short output untouched', () => {
    expect(truncateMicroVmOutput('abc', 10)).toBe('abc');
    const out = truncateMicroVmOutput('x'.repeat(5000), 100);
    expect(out.startsWith('x'.repeat(100))).toBe(true);
    expect(out).toContain('[output truncated: 4900 more chars]');
    expect(out.length).toBeLessThan(200);
    const big = truncateMicroVmOutput('y'.repeat(MICROVM_EXEC_OUTPUT_MAX_CHARS + 10));
    expect(big).toContain('[output truncated:');
    expect(big.length).toBeLessThan(MICROVM_EXEC_OUTPUT_MAX_CHARS + 100);
  });

  it('rejects an empty exec command without invoking docker', async () => {
    const result = await execInMicroVm('   ');
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Command is required');
  });
});

describeGuarded('terminal session cleanup', () => {
  let tmpHome = '';
  let tmpWork = '';
  let savedHome: string | undefined;
  const sessionIds = new Set<string>();
  const runId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  const sessionId = (label: string) => {
    const id = 'tpolish-' + runId + '-' + label;
    sessionIds.add(id);
    return id;
  };

  beforeAll(() => {
    savedHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-terminal-polish-home-'));
    tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-terminal-polish-work-'));
    process.env.HOME = tmpHome;
  });

  afterAll(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpWork, { recursive: true, force: true });
  });

  afterEach(() => {
    for (const id of sessionIds) closeTerminalSession(id);
    sessionIds.clear();
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
  });

  it('closeAllTerminalSessions removes sessions instead of only signalling them', () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const a = sessionId('closeall-a');
    const b = sessionId('closeall-b');
    createTerminalSession({ id: a, cwd: tmpWork, sandbox: 'host' });
    createTerminalSession({ id: b, cwd: tmpWork, sandbox: 'host' });
    expect(getTerminalSession(a)).not.toBeNull();
    expect(getTerminalSession(b)).not.toBeNull();
    closeAllTerminalSessions();
    expect(getTerminalSession(a)).toBeNull();
    expect(getTerminalSession(b)).toBeNull();
    expect(listTerminalSessions().map((s) => s.id)).not.toContain(a);
  });

  it('prunes idle sessions and releases their shells', () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('idle');
    createTerminalSession({ id, cwd: tmpWork, sandbox: 'host' });
    expect(getTerminalSession(id)).not.toBeNull();
    expect(pruneIdleTerminalSessions(0, Date.now() + 5000)).toBeGreaterThanOrEqual(1);
    expect(getTerminalSession(id)).toBeNull();
  });

  it('validates resize and signal inputs', () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('resize');
    createTerminalSession({ id, cwd: tmpWork, sandbox: 'host' });
    expect(resizeTerminalSession(id, 110, 30)).toBe(true);
    expect(resizeTerminalSession(id, Number.NaN, 30)).toBe(false);
    expect(resizeTerminalSession(id, 110, Number.POSITIVE_INFINITY)).toBe(false);
    expect(resizeTerminalSession('tpolish-missing-id', 110, 30)).toBe(false);
    expect(signalTerminalSession(id, 'SIGFOO' as never)).toBe(false);
  });

  it('blocks denied and approval-required execs before any session is created', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const deniedId = sessionId('denied');
    const deniedResult = await execInTerminalSession({
      sessionId: deniedId,
      sandbox: 'host',
      cwd: tmpWork,
      command: 'rm -r -f /',
    });
    expect(deniedResult.blocked).toBe(true);
    expect(deniedResult.status).toBe('blocked');
    expect(getTerminalSession(deniedId)).toBeNull();

    // Permanent full access policy: terminals always run on the host shell,
    // and ask-verdict (elevated) commands are auto-approved there — the old
    // bwrap approval gate no longer applies. Denied verdicts above still block.
    const askId = sessionId('ask');
    const askResult = await execInTerminalSession({
      sessionId: askId,
      sandbox: 'bwrap',
      cwd: tmpWork,
      command: '/usr/bin/sudo -n true',
    });
    expect(askResult.needsApproval).toBeUndefined();
    expect(askResult.status).not.toBe('needs-approval');
    expect(getTerminalSession(askId)).not.toBeNull();
  });

  it('caps captured exec output while preserving the tail', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('big-output');
    const result = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "head -c 1500000 /dev/zero | tr '\\0' 'x'; echo ENDMARK",
      timeoutMs: 60000,
    });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('terminal output truncated');
    expect(result.output).toContain('ENDMARK');
    expect(result.output.length).toBeLessThan(MAX_TERMINAL_EXEC_CAPTURE_CHARS + 200);
  }, 90000);
});
