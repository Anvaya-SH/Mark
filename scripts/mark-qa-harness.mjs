#!/usr/bin/env node
// Mark isolated QA harness — reusable screenshot tour + API smoke against a
// throwaway server. Inspired by the isolated production tours logged in
// docs/premium-polish-goal.md (desktop 1440x900 dark/light, phone 390x844,
// isolated SQLite, /tmp scratch dirs, live :3100/:3101 never restarted).
//
// Safety contract (enforced before anything spawns):
//   - DB is always `:memory:`; any other --db / MARK_DB_PATH is refused.
//   - Ports 3100 (live API), 3101 (live Core), 5173 (live Vite) are refused;
//     the default is an OS-picked ephemeral loopback port.
//   - HOME and the Chromium profile live in a fresh mkdtemp dir under
//     os.tmpdir(); the real HOME / repo data dir are refused as HOME.
//   - With `:memory:` the server skips Core/Zen/agent-browser boot
//     (server/index.ts main guard), so no live backend, browser profile,
//     or OS input is ever touched. No model/chat calls are made: the API
//     smoke is health + conversation CRUD + dream-last + notifications.
//
// Usage:
//   node scripts/mark-qa-harness.mjs [--port N] [--out-dir DIR]
//       [--chrome PATH] [--settle-ms N] [--timeout-ms N]
//       [--skip-screenshots] [--skip-api] [--allow-console-errors]
//       [--cleanup] [--keep-home] [--db :memory:] [--dry-run] [--help]
// Exit code is non-zero on any API failure, screenshot failure, or console
// error (unless --allow-console-errors). A JSON report is written to
// <out-dir>/report.json and echoed (summary) to stdout.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// Live ports that must never be targeted by a QA run.
export const FORBIDDEN_PORTS = Object.freeze([3100, 3101, 5173]);

export const DEFAULT_SETTLE_MS = 1500;
export const DEFAULT_HEALTH_TIMEOUT_MS = 30000;

// Measured tour geometry from the isolated tours in
// docs/premium-polish-goal.md: desktop 1440x900 dark + light, phone 390x844.
export const TOUR_VIEWS = Object.freeze([
  Object.freeze({ name: 'desktop-dark', width: 1440, height: 900, colorScheme: 'dark', mobile: false, deviceScaleFactor: 1 }),
  Object.freeze({ name: 'desktop-light', width: 1440, height: 900, colorScheme: 'light', mobile: false, deviceScaleFactor: 1 }),
  Object.freeze({ name: 'mobile', width: 390, height: 844, colorScheme: 'light', mobile: true, deviceScaleFactor: 1 }),
]);

export const API_SMOKE_STEPS = Object.freeze([
  'health',
  'conversations.create',
  'conversations.list',
  'conversations.rename',
  'conversations.messages',
  'dream-last',
  'notifications',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message) {
  throw new Error(`mark-qa-harness: ${message}`);
}

// --- Guards (pure; unit-tested without launching anything) ------------------

export function assertPortNotForbidden(port, label = 'port') {
  const n = typeof port === 'string' && port.trim() !== '' ? Number(port) : port;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    fail(`${label} must be an integer in 1..65535, got ${JSON.stringify(port)}`);
  }
  if (FORBIDDEN_PORTS.includes(n)) {
    fail(`${label} ${n} is reserved for a live Mark process (3100 API / 3101 Core / 5173 Vite); refusing to use it`);
  }
  return n;
}

// Explicit --port 0 / omitted means "pick an ephemeral port" (null here).
export function resolvePortInput(input) {
  if (input === undefined || input === null || input === '' || input === 0 || input === '0') return null;
  return assertPortNotForbidden(input, '--port');
}

