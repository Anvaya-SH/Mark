import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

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

describe('zen bridge validation: envelope', () => {
  it('loads as a global API with the expected allowlist', () => {
    expect(V).toBeTruthy();
    expect(V.ALLOWED_ACTIONS).toEqual([
      'list_tabs', 'open_tab', 'focus_tab', 'navigate', 'screenshot',
      'sync_cookies', 'sync_from_zen', 'extract_page_summary', 'aria_snapshot',
      'click_selector', 'fill_selector', 'scroll', 'blind_fill',
    ]);
  });

  it('rejects non-objects, arrays, and non-command types', () => {
    for (const bad of [null, undefined, 'x', 42, [], [{ type: 'command' }]]) {
      expect(V.validateCommandMessage(bad).ok).toBe(false);
    }
    expect(V.validateCommandMessage({ type: 'hello', reqId: 'a', payload: {} }).ok).toBe(false);
    expect(V.validateCommandMessage({ type: 'response', reqId: 'a', payload: {} }).ok).toBe(false);
    expect(V.validateCommandMessage({ reqId: 'a', payload: {} }).ok).toBe(false);
  });

  it('rejects unusable reqIds without a reply channel, accepts server-style ids', () => {
    for (const bad of [null, '', 'has space', 'x'.repeat(129), 42, {}, []]) {
      const r = V.validateCommandMessage(cmd({ action: 'list_tabs' }, bad));
      expect(r.ok).toBe(false);
      expect(r.reqId).toBeNull();
    }
    expect(V.validateCommandMessage({ type: 'command', payload: { action: 'list_tabs' } }).reqId).toBeNull();
    expect(V.validateCommandMessage(cmd({ action: 'list_tabs' }, 'zen-m3abc-1234')).ok).toBe(true);
    expect(V.validateCommandMessage(cmd({ action: 'list_tabs' }, 'popup-sync')).ok).toBe(true);
  });

  it('rejects null/array/string payloads but keeps a valid reqId for the error reply', () => {
    for (const bad of [null, [], 'navigate', 7]) {
      const r = V.validateCommandMessage(cmd(bad));
      expect(r.ok).toBe(false);
      expect(r.reqId).toBe('zen-test-1');
    }
    expect(V.validateCommandMessage({ type: 'command', reqId: 'zen-1' }).ok).toBe(false);
  });

  it('rejects unknown actions without echoing the attacker string back', () => {
    const r = V.validateCommandMessage(cmd({ action: 'drop_tables; rm -rf' }));
    expect(r.ok).toBe(false);
    expect(r.error).not.toContain('drop_tables');
    // Actions the extension never supported stay unsupported.
    for (const a of ['press_key', 'hover_selector', 'cursor_click', 'eval']) {
      expect(V.validateCommandMessage(cmd({ action: a })).ok).toBe(false);
    }
    expect(V.validateCommandMessage(cmd({ action: 42 })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({})).ok).toBe(false);
  });

  it('drops unknown payload keys and cannot prototype-pollute via the clean payload', () => {
    const payload = JSON.parse('{"action":"list_tabs","engine":"zen","__proto__":{"polluted":true},"constructor":{"x":1}}');
    const r = V.validateCommandMessage(cmd(payload));
    expect(r.ok).toBe(true);
    expect(r.payload).toEqual({});
    expect({}.polluted).toBeUndefined();
    expect(Object.prototype.polluted).toBeUndefined();
  });
});

describe('zen bridge validation: urls and tabIds', () => {
  it('navigate requires an http(s) url and strips userinfo instead of leaking it', () => {
    const ok = V.validateCommandMessage(cmd({ action: 'navigate', url: 'https://user:hunter2@example.com/path?q=1' }));
    expect(ok.ok).toBe(true);
    expect(ok.payload.url).toBe('https://example.com/path?q=1');
    expect(ok.payload.url).not.toContain('hunter2');
  });

  it('rejects dangerous or oversized navigation schemes', () => {
    for (const url of [
      'javascript:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd',
      'about:config', 'about:blank', 'blob:https://x/1', 'chrome://settings',
      '', '   ', 42, null, 'https://example.com/' + 'a'.repeat(2100),
    ]) {
      expect(V.validateCommandMessage(cmd({ action: 'navigate', url })).ok).toBe(false);
    }
  });

  it('open_tab defaults to about:blank but accepts only http(s)/about:blank explicitly', () => {
    expect(V.validateCommandMessage(cmd({ action: 'open_tab' })).payload.url).toBe('about:blank');
    expect(V.validateCommandMessage(cmd({ action: 'open_tab', url: 'about:blank' })).payload.url).toBe('about:blank');
    expect(V.validateCommandMessage(cmd({ action: 'open_tab', url: 'javascript:alert(1)' })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ action: 'open_tab', url: 'file:///etc/passwd' })).ok).toBe(false);
  });

  it('normalizes numeric tabIds and rejects malformed ones (fail closed, no wrong-tab fallback)', () => {
    expect(V.validateCommandMessage(cmd({ action: 'focus_tab', tabId: '007' })).payload.tabId).toBe('7');
    expect(V.validateCommandMessage(cmd({ action: 'focus_tab', tabId: 42 })).payload.tabId).toBe('42');
    for (const bad of ['abc', '1;drop', -1, 1.5, {}, [], true]) {
      expect(V.validateCommandMessage(cmd({ action: 'focus_tab', tabId: bad })).ok).toBe(false);
    }
    // Absent/empty tabId stays absent (unnamed-command fallback in background).
    expect(V.validateCommandMessage(cmd({ action: 'focus_tab', tabId: '' })).payload.tabId).toBeUndefined();
    expect(V.validateCommandMessage(cmd({ action: 'focus_tab' })).payload.tabId).toBeUndefined();
  });
});

