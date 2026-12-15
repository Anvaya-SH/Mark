import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAgentTurn } from '../server/agent';
import { getMessages, setSpotifyDesktopConnected, updatePreferences } from '../server/db';
import {
  SPOTIFY_MPRIS_OBJECT_PATH,
  SPOTIFY_MPRIS_SERVICE,
  SPOTIFY_PLAYER_INTERFACE,
  __setSpotifyExecForTests,
  parseSpotifyChatAction,
  runSpotifyAction,
} from '../server/spotify';

// The bus exec seam is fake throughout — no real busctl/gdbus, no playback.

type Mode = 'ok' | 'down' | 'busctlMissing' | 'missing';

const BUSCTL_METADATA = [
  'a{sv} 3',
  '  "xesam:album" s "Test Album"',
  '  "xesam:artist" as 1 "Test Artist"',
  '  "xesam:title" s "Test Song"',
  '',
].join('\n');

let calls: Array<{ file: string; args: string[] }> = [];
let mode: Mode = 'ok';
let metadataText = BUSCTL_METADATA;

function fakeError(message: string, code?: string): Error {
  const err = new Error(message) as Error & { stderr: string; code?: string };
  err.stderr = message;
  err.code = code;
  return err;
}

function noOwner(): Error {
  return fakeError("org.freedesktop.DBus.Error.NameHasNoOwner: Could not get owner of name 'org.mpris.MediaPlayer2.spotify': no such name");
}

__setSpotifyExecForTests(async (file, args) => {
  calls.push({ file, args: [...args] });
  if (mode === 'missing') throw fakeError('spawn ' + file + ' ENOENT', 'ENOENT');
  if (mode === 'busctlMissing' && file === 'busctl') throw fakeError('spawn busctl ENOENT', 'ENOENT');
  if (mode === 'down') throw noOwner();
  if (args.some((a) => a.includes('GetNameOwner'))) return 's ":1.255"\n';
  if (args.some((a) => a.includes('Metadata') || a.includes('Properties.Get'))) return metadataText;
  return '';
});

afterAll(() => {
  __setSpotifyExecForTests(null);
});

function resetExec(): void {
  calls = [];
  mode = 'ok';
  metadataText = BUSCTL_METADATA;
}

let convSeq = 0;
function nextConv(): string {
  convSeq += 1;
  return 'spotify-chat-' + convSeq;
}

describe('parseSpotifyChatAction positives', () => {
  const cases: Array<[string, string]> = [
    ['pause Spotify', 'pause'],
    ['Pause Spotify.', 'pause'],
    ['please pause Spotify', 'pause'],
    ['Can you pause Spotify?', 'pause'],
    ['Could you please pause Spotify?', 'pause'],
    ['stop Spotify', 'pause'],
    ['pause the music on Spotify', 'pause'],
    ['pause Spotify playback', 'pause'],
    ['resume Spotify', 'play'],
    ['play Spotify', 'play'],
    ['Please resume Spotify.', 'play'],
    ['continue Spotify', 'play'],
    ['unpause Spotify', 'play'],
    ['press play on Spotify', 'play'],
    ['start playing on Spotify', 'play'],
    ['next track on Spotify', 'next'],
    ['next song on Spotify', 'next'],
    ['skip track on Spotify', 'next'],
    ['next on Spotify', 'next'],
    ['skip to the next song on Spotify', 'next'],
    ['go to the next track on Spotify', 'next'],
    ['previous track on Spotify', 'previous'],
    ['prev track on Spotify', 'previous'],
    ['previous song on Spotify', 'previous'],
    ['go back to the previous track on Spotify', 'previous'],
    ['skip back on Spotify', 'previous'],
    ['what’s playing on Spotify?', 'now_playing'],
    ["what's playing on Spotify?", 'now_playing'],
    ['what is playing on Spotify?', 'now_playing'],
    ['what song is playing on Spotify?', 'now_playing'],
    ['which track is playing on Spotify?', 'now_playing'],
    ['tell me what’s playing on Spotify?', 'now_playing'],
    ['now playing on Spotify', 'now_playing'],
    ['currently playing on Spotify', 'now_playing'],
    ['current song on Spotify', 'now_playing'],
    ['Hey Mark, pause Spotify', 'pause'],
  ];
  it.each(cases)('matches %j as %s', (text, action) => {
    expect(parseSpotifyChatAction(text)).toBe(action);
  });
});