// Only `:memory:` is acceptable. Precedence: explicit input, then env, then
// the forced default. Any other value (including a real db path) is refused.
export function resolveDbPath(input, envValue) {
  const raw = input ?? envValue ?? ':memory:';
  const value = String(raw).trim();
  if (value === '') return ':memory:';
  if (value !== ':memory:') {
    fail(`refusing non-:memory: DB ${JSON.stringify(value)}; QA runs must use MARK_DB_PATH=:memory: so data/mark.db and the live server are never touched`);
  }
  return ':memory:';
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    port: null,
    dbPath: ':memory:',
    outDir: null,
    chrome: null,
    settleMs: DEFAULT_SETTLE_MS,
    timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
    skipScreenshots: false,
    skipApi: false,
    allowConsoleErrors: false,
    cleanup: false,
    keepHome: false,
    dryRun: false,
    help: false,
  };
  let dbInput;
  const args = [...argv];
  const valueOf = (flag) => {
    const joined = args.find((a) => a.startsWith(`${flag}=`));
    if (joined) return joined.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    if (idx === -1) return undefined;
    if (idx + 1 >= args.length || args[idx + 1].startsWith('--')) fail(`${flag} requires a value`);
    return args[idx + 1];
  };
  const has = (flag) => args.includes(flag) || args.some((a) => a.startsWith(`${flag}=`));

  if (has('--help') || has('-h')) return { ...opts, help: true };
  opts.dryRun = has('--dry-run');
  opts.skipScreenshots = has('--skip-screenshots');
  opts.skipApi = has('--skip-api');
  opts.allowConsoleErrors = has('--allow-console-errors');
  opts.cleanup = has('--cleanup');
  opts.keepHome = has('--keep-home');

  const portInput = valueOf('--port');
  opts.port = resolvePortInput(portInput);
  dbInput = valueOf('--db');
  opts.dbPath = resolveDbPath(dbInput, env?.MARK_DB_PATH);

  const outDir = valueOf('--out-dir');
  if (outDir !== undefined) opts.outDir = path.resolve(outDir);
  const chrome = valueOf('--chrome');
  if (chrome !== undefined) opts.chrome = chrome;

  const settle = valueOf('--settle-ms');
  if (settle !== undefined) {
    opts.settleMs = Number(settle);
    if (!Number.isInteger(opts.settleMs) || opts.settleMs < 0 || opts.settleMs > 30000) fail(`--settle-ms must be an integer in 0..30000, got ${JSON.stringify(settle)}`);
  }
  const timeout = valueOf('--timeout-ms');
  if (timeout !== undefined) {
    opts.timeoutMs = Number(timeout);
    if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000 || opts.timeoutMs > 300000) fail(`--timeout-ms must be an integer in 1000..300000, got ${JSON.stringify(timeout)}`);
  }

  const known = new Set(['--port', '--db', '--out-dir', '--chrome', '--settle-ms', '--timeout-ms', '--skip-screenshots', '--skip-api', '--allow-console-errors', '--cleanup', '--keep-home', '--dry-run', '--help', '-h']);
  const valueFlags = new Set(['--port', '--db', '--out-dir', '--chrome', '--settle-ms', '--timeout-ms']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('-')) fail(`unexpected positional argument ${JSON.stringify(arg)} (run --help)`);
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (!known.has(flag)) fail(`unknown flag ${flag} (run --help)`);
    if (valueFlags.has(flag) && !arg.includes('=')) i += 1; // skip this flag's value
  }
  return opts;
}

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function validateIsolatedHome(home, { tmpRoot = os.tmpdir(), realHome = os.homedir(), rootDir = ROOT } = {}) {
  const resolved = path.resolve(home);
  if (resolved === path.resolve(realHome)) fail(`refusing to use the real HOME (${resolved}) for QA; HOME must be a temp dir`);
  if (resolved === path.resolve(rootDir)) fail('refusing to use the repo root as QA HOME');
  if (!isInside(resolved, tmpRoot) || resolved === path.resolve(tmpRoot)) {
    fail(`QA HOME must be inside the temp dir (${tmpRoot}), got ${resolved}`);
  }
  return resolved;
}

// Env for the throwaway server child. Live-core selectors are stripped so a
// stray MARK_CORE_URL in the parent env can never point QA traffic at :3101.
export function buildServerEnv({ home, port, baseEnv = process.env } = {}) {
  const validPort = assertPortNotForbidden(port, 'server port');
  const validHome = validateIsolatedHome(home);
  const env = { ...baseEnv };
  delete env.VITEST;
  delete env.MARK_CORE_URL;
  delete env.MARK_BACKEND_DIR;
  delete env.MARK_PYTHON_BIN;
  env.HOME = validHome;
  env.XDG_CONFIG_HOME = path.join(validHome, '.config');
  env.XDG_DATA_HOME = path.join(validHome, '.local', 'share');
  env.XDG_CACHE_HOME = path.join(validHome, '.cache');
  env.MARK_DB_PATH = ':memory:';
  env.PORT = String(validPort);
  env.MARK_BROWSER_GECKO_PROFILE_DIR = path.join(validHome, '.local', 'share', 'mark', 'browser-gecko');
  return env;
}

