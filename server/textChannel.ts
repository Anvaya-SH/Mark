/**
 * Provider-agnostic text channel — Mark's open analogue of Mark's
 * iMessage/RCS texting (Mark full-capture audit, slice C).
 *
 * Apple iMessage has no open API, so Mark ships the open equivalent: a
 * bridge (RCS/SMS/WhatsApp/Telegram/... provider) POSTs inbound texts to
 * POST /api/text/inbound, Mark runs the normal agent turn into the mapped
 * conversation, and POSTs the reply to MARK_TEXT_WEBHOOK_URL. When no
 * webhook URL is configured, outbound records stay 'queued' — delivery is
 * never reported for a message that was not actually sent.
 *
 * Central integration supplies via deps (see registerTextChannel):
 * - runTurn: server/agent.ts runAgentTurn.
 * - saveUserMessage: server/db.ts saveMessage (runAgentTurn expects the
 *   user prompt already persisted, and filters history by userMessageId).
 * - findOrCreateConversation (alias resolveConversation): REQUIRED
 *   sender -> conversationId resolver. There is deliberately no hardcoded
 *   default conversation; registering without a resolver makes inbound
 *   handling fail with a 500 config error instead of silently posting
 *   into an arbitrary thread.
 *
 * Env:
 * - MARK_TEXT_WEBHOOK_URL: outbound bridge endpoint. Unset => queued.
 * - MARK_TEXT_CHANNEL_SECRET: shared secret. When set, inbound requests
 *   must send it as the 'x-mark-text-secret' header. When unset the
 *   endpoint still works and status reports secretConfigured:false.
 *   Never hardcode a secret; deps.secret / deps.secretOk override env.
 *
 * This module imports no agent/db runtime code so it can be unit-tested
 * with fakes without opening the real database. All effects arrive
 * through injected deps; the express.json() body parser must already be
 * mounted by the host app (server/index.ts does this centrally).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type { ChatMessage } from '../shared/types.ts';

export const TEXT_SECRET_HEADER = 'x-mark-text-secret';
export const TEXT_WEBHOOK_URL_ENV = 'MARK_TEXT_WEBHOOK_URL';
export const TEXT_CHANNEL_SECRET_ENV = 'MARK_TEXT_CHANNEL_SECRET';
export const NO_TEXT_PROVIDER_REASON =
  'No text provider configured (set MARK_TEXT_WEBHOOK_URL)';

const DEFAULT_PROVIDER = 'webhook';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Hard upper bound for the outbound webhook timeout (fail-fast). */
export const TEXT_WEBHOOK_MAX_TIMEOUT_MS = 120_000;

export type TextDeliveryState = 'delivered' | 'queued' | 'failed';

export interface TextRecord {
  id: string;
  direction: 'in' | 'out';
  /** Inbound sender (direction 'in'). */
  from?: string;
  /** Outbound recipient (direction 'out'). */
  to?: string;
  body: string;
  conversationId?: string;
  provider?: string;
  providerMessageId?: string;
  /**
   * Inbound records are 'delivered' once accepted from the provider.
   * Outbound records are 'delivered' only after a 2xx from the webhook,
   * otherwise 'queued' (never fake-sent).
   */
  delivery: TextDeliveryState;
  error?: string;
  createdAt: string;
}

/** Injectable persistence port. The in-memory implementation is the default. */
export interface TextRecordStore {
  add(record: TextRecord): void | Promise<void>;
  list(): TextRecord[] | Promise<TextRecord[]>;
  hasProviderMessage?(provider: string, providerMessageId: string): boolean | Promise<boolean>;
  remove?(id: string): void | Promise<void>;
}

export interface TextChannelDeps {
  runTurn: (opts: {
    conversationId: string;
    userText: string;
    userMessageId: string;
  }) => Promise<ChatMessage | { content: string; id?: string } | string>;
  /** Maps an inbound sender to a conversation id (creates one if needed). */
  findOrCreateConversation?: (sender: {
    from: string;
    provider?: string;
  }) => string | Promise<string>;
  /** Alias for findOrCreateConversation; takes precedence when both are set. */
  resolveConversation?: (sender: {
    from: string;
    provider?: string;
  }) => string | Promise<string>;
  saveUserMessage?: (msg: ChatMessage) => void | Promise<void>;
  store?: TextRecordStore;
  fetchFn?: typeof fetch;
  /** Overrides MARK_TEXT_WEBHOOK_URL. Empty string means 'not configured'. */
  webhookUrl?: string;
  /** Overrides MARK_TEXT_CHANNEL_SECRET. */
  secret?: string;
  /** Custom secret predicate; takes precedence over secret/env when set. */
  secretOk?: (provided: string | undefined) => boolean;
  timeoutMs?: number;
  now?: () => string;
  idFactory?: () => string;
}

