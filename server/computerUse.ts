import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type {
  BrowserActionPayload,
  BrowserActionResult,
  BrowserStatus,
  BrowserTabInfo,
  ComputerUseActionPayload,
  ComputerUseActionResult,
  ComputerUseMode,
  ComputerUseStatus,
} from '../shared/types.ts';
import {
  getComputerUseEmergencyStopped,
  getPreferences,
  logComputerUseAction,
  setComputerUseEmergencyStopped,
  updatePreferences,
} from './db.ts';
import { scrubSensitiveText, scrubUnknown } from './dlp.ts';
import {
  MICROVM_CDP_PORT,
  captureMicroVmScreenshot,
  execInMicroVm,
  getMicroVmStatus,
  sendMicroVmInput,
} from './microvm.ts';
import { detokenizeVaultBundleForSystem } from './vault.ts';
import { extractDomainHost } from './vaultCrypto.ts';
import { getSyncedCookiesForPlaywright, getZenBridgeStatus, sendZenCommand } from './zenBridge.ts';
import { cuaClickViewport, cuaDaemonReady, cuaMoveRealPointer, cuaScrollViewport, cuaTypeText } from './cursorDriver.ts';
import { getMarkPage, markBrowserStatus } from './markBrowser.ts';
import { guardMarkPage } from './markHandoff.ts';
import { runMarkAction } from './markBrowserActions.ts';
import { noteExternalCursor, syncAgentBrowserFromZen } from './agentBrowser.ts';
import { requireBackendPythonBin, requireBackendScript } from './backendPath.ts';

// Bridge interpreter/script are resolved at call time via backendPath
// (backend/.venv/bin/python + backend/computer_use_bridge.py).
const MISE_PLAYWRIGHT_ENTRY =
  path.join(os.homedir(), '.local/share/mise/installs/playwright/latest/node_modules/playwright/index.mjs');
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const HOST_DISABLED_ERROR =
  'Host computer control is disabled — enable explicit permission in Settings > Computer Use';

// Emergency Stop state is durable (SQLite KV via db.ts), never in-memory:
// an engaged stop survives restarts and is cleared only by the explicit
// resetComputerUseAbort() call below — never automatically on load/startup.

export function abortComputerUse(): { aborted: boolean } {
  setComputerUseEmergencyStopped(true);
  try {
    logComputerUseAction({
      mode: getPreferences().computerUseMode || 'microvm',
      action: 'abort',
      allowed: true,
      ok: true,
      resultSummary: 'Emergency stop activated',
    });
  } catch {
    // Ignore DB log errors during abort
  }
  return { aborted: true };
}

export function resetComputerUseAbort(): { aborted: boolean } {
  // Deliberate reset only: callers must invoke this explicitly (the route
  // guard/confirmation lives with the HTTP layer); nothing resets on load.
  setComputerUseEmergencyStopped(false);
  try {
    logComputerUseAction({
      mode: getPreferences().computerUseMode || 'microvm',
      action: 'reset_abort',
      allowed: true,
      ok: true,
      resultSummary: 'Emergency stop reset by explicit request',
    });
  } catch {
    // Ignore DB log errors during reset (the durable flag is already set).
  }
  return { aborted: false };
}

export function isComputerUseAborted(): boolean {
  return getComputerUseEmergencyStopped();
}

