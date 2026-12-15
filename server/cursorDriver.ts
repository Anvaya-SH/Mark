import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * CUA driver layer for cursor control (trycua/cua-driver daemon).
 *
 * The agent browser is a HEADED Chromium window on the real display.
 * Input goes through the CUA driver (X11/Wayland delivery: real pointer
 * moves a site can treat as physical user input, plus CUA's synthetic
 * agent-cursor overlay) instead of CDP Input-domain events or DOM clicks,
 * which anti-bot systems fingerprint. Every primitive falls back to
 * `false` so callers can use their CDP path when the daemon/browser
 * window is unavailable (e.g. headless launches).
 *
 * Force a backend with MARK_CURSOR_DRIVER=cua|cdp (default: auto =
 * CUA when its daemon responds, else CDP fallback in callers).
 */

const MODE = (process.env.MARK_CURSOR_DRIVER || 'auto').toLowerCase();

function cuaBin(): string | null {
  const candidates = [
    process.env.MARK_CUA_DRIVER_BIN,
    path.join(os.homedir(), '.local', 'bin', 'cua-driver'),
    'cua-driver',
  ].filter(Boolean) as string[];
  for (const cand of candidates) {
    if (cand.includes('/')) {
      if (fs.existsSync(cand)) return cand;
    } else {
      return cand;
    }
  }
  return null;
}

function execCua(args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const bin = cuaBin();
    if (!bin) {
      reject(new Error('cua-driver binary not found'));
      return;
    }
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as Error & { stdout?: string; stderr?: string };
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

let daemonReady: boolean | null = null;

/** Is the CUA daemon reachable? Starts it detached on first probe. */
export async function cuaDaemonReady(): Promise<boolean> {
  if (MODE === 'cdp') return false;
  if (daemonReady !== null) return daemonReady;
  const bin = cuaBin();
  if (!bin) {
    daemonReady = false;
    return false;
  }
  try {
    const { stdout } = await execCua(['status'], 6000);
    if (/daemon is running/i.test(stdout)) {
      daemonReady = true;
      return true;
    }
  } catch {
    // not running yet — start it below
  }
  try {
    const child = spawn(bin, ['serve'], { detached: true, stdio: 'ignore', env: { ...process.env, CUA_DRIVER_RS_ENABLE_WAYLAND: '1' } });
    // spawn reports missing executables asynchronously, not via the try/catch.
    child.on('error', () => {});
    child.unref();
  } catch {
    daemonReady = false;
    return false;
  }
  await sleepMs(1800);
  try {
    const { stdout } = await execCua(['status'], 6000);
    daemonReady = /daemon is running/i.test(stdout);
  } catch {
    daemonReady = false;
  }
  return daemonReady;
}

/** Invoke one CUA MCP tool through the daemon CLI; returns parsed JSON. */
/**
 * Persistent MCP-over-stdio connection to `cua-driver mcp`. Sessions are
 * scoped to a connection, so one-shot CLI calls cannot keep cursor
 * motion configured — this long-lived child can (session 'mark').
 */
const CUA_SESSION = 'mark';
let mcpChild: ChildProcess | null = null;
let mcpReady: Promise<boolean> | null = null;
let mcpBuf = '';
let mcpNextId = 1;
const mcpPending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

function mcpSpawn(): ChildProcess | null {
  const bin = cuaBin();
  if (!bin) return null;
  try {
    return spawn(bin, ['mcp'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CUA_DRIVER_RS_ENABLE_WAYLAND: '1' },
    });
  } catch {
    return null;
  }
}