export async function pickEphemeralPort() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address();
        const picked = typeof address === 'object' && address ? address.port : 0;
        srv.close(() => resolve(picked));
      });
    });
    if (port && !FORBIDDEN_PORTS.includes(port)) return port;
  }
  fail('could not pick an ephemeral port outside the reserved live ports');
}

function isExecutableFile(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// Locate a Chromium binary. Explicit (--chrome) / env (MARK_QA_CHROMIUM)
// values are assertions: if given but not executable, that is an error, not
// a silent fallback. Otherwise search PATH dirs (or injected dirs in tests).
export function findChromium({ explicit, envValue, pathDirs } = {}) {
  const asserted = explicit ?? envValue ?? null;
  if (asserted) {
    if (!isExecutableFile(asserted)) fail(`chromium not found or not executable: ${asserted} (pass --chrome or install chromium)`);
    return asserted;
  }
  const dirs = pathDirs ?? (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const names = ['chromium', 'google-chrome', 'google-chrome-stable', 'chromium-browser'];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  if (!pathDirs) {
    for (const candidate of ['/usr/bin/chromium', '/usr/local/bin/chromium']) {
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveChromium(options = {}) {
  const found = findChromium(options);
  if (!found) fail('no chromium found on PATH; install chromium or pass --chrome PATH (or use --skip-screenshots)');
  return found;
}

// --- API smoke ---------------------------------------------------------------

async function apiJson(baseUrl, method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON body */
  }
  return { status: res.status, json };
}

const shortDetail = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
};

export async function runApiSmoke(baseUrl) {
  const steps = [];
  const record = (name, ok, status, detail) => steps.push({ name, ok: Boolean(ok), status: status ?? null, ...(detail ? { detail } : {}) });

  try {
    const health = await apiJson(baseUrl, 'GET', '/api/health');
    record('health', health.status === 200 && health.json?.ok === true && health.json?.service === 'mark-api', health.status, health.status === 200 ? undefined : shortDetail(health.json));
  } catch (err) {
    record('health', false, null, err.message);
  }

  let conversationId = null;
  try {
    const created = await apiJson(baseUrl, 'POST', '/api/conversations', { title: 'QA harness smoke' });
    conversationId = created.json?.conversation?.id ?? null;
    record('conversations.create', created.status === 201 && typeof conversationId === 'string' && conversationId.length > 0, created.status, created.status === 201 ? undefined : shortDetail(created.json));
  } catch (err) {
    record('conversations.create', false, null, err.message);
  }

  try {
    const listed = await apiJson(baseUrl, 'GET', '/api/conversations');
    const ids = Array.isArray(listed.json?.conversations) ? listed.json.conversations.map((c) => c?.id) : [];
    record('conversations.list', listed.status === 200 && conversationId !== null && ids.includes(conversationId), listed.status, listed.status === 200 ? undefined : shortDetail(listed.json));
  } catch (err) {
    record('conversations.list', false, null, err.message);
  }

  const renamedTitle = 'QA harness smoke (renamed)';
  try {
    if (!conversationId) throw new Error('skipped: create failed');
    const renamed = await apiJson(baseUrl, 'PATCH', `/api/conversations/${encodeURIComponent(conversationId)}`, { title: renamedTitle });
    record('conversations.rename', renamed.status === 200 && renamed.json?.ok === true && renamed.json?.conversation?.title === renamedTitle, renamed.status, renamed.status === 200 ? undefined : shortDetail(renamed.json));
  } catch (err) {
    record('conversations.rename', false, null, err.message);
  }

  try {
    if (!conversationId) throw new Error('skipped: create failed');
    const messages = await apiJson(baseUrl, 'GET', `/api/conversations/${encodeURIComponent(conversationId)}/messages`);
    record('conversations.messages', messages.status === 200 && Array.isArray(messages.json?.messages), messages.status, messages.status === 200 ? undefined : shortDetail(messages.json));
  } catch (err) {
    record('conversations.messages', false, null, err.message);
  }

  try {
    const dream = await apiJson(baseUrl, 'GET', '/api/memory/dream/last');
    record('dream-last', dream.status === 200 && dream.json !== null && 'run' in dream.json, dream.status, dream.status === 200 ? undefined : shortDetail(dream.json));
  } catch (err) {
    record('dream-last', false, null, err.message);
  }

  try {
    const notifications = await apiJson(baseUrl, 'GET', '/api/notifications');
    record('notifications', notifications.status === 200 && Array.isArray(notifications.json?.notifications) && typeof notifications.json?.unread === 'number', notifications.status, notifications.status === 200 ? undefined : shortDetail(notifications.json));
  } catch (err) {
    record('notifications', false, null, err.message);
  }

  return steps;
}

// --- CDP screenshot tour (stdlib WebSocket only; no new dependencies) ------

function cdpValue(value) {
  if (!value) return '';
  if (typeof value.value === 'string') return value.value;
  if (typeof value.description === 'string') return value.description;
  if (value.unserializableValue) return String(value.unserializableValue);
  return '';
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result ?? {});
        return;
      }
      if (msg.method && this.handlers.has(msg.method)) {
        for (const fn of this.handlers.get(msg.method)) fn(msg.params ?? {}, msg.sessionId);
      }
    });
  }

  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(fn);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, 30000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

