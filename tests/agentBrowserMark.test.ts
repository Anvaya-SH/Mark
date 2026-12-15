import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  useMarkBrowser: vi.fn(() => true),
  getMarkPage: vi.fn(),
  markBrowserStatus: vi.fn(),
  markTabId: vi.fn(() => 'tab-42'),
  guardMarkPage: vi.fn(async (): Promise<any> => ({ allowed: true })),
  markPagePaused: vi.fn(() => false),
  cuaDaemonReady: vi.fn(async () => true),
  cuaClickViewport: vi.fn(async () => true),
  cuaMoveSyntheticCursor: vi.fn(async () => true),
  cuaMoveRealPointer: vi.fn(async () => true),
  cuaScrollViewport: vi.fn(async () => true),
  cuaTypeText: vi.fn(async () => true),
  syncCookiesToMarkBrowser: vi.fn(),
  getLastZenSyncedCookieCount: vi.fn(() => 0),
  sendZenCommand: vi.fn(),
  getZenBridgeStatus: vi.fn(),
  getSyncedCookiesForPlaywright: vi.fn(),
}));

vi.mock('../server/markBrowser', () => ({
  getMarkContext: vi.fn(async () => ({})),
  getMarkPage: mocks.getMarkPage,
  markBrowserStatus: mocks.markBrowserStatus,
  markTabId: mocks.markTabId,
  selectMarkPage: vi.fn(),
  closeMarkBrowser: vi.fn(async () => {}),
  getActiveMarkPage: vi.fn(() => null),
  getLiveMarkPages: vi.fn(() => []),
  onMarkPageCreated: vi.fn(() => () => {}),
  sanitizeCookiesForMarkBrowser: vi.fn((cookies: unknown[]) => cookies),
  syncCookiesToMarkBrowser: mocks.syncCookiesToMarkBrowser,
  getLastZenSyncedCookieCount: mocks.getLastZenSyncedCookieCount,
  hasLiveMarkContext: vi.fn(() => true),
}));

vi.mock('../server/zenBridge', () => ({
  getSyncedCookiesForPlaywright: mocks.getSyncedCookiesForPlaywright,
  getZenBridgeStatus: mocks.getZenBridgeStatus,
  sendZenCommand: mocks.sendZenCommand,
  handleExtensionResponse: vi.fn(),
  installZenNativeMessagingHost: vi.fn(() => ({ ok: true, manifestPath: '', extensionDir: '' })),
  startZenBridgeSocketServer: vi.fn(),
}));

vi.mock('../server/markHandoff', () => ({
  guardMarkPage: mocks.guardMarkPage,
  markPagePaused: mocks.markPagePaused,
}));

vi.mock('../server/cursorDriver', () => ({
  cuaDaemonReady: mocks.cuaDaemonReady,
  cuaClickViewport: mocks.cuaClickViewport,
  cuaMoveSyntheticCursor: mocks.cuaMoveSyntheticCursor,
  cuaMoveRealPointer: mocks.cuaMoveRealPointer,
  cuaScrollViewport: mocks.cuaScrollViewport,
  cuaTypeText: mocks.cuaTypeText,
}));

vi.mock('../server/computerUse', async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, useMarkBrowser: mocks.useMarkBrowser };
});

import {
  agentBrowserGoto,
  agentCursorClick,
  agentCursorType,
  captureAgentBrowserPreview,
  dispatchAgentBrowserInput,
  ensureAgentBrowserOnBoot,
  getAgentBrowserStatus,
  shouldUseMarkBrowser,
  syncAgentBrowserFromZen,
} from '../server/agentBrowser';
import { app } from '../server/index';
import { runBrowserAction } from '../server/computerUse';