describe('parseSpotifyChatAction negatives', () => {
  const cases: string[] = [
    'play a song on Spotify',
    'play some music on Spotify',
    'play my Liked Songs on Spotify',
    'play Taylor Swift on Spotify',
    'search for jazz on Spotify',
    'search Spotify for jazz',
    'find a song on Spotify',
    'open Spotify on my computer and play my Liked Songs',
    '"pause Spotify"',
    "'pause Spotify'",
    'he said "pause Spotify"',
    'if I pause Spotify, what happens?',
    'what would happen if you paused Spotify?',
    'should I pause Spotify?',
    'imagine pausing Spotify',
    'pause Spotify every morning',
    'pause Spotify tomorrow',
    'in five minutes pause Spotify',
    'remind me to pause Spotify later',
    'schedule pause Spotify for tomorrow',
    'how do I pause Spotify?',
    'pause Spotify and then skip ahead',
    'pause the video on YouTube',
    "what's playing?",
    'tell me about Spotify',
    'Spotify is great, isn’t it?',
    '',
  ];
  it.each(cases)('does not match %j', (text) => {
    expect(parseSpotifyChatAction(text)).toBeNull();
  });
});

describe('runSpotifyAction with mocked bus exec', () => {
  beforeEach(() => {
    resetExec();
    setSpotifyDesktopConnected(true);
  });
  afterEach(() => {
    setSpotifyDesktopConnected(false);
    vi.unstubAllGlobals();
  });

  it.each([
    ['play', 'Play', 'Resumed Spotify.'],
    ['pause', 'Pause', 'Paused Spotify.'],
    ['next', 'Next', 'Skipped to the next track on Spotify.'],
    ['previous', 'Previous', 'Went to the previous track on Spotify.'],
  ])('runs %s via busctl and returns its exact message', async (action, method, message) => {
    await expect(runSpotifyAction(action)).resolves.toEqual({ ok: true, message });
    expect(calls).toContainEqual({
      file: 'busctl',
      args: ['--user', 'call', SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, method],
    });
  });

  it('rejects non-allowlisted actions without touching the bus', async () => {
    for (const action of ['shuffle', 'Play', '', 'previous_track', 'resume']) {
      const result = await runSpotifyAction(action);
      expect(result.ok).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses every action without the explicit connection, without touching the bus', async () => {
    setSpotifyDesktopConnected(false);
    for (const action of ['play', 'pause', 'next', 'previous', 'now_playing']) {
      await expect(runSpotifyAction(action)).resolves.toEqual({ ok: false, message: 'Spotify is not connected in Mark' });
    }
    expect(calls).toHaveLength(0);
  });

  it('does not play when connected but the player is not running', async () => {
    mode = 'down';
    const result = await runSpotifyAction('play');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('not running');
    expect(calls.every((c) => c.args.some((a) => a.includes('GetNameOwner')))).toBe(true);
  });

  it('falls back to gdbus when busctl is missing', async () => {
    mode = 'busctlMissing';
    const result = await runSpotifyAction('pause');
    expect(result.ok).toBe(true);
    expect(calls.some((c) => c.file === 'gdbus' && c.args.includes('org.mpris.MediaPlayer2.Player.Pause'))).toBe(true);
  });

  it('returns ok:false without throwing when no bus tool is available', async () => {
    mode = 'missing';
    const result = await runSpotifyAction('pause');
    expect(result.ok).toBe(false);
  });

  it('reports the playing track for now_playing', async () => {
    await expect(runSpotifyAction('now_playing')).resolves.toEqual({
      ok: true,
      message: 'Test Song — Test Artist (Test Album)',
    });
    expect(calls.some((c) => c.args.includes('Metadata'))).toBe(true);
  });

  it('reports missing metadata for now_playing', async () => {
    metadataText = 'a{sv} 0\n';
    const result = await runSpotifyAction('now_playing');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('No track metadata');
  });
});

describe('Spotify requests in normal chat (runAgentTurn)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetExec();
    setSpotifyDesktopConnected(true);
    updatePreferences({
      activeProvider: 'openai',
      activeModel: 'test-model',
      apiKeys: { openai: 'test-key' },
      dailyMemoryAutoExtract: false,
    });
    fetchMock = vi.fn().mockResolvedValue(
      Response.json({ choices: [{ message: { content: 'Normal chat reply.' } }] })
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    setSpotifyDesktopConnected(false);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('pause Spotify is answered locally with the exact helper response and saved in chat', async () => {
    const conversationId = nextConv();
    const reply = await runAgentTurn({ conversationId, userMessageId: 'user-spotify-pause', userText: 'pause Spotify', fromComposer: true });
    expect(reply.content).toBe('Paused Spotify.');
    expect(calls).toContainEqual({
      file: 'busctl',
      args: ['--user', 'call', SPOTIFY_MPRIS_SERVICE, SPOTIFY_MPRIS_OBJECT_PATH, SPOTIFY_PLAYER_INTERFACE, 'Pause'],
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getMessages(conversationId).map((m) => m.content)).toContain('Paused Spotify.');
  });

  it('resume Spotify resumes via the play action without calling the model', async () => {
    const reply = await runAgentTurn({ conversationId: nextConv(), userMessageId: 'user-spotify-resume', userText: 'resume Spotify', fromComposer: true });
    expect(reply.content).toBe('Resumed Spotify.');
    expect(calls.some((c) => c.args.includes('Play'))).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('what’s playing on Spotify? reports the mocked track in normal chat', async () => {
    const reply = await runAgentTurn({ conversationId: nextConv(), userMessageId: 'user-spotify-now', userText: 'what’s playing on Spotify?', fromComposer: true });
    expect(reply.content).toBe('Test Song — Test Artist (Test Album)');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('without the explicit connection, chat shows the exact not-connected message', async () => {
    setSpotifyDesktopConnected(false);
    const reply = await runAgentTurn({ conversationId: nextConv(), userMessageId: 'user-spotify-off', userText: 'pause Spotify', fromComposer: true });
    expect(reply.content).toBe('Spotify is not connected in Mark');
    expect(calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a player that is not running is reported in chat instead of falling back to the model', async () => {
    mode = 'down';
    const reply = await runAgentTurn({ conversationId: nextConv(), userMessageId: 'user-spotify-down', userText: 'pause Spotify', fromComposer: true });
    expect(reply.content).toContain('not running');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    'play a song on Spotify',
    '"pause Spotify"',
    'what would happen if you paused Spotify?',
    'pause Spotify every morning',
    'open Spotify on my computer and play my Liked Songs',
  ])('falls through to normal chat without touching Spotify: %j', async (userText) => {
    const reply = await runAgentTurn({ conversationId: nextConv(), userMessageId: 'user-spotify-neg', userText, fromComposer: true });
    expect(reply.content).toBe('Normal chat reply.');
    expect(fetchMock).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  // Voice, Home-card, project-seed, and text-channel turns do not set
  // fromComposer; only an explicit composer turn may take the shortcut.
  it.each([
    ['omitted fromComposer', {}],
    ['fromComposer: false', { fromComposer: false }],
  ])('non-composer turns (%s) fall through to normal chat without touching Spotify', async (_label, origin) => {
    const reply = await runAgentTurn({
      conversationId: nextConv(),
      userMessageId: 'user-spotify-noncomposer',
      userText: 'pause Spotify',
      ...origin,
    });
    expect(reply.content).toBe('Normal chat reply.');
    expect(fetchMock).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('scheduled/paced turns (suppressIfNoMsg) never trigger Spotify', async () => {
    const reply = await runAgentTurn({
      conversationId: nextConv(),
      userMessageId: 'user-spotify-sched',
      userText: 'pause Spotify',
      fromComposer: true,
      suppressIfNoMsg: true,
    });
    expect(reply.content).toBe('Normal chat reply.');
    expect(fetchMock).toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('durable task runs never trigger the Spotify shortcut', async () => {
    await expect(runAgentTurn({
      conversationId: nextConv(),
      userMessageId: 'user-spotify-task',
      userText: 'pause Spotify',
      fromComposer: true,
      taskRunId: 'task-spotify-1',
    })).rejects.toThrow(/isn't supported/);
    expect(calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('CUA tokens never trigger the Spotify shortcut', async () => {
    await expect(runAgentTurn({
      conversationId: nextConv(),
      userMessageId: 'user-spotify-cua',
      userText: 'pause Spotify',
      fromComposer: true,
      cuaToken: 'cua-token-test',
    })).rejects.toThrow(/CUA capability/);
    expect(calls).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
