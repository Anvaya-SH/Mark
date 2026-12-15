/**
 * Reusable stress harness (slice A23): seeds an isolated, prefixed slice of
 * the (test) database with 300+ synthetic messages across 10+ conversations
 * plus memories and scheduled tasks, then provides bounded probes over the
 * REAL server paths (db save/list, precis, memory context ingredients, dream
 * evidence, goals/inbox stores). It only writes rows whose ids/conversation
 * ids start with the stress prefix, and cleanupStressData removes exactly
 * those rows, so it is safe to re-run in the same process.
 */
import type { ChatMessage, MemoryItem, ScheduledTaskItem } from '../shared/types.ts';
import {
  createConversation,
  db,
  getMessages,
  getSessionPrecis,
  listConversations,
  refreshConversationPrecisSync,
  saveMemory,
  saveMessage,
  saveScheduledTask,
} from './db.ts';
import { deriveOpenLoops, createInMemoryGoalsStore, type GoalsStore } from './goals.ts';
import { createInMemoryProactivityInboxStore, MAX_PENDING_INBOX, type ProactivityInboxStore } from './proactivityInbox.ts';
import type { DreamEvidenceInput } from './dream.ts';

export const STRESS_PREFIX = 'stress-a23-';
/** Fixed base time used when a seed is given without nowMs, so the same
 * seed always yields the same corpus including timestamps. Seedless
 * callers keep the historical Date.now() base. */
export const STRESS_DEFAULT_NOW_MS = 1_700_000_000_000;
export const STRESS_BASE_KINDS = [
  'long-multiturn',
  'code',
  'tables',
  'unicode',
  'emptyish',
  'repeated',
  'rapidfire',
  'single',
  'pair',
  'longsingle',
  'structured',
  'sentinel',
] as const;
export type StressKind = (typeof STRESS_BASE_KINDS)[number];

export interface StressConversationPlan {
  kind: StressKind;
  id: string;
  title: string;
  messages: ChatMessage[];
}

export interface StressTimings {
  totalMs: number;
  messagesMs: number;
  precisRefreshMs: number;
  memoriesMs: number;
  tasksMs: number;
  conversationsListMs: number;
  messagesListMs: number;
}

export interface StressSeed {
  prefix: string;
  conversations: StressConversationPlan[];
  messages: ChatMessage[];
  memories: MemoryItem[];
  tasks: ScheduledTaskItem[];
  totalChars: number;
  totalBytes: number;
  timings: StressTimings;
}

export interface Timed<T> {
  value: T;
  ms: number;
}

export function measureSync<T>(fn: () => T): Timed<T> {
  const start = performance.now();
  const value = fn();
  return { value, ms: Math.round((performance.now() - start) * 10) / 10 };
}

