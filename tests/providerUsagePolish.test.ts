import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { TOKENHARBOR_PROVIDER_PRESET } from '../shared/types.ts';
import {
  CustomProviderError,
  callCustomProviderChat,
  readMarkEnvValue,
  resolveCustomProvider,
  type ResolvedCustomProvider,
} from '../server/customProvider.ts';
import {
  considerAutoTopup,
  createInMemoryUsageStore,
  recordUsage,
  registerUsageMeter,
  usageSnapshot,
  type UsageState,
  type UsageStore,
} from '../server/usageMeter.ts';

const SECRET = 'sk-test-secret-123';
const FIXED_NOW = '2026-12-12T00:00:00.000Z';

function resolved(over: Partial<ResolvedCustomProvider> = {}): ResolvedCustomProvider {
  return {
    name: 'Acme',
    slug: 'acme',
    baseUrl: 'https://acme.example/v1',
    model: 'acme-1',
    keyEnv: 'ACME_TEST_KEY',
    apiKey: SECRET,
    keySource: 'mark-api-key',
    ...over,
  };
}

function fakeResponse(status: number, body: string, retryAfter: string | null = null) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    headers: { get: (name: string) => (name.toLowerCase() === 'retry-after' ? retryAfter : null) },
  } as unknown as Response;
}

async function captureError(promise: Promise<unknown>): Promise<CustomProviderError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(CustomProviderError);
    return err as CustomProviderError;
  }
  throw new Error('expected the call to reject');
}

const prevMarkHome = process.env.MARK_HOME;
afterEach(() => {
  vi.unstubAllGlobals();
  if (prevMarkHome === undefined) delete process.env.MARK_HOME;
  else process.env.MARK_HOME = prevMarkHome;
});

