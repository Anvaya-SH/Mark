/**
 * A23 stress harness suite: seeds 358 synthetic messages across 12
 * conversations (+36 memories, 12 scheduled tasks) into the isolated
 * :memory: test DB and exercises the real db / memory-context / dream /
 * goals / inbox / HTTP paths. Known out-of-slice bugs found while probing
 * are encoded as it.fails cases (they pass today because the assertion
 * fails; they will turn red when the underlying bug is fixed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import { app } from '../server/index.ts';
import {
  STRESS_PREFIX,
  buildDreamEvidenceInput,
  cleanupStressData,
  findLeakage,
  measureSync,
  probeGoalsAndInbox,
  seedStressData,
  type StressKind,
  type StressSeed,
} from '../server/stressHarness.ts';
import {
  createConversation,
  getMemories,
  getMessageById,
  getMessages,
  getScheduledTasks,
  getSessionPrecis,
  listConversations,
  recallSessionMessages,
  saveMessage,
} from '../server/db.ts';
import { buildAgentMemoryContext, searchMemories } from '../server/memoryContext.ts';
import { buildDreamEvidence } from '../server/dream.ts';
import { MAX_PENDING_INBOX } from '../server/proactivityInbox.ts';

const EXPECTED_COUNTS: Record<StressKind, number> = {
  'long-multiturn': 70,
  code: 40,
  tables: 30,
  unicode: 40,
  emptyish: 25,
  repeated: 35,
  rapidfire: 60,
  single: 1,
  pair: 2,
  longsingle: 5,
  structured: 30,
  sentinel: 20,
};

let seed: StressSeed;
let server: Server;
let baseUrl = '';

const conv = (kind: StressKind) => seed.conversations.find((c) => c.kind === kind)!;
const memId = (n: number) => `${STRESS_PREFIX}mem-${String(n).padStart(3, '0')}`;

async function getJson(path: string): Promise<{ status: number; ms: number; bytes: number; body: any }> {
  const start = performance.now();
  const res = await fetch(`${baseUrl}${path}`);
  const text = await res.text();
  return { status: res.status, ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(text), body: text ? JSON.parse(text) : {} };
}

beforeAll(async () => {
  cleanupStressData();
  seed = seedStressData();
  console.info(`[stress] seeded ${seed.messages.length} msgs / ${seed.conversations.length} convs / ${seed.memories.length} memories / ${seed.tasks.length} tasks, ${seed.totalBytes} bytes, total=${seed.timings.totalMs}ms messages=${seed.timings.messagesMs}ms precis=${seed.timings.precisRefreshMs}ms memories=${seed.timings.memoriesMs}ms tasks=${seed.timings.tasksMs}ms`);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      server.keepAliveTimeout = 0;
      baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve();
    });
  });
}, 60_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupStressData();
});

describe('stress corpus seeding (db save/list)', () => {
  it('seeds 300+ messages across 10+ conversations with memories and tasks', () => {
    expect(seed.messages.length).toBeGreaterThanOrEqual(300);
    expect(seed.messages.length).toBe(358);
    expect(seed.conversations.length).toBeGreaterThanOrEqual(10);
    expect(seed.conversations.map((c) => c.kind).sort()).toEqual(Object.keys(EXPECTED_COUNTS).sort());
    for (const c of seed.conversations) expect(c.messages.length).toBe(EXPECTED_COUNTS[c.kind]);
    expect(seed.memories.length).toBe(36);
    expect(seed.tasks.length).toBe(12);
    expect(seed.totalChars).toBeGreaterThan(100_000);
    expect(seed.totalBytes).toBeGreaterThanOrEqual(seed.totalChars);
    expect(seed.timings.totalMs).toBeLessThan(10_000);
  });

  it('preserves per-conversation ordering and exact content round-trip', () => {
    for (const c of seed.conversations) {
      const stored = getMessages(c.id);
      expect(stored.map((m) => m.id)).toEqual(c.messages.map((m) => m.id));
      expect(stored.map((m) => m.content)).toEqual(c.messages.map((m) => m.content));
      expect(stored.map((m) => m.role)).toEqual(c.messages.map((m) => m.role));
      const times = stored.map((m) => m.createdAt);
      expect(times).toEqual([...times].sort());
    }
    // Rapid-fire: all 60 share one timestamp, insertion (rowid) order wins.
    const rapid = getMessages(conv('rapidfire').id);
    expect(new Set(rapid.map((m) => m.createdAt)).size).toBe(1);
    expect(rapid[41].content).toContain('tok-rapid-042');
  });

  it('round-trips code, tables, unicode/emoji, presentations and attachments', () => {
    const code = getMessages(conv('code').id);
    expect(code[0].content).toContain('```ts');
    expect(code[0].content).toContain('stress-file-1.ts');
    const tables = getMessages(conv('tables').id).filter((m) => m.presentation);
    expect(tables.length).toBe(15);
    expect(tables[0].presentation?.table?.headers).toEqual(['Name', 'Price', 'Rating']);
    expect(tables[0].presentation?.metrics?.[0].label).toBe('Sets compared');
    const uni = getMessages(conv('unicode').id);
    expect(uni.some((m) => m.content.includes('पुणे'))).toBe(true);
    expect(uni.some((m) => m.content.includes('用户'))).toBe(true);
    expect(uni.some((m) => m.content.includes('👨‍👩‍👧‍👦'))).toBe(true);
    const sentinel3 = getMessageById(`${STRESS_PREFIX}msg-sentinel-0003`);
    expect(sentinel3?.attachments?.[0].name).toBe('note.txt');
    const structured = getMessages(conv('structured').id).filter((m) => m.presentation?.actionItems);
    expect(structured.length).toBe(15);
    expect(structured[0].presentation?.actionItems?.length).toBeGreaterThanOrEqual(2);
  });

  it('tolerates empty-ish and very long messages without loss', () => {
    const emptyish = getMessages(conv('emptyish').id);
    expect(emptyish).toHaveLength(25);
    expect(emptyish.map((m) => m.content)).toContain('');
    expect(emptyish.map((m) => m.content)).toContain(' ');
    expect(emptyish.map((m) => m.content)).toContain('👍');
    const longsingle = getMessages(conv('longsingle').id);
    expect(longsingle[0].content.length).toBe(30_000);
    expect(longsingle[1].content.length).toBeGreaterThanOrEqual(10_000);
    expect(longsingle[1].content.startsWith('tok-longsingle-line-')).toBe(true);
  });

  it('has no cross-conversation leakage (db level)', () => {
    const { leaks, checked } = findLeakage(seed, getMessages);
    expect(checked).toBe(seed.messages.length);
    expect(leaks).toEqual([]);
    for (const c of seed.conversations) {
      if (c.kind === 'sentinel') continue;
      for (const m of getMessages(c.id)) expect(m.content).not.toContain('SENTINEL-ALPHA');
    }
    const sentinel = getMessages(conv('sentinel').id);
    sentinel.forEach((m, i) => expect(m.content).toContain(`SENTINEL-ALPHA-${i + 1}`));
  });

  it('keeps every précis bounded with exact message counts', () => {
    for (const c of seed.conversations) {
      const p = getSessionPrecis(c.id);
      expect(p, c.kind).not.toBeNull();
      expect(p!.messageCount).toBe(EXPECTED_COUNTS[c.kind]);
      expect(p!.bullets.length).toBeLessThanOrEqual(6);
      expect(p!.topics.length).toBeLessThanOrEqual(6);
      expect(p!.entities.length).toBeLessThanOrEqual(8);
      expect(p!.summary.length).toBeLessThanOrEqual(240);
    }
    const repeated = getSessionPrecis(conv('repeated').id)!;
    const lowered = repeated.bullets.map((b) => b.toLowerCase());
    expect(new Set(lowered).size).toBe(lowered.length);
    // Re-refreshing all 12 convs is fast once warm (cold JIT excluded by seed).
    const t = measureSync(() => seed.conversations.forEach((c) => getSessionPrecis(c.id)));
    expect(t.ms).toBeLessThan(2_000);
  });

  it('default saveMessage (non-skipPrecis) refreshes the précis', () => {
    const scratchId = `${STRESS_PREFIX}conv-scratch-default`;
    createConversation({ id: scratchId, title: 'Scratch default-save' });
    for (let i = 1; i <= 15; i += 1) {
      saveMessage(
        { id: `${STRESS_PREFIX}msg-scratch-def-${i}`, conversationId: scratchId, role: i % 2 ? 'user' : 'assistant', content: `Scratch default turn ${i} tok-scratch-def-${i}`, createdAt: new Date().toISOString() },
        { skipPrecis: true },
      );
    }
    expect(getSessionPrecis(scratchId)?.messageCount).toBe(0);
    saveMessage({ id: `${STRESS_PREFIX}msg-scratch-def-16`, conversationId: scratchId, role: 'assistant', content: 'Scratch final turn 16, I found it.', createdAt: new Date().toISOString() });
    const p = getSessionPrecis(scratchId);
    expect(p?.messageCount).toBe(16);
    expect(getMessages(scratchId)).toHaveLength(16);
  });

  it('is idempotent: reseeding the same prefix adds no duplicates', () => {
    const beforeIds = seed.conversations.map((c) => getMessages(c.id).map((m) => m.id));
    const again = seedStressData();
    expect(again.messages.map((m) => m.id)).toEqual(seed.messages.map((m) => m.id));
    seed.conversations.forEach((c, i) => {
      const stored = getMessages(c.id);
      expect(stored.map((m) => m.id)).toEqual(beforeIds[i]);
      expect(new Set(stored.map((m) => m.id)).size).toBe(stored.length);
    });
    expect(getMemories().filter((m) => m.id.startsWith(STRESS_PREFIX))).toHaveLength(36);
    expect(getScheduledTasks().filter((t) => t.id.startsWith(STRESS_PREFIX))).toHaveLength(12);
  });
});

describe('memory context at stress scale', () => {
  it('bounds prompt size, profile and precis index; excludes pending/rejected', () => {
    const ctx = buildAgentMemoryContext({ conversationId: conv('longsingle').id, query: 'tok-long-250 long paragraph filler schedules budgets', trackAccess: false });
    console.info(`[stress] memory-context prompt=${ctx.prompt.length} chars relevant=${ctx.relevant.length} precisIndex=${ctx.precisIndex.length}`);
    expect(ctx.prompt.length).toBeLessThanOrEqual(4_600);
    expect(ctx.profile.length).toBeLessThanOrEqual(16);
    expect(ctx.precisIndex.length).toBeLessThanOrEqual(5);
    expect(ctx.relevant.length).toBeLessThanOrEqual(24);
    expect(ctx.prompt).not.toContain('PENDINGONLY-77');
    expect(ctx.prompt).not.toContain('REJECTEDONLY-88');
    const empty = buildAgentMemoryContext({ conversationId: conv('emptyish').id, query: '', trackAccess: false });
    expect(empty.prompt.length).toBeLessThanOrEqual(4_600);
  });

  it('ranks a latin-token memory first for a matching query', () => {
    const hits = searchMemories('dark matte themes concise replies QUOKKA-pref-3', 5);
    expect(hits[0].id).toBe(memId(2));
    expect(hits.map((h) => h.id)).not.toContain(memId(7));
    expect(hits.map((h) => h.id)).not.toContain(memId(8));
  });

  it('bumps access stats when trackAccess defaults on', () => {
    const before = getMemories().find((m) => m.id === memId(1));
    const ctx = buildAgentMemoryContext({ conversationId: conv('long-multiturn').id, query: 'Stress Tester Pune' });
    expect(ctx.relevant.some((m) => m.id === memId(1))).toBe(true);
    const after = getMemories().find((m) => m.id === memId(1));
    expect((after?.accessCount ?? 0)).toBeGreaterThan(before?.accessCount ?? 0);
    expect(after?.lastAccessedAt).toBeTruthy();
  });
});

describe('dream evidence, goals and inbox at stress scale', () => {
  it('builds bounded, sensitive-free dream evidence fast', () => {
    const input = buildDreamEvidenceInput(seed);
    const t = measureSync(() => buildDreamEvidence(input));
    console.info(`[stress] dream snapshot=${t.value.snapshot.length} chars in ${t.ms}ms stats=${JSON.stringify(t.value.stats)}`);
    expect(t.ms).toBeLessThan(2_000);
    expect(t.value.snapshot.length).toBeLessThanOrEqual(12_000);
    // memoriesScanned is 3, not 24: containsSensitiveMemory's SECRET_LINE_RE
    // (server/memoryEngine.ts:90) flags any memory containing the bare word
    // "token", which most stress memories do — see slice bug report.
    expect(t.value.stats).toEqual({ precisScanned: 12, memoriesScanned: 3, openLoops: 6, interruptedTasks: 1, scheduledRuns: 24 });
    expect(t.value.snapshot).not.toContain('sk-STRESSFAKE');
    expect(t.value.snapshot).toContain('quiet morning briefings');
    expect(buildDreamEvidence(input, { maxChars: 500 }).snapshot.length).toBeLessThanOrEqual(500);
  });

  it('derives deduped open loops and caps the inbox at MAX_PENDING_INBOX', () => {
    const probe = probeGoalsAndInbox(seed);
    const normalized = probe.derived.map((d) => d.title.toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!?,;:]+$/, ''));
    expect(new Set(normalized).size).toBe(probe.derived.length);
    expect(normalized).toContain('book flights to pune');
    expect(normalized).toContain('send invoice 42');
    expect(probe.derived.every((d) => !d.title.includes('sk-'))).toBe(true);
    expect(probe.derived.find((d) => d.title === 'Review passport renewal')?.state).toBe('done');
    expect(probe.merge1).toEqual({ added: 6, updated: 0 });
    expect(probe.merge2).toEqual({ added: 0, updated: 0 });
    expect(probe.goalsStore.listLoops('open')).toHaveLength(5);
    expect(probe.inboxPending).toBe(MAX_PENDING_INBOX);
    expect(probe.inboxAdded + probe.inboxRejected).toBe(28);
    const pending = probe.inboxStore.listPending();
    expect(pending).toHaveLength(MAX_PENDING_INBOX);
    const priorities = pending.map((p) => p.priority);
    expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
    expect(pending[0].title).toContain('tok-task-');
  });
});

describe('HTTP listings at stress scale (SSE-less, ephemeral port)', () => {
  it('lists conversations/messages/tasks/memories bounded and fast', async () => {
    const convs = await getJson('/api/conversations?includeProjects=1');
    console.info(`[stress] GET /api/conversations ${convs.ms}ms ${convs.bytes} bytes`);
    expect(convs.status).toBe(200);
    expect(convs.ms).toBeLessThan(5_000);
    const ids = convs.body.conversations.map((c: any) => c.id);
    for (const c of seed.conversations) expect(ids).toContain(c.id);

    const long = await getJson(`/api/conversations/${conv('long-multiturn').id}/messages`);
    console.info(`[stress] GET long messages ${long.ms}ms ${long.bytes} bytes`);
    expect(long.status).toBe(200);
    expect(long.ms).toBeLessThan(5_000);
    expect(long.bytes).toBeLessThan(500_000);
    expect(long.body.messages.map((m: any) => m.id)).toEqual(conv('long-multiturn').messages.map((m) => m.id));

    const rapid = await getJson(`/api/conversations/${conv('rapidfire').id}/messages`);
    expect(rapid.body.messages.map((m: any) => m.id)).toEqual(conv('rapidfire').messages.map((m) => m.id));

    const tasks = await getJson('/api/scheduled-tasks');
    expect(tasks.status).toBe(200);
    const stressTasks = tasks.body.tasks.filter((t: any) => String(t.id).startsWith(STRESS_PREFIX));
    expect(stressTasks).toHaveLength(12);
    expect(stressTasks.filter((t: any) => !t.enabled)).toHaveLength(3);

    const mems = await getJson('/api/memory');
    console.info(`[stress] GET /api/memory ${mems.ms}ms ${mems.bytes} bytes count=${mems.body.memories.length}`);
    expect(mems.status).toBe(200);
    expect(mems.body.memories.filter((m: any) => String(m.id).startsWith(STRESS_PREFIX))).toHaveLength(36);

    const boot = await getJson('/api/bootstrap');
    expect(boot.status).toBe(200);
    expect(boot.body.memories.filter((m: any) => String(m.id).startsWith(STRESS_PREFIX))).toHaveLength(36);
    expect(boot.body.scheduledTasks.filter((t: any) => String(t.id).startsWith(STRESS_PREFIX))).toHaveLength(12);

    const listT = measureSync(() => listConversations(true));
    console.info(`[stress] listConversations(true) ${listT.ms}ms convs=${listT.value.length}`);
    expect(listT.ms).toBeLessThan(5_000);
  });

  it('search and recall stay inside their conversation and bounded', async () => {
    const search = await getJson('/api/search?q=SENTINEL-ALPHA-7');
    expect(search.status).toBe(200);
    expect(search.body.messages.length).toBeGreaterThanOrEqual(1);
    expect(search.body.messages.length).toBeLessThanOrEqual(30);
    expect([...new Set(search.body.messages.map((m: any) => m.conversationId))]).toEqual([conv('sentinel').id]);

    const precis = await getJson(`/api/conversations/${conv('long-multiturn').id}/precis`);
    expect(precis.status).toBe(200);
    expect(precis.body.precis.messageCount).toBe(70);

    const recallRes = await fetch(`${baseUrl}/api/conversations/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'SENTINEL-ALPHA-7' }),
    });
    const recall = await recallRes.json();
    expect(recallRes.status).toBe(200);
    expect(recall.sessions[0].conversationId).toBe(conv('sentinel').id);
    for (const s of recall.sessions) for (const m of s.matchedMessages) expect(m.content.length).toBeLessThanOrEqual(1200);

    const ctx = await getJson(`/api/memory/context?conversationId=${conv('long-multiturn').id}&q=tok-long-250`);
    expect(ctx.status).toBe(200);
    expect(ctx.body.prompt.length).toBeLessThanOrEqual(4_600);
    expect(ctx.body.relevant.every((m: any) => m.status === 'accepted')).toBe(true);
  });
});

// --- Known out-of-slice bugs (reproduced at stress scale; see slice report) ---

describe('known bugs reproduced by the stress harness', () => {
  // server/memoryRetrieval.ts tokenize() strips [^a-z0-9], so Devanagari-only
  // queries produce zero tokens: search falls back to recency/importance and
  // recall falls back to "most recent chats", returning unrelated sessions.
  it.fails('unicode memory search finds the unicode memory', async () => {
    const hits = searchMemories('उपयोगकर्ता पुणे मराठी पसंद करता', 5);
    expect(hits.map((h) => h.id)).toContain(memId(4));
    const recalled = recallSessionMessages({ query: 'उपयोगकर्ता पुणे मराठी' });
    expect(recalled.map((s) => s.conversationId)).toContain(conv('unicode').id);
  });

  // server/db.ts saveMessage ON CONFLICT updates content/updatedAt/presentation/
  // toolRuns/readAt/metadata only: re-saving an id under a different
  // conversationId/role silently keeps the original conversation and role.
  it.fails('re-saving a message id under another conversation moves it', () => {
    const convA = `${STRESS_PREFIX}conv-scratch-a`;
    const convB = `${STRESS_PREFIX}conv-scratch-b`;
    createConversation({ id: convA, title: 'Scratch A' });
    createConversation({ id: convB, title: 'Scratch B' });
    const id = `${STRESS_PREFIX}msg-scratch-1`;
    const at = new Date().toISOString();
    saveMessage({ id, conversationId: convA, role: 'user', content: 'scratch v1', createdAt: at }, { skipPrecis: true });
    saveMessage({ id, conversationId: convB, role: 'assistant', content: 'scratch v2', createdAt: at }, { skipPrecis: true });
    expect(getMessageById(id)?.conversationId).toBe(convB);
    expect(getMessageById(id)?.role).toBe('assistant');
    expect(getMessages(convB).map((m) => m.id)).toContain(id);
    expect(getMessages(convA).map((m) => m.id)).not.toContain(id);
  });

  // server/memoryContext.ts buildAgentMemoryContext/searchMemories (and
  // memoryRetrieval.rankMemories) never filter containsSensitiveMemory, so an
  // accepted memory containing a secret-shaped string is searched and injected.
  it.fails('sensitive accepted memory is excluded from search and agent context', () => {
    const hits = searchMemories('debug staging key', 5);
    expect(hits[0].content).not.toContain('sk-STRESSFAKE');
    const ctx = buildAgentMemoryContext({ query: 'debug staging key', trackAccess: false });
    expect(ctx.prompt).not.toContain('sk-STRESSFAKE');
  });

  // server/index.ts GET /api/search interpolates q into a LIKE pattern
  // unescaped, so q='%' acts as a wildcard and returns the LIMIT=30 cap.
  it.fails('search escapes LIKE wildcards in the query', async () => {
    const res = await getJson(`/api/search?q=${encodeURIComponent('%')}`);
    expect(res.body.messages.length).toBeLessThan(30);
  });
});