const NATIVE_HOST_NAME = 'sh.anvaya.mark_bridge';
const V = globalThis.MarkZenBridgeValidation;
if (!V) throw new Error('MarkZenBridgeValidation missing; refusing to run unvalidated bridge');

let port = null;
let bridgeConnected = false;
let lastError = '';
let reconnectTimer = null;
let reconnectAttempts = 0;
let helloInFlight = false;
let helloQueued = false;

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(2500 * Math.pow(2, reconnectAttempts), 15000);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNativeBridge();
  }, delay);
}

function noteDisconnected(message) {
  bridgeConnected = false;
  lastError = V.scrubSecretsFromText(message || 'Disconnected', []);
  port = null;
  scheduleReconnect();
}

function connectNativeBridge() {
  if (port) return;
  let candidate;
  try {
    candidate = browser.runtime.connectNative(NATIVE_HOST_NAME);
  } catch (err) {
    noteDisconnected(String(err && err.message ? err.message : err));
    return;
  }
  port = candidate;
  bridgeConnected = true;
  lastError = '';

  port.onMessage.addListener((msg) => {
    void handleNativeCommand(msg);
  });

  port.onDisconnect.addListener((p) => {
    if (port !== p) return; // stale port already replaced
    let message = 'Disconnected';
    try { message = p?.error?.message || browser.runtime.lastError?.message || message; } catch { /* ignore */ }
    noteDisconnected(message);
  });

  void sendHelloTabs();
}

async function sendHelloTabs() {
  if (!port) return;
  if (helloInFlight) { helloQueued = true; return; }
  helloInFlight = true;
  try {
    const tabs = await browser.tabs.query({});
    if (!port) return;
    const helloTabs = tabs
      .map((t) => V.sanitizeTab(t))
      .filter((t) => t.url && !t.url.startsWith('about:'));
    try {
      port.postMessage({ type: 'hello', browser: 'zen', tabs: helloTabs });
      reconnectAttempts = 0;
    } catch {
      noteDisconnected('Bridge disconnected while sending tab list');
    }
  } catch {
    // Ignore startup tab read failure; next tab update retries.
  } finally {
    helloInFlight = false;
    if (helloQueued) { helloQueued = false; void sendHelloTabs(); }
  }
}

// Replies go ONLY over the native-messaging port. There is deliberately no
// HTTP fallback: the old unauthenticated loopback reply endpoint let any
// local process spoof a result (including synced cookies) by guessing a
// reqId, and it disguised a dead bridge as a delivered reply. If the port
// is gone, the caller gets an honest { ok:false } locally (popup) / Mark
// sees the existing request time out instead of a forged success.
function sendResponse(reqId, result) {
  if (!port) {
    bridgeConnected = false;
    lastError = 'Bridge disconnected; response not delivered';
    return false;
  }
  try {
    port.postMessage({ type: 'response', reqId: reqId, result: result });
    return true;
  } catch {
    noteDisconnected('Bridge disconnected while sending response');
    return false;
  }
}

async function pickTargetTab(tabId) {
  // A named tab that no longer exists fails closed. Falling back to the
  // active/first tab here is how a fill or blind-fill lands on the wrong
  // logged-in page, so the fallback below is only for unnamed commands
  // (the server's blind_fill path sends no tabId and relies on it).
  if (tabId) {
    const numeric = Number(tabId);
    const t = Number.isFinite(numeric) ? await browser.tabs.get(numeric).catch(() => null) : null;
    if (!t || t.id == null) throw new Error('Tab not found');
    return t;
  }
  const active = await browser.tabs.query({ active: true, currentWindow: true });
  if (active[0] && /^https?:/i.test(active[0].url || '')) return active[0];
  const all = await browser.tabs.query({});
  const firstHttp = all.find((t) => t.url && /^https?:/i.test(t.url));
  if (firstHttp) return firstHttp;
  throw new Error('No accessible Zen browser tab');
}

