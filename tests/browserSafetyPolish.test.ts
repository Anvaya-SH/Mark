import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyBrowserChallenge,
  type BrowserChallengeEvidence,
} from '../server/browserChallenge';
import {
  CdpConnection,
  LEGACY_CHALLENGE_MESSAGE,
  LEGACY_CHALLENGE_UNKNOWN_MESSAGE,
  legacyChallengeGate,
} from '../server/agentBrowser';
import { detectCaptchaText, legacyProfileDirRefusal } from '../server/computerUse';

/**
 * Browser/CUA safety polish (slice A18): challenge false-negatives must stop
 * cleanly, OS input must require a positively identified window, legacy
 * launches must never use a user browser profile, and a timed-out CDP
 * command must not leave a wedged socket as the permanent session.
 * No real browser, CUA daemon, or user profile is ever touched: the Gecko
 * profile env points at a fresh temp dir for the whole file.
 */

const state = vi.hoisted(() => ({
  reply: {} as any,
  calls: [] as string[],
  cliCalls: 0,
  ready: false,
  windows: [] as any[],
  throwOnTool: '',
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
        if (name && state.throwOnTool === name) throw new Error('stdin write boom');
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
    execFile: (_bin: string, args: string[], _opts: unknown, callback?: Function) => {
      state.cliCalls++;
      const cb = typeof _opts === 'function' ? (_opts as Function) : callback;
      cb?.(null, args[0] === 'status' && state.ready ? 'daemon is running' : '{}', '');
    },
  };
});

let tempProfileDir = '';
let savedProfileEnv: string | undefined;

beforeAll(() => {
  savedProfileEnv = process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
  tempProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-browser-safety-'));
  process.env.MARK_BROWSER_GECKO_PROFILE_DIR = tempProfileDir;
});