describe('custom provider error honesty', () => {
  it('missing API key is its own kind and never calls fetch', async () => {
    const fetchFn = vi.fn(async () => fakeResponse(200, '{}'));
    vi.stubGlobal('fetch', fetchFn);
    const err = await captureError(callCustomProviderChat({ resolved: resolved({ apiKey: '', keySource: 'missing' }), messages: [] }));
    expect(err.kind).toBe('missing_api_key');
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('ACME_TEST_KEY');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('missing base URL and missing model are distinct preflight kinds', async () => {
    const fetchFn = vi.fn(async () => fakeResponse(200, '{}'));
    vi.stubGlobal('fetch', fetchFn);
    const noUrl = await captureError(callCustomProviderChat({ resolved: resolved({ baseUrl: '' }), messages: [] }));
    expect(noUrl.kind).toBe('missing_base_url');
    const noModel = await captureError(callCustomProviderChat({ resolved: resolved({ model: '' }), messages: [] }));
    expect(noModel.kind).toBe('missing_model');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('401/403 are auth failures (not retryable) and never leak the key', async () => {
    for (const status of [401, 403]) {
      vi.stubGlobal('fetch', async () =>
        fakeResponse(status, JSON.stringify({ error: { code: 'invalid_api_key', message: 'bad key ' + SECRET } })),
      );
      const err = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [{ role: 'user', content: 'hi' }] }));
      expect(err.kind).toBe('auth');
      expect(err.status).toBe(status);
      expect(err.retryable).toBe(false);
      expect(err.message).not.toContain(SECRET);
      expect(err.message).toContain('rejected the API key');
    }
  });

  it('429 is rate_limited and retryable, honouring Retry-After', async () => {
    vi.stubGlobal('fetch', async () => fakeResponse(429, JSON.stringify({ error: { code: 'rate_limit', message: 'slow down' } }), '7'));
    const err = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(err).toMatchObject({ kind: 'rate_limited', status: 429, retryable: true, providerCode: 'rate_limit' });
    expect(err.message).toContain('Retry after 7s');
  });

  it('404 with a model error is model_not_found; a bare 404 is not_found', async () => {
    vi.stubGlobal('fetch', async () =>
      fakeResponse(404, JSON.stringify({ error: { code: 'model_not_found', message: 'model acme-1 not found' } })),
    );
    const missing = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(missing).toMatchObject({ kind: 'model_not_found', status: 404, retryable: false });
    expect(missing.message).toContain('acme-1');

    vi.stubGlobal('fetch', async () => fakeResponse(404, 'not here'));
    const bare = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(bare.kind).toBe('not_found');
    expect(bare.message).toContain('base URL');
  });

  it('400 naming the model is model_not_found; other 400s are bad_request', async () => {
    vi.stubGlobal('fetch', async () => fakeResponse(400, JSON.stringify({ error: { message: 'unknown model acme-1' } })));
    const modelErr = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(modelErr.kind).toBe('model_not_found');

    vi.stubGlobal('fetch', async () => fakeResponse(400, JSON.stringify({ error: { message: 'messages must not be empty' } })));
    const bad = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(bad).toMatchObject({ kind: 'bad_request', retryable: false });
    expect(bad.message).toContain('messages must not be empty');
  });

  it('5xx is a retryable provider_error', async () => {
    vi.stubGlobal('fetch', async () => fakeResponse(503, JSON.stringify({ error: { message: 'upstream down' } })));
    const err = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(err).toMatchObject({ kind: 'provider_error', status: 503, retryable: true });
  });

  it('abort is timeout and other fetch failures are network — both retryable', async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    vi.stubGlobal('fetch', async () => { throw abortErr; });
    const timeout = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [], timeoutMs: 1234 }));
    expect(timeout).toMatchObject({ kind: 'timeout', retryable: true });
    expect(timeout.message).toContain('1234ms');

    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });
    const network = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(network).toMatchObject({ kind: 'network', retryable: true });
  });

  it('200 with a non-JSON body is malformed_response, distinct from empty completion', async () => {
    vi.stubGlobal('fetch', async () => fakeResponse(200, '<html>oops</html>'));
    const malformed = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(malformed.kind).toBe('malformed_response');

    vi.stubGlobal('fetch', async () =>
      fakeResponse(200, JSON.stringify({ choices: [{ message: { content: '   ' } }] })),
    );
    const empty = await captureError(callCustomProviderChat({ resolved: resolved(), messages: [] }));
    expect(empty).toMatchObject({ kind: 'empty_completion', retryable: true });
  });

  it('joins array content parts instead of stringifying objects', async () => {
    vi.stubGlobal('fetch', async () =>
      fakeResponse(200, JSON.stringify({ model: 'acme-1', choices: [{ message: { content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }] } }] })),
    );
    const reply = await callCustomProviderChat({ resolved: resolved(), messages: [{ role: 'user', content: 'hi' }] });
    expect(reply.content).toBe('Hello world');
    expect(reply.modelUsed).toBe('acme-1');
  });
});

