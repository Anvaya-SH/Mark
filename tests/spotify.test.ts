import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import {
  SPOTIFY_MPRIS_OBJECT_PATH,
  SPOTIFY_MPRIS_SERVICE,
  SPOTIFY_PLAYER_INTERFACE,
  __setSpotifyExecForTests,
  connectSpotify,
  disconnectSpotify,
  getSpotifyStatus,
  parseNameOwner,
  parseSpotifyMetadata,
  runSpotifyAction,
  spotifyMetadataArgs,
  spotifyNameOwnerArgs,
  spotifyPlayerArgs,
} from '../server/spotify';
import {
  db,
  getConnectors,
  getSpotifyDesktopConnected,
  setSpotifyDesktopConnected,
  syncSpotifyConnectorRow,
  toggleConnector,
} from '../server/db';
import { app } from '../server/index';

// Isolated: npm test forces MARK_DB_PATH=:memory: (scripts/vitest.mjs). The
// exec runner is fake throughout — no real busctl/gdbus, no playback.

type Handler = (file: string, args: string[]) => string;

function fakeError(message: string, code?: string): Error {
  const err = new Error(message) as Error & { stderr: string; code?: string };
  err.stderr = message;
  err.code = code;
  return err;
}

const noOwner = () => fakeError("org.freedesktop.DBus.Error.NameHasNoOwner: Could not get owner of name 'org.mpris.MediaPlayer2.spotify': no such name");

let calls: { file: string; args: string[] }[] = [];
let handler: Handler = () => {
  throw noOwner();
};

const defaultHandler: Handler = (_file, args) => {
  if (args.some((a) => a.includes('GetNameOwner'))) return 's ":1.255"\n';
  return '';
};

function resetState() {
  calls = [];
  handler = defaultHandler;
  setSpotifyDesktopConnected(false);
}

beforeEach(() => {
  resetState();
});

afterEach(() => {
  resetState();
});

afterAll(() => {
  __setSpotifyExecForTests(null);
});

__setSpotifyExecForTests(async (file, args) => {
  calls.push({ file, args });
  return handler(file, args);
});

describe('fixed MPRIS argv', () => {
  it('targets only org.mpris.MediaPlayer2.spotify', () => {
    expect(SPOTIFY_MPRIS_SERVICE).toBe('org.mpris.MediaPlayer2.spotify');
    expect(spotifyNameOwnerArgs('busctl')).toEqual([
      '--user', 'call', 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
      'GetNameOwner', 's', 'org.mpris.MediaPlayer2.spotify',
    ]);
    expect(spotifyPlayerArgs('busctl', 'play')).toEqual([
      '--user', 'call', SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, 'Play',
    ]);
    expect(spotifyPlayerArgs('gdbus', 'next')).toEqual([
      'call', '--session', '--dest', SPOTIFY_MPRIS_SERVICE, '--object-path', SPOTIFY_MPRIS_OBJECT_PATH,
      '--method', 'org.mpris.MediaPlayer2.Player.Next',
    ]);
    expect(spotifyMetadataArgs('busctl')).toContain('Metadata');
    expect(spotifyMetadataArgs('gdbus')).toContain('org.freedesktop.DBus.Properties.Get');
  });

  it('parses name-owner replies from busctl and gdbus', () => {
    expect(parseNameOwner('s ":1.255"\n')).toBe(':1.255');
    expect(parseNameOwner("(':1.42',)\n")).toBe(':1.42');
    expect(parseNameOwner('')).toBeNull();
  });
});

