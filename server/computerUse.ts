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
import { getPreferences, logComputerUseAction, updatePreferences } from './db.ts';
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

const PYTHON_BIN =
  process.env.LARK_PYTHON_BIN || '/home/anvaya/.hermes/hermes-agent/venv/bin/python';
const BRIDGE_SCRIPT = path.resolve(process.cwd(), 'lark-backend/computer_use_bridge.py');
const MISE_PLAYWRIGHT_ENTRY =
  '/home/anvaya/.local/share/mise/installs/playwright/latest/node_modules/playwright/index.mjs';
const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const HOST_DISABLED_ERROR =
  'Host computer control is disabled — enable explicit permission in Settings > Computer Use';

let computerUseAborted = false;

export function abortComputerUse(): { aborted: boolean } {
  computerUseAborted = true;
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
  computerUseAborted = false;
  return { aborted: false };
}

export function isComputerUseAborted(): boolean {
  return computerUseAborted;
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
  const python = fs.existsSync(PYTHON_BIN) ? PYTHON_BIN : 'python3';
  const args = [BRIDGE_SCRIPT, '--stdin'];
  if (useCdpFlag) args.push('--cdp');

  return new Promise((resolve, reject) => {
    const child = spawn(python, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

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

let persistentFirefoxContext: any = null;
const LARK_FIREFOX_PROFILE_DIR = path.join(os.homedir(), '.config', 'lark-agent-firefox');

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

export function detectCaptchaText(text: string, htmlSnippet = ''): boolean {
  const combined = `${text}\n${htmlSnippet}`.toLowerCase();
  return (
    combined.includes('verify you are human') ||
    combined.includes('cf-turnstile') ||
    combined.includes('g-recaptcha') ||
    combined.includes('h-captcha') ||
    combined.includes('checking your browser before accessing')
  );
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
}): Promise<BrowserStatus> {
  const port = options?.cdpPort ?? 9222;
  const cdpUrl = `http://127.0.0.1:${port}`;
  const res = await runPythonBridge(
    {
      action: 'launch',
      cdpPort: port,
      url: options?.startUrl,
      userDataDir: options?.userDataDir,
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

export async function runBrowserAction(
  payload: BrowserActionPayload,
  cdpUrlOverride?: string,
): Promise<BrowserActionResult> {
  if (computerUseAborted) {
    return {
      ok: false,
      action: payload.action,
      error: 'Computer Use is paused by Emergency Stop',
    };
  }

  // Sync session tabs & cookies from running Zen Companion Bridge into Lark browser pool
  if (payload.action === 'sync_from_zen') {
    const zenRes = await sendZenCommand({ action: 'sync_from_zen' }, 12000);
    if (zenRes.ok !== true) {
      return {
        ok: false,
        action: 'sync_from_zen',
        error: String(zenRes.error || 'Zen Companion Bridge unreachable'),
      };
    }
    return {
      ok: true,
      action: 'sync_from_zen',
      tabs: Array.isArray(zenRes.tabs) ? (zenRes.tabs as BrowserTabInfo[]) : [],
      summary: `Synced ${zenRes.cookiesSynced ?? 0} cookies across ${zenRes.originsCount ?? 0} origins from Zen Browser`,
      data: zenRes,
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

  const prefs = getPreferences();
  const cdpUrl = normalizeCdpUrl(
    cdpUrlOverride ||
      (payload.engine === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL),
  );

  if (payload.action === 'list_tabs' && payload.engine !== 'lark-firefox') {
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
    let context: any;
    if (payload.engine === 'lark-firefox' && pw.firefox) {
      if (!persistentFirefoxContext) {
        fs.mkdirSync(LARK_FIREFOX_PROFILE_DIR, { recursive: true });
        persistentFirefoxContext = await pw.firefox.launchPersistentContext(LARK_FIREFOX_PROFILE_DIR, {
          headless: false,
          viewport: { width: 1366, height: 860 },
        });
        persistentFirefoxContext.on('close', () => {
          persistentFirefoxContext = null;
        });
      }
      context = persistentFirefoxContext;
    } else {
      browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 6000 });
      shouldCloseBrowser = true;
      const contexts = browser.contexts();
      context = contexts[0] || (await browser.newContext());
    }

    // Apply any user-synced Zen session cookies cleanly into the isolated browser context
    const zenCookies = getSyncedCookiesForPlaywright();
    if (zenCookies.length > 0) {
      await context.addCookies(zenCookies).catch(() => {});
    }

    const pages: any[] = context.pages();
    let page = pages[0];

    if (payload.action === 'list_tabs') {
      const ffTabs: BrowserTabInfo[] = [];
      for (let idx = 0; idx < pages.length; idx++) {
        ffTabs.push({
          id: String(idx),
          title: await pages[idx].title().catch(() => ''),
          url: pages[idx].url(),
        });
      }
      return { ok: true, action: 'list_tabs', tabs: ffTabs, summary: `${ffTabs.length} open Lark Firefox tab(s)` };
    }

    if (payload.action === 'open_tab') {
      page = await context.newPage();
      if (payload.url) {
        await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      }
      const title = await page.title().catch(() => '');
      const url = page.url();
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

    if (!page) {
      page = await context.newPage();
    }

    if (payload.action === 'navigate') {
      if (!payload.url) {
        return { ok: false, action: 'navigate', error: 'url is required' };
      }
      await page.goto(payload.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    }

    // Check for CAPTCHA / anti-bot gates and stop cleanly if encountered
    const pageMeta = await page
      .evaluate(() => ({
        title: document.title || '',
        url: window.location.href || '',
        text: (document.body?.innerText || '').slice(0, 2500),
        html: (document.body?.innerHTML || '').slice(0, 2500),
      }))
      .catch(() => ({ title: '', url: page.url(), text: '', html: '' }));

    if (detectCaptchaText(pageMeta.text, pageMeta.html)) {
      const blocked: BrowserActionResult = {
        ok: false,
        action: payload.action,
        url: pageMeta.url,
        title: pageMeta.title,
        error:
          'Page presents a CAPTCHA or anti-bot verification gate — stopping cleanly for user intervention.',
      };
      logComputerUseAction({
        mode: 'browser-cdp',
        action: payload.action,
        detail: { url: pageMeta.url },
        allowed: true,
        ok: false,
        resultSummary: 'Stopped at CAPTCHA/anti-bot gate',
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
      case 'click_selector':
        if (!payload.selector) {
          return { ok: false, action: 'click_selector', error: 'selector is required' };
        }
        await page.locator(payload.selector).first().click({ timeout: 8000 });
        summary = `Clicked ${payload.selector}`;
        break;
      case 'fill_selector':
        if (!payload.selector) {
          return { ok: false, action: 'fill_selector', error: 'selector is required' };
        }
        await page.locator(payload.selector).first().fill(payload.text ?? '', { timeout: 8000 });
        summary = `Filled ${payload.selector}`;
        break;
      case 'hover_selector':
        if (!payload.selector) {
          return { ok: false, action: 'hover_selector', error: 'selector is required' };
        }
        await page.locator(payload.selector).first().hover({ timeout: 8000 });
        summary = `Hovered ${payload.selector}`;
        break;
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
      case 'scroll':
        await page.mouse.wheel(0, payload.deltaY ?? 400);
        summary = `Scrolled ${payload.deltaY ?? 400}px`;
        break;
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
      detail: { url: pageMeta.url, selector: payload.selector },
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
      data,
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
    browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 6000 });
    const context = browser.contexts()[0];
    const page = context?.pages()?.[0];
    if (!page) {
      return { ok: false, error: 'No active tab open in target browser to receive Vault credentials' };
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
    getBrowserStatus(
      activeMode === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL,
      activeMode === 'microvm' ? 'microvm' : 'browser-cdp',
    ),
  ]);

  return {
    activeMode,
    hostControlAllowed,
    aborted: computerUseAborted,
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

  if (computerUseAborted) {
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
    const bPayload: BrowserActionPayload =
      payload.action === 'browser_action' && payload.browser
        ? payload.browser
        : payload.action === 'screenshot'
          ? { action: 'screenshot' }
          : payload.action === 'key' && payload.key
            ? { action: 'press_key', key: payload.key }
            : payload.action === 'scroll'
              ? { action: 'scroll', deltaY: payload.deltaY }
              : { action: 'list_tabs' };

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