function makeFakePage() {
  const page: any = {
    _url: 'https://example.com/',
    goto: vi.fn(async (url: string) => {
      page._url = url;
      return null;
    }),
    waitForLoadState: vi.fn(async () => {}),
    url: vi.fn(() => page._url),
    title: vi.fn(async () => 'Example'),
    viewportSize: vi.fn(() => ({ width: 1280, height: 800 })),
    evaluate: vi.fn(async () => ({ w: 1280, h: 800 })),
    screenshot: vi.fn(async () => Buffer.from('fake-jpeg')),
    reload: vi.fn(async () => null),
    goBack: vi.fn(async () => ({})),
    goForward: vi.fn(async () => ({})),
    mouse: {
      move: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
      wheel: vi.fn(async () => {}),
    },
    keyboard: {
      type: vi.fn(async () => {}),
      press: vi.fn(async () => {}),
      insertText: vi.fn(async () => {}),
      down: vi.fn(async () => {}),
      up: vi.fn(async () => {}),
    },
  };
  return page;
}

let page: ReturnType<typeof makeFakePage>;
const savedAutostart = process.env.MARK_AGENT_BROWSER_AUTOSTART;

beforeEach(() => {
  delete process.env.MARK_AGENT_BROWSER_AUTOSTART;
  page = makeFakePage();

  mocks.useMarkBrowser.mockReset();
  mocks.useMarkBrowser.mockReturnValue(true);
  mocks.getMarkPage.mockReset();
  mocks.getMarkPage.mockResolvedValue(page);
  mocks.markBrowserStatus.mockReset();
  mocks.markBrowserStatus.mockResolvedValue({
    connected: true,
    mode: 'mark-firefox',
    cdpUrl: '',
    tabs: [{ id: 'tab-42', title: 'Example', url: 'https://example.com/' }],
  });
  mocks.markTabId.mockReset();
  mocks.markTabId.mockReturnValue('tab-42');
  mocks.guardMarkPage.mockReset();
  mocks.guardMarkPage.mockResolvedValue({ allowed: true });
  mocks.markPagePaused.mockReset();
  mocks.markPagePaused.mockReturnValue(false);
  for (const fn of [
    mocks.cuaDaemonReady,
    mocks.cuaClickViewport,
    mocks.cuaMoveSyntheticCursor,
    mocks.cuaMoveRealPointer,
    mocks.cuaScrollViewport,
    mocks.cuaTypeText,
  ]) {
    fn.mockReset();
    fn.mockResolvedValue(true);
  }
  mocks.syncCookiesToMarkBrowser.mockReset();
  mocks.syncCookiesToMarkBrowser.mockResolvedValue({ synced: 2, cookiesSynced: 2, skipped: 0, launched: false, lastZenSyncedCookieCount: 2 });
  mocks.getLastZenSyncedCookieCount.mockReset();
  mocks.getLastZenSyncedCookieCount.mockReturnValue(0);
  mocks.sendZenCommand.mockReset();
  mocks.sendZenCommand.mockResolvedValue({ ok: true, cookiesSynced: 2, originsCount: 1, tabs: [] });
  mocks.getZenBridgeStatus.mockReset();
  mocks.getZenBridgeStatus.mockReturnValue({ connected: true, syncedCookiesCount: 2, activeTabs: [] });
  mocks.getSyncedCookiesForPlaywright.mockReset();
  mocks.getSyncedCookiesForPlaywright.mockReturnValue([
    { name: 'sid', value: 'v1', domain: 'example.com', path: '/', secure: true },
    { name: 'pref', value: 'v2', domain: 'example.com' },
  ]);
});

afterAll(() => {
  if (savedAutostart === undefined) delete process.env.MARK_AGENT_BROWSER_AUTOSTART;
  else process.env.MARK_AGENT_BROWSER_AUTOSTART = savedAutostart;
});

