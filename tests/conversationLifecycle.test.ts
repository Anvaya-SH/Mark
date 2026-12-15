import type { Server } from 'node:http';
import express from 'express';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  InMemoryLifecycleStore,
  createLifecycleService,
  eraseAllUserData,
  registerConversationLifecycle,
} from '../server/conversationLifecycle.ts';

describe('conversation archive', () => {
  it('archives and unarchives round-trip through the injected store', () => {
    const store = new InMemoryLifecycleStore();
    const service = createLifecycleService({ lifecycleStore: store });

    expect(service.archiveConversation('conv-1')).toEqual({
      conversationId: 'conv-1',
      archived: true,
      unread: false,
    });
    expect(service.isArchived('conv-1')).toBe(true);
    expect(store.isArchived('conv-1')).toBe(true);
    expect(service.listArchived()).toEqual(['conv-1']);

    expect(service.unarchiveConversation('conv-1').archived).toBe(false);
    expect(service.isArchived('conv-1')).toBe(false);
    expect(service.listArchived()).toEqual([]);
  });

  it('rejects an empty conversation id', () => {
    const service = createLifecycleService();
    expect(() => service.archiveConversation('  ')).toThrow(/conversation id is required/);
  });
});

describe('conversation unread', () => {
  it('marks unread and viewed clears it', () => {
    const service = createLifecycleService();

    expect(service.markConversationUnread('conv-2').unread).toBe(true);
    expect(service.isUnread('conv-2')).toBe(true);

    expect(service.markConversationViewed('conv-2').unread).toBe(false);
    expect(service.isUnread('conv-2')).toBe(false);
  });
});

describe('feedback', () => {
  it('rejects empty and over-long messages', () => {
    const service = createLifecycleService();
    expect(() => service.submitFeedback({ message: '   ' })).toThrow(/feedback message is required/);
    expect(() => service.submitFeedback({ message: 'x'.repeat(4001) })).toThrow(/4000 characters or fewer/);
  });

  it('rejects inline screenshot data but accepts a presigned ref', () => {
    const service = createLifecycleService();
    expect(() =>
      service.submitFeedback({ message: 'broken', screenshotRef: 'x'.repeat(200_001) }),
    ).toThrow(/screenshot must be a presigned ref, not inline data/);
    expect(() =>
      service.submitFeedback({ message: 'broken', screenshotRef: 'data:image/png;base64,AAAA' }),
    ).toThrow(/screenshot must be a presigned ref, not inline data/);

    const record = service.submitFeedback({
      message: '  the sky picker is stuck  ',
      screenshotRef: 's3://mark-feedback/shot-1.png',
      route: '/settings/help/report',
    });
    expect(record.message).toBe('the sky picker is stuck');
    expect(record.screenshotRef).toBe('s3://mark-feedback/shot-1.png');
    expect(record.route).toBe('/settings/help/report');
    expect(service.listFeedback()).toHaveLength(1);
    expect(service.listFeedback()[0]?.id).toBe(record.id);
  });
});

describe('rooms-lite', () => {
  it('creates a room, joins by token, and refuses a wrong token honestly', () => {
    const service = createLifecycleService();
    const { roomId, joinToken } = service.createRoom({ conversationId: 'conv-room', name: 'Trip' });

    expect(roomId).toMatch(/^room_/);
    expect(joinToken).toMatch(/^[0-9a-f]{32}$/);
    expect(service.joinRoom(joinToken)).toBe('conv-room');
    expect(() => service.joinRoom('deadbeefdeadbeefdeadbeefdeadbeef')).toThrow(/room not found for token/);
  });

  it('revoked rooms no longer join, and double revoke reports false', () => {
    const service = createLifecycleService();
    const { roomId, joinToken } = service.createRoom({ conversationId: 'conv-room' });

    expect(service.revokeRoom(roomId)).toBe(true);
    expect(() => service.joinRoom(joinToken)).toThrow(/room not found for token/);
    expect(service.revokeRoom(roomId)).toBe(false);
    expect(service.revokeRoom('room_missing')).toBe(false);
  });

  it('honours the rooms feature flag as a gate', () => {
    const service = createLifecycleService();
    service.setLifecycleFlag('rooms', false);
    expect(() => service.createRoom({ conversationId: 'conv-room' })).toThrow(/rooms are disabled/);
  });
});

