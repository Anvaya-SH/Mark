interface RedactEntry {
  secret: string;
  tag: string;
  addedAt: number;
}

const MAX_ENTRIES = 256;
const TTL_MS = 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 4;
const registry: RedactEntry[] = [];
let tagSequence = 0;

const PATTERN_SCRUBS: Array<{ re: RegExp; tag: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gi, tag: '[REDACTED:PRIVATE_KEY]' },
  { re: /\b(?:sk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{16,})\b/g, tag: '[REDACTED:API_KEY]' },
  { re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, tag: '[REDACTED:GITHUB_TOKEN]' },
  { re: /\b(?:AIza[0-9A-Za-z_-]{20,})\b/g, tag: '[REDACTED:GOOGLE_KEY]' },
  { re: /\b(?:gsk_[A-Za-z0-9]{20,})\b/g, tag: '[REDACTED:GROQ_KEY]' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, tag: '[REDACTED:AWS_KEY]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, tag: '[REDACTED:SLACK_TOKEN]' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, tag: '[REDACTED:JWT]' },
];

// Credential assignments such as password: ..., api_key=..., or JSON
// "password":"...". Keeps the key name, drops only the value.
const CREDENTIAL_ASSIGNMENT_RE =
  /\b(password|passwd|passcode|pwd|passphrase|client[_-]?secret|secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|authorization|auth|cookie|session[_-]?token|session|refresh[_-]?token|token|totp|otp|pin|cvv|card[_-]?number|private[_-]?key)\b["']?(\s*[:=]\s*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s,;&\]]+)/gi;

const TRUNCATED_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/gi;
const CARD_CANDIDATE_RE = /\b(?:\d[ .-]?){12,18}\d\b/g;

function pruneExpired(now = Date.now()): void {
  for (let i = registry.length - 1; i >= 0; i--) {
    if (now - registry[i].addedAt > TTL_MS) {
      registry.splice(i, 1);
    }
  }
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return digits.length > 0 && sum % 10 === 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Register a sensitive plaintext value in the in-memory DLP boundary so no
 * browser dump, OCR result, terminal stdout, or audit log can leak it back to LLMs.
 * Re-registering a known secret refreshes its TTL instead of being a no-op.
 * Redaction tags are sequential, never derived from the secret: a hash prefix
 * would let anyone brute-force low-entropy secrets (PINs, 6-digit TOTP codes)
 * straight out of scrubbed output.
 */
export function registerRedactedSecret(secret?: string | null): void {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (clean.length < MIN_SECRET_LENGTH) return;
  const now = Date.now();
  pruneExpired(now);
  // Case variants of one secret share a single entry (and its one
  // sequential tag): scrubbing already folds case, so duplicate entries
  // would only waste registry cap slots. Refresh also re-queues at the
  // tail so a refreshed entry is not the next cap eviction.
  const existingIndex = registry.findIndex((e) => e.secret.toLowerCase() === clean.toLowerCase());
  if (existingIndex >= 0) {
    const [existing] = registry.splice(existingIndex, 1);
    existing.addedAt = now;
    registry.push(existing);
    return;
  }
  tagSequence += 1;
  registry.push({ secret: clean, tag: `[REDACTED:VAULT#${tagSequence}]`, addedAt: now });
  while (registry.length > MAX_ENTRIES) {
    registry.shift();
  }
}

export function clearRegisteredRedactions(): void {
  registry.length = 0;
}

/**
 * Exact encoded forms of a registered secret: base64 (standard and URL-safe,
 * padded and unpadded), URL-encoding, JSON-string escaping, and JSON
 * \\uXXXX-escaped non-ASCII in lower- and upper-case hex (as other JSON
 * encoders emit). Forms are at least 8 chars so a short encoding cannot
 * loosely match an ordinary token equal to a 4-char secret's encoding.
 */
function encodedForms(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8');
  const b64 = bytes.toString('base64');
  const b64Url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  let urlEncoded = '';
  try {
    urlEncoded = encodeURIComponent(secret);
  } catch {
    urlEncoded = '';
  }
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  let unicodeEscaped = '';
  for (const ch of jsonEscaped) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x7f) {
      unicodeEscaped += ch;
    } else if (cp <= 0xffff) {
      unicodeEscaped += '\\u' + cp.toString(16).padStart(4, '0');
    } else {
      unicodeEscaped +=
        '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0') +
        '\\u' + ch.charCodeAt(1).toString(16).padStart(4, '0');
    }
  }
  const forms = [
    b64,
    b64.replace(/=+$/, ''),
    b64Url,
    b64Url.replace(/=+$/, ''),
    urlEncoded,
    jsonEscaped,
    unicodeEscaped,
    // Uppercase only the hex digits: uppercasing the whole escape would
    // turn \\u into \\U, which no JSON encoder emits.
    unicodeEscaped.replace(/\\u([0-9a-f]{4})/g, (_m, hex: string) => '\\u' + hex.toUpperCase()),
  ];
  return [...new Set(forms)].filter((f) => f.length >= 8 && f !== secret);
}

/**
 * Patterns for a secret base64-encoded inside a larger blob at a 1- or 2-byte
 * misalignment, and for whitespace-wrapped base64 of the secret itself. The
 * misaligned core after the partial first group is independent of the
 * preceding bytes; the final group depends on following bytes, so a short
 * tail wildcard closes the match.
 */
