import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConversation,
  getMessages,
  getSessionPrecis,
  saveMessage,
  updatePreferences,
} from '../server/db';
import { runAgentTurn } from '../server/agent';
import * as core from '../server/markCoreClient';

/**
 * Regression: intermediate stream drafts must persist (same ID/content,
 * SSE unchanged) WITHOUT rebuilding the conversation précis on every
 * ~50ms flush. The précis settles once on the final save, and once on
 * the failure path so partial history is still captured.
 */
describe('stream draft précis skip', () => {
  beforeEach(() => {
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'test-model', dailyMemoryAutoExtract: false });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('db level: skipPrecis persists drafts but leaves the précis untouched until a normal save', () => {
    const conv = 'conv-draft-skip';
    createConversation({ id: conv, title: 'Draft Skip' });
    saveMessage({ id: 'u1', conversationId: conv, role: 'user', content: 'Planning a hiking trip to Banff', createdAt: new Date().toISOString() });
    const afterUser = getSessionPrecis(conv);
    expect(afterUser?.messageCount).toBe(1);

    const draftId = 'a-draft';
    saveMessage(
      { id: draftId, conversationId: conv, role: 'assistant', content: 'Draft partial reply about Banff trails', createdAt: new Date().toISOString() },
      { skipPrecis: true },
    );
    // Draft row persisted with its content...
    expect(getMessages(conv).find((m) => m.id === draftId)?.content).toContain('partial reply');
    // ...but the précis still describes only the user-only history.
    const afterDraft = getSessionPrecis(conv);
    expect(afterDraft?.messageCount).toBe(1);
    expect(afterDraft?.summary).not.toContain('partial reply');

    // Repeated flushes (same ID, growing content) behave the same.
    saveMessage(
      { id: draftId, conversationId: conv, role: 'assistant', content: 'Draft fuller reply about Banff trails and lakes', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      { skipPrecis: true },
    );
    expect(getMessages(conv).find((m) => m.id === draftId)?.content).toContain('fuller reply');
    expect(getSessionPrecis(conv)?.messageCount).toBe(1);

    // The normal final save (no opts) settles the précis with final content.
    saveMessage({ id: draftId, conversationId: conv, role: 'assistant', content: 'Final answer about Banff', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    const settled = getSessionPrecis(conv);
    expect(settled?.messageCount).toBe(2);
    expect(settled?.summary).toContain('Banff');
  });

  it('agent level: streamed flushes skip the précis rebuild; the final save settles it once', async () => {
    const conv = 'conv-stream-final';
    createConversation({ id: conv, title: 'Stream Final' });
    const userMessageId = 'su1';
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: 'Tell me about the stream test', createdAt: new Date().toISOString() });
    expect(getSessionPrecis(conv)?.messageCount).toBe(1);

    let precisDuringStream: { count?: number; summary?: string } | undefined;
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (_req, handlers) => {
      handlers?.onDelta?.('Streaming reply part one ');
      // Observed from inside the stream, after the first persisted flush:
      // the draft row exists but the précis has not been rebuilt yet.
      const row = getMessages(conv).find((m) => m.role === 'assistant');
      const precis = getSessionPrecis(conv);
      precisDuringStream = { count: precis?.messageCount, summary: precis?.summary };
      expect(row?.content).toContain('Streaming reply part one');
      expect(precis?.messageCount).toBe(1);
      handlers?.onDelta?.('part two');
      return { text: 'Streaming reply part one part two final', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });

    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Tell me about the stream test' });
    expect(reply.content).toContain('final');
    expect(precisDuringStream?.count).toBe(1);

    const msgs = getMessages(conv);
    const assistant = msgs.find((m) => m.id === reply.id);
    expect(assistant?.content).toBe(reply.content);
    // Final normal save settled the précis, reusing the streamed ID.
    expect(getSessionPrecis(conv)?.messageCount).toBe(2);
  });

  it('agent level: a failed turn still settles the précis once for the partial draft', async () => {
    const conv = 'conv-stream-fail';
    createConversation({ id: conv, title: 'Stream Fail' });
    const userMessageId = 'fu1';
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: 'Question that will fail mid stream', createdAt: new Date().toISOString() });
    expect(getSessionPrecis(conv)?.messageCount).toBe(1);

    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (_req, handlers) => {
      handlers?.onDelta?.('Partial answer before the failure');
      return { text: '', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });

    await expect(runAgentTurn({ conversationId: conv, userMessageId, userText: 'Question that will fail mid stream' }))
      .rejects.toThrow('did not return a response');

    // Partial draft history is preserved in the message store...
    const partial = getMessages(conv).find((m) => m.role === 'assistant');
    expect(partial?.content).toContain('Partial answer before the failure');
    // ...and the failure path refreshed the précis exactly once for it.
    expect(getSessionPrecis(conv)?.messageCount).toBe(2);
  });
});