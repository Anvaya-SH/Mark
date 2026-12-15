import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryItem, SessionPrecis } from '../shared/types.ts';
import { rankMemories, rankPrecis, tokenize } from '../server/memoryRetrieval.ts';
import { consolidateMemories, maybeAutoExtractForTurn } from '../server/memoryEngine.ts';

const fixtures = vi.hoisted(() => ({
  memories: [] as MemoryItem[],
  precis: [] as SessionPrecis[],
  messages: [] as unknown[],
  bumped: [] as string[],
  briefingItems: [] as Array<{ title: string }>,
  claimCalls: 0,
}));

vi.mock('../server/db.ts', () => ({
  db: undefined,
  getMemories: () => fixtures.memories,
  getConversationPrecisIndex: () => fixtures.precis,
  getMessages: () => fixtures.messages,
  getSessionPrecis: () => undefined,
  bumpMemoryAccess: (ids: string[]) => { fixtures.bumped.push(...ids); },
}));

vi.mock('../server/autonomyStores.ts', () => ({
  dreamBriefingStore: {
    claim: () => {
      fixtures.claimCalls += 1;
      const items = fixtures.briefingItems;
      fixtures.briefingItems = [];
      return items;
    },
  },
}));

vi.mock('../server/dreamBriefing.ts', () => ({
  buildBriefingPreamble: (items: Array<{ title: string }>) =>
    items.length > 0 ? 'BRIEFING: ' + items.map((i) => i.title).join('; ') : null,
}));

import { buildAgentMemoryContext, searchMemories, synthesizeProfile } from '../server/memoryContext.ts';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const isoDaysAgo = (d: number) => new Date(NOW - d * 86400000).toISOString();

function memory(id: string, content: string, extra: Partial<MemoryItem> = {}): MemoryItem {
  return { id, content, scope: 'personal', status: 'accepted', source: 'test', kind: 'fact', createdAt: isoDaysAgo(1), ...extra };
}
function precis(id: string, extra: Partial<SessionPrecis> = {}): SessionPrecis {
  return {
    conversationId: id, title: 'Chat ' + id, summary: 'Summary ' + id, bullets: ['bullet ' + id],
    topics: [], entities: [], openThreads: [], messageCount: 5, updatedAt: isoDaysAgo(1), createdAt: isoDaysAgo(2), ...extra,
  } as SessionPrecis;
}

beforeEach(() => {
  fixtures.memories = []; fixtures.precis = []; fixtures.messages = [];
  fixtures.bumped = []; fixtures.briefingItems = []; fixtures.claimCalls = 0;
});

describe('ranking sanity: exact name/title beats generic repetition', () => {
  it('rankMemories: exact project name outranks a generic recent repeating decoy', () => {
    const exact = memory('exact', 'Active project: Zorblatt Analytics', {
      scope: 'projects', kind: 'project', subjectKey: 'project:zorblatt-analytics', createdAt: isoDaysAgo(60), importance: 0.5,
    });
    const generic = memory('generic', 'Zorblatt Analytics planning notes. '.repeat(30) + 'general roadmap discussion and meeting agenda items', {
      createdAt: isoDaysAgo(0), importance: 1, accessCount: 20,
    });
    const ids = rankMemories([generic, exact], 'Zorblatt Analytics', { now: NOW }).map((r) => r.memory.id);
    expect(ids[0]).toBe('exact');
  });

  it('rankPrecis: exact title match outranks generic recent repetition', () => {
    const exact = precis('exactchat', {
      title: 'Zorblatt Analytics launch', summary: 'Weekly sync notes and general planning discussion',
      bullets: ['General planning items'], updatedAt: isoDaysAgo(90), messageCount: 2,
    });
    const generic = precis('genericchat', {
      title: 'Weekly planning sync', summary: 'Zorblatt Analytics '.repeat(30) + 'roadmap and agenda discussion',
      bullets: ['planning planning planning'], updatedAt: isoDaysAgo(0), messageCount: 200,
    });
    const ids = rankPrecis([generic, exact], 'Zorblatt Analytics', { now: NOW }).map((r) => r.precis.conversationId);
    expect(ids[0]).toBe('exactchat');
  });
});

