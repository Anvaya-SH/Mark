import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setSpotifyExecForTests,
  connectSpotify,
  disconnectSpotify,
  getSpotifyStatus,
  parseSpotifyMetadata,
  runSpotifyAction,
} from '../server/spotify';
import { getSpotifyDesktopConnected, setSpotifyDesktopConnected } from '../server/db';

// Slice A34: connection-state honesty, MPRIS absence, metadata robustness,
// reconnect behaviour. Fake exec only — no real busctl/gdbus, no playback,
// in-memory DB (scripts/vitest.mjs forces MARK_DB_PATH=:memory:).

type Handler = (file: string, args: string[]) => string;

function fakeError(message: string, code?: string): Error {
  const err = new Error(message) as Error & { stderr: string; code?: string };
  err.stderr = message;
  err.code = code;
  return err;
}

const noOwner = () =>
  fakeError(
    "org.freedesktop.DBus.Error.NameHasNoOwner: Could not get owner of name 'org.mpris.MediaPlayer2.spotify': no such name"
  );

const serviceUnknown = () =>
  fakeError(
    'org.freedesktop.DBus.Error.ServiceUnknown: The name org.mpris.MediaPlayer2.spotify was not provided by any .service files'
  );

const ownerReply = 's ":1.255"\n';
const NOT_RUNNING = 'Spotify is not running — open the Spotify desktop app and try again.';
const STATUS_CHECK_ERROR = 'Could not check Spotify desktop status.';

let calls: { file: string; args: string[] }[] = [];
let handler: Handler = () => ownerReply;

const defaultHandler: Handler = (_file, args) => {
  if (args.some((a) => a.includes('GetNameOwner'))) return ownerReply;
  return '';
};

function resetState() {
  calls = [];
  handler = defaultHandler;
  setSpotifyDesktopConnected(false);
}

__setSpotifyExecForTests(async (file, args) => {
  calls.push({ file, args });
  return handler(file, args);
});

beforeEach(() => {
  resetState();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  resetState();
});

afterAll(() => {
  __setSpotifyExecForTests(null);
});

function busctlMetadata(lines: string[]): string {
  return ['a{sv} 3', ...lines, ''].join('\n');
}

function asBusctl(metadataText: string): Handler {
  return (_file, args) => {
    if (args.some((a) => a.includes('GetNameOwner'))) return ownerReply;
    return metadataText;
  };
}

describe('parseSpotifyMetadata — missing / blank fields (busctl)', () => {
  it('omits a missing title instead of inventing one', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata([
        '  "xesam:album" s "Album One"',
        '  "xesam:artist" as 1 "Artist One"',
      ])
    );
    expect(parsed).toEqual({ album: 'Album One', artist: ['Artist One'] });
    expect('title' in parsed).toBe(false);
  });

  it('returns title-only metadata when artist/album are absent', () => {
    expect(parseSpotifyMetadata(busctlMetadata(['  "xesam:title" s "Song One"']))).toEqual({
      title: 'Song One',
    });
  });

  it('treats an empty title as missing', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata(['  "xesam:title" s ""', '  "xesam:artist" as 1 "Artist One"'])
    );
    expect(parsed).toEqual({ artist: ['Artist One'] });
  });

  it('treats a whitespace-only title and album as missing', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata([
        '  "xesam:title" s "   "',
        '  "xesam:album" s "  "',
        '  "xesam:artist" as 1 "Artist One"',
      ])
    );
    expect(parsed).toEqual({ artist: ['Artist One'] });
    expect('title' in parsed).toBe(false);
    expect('album' in parsed).toBe(false);
  });

  it('filters empty/whitespace artist entries but keeps real ones', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata([
        '  "xesam:artist" as 3 ""',
        '    "  "',
        '    "Real Artist"',
        '  "xesam:title" s "Song One"',
      ])
    );
    expect(parsed.artist).toEqual(['Real Artist']);
  });

  it('omits artist entirely when every entry is blank', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata(['  "xesam:artist" as 2 ""', '    "  "', '  "xesam:title" s "Song One"'])
    );
    expect(parsed).toEqual({ title: 'Song One' });
    expect('artist' in parsed).toBe(false);
  });

  it('collects multi-line artists and stops at the next key', () => {
    const parsed = parseSpotifyMetadata(
      busctlMetadata([
        '  "xesam:artist" as 2 "Artist One"',
        '    "Artist Two"',
        '  "xesam:title" s "Song One"',
      ])
    );
    expect(parsed).toEqual({ title: 'Song One', artist: ['Artist One', 'Artist Two'] });
  });

  it('unescapes quotes and backslashes in busctl strings', () => {
    expect(parseSpotifyMetadata(busctlMetadata(['  "xesam:title" s "Song \\"One\\""']))).toEqual({
      title: 'Song "One"',
    });
    expect(parseSpotifyMetadata(busctlMetadata(['  "xesam:title" s "C:\\\\Path"']))).toEqual({
      title: 'C:\\Path',
    });
  });

  it('decodes \\n, \\t and \\xNN escapes instead of dropping the backslash letter', () => {
    expect(
      parseSpotifyMetadata(busctlMetadata(['  "xesam:title" s "A\\nB\\tC\\x41D\\\\E"']))
    ).toEqual({ title: 'A\nB\tCAD\\E' });
  });

  it('returns {} for an empty dict or a trackid-only reply', () => {
    expect(parseSpotifyMetadata('a{sv} 0\n')).toEqual({});
    expect(
      parseSpotifyMetadata(busctlMetadata(['  "mpris:trackid" o "/org/mpris/MediaPlayer2/Track/1"']))
    ).toEqual({});
  });

  it('never throws on nullish or non-string runtime input', () => {
    expect(parseSpotifyMetadata(null as unknown as string)).toEqual({});
    expect(parseSpotifyMetadata(undefined as unknown as string)).toEqual({});
    expect(parseSpotifyMetadata(42 as unknown as string)).toEqual({});
    expect(parseSpotifyMetadata({} as unknown as string)).toEqual({});
  });
});

