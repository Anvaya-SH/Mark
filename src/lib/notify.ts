/**
 * Frontend completion notifications (audit A13 / section 4.6): a soft
 * synthesized WebAudio chime when the agent responds or finishes work,
 * plus an optional browser Notification. Everything is injectable and
 * guarded: no function here ever throws, and no audio context is created
 * unless sound is enabled and a context is actually available.
 */

export type NotifyKind =
  | 'agent_response'
  | 'task_finished'
  | 'task_failed'
  | 'approval_needed'
  | 'dream_done';

export interface NotifyPrefs {
  sound: boolean;
  browser: boolean;
  /**
   * Server-side system path (the default): the Mark server plays the
   * bundled sound file and posts an OS notification itself, so the
   * frontend chime/browser Notification stay quiet to avoid doubles.
   * Turn off to fall back to in-tab sound + browser Notification only.
   */
  system: boolean;
}

export const NOTIFY_PREFS_KEY = 'mark-notify-prefs-v1';

export interface NotifyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const DEFAULT_PREFS: NotifyPrefs = { sound: true, browser: false, system: true };

export const NOTIFY_DEDUPE_MS = 3000;

/** Minimal structural subset of the WebAudio API this module needs. */
export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, startTime: number): unknown;
  exponentialRampToValueAtTime(value: number, endTime: number): unknown;
}

export interface AudioNodeLike {
  connect(destination: unknown): unknown;
}

export interface AudioDestinationLike extends AudioNodeLike {}

export interface GainNodeLike extends AudioNodeLike {
  gain: AudioParamLike;
}

export interface OscillatorLike extends AudioNodeLike {
  type: string;
  frequency: AudioParamLike;
  start(when?: number): unknown;
  stop(when?: number): unknown;
}

export interface AudioContextLike {
  createOscillator(): OscillatorLike;
  createGain(): GainNodeLike;
  currentTime: number;
  destination: AudioDestinationLike;
  resume?: () => void | Promise<void>;
}