async function handleNativeCommand(msg) {
  const checked = V.validateCommandMessage(msg);
  if (!checked.ok) {
    const result = { ok: false, error: checked.error || 'Invalid bridge command' };
    if (checked.reqId) sendResponse(checked.reqId, result);
    return result;
  }
  const reqId = checked.reqId;
  const action = checked.action;
  const payload = checked.payload;
  const secrets = V.collectPayloadSecrets(payload);

  const reply = (result) => {
    // A result that never reached the native port must not read as
    // delivered locally either (popup sync keys off this return value).
    if (!sendResponse(reqId, result)) {
      return { ...result, ok: false, error: result?.error || 'Bridge disconnected; response not delivered' };
    }
    return result;
  };

  try {
    if (action === 'list_tabs') {
      const tabs = await browser.tabs.query({});
      return reply({
        ok: true,
        action: 'list_tabs',
        tabs: tabs.map((t) => V.sanitizeTab(t)),
      });
    }

    if (action === 'open_tab') {
      const created = await browser.tabs.create({ url: payload.url || 'about:blank', active: true });
      return reply({
        ok: true,
        action: 'open_tab',
        tab: { id: String(created.id), title: (created.title || '').slice(0, 512), url: V.sanitizeTabUrl(created.url || payload.url || '') },
      });
    }

    if (action === 'focus_tab') {
      const tab = await pickTargetTab(payload.tabId);
      await browser.tabs.update(tab.id, { active: true });
      if (tab.windowId != null) await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
      return reply({ ok: true, action: 'focus_tab', url: V.sanitizeTabUrl(tab.url), title: (tab.title || '').slice(0, 512) });
    }

    const tab = await pickTargetTab(payload.tabId);
    if (!tab || tab.id == null) throw new Error('No accessible Zen browser tab');

    if (action === 'navigate') {
      await browser.tabs.update(tab.id, { url: payload.url });
      await new Promise((r) => setTimeout(r, 900));
      const refreshed = await browser.tabs.get(tab.id);
      return reply({
        ok: true,
        action: 'navigate',
        url: V.sanitizeTabUrl(refreshed.url),
        title: (refreshed.title || '').slice(0, 512),
      });
    }

    if (action === 'screenshot') {
      if (tab.windowId == null) throw new Error('Screenshot tab has no window');
      const dataUrl = await browser.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 82 });
      if (!/^data:image\//.test(dataUrl || '')) throw new Error('Screenshot capture failed');
      const b64 = dataUrl.replace(/^data:image\/[^;]+;base64,/, '');
      return reply({
        ok: true,
        action: 'screenshot',
        url: V.sanitizeTabUrl(tab.url),
        title: (tab.title || '').slice(0, 512),
        screenshotBase64: b64,
      });
    }

    if (action === 'sync_cookies' || action === 'sync_from_zen') {
      const tabs = await browser.tabs.query({});
      const httpTabs = tabs.filter((t) => t.url && /^https?:/i.test(t.url));
      const origins = [];
      for (const t of httpTabs) {
        try {
          const origin = new URL(t.url).origin;
          if (origin && origin !== 'null' && !origins.includes(origin)) origins.push(origin);
        } catch { /* skip unparseable tab URL */ }
      }
      const cookies = [];
      for (const origin of origins.slice(0, 24)) {
        if (cookies.length >= 500) break;
        const list = await browser.cookies.getAll({ url: origin }).catch(() => []);
        for (const c of list) {
          if (cookies.length >= 500) break;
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
      return reply({
        ok: true,
        action: 'sync_from_zen',
        tabs: httpTabs.map((t) => V.sanitizeTab(t)),
        origins: origins,
        cookies: cookies,
      });
    }

    if (action === 'extract_page_summary' || action === 'aria_snapshot') {
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const text = (document.body?.innerText || '').slice(0, 3500);
          const interactive = Array.from(
            document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="textbox"]')
          )
            .filter((el) => !(el instanceof HTMLInputElement && el.type === 'password'))
            .slice(0, 80)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              role: el.getAttribute('role') || el.getAttribute('type') || undefined,
              name: (el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('placeholder') || (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? '' : el.textContent) || '')
                .trim()
                .slice(0, 80),
              id: el.id || undefined,
            }));
          return { title: document.title, url: window.location.href, excerpt: text, interactive };
        },
      });
      const res = exec?.[0]?.result || {};
      const safeData = { ...res, url: V.sanitizeTabUrl(res.url || tab.url), title: String(res.title || tab.title || '').slice(0, 512) };
      return reply({ ok: true, action: action, url: safeData.url, title: safeData.title, data: safeData });
    }

    if (action === 'click_selector') {
      const sel = payload.selector;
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
      return reply({ ok: true, action: action, url: V.sanitizeTabUrl(tab.url), title: (tab.title || '').slice(0, 512), summary: 'Clicked ' + sel + ' in Zen tab' });
    }

    if (action === 'fill_selector') {
      const sel = payload.selector;
      const val = payload.text || '';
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
      // Summary names the selector only — never the filled text/value.
      return reply({ ok: true, action: action, url: V.sanitizeTabUrl(tab.url), title: (tab.title || '').slice(0, 512), summary: 'Filled ' + sel + ' in Zen tab' });
    }

    if (action === 'scroll') {
      const dy = payload.deltaY;
      await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [dy],
        func: (delta) => window.scrollBy({ top: delta, behavior: 'smooth' }),
      });
      return reply({ ok: true, action: action, url: V.sanitizeTabUrl(tab.url), title: (tab.title || '').slice(0, 512), summary: 'Scrolled ' + dy + 'px in Zen tab' });
    }

    if (action === 'blind_fill') {
      const expectedHost = payload.expectedHost;
      const loginId = payload.loginId || '';
      const password = payload.password || '';
      const totpCode = payload.totpCode || '';
      const submit = Boolean(payload.submit);
      const exec = await browser.scripting.executeScript({
        target: { tabId: tab.id },
        args: [expectedHost, loginId, password, totpCode, submit],
        func: (hostBound, userVal, passVal, otpVal, doSubmit) => {
          const host = (window.location.hostname || '').toLowerCase().replace(/^www\./, '');
          // Fail closed even if validation upstream were bypassed: without
          // a bound host we never type a vault secret into a page.
          if (!hostBound || (host !== hostBound && !host.endsWith('.' + hostBound))) {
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
          // Verdict only: field names + origin. Secret values never come back.
          return { ok: filled.length > 0, filledFields: filled, origin: window.location.origin };
        },
      });
      const res = exec?.[0]?.result || { ok: false, error: 'Zen blind fill returned empty' };
      return reply(res);
    }

    throw new Error('Unsupported Zen bridge action');
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const result = { ok: false, action: action, error: V.scrubSecretsFromText(raw, secrets) };
    sendResponse(reqId, result);
    return result;
  }
}

browser.tabs.onUpdated.addListener(() => {
  if (bridgeConnected) void sendHelloTabs();
});
browser.tabs.onRemoved.addListener(() => {
  if (bridgeConnected) void sendHelloTabs();
});

browser.runtime.onMessage.addListener((req) => {
  const checked = V.validateRuntimeMessage(req);
  if (!checked.ok) return false;
  if (checked.type === 'get_status') {
    return Promise.resolve({ connected: bridgeConnected, lastError: lastError });
  }
  if (checked.type === 'sync_now') {
    if (!port || !bridgeConnected) {
      return Promise.resolve({ ok: false, error: 'Bridge disconnected; sync not sent' });
    }
    return handleNativeCommand({ type: 'command', reqId: 'popup-sync', payload: { action: 'sync_from_zen' } })
      .then((r) => ({ ok: r?.ok === true, error: r?.ok === true ? undefined : (r?.error || 'Sync failed') }))
      .catch(() => ({ ok: false, error: 'Sync failed' }));
  }
  return false;
});

connectNativeBridge();