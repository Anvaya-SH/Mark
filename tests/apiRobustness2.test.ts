import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app, runSchedulerTickOnce } from '../server/index';
import { deleteHomeCard, getHomeCards, getPreferences, saveHomeCard, saveMessage, updatePreferences } from '../server/db';
import { createTaskRun, finalizeTaskRun, getTaskRun } from '../server/taskRuns';
import {
  SseBroker,
  SSE_HEARTBEAT_MS,
  sseBroker,
} from '../server/sse';

// Round 2 (B16): malformed-body fuzz across the routes owned in
// server/index.ts + server/sse.ts. Everything runs in-process on an
// ephemeral port against the :memory: DB (MARK_DB_PATH=:memory:) — the
// live :3100/:3101 servers and data/mark.db are never touched.

let server: Server;
let url: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function sendJson(
  reqPath: string,
  body: unknown,
  method = 'POST',
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${url}${reqPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Consistent error shape: ok:false + string error + string code, no stack/echo. */
async function expectErrorShape(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  expect(text).not.toMatch(/\n\s+at\s+\w/);
  const body = JSON.parse(text) as Record<string, unknown>;
  expect(body.ok, text).toBe(false);
  expect(typeof body.error, text).toBe('string');
  expect((body.error as string).length).toBeGreaterThan(0);
  expect(typeof body.code, text).toBe('string');
  expect(body).not.toHaveProperty('stack');
  return body;
}

describe('malformed bodies are 400 with the consistent shape (never 500)', () => {
  const cases: Array<[string, string, unknown]> = [
    // preferences: wrong-typed values stored here used to crash .trim() readers later
    ['PATCH', '/api/preferences', { apiKeys: { groq: 123 } }],
    ['PATCH', '/api/preferences', { apiKeys: { openai: { nested: true } } }],
    ['PATCH', '/api/preferences', { customProvider: { baseUrl: 42 } }],
    ['PATCH', '/api/preferences', { customProvider: { name: ['x'] } }],
    ['PATCH', '/api/preferences', { lat: 'north' }],
    ['PATCH', '/api/preferences', { lon: { degrees: 2 } }],
    ['PATCH', '/api/preferences', { theme: 123 }],
    ['PATCH', '/api/preferences', { activeProvider: { evil: true } }],
    ['PATCH', '/api/preferences', { markFlags: { beta: 'yes' } }],
    ['PATCH', '/api/preferences', { hostControlAllowed: 'yes' }],
    ['PATCH', '/api/preferences', { skySimHour: 'noon' }],
    ['PATCH', '/api/preferences', { dailyMemoryAutoExtract: 1 }],
    // billing
    ['PATCH', '/api/billing', { usedCredits: 'lots' }],
    ['PATCH', '/api/billing', { totalCredits: -5 }],
    ['PATCH', '/api/billing', { plan: 123 }],
    ['PATCH', '/api/billing', { plan: 'enterprise' }],
    ['PATCH', '/api/billing', { autoTopup: 'yes' }],
    ['PATCH', '/api/billing', { multiplier: '3x' }],
    ['PATCH', '/api/billing', { priceMonthly: '20' }],
    // custom provider test message
    ['POST', '/api/custom-provider/test', { message: 123 }],
    ['POST', '/api/custom-provider/test', { message: { text: 'hi' } }],
    // browser surface (guards must fire before any browser is touched)
    ['POST', '/api/browser/goto', { url: 123 }],
    ['POST', '/api/browser/goto', { url: 'https://example.com', source: 42 }],
    ['POST', '/api/browser/attach', { cdpUrl: 12345 }],
    ['POST', '/api/browser/launch', { cdpPort: '9222' }],
    ['POST', '/api/browser/launch', { headed: 'yes' }],
    ['POST', '/api/browser/input', { kind: 'text', text: 123 }],
    ['POST', '/api/browser/input', { kind: 'click', x: '10', y: 20 }],
    ['POST', '/api/browser/action', { action: 123 }],
    ['POST', '/api/browser/action', { action: { type: 'click' } }],
    // microvm path options
    ['POST', '/api/microvm/start', { workspacePath: 123 }],
    ['POST', '/api/microvm/start', { browserProfilePath: { nested: true } }],
    // terminal dims must be numbers, not coercible strings
    ['POST', '/api/terminal/sessions', { cols: '80', rows: 24 }],
    ['POST', '/api/terminal/sessions/nope/resize', { cols: '80' }],
    ['POST', '/api/terminal/sessions/nope/resize', { cols: [80] }],
    // handoff actions/targets must be plain objects
    ['POST', '/api/handoff/batch', { actions: [null] }],
    ['POST', '/api/handoff/batch', { actions: [{ type: 'screenshot' }, 'click'] }],
    ['POST', '/api/handoff/batch', { actions: [{ composite: { steps: 'nope' } }] }],
    ['POST', '/api/handoff/batch', { goal: 123, actions: [{ type: 'screenshot' }] }],
    ['POST', '/api/handoff/batch', { target: 7, actions: [{ type: 'screenshot' }] }],
    ['POST', '/api/handoff/parallel', { targets: [null] }],
    ['POST', '/api/handoff/parallel', { targets: 'nope' }],
    ['POST', '/api/handoff/parallel', { targets: [{ name: 123, actions: [] }] }],
    ['POST', '/api/handoff/parallel', { targets: [{ actions: [42] }] }],
    // message attachments / workflow args
    ['POST', '/api/conversations/r2-probe/messages', { content: 'hi', attachments: [{ id: 'a', name: 'n.png', url: '/u.png', mimeType: 123, size: 10, kind: 'image' }] }],
    ['POST', '/api/conversations/r2-probe/messages', { content: 'hi', attachments: [{ id: 'a', name: 'n.png', url: '/u.png', mimeType: 'image/png', size: 'big', kind: 'image' }] }],
    ['POST', '/api/conversations/r2-probe/messages', { content: 'hi', args: { count: 3 } }],
    ['POST', '/api/conversations/r2-probe/messages', { content: 'hi', workflowArgs: { count: 3 } }],
    // home panels
    ['POST', '/api/home/panels/create', { prompt: 'x', quickButtons: [{}] }],
    ['POST', '/api/home/panels/create', { prompt: 'x', items: [123] }],
    ['PATCH', '/api/home/panels/nope', { quickButtons: ['a'] }],
    ['POST', '/api/home/panels/update', { panelId: 'nope', addItems: [123] }],
    // action-items toggle itemId
    ['POST', '/api/conversations/conv-x/action-items/msg-y/toggle', { itemId: 123 }],
  ];

  it.each(cases)('%s %s rejects the malformed body with 400', async (method, reqPath, body) => {
    const res = await sendJson(reqPath, body, method);
    expect(res.status, `${method} ${reqPath} ${JSON.stringify(body)}`).toBe(400);
    await expectErrorShape(res);
  });

  it.each(['42', 'null', 'true', '"text"', '[1,2]'])(
    'rejects primitive/array JSON root %s on PATCH routes',
    async (root) => {
      for (const reqPath of ['/api/preferences', '/api/billing']) {
        const res = await sendJson(reqPath, root, 'PATCH');
        expect(res.status, `${reqPath} ${root}`).toBe(400);
        const body = await expectErrorShape(res);
        expect(body.code).toBe('invalid_body');
      }
    },
  );

  it('rejects malformed JSON without echoing the payload or a stack', async () => {
    const res = await sendJson('/api/vault/secrets', '{oops-secret-marker');
    expect(res.status).toBe(400);
    const body = await expectErrorShape(res);
    expect(body.code).toBe('invalid_json');
    const text = JSON.stringify(body);
    expect(text).not.toContain('oops-secret-marker');
    expect(text).not.toContain('SyntaxError');
  });

  it('rejects a missing body on /api/approvals with 400 (not 500)', async () => {
    const res = await fetch(`${url}/api/approvals`, { method: 'POST' });
    expect(res.status).toBe(400);
    await expectErrorShape(res);
  });

  it('still accepts well-typed preference and billing patches', async () => {
    const prevPrefs = getPreferences();
    const prevBilling = await (await fetch(`${url}/api/billing`)).json();
    try {
      const prefs = await sendJson('/api/preferences', { name: 'R2 Probe', skySimHour: null, apiKeys: { groq: '' } }, 'PATCH');
      expect(prefs.status).toBe(200);
      expect((await prefs.json()).name).toBe('R2 Probe');

      const billing = await sendJson('/api/billing', { autoTopup: true }, 'PATCH');
      expect(billing.status).toBe(200);
      expect((await billing.json()).autoTopup).toBe(true);
    } finally {
      await sendJson('/api/preferences', { name: prevPrefs.name, skySimHour: prevPrefs.skySimHour, apiKeys: { groq: prevPrefs.apiKeys?.groq || '' } }, 'PATCH');
      await sendJson('/api/billing', { autoTopup: prevBilling.autoTopup }, 'PATCH');
    }
  });
});

describe('legacy corrupt preferences cannot crash readers (defense in depth)', () => {
  it('custom-provider status, live config and provider test stay clean', async () => {
    const prev = getPreferences();
    try {
      updatePreferences({
        apiKeys: { groq: 123 as never, gemini: { nested: true } as never },
        customProvider: { baseUrl: 42 as never, name: 7 as never },
      } as never);

      const statusRes = await fetch(`${url}/api/custom-provider/status`);
      expect(statusRes.status).toBe(200);
      const status = await statusRes.json();
      expect(status.ok).toBe(false);
      expect(status.keyConfigured).toBe(false);
      expect(status.baseUrl).toBe('');

      const liveRes = await fetch(`${url}/api/live/config`);
      expect(liveRes.status).toBe(200);
      const live = await liveRes.json();
      expect(typeof live.hasGroqKey).toBe('boolean');
      expect(typeof live.hasGeminiKey).toBe('boolean');
      expect(typeof live.liveModel).toBe('string');

      const testRes = await sendJson('/api/custom-provider/test', {});
      expect(testRes.status).toBe(502);
      const testBody = await testRes.json();
      expect(testBody.ok).toBe(false);
      expect(testBody.error).toBe('Custom provider test failed. Check the provider configuration and try again.');
      expect(JSON.stringify(testBody)).not.toContain('is not a function');
    } finally {
      updatePreferences({
        apiKeys: { groq: prev.apiKeys?.groq || '', gemini: prev.apiKeys?.gemini || '' },
        customProvider: { ...(prev.customProvider || {}) },
      });
    }
  });

  it('provider test still surfaces typed CustomProviderError detail', async () => {
    const prev = getPreferences();
    try {
      updatePreferences({
        apiKeys: { custom: '' },
        customProvider: { name: '', slug: '', baseUrl: '', keyEnv: '', model: '' },
      });
      const res = await sendJson('/api/custom-provider/test', { message: 'hello there' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(600);
      const text = await res.text();
      const body = JSON.parse(text) as Record<string, unknown>;
      expect(body.ok).toBe(false);
      expect(typeof body.kind).toBe('string');
      expect(typeof body.retryable).toBe('boolean');
      expect(body).toHaveProperty('providerCode');
      expect(body).toHaveProperty('status');
      expect(text).not.toMatch(/\n\s+at\s+\w/);
      expect(text).not.toContain('trim is not a function');
    } finally {
      updatePreferences({
        apiKeys: { custom: prev.apiKeys?.custom || '' },
        customProvider: { ...(prev.customProvider || {}) },
      });
    }
  });
});

describe('widget-action, choices, task-resume and specialty-run guards', () => {
  it('rejects array/non-string widget state on an existing card', async () => {
    const allCards = getHomeCards();
    const baseCard = allCards.find((c) => c.presentation?.widgetState) || allCards[0];
    expect(baseCard).toBeTruthy();
    // Seeded cards are virtual defaults; persist a real row for the update path.
    saveHomeCard({
      ...baseCard,
      id: 'hc-r2-widget-probe',
      presentation: { ...(baseCard.presentation || {}), widgetState: { r2: 1 } },
    } as never);
    const card = { ...baseCard, id: 'hc-r2-widget-probe' };
    const badBodies: unknown[] = [
      { widgetState: [1, 2] },
      { payload: { state: [1] } },
      { payload: [1, 2] },
      { action: 42, widgetState: { totalMl: 1 } },
    ];
    for (const body of badBodies) {
      const res = await sendJson(`/api/home/cards/${card.id}/widget-action`, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      await expectErrorShape(res);
    }
    try {
      const ok = await sendJson(`/api/home/cards/${card.id}/widget-action`, { widgetState: { r2: 2 } });
      expect(ok.status).toBe(200);
      expect((await ok.json()).card.presentation.widgetState.r2).toBe(2);
    } finally {
      deleteHomeCard(card.id);
    }
  });

  it('rejects array-shaped choices answers (record required)', async () => {
    saveMessage({
      id: 'r2-choices-msg',
      conversationId: 'conv-r2',
      role: 'assistant',
      content: 'Pick one',
      createdAt: new Date().toISOString(),
      presentation: { kind: 'choices', choices: { state: 'open', questions: [] } },
    } as never);
    const res = await sendJson('/api/conversations/conv-r2/choices/r2-choices-msg', {
      answers: [['a']],
      summaryText: 'Chosen A',
    });
    expect(res.status).toBe(400);
    await expectErrorShape(res);
  });

  it('rejects non-string task-resume content before creating a run', async () => {
    saveMessage({
      id: 'r2-resume-user',
      conversationId: 'conv-r2-tasks',
      role: 'user',
      content: 'Original task goal for the resume probe',
      createdAt: new Date().toISOString(),
    });
    const run = createTaskRun({ conversationId: 'conv-r2-tasks', userMessageId: 'r2-resume-user' });
    finalizeTaskRun(run.id, { status: 'cancelled', error: 'probe cancel' });
    expect(getTaskRun(run.id)?.status).toBe('cancelled');

    const res = await sendJson(`/api/conversations/conv-r2-tasks/task-runs/${run.id}/resume`, { content: 123 });
    expect(res.status).toBe(400);
    const body = await expectErrorShape(res);
    expect(String(body.error)).toContain('string');
  });

  it('rejects malformed specialty-run actions', async () => {
    const created = await sendJson('/api/specialties', { name: 'R2 specialty probe' });
    expect(created.status).toBe(201);
    const { specialty } = await created.json();
    try {
      const res = await sendJson(`/api/specialties/${specialty.id}/run`, { actions: [null] });
      expect(res.status).toBe(400);
      await expectErrorShape(res);
    } finally {
      await fetch(`${url}/api/specialties/${specialty.id}`, { method: 'DELETE' });
    }
  });

  it('rejects non-object project comments and mistyped memory patch fields', async () => {
    const projectRes = await sendJson('/api/projects', { title: 'R2 comments probe' }, 'POST');
    expect(projectRes.status).toBe(201);
    const { project } = await projectRes.json();
    const badComments = await sendJson(`/api/projects/${project.id}`, { comments: [123] }, 'PATCH');
    expect(badComments.status).toBe(400);
    await expectErrorShape(badComments);

    const memRes = await sendJson('/api/memory', { content: 'R2 patch fields probe' });
    expect(memRes.status).toBe(201);
    const { memory } = await memRes.json();
    try {
      for (const patch of [{ tags: 'nope' }, { confidence: 2 }, { pinned: 'yes' }, { accessCount: 'x' }]) {
        const res = await sendJson(`/api/memory/${memory.id}`, patch, 'PATCH');
        expect(res.status, JSON.stringify(patch)).toBe(400);
        await expectErrorShape(res);
      }
    } finally {
      await fetch(`${url}/api/memory/${memory.id}`, { method: 'DELETE' });
    }
  });

  it('cursor inputs are validated before any cursor routing', async () => {
    const prevEngine = getPreferences().browserEngine;
    try {
      updatePreferences({ browserEngine: 'chromium-cdp' });
      const click = await sendJson('/api/browser/action', { engine: 'chromium-cdp', action: 'cursor_click', x: '10', y: 20 });
      expect(click.status).toBe(400);
      await expectErrorShape(click);
      const type = await sendJson('/api/browser/action', { engine: 'chromium-cdp', action: 'cursor_type', text: 42 });
      expect(type.status).toBe(400);
      await expectErrorShape(type);
    } finally {
      updatePreferences({ browserEngine: prevEngine as never });
    }
  });
});

describe('terminal host gate', () => {
  it('refuses session creation without Host Control for every sandbox (403, not 500)', async () => {
    const prev = getPreferences().hostControlAllowed;
    try {
      updatePreferences({ hostControlAllowed: false, fullAccess: false });
      for (const body of [{}, { sandbox: 'microvm' }, { sandbox: 'bwrap', title: 'x' }]) {
        const res = await sendJson('/api/terminal/sessions', body);
        expect(res.status, JSON.stringify(body)).toBe(403);
        await expectErrorShape(res);
      }
    } finally {
      updatePreferences({ hostControlAllowed: prev ?? false });
    }
  });
});

describe('fs handlers map filesystem errors cleanly', () => {
  it('returns 409 when the mkdir target exists as a file (no EEXIST/path leak)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-r2-fs-'));
    try {
      fs.writeFileSync(path.join(dir, 'blocker.txt'), 'x');
      const res = await sendJson('/api/fs/mkdir', { parentPath: dir, name: 'blocker.txt' });
      expect(res.status).toBe(409);
      const body = await expectErrorShape(res);
      expect(body.code).toBe('conflict');
      expect(JSON.stringify(body)).not.toContain('EEXIST');
      expect(JSON.stringify(body)).not.toContain(dir);

      const ok = await sendJson('/api/fs/mkdir', { parentPath: dir, name: 'fresh-folder' });
      expect(ok.status).toBe(201);
      expect((await ok.json()).dir.name).toBe('fresh-folder');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 404 for a nonexistent directory and 400 for repeated lat params', async () => {
    const missing = path.join(os.tmpdir(), 'mark-r2-does-not-exist-xyz');
    const res = await fetch(`${url}/api/fs/list?path=${encodeURIComponent(missing)}`);
    expect(res.status).toBe(404);
    await expectErrorShape(res);

    const home = await fetch(`${url}/api/home/cards?lat=1&lat=2`);
    expect(home.status).toBe(400);
    await expectErrorShape(home);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'returns 403 for an unreadable directory',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-r2-fs-'));
      const locked = path.join(dir, 'locked');
      fs.mkdirSync(locked);
      fs.chmodSync(locked, 0o000);
      try {
        const res = await fetch(`${url}/api/fs/list?path=${encodeURIComponent(locked)}`);
        expect(res.status).toBe(403);
        await expectErrorShape(res);
      } finally {
        fs.chmodSync(locked, 0o755);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('payload and upload limits', () => {
  it('rejects oversized JSON on PATCH with 413 + shape', async () => {
    const big = JSON.stringify({ pad: 'x'.repeat(6 * 1024 * 1024) });
    const res = await sendJson('/api/preferences', big, 'PATCH');
    expect(res.status).toBe(413);
    const body = await expectErrorShape(res);
    expect(body.code).toBe('payload_too_large');
  }, 20000);

  it('rejects oversized audio with 413', async () => {
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array(25 * 1024 * 1024 + 1)], { type: 'audio/webm' }), 'big.webm');
    const res = await fetch(`${url}/api/transcribe`, { method: 'POST', body: form });
    expect(res.status).toBe(413);
    const body = await expectErrorShape(res);
    expect(body.code).toBe('payload_too_large');
  }, 30000);

  it('rejects extra upload files and oversized form fields', async () => {
    const twoFiles = new FormData();
    twoFiles.append('file', new Blob(['a'], { type: 'text/plain' }), 'a.txt');
    twoFiles.append('file', new Blob(['b'], { type: 'text/plain' }), 'b.txt');
    const extra = await fetch(`${url}/api/files/upload`, { method: 'POST', body: twoFiles });
    expect(extra.status).toBe(400);
    expect((await expectErrorShape(extra)).code).toBe('invalid_upload');

    const bigField = new FormData();
    bigField.append('note', 'x'.repeat(200_000));
    bigField.append('file', new Blob(['a'], { type: 'text/plain' }), 'a.txt');
    const fieldRes = await fetch(`${url}/api/files/upload`, { method: 'POST', body: bigField });
    expect(fieldRes.status).toBe(400);
    await expectErrorShape(fieldRes);
  });

  it('truncates over-long upload filenames instead of failing with 500', async () => {
    const form = new FormData();
    form.append('file', new Blob(['PNG'], { type: 'image/png' }), `${'a'.repeat(300)}.png`);
    const res = await fetch(`${url}/api/files/upload`, { method: 'POST', body: form });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).not.toContain('a'.repeat(200));
    const saved = path.join(process.cwd(), 'uploads', path.basename(String(body.url)));
    fs.rmSync(saved, { force: true });
  });
});

describe('huge strings stay valid where the route allows them', () => {
  it('stores a 100k memory and deletes it cleanly', async () => {
    const content = `r2-big-${'x'.repeat(100_000)}`;
    const res = await sendJson('/api/memory', { content });
    expect(res.status).toBe(201);
    const { memory } = await res.json();
    expect(memory.content).toBe(content);
    const removed = await fetch(`${url}/api/memory/${memory.id}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
  });

  it('validate-tsx answers (does not 500) on a 200k junk body', async () => {
    const res = await sendJson('/api/home/validate-tsx', { body: '}'.repeat(200_000) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe('string');
  }, 20000);
});

describe('sensitive-write gate is unchanged', () => {
  it('cross-site workflow creation is still refused 403', async () => {
    const res = await sendJson('/api/workflows', { name: 'R2 evil', steps: [{ type: 'navigate', url: 'https://example.com' }] }, 'POST', {
      'sec-fetch-site': 'cross-site',
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
    const body = await expectErrorShape(res);
    expect(body.code).toBe('sensitive_write_forbidden');
  });
});

describe('vibe-profile route', () => {
  it('returns the safe snapshot shape and leaks no raw sample text', async () => {
    const secret = 'r2vibesecret-planted-sentence-98765';
    for (let i = 0; i < 4; i++) {
      saveMessage({
        id: `r2-vibe-${i}`,
        conversationId: 'conv-main',
        role: 'user',
        content: `${secret} — please answer in a direct and reasonably detailed way number ${i}`,
        createdAt: new Date().toISOString(),
      });
    }
    const res = await fetch(`${url}/api/vibe-profile`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(secret);
    const body = JSON.parse(text) as Record<string, unknown>;
    const profile = (body.profile || body) as Record<string, unknown>;
    expect(Object.keys(profile).sort()).toEqual(['confidence', 'enabled', 'sampleCount', 'snippetChars', 'traits']);
    expect(typeof profile.enabled).toBe('boolean');
    expect(typeof profile.sampleCount).toBe('number');
    expect(typeof profile.confidence).toBe('number');
    expect(Array.isArray(profile.traits)).toBe(true);
    expect(typeof profile.snippetChars).toBe('number');
  });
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

describe('SSE broker round 2 (unit, fake responses)', () => {
  it('heartbeats every 15s and cleans up on error (no writes after)', () => {
    vi.useFakeTimers();
    try {
      const broker = new SseBroker();
      const res = new FakeRes();
      broker.subscribe('chan', res as never, { event: 'snapshot', data: {} });
      expect(res.text()).toContain('retry: 3000\n\n');

      vi.advanceTimersByTime(SSE_HEARTBEAT_MS);
      expect(res.text()).toContain('event: beat');
      const beatsAfterFirst = res.text().split('event: beat').length - 1;
      expect(beatsAfterFirst).toBe(1);

      vi.advanceTimersByTime(SSE_HEARTBEAT_MS);
      expect(res.text().split('event: beat').length - 1).toBe(2);

      res.emit('error', new Error('client gone'));
      expect(broker.clientCount('chan')).toBe(0);
      const settled = res.text();
      vi.advanceTimersByTime(SSE_HEARTBEAT_MS * 3);
      broker.emit('chan', 'evt', { late: true });
      expect(res.text()).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a slow client when queued UTF-8 bytes exceed 1MiB (not just chars)', () => {
    const broker = new SseBroker();
    const res = new FakeRes();
    res.writeResult = false; // backpressured from the first write
    broker.subscribe('chan', res as never, { event: 'snapshot', data: {} });
    // ~600k chars but ~1.2MB of UTF-8: char-counting would wrongly admit it.
    broker.emit('chan', 'evt', { s: 'é'.repeat(600_000) });
    expect(broker.clientCount('chan')).toBe(0);
    expect(res.destroyed).toBe(true);
  });

  it('evicts replay frames by bytes (2MiB/channel), so an old gap resyncs from snapshot', () => {
    const broker = new SseBroker();
    const a = new FakeRes();
    broker.subscribe('chan', a as never, { event: 'snapshot', data: {} });
    broker.emit('chan', 'evt', { m: 'm1', s: 'é'.repeat(300_000) });
    a.emit('close');
    broker.emit('chan', 'evt', { m: 'm2', s: 'é'.repeat(300_000) });
    broker.emit('chan', 'evt', { m: 'm3', s: 'é'.repeat(300_000) });
    broker.emit('chan', 'evt', { m: 'm4', s: 'é'.repeat(300_000) });

    const b = new FakeRes();
    broker.subscribe('chan', b as never, { event: 'snapshot', data: { v: 2 } }, '0');
    expect(b.text()).not.toContain('"m1"');
    expect(b.text()).toContain('event: snapshot');
    b.emit('close');
  });
});

async function collectUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  timeoutMs = 6000,
): Promise<string> {
  let out = '';
  const decoder = new TextDecoder();
  const start = Date.now();
  while (!predicate(out)) {
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) throw new Error(`SSE read timed out; got: ${out.slice(0, 200)}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE read timed out; got: ${out.slice(0, 200)}`)), remaining);
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (result.done) break;
    out += decoder.decode(result.value, { stream: true });
  }
  return out;
}

describe('SSE over HTTP (ephemeral server)', () => {
  it.each(['abc', '-5', '999999999', '1.5'])(
    'tolerates garbage Last-Event-ID %s and still streams a snapshot',
    async (lastEventId) => {
      const channel = 'conv:r2-garbage';
      const controller = new AbortController();
      const res = await fetch(`${url}/api/sync/conversation?conversationId=r2-garbage`, {
        signal: controller.signal,
        headers: { 'Last-Event-ID': lastEventId },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      const reader = res.body!.getReader();
      try {
        const streamed = await collectUntil(reader, (s) => s.includes('event: snapshot'));
        expect(streamed).toContain('retry: 3000');
        expect(streamed).toContain('event: snapshot');
        await vi.waitFor(() => expect(sseBroker.clientCount(channel)).toBe(1));
      } finally {
        await reader.cancel().catch(() => undefined);
        controller.abort();
      }
      await vi.waitFor(() => expect(sseBroker.clientCount(channel)).toBe(0));
    },
  );

  it('replays the missed gap over HTTP before the fresh snapshot', async () => {
    const channel = 'conv:r2-replay';
    const controller1 = new AbortController();
    const res1 = await fetch(`${url}/api/sync/conversation?conversationId=r2-replay`, { signal: controller1.signal });
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    let lastSeenId = '';
    try {
      await collectUntil(reader1, (s) => s.includes('event: snapshot'));
      sseBroker.emit(channel, 'message_added', { marker: 'r2-e1' });
      const withE1 = await collectUntil(reader1, (s) => s.includes('"r2-e1"'));
      const match = withE1.match(/id: (\d+)\nevent: message_added\ndata: \{"marker":"r2-e1"\}/);
      expect(match).toBeTruthy();
      lastSeenId = match![1];
    } finally {
      await reader1.cancel().catch(() => undefined);
      controller1.abort();
    }
    await vi.waitFor(() => expect(sseBroker.clientCount(channel)).toBe(0));

    // Emitted while disconnected: must replay on reconnect, before snapshot.
    sseBroker.emit(channel, 'message_added', { marker: 'r2-e2' });

    const controller2 = new AbortController();
    const res2 = await fetch(`${url}/api/sync/conversation?conversationId=r2-replay`, {
      signal: controller2.signal,
      headers: { 'Last-Event-ID': lastSeenId },
    });
    expect(res2.status).toBe(200);
    const reader2 = res2.body!.getReader();
    try {
      const streamed = await collectUntil(reader2, (s) => s.includes('event: snapshot'));
      expect(streamed).toContain('"r2-e2"');
      expect(streamed).not.toContain('"r2-e1"');
      expect(streamed.indexOf('"r2-e2"')).toBeLessThan(streamed.indexOf('event: snapshot'));
    } finally {
      await reader2.cancel().catch(() => undefined);
      controller2.abort();
    }
    await vi.waitFor(() => expect(sseBroker.clientCount(channel)).toBe(0));
  }, 15000);
});

describe('scheduler tick concurrency (round 2)', () => {
  it('skips a tick re-entered synchronously from a step prefix, and contains sync throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      let scheduledCalls = 0;
      let innerResult: string | undefined;
      const result = await runSchedulerTickOnce({
        scheduled: async () => {
          scheduledCalls++;
          innerResult = await runSchedulerTickOnce({
            scheduled: async () => { scheduledCalls++; },
          });
        },
        paced: async () => undefined,
        autonomy: async () => undefined,
      });
      expect(result).toBe('ran');
      expect(innerResult).toBe('skipped');
      expect(scheduledCalls).toBe(1);

      // A synchronously throwing step is contained and the guard clears.
      await expect(runSchedulerTickOnce({
        scheduled: async () => undefined,
        paced: (() => { throw new Error('sync boom'); }) as never,
        autonomy: async () => undefined,
      })).resolves.toBe('ran');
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
