import express from 'express';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../shared/types';
import {
  createInMemoryTextRecordStore,
  deliverText,
  handleInboundText,
  isSecretOk,
  NO_TEXT_PROVIDER_REASON,
  registerTextChannel,
  TEXT_CHANNEL_SECRET_ENV,
  TEXT_SECRET_HEADER,
  TEXT_WEBHOOK_URL_ENV,
  TextChannelError,
  type TextChannelDeps,
} from '../server/textChannel';

const FROM = '+15550101010';
const WEBHOOK_URL = 'https://text-bridge.example.test/send';
const TEST_SECRET = 'test-only-text-secret';

function fakeResponse(status: number) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => '',
  } as unknown as Response;
}

function makeDeps(overrides: Partial<TextChannelDeps> = {}) {
  const store = createInMemoryTextRecordStore();
  const runTurn = vi.fn(async ({ userText }: { userText: string }) => ({
    content: 'reply to: ' + userText,
  }));
  const findOrCreateConversation = vi.fn(async ({ from }: { from: string }) => 'conv-' + from);
  const saveUserMessage = vi.fn((_msg: ChatMessage) => undefined);
  const deps: TextChannelDeps = {
    runTurn,
    findOrCreateConversation,
    saveUserMessage,
    store,
    webhookUrl: WEBHOOK_URL,
    fetchFn: vi.fn(async () => fakeResponse(200)) as unknown as typeof fetch,
    ...overrides,
  };
  return { deps, store, runTurn, findOrCreateConversation, saveUserMessage };
}