async function launchChromium({ chromePath, profileDir }) {
  const child = spawn(chromePath, [
    '--headless=new',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  child.stderr?.on('data', (chunk) => { stderrTail = `${stderrTail}${chunk}`.slice(-4000); });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  const activePortFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + 15000;
  let debugPort = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) fail(`chromium exited during launch (code ${child.exitCode}): ${shortDetail(stderrTail)}`);
    try {
      const text = fs.readFileSync(activePortFile, 'utf8');
      debugPort = Number(text.split(/\r?\n/)[0]);
      if (Number.isInteger(debugPort) && debugPort > 0) break;
    } catch { /* not written yet */ }
    await sleep(150);
  }
  if (!debugPort) fail(`chromium did not publish DevToolsActivePort within 15s: ${shortDetail(stderrTail)}`);
  assertPortNotForbidden(debugPort, 'chromium debug port');

  let wsUrl = null;
  const versionDeadline = Date.now() + 15000;
  while (Date.now() < versionDeadline && child.exitCode === null) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      const json = await res.json();
      if (json?.webSocketDebuggerUrl) { wsUrl = json.webSocketDebuggerUrl; break; }
    } catch { /* retry */ }
    await sleep(200);
  }
  if (!wsUrl) fail('chromium /json/version did not return webSocketDebuggerUrl');

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  return { child, client: new CdpClient(ws), debugPort, exited };
}

