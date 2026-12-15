import { EventEmitter } from 'node:events';
import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Isolated tests for server/cuaDriver.ts: the adapter process, backendPath,
 * preferences and the computer-use abort flag are all faked. The only real
 * OS interaction is registering this test process's own pid (via /proc or ps)
 * to exercise managed-window verification — no adapter, input, or capture
 * ever runs.
 */

const h = vi.hoisted(() => ({
  prefs: { hostControlAllowed: true } as { hostControlAllowed?: unknown },
  aborted: false,
  fakeExecutables: new Set<string>(),
  candidatePaths: new Set<string>(),
  spawns: [] as Array<{
    cmd: string;
    args: string[];
    shell?: unknown;
    env: Record<string, string | undefined>;
    wire: Record<string, any> | null;
    child: any;
  }>,
  responder: null as null | ((wire: Record<string, any>, child: any) => void),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: { env?: Record<string, string | undefined>; shell?: unknown }) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = process.pid;
      child.unref = vi.fn(() => {});
      const record = { cmd, args, shell: opts?.shell, env: opts?.env ?? {}, wire: null as Record<string, any> | null, child };
      h.spawns.push(record);
      child.kill = vi.fn(() => true);
      child.stdin = new EventEmitter();
      child.stdin.write = (data: string) => {
        record.wire = JSON.parse(String(data));
        h.responder?.(record.wire, child);
        return true;
      };
      child.stdin.end = () => {};
      return child;
    },
    execFileSync: () => { throw new Error('ps unavailable in fake'); },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual: any = await importOriginal<any>();
  return {
    ...actual,
    existsSync: (p: any, ...rest: any[]) =>
      h.candidatePaths.has(String(p)) ? h.fakeExecutables.has(String(p)) : actual.existsSync(p, ...rest),
  };
});

vi.mock('../server/backendPath', () => ({
  getBackendPythonBin: () => '/fake/backend/python',
  requireBackendPythonBin: () => '/fake/backend/python',
  requireBackendScript: (name: string) => '/fake/backend/' + name,
}));

vi.mock('../server/db', () => ({
  getPreferences: () => h.prefs,
}));

vi.mock('../server/computerUse', () => ({
  isComputerUseAborted: () => h.aborted,
}));

function respond(child: any, obj: unknown, code = 0) {
  child.stdout.emit('data', Buffer.from(JSON.stringify(obj)));
  child.emit('close', code, null);
}

function defaultResponder(wire: Record<string, any>, child: any) {
  if (wire.action === 'active_window') {
    respond(child, { ok: true, data: { windowId: 'win-1', pid: process.pid, title: 'Mark' } });
  } else {
    respond(child, { ok: true, action: wire.action, data: { done: true } });
  }
}

type Driver = typeof import('../server/cuaDriver');
let driver: Driver;

