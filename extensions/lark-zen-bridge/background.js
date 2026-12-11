const NATIVE_HOST_NAME = 'sh.anvaya.lark_bridge';
const LOCAL_HTTP_FALLBACK = 'http://127.0.0.1:3100';

let port = null;
let bridgeConnected = false;
let lastError = '';

function connectNativeBridge() {
  try {
    port = browser.runtime.connectNative(NATIVE_HOST_NAME);
    bridgeConnected = true;
    lastError = '';

    port.onMessage.addListener((msg) => {
      void handleNativeCommand(msg);
    });

    port.onDisconnect.addListener((p) => {
      bridgeConnected = false;
      lastError = p?.error?.message || browser.runtime.lastError?.message || 'Disconnected';
      port = null;
      setTimeout(connectNativeBridge, 2500);
    });

    void sendHelloTabs();
  } catch (err) {
    bridgeConnected = false;
    lastError = String(err);
    port = null;
    setTimeout(connectNativeBridge, 3500);
  }
}

async function sendHelloTabs() {
  if (!port) return;
  try {
    const tabs = await browser.tabs.query({});
    port.postMessage({
      type: 'hello',
      browser: 'zen',
      tabs: tabs
        .filter((t) => t.url && !t.url.startsWith('about:'))
        .map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '', active: Boolean(t.active) })),
    });
  } catch {
    // Ignore startup tab read failure
  }
}

