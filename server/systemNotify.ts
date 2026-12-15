import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NotificationKind, NotificationRecord } from './notifications.ts';

/**
 * System notifications the Rune way: when Mark finishes work, needs approval,
 * or fails, play a short bundled sound on the machine hosting the server and
 * post a desktop notification through the OS (notify-send on Linux,
 * osascript on macOS). Best-effort everywhere: a missing player, sound file,
 * or notification daemon degrades to a no-op result, never a throw, so a
 * notification push can never break the work that produced it.
 *
 * Sounds are the packs Rune ships in ~/.local/share/rune-opencode/sounds
 * (staplebops-01 = done, staplebops-02 = needs attention, nope-03 = failed),
 * bundled under public/sounds so the server can play them without Rune.
 *
 * In tests (VITEST) or against an in-memory DB the default runner is inert:
 * real desktop side effects are opt-in via an injected runner, so imports of
 * the full server in the test suite never pop up notifications.
 */

export interface SystemNotifyPrefs {
  /** Play the completion sound file on the host machine. */
  sound: boolean;
  /** Post a desktop (OS) notification on the host machine. */
  system: boolean;
}

export const SYSTEM_NOTIFY_PREFS_KEY = 'notifyPrefsV1';

const DEFAULT_PREFS: SystemNotifyPrefs = { sound: true, system: true };

export const SOUND_BY_KIND: Record<NotificationKind, string> = {
  agent_response: 'staplebops-01.wav',
  task_finished: 'staplebops-01.wav',
  scheduled_done: 'staplebops-01.wav',
  backup_done: 'staplebops-01.wav',
  dream_done: 'staplebops-01.wav',
  system: 'staplebops-01.wav',
  approval_needed: 'staplebops-02.wav',
  task_failed: 'nope-03.wav',
};

const URGENCY_BY_KIND: Record<NotificationKind, 'normal' | 'critical'> = {
  agent_response: 'normal',
  task_finished: 'normal',
  scheduled_done: 'normal',
  backup_done: 'normal',
  dream_done: 'normal',
  system: 'normal',
  approval_needed: 'critical',
  task_failed: 'critical',
};

export function defaultSoundDir(): string {
  const override = process.env.MARK_NOTIFICATION_SOUND_DIR;
  if (override) return override;
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sounds');
}

