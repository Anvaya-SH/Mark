import { randomUUID } from 'node:crypto';
import type { LearnRecordingState, LearnedWorkflowStep, LearnedWorkflowTarget } from '../shared/types.ts';
import { closeMarkBrowser, getLiveMarkPages, getMarkContext, getMarkPage, getActiveMarkPage, markTabId, onMarkPageCreated, selectMarkPage } from './markBrowser.ts';
import { guardMarkPage, markPagePaused } from './markHandoff.ts';
import { noteExternalCursor } from './agentBrowser.ts';
import { isComputerUseAborted } from './computerUse.ts';
import { scrubSensitiveText } from './dlp.ts';

/**
 * Mark Browser "Show it" demonstration recording + semantic replay (/learn).
 *
 * Isolated Playwright-Firefox (Mark Browser) ONLY: this module never touches
 * Chrome/Zen or OS-level input. Recording attaches a gated in-page observer
 * (addInitScript for future pages + exposeFunction + evaluate on existing
 * pages); the observer is inert until recording starts and is switched off
 * on stop/cancel, so a non-recording browser pays no event cost beyond a
 * boolean check. Server-dispatched user input that arrives over the
 * agent-browser preview path is reported through
 * recordUserBrowserActionFallback and de-duplicated against rich DOM events
 * (same kind within ~700ms prefers the semantic DOM target).
 *
 * Secrets are never stored: password/OTP/card-style fields become
 * fill_secret steps with value undefined. CAPTCHA/verification gates are
 * never auto-solved; they become pause_for_verification steps while
 * recording and a clean pause during replay.
 */

type FallbackAction = {
  kind: 'navigate' | 'click' | 'fill' | 'press' | 'scroll' | 'new_tab' | 'tab_switch';
  url?: string;
  x?: number;
  y?: number;
  viewport?: { width: number; height: number };
  text?: string;
  key?: string;
  deltaY?: number;
  tabId?: string;
  sensitive?: boolean;
  secretHint?: string;
};

const DEDUP_WINDOW_MS = 700;
const NAV_DEDUP_WINDOW_MS = 2000;
export const MAX_LEARN_STEPS = 250;
const MAX_EVENTS_PER_SECOND = 25;
const MAX_FIELD_CHARS = 2000;

interface RecorderState {
  active: boolean;
  sessionId: string | null;
  startedAt: number | null;
  tabId: string | null;
  steps: LearnedWorkflowStep[];
  pausedForVerification: boolean;
  error: string | null;
}

function pristineState(): RecorderState {
  return { active: false, sessionId: null, startedAt: null, tabId: null, steps: [], pausedForVerification: false, error: null };
}

let state: RecorderState = pristineState();
let currentPage: any = null;
let primaryPage: any = null;
let rateWindowStartMs = 0;
let rateWindowCount = 0;
let attachedContext: any = null;
let contextPageHandler: ((page: any) => void) | null = null;
let unsubscribePageCreated: (() => void) | null = null;
let replaying = false;
let stepSeq = 0;
const stepSources = new Map<string, 'dom' | 'fallback' | 'note' | 'system'>();
const attachedPages = new Set<any>();
const exposedPages = new WeakSet<object>();
const pagesWithNavListener = new WeakMap<object, (frame: any) => void>();
const contextsWithInitScript = new WeakSet<object>();

// ---------------------------------------------------------------------------
// In-page observer script. Kept as a string so Playwright serialization can
// never leak module closures or TypeScript syntax into the page. It only
// reports while window.__markLearnRecordingActive is true.
// ---------------------------------------------------------------------------

const LEARN_PAGE_SCRIPT = `(() => {
  var SESSION = __MARK_LEARN_SESSION_ID__;
  var w = window;
  if (SESSION) w.__markLearnSessionId = SESSION;
  if (w.__markLearnRecorderInstalled) {
    if (SESSION) w.__markLearnRecordingActive = true;
    return;
  }
  w.__markLearnRecorderInstalled = true;
  if (SESSION) w.__markLearnRecordingActive = true;
  function active() { return !!w.__markLearnRecordingActive; }
  function send(payload) {
    if (!active()) return;
    var sess = w.__markLearnSessionId || SESSION;
    if (!sess) return;
    payload.sessionId = sess;
    payload.mainFrame = (w.top === w);
    payload.frameUrl = w.location.href;
    if (!payload.url) payload.url = w.location.href;
    try {
      var fn = w.__markLearnRecord;
      if (typeof fn === 'function') fn(payload);
    } catch (e) { }
  }
  function cleanText(node) {
    var t = '';
    if (node) t = node.innerText || node.textContent || '';
    t = String(t).slice(0, 2000);
    return String(t).replace(/\\s+/g, ' ').trim().slice(0, 120);
  }
  function escId(id) {
    if (w.CSS && typeof w.CSS.escape === 'function') return w.CSS.escape(id);
    return String(id).replace(/[^a-zA-Z0-9_-]/g, function (c) { return String.fromCharCode(92) + c; });
  }
  function attr(el, name) { try { return el.getAttribute ? String(el.getAttribute(name) || '').slice(0, 2000) : ''; } catch (e) { return ''; } }
  function describe(el) {
    var viewport = { width: w.innerWidth, height: w.innerHeight };
    if (!el || !el.getBoundingClientRect) {
      return { tagName: 'BODY', frameUrl: w.location.href, viewport: viewport };
    }
    var rect = el.getBoundingClientRect();
    var tag = String(el.tagName || '').toUpperCase();
    var type = tag === 'INPUT' ? String(el.type || '') : '';
    var ariaLabel = attr(el, 'aria-label');
    var label = '';
    if (el.labels && el.labels[0]) label = cleanText(el.labels[0]);
    if (!label && el.id && document.querySelector) {
      var lab = document.querySelector('label[for="' + String(el.id).replace(/"/g, '') + '"]');
      if (lab) label = cleanText(lab);
    }
    if (!label && el.closest) { var pl = el.closest('label'); if (pl) label = cleanText(pl); }
    var role = attr(el, 'role').split(' ')[0] || '';
    if (!role) {
      if (tag === 'BUTTON') role = 'button';
      else if (tag === 'INPUT') {
        if (type === 'checkbox') role = 'checkbox';
        else if (type === 'radio') role = 'radio';
        else if (type === 'submit' || type === 'reset' || type === 'button') role = 'button';
        else if (type === 'search') role = 'searchbox';
        else role = 'textbox';
      }
      else if (tag === 'TEXTAREA') role = 'textbox';
      else if (tag === 'SELECT') role = 'combobox';
      else if (tag === 'A') role = attr(el, 'href') ? 'link' : '';
      else if (/^H[1-6]$/.test(tag)) role = 'heading';
    }
    var name = '';
    if (tag === 'INPUT' && (type === 'submit' || type === 'reset' || type === 'button')) name = String(el.value || '');
    if (!name && ariaLabel) name = ariaLabel;
    var labelledBy = attr(el, 'aria-labelledby');
    if (!name && labelledBy) {
      name = labelledBy.split(/\\s+/).map(function (id) { var n = document.getElementById(id); return n ? cleanText(n) : ''; }).join(' ').trim();
    }
    if (!name) name = cleanText(el) || label;
    var testId = attr(el, 'data-testid') || attr(el, 'data-test-id') || attr(el, 'data-cy');
    var selector = '';
    if (el.id) selector = '#' + escId(el.id);
    else if (testId) {
      var testAttr = attr(el, 'data-testid') ? 'data-testid' : (attr(el, 'data-test-id') ? 'data-test-id' : 'data-cy');
      selector = tag.toLowerCase() + '[' + testAttr + '="' + String(testId).replace(/"/g, String.fromCharCode(92) + '"') + '"]';
    } else {
      var parts = []; var node = el;
      while (node && node !== document.body && parts.length < 5) {
        var seg = String(node.tagName || '').toLowerCase();
        if (!seg) break;
        if (node.id) { parts.unshift('#' + escId(node.id)); break; }
        var parent = node.parentElement;
        if (parent) {
          var sibs = [];
          for (var i = 0; i < parent.children.length; i++) if (parent.children[i].tagName === node.tagName) sibs.push(parent.children[i]);
          if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')';
        }
        parts.unshift(seg); node = parent;
      }
      selector = parts.join(' > ');
    }
    var snippet = (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') ? '' : cleanText(el).slice(0, 80);
    return {
      role: role || undefined, name: name || undefined, label: label || undefined,
      placeholder: attr(el, 'placeholder') || undefined,
      testId: testId || undefined, id: el.id || undefined,
      cssSelector: selector || undefined, textSnippet: snippet || undefined,
      tagName: tag || undefined, frameUrl: w.location.href,
      x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2),
      viewport: viewport,
      inputType: type || undefined, autocomplete: attr(el, 'autocomplete') || undefined,
      nameAttr: attr(el, 'name') || undefined,
      ariaLabel: ariaLabel || undefined,
      contentEditable: !!el.isContentEditable
    };
  }
  function isSensitiveEl(el) {
    if (!el) return true;
    var type = String(el.type || '').toLowerCase();
    if (el.tagName === 'INPUT' && type === 'password') return true;
    var ac = attr(el, 'autocomplete').toLowerCase();
    if (/(password|otp|one-time|cc-|\\bpin\\b)/.test(ac)) return true;
    var hintParts = [attr(el, 'name'), el.id || '', attr(el, 'aria-label'), attr(el, 'placeholder'), attr(el, 'data-testid'), attr(el, 'data-test-id'), attr(el, 'data-cy')];
    var lab = '';
    try {
      if (el.labels && el.labels[0]) lab = el.labels[0].innerText || el.labels[0].textContent || '';
      else if (el.id && document.querySelector) { var ln = document.querySelector('label[for="' + String(el.id).replace(/"/g, '') + '"]'); lab = ln ? (ln.innerText || ln.textContent || '') : ''; }
      else if (el.closest) { var lp = el.closest('label'); lab = lp ? (lp.innerText || lp.textContent || '') : ''; }
    } catch (e) { }
    hintParts.push(lab);
    var hint = hintParts.join(' ').toLowerCase().slice(0, 2000);
    return /(password|passcode|passphrase|pass[_ -]?phrase|\\bpin(?:code|pad)?\\b|otp|2fa|mfa|verification|security[_ -]?code|auth[_ -]?code|ssn|cvv|cvc|card|bank|routing|account|expir|secret|token|api[_ -]?key|private[_ -]?key|mnemonic|seed[_ -]?phrase|\\bseed\\b|one[_ -]?time)/.test(hint);
  }
  function isField(el) {
    if (!el || !el.tagName) return false;
    var t = String(el.tagName).toUpperCase();
    if (t === 'TEXTAREA' || t === 'SELECT') return true;
    if (t === 'INPUT') return ['text', 'search', 'email', 'url', 'tel', 'number', 'password', ''].indexOf(String(el.type || '').toLowerCase()) >= 0;
    return !!el.isContentEditable;
  }
  function fieldValue(el) {
    var t = String(el.tagName || '').toUpperCase();
    if (t === 'SELECT') { var o = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null; return o ? String(o.value || o.text || '') : ''; }
    if (el.isContentEditable) return String(el.innerText || '').slice(0, 2000);
    return typeof el.value === 'string' ? el.value.slice(0, 2000) : '';
  }
  var pending = new Map();
  var lastEmitted = new Map();
  function emitFill(el) {
    var v = fieldValue(el);
    if (lastEmitted.get(el) === v) return;
    lastEmitted.set(el, v);
    var kind = String(el.tagName || '').toUpperCase() === 'SELECT' ? 'select' : 'fill';
    send({ kind: kind, value: isSensitiveEl(el) ? undefined : v, target: describe(el) });
  }
  function flushEl(el) { var rec = pending.get(el); if (rec) { clearTimeout(rec.timer); pending.delete(el); } emitFill(el); }
  function flushPending() { var els = Array.from(pending.keys()); for (var i = 0; i < els.length; i++) flushEl(els[i]); }
  w.__markLearnFlush = flushPending;
  document.addEventListener('click', function (e) {
    if (!active()) return;
    send({ kind: 'click', x: e.clientX, y: e.clientY, target: describe(e.target) });
  }, true);
  document.addEventListener('input', function (e) {
    if (!active() || !isField(e.target)) return;
    var el = e.target; var rec = pending.get(el);
    if (!rec) { rec = { timer: 0 }; pending.set(el, rec); }
    clearTimeout(rec.timer);
    rec.timer = setTimeout(function () { pending.delete(el); emitFill(el); }, 450);
  }, true);
  document.addEventListener('change', function (e) {
    if (!active() || !isField(e.target)) return;
    flushEl(e.target);
  }, true);
  document.addEventListener('submit', function (e) {
    if (!active()) return;
    send({ kind: 'submit', target: describe(e.submitter || e.target) });
  }, true);
  document.addEventListener('keydown', function (e) {
    if (!active()) return;
    var k = String(e.key || '');
    if (k !== 'Enter' && k !== 'Tab' && k !== 'Escape') return;
    var prefix = '';
    if (e.ctrlKey || e.metaKey) { if (k !== 'Enter') return; prefix = e.ctrlKey ? 'Control+' : 'Meta+'; }
    else if (e.altKey) return;
    send({ kind: 'press', key: prefix + k, target: describe(document.activeElement || e.target) });
  }, true);
  var wheelTotal = 0, wheelX = 0, wheelY = 0, wheelTimer = 0;
  document.addEventListener('wheel', function (e) {
    if (!active()) return;
    wheelTotal += Number(e.deltaY || 0); wheelX = e.clientX; wheelY = e.clientY;
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(function () { var d = Math.round(wheelTotal); wheelTotal = 0; if (d) send({ kind: 'scroll', deltaY: d, x: wheelX, y: wheelY }); }, 300);
  }, { passive: true });
  if (w.history && !w.__markLearnHistoryPatched) {
    w.__markLearnHistoryPatched = true;
    ['pushState', 'replaceState'].forEach(function (m) {
      var orig = w.history[m];
      if (typeof orig !== 'function') return;
      w.history[m] = function () { var r = orig.apply(this, arguments); send({ kind: 'navigate', url: w.location.href }); return r; };
    });
  }
  w.addEventListener('popstate', function () { send({ kind: 'navigate', url: w.location.href }); });
  w.addEventListener('hashchange', function () { send({ kind: 'navigate', url: w.location.href }); });
})();`;

