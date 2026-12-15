import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BrowserStatus, BrowserTabInfo } from '../shared/types.ts';

/**
 * Mark browser (browser-gecko): Mark's own dedicated, persistent Playwright
 * Firefox context. Isolated from the user's Zen/Chrome windows and from the
 * legacy headed profile in computerUse.ts (~/.config/mark-agent-firefox).
 * Always headless; profile lives in ~/.local/share/mark/browser-gecko
 * (override with MARK_BROWSER_GECKO_PROFILE_DIR, used by tests to point at
 * isolated temp profiles so they never touch the real one).
 *
 * Tab contract: Firefox pages have no CDP target id, so each page object is
 * assigned a stable session-unique id (`mark-tab-N`, monotonic for the whole
 * process — never reused, even across close/relaunch). Requests carrying a
 * tabId resolve to that exact page or fail closed (throw); they never fall
 * back to another tab. Requests without a tabId use the active page (the
 * last explicitly selected / popup / created page that is still open).
 *
 * No CAPTCHA/anti-bot bypass: gates are detected by callers
 * (detectCaptchaText / browserChallenge) and escalated to the user; this
 * module never solves or evades them.
 */

const PROFILE_ENV = 'MARK_BROWSER_GECKO_PROFILE_DIR';

let markContext: any = null;
let launchPromise: Promise<any> | null = null;
let launchGeneration = 0;
let activePage: any = null;

const tabIds = new WeakMap<object, string>();
const trackedPages = new WeakSet<object>();
const pageCreatedHandlers = new Set<(page: any) => void>();
const sessionId = randomUUID();
let tabSeq = 0;

/**
 * How many Zen cookies the last successful explicit sync injected into this
 * Gecko context (in-memory, this process only). Cookies injected into the
 * persistent profile survive restarts in Gecko itself; this count is the
 * receipt for the last explicit sync, never a passive-status side effect.
 */
export let lastZenSyncedCookieCount = 0;

/** Playwright browser cache root (same default Playwright itself uses). */
export function defaultBrowsersDir(): string {
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  return override ? override : path.join(os.homedir(), '.cache', 'ms-playwright');
}

/**
 * Newest complete Playwright Firefox build in the cache, if any. Used only
 * as a fallback when the installed Playwright expects a different Firefox
 * revision than the one downloaded (mise Playwright updates independently
 * of the browser cache, so the expected `firefox-<rev>` dir can be absent
 * while another revision sits on disk).
 */
