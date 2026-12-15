import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  attachZenBridgeClient,
  getZenBridgeStatus,
  sendZenCommand,
  ZEN_BRIDGE_MAX_FRAME_BYTES,
} from '../server/zenBridge';
import {
  createInMemoryTextRecordStore,
  deliverText,
  handleInboundText,
  TEXT_WEBHOOK_MAX_TIMEOUT_MS,
  type TextChannelDeps,
  type TextRecord,
  type TextRecordStore,
} from '../server/textChannel';
import {
  ensureMarkCoreRunning,
  MARK_CORE_STREAM_MAX_RECORD_CHARS,
  markCoreStartupBackoffMs,
  runMarkCoreTurn,
  runMarkCoreTurnStream,
} from '../server/markCoreClient';
import { getBackendPythonBin } from '../server/backendPath';

// ---------------------------------------------------------------------------
// Helpers (fake transports only: no live Core, no real Zen/browser).
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const bytes = (s: string): Uint8Array => enc.encode(s);
const line = (o: unknown): string => JSON.stringify(o) + '\n';

function chunkResponse(chunks: Uint8Array[]): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
}

function stubFetchStream(chunks: Uint8Array[]): void {
  vi.stubGlobal('fetch', vi.fn(async () => chunkResponse(chunks)));
}

// ---------------------------------------------------------------------------
// Mark Core client: backoff bounds, NDJSON carry, dedupe, reader cleanup,
// fail-fast probes, credential-safe errors.
// ---------------------------------------------------------------------------

