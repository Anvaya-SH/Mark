#!/usr/bin/env node
// Portable replacement for the Unix-only env prefix
// "MARK_DB_PATH=:memory: vitest run" (cmd/PowerShell cannot parse that
// syntax). Forces the in-memory test database, runs "vitest run" plus any
// forwarded args (e.g. a single test file), and propagates the exit code.
// "--dry-run" as the first arg prints the plan as JSON and runs nothing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const vitestEntry = path.join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const rawArgs = process.argv.slice(2);
const dryRun = rawArgs[0] === '--dry-run';
const args = dryRun ? rawArgs.slice(1) : rawArgs;
const env = { ...process.env, MARK_DB_PATH: ':memory:' };

if (dryRun) {
  console.log(JSON.stringify({ command: process.execPath, args: [vitestEntry, 'run', ...args], env: { MARK_DB_PATH: env.MARK_DB_PATH } }, null, 2));
  process.exit(0);
}

if (!fs.existsSync(vitestEntry)) {
  console.error('test: vitest not found at ' + vitestEntry + '. Run npm install first.');
  process.exit(1);
}

const child = spawn(process.execPath, [vitestEntry, 'run', ...args], { cwd: ROOT, env: env, stdio: 'inherit' });
const forward = (signal) => () => { if (!child.killed) child.kill(signal); };
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
child.on('error', (err) => {
  console.error('test: failed to launch vitest: ' + err.message);
  process.exit(1);
});
child.on('exit', (code, signal) => {
  if (signal) {
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
