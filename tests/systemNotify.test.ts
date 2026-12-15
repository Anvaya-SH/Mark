import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import {
  SOUND_BY_KIND,
  SYSTEM_NOTIFY_PREFS_KEY,
  defaultSoundDir,
  loadSystemNotifyPrefs,
  saveSystemNotifyPrefs,
  sendSystemNotification,
  type CommandRunner,
  type NotifyPrefsKv,
} from '../server/systemNotify.ts';
import {
  createInMemoryNotificationStore,
  registerNotifications,
  type NotificationRecord,
} from '../server/notifications.ts';

function fakeKv(initial: Record<string, unknown> = {}): NotifyPrefsKv & { backing: Map<string, unknown> } {
  const backing = new Map<string, unknown>(Object.entries(initial));
  return {
    backing,
    get: (k) => backing.get(k) ?? null,
    set: (k, v) => { backing.set(k, v); },
  };
}

function recordingRunner(failFor: string[] = []): { run: CommandRunner; calls: Array<[string, string[]]> } {
  const calls: Array<[string, string[]]> = [];
  return {
    calls,
    run: async (cmd, args) => {
      calls.push([cmd, [...args]]);
      return !failFor.includes(cmd);
    },
  };
}

const linuxDeps = (run: CommandRunner) => ({
  run,
  platform: 'linux' as NodeJS.Platform,
  soundDir: '/sounds',
  fileExists: () => true,
});

describe('system notify prefs', () => {
  it('defaults to sound+system on, per-field fallback on bad types', () => {
    expect(loadSystemNotifyPrefs(fakeKv())).toEqual({ sound: true, system: true });
    expect(loadSystemNotifyPrefs(fakeKv({ [SYSTEM_NOTIFY_PREFS_KEY]: { sound: false, system: 'yes' } })))
      .toEqual({ sound: false, system: true });
    expect(loadSystemNotifyPrefs(fakeKv({ [SYSTEM_NOTIFY_PREFS_KEY]: 'garbage' })))
      .toEqual({ sound: true, system: true });
    const throwing: NotifyPrefsKv = { get: () => { throw new Error('no'); }, set: () => {} };
    expect(loadSystemNotifyPrefs(throwing)).toEqual({ sound: true, system: true });
  });

  it('save merges and persists under notifyPrefsV1', () => {
    const kv = fakeKv();
    expect(saveSystemNotifyPrefs(kv, { sound: false })).toEqual({ sound: false, system: true });
    expect(saveSystemNotifyPrefs(kv, { system: false })).toEqual({ sound: false, system: false });
    expect(kv.backing.get(SYSTEM_NOTIFY_PREFS_KEY)).toEqual({ sound: false, system: false });
    expect(saveSystemNotifyPrefs(kv, {} as never)).toEqual({ sound: false, system: false });
  });

  it('bundles the Rune sound packs on disk with the kind mapping', () => {
    expect(SOUND_BY_KIND.task_finished).toBe('staplebops-01.wav');
    expect(SOUND_BY_KIND.agent_response).toBe('staplebops-01.wav');
    expect(SOUND_BY_KIND.approval_needed).toBe('staplebops-02.wav');
    expect(SOUND_BY_KIND.task_failed).toBe('nope-03.wav');
    for (const file of Object.values(SOUND_BY_KIND)) {
      expect(existsSync(join(defaultSoundDir(), file)), file).toBe(true);
    }
  });
});