export interface NotifyPrefsKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export function loadSystemNotifyPrefs(kv: NotifyPrefsKv): SystemNotifyPrefs {
  try {
    const raw = kv.get(SYSTEM_NOTIFY_PREFS_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_PREFS };
    const p = raw as Record<string, unknown>;
    return {
      sound: typeof p.sound === 'boolean' ? p.sound : DEFAULT_PREFS.sound,
      system: typeof p.system === 'boolean' ? p.system : DEFAULT_PREFS.system,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function saveSystemNotifyPrefs(
  kv: NotifyPrefsKv,
  partial: Partial<SystemNotifyPrefs>,
): SystemNotifyPrefs {
  const current = loadSystemNotifyPrefs(kv);
  const merged: SystemNotifyPrefs = {
    sound: typeof partial?.sound === 'boolean' ? partial.sound : current.sound,
    system: typeof partial?.system === 'boolean' ? partial.system : current.system,
  };
  try {
    kv.set(SYSTEM_NOTIFY_PREFS_KEY, { ...merged });
  } catch {
    // best-effort persistence; the merged prefs still apply to this call
  }
  return { ...merged };
}

export type CommandRunner = (cmd: string, args: string[]) => Promise<boolean>;

const execFileAsync = promisify(execFile);

const defaultRunner: CommandRunner = async (cmd, args) => {
  try {
    await execFileAsync(cmd, args, { timeout: 5000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
};

function runnersDisabledByEnv(): boolean {
  return Boolean(process.env.VITEST) || process.env.MARK_DB_PATH === ':memory:';
}

export interface SystemNotifyDeps {
  run?: CommandRunner;
  /** Force real commands even under VITEST/:memory: (the /test endpoint in prod). */
  allowRealCommands?: boolean;
  soundDir?: string;
  platform?: NodeJS.Platform;
  fileExists?: (path: string) => boolean;
}

export interface SystemNotifyResult {
  soundPlayed: boolean;
  sent: boolean;
  soundFile: string;
  reason?: string;
}

export interface SystemNotifyInput {
  kind: NotificationKind;
  title: string;
  body?: string;
}

export function notifyInputFromRecord(record: NotificationRecord): SystemNotifyInput {
  return { kind: record.kind, title: record.title, body: record.body };
}

async function playSound(
  input: SystemNotifyInput,
  deps: Required<Pick<SystemNotifyDeps, 'run' | 'platform' | 'fileExists'>> & { soundDir: string },
): Promise<boolean> {
  const file = join(deps.soundDir, SOUND_BY_KIND[input.kind] ?? 'staplebops-01.wav');
  const hasFile = deps.fileExists(file);
  if (deps.platform === 'darwin') {
    if (!hasFile) return false;
    return deps.run('afplay', [file]);
  }
  if (deps.platform !== 'linux' && deps.platform !== 'freebsd' && deps.platform !== 'openbsd') {
    return false;
  }
  const attempts: Array<[string, string[]]> = hasFile
    ? [
        ['paplay', [file]],
        ['pw-play', [file]],
        ['aplay', [file]],
        ['canberra-gtk-play', ['-i', 'complete', '-d', 'Mark']],
      ]
    : [['canberra-gtk-play', ['-i', 'complete', '-d', 'Mark']]];
  for (const [cmd, args] of attempts) {
    if (await deps.run(cmd, args)) return true;
  }
  return false;
}

function escapeAppleScript(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ');
}

async function postToSystem(
  input: SystemNotifyInput,
  deps: Required<Pick<SystemNotifyDeps, 'run' | 'platform'>>,
): Promise<boolean> {
  const title = input.title || 'Mark';
  const body = input.body ?? '';
  if (deps.platform === 'linux' || deps.platform === 'freebsd' || deps.platform === 'openbsd') {
    const args = ['-a', 'Mark', '--urgency', URGENCY_BY_KIND[input.kind] ?? 'normal', title];
    if (body) args.push(body);
    return deps.run('notify-send', args);
  }
  if (deps.platform === 'darwin') {
    const script = body
      ? 'display notification "' + escapeAppleScript(body) + '" with title "Mark" subtitle "' + escapeAppleScript(title) + '"'
      : 'display notification "" with title "Mark" subtitle "' + escapeAppleScript(title) + '"';
    return deps.run('osascript', ['-e', script]);
  }
  return false;
}

/**
 * Play the kind's sound (when prefs.sound) and post the desktop notification
 * (when prefs.system). `force` bypasses prefs (the Settings "test" action).
 * Never throws.
 */
export async function sendSystemNotification(
  input: SystemNotifyInput,
  prefs: SystemNotifyPrefs,
  deps: SystemNotifyDeps = {},
  opts: { force?: boolean } = {},
): Promise<SystemNotifyResult> {
  const soundFile = SOUND_BY_KIND[input.kind] ?? 'staplebops-01.wav';
  try {
    const injected = deps.run ?? null;
    const run: CommandRunner =
      injected ?? (runnersDisabledByEnv() && !deps.allowRealCommands ? async () => false : defaultRunner);
    const resolved = {
      run,
      platform: deps.platform ?? process.platform,
      soundDir: deps.soundDir ?? defaultSoundDir(),
      fileExists: deps.fileExists ?? existsSync,
    };

    const wantSound = opts.force ? true : prefs.sound;
    const wantSystem = opts.force ? true : prefs.system;
    if (!wantSound && !wantSystem) {
      return { soundPlayed: false, sent: false, soundFile, reason: 'prefs-off' };
    }

    let soundPlayed = false;
    if (wantSound) {
      try {
        soundPlayed = await playSound(input, resolved);
      } catch {
        soundPlayed = false;
      }
    }

    let sent = false;
    if (wantSystem) {
      try {
        sent = await postToSystem(input, resolved);
      } catch {
        sent = false;
      }
    }

    const reason = !soundPlayed && !sent ? 'no-channel-available' : undefined;
    return { soundPlayed, sent, soundFile, ...(reason ? { reason } : {}) };
  } catch {
    return { soundPlayed: false, sent: false, soundFile, reason: 'error' };
  }
}