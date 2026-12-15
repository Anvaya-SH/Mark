// Mark Zen Bridge — pure message-shape validation (classic script, no imports).
// Loaded before background.js via manifest background.scripts and attach to
// globalThis.MarkZenBridgeValidation; also sets module.exports for Node tests.
// Every native-host / popup message passes through here before the extension
// touches a logged-in Zen tab or any vault secret. Unknown payload keys are
// dropped (never copied), so future fields (e.g. engine) cannot smuggle
// actions, and secret-bearing fields are only ever carried in the validated
// clean payload — never echoed into errors or summaries by this module.
(function (global) {
  'use strict';

  var MAX_REQ_ID_LENGTH = 128;
  var MAX_URL_LENGTH = 2048;
  var MAX_SELECTOR_LENGTH = 512;
  var MAX_FILL_TEXT_LENGTH = 8192;
  var MAX_LOGIN_ID_LENGTH = 512;
  var MAX_PASSWORD_LENGTH = 1024;
  var MAX_TOTP_LENGTH = 64;
  var MAX_HOST_LENGTH = 253;
  var MAX_TITLE_LENGTH = 512;
  var MAX_ERROR_LENGTH = 500;
  var MAX_DELTA_Y = 10000;

  var ALLOWED_ACTIONS = [
    'list_tabs',
    'open_tab',
    'focus_tab',
    'navigate',
    'screenshot',
    'sync_cookies',
    'sync_from_zen',
    'extract_page_summary',
    'aria_snapshot',
    'click_selector',
    'fill_selector',
    'scroll',
    'blind_fill',
  ];
  // Null-prototype set: a plain {} inherits `constructor`/`__proto__` from
  // Object.prototype, which would let those names pass the allowlist check.
  var ALLOWED_ACTION_SET = Object.create(null);
  ALLOWED_ACTIONS.forEach(function (a) { ALLOWED_ACTION_SET[a] = true; });

  var REQ_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  var TAB_ID_RE = /^[0-9]{1,12}$/;
  var HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
  var CONTROL_RE = /[\u0000-\u001f\u007f]/;
  var CONTROL_RE_ALL = new RegExp(CONTROL_RE.source, 'g');

  function isPlainObject(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  }

  function hasControlOrTooLong(value, max) {
    return CONTROL_RE.test(value) || value.length > max;
  }

  // Strict navigation target: http(s) only (+ exact about:blank when allowed).
  // Userinfo is stripped so credentials in a URL never reach tabs or logs.
  function validateHttpUrl(raw, options) {
    var allowAboutBlank = Boolean(options && options.allowAboutBlank);
    if (typeof raw !== 'string') return null;
    var trimmed = raw.trim();
    if (!trimmed || hasControlOrTooLong(trimmed, MAX_URL_LENGTH)) return null;
    if (allowAboutBlank && trimmed === 'about:blank') return 'about:blank';
    var parsed;
    try { parsed = new URL(trimmed); } catch { return null; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    var out = parsed.toString();
    return out.length <= MAX_URL_LENGTH ? out : null;
  }

  // Tab URLs reported back to local Mark: strip userinfo for any scheme
  // with an authority (http/https/ftp/ws/wss/custom...), cap length, but
  // keep non-hierarchical schemes (about:, data:) as opaque capped text so
  // list_tabs does not lose rows the server/UI already expects.
  function sanitizeTabUrl(raw) {
    if (typeof raw !== 'string') return '';
    var trimmed = raw.replace(CONTROL_RE_ALL, '').trim().slice(0, MAX_URL_LENGTH);
    if (!trimmed) return '';
    // view-source: wraps the real URL in its path; clearing userinfo on the
    // outer URL never reaches the inner one, so sanitize the inner URL.
    if (/^view-source:/i.test(trimmed)) {
      var inner = sanitizeTabUrl(trimmed.slice('view-source:'.length));
      return inner ? ('view-source:' + inner).slice(0, MAX_URL_LENGTH) : trimmed;
    }
    try {
      var parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
        return parsed.toString().slice(0, MAX_URL_LENGTH);
      }
    } catch {
      // Unparseable URLs (e.g. file://user:pass@host) still have an
      // authority segment: drop its userinfo instead of passing it raw.
      return trimmed.replace(/(\/\/)[^\s\/@:]+(?::[^\s\/@]*)?@/, '$1').slice(0, MAX_URL_LENGTH);
    }
    return trimmed;
  }

  function sanitizeTab(tab) {
    if (!isPlainObject(tab)) return { id: '', title: '', url: '', active: false };
    return {
      id: String(tab.id == null ? '' : tab.id).slice(0, 32),
      title: String(tab.title || '').replace(CONTROL_RE_ALL, '').slice(0, MAX_TITLE_LENGTH),
      url: sanitizeTabUrl(tab.url),
      active: Boolean(tab.active),
    };
  }

  function normalizeExpectedHost(raw) {
    if (typeof raw !== 'string') return null;
    var host = raw.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
    if (!host || host.length > MAX_HOST_LENGTH || CONTROL_RE.test(host)) return null;
    if (!HOST_RE.test(host)) return null;
    return host;
  }

  // tabId is optional. Absent (undefined/null/'') means "no specific tab".
  // Present-but-malformed is an error: callers must fail closed instead of
  // silently acting on whatever tab happens to be active.
  function validateTabId(raw) {
    if (raw === undefined || raw === null || raw === '') return { present: false, tabId: '' };
    if (typeof raw === 'number') {
      if (!Number.isInteger(raw) || raw < 0 || raw > 999999999999) return { error: 'tabId is invalid' };
      return { present: true, tabId: String(raw) };
    }
    if (typeof raw === 'string' && TAB_ID_RE.test(raw.trim())) {
      return { present: true, tabId: String(Number(raw.trim())) };
    }
    return { error: 'tabId is invalid' };
  }

  function validateSelector(raw) {
    if (typeof raw !== 'string') return null;
    var sel = raw.trim();
    if (!sel || hasControlOrTooLong(sel, MAX_SELECTOR_LENGTH)) return null;
    return sel;
  }

  function validateSecretField(raw, max) {
    if (raw === undefined || raw === null) return { value: '' };
    if (typeof raw !== 'string' || raw.length > max || CONTROL_RE.test(raw.replace(/\n/g, ''))) {
      // Newlines are the only tolerated control char (paste-shaped values);
      // they still never leave the fill action itself.
      if (typeof raw !== 'string' || raw.length > max) return { error: true };
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) return { error: true };
    }
    return { value: raw };
  }

  function collectPayloadSecrets(payload) {
    if (!isPlainObject(payload)) return [];
    return [payload.loginId, payload.password, payload.totpCode, payload.text]
      .filter(function (v) { return typeof v === 'string' && v.length >= 4; });
  }

  // Errors returned to Mark must never echo a secret the command carried,
  // nor URL userinfo. Short strings (<4) are left alone to avoid mangling
  // ordinary error text; real credentials are far longer.
  function scrubSecretsFromText(text, secrets) {
    var out = String(text == null ? '' : text).slice(0, MAX_ERROR_LENGTH);
    (secrets || []).forEach(function (secret) {
      if (typeof secret !== 'string' || secret.length < 4) return;
      // Literal secret plus its URL-encoded spellings: an error or URL that
      // carries the percent-encoded form must not leak it either.
      var variants = [secret];
      try {
        var encoded = encodeURIComponent(secret);
        variants.push(encoded);
        variants.push(encoded.replace(/%[0-9A-F]{2}/g, function (m) { return m.toLowerCase(); }));
      } catch { /* lone surrogates: the literal pass still applies */ }
      if (secret.indexOf(' ') !== -1) variants.push(secret.replace(/ /g, '+'));
      variants.forEach(function (variant) {
        if (variant) out = out.split(variant).join('[redacted]');
      });
    });
    // Scheme-relative userinfo (//user:pass@host) is redacted too.
    out = out.replace(/((?:[a-z][a-z0-9+.-]*:)?\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, '$1[redacted]@');
    return out.slice(0, MAX_ERROR_LENGTH);
  }

  function fail(error, reqId) {
    return { ok: false, reqId: typeof reqId === 'string' ? reqId : null, error: error };
  }

  function validateCommandMessage(msg) {
    if (!isPlainObject(msg)) return fail('Message must be an object');
    if (msg.type !== 'command') return fail('Unsupported message type');
    if (typeof msg.reqId !== 'string' || !REQ_ID_RE.test(msg.reqId)) {
      // No trustworthy reply channel: caller drops this without responding.
      return fail('reqId is invalid');
    }
    var reqId = msg.reqId;
    var payload = msg.payload;
    if (!isPlainObject(payload)) return fail('payload must be an object', reqId);
    if (typeof payload.action !== 'string') return fail('action is required', reqId);
    var action = payload.action.toLowerCase();
    if (!ALLOWED_ACTION_SET[action]) return fail('Unsupported bridge action', reqId);

    var clean = {};
    var tab = validateTabId(payload.tabId);
    if (tab.error) return fail(tab.error, reqId);
    if (tab.present) clean.tabId = tab.tabId;

    if (action === 'open_tab') {
      if (payload.url === undefined || payload.url === null || payload.url === '') {
        clean.url = 'about:blank';
      } else {
        var openUrl = validateHttpUrl(payload.url, { allowAboutBlank: true });
        if (!openUrl) return fail('url must be an http(s) URL or about:blank', reqId);
        clean.url = openUrl;
      }
    } else if (action === 'navigate') {
      var navUrl = validateHttpUrl(payload.url, { allowAboutBlank: false });
      if (!navUrl) return fail('url is required and must be an http(s) URL', reqId);
      clean.url = navUrl;
    }

    if (action === 'click_selector' || action === 'fill_selector') {
      var sel = validateSelector(payload.selector);
      if (!sel) return fail('selector is required and must be a string up to ' + MAX_SELECTOR_LENGTH + ' chars', reqId);
      clean.selector = sel;
    }
    if (action === 'fill_selector') {
      var textField = validateSecretField(
        payload.text === undefined ? '' : payload.text, MAX_FILL_TEXT_LENGTH);
      if (textField.error) return fail('text must be a string up to ' + MAX_FILL_TEXT_LENGTH + ' chars', reqId);
      clean.text = textField.value;
    }

    if (action === 'scroll') {
      var dy = payload.deltaY === undefined || payload.deltaY === null ? 450 : payload.deltaY;
      if (typeof dy !== 'number' || !Number.isFinite(dy)) return fail('deltaY must be a finite number', reqId);
      clean.deltaY = Math.min(MAX_DELTA_Y, Math.max(-MAX_DELTA_Y, dy));
    }

    if (action === 'blind_fill') {
      var expectedHost = normalizeExpectedHost(payload.expectedHost);
      if (!expectedHost) {
        return fail('expectedHost is required and must be a valid hostname for blind_fill', reqId);
      }
      clean.expectedHost = expectedHost;
      var login = validateSecretField(payload.loginId, MAX_LOGIN_ID_LENGTH);
      var password = validateSecretField(payload.password, MAX_PASSWORD_LENGTH);
      var totp = validateSecretField(payload.totpCode, MAX_TOTP_LENGTH);
      if (login.error || password.error || totp.error) {
        return fail('blind_fill secret fields must be strings within length limits', reqId);
      }
      if (!login.value && !password.value && !totp.value) {
        return fail('blind_fill requires at least one secret field', reqId);
      }
      clean.loginId = login.value;
      clean.password = password.value;
      clean.totpCode = totp.value;
      if (payload.submit !== undefined && typeof payload.submit !== 'boolean') {
        return fail('submit must be a boolean', reqId);
      }
      clean.submit = Boolean(payload.submit);
    }

    return { ok: true, reqId: reqId, action: action, payload: clean };
  }

  function validateRuntimeMessage(req) {
    if (!isPlainObject(req) || typeof req.type !== 'string') return { ok: false };
    if (req.type === 'get_status' || req.type === 'sync_now') return { ok: true, type: req.type };
    return { ok: false };
  }

  var api = {
    ALLOWED_ACTIONS: ALLOWED_ACTIONS.slice(),
    MAX_REQ_ID_LENGTH: MAX_REQ_ID_LENGTH,
    MAX_URL_LENGTH: MAX_URL_LENGTH,
    MAX_SELECTOR_LENGTH: MAX_SELECTOR_LENGTH,
    MAX_FILL_TEXT_LENGTH: MAX_FILL_TEXT_LENGTH,
    MAX_DELTA_Y: MAX_DELTA_Y,
    isPlainObject: isPlainObject,
    validateHttpUrl: validateHttpUrl,
    sanitizeTabUrl: sanitizeTabUrl,
    sanitizeTab: sanitizeTab,
    normalizeExpectedHost: normalizeExpectedHost,
    validateTabId: validateTabId,
    validateCommandMessage: validateCommandMessage,
    validateRuntimeMessage: validateRuntimeMessage,
    collectPayloadSecrets: collectPayloadSecrets,
    scrubSecretsFromText: scrubSecretsFromText,
  };

  global.MarkZenBridgeValidation = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);