function mcpRpc(method: string, params: unknown, timeoutMs = 20000): Promise<any> {
  return new Promise((resolve, reject) => {
    if (!mcpChild?.stdin) {
      reject(new Error('mcp child not running'));
      return;
    }
    const id = mcpNextId++;
    const timer = setTimeout(() => {
      mcpPending.delete(id);
      reject(new Error(`mcp timeout: ${method}`));
    }, timeoutMs);
    mcpPending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    try {
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      mcpPending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function ensureMcp(): Promise<boolean> {
  if (mcpReady) return mcpReady;
  mcpReady = (async () => {
    const child = mcpSpawn();
    if (!child || !child.stdout || !child.stdin) return false;
    mcpChild = child;
    mcpBuf = '';
    child.stdout.on('data', (d) => {
      mcpBuf += d.toString();
      let idx: number;
      while ((idx = mcpBuf.indexOf('\n')) >= 0) {
        const line = mcpBuf.slice(0, idx).trim();
        mcpBuf = mcpBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && typeof msg.id === 'number' && mcpPending.has(msg.id)) {
            const p = mcpPending.get(msg.id)!;
            mcpPending.delete(msg.id);
            if (msg.error) p.reject(new Error(String(msg.error.message || 'mcp error')));
            else p.resolve(msg.result);
          }
        } catch { /* ignore non-JSON noise */ }
      }
    });
    const fail = () => {
      if (mcpChild !== child) return;
      for (const p of mcpPending.values()) p.reject(new Error('mcp exited'));
      mcpPending.clear();
      mcpChild = null;
      mcpReady = null;
    };
    child.on('exit', fail);
    child.on('error', fail);
    child.stdin.on('error', fail);
    try {
      await mcpRpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'mark-cursor-driver', version: '1.0' },
      }, 15000);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      // Configure this connection's 'mark' session cursor once (premium motion).
      await mcpRpc('tools/call', {
        name: 'set_agent_cursor_motion',
        arguments: { session: CUA_SESSION, style: 'magnetic', timing: 'fitts', effects: { ripple: 'on', trail: 'off', glow: 'off', magnet: 'on' } },
      }, 15000).catch(() => {});
      return true;
    } catch {
      try { child.kill(); } catch { /* already gone */ }
      mcpChild = null;
      mcpReady = null;
      return false;
    }
  })();
  return mcpReady;
}

/** Fixed session label so cursor motion/config applies to Mark's session. */

