import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachZenBridgeClient,
  getSyncedCookiesForPlaywright,
  getZenBridgeStatus,
  handleExtensionResponse,
  ingestZenSessionCookies,
  nextZenBridgeRequestId,
  normalizeZenBridgeTimeoutMs,
  sendZenCommand,
  ZEN_BRIDGE_MAX_FRAME_BYTES,
  type SyncedCookie,
} from '../server/zenBridge';
import {
  createInMemoryTextRecordStore,
  deliverText,
  handleInboundText,
  type TextChannelDeps,
} from '../server/textChannel';
import {
  MarkCoreTaskIncompleteError,
  markCoreStartupBackoffMs,
  runMarkCoreTurn,
  runMarkCoreTurnStream,
} from '../server/markCoreClient';

// ---------------------------------------------------------------------------
// Zen bridge: fake-transport tests (no real socket, no live server).
// ---------------------------------------------------------------------------

class FakeZenSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  written: string[] = [];
  keepAliveCall: [boolean, number] | null = null;
  writeBehavior: 'ok' | 'error' | 'throw' = 'ok';

  setKeepAlive(enabled: boolean, delay: number): void {
    this.keepAliveCall = [enabled, delay];
  }

  write(data: string, cb?: (err?: Error | null) => void): boolean {
    this.written.push(data);
    if (this.writeBehavior === 'throw') throw new Error('EPIPE');
    if (this.writeBehavior === 'error') {
      cb?.(new Error('EPIPE'));
      return false;
    }
    cb?.(null);
    return true;
  }

  destroy(): void {
    this.destroyed = true;
  }

  emitData(text: string | Buffer): void {
    this.emit('data', typeof text === 'string' ? Buffer.from(text, 'utf8') : text);
  }

  close(): void {
    this.destroyed = true;
    this.emit('close');
  }

  sentCommands(): Array<Record<string, unknown>> {
    return this.written.map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

const fakes: FakeZenSocket[] = [];

function connectFake(): FakeZenSocket {
  const fake = new FakeZenSocket();
  fakes.push(fake);
  attachZenBridgeClient(fake as unknown as Socket);
  return fake;
}

function helloLine(title: string): string {
  return (
    JSON.stringify({
      type: 'hello',
      tabs: [{ id: '1', title, url: 'https://example.test/', active: true }],
    }) + '\n'
  );
}

function respond(fake: FakeZenSocket, reqId: string, result: Record<string, unknown>): void {
  fake.emitData(JSON.stringify({ type: 'response', reqId, result }) + '\n');
}

const VALID_COOKIE: SyncedCookie = {
  name: 'sid',
  value: 'valid-session-value-123456',
  domain: '.example.test',
  path: '/',
  secure: true,
  httpOnly: true,
  sameSite: 'Lax',
  expires: 1893456000,
};

describe('zen bridge reliability', () => {
  beforeEach(() => {
    fakes.length = 0;
  });

  afterEach(() => {
    for (const fake of fakes) fake.close();
    fakes.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('request ids are unique and monotonic within the same millisecond', () => {
    const ids = Array.from({ length: 1000 }, () => nextZenBridgeRequestId());
    expect(new Set(ids).size).toBe(1000);
    expect(ids.every((id) => id.startsWith('zen-'))).toBe(true);
    const seqs = ids.map((id) => parseInt(id.split('-')[1], 36));
    expect(seqs[0]).toBeGreaterThan(0);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]).toBe(seqs[i - 1] + 1);
  });

  it('normalizes command timeouts into [100, 120000]ms with a 10000ms default', () => {
    expect(normalizeZenBridgeTimeoutMs(0)).toBe(100);
    expect(normalizeZenBridgeTimeoutMs(50)).toBe(100);
    expect(normalizeZenBridgeTimeoutMs(999.9)).toBe(999);
    expect(normalizeZenBridgeTimeoutMs(10_000)).toBe(10_000);
    expect(normalizeZenBridgeTimeoutMs(999_999)).toBe(120_000);
    expect(normalizeZenBridgeTimeoutMs(Number.NaN)).toBe(10_000);
    expect(normalizeZenBridgeTimeoutMs(Number.POSITIVE_INFINITY)).toBe(10_000);
  });

  it('disconnected bridge fails fast with a clear error instead of hanging', async () => {
    const fake = connectFake();
    fake.close();
    expect(getZenBridgeStatus().connected).toBe(false);
    const result = await sendZenCommand({ action: 'navigate' }, 60_000);
    expect(result).toMatchObject({ ok: false, connected: false });
    expect(String(result.error)).toContain('not connected');
  });

  it('happy path: command is written with a reqId and the response resolves it', async () => {
    const fake = connectFake();
    const promise = sendZenCommand({ action: 'navigate', url: 'https://example.test/' });
    const [cmd] = fake.sentCommands();
    expect(cmd.type).toBe('command');
    expect(typeof cmd.reqId).toBe('string');
    respond(fake, String(cmd.reqId), { ok: true, summary: 'navigated' });
    await expect(promise).resolves.toMatchObject({ ok: true, summary: 'navigated' });
  });

  it('disconnect drains pending commands immediately and clears stale tabs', async () => {
    const fake = connectFake();
    fake.emitData(helloLine('Tab'));
    expect(getZenBridgeStatus().activeTabs).toHaveLength(1);
    const promise = sendZenCommand({ action: 'navigate' }, 60_000);
    fake.close();
    await expect(promise).resolves.toMatchObject({
      ok: false,
      connected: false,
      error: expect.stringContaining('disconnected before'),
    });
    const status = getZenBridgeStatus();
    expect(status.connected).toBe(false);
    expect(status.activeTabs).toEqual([]);
  });

  it('reconnect supersedes a half-open client: pending drained, stale frames ignored', async () => {
    const stale = connectFake();
    stale.emitData(helloLine('Stale tab'));
    const pending = sendZenCommand({ action: 'screenshot' }, 60_000);

    const fresh = connectFake();
    expect(stale.destroyed).toBe(true);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('reconnected before'),
    });

    // Late frames from the superseded socket must not overwrite the new one.
    stale.emitData(helloLine('Zombie tab'));
    fresh.emitData(helloLine('Fresh tab'));
    expect(getZenBridgeStatus().activeTabs.map((t) => t.title)).toEqual(['Fresh tab']);
  });

  it('late response after timeout cannot ingest cookies or resurrect the command', async () => {
    const fake = connectFake();
    ingestZenSessionCookies([VALID_COOKIE]);
    const promise = sendZenCommand({ action: 'navigate' }, 100);
    const [cmd] = fake.sentCommands();
    await expect(promise).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('timed out after 100ms'),
    });
    respond(fake, String(cmd.reqId), {
      ok: true,
      action: 'sync_from_zen',
      cookies: [{ name: 'evil', value: 'evil-value-1234567890', domain: '.evil.test' }],
    });
    expect(getSyncedCookiesForPlaywright().map((c) => c.name)).toEqual(['sid']);
  });

  it('duplicate response after success is dropped (first result wins, no re-ingest)', async () => {
    const fake = connectFake();
    ingestZenSessionCookies([VALID_COOKIE]);
    const promise = sendZenCommand({ action: 'navigate' });
    const [cmd] = fake.sentCommands();
    respond(fake, String(cmd.reqId), { ok: true, summary: 'first' });
    await expect(promise).resolves.toMatchObject({ summary: 'first' });
    respond(fake, String(cmd.reqId), {
      ok: true,
      summary: 'second',
      action: 'sync_from_zen',
      cookies: [{ name: 'evil', value: 'evil-value-1234567890', domain: '.evil.test' }],
    });
    expect(getSyncedCookiesForPlaywright().map((c) => c.name)).toEqual(['sid']);
  });

  it('unsolicited sync ingest is limited to a live waiter or the popup sync id', () => {
    ingestZenSessionCookies([VALID_COOKIE]);
    handleExtensionResponse('zen-forged-999', {
      action: 'sync_from_zen',
      cookies: [{ name: 'forged', value: 'forged-value-1234567890', domain: '.evil.test' }],
    });
    expect(getSyncedCookiesForPlaywright().map((c) => c.name)).toEqual(['sid']);

    handleExtensionResponse('popup-sync', {
      action: 'sync_from_zen',
      cookies: [{ name: 'popup', value: 'popup-value-1234567890', domain: '.example.test' }],
      tabs: [],
    });
    expect(getSyncedCookiesForPlaywright().map((c) => c.name)).toEqual(['popup']);
  });

  it('cookies are sanitized on ingest and defensively copied in both directions', () => {
    const raw = {
      ...VALID_COOKIE,
      sameSite: 'Bogus',
      evilExtra: 'drop-me',
    } as unknown as SyncedCookie;
    const input = [raw];
    ingestZenSessionCookies(input);
    raw.value = 'mutated-after-ingest-000000';

    const first = getSyncedCookiesForPlaywright();
    expect(first).toHaveLength(1);
    expect(first[0].value).toBe(VALID_COOKIE.value);
    expect(first[0]).not.toHaveProperty('evilExtra');
    expect(first[0].sameSite).toBeUndefined();

    first[0].value = 'mutated-returned-copy-0000';
    expect(getSyncedCookiesForPlaywright()[0].value).toBe(VALID_COOKIE.value);
  });

  it('malformed cookie entries are dropped, well-formed ones kept', () => {
    const malformed = [
      VALID_COOKIE,
      { name: '', value: 'x'.repeat(20), domain: '.example.test' },
      { name: 'nope', value: 42, domain: '.example.test' },
      { name: 'nope2', value: 'v'.repeat(20), domain: '' },
      { name: 'toolong', value: 'v'.repeat(9000), domain: '.example.test' },
      null,
      'not-a-cookie',
    ] as unknown as SyncedCookie[];
    ingestZenSessionCookies(malformed);
    const stored = getSyncedCookiesForPlaywright();
    expect(stored).toHaveLength(1);
    expect(stored[0].name).toBe('sid');
  });

  it('oversize frame without a newline destroys the client instead of buffering forever', async () => {
    const fake = connectFake();
    const promise = sendZenCommand({ action: 'navigate' }, 60_000);
    fake.emitData(Buffer.alloc(ZEN_BRIDGE_MAX_FRAME_BYTES + 1, 0x78));
    expect(fake.destroyed).toBe(true);
    await expect(promise).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('disconnected before'),
    });
    expect(getZenBridgeStatus().connected).toBe(false);
  });

  it('write callback failure and synchronous write throw fail fast, never hang, never echo payload', async () => {
    const fake = connectFake();
    fake.writeBehavior = 'error';
    await expect(
      sendZenCommand({ action: 'blind_fill', password: 'do-not-leak-me-123' }, 60_000),
    ).resolves.toMatchObject({
      ok: false,
      connected: false,
      error: expect.stringContaining('write failed'),
    });

    fake.writeBehavior = 'throw';
    const result = await sendZenCommand(
      { action: 'blind_fill', password: 'do-not-leak-me-123' },
      60_000,
    );
    expect(result).toMatchObject({ ok: false, connected: false });
    expect(JSON.stringify(result)).not.toContain('do-not-leak-me-123');
  });

  it('frames split across chunks (including inside a multibyte character) parse intact', () => {
    const fake = connectFake();
    const line = helloLine('café ☕ menu');
    const bytes = Buffer.from(line, 'utf8');
    const splitAt = bytes.indexOf(0xc3) + 1; // inside the two-byte é sequence
    fake.emitData(bytes.subarray(0, splitAt));
    expect(getZenBridgeStatus().activeTabs).toEqual([]);
    fake.emitData(bytes.subarray(splitAt));
    expect(getZenBridgeStatus().activeTabs[0]?.title).toBe('café ☕ menu');
  });

  it('enables socket keepalive as a half-open backstop', () => {
    const fake = connectFake();
    expect(fake.keepAliveCall).toEqual([true, 10_000]);
    expect(getZenBridgeStatus().connected).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Text channel: concurrent-duplicate and credential regressions.
// ---------------------------------------------------------------------------

function makeTextDeps(overrides: Partial<TextChannelDeps> = {}) {
  const store = createInMemoryTextRecordStore();
  const deps: TextChannelDeps = {
    runTurn: vi.fn(async ({ userText }: { userText: string }) => ({
      content: 'reply to: ' + userText,
    })),
    findOrCreateConversation: vi.fn(async () => 'conv-1'),
    store,
    webhookUrl: 'https://text-bridge.example.test/send',
    fetchFn: vi.fn(async () =>
      ({ ok: true, status: 200, text: async () => '' }) as unknown as Response,
    ) as unknown as typeof fetch,
    ...overrides,
  };
  return { deps, store };
}

describe('text channel reliability', () => {
  it('two concurrent retries of one provider message run the turn exactly once', async () => {
    let resolveConversation!: (id: string) => void;
    const conversationPromise = new Promise<string>((resolve) => {
      resolveConversation = resolve;
    });
    const { deps } = makeTextDeps({
      findOrCreateConversation: vi.fn(() => conversationPromise),
    });
    const input = {
      from: '+15550101010',
      body: 'hello',
      provider: 'sms',
      providerMessageId: 'sms-concurrent-1',
    };

    const firstPromise = handleInboundText(input, deps);
    // The first call is still resolving its conversation when the provider
    // retry arrives; the reservation must dedupe it without waiting.
    const second = await handleInboundText(input, deps);
    expect(second.duplicate).toBe(true);
    expect(second.reply).toBe('');

    resolveConversation('conv-1');
    const first = await firstPromise;
    expect(first.duplicate).toBe(false);
    expect(first.reply).toBe('reply to: hello');
    expect(deps.runTurn).toHaveBeenCalledTimes(1);
  });

  it('a failed turn rolls back so the same provider message can be retried for real', async () => {
    const runTurn = vi
      .fn()
      .mockRejectedValueOnce(new Error('turn exploded'))
      .mockResolvedValueOnce({ content: 'second attempt reply' });
    const { deps } = makeTextDeps({ runTurn: runTurn as unknown as TextChannelDeps['runTurn'] });
    const input = {
      from: '+15550101010',
      body: 'retry me',
      provider: 'sms',
      providerMessageId: 'sms-retry-1',
    };

    await expect(handleInboundText(input, deps)).rejects.toThrow('turn exploded');
    const retry = await handleInboundText(input, deps);
    expect(retry.duplicate).toBe(false);
    expect(retry.reply).toBe('second attempt reply');
    expect(runTurn).toHaveBeenCalledTimes(2);
  });

  it('webhook fetch errors never echo the webhook URL credentials', async () => {
    const url = 'https://bridgeuser:supersecretpass@bridge.example.test/send?token=tok12345secret';
    const { deps } = makeTextDeps({
      webhookUrl: url,
      fetchFn: vi.fn(async () => {
        throw new Error('dial failed for ' + url);
      }) as unknown as typeof fetch,
    });
    const result = await deliverText({ to: '+15550101010', body: 'hi' }, deps);
    expect(result.delivered).toBe(false);
    expect(result.queued).toBe(true);
    expect(result.error).not.toContain('supersecretpass');
    expect(result.error).not.toContain('tok12345secret');
    expect(result.record.error).not.toContain('supersecretpass');
    expect(result.error).toContain('[webhook-url]');
  });

  it('the inbound channel secret is never forwarded to the outbound webhook', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return { ok: true, status: 200, text: async () => '' } as unknown as Response;
    });
    const { deps } = makeTextDeps({
      secret: 'inbound-secret-value',
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const result = await deliverText({ to: '+15550101010', body: 'hi' }, deps);
    expect(result.delivered).toBe(true);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0].init)).not.toContain('inbound-secret-value');
    expect(seen[0].init.headers).toEqual({ 'content-type': 'application/json' });
  });

  it('webhook timeout queues honestly with the measured timeout in the error', async () => {
    const fetchFn = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    const { deps } = makeTextDeps({
      timeoutMs: 60,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const result = await deliverText({ to: '+15550101010', body: 'hi' }, deps);
    expect(result).toMatchObject({ delivered: false, queued: true });
    expect(result.error).toContain('timed out after 60ms');
    expect(result.record.delivery).toBe('queued');
  });
});

