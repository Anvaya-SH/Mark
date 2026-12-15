import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentBrowserInput,
  AgentBrowserPreview,
  AgentBrowserStatus,
  BrowserTabInfo,
} from '../shared/types.ts';
import { getPreferences } from './db.ts';
import { detectCaptchaText, getBrowserStatus, isComputerUseAborted, launchConnectedBrowser, useMarkBrowser } from './computerUse.ts';
import {
  getLastZenSyncedCookieCount,
  getMarkContext,
  getMarkPage,
  markBrowserStatus,
  markTabId,
  selectMarkPage,
  syncCookiesToMarkBrowser,
} from './markBrowser.ts';
import { getLearnRecordingStatus, recordUserBrowserActionFallback } from './learnRecorder.ts';
import { guardMarkPage, markPagePaused } from './markHandoff.ts';
import { cuaClickViewport, cuaDaemonReady, cuaMoveSyntheticCursor, cuaScrollViewport, cuaTypeText } from './cursorDriver.ts';
import { sseBroker } from './sse.ts';
import { getSyncedCookiesForPlaywright, getZenBridgeStatus, sendZenCommand } from './zenBridge.ts';

/**
 * Mark Agent Browser supervisor.
 *
 * Default routing is the Mark Gecko session (see ./markBrowser.ts) driven
 * directly through Playwright page methods — no OS/cursor-driver input.
 * When useMarkBrowser() is false (or an explicit alternate engine is named
 * on an input), the legacy path below is preserved: one real Chromium
 * (launched headed with --remote-debugging-port by the computer-use bridge,
 * isolated profile in ~/.config/mark-agent-browser) driven over CDP. The Node server keeps a
 * persistent CDP websocket to the page target and serves:
 *  - live screenshot previews (Page.captureScreenshot) for the in-app
 *    Browser & Zen pane and the Home mini-preview,
 *  - user input forwarded into the page (mouse / wheel / keys / text),
 *  - navigation, marked with activity so Home shows the preview while the
 *    agent (or the user) is using the browser.
 */

const ACTIVITY_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';

let lastActivityAtMs: number | null = null;
let lastSource: string | null = null;
let lastAction: string | null = null;

// Persist activity across server restarts (short-lived, non-sensitive).
const ACTIVITY_FILE = path.resolve(process.cwd(), 'data', 'agent-browser-activity.json');
try {
  const saved = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8')) as { at?: number; source?: string; action?: string };
  if (saved && typeof saved.at === 'number' && Date.now() - saved.at <= ACTIVITY_WINDOW_MS) {
    lastActivityAtMs = saved.at;
    lastSource = typeof saved.source === 'string' ? saved.source : null;
    lastAction = typeof saved.action === 'string' ? saved.action : null;
  }
} catch {
  // no saved activity
}
function persistActivity(): void {
  if (process.env.MARK_DB_PATH === ':memory:') return;
  try {
    fs.mkdirSync(path.dirname(ACTIVITY_FILE), { recursive: true });
    fs.writeFileSync(ACTIVITY_FILE, JSON.stringify({ at: lastActivityAtMs, source: lastSource, action: lastAction }));
  } catch {
    // best-effort
  }
}

/** Brave Search is the only search engine the agent browser may use:
 * Google/Bing/DDG/Yahoo search URLs are rewritten to Brave (query
 * preserved) so navigations never land on human-verification walls. */
export function rewriteSearchEngineUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.replace(/^www\./i, '').toLowerCase();
  const isSearchEngine = /^google\./.test(host) || host === 'duckduckgo.com' || host === 'bing.com' || host === 'search.yahoo.com' || host === 'ecosia.org' || host === 'startpage.com';
  if (!isSearchEngine) return null;
  const q = u.searchParams.get('q') || u.searchParams.get('query') || u.searchParams.get('text') || u.searchParams.get('p');
  const isSearchPath = /^\/search\b/.test(u.pathname) || /^\/$/.test(u.pathname) && host === 'duckduckgo.com';
  if (!q && !isSearchPath) return null;
  return q ? `https://search.brave.com/search?q=${encodeURIComponent(q)}` : 'https://search.brave.com/';
}