export function findBundledFirefoxExecutable(browsersDir: string = defaultBrowsersDir()): string | null {
  let best: { revision: number; executable: string } | null = null;
  let entries: string[];
  try {
    entries = fs.readdirSync(browsersDir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const match = /^firefox-(\d+)$/.exec(entry);
    if (!match) continue;
    const revision = Number(match[1]);
    for (const bin of ['firefox', 'firefox-bin']) {
      const executable = path.join(browsersDir, entry, 'firefox', bin);
      if (fs.existsSync(executable)) {
        if (!best || revision > best.revision) best = { revision, executable };
        break;
      }
    }
  }
  return best?.executable ?? null;
}

function resolveProfileDir(): string {
  const override = process.env[PROFILE_ENV]?.trim();
  return override ? override : path.join(os.homedir(), '.local/share/mark/browser-gecko');
}

function isClosedPage(page: any): boolean {
  try {
    return typeof page?.isClosed === 'function' ? !!page.isClosed() : false;
  } catch {
    return true;
  }
}

function contextAlive(ctx: any): boolean {
  if (!ctx) return false;
  if (typeof ctx.pages !== 'function') return true;
  try {
    ctx.pages();
    return true;
  } catch {
    return false;
  }
}

/** Stable session-unique tab id for a page object; '' for non-objects. */
export function markTabId(page: any): string {
  if (!page || (typeof page !== 'object' && typeof page !== 'function')) return '';
  let id = tabIds.get(page);
  if (!id) {
    tabSeq += 1;
    id = `mark-tab-${sessionId}-${tabSeq}`;
    tabIds.set(page, id);
  }
  return id;
}

function trackPage(page: any): void {
  if (!page || (typeof page !== 'object' && typeof page !== 'function')) return;
  markTabId(page);
  if (trackedPages.has(page)) return;
  trackedPages.add(page);
  if (typeof page.on === 'function') {
    try {
      page.on('close', () => {
        if (activePage === page) activePage = null;
      });
    } catch {
      // best-effort tracking only
    }
  }
  for (const handler of [...pageCreatedHandlers]) {
    try {
      handler(page);
    } catch {
      // best-effort observer only
    }
  }
}

/** Live (not closed) pages of a context; tracks each and repairs `activePage`. */
function syncPages(ctx: any): any[] {
  if (!ctx || typeof ctx.pages !== 'function') return [];
  let raw: any[];
  try {
    raw = ctx.pages();
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const live = raw.filter((p) => p && !isClosedPage(p));
  for (const p of live) trackPage(p);
  if (live.length > 0 && (!activePage || !live.includes(activePage))) {
    activePage = live[live.length - 1];
  }
  if (live.length === 0 && activePage && isClosedPage(activePage)) activePage = null;
  return live;
}

async function loadFirefox(): Promise<any> {
  try {
    const cu: any = await import('./computerUse.ts');
    const pw = typeof cu?.loadPlaywright === 'function' ? await cu.loadPlaywright() : null;
    if (pw?.firefox?.launchPersistentContext) return pw.firefox;
  } catch {
    // fall through to the direct playwright import below
  }
  try {
    const pkgName = 'playwright';
    const mod: any = await import(/* @vite-ignore */ pkgName);
    const pw = mod?.firefox ? mod : mod?.default;
    if (pw?.firefox?.launchPersistentContext) return pw.firefox;
  } catch {
    // unavailable on this host
  }
  throw new Error(
    'Playwright Firefox is not available (loadPlaywright() from computerUse and the direct playwright import both lacked firefox.launchPersistentContext); Mark browser (browser-gecko) cannot start',
  );
}

async function launchFresh(gen: number): Promise<any> {
  const firefox = await loadFirefox();
  const profileDir = resolveProfileDir();
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const launchOptions: Record<string, unknown> = {
    headless: true,
    viewport: { width: 1366, height: 860 },
    firefoxUserPrefs: {
      // Brave is the only search engine inside this browser (set when the
      // bundled Firefox knows it; the app-level omnibox rewrite in
      // agentBrowser.ts is the guaranteed path regardless).
      'browser.search.defaultenginename': 'Brave',
      'browser.search.selectedEngine': 'Brave',
      'keyword.enabled': true,
      'browser.startup.homepage': 'about:blank',
    },
  };
  let ctx: any;
  try {
    ctx = await firefox.launchPersistentContext(profileDir, launchOptions);
  } catch (err) {
    // Self-heal a Playwright/Firefox revision mismatch (expected build not
    // downloaded, another revision cached) by launching the newest cached
    // Firefox build explicitly. Any other launch failure propagates.
    const message = err instanceof Error ? err.message : String(err);
    const fallback = /Executable doesn't exist/.test(message) ? findBundledFirefoxExecutable() : null;
    if (!fallback) throw err;
    console.warn(`Mark browser: expected Playwright Firefox build is missing; falling back to cached ${fallback}`);
    ctx = await firefox.launchPersistentContext(profileDir, { ...launchOptions, executablePath: fallback });
  }
  if (gen !== launchGeneration) {
    try {
      await ctx?.close?.();
    } catch {
      // already closed
    }
    throw new Error('Mark browser launch was superseded by closeMarkBrowser() while it was starting; retry getMarkContext()');
  }
  markContext = ctx;
  if (typeof ctx?.on === 'function') {
    try {
      ctx.on('close', () => {
        if (markContext === ctx) {
          markContext = null;
          activePage = null;
        }
      });
    } catch {
      // best-effort
    }
    try {
      // Popups (and pages opened elsewhere in the context) become active.
      ctx.on('page', (page: any) => {
        trackPage(page);
        if (!isClosedPage(page)) activePage = page;
      });
    } catch {
      // best-effort
    }
  }
  syncPages(ctx);
  return ctx;
}

export async function getMarkContext(): Promise<any> {
  if (markContext) {
    if (contextAlive(markContext)) return markContext;
    markContext = null;
    activePage = null;
  }
  if (!launchPromise) {
    const gen = launchGeneration;
    let p!: Promise<any>;
    p = (async () => {
      try {
        return await launchFresh(gen);
      } finally {
        if (launchPromise === p) launchPromise = null;
      }
    })();
    launchPromise = p;
  }
  return launchPromise;
}

export async function getMarkPage(tabId?: string): Promise<any> {
  const ctx = await getMarkContext();
  const wanted = typeof tabId === 'string' ? tabId.trim() : '';
  const pages = syncPages(ctx);

  if (wanted) {
    const matches = pages.filter((p) => markTabId(p) === wanted);
    if (matches.length === 1 && !isClosedPage(matches[0])) {
      trackPage(matches[0]);
      activePage = matches[0];
      return matches[0];
    }
    if (matches.length > 1) {
      throw new Error(`Mark browser tab "${wanted}" matches multiple open tabs; refusing to guess`);
    }
    throw new Error(
      `Mark browser tab "${wanted}" not found among open tabs (stale, closed, or from a previous Mark browser session); refusing to fall back to another tab`,
    );
  }

  if (activePage && pages.includes(activePage) && !isClosedPage(activePage)) return activePage;
  if (pages.length > 0) {
    activePage = pages[pages.length - 1];
    return activePage;
  }

  if (typeof ctx?.newPage !== 'function') {
    throw new Error('Mark browser context does not provide newPage()');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const page = await ctx.newPage();
    trackPage(page);
    if (!isClosedPage(page)) {
      activePage = page;
      return page;
    }
    // raced with a close during creation; retry once with a fresh page
  }
  throw new Error('Mark browser newPage() returned a closed page twice; refusing to return a closed tab');
}

/**
 * Register a handler for pages newly tracked by this context (popups,
 * newPage(), pages opened elsewhere). Returns an unsubscribe function.
 * Handlers fire exactly once per page object. Used by the /learn recorder
 * to attach its observer to pages created while recording without polling.
 */
export function onMarkPageCreated(handler: (page: any) => void): () => void {
  pageCreatedHandlers.add(handler);
  return () => {
    pageCreatedHandlers.delete(handler);
  };
}

/**
 * The currently active live page without launching one (null when the
 * context is down or no page is open). Lets the /learn recorder verify
 * that in-page events really come from the active primary tab.
 */
export function getActiveMarkPage(): any | null {
  if (!markContext || !contextAlive(markContext)) return null;
  const pages = syncPages(markContext);
  return activePage && pages.includes(activePage) && !isClosedPage(activePage) ? activePage : null;
}

/** Live pages of the current context without launching one ([] when none). */
export function getLiveMarkPages(): any[] {
  if (!markContext) return [];
  return syncPages(markContext);
}

export function selectMarkPage(page: any): void {
  if (!page || isClosedPage(page)) {
    if (page && activePage === page) activePage = null;
    return;
  }
  trackPage(page);
  activePage = page;
}

/**
 * BrowserStatus-shaped status for the gecko context. Never launches: with
 * no live context (including while a launch is merely in flight) it reports
 * disconnected with no tabs. `cdpUrl` is '' because Firefox has no CDP URL.
 */
export async function markBrowserStatus(): Promise<BrowserStatus> {
  const disconnected = (error?: string): BrowserStatus => ({
    connected: false,
    cdpUrl: '',
    mode: 'mark-firefox',
    tabs: [],
    ...(error ? { error } : {}),
  });

  const ctx = markContext;
  if (!ctx) return disconnected();
  if (!contextAlive(ctx)) {
    if (markContext === ctx) {
      markContext = null;
      activePage = null;
    }
    return disconnected('Mark browser context is closed');
  }

  const pages = syncPages(ctx);
  const entries: Array<{ page: any; id: string; title: string; url: string }> = [];
  for (const page of pages) {
    let title = '';
    try {
      title = typeof page.title === 'function' ? String((await page.title()) ?? '') : '';
    } catch {
      title = '';
    }
    let url = '';
    try {
      url = typeof page.url === 'function' ? String(page.url() ?? '') : '';
    } catch {
      url = '';
    }
    entries.push({ page, id: markTabId(page), title, url });
  }

  // A page may have closed while its title was being read; drop it and
  // recompute the single active tab over what is still open.
  const open = entries.filter((e) => !isClosedPage(e.page));
  const effective = open.find((e) => e.page === activePage)?.page ?? open[open.length - 1]?.page ?? null;
  // A popup may have opened while titles were loading. Status must never
  // overwrite that newer selection with an older snapshot.

  const tabs: BrowserTabInfo[] = open.map((e) => ({
    id: e.id,
    title: e.title,
    url: e.url,
    active: e.page === effective,
  }));

  const status: BrowserStatus = {
    connected: true,
    cdpUrl: '',
    mode: 'mark-firefox',
    tabs,
  };
  return status;
}

export async function closeMarkBrowser(): Promise<void> {
  launchGeneration += 1;
  const pending = launchPromise;
  const ctx = markContext;
  markContext = null;
  activePage = null;

  const toClose = new Set<any>();
  if (ctx) toClose.add(ctx);
  if (pending) {
    try {
      const launched = await pending;
      if (launched) toClose.add(launched);
    } catch {
      // A superseded launch already closed its own context.
    }
  }
  for (const c of toClose) {
    try {
      await c?.close?.();
    } catch {
      // already closed
    }
  }
}

// ---------------------------------------------------------------------------
// Explicit Zen session-cookie sync into this isolated Gecko context.
// Cookies arrive from the Zen Bridge extension (server/zenBridge.ts) only
// when the user explicitly syncs (Settings → Browser & Zen, the browser
// verification banner, or a sync_from_zen browser action). Nothing here
// reads Zen's profile directory or drives a Zen/Chrome window, and no
// cookie values are ever logged.
// ---------------------------------------------------------------------------

export interface MarkBrowserCookieInput {
  name?: unknown;
  value?: unknown;
  domain?: unknown;
  path?: unknown;
  url?: unknown;
  secure?: unknown;
  httpOnly?: unknown;
  sameSite?: unknown;
  expires?: unknown;
}

export interface MarkBrowserCookie {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

export interface SyncCookiesToMarkBrowserResult {
  synced: number;
  cookiesSynced: number;
  skipped: number;
  launched: boolean;
  lastZenSyncedCookieCount: number;
}

export function getLastZenSyncedCookieCount(): number {
  return lastZenSyncedCookieCount;
}

/** True when a live Gecko context exists, without launching one. */
export function hasLiveMarkContext(): boolean {
  return !!markContext && contextAlive(markContext);
}

function parseCookieExpires(raw: unknown): number | undefined {
  let n: number | undefined;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^-?\d+(\.\d+)?$/.test(raw.trim())) n = Number(raw.trim());
  if (n === undefined || !Number.isFinite(n) || n <= 0) return undefined; // session cookie
  return Math.floor(n);
}

function sanitizeOneCookie(entry: unknown, nowSec: number): MarkBrowserCookie | null {
  if (!entry || typeof entry !== 'object') return null;
  const c = entry as MarkBrowserCookieInput;
  if (typeof c.name !== 'string' || typeof c.value !== 'string') return null;
  const name = c.name.trim();
  if (!name || /[\s;=,]/.test(name) || [...name].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) return null;

  const expires = parseCookieExpires(c.expires);
  if (expires !== undefined && expires <= nowSec) return null; // already expired

  const base: MarkBrowserCookie = { name, value: c.value };
  if (expires !== undefined) base.expires = expires;
  if (typeof c.secure === 'boolean') base.secure = c.secure;
  if (typeof c.httpOnly === 'boolean') base.httpOnly = c.httpOnly;
  if (typeof c.sameSite === 'string') {
    const s = c.sameSite.trim().toLowerCase();
    if (s === 'strict') base.sameSite = 'Strict';
    else if (s === 'lax') base.sameSite = 'Lax';
    else if (s === 'none') {
      base.sameSite = 'None';
      base.secure = true; // SameSite=None cookies are rejected without Secure
    }
  }

  // Preferred locator: a valid http(s) url. Otherwise domain + path.
  if (typeof c.url === 'string' && c.url.trim()) {
    try {
      const parsed = new URL(c.url.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        base.url = parsed.href;
        return base;
      }
      return null;
    } catch {
      // fall through to the domain + path form below
    }
  }
  if (typeof c.domain !== 'string') return null;
  const domain = c.domain.trim();
  if (!domain || /[\s/:]/.test(domain)) return null;
  base.domain = domain;
  if (typeof c.path === 'string' && c.path.trim()) {
    const p = c.path.trim();
    base.path = p.startsWith('/') ? p : '/' + p;
  } else {
    base.path = '/';
  }
  return base;
}

function sanitizeCookiesWithSkipped(
  cookies: readonly unknown[] | null | undefined,
  nowMs: number,
): { cookies: MarkBrowserCookie[]; skipped: number } {
  const list = Array.isArray(cookies) ? cookies : [];
  const nowSec = Math.floor(nowMs / 1000);
  const byKey = new Map<string, MarkBrowserCookie>();
  let skipped = 0;
  for (const entry of list) {
    const clean = sanitizeOneCookie(entry, nowSec);
    if (!clean) {
      skipped += 1;
      continue;
    }
    const key = clean.name + '\n' + (clean.url ?? clean.domain ?? '') + '\n' + (clean.path ?? '');
    byKey.set(key, clean); // last duplicate wins instead of erroring addCookies
  }
  return { cookies: [...byKey.values()], skipped };
}

/**
 * Sanitize arbitrary cookie-shaped input (e.g. straight from the Zen Bridge
 * extension) into the exact field set Playwright's context.addCookies()
 * accepts. Invalid and already-expired cookies are dropped; nothing is
 * logged, and the result never carries fields beyond
 * name/value/url|domain+path/secure/httpOnly/sameSite/expires.
 */
export function sanitizeCookiesForMarkBrowser(
  cookies: readonly unknown[] | null | undefined,
  nowMs: number = Date.now(),
): MarkBrowserCookie[] {
  return sanitizeCookiesWithSkipped(cookies, nowMs).cookies;
}

/**
 * Inject Zen cookies into Mark Browser. Without launchIfNeeded this is a
 * no-op (synced: 0, no launch) when the Gecko context is not already
 * running — passive status reads and boot never call this. An explicit user
 * sync passes { launchIfNeeded: true } so the dedicated headless Gecko
 * context is started on demand and left running with the cookies persisted
 * in its profile.
 */
export async function syncCookiesToMarkBrowser(
  cookies: readonly unknown[] | null | undefined,
  opts: { launchIfNeeded?: boolean; nowMs?: number } = {},
): Promise<SyncCookiesToMarkBrowserResult> {
  const { cookies: sanitized, skipped } = sanitizeCookiesWithSkipped(cookies, opts.nowMs ?? Date.now());

  let ctx: any = null;
  if (markContext && contextAlive(markContext)) ctx = markContext;
  else if (markContext) {
    markContext = null;
    activePage = null;
  }

  let launched = false;
  if (!ctx) {
    if (!opts.launchIfNeeded) {
      return {
        synced: 0,
        cookiesSynced: 0,
        skipped,
        launched: false,
        lastZenSyncedCookieCount,
      };
    }
    ctx = await getMarkContext();
    launched = true;
  }

  if (sanitized.length > 0) {
    if (typeof ctx?.addCookies !== 'function') {
      throw new Error('Mark browser context does not provide addCookies(); Zen cookies were not synced');
    }
    await ctx.addCookies(sanitized);
  }
  lastZenSyncedCookieCount = sanitized.length;
  return {
    synced: sanitized.length,
    cookiesSynced: sanitized.length,
    skipped,
    launched,
    lastZenSyncedCookieCount,
  };
}