beforeEach(async () => {
  vi.resetModules();
  h.prefs = { hostControlAllowed: true };
  h.aborted = false;
  h.spawns = [];
  h.fakeExecutables = new Set<string>();
  h.responder = defaultResponder;
  driver = await import('../server/cuaDriver');
  for (const list of Object.values(driver.MANAGED_EDITOR_CANDIDATES)) {
    for (const c of list) h.candidatePaths.add(c.executable);
  }
  // Scratch-runtime probes are authoritative-fake too: unavailable unless a
  // test enables them via enableScratch(), regardless of the host.
  for (const p of [
    '/usr/bin/python3', '/fake/backend/python',
    '/usr/lib/python3.14/site-packages/PyQt6', '/usr/lib/python3/dist-packages/PyQt6',
    '/usr/local/lib/python3.14/site-packages/PyQt6', '/usr/local/lib/python3/dist-packages/PyQt6',
    '/usr/lib/x86_64-linux-gnu/libtk8.6.so', '/usr/lib/aarch64-linux-gnu/libtk8.6.so',
    '/usr/lib/libtk8.6.so', '/usr/local/lib/libtk8.6.so',
  ]) h.candidatePaths.add(p);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function lastWire() {
  return h.spawns[h.spawns.length - 1]?.wire;
}

function expectedSig(secret: string, att: Record<string, any>): string {
  const canonical = JSON.stringify({
    action: att.action,
    exp: att.exp,
    nonce: att.nonce,
    pid: att.pid,
    v: att.v,
    windowId: att.windowId,
  });
  return createHmac('sha256', Buffer.from(secret, 'utf8')).update(canonical, 'ascii').digest('hex');
}

describe('runCuaDriver gates and allowlist', () => {
  it('exempts capabilities from hostControlAllowed and abort gates', async () => {
    h.prefs = { hostControlAllowed: false };
    h.aborted = true;
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res.ok).toBe(true);
    expect(h.spawns).toHaveLength(1);
    expect(lastWire()).toMatchObject({ mode: 'host', action: 'capabilities', hostControlAllowed: false });
    expect(h.spawns[0].cmd).toBe('/fake/backend/python');
    expect(h.spawns[0].args).toEqual(['/fake/backend/mark_cua.py', '--stdin']);
  });

  it.each(['screenshot', 'list_windows', 'click'])(
    'blocks %s with no spawn when hostControlAllowed is not true',
    async (action) => {
      h.prefs = { hostControlAllowed: false };
      const res = await driver.runCuaDriver({ action, x: 1, y: 2 });
      expect(res).toMatchObject({ ok: false, code: 'host_control_disabled' });
      expect(h.spawns).toHaveLength(0);
      h.prefs = { hostControlAllowed: undefined };
      const res2 = await driver.runCuaDriver({ action, x: 1, y: 2 });
      expect(res2).toMatchObject({ ok: false, code: 'host_control_disabled' });
      expect(h.spawns).toHaveLength(0);
    },
  );

  it('blocks every non-capabilities action when computer use is aborted', async () => {
    h.aborted = true;
    const res = await driver.runCuaDriver({ action: 'screenshot' });
    expect(res).toMatchObject({ ok: false, code: 'computer_use_aborted' });
    expect(h.spawns).toHaveLength(0);
  });

  it.each(['launch_app', 'focus_window', 'close_window', 'browser_action', 'run_command', ''])(
    'rejects non-allowlisted action %j without spawning',
    async (action) => {
      const res = await driver.runCuaDriver({ action, command: 'evil' });
      expect(res).toMatchObject({ ok: false, code: 'unsupported_action' });
      expect(h.spawns).toHaveLength(0);
    },
  );

  it('returns aborted without spawning when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await driver.runCuaDriver({ action: 'capabilities' }, controller.signal);
    expect(res).toMatchObject({ ok: false, code: 'aborted' });
    expect(h.spawns).toHaveLength(0);
  });
});

describe('runCuaDriver argument validation', () => {
  it.each([
    [{ action: 'click', x: 1 }, 'missing y'],
    [{ action: 'click', x: '1', y: 2 }, 'string x'],
    [{ action: 'click', x: 1, y: 2, button: 'side' }, 'bad button'],
    [{ action: 'type', text: 42 }, 'non-string text'],
    [{ action: 'type', text: '' }, 'empty text'],
    [{ action: 'key', key: '' }, 'empty key'],
    [{ action: 'scroll' }, 'scroll without dx/dy'],
    [{ action: 'scroll', dy: 'down' }, 'string dy'],
    [{ action: 'move', x: Number.NaN, y: 1 }, 'NaN x'],
    [{ action: 'key', key: 'ctrl+q' }, 'unsafe ctrl+q'],
    [{ action: 'key', key: 'alt+f4' }, 'unsafe alt+f4'],
    [{ action: 'key', key: 'cmd+w' }, 'unsafe cmd+w'],
    [{ action: 'key', key: 'ctrl+s' }, 'save dialog chord'],
    [{ action: 'key', key: 'alt+f' }, 'menu accelerator'],
    [{ action: 'key', key: 'f1' }, 'function key'],
    [{ action: 'key', key: 'meta+shift+t' }, 'global terminal chord'],
    [{ action: 'type', text: 'bad\u001b[0m text' }, 'escape sequence in text'],
  ])('rejects invalid args %j (%s) without spawning, even before probing', async (payload) => {
    const res = await driver.runCuaDriver(payload as any);
    expect(res).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(h.spawns).toHaveLength(0);
  });

  it('rejects a malformed screenshot region', async () => {
    const res = await driver.runCuaDriver({ action: 'screenshot', region: { x: 0, y: 0, width: 0, height: 10 } });
    expect(res).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(h.spawns).toHaveLength(0);
  });
});

