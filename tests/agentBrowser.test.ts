import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import {
  CdpConnection,
  dispatchAgentBrowserInput,
  computeAgentBrowserActive,
  computeMousePath,
  markAgentBrowserActivity,
  normalizeBrowserUrl,
} from '../server/agentBrowser';
import { app } from '../server/index';
import * as computerUse from '../server/computerUse';
import { getMessages, saveMessage } from '../server/db';
import { hasToolSyntaxLeak, stripToolSyntaxLeaks } from '../server/agent';

describe('Mark agent browser (CDP supervisor)', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('normalizes bare hosts to https URLs and preserves schemes', () => {
    expect(normalizeBrowserUrl('example.com')).toBe('https://example.com');
    expect(normalizeBrowserUrl('  example.com/path ')).toBe('https://example.com/path');
    expect(normalizeBrowserUrl('http://example.com')).toBe('http://example.com');
    expect(normalizeBrowserUrl('about:blank')).toBe('about:blank');
    expect(normalizeBrowserUrl('')).toBe('');
    expect(normalizeBrowserUrl('localhost:3000/path')).toBe('http://localhost:3000/path');
    expect(normalizeBrowserUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeBrowserUrl('weather in Paris')).toBe('https://search.brave.com/search?q=weather%20in%20Paris');
    expect(normalizeBrowserUrl('hello')).toBe('https://search.brave.com/search?q=hello');
  });

  it('rewrites Google/Bing/DDG search URLs to Brave and preserves plain sites', () => {
    expect(normalizeBrowserUrl('https://www.google.com/search?q=cheap+flights+to+goa')).toBe('https://search.brave.com/search?q=cheap%20flights%20to%20goa');
    expect(normalizeBrowserUrl('https://www.google.co.uk/search?q=news+today')).toBe('https://search.brave.com/search?q=news%20today');
    expect(normalizeBrowserUrl('https://www.bing.com/search?q=weather')).toBe('https://search.brave.com/search?q=weather');
    expect(normalizeBrowserUrl('https://duckduckgo.com/?q=mark+tv')).toBe('https://search.brave.com/search?q=mark%20tv');
    expect(normalizeBrowserUrl('https://www.google.com/maps/place/Paris')).toBe('https://www.google.com/maps/place/Paris');
    expect(normalizeBrowserUrl('https://example.com/search?q=onsite')).toBe('https://example.com/search?q=onsite');
  });

  it('reports active only while connected with a page and recent activity', () => {
    const now = Date.now();
    expect(computeAgentBrowserActive({ connected: true, hasPage: true, lastActivityAtMs: now, nowMs: now })).toBe(true);
    expect(computeAgentBrowserActive({ connected: true, hasPage: true, lastActivityAtMs: now - 16 * 60 * 1000, nowMs: now })).toBe(false);
    expect(computeAgentBrowserActive({ connected: false, hasPage: true, lastActivityAtMs: now, nowMs: now })).toBe(false);
    expect(computeAgentBrowserActive({ connected: true, hasPage: false, lastActivityAtMs: now, nowMs: now })).toBe(false);
    expect(computeAgentBrowserActive({ connected: true, hasPage: true, lastActivityAtMs: null, nowMs: now })).toBe(false);
  });

  it('marks activity and exposes it on status without launching a browser', async () => {
    markAgentBrowserActivity('agent', 'navigate');
    const status = await fetch(`${baseUrl}/api/browser/status`).then((r) => r.json());
    expect(typeof status.connected).toBe('boolean');
    expect(status.lastSource).toBe('agent');
    expect(status.lastAction).toBe('navigate');
    expect(typeof status.lastActivityAt).toBe('string');
    // active additionally requires a live CDP page; on a host without one it stays false.
    expect(typeof status.active).toBe('boolean');
  }, 15000);

  it('preview endpoint returns a well-formed response when Chrome CDP is absent or present', async () => {
    const preview = await fetch(`${baseUrl}/api/browser/preview`).then((r) => r.json());
    expect(typeof preview.connected).toBe('boolean');
    expect(typeof preview.active).toBe('boolean');
    expect(typeof preview.cdpUrl).toBe('string');
    if (preview.connected) {
      // May or may not capture depending on host state; shape must hold either way.
      expect(preview.screenshotBase64 === null || typeof preview.screenshotBase64 === 'string').toBe(true);
    } else {
      expect(preview.screenshotBase64).toBeNull();
    }
  }, 20000);

  it('rejects invalid browser input kinds before touching CDP', async () => {
    const res = await fetch(`${baseUrl}/api/browser/input`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'eval_everything' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it('persists computer-preview metadata on messages (in-stream card plumbing)', () => {
    const now = new Date().toISOString();
    saveMessage({
      id: 'msg-meta-card-test',
      conversationId: 'conv-meta-test',
      role: 'assistant',
      content: 'Opened example.com',
      createdAt: now,
      metadata: {
        computerUseScreenshot: 'data:image/jpeg;base64,AAAA',
        browserSummary: 'Opened example.com — Example Domain',
        browserUrl: 'https://example.com/',
      },
    });
    const found = getMessages('conv-meta-test').find((m) => m.id === 'msg-meta-card-test');
    expect(found?.metadata?.computerUseScreenshot).toBe('data:image/jpeg;base64,AAAA');
    expect(found?.metadata?.browserSummary).toBe('Opened example.com — Example Domain');
  });

  it('materializes Full Access into host control + host mode, and revokes cleanly', async () => {
    const on = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullAccess: true }),
    }).then((r) => r.json());
    expect(on.fullAccess).toBe(true);
    expect(on.hostControlAllowed).toBe(true);
    expect(on.computerUseMode).toBe('host');

    const off = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fullAccess: false }),
    }).then((r) => r.json());
    expect(off.fullAccess).toBe(false);
    expect(off.hostControlAllowed).toBe(false);
    expect(off.computerUseMode).toBe('microvm');
  });

  it('moves the cursor along an eased, human-like path', () => {
    const pts = computeMousePath({ x: 0, y: 0 }, { x: 300, y: 120 });
    expect(pts.length).toBeGreaterThanOrEqual(8);
    expect(pts[pts.length - 1]).toEqual({ x: 300, y: 120 });
    expect(pts[0].x).toBeGreaterThanOrEqual(0);
    expect(pts[0].x).toBeLessThan(120);
    const mid = pts[Math.floor(pts.length / 2)];
    expect(mid.x).toBeGreaterThan(pts[0].x);
    expect(mid.x).toBeLessThanOrEqual(300);
    const view = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentBrowserView.tsx'), 'utf8');
    expect(view).toContain('AgentCursorArrow');
    const cursor = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentCursor.tsx'), 'utf8');
    expect(cursor).toContain('agent-cursor');
    expect(cursor).toContain('cursor-press-pulse');
    const tools = fs.readFileSync(path.join(process.cwd(), 'backend/tools/mark_tools.py'), 'utf8');
    expect(tools).toContain('cursor_click');
    expect(tools).toContain('cursor_type');
  });
  it('launches its own headless Chromium and syncs Zen cookies into it', () => {
    const bridge = fs.readFileSync(path.join(process.cwd(), 'backend/computer_use_bridge.py'), 'utf8');
    expect(bridge).toContain('--headless=new');
    expect(bridge).toContain('headed: bool = False');
    const sup = fs.readFileSync(path.join(process.cwd(), 'server/agentBrowser.ts'), 'utf8');
    expect(sup).toContain('Network.setCookie');
    expect(sup).toContain('getSyncedCookiesForPlaywright');
    expect(sup).toContain('zenSyncedCookies');
    expect(sup).toContain("sendZenCommand({ action: 'sync_from_zen' }");
    const modal = fs.readFileSync(path.join(process.cwd(), 'src/components/SovereignWorkspaceModal.tsx'), 'utf8');
    expect(modal).not.toContain('Open Firefox');
    // The old workspace header (incl. the Chromium subtitle) was replaced
    // by the in-view browser chrome; the workspace wires tool-tab shortcuts.
    expect(modal).toContain('onOpenToolTab');
    expect(modal).not.toContain('its own Chromium, synced with Zen');
  });

  it('strips leaked DSML tool syntax from replies', () => {
    const leaked = 'Let me check. <｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="terminal"> <｜｜DSML｜｜ parameter name="command">ls<｜｜DSML｜｜ /parameter> <｜｜DSML｜｜ /invoke> <｜｜DSML｜｜ /calls>';
    expect(hasToolSyntaxLeak(leaked)).toBe(true);
    const cleaned = stripToolSyntaxLeaks(leaked);
    expect(cleaned).toBe('Let me check.');
    expect(cleaned).not.toContain('DSML');
    expect(cleaned).not.toContain('invoke');
    expect(stripToolSyntaxLeaks('plain reply, no leaks')).toBe('plain reply, no leaks');
  });

  it('wires the live in-app browser into the workspace pane (no Home panel)', () => {
    const view = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentBrowserView.tsx'), 'utf8');
    expect(view).toContain('agent-browser-viewport');
    expect(view).toContain('home-agent-browser-preview');
    expect(view).toContain('getAgentBrowserPreview');
    expect(view).toContain('agentBrowserInput');

    const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/AgentBrowserView.tsx'), 'utf8');
    expect(viewSrc).toContain('ArrowLeft01Icon');
    expect(viewSrc).toContain('agent-browser-url-input');
    expect(viewSrc).not.toContain('Sync Zen logins');
    const modal = fs.readFileSync(path.join(process.cwd(), 'src/components/SovereignWorkspaceModal.tsx'), 'utf8');
    expect(modal).toContain('<AgentBrowserView browserEngine=');
    expect(modal).not.toContain('setBrowserScreenshot');

    const rail = fs.readFileSync(path.join(process.cwd(), 'src/components/HomeRail.tsx'), 'utf8');
    // The browser panel was removed from Home entirely (no mini preview,
    // no status poll): the browser lives in the workspace pane and chat.
    expect(rail).not.toContain('agentBrowserActive');
    expect(rail).not.toContain('<AgentBrowserView compact');
    expect(view).toContain('browser-chrome');
    expect(view).toContain('browser-home');
    expect(view).toContain('Search with Brave or enter a URL');

    const supervisor = fs.readFileSync(path.join(process.cwd(), 'server/agentBrowser.ts'), 'utf8');
    expect(supervisor).toContain('Page.captureScreenshot');
    expect(supervisor).toContain('Input.dispatchMouseEvent');
    // Agent typing keeps its cursor-driven path; user text can be pasted safely.
    expect(supervisor).toContain('typeHuman');
    expect(supervisor).toContain('keyEventBase');
    expect(supervisor).toContain('Page.navigate');
  });
});


