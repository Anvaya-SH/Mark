import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getSpotifyDesktopConnected, setSpotifyDesktopConnected } from './db.ts';

const execFileAsync = promisify(execFile);

export const SPOTIFY_MPRIS_SERVICE = 'org.mpris.MediaPlayer2.spotify';
export const SPOTIFY_MPRIS_OBJECT_PATH = '/org/mpris/MediaPlayer2';
export const SPOTIFY_PLAYER_INTERFACE = 'org.mpris.MediaPlayer2.Player';

const DBUS_BUS_NAME = 'org.freedesktop.DBus';
const DBUS_BUS_PATH = '/org/freedesktop/DBus';
const DBUS_BUS_INTERFACE = 'org.freedesktop.DBus';
const PROPERTIES_INTERFACE = 'org.freedesktop.DBus.Properties';

export type SpotifyBusTool = 'busctl' | 'gdbus';
export type SpotifyAction = 'play' | 'pause' | 'next' | 'previous' | 'now_playing';

export interface SpotifyActionResult {
  ok: boolean;
  message: string;
}

export interface SpotifyStatus {
  available: boolean;
  connected: boolean;
  error?: string;
}

export interface SpotifyMetadata {
  title?: string;
  artist?: string[];
  album?: string;
}

const PLAYER_METHODS: Record<string, string> = {
  play: 'Play',
  pause: 'Pause',
  next: 'Next',
  previous: 'Previous',
};

const CONTROL_MESSAGES: Record<string, string> = {
  play: 'Resumed Spotify.',
  pause: 'Paused Spotify.',
  next: 'Skipped to the next track on Spotify.',
  previous: 'Went to the previous track on Spotify.',
};

const ALLOWED_ACTIONS: readonly string[] = ['play', 'pause', 'next', 'previous', 'now_playing'];

export function spotifyNameOwnerArgs(tool: SpotifyBusTool): string[] {
  if (tool === 'gdbus') {
    return [
      'call', '--session',
      '--dest', DBUS_BUS_NAME,
      '--object-path', DBUS_BUS_PATH,
      '--method', DBUS_BUS_INTERFACE + '.GetNameOwner',
      SPOTIFY_MPRIS_SERVICE,
    ];
  }
  return [
    '--user', 'call',
    DBUS_BUS_NAME, DBUS_BUS_PATH, DBUS_BUS_INTERFACE,
    'GetNameOwner', 's', SPOTIFY_MPRIS_SERVICE,
  ];
}

export function spotifyPlayerArgs(tool: SpotifyBusTool, action: string): string[] {
  const method = PLAYER_METHODS[action];
  if (!method) throw new Error('Unknown Spotify action.');
  if (tool === 'gdbus') {
    return [
      'call', '--session',
      '--dest', SPOTIFY_MPRIS_SERVICE,
      '--object-path', SPOTIFY_MPRIS_OBJECT_PATH,
      '--method', SPOTIFY_PLAYER_INTERFACE + '.' + method,
    ];
  }
  return [
    '--user', 'call',
    SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, method,
  ];
}

export function spotifyMetadataArgs(tool: SpotifyBusTool): string[] {
  if (tool === 'gdbus') {
    return [
      'call', '--session',
      '--dest', SPOTIFY_MPRIS_SERVICE,
      '--object-path', SPOTIFY_MPRIS_OBJECT_PATH,
      '--method', PROPERTIES_INTERFACE + '.Get',
      SPOTIFY_PLAYER_INTERFACE, 'Metadata',
    ];
  }
  return [
    '--user', 'get-property',
    SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, 'Metadata',
  ];
}

export function parseNameOwner(text: string): string | null {
  const match = String(text ?? '').match(/:[0-9]+\.[0-9]+/);
  return match ? match[0] : null;
}

function unescapeQuoted(value: string): string {
  return value.replace(
    /\\x([0-9a-fA-F]{2})|\\(.)/g,
    (_match: string, hex: string | undefined, ch: string | undefined) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      if (ch === 'n') return '\n';
      if (ch === 't') return '\t';
      if (ch === 'r') return '\r';
      return ch ?? '';
    }
  );
}

function nonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() ? value : undefined;
}

function nonBlankList(values: string[]): string[] {
  return values.filter((value) => value.trim());
}

function quotedStrings(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unescapeQuoted(m[1]));
}

function singleQuotedStrings(text: string): string[] {
  return [...text.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => unescapeQuoted(m[1]));
}

export function parseSpotifyMetadata(text: string): SpotifyMetadata {
  const out: SpotifyMetadata = {};
  const input = typeof text === 'string' ? text : String(text ?? '');
  if (!input) return out;

  // gdbus renders a variant dict with single-quoted keys and <...> wrappers.
  if (/'xesam:(?:title|artist|album)'/.test(input)) {
    const title = input.match(/'xesam:title':\s*<'((?:[^'\\]|\\.)*)'>/);
    const cleanTitle = title ? nonBlank(unescapeQuoted(title[1])) : undefined;
    if (cleanTitle) out.title = cleanTitle;
    const album = input.match(/'xesam:album':\s*<'((?:[^'\\]|\\.)*)'>/);
    const cleanAlbum = album ? nonBlank(unescapeQuoted(album[1])) : undefined;
    if (cleanAlbum) out.album = cleanAlbum;
    // Scan the artist list respecting quoted strings: a name may itself
    // contain ']>' and must not end the list early.
    let handledArtist = false;
    const artistKey = input.indexOf("'xesam:artist':");
    if (artistKey !== -1) {
      const open = input.indexOf('[', artistKey);
      const between = open === -1 ? '' : input.slice(artistKey + "'xesam:artist':".length, open);
      if (open !== -1 && /^\s*<\s*$/.test(between)) {
        let inString = false;
        let escaped = false;
        let close = -1;
        for (let i = open + 1; i < input.length; i += 1) {
          const ch = input[i];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === "'") inString = false;
          } else if (ch === "'") inString = true;
          else if (ch === ']') { close = i; break; }
        }
        if (close !== -1) {
          const artists = nonBlankList(singleQuotedStrings(input.slice(open + 1, close)));
          if (artists.length) out.artist = artists;
          handledArtist = true;
        }
      }
    }
    if (!handledArtist) {
      const artist = input.match(/'xesam:artist':\s*<'((?:[^'\\]|\\.)*)'>/);
      const cleanArtist = artist ? nonBlank(unescapeQuoted(artist[1])) : undefined;
      if (cleanArtist) out.artist = [cleanArtist];
    }
    return out;
  }

  // busctl prints an a{sv} dict with double-quoted keys, one entry per line.
  const lines = input.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const keyMatch = lines[i].match(/"(xesam:(title|artist|album))"/);
    if (!keyMatch) continue;
    const field = keyMatch[2];
    const rest = lines[i].slice(lines[i].indexOf(keyMatch[0]) + keyMatch[0].length);
    const values = quotedStrings(rest);
    if (field === 'title') {
      const cleanTitle = nonBlank(values[0]);
      if (cleanTitle) out.title = cleanTitle;
    } else if (field === 'album') {
      const cleanAlbum = nonBlank(values[0]);
      if (cleanAlbum) out.album = cleanAlbum;
    } else {
      const artists = [...values];
      for (let j = i + 1; j < lines.length; j += 1) {
        const lone = lines[j].match(/^\s+"((?:[^"\\]|\\.)*)"\s*$/);
        if (!lone) break;
        artists.push(unescapeQuoted(lone[1]));
      }
      const cleanArtists = nonBlankList(artists);
      if (cleanArtists.length) out.artist = cleanArtists;
    }
  }
  return out;
}

export type SpotifyExec = (file: string, args: string[]) => Promise<string>;

let execOverride: SpotifyExec | null = null;

/** Test seam: replace busctl/gdbus execution so tests never touch the bus. */
export function __setSpotifyExecForTests(exec: SpotifyExec | null): void {
  execOverride = exec;
}

async function execSpotify(file: string, args: string[]): Promise<string> {
  if (execOverride) return execOverride(file, args);
  const { stdout } = await execFileAsync(file, args, { timeout: 5000, maxBuffer: 1024 * 1024 });
  return String(stdout ?? '');
}

