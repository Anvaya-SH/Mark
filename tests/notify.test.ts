import { describe, expect, it } from 'vitest';
import {
  NOTIFY_PREFS_KEY,
  loadNotifyPrefs,
  notifyCompletion,
  playChime,
  requestBrowserNotificationPermission,
  saveNotifyPrefs,
  type AudioContextLike,
  type NotifyKind,
  type NotifyStorage,
} from '../src/lib/notify.ts';

// Node-environment fakes throughout: no real AudioContext, no real
// Notification, no real localStorage. Audit A13 / section 4.6.

interface ParamCall { method: string; value: number; time: number }

class FakeParam {
  value = 0;
  calls: ParamCall[] = [];
  setValueAtTime(value: number, time: number) {
    this.calls.push({ method: 'setValueAtTime', value, time });
    this.value = value;
    return this;
  }
  exponentialRampToValueAtTime(value: number, time: number) {
    this.calls.push({ method: 'exponentialRampToValueAtTime', value, time });
    this.value = value;
    return this;
  }
}

class FakeOscillator {
  type = '';
  frequency = new FakeParam();
  connectedTo: unknown[] = [];
  starts: number[] = [];
  stops: number[] = [];
  connect(dest: unknown) { this.connectedTo.push(dest); return this; }
  start(when?: number) { this.starts.push(when ?? 0); }
  stop(when?: number) { this.stops.push(when ?? 0); }
}

class FakeGain {
  gain = new FakeParam();
  connectedTo: unknown[] = [];
  connect(dest: unknown) { this.connectedTo.push(dest); return this; }
}

class FakeAudioContext implements AudioContextLike {
  currentTime = 10;
  destination = { connect: () => this };
  oscillators: FakeOscillator[] = [];
  gains: FakeGain[] = [];
  resumeCalls = 0;
  createOscillator(): FakeOscillator {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }
  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }
  resume() { this.resumeCalls += 1; return Promise.resolve(); }
}

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  const storage: NotifyStorage = {
    getItem: (k) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k, v) => { map.set(k, v); },
  };
  return { map, storage };
}

class FakeNotification {
  static permission: string = 'granted';
  static requestCalls = 0;
  static requestResult: string = 'granted';
  static instances: { title: string; options: { body?: string; tag: string } }[] = [];
  static reset(permission = 'granted') {
    FakeNotification.permission = permission;
    FakeNotification.requestCalls = 0;
    FakeNotification.requestResult = 'granted';
    FakeNotification.instances = [];
  }
  static async requestPermission() {
    FakeNotification.requestCalls += 1;
    return FakeNotification.requestResult;
  }
  constructor(title: string, options: { body?: string; tag: string }) {
    FakeNotification.instances.push({ title, options });
  }
}