function buildInstallScript(sessionId: string | null): string {
  return LEARN_PAGE_SCRIPT.split('__MARK_LEARN_SESSION_ID__').join(JSON.stringify(sessionId));
}

// ---------------------------------------------------------------------------
// Scrubbing / sensitivity (server is the authority; the page script is only
// a first line of defence and never sends sensitive values at all).
// ---------------------------------------------------------------------------

const EXTRA_SCRUBS: Array<{ re: RegExp; tag: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, tag: '[REDACTED:AUTH]' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, tag: '[REDACTED:JWT]' },
  { re: /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, tag: '[REDACTED:JWT]' },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, tag: '[REDACTED:API_KEY]' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, tag: '[REDACTED:AWS_KEY]' },
];

function scrubText(value: string): string {
  // Bound before any regex work: oversized fields are sliced first so a
  // hostile page cannot force expensive pattern scans on huge strings.
  let out = scrubSensitiveText(value.slice(0, MAX_FIELD_CHARS));
  for (const { re, tag } of EXTRA_SCRUBS) out = out.replace(re, tag);
  return out;
}

function cleanLabel(value: unknown, max = 120): string {
  if (typeof value !== 'string') return '';
  return scrubText(value.slice(0, MAX_FIELD_CHARS)).replace(/\s+/g, ' ').trim().slice(0, max);
}

function scrubValue(value: unknown, max = MAX_FIELD_CHARS): string {
  if (typeof value !== 'string') return '';
  return scrubText(value.slice(0, MAX_FIELD_CHARS)).slice(0, max);
}

function boundedField(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_FIELD_CHARS) : '';
}

function httpOrigin(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const url = new URL(raw.slice(0, MAX_FIELD_CHARS));
    return /^https?:$/i.test(url.protocol) ? url.origin : '';
  } catch {
    return '';
  }
}

const SENSITIVE_URL_PARAM = /(password|passwd|passcode|pin|secret|token|api[_-]?key|apikey|access[_-]?token|id[_-]?token|code|otp|auth|cvv|cvc|key|session|sig)/i;

function scrubUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = scrubText(raw.trim().slice(0, MAX_FIELD_CHARS));
  try {
    const url = new URL(cleaned);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_URL_PARAM.test(key.slice(0, 200))) { url.searchParams.set(key, '[REDACTED]'); changed = true; }
    }
    if (url.password) { url.password = '[REDACTED]'; changed = true; }
    if (url.username && SENSITIVE_URL_PARAM.test(url.username.slice(0, 200))) { url.username = '[REDACTED]'; changed = true; }
    if (url.hash) {
      const body = url.hash.slice(1);
      if (body.includes('=')) {
        const params = new URLSearchParams(body.slice(0, MAX_FIELD_CHARS));
        let hashChanged = false;
        for (const key of [...params.keys()]) {
          if (SENSITIVE_URL_PARAM.test(key.slice(0, 200))) { params.set(key, '[REDACTED]'); hashChanged = true; }
        }
        if (hashChanged) { url.hash = params.toString(); changed = true; }
      }
      const scrubbedHash = scrubText(url.hash.slice(0, MAX_FIELD_CHARS));
      if (scrubbedHash !== url.hash) { url.hash = scrubbedHash; changed = true; }
    }
    return changed ? url.toString().slice(0, MAX_FIELD_CHARS) : cleaned;
  } catch {
    return cleaned.replace(/([?&#](?:password|passwd|passcode|pin|secret|token|api[_-]?key|apikey|access[_-]?token|id[_-]?token|code|otp|auth|cvv|cvc|key|session|sig)=)[^&\s#]+/gi, '$1[REDACTED]');
  }
}

const SENSITIVE_HINT_RE = /(password|passwd|passphrase|pass[_ -]?phrase|passcode|\bpin(?:code|pad)?\b|otp|2fa|mfa|verification|security[_-]?(?:code)?|auth[_-]?code|ssn|cvv|cvc|card|bank|routing|account|expir|secret|token|api[_ -]?key|private[_ -]?key|mnemonic|seed[_ -]?phrase|\bseed\b|one[_-]?time)/i;

function rawHintText(raw: any): string {
  if (!raw || typeof raw !== 'object') return '';
  return [raw.name, raw.label, raw.placeholder, raw.testId, raw.id, raw.nameAttr, raw.ariaLabel]
    .map((v) => boundedField(v))
    .join(' ')
    .slice(0, MAX_FIELD_CHARS);
}

function isSensitiveRawTarget(raw: any): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const inputType = boundedField(raw.inputType).toLowerCase();
  if (inputType === 'password') return true;
  const autocomplete = boundedField(raw.autocomplete).toLowerCase();
  if (/(password|otp|one-time|cc-|\bpin\b)/.test(autocomplete)) return true;
  // tel/number/contentEditable fields are secret-bearing exactly when
  // their hints say so (PIN pads, verification codes, card numbers...);
  // the hint regex is the authority for every field kind.
  return SENSITIVE_HINT_RE.test(rawHintText(raw));
}

function deriveSecretHint(raw: any): string {
  const inputType = boundedField(raw?.inputType).toLowerCase();
  if (inputType === 'password') return 'password';
  const autocomplete = boundedField(raw?.autocomplete).toLowerCase();
  const hint = [raw?.name, raw?.label, raw?.placeholder, raw?.testId, raw?.id, raw?.nameAttr, raw?.ariaLabel, autocomplete]
    .map((v: unknown) => boundedField(v))
    .join(' ')
    .toLowerCase()
    .slice(0, MAX_FIELD_CHARS);
  if (hint.includes('one-time') || hint.includes('otp')) return 'one-time code';
  if (hint.includes('2fa') || hint.includes('mfa')) return '2FA code';
  if (/\bpin(?:code|pad)?\b/.test(hint)) return 'PIN';
  if (hint.includes('verification') || hint.includes('security code') || hint.includes('security-code') || hint.includes('auth code') || hint.includes('auth-code')) return 'verification code';
  if (hint.includes('ssn')) return 'SSN';
  if (hint.includes('cvv') || hint.includes('cvc')) return 'cvv';
  if (hint.includes('cc-') || hint.includes('card')) return 'card';
  if (hint.includes('expir')) return 'expiry';
  if (hint.includes('routing') || hint.includes('bank') || hint.includes('account')) return 'bank account';
  if (hint.includes('api_key') || hint.includes('api-key') || hint.includes('apikey')) return 'api_key';
  if (hint.includes('passcode')) return 'passcode';
  if (hint.includes('passphrase') || hint.includes('pass phrase') || hint.includes('pass-phrase')) return 'passphrase';
  if (hint.includes('private key') || hint.includes('private-key') || hint.includes('private_key')) return 'private key';
  if (hint.includes('seed phrase') || hint.includes('seed-phrase') || hint.includes('seed_phrase') || /(^|[^a-z])seed([^a-z]|$)/.test(hint) || hint.includes('mnemonic')) return 'seed phrase';
  if (hint.includes('password')) return 'password';
  if (hint.includes('token')) return 'token';
  if (hint.includes('secret')) return 'secret';
  return 'secret';
}

function sanitizeTarget(raw: any): LearnedWorkflowTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: LearnedWorkflowTarget = {};
  const role = cleanLabel(raw.role, 60); if (role) out.role = role;
  const name = cleanLabel(raw.name); if (name) out.name = name;
  const label = cleanLabel(raw.label); if (label) out.label = label;
  const placeholder = cleanLabel(raw.placeholder); if (placeholder) out.placeholder = placeholder;
  const testId = cleanLabel(raw.testId, 120); if (testId) out.testId = testId;
  const id = cleanLabel(raw.id, 120); if (id) out.id = id;
  const cssSelector = cleanLabel(raw.cssSelector, 300); if (cssSelector) out.cssSelector = cssSelector;
  const textSnippet = cleanLabel(raw.textSnippet, 80); if (textSnippet) out.textSnippet = textSnippet;
  const tagName = cleanLabel(raw.tagName, 30); if (tagName) out.tagName = tagName.toUpperCase();
  const frameUrl = scrubUrl(raw.frameUrl); if (frameUrl) out.frameUrl = frameUrl;
  if (typeof raw.x === 'number' && Number.isFinite(raw.x)) out.x = Math.round(raw.x);
  if (typeof raw.y === 'number' && Number.isFinite(raw.y)) out.y = Math.round(raw.y);
  const vp = raw.viewport;
  if (vp && typeof vp.width === 'number' && typeof vp.height === 'number' && vp.width > 0 && vp.height > 0 && Number.isFinite(vp.width) && Number.isFinite(vp.height)) {
    out.viewport = { width: Math.round(vp.width), height: Math.round(vp.height) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function coordsTarget(action: { x?: number; y?: number; viewport?: { width: number; height: number } }): LearnedWorkflowTarget | undefined {
  const target: LearnedWorkflowTarget = {};
  if (typeof action.x === 'number' && Number.isFinite(action.x)) target.x = Math.round(action.x);
  if (typeof action.y === 'number' && Number.isFinite(action.y)) target.y = Math.round(action.y);
  if (action.viewport && action.viewport.width > 0 && action.viewport.height > 0) {
    target.viewport = { width: Math.round(action.viewport.width), height: Math.round(action.viewport.height) };
  }
  return Object.keys(target).length > 0 ? target : undefined;
}

function targetName(target?: LearnedWorkflowTarget): string {
  if (!target) return '';
  return target.name || target.label || target.placeholder || target.textSnippet || target.testId || target.id || target.cssSelector || '';
}

interface StepDraft {
  kind: LearnedWorkflowStep['kind'];
  url?: string;
  value?: string;
  key?: string;
  deltaY?: number;
  tabId?: string;
  secretHint?: string;
  target?: LearnedWorkflowTarget;
  labelOverride?: string;
}

function labelFor(draft: StepDraft): string {
  if (draft.labelOverride) return draft.labelOverride;
  const name = targetName(draft.target);
  switch (draft.kind) {
    case 'navigate': return `Navigate to ${draft.url ?? ''}`;
    case 'click': return name ? `Click "${name}"` : (draft.target?.x !== undefined && draft.target?.y !== undefined ? `Click at ${draft.target.x}, ${draft.target.y}` : 'Click');
    case 'fill': {
      const base = name ? `Fill "${name}"` : 'Fill field';
      return draft.value ? `${base} with "${draft.value.slice(0, 60)}"` : base;
    }
    case 'fill_secret': return `Fill secret (${draft.secretHint ?? 'secret'})`;
    case 'press': return `Press ${draft.key ?? ''}`;
    case 'scroll': return `Scroll ${draft.deltaY !== undefined && draft.deltaY < 0 ? 'up' : 'down'} by ${Math.abs(draft.deltaY ?? 0)}px`;
    case 'select': return `Select "${draft.value ?? ''}"${name ? ` in "${name}"` : ''}`;
    case 'submit': return name ? `Submit "${name}"` : 'Submit form';
    case 'new_tab': return draft.url ? `Open new tab to ${draft.url}` : 'Open a new tab';
    case 'tab_switch': return 'Switch tab';
    case 'pause_for_verification': return 'Pause for verification';
    case 'agent_note': return draft.value ?? 'Note';
    default: return draft.kind;
  }
}

function makeStep(draft: StepDraft): LearnedWorkflowStep {
  const step: LearnedWorkflowStep = {
    id: `learn-step-${++stepSeq}`,
    kind: draft.kind,
    label: labelFor(draft),
    timestamp: Date.now(),
  };
  if (draft.url !== undefined) step.url = draft.url;
  // Secrets never carry a value, even if a caller drafts one by mistake.
  if (draft.kind !== 'fill_secret' && draft.value !== undefined) step.value = draft.value;
  if (draft.key !== undefined) step.key = draft.key;
  if (draft.deltaY !== undefined) step.deltaY = draft.deltaY;
  if (draft.tabId !== undefined) step.tabId = draft.tabId;
  if (draft.secretHint !== undefined) step.secretHint = draft.secretHint;
  if (draft.target !== undefined) step.target = draft.target;
  return step;
}

function isRich(step: LearnedWorkflowStep): boolean {
  if (step.kind === 'fill_secret') return true;
  const t = step.target;
  return Boolean(t && (t.cssSelector || t.testId || t.role || t.id));
}

function sameGroup(a: LearnedWorkflowStep, b: LearnedWorkflowStep): boolean {
  if (a.kind === b.kind) return true;
  const kinds = [a.kind, b.kind];
  if (kinds.includes('fill') && kinds.includes('fill_secret')) return true;
  if (kinds.includes('click') && kinds.includes('submit')) return true;
  if (kinds.includes('submit') && kinds.includes('press')) {
    const press = a.kind === 'press' ? a : b;
    return /(?:^|\+)Enter$/i.test(press.key ?? '');
  }
  return false;
}

function richTargetKey(step: LearnedWorkflowStep): string {
  const t = step.target;
  return t ? (t.cssSelector || t.testId || t.id || '') : '';
}

function allowRecordEvent(): boolean {
  const now = Date.now();
  if (now - rateWindowStartMs >= 1000) {
    rateWindowStartMs = now;
    rateWindowCount = 0;
  }
  if (rateWindowCount >= MAX_EVENTS_PER_SECOND) return false;
  rateWindowCount += 1;
  return true;
}

function atStepCap(): boolean {
  if (state.steps.length >= MAX_LEARN_STEPS) {
    if (!state.error) state.error = 'Learn recording step limit reached (250)';
    return true;
  }
  return false;
}

function appendStep(step: LearnedWorkflowStep, source: 'dom' | 'fallback' | 'note' | 'system'): boolean {
  if (!state.active || replaying) return false;
  const now = step.timestamp ?? Date.now();
  step.timestamp = now;
  const idx = state.steps.length - 1;
  const last = idx >= 0 ? state.steps[idx] : undefined;
  if (last) {
    const dt = Math.abs(now - (last.timestamp ?? now));
    const sameUrlNav = last.kind === 'navigate' && step.kind === 'navigate' && Boolean(last.url) && last.url === step.url;
    // Two rich steps aimed at different elements are separate actions even
    // inside the de-duplication window (e.g. filling two fields quickly);
    // coordinate-only fallbacks have no key and still pair with DOM events.
    const richKeysDiffer = (() => { const a = richTargetKey(last); const b = richTargetKey(step); return Boolean(a && b && a !== b); })();
    if ((dt <= DEDUP_WINDOW_MS && sameGroup(last, step)) || (sameUrlNav && dt <= NAV_DEDUP_WINDOW_MS)) {
      // Never downgrade a recorded secret, and never let a later plain fill
      // overwrite it: the secret version always wins within the window.
      if (last.kind === 'fill_secret' && step.kind !== 'fill_secret' && !richKeysDiffer) return false;
      if (step.kind === 'fill_secret' && !richKeysDiffer) {
        state.steps[idx] = step;
        stepSources.delete(last.id);
        stepSources.set(step.id, source);
        return true;
      }
      if (step.kind === 'submit' && (last.kind === 'click' || last.kind === 'press') && !richKeysDiffer) {
        state.steps[idx] = step;
        stepSources.delete(last.id);
        stepSources.set(step.id, source);
        return true;
      }
      if (source === 'dom' && !isRich(last)) {
        state.steps[idx] = step;
        stepSources.delete(last.id);
        stepSources.set(step.id, source);
        return true;
      }
      if (source === 'fallback' && stepSources.get(last.id) === 'fallback' && !isRich(last)) {
        if (step.kind === 'scroll' && last.kind === 'scroll') {
          last.deltaY = (last.deltaY ?? 0) + (step.deltaY ?? 0);
          last.timestamp = now;
          last.label = labelFor({ kind: 'scroll', deltaY: last.deltaY, target: last.target });
          return true;
        }
        if (step.kind === 'fill' && last.kind === 'fill') {
          last.value = step.value;
          last.timestamp = now;
          last.label = labelFor({ kind: 'fill', value: step.value, target: last.target });
          return true;
        }
        return false;
      }
      if (!richKeysDiffer) return false;
    }
  }
  if (atStepCap()) return false;
  state.steps.push(step);
  stepSources.set(step.id, source);
  return true;
}

function appendPauseForVerification(reason?: string): void {
  if (!state.active || replaying) return;
  state.pausedForVerification = true;
  if (atStepCap()) return;
  const last = state.steps[state.steps.length - 1];
  if (last && last.kind === 'pause_for_verification') return;
  const cleanReason = reason ? cleanLabel(reason, 200) : '';
  const step = makeStep({
    kind: 'pause_for_verification',
    labelOverride: cleanReason ? `Pause for verification: ${cleanReason}` : 'Pause for verification',
  });
  state.steps.push(step);
  stepSources.set(step.id, 'system');
}

async function probeVerification(page: any): Promise<{ paused: boolean; reason?: string }> {
  // Fail closed: any doubt about verification/abort state means paused.
  const unavailable = { paused: true, reason: 'Verification state unavailable' };
  if (!page) return unavailable;
  try {
    if (typeof isComputerUseAborted === 'function' && isComputerUseAborted()) {
      return { paused: true, reason: 'Computer Use is paused by Emergency Stop' };
    }
  } catch {
    return unavailable;
  }
  try {
    if (typeof markPagePaused === 'function' && markPagePaused(page)) {
      return { paused: true, reason: 'Verification required' };
    }
  } catch {
    return unavailable;
  }
  try {
    if (typeof guardMarkPage === 'function') {
      const gate: any = await guardMarkPage(page);
      if (gate && gate.allowed === false) {
        return { paused: true, reason: cleanLabel(typeof gate.message === 'string' ? gate.message : 'Verification required', 200) || 'Verification required' };
      }
      if (gate && gate.allowed === true) return { paused: false };
      return unavailable;
    }
  } catch {
    return unavailable;
  }
  return unavailable;
}

async function checkVerificationForPage(page: any): Promise<void> {
  if (!page || !state.active || replaying) return;
  const probe = await probeVerification(page);
  if (!state.active || replaying) return;
  if (probe.paused) appendPauseForVerification(probe.reason);
  else state.pausedForVerification = false;
}

// ---------------------------------------------------------------------------
// DOM ingestion (in-page observer events)
// ---------------------------------------------------------------------------

const DOM_KINDS = new Set(['click', 'fill', 'fill_secret', 'press', 'scroll', 'select', 'submit', 'navigate', 'new_tab', 'tab_switch', 'pause_for_verification']);
const SPECIAL_PRESS_RE = /^(?:(?:Control|Meta|Alt|Shift)\+)*(Enter|Tab|Escape)$/;

function ingestDomEvent(raw: any, sourcePage?: any): void {
  if (!state.active || replaying) return;
  if (!raw || typeof raw !== 'object') return;
  // Session isolation: a payload without the exact live session id (omitted,
  // empty, or forged for another session) is never ingested.
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  if (!sessionId || !state.sessionId || sessionId !== state.sessionId) return;
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  if (!DOM_KINDS.has(kind)) return;
  if (raw.mainFrame === false) return;

  const rawTarget = raw.target && typeof raw.target === 'object' ? raw.target : undefined;
  const payloadTabId = typeof raw.tabId === 'string' ? raw.tabId : '';
  const isTabStep = kind === 'new_tab' || kind === 'tab_switch';
  if (!isTabStep) {
    // Tab isolation: only the primary recording tab (and the page it is
    // attached to) may contribute content events; background tabs and
    // payloads claiming another tab are ignored.
    if (sourcePage && primaryPage && sourcePage !== primaryPage) return;
    if (payloadTabId && state.tabId && payloadTabId !== state.tabId) return;
    if (sourcePage && payloadTabId && safeTabId(sourcePage) && payloadTabId !== safeTabId(sourcePage)) return;
    if (sourcePage) {
      try {
        if (typeof getActiveMarkPage === 'function') {
          const active = getActiveMarkPage();
          if (active && active !== sourcePage) return;
        }
      } catch {
        return;
      }
    }
    const frameOrigin = httpOrigin(rawTarget?.frameUrl ?? raw.frameUrl);
    if (frameOrigin) {
      const pageOrigin = httpOrigin(sourcePage ? safePageUrl(sourcePage) : (primaryPage ? safePageUrl(primaryPage) : ''));
      if (pageOrigin && frameOrigin !== pageOrigin) return;
    }
  }
  if (!allowRecordEvent()) return;
  let target = sanitizeTarget(rawTarget);
  if (typeof raw.x === 'number' && Number.isFinite(raw.x) && typeof raw.y === 'number' && Number.isFinite(raw.y)) {
    target = { ...(target ?? {}), x: Math.round(raw.x), y: Math.round(raw.y) };
    if (!target.viewport && rawTarget?.viewport) {
      const s = sanitizeTarget(rawTarget);
      if (s?.viewport) target.viewport = s.viewport;
    }
  }
  const tabId = typeof raw.tabId === 'string' && raw.tabId ? raw.tabId : (state.tabId ?? undefined);

  if (kind === 'navigate') {
    const url = scrubUrl(raw.url ?? rawTarget?.frameUrl ?? '');
    if (!url || url === 'about:blank' || url.startsWith('data:') || /^(?:javascript|vbscript):/i.test(url)) return;
    appendStep(makeStep({ kind: 'navigate', url, tabId }), 'dom');
    void checkVerificationForPage(currentPage);
    return;
  }
  if (kind === 'pause_for_verification') {
    appendPauseForVerification(typeof raw.value === 'string' ? raw.value : undefined);
    return;
  }
  if (kind === 'press') {
    const key = typeof raw.key === 'string' ? cleanLabel(raw.key, 50) : '';
    if (!SPECIAL_PRESS_RE.test(key)) return;
    appendStep(makeStep({ kind: 'press', key, target, tabId }), 'dom');
    return;
  }
  if (kind === 'scroll') {
    const deltaY = typeof raw.deltaY === 'number' && Number.isFinite(raw.deltaY) ? Math.round(raw.deltaY) : 0;
    if (!deltaY) return;
    appendStep(makeStep({ kind: 'scroll', deltaY, target, tabId }), 'dom');
    return;
  }
  if (kind === 'click') {
    appendStep(makeStep({ kind: 'click', target, tabId }), 'dom');
    return;
  }
  if (kind === 'submit') {
    appendStep(makeStep({ kind: 'submit', target, tabId }), 'dom');
    void checkVerificationForPage(currentPage);
    return;
  }
  if (kind === 'new_tab' || kind === 'tab_switch') {
    appendStep(makeStep({ kind: kind as LearnedWorkflowStep['kind'], target, tabId }), 'dom');
    return;
  }
  // fill / select / fill_secret: sensitivity is re-derived server-side from
  // the raw target hints, whatever the page claimed.
  const sensitive = kind === 'fill_secret' || isSensitiveRawTarget(rawTarget);
  if (sensitive) {
    appendStep(makeStep({
      kind: 'fill_secret',
      secretHint: deriveSecretHint(rawTarget),
      target,
      tabId,
    }), 'dom');
    return;
  }
  if (kind === 'select') {
    const value = scrubValue(raw.value ?? raw.text ?? '');
    appendStep(makeStep({ kind: 'select', value: value || undefined, target, tabId }), 'dom');
    return;
  }
  const value = scrubValue(raw.value ?? raw.text ?? '');
  appendStep(makeStep({ kind: 'fill', value: value || undefined, target, tabId }), 'dom');
}

// ---------------------------------------------------------------------------
// Attach / detach
// ---------------------------------------------------------------------------

function safeTabId(page: any): string {
  try {
    return typeof markTabId === 'function' ? String(markTabId(page) ?? '') : '';
  } catch {
    return '';
  }
}

function safePageUrl(page: any): string {
  try {
    return typeof page?.url === 'function' ? String(page.url() ?? '') : '';
  } catch {
    return '';
  }
}

async function attachPage(page: any, sessionId: string): Promise<void> {
  if (!page || (typeof page !== 'object' && typeof page !== 'function')) return;
  // Only the primary recording tab is ever attached.
  if (primaryPage && page !== primaryPage) return;
  attachedPages.add(page);
  if (!exposedPages.has(page) && typeof page.exposeFunction === 'function') {
    try {
      await page.exposeFunction('__markLearnRecord', (payload: any) => {
        try {
          ingestDomEvent({ ...(payload ?? {}), tabId: safeTabId(page) || payload?.tabId }, page);
        } catch { /* recording is best-effort */ }
      });
    } catch {
      // Already exposed by an earlier recording session; the original
      // handler reads live module state, so it stays correct.
    }
    exposedPages.add(page);
  }
  if (!pagesWithNavListener.has(page) && typeof page.on === 'function') {
    const handler = (frame: any) => {
      if (!state.active || replaying) return;
      if (page !== primaryPage) return;
      let isMain = false;
      try {
        if (typeof page.mainFrame === 'function') isMain = frame === page.mainFrame();
        else isMain = !frame;
      } catch {
        return;
      }
      if (!isMain) return;
      currentPage = page;
      try { if (typeof selectMarkPage === 'function') selectMarkPage(page); } catch { /* best-effort */ }
      let url = '';
      try { url = frame && typeof frame.url === 'function' ? String(frame.url() ?? '') : ''; } catch { url = ''; }
      if (!url) url = safePageUrl(page);
      if (url && url !== 'about:blank') {
        ingestDomEvent({ kind: 'navigate', sessionId: state.sessionId, url, tabId: safeTabId(page) || undefined }, page);
        void checkVerificationForPage(page);
      }
    };
    try {
      page.on('framenavigated', handler);
      pagesWithNavListener.set(page, handler);
    } catch { /* best-effort */ }
  }
  if (typeof page.evaluate === 'function') {
    try {
      await page.evaluate(buildInstallScript(sessionId));
    } catch { /* page may be navigating; the init script covers the next load */ }
  }
}

async function adoptPrimaryTab(tabId: string, pageHint?: any): Promise<void> {
  if (!state.active || !tabId) return;
  if (primaryPage && safeTabId(primaryPage) === tabId) return;
  try {
    const page = pageHint ?? (typeof getMarkPage === 'function' ? await getMarkPage(tabId) : null);
    if (!page || !state.active || replaying) return;
    primaryPage = page;
    state.tabId = safeTabId(page) || tabId;
    currentPage = page;
    try { if (typeof selectMarkPage === 'function') selectMarkPage(page); } catch { /* best-effort */ }
    await attachPage(page, state.sessionId ?? '');
  } catch { /* coordinate fallbacks still capture; DOM attach is best-effort */ }
}

async function handleNewPage(page: any): Promise<void> {
  if (!state.active || replaying || !page) return;
  // Mark Browser activates pages it creates, so a newly created page
  // becomes the primary recording tab; background-tab content events are
  // rejected by ingestDomEvent's tab isolation.
  await adoptPrimaryTab(safeTabId(page), page);
  if (!state.active || replaying) return;
  const url = safePageUrl(page);
  ingestDomEvent({ kind: 'new_tab', sessionId: state.sessionId, tabId: safeTabId(page) || undefined, url: url && url !== 'about:blank' ? url : undefined }, page);
}

async function detachAll(flush: boolean): Promise<void> {
  const pages = [...attachedPages];
  if (flush) {
    for (const page of pages) {
      try {
        if (page && typeof page.evaluate === 'function') await page.evaluate('window.__markLearnFlush ? window.__markLearnFlush() : undefined');
      } catch { /* best-effort */ }
    }
  }
  for (const page of pages) {
    try {
      if (page && typeof page.evaluate === 'function') await page.evaluate('window.__markLearnRecordingActive = false');
    } catch { /* best-effort */ }
  }
  if (unsubscribePageCreated) {
    try { unsubscribePageCreated(); } catch { /* best-effort */ }
    unsubscribePageCreated = null;
  }
  if (attachedContext && contextPageHandler) {
    try {
      if (typeof attachedContext.removeListener === 'function') attachedContext.removeListener('page', contextPageHandler);
      else if (typeof attachedContext.off === 'function') attachedContext.off('page', contextPageHandler);
    } catch { /* best-effort */ }
  }
  attachedContext = null;
  contextPageHandler = null;
  attachedPages.clear();
  primaryPage = null;
}

function cloneStep(step: LearnedWorkflowStep): LearnedWorkflowStep {
  return {
    ...step,
    target: step.target ? { ...step.target, viewport: step.target.viewport ? { ...step.target.viewport } : undefined } : undefined,
  };
}

function snapshot(): LearnRecordingState {
  const steps = state.steps.map(cloneStep);
  return {
    active: state.active,
    sessionId: state.sessionId,
    startedAt: state.startedAt,
    tabId: state.tabId,
    stepCount: steps.length,
    steps,
    pausedForVerification: state.pausedForVerification,
    error: state.error,
  };
}

function buildSuggestedInstructions(steps: LearnedWorkflowStep[]): string {
  return steps
    .map((step, i) => {
      if (step.kind === 'fill_secret') {
        return `${i + 1}. Enter the ${step.secretHint ?? 'secret'} when prompted (secret fields are never saved)`;
      }
      if (step.kind === 'pause_for_verification') return `${i + 1}. Pause and complete verification manually, then continue`;
      if (step.kind === 'agent_note') return `${i + 1}. Note: ${step.label}`;
      return `${i + 1}. ${step.label}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// Public recording API
// ---------------------------------------------------------------------------

export async function startLearnRecording(opts?: { tabId?: string }): Promise<LearnRecordingState> {
  if (state.active) return snapshot();
  const sessionId = randomUUID();
  stepSources.clear();
  rateWindowStartMs = 0;
  rateWindowCount = 0;
  primaryPage = null;
  state = {
    active: true,
    sessionId,
    startedAt: Date.now(),
    tabId: typeof opts?.tabId === 'string' && opts.tabId.trim() ? opts.tabId.trim() : null,
    steps: [],
    pausedForVerification: false,
    error: null,
  };

  let resolvedPrimary: any = null;
  try {
    resolvedPrimary = await getMarkPage(state.tabId ?? undefined);
  } catch (err) {
    // Recording stays active in fallback-only mode: server-dispatched user
    // input can still be captured, and the failure is visible to the UI.
    state.error = cleanLabel(err instanceof Error ? err.message : String(err), 300) || 'Mark Browser is not available';
  }
  if (resolvedPrimary) {
    primaryPage = resolvedPrimary;
    state.tabId = safeTabId(resolvedPrimary) || state.tabId;
    currentPage = resolvedPrimary;
    try { if (typeof selectMarkPage === 'function') selectMarkPage(resolvedPrimary); } catch { /* best-effort */ }
  }

  let ctx: any = null;
  try {
    if (typeof getMarkContext === 'function') ctx = await getMarkContext();
  } catch (err) {
    if (!state.error) state.error = cleanLabel(err instanceof Error ? err.message : String(err), 300) || 'Mark Browser is not available';
  }
  if (ctx) {
    attachedContext = ctx;
    if (typeof ctx.addInitScript === 'function' && !contextsWithInitScript.has(ctx)) {
      try {
        await ctx.addInitScript(buildInstallScript(null));
        contextsWithInitScript.add(ctx);
      } catch { /* future pages still get the observer via handleNewPage */ }
    }
    if (typeof ctx.on === 'function' && !contextPageHandler) {
      contextPageHandler = (page: any) => { void handleNewPage(page); };
      try { ctx.on('page', contextPageHandler); } catch { contextPageHandler = null; }
    }
  }

  // Attach ONLY the primary recording tab. Other tabs are never observed;
  // deliberate tab switches via Mark Browser UI fallbacks re-point the
  // primary tab explicitly through adoptPrimaryTab.
  if (resolvedPrimary) {
    try {
      await attachPage(resolvedPrimary, sessionId);
    } catch (err) {
      if (!state.error) state.error = cleanLabel(err instanceof Error ? err.message : String(err), 300);
    }
    currentPage = resolvedPrimary;
  }

  if (typeof onMarkPageCreated === 'function') {
    try {
      unsubscribePageCreated = onMarkPageCreated((page: any) => { void handleNewPage(page); });
    } catch { unsubscribePageCreated = null; }
  }

  if (resolvedPrimary) {
    try {
      if (typeof markPagePaused === 'function' && markPagePaused(resolvedPrimary)) {
        appendPauseForVerification('Verification required');
      }
    } catch { /* best-effort */ }
  }
  return snapshot();
}

export function getLearnRecordingStatus(): LearnRecordingState {
  return snapshot();
}

export async function stopLearnRecording(): Promise<{ state: LearnRecordingState; steps: LearnedWorkflowStep[]; suggestedInstructions: string }> {
  if (!state.active) {
    const retained = snapshot();
    return { state: retained, steps: retained.steps, suggestedInstructions: buildSuggestedInstructions(retained.steps) };
  }
  const pageBeforeDetach = currentPage;
  await detachAll(true);
  // Final verification probe so a gate landed on just before stopping is
  // represented as a pause step in the returned recording.
  if (pageBeforeDetach) await checkVerificationForPage(pageBeforeDetach);
  state.active = false;
  currentPage = null;
  const finalState = snapshot();
  return { state: finalState, steps: finalState.steps, suggestedInstructions: buildSuggestedInstructions(finalState.steps) };
}

export function cancelLearnRecording(): LearnRecordingState {
  // Synchronous by contract: switch capture off in module state first, then
  // best-effort deactivate any attached pages without awaiting them.
  const wasActive = state.active;
  const pages = [...attachedPages];
  state = pristineState();
  stepSources.clear();
  currentPage = null;
  primaryPage = null;
  rateWindowStartMs = 0;
  rateWindowCount = 0;
  if (unsubscribePageCreated) {
    try { unsubscribePageCreated(); } catch { /* best-effort */ }
    unsubscribePageCreated = null;
  }
  if (attachedContext && contextPageHandler) {
    try {
      if (typeof attachedContext.removeListener === 'function') attachedContext.removeListener('page', contextPageHandler);
      else if (typeof attachedContext.off === 'function') attachedContext.off('page', contextPageHandler);
    } catch { /* best-effort */ }
  }
  attachedContext = null;
  contextPageHandler = null;
  attachedPages.clear();
  if (wasActive) {
    for (const page of pages) {
      try {
        if (page && typeof page.evaluate === 'function') void page.evaluate('window.__markLearnRecordingActive = false').catch(() => {});
      } catch { /* best-effort */ }
    }
  }
  return snapshot();
}

export function addLearnRecordingNote(note: string): LearnRecordingState {
  if (!state.active) return snapshot();
  if (!allowRecordEvent() || atStepCap()) return snapshot();
  const clean = scrubValue(typeof note === 'string' ? note : '').trim().slice(0, 500);
  if (!clean) return snapshot();
  const step = makeStep({ kind: 'agent_note', value: clean, tabId: state.tabId ?? undefined });
  state.steps.push(step);
  stepSources.set(step.id, 'note');
  return snapshot();
}

export function recordUserBrowserActionFallback(action: {
  kind: 'navigate' | 'click' | 'fill' | 'press' | 'scroll' | 'new_tab' | 'tab_switch';
  url?: string;
  x?: number;
  y?: number;
  viewport?: { width: number; height: number };
  text?: string;
  key?: string;
  deltaY?: number;
  tabId?: string;
  sensitive?: boolean;
  secretHint?: string;
}): void {
  if (!state.active || replaying) return;
  if (!action || typeof action !== 'object') return;
  if (!allowRecordEvent()) return;
  const tabId = typeof action.tabId === 'string' && action.tabId ? action.tabId : (state.tabId ?? undefined);
  // A fallback addressed to another tab means the user deliberately
  // switched/created tabs in the Mark Browser UI: adopt it as primary so
  // subsequent DOM events from that tab are the ones captured.
  if (tabId && state.tabId && tabId !== state.tabId) void adoptPrimaryTab(tabId);
  const target = coordsTarget(action);
  switch (action.kind) {
    case 'navigate': {
      const url = scrubUrl(action.url ?? '');
      if (!url || url === 'about:blank' || url.startsWith('data:') || /^(?:javascript|vbscript):/i.test(url)) return;
      appendStep(makeStep({ kind: 'navigate', url, tabId }), 'fallback');
      void checkVerificationForPage(currentPage);
      return;
    }
    case 'click':
      appendStep(makeStep({ kind: 'click', target, tabId }), 'fallback');
      return;
    case 'fill': {
      if (action.sensitive === true) {
        // Server-side callers (agentBrowser) flag secret-bearing focused
        // fields; the typed text is dropped here, never stored or labelled.
        const hint = cleanLabel(typeof action.secretHint === 'string' ? action.secretHint.slice(0, MAX_FIELD_CHARS) : '', 60) || 'secret';
        appendStep(makeStep({ kind: 'fill_secret', secretHint: hint, target, tabId }), 'fallback');
        return;
      }
      const value = action.text !== undefined ? scrubValue(action.text) : undefined;
      appendStep(makeStep({ kind: 'fill', value: value || undefined, target, tabId }), 'fallback');
      return;
    }
    case 'press': {
      const key = typeof action.key === 'string' ? cleanLabel(action.key, 50) : '';
      if (!key) return;
      appendStep(makeStep({ kind: 'press', key, target, tabId }), 'fallback');
      return;
    }
    case 'scroll': {
      const deltaY = typeof action.deltaY === 'number' && Number.isFinite(action.deltaY) ? Math.round(action.deltaY) : 400;
      appendStep(makeStep({ kind: 'scroll', deltaY, target, tabId }), 'fallback');
      return;
    }
    case 'new_tab': {
      const url = action.url ? scrubUrl(action.url) : undefined;
      appendStep(makeStep({ kind: 'new_tab', url: url && url !== 'about:blank' && !url.startsWith('data:') && !/^(?:javascript|vbscript):/i.test(url) ? url : undefined, target, tabId }), 'fallback');
      return;
    }
    case 'tab_switch':
      appendStep(makeStep({ kind: 'tab_switch', target, tabId }), 'fallback');
      return;
    default:
      return;
  }
}

// ---------------------------------------------------------------------------
// Semantic replay
// ---------------------------------------------------------------------------

class ReplayPause extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ReplayPause';
  }
}

class ReplayAbortedError extends Error {
  constructor() {
    super('Replay aborted');
    this.name = 'ReplayAbortedError';
  }
}

const SECRET_PAUSE_REASON = 'Secret field requires manual entry in Mark Browser.';

function substituteParams(value: string, parameters?: Record<string, string>): string {
  if (!value || !parameters) return value;
  return value.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}|\{\s*([A-Za-z0-9_-]+)\s*\}/g, (match, a: string | undefined, b: string | undefined) => {
    const key = (a ?? b) as string;
    return Object.prototype.hasOwnProperty.call(parameters, key) ? String(parameters[key]) : match;
  });
}

// NOTE: replay never resolves secret values (not even from parameters):
// fill_secret always pauses for manual entry in Mark Browser.

async function replayViewport(page: any): Promise<{ width: number; height: number }> {
  try {
    const vp = typeof page?.viewportSize === 'function' ? page.viewportSize() : null;
    if (vp?.width && vp?.height) return { width: Number(vp.width), height: Number(vp.height) };
  } catch { /* fall through */ }
  try {
    if (typeof page?.evaluate === 'function') {
      const v = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
      if (v?.w && v?.h) return { width: Number(v.w), height: Number(v.h) };
    }
  } catch { /* fall through */ }
  return { width: 1280, height: 800 };
}

function scaleCoords(
  x: number,
  y: number,
  target: LearnedWorkflowTarget | undefined,
  viewport: { width: number; height: number },
): { x: number; y: number } {
  const recorded = target?.viewport;
  if (recorded && recorded.width > 0 && recorded.height > 0 && (recorded.width !== viewport.width || recorded.height !== viewport.height)) {
    return {
      x: Math.round((x * viewport.width) / recorded.width),
      y: Math.round((y * viewport.height) / recorded.height),
    };
  }
  return { x: Math.round(x), y: Math.round(y) };
}

export async function replayLearnedBrowserSteps(
  steps: LearnedWorkflowStep[],
  opts?: {
    signal?: AbortSignal;
    tabId?: string;
    parameters?: Record<string, string>;
    onStep?: (index: number, step: LearnedWorkflowStep, status: 'ok' | 'paused' | 'failed', note?: string) => void;
  },
): Promise<{
  ok: boolean;
  completedCount: number;
  pausedForVerification?: boolean;
  pausedForSecret?: boolean;
  pausedReason?: string;
  aborted?: boolean;
  failedStepIndex?: number;
  error?: string;
  logs: string[];
}> {
  const logs: string[] = [];
  const onStep = opts?.onStep;
  if (!Array.isArray(steps) || steps.length === 0) return { ok: true, completedCount: 0, logs };

  const wasReplaying = replaying;
  replaying = true;
  let page: any = null;
  let completedCount = 0;

  const pauseResult = (index: number, step: LearnedWorkflowStep, reason: string, flags: { forVerification?: boolean; forSecret?: boolean } = {}) => {
    onStep?.(index, step, 'paused', reason);
    logs.push(reason);
    return {
      ok: false,
      completedCount,
      ...(flags.forVerification ? { pausedForVerification: true } : {}),
      ...(flags.forSecret ? { pausedForSecret: true } : {}),
      pausedReason: reason,
      logs,
    };
  };

  type AbortReason = 'signal' | 'estop';

  const abortReason = (): AbortReason | null => {
    try {
      if (typeof isComputerUseAborted === 'function' && isComputerUseAborted()) return 'estop';
    } catch {
      return 'estop';
    }
    return opts?.signal?.aborted ? 'signal' : null;
  };

  const replayAborted = (): boolean => abortReason() !== null;

  // Actively cancel the in-flight browser operation. Merely racing the
  // promise would abandon the Playwright RPC, which could still mutate
  // the page after Stop; tearing the page/browser down makes pending
  // goto/click/fill RPCs reject at the protocol level immediately.
  // - AbortSignal (task cancel): stop loading, then close the replay page.
  // - Emergency Stop: tear down the whole Mark Browser first
  //   (closeMarkBrowser, this module's stopMarkBrowser equivalent), then
  //   best-effort stop/close the page handle.
  // Every step is guarded: mock/minimal pages without evaluate/close and
  // a missing browser teardown simply no-op.
  async function cancelActiveReplayPage(reason: AbortReason): Promise<void> {
    const p: any = page;
    const stopLoading = async (): Promise<void> => {
      try {
        if (p && typeof p.evaluate === 'function') {
          await p.evaluate(() => { try { (window as any).stop?.(); } catch { /* best-effort */ } });
        }
      } catch { /* best-effort */ }
    };
    if (reason === 'estop') {
      try {
        if (typeof closeMarkBrowser === 'function') await closeMarkBrowser();
      } catch { /* best-effort */ }
      const stopping = stopLoading();
      try { if (p && typeof p.close === 'function') await p.close(); } catch { /* best-effort */ }
      try { await stopping; } catch { /* best-effort */ }
      return;
    }
    const stopping = stopLoading();
    try { if (p && typeof p.close === 'function') await p.close(); } catch { /* best-effort */ }
    try { await stopping; } catch { /* best-effort */ }
  }

  // Race a Playwright wait against the caller's AbortSignal and the
  // Emergency Stop flag (polled, since it is not an event). `work` should
  // be a thunk so the underlying call is not even started after abort has
  // already tripped (e.g. during locator resolution). When abort trips
  // mid-flight the cancellation callback runs (bounded) BEFORE the race
  // rejects, so no action is left running on the page afterwards.
  async function raceAbort<T>(
    work: Promise<T> | T | (() => Promise<T> | T),
    onCancel?: (reason: AbortReason) => Promise<void> | void,
  ): Promise<T> {
    const cancel = onCancel ?? cancelActiveReplayPage;
    let fired = false;
    let rejectAbort: ((err: Error) => void) | null = null;
    const abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    abortPromise.catch(() => {});
    const trigger = (reason: AbortReason): void => {
      if (fired) return;
      fired = true;
      void (async () => {
        try {
          const cancelling = Promise.resolve().then(() => cancel(reason)).catch(() => {});
          await Promise.race([
            cancelling,
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 500);
              try { (t as any)?.unref?.(); } catch { /* best-effort */ }
            }),
          ]);
        } catch { /* best-effort */ }
        rejectAbort?.(new ReplayAbortedError());
      })();
    };
    const initial = abortReason();
    if (initial) {
      trigger(initial);
      throw new ReplayAbortedError();
    }
    let pending: Promise<T>; 
    try {
      pending = Promise.resolve(typeof work === 'function' ? (work as () => Promise<T> | T)() : work);
    } catch (err) {
      pending = Promise.reject(err);
    }
    pending.catch(() => {});
    let onAbort: (() => void) | null = null;
    if (opts?.signal) {
      onAbort = () => trigger('signal');
      try { opts.signal.addEventListener('abort', onAbort, { once: true }); } catch { onAbort = null; }
    }
    const timer = setInterval(() => {
      const reason = abortReason();
      if (reason) trigger(reason);
    }, 25);
    try { (timer as any)?.unref?.(); } catch { /* best-effort */ }
    try {
      return await Promise.race([pending, abortPromise]);
    } finally {
      clearInterval(timer);
      if (onAbort && opts?.signal) { try { opts.signal.removeEventListener('abort', onAbort); } catch { /* best-effort */ } }
    }
  }

  const abortResult = (index: number, step?: LearnedWorkflowStep) => {
    logs.push('Replay aborted');
    if (step) onStep?.(index, step, 'failed', 'Replay aborted');
    return { ok: false, completedCount, aborted: true, failedStepIndex: index, error: 'Replay aborted', logs };
  };

  function assertRecordedOrigin(step: LearnedWorkflowStep): void {
    if (!['click', 'fill', 'select', 'submit'].includes(step.kind)) return;
    const targetOrigin = httpOrigin(step.target?.frameUrl);
    if (!targetOrigin) return;
    const pageOrigin = httpOrigin(safePageUrl(page));
    if (targetOrigin !== pageOrigin) {
      throw new Error('Refusing to replay ' + step.kind + ' recorded on ' + targetOrigin + ' against the current ' + (pageOrigin || 'about:blank') + ' page');
    }
  }

  try {
    try {
      page = await raceAbort(() => getMarkPage(typeof opts?.tabId === 'string' && opts.tabId.trim() ? opts.tabId.trim() : undefined));
    } catch (err) {
      if (err instanceof ReplayAbortedError) return abortResult(0, steps[0]);
      const message = err instanceof Error ? err.message : String(err);
      logs.push(`Could not open the Mark Browser tab: ${message}`);
      onStep?.(0, steps[0], 'failed', message);
      return { ok: false, completedCount: 0, failedStepIndex: 0, error: message, logs };
    }
    try { if (typeof selectMarkPage === 'function') selectMarkPage(page); } catch { /* best-effort */ }

    async function resolveLocator(target?: LearnedWorkflowTarget): Promise<any | null> {
      if (!target || !page) return null;
      const candidates: Array<() => any> = [];
      if (target.testId && typeof page.getByTestId === 'function') candidates.push(() => page.getByTestId(target.testId));
      if (target.role && typeof page.getByRole === 'function') {
        candidates.push(() => page.getByRole(target.role, target.name ? { name: target.name } : {}));
      }
      if (target.label && typeof page.getByLabel === 'function') candidates.push(() => page.getByLabel(target.label));
      if (target.placeholder && typeof page.getByPlaceholder === 'function') candidates.push(() => page.getByPlaceholder(target.placeholder));
      if (target.cssSelector && typeof page.locator === 'function') candidates.push(() => page.locator(target.cssSelector));
      if (target.id && typeof page.locator === 'function') {
        candidates.push(() => page.locator(`#${target.id!.replace(/[^a-zA-Z0-9_-]/g, '\\$&')}`));
      }
      for (const build of candidates) {
        let locator: any;
        try { locator = build(); } catch { continue; }
        if (!locator) continue;
        if (typeof locator.count === 'function') {
          try {
            const count = await raceAbort(() => locator.count());
            if (typeof count === 'number' && count === 0) continue;
          } catch (err) {
            if (err instanceof ReplayAbortedError) throw err;
            continue;
          }
        }
        return locator;
      }
      return null;
    }

    async function updateCursor(locator: any, target: LearnedWorkflowTarget | undefined, pressed: boolean): Promise<void> {
      let x = typeof target?.x === 'number' ? target.x : undefined;
      let y = typeof target?.y === 'number' ? target.y : undefined;
      if ((x === undefined || y === undefined) && locator && typeof locator.boundingBox === 'function') {
        try {
          const box = await raceAbort(() => locator.boundingBox({ timeout: 3000 }));
          if (box && typeof box.x === 'number' && typeof box.width === 'number') {
            x = box.x + box.width / 2;
            y = box.y + box.height / 2;
          }
        } catch (err) {
          if (err instanceof ReplayAbortedError) throw err;
        }
      }
      if (x === undefined || y === undefined) return;
      const viewport = await replayViewport(page);
      const scaled = scaleCoords(x, y, x === target?.x && y === target?.y ? target : undefined, viewport);
      try {
        if (typeof noteExternalCursor === 'function') noteExternalCursor(scaled.x, scaled.y, pressed);
      } catch { /* best-effort */ }
    }

    async function coordinateClick(target?: LearnedWorkflowTarget): Promise<boolean> {
      if (!target || typeof target.x !== 'number' || typeof target.y !== 'number') return false;
      const viewport = await replayViewport(page);
      const { x, y } = scaleCoords(target.x, target.y, target, viewport);
      try { if (typeof noteExternalCursor === 'function') noteExternalCursor(x, y, true); } catch { /* best-effort */ }
      if (typeof page.mouse?.click === 'function') { await raceAbort(() => page.mouse.click(x, y)); return true; }
      if (typeof page.mouse?.move === 'function') {
        await raceAbort(() => page.mouse.move(x, y));
        if (typeof page.mouse.down === 'function') {
          await raceAbort(() => page.mouse.down());
          if (typeof page.mouse.up === 'function') await raceAbort(() => page.mouse.up());
          return true;
        }
      }
      return false;
    }

    async function locatorClick(locator: any, target?: LearnedWorkflowTarget): Promise<void> {
      if (typeof locator.scrollIntoViewIfNeeded === 'function') {
        try { await raceAbort(() => locator.scrollIntoViewIfNeeded({ timeout: 3000 })); } catch (err) { if (err instanceof ReplayAbortedError) throw err; }
      }
      await updateCursor(locator, target, true);
      if (typeof locator.click !== 'function') throw new Error('Locator does not support click()');
      await raceAbort(() => locator.click({ timeout: 5000 }));
    }

    async function fillWithValue(locator: any, target: LearnedWorkflowTarget | undefined, value: string): Promise<void> {
      await updateCursor(locator, target, true);
      if (typeof locator.fill === 'function') { await raceAbort(() => locator.fill(value, { timeout: 5000 })); return; }
      if (typeof locator.click === 'function') await raceAbort(() => locator.click({ timeout: 5000 }));
      if (typeof page.keyboard?.type === 'function') { await raceAbort(() => page.keyboard.type(value)); return; }
      if (typeof locator.pressSequentially === 'function') { await raceAbort(() => locator.pressSequentially(value, { timeout: 5000 })); return; }
      throw new Error('Locator does not support fill()');
    }

    async function gotoUrl(url: string): Promise<void> {
      if (!url || !/^https?:\/\//i.test(url)) {
        throw new Error(`Invalid navigation URL: ${url || '(empty)'}`);
      }
      if (typeof page.goto !== 'function') throw new Error('Mark Browser page does not support goto()');
      await raceAbort(() => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }));
      logs.push(`Navigated to ${url}`);
    }

    async function executeStep(step: LearnedWorkflowStep): Promise<void> {
      assertRecordedOrigin(step);
      const target = step.target;
      switch (step.kind) {
        case 'navigate': {
          const url = substituteParams(step.url ?? target?.frameUrl ?? '', opts?.parameters);
          await gotoUrl(url);
          return;
        }
        case 'new_tab': {
          let newPage: any = null;
          try {
            if (typeof getMarkContext === 'function') {
              const ctx = await raceAbort(() => getMarkContext());
              if (ctx && typeof ctx.newPage === 'function') newPage = await raceAbort(() => ctx.newPage());
            }
          } catch (err) {
            if (err instanceof ReplayAbortedError) throw err;
            newPage = null;
          }
          if (!newPage && typeof page.context === 'function') {
            try {
              const ctx = await raceAbort(() => page.context());
              if (ctx && typeof ctx.newPage === 'function') newPage = await raceAbort(() => ctx.newPage());
            } catch (err) {
              if (err instanceof ReplayAbortedError) throw err;
              newPage = null;
            }
          }
          if (!newPage) throw new Error('Mark Browser context does not provide newPage()');
          page = newPage;
          try { if (typeof selectMarkPage === 'function') selectMarkPage(page); } catch { /* best-effort */ }
          logs.push('Opened a new Mark Browser tab');
          if (step.url) await gotoUrl(substituteParams(step.url, opts?.parameters));
          return;
        }
        case 'tab_switch': {
          if (step.tabId) {
            try {
              page = await raceAbort(() => getMarkPage(step.tabId));
            } catch (err) {
              if (err instanceof ReplayAbortedError) throw err;
              logs.push(`Recorded tab "${step.tabId}" is no longer open; continuing on the active Mark Browser tab`);
              page = await raceAbort(() => getMarkPage(typeof opts?.tabId === 'string' && opts.tabId.trim() ? opts.tabId.trim() : undefined));
            }
          } else {
            page = await raceAbort(() => getMarkPage(typeof opts?.tabId === 'string' && opts.tabId.trim() ? opts.tabId.trim() : undefined));
          }
          try { if (typeof selectMarkPage === 'function') selectMarkPage(page); } catch { /* best-effort */ }
          logs.push('Switched Mark Browser tab');
          return;
        }
        case 'click': {
          const locator = await resolveLocator(target);
          if (locator) { await locatorClick(locator, target); return; }
          if (await coordinateClick(target)) return;
          throw new Error(`Could not locate click target${targetName(target) ? ` "${targetName(target)}"` : ''}`);
        }
        case 'submit': {
          const locator = await resolveLocator(target);
          if (locator) { await locatorClick(locator, target); return; }
          if (await coordinateClick(target)) return;
          throw new Error('Could not locate a submit target');
        }
        case 'fill': {
          const value = substituteParams(step.value ?? '', opts?.parameters);
          const locator = await resolveLocator(target);
          if (locator) { await fillWithValue(locator, target, value); return; }
          if (await coordinateClick(target)) {
            if (typeof page.keyboard?.type === 'function') { await raceAbort(() => page.keyboard.type(value)); return; }
            if (typeof page.keyboard?.insertText === 'function') { await raceAbort(() => page.keyboard.insertText(value)); return; }
          }
          throw new Error(`Could not locate field${targetName(target) ? ` "${targetName(target)}"` : ''}`);
        }
        case 'fill_secret':
          // Defence in depth: the loop pauses before executeStep, and even
          // here a secret is never read from parameters or typed.
          throw new ReplayPause(SECRET_PAUSE_REASON);
        case 'select': {
          const value = substituteParams(step.value ?? '', opts?.parameters);
          const locator = await resolveLocator(target);
          if (!locator) throw new Error(`Could not locate select field${targetName(target) ? ` "${targetName(target)}"` : ''}`);
          await updateCursor(locator, target, true);
          if (typeof locator.selectOption === 'function') { await raceAbort(() => locator.selectOption(value, { timeout: 5000 })); return; }
          if (typeof locator.click === 'function') {
            await raceAbort(() => locator.click({ timeout: 5000 }));
            if (typeof page.keyboard?.type === 'function') { await raceAbort(() => page.keyboard.type(value)); return; }
          }
          throw new Error('Locator does not support selectOption()');
        }
        case 'press': {
          const key = substituteParams(step.key ?? '', opts?.parameters);
          if (!key) throw new Error('Press step has no key');
          const locator = target ? await resolveLocator(target) : null;
          await updateCursor(locator, target, true);
          if (locator && typeof locator.press === 'function') { await raceAbort(() => locator.press(key, { timeout: 5000 })); return; }
          if (typeof page.keyboard?.press === 'function') { await raceAbort(() => page.keyboard.press(key)); return; }
          throw new Error('Mark Browser page does not support keyboard.press()');
        }
        case 'scroll': {
          const deltaY = typeof step.deltaY === 'number' && Number.isFinite(step.deltaY) ? step.deltaY : 400;
          const viewport = await replayViewport(page);
          const hasCoords = target && typeof target.x === 'number' && typeof target.y === 'number';
          const base = hasCoords ? scaleCoords(target!.x!, target!.y!, target, viewport) : { x: Math.round(viewport.width / 2), y: Math.round(viewport.height / 2) };
          try { if (typeof noteExternalCursor === 'function') noteExternalCursor(base.x, base.y, false); } catch { /* best-effort */ }
          if (typeof page.mouse?.move === 'function') await raceAbort(() => page.mouse.move(base.x, base.y));
          if (typeof page.mouse?.wheel === 'function') { await raceAbort(() => page.mouse.wheel(0, deltaY)); return; }
          throw new Error('Mark Browser page does not support mouse.wheel()');
        }
        case 'agent_note':
          logs.push(`Note: ${step.label}`);
          return;
        default:
          throw new Error(`Unsupported learned step kind: ${String(step.kind)}`);
      }
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (replayAborted()) return abortResult(i, step && typeof step === 'object' ? step : undefined);
      if (!step || typeof step !== 'object') {
        const message = `Step ${i + 1} is malformed`;
        logs.push(message);
        return { ok: false, completedCount, failedStepIndex: i, error: message, logs };
      }
      if (step.kind === 'pause_for_verification') {
        const reason = cleanLabel(step.label && step.label !== 'Pause for verification' ? step.label : 'Verification required — complete it in Mark Browser, then replay again', 200);
        return pauseResult(i, step, reason || 'Verification required', { forVerification: true });
      }
      if (step.kind === 'fill_secret') {
        // Mandatory pause: secrets are never auto-filled on replay, even
        // when a caller supplies parameters.
        return pauseResult(i, step, SECRET_PAUSE_REASON, { forVerification: true, forSecret: true });
      }
      if (step.kind !== 'agent_note') {
        let gate: Awaited<ReturnType<typeof probeVerification>>;
        try {
          gate = await raceAbort(() => probeVerification(page));
        } catch (err) {
          if (err instanceof ReplayAbortedError) return abortResult(i, step);
          throw err;
        }
        if (gate.paused) {
          return pauseResult(i, step, gate.reason ?? 'Verification required', { forVerification: true });
        }
      }
      if (replayAborted()) return abortResult(i, step);
      try {
        await raceAbort(() => executeStep(step));
      } catch (err) {
        if (err instanceof ReplayAbortedError) return abortResult(i, step);
        if (err instanceof ReplayPause) {
          const isSecret = err.message === SECRET_PAUSE_REASON;
          return pauseResult(i, step, err.message, isSecret ? { forVerification: true, forSecret: true } : {});
        }
        const message = err instanceof Error ? err.message : String(err);
        logs.push(`Step ${i + 1} (${step.kind}) failed: ${message}`);
        onStep?.(i, step, 'failed', message);
        return { ok: false, completedCount, failedStepIndex: i, error: message, logs };
      }
      completedCount += 1;
      onStep?.(i, step, 'ok');
      if (replayAborted()) return abortResult(i);
      // A page-changing step may have landed on a verification gate; pause
      // immediately instead of acting further into it.
      if (['navigate', 'click', 'submit', 'new_tab'].includes(step.kind)) {
        let gate: Awaited<ReturnType<typeof probeVerification>>;
        try {
          gate = await raceAbort(() => probeVerification(page));
        } catch (err) {
          if (err instanceof ReplayAbortedError) return abortResult(i);
          throw err;
        }
        if (gate.paused) {
          // The step already succeeded and was reported ok exactly once;
          // pause the run without re-reporting that step as paused.
          const reason = gate.reason ?? 'Verification required';
          logs.push(reason);
          return { ok: false, completedCount, pausedForVerification: true, pausedReason: reason, logs };
        }
      }
      if (replayAborted()) return abortResult(i);
    }
    return { ok: true, completedCount, logs };
  } finally {
    replaying = wasReplaying;
  }
}