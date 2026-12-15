import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { updatePreferences } from '../server/db';
import { closeHostTerminalSessions, closeTerminalSession, createTerminalSession, execInTerminalSession, getTerminalSession, writeTerminalInput } from '../server/terminalPty';
import { getBackendDir, getBackendPythonBin } from '../server/backendPath';

const python = getBackendPythonBin();

describe('terminal isolation', () => {
  afterEach(() => {
    closeTerminalSession('terminal-permission-test');
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
  });

  it('rejects host sessions and commands without Host Control permission', async () => {
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
    expect(() => createTerminalSession({ sandbox: 'host' })).toThrow(/Host Control permission/);
    const result = await execInTerminalSession({ sandbox: 'host', command: 'echo denied' });
    expect(result.blocked).toBe(true);
  });

  it('runs ordinary installed host commands when Host Control is enabled', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    const result = await execInTerminalSession({ sessionId: 'terminal-permission-test', sandbox: 'host', command: 'command -v git; command -v python3; printf "host-command-ok"' });
    expect(result.ok).toBe(true);
    expect(result.output).toContain('git');
    expect(result.output).toContain('python3');
    expect(result.output).toContain('host-command-ok');
  });

  it('stops accepting input to an existing host session after permission is revoked', () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    createTerminalSession({ id: 'terminal-permission-test', sandbox: 'host' });
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
    expect(writeTerminalInput('terminal-permission-test', 'echo denied\n')).toBe(false);
    expect(() => createTerminalSession({ id: 'terminal-permission-test', sandbox: 'host' })).toThrow();
  });

  it('closes host sessions when Host Control is revoked', () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    createTerminalSession({ id: 'terminal-permission-test', sandbox: 'host' });
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
    closeHostTerminalSessions();
    expect(getTerminalSession('terminal-permission-test')).toBeNull();
  });

  it('terminates a foreground job in a different process group on revocation', async () => {
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    createTerminalSession({ id: 'terminal-permission-test', sandbox: 'host' });
    let shellPid: number | undefined;
    for (let i = 0; i < 100 && !shellPid; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      shellPid = getTerminalSession('terminal-permission-test')?.pid;
    }
    expect(shellPid).toBeDefined();
    expect(writeTerminalInput('terminal-permission-test', 'sleep 30\n')).toBe(true);
    let jobPid: number | undefined;
    let jobGroup: number | undefined;
    for (let i = 0; i < 100 && !jobPid; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      for (const entry of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        try {
          const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          if (Number(fields[3]) === shellPid && stat.includes('(sleep)')) {
            jobPid = Number(entry);
            jobGroup = Number(fields[2]);
          }
        } catch { /* process exited */ }
      }
    }
    expect(jobPid).toBeDefined();
    expect(jobGroup).not.toBe(shellPid);
    updatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
    closeHostTerminalSessions();
    let stopped = false;
    for (let i = 0; i < 100 && !stopped; i++) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      try {
        const stat = fs.readFileSync(`/proc/${jobPid}/stat`, 'utf8');
        stopped = stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ');
      } catch { stopped = true; }
    }
    expect(stopped).toBe(true);
  }, 10000);

  it.skipIf(!fs.existsSync(python))('removes native host-capable Mark tools while retaining Mark terminal routing', async () => {
    const script = `
import mark_api
import model_tools
from tools.toolsets import _select_tool_names
sets = ['terminal', 'file', 'code_execution', 'computer_use', 'browser', 'mark']
blocked = {'terminal', 'process_manage', 'read_file', 'write_file', 'patch', 'search_files', 'execute_code', 'computer_use', 'browser_exec'}
disabled = mark_api._disabled_mark_toolsets(True, False)
restricted = _select_tool_names(sets, disabled, True)
assert not blocked.intersection(restricted), blocked.intersection(restricted)
assert 'mark_terminal_exec' in restricted
assert 'mark_browser_control' in restricted
assert mark_api._disabled_mark_toolsets(True, True) is None
assert mark_api._disabled_mark_toolsets(False, True) == ['all']
allowed = _select_tool_names(sets, mark_api._disabled_mark_toolsets(True, True), True)
assert blocked.issubset(allowed), blocked - allowed
`;
    // Harness timeouts only: measured import snippet above took 17.27s isolated
    // and exceeded the previous 20s exec bound under suite load.
    await execFileAsync(python, ['-c', script], { cwd: getBackendDir(), encoding: 'utf8', timeout: 290000, maxBuffer: 16 * 1024 * 1024 });
  }, 300000);

  it.skipIf(!fs.existsSync(python) || !fs.existsSync(path.join(getBackendDir(), 'pty_bridge.py')))('never falls back to a host shell when sandbox tools are unavailable', () => {
    const script = `
from unittest.mock import patch
from backend_pty_bridge import _build_shell_argv
with patch('backend_pty_bridge.shutil.which', return_value=None):
    for mode in ('bwrap', 'microvm'):
        try:
            _build_shell_argv('/tmp', mode, 'test')
        except RuntimeError:
            continue
        raise AssertionError(mode + ' fell back to host')
`;
    const bootstrap = `import importlib.util, sys
spec = importlib.util.spec_from_file_location('backend_pty_bridge', 'backend/pty_bridge.py')
module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = module
spec.loader.exec_module(module)
`;
    expect(() => execFileSync(python, ['-c', bootstrap + script])).not.toThrow();
  });
});