describe('zen bridge validation: selector / fill / scroll', () => {
  it('click and fill require a bounded selector string', () => {
    expect(V.validateCommandMessage(cmd({ action: 'click_selector', selector: '#go' })).ok).toBe(true);
    for (const bad of [undefined, '', '   ', 42, {}, 'x'.repeat(513), '#a\u0000b']) {
      expect(V.validateCommandMessage(cmd({ action: 'click_selector', selector: bad })).ok).toBe(false);
      expect(V.validateCommandMessage(cmd({ action: 'fill_selector', selector: bad, text: 'hi' })).ok).toBe(false);
    }
  });

  it('fill text must be a bounded string; omitted text defaults to empty', () => {
    expect(V.validateCommandMessage(cmd({ action: 'fill_selector', selector: '#a' })).payload.text).toBe('');
    expect(V.validateCommandMessage(cmd({ action: 'fill_selector', selector: '#a', text: 'hello' })).payload.text).toBe('hello');
    expect(V.validateCommandMessage(cmd({ action: 'fill_selector', selector: '#a', text: 42 })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ action: 'fill_selector', selector: '#a', text: 'x'.repeat(8193) })).ok).toBe(false);
  });

  it('scroll deltaY defaults, clamps, and rejects non-numbers', () => {
    expect(V.validateCommandMessage(cmd({ action: 'scroll' })).payload.deltaY).toBe(450);
    expect(V.validateCommandMessage(cmd({ action: 'scroll', deltaY: 999999 })).payload.deltaY).toBe(10000);
    expect(V.validateCommandMessage(cmd({ action: 'scroll', deltaY: -999999 })).payload.deltaY).toBe(-10000);
    for (const bad of ['500', NaN, Infinity, {}, []]) {
      expect(V.validateCommandMessage(cmd({ action: 'scroll', deltaY: bad })).ok).toBe(false);
    }
  });
});

describe('zen bridge validation: blind_fill origin pinning', () => {
  const base = { action: 'blind_fill', password: 'correct horse battery' };

  it('accepts a well-formed origin-pinned command and normalizes the host', () => {
    const r = V.validateCommandMessage(cmd({ ...base, expectedHost: 'WWW.Example.COM.', submit: true }));
    expect(r.ok).toBe(true);
    expect(r.payload.expectedHost).toBe('example.com');
    expect(r.payload.submit).toBe(true);
    expect(r.payload.loginId).toBe('');
  });

  it('fails closed without a valid expectedHost (no typing secrets into any page)', () => {
    for (const bad of [undefined, null, '', '   ', 'https://example.com/path', 'example.com:443', 'user@example.com', 'exam ple.com', '-bad.com', 'a'.repeat(254), 42]) {
      expect(V.validateCommandMessage(cmd({ ...base, expectedHost: bad })).ok).toBe(false);
    }
    expect(V.normalizeExpectedHost('sub.example.co.uk')).toBe('sub.example.co.uk');
    expect(V.normalizeExpectedHost('localhost')).toBe('localhost');
  });

  it('requires at least one secret field, all strings within caps, submit strictly boolean', () => {
    expect(V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com' })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com', loginId: '', password: '', totpCode: '' })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ ...base, expectedHost: 'example.com', password: 1234 })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ ...base, expectedHost: 'example.com', password: 'x'.repeat(1025) })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ ...base, expectedHost: 'example.com', submit: 'yes' })).ok).toBe(false);
    expect(V.validateCommandMessage(cmd({ ...base, expectedHost: 'example.com', loginId: 'a'.repeat(513) })).ok).toBe(false);
    const totpOnly = V.validateCommandMessage(cmd({ action: 'blind_fill', expectedHost: 'example.com', totpCode: '123456' }));
    expect(totpOnly.ok).toBe(true);
    expect(totpOnly.payload.totpCode).toBe('123456');
  });
});

