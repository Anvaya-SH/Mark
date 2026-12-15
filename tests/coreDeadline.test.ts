import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureMarkCoreRunning, getMarkCoreStatus, runMarkCoreTurnStream } from '../server/markCoreClient';

describe('Prime delegation stream deadline', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('allows a Prime task to finish even when it starts late in the turn', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
          setTimeout(() => controller.enqueue(encoder.encode(JSON.stringify({ type: 'tool', event: { tool: 'mark_prime_agent', status: 'running' } }) + '\n')), 90000);
          setTimeout(() => { controller.enqueue(encoder.encode(JSON.stringify({ type: 'done', text: 'complete' }) + '\n')); controller.close(); }, 160000);
        },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } });
    }));
    const result = runMarkCoreTurnStream({ prompt: 'delegate' });
    await vi.advanceTimersByTimeAsync(96000);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(64000);
    await expect(result).resolves.toMatchObject({ text: 'complete' });
  });

  it('fails an unavailable external Core without launching a local substitute', async () => {
    vi.stubEnv('VITEST', '');
    vi.stubEnv('MARK_CORE_URL', 'https://fixture.invalid');
    const probe = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', probe);
    await expect(ensureMarkCoreRunning()).rejects.toThrow('Configured Mark Core endpoint is unavailable');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('treats a warming Core (HTTP 200 ok:true, ready:false) as up, not a failed boot', async () => {
    vi.stubEnv('VITEST', '');
    const fetchMock = vi.fn(async (url: unknown) => {
      if (String(url).endsWith('/health')) {
        return new Response(JSON.stringify({
          ok: true, ready: false, warming: true, warmupError: null,
          agent: 'Mark', institute: 'Anvaya.sh', engine: 'mark-core',
          guiRemoved: true, tuiRemoved: true, version: '1.0.0',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('no identity', { status: 500 });
    });
    vi.stubGlobal('fetch', fetchMock);
    // Cold start: ensure resolves on the listening (warming) sidecar
    // without spawning a duplicate or waiting for warmup to finish.
    await Promise.all([ensureMarkCoreRunning(), ensureMarkCoreRunning()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const status = await getMarkCoreStatus();
    expect(status).toMatchObject({ ok: true, running: true, ready: false, warming: true });
  });
});