export function normalizeBrowserUrl(input: string): string {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  if (/^(https?:|about:|data:|file:)/i.test(trimmed)) return rewriteSearchEngineUrl(trimmed) ?? trimmed;
  // Treat a hostname (including local development servers) as navigation;
  // everything else is a search rather than a malformed URL.
  if (!/\s/.test(trimmed) && /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]|$)/i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (!/\s/.test(trimmed) && /^[^/:?#]+\.[^/:?#]+(?::\d+)?(?:[/?#]|$)/.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return `https://search.brave.com/search?q=${encodeURIComponent(trimmed)}`;
}

export function computeAgentBrowserActive(args: {
  connected: boolean;
  hasPage: boolean;
  lastActivityAtMs: number | null;
  nowMs?: number;
}): boolean {
  if (!args.connected || !args.hasPage || args.lastActivityAtMs == null) return false;
  const now = args.nowMs ?? Date.now();
  return now - args.lastActivityAtMs <= ACTIVITY_WINDOW_MS;
}

export function getAgentBrowserActivityMs(): number {
  return lastActivityAtMs ?? 0;
}

export function markAgentBrowserActivity(source: 'agent' | 'user', action: string): void {
  lastActivityAtMs = Date.now();
  lastSource = source;
  lastAction = action;
  persistActivity();
  try {
    sseBroker.broadcastUserEvent('agent_browser_active', {
      source,
      action,
      lastActivityAt: new Date(lastActivityAtMs).toISOString(),
    });
  } catch {
    // SSE is best-effort; Home also polls status.
  }
}

function cdpBaseUrl(): string {
  try {
    return (getPreferences().connectedBrowserCdpUrl || DEFAULT_CDP_URL).replace(/\/+$/, '');
  } catch {
    return DEFAULT_CDP_URL;
  }
}

// ---------------------------------------------------------------------------
// Mark Gecko routing (default when useMarkBrowser() is true).
// Explicit alternate engines — named on a route option/input at runtime, or
// encoded by useMarkBrowser() returning false — keep the legacy CDP path.
// ---------------------------------------------------------------------------

export interface AgentBrowserRouteOptions {
  tabId?: string;
  engine?: string;
}

/**
 * Sync-only options. Launching the Gecko context for a cookie sync is
 * reserved for the explicit user-facing sync route: callers must opt in
 * with launchIfNeeded (or explicitUserSync). The default is false, so
 * generic/agent sync_from_zen actions inject into an already-running Mark
 * Browser only and never launch it silently.
 */
export interface SyncAgentBrowserFromZenOptions extends AgentBrowserRouteOptions {
  launchIfNeeded?: boolean;
  explicitUserSync?: boolean;
}

const MARK_ENGINE_NAMES = new Set(['mark', 'mark-gecko', 'gecko', 'mark-browser', 'mark-firefox', 'firefox']);

export function shouldUseMarkBrowser(opts?: AgentBrowserRouteOptions | null): boolean {
  const engine = typeof opts?.engine === 'string' ? opts.engine.trim().toLowerCase() : '';
  if (engine) return MARK_ENGINE_NAMES.has(engine);
  return useMarkBrowser();
}

/** Launch Mark's own headless browser on server boot (unless disabled). */
export async function ensureAgentBrowserOnBoot(opts: AgentBrowserRouteOptions = {}): Promise<void> {
  if (process.env.MARK_AGENT_BROWSER_AUTOSTART === '0') return;
  try {
    if (shouldUseMarkBrowser(opts)) {
      const st = await markBrowserStatus();
      if (!st.connected) await getMarkPage(typeof opts.tabId === 'string' ? opts.tabId : undefined);
      return;
    }
    const st = await getBrowserStatus();
    if (!st.connected) await launchConnectedBrowser({});
  } catch {
    // best-effort: user can relaunch from the Browser pane
  }
}

export async function getAgentBrowserStatus(opts: AgentBrowserRouteOptions = {}): Promise<AgentBrowserStatus> {
  if (shouldUseMarkBrowser(opts)) {
    const st = await markBrowserStatus();
    const active = computeAgentBrowserActive({
      connected: st.connected,
      hasPage: st.tabs.length > 0,
      lastActivityAtMs,
    });
    return {
      ...st,
      active,
      lastActivityAt: lastActivityAtMs ? new Date(lastActivityAtMs).toISOString() : null,
      lastSource,
      lastAction,
      // Real receipt of the last explicit Zen sync into Gecko. Reading it
      // never launches Mark Browser and never pulls from Zen.
      zenSyncedCookies: getLastZenSyncedCookieCount(),
    };
  }
  const st = await getBrowserStatus();
  const active = computeAgentBrowserActive({
    connected: st.connected,
    hasPage: st.tabs.length > 0,
    lastActivityAtMs,
  });
  return {
    ...st,
    active,
    lastActivityAt: lastActivityAtMs ? new Date(lastActivityAtMs).toISOString() : null,
    lastSource,
    lastAction,
    zenSyncedCookies: getSyncedCookiesForPlaywright().length,
  };
}

/**
 * Zen session sync. Pulls the signed-in cookies from the Zen Bridge
 * extension and injects them into Mark Browser (Gecko). Launching Gecko
 * for the sync happens ONLY when the caller explicitly opts in
 * (launchIfNeeded / explicitUserSync — today solely the user-facing
 * POST /api/zen-bridge/sync-session route); generic/agent callers default
 * to launchIfNeeded: false and inject into an already-running context
 * only. Passive status reads and boot never call this. For the legacy
 * Chromium engine the cookies are handed to the existing CDP injection
 * path instead (no Mark launch). Cookie values are never logged or returned.
 */
export interface SyncAgentBrowserFromZenResult {
  ok: boolean;
  action: 'sync_from_zen';
  zenSyncedCookies: number;
  cookiesSynced: number;
  launchedMarkBrowser: boolean;
  originsCount?: number;
  tabs?: BrowserTabInfo[];
  summary?: string;
  error?: string;
}

export async function syncAgentBrowserFromZen(
  opts: SyncAgentBrowserFromZenOptions = {},
): Promise<SyncAgentBrowserFromZenResult> {
  const mark = shouldUseMarkBrowser(opts);
  if (!getZenBridgeStatus().connected) {
    return {
      ok: false,
      action: 'sync_from_zen',
      zenSyncedCookies: mark ? getLastZenSyncedCookieCount() : getSyncedCookiesForPlaywright().length,
      cookiesSynced: 0,
      launchedMarkBrowser: false,
      error:
        'Zen Bridge is not connected — enable the Zen extension via Settings → Browser & Zen (“Sync / Load Zen Extension”), then sync again. No cookies were synced and Mark Browser was not launched.',
    };
  }

  const zenRes = await sendZenCommand({ action: 'sync_from_zen' }, 12000);
  if (zenRes.ok !== true) {
    return {
      ok: false,
      action: 'sync_from_zen',
      zenSyncedCookies: mark ? getLastZenSyncedCookieCount() : getSyncedCookiesForPlaywright().length,
      cookiesSynced: 0,
      launchedMarkBrowser: false,
      error: String(zenRes.error || 'Zen Companion Bridge unreachable'),
    };
  }

  const cookies = getSyncedCookiesForPlaywright();
  const tabs = Array.isArray(zenRes.tabs) ? (zenRes.tabs as BrowserTabInfo[]) : undefined;
  const originsCount = typeof zenRes.originsCount === 'number' ? zenRes.originsCount : undefined;

  if (!mark) {
    // Legacy Chromium: injectZenCookies() pushes these over CDP on the next
    // page enable; the count is what Zen handed us.
    return {
      ok: true,
      action: 'sync_from_zen',
      zenSyncedCookies: cookies.length,
      cookiesSynced: cookies.length,
      launchedMarkBrowser: false,
      originsCount,
      tabs,
      summary: `Synced ${cookies.length} cookies from Zen Browser`,
    };
  }

  const launchIfNeeded = opts.launchIfNeeded === true || opts.explicitUserSync === true;
  try {
    const result = await syncCookiesToMarkBrowser(cookies, { launchIfNeeded });
    if (!launchIfNeeded && result.synced === 0 && cookies.length > 0 && result.skipped < cookies.length) {
      // Generic/agent syncs never launch Gecko silently: valid Zen cookies
      // were pulled, but with no live Mark context there was nowhere to
      // inject them. Say so instead of claiming a sync that did not happen.
      return {
        ok: false,
        action: 'sync_from_zen',
        zenSyncedCookies: getLastZenSyncedCookieCount(),
        cookiesSynced: 0,
        launchedMarkBrowser: false,
        originsCount,
        tabs,
        error:
          'Mark Browser is not running — Zen cookies were pulled but not injected. Launch Mark Browser, or use “Sync signed-in session cookies” in Settings → Browser & Zen to sync with launch.',
      };
    }
    return {
      ok: true,
      action: 'sync_from_zen',
      zenSyncedCookies: result.synced,
      cookiesSynced: result.synced,
      launchedMarkBrowser: result.launched,
      originsCount,
      tabs,
      summary: `Synced ${result.synced} signed-in cookies from Zen Browser into Mark Browser`,
    };
  } catch {
    // Deliberately generic: Playwright errors must never echo cookie values.
    return {
      ok: false,
      action: 'sync_from_zen',
      zenSyncedCookies: getLastZenSyncedCookieCount(),
      cookiesSynced: 0,
      launchedMarkBrowser: false,
      originsCount,
      tabs,
      error: 'Failed to sync Zen cookies into Mark Browser (Gecko); sync again or launch Mark Browser first.',
    };
  }
}
// ---------------------------------------------------------------------------
// Persistent CDP websocket client (single page session, id-multiplexed).
// ---------------------------------------------------------------------------

interface CdpPending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface CdpSession {
  url: string;
  socket: WebSocket;
  ready: Promise<void>;
  pending: Map<number, CdpPending>;
  stop: (error: Error) => void;
}

/** One in-flight connection per target; commands belong to their own socket. */
export class CdpConnection {
  private session: CdpSession | null = null;
  private nextId = 1;

  private resolveUrl: () => Promise<string>;
  private onDisconnect: () => void;

  constructor(resolveUrl: () => Promise<string>, onDisconnect: () => void = () => {}) {
    this.resolveUrl = resolveUrl;
    this.onDisconnect = onDisconnect;
  }

  get url(): string {
    return this.session?.socket.readyState === WebSocket.OPEN ? this.session.url : '';
  }

  private connect(url: string): CdpSession {
    const socket = new WebSocket(url);
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    let ended = false;
    const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const session: CdpSession = { url, socket, ready, pending: new Map(), stop: () => {} };
    const timer = setTimeout(() => session.stop(new Error('CDP websocket connect timed out')), 6000);
    session.stop = (error) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      rejectReady(error);
      for (const p of session.pending.values()) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      session.pending.clear();
      if (this.session === session) {
        this.session = null;
        this.onDisconnect();
      }
      try { socket.close(); } catch { /* already closed */ }
    };
    socket.addEventListener('open', () => {
      if (ended) return;
      clearTimeout(timer);
      resolveReady();
    }, { once: true });
    socket.addEventListener('message', (ev: MessageEvent) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id !== 'number') return;
        const p = session.pending.get(msg.id);
        if (!p) return;
        session.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(String(msg.error.message || 'CDP error')));
        else p.resolve(msg.result ?? {});
      } catch { /* Ignore events and malformed frames. */ }
    });
    socket.addEventListener('close', () => session.stop(new Error('CDP websocket closed')));
    socket.addEventListener('error', () => session.stop(new Error('CDP websocket error')));
    return session;
  }

  async ensure(): Promise<CdpSession> {
    const url = await this.resolveUrl();
    let session = this.session;
    if (!session || session.url !== url || session.socket.readyState > WebSocket.OPEN) {
      session?.stop(new Error('CDP page target changed'));
      session = this.connect(url);
      this.session = session;
    }
    await session.ready;
    return session;
  }

  async send<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    const session = await this.ensure();
    const id = this.nextId++;
    const current = session;
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        current.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
        // A timed-out command may mean a wedged (half-open) socket: tear the
        // session down so the next send reconnects instead of reusing a dead
        // socket and timing out forever. stop() also rejects other pendings.
        current.stop(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      current.pending.set(id, { resolve, reject, timer });
      try {
        current.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        current.pending.delete(id);
        reject(error);
        // A synchronous send failure means the socket is broken: tear the
        // session down so the next send reconnects instead of reusing it.
        current.stop(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
}

let pageEnabledForUrl = '';
let cookiesForUrl = '';
let lastCookieSyncAt = 0;
let lastCookieCount = -1;
let lastZenSyncAttemptAt = 0;
let cursorPos = { x: 640, y: 400 };
/** Last physical mouse-press time (ms) — previews pulse the cursor on change. */
let cursorPressedAtMs: number | null = null;
function noteCursorPressed(): void { cursorPressedAtMs = Date.now(); }

/** Sync the preview cursor from the Playwright-stack driver (same Chromium). */
export function noteExternalCursor(x: number, y: number, pressed = false): void {
  cursorPos = { x: Math.round(x), y: Math.round(y) };
  if (pressed) noteCursorPressed();
}

async function resolvePageWsUrl(): Promise<string> {
  const base = cdpBaseUrl();
  const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`CDP responded HTTP ${res.status}`);
  const list = (await res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
  const pages = list.filter((t) => t.webSocketDebuggerUrl && (!t.type || t.type === 'page'));
  const page = pages.find((t) => /^https?:/i.test(t.url || '')) || pages[0];
  if (!page?.webSocketDebuggerUrl) throw new Error('No page target on the agent browser');
  return page.webSocketDebuggerUrl;
}

const cdpConnection = new CdpConnection(resolvePageWsUrl, () => {
  pageEnabledForUrl = '';
  cookiesForUrl = '';
});

async function cdp<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
  return cdpConnection.send<T>(method, params, timeoutMs);
}

async function injectZenCookies(): Promise<void> {
  let cookies = getSyncedCookiesForPlaywright();
  const now = Date.now();
  // Auto-sync Zen logins (no manual button): if the bridge is connected and
  // we have no cookies yet, pull them from Zen, throttled to 2 minutes.
  if (!cookies.length && getZenBridgeStatus().connected && now - lastZenSyncAttemptAt > 120000) {
    lastZenSyncAttemptAt = now;
    try { await sendZenCommand({ action: 'sync_from_zen' }, 8000); } catch { /* bridge best-effort */ }
    cookies = getSyncedCookiesForPlaywright();
  }
  if (cookiesForUrl === cdpConnection.url && cookies.length === lastCookieCount && now - lastCookieSyncAt < 60000) return;
  cookiesForUrl = cdpConnection.url;
  lastCookieCount = cookies.length;
  lastCookieSyncAt = now;
  if (!cookies.length) return;
  await cdp('Network.enable', {}, 8000).catch(() => {});
  for (const c of cookies.slice(0, 500)) {
    await cdp('Network.setCookie', {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    }, 8000).catch(() => {});
  }
}

async function ensurePageEnabled(): Promise<void> {
  await cdpConnection.ensure();
  if (!(pageEnabledForUrl === cdpConnection.url && cdpConnection.url)) {
    await cdp('Page.enable', {}, 8000);
    await cdp('Runtime.enable', {}, 8000);
    pageEnabledForUrl = cdpConnection.url;
  }
  // Sync Zen logged-in cookies into Mark's own browser (auto, throttled).
  await injectZenCookies();
}

async function evaluate<T = any>(expression: string): Promise<T> {
  const res = await cdp('Runtime.evaluate', { expression, returnByValue: true }, 10000);
  if (res?.exceptionDetails) {
    throw new Error(String(res.exceptionDetails.text || 'Page evaluation failed'));
  }
  return res?.result?.value as T;
}

export const LEGACY_CHALLENGE_MESSAGE =
  'Page presents a CAPTCHA or anti-bot verification gate — stopping cleanly for user intervention.';
export const LEGACY_CHALLENGE_UNKNOWN_MESSAGE =
  'Could not inspect the browser page for verification. Automation is paused; check the page and explicitly resume.';

/**
 * Legacy Chromium-CDP equivalent of guardMarkPage: agent-source input is
 * stopped cleanly on a verification gate (never auto-solved); user input is
 * never gated so the user can complete verification manually. Inspection
 * failure fails closed. Exported with an injectable evaluator for tests.
 */
export async function legacyChallengeGate(
  source: 'agent' | 'user',
  runEvaluate: (expression: string) => Promise<any> = (expression) => evaluate(expression),
): Promise<string | null> {
  if (source !== 'agent') return null;
  let meta: any;
  try {
    meta = await runEvaluate(
      "({title: document.title || '', text: (document.body?.innerText || '').slice(0, 2500), html: (document.body?.innerHTML || '').slice(0, 20000)})",
    );
  } catch {
    return LEGACY_CHALLENGE_UNKNOWN_MESSAGE;
  }
  if (!meta || typeof meta !== 'object') return LEGACY_CHALLENGE_UNKNOWN_MESSAGE;
  const title = typeof meta.title === 'string' ? meta.title : '';
  const text = typeof meta.text === 'string' ? meta.text : '';
  const html = typeof meta.html === 'string' ? meta.html : '';
  return detectCaptchaText(`${title}\n${text}`, html) ? LEGACY_CHALLENGE_MESSAGE : null;
}

async function waitForLoad(timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await evaluate<string>('document.readyState');
      if (state === 'complete' || state === 'interactive') return;
    } catch {
      // page may be navigating; keep waiting
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

// ---------------------------------------------------------------------------
// Preview / navigation / input
// ---------------------------------------------------------------------------

export function computeMousePath(from: { x: number; y: number }, to: { x: number; y: number }): Array<{ x: number; y: number }> {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const steps = Math.max(8, Math.min(24, Math.round(dist / 28)));
  const perpX = -dy / dist;
  const perpY = dx / dist;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const jitter = Math.sin(i * 1.7) * Math.min(3, dist / 60);
    pts.push({ x: Math.max(0, Math.round(from.x + dx * e + perpX * jitter)), y: Math.max(0, Math.round(from.y + dy * e + perpY * jitter)) });
  }
  pts[pts.length - 1] = { x: to.x, y: to.y };
  return pts;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ---------------------------------------------------------------------------
// Mark Gecko page helpers — Playwright methods directly, no OS input drivers.
// ---------------------------------------------------------------------------

async function markViewport(page: any): Promise<{ width: number; height: number }> {
  try {
    const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
    if (vp?.w && vp?.h) return { width: Number(vp.w), height: Number(vp.h) };
  } catch { /* fall through to viewportSize */ }
  try {
    const vp = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
    if (vp?.width && vp?.height) return { width: Number(vp.width), height: Number(vp.height) };
  } catch { /* fall through to default */ }
  return { width: 1280, height: 800 };
}

async function markPageMeta(page: any): Promise<{ url: string; title: string }> {
  let url = '';
  let title = '';
  try { url = typeof page?.url === 'function' ? String(page.url() || '') : ''; } catch { /* ignore */ }
  try { title = typeof page?.title === 'function' ? String((await page.title()) || '') : ''; } catch { /* ignore */ }
  return { url, title };
}

async function markHumanMoveTo(page: any, x: number, y: number): Promise<void> {
  const path = computeMousePath(cursorPos, { x, y });
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    cursorPos = p;
    await page.mouse.move(p.x, p.y);
    await sleepMs(14 + (i % 3) * 6);
  }
  cursorPos = { x, y };
}

async function markPressAt(page: any, x: number, y: number, count = 1): Promise<void> {
  await page.mouse.move(x, y);
  cursorPos = { x, y };
  await page.mouse.down();
  noteCursorPressed();
  await sleepMs(90);
  await page.mouse.up();
  if (count === 2) {
    await sleepMs(120);
    await page.mouse.down();
    noteCursorPressed();
    await sleepMs(90);
    await page.mouse.up();
  }
}

async function markTypeHuman(page: any, text: string): Promise<void> {
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') await page.keyboard.press('Enter');
    else await page.keyboard.type(ch);
    await sleepMs(28 + ((i * 37) % 43));
  }
}