describe('explicit persisted opt-in (legacy fake toggle never trusted)', () => {
  it('reports disconnected before any explicit connect, even with a legacy row', () => {
    db.prepare("DELETE FROM kv_store WHERE key = 'spotifyDesktopConnected'").run();
    db.prepare("UPDATE connectors SET connected = 1, accountLabel = 'Connected' WHERE id = 'spotify'").run();
    expect(getSpotifyDesktopConnected()).toBe(false);
    syncSpotifyConnectorRow();
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(false);
  });

  it('connect/disconnect persist and mirror to the connector row', async () => {
    expect(await connectSpotify()).toEqual({ available: true, connected: true });
    expect(getSpotifyDesktopConnected()).toBe(true);
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(true);
    expect(await disconnectSpotify()).toEqual({ available: true, connected: false });
    expect(getSpotifyDesktopConnected()).toBe(false);
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(false);
  });

  it('toggleConnector("spotify", ...) cannot mint or clear the opt-in (availability-gated connectSpotify only)', () => {
    expect(getSpotifyDesktopConnected()).toBe(false);
    toggleConnector('spotify', true);
    expect(getSpotifyDesktopConnected()).toBe(false);
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(false);

    setSpotifyDesktopConnected(true);
    toggleConnector('spotify', false);
    expect(getSpotifyDesktopConnected()).toBe(true);
  });
});

describe('status', () => {
  it('available=false with no error when the player owns no name', async () => {
    handler = () => {
      throw noOwner();
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false });
  });

  it('surfaces unexpected availability-check failures as a clean generic error without leaking raw exec details', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      handler = () => {
        throw fakeError('bus exploded busctl --user call org.mpris.MediaPlayer2.spotify Play RAWARGV');
      };
      const status = await getSpotifyStatus();
      expect(status.available).toBe(false);
      expect(status.error).toBe('Could not check Spotify desktop status.');
      expect(status.error).not.toContain('busctl');
      expect(status.error).not.toContain('RAWARGV');
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('runSpotifyAction', () => {
  it('rejects non-allowlisted actions without touching the bus', async () => {
    setSpotifyDesktopConnected(true);
    for (const action of ['shuffle', 'Play', '', 'play; rm -rf /', 'previous_track']) {
      const result = await runSpotifyAction(action);
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses every action without the explicit connection, without touching the bus', async () => {
    for (const action of ['play', 'pause', 'next', 'previous', 'now_playing']) {
      const result = await runSpotifyAction(action);
      expect(result).toEqual({ ok: false, message: 'Spotify is not connected in Mark' });
    }
    expect(calls).toHaveLength(0);
  });

  it('does not play when connected but the player is not running', async () => {
    setSpotifyDesktopConnected(true);
    handler = () => {
      throw noOwner();
    };
    const result = await runSpotifyAction('play');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('not running');
    expect(calls.every((c) => c.args.some((a) => a.includes('GetNameOwner')))).toBe(true);
  });

  it('never leaks raw exec errors from the availability check', async () => {
    setSpotifyDesktopConnected(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      handler = () => {
        throw fakeError('boom gdbus call --dest org.mpris.MediaPlayer2.spotify RAWARGV');
      };
      const result = await runSpotifyAction('play');
      expect(result).toEqual({ ok: false, message: 'Could not check Spotify desktop status.' });
      expect(result.message).not.toContain('gdbus');
      expect(result.message).not.toContain('RAWARGV');
    } finally {
      warn.mockRestore();
    }
  });

  it('never leaks raw exec errors from a player action', async () => {
    setSpotifyDesktopConnected(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      handler = (_file, args) => {
        if (args.some((a) => a.includes('GetNameOwner'))) return 's ":1.255"\n';
        throw fakeError('boom busctl --user call org.mpris.MediaPlayer2.Player Play RAWARGV');
      };
      const result = await runSpotifyAction('play');
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain('busctl');
      expect(result.message).not.toContain('RAWARGV');
      expect(result.message).not.toContain('org.mpris');
    } finally {
      warn.mockRestore();
    }
  });

  it('sends fixed Play/Pause/Next/Previous calls', async () => {
    setSpotifyDesktopConnected(true);
    const expected: Record<string, string> = {
      play: 'Play',
      pause: 'Pause',
      next: 'Next',
      previous: 'Previous',
    };
    for (const [action, method] of Object.entries(expected)) {
      calls = [];
      const result = await runSpotifyAction(action);
      expect(result.ok).toBe(true);
      const playerCall = calls.find((c) => c.args.includes(method));
      expect(playerCall?.file).toBe('busctl');
      expect(playerCall?.args).toEqual([
        '--user', 'call', SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, method,
      ]);
    }
  });

  it('falls back to gdbus when busctl is missing (ENOENT)', async () => {
    setSpotifyDesktopConnected(true);
    handler = (file, args) => {
      if (file === 'busctl') throw fakeError('spawn busctl ENOENT', 'ENOENT');
      if (args.some((a) => a.includes('GetNameOwner'))) return "(':1.99',)\n";
      return '';
    };
    const result = await runSpotifyAction('pause');
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.file === 'gdbus' && c.args.includes('org.mpris.MediaPlayer2.Player.Pause'))).toBe(true);
  });

  it('now_playing parses busctl metadata', async () => {
    setSpotifyDesktopConnected(true);
    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) return 's ":1.255"\n';
      return [
        'a{sv} 4',
        '  "mpris:trackid" o "/org/mpris/MediaPlayer2/Track/1"',
        '  "xesam:album" s "Album One"',
        '  "xesam:artist" as 1 "Artist One"',
        '  "xesam:title" s "Song One"',
        '',
      ].join('\n');
    };
    const result = await runSpotifyAction('now_playing');
    expect(result).toEqual({ ok: true, message: 'Song One — Artist One (Album One)' });
    expect(calls.some((c) => c.args.includes('Metadata'))).toBe(true);
  });

  it('now_playing parses gdbus metadata and reports missing metadata', async () => {
    setSpotifyDesktopConnected(true);
    expect(
      parseSpotifyMetadata(
        "(<{'mpris:trackid': <objectpath '/org/mpris/MediaPlayer2/Track/2'>, 'xesam:artist': <['Artist Two']>, 'xesam:title': <'Song Two'>}>,)\n"
      )
    ).toEqual({ title: 'Song Two', artist: ['Artist Two'] });

    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) return 's ":1.255"\n';
      return 'a{sv} 0\n';
    };
    const result = await runSpotifyAction('now_playing');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('No track metadata');
  });
});

