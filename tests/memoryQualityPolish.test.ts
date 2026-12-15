import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryItem, SessionPrecis } from '../shared/types.ts';
import {
  daysSince,
  rankMemories,
  rankPrecis,
  recencyWeight,
  selectDiverseMemories,
  tokenize,
  type ScoredMemory,
} from '../server/memoryRetrieval.ts';
import { consolidateMemories, maybeAutoExtractForTurn } from '../server/memoryEngine.ts';

const fixtures = vi.hoisted(() => ({
  memories: [] as MemoryItem[],
  precis: [] as SessionPrecis[],
  messages: [] as unknown[],
  bumped: [] as string[],
  briefingItems: [] as Array<{ title: string }>,
  claimCalls: 0,
  throwOnMessages: false,
}));

vi.mock('../server/db.ts', () => ({
  db: undefined,
  getMemories: () => fixtures.memories,
  getConversationPrecisIndex: () => fixtures.precis,
  getMessages: () => {
    if (fixtures.throwOnMessages) throw new Error('messages boom');
    return fixtures.messages;
  },
  getSessionPrecis: () => undefined,
  bumpMemoryAccess: (ids: string[]) => {
    fixtures.bumped.push(...ids);
  },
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

import { buildAgentMemoryContext, selectProfileMemories, synthesizeProfile } from '../server/memoryContext.ts';

const NOW = Date.parse('2026-06-15T12:00:00.000Z');
const isoDaysAgo = (d: number) => new Date(NOW - d * 86400000).toISOString();

function memory(id: string, content: string, extra: Partial<MemoryItem> = {}): MemoryItem {
  return {
    id,
    content,
    scope: 'personal',
    status: 'accepted',
    source: 'test',
    kind: 'fact',
    createdAt: isoDaysAgo(1),
    ...extra,
  };
}

function precis(id: string, extra: Partial<SessionPrecis> = {}): SessionPrecis {
  return {
    conversationId: id,
    title: 'Chat ' + id,
    summary: 'Summary ' + id,
    bullets: ['bullet ' + id],
    topics: [],
    entities: [],
    openThreads: [],
    messageCount: 5,
    updatedAt: isoDaysAgo(1),
    createdAt: isoDaysAgo(2),
    ...extra,
  } as SessionPrecis;
}

beforeEach(() => {
  fixtures.memories = [];
  fixtures.precis = [];
  fixtures.messages = [];
  fixtures.bumped = [];
  fixtures.briefingItems = [];
  fixtures.claimCalls = 0;
  fixtures.throwOnMessages = false;
});

describe('BM25 / tokenization sanity', () => {
  it('keeps discriminative numeric tokens (prices, years)', () => {
    expect(tokenize('budget 500 dollars in 2026')).toContain('500');
    expect(tokenize('budget 500 dollars in 2026')).toContain('2026');
    const price = memory('price', 'Monthly coffee budget is 500 dollars', { createdAt: isoDaysAgo(30) });
    const decoy = memory('decoy', 'Coffee shop aesthetic and brewing guide', {
      createdAt: isoDaysAgo(0),
      importance: 1,
    });
    const ids = rankMemories([decoy, price], 'coffee budget 500', { now: NOW }).map((r) => r.memory.id);
    expect(ids[0]).toBe('price');
  });

  it('does not let a NaN importance/confidence poison the score', () => {
    const weird = memory('weird', 'Bicycle repair workshop schedule', {
      importance: Number.NaN,
      confidence: Number.NaN,
    });
    const ranked = rankMemories([weird], 'bicycle repair', { now: NOW });
    expect(ranked).toHaveLength(1);
    expect(Number.isFinite(ranked[0].score)).toBe(true);
  });

  it('negation tokens discriminate (not-preferred ranks above preferred)', () => {
    const negated = memory('neg', 'Green tea is not preferred by the user at all', {
      createdAt: isoDaysAgo(20),
      importance: 0.3,
    });
    const plain = memory('plain', 'Green tea is always preferred by the user', {
      createdAt: isoDaysAgo(0),
      importance: 1,
    });
    const ids = rankMemories([plain, negated], 'preferred green tea not at all', { now: NOW }).map(
      (r) => r.memory.id,
    );
    expect(ids[0]).toBe('neg');
  });

  it('limit 0 returns an empty result instead of everything', () => {
    const m = memory('a', 'Coffee brewing basics');
    expect(rankMemories([m], 'coffee', { now: NOW, limit: 0 })).toEqual([]);
    expect(rankPrecis([precis('p1')], 'coffee', { now: NOW, limit: 0 })).toEqual([]);
  });
});

describe('recency decay correctness', () => {
  it('halves every half-life, clamps the future, and treats missing dates as old', () => {
    expect(daysSince(isoDaysAgo(0), NOW)).toBeCloseTo(0, 5);
    expect(daysSince(isoDaysAgo(10), NOW)).toBeCloseTo(10, 5);
    expect(daysSince(new Date(NOW + 86400000).toISOString(), NOW)).toBe(0);
    expect(daysSince(undefined, NOW)).toBe(365);
    expect(daysSince('not-a-date', NOW)).toBe(365);
    expect(recencyWeight(isoDaysAgo(21), NOW, 21)).toBeCloseTo(0.5, 5);
    expect(recencyWeight(isoDaysAgo(42), NOW, 21)).toBeCloseTo(0.25, 5);
    expect(recencyWeight(isoDaysAgo(0), NOW, 21)).toBe(1);
    expect(recencyWeight(undefined, NOW, 21)).toBeLessThan(0.001);
  });

  it('newer of two otherwise identical memories wins the tie', () => {
    const old = memory('old', 'Coffee brewing basics guide', { createdAt: isoDaysAgo(60), importance: 0.7 });
    const fresh = memory('fresh', 'Coffee brewing basics guide', { createdAt: isoDaysAgo(1), importance: 0.7 });
    const ids = rankMemories([old, fresh], 'coffee brewing', { now: NOW }).map((r) => r.memory.id);
    expect(ids[0]).toBe('fresh');
  });
});

describe('scope / kind filtering leaks', () => {
  it('kind filter does not leak kind-less facts, but derives kind from scope', () => {
    const kindlessFact = { ...memory('kf', 'Coffee fact without kind'), kind: undefined } as MemoryItem;
    const kindlessPref = {
      ...memory('kp', 'Coffee preference without kind', { scope: 'preferences' }),
      kind: undefined,
    } as MemoryItem;
    const explicitPref = memory('ep', 'Coffee explicit preference', { kind: 'preference', scope: 'preferences' });
    const ids = rankMemories([kindlessFact, kindlessPref, explicitPref], 'coffee', {
      now: NOW,
      kinds: ['preference'],
    }).map((r) => r.memory.id);
    expect(ids).not.toContain('kf');
    expect(ids).toContain('kp');
    expect(ids).toContain('ep');
  });

  it('subject-key exact boost requires a whole segment, not a substring', () => {
    const substring = memory('sub', 'Weekend painting exhibition plans', {
      subjectKey: 'project:artwork-gallery',
    });
    const segment = memory('seg', 'Likes quiet evenings indoors', { subjectKey: 'pref:theme' });
    expect(rankMemories([substring], 'art', { now: NOW }).map((r) => r.memory.id)).not.toContain('sub');
    expect(rankMemories([segment], 'theme', { now: NOW }).map((r) => r.memory.id)).toContain('seg');
  });

  it('rankPrecis does not surface zero-relevance chats on recency alone', () => {
    const recentUnrelated = precis('recent', {
      title: 'Gardening roses',
      summary: 'Tomato fertiliser schedule for roses',
      updatedAt: isoDaysAgo(0),
      messageCount: 200,
    });
    const oldRelevant = precis('old', {
      title: 'Cold brew recipe',
      summary: 'Cold brew coffee steeping steps',
      updatedAt: isoDaysAgo(90),
      messageCount: 2,
    });
    const ids = rankPrecis([recentUnrelated, oldRelevant], 'cold brew coffee recipe', { now: NOW }).map(
      (r) => r.precis.conversationId,
    );
    expect(ids).toEqual(['old']);
    const all = rankPrecis([oldRelevant, recentUnrelated], '', { now: NOW }).map((r) => r.precis.conversationId);
    expect(all[0]).toBe('recent');
    expect(all).toHaveLength(2);
  });
});

describe('pinned survival in diverse selection', () => {
  it('MMR keeps a pinned memory even when its score is lowest', () => {
    const make = (m: MemoryItem, score: number): ScoredMemory => ({
      memory: m,
      score,
      parts: { lexical: score, recency: 0, importance: 0, reinforcement: 0, intent: 0, exact: 0 },
    });
    const scored = [
      make(memory('d1', 'Alpha beta gamma planning notes'), 1.0),
      make(memory('d2', 'Alpha beta gamma planning note'), 0.99),
      make(memory('pin', 'Zebra quantum astrophysics lecture', { pinned: true }), 0.1),
    ];
    const diverse = selectDiverseMemories(scored, 2);
    expect(diverse.map((d) => d.memory.id)).toContain('pin');
    expect(diverse).toHaveLength(2);
  });
});

describe('profile selection safety', () => {
  it('rejected and unpinned-pending memories never enter the always-on profile', () => {
    const accepted = memory('acc', 'Prefers quiet rooms', { kind: 'preference', scope: 'preferences' });
    const rejected = memory('rej', 'Prefers loud rooms', {
      kind: 'preference',
      scope: 'preferences',
      status: 'rejected',
    });
    const pending = memory('pen', 'Prefers neon rooms', {
      kind: 'preference',
      scope: 'preferences',
      status: 'pending',
    });
    const ids = selectProfileMemories([accepted, rejected, pending]).map((m) => m.id);
    expect(ids).toContain('acc');
    expect(ids).not.toContain('rej');
    expect(ids).not.toContain('pen');
    const lines = synthesizeProfile([rejected, accepted]).lines.join('\n');
    expect(lines).not.toContain('loud rooms');
    expect(lines).toContain('quiet rooms');
  });
});

describe('context budget and briefing deliver-once', () => {
  it('caps the prompt at the 4200-char budget even when the first section is huge', () => {
    fixtures.briefingItems = [{ title: 'BRIEFINGSTART ' + 'x'.repeat(6000) }];
    fixtures.memories = [memory('id1', 'User is based in Thane', { kind: 'identity' })];
    const ctx = buildAgentMemoryContext({ query: '', includeBriefing: true, trackAccess: false });
    expect(ctx.prompt.length).toBeLessThanOrEqual(4202);
    expect(ctx.prompt).toContain('BRIEFINGSTART');
  });

  it('skips an oversized middle section instead of dropping smaller later sections', () => {
    // Sizes are tuned to the measured caps (profile lines 120 chars, relevant
    // lines 220): profile+relevant consume ~3900 of the 4200 budget, the
    // most-recent-chat section (~990) cannot fit even half-remaining, and
    // the small précis-index section (~155) still can.
    const pinnedProfile = Array.from({ length: 16 }, (_, i) =>
      memory('prof' + i, 'Profilefact' + i + ' ' + 'word '.repeat(90), {
        pinned: true,
        kind: (['identity', 'preference', 'project', 'contact', 'goal', 'routine', 'reminder', 'fact'] as const)[i % 8],
        importance: 0.9,
      }),
    );
    const relevant = Array.from({ length: 8 }, (_, i) =>
      memory('rel' + i, 'coffee RELMARKER' + i + ' ' + 'blend '.repeat(80), { importance: 0.8 }),
    );
    fixtures.memories = [...pinnedProfile, ...relevant];
    fixtures.precis = [
      precis('lastchat', {
        title: 'LASTCHATMARKER',
        summary: 'Last chat summary marking',
        bullets: Array.from({ length: 5 }, () => 'bulletword '.repeat(20)),
        updatedAt: isoDaysAgo(0),
      }),
      precis('otherchat', {
        title: 'OTHERCHATMARKER',
        summary: 'Coffee trains summary',
        bullets: ['coffee other bullet'],
        updatedAt: isoDaysAgo(3),
      }),
    ];
    const ctx = buildAgentMemoryContext({ conversationId: 'current', query: 'coffee', trackAccess: false });
    expect(ctx.prompt).toContain('OTHERCHATMARKER');
    expect(ctx.prompt).not.toContain('LASTCHATMARKER');
    expect(ctx.prompt.length).toBeLessThanOrEqual(4202);
  });

  it('briefing is claimed exactly once and not burned when context building throws', () => {
    fixtures.briefingItems = [{ title: 'Morning briefing item' }];
    fixtures.memories = [];
    fixtures.throwOnMessages = true;
    expect(() =>
      buildAgentMemoryContext({ conversationId: 'c1', query: '', includeBriefing: true, trackAccess: false }),
    ).toThrow();
    expect(fixtures.claimCalls).toBe(0);
    fixtures.throwOnMessages = false;
    const first = buildAgentMemoryContext({
      conversationId: 'c1',
      query: '',
      includeBriefing: true,
      trackAccess: false,
    });
    expect(first.prompt).toContain('Morning briefing item');
    const second = buildAgentMemoryContext({
      conversationId: 'c1',
      query: '',
      includeBriefing: true,
      trackAccess: false,
    });
    expect(second.prompt).not.toContain('Morning briefing item');
  });

  it('bumps access only for memories actually visible in the kept prompt', () => {
    const pinnedProfile = Array.from({ length: 16 }, (_, i) =>
      memory('prof' + i, 'Profilefact' + i + ' ' + 'word '.repeat(90), {
        pinned: true,
        kind: (['identity', 'preference', 'project', 'contact', 'goal', 'routine', 'reminder', 'fact'] as const)[i % 8],
        importance: 0.9,
      }),
    );
    const relevant = Array.from({ length: 8 }, (_, i) =>
      memory('rel' + i, 'coffee RELMARKER' + i + ' ' + 'blend '.repeat(80), { importance: 0.8 }),
    );
    fixtures.memories = [...pinnedProfile, ...relevant];
    // A ~1200-char briefing (priority 0) plus the ~2000-char profile leaves
    // only part of the relevant section inside the 4200 budget.
    fixtures.briefingItems = [{ title: 'BRIEFING ' + 'b '.repeat(450) }];
    const ctx = buildAgentMemoryContext({ query: 'coffee', includeBriefing: true, trackAccess: true });
    const relInPrompt = relevant.map((m) => ctx.prompt.includes('RELMARKER' + m.id.slice(3)));
    expect(relInPrompt.filter(Boolean).length).toBeGreaterThan(0);
    expect(relInPrompt.filter(Boolean).length).toBeLessThan(relevant.length);
    relevant.forEach((m, i) => {
      expect(fixtures.bumped.includes(m.id)).toBe(relInPrompt[i]);
    });
  });
});

describe('consolidation correctness (engine, synthetic :memory: DB)', () => {
  function makeDb(withAccessCount = true): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE messages (id TEXT, conversationId TEXT, role TEXT, content TEXT, createdAt TEXT)');
    db.exec('CREATE TABLE kv_store (key TEXT PRIMARY KEY, valueJson TEXT)');
    db.exec(
      withAccessCount
        ? 'CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT, extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT, importance REAL, pinned INTEGER DEFAULT 0, access_count INTEGER NOT NULL DEFAULT 0, last_seen_at TEXT, updated_at TEXT, source_conversation_id TEXT, source_message_id TEXT, createdAt TEXT NOT NULL)'
        : 'CREATE TABLE memories (id TEXT PRIMARY KEY, content TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL, source_type TEXT, extracted_date TEXT, confidence REAL, kind TEXT, subject_key TEXT, importance REAL, pinned INTEGER DEFAULT 0, last_seen_at TEXT, updated_at TEXT, source_conversation_id TEXT, source_message_id TEXT, createdAt TEXT NOT NULL)',
    );
    return db;
  }

  const daysAgoIso = (d: number) => new Date(Date.now() - d * 86400000).toISOString();

  function insert(
    db: DatabaseSync,
    id: string,
    opts: {
      content: string;
      scope?: string;
      importance?: number;
      access?: number;
      ageDays?: number;
      status?: string;
      subjectKey?: string;
      pinned?: number;
    },
  ) {
    const cols = db.prepare("PRAGMA table_info(memories)").all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    const age = opts.ageDays ?? 1;
    if (names.has('access_count')) {
      db.prepare(
        'INSERT INTO memories (id, content, scope, status, source, kind, subject_key, importance, pinned, access_count, last_seen_at, updated_at, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        opts.content,
        opts.scope ?? 'personal',
        opts.status ?? 'accepted',
        'test',
        'fact',
        opts.subjectKey ?? null,
        opts.importance ?? 0.8,
        opts.pinned ?? 0,
        opts.access ?? 0,
        daysAgoIso(age),
        daysAgoIso(age),
        daysAgoIso(age),
      );
    } else {
      db.prepare(
        'INSERT INTO memories (id, content, scope, status, source, kind, subject_key, importance, pinned, last_seen_at, updated_at, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        id,
        opts.content,
        opts.scope ?? 'personal',
        opts.status ?? 'accepted',
        'test',
        'fact',
        opts.subjectKey ?? null,
        opts.importance ?? 0.8,
        opts.pinned ?? 0,
        daysAgoIso(age),
        daysAgoIso(age),
        daysAgoIso(age),
      );
    }
  }

  function rows(db: DatabaseSync) {
    return db.prepare('SELECT * FROM memories ORDER BY id').all() as Array<Record<string, unknown>>;
  }

  it('merged duplicates stay rejected (decay must not resurrect them) and access sums carry over', () => {
    const db = makeDb();
    try {
      insert(db, 'm1', {
        content: 'Uses Zorblatt OS with Kwirland compositor',
        importance: 0.8,
        access: 5,
        ageDays: 200,
      });
      insert(db, 'm2', {
        content: 'Uses Zorblatt OS with Kwirland compositor daily',
        importance: 0.7,
        access: 3,
        ageDays: 200,
      });
      const res = consolidateMemories(db);
      expect(res.mergedCount).toBeGreaterThanOrEqual(1);
      const all = rows(db);
      const accepted = all.filter((r) => r.status === 'accepted');
      expect(accepted).toHaveLength(1);
      expect(Number(accepted[0].access_count ?? 0)).toBe(8);
      expect(all.filter((r) => r.status === 'rejected')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('does not decay a heavily accessed old memory', () => {
    const db = makeDb();
    try {
      insert(db, 'old-accessed', {
        content: 'Keeps a well used telescope on the balcony',
        importance: 0.8,
        access: 5,
        ageDays: 200,
      });
      const res = consolidateMemories(db);
      expect(res.decayedCount).toBe(0);
      expect(Number(rows(db)[0].importance)).toBeCloseTo(0.8, 5);
    } finally {
      db.close();
    }
  });

  it('decays an untouched old memory once per window, not on every run', () => {
    const db = makeDb();
    try {
      insert(db, 'stale', {
        content: 'A stale fact about attic boxes',
        importance: 0.8,
        access: 0,
        ageDays: 200,
      });
      expect(consolidateMemories(db).decayedCount).toBe(1);
      expect(Number(rows(db)[0].importance)).toBeCloseTo(0.48, 5);
      expect(consolidateMemories(db).decayedCount).toBe(0);
      expect(Number(rows(db)[0].importance)).toBeCloseTo(0.48, 5);
      db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(daysAgoIso(100), 'stale');
      expect(consolidateMemories(db).decayedCount).toBe(1);
      expect(Number(rows(db)[0].importance)).toBeCloseTo(0.288, 5);
    } finally {
      db.close();
    }
  });

  it('never merges across scopes', () => {
    const db = makeDb();
    try {
      insert(db, 'a', {
        content: 'Uses Zorblatt OS with Kwirland compositor',
        scope: 'preferences',
        ageDays: 1,
      });
      insert(db, 'b', {
        content: 'Uses Zorblatt OS with Kwirland compositor daily',
        scope: 'personal',
        ageDays: 1,
      });
      const res = consolidateMemories(db);
      expect(res.mergedCount).toBe(0);
      expect(rows(db).filter((r) => r.status === 'accepted')).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('for a shared subject key, the most recent conflicting fact wins over stale importance', () => {
    const db = makeDb();
    try {
      insert(db, 'dark', {
        content: 'Prefers dark mode theme',
        scope: 'preferences',
        importance: 0.99,
        access: 0,
        ageDays: 100,
        subjectKey: 'pref:theme',
      });
      insert(db, 'light', {
        content: 'Prefers light mode theme',
        scope: 'preferences',
        importance: 0.71,
        access: 0,
        ageDays: 1,
        subjectKey: 'pref:theme',
      });
      db.prepare("UPDATE memories SET kind = 'preference' WHERE id IN ('dark','light')").run();
      consolidateMemories(db);
      const all = rows(db);
      const accepted = all.filter((r) => r.status === 'accepted');
      expect(accepted).toHaveLength(1);
      expect(String(accepted[0].content)).toContain('light mode');
    } finally {
      db.close();
    }
  });

  it('works on the legacy schema without an access_count column', () => {
    const db = makeDb(false);
    try {
      insert(db, 'm1', { content: 'Uses Zorblatt OS with Kwirland compositor', ageDays: 200 });
      insert(db, 'm2', { content: 'Uses Zorblatt OS with Kwirland compositor daily', ageDays: 200 });
      const res = consolidateMemories(db);
      expect(res.mergedCount).toBeGreaterThanOrEqual(1);
      expect(rows(db).filter((r) => r.status === 'accepted')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('batch dedupe does not drop a candidate via a stale subject-key index', async () => {
    const db = makeDb();
    try {
      const modelJson = JSON.stringify({
        memories: [
          { content: 'Prefers dark mode', category: 'preference', confidence: 0.8 },
          { content: 'User preference: prefers dark mode', category: 'fact', confidence: 0.9 },
          { content: 'Discussed theme park opening plans', category: 'preference', confidence: 0.85 },
        ],
      });
      const result = await maybeAutoExtractForTurn(
        db,
        'conv-quality',
        'Just checking in today',
        '',
        async () => modelJson,
      );
      const contents = result.memories.map((m) => m.content).join(' | ');
      expect(contents).toContain('theme park');
      expect(rows(db).map((r) => String(r.content)).join(' | ')).toContain('theme park');
    } finally {
      db.close();
    }
  });
});