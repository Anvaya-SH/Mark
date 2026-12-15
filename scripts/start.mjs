#!/usr/bin/env node
// Portable replacement for the Unix-only env prefix
// "NODE_ENV=production node server/index.ts" (cmd/PowerShell cannot parse
// that syntax). Sets NODE_ENV=production, forwards all extra args to the
// server, and propagates its exit code. "--dry-run" as the first arg prints
// the plan as JSON and exits without starting anything.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const entry = path.join(ROOT, 'server', 'index.ts');
const rawArgs = process.argv.slice(2);
const dryRun = rawArgs[0] === '--dry-run';
const args = dryRun ? rawArgs.slice(1) : rawArgs;
const env = { ...process.env, NODE_ENV: 'production' };

if (dryRun) {
  console.log(JSON.stringify({ command: process.execPath, args: [entry, ...args], env: { NODE_ENV: env.NODE_ENV } }, null, 2));
  process.exit(0);
}

const child = spawn(process.execPath, [entry, ...args], { cwd: ROOT, env: env, stdio: 'inherit' });
const forward = (signal) => () => { if (!child.killed) child.kill(signal); };
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
child.on('error', (err) => {
  console.error('start: failed to launch server: ' + err.message);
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
