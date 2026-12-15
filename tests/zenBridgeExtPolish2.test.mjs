import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Round-2 adversarial suite for the Zen bridge extension. Follows
// zenBridgeExtPolish.test.mjs: validation.js is not a module import in the
// extension, so it is loaded into a vm sandbox exactly as shipped, and
// background.js/popup.js (which need a real browser) are source-asserted.
const EXT_DIR = path.resolve(process.cwd(), 'extensions/mark-zen-bridge');
const read = (name) => fs.readFileSync(path.join(EXT_DIR, name), 'utf8');

function loadValidation() {
  const sandbox = { console, URL };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('validation.js'), sandbox, { filename: 'validation.js' });
  return sandbox.MarkZenBridgeValidation;
}

const V = loadValidation();
const cmd = (payload, reqId = 'zen-test-1') => ({ type: 'command', reqId, payload });
const ctrl = (code) => String.fromCharCode(code);
// The 13 actions the bridge supports, in shipped order.
const EXPECTED_ACTIONS = [
  'list_tabs', 'open_tab', 'focus_tab', 'navigate', 'screenshot',
  'sync_cookies', 'sync_from_zen', 'extract_page_summary', 'aria_snapshot',
  'click_selector', 'fill_selector', 'scroll', 'blind_fill',
];

describe('zen bridge round2: action allowlist (exactly 13, no prototype bypass)', () => {
  it('exports exactly 13 unique actions', () => {
    expect(V.ALLOWED_ACTIONS).toEqual(EXPECTED_ACTIONS);
    expect(V.ALLOWED_ACTIONS.length).toBe(13);
    expect(new Set(V.ALLOWED_ACTIONS).size).toBe(13);
  });

  it('accepts each of the 13 with a minimal payload; case variants normalize', () => {
    const minimal = {
      list_tabs: {}, open_tab: {}, focus_tab: {},
      navigate: { url: 'https://example.com/' }, screenshot: {},
      sync_cookies: {}, sync_from_zen: {}, extract_page_summary: {},
      aria_snapshot: {}, click_selector: { selector: '#go' },
      fill_selector: { selector: '#a', text: 'hi' }, scroll: {},
      blind_fill: { expectedHost: 'example.com', password: 'long-enough-secret' },
    };
    let accepted = 0;
    for (const action of EXPECTED_ACTIONS) {
      const r = V.validateCommandMessage(cmd({ action, ...minimal[action] }));
      expect(r.ok, action).toBe(true);
      expect(r.action).toBe(action);
      accepted += 1;
    }
    expect(accepted).toBe(13);
    const upper = V.validateCommandMessage(cmd({ action: 'LIST_TABS' }));
    expect(upper.ok).toBe(true);
    expect(upper.action).toBe('list_tabs');
  });

  it('rejects Object.prototype-inherited action names (constructor/__proto__ bypass)', () => {
    // A plain {} allowlist-set inherits these names, so a lookup-only check
    // used to accept 'constructor' and '__proto__' as valid actions.
    for (const action of [
      'constructor', 'Constructor', 'CONSTRUCTOR', '__proto__', '__PROTO__',
      'prototype', 'toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf',
      'propertyIsEnumerable', 'toLocaleString', '__defineGetter__',
      '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
    ]) {
      const r = V.validateCommandMessage(cmd({ action }));
      expect(r.ok, action).toBe(false);
      expect(r.error).toBe('Unsupported bridge action');
      expect(r.reqId).toBe('zen-test-1');
      expect(r.payload).toBeUndefined();
    }
    // Whitespace-padded valid names stay rejected (no trim-then-accept).
    for (const action of [' list_tabs', 'list_tabs ', 'list_tabs\u0000']) {
      expect(V.validateCommandMessage(cmd({ action })).ok).toBe(false);
    }
  });

  it('mutating the exported ALLOWED_ACTIONS copy cannot enable new actions', () => {
    const origLen = V.ALLOWED_ACTIONS.length;
    V.ALLOWED_ACTIONS.push('evil_action', 'constructor');
    try {
      const secret = 'do-not-echo-this-secret';
      const r = V.validateCommandMessage(cmd({ action: 'constructor', tabId: '1', password: secret }));
      expect(r.ok).toBe(false);
      expect(r.error).not.toContain(secret);
      expect(V.validateCommandMessage(cmd({ action: 'evil_action' })).ok).toBe(false);
    } finally {
      V.ALLOWED_ACTIONS.length = origLen;
    }
    expect(V.ALLOWED_ACTIONS.length).toBe(13);
  });
});

