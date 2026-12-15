import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ reply: {} as any, calls: [] as string[], cliCalls: 0, ready: false, windows: [] as any[] }));

vi.mock('node:child_process', () => ({
  spawn: () => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.write = (data: string) => {
      const request = JSON.parse(data);
      if (!request.id) return true;
      const name = request.params?.name;
      if (name) state.calls.push(name);
      const response = name === 'list_windows' && state.ready ? { result: { structuredContent: { windows: state.windows } } } : name && name !== 'set_agent_cursor_motion' ? state.reply : { result: {} };
      queueMicrotask(() => child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...response }) + '\n')));
      return true;
    };
    child.kill = vi.fn();
    child.unref = vi.fn();
    return child;
  },
  execFile: (_bin: string, args: string[], _opts: unknown, callback: Function) => {
    state.cliCalls++;
    callback(null, args[0] === 'status' && state.ready ? 'daemon is running' : '{}', '');
  },
}));

describe('cursor driver RPC', () => {
  beforeEach(() => {
    vi.resetModules();
    state.reply = {};
    state.calls = [];
    state.cliCalls = 0;
    state.ready = false;
    state.windows = [];
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('treats MCP tool error results as failures, not successful input', async () => {
    state.reply = { result: { isError: true, content: [{ type: 'text', text: 'window unavailable' }] } };
    const { cuaCall } = await import('../server/cursorDriver');
    await expect(cuaCall('click', { x: 3, y: 4 })).rejects.toThrow('window unavailable');
    expect(state.calls.filter((name) => name === 'click')).toHaveLength(1);
    expect(state.cliCalls).toBe(0);
  });

  it('does not replay an RPC error via the one-shot CLI', async () => {
    state.reply = { error: { code: -32000, message: 'connection lost' } };
    const { cuaCall } = await import('../server/cursorDriver');
    await expect(cuaCall('type_text', { text: 'hello' })).rejects.toThrow('connection lost');
    expect(state.calls.filter((name) => name === 'type_text')).toHaveLength(1);
    expect(state.cliCalls).toBe(0);
  });

  it('returns structured tool results', async () => {
    state.reply = { result: { structuredContent: { windows: [{ id: 1 }] } } };
    const { cuaCall } = await import('../server/cursorDriver');
    await expect(cuaCall('list_windows', {})).resolves.toEqual({ windows: [{ id: 1 }] });
  });

  it('treats a zero-distance scroll as a no-op', async () => {
    const { cuaScrollViewport, osScrollViewport } = await import('../server/cursorDriver');
    await expect(cuaScrollViewport('', 0, 0, 0)).resolves.toBe(true);
    await expect(osScrollViewport('', 0, 0, 0)).resolves.toBe(true);
    expect(state.cliCalls).toBe(0);
    expect(state.calls).toEqual([]);
  });

  it.each([
    { action: 'click', tool: 'click' },
    { action: 'type', tool: 'type_text' },
    { action: 'scroll', tool: 'scroll' },
  ])('does not report an ambiguous $action failure as safe to retry', async ({ action, tool }) => {
    state.ready = true;
    state.windows = [{ pid: 42, window_id: 7, x: 0, y: 0, width: 1000, height: 800, title: 'Chromium' }];
    state.reply = { error: { code: -32000, message: 'connection lost' } };
    vi.stubEnv('MARK_CURSOR_DRIVER', 'auto');
    vi.stubEnv('MARK_CUA_CLICK', '1');
    vi.stubEnv('MARK_CUA_TYPE', '1');
    vi.stubEnv('MARK_CURSOR_OS', '0');
    class FakeSocket {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor(_url: string) { queueMicrotask(() => this.onopen?.()); }
      send() { queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: 1, result: { result: { value: { ow: 1000, oh: 800, iw: 980, ih: 720 } } } }) })); }
      close() {}
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://localhost' }] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const driver = await import('../server/cursorDriver');
    const result = action === 'click' ? driver.cuaClickViewport('http://localhost', 3, 4)
      : action === 'type' ? driver.cuaTypeText('http://localhost', 'hello')
      : driver.cuaScrollViewport('http://localhost', 3, 4, 120);
    await expect(result).rejects.toThrow(/may have been delivered/);
    expect(state.calls.filter((name) => name === tool)).toHaveLength(1);
  });

  it('ignores unrelated CDP events while measuring the content origin', async () => {
    class FakeSocket {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      onerror?: () => void;
      constructor(_url: string) { queueMicrotask(() => this.onopen?.()); }
      send(_data: string) {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ method: 'Runtime.executionContextCreated' }) });
          this.onmessage?.({ data: JSON.stringify({ id: 1, result: { result: { value: { ow: 1000, oh: 800, iw: 980, ih: 720, sx: 10, sy: 20 } } } }) });
        });
      }
      close() {}
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => [{ type: 'page', webSocketDebuggerUrl: 'ws://localhost' }] }));
    vi.stubGlobal('WebSocket', FakeSocket);
    const { getContentOrigin } = await import('../server/cursorDriver');
    await expect(getContentOrigin('http://localhost')).resolves.toEqual({ offsetX: 10, offsetY: 80, screenX: 10, screenY: 20 });
  });
});
