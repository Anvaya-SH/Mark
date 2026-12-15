import fs from 'node:fs';
import path from 'node:path';
import type { CustomProviderConfig, UserPreferences } from '../shared/types.ts';
import { TOKENHARBOR_PROVIDER_PRESET } from '../shared/types.ts';

export { TOKENHARBOR_PROVIDER_PRESET };

export interface ResolvedCustomProvider {
  name: string;
  slug: string;
  baseUrl: string;
  model: string;
  keyEnv: string;
  apiKey: string;
  keySource: 'mark-api-key' | 'process-env' | 'mark-env' | 'missing';
}

function markHome(): string {
  return process.env.MARK_HOME || path.join(process.env.HOME || '/home/anvaya', '.mark');
}

/** Read a single value from ~/.mark/.env without logging/returning it anywhere else. */
export function readMarkEnvValue(keyEnv: string): string {
  if (!keyEnv || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) return '';
  try {
    const envPath = path.join(markHome(), '.env');
    const text = fs.readFileSync(envPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      if (trimmed.slice(0, eq).trim().replace(/^export\s+/, '') !== keyEnv) continue;
      let val = trimmed.slice(eq + 1).trim();
      const quote = val.startsWith('"') ? '"' : val.startsWith("'") ? "'" : '';
      if (quote) {
        const end = val.indexOf(quote, 1);
        val = end > 0 ? val.slice(1, end) : val.slice(1);
      } else {
        // Unquoted dotenv values: a whitespace-separated # starts a comment.
        val = val.split(/\s+#/)[0] || '';
      }
      return val.trim();
    }
  } catch {
    // Mark env file absent — caller falls back to process env / Mark-stored key.
  }
  return '';
}

export function resolveCustomProvider(prefs: Pick<UserPreferences, 'customProvider' | 'apiKeys' | 'activeModel'>): ResolvedCustomProvider {
  const cfg: CustomProviderConfig = prefs.customProvider || {};
  const isTokenHarbor =
    cfg.slug === TOKENHARBOR_PROVIDER_PRESET.slug ||
    cfg.name?.toLowerCase() === 'tokenharbor' ||
    (cfg.baseUrl || '').includes('tokenharbor.ai');
  const base = isTokenHarbor ? { ...TOKENHARBOR_PROVIDER_PRESET, ...cfg } : cfg;
  const name = base.name?.trim() || 'Custom';
  const slug =
    base.slug?.trim().toLowerCase() ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') ||
    'custom';
  // Only TokenHarbor inherits the preset's endpoint/model. A different custom
  // provider with a blank base URL or model stays blank (and fails honestly in
  // callCustomProviderChat) instead of silently calling TokenHarbor.
  const baseUrl = (base.baseUrl?.trim() || (isTokenHarbor ? TOKENHARBOR_PROVIDER_PRESET.baseUrl : '')).replace(/\/+$/, '');
  const model = base.model?.trim() || prefs.activeModel?.trim() || (isTokenHarbor ? TOKENHARBOR_PROVIDER_PRESET.model : '');
  const keyEnv = base.keyEnv?.trim() || (slug === 'tokenharbor' ? TOKENHARBOR_PROVIDER_PRESET.keyEnv : '');

  let apiKey = '';
  let keySource: ResolvedCustomProvider['keySource'] = 'missing';
  const stored = (prefs.apiKeys?.custom || '').trim();
  if (stored) {
    apiKey = stored;
    keySource = 'mark-api-key';
  } else if (keyEnv && process.env[keyEnv]?.trim()) {
    apiKey = process.env[keyEnv]!.trim();
    keySource = 'process-env';
  } else if (keyEnv) {
    const fromMark = readMarkEnvValue(keyEnv);
    if (fromMark) {
      apiKey = fromMark;
      keySource = 'mark-env';
    }
  }
  return { name, slug, baseUrl, model, keyEnv, apiKey, keySource };
}

export function customProviderStatus(prefs: Pick<UserPreferences, 'customProvider' | 'apiKeys' | 'activeModel' | 'activeProvider'>) {
  const r = resolveCustomProvider(prefs);
  return {
    ok: Boolean(r.apiKey),
    activeProvider: prefs.activeProvider,
    name: r.name,
    slug: r.slug,
    baseUrl: r.baseUrl,
    model: r.model,
    keyEnv: r.keyEnv,
    keyConfigured: Boolean(r.apiKey),
    keySource: r.keySource,
  };
}

export type CustomProviderErrorKind =
  | 'missing_api_key'
  | 'missing_base_url'
  | 'missing_model'
  | 'auth'
  | 'rate_limited'
  | 'model_not_found'
  | 'not_found'
  | 'bad_request'
  | 'provider_error'
  | 'timeout'
  | 'network'
  | 'malformed_response'
  | 'empty_completion';

/**
 * Typed provider failure: auth, rate-limit and missing-model are distinct
 * kinds (with honest retryability) instead of one opaque HTTP string.
 * Messages never contain the API key — provider detail is redacted
 * before it is embedded.
 */
export class CustomProviderError extends Error {
  readonly kind: CustomProviderErrorKind;
  readonly status?: number;
  readonly retryable: boolean;
  readonly providerCode?: string;
  constructor(opts: { kind: CustomProviderErrorKind; message: string; retryable: boolean; status?: number; providerCode?: string }) {
    super(opts.message);
    this.name = 'CustomProviderError';
    this.kind = opts.kind;
    this.retryable = opts.retryable;
    if (opts.status !== undefined) this.status = opts.status;
    if (opts.providerCode) this.providerCode = opts.providerCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join('[redacted]') : text;
}

/** Extract OpenAI-style {error:{code,message}} detail, bounded and redacted. */
function providerErrorDetail(bodyText: string, secret: string): { code?: string; message: string } {
  let code: string | undefined;
  let message = '';
  try {
    const json = JSON.parse(bodyText);
    const err = (json && typeof json === 'object' ? json.error : undefined) || json;
    const rawCode = err?.code;
    if (typeof rawCode === 'string' || typeof rawCode === 'number') {
      const cleaned = String(rawCode).replace(/[^\w.-]/g, '').slice(0, 80);
      if (cleaned) code = cleaned;
    }
    if (typeof err?.message === 'string') message = err.message;
  } catch { /* non-JSON error body — fall through to the bounded raw snippet */ }
  if (!message) message = bodyText;
  message = redactSecret(message.replace(/\s+/g, ' ').trim().slice(0, 200), secret);
  return code ? { code, message } : { message };
}

function httpProviderError(resolved: ResolvedCustomProvider, status: number, bodyText: string, retryAfter?: string): CustomProviderError {
  const { code, message: detail } = providerErrorDetail(bodyText, resolved.apiKey);
  const who = `Custom provider "${resolved.name}"`;
  const finish = (kind: CustomProviderErrorKind, retryable: boolean, headline: string, hint?: string) => {
    const parts = [headline];
    if (code) parts.push(`(code ${code})`);
    if (hint) parts.push(hint);
    if (detail && kind !== 'auth') parts.push(`Provider said: ${detail}`);
    return new CustomProviderError({ kind, message: redactSecret(parts.join(' '), resolved.apiKey), retryable, status, providerCode: code });
  };
  if (status === 401 || status === 403) {
    return finish('auth', false, `${who} rejected the API key (HTTP ${status}).`, `Update the key in Settings${resolved.keyEnv ? ` or set ${resolved.keyEnv} in ~/.mark/.env` : ''}.`);
  }
  if (status === 429) {
    const secs = retryAfter && /^\d+$/.test(retryAfter.trim()) ? retryAfter.trim() : '';
    return finish('rate_limited', true, `${who} rate limited the request (HTTP 429).`, secs ? `Retry after ${secs}s.` : 'Wait and retry.');
  }
  const modelish = /model/i.test(`${code || ''} ${detail}`);
  if (status === 404 && modelish) {
    return finish('model_not_found', false, `${who} does not have model "${resolved.model}" (HTTP 404).`, 'Check the model name in Settings.');
  }
  if (status === 404) {
    return finish('not_found', false, `${who} endpoint not found (HTTP 404) at ${resolved.baseUrl}.`, 'Check the provider base URL and model in Settings.');
  }
  if (status === 400 && modelish) {
    return finish('model_not_found', false, `${who} could not use model "${resolved.model}" (HTTP 400).`, 'Check the model name in Settings.');
  }
  if (status === 400) return finish('bad_request', false, `${who} rejected the request (HTTP 400).`);
  if (status === 408 || status === 409 || status === 425 || status >= 500) {
    return finish('provider_error', true, `${who} failed (HTTP ${status}).`, 'Retry shortly.');
  }
  return finish('provider_error', false, `${who} failed (HTTP ${status}).`);
}

/** OpenAI-compatible chat completions call (used for the custom-provider test endpoint and as a MarkCore fallback). */
export async function callCustomProviderChat(opts: {
  resolved: ResolvedCustomProvider;
  messages: Array<{ role: string; content: string }>;
  maxTokens?: number;
  timeoutMs?: number;
}): Promise<{ content: string; modelUsed: string }> {
  const { resolved } = opts;
  if (!resolved.apiKey) {
    throw new CustomProviderError({
      kind: 'missing_api_key',
      retryable: false,
      message: resolved.keyEnv
        ? `No API key for custom provider "${resolved.name}". Set ${resolved.keyEnv} in ~/.mark/.env (Mark agent config) or paste an override key in Settings.`
        : `No API key for custom provider "${resolved.name}".`,
    });
  }
  if (!resolved.baseUrl?.trim()) {
    throw new CustomProviderError({
      kind: 'missing_base_url',
      retryable: false,
      message: `Custom provider "${resolved.name}" has no base URL. Set the provider base URL in Settings.`,
    });
  }
  if (!resolved.model?.trim()) {
    throw new CustomProviderError({
      kind: 'missing_model',
      retryable: false,
      message: `Custom provider "${resolved.name}" has no model selected. Pick a model in Settings.`,
    });
  }
  const timeoutMs = opts.timeoutMs ?? 60000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(`${resolved.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resolved.apiKey}`,
        },
        body: JSON.stringify({
          model: resolved.model,
          messages: opts.messages,
          max_tokens: opts.maxTokens ?? 800,
          // DeepSeek thinking models default to max effort on the provider;
          // high keeps replies fast (matches Mark agent.reasoning_effort).
          ...(/deepseek/i.test(resolved.model) ? { reasoning_effort: 'high' } : {}),
        }),
      });
    } catch (err) {
      const errName = (err as { name?: unknown } | null)?.name;
      if (controller.signal.aborted || errName === 'AbortError') {
        throw new CustomProviderError({
          kind: 'timeout',
          retryable: true,
          message: `Custom provider "${resolved.name}" timed out after ${timeoutMs}ms. Retry shortly.`,
        });
      }
      const rawMsg = err instanceof Error ? err.message : 'network error';
      throw new CustomProviderError({
        kind: 'network',
        retryable: true,
        message: redactSecret(`Custom provider "${resolved.name}" could not be reached (${rawMsg.slice(0, 200)}). Check the base URL and your connection.`, resolved.apiKey),
      });
    }
    const bodyText = await res.text().catch(() => '');
    if (!res.ok) {
      let retryAfter: string | undefined;
      try { retryAfter = res.headers?.get('retry-after') ?? undefined; } catch { /* header unreadable */ }
      throw httpProviderError(resolved, res.status, bodyText, retryAfter);
    }
    let json: any;
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new CustomProviderError({
        kind: 'malformed_response',
        retryable: false,
        status: res.status,
        message: `Custom provider "${resolved.name}" returned a non-JSON response (HTTP ${res.status}).`,
      });
    }
    const rawContent = json?.choices?.[0]?.message?.content;
    let content = '';
    if (typeof rawContent === 'string') content = rawContent;
    else if (Array.isArray(rawContent)) {
      content = rawContent.map((part: any) => (typeof part === 'string' ? part : String(part?.text || part?.content || ''))).join('');
    } else if (typeof rawContent === 'number') content = String(rawContent);
    content = content.trim();
    if (!content) {
      throw new CustomProviderError({
        kind: 'empty_completion',
        retryable: true,
        status: res.status,
        message: `Custom provider "${resolved.name}" returned an empty completion.`,
      });
    }
    return { content, modelUsed: String(json?.model || resolved.model) };
  } finally {
    clearTimeout(timer);
  }
}