async function markKeyPress(page: any, key: string, modifiers = 0): Promise<void> {
  const parts: string[] = [];
  if (modifiers & 1) parts.push('Alt');
  if (modifiers & 2) parts.push('Control');
  if (modifiers & 4) parts.push('Meta');
  if (modifiers & 8) parts.push('Shift');
  const k = key === ' ' ? 'Space' : key;
  await page.keyboard.press([...parts, k].join('+'));
}

async function markScreenshotBase64(page: any): Promise<string | null> {
  let shot: any;
  try {
    shot = await page.screenshot({ type: 'jpeg', quality: 65 });
  } catch {
    shot = await page.screenshot({ type: 'png' });
  }
  if (typeof shot === 'string') return shot;
  if (!shot) return null;
  return Buffer.from(shot).toString('base64');
}

/** Move the browser cursor along a human-like eased path (real CDP mouse events). */
async function humanMoveTo(x: number, y: number): Promise<void> {
  const path = computeMousePath(cursorPos, { x, y });
  for (let i = 0; i < path.length; i++) {
    const p = path[i];
    cursorPos = p;
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' }, 8000);
    await sleepMs(14 + (i % 3) * 6);
  }
  // Mirror the move on CUA's synthetic agent cursor (visible on the desktop).
  void cuaMoveSyntheticCursor(cdpBaseUrl(), x, y).catch(() => {});
}