function normalizeCdpUrl(raw?: string | null): string {
  const trimmed = (raw || DEFAULT_CDP_URL).trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

async function runPythonBridge(
  payload: Record<string, unknown>,
  useCdpFlag = false,
  timeoutMs = 15000,
): Promise<Record<string, unknown>> {
  const python = requireBackendPythonBin();
  const args = [requireBackendScript('computer_use_bridge.py'), '--stdin'];
  if (useCdpFlag) args.push('--cdp');

  return new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    // A failed spawn / killed bridge can surface EPIPE on stdin; without a
    // listener that async error would crash the server instead of rejecting.
    child.stdin.on('error', () => {});
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`computer_use_bridge.py timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const trimmed = stdout.trim();
      if (!trimmed) {
        reject(new Error(stderr.trim() || 'Empty output from computer_use_bridge.py'));
        return;
      }
      try {
        resolve(JSON.parse(trimmed) as Record<string, unknown>);
      } catch {
        reject(new Error(`Invalid JSON from bridge: ${trimmed.slice(0, 200)}`));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

export function useMarkBrowser(): boolean {
  return getPreferences().browserEngine !== 'chromium-cdp';
}

export function routesToMark(engine?: BrowserActionPayload['engine']): boolean {
  return engine === 'mark' || engine === 'mark-firefox' || (!engine && useMarkBrowser());
}

export async function loadPlaywright(): Promise<{ chromium: any; firefox?: any } | null> {
  try {
    if (fs.existsSync(MISE_PLAYWRIGHT_ENTRY)) {
      const mod = await import(MISE_PLAYWRIGHT_ENTRY);
      if (mod?.chromium) return mod;
      if (mod?.default?.chromium) return mod.default;
    }
  } catch {
    // Fallback to standard package resolution
  }
  try {
    const pkgName = 'playwright';
    const mod = await import(pkgName);
    if (mod?.chromium) return mod;
    if (mod?.default?.chromium) return mod.default;
  } catch {
    // Playwright not available
  }
  return null;
}

// Legacy CDP-path challenge detector. Deliberately fail-closed: structural
// tokens (plain recaptcha/hcaptcha/turnstile, not only the cf-/g-/h- class
// spellings) catch iframe srcs like google.com/recaptcha/api2/anchor and
// newassets.hcaptcha.com/captcha that the old substring list missed, and
// the strong prompt phrases mirror server/browserChallenge.ts.
const CAPTCHA_STRONG_TEXT =
  /i(?: am|'m|’m) not a robot|you(?: are|’re|'re) not a robot|are you (?:a robot|a human|human)|verify (?:that )?you(?: are|’re|'re) (?:a )?human|confirm (?:that )?you(?: are|’re|'re) (?:a )?human|prove (?:that )?you(?: are|’re|'re) (?:a )?human|checking your browser before accessing|unusual traffic from your computer network|complete (?:the |this )?(?:security )?(?:check|verification)(?: to (?:continue|proceed))?|enable javascript and cookies to continue/;

export function detectCaptchaText(text: string, htmlSnippet = ''): boolean {
  const textStr = typeof text === 'string' ? text : String(text ?? '');
  const htmlStr = typeof htmlSnippet === 'string' ? htmlSnippet : String(htmlSnippet ?? '');
  const combined = `${textStr}\n${htmlStr}`.toLowerCase();
  // Mirrors browserChallenge.ts: the weaker verification wording and the
  // Cloudflare interstitial title only count on short pages (the text
  // argument is title + <=2500-char innerText at every call site), so
  // long-form prose mentioning them stays clear.
  const justAMomentTitle = textStr.split('\n', 1)[0].trim().toLowerCase();
  if (
    textStr.length <= 2600 &&
    (/^just a moment[.…]*$/.test(justAMomentTitle) ||
      /(?:security|human) verification (?:is )?(?:required|check)/.test(textStr.toLowerCase()))
  ) {
    return true;
  }
  return (
    CAPTCHA_STRONG_TEXT.test(combined) ||
    combined.includes('recaptcha') ||
    combined.includes('hcaptcha') ||
    combined.includes('turnstile') ||
    combined.includes('challenges.cloudflare.com')
  );
}

export const BROWSER_ACTION_CHALLENGE_MESSAGE =
  'Page presents a CAPTCHA or anti-bot verification gate — stopping cleanly for user intervention.';
export const BROWSER_ACTION_CHALLENGE_UNKNOWN_MESSAGE =
  'Could not inspect the browser page for verification. Automation is paused; check the page and explicitly resume.';

/**
 * Fail-closed challenge gate for the legacy CDP actions (runBrowserAction
 * main path, open_tab landing, and legacy vault blind-fill). An inspection
 * failure or malformed page meta pauses exactly like a detected gate —
 * never treated as clear — and the page title is scanned (title-only
 * interstitials otherwise slip through). Returns the stop message, or null
 * when the page inspected clear.
 */
export function browserActionChallengeGate(
  meta: { title?: unknown; text?: unknown; html?: unknown } | null | undefined,
  inspectionFailed: boolean,
): string | null {
  if (inspectionFailed || !meta || typeof meta !== 'object') return BROWSER_ACTION_CHALLENGE_UNKNOWN_MESSAGE;
  const title = typeof meta.title === 'string' ? meta.title : '';
  const text = typeof meta.text === 'string' ? meta.text : '';
  const html = typeof meta.html === 'string' ? meta.html : '';
  return detectCaptchaText(`${title}\n${text}`, html) ? BROWSER_ACTION_CHALLENGE_MESSAGE : null;
}

/**
 * Profile-isolation gate for the legacy Chromium launch: a caller-supplied
 * userDataDir must never point at the user's own browser profiles (Chrome/
 * Chromium/Brave/Zen/Firefox) or at the home directory itself. Returns a
 * refusal message, or null when the dir is acceptable (including the
 * default, where the bridge uses Mark's isolated profile). Temporary
 * directories (tests) remain allowed.
 */
export function legacyProfileDirRefusal(userDataDir?: string | null): string | null {
  const raw = typeof userDataDir === 'string' ? userDataDir.trim() : '';
  if (!raw) return null;
  const home = os.homedir();
  const expanded = raw === '~' ? home : raw.startsWith('~/') ? path.join(home, raw.slice(2)) : raw;
  const resolved = path.resolve(expanded);
  const userProfileRoots = [
    path.join(home, '.config', 'google-chrome'),
    path.join(home, '.config', 'google-chrome-beta'),
    path.join(home, '.config', 'google-chrome-unstable'),
    path.join(home, '.config', 'google-chrome-canary'),
    path.join(home, '.config', 'chromium'),
    path.join(home, '.config', 'BraveSoftware'),
    path.join(home, '.config', 'zen'),
    path.join(home, '.zen'),
    path.join(home, '.mozilla'),
  ];
  const refused =
    resolved === home ||
    resolved === path.parse(resolved).root ||
    userProfileRoots.some((root) => resolved === root || resolved.startsWith(root + path.sep));
  if (!refused) return null;
  return 'Refusing to launch the legacy agent browser with a user browser profile directory — use Mark\'s isolated profile or a temporary directory.';
}

export async function getBrowserStatus(
  cdpUrlOverride?: string,
  mode: 'microvm' | 'browser-cdp' = 'browser-cdp',
): Promise<BrowserStatus> {
  const prefs = getPreferences();
  const cdpUrl = normalizeCdpUrl(
    cdpUrlOverride ||
      (mode === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL),
  );

  try {
    const [verRes, listRes] = await Promise.all([
      fetch(`${cdpUrl}/json/version`, { signal: AbortSignal.timeout(1500) }),
      fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(1500) }),
    ]);

    if (!verRes.ok) {
      return {
        connected: false,
        cdpUrl,
        mode,
        tabs: [],
        error: `CDP responded with HTTP ${verRes.status}`,
      };
    }

    const verJson = (await verRes.json()) as { Browser?: string };
    const listJson = listRes.ok
      ? ((await listRes.json()) as Array<{ id?: string; title?: string; url?: string; type?: string }>)
      : [];

    const tabs: BrowserTabInfo[] = Array.isArray(listJson)
      ? listJson
          .filter((t) => !t.type || t.type === 'page')
          .map((t) => ({
            id: String(t.id || ''),
            title: String(t.title || ''),
            url: String(t.url || ''),
          }))
      : [];

    return {
      connected: true,
      cdpUrl,
      mode,
      browserVersion: verJson.Browser || 'Chromium',
      tabs,
    };
  } catch (err) {
    return {
      connected: false,
      cdpUrl,
      mode,
      tabs: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function launchConnectedBrowser(options?: {
  cdpPort?: number;
  startUrl?: string;
  userDataDir?: string;
  headed?: boolean;
}): Promise<BrowserStatus> {
  if (useMarkBrowser()) {
    try {
      if (isComputerUseAborted()) throw new Error('Computer Use is paused by Emergency Stop');
      await getMarkPage();
      if (options?.startUrl) {
        const result = await runMarkAction({ action: 'navigate', url: options.startUrl });
        if (!result.ok) return { ...await markBrowserStatus(), error: result.error, verificationRequired: result.verificationRequired };
      }
      return await markBrowserStatus();
    } catch (err) {
      return { connected: false, mode: 'mark-firefox', cdpUrl: '', tabs: [], error: String(err) };
    }
  }
  const port = options?.cdpPort ?? 9222;
  const cdpUrl = `http://127.0.0.1:${port}`;
  const profileRefusal = legacyProfileDirRefusal(options?.userDataDir);
  if (profileRefusal) {
    logComputerUseAction({
      mode: 'browser-cdp',
      action: 'launch_browser',
      detail: { cdpPort: port, cdpUrl },
      allowed: false,
      ok: false,
      resultSummary: profileRefusal,
    });
    return { connected: false, cdpUrl, mode: 'browser-cdp', tabs: [], error: profileRefusal };
  }
  const res = await runPythonBridge(
    {
      action: 'launch',
      cdpPort: port,
      url: options?.startUrl,
      userDataDir: options?.userDataDir,
      headed: options?.headed ?? process.env.MARK_AGENT_BROWSER_HEADED === '1',
    },
    true,
    12000,
  );

  const connected = res.connected === true;
  if (connected) {
    updatePreferences({ connectedBrowserCdpUrl: cdpUrl });
  }

  logComputerUseAction({
    mode: 'browser-cdp',
    action: 'launch_browser',
    detail: { cdpPort: port, cdpUrl },
    allowed: true,
    ok: connected,
    resultSummary: connected
      ? `Connected browser ready at ${cdpUrl}`
      : String(res.error || 'Failed to launch browser'),
  });

  return {
    connected,
    cdpUrl,
    mode: 'browser-cdp',
    browserVersion: typeof res.browserVersion === 'string' ? res.browserVersion : undefined,
    tabs: Array.isArray(res.tabs) ? (res.tabs as BrowserTabInfo[]) : [],
    error: typeof res.error === 'string' ? res.error : undefined,
  };
}

export async function attachBrowserCdp(cdpUrl?: string): Promise<BrowserStatus> {
  const normalized = normalizeCdpUrl(cdpUrl);
  updatePreferences({ connectedBrowserCdpUrl: normalized });
  const status = await getBrowserStatus(normalized, 'browser-cdp');
  logComputerUseAction({
    mode: 'browser-cdp',
    action: 'attach_cdp',
    detail: { cdpUrl: normalized },
    allowed: true,
    ok: status.connected,
    resultSummary: status.connected
      ? `Attached to ${normalized} (${status.tabs.length} tabs)`
      : `Attach target ${normalized} not reachable: ${status.error || 'offline'}`,
  });
  return status;
}

/* ------------------------------------------------------------------ */
/* Physical cursor input (CUA driver / OS-level when available, else   */
/* Playwright mouse/keyboard). Selector actions move the real cursor   */
/* to the element centre and press/type — no DOM .click()/fill().      */
/* ------------------------------------------------------------------ */

let lastMousePos: { x: number; y: number } | null = null;

function sleepMsCU(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function physicalMoveMouse(page: any, x: number, y: number, cdpUrl?: string): Promise<void> {
  if (cdpUrl && (await cuaDaemonReady())) {
    const moved = await cuaMoveRealPointer(cdpUrl, x, y).catch(() => false);
    if (moved) {
      lastMousePos = { x: Math.round(x), y: Math.round(y) };
      noteExternalCursor(x, y);
      return;
    }
  }
  const vp = page.viewportSize() || { width: 1280, height: 800 };
  const from = lastMousePos || { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
  const dx = x - from.x;
  const dy = y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const steps = Math.max(8, Math.min(24, Math.round(dist / 28)));
  const perpX = -dy / dist;
  const perpY = dx / dist;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    const jitter = Math.sin(i * 1.7) * Math.min(3, dist / 60);
    const px = i === steps ? x : Math.max(0, Math.round(from.x + dx * e + perpX * jitter));
    const py = i === steps ? y : Math.max(0, Math.round(from.y + dy * e + perpY * jitter));
    await page.mouse.move(px, py);
    await sleepMsCU(14 + (i % 3) * 6);
  }
  lastMousePos = { x: Math.round(x), y: Math.round(y) };
  noteExternalCursor(x, y);
}

async function physicalClickAt(page: any, x: number, y: number, doubleClick = false, cdpUrl?: string): Promise<void> {
  await physicalMoveMouse(page, x, y, cdpUrl);
  if (cdpUrl && (await cuaDaemonReady())) {
    const clicked = await cuaClickViewport(cdpUrl, x, y, doubleClick ? 2 : 1);
    if (clicked) { noteExternalCursor(x, y, true); return; }
  }
  await sleepMsCU(130);
  await page.mouse.down();
  noteExternalCursor(x, y, true);
  await sleepMsCU(90);
  await page.mouse.up();
  if (doubleClick) {
    await sleepMsCU(120);
    await page.mouse.down();
    await sleepMsCU(90);
    await page.mouse.up();
  }
}

async function typeHumanViaKeyboard(page: any, text: string, cdpUrl?: string): Promise<void> {
  if (cdpUrl && (await cuaDaemonReady())) {
    const chunks: string[] = [];
    let cur = '';
    for (const word of text.split(/(?<=[\s])/)) {
      if (cur && cur.length + word.length > 14) { chunks.push(cur); cur = word; } else { cur += word; }
    }
    if (cur) chunks.push(cur);
    let typed = 0;
    let failed = false;
    for (const chunk of chunks) {
      const ok = await cuaTypeText(cdpUrl, chunk);
      if (!ok) { failed = true; break; }
      typed += chunk.length;
      await sleepMsCU(130 + ((typed * 37) % 120));
    }
    if (!failed) return;
    text = text.slice(typed);
    if (!text) return;
  }
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === '\n') await page.keyboard.press('Enter');
    else await page.keyboard.type(ch);
    await sleepMsCU(30 + ((i * 37) % 47));
    if (i > 0 && i % 14 === 0) await sleepMsCU(160);
  }
}

