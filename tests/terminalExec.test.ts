import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { updatePreferences } from '../server/db';
import {
  clampTerminalExecTimeoutMs,
  closeHostTerminalSessions,
  closeTerminalSession,
  execInTerminalSession,
  getTerminalSession,
  writeTerminalInput,
} from '../server/terminalPty';
import { getBackendDir, getBackendPythonBin } from '../server/backendPath';

const python = getBackendPythonBin();

// These tests spawn synthetic PTY shells and mutate in-memory preferences.
// Refuse to run unless the test harness pointed the DB at :memory:
// (the `npm test` script does); never touch real user sessions or live data.
const describeTerminalExec = process.env.MARK_DB_PATH === ':memory:' ? describe : describe.skip;

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return predicate();
}

describeTerminalExec('terminal exec single-flight reliability', () => {
  let tmpHome = '';
  let tmpWork = '';
  let savedHome: string | undefined;
  const sessionIds = new Set<string>();
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  const sessionId = (label: string) => {
    const id = `texec-${runId}-${label}`;
    sessionIds.add(id);
    return id;
  };

  beforeAll(() => {
    savedHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-terminal-home-'));
    tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-terminal-work-'));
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

  it('clamps exec timeouts to the bounded range with a 20s default', () => {
    expect(clampTerminalExecTimeoutMs(undefined)).toBe(20000);
    expect(clampTerminalExecTimeoutMs(null)).toBe(20000);
    expect(clampTerminalExecTimeoutMs(0)).toBe(500);
    expect(clampTerminalExecTimeoutMs(-5)).toBe(500);
    expect(clampTerminalExecTimeoutMs(499)).toBe(500);
    expect(clampTerminalExecTimeoutMs(20000)).toBe(20000);
    expect(clampTerminalExecTimeoutMs(120000)).toBe(120000);
    expect(clampTerminalExecTimeoutMs(999999)).toBe(120000);
    expect(clampTerminalExecTimeoutMs(Number.NaN)).toBe(20000);
    expect(clampTerminalExecTimeoutMs('not-a-number')).toBe(20000);
    expect(clampTerminalExecTimeoutMs(true)).toBe(20000);
  });

  it('rejects a true concurrent exec on the same (new) session and never runs it', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('concurrent');
    // Start the first exec without awaiting: it claims the brand-new session
    // synchronously, before startup completes.
    const firstPromise = execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "sleep 1.2; printf 'first-done'",
      timeoutMs: 15000,
    });
    const second = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'SECOND-SHOULD-NOT-RUN'",
      timeoutMs: 5000,
    });
    expect(second.ok).toBe(false);
    expect(second.busy).toBe(true);
    expect(second.status).toBe('busy');
    expect(second.output).toBe('');

    const first = await firstPromise;
    expect(first.ok).toBe(true);
    expect(first.output).toContain('first-done');
    expect(getTerminalSession(id)?.buffer).not.toContain('SECOND-SHOULD-NOT-RUN');
    expect(getTerminalSession(id)?.execBusy).toBeUndefined();

    const third = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'after-ok'",
      timeoutMs: 10000,
    });
    expect(third.ok).toBe(true);
    expect(third.output).toContain('after-ok');
  }, 20000);

  it('leaves execs on different sessions unaffected', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const idA = sessionId('other-a');
    const idB = sessionId('other-b');
    const promiseA = execInTerminalSession({
      sessionId: idA,
      sandbox: 'host',
      cwd: tmpWork,
      command: "sleep 1.2; printf 'a-done'",
      timeoutMs: 15000,
    });
    expect(await waitFor(() => getTerminalSession(idA)?.execState === 'running')).toBe(true);
    const resultB = await execInTerminalSession({
      sessionId: idB,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'b-done'",
      timeoutMs: 10000,
    });
    expect(resultB.ok).toBe(true);
    expect(resultB.output).toContain('b-done');
    expect(getTerminalSession(idA)?.execState).toBe('running');
    const resultA = await promiseA;
    expect(resultA.ok).toBe(true);
    expect(resultA.output).toContain('a-done');
  }, 20000);

  it('times out as uncertain, keeps the session busy, and recovers on late completion', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('timeout');
    const timedOut = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "sleep 2; printf 'sleep-done'",
      timeoutMs: 500,
    });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.uncertain).toBe(true);
    expect(timedOut.status).toBe('timeout-uncertain');
    expect(timedOut.error).toContain('may still be running');

    // The timed-out command may still be running: the session stays claimed
    // and a follow-up exec is rejected instead of silently queueing behind it.
    expect(getTerminalSession(id)?.execState).toBe('uncertain');
    const blocked = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'SECOND-SHOULD-NOT-RUN'",
      timeoutMs: 5000,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.busy).toBe(true);
    expect(blocked.uncertain).toBe(true);
    expect(blocked.status).toBe('busy');

    // Late completion (sleep ends, marker printf runs) releases the claim and
    // its output stays visible in the session buffer.
    expect(await waitFor(() => !getTerminalSession(id)?.execBusy, 10000)).toBe(true);
    const buffer = getTerminalSession(id)?.buffer ?? '';
    expect(buffer).toContain('sleep-done');
    expect(buffer).not.toContain('SECOND-SHOULD-NOT-RUN');

    const recovered = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'recovered-ok'",
      timeoutMs: 10000,
    });
    expect(recovered.ok).toBe(true);
    expect(recovered.output).toContain('recovered-ok');
  }, 30000);

  it('settles the waiter when the session is closed mid-command', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('close');
    const pending = execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: 'sleep 10',
      timeoutMs: 60000,
    });
    expect(await waitFor(() => getTerminalSession(id)?.execState === 'running')).toBe(true);
    expect(closeTerminalSession(id)).toBe(true);
    const settled = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('exec waiter did not settle on close')), 4000)),
    ]);
    expect(settled.ok).toBe(false);
    expect(settled.closed).toBe(true);
    expect(settled.status).toBe('closed');
    expect(getTerminalSession(id)).toBeNull();

    // The claim was freed: the same id can start a fresh session.
    const again = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'fresh-after-close'",
      timeoutMs: 10000,
    });
    expect(again.ok).toBe(true);
    expect(again.output).toContain('fresh-after-close');
  }, 30000);

  it('settles the waiter when Host Control revocation closes host sessions', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('revoke');
    const pending = execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: 'sleep 10',
      timeoutMs: 60000,
    });
    expect(await waitFor(() => getTerminalSession(id)?.execState === 'running')).toBe(true);
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
    closeHostTerminalSessions();
    const settled = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('exec waiter did not settle on revoke')), 4000)),
    ]);
    expect(settled.ok).toBe(false);
    expect(settled.closed).toBe(true);
    expect(getTerminalSession(id)).toBeNull();
  }, 30000);

  it('keeps paste (writeTerminalInput) working on an idle session', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const id = sessionId('paste');
    const warmup = await execInTerminalSession({
      sessionId: id,
      sandbox: 'host',
      cwd: tmpWork,
      command: "printf 'warmup-ok'",
      timeoutMs: 10000,
    });
    expect(warmup.ok).toBe(true);
    expect(writeTerminalInput(id, "printf 'pasted-ok'\n")).toBe(true);
    expect(await waitFor(() => (getTerminalSession(id)?.buffer ?? '').includes('pasted-ok'))).toBe(true);
  }, 20000);

  it.skipIf(!fs.existsSync(python))('exposes bounded timeout_ms in the Python tool with transport margin', () => {
    const script = `
import json
import tools.mark_tools as m

assert m._bounded_terminal_timeout_ms(None) == 20000
assert m._bounded_terminal_timeout_ms(0) == 500
assert m._bounded_terminal_timeout_ms(-1) == 500
assert m._bounded_terminal_timeout_ms(999999) == 120000
assert m._bounded_terminal_timeout_ms("abc") == 20000
assert m._bounded_terminal_timeout_ms(True) == 20000
assert m._bounded_terminal_timeout_ms(1500.9) == 1500

entries = {}
for entry in m.registry.get_definitions(['mark_terminal_exec']):
    fn = entry.get("function", entry) if isinstance(entry, dict) else entry
    entries[fn.get("name")] = fn
props = entries["mark_terminal_exec"]["parameters"]["properties"]
timeout_prop = props["timeout_ms"]
assert timeout_prop["minimum"] == 500, timeout_prop
assert timeout_prop["maximum"] == 120000, timeout_prop
assert timeout_prop["default"] == 20000, timeout_prop

calls = []
m._is_host_control_allowed = lambda: True
def fake(method, path, payload=None, timeout=15.0):
    calls.append((method, path, payload, timeout))
    return {"ok": True}
m._node_api_request = fake

m._tool_terminal_exec(command="pwd", session_id="s1", timeout_ms=45000)
_, _, payload, transport = calls[-1]
assert payload["timeoutMs"] == 45000, payload
assert transport == 55.0, transport

m._tool_terminal_exec(command="pwd", session_id="s1")
_, _, payload, transport = calls[-1]
assert payload["timeoutMs"] == 20000, payload
assert transport == 30.0, transport

m._tool_terminal_exec(command="pwd", session_id="s1", timeout_ms=10**9)
_, _, payload, transport = calls[-1]
assert payload["timeoutMs"] == 120000, payload
assert transport == 130.0, transport

print("python-terminal-timeout-ok")
`;
    const result = spawnSync(python, ['-c', script], {
      cwd: getBackendDir(),
      env: { ...process.env, HOME: tmpHome },
      encoding: 'utf8',
      timeout: 60000,
    });
    expect(result.status, `${result.stdout ?? ''}\n${result.stderr ?? ''}`).toBe(0);
    expect(result.stdout).toContain('python-terminal-timeout-ok');
  }, 90000);
});