describe('DLP: secret-shaped content never surfaces in context snippets', () => {
  const SECRET = 'sk-' + 'a'.repeat(24);

  it('buildAgentMemoryContext, searchMemories and profile lines exclude secret memories', () => {
    fixtures.memories = [
      memory('safe', 'Prefers quiet mornings for planning', { kind: 'preference', scope: 'preferences' }),
      memory('secret', 'User coffee preference api_key: ' + SECRET, { kind: 'preference', scope: 'preferences' }),
      memory('secret2', 'Coffee budget token: hunter2value', { importance: 1 }),
    ];
    const ctx = buildAgentMemoryContext({ query: 'coffee', trackAccess: false });
    expect(ctx.prompt).not.toContain(SECRET);
    expect(ctx.prompt).not.toContain('hunter2value');
    expect(ctx.prompt).toContain('quiet mornings');
    expect(searchMemories('coffee').map((s) => s.content).join(' ')).not.toContain(SECRET);
    expect(searchMemories('coffee').map((s) => s.id)).not.toContain('secret');
    expect(synthesizeProfile(fixtures.memories).lines.join('\n')).not.toContain(SECRET);
  });

  it('secret-shaped precis and briefing text is scrubbed from the prompt', () => {
    fixtures.memories = [];
    fixtures.briefingItems = [{ title: 'Briefing marker password: briefingsecretvalue' }];
    fixtures.precis = [precis('p1', {
      title: 'Planning chat', summary: 'Discussed route api_key: ' + SECRET + ' for travel',
      bullets: ['Booked trains for route planning'], updatedAt: isoDaysAgo(0),
    })];
    const ctx = buildAgentMemoryContext({ query: 'route planning', includeBriefing: true, trackAccess: false });
    expect(ctx.prompt).not.toContain(SECRET);
    expect(ctx.prompt).not.toContain('briefingsecretvalue');
    expect(ctx.prompt).toContain('Booked trains');
  });
});

describe('scope isolation', () => {
  it('explicit main context (projectId null) excludes project-scoped memories; project context includes them', () => {
    fixtures.memories = [
      memory('proj', 'Zorblatt deployment window is Friday', { scope: 'projects', kind: 'project', subjectKey: 'project:zorblatt' }),
      memory('mainfact', 'User lives in Thane', { kind: 'identity' }),
    ];
    const main = buildAgentMemoryContext({ query: 'Zorblatt deployment', projectId: null, trackAccess: false });
    expect(main.prompt).not.toContain('Zorblatt deployment window is Friday');
    expect(main.prompt).toContain('Thane');
    const proj = buildAgentMemoryContext({ query: 'Zorblatt deployment', projectId: 'proj-1', trackAccess: false });
    expect(proj.prompt).toContain('Zorblatt deployment window is Friday');
  });

  function makeDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT)');
    db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, valueJson TEXT)');
    db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT, extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT, importance REAL, pinned INTEGER DEFAULT 0, access_count INTEGER NOT NULL DEFAULT 0, last_seen_at TEXT, updated_at TEXT, source_conversation_id TEXT, source_message_id TEXT, createdAt TEXT NOT NULL)");
    return db;
  }
  const insertRow = (db: DatabaseSync, id: string, content: string, scope: string, subjectKey?: string) => {
    db.prepare('INSERT INTO memories (id, content, scope, status, source, kind, subject_key, importance, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, content, scope, 'accepted', 'test', scope === 'projects' ? 'project' : 'fact', subjectKey ?? null, 0.8, new Date().toISOString());
  };

  it('engine: a personal candidate does not fold/overwrite a project-scoped row (and vice versa)', async () => {
    const db = makeDb();
    try {
      insertRow(db, 'projrow', 'Zorblatt deployment window is Friday', 'projects', 'project:zorblatt');
      const modelJson = JSON.stringify({ memories: [{ content: 'Zorblatt deployment window is Friday', category: 'fact', confidence: 0.9 }] });
      await maybeAutoExtractForTurn(db, 'conv1', 'Hello there friend', '', async () => modelJson);
      const rows = db.prepare('SELECT id, scope, content FROM memories ORDER BY id').all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
      expect(rows.find((r) => r.id === 'projrow')?.scope).toBe('projects');
      expect(rows.filter((r) => r.scope === 'personal')).toHaveLength(1);
    } finally { db.close(); }

    const db2 = makeDb();
    try {
      insertRow(db2, 'mainrow', 'User keeps a home telescope on the balcony', 'personal');
      const modelJson2 = JSON.stringify({ memories: [{ content: 'User keeps a home telescope on the balcony', category: 'project', confidence: 0.9 }] });
      await maybeAutoExtractForTurn(db2, 'conv2', 'Hello there friend', '', async () => modelJson2);
      const rows2 = db2.prepare('SELECT id, scope FROM memories ORDER BY id').all() as Array<Record<string, unknown>>;
      expect(rows2).toHaveLength(2);
      expect(rows2.find((r) => r.id === 'mainrow')?.scope).toBe('personal');
      expect(rows2.filter((r) => r.scope === 'projects')).toHaveLength(1);
    } finally { db2.close(); }
  });
});