describe('mark core client reliability round 2', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('startup backoff stays capped for huge/degenerate attempts (no unbounded growth)', () => {
    expect([0, 1, 2, 3, 4, 5, 9, 100, 10_000].map((a) => markCoreStartupBackoffMs(a))).toEqual([
      100, 200, 400, 800, 1000, 1000, 1000, 1000, 1000,
    ]);
    expect(markCoreStartupBackoffMs(-3)).toBe(100);
    expect(markCoreStartupBackoffMs(Number.NaN)).toBe(100);
    expect(markCoreStartupBackoffMs(Number.POSITIVE_INFINITY)).toBe(100);
    expect(markCoreStartupBackoffMs(2.9)).toBe(400);
  });

  it('a non-JSON keepalive line does not corrupt the next NDJSON record, even split mid-multibyte', async () => {
    const deltaLine = line({ type: 'delta', text: 'café ✓' });
    const all = bytes('keepalive not json\n' + deltaLine + line({ type: 'done', modelUsed: 'm', engine: 'e' }));
    const checkByte = all.indexOf(0xe2); // first byte of the 3-byte ✓ sequence
    const splitAt = checkByte + 1;
    stubFetchStream([all.subarray(0, splitAt), all.subarray(splitAt)]);
    const deltas: string[] = [];
    const result = await runMarkCoreTurnStream(
      { prompt: 'x' },
      { onDelta: (d) => deltas.push(d) },
    );
    expect(result.text).toBe('café ✓');
    expect(deltas).toEqual(['café ✓']);
  });

  it('post-terminal traffic is suppressed: first done wins, later delta/error/done ignored', async () => {
    stubFetchStream([
      bytes(
        line({ type: 'delta', text: 'a' }) +
          line({ type: 'done', text: 'a' }) +
          line({ type: 'delta', text: 'b' }) +
          line({ type: 'done', text: 'WRONG' }) +
          line({ type: 'error', error: 'late boom' }),
      ),
    ]);
    const deltas: string[] = [];
    const result = await runMarkCoreTurnStream({ prompt: 'x' }, { onDelta: (d) => deltas.push(d) });
    expect(result.text).toBe('a');
    expect(deltas).toEqual(['a']);
  });

  it('reader is cancelled and lock released when a Core error event ends the stream', async () => {
    const queue: Array<{ value?: Uint8Array; done: boolean }> = [
      { value: bytes(line({ type: 'error', error: 'core exploded' })), done: false },
    ];
    const reader = {
      read: vi.fn(async () => queue.shift() ?? { value: undefined, done: true }),
      cancel: vi.fn(async () => undefined),
      releaseLock: vi.fn(),
    };
    const body = { getReader: vi.fn(() => reader), cancel: vi.fn(async () => undefined) };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, ok: true, body }) as unknown as Response),
    );
    await expect(runMarkCoreTurnStream({ prompt: 'x' })).rejects.toThrow('core exploded');
    expect(reader.cancel).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => {
      expect(reader.releaseLock).toHaveBeenCalled();
    });
  });

  it('an incomplete record larger than the carry cap aborts the stream and cleans up the reader', async () => {
    const huge = new Uint8Array(MARK_CORE_STREAM_MAX_RECORD_CHARS + 1).fill(0x78);
    const queue: Array<{ value?: Uint8Array; done: boolean }> = [{ value: huge, done: false }];
    const reader = {
      read: vi.fn(async () => queue.shift() ?? { value: undefined, done: true }),
      cancel: vi.fn(async () => undefined),
      releaseLock: vi.fn(),
    };
    const body = { getReader: vi.fn(() => reader), cancel: vi.fn(async () => undefined) };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, ok: true, body }) as unknown as Response),
    );
    await expect(runMarkCoreTurnStream({ prompt: 'x' })).rejects.toThrow('exceeded the maximum record size');
    expect(reader.cancel).toHaveBeenCalled();
  });

  it('stream HTTP error bodies are truncated and the CUA token redacted before surfacing', async () => {
    const secret = 'stream-token-do-not-leak-789';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('oops ' + secret + ' ' + 'y'.repeat(5000), { status: 500 })),
    );
    let caught: unknown;
    try {
      await runMarkCoreTurnStream({ prompt: 'p', cua: true, cuaToken: secret });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(secret);
    expect(message).toContain('[redacted]');
    expect(message.length).toBeLessThan(700);
  });

  it('non-HTTP fetch errors redact the CUA token from the message and its cause chain', async () => {
    const secret = 'chat-token-do-not-leak-456';
    const cause = new Error('cause dial ' + secret);
    const failure = new Error('dial failed ' + secret, { cause });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw failure;
      }),
    );
    let caught: unknown;
    try {
      await runMarkCoreTurn({ prompt: 'p', cua: true, cuaToken: secret });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain(secret);
    expect((caught as Error).message).toContain('[redacted]');
    const caughtCause = (caught as Error).cause as Error;
    expect(caughtCause.message).not.toContain(secret);
  });

  it('remote Core probe is a single bounded fail-fast (700ms), never a minutes-long retry loop', async () => {
    vi.useFakeTimers();
    vi.stubEnv('VITEST', '');
    vi.stubEnv('MARK_CORE_URL', 'https://fixture.invalid');
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const promise = ensureMarkCoreRunning();
    const assertion = expect(promise).rejects.toThrow('Configured Mark Core endpoint is unavailable');
    await vi.advanceTimersByTimeAsync(700);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('prime extension: a running mark_prime_agent at 90s keeps the stream alive to finish at 160s', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal as AbortSignal;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
            setTimeout(
              () => controller.enqueue(bytes(line({ type: 'tool', event: { tool: 'mark_prime_agent', status: 'running' } }))),
              90_000,
            );
            setTimeout(() => {
              controller.enqueue(bytes(line({ type: 'done', text: 'complete' })));
              controller.close();
            }, 160_000);
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
      }),
    );
    const result = runMarkCoreTurnStream({ prompt: 'delegate' });
    await vi.advanceTimersByTimeAsync(96_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(64_000);
    await expect(result).resolves.toMatchObject({ text: 'complete' });
  });

  it('prime extension deadline is exactly 120000ms from the running event', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(new Error('aborted')));
            controller.enqueue(bytes(line({ type: 'tool', event: { tool: 'mark_prime_agent', status: 'running' } })));
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
      }),
    );
    const promise = runMarkCoreTurnStream({ prompt: 'delegate' });
    const assertion = expect(promise).rejects.toThrow('timed out after 120000ms');
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
  });

  it('task idle window resets on any chunk, including a partial line with no newline yet', async () => {
    vi.useFakeTimers();
    const taskId = '22222222-3333-4444-5555-666666666666';
    let signal: AbortSignal | undefined;
    const deltaLine = line({ type: 'delta', text: 'late' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        signal = init.signal as AbortSignal;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
            setTimeout(() => controller.enqueue(bytes(deltaLine.slice(0, 10))), 50_000);
            setTimeout(() => controller.enqueue(bytes(deltaLine.slice(10))), 100_000);
            setTimeout(() => {
              controller.enqueue(
                bytes(line({ type: 'done', ok: true, completed: true, taskRunId: taskId, text: 'late' })),
              );
              controller.close();
            }, 150_000);
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
      }),
    );
    const result = runMarkCoreTurnStream({ prompt: 'x', taskRunId: taskId, maxRuntimeMs: 7_200_000 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toMatchObject({ text: 'late' });
  });
});