describe('runCuaDriver mutating actions and attestation', () => {
  beforeEach(() => {
    expect(driver.registerManagedCuaProcess(process.pid)).toBe(true);
  });
  afterEach(() => {
    driver.unregisterManagedCuaProcess(process.pid);
  });

  it('probes active_window, verifies the managed pid, and signs a fresh attestation', async () => {
    const res = await driver.runCuaDriver({ action: 'click', x: 10, y: 20, button: 'right' });
    expect(res.ok).toBe(true);
    expect(h.spawns).toHaveLength(2);
    expect(h.spawns[0].wire).toEqual({ mode: 'host', action: 'active_window', hostControlAllowed: true });

    const wire = lastWire()!;
    expect(wire).toMatchObject({ mode: 'host', action: 'click', hostControlAllowed: true, x: 10, y: 20, button: 'right' });
    const att = wire.targetAttestation;
    expect(att).toMatchObject({ v: 1, action: 'click', windowId: 'win-1', pid: process.pid });
    expect(typeof att.nonce).toBe('string');
    expect(att.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(Number.isInteger(att.exp)).toBe(true);
    const nowSec = Math.floor(Date.now() / 1000);
    expect(att.exp - nowSec).toBeGreaterThan(0);
    expect(att.exp - nowSec).toBeLessThanOrEqual(30);
    expect(att.sig).toMatch(/^[0-9a-f]{64}$/);

    const mutationSecret = h.spawns[1].env.MARK_CUA_ATTESTATION_SECRET!;
    const probeSecret = h.spawns[0].env.MARK_CUA_ATTESTATION_SECRET!;
    expect(mutationSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(probeSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(mutationSecret).not.toBe(probeSecret);
    expect(expectedSig(mutationSecret, att)).toBe(att.sig);
    expect(expectedSig(probeSecret, att)).not.toBe(att.sig);
  });

  it('never trusts supplied auth, target identity, or command fields', async () => {
    const res = await driver.runCuaDriver({
      action: 'type',
      text: 'hello',
      mode: 'microvm',
      hostControlAllowed: false,
      targetAttestation: { v: 1, action: 'type', windowId: 'forged', pid: 1, nonce: 'x', exp: 9999999999, sig: 'forged' },
      windowId: 'forged-window',
      pid: 4242,
      command: 'rm -rf /',
      appCommand: 'evil-app',
      windowTitle: 'Mark',
      token: 'secret',
    });
    expect(res.ok).toBe(true);
    const wire = lastWire()!;
    expect(Object.keys(wire).sort()).toEqual(['action', 'hostControlAllowed', 'mode', 'targetAttestation', 'text']);
    expect(wire).toMatchObject({ mode: 'host', action: 'type', hostControlAllowed: true, text: 'hello' });
    expect(wire.targetAttestation).toMatchObject({ windowId: 'win-1', pid: process.pid });
    expect(wire.targetAttestation.sig).not.toBe('forged');
    expect(JSON.stringify(wire)).not.toContain('rm -rf');
    expect(JSON.stringify(wire)).not.toContain('evil-app');
  });

  it.each([
    [{ action: 'move', x: 3, y: 4 }, { x: 3, y: 4 }],
    [{ action: 'double_click', x: 3, y: 4 }, { x: 3, y: 4 }],
    [{ action: 'type', text: 'abc' }, { text: 'abc' }],
    [{ action: 'key', key: 'enter' }, { key: 'enter' }],
    [{ action: 'key', key: 'ctrl+c' }, { key: 'ctrl+c' }],
    [{ action: 'key', key: 'ctrl+a' }, { key: 'ctrl+a' }],
    [{ action: 'key', key: 'shift+arrowleft' }, { key: 'shift+arrowleft' }],
    [{ action: 'key', key: 'ctrl+shift+z' }, { key: 'ctrl+shift+z' }],
    [{ action: 'scroll', dy: 120 }, { dy: 120 }],
    [{ action: 'scroll', dx: -5, deltaY: 240 }, { dx: -5, dy: 240 }],
    [{ action: 'scroll', dy: 10, x: 1, y: 2 }, { dy: 10, x: 1, y: 2 }],
  ])('delivers %j with sanitized fields', async (payload, fields) => {
    const res = await driver.runCuaDriver(payload as any);
    expect(res.ok).toBe(true);
    expect(h.spawns).toHaveLength(2);
    expect(lastWire()).toMatchObject({ mode: 'host', ...fields });
    expect(lastWire().targetAttestation).toMatchObject({ action: payload.action, pid: process.pid });
  });

  it('rechecks the gate fresh before delivery after the probe', async () => {
    h.responder = (wire, child) => {
      if (wire.action === 'active_window') {
        h.prefs = { hostControlAllowed: false };
        respond(child, { ok: true, data: { windowId: 'win-1', pid: process.pid } });
      } else {
        respond(child, { ok: true });
      }
    };
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res).toMatchObject({ ok: false, code: 'host_control_disabled' });
    expect(h.spawns).toHaveLength(1);
  });

  it('rechecks the abort flag fresh before delivery after the probe', async () => {
    h.responder = (wire, child) => {
      if (wire.action === 'active_window') {
        h.aborted = true;
        respond(child, { ok: true, data: { windowId: 'win-1', pid: process.pid } });
      } else {
        respond(child, { ok: true });
      }
    };
    const res = await driver.runCuaDriver({ action: 'key', key: 'enter' });
    expect(res).toMatchObject({ ok: false, code: 'computer_use_aborted' });
    expect(h.spawns).toHaveLength(1);
  });

  it('uses a different attestation secret on every spawn', async () => {
    await driver.runCuaDriver({ action: 'capabilities' });
    await driver.runCuaDriver({ action: 'capabilities' });
    const secrets = h.spawns.map((s) => s.env.MARK_CUA_ATTESTATION_SECRET);
    expect(secrets).toHaveLength(2);
    expect(secrets[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(secrets[0]).not.toBe(secrets[1]);
  });
});

describe('runCuaDriver managed-window verification', () => {
  function probeWith(data: unknown, ok = true) {
    h.responder = (_wire, child) => respond(child, { ok, data });
  }

  it.each([
    [{ windowId: 'win-1', pid: 424242, title: 'Mark' }, 'unregistered pid despite Mark title'],
    [{ windowId: 'win-1', pid: String(process.pid) }, 'pid as string'],
    [{ windowId: '', pid: 1 }, 'empty windowId'],
    [{ windowId: 'win-1', pid: 0 }, 'pid zero'],
    [{ windowId: 'win-1', pid: -3 }, 'negative pid'],
    [{ windowId: 'win-1', pid: 1.5 }, 'fractional pid'],
    [null, 'missing data'],
  ])('refuses delivery for probe data %j (%s)', async (data) => {
    probeWith(data);
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].wire.action).toBe('active_window');
  });

  it('refuses delivery when the probe itself fails', async () => {
    h.responder = (_wire, child) => respond(child, { ok: false, error: 'no window' });
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(h.spawns).toHaveLength(1);
  });

  it('refuses delivery after the managed process is unregistered', async () => {
    driver.registerManagedCuaProcess(process.pid);
    driver.unregisterManagedCuaProcess(process.pid);
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(h.spawns).toHaveLength(1);
  });

  it('unregisters a tracked child when it exits', async () => {
    const fakeChild = new EventEmitter() as any;
    fakeChild.pid = process.pid;
    expect(driver.trackManagedCuaChild(fakeChild)).toBe(process.pid);
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(true);
    fakeChild.emit('exit', 0, null);
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(false);
    const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
  });

  it.skipIf(process.platform === 'win32')(
    'refuses delivery when the registered profile is absent from the OS command line',
    async () => {
      driver.registerManagedCuaProcess(process.pid, { profileDir: '/definitely/not/the/test/cmdline' });
      try {
        const res = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
        expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
        expect(h.spawns).toHaveLength(1);
      } finally {
        driver.unregisterManagedCuaProcess(process.pid);
      }
    },
  );

  it('rejects registering non-positive or fractional pids', () => {
    expect(driver.registerManagedCuaProcess(0)).toBe(false);
    expect(driver.registerManagedCuaProcess(-1)).toBe(false);
    expect(driver.registerManagedCuaProcess(1.5)).toBe(false);
    expect(driver.trackManagedCuaChild({ pid: undefined })).toBeNull();
  });
});

describe('runCuaDriver non-mutating actions', () => {
  it('runs screenshot without a probe or attestation and passes a sanitized region', async () => {
    const res = await driver.runCuaDriver({
      action: 'screenshot',
      region: { x: 1, y: 2, width: 300, height: 200, evil: 'drop-me' },
    });
    expect(res.ok).toBe(true);
    expect(h.spawns).toHaveLength(1);
    const wire = lastWire()!;
    expect(wire).toMatchObject({
      mode: 'host', action: 'screenshot', hostControlAllowed: true,
      region: { x: 1, y: 2, width: 300, height: 200 },
    });
    expect(wire).not.toHaveProperty('targetAttestation');
  });

  it.each(['ocr_screen', 'list_windows', 'list_workspaces', 'active_window'])(
    'runs %s as a single gated query without attestation',
    async (action) => {
      const res = await driver.runCuaDriver({ action });
      expect(res.ok).toBe(true);
      expect(h.spawns).toHaveLength(1);
      expect(lastWire()).not.toHaveProperty('targetAttestation');
    },
  );
});

describe('runCuaDriver adapter process handling', () => {
  it('times out a hung adapter and kills the child', async () => {
    vi.stubEnv('MARK_CUA_TIMEOUT_MS', '50');
    h.responder = () => { /* never respond */ };
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res).toMatchObject({ ok: false, code: 'adapter_timeout' });
    expect(h.spawns[0].child.kill).toHaveBeenCalled();
  });

  it('cancels via AbortSignal and kills the child', async () => {
    h.responder = () => { /* never respond */ };
    const controller = new AbortController();
    const pending = driver.runCuaDriver({ action: 'capabilities' }, controller.signal);
    await vi.waitFor(() => expect(h.spawns).toHaveLength(1));
    controller.abort();
    const res = await pending;
    expect(res).toMatchObject({ ok: false, code: 'aborted' });
    expect(h.spawns[0].child.kill).toHaveBeenCalled();
  });

  it('bounds adapter stdout', async () => {
    vi.stubEnv('MARK_CUA_MAX_STDOUT_BYTES', '1024');
    h.responder = (_wire, child) => {
      child.stdout.emit('data', Buffer.from('x'.repeat(4096)));
      child.emit('close', 0, null);
    };
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res).toMatchObject({ ok: false, code: 'adapter_output_too_large' });
    expect(h.spawns[0].child.kill).toHaveBeenCalled();
  });

  it('rejects invalid JSON output', async () => {
    h.responder = (_wire, child) => {
      child.stdout.emit('data', Buffer.from('not json'));
      child.emit('close', 0, null);
    };
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res).toMatchObject({ ok: false, code: 'adapter_error' });
  });

  it('treats a nonzero exit without an ok:false body as adapter_error', async () => {
    h.responder = (_wire, child) => respond(child, { ok: true }, 3);
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res).toMatchObject({ ok: false, code: 'adapter_error' });
  });

  it('passes through an adapter ok:false code and error', async () => {
    h.responder = (_wire, child) => respond(child, { ok: false, code: 'no_display', error: 'WAYLAND_DISPLAY missing' });
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect(res).toMatchObject({ ok: false, code: 'no_display', error: 'WAYLAND_DISPLAY missing' });
    expect(res.managedEditorAvailable).toBe(false);
    expect((res.data as any).managedEditor).toMatchObject({ available: false, editorId: null });
    expect((res.data as any).managedEditor.input).toMatchObject({ keyboard: false, click: false, reason: 'no_managed_editor' });
  });
});