describe('dedupe correctness: negation is not folded away', () => {
  const SHARED = 'Zorblatt field notebook system Kwirland fountain pen morning pages journaling rituals weekly review planning Sunday evening extra descriptive context words here today together always';

  it('consolidation does not merge a negated paraphrase into the positive it negates', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT)');
      db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, valueJson TEXT)');
      db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT, extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT, importance REAL, pinned INTEGER DEFAULT 0, access_count INTEGER NOT NULL DEFAULT 0, last_seen_at TEXT, updated_at TEXT, source_conversation_id TEXT, source_message_id TEXT, createdAt TEXT NOT NULL)");
      const ins = db.prepare('INSERT INTO memories (id, content, scope, status, source, kind, importance, access_count, last_seen_at, updated_at, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
      const old = new Date(Date.now() - 100 * 86400000).toISOString();
      const fresh = new Date(Date.now() - 1 * 86400000).toISOString();
      ins.run('pos', 'Uses ' + SHARED + ' daily', 'personal', 'accepted', 'test', 'fact', 0.99, 0, old, old, old);
      ins.run('neg', 'Does not use ' + SHARED + ' daily', 'personal', 'accepted', 'test', 'fact', 0.6, 0, fresh, fresh, fresh);
      const res = consolidateMemories(db);
      expect(res.mergedCount).toBe(0);
      const accepted = db.prepare("SELECT id FROM memories WHERE status = 'accepted' ORDER BY id").all() as Array<Record<string, unknown>>;
      expect(accepted.map((r) => r.id)).toEqual(['neg', 'pos']);
    } finally { db.close(); }
  });

  it('profile synthesis shows the fresh negation once, not the stale positive', () => {
    const shared = 'quiet mornings with Zorblatt tea ceremony and journaling before planning work sessions in the studio';
    const pos = memory('pos', 'Prefers ' + shared, { kind: 'preference', scope: 'preferences', importance: 0.99, lastSeenAt: isoDaysAgo(90), createdAt: isoDaysAgo(90) });
    const neg = memory('neg', 'Does not prefer ' + shared, { kind: 'preference', scope: 'preferences', importance: 0.7, lastSeenAt: isoDaysAgo(1), createdAt: isoDaysAgo(1) });
    const { lines } = synthesizeProfile([pos, neg]);
    const joined = lines.join('\n');
    expect(joined).toContain('Does not prefer');
    expect((joined.match(/quiet mornings/g) || [])).toHaveLength(1);
  });
});

describe('safe forgetting: superseded preferences do not resurrect', () => {
  it('rejected superseded theme stays out of ranking and context after consolidation runs', () => {
    fixtures.memories = [
      memory('dark-old', 'Prefers dark mode', { kind: 'preference', scope: 'preferences', status: 'rejected', subjectKey: 'pref:theme' }),
      memory('light-new', 'Prefers light mode', { kind: 'preference', scope: 'preferences', subjectKey: 'pref:theme' }),
    ];
    const ids = rankMemories(fixtures.memories, 'mode theme', { now: NOW }).map((r) => r.memory.id);
    expect(ids).not.toContain('dark-old');
    const ctx = buildAgentMemoryContext({ query: 'mode theme', trackAccess: false });
    expect(ctx.prompt).not.toContain('dark mode');
    expect(ctx.prompt).toContain('light mode');
  });
});