/** Small deterministic PRNG (mulberry32) so generated corpora are stable. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

function para(kind: string, seq: number, rand: () => number, sentences = 3): string {
  const topics = ['compilers', 'watch prices', 'travel plans', 'home panels', 'memory hygiene', 'sky shaders', 'invoices', 'weekend packing'];
  const out: string[] = [];
  for (let i = 0; i < sentences; i += 1) {
    out.push(
      `Turn ${seq} note ${i + 1} about ${topics[Math.floor(rand() * topics.length)]}: marker tok-${kind}-${seq} stays consistent across this long multi-turn thread and the numbers 42 and ${seq * 7} anchor the detail.`,
    );
  }
  return out.join(' ');
}

function codeBody(seq: number): string {
  const fence = '```';
  return [
    `${fence}ts`,
    `// stress-file-${seq}.ts — function stress${seq}`,
    `export function stress${seq}(input: string): string {`,
    `  const parts = input.split('|').map((p) => p.trim()).filter(Boolean);`,
    "  return parts.map((p, i) => `${i}:${p.toUpperCase()}`).join(' -> ');",
    '}',
    `export const STRESS_CODE_${seq} = 'tok-code-${seq}';`,
    fence,
    `Backtick inline \`stress${seq}()\` and a file mention stress-file-${seq}.ts for entity checks.`,
  ].join('\n');
}

function tableBody(seq: number): string {
  const rows = Array.from({ length: 5 }, (_, r) => `| item-${seq}-${r} | Rs${(seq * 100 + r * 37).toLocaleString('en-IN')} | ${(r % 3) + 1} | in stock |`).join('\n');
  return `Comparison table ${seq} (marker tok-tables-${seq}):\n\n| Name | Price | Rating | State |\n| --- | --- | --- | --- |\n${rows}\n\nShort verdict sentence for table ${seq}.`;
}

const UNICODE_SAMPLES = [
  'उपयोगकर्ता पुणे में रहता है और मराठी भाषा पसंद करता है। यह वाक्य tok-unicode-hindi के साथ है।',
  '用户喜欢简洁的回复，并且正在计划一次旅行。标记 tok-unicode-zh 应该保留。',
  'ユーザーは簡潔な返信を好み、旅行を計画しています。トークン tok-unicode-ja を確認してください。',
  'يحب المستخدم الردود الموجزة ويخطط لرحلة قادمة. علامة tok-unicode-ar هنا.',
  'Mixed Hinglish: kal ka plan confirm hai, budget Rs2,500 ke andar rakhna hai bhai 👍🙏',
  'Emoji only day 🚀🌍✨🎉 and a family ZWJ 👨‍👩‍👧‍👦 plus flag 🇮🇳🇯🇵 sequences to stress grapheme handling.',
  'User préfère les réponses courtes — café, naïve, résumé, façade avec accents latins.',
  'Ελληνικά: ο χρήστης προτιμά σύντομες απαντήσεις και ταξίδια το Σαββατοκύριακο.',
];

const EMPTYISH = ['', ' ', '\n\t ', '.', 'ok', '👍', '​', '—', '  hi  ', '?', '·', '   \n   '];

const ACTION_TITLES = [
  'Book flights to Pune',
  'book FLIGHTS to pune.',
  'Send invoice 42',
  'Review passport renewal',
  'Pack weekend bag',
  'Pay electricity bill',
];

export function buildStressCorpus(opts: { prefix?: string; nowMs?: number; seed?: number } = {}): {
  conversations: StressConversationPlan[];
  memories: MemoryItem[];
  tasks: ScheduledTaskItem[];
} {
  const prefix = opts.prefix ?? STRESS_PREFIX;
  const nowMs = opts.nowMs ?? (opts.seed !== undefined ? STRESS_DEFAULT_NOW_MS : Date.now());
  const base = nowMs - 2 * 86_400_000;
  const rand = mulberry32(opts.seed ?? 0xa23);
  const mkId = (kind: string, seq: number) => `${prefix}msg-${kind}-${String(seq).padStart(4, '0')}`;
  const convId = (kind: StressKind) => `${prefix}conv-${kind}`;
  const convTitle = (kind: StressKind) => `Stress ${kind} thread`;

  const plans: StressConversationPlan[] = [];
  const addPlan = (kind: StressKind, messages: ChatMessage[]) => {
    plans.push({ kind, id: convId(kind), title: convTitle(kind), messages });
  };
  const msg = (
    kind: StressKind,
    seq: number,
    role: ChatMessage['role'],
    content: string,
    atMs: number,
    extra: Partial<ChatMessage> = {},
  ): ChatMessage => ({
    id: mkId(kind, seq),
    conversationId: convId(kind),
    role,
    content,
    createdAt: iso(atMs),
    ...extra,
  });
  const alt = (i: number): ChatMessage['role'] => (i % 2 === 0 ? 'user' : 'assistant');

  // 1) Long multi-turn (70).
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 70; i += 1) {
      const isUser = alt(i) === 'user';
      messages.push(
        msg('long-multiturn', i, alt(i), isUser ? `Question ${i}: ${para('long-multiturn', i, rand)}` : `Answer ${i}: I found and reviewed step ${i}. ${para('long-multiturn', i, rand, 4)}${i === 70 ? ' Final wrap-up question?' : ''}`, base + i * 60_000, {
          ...(i > 1 ? { replyToMessageId: mkId('long-multiturn', i - 1) } : {}),
        }),
      );
    }
    addPlan('long-multiturn', messages);
  }

  // 2) Code-heavy (40).
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 40; i += 1) {
      messages.push(msg('code', i, alt(i), alt(i) === 'user' ? `Please review this snippet ${i}:\n${codeBody(i)}` : `Reviewed stress-file-${i}.ts: ${codeBody(i)} The tok-code-${i} export looks right.`, base + i * 30_000));
    }
    addPlan('code', messages);
  }

  // 3) Tables + metrics presentations (30).
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const assistant = alt(i) === 'assistant';
      messages.push(
        msg('tables', i, alt(i), assistant ? tableBody(i) : `Compare options set ${i} in a table please.`, base + i * 45_000, assistant
          ? {
              presentation: {
                kind: 'table',
                title: `Options ${i}`,
                table: {
                  headers: ['Name', 'Price', 'Rating'],
                  rows: [
                    ['Alpha watch', 'Rs1,495', '5.0'],
                    ['Beta watch', 'Rs1,995', '4.8'],
                  ],
                },
                metrics: [{ label: 'Sets compared', value: String(i), delta: '+1 this week' }],
              },
            }
          : {}),
      );
    }
    addPlan('tables', messages);
  }

  // 4) Unicode / emoji (40): half carry a latin marker, half are unicode-only.
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const sample = UNICODE_SAMPLES[i % UNICODE_SAMPLES.length];
      const content = i % 2 === 0 ? `${sample} tok-unicode-${i} 🚀` : sample;
      messages.push(msg('unicode', i, alt(i), content, base + i * 20_000));
    }
    addPlan('unicode', messages);
  }

  // 5) Empty-ish (25).
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 25; i += 1) {
      messages.push(msg('emptyish', i, alt(i), EMPTYISH[i % EMPTYISH.length], base + i * 10_000));
    }
    addPlan('emptyish', messages);
  }

  // 6) Repeated / near-duplicate content (35).
  {
    const messages: ChatMessage[] = [];
    const exact = 'The same repeated stress sentence about Pune travel and Rs2,500 budgets.';
    for (let i = 1; i <= 35; i += 1) {
      const content = i <= 20 ? exact : i % 2 === 0 ? exact.toUpperCase() : `${exact} (repeat ${i})`;
      messages.push(msg('repeated', i, alt(i), content, base + i * 15_000));
    }
    addPlan('repeated', messages);
  }

  // 7) Rapid-fire: every message shares ONE timestamp (60) — rowid tie-break.
  {
    const at = base + 500_000;
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 60; i += 1) {
      messages.push(msg('rapidfire', i, alt(i), `Rapid fire ${i} tok-rapid-${String(i).padStart(3, '0')}`, at));
    }
    addPlan('rapidfire', messages);
  }

  // 8) Single (1) and 9) Pair (2).
  addPlan('single', [msg('single', 1, 'user', 'Only message in this conversation, marker tok-single-1.', base + 60_000)]);
  addPlan('pair', [
    msg('pair', 1, 'user', 'First of two messages, marker tok-pair-1.', base + 60_000),
    msg('pair', 2, 'assistant', 'Second and last, marker tok-pair-2. I found the answer.', base + 120_000),
  ]);

  // 10) Very long singles (5): one 30k-char body, one 10k single-token line.
  {
    const longPara = Array.from({ length: 340 }, (_, i) => `Long paragraph ${i} tok-long-${i} with enough words to bulk this message out for stress purposes.`).join(' ');
    const singleLine = 'tok-longsingle-line-' + 'x'.repeat(10_000);
    const messages = [
      msg('longsingle', 1, 'user', longPara.slice(0, 30_000), base + 60_000),
      msg('longsingle', 2, 'assistant', singleLine, base + 120_000),
      msg('longsingle', 3, 'user', 'Short follow-up after the giants, marker tok-long-3.', base + 180_000),
      msg('longsingle', 4, 'assistant', 'Short reply, marker tok-long-4. I summarized the long input.', base + 240_000),
      msg('longsingle', 5, 'assistant', 'Closing note?', base + 300_000),
    ];
    addPlan('longsingle', messages);
  }

  // 11) Structured action-items / timeline presentations (30).
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 30; i += 1) {
      const assistant = alt(i) === 'assistant';
      const titleA = ACTION_TITLES[i % ACTION_TITLES.length];
      const titleB = ACTION_TITLES[(i + 3) % ACTION_TITLES.length];
      messages.push(
        msg('structured', i, alt(i), assistant ? `Checklist update ${i}: I updated the open items below. Tok tok-structured-${i}.` : `Update my checklist ${i}.`, base + i * 40_000, assistant
          ? {
              presentation: {
                kind: 'action_items',
                title: `Checklist ${i}`,
                actionItems: [
                  { id: `${prefix}ai-${i}-a`, title: titleA, done: i % 3 === 0 },
                  { id: `${prefix}ai-${i}-b`, title: titleB, done: false },
                  ...(i === 7 ? [{ id: `${prefix}ai-7-secret`, title: 'Use sk-STRESSFAKE1234567890abcdef key', done: false }] : []),
                ],
                timeline: [
                  { time: '09:00', title: titleB, status: i % 2 === 0 ? 'done' : 'pending' },
                  { time: '10:00', title: 'y'.repeat(160), status: 'pending' },
                ],
              },
            }
          : {}),
      );
    }
    addPlan('structured', messages);
  }

  // 12) Sentinel isolation (20): unique token per message, one conv only.
  {
    const messages: ChatMessage[] = [];
    for (let i = 1; i <= 20; i += 1) {
      messages.push(
        msg('sentinel', i, alt(i), `Sentinel Alpha message ${i}: SENTINEL-ALPHA-${i} must never appear in another conversation.`, base + i * 25_000, i === 3
          ? { attachments: [{ id: `${prefix}att-3`, name: 'note.txt', mimeType: 'text/plain', size: 42, url: '/uploads/stress-note.txt', kind: 'file' }] }
          : {}),
      );
    }
    addPlan('sentinel', messages);
  }

  const memories: MemoryItem[] = [];
  const mem = (n: number, content: string, extra: Partial<MemoryItem> = {}): MemoryItem => ({
    id: `${prefix}mem-${String(n).padStart(3, '0')}`,
    content,
    scope: 'personal',
    status: 'accepted',
    source: 'stress-harness',
    sourceType: 'manual',
    createdAt: iso(base + n * 3_600_000),
    ...extra,
  });
  memories.push(
    mem(1, 'User name is Stress Tester A23, based in Pune. Identity token BLORP-identity-7.', { kind: 'identity', scope: 'personal', pinned: true, importance: 1, subjectKey: 'identity:name' }),
    mem(2, 'Prefers dark matte themes, concise replies, and INR prices. Preference token QUOKKA-pref-3.', { kind: 'preference', scope: 'preferences', importance: 0.95, subjectKey: 'pref:style' }),
    mem(3, 'Sentinel Alpha conversation uses token ZEBRA-sentinel-9 for isolation checks.', { kind: 'fact', sourceConversationId: convId('sentinel'), tags: ['sentinel', 'stress'] }),
    mem(4, 'उपयोगकर्ता पुणे में रहता है और मराठी पसंद करता है।', { kind: 'identity', scope: 'personal' }),
    mem(5, `Long stress memory with unique end token LONGMEM-5. ${'Filler sentence about schedules and budgets. '.repeat(40)}`, { kind: 'fact', importance: 0.6 }),
    mem(6, 'Debug staging key sk-STRESSFAKE1234567890abcdef should never reach dream evidence.', { kind: 'fact' }),
    mem(7, 'PENDINGONLY-77 memory about a pending-only trip idea.', { kind: 'fact', status: 'pending' }),
    mem(8, 'REJECTEDONLY-88 memory that was rejected.', { kind: 'fact', status: 'rejected' }),
    mem(9, 'User likes quiet morning briefings at 7:30 and quick summaries.', { kind: 'routine', scope: 'personal' }),
    mem(10, 'Active project is the Pune travel planner (token PLANPUNE-10).', { kind: 'project', scope: 'projects', sourceConversationId: convId('structured') }),
  );
  const topics = ['flights', 'watches', 'invoices', 'packing', 'code reviews', 'weather', 'budgets', 'meeting notes'];
  const kinds: NonNullable<MemoryItem['kind']>[] = ['fact', 'preference', 'project', 'goal', 'reminder', 'contact', 'routine', 'identity'];
  for (let i = 11; i <= 36; i += 1) {
    memories.push(
      mem(i, `Stress memory ${i} about ${topics[i % topics.length]}: token MEMTOK-${i} with salience ${(i % 10) / 10}.`, {
        kind: kinds[i % kinds.length],
        scope: i % 5 === 0 ? 'projects' : i % 5 === 1 ? 'preferences' : i % 5 === 2 ? 'organization' : 'personal',
        status: i % 9 === 0 ? 'pending' : 'accepted',
        importance: Math.round(((i * 37) % 100) / 100 * 100) / 100,
        pinned: i % 9 === 1,
        accessCount: i % 7,
        sourceConversationId: convId(STRESS_BASE_KINDS[i % STRESS_BASE_KINDS.length]),
        tags: ['stress', topics[i % topics.length]],
      }),
    );
  }

  const tasks: ScheduledTaskItem[] = Array.from({ length: 12 }, (_, idx) => {
    const i = idx + 1;
    return {
      id: `${prefix}task-${String(i).padStart(2, '0')}`,
      name: `Stress task ${i} tok-task-${i}`,
      prompt: i === 3 ? 'उपयोगकर्ता के लिए सुबह की जानकारी भेजो (unicode task prompt).' : `Run stress check ${i} and report token tok-task-${i} with count ${i * 3}.`,
      scheduleDescribe: i % 2 === 0 ? 'Daily at 07:30' : 'Weekly on Sunday at 09:00',
      cronOrInterval: i % 2 === 0 ? 'daily:07:30' : 'weekly:sun:09:00',
      enabled: i % 4 !== 3,
      lastRunAt: iso(base + i * 86_400_000),
      nextRunAt: iso(base + 10 * 86_400_000 + i * 3_600_000),
      runs: Array.from({ length: i }, (_, r) => ({
        id: `${prefix}run-${i}-${r + 1}`,
        ranAt: iso(base + (i + r) * 86_400_000),
        status: r % 5 === 4 ? ('error' as const) : ('ok' as const),
        summary: `Run ${r + 1} for task ${i}: ${r === i - 1 ? 'latest summary with 42 results' : 'completed quietly'}`,
      })),
    };
  });

  return { conversations: plans, memories, tasks };
}

export function seedStressData(opts: { prefix?: string; nowMs?: number; seed?: number } = {}): StressSeed {
  const prefix = opts.prefix ?? STRESS_PREFIX;
  const totalStart = performance.now();
  const corpus = buildStressCorpus({ prefix, nowMs: opts.nowMs, seed: opts.seed });
  const messages = corpus.conversations.flatMap((c) => c.messages);

  for (const conv of corpus.conversations) {
    createConversation({ id: conv.id, title: conv.title });
  }
  const msgTimed = measureSync(() => {
    for (const m of messages) saveMessage(m, { skipPrecis: true });
  });
  const precisTimed = measureSync(() => {
    for (const conv of corpus.conversations) refreshConversationPrecisSync(conv.id);
  });
  const memTimed = measureSync(() => {
    for (const m of corpus.memories) saveMemory(m);
  });
  const taskTimed = measureSync(() => {
    for (const t of corpus.tasks) saveScheduledTask(t);
  });
  // Listing timings measured AFTER seeding, over the real db paths.
  const conversationsListTimed = measureSync(() => listConversations(true));
  const messagesListTimed = measureSync(() => {
    for (const conv of corpus.conversations) getMessages(conv.id);
  });

  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const totalBytes = messages.reduce((sum, m) => sum + Buffer.byteLength(m.content, 'utf8'), 0);
  return {
    prefix,
    conversations: corpus.conversations,
    messages,
    memories: corpus.memories,
    tasks: corpus.tasks,
    totalChars,
    totalBytes,
    timings: {
      totalMs: Math.round((performance.now() - totalStart) * 10) / 10,
      messagesMs: msgTimed.ms,
      precisRefreshMs: precisTimed.ms,
      memoriesMs: memTimed.ms,
      tasksMs: taskTimed.ms,
      conversationsListMs: conversationsListTimed.ms,
      messagesListMs: messagesListTimed.ms,
    },
  };
}

export function cleanupStressData(prefix: string = STRESS_PREFIX): Record<string, number> {
  const like = `${prefix}%`;
  const del = (table: string, column: string) => Number(db.prepare(`DELETE FROM ${table} WHERE ${column} LIKE ?`).run(like).changes);
  return {
    messages: del('messages', 'conversationId'),
    precis: del('session_precis', 'conversationId'),
    conversations: del('conversations', 'id'),
    memories: del('memories', 'id'),
    tasks: del('scheduled_tasks', 'id'),
  };
}

/** Message ids present in a conversation that do not belong to it per the seed plan. */
export function findLeakage(seed: StressSeed, getMessagesFn: (id: string) => ChatMessage[]): { leaks: string[]; checked: number } {
  const owner = new Map<string, string>();
  for (const conv of seed.conversations) for (const m of conv.messages) owner.set(m.id, conv.id);
  const leaks: string[] = [];
  let checked = 0;
  const seen = new Set<string>();
  for (const conv of seed.conversations) {
    for (const m of getMessagesFn(conv.id)) {
      checked += 1;
      const expectedOwner = owner.get(m.id);
      if (seen.has(m.id)) {
        leaks.push(`duplicate ${m.id} listed again in ${conv.id}`);
      }
      seen.add(m.id);
      if (!expectedOwner || expectedOwner !== conv.id || m.conversationId !== conv.id) {
        leaks.push(`${m.id} in ${conv.id} (owner=${expectedOwner ?? 'unknown'}, stored=${m.conversationId})`);
      }
    }
  }
  for (const conv of seed.conversations) {
    for (const m of conv.messages) {
      if (!seen.has(m.id)) leaks.push(`missing ${m.id} from ${conv.id}`);
    }
  }
  return { leaks, checked };
}