describe('zen bridge round2: prototype pollution payloads', () => {
  it('drops __proto__/constructor/prototype keys and never pollutes Object.prototype', () => {
    const cases = [
      '{"action":"list_tabs","__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}',
      '{"action":"fill_selector","selector":"#a","text":"hi","__proto__":{"polluted":true},"prototype":{"polluted":true}}',
      '{"action":"blind_fill","expectedHost":"example.com","password":"longenoughsecret","__proto__":{"polluted":true}}',
      '{"action":"navigate","url":"https://example.com/","__proto__":{"polluted":true}}',
    ];
    for (const raw of cases) {
      const r = V.validateCommandMessage(cmd(JSON.parse(raw)));
      expect(r.ok).toBe(true);
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        expect(Object.prototype.hasOwnProperty.call(r.payload, key), key).toBe(false);
      }
      // Validation runs in a vm realm: its Object.prototype differs from the
      // host one, so check the payload's own (vm-realm) prototype too.
      expect(Object.getPrototypeOf(r.payload)).toEqual(Object.prototype);
      expect(Object.getPrototypeOf(r.payload).polluted).toBeUndefined();
      expect(Object.prototype.polluted).toBeUndefined();
      expect({}.polluted).toBeUndefined();
    }
    delete Object.prototype.polluted;
  });

  it('an __proto__ key on the envelope itself is ignored and harmless', () => {
    const msg = JSON.parse('{"type":"command","reqId":"zen-test-1","payload":{"action":"list_tabs"},"__proto__":{"polluted":true}}');
    const r = V.validateCommandMessage(msg);
    expect(r.ok).toBe(true);
    expect(r.payload).toEqual({});
    expect(Object.prototype.polluted).toBeUndefined();
    delete Object.prototype.polluted;
  });
});

describe('zen bridge round2: reqId boundaries (<=128 chars)', () => {
  it('accepts 1-char, 128-char, and full-charset ids', () => {
    expect(V.MAX_REQ_ID_LENGTH).toBe(128);
    const full = 'A' + 'b._:-9'.repeat(30); // 1 + 180 -> trimmed below to 128
    for (const id of ['a', 'Z', '0', 'a'.repeat(128), full.slice(0, 128), 'zen-m3abc-1234_x.y:z']) {
      expect(V.validateCommandMessage(cmd({ action: 'list_tabs' }, id)).ok, id).toBe(true);
    }
    expect(full.slice(0, 128).length).toBe(128);
  });

  it('rejects oversized, control-bearing, punct-led, and non-string reqIds with no reply channel', () => {
    const bad = [
      '', 'a'.repeat(129), 'a'.repeat(128) + '\n', 'abc\n', 'abc\r', 'abc\t',
      'abc' + ctrl(0), 'abc' + ctrl(31), 'abc' + ctrl(127),
      ' abc', 'abc ', '-abc', '_abc', '.abc', ':abc', 'ab/c', 'ab\\c', 'ab@c',
      'ab c', 'éabc', 42, null, {}, [], true,
    ];
    for (const id of bad) {
      const r = V.validateCommandMessage(cmd({ action: 'list_tabs' }, id));
      expect(r.ok, String(id)).toBe(false);
      expect(r.reqId).toBeNull();
      expect(r.error).toBe('reqId is invalid');
    }
    // A missing reqId field (not just undefined via a helper) is also rejected.
    const missing = V.validateCommandMessage({ type: 'command', payload: { action: 'list_tabs' } });
    expect(missing.ok).toBe(false);
    expect(missing.reqId).toBeNull();
  });
});

