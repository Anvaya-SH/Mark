import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Repo-local Python backend resolution — the single source of truth for
 * every Node-side Python invocation (Mark Core, PTY bridge, computer-use
 * bridge, Zen native host).
 *
 * Layout (delivered by the backend worker from a fresh upstream Hermes
 * clone, stripped headless):
 *   backend/mark_api.py          Node-supervised sidecar on :3101
 *   backend/.venv/bin/python     provisioned by scripts/setup-backend.sh
 *
 * Explicit MARK_PYTHON_BIN / MARK_BACKEND_DIR overrides are honoured for
 * isolated test runs. There is deliberately NO fallback to the legacy
 * installed agent under ~/.mark or to a system python3: a
 * missing repo venv is a provisioning error, reported with the exact
 * path to create and the setup command to run.
 */
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.dirname(SERVER_DIR);

export function getBackendDir(): string {
  const override = process.env.MARK_BACKEND_DIR?.trim();
  return override ? path.resolve(override) : path.join(REPO_ROOT, 'backend');
}

export function getBackendPythonBin(): string {
  const override = process.env.MARK_PYTHON_BIN?.trim();
  if (override) return path.resolve(override);
  const binName = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  return path.join(getBackendDir(), '.venv', binName);
}

export function getBackendScriptPath(script: string): string {
  return path.join(getBackendDir(), script);
}

export function getMarkApiPath(): string {
  return getBackendScriptPath('mark_api.py');
}

export function backendMissingMessage(what: string): string {
  return (
    `Mark Python backend is not provisioned: ${what} is missing. ` +
    `Expected the repo-local backend at ${getBackendDir()} with interpreter ${getBackendPythonBin()}. ` +
    `Run 'npm run setup:backend' (scripts/setup-backend.sh) to create backend/.venv from backend/pyproject.toml. ` +
    `There is no fallback to the legacy installed agent or a system python.`
  );
}

export function requireBackendPythonBin(): string {
  const pythonBin = getBackendPythonBin();
  if (!fs.existsSync(pythonBin)) {
    throw new Error(backendMissingMessage(pythonBin));
  }
  return pythonBin;
}

export function requireBackendScript(script: string): string {
  const scriptPath = getBackendScriptPath(script);
  if (!fs.existsSync(scriptPath)) {
    throw new Error(backendMissingMessage(scriptPath));
  }
  return scriptPath;
}

export function isBackendProvisioned(): boolean {
  return fs.existsSync(getBackendPythonBin()) && fs.existsSync(getMarkApiPath());
}