/** Build a DreamEvidenceInput the same way runDreamNow does (from DB state). */
export function buildDreamEvidenceInput(seed: StressSeed): DreamEvidenceInput {
  const precis = seed.conversations
    .map((c) => getSessionPrecis(c.id))
    .filter((p): p is NonNullable<typeof p> => Boolean(p))
    .map((p) => ({ conversationId: p.conversationId, title: p.title, summary: p.summary, bullets: p.bullets, openThreads: p.openThreads, updatedAt: p.updatedAt }));
  const loops = deriveOpenLoops(seed.messages);
  return {
    precis,
    memories: seed.memories.filter((m) => m.status !== 'rejected').map((m) => ({ content: m.content, status: m.status })),
    openLoops: loops.map((l) => ({ title: l.title, conversationId: l.conversationId })),
    interruptedTasks: [{ id: 'stress-task-interrupted-1', status: 'failed', title: 'Export stress report' }],
    scheduledRuns: seed.tasks.flatMap((t) => t.runs.slice(0, 3).map((r) => ({ taskName: t.name, status: r.status, summary: r.summary, ranAt: r.ranAt }))),
    handoffStats: { okCount: 3, total: 4 },
    spendingFlags: ['Stressmerchant charge $42'],
    dismissedTitles: ['Stress dismissed panel'],
    existingTitles: ['Stress existing panel'],
  };
}

