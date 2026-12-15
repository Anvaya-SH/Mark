import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/index';
import { createConversation, getMessageById, getMessages, listConversations, saveMessage } from '../server/db';
import { sseBroker } from '../server/sse';
import type { ChatMessage } from '../shared/types';

// Chat/message management endpoints: rename is covered in
// conversationRename.test.ts; here delete/archive/share for chats and
// edit/delete/share-adjacent actions for messages. Runs only against the
// runner's MARK_DB_PATH=:memory: database.

function msg(partial: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'conversationId' | 'role' | 'content'>): ChatMessage {
  return { createdAt: '2026-12-15T10:00:00.000Z', kindTag: 'standard', ...partial };
}

describe('chat and message management endpoints', () => {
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

  it('edits a user message in place, broadcasts message_updated, and rejects agent/empty edits', async () => {
    const convId = 'conv-msg-edit';
    createConversation({ id: convId, title: 'Edit target' });
    saveMessage(msg({ id: 'm-user-1', conversationId: convId, role: 'user', content: 'helo' }));
    saveMessage(msg({ id: 'm-agent-1', conversationId: convId, role: 'agent', content: 'hi there' }));
    const emit = vi.spyOn(sseBroker, 'emit');

    const ok = await fetch(`${url}/api/conversations/${convId}/messages/m-user-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '  hello fixed  ' }),
    });
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.message.content).toBe('hello fixed');
    expect(getMessageById('m-user-1')?.content).toBe('hello fixed');
    expect(emit).toHaveBeenCalledWith(`conv:${convId}`, 'message_updated', expect.objectContaining({ id: 'm-user-1', content: 'hello fixed' }));

    const agentEdit = await fetch(`${url}/api/conversations/${convId}/messages/m-agent-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'rewritten' }),
    });
    expect(agentEdit.status).toBe(404);
    expect(getMessageById('m-agent-1')?.content).toBe('hi there');

    const empty = await fetch(`${url}/api/conversations/${convId}/messages/m-user-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '   ' }),
    });
    expect(empty.status).toBe(400);

    const wrongConv = await fetch(`${url}/api/conversations/other-conv/messages/m-user-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'cross' }),
    });
    expect(wrongConv.status).toBe(404);
    emit.mockRestore();
  });

  it('deletes a message, broadcasts message_deleted, and 404s on repeat', async () => {
    const convId = 'conv-msg-edit';
    const emit = vi.spyOn(sseBroker, 'emit');
    const res = await fetch(`${url}/api/conversations/${convId}/messages/m-agent-1`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(getMessageById('m-agent-1')).toBeNull();
    expect(getMessages(convId).map((m) => m.id)).not.toContain('m-agent-1');
    expect(emit).toHaveBeenCalledWith(`conv:${convId}`, 'message_deleted', { id: 'm-agent-1', conversationId: convId });

    const again = await fetch(`${url}/api/conversations/${convId}/messages/m-agent-1`, { method: 'DELETE' });
    expect(again.status).toBe(404);
    emit.mockRestore();
  });

  it('archives a chat (annotated in the list), unarchives it, and shares via a room link', async () => {
    const convId = 'conv-msg-edit';
    const arch = await fetch(`${url}/api/conversations/${convId}/archive`, { method: 'POST', body: '{}' });
    expect(arch.status).toBe(200);
    expect(await arch.json()).toMatchObject({ conversationId: convId, archived: true });

    const list = await (await fetch(`${url}/api/conversations`)).json();
    expect(list.conversations.find((c: { id: string }) => c.id === convId)?.archived).toBe(true);
    const archived = await (await fetch(`${url}/api/conversations/archived`)).json();
    expect(archived.archived).toContain(convId);

    const share = await (await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId: convId }),
    })).json();
    expect(share.joinToken).toBeTruthy();
    const join = await (await fetch(`${url}/api/rooms/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: share.joinToken }),
    })).json();
    expect(join.conversationId).toBe(convId);

    const unarch = await fetch(`${url}/api/conversations/${convId}/unarchive`, { method: 'POST', body: '{}' });
    expect(unarch.status).toBe(200);
    const list2 = await (await fetch(`${url}/api/conversations`)).json();
    expect(list2.conversations.find((c: { id: string }) => c.id === convId)?.archived).toBe(false);
  });

  it('deletes a conversation with all its messages and forgets its archived state', async () => {
    const convId = 'conv-msg-delete';
    createConversation({ id: convId, title: 'To delete' });
    saveMessage(msg({ id: 'm-del-1', conversationId: convId, role: 'user', content: 'delete me' }));
    await fetch(`${url}/api/conversations/${convId}/archive`, { method: 'POST', body: '{}' });

    const res = await fetch(`${url}/api/conversations/${convId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, deleted: convId });
    expect(getMessages(convId)).toEqual([]);
    expect(listConversations(true).find((c) => c.id === convId)).toBeUndefined();
    const archived = await (await fetch(`${url}/api/conversations/archived`)).json();
    expect(archived.archived).not.toContain(convId);

    const again = await fetch(`${url}/api/conversations/${convId}`, { method: 'DELETE' });
    expect(again.status).toBe(404);
  });
});