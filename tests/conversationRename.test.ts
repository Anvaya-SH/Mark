import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import { afterEach, afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/index';
import { createConversation, getSessionPrecis, listConversations, renameConversation, saveMessage, updatePreferences } from '../server/db';
import { sseBroker } from '../server/sse';
import * as core from '../server/markCoreClient';
import { getBackendPythonBin } from '../server/backendPath';
import { runAgentTurn, MARK_TOOL_NAMES } from '../server/agent';

const execFileAsync = promisify(execFile);
const python = getBackendPythonBin();

describe('conversation rename', () => {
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
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it('renames only the targeted conversation, refreshes the précis and notifies clients', async () => {
    createConversation({ id: 'conv-rename-target', title: 'Before' });
    createConversation({ id: 'conv-rename-other', title: 'Keep' });
    const notify = vi.spyOn(sseBroker, 'broadcastUserEvent');
    const response = await fetch(`${url}/api/conversations/conv-rename-target`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '  After  ' }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).conversation.title).toBe('After');
    expect(listConversations(true).find((c) => c.id === 'conv-rename-other')?.title).toBe('Keep');
    expect(getSessionPrecis('conv-rename-target')?.title).toBe('After');
    expect(notify).toHaveBeenCalledWith('conversations_updated', expect.objectContaining({ conversation: expect.objectContaining({ title: 'After' }) }));
    notify.mockRestore();
  });

  it('rejects empty titles and missing conversations without creating a chat', async () => {
    const request = (id: string, title: unknown) => fetch(`${url}/api/conversations/${id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
    });
    expect((await request('conv-rename-target', '  ')).status).toBe(400);
    expect((await request('conv-rename-target', 12)).status).toBe(400);
    expect((await request('conv-not-present', 'Title')).status).toBe(404);
    expect(listConversations(true).find((c) => c.id === 'conv-not-present')).toBeUndefined();
  });

  it.skipIf(!existsSync(python))('exposes the registered tool and routes its result to the targeted chat', async () => {
    // Self-sufficient under -t filtering: the creating test may be skipped.
    if (!listConversations(true).find((c) => c.id === 'conv-rename-target')) {
      createConversation({ id: 'conv-rename-target', title: 'Before' });
    }
    if (!listConversations(true).find((c) => c.id === 'conv-rename-other')) {
      createConversation({ id: 'conv-rename-other', title: 'Keep' });
    }
    expect(MARK_TOOL_NAMES).toContain('mark_rename_conversation');
    const code = [
      "import sys, json",
      "sys.path.insert(0, 'backend')",
      "import tools.mark_tools",
      "from tools.registry import registry",
      "print(registry.dispatch('mark_rename_conversation', {'conversation_id':'conv-rename-target','title':'From agent'}))",
    ].join('; ');
    const { stdout } = await execFileAsync(python, ['-c', code], {
      env: { ...process.env, MARK_API_URL: url },
    });
    expect(JSON.parse(stdout).conversation.title).toBe('From agent');
    expect(listConversations(true).find((c) => c.id === 'conv-rename-other')?.title).toBe('Keep');
    // Python registry import + HTTP dispatch measured >5s cold; siblings use 45-60s.
  }, 60000);
});

describe('first-message titles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([false, true])('names the chat once and respects intervening renames (manual: %s)', async manual => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    // Background title analysis is idle-gated in production; this test
    // drives it deterministically, so collapse the idle window to zero.
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'test-model', dailyMemoryAutoExtract: false });
    const { id } = createConversation();
    const notify = vi.spyOn(sseBroker, 'broadcastUserEvent');
    const response = { text: 'Which date?', modelUsed: 'test', engine: 'test', toolEvents: [] };
    vi.spyOn(core, 'runMarkCoreTurnStream').mockResolvedValue(response);
    let finish!: () => void;
    const titleCall = vi.spyOn(core, 'runMarkCoreTurn').mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ ...response, text: '{"title":"Birthday Countdown"}' });
    }));
    const turn = (suffix: string, content: string) => {
      const userMessageId = id + suffix;
      saveMessage({ id: userMessageId, conversationId: id, role: 'user', content, createdAt: new Date().toISOString() });
      return runAgentTurn({ conversationId: id, userMessageId, userText: content });
    };
    await turn('a', 'Hey can you help set up a countdown for my birthday?');
    expect(getSessionPrecis(id)?.title).toBe('New Chat');
    expect(titleCall).toHaveBeenCalledWith(expect.objectContaining({ allowTools: false, hostControlAllowed: false }));
    if (manual) renameConversation(id, 'My date');
    finish();
    await turn('b', 'April 15');
    expect(titleCall).toHaveBeenCalledOnce();
    // The gated title promise settles a few microtasks after finish();
    // wait for the rename (or its pending-title guard) to land.
    if (manual) {
      expect(getSessionPrecis(id)?.title).toBe('My date');
    } else {
      await vi.waitFor(() => expect(getSessionPrecis(id)?.title).toBe('Birthday Countdown'));
    }
    if (!manual) expect(notify).toHaveBeenCalledWith('conversations_updated',
      expect.objectContaining({ conversation: expect.objectContaining({ id, title: 'Birthday Countdown' }) }));
  });
});