describe('zen bridge round2: open_tab/navigate URL adversarial table', () => {
  it('navigate rejects dangerous schemes and malformed targets', () => {
    for (const url of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>',
      'file:///etc/passwd', 'blob:https://x/1', 'chrome://settings', 'vbscript:msgbox',
      'about:config', 'about:blank', '//evil.example/path', 'https://',
      'http://exam ple.com/', 'https://exam' + ctrl(0) + 'ple.com/',
      '', '   ', 42, null, undefined, {}, 'https://example.com/' + 'a'.repeat(2100),
    ]) {
      const r = V.validateCommandMessage(cmd({ action: 'navigate', url }));
      expect(r.ok, String(url).slice(0, 40)).toBe(false);
    }
  });

  it('open_tab accepts only http(s) or exact about:blank (trimmed), rejects everything else', () => {
    expect(V.validateCommandMessage(cmd({ action: 'open_tab' })).payload.url).toBe('about:blank');
    expect(V.validateCommandMessage(cmd({ action: 'open_tab', url: 'about:blank' })).payload.url).toBe('about:blank');
    expect(V.validateCommandMessage(cmd({ action: 'open_tab', url: '  about:blank  ' })).payload.url).toBe('about:blank');
    for (const url of [
      'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd',
      'about:config', 'about:blank#frag', 'blob:https://x/1', 'chrome://settings',
      0, false, {}, [],
    ]) {
      expect(V.validateCommandMessage(cmd({ action: 'open_tab', url })).ok, String(url)).toBe(false);
    }
  });

  it('strips userinfo and reports the truthful host after stripping', () => {
    const table = [
      ['https://user:hunter2@example.com/a', 'https://example.com/a'],
      ['https://user@example.com/', 'https://example.com/'],
      ['https://:hunter2@example.com/', 'https://example.com/'],
      ['https://user:p%40ss@example.com/', 'https://example.com/'],
      ['HTTPS://User:Hunter2@EXAMPLE.COM/Path', 'https://example.com/Path'],
      // The real destination is evil.example; the cleaned URL says so.
      ['https://example.com:443@evil.example/', 'https://evil.example/'],
      ['https://example.com%09@evil.example/', 'https://evil.example/'],
      // WHATWG normalization: scheme-relative shorthand gains https://
      ['https:example.com', 'https://example.com/'],
    ];
    for (const [input, expected] of table) {
      const r = V.validateCommandMessage(cmd({ action: 'open_tab', url: input }));
      expect(r.ok, input).toBe(true);
      expect(r.payload.url).toBe(expected);
      expect(r.payload.url).not.toContain('hunter2');
      expect(r.payload.url.toLowerCase()).not.toContain('user:');
    }
  });
});

describe('zen bridge round2: sanitizeTabUrl userinfo on every scheme', () => {
  it('strips authority userinfo for ftp/ws/wss/custom/file/view-source/IPv6', () => {
    const table = [
      ['ftp://user:hunter2@ftp.example.com/f', 'ftp://ftp.example.com/f'],
      ['ws://user:hunter2@socket.example.com/', 'ws://socket.example.com/'],
      ['wss://token123@socket.example.com/', 'wss://socket.example.com/'],
      ['custom://user:hunter2@host.example/p', 'custom://host.example/p'],
      ['file://user:hunter2@host.example/path', 'file://host.example/path'],
      ['https://user:hunter2@[::1]/x', 'https://[::1]/x'],
      ['view-source:https://user:hunter2@example.com/', 'view-source:https://example.com/'],
      ['view-source:ftp://user:hunter2@ftp.example.com/f', 'view-source:ftp://ftp.example.com/f'],
    ];
    for (const [input, expected] of table) {
      const out = V.sanitizeTabUrl(input);
      expect(out, input).toBe(expected);
      expect(out).not.toContain('hunter2');
      expect(out).not.toContain('token123');
    }
  });

  it('preserves opaque non-hierarchical tab URLs but strips ALL control chars', () => {
    expect(V.sanitizeTabUrl('about:blank')).toBe('about:blank');
    expect(V.sanitizeTabUrl('moz-extension://abc/page.html?x=1')).toBe('moz-extension://abc/page.html?x=1');
    const dirty = 'data:text/html,a' + ctrl(0) + 'b' + ctrl(1) + 'c' + ctrl(2);
    expect(V.sanitizeTabUrl(dirty)).toBe('data:text/html,abc');
    expect(V.sanitizeTabUrl(42)).toBe('');
    expect(V.sanitizeTabUrl(null)).toBe('');
  });

  it('sanitizeTab strips every control char from titles (not just the first) and userinfo from urls', () => {
    const title = 'a' + ctrl(0) + 'b' + ctrl(1) + 'c' + ctrl(2) + 'd' + ctrl(127) + 'e\nf\rg\th';
    const t = V.sanitizeTab({ id: 7, title, url: 'ftp://user:hunter2@ftp.example.com/f', active: true });
    expect(t.title).toBe('abcdefgh');
    expect(t.url).toBe('ftp://ftp.example.com/f');
    expect(t.url).not.toContain('hunter2');
  });
});