describe('context budget: priority sections survive, bulk tail drops first', () => {
  it('relevant memories truncate-survive instead of yielding budget to the precis index', () => {
    const kinds = ['identity', 'preference', 'project', 'contact', 'goal', 'routine', 'reminder', 'fact'] as const;
    const maxes: Record<string, number> = { identity: 3, preference: 6, project: 3, contact: 3, goal: 3, routine: 2, reminder: 2, fact: 3 };
    const profile: MemoryItem[] = [];
    let n = 0;
    for (const kind of kinds) {
      for (let i = 0; i < maxes[kind]; i++) {
        profile.push(memory('prof' + n, 'Profilefact' + n + ' ' + kind + ' unique' + n + ' ' + ('uniq' + n + ' ').repeat(60), { pinned: true, kind, importance: 0.9 }));
        n++;
      }
    }
    const relevant = Array.from({ length: 8 }, (_, i) =>
      memory('rel' + i, 'coffee RELMARKER' + i + ' ' + ('blend' + i + ' ').repeat(80), { importance: 0.8 }));
    fixtures.memories = [...profile, ...relevant];
    fixtures.briefingItems = [{ title: 'BRIEF ' + 'b '.repeat(150) }];
    fixtures.precis = [precis('otherchat', {
      title: 'PRECISTAILMARKER', summary: 'Coffee trains summary', bullets: ['coffee other bullet'], updatedAt: isoDaysAgo(3),
    })];
    const ctx = buildAgentMemoryContext({ query: 'coffee', includeBriefing: true, trackAccess: false });
    expect(ctx.prompt).toContain('BRIEF');
    expect(ctx.prompt).toContain('RELMARKER0');
    expect(ctx.prompt).not.toContain('PRECISTAILMARKER');
    expect(ctx.prompt.length).toBeLessThanOrEqual(4202);
  });
});

describe('briefing exactly-once under concurrent builds', () => {
  it('Promise.all concurrent builds deliver the briefing in exactly one prompt', async () => {
    fixtures.briefingItems = [{ title: 'Concurrent briefing marker item' }];
    fixtures.memories = [memory('id1', 'User is based in Thane', { kind: 'identity' })];
    const results = await Promise.all([
      Promise.resolve().then(() => buildAgentMemoryContext({ query: '', includeBriefing: true, trackAccess: false })),
      Promise.resolve().then(() => buildAgentMemoryContext({ query: '', includeBriefing: true, trackAccess: false })),
      Promise.resolve().then(() => buildAgentMemoryContext({ query: '', includeBriefing: true, trackAccess: false })),
    ]);
    const hits = results.filter((r) => r.prompt.includes('Concurrent briefing marker item'));
    expect(hits).toHaveLength(1);
    expect(fixtures.claimCalls).toBe(3);
  });
});

describe('empty / unicode / huge robustness', () => {
  it('empty and whitespace memories rank to nothing without crashing', () => {
    expect(tokenize('')).toEqual([]);
    expect(rankMemories([memory('e', ''), memory('w', '   ')], 'coffee', { now: NOW })).toEqual([]);
    fixtures.memories = [memory('e', ''), memory('w', '   ')];
    expect(buildAgentMemoryContext({ query: 'coffee', trackAccess: false }).prompt).toBe('');
  });

  it('unicode (Japanese) memories rank and dedupe instead of being stripped to empty', async () => {
    const jp = memory('jp', '抹茶を毎朝飲むのが好きです', { createdAt: isoDaysAgo(0) });
    const ids = rankMemories([jp], '抹茶', { now: NOW }).map((r) => r.memory.id);
    expect(ids).toContain('jp');

    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT)');
      db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, valueJson TEXT)');
      db.exec("CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT, extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT, importance REAL, pinned INTEGER DEFAULT 0, access_count INTEGER NOT NULL DEFAULT 0, last_seen_at TEXT, updated_at TEXT, source_conversation_id TEXT, source_message_id TEXT, createdAt TEXT NOT NULL)");
      const modelJson = JSON.stringify({ memories: [{ content: '抹茶を毎朝飲むのが好きです', category: 'preference', confidence: 0.9 }] });
      const result = await maybeAutoExtractForTurn(db, 'conv-jp', 'こんにちは', '', async () => modelJson);
      expect(result.extracted).toBeGreaterThanOrEqual(1);
      const rows = db.prepare('SELECT content FROM memories').all() as Array<Record<string, unknown>>;
      expect(String(rows[0].content)).toContain('抹茶');
    } finally { db.close(); }
  });

  it('huge memories are capped in context and an emoji at the slice boundary is not split', () => {
    const huge = memory('huge', 'coffee ' + 'blend '.repeat(20000), { importance: 0.9 });
    const emoji = memory('emoji', 'coffee ' + 'a'.repeat(211) + '\u{1F600}' + ' tail planning notes agenda details here', { importance: 0.8 });
    fixtures.memories = [huge, emoji];
    const ctx = buildAgentMemoryContext({ query: 'coffee blend', trackAccess: false });
    expect(ctx.prompt.length).toBeLessThanOrEqual(4202);
    expect(ctx.prompt).toContain('coffee');
    expect(ctx.prompt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|[\uD800-\uDBFF]/);
    expect(ctx.prompt).not.toMatch(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