// ---------------------------------------------------------------------------
// Zen bridge round 2: byte-by-byte carry, oversize counter, socket-error
// cleanup, blind_fill/sync credential scrubbing.
// ---------------------------------------------------------------------------

class FakeZenSocket extends EventEmitter {
  destroyed = false;
  writable = true;
  written: string[] = [];
  keepAliveCall: [boolean, number] | null = null;

  setKeepAlive(enabled: boolean, delay: number): void {
    this.keepAliveCall = [enabled, delay];
  }

  write(data: string, cb?: (err?: Error | null) => void): boolean {
    this.written.push(data);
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

const zenFakes: FakeZenSocket[] = [];

function connectFake(): FakeZenSocket {
  const fake = new FakeZenSocket();
  zenFakes.push(fake);
  attachZenBridgeClient(fake as unknown as Socket);
  return fake;
}

function respond(fake: FakeZenSocket, reqId: string, result: Record<string, unknown>): void {
  fake.emitData(JSON.stringify({ type: 'response', reqId, result }) + '\n');
}

describe('zen bridge reliability round 2', () => {
  afterEach(() => {
    for (const fake of zenFakes) fake.close();
    zenFakes.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a hello frame delivered byte-by-byte (splitting multibyte chars) parses exactly once', () => {
    const fake = connectFake();
    const hello =
      JSON.stringify({
        type: 'hello',
        tabs: [{ id: '1', title: 'café ✓ menu', url: 'https://example.test/', active: true }],
      }) + '\n';
    const buf = Buffer.from(hello, 'utf8');
    for (let i = 0; i < buf.length; i += 1) fake.emitData(buf.subarray(i, i + 1));
    expect(getZenBridgeStatus().activeTabs.map((t) => t.title)).toEqual(['café ✓ menu']);
  });

  it('oversize carry still destroys the client and drains pending commands', async () => {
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

  it('a socket error event destroys the socket, drains pending, and disconnects', async () => {
    const fake = connectFake();
    const promise = sendZenCommand({ action: 'navigate' }, 60_000);
    fake.emit('error', new Error('EPIPE'));
    expect(fake.destroyed).toBe(true);
    await expect(promise).resolves.toMatchObject({
      ok: false,
      connected: false,
      error: expect.stringContaining('disconnected before'),
    });
    expect(getZenBridgeStatus().connected).toBe(false);
  });

  it('blind_fill summary/error strings are scrubbed while verdict fields pass through', async () => {
    const fake = connectFake();
    const promise = sendZenCommand({ action: 'blind_fill', password: 'do-not-leak-me-123' });
    const [cmd] = fake.sentCommands();
    respond(fake, String(cmd.reqId), {
      ok: true,
      filled: true,
      summary: 'filled password=blindsecret999 Bearer tokenvalue123456',
      error: 'note api_key=keysecret999 done',
    });
    const result = await promise;
    expect(result).toMatchObject({ ok: true, filled: true });
    expect(String(result.summary)).not.toContain('blindsecret999');
    expect(String(result.summary)).not.toContain('tokenvalue123456');
    expect(String(result.error)).not.toContain('keysecret999');
    expect(JSON.stringify(result)).not.toContain('do-not-leak-me-123');
  });

  it('sync_from_zen error strings are scrubbed before surfacing', async () => {
    const fake = connectFake();
    const promise = sendZenCommand({ action: 'sync_from_zen' });
    const [cmd] = fake.sentCommands();
    respond(fake, String(cmd.reqId), {
      ok: false,
      action: 'sync_from_zen',
      error: 'sync failed password=syncsecret999',
      cookies: [],
      origins: [],
    });
    const result = await promise;
    expect(result).toMatchObject({ ok: false, cookiesSynced: 0 });
    expect(String(result.error)).not.toContain('syncsecret999');
  });
});

// ---------------------------------------------------------------------------
// Text channel round 2: webhook timeout bound, broader scrubbing.
// ---------------------------------------------------------------------------

function makeTextDeps(overrides: Partial<TextChannelDeps> = {}) {
  const store = createInMemoryTextRecordStore();
  const deps: TextChannelDeps = {
    runTurn: vi.fn(async ({ userText }: { userText: string }) => ({ content: 'reply to: ' + userText })),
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

describe('text channel reliability round 2', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('webhook timeout is clamped to the 120000ms hard bound', async () => {
    vi.useFakeTimers();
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
      timeoutMs: 1_000_000_000,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    const promise = deliverText({ to: '+15550101010', body: 'hi' }, deps);
    await vi.advanceTimersByTimeAsync(TEXT_WEBHOOK_MAX_TIMEOUT_MS);
    const result = await promise;
    expect(result).toMatchObject({ delivered: false, queued: true });
    expect(result.error).toContain('timed out after 120000ms');
  });

  it('scrubs fragment/query credentials and bearer tokens from other URLs in fetch errors', async () => {
    const { deps } = makeTextDeps({
      fetchFn: vi.fn(async () => {
        throw new Error(
          'dial https://other.test/x?access_token=othersecret999&signature=othersig999#session=othersession999 Bearer bearertoken123456',
        );
      }) as unknown as typeof fetch,
    });
    const result = await deliverText({ to: '+15550101010', body: 'hi' }, deps);
    expect(result.delivered).toBe(false);
    for (const secret of ['othersecret999', 'othersig999', 'othersession999', 'bearertoken123456']) {
      expect(result.error).not.toContain(secret);
      expect(result.record.error).not.toContain(secret);
    }
  });

  it('inbound delivery errors thrown out of deliverText are scrubbed with the webhook URL', async () => {
    const inner = createInMemoryTextRecordStore();
    const secretUrl =
      'https://bridgeuser:supersecretpass@bridge.example.test/send?token=tok12345secret';
    const store: TextRecordStore = {
      add(record: TextRecord): void {
        if (record.direction === 'out') throw new Error('dial ' + secretUrl);
        inner.add(record);
      },
      list: () => inner.list(),
      hasProviderMessage: (p, id) => inner.hasProviderMessage(p, id),
      remove: (id) => inner.remove(id),
    };
    const { deps } = makeTextDeps({
      store,
      webhookUrl: secretUrl,
      fetchFn: vi.fn(async () =>
        ({ ok: true, status: 200, text: async () => '' }) as unknown as Response,
      ) as unknown as typeof fetch,
    });
    const result = await handleInboundText(
      { from: '+15550101010', body: 'hello', provider: 'sms', providerMessageId: 'sms-scrub-2' },
      deps,
    );
    expect(result.reply).toBe('reply to: hello');
    expect(result.delivery).toMatchObject({ delivered: false, queued: true });
    expect(String(result.delivery.error)).not.toContain('supersecretpass');
    expect(String(result.delivery.error)).not.toContain('tok12345secret');
    expect(String(result.delivery.error)).toContain('[webhook-url]');
  });
});

// ---------------------------------------------------------------------------
// Prime Agent bridge (backend/prime_agent_bridge.py) via a fake CLI.
// No real Prime Agent binary is executed; scenarios are scripted.
// ---------------------------------------------------------------------------

const pythonBin = getBackendPythonBin();
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'backend');

const FAKE_CLI_LINES = [
  'import json, sys',
  'for line in sys.stdin:',
  '    req = json.loads(line)',
  '    task = req.get("message", "")',
  '    if req["type"] == "prompt":',
  '        if task == "stderr-flood":',
  '            sys.stderr.write("x" * 300000); sys.stderr.flush()',
  '        print(json.dumps({"type":"response","id":"task","success":True}), flush=True)',
  '        print(json.dumps({"type":"agent_end"}), flush=True)',
  '        if task == "double-agent-end":',
  '            print(json.dumps({"type":"agent_end"}), flush=True)',
  '    elif req["type"] == "get_last_assistant_text":',
  '        payload = json.dumps({"type":"response","id":"result","success":True,"data":{"text":"prime answer"}})',
  '        if task == "no-newline-result":',
  '            sys.stdout.write(payload); sys.stdout.flush(); sys.exit(0)',
  '        print(payload, flush=True)',
];

const RUNNER_LINES = [
  'import json, sys',
  'from pathlib import Path',
  'sys.path.insert(0, sys.argv[3])',
  'import prime_agent_bridge as bridge',
  'scenario = sys.argv[1]',
  'kw = {}',
  'if scenario == "inf-timeout": kw = {"timeout": float("inf")}',
  'if scenario == "zero-timeout": kw = {"timeout": 0}',
  'result = bridge.run_prime_agent(scenario, binary=Path(sys.argv[2]), **kw)',
  'print(json.dumps(result))',
];

function runPrimeScenario(scenario: string): Record<string, unknown> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-prime-test-'));
  try {
    const fakePath = path.join(dir, 'prime-agent');
    fs.writeFileSync(fakePath, `#!${pythonBin}\n` + FAKE_CLI_LINES.join('\n') + '\n');
    fs.chmodSync(fakePath, 0o755);
    const runnerPath = path.join(dir, 'runner.py');
    fs.writeFileSync(runnerPath, RUNNER_LINES.join('\n') + '\n');
    const out = execFileSync(pythonBin, [runnerPath, scenario, fakePath, backendDir], {
      encoding: 'utf8',
      timeout: 20_000,
    });
    const lastLine = out.trim().split('\n').filter(Boolean).pop() as string;
    return JSON.parse(lastLine) as Record<string, unknown>;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('prime agent bridge reliability round 2', () => {
  it.skipIf(!fs.existsSync(pythonBin))('EOF flushes a final record sent without a trailing newline', () => {
    expect(runPrimeScenario('no-newline-result')).toMatchObject({ ok: true, text: 'prime answer' });
  }, 30_000);

  it.skipIf(!fs.existsSync(pythonBin))('stderr volume does not count against the RPC byte limit', () => {
    expect(runPrimeScenario('stderr-flood')).toMatchObject({ ok: true, text: 'prime answer' });
  }, 30_000);

  it.skipIf(!fs.existsSync(pythonBin))('duplicate agent_end events do not crash or double-request', () => {
    expect(runPrimeScenario('double-agent-end')).toMatchObject({ ok: true, text: 'prime answer' });
  }, 30_000);

  it.skipIf(!fs.existsSync(pythonBin))('a non-finite timeout falls back to the bounded turn default', () => {
    expect(runPrimeScenario('inf-timeout')).toMatchObject({ ok: true, text: 'prime answer' });
  }, 30_000);

  it.skipIf(!fs.existsSync(pythonBin))('a zero timeout fails fast with a timeout error', () => {
    const result = runPrimeScenario('zero-timeout');
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain('timed out');
  }, 30_000);
});