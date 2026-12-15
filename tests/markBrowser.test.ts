import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { loadPlaywrightMock } = vi.hoisted(() => ({ loadPlaywrightMock: vi.fn() }));
vi.mock('../server/computerUse.ts', () => ({ loadPlaywright: loadPlaywrightMock }));

import {
  closeMarkBrowser,
  findBundledFirefoxExecutable,
  getLastZenSyncedCookieCount,
  getMarkContext,
  getMarkPage,
  markBrowserStatus,
  markTabId,
  sanitizeCookiesForMarkBrowser,
  selectMarkPage,
  syncCookiesToMarkBrowser,
} from '../server/markBrowser';

class FakePage {
  closed = false;
  titleError = false;
  private closeListeners: Array<() => void> = [];

  constructor(private _url = 'about:blank', private _title = '') {}

  url(): string {
    return this._url;
  }

  async title(): Promise<string> {
    if (this.closed) throw new Error('page closed');
    if (this.titleError) throw new Error('title unavailable');
    return this._title;
  }

  isClosed(): boolean {
    return this.closed;
  }

  on(event: string, cb: () => void): this {
    if (event === 'close') this.closeListeners.push(cb);
    return this;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeListeners]) cb();
  }
}

class FakeContext {
  closed = false;
  private pageListeners: Array<(page: FakePage) => void> = [];
  private closeListeners: Array<() => void> = [];

  constructor(public pageList: FakePage[] = []) {}

  addedCookies: any[] = [];

  async addCookies(cookies: any[]): Promise<void> {
    this.addedCookies.push(...cookies);
  }

  pages(): FakePage[] {
    if (this.closed) throw new Error('context closed');
    return this.pageList.filter((p) => !p.isClosed());
  }

  async newPage(): Promise<FakePage> {
    if (this.closed) throw new Error('context closed');
    const page = new FakePage('about:blank', '');
    this.pageList.push(page);
    this.emitPage(page);
    return page;
  }

  addPopup(page: FakePage): FakePage {
    this.pageList.push(page);
    this.emitPage(page);
    return page;
  }

  private emitPage(page: FakePage): void {
    for (const cb of [...this.pageListeners]) cb(page);
  }

  on(event: string, cb: (...args: any[]) => void): this {
    if (event === 'page') this.pageListeners.push(cb as (page: FakePage) => void);
    if (event === 'close') this.closeListeners.push(cb as () => void);
    return this;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const cb of [...this.closeListeners]) cb();
    for (const p of this.pageList) p.close();
  }
}