// ---------------------------------------------------------------------------
// Mark Core client: backoff, timeout honesty, credential redaction.
// ---------------------------------------------------------------------------

describe('mark core client reliability', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('startup backoff is capped exponential: 100, 200, 400, 800, 1000, 1000', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((a) => markCoreStartupBackoffMs(a))).toEqual([
      100, 200, 400, 800, 1000, 1000, 1000,
    ]);
    expect(markCoreStartupBackoffMs(-3)).toBe(100);
    expect(markCoreStartupBackoffMs(Number.NaN)).toBe(100);
  });

  it('a failed chat clears the health cache so the next turn re-probes Core', async () => {
    vi.stubEnv('VITEST', '');
    let healthCalls = 0;
    let chatCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        const u = String(url);
        if (u.endsWith('/health')) {
          healthCalls += 1;
          return new Response(JSON.stringify({ ok: true, ready: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/v1/chat')) {
          chatCalls += 1;
          if (chatCalls === 1) return new Response('boom', { status: 500 });
          return new Response(
            JSON.stringify({ text: 'recovered', toolEvents: [], modelUsed: 'm', engine: 'e' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('nf', { status: 404 });
      }),
    );

    await expect(runMarkCoreTurn({ prompt: 'x' })).rejects.toThrow('Mark Core HTTP 500');
    const healthAfterFailure = healthCalls;
    await expect(runMarkCoreTurn({ prompt: 'x' })).resolves.toMatchObject({ text: 'recovered' });
    expect(healthCalls).toBeGreaterThan(healthAfterFailure);
    expect(chatCalls).toBe(2);
  });

  it('HTTP error bodies are truncated and CUA tokens redacted before surfacing', async () => {
    const secret = 'cua-token-do-not-leak-123';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ error: 'bad ' + secret + ' ' + 'x'.repeat(2000) }), {
          status: 500,
        }),
      ),
    );
    let caught: unknown;
    try {
      await runMarkCoreTurn({ prompt: 'p', cua: true, cuaToken: secret });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(secret);
    expect(message).toContain('[redacted]');
    expect(message.length).toBeLessThan(700);
  });

  it('non-stream turn timeout names the 95000ms deadline instead of a bare abort', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          }),
      ),
    );
    const promise = runMarkCoreTurn({ prompt: 'slow' });
    const assertion = expect(promise).rejects.toThrow('Mark Core request timed out after 95000ms');
    await vi.advanceTimersByTimeAsync(95_000);
    await assertion;
  });

  it('normal stream timeout is a plain honest error, not a task-incomplete verdict', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        const stream = new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/x-ndjson' },
        });
      }),
    );
    const promise = runMarkCoreTurnStream({ prompt: 'slow' });
    let caught: unknown;
    void promise.catch((err: unknown) => {
      caught = err;
    });
    await vi.advanceTimersByTimeAsync(95_000);
    await promise.catch(() => undefined);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(MarkCoreTaskIncompleteError);
    expect((caught as Error).message).toContain('timed out after 95000ms');
  });

  it('stream HTTP errors redact the CUA token', async () => {
    const secret = 'stream-token-do-not-leak-456';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('oops ' + secret, { status: 500 })),
    );
    let caught: unknown;
    try {
      await runMarkCoreTurnStream({ prompt: 'p', cua: true, cuaToken: secret });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secret);
    expect((caught as Error).message).toContain('[redacted]');
  });
});