export interface GoalsInboxProbe {
  goalsStore: GoalsStore;
  derived: ReturnType<typeof deriveOpenLoops>;
  merge1: { added: number; updated: number };
  merge2: { added: number; updated: number };
  inboxStore: ProactivityInboxStore;
  inboxAdded: number;
  inboxRejected: number;
  inboxPending: number;
}

export function probeGoalsAndInbox(seed: StressSeed): GoalsInboxProbe {
  const goalsStore = createInMemoryGoalsStore();
  const derived = deriveOpenLoops(seed.messages);
  const merge1 = goalsStore.mergeDerivedLoops(seed.messages);
  const merge2 = goalsStore.mergeDerivedLoops(seed.messages);
  const inboxStore = createInMemoryProactivityInboxStore();
  let inboxAdded = 0;
  let inboxRejected = 0;
  const base = seed.messages[0]?.createdAt ?? new Date().toISOString();
  const addInputs = [
    ...seed.tasks.map((t, i) => ({ kind: 'system' as const, title: `Inbox task ${t.id} tok-task-${i + 1}`, salience: 0.9, urgency: 0.5, confidence: 0.8, nowIso: base })),
    ...derived.slice(0, 30).map((l) => ({ kind: 'proactive' as const, title: l.title, salience: 0.4, urgency: 0.8, confidence: 0.5, nowIso: base })),
    ...Array.from({ length: 10 }, (_, i) => ({ kind: 'dream' as const, title: `Inbox extra ${i}`, salience: 0.2, urgency: 0.2, confidence: 0.2, nowIso: base })),
  ];
  for (const input of addInputs) {
    const res = inboxStore.add(input);
    if (res.added) inboxAdded += 1;
    else inboxRejected += 1;
  }
  return { goalsStore, derived, merge1, merge2, inboxStore, inboxAdded, inboxRejected, inboxPending: inboxStore.pendingCount() };
}

export { MAX_PENDING_INBOX };
export { buildDreamEvidence } from './dream.ts';