const MOUSEPAD = '/usr/bin/mousepad';
const adapterSpawns = () => h.spawns.filter((s) => s.args[1] === '--stdin');
const editorSpawns = () => h.spawns.filter((s) => s.args[1] !== '--stdin');

function enableScratch() {
  h.candidatePaths.add('/usr/bin/python3');
  h.fakeExecutables.add('/usr/bin/python3');
  h.candidatePaths.add('/usr/lib/python3.14/site-packages/PyQt6');
  h.fakeExecutables.add('/usr/lib/python3.14/site-packages/PyQt6');
}

function scratchAckResponder(wire: any, child: any) {
  if (wire.action === 'active_window') {
    respond(child, { ok: true, data: { windowId: 'win-1', pid: process.pid } });
  } else if (wire.type === 'insert' || wire.type === 'key' || wire.type === 'close' || wire.type === 'ping') {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ id: wire.id, ok: true }) + '\n'));
  } else {
    respond(child, { ok: true });
  }
}

describe('runCuaDriver open_editor spawner', () => {
  const linuxOnly = it.skipIf(process.platform !== 'linux');

  linuxOnly('launches allowlisted mousepad with fixed flags, no shell, clean env', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    vi.stubEnv('MARK_SECRET_CANARY', 'canary-value');
    const res = await driver.runCuaDriver(
      { action: 'open_editor', executable: '/bin/evil', command: 'evil', filename: '/etc/passwd' },
      undefined,
      'run-a',
    );
    expect(res).toMatchObject({ ok: true, action: 'open_editor' });
    expect(res.data).toMatchObject({ editorId: 'mousepad', pid: process.pid, alreadyOpen: false });
    const eds = editorSpawns();
    expect(eds).toHaveLength(1);
    expect(eds[0].cmd).toBe(MOUSEPAD);
    expect(eds[0].args).toEqual(['--disable-server']);
    expect(eds[0].shell).toBe(false);
    expect(eds[0].env.MARK_SECRET_CANARY).toBeUndefined();
    expect(eds[0].env.MARK_CUA_ATTESTATION_SECRET).toBeUndefined();
    expect(adapterSpawns()).toHaveLength(0);
  });

  linuxOnly('is idempotent per run and spawns separately for another run', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    const first = await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const again = await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    expect(first.data).toMatchObject({ alreadyOpen: false });
    expect(again.data).toMatchObject({ alreadyOpen: true, pid: process.pid });
    expect(editorSpawns()).toHaveLength(1);
    const other = await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-b');
    expect(other.data).toMatchObject({ alreadyOpen: false });
    expect(editorSpawns()).toHaveLength(2);
  });

  linuxOnly('fails closed with editor_unavailable when no allowlisted editor exists', async () => {
    const res = await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    expect(res).toMatchObject({ ok: false, code: 'editor_unavailable' });
    expect(editorSpawns()).toHaveLength(0);
  });

  linuxOnly('gates spawning on hostControlAllowed and abort with no spawn', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    h.prefs = { hostControlAllowed: false };
    expect(await driver.runCuaDriver({ action: 'open_editor' })).toMatchObject({ ok: false, code: 'host_control_disabled' });
    h.prefs = { hostControlAllowed: true };
    h.aborted = true;
    expect(await driver.runCuaDriver({ action: 'open_editor' })).toMatchObject({ ok: false, code: 'computer_use_aborted' });
    expect(editorSpawns()).toHaveLength(0);
  });

  linuxOnly('tracks lifetime: exit unregisters, never kills, next open spawns fresh', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const child = editorSpawns()[0].child;
    child.emit('exit', 0, null);
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(false);
    const click = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 }, undefined, 'run-a');
    expect(click).toMatchObject({ ok: false, code: 'target_unverified' });
    const reopened = await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    expect(reopened.data).toMatchObject({ alreadyOpen: false });
    expect(editorSpawns()).toHaveLength(2);
    expect(child.kill).not.toHaveBeenCalled();
  });

  linuxOnly('delivers input only to the owning run', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const otherRun = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 }, undefined, 'run-b');
    expect(otherRun).toMatchObject({ ok: false, code: 'target_unverified' });
    const noRun = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 });
    expect(noRun).toMatchObject({ ok: false, code: 'target_unverified' });
    const owner = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 }, undefined, 'run-a');
    expect(owner.ok).toBe(true);
    const mutations = adapterSpawns().filter((s) => s.wire?.action === 'click');
    expect(mutations).toHaveLength(1);
    expect(mutations[0].wire.targetAttestation).toMatchObject({ pid: process.pid, windowId: 'win-1' });
  });
});

