import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Wire-compatibility integration test:
 *   runCuaDriver (real, unmocked spawn) -> backend/mark_cua.py (real copy)
 *   -> synthetic adapters in a temporary backend dir.
 *
 * No real input, screen capture, desktop action, or user profile is ever
 * touched: synthetic adapters only echo canned results and record the
 * payloads they receive. The one real-adapter invocation is
 * `mark_cua.py --check` (capability discovery only).
 *
 * The driver allowlists the child env (session basics + per-spawn
 * attestation secret), so fixture control flows through baked-in constants
 * in the generated adapter file and a record file beside it; the probe pid
 * is the adapter's parent pid (the Node test worker, registered managed).
 * Preferences/abort are faked (same pattern as cuaDriver.test.ts); spawn,
 * backendPath env resolution, dispatcher, and signing are all real.
 */

const h = vi.hoisted(() => ({
  prefs: { hostControlAllowed: true } as { hostControlAllowed?: unknown },
  aborted: false,
}));

vi.mock('../server/db', () => ({
  getPreferences: () => h.prefs,
}));

vi.mock('../server/computerUse', () => ({
  isComputerUseAborted: () => h.aborted,
}));

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_BACKEND = path.join(REPO_ROOT, 'backend');
const ENV_KEYS = ['MARK_BACKEND_DIR', 'MARK_PYTHON_BIN', 'MARK_CUA_SYNTHETIC_PID'];
// The dispatcher stamps the platform it selected on this host; the
// synthetic label is proven by per-platform action exclusions and by the
// record envelope the synthetic adapter writes.
const HOST_PLATFORM = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';