export interface InboundTextInput {
  from: string;
  body: string;
  providerMessageId?: string;
  provider?: string;
  /** Supplied by the HTTP layer from the x-mark-text-secret header. */
  providedSecret?: string;
}

export interface OutboundTextInput {
  to: string;
  body: string;
  conversationId?: string;
  provider?: string;
}

export interface TextDeliveryStatus {
  delivered: boolean;
  queued: boolean;
  reason?: string;
  error?: string;
  status?: number;
  duplicate?: boolean;
}

export interface DeliverTextResult extends TextDeliveryStatus {
  record: TextRecord;
}

export interface HandleInboundResult {
  duplicate: boolean;
  conversationId?: string;
  userMessageId?: string;
  /** Agent reply text ('' when duplicate or silently suppressed). */
  reply: string;
  replyMessageId?: string;
  inboundRecord?: TextRecord;
  outboundRecord?: TextRecord;
  delivery: TextDeliveryStatus;
}

export class TextChannelError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'TextChannelError';
    this.status = status;
  }
}

/**
 * Constant-time-ish secret check: both values are hashed to fixed-length
 * digests before timingSafeEqual, so length differences do not leak via
 * an early length mismatch. An unset expected secret means 'no secret
 * configured' and passes (status reports secretConfigured:false).
 */