describe('Mark Gecko routing (default)', () => {
  it('routes by useMarkBrowser() while preserving explicit alternate engines', () => {
    expect(shouldUseMarkBrowser()).toBe(true);
    expect(shouldUseMarkBrowser({ engine: 'mark-gecko' })).toBe(true);
    expect(shouldUseMarkBrowser({ engine: 'mark-firefox' })).toBe(true);
    expect(shouldUseMarkBrowser({ engine: 'chromium-cdp' })).toBe(false);
    expect(shouldUseMarkBrowser({ engine: 'zen' })).toBe(false);
    expect(shouldUseMarkBrowser({ engine: 'microvm' })).toBe(false);
    mocks.useMarkBrowser.mockReturnValue(false);
    expect(shouldUseMarkBrowser()).toBe(false);
  });

  it('does not launch on a passive preview when the session is disconnected', async () => {
    mocks.markBrowserStatus.mockResolvedValue({ connected: false, tabs: [] });
    const preview = await captureAgentBrowserPreview(false);
    expect(preview.connected).toBe(false);
    expect(preview.screenshotBase64).toBeNull();
    expect(preview.verificationRequired).toBe(false);
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
  });

  it('launches only when a preview explicitly asks, and reports pause state and tabId', async () => {
    mocks.markBrowserStatus.mockResolvedValue({ connected: false, tabs: [] });
    mocks.markPagePaused.mockReturnValue(true);
    const preview = await captureAgentBrowserPreview(true);
    expect(mocks.getMarkPage).toHaveBeenCalledTimes(1);
    expect(mocks.getMarkPage).toHaveBeenCalledWith(undefined);
    expect(preview.connected).toBe(true);
    expect(preview.screenshotBase64).toBe(Buffer.from('fake-jpeg').toString('base64'));
    expect(preview.verificationRequired).toBe(true);
    expect(preview.tabId).toBe('tab-42');
    expect(preview.url).toBe('https://example.com/');
  });

  it('reports Mark status with mark-firefox mode without launching a page', async () => {
    const status = await getAgentBrowserStatus();
    expect(status.mode).toBe('mark-firefox');
    expect(status.connected).toBe(true);
    expect(status.tabs[0]?.id).toBe('tab-42');
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
  });

  it('boots the Mark session only when it is not already connected', async () => {
    mocks.markBrowserStatus.mockResolvedValue({ connected: false, tabs: [] });
    await ensureAgentBrowserOnBoot();
    expect(mocks.getMarkPage).toHaveBeenCalledTimes(1);

    mocks.getMarkPage.mockClear();
    await ensureAgentBrowserOnBoot();
    // markBrowserStatus still reports disconnected in this stub, so a second
    // boot attempt may legitimately retry; assert the connected case below.
    mocks.markBrowserStatus.mockResolvedValue({ connected: true, tabs: [{ id: 'tab-42', title: 'Example', url: 'https://example.com/' }] });
    mocks.getMarkPage.mockClear();
    await ensureAgentBrowserOnBoot();
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
  });

  it('guards after an agent goto and stops cleanly on a verification gate', async () => {
    mocks.guardMarkPage.mockResolvedValueOnce({ allowed: true })
      .mockResolvedValueOnce({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const result = await agentBrowserGoto('example.com', 'agent');
    expect(page.goto).toHaveBeenCalledWith('https://example.com', { waitUntil: 'domcontentloaded', timeout: 15000 });
    expect(mocks.guardMarkPage).toHaveBeenCalledWith(page);
    expect(result).toMatchObject({ ok: false, error: 'Verification needed' });
  });

  it('does not fail a user goto that lands on a verification gate', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const result = await agentBrowserGoto('example.com', 'user');
    expect(result.ok).toBe(true);
  });

  it('blocks agent click input on a verification gate without touching the page or OS drivers', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const result = await dispatchAgentBrowserInput({ kind: 'click', x: 10, y: 20 }, 'agent');
    expect(result).toMatchObject({ ok: false, error: 'Verification needed' });
    expect(page.mouse.move).not.toHaveBeenCalled();
    expect(page.mouse.down).not.toHaveBeenCalled();
    expect(mocks.cuaClickViewport).not.toHaveBeenCalled();
    expect(mocks.cuaDaemonReady).not.toHaveBeenCalled();
  });

  it('allows user click input on a verification gate so the user can verify manually', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const result = await dispatchAgentBrowserInput({ kind: 'click', x: 10, y: 20 }, 'user');
    expect(result.ok).toBe(true);
    expect(mocks.guardMarkPage).not.toHaveBeenCalled();
    expect(page.mouse.down).toHaveBeenCalled();
    expect(mocks.cuaDaemonReady).not.toHaveBeenCalled();
  });

  it('blocks agent typing but allows it when the guard clears the page', async () => {
    mocks.guardMarkPage.mockResolvedValue({ allowed: false, message: 'Verification needed', reason: 'challenge' });
    const blocked = await agentCursorType('secret-answer', 'agent');
    expect(blocked).toMatchObject({ ok: false, error: 'Verification needed' });
    expect(page.keyboard.type).not.toHaveBeenCalled();

    mocks.guardMarkPage.mockResolvedValue({ allowed: true });
    const allowed = await agentCursorType('hi', 'agent');
    expect(allowed.ok).toBe(true);
    expect(page.keyboard.type).toHaveBeenCalledWith('h');
    expect(page.keyboard.type).toHaveBeenCalledWith('i');
    expect(mocks.cuaTypeText).not.toHaveBeenCalled();
  });

  it('agent cursor click uses Playwright mouse directly, never OS drivers', async () => {
    const result = await agentCursorClick(0.5, 0.25, 'agent');
    expect(result.ok).toBe(true);
    expect(result.summary).toBe('Cursor-clicked at 640,200');
    expect(page.mouse.down).toHaveBeenCalled();
    expect(page.mouse.up).toHaveBeenCalled();
    expect(mocks.cuaClickViewport).not.toHaveBeenCalled();
    expect(mocks.cuaMoveSyntheticCursor).not.toHaveBeenCalled();
    expect(mocks.cuaDaemonReady).not.toHaveBeenCalled();
  });

  it('dispatches insert_text, key, wheel, history and reload through Playwright', async () => {
    expect(await dispatchAgentBrowserInput({ kind: 'insert_text', text: 'hello' }, 'user')).toEqual({ ok: true });
    expect(page.keyboard.insertText).toHaveBeenCalledWith('hello');

    expect(await dispatchAgentBrowserInput({ kind: 'key', key: 'Enter' }, 'agent')).toEqual({ ok: true });
    expect(page.keyboard.press).toHaveBeenCalledWith('Enter');

    expect(await dispatchAgentBrowserInput({ kind: 'wheel', x: 5, y: 6, deltaY: 300 }, 'user')).toEqual({ ok: true });
    expect(page.mouse.wheel).toHaveBeenCalledWith(0, 300);

    expect(await dispatchAgentBrowserInput({ kind: 'history', delta: -1 }, 'user')).toEqual({ ok: true });
    expect(page.goBack).toHaveBeenCalled();

    expect(await dispatchAgentBrowserInput({ kind: 'reload' }, 'user')).toEqual({ ok: true });
    expect(page.reload).toHaveBeenCalled();
  });

  it('passes a runtime tabId through to getMarkPage', async () => {
    const result = await dispatchAgentBrowserInput({ kind: 'reload', tabId: 'tab-9' } as any, 'user');
    expect(result.ok).toBe(true);
    expect(mocks.getMarkPage).toHaveBeenCalledWith('tab-9');
  });
  it('reports the real zenSyncedCookies count on passive status without launching or syncing', async () => {
    mocks.getLastZenSyncedCookieCount.mockReturnValue(3);
    const status = await getAgentBrowserStatus();
    expect(status.zenSyncedCookies).toBe(3);
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
    expect(mocks.syncCookiesToMarkBrowser).not.toHaveBeenCalled();
    expect(mocks.sendZenCommand).not.toHaveBeenCalled();
  });

  it('explicit sync pulls Zen cookies and injects them into Mark Browser with launchIfNeeded:true', async () => {
    const result = await syncAgentBrowserFromZen({ launchIfNeeded: true });
    expect(result).toMatchObject({ ok: true, action: 'sync_from_zen', zenSyncedCookies: 2, cookiesSynced: 2 });
    expect(mocks.sendZenCommand).toHaveBeenCalledWith({ action: 'sync_from_zen' }, 12000);
    expect(mocks.syncCookiesToMarkBrowser).toHaveBeenCalledWith(expect.any(Array), { launchIfNeeded: true });
    expect(mocks.syncCookiesToMarkBrowser.mock.calls[0][0]).toHaveLength(2);
    // The launch decision lives inside syncCookiesToMarkBrowser; sync itself
    // never opens a page directly.
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('sid');
  });

  it('syncAgentBrowserFromZen defaults to launchIfNeeded:false (already-running context only)', async () => {
    // Mock simulates an already-running Gecko context: injects without launching.
    mocks.syncCookiesToMarkBrowser.mockResolvedValue({ synced: 2, cookiesSynced: 2, skipped: 0, launched: false, lastZenSyncedCookieCount: 2 });
    const result = await syncAgentBrowserFromZen();
    expect(result).toMatchObject({ ok: true, zenSyncedCookies: 2, launchedMarkBrowser: false });
    expect(mocks.syncCookiesToMarkBrowser).toHaveBeenCalledWith(expect.any(Array), { launchIfNeeded: false });
  });

  it('generic runBrowserAction sync_from_zen does NOT launch Mark Browser', async () => {
    // Mock honours the real syncCookiesToMarkBrowser contract: without
    // launchIfNeeded and with no live context it injects nothing.
    mocks.syncCookiesToMarkBrowser.mockImplementation(async (_cookies: unknown[], opts?: { launchIfNeeded?: boolean }) => {
      if (!opts?.launchIfNeeded) {
        return { synced: 0, cookiesSynced: 0, skipped: 0, launched: false, lastZenSyncedCookieCount: 0 };
      }
      return { synced: 2, cookiesSynced: 2, skipped: 0, launched: true, lastZenSyncedCookieCount: 2 };
    });
    const result = await runBrowserAction({ action: 'sync_from_zen' });
    expect(mocks.syncCookiesToMarkBrowser).toHaveBeenCalledWith(expect.any(Array), { launchIfNeeded: false });
    expect(result).toMatchObject({
      ok: false,
      action: 'sync_from_zen',
      data: { cookiesSynced: 0, zenSyncedCookies: 0, launchedMarkBrowser: false },
    });
    expect(result.error).toMatch(/not running/);
    expect(mocks.getMarkPage).not.toHaveBeenCalled();
  });


  it('explicit sync refuses cleanly when Zen Bridge is not connected, without launching', async () => {
    mocks.getZenBridgeStatus.mockReturnValue({ connected: false, syncedCookiesCount: 0, activeTabs: [] });
    const result = await syncAgentBrowserFromZen();
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not connected/);
    expect(mocks.sendZenCommand).not.toHaveBeenCalled();
    expect(mocks.syncCookiesToMarkBrowser).not.toHaveBeenCalled();
  });

  it('explicit sync stops without injecting when the Zen Bridge command fails', async () => {
    mocks.sendZenCommand.mockResolvedValue({ ok: false, error: 'bridge boom' });
    const result = await syncAgentBrowserFromZen();
    expect(result).toMatchObject({ ok: false, error: 'bridge boom' });
    expect(mocks.syncCookiesToMarkBrowser).not.toHaveBeenCalled();
  });

  it('wires Settings, verification-banner, and route-gate Zen sync guidance', () => {
    const settings = fs.readFileSync(path.join(process.cwd(), 'src/components/SettingsView.tsx'), 'utf8');
    expect(settings).toContain('sync-zen-session-btn');
    expect(settings).toContain('Sync signed-in session cookies');
    expect(settings).toContain('api.syncZenSession()');
    expect(settings).toContain('open-zen-bridge-btn');
    expect(settings).toContain('not a robot');
    expect(settings).toContain('never solves');

    const view = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentBrowserView.tsx'), 'utf8');
    expect(view).toContain('agent-browser-resume');
    expect(view).toContain('Resume automation');
    expect(view).toContain('agent-browser-sync-zen-cookies');
    expect(view).toContain('Sync Zen cookies');
    expect(view).toContain('api.syncZenSession()');
    expect(view).toContain('Settings → Browser & Zen');
    expect(view).not.toContain('Sync Zen logins');

    const idx = fs.readFileSync(path.join(process.cwd(), 'server/index.ts'), 'utf8');
    const routeAt = idx.indexOf("app.post('/api/zen-bridge/sync-session'");
    expect(routeAt).toBeGreaterThan(-1);
    expect(idx.slice(routeAt, routeAt + 400)).toContain('sensitiveWriteAllowed(req)');
    // Only this explicit route may launch Gecko for a sync.
    expect(idx.slice(routeAt, routeAt + 900)).toContain('syncAgentBrowserFromZen({ launchIfNeeded: true })');
    const actionAt = idx.indexOf("app.post('/api/zen-bridge/action'");
    expect(actionAt).toBeGreaterThan(-1);
    expect(idx.slice(actionAt, actionAt + 400)).toContain('sensitiveWriteAllowed(req)');
    const cu = fs.readFileSync(path.join(process.cwd(), 'server/computerUse.ts'), 'utf8');
    expect(cu).toContain('launchIfNeeded: false');
  });});