describe('runCuaDriver runId scoping and capabilities reporting', () => {
  it('rejects invalid runId without spawning', async () => {
    expect(await driver.runCuaDriver({ action: 'capabilities' }, undefined, '')).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(await driver.runCuaDriver({ action: 'capabilities' }, undefined, 42 as any)).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(h.spawns).toHaveLength(0);
  });

  it.skipIf(process.platform !== 'linux')('reports editor availability and scoped running state', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    const before = await driver.runCuaDriver({ action: 'capabilities' }, undefined, 'run-a');
    expect(before.managedEditorAvailable).toBe(true);
    expect((before.data as any).managedEditor).toMatchObject({ available: true, editorId: 'mousepad', running: false });
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const capsA = await driver.runCuaDriver({ action: 'capabilities' }, undefined, 'run-a');
    expect((capsA.data as any).managedEditor).toMatchObject({ running: true, pid: process.pid });
    const capsB = await driver.runCuaDriver({ action: 'capabilities' }, undefined, 'run-b');
    const statusB = (capsB.data as any).managedEditor;
    expect(statusB.running).toBe(false);
    expect(statusB.pid).toBeUndefined();
  });

  it.skipIf(process.platform !== 'linux')('does not claim keyboard/click support on Wayland', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    const status = (res.data as any).managedEditor;
    expect(status.session).toBe('wayland');
    expect(status.input).toMatchObject({ keyboard: false, click: false, reason: 'wayland_unverified_input' });
  });

  it.skipIf(process.platform !== 'linux')('does not claim keyboard/click support off Wayland either (left to adapter)', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    const status = (res.data as any).managedEditor;
    expect(status.session).toBe('other');
    expect(status.input).toMatchObject({ keyboard: null, click: null });
  });

  it('adapter env carries only its attestation secret, not server secrets', async () => {
    vi.stubEnv('MARK_SECRET_CANARY', 'canary-value');
    vi.stubEnv('OPENAI_API_KEY', 'sk-canary');
    await driver.runCuaDriver({ action: 'capabilities' });
    const env = h.spawns[0].env;
    expect(env.MARK_CUA_ATTESTATION_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(env.MARK_SECRET_CANARY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
  });
});