describe('parseSpotifyMetadata — missing / blank fields (gdbus)', () => {
  it('omits a missing title', () => {
    const parsed = parseSpotifyMetadata(
      "(<{'mpris:trackid': <objectpath '/org/mpris/MediaPlayer2/Track/2'>, 'xesam:artist': <['Artist Two']>, 'xesam:album': <'Album Two'>}>,)\n"
    );
    expect(parsed).toEqual({ artist: ['Artist Two'], album: 'Album Two' });
    expect('title' in parsed).toBe(false);
  });

  it('treats empty gdbus title/album as missing (no empty-string fields)', () => {
    const parsed = parseSpotifyMetadata(
      "(<{'xesam:title': <''>, 'xesam:album': <''>, 'xesam:artist': <['Artist']>}>,)\n"
    );
    expect(parsed).toEqual({ artist: ['Artist'] });
  });

  it('treats whitespace-only gdbus title/album as missing', () => {
    const parsed = parseSpotifyMetadata(
      "(<{'xesam:title': <'   '>, 'xesam:album': <'  '>, 'xesam:artist': <['Artist']>}>,)\n"
    );
    expect(parsed).toEqual({ artist: ['Artist'] });
  });

  it('filters blank gdbus artist entries and omits an empty artist list', () => {
    expect(
      parseSpotifyMetadata(
        "(<{'xesam:title': <'Song'>, 'xesam:artist': <['', '  ', 'Real']>}>,)\n"
      ).artist
    ).toEqual(['Real']);
    const empty = parseSpotifyMetadata(
      "(<{'xesam:title': <'Song'>, 'xesam:artist': <[]>}>,)\n"
    );
    expect(empty).toEqual({ title: 'Song' });
    expect('artist' in empty).toBe(false);
  });

  it('keeps a single-string gdbus artist and drops a blank one', () => {
    expect(
      parseSpotifyMetadata("(<{'xesam:artist': <'Solo Artist'>}>,)\n").artist
    ).toEqual(['Solo Artist']);
    expect(
      parseSpotifyMetadata("(<{'xesam:artist': <'  '>, 'xesam:title': <'Song'>}>,)\n")
    ).toEqual({ title: 'Song' });
  });

  it('unescapes an escaped single quote in a gdbus title', () => {
    expect(parseSpotifyMetadata("(<{'xesam:title': <'It\\'s Mine'>}>,)\n")).toEqual({
      title: "It's Mine",
    });
  });

  it('does not truncate an artist name containing ]> ', () => {
    const parsed = parseSpotifyMetadata(
      "(<{'xesam:artist': <['Band ]> Name', 'Other']>, 'xesam:title': <'Song'>, 'xesam:album': <'Al ]> bum'>}>,)\n"
    );
    expect(parsed).toEqual({
      title: 'Song',
      artist: ['Band ]> Name', 'Other'],
      album: 'Al ]> bum',
    });
  });
});

