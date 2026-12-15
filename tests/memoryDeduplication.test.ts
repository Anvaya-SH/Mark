import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { consolidateMemories, extractDailyMemories, maybeAutoExtractForTurn } from '../server/memoryEngine.ts';
import { db as defaultDb, deleteMemory, getMemories, saveMemory } from '../server/db.ts';

describe('memory extraction deduplication', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE memories (
        id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL,
        status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT,
        extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT,
        importance REAL, pinned INTEGER DEFAULT 0, last_seen_at TEXT,
        source_conversation_id TEXT, source_message_id TEXT, updated_at TEXT, createdAt TEXT NOT NULL
      );
      CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT);
      INSERT INTO messages VALUES ('message', 'conversation', 'user', 'I prefer dark mode', '2026-01-01');
    `);
  });

  afterEach(() => db.close());

  function insertMemory(id: string, options: { content?: string; status?: string; source?: string; sourceType?: string; pinned?: number; subjectKey?: string } = {}) {
    db.prepare(`INSERT INTO memories (id, content, scope, status, source, source_type, pinned, subject_key, createdAt)
      VALUES (?, ?, 'preferences', ?, ?, ?, ?, ?, '2026-01-01')`).run(
      id, options.content ?? 'An unrelated saved preference', options.status ?? 'accepted',
      options.source ?? 'heuristic:conversation', options.sourceType ?? 'conversation',
      options.pinned ?? 0, options.subjectKey ?? 'pref:theme',
    );
  }

  async function extract() {
    return extractDailyMemories(db, { useLlm: false, writeDigest: false });
  }

  it.each([
    ['rejected', { status: 'rejected' }],
    ['pinned', { pinned: 1 }],
    ['manual source type', { sourceType: 'manual' }],
    ['manual entry', { source: 'Manual entry' }],
    ['explicit chat instruction', { source: 'Chat instruction' }],
  ])('does not overwrite a %s memory matched by its stored subject key', async (_label, options) => {
    insertMemory('protected', options);
    const before = db.prepare('SELECT * FROM memories').all();
    const result = await extract();
    expect(result.extractedCount).toBe(0);
    expect(result.skippedCount).toBe(1);
    expect(db.prepare('SELECT * FROM memories').all()).toEqual(before);
  });

  it('preserves an edited memory marked manual through saveMemory', async () => {
    const id = 'memory-dedup-manual-test';
    saveMemory({ id, content: 'User edited theme preference', scope: 'preferences',
      status: 'accepted', source: 'heuristic:conversation', sourceType: 'manual',
      subjectKey: 'pref:theme', createdAt: '2026-01-01' });
    try {
      await maybeAutoExtractForTurn(defaultDb, 'memory-dedup-test', 'I prefer dark mode', '');
      expect(getMemories().find((memory) => memory.id === id)).toMatchObject({
        content: 'User edited theme preference', sourceType: 'manual', status: 'accepted',
      });
    } finally {
      deleteMemory(id);
    }
  });

  it('does not reinsert an exact rejected candidate without a subject key', async () => {
    insertMemory('protected', { content: 'Prefers dark mode', status: 'rejected', subjectKey: '' });
    const result = await extract();
    expect(result.extractedCount).toBe(0);
    expect(db.prepare('SELECT status FROM memories').all()).toEqual([{ status: 'rejected' }]);
  });

  it('checks protected matches before an ordinary duplicate', async () => {
    insertMemory('protected', { status: 'rejected' });
    insertMemory('ordinary', { content: 'A different preference' });
    const before = db.prepare('SELECT * FROM memories ORDER BY id').all();
    expect((await extract()).extractedCount).toBe(0);
    expect(db.prepare('SELECT * FROM memories ORDER BY id').all()).toEqual(before);
  });

  it('does not merge or decay manually edited and pinned memories', () => {
    insertMemory('manual', { content: 'User edited preference', sourceType: 'manual' });
    insertMemory('pinned', { content: 'Pinned preference', pinned: 1 });
    insertMemory('automatic', { content: 'Automatic preference' });
    const before = db.prepare('SELECT * FROM memories WHERE id IN (?, ?) ORDER BY id').all('manual', 'pinned');
    consolidateMemories(db);
    expect(db.prepare('SELECT * FROM memories WHERE id IN (?, ?) ORDER BY id').all('manual', 'pinned')).toEqual(before);
  });

  it('updates an ordinary extracted memory by its stored subject key', async () => {
    insertMemory('ordinary');
    const result = await extract();
    expect(result.updatedCount).toBe(1);
    expect(db.prepare('SELECT id, content, status FROM memories').all()).toEqual([
      { id: 'ordinary', content: 'Prefers dark mode', status: 'accepted' },
    ]);
  });
});