describe('HTTP routes', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (path: string, headers: Record<string, string> = {}, body: unknown = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it('GET /api/spotify/status returns availability + explicit connected only', async () => {
    const res = await fetch(`${base}/api/spotify/status`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: true, connected: false });
  });

  it('POST connect persists for loopback same-origin; cross-origin is refused', async () => {
    const refused = await post('/api/spotify/connect', { origin: 'https://evil.example' });
    expect(refused.status).toBe(403);
    expect(getSpotifyDesktopConnected()).toBe(false);

    const ok = await post('/api/spotify/connect', { origin: base });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ available: true, connected: true });
    expect(getSpotifyDesktopConnected()).toBe(true);

    const off = await post('/api/spotify/disconnect', { origin: base });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ available: true, connected: false });
  });

  it('connector toggle for spotify is the real connect, guarded the same way', async () => {
    const refused = await post('/api/connectors/spotify/toggle', { origin: 'https://evil.example' }, { connected: true });
    expect(refused.status).toBe(403);
    expect(getSpotifyDesktopConnected()).toBe(false);

    const ok = await post('/api/connectors/spotify/toggle', { origin: base }, { connected: true });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { connector: { id: string; connected: boolean }; spotify: { available: boolean; connected: boolean } };
    expect(body.connector).toMatchObject({ id: 'spotify', connected: true });
    expect(body.spotify).toEqual({ available: true, connected: true });

    const off = await post('/api/connectors/spotify/toggle', { origin: base }, { connected: false });
    expect(off.status).toBe(200);
    expect(getSpotifyDesktopConnected()).toBe(false);
  });

  it('status HTTP errors are generic and leak no raw exec details', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      handler = () => {
        throw fakeError('boom busctl RAWARGV');
      };
      const res = await fetch(base + '/api/spotify/status');
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('RAWARGV');
      expect(text).not.toContain('busctl');
      expect(JSON.parse(text).error).toBe('Could not check Spotify desktop status.');
    } finally {
      warn.mockRestore();
    }
  });

  it('other connector toggles keep their previous behaviour', async () => {
    const res = await post('/api/connectors/slack/toggle', {}, { connected: true });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { connector: { id: string; connected: boolean } };
    expect(body.connector).toMatchObject({ id: 'slack', connected: true });
    toggleConnector('slack', false);
  });
});