describe('playChime patterns', () => {
  const cases: { kind: NotifyKind; freqs: number[]; offsets: number[]; decay: number }[] = [
    { kind: 'task_finished', freqs: [659.25, 880], offsets: [0, 0.09], decay: 0.55 },
    { kind: 'agent_response', freqs: [659.25, 880], offsets: [0, 0.09], decay: 0.55 },
    { kind: 'task_failed', freqs: [329.63], offsets: [0], decay: 0.8 },
    { kind: 'approval_needed', freqs: [880, 1318.5], offsets: [0, 0.12], decay: 0.55 },
    { kind: 'dream_done', freqs: [880], offsets: [0], decay: 0.55 },
  ];

  for (const c of cases) {
    it(`plays ${c.kind}: sine ${c.freqs.join(' + ')}Hz with master envelope`, () => {
      const ctx = new FakeAudioContext();
      const ok = playChime(c.kind, { prefs: { sound: true, browser: false }, audioContextFactory: () => ctx });
      expect(ok).toBe(true);
      expect(ctx.resumeCalls).toBe(1);
      expect(ctx.oscillators).toHaveLength(c.freqs.length);
      c.freqs.forEach((freq, i) => {
        const osc = ctx.oscillators[i];
        expect(osc.type).toBe('sine');
        expect(osc.frequency.calls).toHaveLength(1);
        expect(osc.frequency.calls[0].value).toBeCloseTo(freq, 10);
        expect(osc.frequency.calls[0].time).toBeCloseTo(10 + c.offsets[i], 10);
        expect(osc.starts).toHaveLength(1);
        expect(osc.starts[0]).toBeCloseTo(10 + c.offsets[i], 10);
        expect(osc.stops).toHaveLength(1);
        expect(osc.stops[0]).toBeCloseTo(10 + c.decay, 10);
        expect(osc.connectedTo).toEqual([ctx.gains[0]]);
      });
      // master gain envelope: 0.0001 -> 0.07 in 0.02s -> 0.0001 over decay
      expect(ctx.gains).toHaveLength(1);
      const env = ctx.gains[0].gain.calls;
      expect(env).toHaveLength(3);
      expect(env[0]).toEqual({ method: 'setValueAtTime', value: 0.0001, time: 10 });
      expect(env[1].method).toBe('exponentialRampToValueAtTime');
      expect(env[1].value).toBeCloseTo(0.07, 10);
      expect(env[1].time).toBeCloseTo(10.02, 10);
      expect(env[2].method).toBe('exponentialRampToValueAtTime');
      expect(env[2].value).toBeCloseTo(0.0001, 10);
      expect(env[2].time).toBeCloseTo(10 + c.decay, 10);
      expect(ctx.gains[0].connectedTo).toEqual([ctx.destination]);
    });
  }

  it('sound off creates zero audio contexts', () => {
    let created = 0;
    const ok = playChime('task_finished', {
      prefs: { sound: false, browser: false },
      audioContextFactory: () => { created += 1; return new FakeAudioContext(); },
    });
    expect(ok).toBe(false);
    expect(created).toBe(0);
  });

  it('no AudioContext available returns false without throwing', () => {
    expect(playChime('task_finished')).toBe(false);
    expect(playChime('task_failed', { prefs: { sound: true, browser: false }, audioContextFactory: () => null })).toBe(false);
    expect(() => playChime('dream_done', {
      prefs: { sound: true, browser: false },
      audioContextFactory: () => { throw new Error('blocked'); },
    })).not.toThrow();
    expect(playChime('dream_done', {
      prefs: { sound: true, browser: false },
      audioContextFactory: () => { throw new Error('blocked'); },
    })).toBe(false);
  });

  it('falls back to the global AudioContext constructor when no factory is given', () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const previous = g.AudioContext;
    g.AudioContext = FakeAudioContext;
    try {
      expect(playChime('dream_done', { prefs: { sound: true, browser: false } })).toBe(true);
    } finally {
      if (previous === undefined) delete g.AudioContext;
      else g.AudioContext = previous;
    }
  });
});

describe('notify prefs storage', () => {
  it('defaults when storage is empty or absent', () => {
    const { storage } = fakeStorage();
    expect(loadNotifyPrefs(storage)).toEqual({ sound: true, browser: false, system: true });
    expect(loadNotifyPrefs()).toEqual({ sound: true, browser: false, system: true });
  });

  it('loads valid stored prefs and falls back per-field on bad types', () => {
    const a = fakeStorage({ [NOTIFY_PREFS_KEY]: JSON.stringify({ sound: false, browser: true, system: false }) });
    expect(loadNotifyPrefs(a.storage)).toEqual({ sound: false, browser: true, system: false });
    const b = fakeStorage({ [NOTIFY_PREFS_KEY]: JSON.stringify({ browser: true }) });
    expect(loadNotifyPrefs(b.storage)).toEqual({ sound: true, browser: true, system: true });
    const c = fakeStorage({ [NOTIFY_PREFS_KEY]: JSON.stringify({ sound: 'yes', browser: 1, system: 'no' }) });
    expect(loadNotifyPrefs(c.storage)).toEqual({ sound: true, browser: false, system: true });
  });

  it('corrupt stored values fall back to defaults', () => {
    for (const raw of ['{not json', '42', '"text"', 'null', '[1,2]', '']) {
      const { storage } = fakeStorage({ [NOTIFY_PREFS_KEY]: raw });
      expect(loadNotifyPrefs(storage)).toEqual({ sound: true, browser: false, system: true });
    }
  });

  it('save merges, persists under the prefs key, and round-trips', () => {
    const { map, storage } = fakeStorage();
    expect(saveNotifyPrefs({ browser: true }, storage)).toEqual({ sound: true, browser: true, system: true });
    expect(JSON.parse(map.get(NOTIFY_PREFS_KEY) as string)).toEqual({ sound: true, browser: true, system: true });
    expect(saveNotifyPrefs({ sound: false }, storage)).toEqual({ sound: false, browser: true, system: true });
    expect(saveNotifyPrefs({ system: false }, storage)).toEqual({ sound: false, browser: true, system: false });
    expect(loadNotifyPrefs(storage)).toEqual({ sound: false, browser: true, system: false });
  });

  it('throwing storage never propagates', () => {
    const throwing: NotifyStorage = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('denied'); },
    };
    expect(() => loadNotifyPrefs(throwing)).not.toThrow();
    expect(loadNotifyPrefs(throwing)).toEqual({ sound: true, browser: false, system: true });
    expect(() => saveNotifyPrefs({ sound: false }, throwing)).not.toThrow();
    expect(saveNotifyPrefs({ sound: false }, throwing)).toEqual({ sound: false, browser: false, system: true });
  });
});