describe('sendSystemNotification', () => {
  it('linux: paplay staplebops-01 + notify-send normal urgency for a finished task', async () => {
    const { run, calls } = recordingRunner();
    const res = await sendSystemNotification(
      { kind: 'task_finished', title: 'Task completed', body: 'Mark finished a task.' },
      { sound: true, system: true },
      linuxDeps(run),
    );
    expect(res).toEqual({ soundPlayed: true, sent: true, soundFile: 'staplebops-01.wav' });
    expect(calls).toEqual([
      ['paplay', ['/sounds/staplebops-01.wav']],
      ['notify-send', ['-a', 'Mark', '--urgency', 'normal', 'Task completed', 'Mark finished a task.']],
    ]);
  });

  it('linux: failed tasks play nope-03 with critical urgency; approvals play staplebops-02 critical', async () => {
    const a = recordingRunner();
    await sendSystemNotification({ kind: 'task_failed', title: 'Task failed' }, { sound: true, system: true }, linuxDeps(a.run));
    expect(a.calls[0]).toEqual(['paplay', ['/sounds/nope-03.wav']]);
    expect(a.calls[1][1]).toContain('critical');

    const b = recordingRunner();
    await sendSystemNotification({ kind: 'approval_needed', title: 'Approve?' }, { sound: true, system: true }, linuxDeps(b.run));
    expect(b.calls[0]).toEqual(['paplay', ['/sounds/staplebops-02.wav']]);
    expect(b.calls[1][1]).toContain('critical');
  });

  it('falls through players when paplay is unavailable, and to canberra when the file is missing', async () => {
    const { run, calls } = recordingRunner(['paplay']);
    const res = await sendSystemNotification(
      { kind: 'agent_response', title: 'Mark replied' },
      { sound: true, system: false },
      linuxDeps(run),
    );
    expect(res.soundPlayed).toBe(true);
    expect(calls.map(([cmd]) => cmd)).toEqual(['paplay', 'pw-play']);

    const missing = recordingRunner();
    const res2 = await sendSystemNotification(
      { kind: 'agent_response', title: 'Mark replied' },
      { sound: true, system: false },
      { run: missing.run, platform: 'linux', soundDir: '/sounds', fileExists: () => false },
    );
    expect(res2.soundPlayed).toBe(true);
    expect(missing.calls).toEqual([['canberra-gtk-play', ['-i', 'complete', '-d', 'Mark']]]);
  });

  it('respects prefs off, and force bypasses prefs (the test action)', async () => {
    const { run, calls } = recordingRunner();
    const off = await sendSystemNotification(
      { kind: 'system', title: 'Hi' },
      { sound: false, system: false },
      linuxDeps(run),
    );
    expect(off).toEqual({ soundPlayed: false, sent: false, soundFile: 'staplebops-01.wav', reason: 'prefs-off' });
    expect(calls).toHaveLength(0);

    const forced = await sendSystemNotification(
      { kind: 'system', title: 'Hi' },
      { sound: false, system: false },
      linuxDeps(run),
      { force: true },
    );
    expect(forced.soundPlayed).toBe(true);
    expect(forced.sent).toBe(true);
  });

  it('darwin uses afplay + osascript with escaped text; unsupported platforms no-op', async () => {
    const { run, calls } = recordingRunner();
    const res = await sendSystemNotification(
      { kind: 'task_finished', title: 'He said "hi"', body: 'line1\nline2' },
      { sound: true, system: true },
      { run, platform: 'darwin', soundDir: '/sounds', fileExists: () => true },
    );
    expect(res.soundPlayed).toBe(true);
    expect(res.sent).toBe(true);
    expect(calls[0][0]).toBe('afplay');
    expect(calls[1][0]).toBe('osascript');
    expect(calls[1][1][1]).toContain('He said \\"hi\\"');
    expect(calls[1][1][1]).not.toContain('\n');

    const win = recordingRunner();
    const res2 = await sendSystemNotification(
      { kind: 'system', title: 'Hi' },
      { sound: true, system: true },
      { run: win.run, platform: 'win32', soundDir: '/sounds', fileExists: () => true },
    );
    expect(res2).toMatchObject({ soundPlayed: false, sent: false });
    expect(win.calls).toHaveLength(0);
  });

  it('never throws when every command fails', async () => {
    const { run } = recordingRunner(['paplay', 'pw-play', 'aplay', 'canberra-gtk-play', 'notify-send']);
    const res = await sendSystemNotification(
      { kind: 'task_failed', title: 'Boom' },
      { sound: true, system: true },
      linuxDeps(run),
    );
    expect(res).toMatchObject({ soundPlayed: false, sent: false, reason: 'no-channel-available' });
  });
});

describe('notification store onNewRecord hook', () => {
  it('fires once per newly created record, not on coalesce', () => {
    const seen: NotificationRecord[] = [];
    const store = createInMemoryNotificationStore({ onNewRecord: (r) => seen.push(r) });
    const t0 = new Date('2026-12-15T10:00:00.000Z').toISOString();
    store.push({ kind: 'agent_response', title: 'One', conversationId: 'c1', nowIso: t0 });
    store.push({ kind: 'agent_response', title: 'One again', conversationId: 'c1', nowIso: new Date(Date.parse(t0) + 3000).toISOString() });
    store.push({ kind: 'task_failed', title: 'Two', conversationId: 'c2', nowIso: new Date(Date.parse(t0) + 6000).toISOString() });
    expect(seen.map((r) => r.title)).toEqual(['One', 'Two']);
  });
});

describe('registerNotifications prefs + test endpoints', () => {
  let server: Server | undefined;
  let baseUrl = '';

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function startApp(prefsKv: NotifyPrefsKv, sendTestNotification?: () => Promise<never>) {
    const app = express();
    app.use(express.json());
    registerNotifications(app, {
      store: createInMemoryNotificationStore(),
      prefsKv,
      ...(sendTestNotification ? { sendTestNotification } : {}),
    });
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  }

  it('GET/PUT /api/notifications/prefs merge boolean prefs and persist to kv', async () => {
    const kv = fakeKv();
    await startApp(kv);
    const initial = await (await fetch(`${baseUrl}/api/notifications/prefs`)).json();
    expect(initial.prefs).toEqual({ sound: true, system: true, browser: false });

    const updated = await (await fetch(`${baseUrl}/api/notifications/prefs`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ system: false, browser: true, sound: 'nope' }),
    })).json();
    expect(updated.prefs).toEqual({ sound: true, system: false, browser: true });
    expect(kv.backing.get(SYSTEM_NOTIFY_PREFS_KEY)).toEqual({ sound: true, system: false, browser: true });

    const reread = await (await fetch(`${baseUrl}/api/notifications/prefs`)).json();
    expect(reread.prefs).toEqual({ sound: true, system: false, browser: true });
  });

  it('POST /api/notifications/test reports the sender result', async () => {
    const kv = fakeKv();
    await startApp(kv, async () => ({ soundPlayed: true, sent: true, soundFile: 'staplebops-01.wav' }));
    const res = await (await fetch(`${baseUrl}/api/notifications/test`, { method: 'POST' })).json();
    expect(res).toEqual({ ok: true, soundPlayed: true, sent: true, soundFile: 'staplebops-01.wav' });
  });
});