afterAll(() => {
  if (savedProfileEnv === undefined) delete process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
  else process.env.MARK_BROWSER_GECKO_PROFILE_DIR = savedProfileEnv;
  fs.rmSync(tempProfileDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const evidence = (partial: Partial<BrowserChallengeEvidence> = {}): BrowserChallengeEvidence => ({
  title: '',
  text: '',
  visibleFrames: [],
  visibleWidgets: [],
  ...partial,
});

describe('browserChallenge false-negatives (browserChallenge.ts)', () => {
  it('flags robot-confirmation variants as explicit prompts', () => {
    expect(classifyBrowserChallenge(evidence({ text: "Confirm you're not a robot" })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Please prove you are not a robot' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Are you human?' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Verify you are not a robot to continue' })).state).toBe('challenge');
  });

  it('flags the Cloudflare "Just a moment..." interstitial title on short pages', () => {
    expect(
      classifyBrowserChallenge(
        evidence({ title: 'Just a moment...', text: 'Enable JavaScript and cookies to continue' }),
      ),
    ).toEqual({ state: 'challenge', reason: 'verification-text' });
  });

  it('does not flag long articles that merely mention "just a moment"', () => {
    const longProse = 'Just a moment, let us look at this topic in detail. '.repeat(80);
    expect(longProse.length).toBeGreaterThan(2500);
    expect(classifyBrowserChallenge(evidence({ title: 'Just a moment', text: longProse }))).toEqual({ state: 'clear' });
    expect(classifyBrowserChallenge(evidence({ text: longProse }))).toEqual({ state: 'clear' });
  });
});

describe('legacy detectCaptchaText false-negatives (computerUse.ts)', () => {
  it('flags explicit robot/human prompts beyond the old substring list', () => {
    expect(detectCaptchaText("I'm not a robot")).toBe(true);
    expect(detectCaptchaText('I am not a robot')).toBe(true);
    expect(detectCaptchaText("Confirm you're not a robot")).toBe(true);
    expect(detectCaptchaText('Are you human?')).toBe(true);
    expect(detectCaptchaText('Unusual traffic from your computer network')).toBe(true);
    expect(detectCaptchaText('Enable JavaScript and cookies to continue')).toBe(true);
  });

  it('flags structural challenge tokens in frame srcs, not only class spellings', () => {
    expect(detectCaptchaText('', '<iframe src="https://www.google.com/recaptcha/api2/anchor">')).toBe(true);
    expect(detectCaptchaText('', '<iframe src="https://newassets.hcaptcha.com/captcha/v1/abc">')).toBe(true);
    expect(detectCaptchaText('', '<iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x">')).toBe(true);
    expect(detectCaptchaText('', '<div class="cf-turnstile"></div>')).toBe(true);
  });

  it('still clears ordinary pages', () => {
    expect(detectCaptchaText('A normal page about web browsers')).toBe(false);
    expect(detectCaptchaText('Welcome to our store', '<main><p>Sale ends soon</p></main>')).toBe(false);
  });
});

describe('legacy profile isolation (computerUse.ts)', () => {
  const home = os.homedir();
  const chromeProfile = path.join(home, '.config', 'google-chrome');

  it('allows the default (no dir), Mark isolated dir, and temp dirs', () => {
    expect(legacyProfileDirRefusal(undefined)).toBeNull();
    expect(legacyProfileDirRefusal('')).toBeNull();
    expect(legacyProfileDirRefusal(path.join(home, '.config', 'mark-agent-browser'))).toBeNull();
    expect(legacyProfileDirRefusal(tempProfileDir)).toBeNull();
    // Segment-boundary: a lookalike sibling is not the Chrome profile itself.
    expect(legacyProfileDirRefusal(path.join(home, '.config', 'google-chrome-backup'))).toBeNull();
  });

  it('refuses user Chrome/Chromium/Brave/Zen/Firefox profile dirs and home itself', () => {
    expect(legacyProfileDirRefusal(chromeProfile)).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(chromeProfile, 'Default'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(home, '.config', 'chromium'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(home, '.config', 'BraveSoftware', 'Brave-Browser'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(home, '.zen', 'abc.default'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(home, '.config', 'zen'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.join(home, '.mozilla', 'firefox', 'xyz.default'))).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(home)).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal(path.parse(home).root)).toMatch(/isolated profile/);
    expect(legacyProfileDirRefusal('~/.config/google-chrome')).toMatch(/isolated profile/);
  });

  it('gates launchConnectedBrowser on the refusal before any bridge spawn', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server', 'computerUse.ts'), 'utf8');
    expect(src).toContain('legacyProfileDirRefusal(options?.userDataDir)');
  });
});

describe('legacy challenge gate (agentBrowser.ts)', () => {
  it('blocks agent input on a challenge page and never inspects for user input', async () => {
    const challenge = async () => ({ title: '', text: 'Verify you are human', html: '' });
    await expect(legacyChallengeGate('agent', challenge)).resolves.toBe(LEGACY_CHALLENGE_MESSAGE);

    const frame = async () => ({
      title: 'Just a moment...',
      text: 'Enable JavaScript and cookies to continue',
      html: '<iframe src="https://www.google.com/recaptcha/api2/anchor">',
    });
    await expect(legacyChallengeGate('agent', frame)).resolves.toBe(LEGACY_CHALLENGE_MESSAGE);

    const clear = async () => ({ title: 'Example', text: 'hello', html: '<p>hi</p>' });
    await expect(legacyChallengeGate('agent', clear)).resolves.toBeNull();

    const failing = vi.fn(async () => {
      throw new Error('execution context gone');
    });
    // Inspection failure fails closed for the agent...
    await expect(legacyChallengeGate('agent', failing)).resolves.toBe(LEGACY_CHALLENGE_UNKNOWN_MESSAGE);
    // ...but user input is never gated and the page is not even inspected.
    await expect(legacyChallengeGate('user', failing)).resolves.toBeNull();
    expect(failing).toHaveBeenCalledTimes(1);
  });
});

describe('CDP send timeout teardown (agentBrowser.ts)', () => {
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static sockets: FakeSocket[] = [];
    readyState = 0;
    sent: Array<{ id: number; method: string }> = [];
    constructor(public url: string) {
      super();
      FakeSocket.sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    }
    send(payload: string) {
      this.sent.push(JSON.parse(payload));
    }
    respond(index: number, result: unknown) {
      this.dispatchEvent(
        new MessageEvent('message', { data: JSON.stringify({ id: this.sent[index].id, result }) }),
      );
    }
    close() {
      this.readyState = 3;
    }
  }

  afterEach(() => {
    FakeSocket.sockets = [];
  });

  it('tears down a wedged session on timeout so the next send reconnects', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const first = client.send('Page.enable', {}, 40);
    const failure = expect(first).rejects.toThrow('CDP Page.enable timed out');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    const wedged = FakeSocket.sockets[0];
    wedged.open();
    await vi.waitFor(() => expect(wedged.sent).toHaveLength(1));
    await failure;
    // Socket was closed by the teardown, not left OPEN for reuse.
    expect(wedged.readyState).toBe(3);

    const retry = client.send('Page.enable', {}, 1000);
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(2));
    const fresh = FakeSocket.sockets[1];
    expect(fresh).not.toBe(wedged);
    fresh.open();
    await vi.waitFor(() => expect(fresh.sent).toHaveLength(1));
    fresh.respond(0, { ok: true });
    await expect(retry).resolves.toEqual({ ok: true });
  });
});

describe('cursor driver positive window identification (cursorDriver.ts)', () => {
  beforeEach(() => {
    vi.resetModules();
    state.reply = {};
    state.calls = [];
    state.cliCalls = 0;
    state.ready = false;
    state.windows = [];
    state.throwOnTool = '';
    vi.stubEnv('MARK_CURSOR_DRIVER', 'auto');
    vi.stubEnv('MARK_CURSOR_OS', '0');
    vi.stubEnv('MARK_BROWSER_GECKO_PROFILE_DIR', tempProfileDir);
  });

  const win = (partial: Record<string, unknown> = {}) => ({
    pid: 42,
    window_id: 7,
    x: 0,
    y: 0,
    width: 1000,
    height: 800,
    title: 'Chromium',
    ...partial,
  });

  it('rejects zero/negative ids and zero-size windows instead of trusting them', async () => {
    state.ready = true;
    const { findBrowserWindow } = await import('../server/cursorDriver');
    state.windows = [win({ pid: 0 })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    state.windows = [win({ window_id: 0 })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    state.windows = [win({ window_id: -3 })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    state.windows = [win({ width: 0 })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    state.windows = [win({ pid: 42 })];
    await expect(findBrowserWindow(true)).resolves.toMatchObject({ pid: 42, windowId: 7 });
  });

  it('does not guess the first listed window when nothing identifies it as the browser', async () => {
    state.ready = true;
    const { findBrowserWindow } = await import('../server/cursorDriver');
    state.windows = [win({ title: 'Terminal — zsh' })];
    await expect(findBrowserWindow(true)).resolves.toBeNull();
    // Page-title signal for the headed legacy Chromium remains accepted.
    state.windows = [win({ title: 'Example Domain' })];
    await expect(findBrowserWindow(true)).resolves.toMatchObject({ pid: 42, windowId: 7 });
  });

  it('never types when no Mark browser window is positively identified', async () => {
    state.ready = true;
    state.windows = [win({ title: 'Chat app' })];
    vi.stubEnv('MARK_CUA_TYPE', '1');
    const { cuaTypeText } = await import('../server/cursorDriver');
    await expect(cuaTypeText('http://localhost', 'secret typed nowhere')).resolves.toBe(false);
    expect(state.calls).not.toContain('type_text');
  });

  it('rejects promptly and cleans up when the MCP stdin write throws synchronously', async () => {
    state.ready = true;
    state.throwOnTool = 'click';
    const { cuaCall } = await import('../server/cursorDriver');
    await expect(cuaCall('click', { x: 1, y: 2 })).rejects.toThrow('stdin write boom');
    state.throwOnTool = '';
    state.windows = [win()];
    await expect(cuaCall('list_windows', {})).resolves.toEqual({
      windows: [expect.objectContaining({ pid: 42, window_id: 7 })],
    });
  });

  it('resetCursorDriverCache clears cached readiness so a later-started daemon is retried', async () => {
    state.ready = false;
    const { cuaDaemonReady, resetCursorDriverCache } = await import('../server/cursorDriver');
    await expect(cuaDaemonReady()).resolves.toBe(false);
    state.ready = true;
    // Still cached false until reset (no re-probe while cached).
    await expect(cuaDaemonReady()).resolves.toBe(false);
    resetCursorDriverCache();
    await expect(cuaDaemonReady()).resolves.toBe(true);
  }, 15000);
});