describe('requestBrowserNotificationPermission', () => {
  it('reports unsupported without a Notification constructor', async () => {
    expect(await requestBrowserNotificationPermission({ NotificationCtor: undefined })).toBe('unsupported');
    expect(await requestBrowserNotificationPermission({ NotificationCtor: null })).toBe('unsupported');
    expect(await requestBrowserNotificationPermission({ NotificationCtor: 42 })).toBe('unsupported');
  });

  it('returns an existing decision without prompting', async () => {
    FakeNotification.reset('granted');
    expect(await requestBrowserNotificationPermission({ NotificationCtor: FakeNotification })).toBe('granted');
    expect(FakeNotification.requestCalls).toBe(0);
    FakeNotification.reset('denied');
    expect(await requestBrowserNotificationPermission({ NotificationCtor: FakeNotification })).toBe('denied');
    expect(FakeNotification.requestCalls).toBe(0);
  });

  it('requests permission from default and surfaces the decision', async () => {
    FakeNotification.reset('default');
    FakeNotification.requestResult = 'granted';
    expect(await requestBrowserNotificationPermission({ NotificationCtor: FakeNotification })).toBe('granted');
    expect(FakeNotification.requestCalls).toBe(1);
    FakeNotification.reset('default');
    FakeNotification.requestResult = 'denied';
    expect(await requestBrowserNotificationPermission({ NotificationCtor: FakeNotification })).toBe('denied');
  });

  it('a rejecting requestPermission yields default, not a throw', async () => {
    class RejectingNotification {
      static permission = 'default';
      static async requestPermission() { throw new Error('nope'); }
    }
    expect(await requestBrowserNotificationPermission({ NotificationCtor: RejectingNotification })).toBe('default');
  });
});