export async function cuaCall(tool: string, args: Record<string, unknown>, timeoutMs = 20000): Promise<any> {
  const withSession: Record<string, unknown> = 'session' in args ? args : { ...args, session: CUA_SESSION };
  if (await ensureMcp()) {
    // Do not replay a failed or timed-out input call via the CLI: the driver
    // may have performed the action before the response was lost.
    const res = await mcpRpc('tools/call', { name: tool, arguments: withSession }, timeoutMs);
    const text = Array.isArray(res?.content) ? res.content.map((c: any) => c?.text || '').join('') : '';
    if (res?.isError) throw new Error(text || `CUA tool failed: ${tool}`);
    if (res?.structuredContent && typeof res.structuredContent === 'object') return res.structuredContent;
    const start = text.search(/[{[]/);
    if (start !== -1) {
      try { return JSON.parse(text.slice(start)); } catch { /* fall through */ }
    }
    if (text) return { raw: text };
    return res ?? {};
  }
  const { stdout } = await execCua(['call', tool, JSON.stringify(withSession)], timeoutMs);
  const start = stdout.search(/[{[]/);
  if (start === -1) return { raw: stdout.trim() };
  return JSON.parse(stdout.slice(start));
}

export interface CuaWindowInfo {
  pid: number;
  windowId: number;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
}

let windowCache: { at: number; win: CuaWindowInfo | null } = { at: 0, win: null };

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function parseWindow(raw: any): CuaWindowInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const pid = num(raw.pid);
  const windowId = num(raw.window_id ?? raw.windowId ?? raw.id);
  const b = (raw.bounds && typeof raw.bounds === 'object' ? raw.bounds : raw) as Record<string, unknown>;
  const x = num(b.x);
  const y = num(b.y);
  const width = num(b.width);
  const height = num(b.height);
  // Positive-ID gate: pid/window_id of 0 or negative (or a zero-size
  // window) is bogus daemon data, never a positively identified window.
  // OS-level input callers must fail closed on null here.
  if (
    pid === undefined || windowId === undefined ||
    !Number.isInteger(pid) || !Number.isInteger(windowId) ||
    pid > Number.MAX_SAFE_INTEGER || windowId > Number.MAX_SAFE_INTEGER ||
    pid <= 0 || windowId <= 0 ||
    x === undefined || y === undefined || width === undefined || height === undefined || width <= 0 || height <= 0
  ) {
    return null;
  }
  return { pid, windowId, x, y, width, height, title: typeof raw.title === 'string' ? raw.title : '' };
}

/** Find Mark's Chromium window via CUA (cached 10s; force to refresh). */
export async function findBrowserWindow(force = false): Promise<CuaWindowInfo | null> {
  if (!force && windowCache.win && Date.now() - windowCache.at < 10000) return windowCache.win;
  if (!(await cuaDaemonReady())) return null;
  try {
    const res = await cuaCall('list_windows', { app: 'chrom' }, 12000);
    const wins: any[] = Array.isArray(res?.windows) ? res.windows : [];
    const parsed = wins.map(parseWindow).filter(Boolean) as CuaWindowInfo[];
    // A pid/window-id pair listed twice with conflicting identity is
    // ambiguous (stale or spoofed daemon data): drop that pair entirely
    // rather than trusting whichever listing sorts first. Identical
    // duplicate listings dedupe to the single window they describe.
    const byId = new Map<string, CuaWindowInfo[]>();
    for (const w of parsed) {
      const key = w.pid + ':' + w.windowId;
      byId.set(key, [...(byId.get(key) || []), w]);
    }
    const candidates: CuaWindowInfo[] = [];
    for (const group of byId.values()) {
      const first = group[0];
      const unambiguous = group.every(
        (w) => w.title === first.title && w.x === first.x && w.y === first.y && w.width === first.width && w.height === first.height,
      );
      if (unambiguous) candidates.push(first);
    }
    // No parsed[0] guess: with no title signal at all, returning the first
    // listed window could target a terminal/chat window for OS input.
    // Fail closed (null) so callers fall back to page-scoped CDP input.
    const win =
      candidates.find((w) => /chrom/i.test(w.title)) ||
      candidates.find((w) => /example|google|about/i.test(w.title)) ||
      null;
    windowCache = { at: Date.now(), win };
    return win;
  } catch {
    windowCache = { at: Date.now(), win: null };
    return null;
  }
}

/**
 * Browser-chrome offset of the web viewport inside its window, measured
 * over CDP (read-only): window-local (winX, winY) = offset + viewport point.
 */
export async function getContentOrigin(cdpUrl: string): Promise<{ offsetX: number; offsetY: number; screenX: number; screenY: number } | null> {
  try {
    const res = await fetch(`${cdpUrl.replace(/\/+$/, '')}/json/list`, { signal: AbortSignal.timeout(4000) });
    const list = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
    const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) return null;
    return await new Promise<{ offsetX: number; offsetY: number; screenX: number; screenY: number } | null>((resolve) => {
      const ws = new WebSocket(page.webSocketDebuggerUrl!);
      let timer: ReturnType<typeof setTimeout>;
      const done = (v: { offsetX: number; offsetY: number; screenX: number; screenY: number } | null) => {
        clearTimeout(timer);
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        resolve(v);
      };
      timer = setTimeout(() => done(null), 4000);
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: '({ow: window.outerWidth, oh: window.outerHeight, iw: window.innerWidth, ih: window.innerHeight, sx: window.screenX, sy: window.screenY})',
              returnByValue: true,
            },
          })
        );
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg?.id !== 1) return;
          clearTimeout(timer);
          const v = msg?.result?.result?.value;
          if (v && [v.ow, v.oh, v.iw, v.ih].every((n) => typeof n === 'number' && Number.isFinite(n))) {
            done({
              offsetX: Math.max(0, Math.round((v.ow - v.iw) / 2)),
              offsetY: Math.max(0, Math.round(v.oh - v.ih)),
              screenX: typeof v.sx === 'number' ? v.sx : 0,
              screenY: typeof v.sy === 'number' ? v.sy : 0,
            } as any);
          } else {
            done(null);
          }
        } catch {
          done(null);
        }
      };
      ws.onerror = () => {
        clearTimeout(timer);
        done(null);
      };
    });
  } catch {
    return null;
  }
}