async function callBus(argsFor: (tool: SpotifyBusTool) => string[]): Promise<string> {
  try {
    return await execSpotify('busctl', argsFor('busctl'));
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'ENOENT') {
      return execSpotify('gdbus', argsFor('gdbus'));
    }
    throw error;
  }
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? '');
  return (message || stderr || 'Spotify check failed').trim();
}

function isNotRunningError(error: unknown): boolean {
  const text = errorText(error) + ' ' + String((error as { stderr?: unknown } | null)?.stderr ?? '');
  return /NameHasNoOwner|ServiceUnknown|no such name|Could not get owner|was not provided by any \.service files/i.test(text);
}

/** User-facing failures are generic; raw exec details stay in server logs only. */
const STATUS_CHECK_ERROR = 'Could not check Spotify desktop status.';

function warnSpotifyFailure(context: string, error: unknown): void {
  console.warn('[spotify] ' + context + ' failed: ' + errorText(error).slice(0, 200));
}

async function spotifyAvailable(): Promise<boolean> {
  try {
    const out = await callBus((tool) => spotifyNameOwnerArgs(tool));
    return parseNameOwner(out) !== null;
  } catch (error) {
    if (isNotRunningError(error)) return false;
    throw error;
  }
}

const NOT_RUNNING_MESSAGE = 'Spotify is not running — open the Spotify desktop app and try again.';

export async function getSpotifyStatus(): Promise<SpotifyStatus> {
  try {
    const available = await spotifyAvailable();
    // Read the opt-in after the bus check so the snapshot is as of return,
    // not a stale pre-check value if connect/disconnect raced the check.
    return { available, connected: getSpotifyDesktopConnected() };
  } catch (error) {
    warnSpotifyFailure('status check', error);
    return { available: false, connected: getSpotifyDesktopConnected(), error: STATUS_CHECK_ERROR };
  }
}

export async function connectSpotify(): Promise<SpotifyStatus> {
  const status = await getSpotifyStatus();
  if (status.error) return { ...status, connected: getSpotifyDesktopConnected() };
  if (!status.available) {
    return {
      available: false,
      connected: getSpotifyDesktopConnected(),
      error: 'Spotify desktop is not running — open Spotify and try again.',
    };
  }
  setSpotifyDesktopConnected(true);
  return { available: true, connected: getSpotifyDesktopConnected() };
}

export async function disconnectSpotify(): Promise<SpotifyStatus> {
  setSpotifyDesktopConnected(false);
  const status = await getSpotifyStatus();
  return { ...status, connected: getSpotifyDesktopConnected() };
}

/**
 * Match only simple, direct Spotify requests for the whole chat message.
 * Anything longer or indirect — generic song/search requests, quoted or
 * hypothetical phrasing, schedules, compound requests, or questions about
 * how to do it — returns null and falls through to normal chat handling.
 */