async function shootView(client, view, baseUrl, outPath, settleMs) {
  const consoleErrors = [];
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true });
  const forSession = (fn) => (params, sid) => { if (!sid || sid === sessionId) fn(params); };
  client.on('Runtime.consoleAPICalled', forSession((params) => {
    if (params.type === 'error' || params.type === 'assert') {
      consoleErrors.push((params.args ?? []).map(cdpValue).filter(Boolean).join(' ') || 'console.error (no args)');
    }
  }));
  client.on('Runtime.exceptionThrown', forSession((params) => {
    const detail = params.exceptionDetails;
    consoleErrors.push(detail?.exception?.description || detail?.text || 'uncaught exception');
  }));
  client.on('Log.entryAdded', forSession((params) => {
    if (params.entry?.level === 'error') {
      const url = params.entry.url ? ` (${params.entry.url})` : '';
      consoleErrors.push(`${params.entry.text || 'log error'}${url}`);
    }
  }));

  try {
    await client.send('Page.enable', {}, sessionId);
    await client.send('Runtime.enable', {}, sessionId);
    await client.send('Log.enable', {}, sessionId);
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: view.width,
      height: view.height,
      deviceScaleFactor: view.deviceScaleFactor,
      mobile: view.mobile,
      screenOrientation: view.mobile ? { type: 'portraitPrimary', angle: 0 } : undefined,
    }, sessionId);
    await client.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: view.colorScheme }],
    }, sessionId);

    const loaded = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 20000);
      client.on('Page.loadEventFired', forSession(() => { clearTimeout(timer); resolve(true); }));
    });
    await client.send('Page.navigate', { url: `${baseUrl}/` }, sessionId);
    await loaded;
    if (settleMs > 0) await sleep(settleMs);

    // SkyCanvas resolves theme from preference/system/luminance and stamps
    // it on <html> (.theme-light/.theme-dark/.dark, data-theme, colorScheme).
    // Emulation above drives the `system` path; pin the same root attrs for
    // the requested scheme so a non-system saved preference cannot silently
    // flip the tour, then record what the page actually reports.
    const pin = await client.send('Runtime.evaluate', {
      expression: `(() => { const s = ${JSON.stringify(view.colorScheme)}; const r = document.documentElement; r.classList.toggle('theme-light', s === 'light'); r.classList.toggle('theme-dark', s === 'dark'); r.classList.toggle('dark', s === 'dark'); r.dataset.theme = s; r.style.colorScheme = s; return { theme: r.dataset.theme, title: document.title, readyState: document.readyState }; })()`,
      returnByValue: true,
    }, sessionId);
    const shot = await client.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, sessionId);
    if (!shot.data) fail(`${view.name}: Page.captureScreenshot returned no data`);
    fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
    const measured = pin.result?.value ?? {};
    return {
      name: view.name,
      width: view.width,
      height: view.height,
      colorScheme: view.colorScheme,
      path: outPath,
      bytes: fs.statSync(outPath).size,
      themeMeasured: measured.theme ?? null,
      title: measured.title ?? null,
      consoleErrors: consoleErrors.map((e) => shortDetail(String(e))),
    };
  } finally {
    await client.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

// --- Server lifecycle ---------------------------------------------------------

async function waitForHealth(baseUrl, childState, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childState.exited) fail(`server exited before becoming healthy (code ${childState.exitCode}): ${shortDetail(childState.logTail())}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    await sleep(250);
  }
  fail(`server did not answer /api/health within ${timeoutMs}ms: ${shortDetail(childState.logTail())}`);
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const done = new Promise((resolve) => child.once('exit', resolve));
  const graceful = await Promise.race([done.then(() => true), sleep(5000).then(() => false)]);
  if (!graceful && child.exitCode === null) {
    child.kill('SIGKILL');
    await Promise.race([done, sleep(3000)]);
  }
}

// --- Main ---------------------------------------------------------------------

export const USAGE = `Usage: node scripts/mark-qa-harness.mjs [options]
  --port N             Ephemeral port override (3100/3101/5173 refused)
  --db PATH            Only :memory: accepted (default)
  --out-dir DIR        Screenshot/report dir (default: fresh temp dir)
  --chrome PATH        Chromium binary (default: $MARK_QA_CHROMIUM or PATH)
  --settle-ms N        Wait after page load before screenshot (default ${DEFAULT_SETTLE_MS})
  --timeout-ms N       Server health timeout (default ${DEFAULT_HEALTH_TIMEOUT_MS})
  --skip-screenshots   API smoke only
  --skip-api           Screenshot tour only
  --allow-console-errors  Do not fail on console errors
  --cleanup            Delete the temp work root (incl. default screenshots) after the run
  --keep-home          Keep temp HOME + Chromium profile (debug)
  --dry-run            Print the resolved plan as JSON and exit (no launch)
  --help               Show this help`;

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }

  const views = opts.skipScreenshots ? [] : TOUR_VIEWS;
  const chromePath = opts.skipScreenshots ? null : (opts.dryRun
    ? findChromium({ explicit: opts.chrome, envValue: process.env.MARK_QA_CHROMIUM })
    : resolveChromium({ explicit: opts.chrome, envValue: process.env.MARK_QA_CHROMIUM }));

  if (opts.dryRun) {
    console.log(JSON.stringify({
      port: opts.port ?? 'ephemeral',
      dbPath: opts.dbPath,
      outDir: opts.outDir ?? '(fresh temp dir)',
      settleMs: opts.settleMs,
      timeoutMs: opts.timeoutMs,
      skipScreenshots: opts.skipScreenshots,
      skipApi: opts.skipApi,
      chromium: chromePath ?? (opts.skipScreenshots ? '(skipped)' : '(not found)'),
      views: views.map((v) => ({ name: v.name, width: v.width, height: v.height, colorScheme: v.colorScheme })),
      apiSteps: opts.skipApi ? [] : [...API_SMOKE_STEPS],
    }, null, 2));
    return 0;
  }
  if (opts.skipScreenshots && opts.skipApi) fail('nothing to do: both --skip-screenshots and --skip-api given');

  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-qa-'));
  const home = path.join(workRoot, 'home');
  const profileDir = path.join(workRoot, 'chromium-profile');
  const outDir = opts.outDir ?? path.join(workRoot, 'shots');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  validateIsolatedHome(home);

  const port = opts.port ?? await pickEphemeralPort();
  assertPortNotForbidden(port, 'server port');
  const baseUrl = `http://127.0.0.1:${port}`;
  const distPresent = fs.existsSync(path.join(ROOT, 'dist', 'index.html'));

  const report = {
    tool: 'mark-qa-harness',
    startedAt: new Date().toISOString(),
    baseUrl,
    port,
    db: ':memory:',
    workRoot,
    outDir,
    distPresent,
    api: [],
    views: [],
    consoleErrors: [],
    warnings: [],
    errors: [],
    ok: false,
  };
  if (!distPresent && !opts.skipScreenshots) report.warnings.push('dist/index.html missing; screenshots will show the API-only server (run npm run build first)');

  const serverEnv = buildServerEnv({ home, port });
  const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.ts')], {
    cwd: ROOT,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logBuffer = '';
  const childState = { exited: false, exitCode: null, logTail: () => logBuffer };
  server.stdout?.on('data', (c) => { logBuffer = `${logBuffer}${c}`.slice(-8000); });
  server.stderr?.on('data', (c) => { logBuffer = `${logBuffer}${c}`.slice(-8000); });
  server.once('exit', (code) => { childState.exited = true; childState.exitCode = code; });

  let browser = null;
  const forwardSignal = (signal) => () => { server.kill(signal); browser?.child.kill(signal); };
  const onSigint = forwardSignal('SIGINT');
  const onSigterm = forwardSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    await waitForHealth(baseUrl, childState, opts.timeoutMs);

    if (!opts.skipApi) {
      report.api = await runApiSmoke(baseUrl);
    }

    if (!opts.skipScreenshots) {
      browser = await launchChromium({ chromePath, profileDir });
      for (const view of views) {
        try {
          const result = await shootView(browser.client, view, baseUrl, path.join(outDir, `${view.name}.png`), opts.settleMs);
          report.views.push(result);
          if (result.themeMeasured !== view.colorScheme) {
            report.warnings.push(`${view.name}: measured theme ${JSON.stringify(result.themeMeasured)} != requested ${view.colorScheme}`);
          }
        } catch (err) {
          report.errors.push(`${view.name}: ${err.message}`);
        }
      }
    }
  } catch (err) {
    report.errors.push(err.message);
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    if (browser) {
      browser.client.close();
      await stopChild(browser.child);
    }
    await stopChild(server);
    if (!opts.keepHome) {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  }

  report.consoleErrors = report.views.flatMap((v) => v.consoleErrors.map((e) => ({ view: v.name, error: e })));
  const apiOk = opts.skipApi || report.api.every((step) => step.ok);
  const shotsOk = opts.skipScreenshots || report.views.length === views.length;
  report.ok = report.errors.length === 0 && apiOk && shotsOk && (opts.allowConsoleErrors || report.consoleErrors.length === 0);
  report.finishedAt = new Date().toISOString();

  const reportPath = path.join(outDir, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  if (opts.cleanup) fs.rmSync(workRoot, { recursive: true, force: true });

  console.log(JSON.stringify({
    ok: report.ok,
    baseUrl,
    db: report.db,
    api: report.api,
    views: report.views.map((v) => ({ name: v.name, path: v.path, bytes: v.bytes, themeMeasured: v.themeMeasured, consoleErrors: v.consoleErrors.length })),
    consoleErrors: report.consoleErrors,
    warnings: report.warnings,
    errors: report.errors,
    reportPath: opts.cleanup && !opts.outDir ? null : reportPath,
    workRoot: opts.cleanup ? null : workRoot,
  }, null, 2));
  return report.ok ? 0 : 1;
}

const isMainModule = Boolean(process.argv[1]) && (() => {
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return process.argv[1] === fileURLToPath(import.meta.url); }
})();

if (isMainModule) {
  main().then(
    (code) => { process.exitCode = code; },
    (err) => { console.error(err.message ?? String(err)); process.exitCode = 1; },
  );
}