describe('notifyCompletion', () => {
  it('plays sound and shows a browser notification when granted, with the mark- tag', () => {
    FakeNotification.reset('granted');
    let created = 0;
    const result = notifyCompletion(
      { kind: 'task_finished', title: 'Done', body: 'All finished', conversationId: 'conv-granted-1' },
      {
        prefs: { sound: true, browser: true, system: false },
        audioContextFactory: () => { created += 1; return new FakeAudioContext(); },
        NotificationCtor: FakeNotification,
        nowMs: 1_000_000,
      },
    );
    expect(result).toEqual({ soundPlayed: true, browserShown: true, suppressed: false });
    expect(created).toBe(1);
    expect(FakeNotification.instances).toEqual([
      { title: 'Done', options: { body: 'All finished', tag: 'mark-task_finished-conv-granted-1' } },
    ]);
    expect(FakeNotification.requestCalls).toBe(0);
  });

  it('uses the main tag suffix without a conversationId', () => {
    FakeNotification.reset('granted');
    const result = notifyCompletion(
      { kind: 'dream_done', title: 'Dream done' },
      {
        prefs: { sound: false, browser: true, system: false },
        audioContextFactory: () => new FakeAudioContext(),
        NotificationCtor: FakeNotification,
        nowMs: 2_000_000,
      },
    );
    expect(result).toEqual({ soundPlayed: false, browserShown: true, suppressed: false });
    expect(FakeNotification.instances).toEqual([
      { title: 'Dream done', options: { body: undefined, tag: 'mark-dream_done-main' } },
    ]);
  });

  it('does not construct a notification at default permission and never requests it', () => {
    FakeNotification.reset('default');
    const result = notifyCompletion(
      { kind: 'agent_response', title: 'Reply ready', conversationId: 'conv-default-1' },
      {
        prefs: { sound: false, browser: true, system: false },
        audioContextFactory: () => new FakeAudioContext(),
        NotificationCtor: FakeNotification,
        nowMs: 3_000_000,
      },
    );
    expect(result).toEqual({ soundPlayed: false, browserShown: false, suppressed: false });
    expect(FakeNotification.instances).toHaveLength(0);
    expect(FakeNotification.requestCalls).toBe(0);
  });

  it('does not construct a notification when browser prefs are off, even if granted', () => {
    FakeNotification.reset('granted');
    const result = notifyCompletion(
      { kind: 'approval_needed', title: 'Approval needed', conversationId: 'conv-browser-off-1' },
      {
        prefs: { sound: true, browser: false, system: false },
        audioContextFactory: () => new FakeAudioContext(),
        NotificationCtor: FakeNotification,
        nowMs: 4_000_000,
      },
    );
    expect(result.browserShown).toBe(false);
    expect(result.soundPlayed).toBe(true);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('dedupes the same kind+conversation within 3000ms, then allows it again', () => {
    FakeNotification.reset('granted');
    let created = 0;
    const deps = {
      prefs: { sound: true, browser: true, system: false },
      audioContextFactory: () => { created += 1; return new FakeAudioContext(); },
      NotificationCtor: FakeNotification,
    };
    const input = { kind: 'task_finished' as NotifyKind, title: 'Done', conversationId: 'conv-dedupe-1' };

    const first = notifyCompletion(input, { ...deps, nowMs: 10_000 });
    expect(first).toEqual({ soundPlayed: true, browserShown: true, suppressed: false });
    expect(created).toBe(1);
    expect(FakeNotification.instances).toHaveLength(1);

    const dup = notifyCompletion(input, { ...deps, nowMs: 12_999 });
    expect(dup).toEqual({ soundPlayed: false, browserShown: false, suppressed: true, reason: 'deduped' });
    expect(created).toBe(1);
    expect(FakeNotification.instances).toHaveLength(1);

    const afterWindow = notifyCompletion(input, { ...deps, nowMs: 13_000 });
    expect(afterWindow).toEqual({ soundPlayed: true, browserShown: true, suppressed: false });
    expect(created).toBe(2);
    expect(FakeNotification.instances).toHaveLength(2);
  });

  it('dedupe key includes kind and conversation', () => {
    const deps = {
      prefs: { sound: false, browser: false, system: false },
      audioContextFactory: () => new FakeAudioContext(),
      NotificationCtor: FakeNotification,
    };
    const a = notifyCompletion({ kind: 'agent_response', title: 'A', conversationId: 'conv-key-1' }, { ...deps, nowMs: 20_000 });
    const b = notifyCompletion({ kind: 'task_finished', title: 'A', conversationId: 'conv-key-1' }, { ...deps, nowMs: 20_100 });
    const c = notifyCompletion({ kind: 'agent_response', title: 'A', conversationId: 'conv-key-2' }, { ...deps, nowMs: 20_100 });
    expect(a.suppressed).toBe(false);
    expect(b.suppressed).toBe(false);
    expect(c.suppressed).toBe(false);
  });

  it('loads prefs from injected storage when prefs are not passed', () => {
    FakeNotification.reset('granted');
    const { storage } = fakeStorage({ [NOTIFY_PREFS_KEY]: JSON.stringify({ sound: false, browser: true, system: false }) });
    let created = 0;
    const result = notifyCompletion(
      { kind: 'agent_response', title: 'Reply', conversationId: 'conv-storage-prefs-1' },
      {
        storage,
        audioContextFactory: () => { created += 1; return new FakeAudioContext(); },
        NotificationCtor: FakeNotification,
        nowMs: 30_000,
      },
    );
    expect(created).toBe(0);
    expect(result).toEqual({ soundPlayed: false, browserShown: true, suppressed: false });
  });

  it('system path on (default): frontend chime and browser Notification stay quiet', () => {
    FakeNotification.reset('granted');
    let created = 0;
    const result = notifyCompletion(
      { kind: 'task_finished', title: 'Done', body: 'by the server', conversationId: 'conv-system-1' },
      {
        prefs: { sound: true, browser: true, system: true },
        audioContextFactory: () => { created += 1; return new FakeAudioContext(); },
        NotificationCtor: FakeNotification,
        nowMs: 50_000,
      },
    );
    expect(result).toEqual({ soundPlayed: false, browserShown: false, suppressed: false });
    expect(created).toBe(0);
    expect(FakeNotification.instances).toHaveLength(0);
  });

  it('never throws on hostile deps', () => {
    expect(() => notifyCompletion(
      { kind: 'task_failed', title: 'Failed', conversationId: 'conv-hostile-1' },
      {
        prefs: { sound: true, browser: true },
        audioContextFactory: () => { throw new Error('audio blocked'); },
        NotificationCtor: class { constructor() { throw new Error('notification blocked'); } },
        nowMs: 40_000,
      },
    )).not.toThrow();
    const result = notifyCompletion(
      { kind: 'task_failed', title: 'Failed', conversationId: 'conv-hostile-2' },
      {
        prefs: { sound: true, browser: true },
        audioContextFactory: () => { throw new Error('audio blocked'); },
        NotificationCtor: Object.assign(class {}, { permission: 'granted' }),
        nowMs: 40_000,
      },
    );
    expect(result.soundPlayed).toBe(false);
    expect(result.suppressed).toBe(false);
  });
});