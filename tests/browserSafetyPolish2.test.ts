import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyBrowserChallenge,
  inspectBrowserChallenge,
  type BrowserChallengeEvidence,
  type ChallengePage,
} from '../server/browserChallenge';
import { CdpConnection } from '../server/agentBrowser';
import {
  browserActionChallengeGate,
  detectCaptchaText,
  resetComputerUseAbort,
} from '../server/computerUse';

/**
 * Browser/CUA safety polish round 2 (slice B19): structural-vs-text
 * precedence in challenge detection, fail-closed legacy gates, adversarial
 * window-ID parsing, calibration sanitisation, blind-typing prevention,
 * CDP wedged-session teardown, and Emergency Stop on agent-source legacy
 * input. Fakes/mocks only: no real browser, CUA daemon, OS input, or user
 * profile is ever touched (Gecko profile env = fresh temp dir).
 */

const state = vi.hoisted(() => ({
  reply: {} as any,
  calls: [] as string[],
  execCalls: [] as Array<{ bin: string; args: string[] }>,
  ready: false,
  windows: [] as any[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: () => {
      const child = new EventEmitter() as any;
      child.stdout = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.write = (data: string) => {
        const request = JSON.parse(data);
        if (!request.id) return true;
        const name = request.params?.name;
        if (name) state.calls.push(name);
        const response =
          name === 'list_windows' && state.ready
            ? { result: { structuredContent: { windows: state.windows } } }
            : name && name !== 'set_agent_cursor_motion'
              ? state.reply
              : { result: {} };
        queueMicrotask(() =>
          child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response }) + '\n')),
        );
        return true;
      };
      child.kill = vi.fn();
      child.unref = vi.fn();
      return child;
    },
    execFile: (bin: string, args: string[], _opts: unknown, callback?: Function) => {
      state.execCalls.push({ bin, args: [...args] });
      const cb = typeof _opts === 'function' ? (_opts as Function) : callback;
      cb?.(null, args[0] === 'status' && state.ready ? 'daemon is running' : '{}', '');
    },
  };
});

let tempProfileDir = '';
let savedProfileEnv: string | undefined;

beforeAll(() => {
  savedProfileEnv = process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
  tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-browser-safety2-'));
  process.env.MARK_BROWSER_GECKO_PROFILE_DIR = tempProfileDir;
});

afterAll(() => {
  if (savedProfileEnv === undefined) delete process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
  else process.env.MARK_BROWSER_GECKO_PROFILE_DIR = savedProfileEnv;
  fs.rmSync(tempProfileDir, { recursive: true, force: true });
});