describe('getSpotifyStatus — offline vs error honesty', () => {
  it('reports offline (available:false, no error) when the name has no owner', async () => {
    handler = () => {
      throw noOwner();
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false });
  });

  it('reports offline, not a check error, on ServiceUnknown', async () => {
    handler = () => {
      throw serviceUnknown();
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false });
  });

  it('classifies a thrown string carrying ServiceUnknown as offline', async () => {
    handler = () => {
      throw 'org.freedesktop.DBus.Error.ServiceUnknown: was not provided by any .service files';
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false });
  });

  it('reports a generic error state (not offline) on unexpected failures, without leaking exec details', async () => {
    handler = () => {
      throw fakeError('bus exploded busctl --user call org.mpris.MediaPlayer2.spotify Play RAWARGV');
    };
    const status = await getSpotifyStatus();
    expect(status).toEqual({ available: false, connected: false, error: STATUS_CHECK_ERROR });
    expect(status.error).not.toContain('RAWARGV');
    expect(status.error).not.toContain('busctl');
  });

  it('reports an error state when neither busctl nor gdbus exists', async () => {
    handler = (file) => {
      throw fakeError('spawn ' + file + ' ENOENT', 'ENOENT');
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false, error: STATUS_CHECK_ERROR });
  });

  it('falls back to gdbus for the owner check when busctl is missing', async () => {
    handler = (file, args) => {
      if (file === 'busctl') throw fakeError('spawn busctl ENOENT', 'ENOENT');
      if (args.some((a) => a.includes('GetNameOwner'))) return "(':1.99',)\n";
      return '';
    };
    expect(await getSpotifyStatus()).toEqual({ available: true, connected: false });
  });

  it('reads connected after the bus check, not a stale pre-check snapshot', async () => {
    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) {
        setSpotifyDesktopConnected(true);
        return ownerReply;
      }
      return '';
    };
    expect(await getSpotifyStatus()).toEqual({ available: true, connected: true });
  });

  it('reflects a disconnect during the check in the error branch too', async () => {
    setSpotifyDesktopConnected(true);
    handler = () => {
      setSpotifyDesktopConnected(false);
      throw fakeError('boom RAWARGV');
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: false, error: STATUS_CHECK_ERROR });
  });
});

describe('connect / disconnect / reconnect behaviour', () => {
  it('does not persist a connection when Spotify is offline', async () => {
    handler = () => {
      throw noOwner();
    };
    expect(await connectSpotify()).toEqual({
      available: false,
      connected: false,
      error: 'Spotify desktop is not running — open Spotify and try again.',
    });
    expect(getSpotifyDesktopConnected()).toBe(false);
  });

  it('does not persist a connection when the status check errors', async () => {
    handler = () => {
      throw fakeError('boom RAWARGV');
    };
    const status = await connectSpotify();
    expect(status.error).toBe(STATUS_CHECK_ERROR);
    expect(status.connected).toBe(false);
    expect(getSpotifyDesktopConnected()).toBe(false);
  });

  it('persists on connect and keeps the opt-in while Spotify is offline', async () => {
    expect(await connectSpotify()).toEqual({ available: true, connected: true });
    handler = () => {
      throw noOwner();
    };
    expect(await getSpotifyStatus()).toEqual({ available: false, connected: true });
    expect(getSpotifyDesktopConnected()).toBe(true);
  });

  it('reconnects after a Spotify restart without re-connecting in Mark', async () => {
    handler = () => {
      throw noOwner();
    };
    expect((await connectSpotify()).connected).toBe(false);

    handler = defaultHandler;
    expect(await connectSpotify()).toEqual({ available: true, connected: true });

    handler = () => {
      throw noOwner();
    };
    await expect(runSpotifyAction('pause')).resolves.toEqual({ ok: false, message: NOT_RUNNING });

    handler = defaultHandler;
    expect(await getSpotifyStatus()).toEqual({ available: true, connected: true });
    await expect(runSpotifyAction('pause')).resolves.toEqual({ ok: true, message: 'Paused Spotify.' });
  });

  it('is idempotent when already connected and available', async () => {
    expect(await connectSpotify()).toEqual({ available: true, connected: true });
    expect(await connectSpotify()).toEqual({ available: true, connected: true });
  });

  it('disconnects cleanly while Spotify is offline (no error)', async () => {
    setSpotifyDesktopConnected(true);
    handler = () => {
      throw noOwner();
    };
    expect(await disconnectSpotify()).toEqual({ available: false, connected: false });
    expect(getSpotifyDesktopConnected()).toBe(false);
  });

  it('disconnects locally even when the follow-up check errors', async () => {
    setSpotifyDesktopConnected(true);
    handler = () => {
      throw fakeError('boom RAWARGV');
    };
    expect(await disconnectSpotify()).toEqual({ available: false, connected: false, error: STATUS_CHECK_ERROR });
    expect(getSpotifyDesktopConnected()).toBe(false);
  });
});

