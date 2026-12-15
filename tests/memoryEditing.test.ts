import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { app } from '../server/index';
import { saveMemory, getMemories } from '../server/db';

describe('memory editing', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    await new Promise<void>((resolve) => { server = app.listen(0, () => { base = `http://127.0.0.1:${(server.address() as {port: number}).port}`; resolve(); }); });
  });
  afterAll(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  it('marks content edits as manual while preserving source provenance', async () => {
    saveMemory({ id: 'mem-edit-test', content: 'Original fact', scope: 'personal', status: 'accepted', source: 'Conversation', sourceType: 'conversation', sourceConversationId: 'conv-a', createdAt: new Date().toISOString() });
    const patch = (body: object) => fetch(`${base}/api/memory/mem-edit-test`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await patch({ pinned: true });
    expect(getMemories().find((m) => m.id === 'mem-edit-test')?.sourceType).toBe('conversation');
    const response = await patch({ content: 'Corrected fact' });
    expect(response.ok).toBe(true);
    expect(getMemories().find((m) => m.id === 'mem-edit-test')).toMatchObject({ content: 'Corrected fact', sourceType: 'manual', source: 'Conversation', sourceConversationId: 'conv-a', pinned: true });
  });
});