function findPythonBin(): string {
  const candidates = [
    path.join(REAL_BACKEND, '.venv', 'bin', 'python'),
    path.join(REAL_BACKEND, '.venv', 'Scripts', 'python.exe'),
    '/usr/bin/python3',
    '/usr/local/bin/python3',
    '/bin/python3',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python3';
}

interface SyntheticOptions {
  windowId?: string;
  failAction?: string;
  failCode?: string;
  probeFail?: boolean;
}

function syntheticAdapterSource(platform: string, opts: SyntheticOptions = {}): string {
  const source = String.raw`import hashlib
import hmac
import json
import os
import time

PLATFORM = "__PLATFORM__"
WINDOW_ID = __WINDOW_ID__
FAIL_ACTION = __FAIL_ACTION__
FAIL_CODE = __FAIL_CODE__
PROBE_FAIL = __PROBE_FAIL__
ACTIONS_BY_PLATFORM = {
    "linux": ["screenshot", "ocr_screen", "active_window", "list_windows", "list_workspaces", "move", "click", "double_click", "type", "key", "scroll"],
    "windows": ["screenshot", "active_window", "list_windows", "move", "click", "double_click", "type", "key", "scroll"],
    "macos": ["screenshot", "ocr_screen", "active_window", "list_windows", "move", "click", "double_click", "type", "key", "scroll"],
}

def canonical(signed):
    raw = json.dumps(signed, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    bs = chr(92)
    out = []
    for ch in raw:
        code = ord(ch)
        if code <= 0x7F:
            out.append(ch)
        elif code <= 0xFFFF:
            out.append(bs + "u%04x" % code)
        else:
            v = code - 0x10000
            out.append(bs + "u%04x" % (0xD800 + (v >> 10)))
            out.append(bs + "u%04x" % (0xDC00 + (v & 0x3FF)))
    return "".join(out).encode("ascii")

def capabilities():
    return {"ok": True, "platform": PLATFORM, "actions": ACTIONS_BY_PLATFORM[PLATFORM] + ["launch_app", "focus_window"], "tools": {"synthetic": True}}

def record(payload):
    try:
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "synthetic-record.jsonl")
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"platform": PLATFORM, "payload": payload}, ensure_ascii=False) + "\n")
    except Exception:
        pass

def verify(payload):
    att = payload.get("targetAttestation") or {}
    secret = (os.environ.get("MARK_CUA_ATTESTATION_SECRET") or "").encode()
    signed = {k: att.get(k) for k in ("v", "action", "windowId", "pid", "nonce", "exp")}
    try:
        expected = hmac.new(secret, canonical(signed), hashlib.sha256).hexdigest()
    except Exception:
        expected = ""
    exp = att.get("exp")
    return {
        "attestationValid": bool(expected) and expected == str(att.get("sig") or "").lower(),
        "topLevelMatches": payload.get("windowId") == att.get("windowId") and payload.get("pid") == att.get("pid"),
        "expSecondsFromNow": (exp - int(time.time())) if isinstance(exp, int) else None,
    }

def perform(payload):
    record(payload)
    action = str(payload.get("action") or "")
    if FAIL_ACTION == action:
        out = {"ok": False, "error": "synthetic failure", "status": 502}
        if FAIL_CODE:
            out["code"] = FAIL_CODE
        return out
    if payload.get("hostControlAllowed") is not True:
        return {"ok": False, "code": "HOST_CONTROL_DISABLED", "status": 403, "error": "disabled"}
    if action == "capabilities":
        return capabilities()
    wid = WINDOW_ID or ("win-" + PLATFORM + "-1")
    pid = os.getppid()
    window = {"windowId": wid, "pid": pid, "title": "Synthetic"}
    if action == "active_window":
        if PROBE_FAIL:
            return {"ok": False, "error": "synthetic probe failure", "status": 503}
        return {"ok": True, "action": action, "data": window}
    if action == "list_windows":
        data = [window] if PLATFORM == "linux" else {"windows": [window]}
        return {"ok": True, "action": action, "data": data}
    if action == "list_workspaces":
        return {"ok": True, "action": action, "data": []}
    if action == "screenshot":
        return {"ok": True, "action": action, "data": {"mimeType": "image/png", "width": 1, "height": 1, "bytes": 4, "imageBase64": "AAAA"}}
    if action == "ocr_screen":
        return {"ok": True, "action": action, "data": {"totalTokens": 0, "matches": []}}
    if action in ("move", "click", "double_click", "type", "key", "scroll"):
        data = verify(payload)
        data["keys"] = sorted(payload.keys())
        if action == "type":
            data["textLength"] = len(str(payload.get("text") or ""))
        if action == "scroll":
            data["dy"] = payload.get("dy")
            data["dx"] = payload.get("dx")
            data["x"] = payload.get("x")
            data["y"] = payload.get("y")
        return {"ok": True, "action": action, "data": data}
    return {"ok": False, "error": "unknown synthetic action", "status": 400}
`;
  const pyLiteral = (value: string | undefined): string =>
    value === undefined ? 'None' : JSON.stringify(value);
  return source
    .replaceAll('__PLATFORM__', platform)
    .replaceAll('__WINDOW_ID__', pyLiteral(opts.windowId))
    .replaceAll('__FAIL_ACTION__', pyLiteral(opts.failAction))
    .replaceAll('__FAIL_CODE__', pyLiteral(opts.failCode))
    .replaceAll('__PROBE_FAIL__', opts.probeFail ? 'True' : 'False');
}

type Driver = typeof import('../server/cuaDriver');
let driver: Driver;
let tmpRoot = '';
let tmpBackend = '';
let recordPath = '';
let pythonBin = '';
const savedEnv = new Map<string, string | undefined>();

function useSynthetic(platform: string, opts: SyntheticOptions = {}) {
  // Same-size rewrites within one second can hit stale .pyc bytecode
  // (CPython validates by source mtime-in-seconds + size); force recompiles.
  fs.rmSync(path.join(tmpBackend, '__pycache__'), { recursive: true, force: true });
  const source = syntheticAdapterSource(platform, opts);
  // Write every adapter filename: the host dispatcher's module choice is
  // by sys.platform, and the driver env allowlist strips fixture vars, so
  // the synthetic content itself (not env) selects the simulated platform.
  for (const name of ['linux', 'windows', 'macos']) {
    fs.writeFileSync(path.join(tmpBackend, `mark_cua_${name}.py`), source);
  }
  fs.writeFileSync(recordPath, '');
}

function resetBackendEnv() {
  process.env.MARK_BACKEND_DIR = tmpBackend;
  process.env.MARK_PYTHON_BIN = pythonBin;
  delete process.env.MARK_CUA_SYNTHETIC_PID;
}

async function loadDriver(): Promise<Driver> {
  vi.resetModules();
  const fresh = await import('../server/cuaDriver');
  fresh.registerManagedCuaProcess(process.pid);
  return fresh;
}

function readRecords(): Array<{ platform: string; payload: Record<string, any> }> {
  if (!fs.existsSync(recordPath)) return [];
  return fs.readFileSync(recordPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function recordsFor(action: string) {
  return readRecords().filter((r) => r.payload.action === action);
}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  pythonBin = findPythonBin();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-cua-wire-'));
  tmpBackend = path.join(tmpRoot, 'backend');
  fs.mkdirSync(tmpBackend, { recursive: true });
  fs.copyFileSync(path.join(REAL_BACKEND, 'mark_cua.py'), path.join(tmpBackend, 'mark_cua.py'));
  recordPath = path.join(tmpBackend, 'synthetic-record.jsonl');
});

afterAll(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  h.prefs = { hostControlAllowed: true };
  h.aborted = false;
  resetBackendEnv();
  useSynthetic('linux');
  driver = await loadDriver();
});