describe('CDP connection lifecycle', () => {
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    static sockets: FakeSocket[] = [];
    static autoRespond = false;
    readyState = 0;
    sent: Array<{ id: number; method: string }> = [];
    constructor(public url: string) { super(); FakeSocket.sockets.push(this); if (FakeSocket.autoRespond) queueMicrotask(() => this.open()); }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
    send(payload: string) {
      const request = JSON.parse(payload);
      this.sent.push(request);
      if (FakeSocket.autoRespond) queueMicrotask(() => this.respond(this.sent.indexOf(request), request.method === 'Page.getNavigationHistory' ? { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }, { id: 12 }] } : {}));
    }
    respond(index: number, result: unknown) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id: this.sent[index].id, result }) }));
    }
    close() { this.readyState = 3; }
    closed() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }

  afterEach(() => { FakeSocket.sockets.forEach((socket) => socket.closed()); vi.restoreAllMocks(); vi.unstubAllGlobals(); FakeSocket.sockets = []; FakeSocket.autoRespond = false; });

  it('shares an in-flight connection for concurrent commands', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const first = client.send('Page.enable');
    const second = client.send('Runtime.enable');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    const socket = FakeSocket.sockets[0];
    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    socket.respond(1, { second: true });
    socket.respond(0, { first: true });
    await expect(first).resolves.toEqual({ first: true });
    await expect(second).resolves.toEqual({ second: true });
  });

  it('isolates pending commands from a replaced socket closing late', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    let url = 'ws://first';
    const client = new CdpConnection(async () => url);
    const oldCommand = client.send('Page.enable');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    const oldSocket = FakeSocket.sockets[0];
    oldSocket.open();
    await vi.waitFor(() => expect(oldSocket.sent).toHaveLength(1));
    const oldFailure = expect(oldCommand).rejects.toThrow('target changed');
    url = 'ws://second';
    const newCommand = client.send('Page.enable');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(2));
    await oldFailure;
    const newSocket = FakeSocket.sockets[1];
    newSocket.open();
    await vi.waitFor(() => expect(newSocket.sent).toHaveLength(1));
    oldSocket.closed();
    newSocket.respond(0, { ok: true });
    await expect(newCommand).resolves.toEqual({ ok: true });
  });

  it('inserts user text without sending Enter for pasted newlines', async () => {
    FakeSocket.autoRespond = true;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://page' }],
    })));
    vi.spyOn(computerUse, 'useMarkBrowser').mockReturnValue(false);
    vi.spyOn(computerUse, 'getBrowserStatus').mockResolvedValue({ connected: true, cdpUrl: 'http://127.0.0.1:9222', tabs: [] } as Awaited<ReturnType<typeof computerUse.getBrowserStatus>>);

    await expect(dispatchAgentBrowserInput({ kind: 'insert_text', text: 'hello\n世界' }, 'user')).resolves.toEqual({ ok: true });
    expect(FakeSocket.sockets[0].sent).toContainEqual(expect.objectContaining({ method: 'Input.insertText', params: { text: 'hello\n世界' } }));
    expect(FakeSocket.sockets[0].sent.map((item) => item.method)).not.toContain('Input.dispatchKeyEvent');
  });

  it('sends ordinary typed characters as keydown and keyup', async () => {
    FakeSocket.autoRespond = true;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://page' }],
    })));
    vi.spyOn(computerUse, 'useMarkBrowser').mockReturnValue(false);
    vi.spyOn(computerUse, 'getBrowserStatus').mockResolvedValue({ connected: true, cdpUrl: 'http://127.0.0.1:9222', tabs: [] } as Awaited<ReturnType<typeof computerUse.getBrowserStatus>>);

    await expect(dispatchAgentBrowserInput({ kind: 'key', key: 'a' }, 'user')).resolves.toEqual({ ok: true });
    const events = FakeSocket.sockets[0].sent.filter((item) => item.method === 'Input.dispatchKeyEvent');
    expect(events).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ type: 'keyDown', key: 'a', text: 'a', code: 'KeyA' }) }),
      expect.objectContaining({ params: expect.objectContaining({ type: 'keyUp', key: 'a', code: 'KeyA' }) }),
    ]);
    expect(FakeSocket.sockets[0].sent.map((item) => item.method)).not.toContain('Input.insertText');
  });

  it('forwards a user double-click as two CDP presses, not three clicks', async () => {
    FakeSocket.autoRespond = true;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://page' }],
    })));
    vi.spyOn(computerUse, 'useMarkBrowser').mockReturnValue(false);
    vi.spyOn(computerUse, 'getBrowserStatus').mockResolvedValue({ connected: true, cdpUrl: 'http://127.0.0.1:9222', tabs: [] } as Awaited<ReturnType<typeof computerUse.getBrowserStatus>>);

    await expect(dispatchAgentBrowserInput({ kind: 'click', x: 20, y: 30, clickCount: 1 }, 'user')).resolves.toEqual({ ok: true });
    await expect(dispatchAgentBrowserInput({ kind: 'click', x: 20, y: 30, clickCount: 2 }, 'user')).resolves.toEqual({ ok: true });
    const presses = FakeSocket.sockets[0].sent.filter((item: any) => item.method === 'Input.dispatchMouseEvent' && item.params.type !== 'mouseMoved');
    expect(presses.map((item: any) => [item.params.type, item.params.clickCount])).toEqual([
      ['mousePressed', 1], ['mouseReleased', 1], ['mousePressed', 2], ['mouseReleased', 2],
    ]);
  });

  it('uses CDP navigation history and reload commands', async () => {
    FakeSocket.autoRespond = true;
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => [{ type: 'page', url: 'https://example.com', webSocketDebuggerUrl: 'ws://page' }],
    })));
    vi.spyOn(computerUse, 'useMarkBrowser').mockReturnValue(false);
    vi.spyOn(computerUse, 'getBrowserStatus').mockResolvedValue({ connected: true, cdpUrl: 'http://127.0.0.1:9222', tabs: [] } as Awaited<ReturnType<typeof computerUse.getBrowserStatus>>);

    await expect(dispatchAgentBrowserInput({ kind: 'history', delta: -1 })).resolves.toEqual({ ok: true });
    await expect(dispatchAgentBrowserInput({ kind: 'reload' })).resolves.toEqual({ ok: true });
    const commands = FakeSocket.sockets[0].sent;
    expect(commands.map((item) => item.method)).toContain('Page.getNavigationHistory');
    expect(commands).toContainEqual(expect.objectContaining({ method: 'Page.navigateToHistoryEntry', params: { entryId: 10 } }));
    expect(commands.map((item) => item.method)).toContain('Page.reload');
  });

  it('retries after a connection error', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = new CdpConnection(async () => 'ws://page');
    const first = client.send('Page.enable');
    const failure = expect(first).rejects.toThrow('websocket error');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(1));
    FakeSocket.sockets[0].dispatchEvent(new Event('error'));
    await failure;
    const retry = client.send('Page.enable');
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(2));
    const socket = FakeSocket.sockets[1];
    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.respond(0, {});
    await expect(retry).resolves.toEqual({});
  });
});