describe('resolveManagedEditorCandidate (pure)', () => {
  const resolve = (platform: string, exists: (p: string) => boolean, env: Record<string, string | undefined>) =>
    driver.resolveManagedEditorCandidate(platform, exists, env);

  it('windows: absolute Notepad path, no args, SystemRoot honored', () => {
    expect(resolve('win32', () => true, { SystemRoot: 'C:\\Windows' })).toEqual({
      id: 'notepad', executable: 'C:\\Windows\\System32\\notepad.exe', args: [],
    });
    expect(resolve('win32', (p) => p.startsWith('D:'), { SystemRoot: 'D:\\WinNT' })?.executable)
      .toBe('D:\\WinNT\\System32\\notepad.exe');
  });

  it('macos: TextEdit via its absolute executable path', () => {
    expect(resolve('darwin', () => true, {})).toEqual({
      id: 'textedit',
      executable: '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit',
      args: [],
    });
  });

  it('linux priority: mousepad --disable-server, then gedit --standalone, then leafpad', () => {
    expect(resolve('linux', () => true, {})).toMatchObject({ id: 'mousepad', args: ['--disable-server'] });
    expect(resolve('linux', (p) => p.endsWith('/gedit'), {})).toMatchObject({ id: 'gedit', executable: '/usr/bin/gedit', args: ['--standalone'] });
    expect(resolve('linux', (p) => p.endsWith('/leafpad'), {})).toMatchObject({ id: 'leafpad', args: [] });
    expect(resolve('linux', (p) => p.endsWith('/kate'), {})).toMatchObject({ id: 'kate', executable: '/usr/bin/kate', args: ['-n'] });
    expect(resolve('linux', (p) => p.endsWith('/gnome-text-editor'), {})).toMatchObject({ id: 'gnome-text-editor', executable: '/usr/bin/gnome-text-editor', args: ['--standalone'] });
    expect(resolve('linux', (p) => p.endsWith('/kate') || p.endsWith('/gedit'), {})?.id).toBe('kate');
  });

  it('returns null when nothing allowlisted exists or platform is unsupported', () => {
    expect(resolve('linux', () => false, {})).toBeNull();
    expect(resolve('win32', () => false, {})).toBeNull();
    expect(resolve('freebsd', () => true, {})).toBeNull();
  });
});