/** Physical press at a viewport point: CUA X11 delivery when available, else CDP Input. */
async function cdpPressAt(x: number, y: number, clickCount: number): Promise<void> {
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount }, 8000);
  noteCursorPressed();
  await sleepMs(90);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount }, 8000);
}

async function pressAt(x: number, y: number, count = 1): Promise<void> {
  if (await cuaDaemonReady()) {
    const ok = await cuaClickViewport(cdpBaseUrl(), x, y, count);
    if (ok) {
      noteCursorPressed();
      return;
    }
  }
  await cdpPressAt(x, y, 1);
  if (count === 2) await cdpPressAt(x, y, 2);
}

const CHAR_CODES: Record<string, { code: string; shift?: boolean }> = {
  '.': { code: 'Period' }, ',': { code: 'Comma' }, '/': { code: 'Slash' }, '\\': { code: 'Backslash' },
  ';': { code: 'Semicolon' }, ':': { code: 'Semicolon', shift: true }, "'": { code: 'Quote' }, '"': { code: 'Quote', shift: true },
  '-': { code: 'Minus' }, '_': { code: 'Minus', shift: true }, '=': { code: 'Equal' }, '+': { code: 'Equal', shift: true },
  '[': { code: 'BracketLeft' }, '{': { code: 'BracketLeft', shift: true }, ']': { code: 'BracketRight' }, '}': { code: 'BracketRight', shift: true },
  '`': { code: 'Backquote' }, '~': { code: 'Backquote', shift: true }, '<': { code: 'Comma', shift: true }, '>': { code: 'Period', shift: true },
  '?': { code: 'Slash', shift: true }, '!': { code: 'Digit1', shift: true }, '@': { code: 'Digit2', shift: true },
  '#': { code: 'Digit3', shift: true }, '$': { code: 'Digit4', shift: true }, '%': { code: 'Digit5', shift: true },
  '^': { code: 'Digit6', shift: true }, '&': { code: 'Digit7', shift: true }, '*': { code: 'Digit8', shift: true },
  '(': { code: 'Digit9', shift: true }, ')': { code: 'Digit0', shift: true }, '|': { code: 'Backslash', shift: true },
};

function keyEventBase(ch: string): Record<string, unknown> {
  const mapped = CHAR_CODES[ch];
  const code = mapped?.code ?? (/^[a-zA-Z]$/.test(ch) ? `Key${ch.toUpperCase()}` : /^[0-9]$/.test(ch) ? `Digit${ch}` : ch === ' ' ? 'Space' : ch);
  const shift = Boolean(mapped?.shift) || /^[A-Z]$/.test(ch);
  return {
    key: ch,
    text: ch,
    code,
    windowsVirtualKeyCode: ch.toUpperCase().charCodeAt(0) || 0,
    ...(shift ? { modifiers: 8 } : {}),
  };
}

/** Type like a human: CUA XSendEvent trains when available, else CDP key events. */
async function typeHuman(text: string): Promise<void> {
  if (await cuaDaemonReady()) {
    const chunks: string[] = [];
    let cur = '';
    for (const word of text.split(/(?<=[\s])/)) {
      if (cur && cur.length + word.length > 14) { chunks.push(cur); cur = word; } else { cur += word; }
    }
    if (cur) chunks.push(cur);
    let typed = 0;
    let cuaFailed = false;
    for (const chunk of chunks) {
      const ok = await cuaTypeText(cdpBaseUrl(), chunk);
      if (!ok) { cuaFailed = true; break; }
      typed += chunk.length;
      await sleepMs(130 + ((typed * 37) % 120));
    }
    if (!cuaFailed) return;
    text = text.slice(typed);
    if (!text) return;
  }
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') {
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 8000);
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, 8000);
    } else {
      const base = keyEventBase(ch);
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, 8000);
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, 8000);
    }
    await sleepMs(28 + ((i * 37) % 43));
  }
}

/**
 * Emergency Stop for agent-source browser input on BOTH engines. The legacy
 * CDP path previously checked only the challenge gate, so an engaged stop
 * did not halt agentCursorClick/Type, dispatchAgentBrowserInput, or
 * agentBrowserGoto agent navigations here (runBrowserAction in
 * computerUse.ts already checked at its entry). User-source input is never
 * stop-blocked (the user may need to verify manually or reset the stop).
 * An unreadable stop flag fails closed.
 */
function agentEmergencyStopError(source: 'agent' | 'user'): string | null {
  if (source !== 'agent') return null;
  try {
    return isComputerUseAborted() ? 'Computer Use is paused by Emergency Stop' : null;
  } catch {
    return 'Computer Use is paused by Emergency Stop';
  }
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));
}