describe('resolveCustomProvider defaults', () => {
  it('a non-TokenHarbor provider with blank base URL/model stays blank (no silent TokenHarbor fallback)', () => {
    const r = resolveCustomProvider({
      customProvider: { name: 'Acme', slug: 'acme', baseUrl: '', keyEnv: 'ACME_TEST_KEY', model: '' },
      apiKeys: { custom: 'k' },
      activeModel: '',
    });
    expect(r.baseUrl).toBe('');
    expect(r.model).toBe('');
  });

  it('TokenHarbor still inherits preset base URL and model', () => {
    const r = resolveCustomProvider({
      customProvider: { slug: 'tokenharbor' },
      apiKeys: { custom: 'k' },
      activeModel: '',
    });
    expect(r.baseUrl).toBe(TOKENHARBOR_PROVIDER_PRESET.baseUrl);
    expect(r.model).toBe(TOKENHARBOR_PROVIDER_PRESET.model);
  });

  it('readMarkEnvValue handles export prefixes, quotes and trailing comments', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-env-test-'));
    try {
      fs.writeFileSync(
        path.join(dir, '.env'),
        [
          '# comment',
          'export MY_TEST_KEY="sk-quoted-value" # trailing comment',
          'PLAIN_KEY=plain-value # trailing comment',
          "SINGLE_KEY='single-quoted'",
          '',
        ].join('\n'),
      );
      process.env.MARK_HOME = dir;
      expect(readMarkEnvValue('MY_TEST_KEY')).toBe('sk-quoted-value');
      expect(readMarkEnvValue('PLAIN_KEY')).toBe('plain-value');
      expect(readMarkEnvValue('SINGLE_KEY')).toBe('single-quoted');
      expect(readMarkEnvValue('MISSING_KEY')).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('usage meter concurrency & double-charge edges', () => {
  it('concurrent considerAutoTopup calls charge once (serialized per store)', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 500 },
    });
    let release: (v: boolean) => void = () => undefined;
    const apply = vi.fn(() => new Promise<boolean>((res) => { release = res; }));
    const p1 = considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    const p2 = considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    release(true);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(r1).toMatchObject({ toppedUp: true, creditedCredits: 500 });
    expect(r2).toMatchObject({ toppedUp: false, reason: 'not_needed' });
    expect(store.getState().bonusCredits).toBe(500);
  });

  it('a charge recorded while applyTopup is in flight is not clobbered by the topup save', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    let release: (v: boolean) => void = () => undefined;
    const apply = vi.fn(() => new Promise<boolean>((res) => { release = res; }));
    const pending = considerAutoTopup(store, apply, { now: () => FIXED_NOW });
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    recordUsage('memory_dream', store);
    release(true);
    const result = await pending;
    expect(result).toMatchObject({ toppedUp: true, usedCredits: 1012, remainingCredits: 488 });
    const state = store.getState();
    expect(state.usedCredits).toBe(1012);
    expect(state.counters.memory_dream).toBe(1);
    expect(state.bonusCredits).toBe(500);
  });

  it('a throwing injected clock still credits a successful charge', async () => {
    const store = createInMemoryUsageStore({
      usedCredits: 1000,
      autoTopup: { enabled: true, amountCents: 500, ceilingCents: 1000 },
    });
    const result = await considerAutoTopup(store, () => true, {
      now: () => { throw new Error('clock broken'); },
    });
    expect(result.toppedUp).toBe(true);
    expect(store.getState().bonusCredits).toBe(500);
    if (result.toppedUp) expect(Number.isNaN(Date.parse(result.lastTopupAt))).toBe(false);
  });

  it('recordUsage with an idempotency key charges exactly once', () => {
    const store = createInMemoryUsageStore();
    const first = recordUsage('message', store, 1, { idempotencyKey: 'req-1' });
    const retry = recordUsage('message', store, 1, { idempotencyKey: 'req-1' });
    const crossSubsystem = recordUsage('research', store, 1, { idempotencyKey: 'req-1' });
    expect(first.charged).toBe(4);
    expect(retry.charged).toBe(4);
    expect(crossSubsystem.charged).toBe(4);
    expect(store.getState().usedCredits).toBe(4);
    expect(store.getState().counters.message).toBe(1);
    expect(store.getState().counters.research).toBe(0);
    recordUsage('message', store, 1, { idempotencyKey: 'req-2' });
    expect(store.getState().usedCredits).toBe(8);
  });

  it('a save() failure leaves fetched state unmutated — retry charges once, not twice', () => {
    const backing = createInMemoryUsageStore({ usedCredits: 10 });
    const live = backing.getState();
    let fail = true;
    const store: UsageStore = {
      getState: () => live,
      save: (s) => {
        if (fail) throw new Error('db down');
        backing.save(s);
        const fresh = backing.getState();
        live.usedCredits = fresh.usedCredits;
        live.counters = fresh.counters;
        live.bonusCredits = fresh.bonusCredits;
        live.autoTopup = fresh.autoTopup;
      },
    };
    expect(() => recordUsage('message', store)).toThrow('db down');
    expect(live.usedCredits).toBe(10);
    expect(live.counters.message).toBe(0);
    fail = false;
    const result = recordUsage('message', store);
    expect(result.usedCredits).toBe(14);
    expect(backing.getState().counters.message).toBe(1);
  });

  it('rejects unsafe-integer qty', () => {
    const store = createInMemoryUsageStore();
    expect(() => recordUsage('message', store, 2 ** 53)).toThrow(RangeError);
    expect(store.getState().usedCredits).toBe(0);
  });
});