describe('real dispatcher --check (capability discovery only)', () => {
  it('emits one JSON object with capabilities shape', () => {
    const env = { ...process.env };
    for (const key of ENV_KEYS) delete env[key];
    const res = spawnSync(pythonBin, [path.join(REAL_BACKEND, 'mark_cua.py'), '--check'], {
      env, encoding: 'utf8', timeout: 20000, cwd: REPO_ROOT,
    });
    expect(res.error).toBeUndefined();
    expect(res.status).toBe(0);
    const lines = String(res.stdout).trim().split('\n').filter((l) => l.trim().length > 0);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]);
    expect(parsed.action).toBe('capabilities');
    expect(typeof parsed.ok).toBe('boolean');
    expect(['linux', 'windows', 'macos']).toContain(parsed.platform);
    if (parsed.ok) expect(parsed.actions).toContain('capabilities');
  }, 30000);
});

for (const platform of ['linux', 'windows', 'macos'] as const) {
  describe(`Node -> dispatcher -> synthetic ${platform} adapter`, () => {
    it('capabilities are filtered to the unified set for this platform', async () => {
      useSynthetic(platform);
      const res = await driver.runCuaDriver({ action: 'capabilities' });
      expect(res.ok).toBe(true);
      expect(res.platform).toBe(HOST_PLATFORM);
      const actions = res.actions as string[];
      expect(actions).toContain('capabilities');
      expect(actions).toContain('screenshot');
      expect(actions).toContain('active_window');
      expect(actions).not.toContain('launch_app');
      expect(actions).not.toContain('focus_window');
      // The driver additionally drops unverifiable claims (type/key without
      // a managed editor, pixel actions on Wayland) host-side; dispatcher
      // filtering is proven by launch/focus never reaching the result and
      // by the platform-specific exclusions below.
      if (platform === 'windows') {
        expect(actions).not.toContain('ocr_screen');
        expect(actions).not.toContain('list_workspaces');
      } else if (platform === 'macos') {
        expect(actions).not.toContain('list_workspaces');
      } else {
        expect(actions).toContain('ocr_screen');
        expect(actions).toContain('list_workspaces');
      }
    }, 30000);

    it('non-mutating wire carries no attestation or window identity', async () => {
      useSynthetic(platform);
      const shot = await driver.runCuaDriver({
        action: 'screenshot', region: { x: 0, y: 0, width: 10, height: 10 },
      });
      expect(shot.ok).toBe(true);
      expect((shot.data as any).mimeType).toBe('image/png');
      expect(recordsFor('screenshot').at(-1)?.platform).toBe(platform);
      const wire = recordsFor('screenshot').at(-1)?.payload ?? {};
      expect(Object.keys(wire).sort()).toEqual(['action', 'hostControlAllowed', 'mode', 'region']);
      expect(wire).not.toHaveProperty('targetAttestation');
      expect(wire).not.toHaveProperty('windowId');
      expect(wire).not.toHaveProperty('pid');

      const active = await driver.runCuaDriver({ action: 'active_window' });
      expect(active.ok).toBe(true);
      expect((active.data as any).windowId).toBe(`win-${platform}-1`);
      expect((active.data as any).pid).toBe(process.pid);

      const list = await driver.runCuaDriver({ action: 'list_windows' });
      expect(list.ok).toBe(true);
    }, 30000);

    it('click delivers a verified attestation with forwarded identity', async () => {
      useSynthetic(platform);
      const res = await driver.runCuaDriver({ action: 'click', x: 10, y: 20, button: 'right' });
      expect(res.ok).toBe(true);
      expect((res.data as any).attestationValid).toBe(true);
      expect((res.data as any).topLevelMatches).toBe(true);

      expect(recordsFor('click').at(-1)?.platform).toBe(platform);
      const wire = recordsFor('click').at(-1)?.payload ?? {};
      expect(Object.keys(wire).sort()).toEqual([
        'action', 'button', 'hostControlAllowed', 'mode', 'pid', 'targetAttestation', 'windowId', 'x', 'y',
      ]);
      expect(wire.windowId).toBe(`win-${platform}-1`);
      expect(wire.pid).toBe(process.pid);
      const att = wire.targetAttestation;
      expect(Object.keys(att).sort()).toEqual(['action', 'exp', 'nonce', 'pid', 'sig', 'v', 'windowId']);
      expect(att).toMatchObject({ v: 1, action: 'click', windowId: `win-${platform}-1`, pid: process.pid });
      const ttl = att.exp - Math.floor(Date.now() / 1000);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(31);
    }, 30000);

    it('type carries unicode text end to end', async () => {
      useSynthetic(platform);
      const res = await driver.runCuaDriver({ action: 'type', text: 'héllo 😀' });
      expect(res.ok).toBe(true);
      expect((res.data as any).attestationValid).toBe(true);
      expect((res.data as any).textLength).toBe(7);
    }, 30000);
  });
}

