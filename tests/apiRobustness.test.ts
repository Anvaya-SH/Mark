import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app, runSchedulerTickOnce } from '../server/index';
import {
  SseBroker,
  SSE_MAX_CLIENTS_PER_CHANNEL,
  SSE_MAX_QUEUED_EVENTS_PER_CLIENT,
  sseBroker,
} from '../server/sse';

let server: Server;
let url: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function sendJson(path: string, body: unknown, method = 'POST'): Promise<Response> {
  return fetch(`${url}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('API body validation (wrong-type roots are 400, never 500)', () => {
  it.each([null, [1, 2], '"text"', 42, true])(
    'rejects JSON root %j on validated routes',
    async (root) => {
      for (const path of ['/api/mark/flags', '/api/home/validate-tsx', '/api/memory', '/api/projects']) {
        const res = await sendJson(path, root);
        expect(res.status, path).toBe(400);
        const body = await res.json();
        expect(body.ok).toBe(false);
        expect(body.code).toBe('invalid_body');
        expect(typeof body.error).toBe('string');
      }
    },
  );

  it('rejects malformed JSON with the JSON error shape, not an HTML page', async () => {
    const res = await sendJson('/api/mark/flags', '{not json');
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: 'Invalid JSON body.',
      code: 'invalid_json',
    });
  });

  it('rejects missing and mistyped fields on object bodies', async () => {
    const cases: Array<[string, unknown]> = [
      ['/api/memory', {}],
      ['/api/memory', { content: 42 }],
      ['/api/billing/plan', {}],
      ['/api/billing/plan', { plan: 'enterprise' }],
      ['/api/billing/plan', { plan: 123 }],
      ['/api/calls', { purpose: 123 }],
      ['/api/calls', { purpose: 'Ring the bank', targetName: 123 }],
      ['/api/research/wide', { query: 123 }],
      ['/api/research/wide', { topics: ['ok', 42] }],
      ['/api/vault/secrets', { label: 123, value: 'x' }],
      ['/api/vault/secrets', { label: 'ok', value: 'x', kind: 'bogus' }],
      ['/api/vault/secrets', { label: 'ok', value: 'x', approved: 'yes' }],
      ['/api/microvm/exec', { command: 123 }],
      ['/api/terminal/sessions/nope/exec', { command: 123 }],
      ['/api/terminal/sessions/nope/signal', { sig: 'SIGBOGUS' }],
      ['/api/projects', { title: 123 }],
      ['/api/unfurl', { url: 42 }],
      ['/api/unfurl', {}],
      ['/api/connectors/github/toggle', { connected: 'yes' }],
      ['/api/home/validate-tsx', { body: 42 }],
      ['/api/home/create-panel', { prompt: 42 }],
      ['/api/autonomy/settings', [1, 2]],
    ];
    for (const [path, body] of cases) {
      const res = await sendJson(path, body, path === '/api/autonomy/settings' ? 'PUT' : 'POST');
      expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400);
      const parsed = await res.json();
      expect(parsed.ok, path).toBe(false);
      expect(typeof parsed.code).toBe('string');
    }
  });

  it('still accepts a valid billing plan and TSX validation', async () => {
    const plan = await sendJson('/api/billing/plan', { plan: 'pro' });
    expect(plan.status).toBe(200);
    expect((await plan.json()).plan).toBe('pro');

    const tsx = await sendJson('/api/home/validate-tsx', { body: 'export default () => null;' });
    expect(tsx.status).toBe(200);
  });

  it('pins memory identity through PATCH and rejects invalid scope/status', async () => {
    const created = await sendJson('/api/memory', { content: 'Robustness patch target memory' });
    expect(created.status).toBe(201);
    const { memory } = await created.json();

    const bad = await sendJson(`/api/memory/${memory.id}`, { status: 'bogus' }, 'PATCH');
    expect(bad.status).toBe(400);

    const patched = await sendJson(
      `/api/memory/${memory.id}`,
      { id: 'mem-hacked', createdAt: '1970-01-01T00:00:00.000Z', scope: 'organization' },
      'PATCH',
    );
    expect(patched.status).toBe(200);
    const updated = (await patched.json()).memory;
    expect(updated.id).toBe(memory.id);
    expect(updated.createdAt).toBe(memory.createdAt);
    expect(updated.scope).toBe('organization');

    const removed = await fetch(`${url}/api/memory/${memory.id}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
  });

  it('validates project comments', async () => {
    const created = await sendJson('/api/projects', { title: 'Robustness project' });
    expect(created.status).toBe(201);
    const { project } = await created.json();

    expect((await sendJson(`/api/projects/${project.id}/comments`, { text: 123 })).status).toBe(400);
    expect((await sendJson(`/api/projects/${project.id}/comments`, { author: 123, text: 'hi' })).status).toBe(400);
    expect((await sendJson(`/api/projects/${project.id}/comments`, { text: 'a real comment' })).status).toBe(200);
  });
});