/** Agent cursor click at viewport fractions (0..1) — real mouse path + press. */
export async function agentCursorClick(fx: number, fy: number, source: 'agent' | 'user' = 'agent', opts: AgentBrowserRouteOptions = {}): Promise<{ ok: boolean; url?: string; title?: string; summary?: string; error?: string }> {
  const stopped = agentEmergencyStopError(source);
  if (stopped) return { ok: false, error: stopped };
  if (shouldUseMarkBrowser(opts)) {
    try {
      const page = await getMarkPage(typeof opts.tabId === 'string' ? opts.tabId : undefined);
      if (source === 'agent') {
        const g = await guardMarkPage(page);
        if (!g.allowed) {
          markAgentBrowserActivity(source, 'verification_required');
          return { ok: false, error: g.message };
        }
      }
      const vp = await markViewport(page);
      const x = Math.round(clamp01(fx) * vp.width);
      const y = Math.round(clamp01(fy) * vp.height);
      await markHumanMoveTo(page, x, y);
      await sleepMs(130);
      await markPressAt(page, x, y, 1);
      const meta = await markPageMeta(page);
      markAgentBrowserActivity(source, 'cursor_click');
      return { ok: true, url: meta.url || undefined, title: meta.title || undefined, summary: 'Cursor-clicked at ' + x + ',' + y };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const status = await getBrowserStatus();
  if (!status.connected) return { ok: false, error: 'Agent browser is not running' };
  try {
    await ensurePageEnabled();
    const gateError = await legacyChallengeGate(source);
    if (gateError) {
      markAgentBrowserActivity(source, 'verification_required');
      return { ok: false, error: gateError };
    }
    const vp = await evaluate<{ w?: number; h?: number }>('({w: window.innerWidth, h: window.innerHeight})').catch(() => null);
    const w = Number(vp?.w) || 1280;
    const h = Number(vp?.h) || 800;
    const x = Math.round(clamp01(fx) * w);
    const y = Math.round(clamp01(fy) * h);
    await humanMoveTo(x, y);
    await sleepMs(130);
    await pressAt(x, y, 1);
    const meta = await evaluate<{ url?: string; title?: string }>('({url: location.href, title: document.title})').catch(() => null);
    markAgentBrowserActivity(source, 'cursor_click');
    return { ok: true, url: meta?.url, title: meta?.title, summary: 'Cursor-clicked at ' + x + ',' + y };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Agent human typing (real key events) into the focused element. */
export async function agentCursorType(text: string, source: 'agent' | 'user' = 'agent', opts: AgentBrowserRouteOptions = {}): Promise<{ ok: boolean; url?: string; title?: string; summary?: string; error?: string }> {
  const stopped = agentEmergencyStopError(source);
  if (stopped) return { ok: false, error: stopped };
  if (shouldUseMarkBrowser(opts)) {
    if (!text) return { ok: false, error: 'text is required' };
    try {
      const page = await getMarkPage(typeof opts.tabId === 'string' ? opts.tabId : undefined);
      if (source === 'agent') {
        const g = await guardMarkPage(page);
        if (!g.allowed) {
          markAgentBrowserActivity(source, 'verification_required');
          return { ok: false, error: g.message };
        }
      }
      await markTypeHuman(page, text);
      const meta = await markPageMeta(page);
      markAgentBrowserActivity(source, 'cursor_type');
      return { ok: true, url: meta.url || undefined, title: meta.title || undefined, summary: 'Typed ' + text.length + ' characters' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const status = await getBrowserStatus();
  if (!status.connected) return { ok: false, error: 'Agent browser is not running' };
  if (!text) return { ok: false, error: 'text is required' };
  try {
    await ensurePageEnabled();
    const gateError = await legacyChallengeGate(source);
    if (gateError) {
      markAgentBrowserActivity(source, 'verification_required');
      return { ok: false, error: gateError };
    }
    await typeHuman(text);
    const meta = await evaluate<{ url?: string; title?: string }>('({url: location.href, title: document.title})').catch(() => null);
    markAgentBrowserActivity(source, 'cursor_type');
    return { ok: true, url: meta?.url, title: meta?.title, summary: 'Typed ' + text.length + ' characters' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
export async function captureAgentBrowserPreview(
  launchIfNeeded = false,
  opts: AgentBrowserRouteOptions = {},
): Promise<AgentBrowserPreview> {
  if (shouldUseMarkBrowser(opts)) {
    const tabIdOpt = typeof opts.tabId === 'string' ? opts.tabId : undefined;
    const base = await markBrowserStatus();
    // Passive preview must never launch the session: only a caller that
    // explicitly asked to launch (launchIfNeeded) may call getMarkPage()
    // on a disconnected session.
    if (!base.connected && !launchIfNeeded) {
      return {
        connected: false,
        active: false,
        cdpUrl: base.cdpUrl,
        screenshotBase64: null,
        error: base.error || 'Agent browser is not running',
        verificationRequired: false,
        tabId: tabIdOpt || base.tabs[0]?.id,
      };
    }
    try {
      const page = await getMarkPage(tabIdOpt);
      if (!base.connected && launchIfNeeded) markAgentBrowserActivity('user', 'launch');
      const meta = await markPageMeta(page);
      const vp = await markViewport(page);
      const screenshotBase64 = await markScreenshotBase64(page).catch(() => null);
      const verificationRequired = markPagePaused(page);
      const tabId = markTabId(page);
      const active = computeAgentBrowserActive({ connected: true, hasPage: true, lastActivityAtMs });
      return {
        connected: true,
        active,
        cdpUrl: base.cdpUrl,
        url: meta.url || base.tabs[0]?.url,
        title: meta.title || base.tabs[0]?.title,
        viewport: vp,
        cursor: { ...cursorPos, width: vp.width, height: vp.height },
        cursorPressedAt: cursorPressedAtMs,
        screenshotBase64,
        capturedAt: new Date().toISOString(),
        lastActivityAt: lastActivityAtMs ? new Date(lastActivityAtMs).toISOString() : null,
        lastSource,
        lastAction,
        verificationRequired,
        tabs: base.tabs.some(t => t.active && t.id === tabId) ? base.tabs : (await markBrowserStatus()).tabs,
        tabId,
      };
    } catch (err) {
      return {
        connected: base.connected,
        active: false,
        cdpUrl: base.cdpUrl,
        screenshotBase64: null,
        error: err instanceof Error ? err.message : String(err),
        verificationRequired: false,
        tabId: tabIdOpt || base.tabs[0]?.id,
      };
    }
  }
  const status = await getBrowserStatus();
  if (!status.connected) {
    if (launchIfNeeded) {
      const launched = await launchConnectedBrowser({});
      if (!launched.connected) {
        return {
          connected: false,
          active: false,
          cdpUrl: status.cdpUrl,
          screenshotBase64: null,
          error: launched.error || 'Agent browser is not running',
          verificationRequired: false,
          tabId: status.tabs[0]?.id,
        };
      }
      markAgentBrowserActivity('user', 'launch');
    } else {
      return {
        connected: false,
        active: false,
        cdpUrl: status.cdpUrl,
        screenshotBase64: null,
        error: status.error || 'Agent browser is not running',
        verificationRequired: false,
        tabId: status.tabs[0]?.id,
      };
    }
  }
  try {
    await ensurePageEnabled();
    const [meta, shot] = await Promise.all([
      evaluate<{ url?: string; title?: string; w?: number; h?: number; text?: string; html?: string }>(
        '({url: location.href, title: document.title, w: window.innerWidth, h: window.innerHeight, text: (document.body?.innerText || "").slice(0, 2500), html: (document.body?.innerHTML || "").slice(0, 20000)})'
      ).catch(() => ({} as any)),
      cdp('Page.captureScreenshot', { format: 'jpeg', quality: 65, captureBeyondViewport: false }, 20000),
    ]);
    const active = computeAgentBrowserActive({
      connected: true,
      hasPage: true,
      lastActivityAtMs,
    });
    return {
      connected: true,
      active,
      cdpUrl: cdpBaseUrl(),
      url: typeof meta?.url === 'string' ? meta.url : status.tabs[0]?.url,
      title: typeof meta?.title === 'string' ? meta.title : status.tabs[0]?.title,
      viewport: meta?.w && meta?.h ? { width: Number(meta.w), height: Number(meta.h) } : undefined,
      cursor: meta?.w && meta?.h ? { ...cursorPos, width: Number(meta.w), height: Number(meta.h) } : undefined,
      cursorPressedAt: cursorPressedAtMs,
      screenshotBase64: typeof shot?.data === 'string' ? shot.data : null,
      capturedAt: new Date().toISOString(),
      lastActivityAt: lastActivityAtMs ? new Date(lastActivityAtMs).toISOString() : null,
      lastSource,
      lastAction,
      // Read-only preview stays available on a challenge page (the user
      // needs it to verify manually); it only reports the gate.
      verificationRequired: detectCaptchaText(
        `${typeof meta?.title === 'string' ? meta.title : ''}\n${typeof meta?.text === 'string' ? meta.text : ''}`,
        typeof meta?.html === 'string' ? meta.html : '',
      ),
      tabId: status.tabs[0]?.id,
    };
  } catch (err) {
    return {
      connected: true,
      active: false,
      cdpUrl: cdpBaseUrl(),
      screenshotBase64: null,
      error: err instanceof Error ? err.message : String(err),
      verificationRequired: false,
      tabId: status.tabs[0]?.id,
    };
  }
}

export async function agentBrowserGoto(
  rawUrl: string,
  source: 'agent' | 'user' = 'user',
  opts: AgentBrowserRouteOptions = {},
): Promise<{ ok: boolean; url?: string; error?: string }> {
  const url = normalizeBrowserUrl(rawUrl);
  if (!url) return { ok: false, error: 'url is required' };
  const stopped = agentEmergencyStopError(source);
  if (stopped) return { ok: false, error: stopped };
  if (shouldUseMarkBrowser(opts)) {
    try {
      const page = await getMarkPage(typeof opts.tabId === 'string' ? opts.tabId : undefined);
      if (source === 'agent') {
        const before = await guardMarkPage(page);
        if (!before.allowed) return { ok: false, error: before.message };
      }
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      try { await page.waitForLoadState?.('load', { timeout: 6000 }); } catch { /* domcontentloaded is enough */ }
      const actualUrl = (typeof page.url === 'function' && page.url()) || url;
      if (source === 'user' && isLearnRecordingActive()) {
        try { recordUserBrowserActionFallback({ kind: 'navigate', url: actualUrl, tabId: markTabId(page) || undefined }); } catch { /* /learn capture is best-effort */ }
      }
      // Register/inspect any verification gate the navigation landed on.
      // A user navigation is never failed here (they may verify manually);
      // an agent navigation stops cleanly so the agent cannot bypass it.
      const g = await guardMarkPage(page);
      if (!g.allowed) {
        markAgentBrowserActivity(source, 'verification_required');
        if (source === 'agent') return { ok: false, url: actualUrl, error: g.message };
        return { ok: true, url: actualUrl };
      }
      markAgentBrowserActivity(source, 'navigate');
      return { ok: true, url: actualUrl };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const status = await getBrowserStatus();
  if (!status.connected) {
    const launched = await launchConnectedBrowser({ startUrl: url });
    if (!launched.connected) return { ok: false, error: launched.error || 'Could not launch agent browser' };
    markAgentBrowserActivity(source, 'launch');
    return { ok: true, url };
  }
  try {
    await ensurePageEnabled();
    // Page-scoped key events cannot reliably focus the browser omnibox and
    // can instead type the URL into the currently focused web form.
    const res = await cdp('Page.navigate', { url }, 15000);
    if (res?.errorText) return { ok: false, error: String(res.errorText) };
    await waitForLoad(6000);
    if (source === 'agent') {
      const gateError = await legacyChallengeGate(source);
      if (gateError) {
        markAgentBrowserActivity(source, 'verification_required');
        return { ok: false, url, error: gateError };
      }
    }
    markAgentBrowserActivity(source, 'navigate');
    return { ok: true, url };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Create/select/close a tab in the isolated Mark Browser (Gecko) only.
 * Alternate engines are refused rather than silently routed elsewhere.
 * Successful user tab operations are reported to the /learn recorder as
 * new_tab/tab_switch fallbacks (the recorder de-duplicates them against
 * its in-page/page-created captures).
 */
export async function markBrowserTab(
  actionOrInput:
    | 'create' | 'select' | 'close'
    | { action: 'create' | 'select' | 'close'; tabId?: string; source?: 'agent' | 'user'; engine?: string },
  tabIdArg?: string,
  sourceArg: 'agent' | 'user' = 'user',
  opts: AgentBrowserRouteOptions = {},
): Promise<{ ok: boolean; tabId?: string; error?: string }> {
  const objectInput = actionOrInput && typeof actionOrInput === 'object' ? actionOrInput : null;
  const action = objectInput ? objectInput.action : actionOrInput;
  const tabId = objectInput ? (objectInput.tabId ?? tabIdArg) : tabIdArg;
  const source = objectInput ? (objectInput.source ?? sourceArg) : sourceArg;
  const routeOpts: AgentBrowserRouteOptions = {
    ...opts,
    ...(objectInput?.tabId ? { tabId: objectInput.tabId } : {}),
    ...(objectInput?.engine ? { engine: objectInput.engine } : {}),
  };
  if (!shouldUseMarkBrowser(routeOpts)) {
    return { ok: false, error: 'markBrowserTab only routes to the isolated Mark Browser' };
  }
  if (!['create', 'select', 'close'].includes(action as string)) return { ok: false, error: 'Invalid Mark Browser tab action' };
  if (action !== 'create' && !tabId?.trim()) return { ok: false, error: 'tabId is required' };
  try {
    if (action === 'create') {
      if (typeof getMarkContext !== 'function') return { ok: false, error: 'Mark Browser context is unavailable' };
      const ctx = await getMarkContext();
      if (typeof ctx?.newPage !== 'function') return { ok: false, error: 'Mark Browser context does not provide newPage()' };
      const page = await ctx.newPage();
      if (typeof selectMarkPage === 'function') selectMarkPage(page);
      const id = markTabId(page);
      if (source === 'user' && isLearnRecordingActive()) {
        try { recordUserBrowserActionFallback({ kind: 'new_tab', tabId: id || undefined }); } catch { /* best-effort */ }
      }
      markAgentBrowserActivity(source, 'new_tab');
      return { ok: true, tabId: id || undefined };
    }
    const page = await getMarkPage(tabId);
    if (action === 'close') {
      if (typeof page?.close === 'function') await page.close();
      markAgentBrowserActivity(source, 'close_tab');
      return { ok: true, tabId };
    }
    if (typeof selectMarkPage === 'function') selectMarkPage(page);
    const id = markTabId(page);
    if (source === 'user' && isLearnRecordingActive()) {
      try { recordUserBrowserActionFallback({ kind: 'tab_switch', tabId: id || tabId }); } catch { /* best-effort */ }
    }
    markAgentBrowserActivity(source, 'tab_switch');
    return { ok: true, tabId: id || tabId };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const KEY_CODES: Record<string, { key: string; code: string; vk: number }> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
  ' ': { key: ' ', code: 'Space', vk: 32 },
};

/**
 * Map a successful user dispatch on the isolated Mark Browser onto the
 * /learn recorder's coordinate fallback. Returns null for input kinds the
 * recorder captures semantically in-page (mouse_move, reload) and for
 * non-special keys (ordinary typing arrives as text/cursor_type fills).
 * The recorder itself no-ops while not recording, so this stays cheap.
 */
function isLearnRecordingActive(): boolean {
  try {
    return getLearnRecordingStatus().active;
  } catch {
    return false;
  }
}

/**
 * True when the currently focused Mark Browser field looks secret-bearing.
 * Used only while a /learn recording is active, so idle typing pays
 * nothing; the recorder's DOM capture remains the primary redaction path
 * and this only stops a coordinate fallback from ever storing a typed
 * secret if the in-page observer missed the input event.
 */
async function focusedFieldIsSensitive(page: any): Promise<{ sensitive: boolean; hint: string }> {
  // Fail closed: any evaluate failure or malformed result is treated as a
  // secret-bearing field so a typed secret can never reach the recorder.
  const failClosed = { sensitive: true, hint: 'secret' };
  try {
    if (typeof page?.evaluate !== 'function') return failClosed;
    const result: any = await page.evaluate(() => {
      const el: any = document.activeElement;
      if (!el) return { sensitive: false, hint: '' };
      const type = String(el.type ?? '').toLowerCase().slice(0, 2000);
      const autocomplete = String(el.getAttribute?.('autocomplete') ?? '').toLowerCase().slice(0, 2000);
      let labelText = '';
      try {
        if (el.labels && el.labels[0]) labelText = String(el.labels[0].innerText || el.labels[0].textContent || '');
        else if (el.id && document.querySelector) labelText = String((document.querySelector('label[for="' + String(el.id).replace(/"/g, '') + '"]') as any)?.textContent ?? '');
        else if (el.closest) labelText = String(el.closest('label')?.textContent ?? '');
      } catch { labelText = ''; }
      const hint = [el.name, el.id, el.getAttribute?.('aria-label'), el.getAttribute?.('placeholder'), el.getAttribute?.('data-testid'), el.getAttribute?.('data-test-id'), labelText]
        .filter((v: any) => typeof v === 'string')
        .join(' ')
        .toLowerCase()
        .slice(0, 2000);
      const sensitiveHint = /(password|passcode|pin|otp|2fa|mfa|verification|security[_ -]?code|auth[_ -]?code|ssn|cvv|cvc|card|bank|routing|account|expir|secret|token|api[_ -]?key|one[_ -]?time)/.test(hint);
      const sensitive = type === 'password' || /(password|otp|one-time|cc-|pin)/.test(autocomplete) || sensitiveHint;
      let hintName = 'secret';
      if (type === 'password' || hint.includes('password')) hintName = 'password';
      else if (hint.includes('one-time') || hint.includes('otp')) hintName = 'one-time code';
      else if (hint.includes('2fa') || hint.includes('mfa')) hintName = '2FA code';
      else if (hint.includes('pin')) hintName = 'PIN';
      else if (hint.includes('verification') || hint.includes('security') || hint.includes('auth code')) hintName = 'verification code';
      else if (hint.includes('cvv') || hint.includes('cvc')) hintName = 'cvv';
      else if (hint.includes('card') || autocomplete.includes('cc-')) hintName = 'card';
      else if (hint.includes('expir')) hintName = 'expiry';
      else if (hint.includes('bank') || hint.includes('routing') || hint.includes('account')) hintName = 'bank account';
      else if (hint.includes('api_key') || hint.includes('api-key') || hint.includes('apikey')) hintName = 'api_key';
      return { sensitive, hint: hintName };
    });
    if (!result || typeof result !== 'object' || typeof result.sensitive !== 'boolean') return failClosed;
    return { sensitive: result.sensitive === true, hint: typeof result.hint === 'string' ? result.hint.slice(0, 2000) : 'secret' };
  } catch {
    return failClosed;
  }
}

async function learnFallbackForMarkDispatch(
  input: AgentBrowserInput,
  page: any,
  tabId?: string,
): Promise<Parameters<typeof recordUserBrowserActionFallback>[0] | null> {
  const viewport = (): { width: number; height: number } | undefined => {
    try {
      const size = typeof page?.viewportSize === 'function' ? page.viewportSize() : null;
      if (size?.width && size?.height) return { width: Number(size.width), height: Number(size.height) };
    } catch { /* best-effort */ }
    return undefined;
  };
  switch (input.kind) {
    case 'click':
    case 'dblclick':
      return { kind: 'click', x: Number(input.x ?? 0), y: Number(input.y ?? 0), viewport: viewport(), tabId };
    case 'cursor_click': {
      const x = Number(input.x ?? 0);
      const y = Number(input.y ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      const size = viewport() ?? (await markViewport(page));
      const px = x <= 1 ? Math.round(clamp01(x) * size.width) : Math.round(x);
      const py = y <= 1 ? Math.round(clamp01(y) * size.height) : Math.round(y);
      return { kind: 'click', x: px, y: py, viewport: size, tabId };
    }
    case 'cursor_type':
    case 'text':
    case 'insert_text': {
      if (!input.text) return null;
      const sensitive = await focusedFieldIsSensitive(page);
      if (sensitive.sensitive) return { kind: 'fill', sensitive: true, secretHint: sensitive.hint, text: undefined, viewport: viewport(), tabId };
      return { kind: 'fill', text: String(input.text).slice(0, 2000), viewport: viewport(), tabId };
    }
    case 'wheel':
      return { kind: 'scroll', x: Number(input.x ?? 100), y: Number(input.y ?? 100), deltaY: Number(input.deltaY ?? 400), viewport: viewport(), tabId };
    case 'key': {
      const key = String(input.key ?? '');
      if (!['Enter', 'Tab', 'Escape'].includes(key)) return null;
      const modifiers = Number(input.modifiers ?? 0) || 0;
      const parts: string[] = [];
      if (modifiers & 1) parts.push('Alt');
      if (modifiers & 2) parts.push('Control');
      if (modifiers & 4) parts.push('Meta');
      if (modifiers & 8) parts.push('Shift');
      return { kind: 'press', key: [...parts, key].join('+'), viewport: viewport(), tabId };
    }
    case 'history': {
      let url = '';
      try { url = typeof page?.url === 'function' ? String(page.url() ?? '') : ''; } catch { url = ''; }
      return url ? { kind: 'navigate', url, tabId } : null;
    }
    default:
      return null;
  }
}

export async function dispatchAgentBrowserInput(
  input: AgentBrowserInput,
  source: 'agent' | 'user' = 'user',
  opts: AgentBrowserRouteOptions = {},
): Promise<{ ok: boolean; error?: string }> {
  const stopped = agentEmergencyStopError(source);
  if (stopped) return { ok: false, error: stopped };
  // Runtime tabId/engine on the input object (e.g. forwarded from a request
  // body) take precedence over the route options; no new required input.
  const routeOpts: AgentBrowserRouteOptions = {
    ...opts,
    ...(typeof (input as any)?.tabId === 'string' ? { tabId: (input as any).tabId } : {}),
    ...(typeof (input as any)?.engine === 'string' ? { engine: (input as any).engine } : {}),
  };
  if (shouldUseMarkBrowser(routeOpts)) {
    const tabId = typeof routeOpts.tabId === 'string' ? routeOpts.tabId : undefined;
    try {
      const page = await getMarkPage(tabId);
      // Agent input is blocked on a verification gate (no bypass); user
      // input is never guard-blocked so they can verify manually.
      if (source === 'agent') {
        const g = await guardMarkPage(page);
        if (!g.allowed) {
          markAgentBrowserActivity(source, 'verification_required');
          return { ok: false, error: g.message };
        }
      }
      const { kind } = input;
      if (kind === 'click' || kind === 'dblclick' || kind === 'mouse_move') {
        const x = Number(input.x ?? 0);
        const y = Number(input.y ?? 0);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x/y are required for mouse input' };
        cursorPos = { x, y };
        await page.mouse.move(x, y);
        if (kind !== 'mouse_move') {
          let count = 1;
          if (kind === 'click' && source === 'user' && input.clickCount !== undefined) {
            if (input.clickCount !== 1 && input.clickCount !== 2) return { ok: false, error: 'clickCount must be 1 or 2' };
            count = input.clickCount;
          } else if (kind === 'dblclick') {
            count = 2;
          }
          await markPressAt(page, x, y, count);
        }
      } else if (kind === 'cursor_click') {
        const x = Number(input.x ?? 0);
        const y = Number(input.y ?? 0);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x/y are required for cursor_click' };
        const vp = await markViewport(page);
        const px = x <= 1 ? Math.round(clamp01(x) * vp.width) : Math.round(x);
        const py = y <= 1 ? Math.round(clamp01(y) * vp.height) : Math.round(y);
        await markHumanMoveTo(page, px, py);
        await sleepMs(130);
        await markPressAt(page, px, py, 1);
      } else if (kind === 'cursor_type') {
        const text = String(input.text ?? '');
        if (!text) return { ok: false, error: 'text is required' };
        await markTypeHuman(page, text);
      } else if (kind === 'wheel') {
        const deltaY = Number(input.deltaY ?? 400);
        const x = Number(input.x ?? 100);
        const y = Number(input.y ?? 100);
        cursorPos = { x, y };
        await page.mouse.move(x, y);
        await page.mouse.wheel(0, deltaY);
      } else if (kind === 'text' || kind === 'insert_text') {
        const text = String(input.text ?? '');
        if (!text) return { ok: false, error: 'text is required' };
        if (kind === 'insert_text') await page.keyboard.insertText(text);
        else await markTypeHuman(page, text);
      } else if (kind === 'key') {
        const key = String(input.key ?? '');
        if (!key) return { ok: false, error: 'key is required' };
        await markKeyPress(page, key, Number(input.modifiers ?? 0) || 0);
      } else if (kind === 'history') {
        const delta = Number(input.delta ?? -1);
        if (!Number.isInteger(delta) || delta === 0) return { ok: false, error: 'delta must be a non-zero integer' };
        for (let i = 0; i < Math.abs(delta); i++) {
          const res = delta < 0 ? await page.goBack() : await page.goForward();
          if (res === null) return { ok: false, error: 'No history entry in that direction' };
        }
      } else if (kind === 'reload') {
        await page.reload();
      } else {
        return { ok: false, error: `Unknown input kind: ${String(kind)}` };
      }
      if (source === 'user' && isLearnRecordingActive()) {
        try {
          const learnAction = await learnFallbackForMarkDispatch(input, page, tabId);
          if (learnAction) recordUserBrowserActionFallback(learnAction);
        } catch { /* /learn capture is best-effort and no-ops when idle */ }
      }
      markAgentBrowserActivity(source, kind);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  const status = await getBrowserStatus();
  if (!status.connected) return { ok: false, error: 'Agent browser is not running' };
  try {
    await ensurePageEnabled();
    if (source === 'agent') {
      const gateError = await legacyChallengeGate(source);
      if (gateError) {
        markAgentBrowserActivity(source, 'verification_required');
        return { ok: false, error: gateError };
      }
    }
    const { kind } = input;
    if (kind === 'click' || kind === 'dblclick' || kind === 'mouse_move') {
      const x = Number(input.x ?? 0);
      const y = Number(input.y ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x/y are required for mouse input' };
      cursorPos = { x, y };
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, 8000);
      if (kind !== 'mouse_move') {
        if (kind === 'click' && source === 'user' && input.clickCount !== undefined) {
          if (input.clickCount !== 1 && input.clickCount !== 2) return { ok: false, error: 'clickCount must be 1 or 2' };
          // Each UI click is one press; the second press carries clickCount=2.
          await cdpPressAt(x, y, input.clickCount);
        } else {
          await pressAt(x, y, kind === 'dblclick' ? 2 : 1);
        }
      }
    } else if (kind === 'cursor_click') {
      const x = Number(input.x ?? 0);
      const y = Number(input.y ?? 0);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, error: 'x/y are required for cursor_click' };
      // Fractions (0..1 of the viewport) per the agent-tool contract; values
      // >1 are treated as CSS pixels for direct API callers.
      const vp = await evaluate<{ w?: number; h?: number }>('({w: window.innerWidth, h: window.innerHeight})').catch(() => null);
      const vw = Number(vp?.w) || 1280;
      const vh = Number(vp?.h) || 800;
      const px = x <= 1 ? Math.round(clamp01(x) * vw) : Math.round(x);
      const py = y <= 1 ? Math.round(clamp01(y) * vh) : Math.round(y);
      await humanMoveTo(px, py);
      await sleepMs(130);
      await pressAt(px, py, 1);
    } else if (kind === 'cursor_type') {
      const text = String(input.text ?? '');
      if (!text) return { ok: false, error: 'text is required' };
      await typeHuman(text);
    } else if (kind === 'wheel') {
      const deltaY = Number(input.deltaY ?? 400);
      const x = Number(input.x ?? 100);
      const y = Number(input.y ?? 100);
      const cuaScrolled = await cuaDaemonReady().then((ready) => (ready ? cuaScrollViewport(cdpBaseUrl(), x, y, deltaY) : false));
      if (!cuaScrolled) {
        await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }, 8000);
      }
    } else if (kind === 'text' || kind === 'insert_text') {
      const text = String(input.text ?? '');
      if (!text) return { ok: false, error: 'text is required' };
      if (kind === 'insert_text') await cdp('Input.insertText', { text }, 8000);
      else await typeHuman(text);
    } else if (kind === 'key') {
      const key = String(input.key ?? '');
      if (!key) return { ok: false, error: 'key is required' };
      const modifiers = Number(input.modifiers ?? 0) || 0;
      if (key.length === 1 && key !== ' ' && !modifiers) {
        const base = keyEventBase(key);
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, 8000);
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, 8000);
      } else if (key.length === 1 && modifiers) {
        const vk = key.toUpperCase().charCodeAt(0);
        const base = { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: vk, modifiers };
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, 8000);
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, 8000);
      } else {
        const mapped = KEY_CODES[key] || { key, code: key, vk: 0 };
        const base = { key: mapped.key, code: mapped.code, windowsVirtualKeyCode: mapped.vk, modifiers };
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: key === ' ' ? ' ' : undefined }, 8000);
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, 8000);
      }
    } else if (kind === 'history') {
      const delta = Number(input.delta ?? -1);
      if (!Number.isInteger(delta) || delta === 0) return { ok: false, error: 'delta must be a non-zero integer' };
      const history = await cdp<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory', {}, 8000);
      const entry = history.entries[history.currentIndex + delta];
      if (!entry) return { ok: false, error: 'No history entry in that direction' };
      await cdp('Page.navigateToHistoryEntry', { entryId: entry.id }, 8000);
    } else if (kind === 'reload') {
      await cdp('Page.reload', {}, 8000);
    } else {
      return { ok: false, error: `Unknown input kind: ${String(kind)}` };
    }
    markAgentBrowserActivity(source, kind);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