export function isSecretOk(
  provided: string | undefined | null,
  expected: string | undefined | null,
): boolean {
  if (!expected) return true;
  if (!provided) return false;
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function providerKey(provider: string | undefined): string {
  const trimmed = provider?.trim();
  return trimmed ? trimmed : DEFAULT_PROVIDER;
}

function expectedSecret(deps: TextChannelDeps): string {
  return deps.secret ?? process.env[TEXT_CHANNEL_SECRET_ENV] ?? '';
}

function configuredWebhookUrl(deps: TextChannelDeps): string {
  return (deps.webhookUrl ?? process.env[TEXT_WEBHOOK_URL_ENV] ?? '').trim();
}

function checkSecret(provided: string | undefined, deps: TextChannelDeps): boolean {
  if (deps.secretOk) return deps.secretOk(provided);
  return isSecretOk(provided, expectedSecret(deps));
}

function defaultId(): string {
  return 'txt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

// Local copy of the silent-reply predicate (server/markCapabilities.ts
// isNoMsgResponse) so this module stays free of agent/db imports. A
// NO_MSG reply must never be delivered to a texting user verbatim.
function isSilentReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // Keep in sync with markCapabilities.isNoMsgResponse: strip markdown
  // backticks models wrap the sentinel in, or it leaks verbatim.
  const normalized = trimmed.replace(/`/g, '').trim();
  if (!normalized) return true;
  return (
    normalized === '^)!<NO_MSG>' ||
    normalized === '<NO_MSG>' ||
    normalized.startsWith('^)!<NO_MSG>') ||
    normalized.endsWith('<NO_MSG>')
  );
}

function dedupeKey(provider: string, providerMessageId: string): string {
  return provider + ':' + providerMessageId;
}

// In-flight inbound reservations, keyed by the record store. The duplicate
// check and the store write are separated by awaits (resolver, persistence),
// so two concurrent retries of the same provider message could both pass
// the check and run the turn twice. Reserving synchronously -- before any
// await after validation -- closes that window; the reservation is released
// once the inbound record is persisted (the store then dedupes) or on any
// failure before persistence (so a genuine retry can still proceed).
const inFlightInboundByStore = new WeakMap<TextRecordStore, Set<string>>();

function tryReserveInbound(store: TextRecordStore, key: string): boolean {
  let keys = inFlightInboundByStore.get(store);
  if (!keys) {
    keys = new Set<string>();
    inFlightInboundByStore.set(store, keys);
  }
  if (keys.has(key)) return false;
  keys.add(key);
  return true;
}

function releaseInboundReservation(store: TextRecordStore, key: string): void {
  inFlightInboundByStore.get(store)?.delete(key);
}

/** Strip the webhook URL (may carry userinfo/tokens) from a fetch error. */
function scrubDeliveryError(message: string, url: string): string {
  let out = message;
  if (url) out = out.split(url).join('[webhook-url]');
  out = out.replace(/(\/\/)[^/@\s]+@/g, '$1[redacted]@');
  out = out.replace(/([?&#](?:access[_-]?token|refresh[_-]?token|token|secret|password|passwd|api[_-]?key|x-api-key|key|auth|signature|credential|session)=)[^&\s#]+/gi, '$1[redacted]');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]');
  out = out.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, 'Basic [redacted]');
  return out.slice(0, 300);
}

/** In-memory TextRecordStore with provider+id idempotency tracking. */
export class InMemoryTextRecordStore implements TextRecordStore {
  private records: TextRecord[] = [];
  private seen = new Set<string>();

  add(record: TextRecord): void {
    this.records.push({ ...record });
    if (record.direction === 'in' && record.providerMessageId) {
      this.seen.add(dedupeKey(providerKey(record.provider), record.providerMessageId));
    }
  }

  list(): TextRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  hasProviderMessage(provider: string, providerMessageId: string): boolean {
    return this.seen.has(dedupeKey(providerKey(provider), providerMessageId));
  }

  remove(id: string): void {
    const index = this.records.findIndex((record) => record.id === id);
    if (index < 0) return;
    const removed = this.records[index];
    this.records.splice(index, 1);
    const removedProviderMessageId = removed.providerMessageId;
    if (removed.direction === 'in' && removedProviderMessageId) {
      const key = dedupeKey(providerKey(removed.provider), removedProviderMessageId);
      const stillPresent = this.records.some(
        (record) =>
          record.direction === 'in' &&
          record.providerMessageId === removedProviderMessageId &&
          dedupeKey(providerKey(record.provider), removedProviderMessageId) === key,
      );
      if (!stillPresent) this.seen.delete(key);
    }
  }

  queuedCount(): number {
    return this.records.filter(
      (record) => record.direction === 'out' && record.delivery === 'queued',
    ).length;
  }
}

export function createInMemoryTextRecordStore(): InMemoryTextRecordStore {
  return new InMemoryTextRecordStore();
}

/** Shared default store used when deps.store is not supplied. */
export const defaultTextRecordStore = createInMemoryTextRecordStore();

function storeOf(deps: TextChannelDeps): TextRecordStore {
  return deps.store ?? defaultTextRecordStore;
}

async function findInboundDuplicate(
  store: TextRecordStore,
  provider: string,
  providerMessageId: string,
): Promise<TextRecord | undefined> {
  const records = await store.list();
  const existing = records.find(
    (record) =>
      record.direction === 'in' &&
      record.providerMessageId === providerMessageId &&
      providerKey(record.provider) === provider,
  );
  if (existing) return existing;
  if (store.hasProviderMessage && (await store.hasProviderMessage(provider, providerMessageId))) {
    return undefined;
  }
  return undefined;
}

async function removeRecordBestEffort(store: TextRecordStore, id: string): Promise<void> {
  if (!store.remove) return;
  try {
    await store.remove(id);
  } catch {
    // Best-effort idempotency rollback; the original error matters more.
  }
}

/**
 * Deliver an outbound text via the configured webhook. Returns
 * delivered:true only on a 2xx response. With no webhook URL configured,
 * or on HTTP/network failure, the record is stored as queued and the
 * result says so honestly.
 */
export async function deliverText(
  input: OutboundTextInput,
  deps: Partial<TextChannelDeps> = {},
): Promise<DeliverTextResult> {
  if (typeof input?.to !== 'string' || !input.to.trim() || typeof input?.body !== 'string' || !input.body.trim()) {
    throw new TextChannelError('Text delivery requires non-empty "to" and "body"', 400);
  }
  const store = storeOf(deps as TextChannelDeps);
  const now = deps.now ?? (() => new Date().toISOString());
  const makeId = deps.idFactory ?? defaultId;
  const provider = providerKey(input.provider);
  const url = configuredWebhookUrl(deps as TextChannelDeps);

  const persist = async (delivery: TextDeliveryState, error?: string): Promise<TextRecord> => {
    const record: TextRecord = {
      id: makeId(),
      direction: 'out',
      to: input.to,
      body: input.body,
      provider,
      delivery,
      createdAt: now(),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(error ? { error } : {}),
    };
    await store.add(record);
    return record;
  };

  if (!url) {
    const record = await persist('queued');
    return { delivered: false, queued: true, reason: NO_TEXT_PROVIDER_REASON, record };
  }

  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const timeoutMs =
    deps.timeoutMs !== undefined && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.min(deps.timeoutMs, TEXT_WEBHOOK_MAX_TIMEOUT_MS)
      : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let status: number | undefined;
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: input.to,
        body: input.body,
        conversationId: input.conversationId ?? null,
        provider,
      }),
      signal: controller.signal,
    });
    status = typeof response?.status === 'number' ? response.status : undefined;
    const ok = status !== undefined ? status >= 200 && status < 300 : Boolean(response?.ok);
    if (!ok) {
      const error = 'Text webhook returned HTTP ' + (status ?? 'unknown');
      const record = await persist('queued', error);
      return { delivered: false, queued: true, error, ...(status !== undefined ? { status } : {}), record };
    }
    const record = await persist('delivered');
    return { delivered: true, queued: false, ...(status !== undefined ? { status } : {}), record };
  } catch (error) {
    const message =
      error instanceof Error && error.name === 'AbortError'
        ? 'Text webhook request timed out after ' + timeoutMs + 'ms'
        : error instanceof Error
          ? scrubDeliveryError(error.message, url)
          : 'Text webhook request failed';
    const record = await persist('queued', message);
    return { delivered: false, queued: true, error: message, record };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Handle one inbound text: secret check, idempotency by
 * provider+providerMessageId, sender -> conversation resolution, agent
 * turn, then outbound reply delivery. The turn runs at most once per
 * provider message id; retries return { duplicate: true }.
 */
export async function handleInboundText(
  input: InboundTextInput,
  deps: TextChannelDeps,
): Promise<HandleInboundResult> {
  if (typeof input?.from !== 'string' || !input.from.trim() || typeof input?.body !== 'string' || !input.body.trim()) {
    throw new TextChannelError('Text inbound requires non-empty "from" and "body"', 400);
  }
  if (!checkSecret(input.providedSecret, deps)) {
    throw new TextChannelError('Invalid text channel secret', 401);
  }

  const provider = providerKey(input.provider);
  const store = storeOf(deps);
  const now = deps.now ?? (() => new Date().toISOString());
  const makeId = deps.idFactory ?? defaultId;

  let reservationKey: string | null = null;
  if (input.providerMessageId) {
    reservationKey = dedupeKey(provider, input.providerMessageId);
    if (!tryReserveInbound(store, reservationKey)) {
      return {
        duplicate: true,
        conversationId: undefined,
        reply: '',
        delivery: { delivered: false, queued: false, duplicate: true },
      };
    }
    try {
      const existing = await findInboundDuplicate(store, provider, input.providerMessageId);
      const isDuplicate =
        existing !== undefined ||
        (store.hasProviderMessage
          ? await store.hasProviderMessage(provider, input.providerMessageId)
          : false);
      if (isDuplicate) {
        releaseInboundReservation(store, reservationKey);
        reservationKey = null;
        return {
          duplicate: true,
          conversationId: existing?.conversationId,
          reply: '',
          inboundRecord: existing,
          delivery: { delivered: false, queued: false, duplicate: true },
        };
      }
    } catch (error) {
      if (reservationKey) releaseInboundReservation(store, reservationKey);
      reservationKey = null;
      throw error;
    }
  }

  let conversationId: string;
  let inboundRecord: TextRecord;
  try {
    const resolver = deps.resolveConversation ?? deps.findOrCreateConversation;
    if (!resolver) {
      throw new TextChannelError(
        'Text channel conversation resolver not configured (supply findOrCreateConversation at register time)',
        500,
      );
    }
    conversationId = await resolver({ from: input.from, provider });
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      throw new TextChannelError('Text channel resolver returned no conversationId', 500);
    }

    inboundRecord = {
      id: makeId(),
      direction: 'in',
      from: input.from,
      body: input.body,
      provider,
      delivery: 'delivered',
      createdAt: now(),
      conversationId,
      ...(input.providerMessageId ? { providerMessageId: input.providerMessageId } : {}),
    };
    // Record inbound before running the turn so a provider retry racing
    // this request is deduped. Rolled back if persistence or the turn fails.
    await store.add(inboundRecord);
  } catch (error) {
    if (reservationKey) releaseInboundReservation(store, reservationKey);
    reservationKey = null;
    throw error;
  }
  // The persisted record is now the dedupe authority for this message id.
  if (reservationKey) releaseInboundReservation(store, reservationKey);
  reservationKey = null;

  const userMessageId = makeId();
  try {
    if (deps.saveUserMessage) {
      await deps.saveUserMessage({
        id: userMessageId,
        conversationId,
        role: 'user',
        content: input.body,
        createdAt: now(),
      });
    }
  } catch (error) {
    await removeRecordBestEffort(store, inboundRecord.id);
    throw error;
  }

  let rawReply: Awaited<ReturnType<TextChannelDeps['runTurn']>>;
  try {
    rawReply = await deps.runTurn({ conversationId, userText: input.body, userMessageId });
  } catch (error) {
    await removeRecordBestEffort(store, inboundRecord.id);
    throw error;
  }

  const reply = typeof rawReply === 'string' ? rawReply : (rawReply?.content ?? '');
  const replyMessageId = typeof rawReply === 'string' ? undefined : rawReply?.id;

  if (isSilentReply(reply)) {
    return {
      duplicate: false,
      conversationId,
      userMessageId,
      reply: '',
      ...(replyMessageId ? { replyMessageId } : {}),
      inboundRecord,
      delivery: {
        delivered: false,
        queued: false,
        reason: 'Agent reply was silent (NO_MSG); nothing to deliver',
      },
    };
  }

  let outboundRecord: TextRecord | undefined;
  let delivery: TextDeliveryStatus;
  try {
    const delivered = await deliverText(
      { to: input.from, body: reply, conversationId, provider },
      deps,
    );
    outboundRecord = delivered.record;
    delivery = {
      delivered: delivered.delivered,
      queued: delivered.queued,
      ...(delivered.reason ? { reason: delivered.reason } : {}),
      ...(delivered.error ? { error: delivered.error } : {}),
      ...(delivered.status !== undefined ? { status: delivered.status } : {}),
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? scrubDeliveryError(error.message, configuredWebhookUrl(deps))
        : 'Text delivery failed';
    delivery = { delivered: false, queued: true, error: message };
  }

  return {
    duplicate: false,
    conversationId,
    userMessageId,
    reply,
    ...(replyMessageId ? { replyMessageId } : {}),
    inboundRecord,
    outboundRecord,
    delivery,
  };
}

function stringField(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function optionalStringField(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  return value?.[0];
}

/**
 * Register the text-channel routes on the host express app:
 * - POST /api/text/inbound   { from, body, providerMessageId?, provider? }
 * - GET  /api/text/status    { providerConfigured, secretConfigured, queuedCount, ... }
 * - GET  /api/text/records   { records }
 *
 * Logs nothing. Requires the host app to have mounted express.json().
 */
export function registerTextChannel(app: Express, deps: TextChannelDeps): void {
  const store = storeOf(deps);
  const effectiveDeps: TextChannelDeps = { ...deps, store };

  app.post('/api/text/inbound', async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const providedSecret =
        req.get?.(TEXT_SECRET_HEADER) ?? headerValue(req.headers[TEXT_SECRET_HEADER]);
      const result = await handleInboundText(
        {
          from: stringField(body.from),
          body: stringField(body.body),
          providerMessageId: optionalStringField(body.providerMessageId),
          provider: optionalStringField(body.provider),
          providedSecret,
        },
        effectiveDeps,
      );
      res.status(200).json({
        ok: true,
        duplicate: result.duplicate,
        conversationId: result.conversationId ?? null,
        userMessageId: result.userMessageId ?? null,
        reply: result.reply,
        delivery: result.delivery,
        inboundRecord: result.inboundRecord ?? null,
        outboundRecord: result.outboundRecord ?? null,
      });
    } catch (error) {
      if (error instanceof TextChannelError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      res.status(500).json({ error: 'Failed to process inbound text message' });
    }
  });

  app.get('/api/text/status', async (_req: Request, res: Response) => {
    const records = await store.list();
    res.status(200).json({
      providerConfigured: Boolean(configuredWebhookUrl(effectiveDeps)),
      secretConfigured: Boolean(expectedSecret(effectiveDeps) || effectiveDeps.secretOk),
      queuedCount: records.filter(
        (record) => record.direction === 'out' && record.delivery === 'queued',
      ).length,
      inboundCount: records.filter((record) => record.direction === 'in').length,
      outboundCount: records.filter((record) => record.direction === 'out').length,
    });
  });

  app.get('/api/text/records', async (_req: Request, res: Response) => {
    const records = await store.list();
    res.status(200).json({ records });
  });
}

/** Alias matching the audit's register(app, deps) registrar convention. */
export const register = registerTextChannel;