describe('lifecycle flags', () => {
  it('defaults consent flags off, persists via callback, and rejects unknown names', () => {
    const persistFlag = vi.fn();
    const service = createLifecycleService({ persistFlag });

    expect(service.listLifecycleFlags()).toEqual({
      browser_recording_mode: false,
      training_consent: false,
      ai_disclaimer_everywhere: false,
      rooms: true,
    });
    expect(service.getLifecycleFlag('training_consent')).toBe(false);

    expect(service.setLifecycleFlag('training_consent', true)).toBe(true);
    expect(service.getLifecycleFlag('training_consent')).toBe(true);
    expect(persistFlag).toHaveBeenCalledWith('training_consent', true);

    expect(() => service.getLifecycleFlag('imessage_login')).toThrow(/unknown lifecycle flag/);
    expect(() => service.setLifecycleFlag('not_a_flag', true)).toThrow(/unknown lifecycle flag/);
  });

  it('seeds initial flags from injected values', () => {
    const service = createLifecycleService({ initialFlags: { browser_recording_mode: true } });
    expect(service.getLifecycleFlag('browser_recording_mode')).toBe(true);
    expect(service.getLifecycleFlag('rooms')).toBe(true);
  });
});

describe('eraseAllUserData', () => {
  it('runs injected erasers and returns per-store counts', async () => {
    const clearMemories = vi.fn(async () => 3);
    const clearMessages = vi.fn(() => 12);
    const clearConversations = vi.fn(async () => 2);
    const clearHomeCards = vi.fn(async () => 5);

    const counts = await eraseAllUserData({
      clearMemories,
      clearMessages,
      clearConversations,
      clearHomeCards,
    });

    expect(counts).toEqual({ memories: 3, messages: 12, homeCards: 5, conversations: 2 });
    expect(clearMemories).toHaveBeenCalledTimes(1);
    expect(clearMessages).toHaveBeenCalledTimes(1);
    expect(clearConversations).toHaveBeenCalledTimes(1);
    expect(clearHomeCards).toHaveBeenCalledTimes(1);
  });

  it('returns counts only for stores actually erased', async () => {
    await expect(eraseAllUserData({ clearMemories: async () => 1 })).resolves.toEqual({ memories: 1 });
  });

  it('refuses when no erasers are injected', async () => {
    await expect(eraseAllUserData({})).rejects.toThrow(/no erasers injected/);
  });
});

describe('lifecycle routes', () => {
  let server: Server;
  let url: string;

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves archive, feedback, rooms, and flags over HTTP', async () => {
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    registerConversationLifecycle(app, createLifecycleService());
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        resolve();
      });
    });
    const json = { 'Content-Type': 'application/json' };

    const archiveRes = await fetch(`${url}/api/conversations/conv-http/archive`, { method: 'POST' });
    expect(archiveRes.status).toBe(200);
    expect((await archiveRes.json()).archived).toBe(true);

    const archivedRes = await fetch(`${url}/api/conversations/archived`);
    expect((await archivedRes.json()).archived).toEqual(['conv-http']);

    const badFeedback = await fetch(`${url}/api/feedback`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'x', screenshotRef: 'data:image/png;base64,AAAA' }),
    });
    expect(badFeedback.status).toBe(400);
    expect((await badFeedback.json()).error).toMatch(/presigned ref/);

    const goodFeedback = await fetch(`${url}/api/feedback`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ message: 'hello from http' }),
    });
    expect(goodFeedback.status).toBe(201);

    const roomRes = await fetch(`${url}/api/rooms`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ conversationId: 'conv-http' }),
    });
    expect(roomRes.status).toBe(201);
    const { roomId, joinToken } = await roomRes.json();

    const joinRes = await fetch(`${url}/api/rooms/join`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ token: joinToken }),
    });
    expect((await joinRes.json()).conversationId).toBe('conv-http');

    const wrongJoin = await fetch(`${url}/api/rooms/join`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ token: 'nope' }),
    });
    expect(wrongJoin.status).toBe(404);

    const deleteRes = await fetch(`${url}/api/rooms/${roomId}`, { method: 'DELETE' });
    expect(deleteRes.status).toBe(200);
    expect((await deleteRes.json()).revoked).toBe(true);

    const joinAfterRevoke = await fetch(`${url}/api/rooms/join`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ token: joinToken }),
    });
    expect(joinAfterRevoke.status).toBe(404);

    const badFlag = await fetch(`${url}/api/lifecycle/flags/not_a_flag`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ on: true }),
    });
    expect(badFlag.status).toBe(400);

    const goodFlag = await fetch(`${url}/api/lifecycle/flags/training_consent`, {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ on: true }),
    });
    expect(goodFlag.status).toBe(200);
    expect(await goodFlag.json()).toEqual({ name: 'training_consent', on: true });

    const flagsRes = await fetch(`${url}/api/lifecycle/flags`);
    expect((await flagsRes.json()).flags.training_consent).toBe(true);
  });
});