describe('POST /api/zen-bridge/sync-session (explicit sync gate)', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('refuses cross-site requests before touching Zen or Mark Browser', async () => {
    const res = await fetch(`${baseUrl}/api/zen-bridge/sync-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(mocks.sendZenCommand).not.toHaveBeenCalled();
    expect(mocks.syncCookiesToMarkBrowser).not.toHaveBeenCalled();
  });

  it('same-origin loopback sync pulls Zen cookies into Mark Browser (Gecko) with launch', async () => {
    mocks.syncCookiesToMarkBrowser.mockImplementation(async (_cookies: unknown[], opts?: { launchIfNeeded?: boolean }) => ({
      synced: 2, cookiesSynced: 2, skipped: 0, launched: opts?.launchIfNeeded === true, lastZenSyncedCookieCount: 2,
    }));
    const res = await fetch(`${baseUrl}/api/zen-bridge/sync-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5173' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      action: 'sync_from_zen',
      data: { zenSyncedCookies: 2, cookiesSynced: 2, markBrowserSyncedCookies: 2, launchedMarkBrowser: true },
    });
    expect(mocks.sendZenCommand).toHaveBeenCalledWith({ action: 'sync_from_zen' }, 12000);
    expect(mocks.syncCookiesToMarkBrowser).toHaveBeenCalledWith(expect.any(Array), { launchIfNeeded: true });
  });

  it('refuses cross-site POST /api/zen-bridge/action before sending any Zen command', async () => {
    const res = await fetch(`${baseUrl}/api/zen-bridge/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      body: JSON.stringify({ action: 'navigate', url: 'https://example.com' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'sensitive_write_forbidden' });
    expect(mocks.sendZenCommand).not.toHaveBeenCalled();
  });

  it('same-origin POST /api/zen-bridge/action reaches the Zen bridge', async () => {
    const res = await fetch(`${baseUrl}/api/zen-bridge/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5173' },
      body: JSON.stringify({ action: 'navigate', url: 'https://example.com' }),
    });
    expect(res.status).toBe(200);
    expect(mocks.sendZenCommand).toHaveBeenCalledWith({ action: 'navigate', url: 'https://example.com' });
  });});