describe('zen bridge round2: blind_fill host binding fails closed', () => {
  const secret = 'correct horse battery staple';

  it('validation refuses missing/trickery expectedHost values and never echoes the secret', () => {
    for (const bad of [
      undefined, null, '', '   ', 'https://example.com', 'https://example.com/path',
      'example.com/path', 'example.com:443', 'user@example.com',
      'user:hunter2@example.com', '//example.com', 'exam ple.com',
      'exam_ple.com', '-example.com', 'example-.com', 'example.com-',
      'exa..com', '.example.com', 'example.com..', '*.example.com',
      '[::1]', 'exam' + ctrl(0) + 'ple.com', 42, {}, [],
    ]) {
      const r = V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: bad, password: secret }));
      expect(r.ok, String(bad)).toBe(false);
      expect(r.error).not.toContain(secret);
    }
  });

  it('normalizes legitimate hosts (case, www., trailing dot) and keeps subdomains/LAN/IP hosts', () => {
    const table = [
      ['Example.COM', 'example.com'],
      ['www.example.com', 'example.com'],
      ['www.example.com.', 'example.com'],
      ['  example.com  ', 'example.com'],
      ['sub.example.co.uk', 'sub.example.co.uk'],
      ['localhost', 'localhost'],
      ['127.0.0.1', '127.0.0.1'],
    ];
    for (const [input, expected] of table) {
      const r = V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: input, password: secret }));
      expect(r.ok, input).toBe(true);
      expect(r.payload.expectedHost).toBe(expected);
    }
  });

  it('requires a secret field within caps and a strictly boolean submit', () => {
    expect(V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com' })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com', totpCode: '1'.repeat(65) })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com', password: 'x'.repeat(1025) })).ok).toBe(false);
    for (const submit of ['true', 1, {}, []]) {
      const r = V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com', password: secret, submit }));
      expect(r.ok, String(submit)).toBe(false);
      expect(r.error).not.toContain(secret);
    }
  });
});

describe('zen bridge round2: secret scrubbing in errors sent over the port', () => {
  const phrase = 'correct horse battery';

  it('redacts literal, percent-encoded, lowercase-hex, and plus-form secret spellings', () => {
    const cases = [
      ['boom ' + phrase + ' end', phrase],
      ['boom correct%20horse%20battery end', phrase],
      ['boom correct+horse+battery end', phrase],
      ['err p%40ss%3Aword%2Fwith end', 'p@ss:word/with'],
      ['err p%40ss%3aword%2fwith end', 'p@ss:word/with'],
      ['err p@ss:word/with end', 'p@ss:word/with'],
    ];
    for (const [text, sec] of cases) {
      const out = V.scrubSecretsFromText(text, [sec]);
      expect(out, text).not.toContain(sec);
      expect(out).not.toContain(encodeURIComponent(sec));
      expect(out).toContain('[redacted]');
    }
  });

  it('redacts scheme-relative, https, view-source-nested, and token-only userinfo; preserves ordinary text', () => {
    const redacted = V.scrubSecretsFromText('fail at //user:hunter2@evil.example/path end', []);
    expect(redacted).not.toContain('hunter2');
    expect(redacted).toContain('//[redacted]@evil.example');
    expect(V.scrubSecretsFromText('at https://user:hunter2@example.com/', [])).not.toContain('hunter2');
    expect(V.scrubSecretsFromText('open view-source:https://user:hunter2@example.com/', [])).not.toContain('hunter2');
    expect(V.scrubSecretsFromText('at https://SECRETTOKEN123@example.com/', [])).not.toContain('SECRETTOKEN123');
    // Ordinary error text is not mangled.
    expect(V.scrubSecretsFromText('Element not found', ['longenoughsecret'])).toBe('Element not found');
    expect(V.scrubSecretsFromText('failed at 12:30@x', [])).toBe('failed at 12:30@x');
    expect(V.scrubSecretsFromText('a cat', ['a'])).toBe('a cat');
    // Output stays capped at 500 chars.
    expect(V.scrubSecretsFromText('x'.repeat(600), []).length).toBe(500);
  });

  it('collectPayloadSecrets surfaces only >=4-char string secret fields (documented threshold)', () => {
    expect(V.collectPayloadSecrets({ password: 'abc', loginId: 'ab', totpCode: '123456', text: 'xy' }))
      .toEqual(['123456']);
    expect(V.collectPayloadSecrets({ password: phrase, text: 'typed text here', loginId: 42 }))
      .toEqual([phrase, 'typed text here']);
    expect(V.collectPayloadSecrets(null)).toEqual([]);
    expect(V.collectPayloadSecrets('x')).toEqual([]);
  });
});