export function parseSpotifyChatAction(text: string): SpotifyAction | null {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw || raw.length > 160 || /[\n\r]/.test(raw)) return null;
  // Quoted prompts are mentions, not direct requests.
  if (raw.includes('"') || raw.includes(String.fromCharCode(96)) || /[“”]/.test(raw)) return null;
  if (raw.startsWith("'") || raw.startsWith('‘')) return null;

  const normalized = raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.?!]+$/, '')
    .trim();
  if (!normalized || !/\bspotify\b/.test(normalized)) return null;
  if (/\b(?:if|when|whenever|would|should|imagine|hypothetically|schedule|scheduled|scheduling|every|daily|tomorrow|later|remind|automatically|background)\b/.test(normalized)) return null;
  if (/\b(?:search|find|look\s+for)\b/.test(normalized)) return null;

  const core = normalized
    .replace(/^(?:hey\s+mark|mark)\s*[:,]?\s+/, '')
    .replace(/^(?:please\s+|(?:can|could|will)\s+you\s+(?:please\s+)?)/, '')
    .replace(/\s+please$/, '')
    .trim();
  if (!core) return null;

  const patterns: Array<[SpotifyAction, RegExp[]]> = [
    ['now_playing', [
      /^(?:tell\s+me\s+)?what(?:'s| is)\s+(?:now\s+playing|playing|on)(?:\s+on)?\s*spotify(?:\s+now)?$/,
      /^(?:tell\s+me\s+)?what\s+(?:song|track)\s+(?:is\s+)?playing\s+on\s+spotify$/,
      /^(?:tell\s+me\s+)?which\s+(?:song|track)\s+is\s+playing\s+on\s+spotify$/,
      /^(?:now\s+playing|currently\s+playing)(?:\s+on)?\s*spotify$/,
      /^current(?:ly)?\s+(?:playing\s+)?(?:song|track)(?:\s+is\s+playing)?\s+on\s+spotify$/,
    ]],
    ['play', [
      /^(?:press\s+play|play|resume|unpause|continue)(?:\s+playback)?(?:\s+on)?\s*spotify(?:\s+playback)?$/,
      /^(?:start|begin)\s+(?:playing|playback)(?:\s+on)?\s*spotify$/,
    ]],
    ['pause', [
      /^(?:press\s+pause|pause|stop)(?:\s+(?:the\s+)?(?:music|playback|song|track))?(?:\s+on)?\s*spotify(?:\s+(?:music|playback))?$/,
    ]],
    ['next', [
      /^(?:(?:go|skip|jump)\s+to\s+(?:the\s+)?next|next|skip)(?:\s+(?:this\s+)?(?:track|song))?(?:\s+on)?\s*spotify$/,
    ]],
    ['previous', [
      /^(?:(?:go|jump)\s+back\s+to\s+(?:the\s+)?|back\s+to\s+(?:the\s+)?)?(?:previous|prev)(?:\s+(?:this\s+)?(?:track|song))?(?:\s+on)?\s*spotify$/,
      /^(?:skip\s+back|go\s+back|jump\s+back)(?:\s+(?:to\s+(?:the\s+)?(?:previous|prev)(?:\s+(?:track|song))?))?(?:\s+on)?\s*spotify$/,
    ]],
  ];

  for (const [action, regexes] of patterns) {
    if (regexes.some((regex) => regex.test(core))) return action;
  }
  return null;
}

/**
 * Control the local Spotify desktop player over MPRIS (busctl, with a
 * gdbus fallback when busctl is missing). Only the allowlisted actions
 * run, and only after the explicit in-Mark connection opt-in. Never
 * throws: failures come back as { ok: false } for chat to show verbatim.
 */
export async function runSpotifyAction(action: string): Promise<SpotifyActionResult> {
  if (!ALLOWED_ACTIONS.includes(action)) {
    return { ok: false, message: 'Unknown Spotify action.' };
  }
  if (!getSpotifyDesktopConnected()) {
    return { ok: false, message: 'Spotify is not connected in Mark' };
  }

  let available: boolean;
  try {
    available = await spotifyAvailable();
  } catch (error) {
    warnSpotifyFailure('availability check', error);
    return { ok: false, message: STATUS_CHECK_ERROR };
  }
  if (!available) return { ok: false, message: NOT_RUNNING_MESSAGE };

  try {
    if (action === 'now_playing') {
      const raw = await callBus((tool) => spotifyMetadataArgs(tool));
      const metadata = parseSpotifyMetadata(raw);
      if (!metadata.title || !metadata.title.trim()) {
        return { ok: false, message: 'No track metadata available from Spotify right now.' };
      }
      const artists = (metadata.artist ?? []).filter((artist) => artist && artist.trim());
      let message = metadata.title;
      if (artists.length) message += ' — ' + artists.join(', ');
      if (metadata.album && metadata.album.trim()) message += ' (' + metadata.album + ')';
      return { ok: true, message };
    }

    await callBus((tool) => spotifyPlayerArgs(tool, action));
    return { ok: true, message: CONTROL_MESSAGES[action] };
  } catch (error) {
    if (isNotRunningError(error)) return { ok: false, message: NOT_RUNNING_MESSAGE };
    warnSpotifyFailure('playback action', error);
    return { ok: false, message: 'Could not control Spotify right now.' };
  }
}
