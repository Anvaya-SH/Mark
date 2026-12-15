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
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, tag: '[REDACTED:PRIVATE_KEY]' },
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
  /\b(password|passwd|passcode|pwd|passphrase|secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|session[_-]?token|refresh[_-]?token|token|totp|otp|pin|cvv|card[_-]?number|private[_-]?key)\b["']?(\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&\]]+)/gi;

const TRUNCATED_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const CARD_CANDIDATE_RE = /\b(?:\d[ -]?){12,18}\d\b/g;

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
  const existing = registry.find((e) => e.secret === clean);
  if (existing) {
    existing.addedAt = now;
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
    // Digit codes are commonly displayed grouped (123 456, 123-456).
    if (/^\d{5,8}$/.test(secret)) {
      const grouped = new RegExp(secret.split('').join('[\\s-]?'), 'g');
      out = out.replace(grouped, tag);
    }
    // Long alphanumeric seeds/keys are commonly displayed space-grouped.
    if (/^[A-Za-z0-9]{16,}$/.test(secret)) {
      const grouped = new RegExp(secret.split('').join('\\s*'), 'gi');
      out = out.replace(grouped, tag);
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
  out = out.replace(CREDENTIAL_ASSIGNMENT_RE, (_match, key: string, sep: string) => `${key}${sep}[REDACTED:CREDENTIAL]`);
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
    return value.map((item) => scrubUnknownInner(item, seen));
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
    return out;
  }
  return value;
}

export function scrubUnknown<T>(value: T): T {
  return scrubUnknownInner(value, new WeakSet()) as T;
}