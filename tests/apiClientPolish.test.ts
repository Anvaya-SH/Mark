import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/lib/api';

// Fake-fetch contract tests for the API client: timeouts, GET-only retry,
// UI-safe error normalisation, abort plumbing, and relative /api base URLs
// (Vite proxy in dev, same-origin in prod — never a hardcoded host).

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function textRes(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/html' } });
}

const fetchMock = vi.fn();

function hangingFetch(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason ?? new Error('aborted'));
    });
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('api client error normalisation', () => {
  it('preserves a short JSON server message with its HTTP status', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Conversation not found' }, 404));
    const err = await api.getMessages('missing').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ message: 'Conversation not found', status: 404, code: 'http', retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never surfaces raw HTML error pages to the UI', async () => {
    fetchMock.mockResolvedValueOnce(textRes('<html><body><h1>500</h1><pre>Traceback (most recent call last): ...</pre></body></html>', 500));
    const err = await api.getProjects().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as Error).message).toBe('Request failed (HTTP 500).');
    expect((err as Error).message).not.toContain('<');
    expect((err as Error).message).not.toContain('Traceback');
  });

  it('never surfaces stack-trace-shaped JSON errors', async () => {
    const stack = 'Error: boom\n    at Object.<anonymous> (/data/server/index.ts:10:5)\n    at internal';
    fetchMock.mockResolvedValueOnce(jsonRes({ error: stack }, 500));
    const err = await api.getProjects().catch((e: unknown) => e);
    expect((err as Error).message).toBe('Request failed (HTTP 500).');
    expect((err as Error).message).not.toContain('server/index');
  });

  it('falls back to a generic message for over-long plain-text errors', async () => {
    fetchMock.mockResolvedValueOnce(textRes('x'.repeat(300), 400));
    const err = await api.getProjects().catch((e: unknown) => e);
    expect((err as Error).message).toBe('Request failed (HTTP 400).');
  });

  it('preserves a short plain-text error', async () => {
    fetchMock.mockResolvedValueOnce(textRes('Nope, try again', 400));
    await expect(api.getProjects()).rejects.toMatchObject({ message: 'Nope, try again', status: 400 });
  });

  it('reads a nested error.message', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ error: { message: 'Nested failure' } }, 422));
    await expect(api.getProjects()).rejects.toMatchObject({ message: 'Nested failure' });
  });

  it('turns an HTML 200 body (proxy misroute) into a clean invalid-response error', async () => {
    fetchMock.mockResolvedValueOnce(textRes('<!DOCTYPE html><html><body>app shell</body></html>', 200));
    const err = await api.getProjects().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'invalid_response', status: 200 });
    expect((err as Error).message).not.toContain('Unexpected token');
    expect((err as Error).message).not.toContain('<');
  });

  it('wraps network failures on mutations without leaking the raw TypeError', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const err = await api.createConversation('hi').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'network' });
    expect((err as Error).message).not.toContain('Failed to fetch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves a 204 / empty-body mutation as undefined instead of throwing', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(api.dismissHomeCard('card-1')).resolves.toBeUndefined();
  });
});

describe('api client GET-only retry with backoff', () => {
  it('retries network failures on GETs (250ms, 500ms) and then succeeds', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonRes({ projects: [] }));
    const promise = api.getProjects();
    await vi.advanceTimersByTimeAsync(250);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    await expect(promise).resolves.toEqual({ projects: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries a 503 GET once and succeeds', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Service busy' }, 503)).mockResolvedValueOnce(jsonRes({ projects: [] }));
    const promise = api.getProjects();
    await vi.advanceTimersByTimeAsync(250);
    await expect(promise).resolves.toEqual({ projects: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caps Retry-After at 2000ms instead of honouring a 30s server delay', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonRes({ error: 'busy' }, 503, { 'retry-after': '30' }))
      .mockResolvedValueOnce(jsonRes({ projects: [] }));
    const promise = api.getProjects();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(promise).resolves.toEqual({ projects: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never retries a mutation, even on a retryable status', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Service busy' }, 503));
    await expect(api.sendMessage('conv-1', { content: 'hi' })).rejects.toMatchObject({
      message: 'Service busy',
      status: 503,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('never retries a 404 GET', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Task run not found' }, 404));
    await expect(api.listTaskRuns('conv-1')).rejects.toMatchObject({ status: 404 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after 3 GET attempts', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const promise = api.getProjects();
    const check = expect(promise).rejects.toMatchObject({ code: 'network' });
    await vi.advanceTimersByTimeAsync(250 + 500);
    await check;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('api client timeout and abort handling', () => {
  it('times out a hanging GET at 15000ms and does not retry the timeout', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(hangingFetch);
    const promise = api.getProjects();
    const check = expect(promise).rejects.toMatchObject({ code: 'timeout', retryable: false });
    await vi.advanceTimersByTimeAsync(15000);
    await check;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps the 10000ms poll timeout', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(hangingFetch);
    const promise = api.pollConversation('conv-1', new AbortController().signal);
    const check = expect(promise).rejects.toMatchObject({ code: 'timeout' });
    await vi.advanceTimersByTimeAsync(10000);
    await check;
  });

  it('rejects with AbortError when the caller aborts mid-flight (conversation switch)', async () => {
    fetchMock.mockImplementation(hangingFetch);
    const controller = new AbortController();
    const promise = api.pollConversation('conv-1', controller.signal);
    const check = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await check;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not fetch at all when the caller signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(api.getMessages('conv-1', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('stops a pending retry backoff when the caller aborts', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(jsonRes({ error: 'Service busy' }, 503));
    const controller = new AbortController();
    const promise = api.search('hello', controller.signal);
    const check = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await check;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('threads a caller signal and encodes IDs in getMessages', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ messages: [] }));
    const controller = new AbortController();
    await expect(api.getMessages('a/b c', controller.signal)).resolves.toEqual({ messages: [] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/conversations/a%2Fb%20c/messages');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('api client headers, base URL, and uploads', () => {
  it('sends JSON content-type on mutations and stays on a relative /api URL', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({}));
    await api.sendMessage('conv-1', { content: 'hi' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url.startsWith('/api/conversations/conv-1/messages')).toBe(true);
    expect(url.startsWith('http')).toBe(false);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('uploadFile sends FormData without a JSON content-type and with a timeout signal', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ id: 'file-1' }));
    await expect(api.uploadFile(new File(['x'], 'x.txt'))).resolves.toEqual({ id: 'file-1' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/files/upload');
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('normalises upload errors (HTML 500) like JSON errors', async () => {
    fetchMock.mockResolvedValueOnce(textRes('<html><body>boom</body></html>', 500));
    const err = await api.uploadFile(new File(['x'], 'x.txt')).catch((e: unknown) => e);
    expect((err as Error).message).toBe('Request failed (HTTP 500).');
  });

  it('bootstrap tolerates a payload without preferences instead of throwing a TypeError', async () => {
    fetchMock.mockResolvedValueOnce(jsonRes({ billing: {}, wallet: {}, projects: [] }));
    await expect(api.bootstrap()).resolves.toMatchObject({ projects: [] });
  });

  it('shares overlapping preview reads but never caches a completed frame', async () => {
    fetchMock.mockResolvedValue(jsonRes({}));
    await Promise.all([api.getAgentBrowserPreview(), api.getAgentBrowserPreview()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await api.getAgentBrowserPreview();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