describe('Mark browser (browser-gecko)', () => {
  let tmpRoot = '';
  let profileDir = '';
  let launchCalls: Array<{ dir: string; opts: any }> = [];
  let contexts: FakeContext[] = [];
  let firefox: any;

  function makeFirefox(overrides?: { gate?: Promise<void>; delayMs?: number }): any {
    return {
      launchPersistentContext: vi.fn(async (dir: string, opts: any) => {
        launchCalls.push({ dir, opts });
        if (overrides?.gate) await overrides.gate;
        if (overrides?.delayMs) await new Promise((r) => setTimeout(r, overrides.delayMs));
        const ctx = new FakeContext();
        contexts.push(ctx);
        return ctx;
      }),
    };
  }

  function installFirefox(fx: any): void {
    firefox = fx;
    loadPlaywrightMock.mockReset();
    loadPlaywrightMock.mockResolvedValue({ chromium: {}, firefox: fx });
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-gecko-test-'));
    profileDir = path.join(tmpRoot, 'profile');
    // Every launch in these tests uses this isolated temp profile only.
    process.env.MARK_BROWSER_GECKO_PROFILE_DIR = profileDir;
    launchCalls = [];
    contexts = [];
    installFirefox(makeFirefox());
  });

  afterEach(async () => {
    await closeMarkBrowser().catch(() => {});
    delete process.env.MARK_BROWSER_GECKO_PROFILE_DIR;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('status never launches and reports disconnected before first use', async () => {
    const st = await markBrowserStatus();
    expect(st).toMatchObject({ connected: false, cdpUrl: '', mode: 'mark-firefox', tabs: [] });
    expect(loadPlaywrightMock).not.toHaveBeenCalled();
    expect(firefox.launchPersistentContext).not.toHaveBeenCalled();
  });

  it('launches one persistent headless Firefox context in the temp profile dir', async () => {
    const ctx = await getMarkContext();
    expect(launchCalls).toHaveLength(1);
    expect(launchCalls[0].dir).toBe(profileDir);
    expect(launchCalls[0].opts).toMatchObject({ headless: true });
    expect(fs.existsSync(profileDir)).toBe(true);
    expect(await getMarkContext()).toBe(ctx);
    expect(launchCalls).toHaveLength(1);
  });

  it('shares a single in-flight launch across concurrent callers', async () => {
    installFirefox(makeFirefox({ delayMs: 25 }));
    const [c1, c2, p1, p2] = await Promise.all([
      getMarkContext(),
      getMarkContext(),
      getMarkPage(),
      getMarkPage(),
    ]);
    expect(launchCalls).toHaveLength(1);
    expect(c2).toBe(c1);
    expect(p2).toBe(p1);
    expect(p1.isClosed()).toBe(false);
  });

  it('does not let a slow tab list steal focus from a newly opened tab', async () => {
    const context = await getMarkContext();
    const first = await getMarkPage();
    const title = Promise.withResolvers<string>();
    vi.spyOn(first, 'title').mockReturnValue(title.promise);
    const pending = markBrowserStatus();
    const popup = await context.newPage();
    title.resolve('Previous page');
    await pending;
    expect(await getMarkPage()).toBe(popup);
  });

  it('resolves an exact tabId, makes it active, and tolerates surrounding whitespace', async () => {
    const ctx = (await getMarkContext()) as FakeContext;
    const a = await getMarkPage();
    const b = (await ctx.newPage()) as FakePage;
    expect(await getMarkPage()).toBe(b);

    const idA = markTabId(a);
    const idB = markTabId(b);
    expect(idA).not.toBe(idB);
    expect(markTabId(a)).toBe(idA);

    expect(await getMarkPage(idA)).toBe(a);
    expect(await getMarkPage()).toBe(a);
    expect(await getMarkPage(`  ${idB}  `)).toBe(b);
    expect(await getMarkPage('')).toBe(b);
  });

  it('fails closed for stale, unknown, and closed tabIds instead of falling back', async () => {
    const a = await getMarkPage();
    const ctx = contexts[0];
    const b = (await ctx.newPage()) as FakePage;
    const idB = markTabId(b);

    await expect(getMarkPage('mark-tab-404040')).rejects.toThrow(/not found.*refusing to fall back/);
    b.close();
    await expect(getMarkPage(idB)).rejects.toThrow(/not found.*refusing to fall back/);
    expect(await getMarkPage()).toBe(a);
  });

  it('skips a closed active page and creates a fresh page when none remain', async () => {
    const a = await getMarkPage();
    a.close();
    const fresh = await getMarkPage();
    expect(fresh).not.toBe(a);
    expect(fresh.isClosed()).toBe(false);
    expect(await getMarkPage()).toBe(fresh);
  });

  it('treats popups as active, honours selectMarkPage, and lists exact tabs in status', async () => {
    await getMarkContext();
    const ctx = contexts[0];
    const a = (await getMarkPage()) as FakePage;
    const popup = ctx.addPopup(new FakePage('https://example.test/', 'Example'));
    expect(await getMarkPage()).toBe(popup);

    selectMarkPage(a);
    expect(await getMarkPage()).toBe(a);

    const broken = ctx.addPopup(new FakePage('https://broken.test/', ''));
    broken.titleError = true;
    const st = await markBrowserStatus();
    expect(st).toMatchObject({ connected: true, cdpUrl: '', mode: 'mark-firefox' });
    expect(st.tabs).toEqual([
      { id: markTabId(a), title: '', url: 'about:blank', active: false },
      { id: markTabId(popup), title: 'Example', url: 'https://example.test/', active: false },
      { id: markTabId(broken), title: '', url: 'https://broken.test/', active: true },
    ]);

    // Selecting a closed (or null) page must not make it active.
    broken.close();
    selectMarkPage(broken);
    selectMarkPage(null);
    expect(await getMarkPage()).toBe(popup);
  });

  it('closeMarkBrowser closes the context; status still never launches; relaunch mints fresh tab ids', async () => {
    const ctx1 = (await getMarkContext()) as FakeContext;
    const p1 = await getMarkPage();
    const id1 = markTabId(p1);

    await closeMarkBrowser();
    expect(ctx1.closed).toBe(true);

    const launchesBefore = launchCalls.length;
    const pwCallsBefore = loadPlaywrightMock.mock.calls.length;
    const st = await markBrowserStatus();
    expect(st).toMatchObject({ connected: false, mode: 'mark-firefox', tabs: [] });
    expect(launchCalls).toHaveLength(launchesBefore);
    expect(loadPlaywrightMock.mock.calls.length).toBe(pwCallsBefore);

    const ctx2 = (await getMarkContext()) as FakeContext;
    expect(ctx2).not.toBe(ctx1);
    expect(launchCalls).toHaveLength(launchesBefore + 1);
    await expect(getMarkPage(id1)).rejects.toThrow(/not found.*refusing to fall back/);
    const p2 = await getMarkPage();
    expect(markTabId(p2)).not.toBe(id1);
  });

  it('propagates launch failure, keeps status launch-free, and retries cleanly', async () => {
    firefox.launchPersistentContext.mockRejectedValueOnce(new Error('boom'));
    await expect(getMarkContext()).rejects.toThrow('boom');
    const st = await markBrowserStatus();
    expect(st.connected).toBe(false);
    // Status did not launch: only the one failed attempt is recorded.
    expect(firefox.launchPersistentContext.mock.calls).toHaveLength(1);
    const ctx = await getMarkContext();
    expect(ctx).toBe(contexts[0]);
    expect(firefox.launchPersistentContext.mock.calls).toHaveLength(2);
  });

  it('fails clearly when Playwright Firefox is unavailable', async () => {
    loadPlaywrightMock.mockReset();
    loadPlaywrightMock.mockResolvedValue(null);
    await expect(getMarkContext()).rejects.toThrow(/Playwright Firefox is not available/);
  });

  it('closeMarkBrowser racing an in-flight launch supersedes it and closes what was created', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    installFirefox(makeFirefox({ gate }));

    const pending = getMarkPage();
    await vi.waitFor(() => expect(launchCalls).toHaveLength(1));
    const closing = closeMarkBrowser();
    release();
    await expect(pending).rejects.toThrow(/superseded by closeMarkBrowser/);
    await closing;
    expect(contexts).toHaveLength(1);
    expect(contexts[0].closed).toBe(true);
    expect((await markBrowserStatus()).connected).toBe(false);

    const ctx = await getMarkContext();
    expect(ctx).toBe(contexts[1]);
  });

  it('sanitizes Zen cookies for Playwright addCookies and drops invalid/expired ones', () => {
    const nowMs = Date.parse('2026-06-01T00:00:00Z');
    const nowSec = Math.floor(nowMs / 1000);
    const clean = sanitizeCookiesForMarkBrowser([
      { name: 'sid', value: 'v1', domain: '.Example.com', path: 'app', secure: true, httpOnly: true, sameSite: 'lax', expires: nowSec + 3600, extra: 'drop-me' },
      { name: 'pref', value: 'v2', url: 'https://example.com/login', sameSite: 'none' },
      { name: 'old', value: 'v3', domain: 'example.com', expires: nowSec - 5 },
      { name: '', value: 'v4', domain: 'example.com' },
      { name: 'noval', domain: 'example.com' },
      { name: 'ftp', value: 'v5', url: 'ftp://example.com/' },
      { name: 'nodomain', value: 'v6' },
      'not-a-cookie',
    ], nowMs);
    expect(clean).toHaveLength(2);
    expect(clean[0]).toEqual({
      name: 'sid', value: 'v1', domain: '.Example.com', path: '/app',
      secure: true, httpOnly: true, sameSite: 'Lax', expires: nowSec + 3600,
    });
    expect(clean[1].url).toBe('https://example.com/login');
    expect(clean[1].sameSite).toBe('None');
    expect(clean[1].secure).toBe(true);
    expect(JSON.stringify(clean)).not.toContain('drop-me');
  });

  it('syncCookiesToMarkBrowser without launchIfNeeded never launches a disconnected context', async () => {
    const launchesBefore = firefox.launchPersistentContext.mock.calls.length;
    const result = await syncCookiesToMarkBrowser([{ name: 'sid', value: 'secret-v', domain: 'example.com' }]);
    expect(result.synced).toBe(0);
    expect(result.launched).toBe(false);
    expect(firefox.launchPersistentContext.mock.calls.length).toBe(launchesBefore);
    expect(loadPlaywrightMock).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('secret-v');
  });

  it('syncCookiesToMarkBrowser with launchIfNeeded launches once, injects sanitized cookies, tracks count', async () => {
    const cookies = [
      { name: 'sid', value: 'secret-v', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
      { name: 'stale', value: 'x', domain: 'example.com', expires: 1 },
    ];
    const result = await syncCookiesToMarkBrowser(cookies, { launchIfNeeded: true, nowMs: Date.parse('2026-06-01T00:00:00Z') });
    expect(result).toMatchObject({ synced: 1, cookiesSynced: 1, skipped: 1, launched: true, lastZenSyncedCookieCount: 1 });
    expect(getLastZenSyncedCookieCount()).toBe(1);
    expect(launchCalls).toHaveLength(1);
    const ctx = contexts[0] as FakeContext;
    expect(ctx.addedCookies).toEqual([
      { name: 'sid', value: 'secret-v', domain: 'example.com', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret-v');

    // Already running: a second sync reuses the same context (no relaunch)
    // and refreshes the tracked count, even without launchIfNeeded.
    const again = await syncCookiesToMarkBrowser(cookies.slice(0, 1));
    expect(again.launched).toBe(false);
    expect(launchCalls).toHaveLength(1);
    expect(getLastZenSyncedCookieCount()).toBe(1);

    const zero = await syncCookiesToMarkBrowser([], { launchIfNeeded: true });
    expect(zero.synced).toBe(0);
    expect(getLastZenSyncedCookieCount()).toBe(0);
  });
  it('defaults to ~/.local/share/mark/browser-gecko, always headless, with no CAPTCHA bypass path', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server/markBrowser.ts'), 'utf8');
    expect(src).toContain('.local/share/mark/browser-gecko');
    expect(src).toContain('MARK_BROWSER_GECKO_PROFILE_DIR');
    expect(src).toContain('headless: true');
    expect(src).not.toContain('headless: false');
    expect(src).toContain('No CAPTCHA/anti-bot bypass');
  });

  function seedCachedFirefox(browsersDir: string, revision: number, bin = 'firefox'): string {
    const exe = path.join(browsersDir, `firefox-${revision}`, 'firefox', bin);
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, 'fake binary');
    return exe;
  }

  it('findBundledFirefoxExecutable picks the newest complete cached build', () => {
    const browsersDir = path.join(tmpRoot, 'ms-playwright');
    seedCachedFirefox(browsersDir, 1572);
    const newest = seedCachedFirefox(browsersDir, 1586, 'firefox-bin');
    fs.mkdirSync(path.join(browsersDir, 'firefox-9999', 'firefox'), { recursive: true });
    seedCachedFirefox(path.join(browsersDir, 'chromium-1234'), 1234);
    expect(findBundledFirefoxExecutable(browsersDir)).toBe(newest);
    expect(findBundledFirefoxExecutable(path.join(tmpRoot, 'missing'))).toBeNull();
    expect(findBundledFirefoxExecutable(tmpRoot)).toBeNull();
  });

  it('retries once with the cached Firefox build when the expected revision is missing', async () => {
    const browsersDir = path.join(tmpRoot, 'ms-playwright');
    const cached = seedCachedFirefox(browsersDir, 1586);
    process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
    try {
      const fx = makeFirefox();
      fx.launchPersistentContext
        .mockRejectedValueOnce(new Error("browserType.launchPersistentContext: Executable doesn't exist at /x/firefox-1572/firefox/firefox"))
        .mockImplementation(async (dir: string, opts: any) => {
          launchCalls.push({ dir, opts });
          const ctx = new FakeContext();
          contexts.push(ctx);
          return ctx;
        });
      installFirefox(fx);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const ctx = await getMarkContext();
      expect(ctx).toBeTruthy();
      expect(launchCalls).toHaveLength(1);
      expect(launchCalls[0].opts).toMatchObject({ headless: true, executablePath: cached });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('falling back to cached'));
    } finally {
      delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    }
  });
});