describe('runSpotifyAction — offline race and metadata honesty', () => {
  beforeEach(() => {
    setSpotifyDesktopConnected(true);
  });

  it('maps ServiceUnknown on a control call to not-running (Spotify exited mid-action)', async () => {
    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) return ownerReply;
      throw serviceUnknown();
    };
    await expect(runSpotifyAction('play')).resolves.toEqual({ ok: false, message: NOT_RUNNING });
  });

  it('maps ServiceUnknown on a metadata fetch to not-running', async () => {
    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) return ownerReply;
      throw serviceUnknown();
    };
    await expect(runSpotifyAction('now_playing')).resolves.toEqual({ ok: false, message: NOT_RUNNING });
  });

  it('keeps a generic control error (no leak) for unexpected metadata failures', async () => {
    handler = (_file, args) => {
      if (args.some((a) => a.includes('GetNameOwner'))) return ownerReply;
      throw fakeError('boom gdbus RAWARGV');
    };
    const result = await runSpotifyAction('now_playing');
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('not running');
    expect(result.message).not.toContain('RAWARGV');
    expect(result.message).not.toContain('gdbus');
  });

  it('reports a status-check error, not offline, when no bus tool exists', async () => {
    handler = (file) => {
      throw fakeError('spawn ' + file + ' ENOENT', 'ENOENT');
    };
    await expect(runSpotifyAction('play')).resolves.toEqual({ ok: false, message: STATUS_CHECK_ERROR });
  });

  it('refuses a whitespace-only title instead of claiming it is playing', async () => {
    handler = asBusctl(busctlMetadata(['  "xesam:title" s "   "', '  "xesam:artist" as 1 "Artist"']));
    const result = await runSpotifyAction('now_playing');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('No track metadata');
  });

  it('reports title-only metadata exactly, with no empty artist/album decoration', async () => {
    handler = asBusctl(busctlMetadata(['  "xesam:title" s "Song One"']));
    await expect(runSpotifyAction('now_playing')).resolves.toEqual({ ok: true, message: 'Song One' });
  });

  it('drops whitespace album and blank artists from the now-playing message', async () => {
    handler = asBusctl(
      busctlMetadata([
        '  "xesam:title" s "Song One"',
        '  "xesam:album" s "   "',
        '  "xesam:artist" as 2 ""',
        '    "  "',
      ])
    );
    await expect(runSpotifyAction('now_playing')).resolves.toEqual({ ok: true, message: 'Song One' });
  });

  it('reports gdbus metadata with a missing album without decoration', async () => {
    handler = asBusctl("(<{'xesam:title': <'Song Two'>, 'xesam:artist': <['Artist Two']>}>,)\n");
    await expect(runSpotifyAction('now_playing')).resolves.toEqual({
      ok: true,
      message: 'Song Two — Artist Two',
    });
  });

  it('reports missing gdbus metadata honestly when the title is empty', async () => {
    handler = asBusctl("(<{'xesam:title': <''>, 'xesam:artist': <['Artist Two']>}>,)\n");
    const result = await runSpotifyAction('now_playing');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('No track metadata');
  });
});