describe('zen bridge validation: no secret echo helpers', () => {
  it('sanitizeTab strips URL userinfo and caps id/title/url', () => {
    const t = V.sanitizeTab({ id: 9, title: 'T'.repeat(900), url: 'https://user:hunter2@example.com/a', active: 1 });
    expect(t.id).toBe('9');
    expect(t.title.length).toBe(512);
    expect(t.url).toBe('https://example.com/a');
    expect(t.active).toBe(true);
    expect(V.sanitizeTab(null)).toEqual({ id: '', title: '', url: '', active: false });
  });

  it('scrubSecretsFromText redacts carried secrets and URL userinfo in errors', () => {
    const out = V.scrubSecretsFromText('boom at https://user:hunter2@example.com/ with correct horse battery', ['correct horse battery']);
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('correct horse');
    expect(out).toContain('[redacted]');
    // Short strings are not scrubbed (would mangle ordinary error text).
    expect(V.scrubSecretsFromText('a cat', ['a'])).toBe('a cat');
  });

  it('collectPayloadSecrets only surfaces string secret fields', () => {
    expect(V.collectPayloadSecrets({ password: 'long-enough-secret', text: 'typed text here', loginId: 42 }))
      .toEqual(['long-enough-secret', 'typed text here']);
    expect(V.collectPayloadSecrets(null)).toEqual([]);
  });

  it('validateRuntimeMessage only allows the two popup commands', () => {
    expect(V.validateRuntimeMessage({ type: 'get_status' })).toEqual({ ok: true, type: 'get_status' });
    expect(V.validateRuntimeMessage({ type: 'sync_now' })).toEqual({ ok: true, type: 'sync_now' });
    for (const bad of [null, [], 'get_status', { type: 42 }, { type: 'get_cookies' }, {}]) {
      expect(V.validateRuntimeMessage(bad).ok).toBe(false);
    }
  });
});

describe('zen bridge extension: manifest permission minimalism + contract', () => {
  const manifest = JSON.parse(read('manifest.json'));

  it('keeps the existing identity/contract and loads validation before background', () => {
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.browser_specific_settings.gecko.id).toBe('mark-bridge@anvaya.sh');
    expect(manifest.background.scripts).toEqual(['validation.js', 'background.js']);
    expect(manifest.action.default_popup).toBe('popup.html');
  });

  it('requests only the permissions the code uses (no storage, no redundant activeTab)', () => {
    expect([...manifest.permissions].sort()).toEqual(['cookies', 'nativeMessaging', 'scripting', 'tabs']);
    expect(manifest.permissions).not.toContain('storage');
    expect(manifest.permissions).not.toContain('activeTab');
    expect(manifest.host_permissions).toEqual(['<all_urls>']);
  });

  it('exposes no externally-connectable surface to web pages', () => {
    expect(manifest.externally_connectable).toBeUndefined();
  });
});

describe('zen bridge extension: background + popup hardening (source invariants)', () => {
  const bg = read('background.js');
  const popupJs = read('popup.js');
  const popupHtml = read('popup.html');

  it('has no unauthenticated HTTP reply fallback (disconnects stay honest)', () => {
    expect(bg).not.toContain('LOCAL_HTTP_FALLBACK');
    expect(bg).not.toContain('127.0.0.1:3100');
    expect(bg).not.toContain('/api/zen-bridge/extension-reply');
    expect(bg).toContain('response not delivered');
  });

  it('validates every native command and fails closed on a named missing tab', () => {
    expect(bg).toContain('validateCommandMessage');
    expect(bg).toContain('Tab not found');
    expect(bg.indexOf('Tab not found')).toBeGreaterThan(bg.indexOf('pickTargetTab'));
  });

  it('blind_fill fails closed in-page when no host is bound', () => {
    expect(bg).toContain('!hostBound');
    expect(bg).toContain('Origin mismatch inside live Zen page');
  });

  it('never echoes filled text/secret values into summaries or errors', () => {
    expect(bg).toContain("summary: 'Filled ' + sel + ' in Zen tab'");
    expect(bg).not.toContain('Filled ${val}');
    expect(bg).toContain('scrubSecretsFromText(raw, secrets)');
    expect(bg).toContain('filledFields: filled');
    // Page-summary extraction must not read password input values/elements.
    expect(bg).toContain("el.type === 'password'");
  });

  it('popup sync reports the real outcome instead of unconditional success', () => {
    expect(bg).not.toContain('then(() => ({ ok: true }))');
    expect(popupJs).toContain('res.ok === true');
    expect(popupJs).toContain('Sync failed');
    expect(popupJs).not.toContain('innerHTML');
    expect(popupHtml).toContain('id="syncResult"');
    expect(popupHtml).toContain("Content-Security-Policy");
    expect(popupHtml).toContain('href="popup.css"');
    expect(popupHtml).not.toContain('<style>');
  });

  it('popup status uses text nodes, not HTML injection', () => {
    expect(popupJs).toContain('createTextNode');
    expect(popupJs).toContain('replaceChildren');
  });
});