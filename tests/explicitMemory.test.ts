import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { app } from '../server/index';
import { db, getMemories, saveMemory, updatePreferences } from '../server/db';
import { runAgentTurn } from '../server/agent';

describe('explicit Mark memory saves', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as { port: number }).port}`; resolve(); }); });
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  beforeEach(() => { db.prepare('DELETE FROM memories').run(); });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('accepts a durable fact and refuses empty and sensitive content over the API', async () => {
    const post = (content: string) => fetch(`${base}/api/memory`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) });
    const accepted = await post('User prefers jasmine tea');
    expect(accepted.status).toBe(201);
    expect((await accepted.json()).memory).toMatchObject({ content: 'User prefers jasmine tea', sourceType: 'manual' });
    expect((await post('User prefers jasmine tea')).status).toBe(200);
    expect((await post('  ')).status).toBe(400);
    expect((await post('My password is swordfish')).status).toBe(400);
    const memory = getMemories()[0];
    const patch = (body: object) => fetch(`${base}/api/memory/${memory.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    expect((await patch({ content: 'My password is swordfish' })).status).toBe(400);
    expect((await patch({ content: '  ' })).status).toBe(400);
    expect((await patch({ pinned: true })).status).toBe(200);
    expect(getMemories().map((m) => m.content)).toEqual(['User prefers jasmine tea']);
    expect(getMemories()[0].pinned).toBe(true);
  });

  it('protects an exact automatic memory on explicit save while retaining provenance', async () => {
    saveMemory({ id: 'automatic-fact', content: 'User enjoys pottery', scope: 'personal', status: 'accepted', source: 'Conversation', sourceType: 'conversation', sourceConversationId: 'old-chat', createdAt: new Date().toISOString() });
    const response = await fetch(`${base}/api/memory`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'User enjoys pottery' }) });
    expect(response.status).toBe(200);
    expect(getMemories()).toEqual([expect.objectContaining({ id: 'automatic-fact', sourceType: 'manual', source: 'Conversation', sourceConversationId: 'old-chat' })]);
  });

  it('allows explicitly remembering a previously rejected fact without changing the rejected entry', async () => {
    saveMemory({ id: 'rejected-fact', content: 'User enjoys pottery', scope: 'personal', status: 'rejected', source: 'Conversation', createdAt: new Date().toISOString() });
    const response = await fetch(`${base}/api/memory`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'User enjoys pottery' }) });
    expect(response.status).toBe(201);
    expect(getMemories().filter((m) => m.content === 'User enjoys pottery').map((m) => m.status).sort()).toEqual(['accepted', 'rejected']);
  });

  it('saves please remember while allowing the provider to handle an additional request', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    updatePreferences({ dailyMemoryAutoExtract: false, activeProvider: 'openai', activeModel: 'test', apiKeys: { openai: 'test' } });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'Saved. Here is the requested answer.' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const reply = await runAgentTurn({ conversationId: 'explicit-test', userMessageId: 'user-1', userText: 'Please remember I prefer jasmine tea and also answer my question' });
    expect(reply.content).toContain('requested answer');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(getMemories()).toEqual([]);
  });

  it('saves a simple explicit request without sending it to the memory tool again', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    updatePreferences({ dailyMemoryAutoExtract: false, activeProvider: 'openai', activeModel: 'test', apiKeys: { openai: 'test' } });
    const fetchMock = vi.fn().mockImplementation(async () => Response.json({ choices: [{ message: { content: 'Saved.' } }] }));
    vi.stubGlobal('fetch', fetchMock);
    saveMemory({ id: 'automatic-simple', content: 'I prefer jasmine tea', scope: 'personal', status: 'accepted', source: 'Conversation', sourceType: 'conversation', sourceConversationId: 'original-chat', createdAt: new Date().toISOString() });
    await runAgentTurn({ conversationId: 'explicit-simple', userMessageId: 'user-3', userText: 'Please remember I prefer jasmine tea' });
    expect(getMemories()).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'automatic-simple', content: 'I prefer jasmine tea', sourceType: 'manual', sourceConversationId: 'original-chat' })]));
    expect(String(fetchMock.mock.calls[0][1].body)).toContain('already saved to Mark memory');
    await runAgentTurn({ conversationId: 'explicit-simple', userMessageId: 'user-4', userText: 'Please remember I prefer jasmine tea' });
    expect(getMemories().filter((memory) => memory.content === 'I prefer jasmine tea')).toHaveLength(1);
  });

  it('creates a new manual memory for a simple remember request', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    updatePreferences({ dailyMemoryAutoExtract: false, activeProvider: 'openai', activeModel: 'test', apiKeys: { openai: 'test' } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'Saved.' } }] })));
    await runAgentTurn({ conversationId: 'explicit-new', userMessageId: 'user-5', userText: 'Remember I like pottery' });
    expect(getMemories()).toEqual([expect.objectContaining({ content: 'I like pottery', sourceType: 'manual', status: 'accepted', sourceConversationId: 'explicit-new', sourceMessageId: 'user-5' })]);
  });

  it.each(['remember my password is swordfish', 'please remember my password is swordfish', 'note that my password is swordfish'])('refuses a sensitive explicit request: %s', async (userText) => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(runAgentTurn({ conversationId: 'secret-test', userMessageId: 'user-2', userText }))
      .rejects.toThrow(/can.t save sensitive information/i);
    expect(getMemories()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
