import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { describe, it } from 'vitest';
import { getBackendPythonBin } from '../server/backendPath';

const python = getBackendPythonBin();

describe('Prime Agent RPC bridge', () => {
  it.skipIf(!existsSync(python))('enforces Host Control and handles the real RPC wire format with a fake CLI', () => {
    execFileSync(python, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'prime_agent_bridge_test.py'], {
      encoding: 'utf8',
      timeout: 20_000,
    });
  }, 25_000);
});
