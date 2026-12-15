import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, getMemories, saveMessage, updatePreferences } from '../server/db';
import { maybeAutoExtractForTurn } from '../server/memoryEngine';
import { runAgentTurn } from '../server/agent';
import { sseBroker } from '../server/sse';
import * as core from '../server/markCoreClient';

describe('automatic turn memory extraction', () => {
  beforeEach(() => {
    db.prepare('DELETE FROM memories').run();
    updatePreferences({ dailyMemoryAutoExtract: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('runs configured provider extraction after a real agent turn and broadcasts the memory', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'openai', activeModel: 'test-model', apiKeys: { openai: 'test-key' } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'That sounds creative.' } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: JSON.stringify({ memories: [
        { content: 'The user is a ceramic artist', category: 'fact', confidence: 0.9 },
      ] }) } }] }));
    vi.stubGlobal('fetch', fetchMock);
    const broadcast = vi.spyOn(sseBroker, 'broadcastUserEvent');
    await runAgentTurn({ conversationId: 'production-turn', userMessageId: 'user-1', userText: 'I am a ceramic artist.' });
    await vi.waitFor(() => expect(getMemories()).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: 'The user is a ceramic artist', sourceConversationId: 'production-turn' }),
    ])));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(broadcast).toHaveBeenCalledWith('memory_updated');
  });

  it('isolates Core extraction from real chat sessions and disables tools', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('MARK_DB_PATH', '/unused-after-db-initialization');
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'test-model' });
    vi.spyOn(core, 'runMarkCoreTurnStream').mockResolvedValue({ text: 'Hello!', modelUsed: 'test', engine: 'test', toolEvents: [] });
    const extract = vi.spyOn(core, 'runMarkCoreTurn').mockResolvedValue({
      text: '{"memories":[]}', modelUsed: 'test', engine: 'test', toolEvents: [],
    });
    await runAgentTurn({ conversationId: 'real-chat', userMessageId: 'user-2', userText: 'I am a ceramic artist.' });
    await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
    const request = extract.mock.calls[0][0];
    expect(request.conversationId).toMatch(/^memory-extraction/);
    expect(request.conversationId).not.toBe('real-chat');
    expect(request.allowTools).toBe(false);
    expect(request.hostControlAllowed).toBe(false);
  });

  it('saves durable model-extracted facts with provenance and notifies listeners', async () => {
    const notify = vi.fn();
    const model = vi.fn(async () => JSON.stringify({ memories: [
      { content: 'The user has a hearing impairment', category: 'fact', confidence: 0.92 },
    ] }));
    await maybeAutoExtractForTurn(db, 'chat-1', 'I am hard of hearing.', 'Thanks for letting me know.', model, notify);
    expect(model).toHaveBeenCalledOnce();
    expect(getMemories()).toEqual(expect.arrayContaining([expect.objectContaining({
      content: 'The user has a hearing impairment', status: 'accepted', sourceConversationId: 'chat-1', sourceType: 'conversation',
    })]));
    expect(notify).toHaveBeenCalledOnce();
  });

  it('does not let delayed older turns replace newer facts across chats', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    for (const [id, conversationId] of [['first', 'chat-a'], ['older', 'chat-a'], ['newer', 'chat-b']]) {
      saveMessage({ id, conversationId, role: 'user', content: 'A personal update.', createdAt: timestamp });
    }
    const location = (city: string) => JSON.stringify({ memories: [
      { content: `Based in ${city}`, category: 'fact', confidence: 0.9 },
    ] });
    await maybeAutoExtractForTurn(db, 'chat-a', 'A personal update.', '', async () => location('Berlin'), undefined, 'first');
    let finishOlder!: (value: string) => void;
    const older = maybeAutoExtractForTurn(db, 'chat-a', 'A personal update.', '',
      () => new Promise<string>((resolve) => { finishOlder = resolve; }), undefined, 'older');
    await maybeAutoExtractForTurn(db, 'chat-b', 'A personal update.', '', async () => location('Berlin'), undefined, 'newer');
    expect(getMemories()[0].sourceMessageId).toBe('newer');
    finishOlder(location('Paris'));
    await older;
    expect(getMemories()).toEqual([expect.objectContaining({ content: 'Based in Berlin', sourceMessageId: 'newer', sourceConversationId: 'chat-b' })]);
  });

  it('keeps heuristic extraction working when the model fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const notify = vi.fn();
    await maybeAutoExtractForTurn(db, 'chat-2', 'I prefer dark mode.', '', async () => { throw new Error('offline'); }, notify);
    expect(getMemories()).toEqual(expect.arrayContaining([expect.objectContaining({ content: 'Prefers dark mode' })]));
    expect(notify).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('does not send secret lines to the model or persist secret output', async () => {
    const model = vi.fn(async () => JSON.stringify({ memories: [
      { content: 'My password is untrusted', category: 'fact', confidence: 1 },
    ] }));
    await maybeAutoExtractForTurn(db, 'chat-3', 'I am a sailor.\nPassword: private-value', '', model);
    expect(model.mock.calls[0][0]).not.toContain('private-value');
    expect(getMemories()).toHaveLength(0);
  });

  it('honors opt-out before extraction and while the model is running', async () => {
    const model = vi.fn(async () => '{"memories":[]}');
    updatePreferences({ dailyMemoryAutoExtract: false });
    await maybeAutoExtractForTurn(db, 'chat-4', 'I prefer dark mode', '', model);
    expect(model).not.toHaveBeenCalled();
    expect(getMemories()).toHaveLength(0);

    updatePreferences({ dailyMemoryAutoExtract: true });
    await maybeAutoExtractForTurn(db, 'chat-4', 'I am a sailor.', '', async () => {
      updatePreferences({ dailyMemoryAutoExtract: false });
      return JSON.stringify({ memories: [{ content: 'The user is a sailor', category: 'fact', confidence: 0.9 }] });
    });
    expect(getMemories()).toHaveLength(0);
  });
});
