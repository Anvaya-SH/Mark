import crypto from 'node:crypto';

interface RedactEntry {
  secret: string;
  hashPrefix: string;
  addedAt: number;
}

const MAX_ENTRIES = 128;
const TTL_MS = 60 * 60 * 1000;
const registry: RedactEntry[] = [];

const PATTERN_SCRUBS: Array<{ re: RegExp; tag: string }> = [
  { re: /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, tag: '[REDACTED:PRIVATE_KEY]' },
  { re: /\b(?:sk-(?:proj-|svcacct-|ant-)?[A-Za-z0-9_-]{16,})\b/g, tag: '[REDACTED:API_KEY]' },
  { re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, tag: '[REDACTED:GITHUB_TOKEN]' },
  { re: /\b(?:AIza[0-9A-Za-z_-]{20,})\b/g, tag: '[REDACTED:GOOGLE_KEY]' },
  { re: /\b(?:gsk_[A-Za-z0-9]{20,})\b/g, tag: '[REDACTED:GROQ_KEY]' },
];

function pruneExpired(now = Date.now()): void {
  for (let i = registry.length - 1; i >= 0; i--) {
    if (now - registry[i].addedAt > TTL_MS) {
      registry.splice(i, 1);
    }
  }
}

/**
 * Register a sensitive plaintext value in the in-memory DLP boundary so no
 * browser dump, OCR result, terminal stdout, or audit log can leak it back to LLMs.
 */
export function registerRedactedSecret(secret?: string | null): void {
  const clean = typeof secret === 'string' ? secret.trim() : '';
  if (clean.length < 5) return;
  const now = Date.now();
  pruneExpired(now);
  if (registry.some((e) => e.secret === clean)) return;
  const hashPrefix = crypto.createHash('sha256').update(clean, 'utf8').digest('hex').slice(0, 8);
  registry.push({ secret: clean, hashPrefix, addedAt: now });
  if (registry.length > MAX_ENTRIES) {
    registry.shift();
  }
}

export function clearRegisteredRedactions(): void {
  registry.length = 0;
}

export function scrubSensitiveText(input: string): string {
  if (!input) return input;
  pruneExpired();
  let out = input;
  for (const entry of registry) {
    if (entry.secret && out.includes(entry.secret)) {
      out = out.split(entry.secret).join(`[REDACTED:VAULT#${entry.hashPrefix}]`);
    }
  }
  for (const { re, tag } of PATTERN_SCRUBS) {
    out = out.replace(re, tag);
  }
  return out;
}

export function scrubUnknown<T>(value: T): T {
  if (typeof value === 'string') {
    return scrubSensitiveText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknown(item)) as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v);
    }
    return out as T;
  }
  return value;
}