describe('wire compatibility regressions (linux synthetic)', () => {
  it('server env beyond the allowlist does not reach the adapter child', async () => {
    useSynthetic('linux');
    process.env.MARK_CUA_SYNTHETIC_PID = '999999999';
    const caps = await driver.runCuaDriver({ action: 'capabilities' });
    expect(caps.platform).toBe('linux');
    const click = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(click.ok).toBe(true);
    expect(recordsFor('click').at(-1)?.payload.pid).toBe(process.pid);
  }, 30000);

  it('remaining actions wire through with attestation', async () => {
    useSynthetic('linux');
    for (const payload of [
      { action: 'ocr_screen' },
      { action: 'list_workspaces' },
      { action: 'move', x: 3, y: 4 },
      { action: 'key', key: 'Return' },
      { action: 'double_click', x: 1, y: 2 },
    ] as const) {
      const res = await driver.runCuaDriver({ ...payload });
      if (!res.ok) throw new Error(JSON.stringify({ payload, res }).slice(0, 500));
    }
    const scroll = await driver.runCuaDriver({ action: 'scroll', dy: -3, x: 5, y: 6 });
    expect(scroll.ok).toBe(true);
    expect((scroll.data as any).dy).toBe(-3);
    expect((scroll.data as any).x).toBe(5);
    expect((scroll.data as any).y).toBe(6);
    expect((scroll.data as any).attestationValid).toBe(true);
  }, 60000);

  it('fractional coordinates are rejected by the dispatcher before perform', async () => {
    useSynthetic('linux');
    const res = await driver.runCuaDriver({ action: 'click', x: 10.5, y: 20 });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('INVALID_PAYLOAD');
    expect(recordsFor('click')).toHaveLength(0);
    expect(recordsFor('active_window').length).toBeGreaterThan(0);
  }, 30000);

  it('attestation encoding survives DEL, unicode, and astral window ids', async () => {
    useSynthetic('linux', { windowId: 'win\u007f-ü-😀' });
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res.ok).toBe(true);
    expect((res.data as any).attestationValid).toBe(true);
    expect(recordsFor('click').at(-1)?.payload.windowId).toBe('win\u007f-ü-😀');
  }, 30000);

  it('probe failure refuses delivery with target_unverified', async () => {
    useSynthetic('linux', { probeFail: true });
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('target_unverified');
    expect(recordsFor('click')).toHaveLength(0);
  }, 30000);

  it('adapter failure codes and statuses pass through normalized', async () => {
    useSynthetic('linux', { failAction: 'list_windows' });
    const failed = await driver.runCuaDriver({ action: 'list_windows' });
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('PLATFORM_ERROR');
    expect((failed as any).status).toBe(502);

    useSynthetic('linux', { failAction: 'screenshot', failCode: 'TARGET_NOT_FOUND' });
    const coded = await driver.runCuaDriver({ action: 'screenshot' });
    expect(coded.ok).toBe(false);
    expect(coded.code).toBe('TARGET_NOT_FOUND');
  }, 30000);

  it('host gate blocks spawns but not capabilities', async () => {
    useSynthetic('linux');
    h.prefs = { hostControlAllowed: false };
    const shot = await driver.runCuaDriver({ action: 'screenshot' });
    expect(shot.ok).toBe(false);
    expect(shot.code).toBe('host_control_disabled');
    expect(readRecords()).toHaveLength(0);
    const caps = await driver.runCuaDriver({ action: 'capabilities' });
    expect(caps.ok).toBe(true);
    expect(caps.platform).toBe('linux');
  }, 30000);
});