describe('error shape consistency', () => {
  it('returns ok:false + code on unknown API routes and handler 404s', async () => {
    const unknown = await fetch(`${url}/api/definitely-not-a-route`);
    expect(unknown.status).toBe(404);
    await expect(unknown.json()).resolves.toMatchObject({
      ok: false,
      code: 'not_found',
      error: 'Unknown API route.',
    });

    const missing = await sendJson('/api/conversations/no-such-conv', { title: 'x' }, 'PATCH');
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ ok: false, code: 'not_found' });
  });

  it('never approves on a non-boolean approved value ("false" string stays pending)', async () => {
    const created = await sendJson('/api/approvals', {
      kind: 'payment_challenge',
      title: 'Robustness approval probe',
    });
    expect(created.status).toBe(201);
    const { approval } = await created.json();

    const sneaky = await sendJson(`/api/approvals/${approval.id}/resolve`, { approved: 'false' });
    expect(sneaky.status).toBe(400);

    const list = await (await fetch(`${url}/api/approvals?status=pending`)).json();
    expect(list.approvals.find((a: { id: string }) => a.id === approval.id)?.status).toBe('pending');

    const denied = await sendJson(`/api/approvals/${approval.id}/resolve`, { approved: false });
    expect(denied.status).toBe(200);
    expect((await denied.json()).approval.status).toBe('denied');
  });
});

describe('payload size limits', () => {
  it('rejects JSON bodies over the 5mb limit with 413 + JSON shape', async () => {
    const big = JSON.stringify({ key: 'enabled', enabled: true, pad: 'x'.repeat(6 * 1024 * 1024) });
    const res = await sendJson('/api/mark/flags', big);
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: 'Request is too large.',
      code: 'payload_too_large',
    });
  }, 20000);

  it('rejects uploads over the 15mb file limit with 413 + JSON shape', async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(15 * 1024 * 1024 + 1)], { type: 'image/png' }), 'big.png');
    const res = await fetch(`${url}/api/files/upload`, { method: 'POST', body: form });
    expect(res.status).toBe(413);
    await expect(res.json()).resolves.toMatchObject({
      ok: false,
      error: 'File exceeds the upload limit.',
      code: 'payload_too_large',
    });
  }, 20000);
});

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  writeResult = true;
  destroyed = false;
  writableEnded = false;

  setHeader(): void { /* recorded sink */ }
  flushHeaders(): void { /* no-op */ }
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return this.writeResult;
  }
  end(): void { this.writableEnded = true; }
  destroy(): void {
    this.destroyed = true;
    this.writableEnded = true;
    this.emit('close');
  }
  text(): string { return this.chunks.join(''); }
}

function firstEventId(text: string): string {
  const match = text.match(/id: (\d+)\n/);
  if (!match) throw new Error('no event id in frame');
  return match[1];
}