function base64BlobPatterns(secret: string): RegExp[] {
  const patterns: RegExp[] = [];
  const b64 = Buffer.from(secret, 'utf8').toString('base64').replace(/=+$/, '');
  const b64Url = b64.replace(/\+/g, '-').replace(/\//g, '_');
  for (const form of new Set([b64, b64Url])) {
    if (form.length >= 16) {
      patterns.push(new RegExp(form.split('').map(escapeRegExp).join('\\s*')));
    }
  }
  for (const [prefix, drop] of [['A', 2], ['AA', 3]] as const) {
    const enc = Buffer.from(prefix + secret, 'utf8').toString('base64').replace(/=+$/, '').slice(drop, -4);
    const encUrl = enc.replace(/\+/g, '-').replace(/\//g, '_');
    for (const core of new Set([enc, encUrl])) {
      if (core.length >= 8) {
        patterns.push(new RegExp(escapeRegExp(core) + '[A-Za-z0-9+/=_-]{0,4}'));
      }
    }
  }
  return patterns;
}

function scrubRegisteredSecrets(input: string): string {
  let out = input;
  // Longest first, so a short secret that is a prefix of a longer one cannot
  // leave the tail of the longer secret behind.
  const entries = [...registry].sort((a, b) => b.secret.length - a.secret.length);
  for (const entry of entries) {
    const { secret, tag } = entry;
    if (out.includes(secret)) {
      out = out.split(secret).join(tag);
    }
    // Case-variant dumps (e.g. an upper-cased login id) must not slip past.
    if (/[a-z]/i.test(secret)) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'gi'), tag);
    }
    // Digit codes are commonly displayed grouped (123 456, 123-456, 123.456).
    if (/^\d{5,8}$/.test(secret)) {
      const grouped = new RegExp(secret.split('').join('[\\s.\\-]*'), 'g');
      out = out.replace(grouped, tag);
    }
    // Any longer secret is commonly displayed grouped with spaces, hyphens,
    // dots or underscores between characters (JBSW-Y3DP, abcd 1234 efgh).
    const secretPoints = [...secret];
    if (secretPoints.length >= 8) {
      const grouped = new RegExp(secretPoints.map(escapeRegExp).join('[\\s\\-._]*'), 'gi');
      out = out.replace(grouped, tag);
    }
    // Encoded forms: base64/URL/JSON-escaped dumps of the secret itself,
    // hex in either case, URL-encoding in either %XX case, and base64 of
    // the secret embedded in a larger blob or wrapped across lines.
    for (const form of encodedForms(secret)) {
      if (out.includes(form)) {
        out = out.split(form).join(tag);
      }
    }
    const hex = Buffer.from(secret, 'utf8').toString('hex');
    if (hex.length >= 8) {
      out = out.replace(new RegExp(hex, 'gi'), tag);
    }
    try {
      const urlEncoded = encodeURIComponent(secret);
      if (urlEncoded.length >= 8 && urlEncoded !== secret) {
        out = out.replace(new RegExp(escapeRegExp(urlEncoded), 'gi'), tag);
      }
    } catch {
      // Lone-surrogate secrets cannot be URL-encoded; exact forms above still apply.
    }
    for (const re of base64BlobPatterns(secret)) {
      out = out.replace(re, tag);
    }
  }
  return out;
}

export function scrubSensitiveText(input: string): string {
  if (!input) return input;
  pruneExpired();
  let out = scrubRegisteredSecrets(input);
  for (const { re, tag } of PATTERN_SCRUBS) {
    out = out.replace(re, tag);
  }
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED:AUTH]');
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [REDACTED:AUTH]');
  // URL userinfo passwords (https://user:pass@host/) are credentials too.
  out = out.replace(/(\/\/[^\s/:@]+:)[^\s/@]+(@)/g, '$1[REDACTED:AUTH]$2');
  out = out.replace(CREDENTIAL_ASSIGNMENT_RE, (_match, key: string, sep: string) => `${key}${sep}[REDACTED:CREDENTIAL]`);
  // Two-token Authorization values (Authorization: Token <secret>): runs
  // after the credential-assignment scrub, which eats only the scheme word.
  out = out.replace(/(\bauthorization\s*[:=]\s*)\S+\s+\S+/gi, '$1[REDACTED:AUTH]');
  out = out.replace(CARD_CANDIDATE_RE, (candidate) => {
    const digits = candidate.replace(/\D/g, '');
    return digits.length >= 13 && passesLuhn(digits) ? '[REDACTED:CARD]' : candidate;
  });
  // A truncated PEM block (no END line, e.g. a split terminal chunk) is still
  // key material. Fail safe: drop it and everything after it in this chunk.
  out = out.replace(TRUNCATED_PRIVATE_KEY_RE, '[REDACTED:PRIVATE_KEY]');
  return out;
}

function scrubUnknownInner(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return scrubSensitiveText(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[REDACTED:CIRCULAR]';
    seen.add(value);
    const mapped = value.map((item) => scrubUnknownInner(item, seen));
    // Path-based, not global, tracking: a shared but acyclic reference in a
    // sibling branch must survive its second appearance.
    seen.delete(value);
    return mapped;
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[REDACTED:CIRCULAR]';
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Keys are scrubbed too: a reflected secret in a key position must not
      // survive into tool results, logs, or audit records.
      out[scrubSensitiveText(k)] = scrubUnknownInner(v, seen);
    }
    seen.delete(value);
    return out;
  }
  return value;
}

export function scrubUnknown<T>(value: T): T {
  return scrubUnknownInner(value, new WeakSet()) as T;
}