afterEach(() => {
  try { resetComputerUseAbort(); } catch { /* DB always available in :memory: suite */ }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const evidence = (partial: Partial<BrowserChallengeEvidence> = {}): BrowserChallengeEvidence => ({
  title: '', text: '', visibleFrames: [], visibleWidgets: [], ...partial,
});
const longProse = 'This long article explains everyday web security and browsing habits in detail. '.repeat(60);

// ---------------------------------------------------------------------------
// Challenge detector table: structural hits, strong hits, weak misses, benign
// ---------------------------------------------------------------------------
describe('challenge detector precedence (browserChallenge.ts)', () => {
  it('flags "are you a human" and bare "complete the security check" prompts', () => {
    expect(classifyBrowserChallenge(evidence({ text: 'Are you a human?' }))).toEqual({ state: 'challenge', reason: 'verification-text' });
    expect(classifyBrowserChallenge(evidence({ text: 'Please complete the security check' })).state).toBe('challenge');
  });

  it('flags "human/security verification is required" on short pages only', () => {
    expect(classifyBrowserChallenge(evidence({ text: 'Human verification is required' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Security verification is required to continue' })).state).toBe('challenge');
    expect(longProse.length).toBeGreaterThan(2500);
    expect(classifyBrowserChallenge(evidence({ text: longProse + ' Human verification is required in some contexts.' }))).toEqual({ state: 'clear' });
  });

  it('flags structural challenge frames beyond the original hosts', () => {
    expect(classifyBrowserChallenge(evidence({
      visibleFrames: [{ src: 'https://www.gstatic.com/recaptcha/releases/abc/anchor', title: '', name: '' }],
    }))).toEqual({ state: 'challenge', reason: 'challenge-frame' });
    expect(classifyBrowserChallenge(evidence({
      visibleFrames: [{ src: 'https://api.funcaptcha.com/x/y', title: '', name: '' }],
    }))).toEqual({ state: 'challenge', reason: 'challenge-frame' });
  });

  it('matches widget class names case-insensitively', () => {
    expect(classifyBrowserChallenge(evidence({ visibleWidgets: ['CF-Turnstile'] }))).toEqual({ state: 'challenge', reason: 'challenge-widget' });
    expect(classifyBrowserChallenge(evidence({ visibleWidgets: [' G-RECAPTCHA '] }))).toEqual({ state: 'challenge', reason: 'challenge-widget' });
  });

  it('strong text beats the invisible-frame exemption (fail-closed precedence)', () => {
    expect(classifyBrowserChallenge(evidence({
      text: "I'm not a robot",
      visibleFrames: [{ src: 'https://www.google.com/recaptcha/api2/anchor?size=invisible&k=x', title: 'reCAPTCHA', name: '' }],
    }))).toEqual({ state: 'challenge', reason: 'verification-text' });
  });

  it('structural frame beats the weak-text long-page guard; benign pages stay clear', () => {
    expect(classifyBrowserChallenge(evidence({
      text: longProse,
      visibleFrames: [{ src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x', title: '', name: '' }],
    }))).toEqual({ state: 'challenge', reason: 'challenge-frame' });
    expect(classifyBrowserChallenge(evidence({ text: 'Our docs mention reCAPTCHA and hcaptcha in passing.' }))).toEqual({ state: 'clear' });
    expect(classifyBrowserChallenge(evidence({ title: 'Example Domain', text: 'A benign page about gardening tools and recipes.' }))).toEqual({ state: 'clear' });
  });

  it('flags the Cloudflare interstitial title with a unicode ellipsis on short pages', () => {
    expect(classifyBrowserChallenge(evidence({ title: 'Just a moment…', text: 'Enable JavaScript and cookies to continue' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ title: 'Just a moment…', text: longProse }))).toEqual({ state: 'clear' });
  });

  it('inspect treats malformed evidence as unknown, never clear', async () => {
    const page: ChallengePage = { evaluate: async <T>() => null as unknown as T };
    expect(await inspectBrowserChallenge(page)).toEqual({ state: 'unknown' });
  });
});

// ---------------------------------------------------------------------------
// Legacy detector + runBrowserAction gate helper (computerUse.ts)
// ---------------------------------------------------------------------------
describe('legacy challenge detection (computerUse.ts)', () => {
  it('mirrors the strong/weak prompt repairs', () => {
    expect(detectCaptchaText('Are you a human?')).toBe(true);
    expect(detectCaptchaText('Please complete the security check')).toBe(true);
    expect(detectCaptchaText('Human verification is required')).toBe(true);
  });

  it('flags a short "Just a moment" title page but not a long article using the phrase', () => {
    expect(detectCaptchaText('Just a moment...\nEnable JavaScript and cookies to continue')).toBe(true);
    expect(detectCaptchaText('Just a moment…\n' + longProse)).toBe(false);
  });

  it('does not flag weak verification wording buried in long prose', () => {
    expect(detectCaptchaText(longProse + ' Human verification is required in some contexts.')).toBe(false);
  });

  it('clears ordinary pages', () => {
    expect(detectCaptchaText('Welcome to our store')).toBe(false);
    expect(detectCaptchaText('A normal page about web browsers', '<main><p>Sale</p></main>')).toBe(false);
  });

  it('browserActionChallengeGate fails closed on inspection failure and sees titles', () => {
    const unknown = browserActionChallengeGate({ title: '', text: '', html: '' }, true);
    expect(unknown).toMatch(/Could not inspect/);
    expect(browserActionChallengeGate(null as any, false)).toMatch(/Could not inspect/);
    // Title-only challenge (the old code never passed the title in).
    expect(browserActionChallengeGate({ title: "I'm not a robot", text: 'hello', html: '' }, false)).not.toBeNull();
    expect(browserActionChallengeGate({ title: 'Just a moment...', text: 'checking', html: '' }, false)).not.toBeNull();
    expect(browserActionChallengeGate({ title: 'Example', text: 'hello world', html: '<p>hi</p>' }, false)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CDP wedged-session teardown beyond the timeout path (agentBrowser.ts)
// ---------------------------------------------------------------------------
describe('CDP session teardown (agentBrowser.ts)', () => {
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static sockets: FakeSocket[] = [];
    readyState = 0;
    sent: Array<{ id: number; method: string }> = [];
    throwOnSend = false;
    constructor(public url: string) {
      super();
      FakeSocket.sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    send(payload: string) {
      if (this.throwOnSend) throw new Error('socket send boom');
      this.sent.push(JSON.parse(payload));
    }
    respond(index: number, result: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: this.sent[index].id, result }) }));
    }
    close() {
      this.readyState = 3;
    }
  }

  afterEach(() => {
    FakeSocket.sockets = [];
  });

  it('shares one socket across concurrent sends (no leaked second connection)', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const a = client.send('Page.enable', {}, 1000);
    const b = client.send('Runtime.enable', {}, 1000);
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    FakeSocket.sockets[0].open();
    await vi.waitFor(() => expect(FakeSocket.sockets[0].sent).toHaveLength(2));
    FakeSocket.sockets[0].respond(0, { a: 1 });
    FakeSocket.sockets[0].respond(1, { b: 2 });
    await expect(a).resolves.toEqual({ a: 1 });
    await expect(b).resolves.toEqual({ b: 2 });
    expect(FakeSocket.sockets).toHaveLength(1);
  });

  it('a timed-out command also rejects the other pending commands on that socket', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const slow = client.send('Page.captureScreenshot', {}, 40);
    const slowFailure = expect(slow).rejects.toThrow('CDP Page.captureScreenshot timed out');
    const other = client.send('Runtime.evaluate', {}, 5000);
    const otherFailure = expect(other).rejects.toThrow();
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    const socket = FakeSocket.sockets[0];
    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    await slowFailure;
    await otherFailure;
    expect(socket.readyState).toBe(3);
  });

  it('tears the session down when socket.send throws synchronously', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const probe = client.send('Page.enable', {}, 1000);
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    const wedged = FakeSocket.sockets[0];
    wedged.open();
    await vi.waitFor(() => expect(wedged.sent).toHaveLength(1));
    wedged.respond(0, { ok: true });
    await expect(probe).resolves.toEqual({ ok: true });

    wedged.throwOnSend = true;
    await expect(client.send('Runtime.evaluate', {}, 1000)).rejects.toThrow('socket send boom');
    expect(wedged.readyState).toBe(3);

    wedged.throwOnSend = false;
    const retry = client.send('Runtime.evaluate', {}, 1000);
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(2));
    const fresh = FakeSocket.sockets[1];
    expect(fresh).not.toBe(wedged);
    fresh.open();
    await vi.waitFor(() => expect(fresh.sent).toHaveLength(1));
    fresh.respond(0, { ok: 2 });
    await expect(retry).resolves.toEqual({ ok: 2 });
  });
});

// ---------------------------------------------------------------------------
// Window-ID parsing + calibration + blind typing (cursorDriver.ts)
// ---------------------------------------------------------------------------
describe('cursor driver window identification round 2 (cursorDriver.ts)', () => {
  beforeEach(() => {
    vi.resetModules();
    state.reply = {};
    state.calls = [];
    state.execCalls = [];
    state.ready = false;
    state.windows = [];
    vi.stubEnv('MARK_CURSOR_DRIVER', 'auto');
    vi.stubEnv('MARK_CURSOR_OS', '0');
    vi.stubEnv('MARK_BROWSER_GECKO_PROFILE_DIR', tempProfileDir);
  });

  const win = (partial: Record<string, unknown> = {}) => ({
    pid: 42, window_id: 7, x: 0, y: 0, width: 1000, height: 800, title: 'Chromium', ...partial,
  });

  it('rejects non-integer and unsafe window/pid identifiers', async () => {
    state.ready = true;
    const { findBrowserWindow, resetCursorDriverCache } = await import('../server/cursorDriver');
    for (const bad of [
      win({ pid: 42.5 }),
      win({ window_id: 7.2 }),
      win({ pid: '42' }),
      win({ window_id: 2 ** 53 }),
      win({ window_id: Number.NaN }),
    ]) {
      resetCursorDriverCache();
      state.windows = [bad];
      await expect(findBrowserWindow(true)).resolves.toBeNull();
    }
    resetCursorDriverCache();
    state.windows = [win()];
    await expect(findBrowserWindow(true)).resolves.toMatchObject({ pid: 42, windowId: 7 });
  });

  it('fails closed when one pid/window-id pair is listed with conflicting identities', async () => {
    state.ready = true;
    const { findBrowserWindow, resetCursorDriverCache } = await import('../server/cursorDriver');
    state.windows = [win({ title: 'Chromium' }), win({ title: 'Terminal — zsh' })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    resetCursorDriverCache();
    // Identical duplicate listings are one window, not ambiguity.
    state.windows = [win(), win()];
    await expect(findBrowserWindow(true)).resolves.toMatchObject({ pid: 42, windowId: 7 });
  });

  it('sanitises MARK_CURSOR_CALIBRATION so a zero/negative scale can never invert or explode OS coords', async () => {
    const { parseCursorCalibration } = await import('../server/cursorDriver');
    const dflt = { sx: 2, ox: 41, sy: 2, oy: 25 };
    expect(parseCursorCalibration(undefined)).toEqual(dflt);
    expect(parseCursorCalibration('not json')).toEqual(dflt);
    expect(parseCursorCalibration('null')).toEqual(dflt);
    expect(parseCursorCalibration('[1,2]')).toEqual(dflt);
    expect(parseCursorCalibration('{"sx":0,"sy":-3,"ox":"41","oy":null}')).toEqual(dflt);
    expect(parseCursorCalibration('{"sx":4,"ox":10}')).toEqual({ sx: 4, ox: 10, sy: 2, oy: 25 });
    expect(parseCursorCalibration('{"sx":2.5,"sy":1}')).toEqual({ sx: 2.5, ox: 41, sy: 1, oy: 25 });
  });

  it('osTypeText never blind-types: no identified browser window means no wtype call', async () => {
    state.ready = true;
    state.windows = [win({ title: 'Chat app' })];
    vi.stubEnv('MARK_CURSOR_OS', '1');
    const { osTypeText, resetCursorDriverCache } = await import('../server/cursorDriver');
    resetCursorDriverCache();
    await expect(osTypeText('secret typed nowhere')).resolves.toBe(false);
    expect(state.execCalls.filter((c) => c.bin === 'wtype')).toHaveLength(0);

    resetCursorDriverCache();
    state.windows = [win()];
    state.execCalls = [];
    await expect(osTypeText('hello')).resolves.toBe(true);
    expect(state.execCalls.filter((c) => c.bin === 'wtype')).toHaveLength(1);
  }, 15000);
});

// ---------------------------------------------------------------------------
// Emergency Stop on agent-source legacy input (agentBrowser.ts)
// ---------------------------------------------------------------------------
describe('emergency stop gates agent-source browser input (agentBrowser.ts)', () => {
  it('dispatch blocks agent input before touching any page while stopped; user input is not stop-blocked', async () => {
    const { dispatchAgentBrowserInput, agentCursorClick, agentCursorType, agentBrowserGoto } = await import('../server/agentBrowser');
    // Same module instance pair as the dynamic agentBrowser import above
    // (resetModules in the cursor describe freshened the :memory: DB).
    const { abortComputerUse: abortNow, resetComputerUseAbort: resetNow } = await import('../server/computerUse');
    abortNow();
    await expect(dispatchAgentBrowserInput({ kind: 'click', x: 1, y: 1 } as any, 'agent')).resolves.toMatchObject({ ok: false });
    await expect(dispatchAgentBrowserInput({ kind: 'click', x: 1, y: 1 } as any, 'agent')).resolves.toMatchObject({ error: expect.stringMatching(/Emergency Stop/) });
    await expect(agentCursorClick(0.5, 0.5, 'agent')).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Emergency Stop/) });
    await expect(agentCursorType('x', 'agent')).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Emergency Stop/) });
    await expect(agentBrowserGoto('https://example.com', 'agent')).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Emergency Stop/) });
    // User source is never emergency-stop blocked (empty text fails its own
    // validation first, proving the stop gate did not fire for the user).
    await expect(agentCursorType('', 'user')).resolves.toMatchObject({ ok: false, error: 'text is required' });
    resetNow();
  });
});