describe('SSE broker (unit, fake responses)', () => {
  it('sends retry + initial event, then id-tagged events', () => {
    const broker = new SseBroker();
    const res = new FakeRes();
    const id = broker.subscribe('chan', res as never, { event: 'snapshot', data: { v: 1 } });
    expect(id).toMatch(/^sse_/);
    expect(res.text()).toContain('retry: 3000\n\n');
    expect(res.text()).toContain('event: snapshot');

    broker.emit('chan', 'message_added', { marker: 'first' });
    expect(res.text()).toMatch(/id: \d+\nevent: message_added\ndata: \{"marker":"first"\}/);
    expect(broker.clientCount('chan')).toBe(1);

    res.emit('close');
    expect(broker.clientCount('chan')).toBe(0);
    const before = res.text();
    broker.emit('chan', 'message_added', { marker: 'after-close' });
    expect(res.text()).toBe(before);
  });

  it('queues under backpressure and flushes in order on drain', () => {
    const broker = new SseBroker();
    const res = new FakeRes();
    const clientId = broker.subscribe('chan', res as never, { event: 'snapshot', data: {} });
    res.writeResult = false;
    broker.emit('chan', 'evt', { n: 1 });
    broker.emit('chan', 'evt', { n: 2 });
    expect(res.text()).toContain('{"n":1}');
    expect(res.text()).not.toContain('{"n":2}');
    expect(broker.queuedEvents(clientId)).toBe(1);

    res.writeResult = true;
    res.emit('drain');
    expect(res.text()).toContain('{"n":2}');
    expect(broker.queuedEvents(clientId)).toBe(0);
    expect(res.text().indexOf('{"n":1}')).toBeLessThan(res.text().indexOf('{"n":2}'));
    res.emit('close');
  });

  it('drops a client whose queue exceeds the measured bound instead of buffering forever', () => {
    const broker = new SseBroker();
    const res = new FakeRes();
    res.writeResult = false;
    broker.subscribe('chan', res as never, { event: 'snapshot', data: {} });
    for (let i = 0; i <= SSE_MAX_QUEUED_EVENTS_PER_CLIENT + 5; i++) {
      broker.emit('chan', 'evt', { i });
    }
    expect(broker.clientCount('chan')).toBe(0);
    expect(res.destroyed).toBe(true);
  });

  it('caps clients per channel and refuses extra subscribers', () => {
    const broker = new SseBroker();
    const clients: FakeRes[] = [];
    for (let i = 0; i < SSE_MAX_CLIENTS_PER_CHANNEL; i++) {
      const res = new FakeRes();
      clients.push(res);
      expect(broker.subscribe('cap', res as never)).toMatch(/^sse_/);
    }
    const extra = new FakeRes();
    expect(broker.subscribe('cap', extra as never)).toBe('');
    expect(broker.clientCount('cap')).toBe(SSE_MAX_CLIENTS_PER_CHANNEL);
    expect(extra.text()).toContain('Too many connections');

    for (const res of clients) res.emit('close');
    expect(broker.clientCount('cap')).toBe(0);
  });

  it('replays only the missed gap on reconnect, and skips replay when the gap was evicted', () => {
    const broker = new SseBroker();
    const a = new FakeRes();
    broker.subscribe('replay', a as never, { event: 'snapshot', data: { v: 0 } });
    broker.emit('replay', 'message_added', { marker: 'e1' });
    const lastSeen = firstEventId(a.text());
    broker.emit('replay', 'message_added', { marker: 'e2' });
    a.emit('close');

    const b = new FakeRes();
    broker.subscribe('replay', b as never, { event: 'snapshot', data: { v: 1 } }, lastSeen);
    expect(b.text()).toContain('{"marker":"e2"}');
    expect(b.text()).not.toContain('{"marker":"e1"}');
    // Replay lands before the authoritative snapshot.
    expect(b.text().indexOf('{"marker":"e2"}')).toBeLessThan(b.text().indexOf('event: snapshot'));
    b.emit('close');

    for (let i = 0; i < 105; i++) broker.emit('replay', 'message_added', { marker: `g${i}` });
    const c = new FakeRes();
    broker.subscribe('replay', c as never, { event: 'snapshot', data: { v: 2 } }, lastSeen);
    expect(c.text()).not.toContain('"g0"');
    expect(c.text()).toContain('event: snapshot');
    c.emit('close');
  });
});

describe('SSE over HTTP (ephemeral server)', () => {
  it('streams retry + ready, and disconnects clean up without leaking clients', async () => {
    const baseline = sseBroker.clientCount('user:events');
    const controller = new AbortController();
    const res = await fetch(`${url}/api/user/events`, { signal: controller.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    let streamed = '';
    while (!streamed.includes('event: ready')) {
      const next = await reader.read();
      if (next.done) break;
      streamed += new TextDecoder().decode(next.value);
    }
    expect(streamed).toContain('retry: 3000');
    expect(streamed).toContain('event: ready');
    await vi.waitFor(() => expect(sseBroker.clientCount('user:events')).toBe(baseline + 1));

    await reader.cancel();
    controller.abort();
    await vi.waitFor(() => expect(sseBroker.clientCount('user:events')).toBe(baseline));
  });
});

describe('scheduler tick concurrency', () => {
  it('skips overlapping ticks and survives a throwing step', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let scheduledCalls = 0;
      let pacedCalls = 0;
      let autonomyCalls = 0;

      const first = runSchedulerTickOnce({
        scheduled: async () => { scheduledCalls++; await gate; },
        paced: async () => { pacedCalls++; },
        autonomy: async () => { autonomyCalls++; },
      });
      await expect(runSchedulerTickOnce({
        scheduled: async () => { scheduledCalls++; },
      })).resolves.toBe('skipped');
      expect(scheduledCalls).toBe(1);

      release();
      await expect(first).resolves.toBe('ran');
      expect(pacedCalls).toBe(1);
      expect(autonomyCalls).toBe(1);

      // A throwing scheduled step is contained: later steps still run and
      // the in-flight guard clears for the next tick.
      await expect(runSchedulerTickOnce({
        scheduled: async () => { throw new Error('boom'); },
        paced: async () => { pacedCalls++; },
        autonomy: async () => { autonomyCalls++; },
      })).resolves.toBe('ran');
      expect(pacedCalls).toBe(2);
      expect(autonomyCalls).toBe(2);

      await expect(runSchedulerTickOnce({
        scheduled: async () => undefined,
        paced: async () => undefined,
        autonomy: async () => undefined,
      })).resolves.toBe('ran');
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('autonomy routes kept', () => {
  it('still serves settings and health', async () => {
    const settings = await fetch(`${url}/api/autonomy/settings`);
    expect(settings.status).toBe(200);
    expect((await settings.json()).settings).toBeTruthy();

    const health = await fetch(`${url}/api/autonomy/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).ok).toBe(true);

    const put = await sendJson('/api/autonomy/settings', {}, 'PUT');
    expect(put.status).toBe(200);
  });
});