function defaultStorage(): NotifyStorage | null {
  try {
    const ls = (globalThis as { localStorage?: unknown }).localStorage as NotifyStorage | undefined;
    if (!ls || typeof ls.getItem !== 'function' || typeof ls.setItem !== 'function') return null;
    return ls;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: NotifyStorage | null): NotifyStorage | null {
  if (storage != null) return storage;
  return defaultStorage();
}

export function loadNotifyPrefs(storage?: NotifyStorage | null): NotifyPrefs {
  try {
    const store = resolveStorage(storage);
    if (!store) return { ...DEFAULT_PREFS };
    const raw = store.getItem(NOTIFY_PREFS_KEY);
    if (typeof raw !== 'string' || !raw) return { ...DEFAULT_PREFS };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...DEFAULT_PREFS };
    const p = parsed as Record<string, unknown>;
    return {
      sound: typeof p.sound === 'boolean' ? p.sound : DEFAULT_PREFS.sound,
      browser: typeof p.browser === 'boolean' ? p.browser : DEFAULT_PREFS.browser,
      system: typeof p.system === 'boolean' ? p.system : DEFAULT_PREFS.system,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveNotifyPrefs(
  partial: Partial<NotifyPrefs>,
  storage?: NotifyStorage | null,
): NotifyPrefs {
  try {
    const current = loadNotifyPrefs(storage);
    const merged: NotifyPrefs = {
      sound: typeof partial?.sound === 'boolean' ? partial.sound : current.sound,
      browser: typeof partial?.browser === 'boolean' ? partial.browser : current.browser,
      system: typeof partial?.system === 'boolean' ? partial.system : current.system,
    };
    try {
      resolveStorage(storage)?.setItem(NOTIFY_PREFS_KEY, JSON.stringify(merged));
    } catch {
      // best-effort persistence (private mode / quota / throwing storage)
    }
    return { ...merged };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

interface ChimeSpec {
  notes: { freq: number; offset: number }[];
  decay: number;
}

const CHIMES: Record<NotifyKind, ChimeSpec> = {
  agent_response: {
    notes: [
      { freq: 659.25, offset: 0 },
      { freq: 880, offset: 0.09 },
    ],
    decay: 0.55,
  },
  task_finished: {
    notes: [
      { freq: 659.25, offset: 0 },
      { freq: 880, offset: 0.09 },
    ],
    decay: 0.55,
  },
  task_failed: { notes: [{ freq: 329.63, offset: 0 }], decay: 0.8 },
  approval_needed: {
    notes: [
      { freq: 880, offset: 0 },
      { freq: 1318.5, offset: 0.12 },
    ],
    decay: 0.55,
  },
  dream_done: { notes: [{ freq: 880, offset: 0 }], decay: 0.55 },
};

export interface PlayChimeDeps {
  prefs?: Partial<NotifyPrefs>;
  audioContextFactory?: (() => AudioContextLike | null) | null;
}

function createDefaultAudioContext(): AudioContextLike | null {
  try {
    const g = globalThis as unknown as Record<string, unknown>;
    const Ctor = g.AudioContext ?? g.webkitAudioContext;
    if (typeof Ctor !== 'function') return null;
    return new (Ctor as new () => AudioContextLike)();
  } catch {
    return null;
  }
}

/**
 * Play the soft chime for a notification kind. Returns whether a chime was
 * actually scheduled. Never throws and never creates an AudioContext when
 * prefs.sound is false.
 */
export function playChime(kind: NotifyKind, deps?: PlayChimeDeps): boolean {
  try {
    const soundEnabled = deps?.prefs ? deps.prefs.sound !== false : loadNotifyPrefs().sound;
    if (!soundEnabled) return false;

    const factory = deps?.audioContextFactory;
    if (factory === null) return false;
    const ctx = typeof factory === 'function' ? factory() : createDefaultAudioContext();
    if (!ctx) return false;

    const spec = CHIMES[kind];
    if (!spec) return false;
    const t = ctx.currentTime;
    if (typeof t !== 'number' || !Number.isFinite(t)) return false;

    try {
      const resumed = ctx.resume?.();
      if (resumed && typeof (resumed as Promise<void>).catch === 'function') {
        (resumed as Promise<void>).catch(() => {});
      }
    } catch {
      // scheduling below still works on a running context
    }

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.07, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + spec.decay);
    gain.connect(ctx.destination);

    for (const note of spec.notes) {
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      if (typeof osc.frequency?.setValueAtTime === 'function') {
        osc.frequency.setValueAtTime(note.freq, t + note.offset);
      } else {
        osc.frequency.value = note.freq;
      }
      osc.connect(gain);
      osc.start(t + note.offset);
      osc.stop(t + spec.decay);
    }
    return true;
  } catch {
    return false;
  }
}

type NotificationPermissionResult = 'granted' | 'denied' | 'default' | 'unsupported';

export interface RequestPermissionDeps {
  NotificationCtor?: unknown;
}

function resolveNotificationCtor(value: unknown): Record<string, unknown> | null {
  try {
    const candidate = value ?? (globalThis as unknown as Record<string, unknown>).Notification;
    if (candidate == null) return null;
    if (typeof candidate !== 'function' && typeof candidate !== 'object') return null;
    return candidate as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function requestBrowserNotificationPermission(
  deps: RequestPermissionDeps = {},
): Promise<NotificationPermissionResult> {
  try {
    const Ctor = resolveNotificationCtor(deps.NotificationCtor);
    if (!Ctor) return 'unsupported';
    const perm = Ctor.permission;
    if (perm === 'granted' || perm === 'denied') return perm;
    const requestPermission = Ctor.requestPermission;
    if (typeof requestPermission === 'function') {
      try {
        const result: unknown = await (requestPermission as () => unknown).call(Ctor);
        if (result === 'granted' || result === 'denied' || result === 'default') return result;
        const after = Ctor.permission;
        if (after === 'granted' || after === 'denied' || after === 'default') return after;
        return 'default';
      } catch {
        return 'default';
      }
    }
    return perm === 'default' ? 'default' : 'unsupported';
  } catch {
    return 'unsupported';
  }
}

export interface NotifyCompletionInput {
  kind: NotifyKind;
  title: string;
  body?: string;
  conversationId?: string;
}

export interface NotifyCompletionDeps {
  prefs?: Partial<NotifyPrefs>;
  storage?: NotifyStorage | null;
  audioContextFactory?: (() => AudioContextLike | null) | null;
  NotificationCtor?: unknown;
  nowMs?: number;
}

export interface NotifyCompletionResult {
  soundPlayed: boolean;
  browserShown: boolean;
  suppressed: boolean;
  reason?: string;
}

const lastNotifiedAt = new Map<string, number>();

function pruneExpired(nowMs: number): void {
  for (const [key, ts] of lastNotifiedAt) {
    if (nowMs - ts >= NOTIFY_DEDUPE_MS) lastNotifiedAt.delete(key);
  }
}

function resolvePrefs(deps: NotifyCompletionDeps): NotifyPrefs {
  const base = loadNotifyPrefs(deps.storage);
  return {
    sound: typeof deps.prefs?.sound === 'boolean' ? deps.prefs.sound : base.sound,
    browser: typeof deps.prefs?.browser === 'boolean' ? deps.prefs.browser : base.browser,
    system: typeof deps.prefs?.system === 'boolean' ? deps.prefs.system : base.system,
  };
}

/**
 * Fire a completion notification: dedupe repeats of the same
 * kind+conversation within 3s, play the chime per prefs, and show a browser
 * Notification only when prefs.browser is on and permission is already
 * granted (permission is never requested here). Never throws.
 */
export function notifyCompletion(
  input: NotifyCompletionInput,
  deps: NotifyCompletionDeps = {},
): NotifyCompletionResult {
  try {
    const nowMs = deps.nowMs ?? Date.now();
    const key = `${input.kind}:${input.conversationId ?? 'main'}`;
    const last = lastNotifiedAt.get(key);
    if (last !== undefined && nowMs - last < NOTIFY_DEDUPE_MS) {
      return { soundPlayed: false, browserShown: false, suppressed: true, reason: 'deduped' };
    }
    if (lastNotifiedAt.size > 256) pruneExpired(nowMs);
    lastNotifiedAt.set(key, nowMs);

    const prefs = resolvePrefs(deps);

    // With the system path on (default) the server already played the
    // bundled sound and posted the OS notification for this event; the
    // in-tab chime/browser Notification would only double it.
    const serverHandled = prefs.system;

    let soundPlayed = false;
    try {
      soundPlayed = !serverHandled && playChime(input.kind, {
        prefs,
        audioContextFactory: deps.audioContextFactory,
      });
    } catch {
      soundPlayed = false;
    }

    let browserShown = false;
    if (!serverHandled && prefs.browser) {
      try {
        const Ctor = resolveNotificationCtor(deps.NotificationCtor);
        if (Ctor && Ctor.permission === 'granted') {
          const NotificationCtor = Ctor as unknown as new (
            title: string,
            options: { body?: string; tag: string },
          ) => unknown;
          new NotificationCtor(input.title, {
            body: input.body,
            tag: `mark-${input.kind}-${input.conversationId ?? 'main'}`,
          });
          browserShown = true;
        }
      } catch {
        browserShown = false;
      }
    }

    return { soundPlayed, browserShown, suppressed: false };
  } catch {
    return { soundPlayed: false, browserShown: false, suppressed: false };
  }
}