describe('usage snapshot correctness', () => {
  it('memory_dream charges 12 and counters reconcile with usedCredits', () => {
    const store = createInMemoryUsageStore();
    const result = recordUsage('memory_dream', store);
    expect(result.charged).toBe(12);
    const snap = usageSnapshot(store.getState());
    expect(snap.creditsBySubsystem.memory_dream).toBe(12);
    expect(snap.counterCreditsTotal).toBe(12);
    expect(snap.counterCreditsTotal).toBe(snap.usedCredits);
  });

  it('fractional stored values are truncated to integer credits/counts', () => {
    const snap = usageSnapshot({
      usedCredits: 40.9,
      planId: 'pro2',
      counters: { message: 10.7 },
      bonusCredits: 10.2,
      autoTopup: { enabled: 'yes', amountCents: '500', ceilingCents: 1000.5, lastTopupAt: 123 },
    } as unknown as UsageState);
    expect(snap.usedCredits).toBe(40);
    expect(snap.bonusCredits).toBe(10);
    expect(snap.counters.message).toBe(10);
    expect(snap.creditsBySubsystem.message).toBe(40);
    expect(snap.counterCreditsTotal).toBe(40);
  });

  it('runtime-invalid auto-topup config is sanitized in the snapshot', () => {
    const snap = usageSnapshot({
      usedCredits: 0,
      planId: 'free',
      counters: {},
      bonusCredits: 0,
      autoTopup: { enabled: 'yes', amountCents: '500', ceilingCents: 1000.5, lastTopupAt: 123 },
    } as unknown as UsageState);
    expect(snap.autoTopup.enabled).toBe(false);
    expect(snap.autoTopup.amountCents).toBe(0);
    expect(snap.autoTopup.ceilingCents).toBe(1000);
    expect(snap.autoTopup.lastTopupAt).toBeUndefined();
  });
});

describe('POST /api/usage/record idempotency', () => {
  type FakeHandler = (req: any, res: any) => void;
  interface FakeResponse {
    statusCode: number;
    body: any;
    status(code: number): FakeResponse;
    json(payload: unknown): FakeResponse;
  }
  function mount() {
    const routes = new Map<string, FakeHandler>();
    const app = {
      get: (p: string, h: FakeHandler) => routes.set('GET ' + p, h),
      post: (p: string, h: FakeHandler) => routes.set('POST ' + p, h),
      put: (p: string, h: FakeHandler) => routes.set('PUT ' + p, h),
    };
    const store = createInMemoryUsageStore();
    registerUsageMeter(app as unknown as Express, { store });
    return { routes, store };
  }
  function call(routes: Map<string, FakeHandler>, body: unknown, headers: Record<string, string> = {}): FakeResponse {
    const handler = routes.get('POST /api/usage/record');
    if (!handler) throw new Error('missing route');
    const res: FakeResponse = {
      statusCode: 200,
      body: undefined,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: unknown) { this.body = payload; return this; },
    };
    handler({ body, headers }, res);
    return res;
  }

  it('retried POSTs with the same idempotencyKey (body or header) charge once', () => {
    const { routes, store } = mount();
    const first = call(routes, { subsystem: 'message', idempotencyKey: 'abc-1' });
    const retry = call(routes, { subsystem: 'message', idempotencyKey: 'abc-1' });
    expect(first.body.charged).toBe(4);
    expect(retry.body.charged).toBe(4);
    expect(store.getState().usedCredits).toBe(4);

    call(routes, { subsystem: 'message' }, { 'idempotency-key': 'hdr-1' });
    call(routes, { subsystem: 'message' }, { 'idempotency-key': 'hdr-1' });
    expect(store.getState().usedCredits).toBe(8);
    expect(store.getState().counters.message).toBe(2);
  });
});