describe('text channel (slice C)', () => {
  let prevWebhookUrl: string | undefined;
  let prevSecret: string | undefined;

  beforeEach(() => {
    prevWebhookUrl = process.env[TEXT_WEBHOOK_URL_ENV];
    prevSecret = process.env[TEXT_CHANNEL_SECRET_ENV];
    delete process.env[TEXT_WEBHOOK_URL_ENV];
    delete process.env[TEXT_CHANNEL_SECRET_ENV];
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (prevWebhookUrl === undefined) delete process.env[TEXT_WEBHOOK_URL_ENV];
    else process.env[TEXT_WEBHOOK_URL_ENV] = prevWebhookUrl;
    if (prevSecret === undefined) delete process.env[TEXT_CHANNEL_SECRET_ENV];
    else process.env[TEXT_CHANNEL_SECRET_ENV] = prevSecret;
    vi.clearAllMocks();
  });

  it('isSecretOk: unset expected passes, wrong secret fails, right secret passes', () => {
    expect(isSecretOk(undefined, '')).toBe(true);
    expect(isSecretOk('anything', '')).toBe(true);
    expect(isSecretOk(undefined, TEST_SECRET)).toBe(false);
    expect(isSecretOk('wrong-secret', TEST_SECRET)).toBe(false);
    expect(isSecretOk(TEST_SECRET, TEST_SECRET)).toBe(true);
  });

  it('inbound happy path: turn runs, user message saved, reply delivered via webhook 200', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return fakeResponse(200);
    });
    const { deps, store, runTurn, findOrCreateConversation, saveUserMessage } = makeDeps({
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const result = await handleInboundText(
      { from: FROM, body: 'hello mark', provider: 'rcs', providerMessageId: 'rcs-msg-1' },
      deps,
    );

    expect(result.duplicate).toBe(false);
    expect(result.reply).toBe('reply to: hello mark');
    expect(result.delivery).toMatchObject({ delivered: true, queued: false, status: 200 });
    expect(result.outboundRecord?.delivery).toBe('delivered');
    expect(result.conversationId).toBe('conv-' + FROM);

    expect(findOrCreateConversation).toHaveBeenCalledTimes(1);
    expect(findOrCreateConversation).toHaveBeenCalledWith({ from: FROM, provider: 'rcs' });
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-' + FROM, userText: 'hello mark' }),
    );
    expect(saveUserMessage).toHaveBeenCalledTimes(1);
    const saved = (saveUserMessage.mock.calls as unknown as Array<[ChatMessage]>)[0][0];
    expect(saved.role).toBe('user');
    expect(saved.content).toBe('hello mark');
    expect(saved.conversationId).toBe('conv-' + FROM);
    const turnOpts = (runTurn.mock.calls as unknown as Array<[Record<string, string>]>)[0][0];
    expect(turnOpts.userMessageId).toBe(saved.id);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(seen[0].url).toBe(WEBHOOK_URL);
    const payload = JSON.parse(String(seen[0].init.body)) as Record<string, string>;
    expect(payload.to).toBe(FROM);
    expect(payload.body).toBe('reply to: hello mark');

    const records = store.list();
    expect(records.map((r) => r.direction)).toEqual(['in', 'out']);
    expect(records[0]).toMatchObject({ provider: 'rcs', providerMessageId: 'rcs-msg-1' });
    expect(records[1]).toMatchObject({ to: FROM, delivery: 'delivered' });
  });

  it('backtick-wrapped NO_MSG reply is silent: nothing delivered verbatim', async () => {
    const { deps } = makeDeps({
      runTurn: vi.fn(async () => ({ content: '`<NO_MSG>`' })),
    });

    const result = await handleInboundText({ from: FROM, body: 'ping' }, deps);

    expect(result.reply).toBe('');
    expect(result.delivery).toMatchObject({
      delivered: false,
      queued: false,
      reason: 'Agent reply was silent (NO_MSG); nothing to deliver',
    });
  });

  it('outbound with no webhook URL configured is queued and NEVER delivered', async () => {
    const { deps, store } = makeDeps({ webhookUrl: '' });

    const result = await deliverText({ to: FROM, body: 'anyone there?' }, deps);

    expect(result.delivered).toBe(false);
    expect(result.queued).toBe(true);
    expect(result.reason).toBe(NO_TEXT_PROVIDER_REASON);
    expect(result.record.delivery).toBe('queued');
    expect(result.record.direction).toBe('out');
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0].delivery).toBe('queued');
    expect(store.queuedCount()).toBe(1);
  });

  it('inbound with no webhook URL: reply produced but delivery queued, not delivered', async () => {
    const { deps, runTurn } = makeDeps({ webhookUrl: '' });

    const result = await handleInboundText({ from: FROM, body: 'ping' }, deps);

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(result.reply).toBe('reply to: ping');
    expect(result.delivery.delivered).toBe(false);
    expect(result.delivery.queued).toBe(true);
    expect(result.delivery.reason).toBe(NO_TEXT_PROVIDER_REASON);
    expect(result.outboundRecord?.delivery).toBe('queued');
  });

  it('dedupes by provider+providerMessageId: turn runs once, other provider still runs', async () => {
    const { deps, store, runTurn } = makeDeps();
    const input = { from: FROM, body: 'same text', provider: 'sms', providerMessageId: 'sms-42' };

    const first = await handleInboundText(input, deps);
    const second = await handleInboundText(input, deps);
    const otherProvider = await handleInboundText({ ...input, provider: 'rcs' }, deps);

    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.reply).toBe('');
    expect(second.delivery).toMatchObject({ delivered: false, queued: false, duplicate: true });
    expect(otherProvider.duplicate).toBe(false);
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(store.list().filter((r) => r.direction === 'in')).toHaveLength(2);
  });

  it('wrong secret is rejected 401 by handleInboundText before any turn runs', async () => {
    const { deps, runTurn } = makeDeps({ secret: TEST_SECRET });

    await expect(
      handleInboundText({ from: FROM, body: 'hi', providedSecret: 'not-the-secret' }, deps),
    ).rejects.toMatchObject({ name: 'TextChannelError', status: 401 });
    expect(runTurn).not.toHaveBeenCalled();

    const ok = await handleInboundText({ from: FROM, body: 'hi', providedSecret: TEST_SECRET }, deps);
    expect(ok.reply).toBe('reply to: hi');
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  it('missing conversation resolver fails honestly instead of using a default thread', async () => {
    const { deps, runTurn } = makeDeps({ findOrCreateConversation: undefined });

    await expect(handleInboundText({ from: FROM, body: 'hi' }, deps)).rejects.toBeInstanceOf(
      TextChannelError,
    );
    await expect(handleInboundText({ from: FROM, body: 'hi' }, deps)).rejects.toMatchObject({
      status: 500,
    });
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('webhook HTTP 500: queued with error, never delivered', async () => {
    const fetchFn = vi.fn(async () => fakeResponse(500));
    const { deps, store } = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });

    const result = await deliverText({ to: FROM, body: 'reply text', conversationId: 'conv-x' }, deps);

    expect(result.delivered).toBe(false);
    expect(result.queued).toBe(true);
    expect(result.status).toBe(500);
    expect(result.error).toContain('500');
    expect(result.record.delivery).toBe('queued');
    expect(result.record.error).toContain('500');
    expect(store.list()[0].delivery).toBe('queued');
  });

  it('webhook HTTP 500 on inbound reply: reply returned, delivery queued+error', async () => {
    const fetchFn = vi.fn(async () => fakeResponse(503));
    const { deps, runTurn } = makeDeps({ fetchFn: fetchFn as unknown as typeof fetch });

    const result = await handleInboundText({ from: FROM, body: 'are you there' }, deps);

    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(result.reply).toBe('reply to: are you there');
    expect(result.delivery.delivered).toBe(false);
    expect(result.delivery.queued).toBe(true);
    expect(result.delivery.error).toContain('503');
    expect(result.outboundRecord?.delivery).toBe('queued');
  });

  describe('HTTP handler (registerTextChannel)', () => {
    async function withServer(
      deps: TextChannelDeps,
      run: (baseUrl: string) => Promise<void>,
    ): Promise<void> {
      const app = express();
      app.use(express.json());
      registerTextChannel(app, deps);
      let server: Server | undefined;
      const baseUrl = await new Promise<string>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => {
          const addr = server?.address() as { port: number };
          resolve('http://127.0.0.1:' + addr.port);
        });
      });
      try {
        await run(baseUrl);
      } finally {
        await new Promise<void>((resolve) => server?.close(() => resolve()));
      }
    }

    it('rejects wrong secret with 401 via HTTP and accepts the right secret', async () => {
      const { deps, runTurn } = makeDeps({ secret: TEST_SECRET });
      await withServer(deps, async (baseUrl) => {
        const bad = await fetch(baseUrl + '/api/text/inbound', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TEXT_SECRET_HEADER]: 'wrong' },
          body: JSON.stringify({ from: FROM, body: 'hello' }),
        });
        expect(bad.status).toBe(401);
        expect(runTurn).not.toHaveBeenCalled();

        const good = await fetch(baseUrl + '/api/text/inbound', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TEXT_SECRET_HEADER]: TEST_SECRET },
          body: JSON.stringify({ from: FROM, body: 'hello', providerMessageId: 'http-1' }),
        });
        expect(good.status).toBe(200);
        const payload = (await good.json()) as {
          ok: boolean;
          reply: string;
          delivery: { delivered: boolean; queued: boolean };
        };
        expect(payload.ok).toBe(true);
        expect(payload.reply).toBe('reply to: hello');
        expect(payload.delivery.delivered).toBe(true);
        expect(runTurn).toHaveBeenCalledTimes(1);
      });
    });

    it('status and records endpoints report configuration and queued count honestly', async () => {
      const { deps } = makeDeps({ secret: TEST_SECRET, webhookUrl: '' });
      await withServer(deps, async (baseUrl) => {
        const before = (await (await fetch(baseUrl + '/api/text/status')).json()) as Record<
          string,
          unknown
        >;
        expect(before).toMatchObject({
          providerConfigured: false,
          secretConfigured: true,
          queuedCount: 0,
        });

        const posted = await fetch(baseUrl + '/api/text/inbound', {
          method: 'POST',
          headers: { 'content-type': 'application/json', [TEXT_SECRET_HEADER]: TEST_SECRET },
          body: JSON.stringify({ from: FROM, body: 'queued please' }),
        });
        expect(posted.status).toBe(200);
        const postedPayload = (await posted.json()) as {
          reply: string;
          delivery: { delivered: boolean; queued: boolean; reason?: string };
        };
        expect(postedPayload.reply).toBe('reply to: queued please');
        expect(postedPayload.delivery.delivered).toBe(false);
        expect(postedPayload.delivery.queued).toBe(true);
        expect(postedPayload.delivery.reason).toBe(NO_TEXT_PROVIDER_REASON);

        const after = (await (await fetch(baseUrl + '/api/text/status')).json()) as Record<
          string,
          unknown
        >;
        expect(after).toMatchObject({ providerConfigured: false, queuedCount: 1 });

        const recordsPayload = (await (await fetch(baseUrl + '/api/text/records')).json()) as {
          records: Array<{ direction: string; delivery: string }>;
        };
        expect(recordsPayload.records.map((r) => r.direction)).toEqual(['in', 'out']);
        expect(recordsPayload.records[1].delivery).toBe('queued');
      });
    });

    it('status reports secretConfigured:false and providerConfigured:true when only webhook set', async () => {
      const { deps } = makeDeps();
      await withServer(deps, async (baseUrl) => {
        const status = (await (await fetch(baseUrl + '/api/text/status')).json()) as Record<
          string,
          unknown
        >;
        expect(status).toMatchObject({ providerConfigured: true, secretConfigured: false });
      });
    });
  });
});