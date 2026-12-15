import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Polish/idempotence tests for the CUA session stack (cuaSession +
 * cuaDriver + cuaTarget): session backstop timeout and listener cleanup,
 * queued-action gate revalidation, and stale-target refusal. The adapter
 * process, backend paths, preferences and abort flag are faked (same
 * harness pattern as cuaDriver.test.ts); the only real OS interaction is
 * registering this test process's own pid — no real input/capture/editor.
 */

const h = vi.hoisted(() => ({
  prefs: { hostControlAllowed: true } as { hostControlAllowed?: unknown },
  aborted: false,
  fakeExecutables: new Set<string>(),
  candidatePaths: new Set<string>(),
  spawns: [] as Array<{ cmd: string; args: string[]; wire: Record<string, any> | null; child: any }>,
  responder: null as null | ((wire: Record<string, any>, child: any) => void),
  heldChild: null as any,
  holdScreenshot: false,
  swapArmed: false,
  gateCalls: 0,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[], _opts?: unknown) => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = process.pid;
      child.unref = vi.fn(() => {});
      const record = { cmd, args, wire: null as Record<string, any> | null, child };
      h.spawns.push(record);
      child.kill = vi.fn(() => true);
      child.stdin = new EventEmitter();
      child.stdin.write = (data: string) => {
        try {
          const parsed = JSON.parse(String(data));
          record.wire = parsed;
          if (typeof parsed?.id === 'number' && typeof parsed?.type === 'string') {
            // Scratch-editor private channel: acknowledge every command.
            child.stdout.emit('data', Buffer.from(JSON.stringify({ id: parsed.id, ok: true }) + '\n'));
          } else {
            h.responder?.(parsed, child);
          }
        } catch { /* non-JSON ignored */ }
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

vi.mock('../server/backendPath.ts', () => ({
  getBackendPythonBin: () => '/fake/backend/python',
  requireBackendPythonBin: () => '/fake/backend/python',
  requireBackendScript: (name: string) => '/fake/backend/' + name,
}));

vi.mock('../server/db.ts', () => ({
  getPreferences: () => {
    if (h.swapArmed) {
      h.gateCalls += 1;
      if (h.gateCalls >= 2) {
        // Simulate the managed pid being reused between probe and delivery:
        // registration now names a different executable than the live pid.
        h.swapArmed = false;
        pendingSwap();
      }
    }
    return h.prefs;
  },
  logComputerUseAction: vi.fn(),
}));

vi.mock('../server/computerUse.ts', () => ({
  isComputerUseAborted: () => h.aborted,
}));

import {
  abortAllCuaSessions,
  beginCuaSession,
  executeCuaAction,
  hasActiveCuaSession,
} from '../server/cuaSession.ts';
import { runCuaDriver } from '../server/cuaDriver.ts';
import {
  closeScratchEditor,
  getManagedEditorKind,
  getManagedEditorStatus,
  isRegisteredManagedCuaProcess,
  openManagedEditor,
  registerManagedCuaProcess,
  trackManagedCuaChild,
  unregisterManagedCuaProcess,
  verifyManagedProcess,
} from '../server/cuaTarget.ts';

function pendingSwap(): void {
  registerManagedCuaProcess(process.pid, { executable: '/wrong/reused-exe' }, 'polish-reverify');
}

function respond(child: any, obj: unknown) {
  child.stdout.emit('data', Buffer.from(JSON.stringify(obj)));
  child.emit('close', 0, null);
}

function defaultResponder(wire: Record<string, any>, child: any) {
  if (wire.action === 'active_window') {
    respond(child, { ok: true, data: { windowId: 'win-1', pid: process.pid } });
  } else if (wire.action === 'screenshot' && h.holdScreenshot) {
    h.heldChild = child;
  } else {
    respond(child, { ok: true, action: wire.action, data: { done: true } });
  }
}

const MOUSEPAD = '/usr/bin/mousepad';
const adapterWires = () => h.spawns.filter((s) => s.args[1] === '--stdin').map((s) => s.wire);
const linuxOnly = it.skipIf(process.platform !== 'linux');

for (const p of [
  MOUSEPAD, '/usr/local/bin/mousepad', '/usr/bin/kate', '/usr/bin/gnome-text-editor',
  '/usr/bin/gedit', '/usr/bin/leafpad',
  '/usr/bin/python3', '/fake/backend/python',
  '/usr/lib/python3.14/site-packages/PyQt6', '/usr/lib/python3/dist-packages/PyQt6',
  '/usr/local/lib/python3.14/site-packages/PyQt6', '/usr/local/lib/python3/dist-packages/PyQt6',
  '/usr/lib/x86_64-linux-gnu/libtk8.6.so', '/usr/lib/aarch64-linux-gnu/libtk8.6.so',
  '/usr/lib/libtk8.6.so', '/usr/local/lib/libtk8.6.so',
]) h.candidatePaths.add(p);

function enableScratch() {
  h.fakeExecutables.add('/usr/bin/python3');
  h.fakeExecutables.add('/usr/lib/python3.14/site-packages/PyQt6');
}

beforeEach(() => {
  h.prefs = { hostControlAllowed: true };
  h.aborted = false;
  h.spawns = [];
  h.fakeExecutables = new Set<string>();
  h.responder = defaultResponder;
  h.heldChild = null;
  h.holdScreenshot = false;
  h.swapArmed = false;
  h.gateCalls = 0;
  vi.stubEnv('XDG_SESSION_TYPE', 'x11');
  vi.stubEnv('WAYLAND_DISPLAY', '');
});

afterEach(() => {
  abortAllCuaSessions();
  unregisterManagedCuaProcess(process.pid);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('cuaSession timeout and cleanup', () => {
  it('expires a token at its backstop timeout even without revoke, and refuses it', async () => {
    const handle = beginCuaSession({ runId: 'polish-ttl', conversationId: 'conv-polish', timeoutMs: 40 });
    expect(hasActiveCuaSession('polish-ttl')).toBe(true);
    await new Promise((r) => setTimeout(r, 90));
    expect(hasActiveCuaSession('polish-ttl')).toBe(false);
    expect(handle.signal.aborted).toBe(true);
    const outcome = await executeCuaAction({ token: handle.token, body: { action: 'screenshot' } });
    expect(outcome).toMatchObject({ status: 401, body: { ok: false, code: 'cua_unauthorized' } });
    expect(h.spawns).toHaveLength(0);
  });

  it('revoking clears the backstop timer so a replacement session survives the old TTL', async () => {
    const first = beginCuaSession({ runId: 'polish-ttl2', conversationId: 'conv-polish', timeoutMs: 40 });
    first.revoke();
    const second = beginCuaSession({ runId: 'polish-ttl2', conversationId: 'conv-polish' });
    await new Promise((r) => setTimeout(r, 90));
    expect(hasActiveCuaSession('polish-ttl2')).toBe(true);
    expect(second.signal.aborted).toBe(false);
    const outcome = await executeCuaAction({ token: second.token, body: { action: 'screenshot' } });
    expect(outcome.status).toBe(200);
    second.revoke();
  });

  it('detaches the task-signal listener when a session is replaced by re-begin', () => {
    const task = new AbortController();
    const spy = vi.spyOn(task.signal, 'removeEventListener');
    const first = beginCuaSession({ runId: 'polish-detach', conversationId: 'conv-polish', taskSignal: task.signal });
    beginCuaSession({ runId: 'polish-detach', conversationId: 'conv-polish' });
    expect(spy).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(first.signal.aborted).toBe(true);
    abortAllCuaSessions();
  });

  it('refuses an expired token at resolve time even before its timer fires', async () => {
    vi.useFakeTimers();
    try {
      const handle = beginCuaSession({ runId: 'polish-fake', conversationId: 'conv-polish', timeoutMs: 1000 });
      vi.setSystemTime(Date.now() + 2000);
      const outcome = await executeCuaAction({ token: handle.token, body: { action: 'screenshot' } });
      expect(outcome).toMatchObject({ status: 401, body: { code: 'cua_unauthorized' } });
      expect(hasActiveCuaSession('polish-fake')).toBe(false);
      expect(h.spawns).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cuaSession queued-action gate revalidation', () => {
  it('rechecks host permission inside the queue: a queued click never reaches the driver after revocation', async () => {
    h.holdScreenshot = true;
    const handle = beginCuaSession({ runId: 'polish-queue', conversationId: 'conv-polish' });
    const first = executeCuaAction({ token: handle.token, body: { action: 'screenshot' } });
    await vi.waitFor(() => expect(h.heldChild).not.toBeNull());
    const second = executeCuaAction({
      token: handle.token,
      body: { action: 'click', x: 1, y: 2 },
    });
    await new Promise((r) => setTimeout(r, 20));
    // Host permission revoked while the click waits its turn.
    h.prefs = { hostControlAllowed: false };
    respond(h.heldChild, { ok: true, width: 10 });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome.status).toBe(200);
    expect(secondOutcome).toMatchObject({
      status: 403,
      body: { ok: false, code: 'host_control_disabled' },
    });
    expect(adapterWires().map((w) => w?.action)).toEqual(['screenshot']);
    handle.revoke();
  });
});

describe('cuaDriver stale-target refusal', () => {
  linuxOnly('refuses first capture when the probe identifies the pid but no window', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    const opened = await runCuaDriver({ action: 'open_editor' }, undefined, 'polish-cap');
    expect(opened.ok).toBe(true);
    h.spawns = [];
    h.responder = (wire, child) => {
      if (wire.action === 'active_window') {
        respond(child, { ok: true, data: { pid: process.pid } });
      } else {
        respond(child, { ok: true });
      }
    };
    const shot = await runCuaDriver({ action: 'screenshot' }, undefined, 'polish-cap');
    expect(shot).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(adapterWires().map((w) => w?.action)).toEqual(['active_window']);
  });

  linuxOnly('refuses delivery when the managed pid no longer verifies after the probe', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    const opened = await runCuaDriver({ action: 'open_editor' }, undefined, 'polish-reverify');
    expect(opened.ok).toBe(true);
    h.spawns = [];
    h.swapArmed = true;
    h.gateCalls = 0;
    const res = await runCuaDriver({ action: 'click', x: 1, y: 2 }, undefined, 'polish-reverify');
    expect(res).toMatchObject({ ok: false, code: 'target_unverified' });
    expect(adapterWires().map((w) => w?.action)).toEqual(['active_window']);
  });
});

describe('cuaTarget positive-ID and stale session handling', () => {
  linuxOnly('refuses verification when the live executable differs from the registered snapshot', () => {
    expect(registerManagedCuaProcess(process.pid, { executable: '/usr/bin/not-this-process' })).toBe(true);
    expect(verifyManagedProcess(process.pid)).toBe(false);
  });

  linuxOnly('a stale tracked-child exit does not unregister a newer registration for the pid', () => {
    const fakeChild = new EventEmitter() as any;
    fakeChild.pid = process.pid;
    expect(trackManagedCuaChild(fakeChild)).toBe(process.pid);
    expect(registerManagedCuaProcess(process.pid, { executable: '/newer/registration' })).toBe(true);
    fakeChild.emit('exit', 0, null);
    expect(isRegisteredManagedCuaProcess(process.pid)).toBe(true);
  });

  linuxOnly('a stale editor session reads as not running after its pid registration is replaced', () => {
    h.fakeExecutables.add(MOUSEPAD);
    const opened = openManagedEditor({ runId: 'polish-stale' });
    expect(opened).toMatchObject({ status: 'opened', kind: 'external' });
    expect(getManagedEditorKind('polish-stale')).toBe('external');
    // Pid reuse / replacement: the registry now names another identity.
    registerManagedCuaProcess(process.pid, { executable: '/usr/bin/unrelated' }, 'polish-stale');
    expect(getManagedEditorKind('polish-stale')).toBeNull();
    expect(getManagedEditorStatus('polish-stale').running).toBe(false);
  });

  linuxOnly('prefers the scratch private channel over an external editor on Wayland', async () => {
    h.fakeExecutables.add(MOUSEPAD);
    enableScratch();
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('XDG_SESSION_TYPE', 'wayland');
    const opened = openManagedEditor({ runId: 'polish-wayland' });
    expect(opened).toMatchObject({ status: 'opened', kind: 'scratch' });
    const editorSpawn = h.spawns[h.spawns.length - 1];
    expect(editorSpawn.cmd).toBe('/usr/bin/python3');
    expect(await closeScratchEditor('polish-wayland')).toBe(true);
    expect(getManagedEditorKind('polish-wayland')).toBeNull();
  });
});