describe('runCuaDriver capture guard and capability harmonization', () => {
  const linuxOnly = it.skipIf(process.platform !== 'linux');

  linuxOnly('guards first capture to the still-verified managed editor', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const shot = await driver.runCuaDriver({ action: 'screenshot' }, undefined, 'run-a');
    expect(shot.ok).toBe(true);
    expect(adapterSpawns().map((s) => s.wire?.action)).toEqual(['active_window', 'screenshot']);
    h.responder = (wire, child) => {
      if (wire.action === 'active_window') {
        respond(child, { ok: true, data: { windowId: 'win-9', pid: 424242 } });
      } else {
        respond(child, { ok: true });
      }
    };
    const blocked = await driver.runCuaDriver({ action: 'screenshot' }, undefined, 'run-a');
    expect(blocked).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(adapterSpawns().filter((s) => s.wire?.action === 'screenshot')).toHaveLength(1);
  });

  it('strips type/key claims with no managed editor and pixel claims on Wayland', async () => {
    h.responder = (_wire, child) => respond(child, {
      ok: true,
      data: { actions: ['capabilities', 'screenshot', 'move', 'click', 'double_click', 'type', 'key', 'scroll'], tools: {} },
    });
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect((res.data as any).actions).toEqual(['capabilities', 'screenshot']);
    expect((res.data as any).managedEditor.input).toMatchObject({ keyboard: false, click: false, reason: 'no_managed_editor' });
  });

  linuxOnly('advertises open_editor with editor present on X11 (adapter omits it)', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    h.responder = (_wire, child) => respond(child, {
      ok: true,
      data: { actions: ['capabilities', 'type', 'key', 'click'], tools: {} },
    });
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XDG_SESSION_TYPE', 'x11');
    const res = await driver.runCuaDriver({ action: 'capabilities' });
    expect((res.data as any).actions).toEqual(['capabilities', 'open_editor', 'type', 'key', 'click']);
  });
});