function sendResponse(reqId, result) {
  if (port) {
    try {
      port.postMessage({ type: 'response', reqId, result });
      return;
    } catch {
      // Fallback below
    }
  }
  void fetch(`${LOCAL_HTTP_FALLBACK}/api/zen-bridge/extension-reply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reqId, result }),
  }).catch(() => {});
}

async function pickTargetTab(tabId) {
  if (tabId) {
    const numeric = Number(tabId);
    if (Number.isFinite(numeric)) {
      const t = await browser.tabs.get(numeric).catch(() => null);
      if (t) return t;
    }
  }
  const active = await browser.tabs.query({ active: true, currentWindow: true });
  if (active[0]) return active[0];
  const all = await browser.tabs.query({});
  return all.find((t) => t.url && /^https?:/i.test(t.url)) || all[0] || null;
}

async function handleNativeCommand(msg) {
  if (!msg || msg.type !== 'command' || !msg.reqId) return;
  const { reqId, payload = {} } = msg;
  const action = String(payload.action || '').toLowerCase();

  try {
    if (action === 'list_tabs') {
      const tabs = await browser.tabs.query({});
      sendResponse(reqId, {
        ok: true,
        action: 'list_tabs',
        tabs: tabs.map((t) => ({
          id: String(t.id),
          title: t.title || '',
          url: t.url || '',
          active: Boolean(t.active),
        })),
      });
      return;
    }

    if (action === 'open_tab') {
      const created = await browser.tabs.create({ url: payload.url || 'about:blank', active: true });
      sendResponse(reqId, {
        ok: true,
        action: 'open_tab',
        tab: { id: String(created.id), title: created.title || '', url: created.url || payload.url || '' },
      });
      return;
    }

    if (action === 'focus_tab') {
      const tab = await pickTargetTab(payload.tabId);
      if (!tab) throw new Error('Tab not found');
      await browser.tabs.update(tab.id, { active: true });
      if (tab.windowId) await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
      sendResponse(reqId, { ok: true, action: 'focus_tab', url: tab.url, title: tab.title });
      return;
    }

    const tab = await pickTargetTab(payload.tabId);
    if (!tab || !tab.id) throw new Error('No accessible Zen browser tab');

    if (action === 'navigate') {
      if (!payload.url) throw new Error('url is required');
      await browser.tabs.update(tab.id, { url: payload.url });
      await new Promise((r) => setTimeout(r, 900));
      const refreshed = await browser.tabs.get(tab.id);
      sendResponse(reqId, {
        ok: true,
        action: 'navigate',
        url: refreshed.url,
        title: refreshed.title,
      });
      return;
    }

    if (action === 'screenshot') {
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
      const b64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
      sendResponse(reqId, {
        ok: true,
        action: 'screenshot',
        url: tab.url,
        title: tab.title,
        screenshotBase64: b64,
      });
      return;
    }

    if (action === 'sync_cookies' || action === 'sync_from_zen') {
      const tabs = await browser.tabs.query({});
      const httpTabs = tabs.filter((t) => t.url && /^https?:/i.test(t.url));
      const origins = Array.from(new Set(httpTabs.map((t) => new URL(t.url).origin)));
      const cookies = [];
      for (const origin of origins.slice(0, 24)) {
        const list = await browser.cookies.getAll({ url: origin }).catch(() => []);
        for (const c of list) {
          cookies.push({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || '/',
            secure: Boolean(c.secure),
            httpOnly: Boolean(c.httpOnly),
            sameSite: c.sameSite === 'strict' ? 'Strict' : c.sameSite === 'no_restriction' ? 'None' : 'Lax',
            ...(c.expirationDate ? { expires: Math.floor(c.expirationDate) } : {}),
          });
        }
      }
      sendResponse(reqId, {
        ok: true,
        action: 'sync_from_zen',
        tabs: httpTabs.map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '', active: Boolean(t.active) })),
        origins,
        cookies,
      });
      return;
    }

    if (action === 'extract_page_summary' || action === 'aria_snapshot') {
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const text = (document.body?.innerText || '').slice(0, 3500);
          const interactive = Array.from(
            document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="textbox"]')
          )
            .slice(0, 80)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute('role') || el.getAttribute('type') || undefined,
              name: (el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('placeholder') || el.textContent || '')
                .trim()
                .slice(0, 80),
              id: el.id || undefined,
            }));
          return { title: document.title, url: window.location.href, excerpt: text, interactive };
        },
      });
      const res = exec?.[0]?.result || {};
      sendResponse(reqId, { ok: true, action, url: res.url || tab.url, title: res.title || tab.title, data: res });
      return;
    }

    if (action === 'click_selector') {
      const sel = String(payload.selector || '');
      if (!sel) throw new Error('selector is required');
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [sel],
        func: (selector) => {
          const el = document.querySelector(selector);
          if (!el) return { clicked: false, error: 'Element not found' };
          el.scrollIntoView({ block: 'center', inline: 'center' });
          el.click();
          return { clicked: true };
        },
      });
      const out = exec?.[0]?.result;
      if (!out?.clicked) throw new Error(out?.error || 'Element click failed');
      sendResponse(reqId, { ok: true, action, url: tab.url, title: tab.title, summary: `Clicked ${sel} in Zen tab` });
      return;
    }

    if (action === 'fill_selector') {
      const sel = String(payload.selector || '');
      const val = String(payload.text ?? '');
      if (!sel) throw new Error('selector is required');
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [sel, val],
        func: (selector, value) => {
          const el = document.querySelector(selector);
          if (!el) return { filled: false, error: 'Element not found' };
          el.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter && el instanceof HTMLInputElement) setter.call(el, value);
          else el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { filled: true };
        },
      });
      const out = exec?.[0]?.result;
      if (!out?.filled) throw new Error(out?.error || 'Element fill failed');
      sendResponse(reqId, { ok: true, action, url: tab.url, title: tab.title, summary: `Filled ${sel} in Zen tab` });
      return;
    }

    if (action === 'scroll') {
      const dy = Number(payload.deltaY ?? 450);
      await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [dy],
        func: (delta) => window.scrollBy({ top: delta, behavior: 'smooth' }),
      });
      sendResponse(reqId, { ok: true, action, url: tab.url, title: tab.title, summary: `Scrolled ${dy}px in Zen tab` });
      return;
    }

    if (action === 'blind_fill') {
      const expectedHost = String(payload.expectedHost || '').toLowerCase();
      const loginId = typeof payload.loginId === 'string' ? payload.loginId : '';
      const password = typeof payload.password === 'string' ? payload.password : '';
      const totpCode = typeof payload.totpCode === 'string' ? payload.totpCode : '';
      const submit = Boolean(payload.submit);
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [expectedHost, loginId, password, totpCode, submit],
        func: (hostBound, userVal, passVal, otpVal, doSubmit) => {
          const host = (window.location.hostname || '').toLowerCase().replace(/^www\./, '');
          if (hostBound && host !== hostBound && !host.endsWith('.' + hostBound)) {
            return { ok: false, error: 'Origin mismatch inside live Zen page' };
          }
          const setReactVal = (el, val) => {
            if (!el || !val) return false;
            el.focus();
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter && el instanceof HTMLInputElement) setter.call(el, val);
            else el.value = val;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          };
          const filled = [];
          const userEl =
            document.querySelector('input[autocomplete="username"]') ||
            document.querySelector('input[type="email"]') ||
            document.querySelector('input[name*="email" i], input[name*="user" i], input[name*="login" i]');
          const passEl = document.querySelector('input[type="password"]');
          const otpEl =
            document.querySelector('input[autocomplete="one-time-code"]') ||
            document.querySelector('input[name*="otp" i], input[name*="totp" i], input[name*="code" i]');

          if (userVal && setReactVal(userEl, userVal)) filled.push('login_id');
          if (passVal && setReactVal(passEl, passVal)) filled.push('password');
          if (otpVal && setReactVal(otpEl, otpVal)) filled.push('totp');

          if (doSubmit && filled.length > 0) {
            const form = (passEl || userEl || otpEl)?.closest?.('form');
            const submitBtn = form?.querySelector?.('button[type="submit"], input[type="submit"]');
            if (submitBtn) submitBtn.click();
            else if (form) form.requestSubmit?.();
          }
          return { ok: filled.length > 0, filledFields: filled, origin: window.location.origin };
        },
      });
      const res = exec?.[0]?.result || { ok: false, error: 'Zen blind fill returned empty' };
      sendResponse(reqId, res);
      return;
    }

    throw new Error(`Unsupported Zen bridge action: ${action}`);
  } catch (err) {
    sendResponse(reqId, { ok: false, action, error: err instanceof Error ? err.message : String(err) });
  }
}

browser.tabs.onUpdated.addListener(() => {
  if (bridgeConnected) void sendHelloTabs();
});
browser.tabs.onRemoved.addListener(() => {
  if (bridgeConnected) void sendHelloTabs();
});

browser.runtime.onMessage.addListener((req) => {
  if (req?.type === 'get_status') {
    return Promise.resolve({ connected: bridgeConnected, lastError });
  }
  if (req?.type === 'sync_now') {
    return handleNativeCommand({ type: 'command', reqId: 'popup-sync', payload: { action: 'sync_from_zen' } })
      .then(() => ({ ok: true }));
  }
  return false;
});

connectNativeBridge();