describe('zen bridge round2: background/popup/manifest source invariants', () => {
  const bg = read('background.js');
  const popupJs = read('popup.js');

  it('blind_fill re-checks the bound host in-page (fail closed) before typing anything', () => {
    expect(bg).toContain('if (!hostBound');
    expect(bg).toContain("host !== hostBound && !host.endsWith('.' + hostBound)");
    expect(bg).toContain('Origin mismatch inside live Zen page');
    // www. is stripped on both sides so the apex/www pair match exactly.
    expect(bg).toMatch(/replace\(\/\^www\\\.\//);
    // Aria/page summary must not read form-field text content as a label:
    // a textarea's textContent is its default value, which may be secret.
    expect(bg).toContain("el instanceof HTMLTextAreaElement ? '' : el.textContent");
    expect(bg).toContain("el.type === 'password'");
  });

  it('honest delivery: a failed native send cannot read as a delivered popup sync', () => {
    expect(bg).toContain('if (!sendResponse(reqId, result))');
    expect(bg).toContain('Bridge disconnected; response not delivered');
    expect(bg).toContain('if (!port || !bridgeConnected)');
    expect(bg).toContain('ok: r?.ok === true');
    // Errors go through the secret scrubber with the payload secrets.
    expect(bg).toContain('scrubSecretsFromText(raw, secrets)');
  });

  it('has no unauthenticated HTTP reply fallback anywhere (native port only)', () => {
    for (const name of ['background.js', 'popup.js', 'validation.js', 'manifest.json']) {
      const src = read(name);
      for (const needle of ['fetch(', 'XMLHttpRequest', 'WebSocket', '127.0.0.1', 'extension-reply', 'LOCAL_HTTP_FALLBACK', 'http://', 'https://']) {
        expect(src, name + ' contains ' + needle).not.toContain(needle);
      }
    }
    expect(bg).toContain('browser.runtime.connectNative(NATIVE_HOST_NAME)');
    expect(bg).toContain("port.postMessage({ type: 'response'");
  });

  it('popup sync reports the real outcome and uses the verified backoff schedule', () => {
    expect(popupJs).toContain('res.ok === true');
    const okIdx = popupJs.indexOf('res.ok === true');
    const syncedIdx = popupJs.indexOf('Synced to Mark');
    const failedIdx = popupJs.indexOf('Sync failed');
    expect(okIdx).toBeGreaterThan(-1);
    expect(syncedIdx).toBeGreaterThan(okIdx);
    expect(failedIdx).toBeGreaterThan(syncedIdx);
    expect(popupJs).not.toContain('innerHTML');
    expect(popupJs).toContain('createTextNode');
    expect(popupJs).toContain('replaceChildren');
    // Reconnect backoff: 2.5s doubling, capped at 15s, reset after a hello.
    expect(bg).toContain('Math.min(2500 * Math.pow(2, reconnectAttempts), 15000)');
    expect(bg.indexOf('reconnectAttempts += 1')).toBeGreaterThan(bg.indexOf('Math.min(2500'));
    expect(bg).toContain('reconnectAttempts = 0');
    expect(bg).toContain('if (reconnectTimer) return;');
  });

  it('backoff constants in source produce the 2.5s -> 5s -> 10s -> 15s cap sequence', () => {
    // The schedule is not exported, so derive the sequence from the shipped
    // constants/formula in background.js rather than re-typing them.
    const m = bg.match(/Math\.min\((\d+) \* Math\.pow\(2, reconnectAttempts\), (\d+)\)/);
    expect(m).toBeTruthy();
    const base = Number(m[1]);
    const cap = Number(m[2]);
    expect([base, cap]).toEqual([2500, 15000]);
    const seq = [0, 1, 2, 3, 4, 5].map((a) => Math.min(base * Math.pow(2, a), cap));
    expect(seq).toEqual([2500, 5000, 10000, 15000, 15000, 15000]);
  });

  it('manifest requests exactly the 4 permissions the code uses, with no page-facing surface', () => {
    const manifest = JSON.parse(read('manifest.json'));
    expect(manifest.permissions.length).toBe(4);
    expect([...manifest.permissions].sort()).toEqual(['cookies', 'nativeMessaging', 'scripting', 'tabs']);
    // Every requested permission has a call site in background.js.
    expect(bg).toContain('browser.tabs.');
    expect(bg).toContain('browser.scripting.executeScript');
    expect(bg).toContain('browser.cookies.getAll');
    expect(bg).toContain('browser.runtime.connectNative(');
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
    expect(manifest.externally_connectable).toBeUndefined();
    expect(manifest.content_scripts).toBeUndefined();
    expect(manifest.web_accessible_resources).toBeUndefined();
    expect(manifest.background.scripts).toEqual(['validation.js', 'background.js']);
  });
});