describe('runCuaDriver bundled scratch editor fallback', () => {
  const linuxOnly = it.skipIf(process.platform !== 'linux');

  linuxOnly('falls back to the bundled scratch editor when no external editor exists', async () => {
    enableScratch();
    vi.stubEnv('MARK_SECRET_CANARY', 'canary-value');
    const res = await driver.runCuaDriver({ action: 'open_editor', executable: '/bin/evil' }, undefined, 'run-a');
    expect(res).toMatchObject({ ok: true, action: 'open_editor' });
    expect(res.data).toMatchObject({ editorId: 'mark-scratch-editor', kind: 'scratch', pid: process.pid, alreadyOpen: false });
    const eds = editorSpawns();
    expect(eds).toHaveLength(1);
    expect(eds[0].cmd).toBe('/usr/bin/python3');
    expect(eds[0].args).toHaveLength(1);
    expect(String(eds[0].args[0])).toMatch(/cuaScratchEditor\.py$/);
    expect(eds[0].shell).toBe(false);
    expect(eds[0].env.MARK_SECRET_CANARY).toBeUndefined();
    expect(eds[0].env.MARK_CUA_ATTESTATION_SECRET).toBeUndefined();
    expect(adapterSpawns()).toHaveLength(0);
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(true);
  });

  linuxOnly('delivers type/key over the private stdin channel with acks, no adapter input', async () => {
    enableScratch();
    h.responder = scratchAckResponder;
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const typed = await driver.runCuaDriver({ action: 'type', text: 'hello scratch' }, undefined, 'run-a');
    expect(typed).toMatchObject({ ok: true, data: { editorId: 'mark-scratch-editor', channel: 'stdin-json' } });
    expect(editorSpawns()[0].wire).toMatchObject({ type: 'insert', text: 'hello scratch' });
    expect(typeof editorSpawns()[0].wire.id).toBe('number');
    const keyed = await driver.runCuaDriver({ action: 'key', key: 'ctrl+a' }, undefined, 'run-a');
    expect(keyed.ok).toBe(true);
    expect(editorSpawns()[0].wire).toMatchObject({ type: 'key', key: 'ctrl+a' });
    expect(adapterSpawns()).toHaveLength(0);
  });

  linuxOnly('refuses pointer actions and other runs on the scratch editor', async () => {
    enableScratch();
    h.responder = scratchAckResponder;
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const click = await driver.runCuaDriver({ action: 'click', x: 1, y: 2 }, undefined, 'run-a');
    expect(click).toMatchObject({ ok: false, code: 'action_not_supported_for_scratch_editor' });
    expect(adapterSpawns()).toHaveLength(0);
    const other = await driver.runCuaDriver({ action: 'type', text: 'x' }, undefined, 'run-b');
    expect(other).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(adapterSpawns().map((s) => s.wire?.action)).toEqual(['active_window']);
  });

  linuxOnly('injected close_editor is refused; direct private cleanup closes scratch only', async () => {
    enableScratch();
    h.responder = scratchAckResponder;
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const injected = await driver.runCuaDriver({ action: 'close_editor' }, undefined, 'run-a');
    expect(injected).toMatchObject({ ok: false, code: 'unsupported_action' });
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(true);
    expect(await driver.closeScratchEditor('run-a')).toBe(true);
    expect(editorSpawns()[0].wire).toMatchObject({ type: 'close' });
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(false);
    const typed = await driver.runCuaDriver({ action: 'type', text: 'x' }, undefined, 'run-a');
    expect(typed).toMatchObject({ ok: false, code: 'target_unverified' });
  });

  linuxOnly('refuses to close an external editor', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    await driver.runCuaDriver({ action: 'open_editor' }, undefined, 'run-a');
    const injected = await driver.runCuaDriver({ action: 'close_editor' }, undefined, 'run-a');
    expect(injected).toMatchObject({ ok: false, code: 'unsupported_action' });
    expect(await driver.closeScratchEditor('run-a')).toBe(false);
    expect(driver.isRegisteredManagedCuaProcess(process.pid)).toBe(true);
  });

  it('claims scratch-channel typing on Wayland, never pixel input', async () => {
    enableScratch();
    h.responder = (_wire, child) => respond(child, {
      ok: true,
      data: { actions: ['capabilities', 'screenshot', 'move', 'click', 'double_click', 'type', 'key', 'scroll'], tools: {} },
    });
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    const res = await driver.runCuaDriver({ action: 'capabilities' }, undefined, 'run-a');
    expect((res.data as any).actions).toEqual(['capabilities', 'open_editor', 'screenshot', 'type', 'key']);
    expect((res.data as any).managedEditor).toMatchObject({
      available: true, editorId: 'mark-scratch-editor', kind: 'scratch', scratchAvailable: true,
    });
    expect((res.data as any).managedEditor.input).toMatchObject({ keyboard: true, click: false, reason: 'scratch_editor_channel' });
  });

  it('resolveScratchRuntime picks PyQt6 system python, then tkinter backend python', () => {
    expect(driver.resolveScratchRuntime(() => true)).toEqual({ python: '/usr/bin/python3', toolkit: 'pyqt6' });
    expect(driver.resolveScratchRuntime(
      (p) => p === '/fake/backend/python' || p.includes('libtk'),
      '/fake/backend/python',
    )).toEqual({ python: '/fake/backend/python', toolkit: 'tkinter' });
    expect(driver.resolveScratchRuntime(() => false)).toBeNull();
  });

  it('does not advertise close_editor (private cleanup only)', () => {
    expect(driver.CUA_DRIVER_ACTIONS).not.toContain('close_editor');
    expect(driver.CUA_DRIVER_ACTIONS).toContain('open_editor');
  });
});