async function selectorCenter(page: any, selector: string): Promise<{ x: number; y: number }> {
  const loc = page.locator(selector).first();
  await loc.scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => {});
  const box = await loc.boundingBox();
  if (!box) throw new Error(`Element not found or not visible: ${selector}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export interface CdpTabTarget {
  id: string;
  type?: string;
  url?: string;
}

export type TabPageSelection = { page: any } | { error: string };

/**
 * Select the page whose CDP target id exactly equals tabId.
 * Fail-closed: a stale/missing/duplicate/non-page target, a target with no
 * matching page, or ambiguous page matches all return an error instead of
 * falling back to pages[0]. Dependencies are injectable for isolated tests;
 * production supplies the CDP /json/list and per-page Target.getTargetInfo
 * implementations below.
 *
 * Scope: the runBrowserAction Chromium-CDP/Micro-VM path only. The legacy
 * Zen-engine branch, the agentBrowser preview/input APIs
 * (server/agentBrowser.ts), and the cursor routes (server/index.ts) are
 * preexisting manual surfaces with no tabId routing; they are unchanged
 * and unreachable with a supplied tabId through this entry point (the
 * zen engine is refused at runBrowserAction entry).
 */
export async function selectPageByTabId(
  pages: any[],
  tabId: string,
  deps: {
    listTargets: () => Promise<CdpTabTarget[]>;
    targetIdOf: (page: any) => Promise<string | null>;
  },
): Promise<TabPageSelection> {
  let targets: CdpTabTarget[];
  try {
    targets = await deps.listTargets();
  } catch (err) {
    return {
      error: `tabId resolution failed: could not list CDP targets (${err instanceof Error ? err.message : String(err)}); refusing to fall back to another tab`,
    };
  }
  const matches = targets.filter((t) => t.id === tabId);
  if (matches.length === 0) {
    return {
      error: `tabId ${tabId} not found in the Mark isolated browser session; refusing to fall back to another tab (stale or mismatched tabId)`,
    };
  }
  if (matches.length > 1) {
    return { error: `tabId ${tabId} matches multiple CDP targets; refusing to guess` };
  }
  const target = matches[0];
  if (target.type && target.type !== 'page') {
    return {
      error: `tabId ${tabId} is a ${target.type} CDP target, not a page; refusing to fall back to another tab`,
    };
  }
  const matched: any[] = [];
  for (const page of pages) {
    let tid: string | null = null;
    try {
      tid = await deps.targetIdOf(page);
    } catch {
      tid = null;
    }
    if (tid === tabId) matched.push(page);
  }
  if (matched.length === 1) return { page: matched[0] };
  if (matched.length === 0) {
    return {
      error: `tabId ${tabId} exists in CDP but no page in this browser context matches it; refusing to fall back to another tab`,
    };
  }
  return { error: `tabId ${tabId} matches multiple pages; refusing to guess` };
}

async function listCdpPageTargets(cdpUrl: string): Promise<CdpTabTarget[]> {
  const res = await fetch(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2500) });
  if (!res.ok) throw new Error(`CDP responded HTTP ${res.status}`);
  const list = (await res.json()) as Array<{ id?: string; type?: string; url?: string }>;
  if (!Array.isArray(list)) return [];
  return list.map((t) => ({ id: String(t.id || ''), type: t.type, url: t.url }));
}

async function pageCdpTargetId(page: any): Promise<string | null> {
  const ctx = page?.context?.();
  if (!ctx?.newCDPSession) return null;
  let session: any = null;
  try {
    session = await ctx.newCDPSession(page);
    const info = await session.send('Target.getTargetInfo');
    const id = info?.targetInfo?.targetId;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  } finally {
    try {
      await session?.detach?.();
    } catch {
      // already detached
    }
  }
}

export async function runBrowserAction(
  payload: BrowserActionPayload,
  cdpUrlOverride?: string,
): Promise<BrowserActionResult> {
  if (isComputerUseAborted()) {
    return {
      ok: false,
      action: payload.action,
      error: 'Computer Use is paused by Emergency Stop',
    };
  }

  const tabId = typeof payload.tabId === 'string' ? payload.tabId.trim() : '';
  // A supplied tabId names a CDP target inside the already-authorized
  // Mark isolated browser (or selected Micro-VM) context only. It must
  // never be forwarded to the Zen/user browser engine, and open_tab
  // cannot name its own not-yet-created tab — both fail closed here,
  // before any Zen bridge command, Playwright launch, or Python bridge
  // fallback can act on a different target.
  if (tabId && payload.engine === 'zen') {
    return {
      ok: false,
      action: payload.action,
      error: 'tabId names a CDP target in the Mark isolated browser session; refusing to route it to the Zen/user browser (engine zen) or fall back to another tab',
    };
  }
  if (tabId && payload.action === 'open_tab') {
    return {
      ok: false,
      action: payload.action,
      error: 'tabId cannot be used with open_tab (that tab does not exist yet); open the tab first, then list_tabs and retry with its id',
    };
  }

  // Explicit Zen session sync only: pull signed-in cookies from the Zen
  // Bridge extension and, for the default Mark (Gecko) engine, inject them
  // into an already-running Mark Browser context. This generic/agent path
  // NEVER launches Gecko: launching is reserved for the explicit
  // user-facing POST /api/zen-bridge/sync-session route, which calls
  // syncAgentBrowserFromZen({ launchIfNeeded: true }) directly. Legacy/CDP
  // engines keep the previous behaviour (cookies handed to CDP injection).
  if (payload.action === 'sync_from_zen') {
    const synced = await syncAgentBrowserFromZen({
      engine: cdpUrlOverride ? 'chromium-cdp' : payload.engine,
      launchIfNeeded: false,
    });
    if (!synced.ok) {
      return {
        ok: false,
        action: 'sync_from_zen',
        error: synced.error,
        data: {
          cookiesSynced: 0,
          zenSyncedCookies: synced.zenSyncedCookies,
          markBrowserSyncedCookies: synced.zenSyncedCookies,
          launchedMarkBrowser: synced.launchedMarkBrowser,
          ...(synced.originsCount !== undefined ? { originsCount: synced.originsCount } : {}),
        },
      };
    }
    return {
      ok: true,
      action: 'sync_from_zen',
      tabs: synced.tabs ?? [],
      summary: synced.summary ?? ('Synced ' + synced.zenSyncedCookies + ' cookies from Zen Browser'),
      data: {
        cookiesSynced: synced.cookiesSynced,
        zenSyncedCookies: synced.zenSyncedCookies,
        markBrowserSyncedCookies: synced.zenSyncedCookies,
        launchedMarkBrowser: synced.launchedMarkBrowser,
        ...(synced.originsCount !== undefined ? { originsCount: synced.originsCount } : {}),
      },
    };
  }

  // Route directly to user's live Zen Browser window when engine === 'zen'
  if (payload.engine === 'zen') {
    const zRes = await sendZenCommand(payload as unknown as Record<string, unknown>, 14000);
    return {
      ok: zRes.ok === true,
      action: payload.action,
      url: typeof zRes.url === 'string' ? zRes.url : undefined,
      title: typeof zRes.title === 'string' ? zRes.title : undefined,
      tabs: Array.isArray(zRes.tabs) ? (zRes.tabs as BrowserTabInfo[]) : undefined,
      screenshotBase64: typeof zRes.screenshotBase64 === 'string' ? zRes.screenshotBase64 : undefined,
      summary: typeof zRes.summary === 'string' ? scrubSensitiveText(zRes.summary) : undefined,
      data: zRes.data ? scrubUnknown(zRes.data) : undefined,
      error: typeof zRes.error === 'string' ? scrubSensitiveText(zRes.error) : undefined,
    };
  }

  if (!cdpUrlOverride && routesToMark(payload.engine)) {
    let result: BrowserActionResult;
    try {
      result = await runMarkAction(payload);
    } catch (err) {
      result = { ok: false, action: payload.action, error: scrubSensitiveText(String(err)) };
    }
    logComputerUseAction({
      mode: 'browser-cdp', action: payload.action, allowed: true, ok: result.ok,
      detail: { engine: 'mark', tabId }, resultSummary: result.summary || result.error,
    });
    return result;
  }

  const prefs = getPreferences();
  const cdpUrl = normalizeCdpUrl(
    cdpUrlOverride ||
      (payload.engine === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL),
  );

  if (payload.action === 'list_tabs') {
    const status = await getBrowserStatus(cdpUrl, 'browser-cdp');
    return {
      ok: status.connected,
      action: 'list_tabs',
      tabs: status.tabs,
      summary: status.connected
        ? `${status.tabs.length} open tab(s) on ${cdpUrl}`
        : status.error || 'Browser not connected',
      error: status.connected ? undefined : status.error,
    };
  }

  const pw = await loadPlaywright();
  if (!pw) {
    // Fallback to Python HTTP CDP bridge for open_tab
    if (payload.action === 'open_tab') {
      const pyRes = await runPythonBridge(
        { action: 'open_tab', cdpUrl, url: payload.url || 'about:blank' },
        true,
      );
      return {
        ok: pyRes.ok === true,
        action: 'open_tab',
        url: payload.url,
        error: typeof pyRes.error === 'string' ? pyRes.error : undefined,
      };
    }
    return {
      ok: false,
      action: payload.action,
      error: 'Playwright runtime not available on host for DOM CDP control',
    };
  }

  let browser: any = null;
  let shouldCloseBrowser = false;
  try {
    browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 6000 });
    shouldCloseBrowser = true;
    const context = browser.contexts()[0] || (await browser.newContext());

    // Apply any user-synced Zen session cookies cleanly into the isolated browser context
    const zenCookies = getSyncedCookiesForPlaywright();
    if (zenCookies.length > 0) {
      await context.addCookies(zenCookies).catch(() => {});
    }

    const pages: any[] = context.pages();
    let page = pages[0];

    if (payload.action === 'open_tab') {
      page = await context.newPage();
      if (payload.url) {
        await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      }
      const title = await page.title().catch(() => '');
      const url = page.url();
      // A tab landing on a verification gate must not report success: stop
      // cleanly (never auto-solve), exactly like the main action path.
      let openInspectionFailed = false;
      const openMeta = await page
        .evaluate(() => ({
          title: document.title || '',
          text: (document.body?.innerText || '').slice(0, 2500),
          html: (document.body?.innerHTML || '').slice(0, 20000),
        }))
        .catch(() => { openInspectionFailed = true; return { title: '', text: '', html: '' }; });
      const openGateError = browserActionChallengeGate(openMeta, openInspectionFailed);
      if (openGateError) {
        logComputerUseAction({
          mode: 'browser-cdp',
          action: 'open_tab',
          detail: { url },
          allowed: true,
          ok: false,
          resultSummary: openInspectionFailed ? 'Stopped: challenge inspection unavailable' : 'Stopped at CAPTCHA/anti-bot gate',
        });
        return { ok: false, action: 'open_tab', title, url, error: openGateError };
      }
      const result: BrowserActionResult = {
        ok: true,
        action: 'open_tab',
        title,
        url,
        summary: `Opened tab: ${title || url}`,
      };
      logComputerUseAction({
        mode: 'browser-cdp',
        action: 'open_tab',
        detail: { url },
        allowed: true,
        ok: true,
        resultSummary: result.summary,
      });
      return result;
    }

    if (tabId) {
      const selection = await selectPageByTabId(pages, tabId, {
        listTargets: () => listCdpPageTargets(cdpUrl),
        targetIdOf: pageCdpTargetId,
      });
      if ('error' in selection) {
        return { ok: false, action: payload.action, error: selection.error };
      }
      page = selection.page;
    } else if (!page) {
      page = await context.newPage();
    }

    if (payload.action === 'navigate') {
      if (!payload.url) {
        return { ok: false, action: 'navigate', error: 'url is required' };
      }
      await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    }

    // Check for CAPTCHA / anti-bot gates and stop cleanly if encountered.
    // Fail closed: an inspection failure pauses like a detected gate instead
    // of proceeding blind, and the title is scanned too (title-only
    // interstitials otherwise slip through).
    let inspectionFailed = false;
    const pageMeta = await page
      .evaluate(() => ({
        title: document.title || '',
        url: window.location.href || '',
        text: (document.body?.innerText || '').slice(0, 2500),
        // HTML is only used for challenge detection; 2500 chars is consumed
        // by head/nav markup before any captcha iframe, so scan wider.
        html: (document.body?.innerHTML || '').slice(0, 20000),
      }))
      .catch(() => {
        inspectionFailed = true;
        let url = '';
        try { url = page.url() || ''; } catch { url = ''; }
        return { title: '', url, text: '', html: '' };
      });

    const gateError = browserActionChallengeGate(pageMeta, inspectionFailed);
    if (gateError) {
      const blocked: BrowserActionResult = {
        ok: false,
        action: payload.action,
        url: pageMeta?.url || page.url(),
        title: pageMeta?.title || '',
        error: gateError,
      };
      logComputerUseAction({
        mode: 'browser-cdp',
        action: payload.action,
        detail: { url: blocked.url },
        allowed: true,
        ok: false,
        resultSummary: inspectionFailed ? 'Stopped: challenge inspection unavailable' : 'Stopped at CAPTCHA/anti-bot gate',
      });
      return blocked;
    }

    let screenshotBase64: string | undefined;
    let summary = `${payload.action} completed`;
    let data: unknown;

    switch (payload.action) {
      case 'navigate':
        summary = `Navigated to ${pageMeta.url} (${pageMeta.title})`;
        break;
      case 'click_selector': {
        if (!payload.selector) {
          return { ok: false, action: 'click_selector', error: 'selector is required' };
        }
        const c = await selectorCenter(page, payload.selector);
        await physicalClickAt(page, c.x, c.y, false, cdpUrl);
        summary = `Cursor-clicked ${payload.selector}`;
        break;
      }
      case 'fill_selector': {
        if (!payload.selector) {
          return { ok: false, action: 'fill_selector', error: 'selector is required' };
        }
        const c = await selectorCenter(page, payload.selector);
        await physicalClickAt(page, c.x, c.y, false, cdpUrl);
        await page.keyboard.press('Control+a');
        await page.keyboard.press('Backspace');
        await typeHumanViaKeyboard(page, payload.text ?? '', cdpUrl);
        summary = `Cursor-typed into ${payload.selector}`;
        break;
      }
      case 'hover_selector': {
        if (!payload.selector) {
          return { ok: false, action: 'hover_selector', error: 'selector is required' };
        }
        const c = await selectorCenter(page, payload.selector);
        await physicalMoveMouse(page, c.x, c.y, cdpUrl);
        await sleepMsCU(250);
        summary = `Cursor-hovered ${payload.selector}`;
        break;
      }
      case 'wait_for_selector':
        if (!payload.selector) {
          return { ok: false, action: 'wait_for_selector', error: 'selector is required' };
        }
        await page.locator(payload.selector).first().waitFor({ state: 'visible', timeout: 10000 });
        summary = `Selector ready: ${payload.selector}`;
        break;
      case 'press_key':
        if (!payload.key) {
          return { ok: false, action: 'press_key', error: 'key is required' };
        }
        await page.keyboard.press(payload.key);
        summary = `Pressed ${payload.key}`;
        break;
      case 'scroll': {
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        await physicalMoveMouse(page, vp.width / 2, vp.height / 2, cdpUrl);
        const cuaScrolled = await cuaDaemonReady().then((ready) => (ready ? cuaScrollViewport(cdpUrl, vp.width / 2, vp.height / 2, payload.deltaY ?? 400) : false));
        if (!cuaScrolled) await page.mouse.wheel(0, payload.deltaY ?? 400);
        summary = `Scrolled ${payload.deltaY ?? 400}px`;
        break;
      }
      case 'aria_snapshot': {
        const axYaml = await page
          .locator('body')
          .ariaSnapshot()
          .catch(() => '');
        const text = scrubSensitiveText(String(axYaml || pageMeta.text || ''));
        data = {
          title: pageMeta.title,
          url: pageMeta.url,
          ariaSnapshot: text.slice(0, 6000),
        };
        summary = `Captured semantic ARIA tree for ${pageMeta.title || pageMeta.url}`;
        break;
      }
      case 'extract_page_summary':
        data = scrubUnknown({
          title: pageMeta.title,
          url: pageMeta.url,
          excerpt: pageMeta.text,
        });
        summary = `Extracted summary from ${pageMeta.title || pageMeta.url}`;
        break;
      case 'screenshot': {
        const buf: Buffer = await page.screenshot({ type: 'jpeg', quality: 80 });
        screenshotBase64 = buf.toString('base64');
        summary = `Captured browser screenshot (${buf.byteLength} bytes)`;
        break;
      }
      default:
        return { ok: false, action: payload.action, error: `Unknown browser action: ${payload.action}` };
    }

    logComputerUseAction({
      mode: 'browser-cdp',
      action: payload.action,
      detail: { url: pageMeta.url, selector: payload.selector, ...(tabId ? { tabId } : {}) },
      allowed: true,
      ok: true,
      resultSummary: scrubSensitiveText(summary),
    });

    return {
      ok: true,
      action: payload.action,
      url: pageMeta.url,
      title: pageMeta.title,
      summary: scrubSensitiveText(summary),
      screenshotBase64,
      data: {
        ...(tabId ? { tabId } : {}),
        ...(typeof data === 'object' && data ? (data as Record<string, unknown>) : {}),
        ...(lastMousePos
          ? {
              cursorFx: lastMousePos.x / Math.max(1, page.viewportSize()?.width || 1280),
              cursorFy: lastMousePos.y / Math.max(1, page.viewportSize()?.height || 800),
            }
          : {}),
      },
    };
  } catch (err) {
    const msg = scrubSensitiveText(err instanceof Error ? err.message : String(err));
    logComputerUseAction({
      mode: 'browser-cdp',
      action: payload.action,
      detail: { cdpUrl },
      allowed: true,
      ok: false,
      resultSummary: msg,
    });
    return {
      ok: false,
      action: payload.action,
      error: msg,
    };
  } finally {
    if (shouldCloseBrowser && browser) {
      await browser.close().catch(() => {});
    }
  }
}

export async function blindFillVaultTarget(params: {
  secretId: string;
  target: 'browser' | 'microvm' | 'zen' | 'desktop';
  fields?: Array<'login_id' | 'password' | 'totp' | 'secret'>;
  approvalId?: string;
  submit?: boolean;
  targetUrl?: string;
}): Promise<{
  ok: boolean;
  needsApproval?: boolean;
  approval?: unknown;
  handle?: string;
  origin?: string;
  filledFields?: string[];
  submitted?: boolean;
  error?: string;
}> {
  const prefs = getPreferences();

  if (params.target === 'zen') {
    const zen = getZenBridgeStatus();
    const activeTab = zen.activeTabs.find((t) => t.active) || zen.activeTabs[0];
    const targetUrl = params.targetUrl || activeTab?.url;
    const bundle = detokenizeVaultBundleForSystem({
      secretId: params.secretId,
      targetUrl,
      approvalId: params.approvalId,
      fields: params.fields,
    });
    if (!bundle.ok) return bundle;
    const expectedHost = extractDomainHost(bundle.domain || targetUrl) || '';
    const zenRes = await sendZenCommand({
      action: 'blind_fill',
      expectedHost,
      loginId: bundle.loginId,
      password: bundle.password,
      totpCode: bundle.totpCode,
      submit: Boolean(params.submit),
    });
    return {
      ok: zenRes.ok === true,
      handle: bundle.handle,
      origin: String(zenRes.origin || expectedHost),
      filledFields: Array.isArray(zenRes.filledFields) ? (zenRes.filledFields as string[]) : [],
      submitted: Boolean(params.submit && zenRes.ok === true),
      error: typeof zenRes.error === 'string' ? zenRes.error : undefined,
    };
  }

  if (params.target === 'desktop') {
    if (!prefs.hostControlAllowed) {
      return { ok: false, error: HOST_DISABLED_ERROR };
    }
    const bundle = detokenizeVaultBundleForSystem({
      secretId: params.secretId,
      targetUrl: params.targetUrl,
      approvalId: params.approvalId,
      fields: params.fields,
    });
    if (!bundle.ok) return bundle;
    const res = await runPythonBridge(
      {
        mode: 'host',
        hostControlAllowed: true,
        _blindAuthorized: true,
        action: 'blind_inject',
        loginId: bundle.loginId,
        password: bundle.password,
        totpCode: bundle.totpCode,
        submit: Boolean(params.submit),
      },
      false,
      12000,
    );
    logComputerUseAction({
      mode: 'host',
      action: `vault_blind_inject:${bundle.handle}`,
      allowed: true,
      ok: res.ok === true,
      resultSummary: res.ok
        ? `Blind-filled ${Array.isArray(res.filledFields) ? res.filledFields.join(',') : 'fields'} on host OS`
        : String(res.error || 'Desktop blind fill failed'),
    });
    return {
      ok: res.ok === true,
      handle: bundle.handle,
      origin: bundle.domain || 'desktop-active-window',
      filledFields: Array.isArray(res.filledFields) ? (res.filledFields as string[]) : [],
      submitted: Boolean(res.submitted),
      error: typeof res.error === 'string' ? res.error : undefined,
    };
  }

  // Default: Playwright Chromium CDP / Micro-VM blind fill
  const cdpUrl =
    params.target === 'microvm'
      ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
      : normalizeCdpUrl(prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL);
  const pw = await loadPlaywright();
  if (!pw) {
    return { ok: false, error: 'Playwright runtime unavailable for blind browser Vault injection' };
  }

  let browser: any = null;
  try {
    const mark = params.target === 'browser' && useMarkBrowser();
    if (!mark) browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 6000 });
    const page = mark ? await getMarkPage() : browser.contexts()[0]?.pages()?.[0];
    if (mark) {
      const gate = await guardMarkPage(page);
      if (!gate.allowed) return { ok: false, error: gate.message };
    }
    if (!page) {
      return { ok: false, error: 'No active tab open in target browser to receive Vault credentials' };
    }
    if (!mark) {
      // Legacy Chromium-CDP blind fill must stop on a verification gate
      // (fail-closed on inspection failure) before any credential is
      // released into the page, exactly like the Mark guard above.
      let fillInspectionFailed = false;
      const fillMeta = await page
        .evaluate(() => ({
          title: document.title || '',
          text: (document.body?.innerText || '').slice(0, 2500),
          html: (document.body?.innerHTML || '').slice(0, 20000),
        }))
        .catch(() => { fillInspectionFailed = true; return { title: '', text: '', html: '' }; });
      const fillGateError = browserActionChallengeGate(fillMeta, fillInspectionFailed);
      if (fillGateError) return { ok: false, error: fillGateError };
    }

    const currentUrl = page.url();
    const bundle = detokenizeVaultBundleForSystem({
      secretId: params.secretId,
      targetUrl: params.targetUrl || currentUrl,
      approvalId: params.approvalId,
      fields: params.fields,
    });
    if (!bundle.ok) return bundle;

    const expectedHost = extractDomainHost(bundle.domain || currentUrl) || '';
    const fillVerdict = await page.evaluate(
      (args: { expectedHost: string; loginId?: string; password?: string; totpCode?: string; submit: boolean }) => {
        try {
          const host = (window.location.hostname || '').toLowerCase().replace(/^www\./, '');
          if (args.expectedHost && host !== args.expectedHost && !host.endsWith('.' + args.expectedHost)) {
            return { ok: false, error: 'Origin mismatch during synchronous Vault injection check' };
          }
          const isVisible = (el: Element | null): el is HTMLInputElement => {
            if (!(el instanceof HTMLInputElement)) return false;
            const st = window.getComputedStyle(el);
            return st.display !== 'none' && st.visibility !== 'hidden' && !el.disabled && !el.readOnly;
          };
          const setReactValue = (el: HTMLInputElement | null, val?: string): boolean => {
            if (!el || !val || !isVisible(el)) return false;
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return el.value.length === val.length;
          };

          const filled: string[] = [];
          const userEl =
            document.querySelector('input[autocomplete="username"]') ||
            document.querySelector('input[type="email"]') ||
            document.querySelector('input[name*="email" i], input[name*="user" i], input[name*="login" i]');
          const passEl = document.querySelector('input[type="password"]');
          const otpEl =
            document.querySelector('input[autocomplete="one-time-code"]') ||
            document.querySelector('input[name*="otp" i], input[name*="totp" i], input[name*="code" i]');

          if (setReactValue(userEl as HTMLInputElement | null, args.loginId)) filled.push('login_id');
          if (setReactValue(passEl as HTMLInputElement | null, args.password)) filled.push('password');
          if (setReactValue(otpEl as HTMLInputElement | null, args.totpCode)) filled.push('totp');

          if (args.submit && filled.length > 0) {
            const form = (passEl || userEl || otpEl)?.closest?.('form');
            const submitBtn = form?.querySelector?.('button[type="submit"], input[type="submit"]') as HTMLElement | null;
            if (submitBtn) submitBtn.click();
            else if (form) (form as HTMLFormElement).requestSubmit?.();
          }

          return {
            ok: filled.length > 0,
            filledFields: filled,
            origin: window.location.origin,
            submitted: Boolean(args.submit && filled.length > 0),
          };
        } catch {
          return { ok: false, error: 'Page DOM blocked programmatic Vault injection' };
        }
      },
      {
        expectedHost,
        loginId: bundle.loginId,
        password: bundle.password,
        totpCode: bundle.totpCode,
        submit: Boolean(params.submit),
      },
    );

    logComputerUseAction({
      mode: params.target === 'microvm' ? 'microvm' : 'browser-cdp',
      action: `vault_blind_fill:${bundle.handle}`,
      detail: { origin: fillVerdict.origin, filledFields: fillVerdict.filledFields },
      allowed: true,
      ok: fillVerdict.ok === true,
      resultSummary: fillVerdict.ok
        ? `Blind-filled ${(fillVerdict.filledFields || []).join(', ')} on ${fillVerdict.origin}`
        : String(fillVerdict.error || 'No visible target fields filled'),
    });

    return {
      ok: fillVerdict.ok === true,
      handle: bundle.handle,
      origin: fillVerdict.origin || expectedHost,
      filledFields: fillVerdict.filledFields || [],
      submitted: Boolean(fillVerdict.submitted),
      error: fillVerdict.error,
    };
  } catch (err) {
    return {
      ok: false,
      error: scrubSensitiveText(err instanceof Error ? err.message : String(err)),
    };
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
  }
}

export async function getComputerUseStatus(): Promise<ComputerUseStatus> {
  const prefs = getPreferences();
  const activeMode: ComputerUseMode = prefs.computerUseMode || 'microvm';
  const hostControlAllowed = prefs.hostControlAllowed === true;

  const [microvm, browser] = await Promise.all([
    getMicroVmStatus(),
    activeMode !== 'microvm' && useMarkBrowser() ? markBrowserStatus() : getBrowserStatus(
      activeMode === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL,
      activeMode === 'microvm' ? 'microvm' : 'browser-cdp',
    ),
  ]);

  return {
    activeMode,
    hostControlAllowed,
    aborted: isComputerUseAborted(),
    microvm,
    browser,
    zenBridge: getZenBridgeStatus(),
    hostToolsAvailable: {
      niri: fs.existsSync('/usr/bin/niri'),
      grim: fs.existsSync('/usr/bin/grim'),
      hyprctl: fs.existsSync('/usr/bin/hyprctl'),
      ydotool: fs.existsSync('/usr/bin/ydotool'),
      wtype: fs.existsSync('/usr/bin/wtype'),
      wlCopy: fs.existsSync('/usr/bin/wl-copy'),
      tesseract: fs.existsSync('/usr/bin/tesseract'),
      bwrap: fs.existsSync('/usr/bin/bwrap'),
      secretTool: fs.existsSync('/usr/bin/secret-tool'),
      zenBrowser: fs.existsSync('/usr/bin/zen-browser') || fs.existsSync('/opt/zen-browser-bin/zen-bin'),
    },
  };
}

export async function runComputerUseAction(
  payload: ComputerUseActionPayload,
): Promise<ComputerUseActionResult & { statusCode?: number }> {
  const prefs = getPreferences();
  const mode: ComputerUseMode = payload.mode || prefs.computerUseMode || 'microvm';

  if (isComputerUseAborted()) {
    return {
      ok: false,
      mode,
      action: payload.action,
      allowed: true,
      statusCode: 409,
      error: 'Computer Use is paused by Emergency Stop',
    };
  }

  // STRICT PERMISSION GATE for whole-computer host control
  if (mode === 'host') {
    const allowed = prefs.hostControlAllowed === true;
    if (!allowed) {
      logComputerUseAction({
        mode: 'host',
        action: payload.action,
        detail: payload,
        allowed: false,
        ok: false,
        resultSummary: HOST_DISABLED_ERROR,
      });
      return {
        ok: false,
        mode: 'host',
        action: payload.action,
        allowed: false,
        statusCode: 403,
        error: HOST_DISABLED_ERROR,
      };
    }

    if (payload.action === 'browser_action' && payload.browser) {
      const bRes = await runBrowserAction(payload.browser);
      return {
        ok: bRes.ok,
        mode: 'host',
        action: 'browser_action',
        allowed: true,
        summary: bRes.summary,
        screenshotBase64: bRes.screenshotBase64,
        data: bRes.data,
        error: bRes.error,
      };
    }

    try {
      const res = await runPythonBridge(
        {
          mode: 'host',
          hostControlAllowed: true,
          action: payload.action,
          x: payload.x,
          y: payload.y,
          text: payload.text,
          key: payload.key,
          query: payload.query,
          workspace: payload.workspace,
          region: payload.region,
          dy: payload.deltaY,
          target: payload.windowTitle,
          command: payload.appCommand,
        },
        false,
        15000,
      );

      const ok = res.ok === true;
      const summary = ok
        ? `Host ${payload.action} succeeded`
        : scrubSensitiveText(String(res.error || `Host ${payload.action} failed`));

      logComputerUseAction({
        mode: 'host',
        action: payload.action,
        detail: {
          x: payload.x,
          y: payload.y,
          windowTitle: payload.windowTitle,
          appCommand: payload.appCommand,
          workspace: payload.workspace,
          query: payload.query,
        },
        allowed: true,
        ok,
        resultSummary: summary,
      });

      const { ok: _ok, action: _act, status: _st, imageBase64: _img, dataUrl: _durl, ...rest } = res;
      return {
        ok,
        mode: 'host',
        action: payload.action,
        allowed: true,
        statusCode: typeof res.status === 'number' ? res.status : ok ? 200 : 500,
        summary,
        screenshotBase64: typeof res.imageBase64 === 'string' ? res.imageBase64 : undefined,
        data: scrubUnknown(res.data ?? res.output ?? (Object.keys(rest).length > 0 ? rest : undefined)),
        error: ok ? undefined : summary,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logComputerUseAction({
        mode: 'host',
        action: payload.action,
        allowed: true,
        ok: false,
        resultSummary: msg,
      });
      return {
        ok: false,
        mode: 'host',
        action: payload.action,
        allowed: true,
        statusCode: 500,
        error: msg,
      };
    }
  }

  // Browser CDP scope
  if (mode === 'browser-cdp') {
    let bPayload: BrowserActionPayload;
    if (payload.action === 'browser_action' && payload.browser) {
      bPayload = payload.browser;
    } else if (payload.action === 'screenshot') {
      bPayload = { action: 'screenshot' };
    } else if (payload.action === 'key' && payload.key) {
      bPayload = { action: 'press_key', key: payload.key };
    } else if (payload.action === 'scroll') {
      bPayload = { action: 'scroll', deltaY: payload.deltaY };
    } else {
      return {
        ok: false,
        mode: 'browser-cdp',
        action: payload.action,
        allowed: true,
        statusCode: 400,
        error: `Action '${payload.action}' is not supported in browser-cdp mode or is missing required arguments`,
      };
    }

    const bRes = await runBrowserAction(bPayload);
    return {
      ok: bRes.ok,
      mode: 'browser-cdp',
      action: payload.action,
      allowed: true,
      summary: bRes.summary,
      screenshotBase64: bRes.screenshotBase64,
      data: bRes.data ?? bRes.tabs,
      error: bRes.error,
    };
  }

  // Safe default: Docker Micro-VM scope ('microvm')
  try {
    if (payload.action === 'browser_action' && payload.browser) {
      const bRes = await runBrowserAction(
        payload.browser,
        `http://127.0.0.1:${MICROVM_CDP_PORT}`,
      );
      return {
        ok: bRes.ok,
        mode: 'microvm',
        action: 'browser_action',
        allowed: true,
        summary: bRes.summary,
        screenshotBase64: bRes.screenshotBase64,
        data: bRes.data ?? bRes.tabs,
        error: bRes.error,
      };
    }

    if (payload.action === 'screenshot') {
      const shot = await captureMicroVmScreenshot();
      logComputerUseAction({
        mode: 'microvm',
        action: 'screenshot',
        allowed: true,
        ok: true,
        resultSummary: `Micro-VM screenshot ${shot.width}x${shot.height}`,
      });
      return {
        ok: true,
        mode: 'microvm',
        action: 'screenshot',
        allowed: true,
        summary: `Captured Micro-VM screenshot (${shot.width}x${shot.height})`,
        screenshotBase64: shot.base64Png,
        data: { width: shot.width, height: shot.height },
      };
    }

    if (payload.action === 'launch_app') {
      const cmd = payload.appCommand || 'chromium --no-sandbox';
      const execRes = await execInMicroVm(cmd);
      logComputerUseAction({
        mode: 'microvm',
        action: 'launch_app',
        detail: { cmd },
        allowed: true,
        ok: execRes.ok,
        resultSummary: execRes.ok ? `Executed in Micro-VM: ${cmd}` : execRes.stderr,
      });
      return {
        ok: execRes.ok,
        mode: 'microvm',
        action: 'launch_app',
        allowed: true,
        summary: execRes.ok ? `Launched in Micro-VM: ${cmd}` : undefined,
        data: execRes,
        error: execRes.ok ? undefined : execRes.stderr || 'Micro-VM exec failed',
      };
    }

    if (
      payload.action === 'click' ||
      payload.action === 'double_click' ||
      payload.action === 'move' ||
      payload.action === 'type' ||
      payload.action === 'key' ||
      payload.action === 'scroll'
    ) {
      const inputRes = await sendMicroVmInput({
        type: payload.action,
        x: payload.x,
        y: payload.y,
        text: payload.text,
        key: payload.key,
        deltaY: payload.deltaY,
      });
      logComputerUseAction({
        mode: 'microvm',
        action: payload.action,
        detail: { x: payload.x, y: payload.y, key: payload.key },
        allowed: true,
        ok: inputRes.ok,
        resultSummary: inputRes.detail || inputRes.action,
      });
      return {
        ok: inputRes.ok,
        mode: 'microvm',
        action: payload.action,
        allowed: true,
        summary: `Micro-VM ${payload.action}${inputRes.detail ? ` (${inputRes.detail})` : ''}`,
      };
    }

    return {
      ok: false,
      mode: 'microvm',
      action: payload.action,
      allowed: true,
      statusCode: 400,
      error: `Action '${payload.action}' is not supported in microvm mode`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logComputerUseAction({
      mode: 'microvm',
      action: payload.action,
      allowed: true,
      ok: false,
      resultSummary: msg,
    });
    return {
      ok: false,
      mode: 'microvm',
      action: payload.action,
      allowed: true,
      statusCode: 500,
      error: msg,
    };
  }
}