async function resolveWindowPoint(
  cdpUrl: string,
  vx: number,
  vy: number
): Promise<{ win: CuaWindowInfo; wx: number; wy: number; sx: number; sy: number } | null> {
  const win = await findBrowserWindow();
  if (!win) return null;
  const origin = await getContentOrigin(cdpUrl);
  if (!origin) return null;
  return {
    win,
    wx: Math.round(origin.offsetX + vx),
    wy: Math.round(origin.offsetY + vy),
    sx: Math.round(win.x + origin.offsetX + vx),
    sy: Math.round(win.y + origin.offsetY + vy),
  };
}

/* ------------------------------------------------------------------ */
/* OS-level input backend (ydotool uinput + wtype virtual keyboard).   */
/* Kernel-level events: indistinguishable from physical hardware.      */
/* ------------------------------------------------------------------ */

function execCmd(bin: string, args: string[], timeoutMs = 10000): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = err as Error & { stdout?: string; stderr?: string };
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

let osReady: boolean | null = null;

export async function osDriverReady(): Promise<boolean> {
  // OS absolute positioning via ydotool proved nonlinear/unreliable on
  // Niri/libinput (aspect-fitted touchpad range; grim-diff probes gave no
  // stable affine map). Keep it opt-in per machine via MARK_CURSOR_OS=1
  // with a measured MARK_CURSOR_CALIBRATION; default is CUA -> CDP.
  if (MODE === 'cdp' || process.env.MARK_CURSOR_OS !== '1') return false;
  if (osReady !== null) return osReady;
  try {
    await execCmd('ydotool', ['mousemove', '-a', '-x', '0', '-y', '0'], 5000);
    osReady = true;
  } catch {
    try {
      const child = spawn('ydotoold', [], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      await sleepMs(900);
      await execCmd('ydotool', ['mousemove', '-a', '-x', '0', '-y', '0'], 5000);
      osReady = true;
    } catch {
      osReady = false;
    }
  }
  return osReady;
}

/**
 * Window screen origin via grim pixel scan: bring the Chromium window
 * forward, capture the output, and find the first sustained dark
 * titlebar run in the top strip. CDP screenX/Y are 0 on Wayland and
 * Niri reports no tile view position, so this is the reliable origin.
 * Cached 60s; returns null when no plausible titlebar edge is found
 * (callers then fall back to CDP input instead of clicking blind).
 */
let grimOriginCache: { at: number; x: number; y: number } | null = null;

async function detectWindowOriginViaGrim(): Promise<{ x: number; y: number } | null> {
  if (grimOriginCache && Date.now() - grimOriginCache.at < 60000) return grimOriginCache;
  try {
    const win = await findBrowserWindow().catch(() => null);
    // Never guess from other apps' titlebars: without Mark's own browser
    // window identified, there is no safe OS-level origin.
    if (!win) return null;
    await cuaCall('bring_to_front', { pid: win.pid, window_id: win.windowId }, 8000).catch(() => {});
    await sleepMs(350);
    const tmp = `/tmp/mark-origin-${process.pid}.png`;
    await execCmd('grim', [tmp], 10000);
    const { stdout: dimOut } = await execCmd('identify', ['-format', '%w %h', tmp], 8000);
    const imgW = Number(dimOut.trim().split(/\s+/)[0]) || 1920;
    const { stdout } = await execCmd('convert', [tmp, '-crop', `${imgW}x34+0+10`, '+repage', 'txt:-'], 15000);
    const cols = new Map<number, { dark: number; total: number }>();
    for (const line of stdout.split('\n')) {
      const m = /^(\d+),(\d+): \((\d+),(\d+),(\d+)/.exec(line);
      if (!m) continue;
      const x = Number(m[1]);
      const r = Number(m[3]);
      const g = Number(m[4]);
      const b = Number(m[5]);
      const c = cols.get(x) || { dark: 0, total: 0 };
      c.total += 1;
      if (r < 55 && g < 55 && b < 65) c.dark += 1;
      cols.set(x, c);
    }
    if (cols.size === 0) return null;
    const maxX = Math.max(...cols.keys());
    // Collect every sustained dark-titlebar run, then pick the one whose
    // width matches Chromium's known tile width (other dark apps — Mark
    // itself, terminals — also have dark titlebars and must not win).
    const runs: Array<{ start: number; len: number }> = [];
    let runStart = -1;
    let runLen = 0;
    const flush = () => { if (runStart >= 0 && runLen >= 300) runs.push({ start: runStart, len: runLen }); };
    for (let x = 0; x <= maxX; x++) {
      const c = cols.get(x);
      const dark = Boolean(c && c.total > 0 && c.dark / c.total > 0.8);
      if (dark) {
        if (runStart < 0) { runStart = x; runLen = 1; } else { runLen += 1; }
      } else {
        flush();
        runStart = -1;
        runLen = 0;
      }
    }
    flush();
    if (runs.length === 0) return null;
    const expected = win.width > 0 ? win.width : 0;
    runs.sort((a, b) => Math.abs(a.len - expected) - Math.abs(b.len - expected));
    const best = runs[0];
    if (expected > 0 && Math.abs(best.len - expected) > 80) return null;
    grimOriginCache = { at: Date.now(), x: best.start, y: 0 };
    return grimOriginCache;
  } catch {
    return null;
  }
}

async function osScreenPoint(cdpUrl: string, vx: number, vy: number): Promise<{ sx: number; sy: number } | null> {
  const origin = await getContentOrigin(cdpUrl);
  if (!origin) return null;
  const grimOrigin = await detectWindowOriginViaGrim();
  if (!grimOrigin) return null;
  return { sx: Math.round(grimOrigin.x + origin.offsetX + vx), sy: Math.round(grimOrigin.y + origin.offsetY + vy) };
}

/**
 * ydotool absolute units on this compositor are HALF logical pixels
 * (HiDPI device range), with a small origin offset — measured by
 * Grim-diff probes: actual = 2*input + (41,25) at the cursor tip.
 * Override with MARK_CURSOR_CALIBRATION={"sx":2,"ox":41,"sy":2,"oy":25}.
 */
/**
 * Sanitise MARK_CURSOR_CALIBRATION field-by-field: a zero/negative scale
 * divides to Infinity or inverts OS coordinates (blind clicks at the wrong
 * place), and non-numeric offsets yield NaN device coords. Invalid fields
 * fall back to the measured defaults; valid fields still apply.
 */
export function parseCursorCalibration(raw: string | undefined): { sx: number; ox: number; sy: number; oy: number } {
  const dflt = { sx: 2, ox: 41, sy: 2, oy: 25 };
  if (!raw) return dflt;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return dflt;
    const rec = parsed as Record<string, unknown>;
    const offset = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    const scale = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
    return { sx: scale(rec.sx, dflt.sx), ox: offset(rec.ox, dflt.ox), sy: scale(rec.sy, dflt.sy), oy: offset(rec.oy, dflt.oy) };
  } catch { /* keep defaults */ return dflt; }
}

const CAL = parseCursorCalibration(process.env.MARK_CURSOR_CALIBRATION);

function toDeviceCoords(sx: number, sy: number): { x: number; y: number } {
  return {
    x: Math.max(0, Math.round((sx - CAL.ox) / CAL.sx)),
    y: Math.max(0, Math.round((sy - CAL.oy) / CAL.sy)),
  };
}

async function osMoveAbsolute(sx: number, sy: number): Promise<boolean> {
  const d = toDeviceCoords(sx, sy);
  if (!Number.isFinite(d.x) || !Number.isFinite(d.y) || !Number.isFinite(sx) || !Number.isFinite(sy)) return false;
  try {
    await execCmd('ydotool', ['mousemove', '-a', '-x', String(d.x), '-y', String(d.y)], 6000);
    return true;
  } catch {
    return false;
  }
}

/** Absolute move + physical click via ydotool (uinput). */
export async function osClickViewport(cdpUrl: string, vx: number, vy: number, count = 1): Promise<boolean> {
  if (!(await osDriverReady())) return false;
  const pt = await osScreenPoint(cdpUrl, vx, vy);
  if (!pt) return false;
  if (!(await osMoveAbsolute(pt.sx, pt.sy))) return false;
  await sleepMs(120);
  try {
    await execCmd('ydotool', ['click', '-r', String(Math.max(1, count)), '0x00'], 8000);
    return true;
  } catch {
    throw new Error('Click may have been delivered; inspect the page before retrying');
  }
}

/** Type text via wtype (Wayland virtual keyboard protocol). */
export async function osTypeText(text: string): Promise<boolean> {
  if (!(await osDriverReady())) return false;
  // wtype types into the focused window: never use it without a positively
  // identified Mark browser window (fresh lookup, no stale cache). Callers
  // fall back to page-scoped CDP key events on false.
  const win = await findBrowserWindow(true).catch(() => null);
  if (!win) return false;
  try {
    await execCmd('wtype', ['-d', '45', '--', text], 30000);
    return true;
  } catch {
    throw new Error('Text may have been delivered; inspect the page before retrying');
  }
}

/** Scroll via ydotool wheel buttons (4=up, 5=down) after an absolute move. */
export async function osScrollViewport(cdpUrl: string, vx: number, vy: number, deltaY: number): Promise<boolean> {
  if (deltaY === 0) return true;
  if (!(await osDriverReady())) return false;
  const pt = await osScreenPoint(cdpUrl, vx, vy);
  if (!pt) return false;
  if (!(await osMoveAbsolute(pt.sx, pt.sy))) return false;
  const repeats = Math.max(1, Math.min(12, Math.round(Math.abs(deltaY) / 120)));
  const btn = deltaY >= 0 ? '0x05' : '0x04';
  try {
    for (let i = 0; i < repeats; i++) {
      await execCmd('ydotool', ['click', btn], 6000);
      await sleepMs(55);
    }
    return true;
  } catch {
    throw new Error('Scroll may have been delivered; inspect the page before retrying');
  }
}

/** Move the REAL OS pointer to a viewport point (desktop-scope CUA move). */
export async function cuaMoveRealPointer(cdpUrl: string, vx: number, vy: number): Promise<boolean> {
  const win = await findBrowserWindow().catch(() => null);
  if (!win) return false;
  if (await osDriverReady()) {
    const sp = await osScreenPoint(cdpUrl, vx, vy).catch(() => null);
    if (sp && (await osMoveAbsolute(sp.sx, sp.sy))) return true;
  }
  if (!(await cuaDaemonReady())) return false;
  const pt = await resolveWindowPoint(cdpUrl, vx, vy);
  if (!pt) return false;
  try {
    await cuaCall('move_cursor', { scope: 'desktop', target: { kind: 'desktop', display_id: 'primary' }, x: pt.sx, y: pt.sy }, 8000);
    return true;
  } catch {
    return false;
  }
}

/** Move CUA's synthetic agent-cursor overlay to a viewport point. */
export async function cuaMoveSyntheticCursor(cdpUrl: string, vx: number, vy: number): Promise<boolean> {
  if (!(await cuaDaemonReady())) return false;
  const pt = await resolveWindowPoint(cdpUrl, vx, vy);
  if (!pt) return false;
  try {
    await cuaCall(
      'move_cursor',
      { scope: 'window', target: { kind: 'window', pid: pt.win.pid, window_id: pt.win.windowId }, x: pt.sx, y: pt.sy },
      8000
    );
    return true;
  } catch {
    return false;
  }
}

/** Physical click at a viewport point via CUA X11 delivery. */
export async function cuaClickViewport(cdpUrl: string, vx: number, vy: number, count = 1): Promise<boolean> {
  // OS-level ydotool clicks first when explicitly enabled (MARK_CURSOR_OS=1):
  // CUA pixel clicks can report success while silently no-oping on Niri.
  if (await osDriverReady()) {
    const osWin = await findBrowserWindow().catch(() => null);
    if (osWin) return osClickViewport(cdpUrl, vx, vy, count);
  }
  // CUA pixel clicks report success but silently no-op on Niri (no attested
  // capture): verified against the reCAPTCHA widget (no state change).
  // Opt-in only (MARK_CUA_CLICK=1); callers fall back to CDP presses.
  if (process.env.MARK_CUA_CLICK !== '1') return false;
  const winGate = await findBrowserWindow().catch(() => null);
  if (!winGate) return false;
  if (!(await cuaDaemonReady())) return osClickViewport(cdpUrl, vx, vy, count);
  let pt = await resolveWindowPoint(cdpUrl, vx, vy);
  if (!pt) {
    pt = await resolveWindowPoint(cdpUrl, vx, vy).catch(() => null);
  }
  if (!pt) return osClickViewport(cdpUrl, vx, vy, count);
  try {
    await cuaCall('click', { pid: pt.win.pid, window_id: pt.win.windowId, x: pt.wx, y: pt.wy, count, button: 'left' }, 15000);
    return true;
  } catch {
    windowCache = { at: 0, win: null };
    throw new Error('Click may have been delivered; inspect the page before retrying');
  }
}

/** Type text via CUA XSendEvent into the browser window (chunked by caller for rhythm). */
export async function cuaTypeText(cdpUrl: string, text: string): Promise<boolean> {
  // Window-targeted XSendEvent typing ONLY. The wtype/OS fallback types into
  // whatever window has focus (could be the user's chat app) — never use it
  // without positive identification of Mark's own browser window, and even
  // then CUA's targeted delivery is the safe route. No window -> false, and
  // callers fall back to page-scoped CDP key events.
  if (process.env.MARK_CUA_TYPE !== '1') return false;
  if (!(await cuaDaemonReady())) return false;
  // Fresh identification before typing: a cached window-id from up to 10s
  // ago could have been closed and reused by another app meanwhile.
  const win = await findBrowserWindow(true).catch(() => null);
  if (!win) return false;
  try {
    await cuaCall('type_text', { pid: win.pid, window_id: win.windowId, text }, 30000);
    return true;
  } catch {
    throw new Error('Text may have been delivered; inspect the page before retrying');
  }
}

/** Press one key (CUA key names: enter, tab, escape, space, backspace...) via XSendEvent. */
export async function cuaPressKey(cdpUrl: string, key: string, modifiers: string[] = []): Promise<boolean> {
  if (!(await cuaDaemonReady())) return false;
  // Fresh identification before key delivery (see cuaTypeText).
  const win = await findBrowserWindow(true);
  if (!win) return false;
  try {
    await cuaCall('press_key', { pid: win.pid, window_id: win.windowId, key, modifiers }, 12000);
    return true;
  } catch {
    throw new Error('Key press may have been delivered; inspect the page before retrying');
  }
}

/** Scroll at a viewport point via CUA X11 Button4/5 delivery. */
export async function cuaScrollViewport(cdpUrl: string, vx: number, vy: number, deltaY: number): Promise<boolean> {
  if (deltaY === 0) return true;
  const winGate = await findBrowserWindow().catch(() => null);
  if (!winGate) return false;
  if (!(await cuaDaemonReady())) return osScrollViewport(cdpUrl, vx, vy, deltaY);
  const pt = await resolveWindowPoint(cdpUrl, vx, vy);
  if (!pt) return osScrollViewport(cdpUrl, vx, vy, deltaY);
  try {
    await cuaCall(
      'scroll',
      {
        pid: pt.win.pid,
        window_id: pt.win.windowId,
        x: pt.wx,
        y: pt.wy,
        direction: deltaY >= 0 ? 'down' : 'up',
        amount: Math.max(1, Math.round(Math.abs(deltaY) / 120)),
      },
      12000
    );
    return true;
  } catch {
    throw new Error('Scroll may have been delivered; inspect the page before retrying');
  }
}

/** Invalidate cached daemon/window state (e.g. after browser relaunch). */
export function resetCursorDriverCache(): void {
  windowCache = { at: 0, win: null };
  grimOriginCache = null;
  // Also clear the forever-cached readiness probes: without this a daemon /
  // ydotool that was absent at first probe stays "unavailable" until server
  // restart even after it is installed or started.
  daemonReady = null;
  osReady = null;
}