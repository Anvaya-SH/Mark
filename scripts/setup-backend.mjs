#!/usr/bin/env node
// Portable entry point for "npm run setup:backend".
//
// Linux/macOS: delegates unchanged to scripts/setup-backend.sh so the
// existing provisioning behaviour is preserved exactly. Windows: the bash
// script cannot run there (no bash on PATH by default, POSIX venv paths,
// POSIX-only absolute-path test), so the same provisioning steps are
// performed here against backend/.venv/Scripts/python.exe.
//
// "--dry-run" as the first arg validates the backend layout and prints the
// planned uv sync command without creating or modifying any venv.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(SCRIPT_DIR);

export function venvPythonFor(backendDir, platform) {
  const plat = platform || process.platform;
  if (plat === 'win32') {
    return path.win32.join(backendDir, '.venv', 'Scripts', 'python.exe');
  }
  return path.join(backendDir, '.venv', 'bin', 'python');
}

export function resolveBackendDir(env, root) {
  const markDir = (env && env.MARK_DIR) || root || ROOT;
  const raw = (env && env.MARK_BACKEND_DIR) || path.join(markDir, 'backend');
  return path.resolve(path.isAbsolute(raw) ? raw : path.join(markDir, raw));
}

export function buildSyncArgs(backendDir, hasLock) {
  const args = ['sync', '--project', backendDir, '--python', '3.14', '--no-dev', '--extra', 'all'];
  if (hasLock) args.push('--locked');
  return args;
}

function fail(message) {
  throw new Error(message);
}

function checkBackendLayout(backendDir) {
  if (!fs.existsSync(backendDir) || !fs.statSync(backendDir).isDirectory()) {
    fail('expected a fresh Hermes checkout at ' + backendDir + ' (clone upstream Hermes into backend/, strip GUI/CLI, port the headless Mark entrypoint). Refusing to fall back to the legacy installed agent or any other checkout.');
  }
  if (!fs.existsSync(path.join(backendDir, 'pyproject.toml'))) {
    fail('no pyproject.toml in ' + backendDir + ' - run this only against the backend/ checkout.');
  }
  if (!fs.existsSync(path.join(backendDir, 'mark_api.py'))) {
    fail('expected headless entrypoint ' + path.join(backendDir, 'mark_api.py') + ' is missing (backend worker deliverable); refusing to provision a venv that cannot start the Mark Core sidecar.');
  }
}

function printDryRun(backendDir, platform) {
  const hasLock = fs.existsSync(path.join(backendDir, 'uv.lock'));
  console.log('setup-backend: dry run - no changes made');
  console.log('  BACKEND_DIR:  ' + backendDir);
  console.log('  PYTHON_BIN:   ' + venvPythonFor(backendDir, platform));
  console.log('  ENTRYPOINT:   ' + path.join(backendDir, 'mark_api.py'));
  console.log('  UV_LOCK:      ' + (hasLock ? 'present (--locked)' : 'absent'));
  console.log('  COMMAND:      uv ' + buildSyncArgs(backendDir, hasLock).join(' '));
  if (platform !== 'win32') {
    console.log('  NOTE:         a real run on this platform delegates to scripts/setup-backend.sh');
  }
}

function spawnInherited(command, args, options) {
  const result = spawnSync(command, args, Object.assign({ stdio: 'inherit' }, options || {}));
  if (result.error) fail(result.error.message);
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return 1;
  }
  return result.status === null ? 1 : result.status;
}

function provisionWindows(backendDir) {
  const venvPython = venvPythonFor(backendDir, 'win32');
  const version = spawnSync('uv', ['--version'], { encoding: 'utf8' });
  if (version.error || version.status !== 0) {
    fail("uv not found on PATH. This project installs only via uv (upstream [tool.uv] override-dependencies are ignored by pip - see backend/MARK_UPSTREAM.md). Install uv, then re-run 'npm run setup:backend'.");
  }
  console.log('setup-backend: uv found (' + String(version.stdout || '').trim() + '); syncing ' + backendDir + ' (Python 3.14, --extra all, runtime only)...');
  const hasLock = fs.existsSync(path.join(backendDir, 'uv.lock'));
  if (hasLock) {
    console.log('setup-backend: uv.lock present - installing --locked for reproducibility.');
  } else {
    console.log('setup-backend: no uv.lock in backend/ - resolving from pyproject exact pins (uv will write backend/uv.lock).');
  }
  const syncStatus = spawnInherited('uv', buildSyncArgs(backendDir, hasLock));
  if (syncStatus !== 0) process.exit(syncStatus);
  if (!fs.existsSync(venvPython)) {
    fail('provisioning finished but ' + venvPython + ' is missing.');
  }
  const versionCheck = spawnSync(venvPython, ['-c', 'import sys; raise SystemExit(0 if sys.version_info[:2] == (3, 14) else 1)'], { stdio: 'ignore' });
  if (versionCheck.error || versionCheck.status !== 0) {
    fail(venvPython + ' is not CPython 3.14 - upstream core deps are marker-gated to >=3.14 and would silently install empty. Remove backend/.venv and re-run.');
  }
  const compileCheck = spawnSync(venvPython, ['-c', 'import pathlib, sys; src = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"); compile(src, sys.argv[1], "exec")', path.join(backendDir, 'mark_api.py')], { stdio: 'inherit' });
  if (compileCheck.error || compileCheck.status !== 0) {
    fail(path.join(backendDir, 'mark_api.py') + ' does not compile under ' + venvPython + '.');
  }
  console.log('setup-backend: byte-compiling backend sources (excluding .venv)...');
  const compileStatus = spawnInherited(venvPython, ['-m', 'compileall', '-q', '-x', '(^|[/\\\\])(\\.venv|\\.git)([/\\\\]|$)', backendDir]);
  if (compileStatus !== 0) {
    fail("byte-compilation of backend sources failed (see errors above); fix the source errors and re-run 'npm run setup:backend'.");
  }
  const pyVersion = spawnSync(venvPython, ['--version'], { encoding: 'utf8' });
  const pyVersionText = String(pyVersion.stdout || pyVersion.stderr || '').trim();
  console.log('setup-backend: OK');
  console.log('  BACKEND_DIR:  ' + backendDir);
  console.log('  PYTHON_BIN:   ' + venvPython + ' (' + pyVersionText + ')');
  console.log('  ENTRYPOINT:   ' + path.join(backendDir, 'mark_api.py'));
  console.log('Next: npm start  (Node supervises mark_api.py on :3101 via ' + venvPython + ')');
}

function main(argv) {
  const dryRun = argv[0] === '--dry-run';
  const backendDir = resolveBackendDir(process.env, ROOT);
  if (dryRun) {
    checkBackendLayout(backendDir);
    printDryRun(backendDir, process.platform);
    return 0;
  }
  if (process.platform !== 'win32') {
    return spawnInherited('bash', [path.join(SCRIPT_DIR, 'setup-backend.sh'), ...argv], { cwd: ROOT, env: process.env });
  }
  checkBackendLayout(backendDir);
  provisionWindows(backendDir);
  return 0;
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error('setup-backend: error: ' + (err && err.message ? err.message : String(err)));
    process.exit(1);
  }
}
