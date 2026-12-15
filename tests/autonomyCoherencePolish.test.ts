import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryNotificationStore,
  createKvNotificationStore,
  MAX_NOTIFICATIONS,
  type NotificationKv,
} from '../server/notifications.ts';
import {
  buildBriefingPreamble,
  createInMemoryDreamBriefingStore,
  createKvDreamBriefingStore,
  MAX_BRIEFING_TITLE_CHARS,
  MAX_PENDING_BRIEFING_ITEMS,
  type BriefingItem,
} from '../server/dreamBriefing.ts';
import {
  createInMemoryProactivityInboxStore,
  MAX_PENDING_INBOX,
  computePriority,
  type InboxItem,
} from '../server/proactivityInbox.ts';
import {
  createInMemoryGoalsStore,
  createKvGoalsStore,
  type GoalsKv,
} from '../server/goals.ts';
import {
  buildDreamEvidence,
  MAX_BRIEFING_BULLETS,
  MAX_DREAM_MEMORY_CANDIDATES,
  MAX_DREAM_PANELS,
  MAX_DREAM_SKILL_PROPOSALS,
  validateDreamPlan,
  type DreamPlan,
} from '../server/dream.ts';
import { saveMailMessage } from '../server/db.ts';
import {
  dreamBriefingStore,
  dreamRunStore,
  getAutonomySettings,
  inboxStore,
  notificationStore,
  runAutonomyTick,
  runDreamNow,
  updateAutonomySettings,
} from '../server/autonomyStores.ts';

const T0 = new Date('2026-12-14T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0.getTime() + offsetMs).toISOString();

function fakeNotificationKv(initial: Record<string, unknown> = {}) {
  const backing = new Map<string, unknown>(Object.entries(initial));
  const kv: NotificationKv = {
    get: (key: string) => (backing.has(key) ? structuredClone(backing.get(key)) : null),
    set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
  };
  return { kv, backing };
}

function fakeBriefingKv(initial: Record<string, unknown> = {}) {
  const backing = new Map<string, unknown>(Object.entries(initial));
  return {
    backing,
    get: (key: string) => backing.get(key) ?? null,
    set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
  };
}

describe('notifications: coalescing correctness', () => {
  it('does not coalesce backwards into a future-dated anchor (negative delta)', () => {
    const store = createInMemoryNotificationStore();
    const future = store.push({ kind: 'system', title: 'Future', conversationId: 'c1', nowIso: iso(20_000) });
    const past = store.push({ kind: 'system', title: 'Past', conversationId: 'c1', nowIso: iso(0) });
    expect(past.id).not.toBe(future.id);
    expect(past.count).toBe(1);
    expect(store.list()).toHaveLength(2);
    expect(store.list()[0].id).toBe(past.id);
  });

  it('dedupeKey coalesces the same event across time and intervening records', () => {
    const store = createInMemoryNotificationStore();
    store.push({ kind: 'system', title: 'Other', nowIso: iso(0) });
    const first = store.push({
      kind: 'dream_done',
      title: 'Dream finished',
      body: 'first',
      dedupeKey: 'dream:run-1',
      nowIso: iso(60_000),
    });
    store.push({ kind: 'agent_response', title: 'Reply', conversationId: 'c9', nowIso: iso(120_000) });
    const retry = store.push({
      kind: 'dream_done',
      title: 'Dream finished (retry)',
      body: 'second',
      dedupeKey: 'dream:run-1',
      nowIso: iso(3_600_000),
    });
    expect(retry.id).toBe(first.id);
    expect(retry.count).toBe(2);
    expect(retry.title).toBe('Dream finished (retry)');
    expect(retry.body).toBe('second');
    expect(retry.createdAt).toBe(first.createdAt);
    expect(store.list()).toHaveLength(3);
    expect(store.unreadCount()).toBe(3);
  });

  it('dedupeKey does not coalesce once the record has been read', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'dream_done', title: 'Dream', dedupeKey: 'dream:x', nowIso: iso(0) });
    store.markAllRead(iso(1_000));
    const again = store.push({ kind: 'dream_done', title: 'Dream', dedupeKey: 'dream:x', nowIso: iso(2_000) });
    expect(again.id).not.toBe(first.id);
    expect(again.count).toBe(1);
    expect(store.list()).toHaveLength(2);
  });

  it('treats empty-string conversationId as undefined for coalescing', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'system', title: 'A', conversationId: '', nowIso: iso(0) });
    expect(first.conversationId).toBeUndefined();
    const second = store.push({ kind: 'system', title: 'B', nowIso: iso(5_000) });
    expect(second.id).toBe(first.id);
    expect(second.count).toBe(2);
    expect(store.list()).toHaveLength(1);
  });

  it('sanitizes malformed persisted records and coerces counts', () => {
    const { kv } = fakeNotificationKv({
      notificationsV1: [
        { id: 'ntf-ok', kind: 'system', title: 'Kept', count: 2.7, createdAt: iso(0) },
        { id: 'ntf-nocount', kind: 'system', title: 'No count', count: 'x', createdAt: iso(20_000) },
        null,
        'garbage',
        { id: 42, kind: 'system', title: 'Bad id', createdAt: iso(0) },
        { id: 'ntf-notitle', kind: 'system', createdAt: iso(0) },
        { id: 'ntf-baddate', kind: 'system', title: 'Bad date', createdAt: 'nope' },
        { id: 'ntf-nokind', title: 'No kind', createdAt: iso(0) },
      ],
    });
    const store = createKvNotificationStore(kv);
    const listed = store.list();
    expect(listed.map((r) => r.id)).toEqual(['ntf-ok', 'ntf-nocount']);
    expect(listed[0].count).toBe(2);
    expect(listed[1].count).toBe(1);
    expect(store.unreadCount()).toBe(2);
    expect(MAX_NOTIFICATIONS).toBe(100);
  });
});

describe('dreamBriefing: exactly-once surfacing', () => {
  it('claim only takes the prefix that fits the preamble; the rest stays pending', () => {
    const store = createInMemoryDreamBriefingStore();
    const items = Array.from({ length: 15 }, (_, i) => ({
      title: `finding-${i}-${'z'.repeat(100)}`,
    }));
    expect(store.enqueue(items, iso(0))).toBe(15);
    const pendingBefore = store.pending();
    expect(pendingBefore).toHaveLength(15);

    const first = store.claim(iso(60_000));
    expect(first.length).toBeGreaterThanOrEqual(1);
    expect(first.length).toBeLessThan(15);
    const preamble = buildBriefingPreamble(first);
    expect(preamble).not.toBeNull();
    expect(preamble!.length).toBeLessThanOrEqual(1200);
    for (const claimed of first) {
      expect(preamble).toContain(claimed.title);
    }
    const remaining = store.pending();
    expect(remaining).toHaveLength(15 - first.length);
    expect(remaining.map((i) => i.id)).toEqual(pendingBefore.slice(first.length).map((i) => i.id));

    const second = store.claim(iso(120_000));
    const allIds = [...first, ...second].map((i) => i.id);
    expect(new Set(allIds).size).toBe(15);
    expect(store.pending()).toEqual([]);
    expect(store.claim(iso(180_000))).toEqual([]);
  });

  it('concurrent claims across two KV instances deliver each item exactly once', async () => {
    const kv = fakeBriefingKv();
    const a = createKvDreamBriefingStore(kv);
    const b = createKvDreamBriefingStore(kv);
    expect(
      a.enqueue([{ title: 'Alpha finding' }, { title: 'Beta finding' }, { title: 'Gamma finding' }], iso(0)),
    ).toBe(3);
    const [c1, c2, c3] = await Promise.all([a.claim(iso(1_000)), b.claim(iso(2_000)), a.claim(iso(3_000))]);
    const ids = [...c1, ...c2, ...c3].map((i) => i.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(b.pending()).toEqual([]);
  });

  it('caps the undelivered backlog at MAX_PENDING_BRIEFING_ITEMS', () => {
    const store = createInMemoryDreamBriefingStore();
    let added = 0;
    for (let batch = 0; batch < 3; batch += 1) {
      added += store.enqueue(
        Array.from({ length: 40 }, (_, i) => ({ title: `cap-${batch}-${i}` })),
        iso(0),
      );
    }
    expect(MAX_PENDING_BRIEFING_ITEMS).toBe(100);
    expect(added).toBe(MAX_PENDING_BRIEFING_ITEMS);
    expect(store.pending()).toHaveLength(MAX_PENDING_BRIEFING_ITEMS);
  });

  it('truncates overlong titles so a single item always fits the preamble bound', () => {
    const store = createInMemoryDreamBriefingStore();
    expect(store.enqueue([{ title: 't'.repeat(600), detail: 'd'.repeat(600) }], iso(0))).toBe(1);
    const [pending] = store.pending();
    expect(pending.title.length).toBe(MAX_BRIEFING_TITLE_CHARS);
    expect(pending.detail!.length).toBeLessThanOrEqual(240);
    const claimed = store.claim(iso(1_000));
    expect(claimed).toHaveLength(1);
    expect(buildBriefingPreamble(claimed)!.length).toBeLessThanOrEqual(1200);
  });

  it('keeps punctuation-only titles distinct instead of colliding on an empty key', () => {
    const store = createInMemoryDreamBriefingStore();
    expect(store.enqueue([{ title: '!!!' }, { title: '???' }], iso(0))).toBe(2);
    expect(store.pending().map((i) => i.title)).toEqual(['!!!', '???']);
  });
});

describe('proactivityInbox: priority sanity', () => {
  it('recomputes priority from clamped scores for malformed persisted items', () => {
    const seeded = [
      {
        id: 'inbox-bad',
        kind: 'not-a-kind',
        title: 'Seeded badly',
        salience: 2,
        urgency: -1,
        confidence: 'x',
        priority: 999,
        state: 'pending',
        createdAt: iso(0),
      },
      {
        id: 'inbox-nan',
        kind: 'proactive',
        title: 'Seeded NaN priority',
        salience: 0,
        urgency: 0,
        confidence: 0,
        priority: Number.NaN,
        state: 'pending',
        createdAt: iso(1_000),
      },
    ] as unknown as InboxItem[];
    const store = createInMemoryProactivityInboxStore(seeded);
    const listed = store.listPending(iso(2_000));
    expect(listed).toHaveLength(2);
    const bad = listed.find((i) => i.id === 'inbox-bad')!;
    expect(bad.kind).toBe('system');
    expect(bad.salience).toBe(1);
    expect(bad.urgency).toBe(0);
    expect(bad.confidence).toBe(0);
    expect(bad.priority).toBe(0.5);
    expect(bad.dedupeKey).toBe('seeded badly');
    expect(listed[0].id).toBe('inbox-bad');
    expect(Number.isFinite(listed[1].priority)).toBe(true);
  });

  it('a more-urgent duplicate re-report raises the pending item priority', () => {
    const store = createInMemoryProactivityInboxStore();
    const first = store.add({
      kind: 'sensor',
      title: 'Bill due',
      salience: 0.2,
      urgency: 0,
      confidence: 0,
      dedupeKey: 'bill-1',
      nowIso: iso(0),
    });
    expect(first.added).toBe(true);
    expect(first.item!.priority).toBe(computePriority({ salience: 0.2, urgency: 0, confidence: 0 }));
    const dup = store.add({
      kind: 'sensor',
      title: 'Bill due — urgent',
      salience: 1,
      urgency: 1,
      confidence: 1,
      dedupeKey: 'bill-1',
      nowIso: iso(1_000),
    });
    expect(dup).toEqual({ added: false, item: null, reason: 'duplicate' });
    const listed = store.listPending(iso(2_000));
    expect(listed).toHaveLength(1);
    expect(listed[0].priority).toBe(1);
    expect(listed[0].salience).toBe(1);
    expect(listed[0].title).toBe('Bill due');
    expect(store.pendingCount()).toBe(1);
    expect(MAX_PENDING_INBOX).toBe(20);
  });

  it('listAll returns every state in priority order', () => {
    const store = createInMemoryProactivityInboxStore();
    const low = store.add({ kind: 'dream', title: 'Low', salience: 0, urgency: 0, confidence: 0, nowIso: iso(0) });
    const high = store.add({ kind: 'dream', title: 'High', salience: 1, urgency: 1, confidence: 1, nowIso: iso(1_000) });
    store.dismiss(low.item!.id, iso(2_000));
    store.act(high.item!.id, iso(3_000));
    expect(store.listAll?.()!.map((i) => i.title)).toEqual(['High', 'Low']);
    expect(store.listPending(iso(4_000))).toEqual([]);
  });
});

describe('goals: terminal loops and persisted-state sanity', () => {
  const openMsg = (title: string) => [
    {
      id: `m-${title}`,
      conversationId: 'conv-1',
      presentation: { actionItems: [{ title, done: false }] },
    },
  ];
  const doneMsg = (title: string) => [
    {
      id: `m-${title}-done`,
      conversationId: 'conv-1',
      presentation: { actionItems: [{ title, done: true }] },
    },
  ];

  it('mergeDerivedLoops never resurrects a done or dropped loop', () => {
    const store = createInMemoryGoalsStore();
    expect(store.mergeDerivedLoops(openMsg('Resurrect probe'), iso(0))).toEqual({ added: 1, updated: 0 });
    // Derived open -> done still applies.
    expect(store.mergeDerivedLoops(doneMsg('Resurrect probe'), iso(1_000))).toEqual({ added: 0, updated: 1 });
    const [doneLoop] = store.listLoops();
    expect(doneLoop.state).toBe('done');
    // Stale open presentation merged again must not reopen it.
    expect(store.mergeDerivedLoops(openMsg('Resurrect probe'), iso(2_000))).toEqual({ added: 0, updated: 0 });
    expect(store.listLoops()[0].state).toBe('done');

    expect(store.mergeDerivedLoops(openMsg('Dropped probe'), iso(0))).toEqual({ added: 1, updated: 0 });
    const dropped = store.listLoops().find((l) => l.title === 'Dropped probe')!;
    store.setLoopState(dropped.id, 'dropped', iso(1_000));
    expect(store.mergeDerivedLoops(openMsg('Dropped probe'), iso(2_000))).toEqual({ added: 0, updated: 0 });
    expect(store.listLoops().find((l) => l.title === 'Dropped probe')!.state).toBe('dropped');
  });

  it('KV load dedupes normalized titles, drops blanks, and coerces bad states', () => {
    const backing = new Map<string, unknown>();
    const kv: GoalsKv = {
      get: (key: string) => backing.get(key),
      set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
    };
    backing.set('goalsStoreV1', {
      goals: [
        { id: 'g1', title: 'Ship Portfolio', state: 'bogus', createdAt: iso(0), updatedAt: iso(0) },
        { id: 'g2', title: 'ship  portfolio!', state: 'active', createdAt: iso(0), updatedAt: iso(0) },
        { id: 'g3', title: '   ', state: 'active', createdAt: iso(0), updatedAt: iso(0) },
        null,
      ],
      loops: [
        {
          id: 'l1',
          title: 'Book flights',
          state: 'weird',
          source: 'weird',
          createdAt: iso(0),
          updatedAt: iso(0),
        },
        { id: 'l2', title: 'book FLIGHTS.', state: 'open', source: 'turn', createdAt: iso(0), updatedAt: iso(0) },
      ],
    });
    const store = createKvGoalsStore(kv);
    expect(store.listGoals()).toHaveLength(1);
    expect(store.listGoals()[0]).toMatchObject({ id: 'g1', title: 'Ship Portfolio', state: 'active' });
    expect(store.listLoops()).toHaveLength(1);
    expect(store.listLoops()[0]).toMatchObject({ id: 'l1', state: 'open', source: 'manual' });
  });
});

describe('dream validation: caps count accepted items', () => {
  const evidence = buildDreamEvidence({
    precis: [],
    memories: [],
    openLoops: [],
    interruptedTasks: [],
    scheduledRuns: [],
  });
  const emptyPlan = (): DreamPlan => ({
    memoryCandidates: [],
    panelProposals: [],
    followUpProposals: [],
    briefingBullets: [],
    skillProposals: [],
  });

  it('invalid early items do not burn cap slots; overflow still rejects', () => {
    const plan: DreamPlan = {
      ...emptyPlan(),
      memoryCandidates: [
        { content: '' },
        ...Array.from({ length: MAX_DREAM_MEMORY_CANDIDATES + 1 }, (_, i) => ({
          content: `valid memory ${i}`,
        })),
      ],
      panelProposals: [
        { title: 'Lonely panel', items: [{ label: 'Only one' }] },
        ...Array.from({ length: MAX_DREAM_PANELS + 1 }, (_, i) => ({
          title: `Panel topic ${i}`,
          items: [{ label: 'One' }, { label: 'Two' }],
        })),
      ],
      briefingBullets: [
        'b'.repeat(201),
        ...Array.from({ length: MAX_BRIEFING_BULLETS + 1 }, (_, i) => `bullet ${i}`),
      ],
    };
    const { plan: accepted, rejected } = validateDreamPlan(plan, evidence);
    expect(accepted.memoryCandidates).toHaveLength(MAX_DREAM_MEMORY_CANDIDATES);
    expect(accepted.panelProposals).toHaveLength(MAX_DREAM_PANELS);
    expect(accepted.panelProposals.map((p) => p.title)).toEqual(['Panel topic 0', 'Panel topic 1']);
    expect(accepted.briefingBullets).toHaveLength(MAX_BRIEFING_BULLETS);
    expect(rejected.filter((r) => /cap/i.test(r.reason))).toHaveLength(3);
  });

  it('caps skill proposals and dedupes duplicate memories/bullets within the plan', () => {
    const plan: DreamPlan = {
      ...emptyPlan(),
      memoryCandidates: [
        { content: 'Prefers tea in the morning' },
        { content: ' prefers   TEA in the morning ' },
        { content: 'Likes long walks' },
      ],
      briefingBullets: ['Same bullet twice', 'same  bullet   twice', 'Other bullet'],
      skillProposals: Array.from({ length: MAX_DREAM_SKILL_PROPOSALS + 1 }, (_, i) => ({
        name: `Skill ${i}`,
        description: `Does thing ${i}`,
      })),
    };
    const { plan: accepted, rejected } = validateDreamPlan(plan, evidence);
    expect(accepted.memoryCandidates.map((m) => m.content)).toEqual([
      'Prefers tea in the morning',
      'Likes long walks',
    ]);
    expect(accepted.briefingBullets).toEqual(['Same bullet twice', 'Other bullet']);
    expect(accepted.skillProposals).toHaveLength(MAX_DREAM_SKILL_PROPOSALS);
    expect(rejected.filter((r) => /duplicate/i.test(r.reason))).toHaveLength(2);
    expect(rejected.filter((r) => /cap/i.test(r.reason))).toHaveLength(1);
  });
});

describe('autonomyStores integration (in-memory db)', () => {
  const planWithBullet = (bullet: string) =>
    JSON.stringify({
      memoryCandidates: [],
      panelProposals: [],
      followUpProposals: [],
      briefingBullets: [bullet],
      skillProposals: [],
    });

  it('concurrent runDreamNow calls coalesce to a single flight', async () => {
    updateAutonomySettings({ quietHours: null });
    let decideCalls = 0;
    let release: ((value: string) => void) | null = null;
    const decide = () =>
      new Promise<string>((resolve) => {
        decideCalls += 1;
        release = resolve;
      });
    const runsBefore = dreamRunStore.list().length;
    const p1 = runDreamNow({ decide, trigger: 'manual' });
    const p2 = runDreamNow({
      decide: async () => planWithBullet('must never be used A22'),
      trigger: 'manual',
    });
    expect(p2).toBe(p1);
    await vi.waitFor(() => expect(decideCalls).toBe(1));
    release!(planWithBullet('single flight bullet A22'));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r2.id).toBe(r1.id);
    expect(decideCalls).toBe(1);
    expect(dreamRunStore.list()).toHaveLength(runsBefore + 1);
    const notes = notificationStore.list({ limit: 100 }).filter((n) => n.dedupeKey === `dream:${r1.id}`);
    expect(notes).toHaveLength(1);
    expect(notes[0].count).toBe(1);
    expect(dreamBriefingStore.pending().some((i) => i.title === 'single flight bullet A22')).toBe(true);
  });

  it('tick-triggered dream_done respects quiet hours; manual dream always notifies', async () => {
    notificationStore.markAllRead();
    updateAutonomySettings({ quietHours: { startHour: 23, endHour: 7 } });
    const quietIso = new Date(2026, 11, 14, 23, 30, 0).toISOString();
    const unreadBefore = notificationStore.list({ unreadOnly: true, limit: 100 }).filter((n) => n.kind === 'dream_done').length;
    expect(unreadBefore).toBe(0);

    const tickResult = await runDreamNow({
      decide: async () => planWithBullet('quiet tick bullet A22'),
      trigger: 'nightly',
      nowIso: quietIso,
    });
    expect(dreamRunStore.latest()?.id).toBe(tickResult.id);
    expect(
      notificationStore.list({ limit: 100 }).filter((n) => n.dedupeKey === `dream:${tickResult.id}`),
    ).toHaveLength(0);
    expect(
      notificationStore.list({ unreadOnly: true, limit: 100 }).filter((n) => n.kind === 'dream_done'),
    ).toHaveLength(0);
    expect(dreamBriefingStore.pending().some((i) => i.title === 'quiet tick bullet A22')).toBe(true);

    const manualResult = await runDreamNow({
      decide: async () => planWithBullet('manual bullet A22'),
      trigger: 'manual',
      nowIso: quietIso,
    });
    const manualNotes = notificationStore
      .list({ unreadOnly: true, limit: 100 })
      .filter((n) => n.dedupeKey === `dream:${manualResult.id}`);
    expect(manualNotes).toHaveLength(1);
    updateAutonomySettings({ quietHours: null });
  });

  it('settings are sanitized on write/read (quiet hours, budget, dream fields)', () => {
    const next = updateAutonomySettings({
      quietHours: { startHour: 99, endHour: -3 },
      backgroundBudgetCredits: -5,
      dream: { nightlyTime: 'bogus', minNewMessages: -1 },
    } as never);
    expect(next.quietHours).toEqual({ startHour: 3, endHour: 21 });
    expect(next.backgroundBudgetCredits).toBe(100000);
    expect(next.dream.nightlyTime).toBe('03:00');
    expect(next.dream.minNewMessages).toBe(5);
    expect(getAutonomySettings().quietHours).toEqual({ startHour: 3, endHour: 21 });
    updateAutonomySettings({ quietHours: null, dream: { nightlyTime: '03:00', minNewMessages: 5 } });
    expect(getAutonomySettings().quietHours).toBeNull();
  });

  it('sensor tick does not resurrect acted mail, and quiet-suppressed mail surfaces later', async () => {
    updateAutonomySettings({ quietHours: null, dream: { enabled: false } });
    const decide = async () => '{}';
    const noon = new Date(2026, 11, 14, 12, 0, 0);
    const subjectA = 'A22 resurrect probe invoice ready';
    saveMailMessage({
      id: 'a22-mail-1',
      threadId: 'a22-thread-1',
      from: 'sender-a22@example.com',
      to: [],
      subject: subjectA,
      body: 'probe',
      status: 'received',
      createdAt: noon.getTime() - 60_000,
    });
    await runAutonomyTick({ decide, now: noon });
    const surfaced = inboxStore.listPending(noon.toISOString()).find((i) => i.title === subjectA);
    expect(surfaced).toBeTruthy();
    inboxStore.act(surfaced!.id, noon.toISOString());
    await runAutonomyTick({ decide, now: new Date(noon.getTime() + 60_000) });
    expect(inboxStore.listPending(new Date(noon.getTime() + 60_000).toISOString()).some((i) => i.title === subjectA)).toBe(false);

    // Quiet hours: importance-0.5 mail is suppressed at 23:30, then surfaces
    // on the first tick after the quiet window (not marked seen while quiet).
    updateAutonomySettings({ quietHours: { startHour: 23, endHour: 7 } });
    const night = new Date(2026, 11, 14, 23, 30, 0);
    const subjectB = 'A22 quiet probe flight delayed';
    saveMailMessage({
      id: 'a22-mail-2',
      threadId: 'a22-thread-2',
      from: 'sender-a22@example.com',
      to: [],
      subject: subjectB,
      body: 'probe',
      status: 'received',
      createdAt: night.getTime() - 60_000,
    });
    await runAutonomyTick({ decide, now: night });
    expect(inboxStore.listPending(night.toISOString()).some((i) => i.title === subjectB)).toBe(false);
    const morning = new Date(2026, 11, 15, 8, 30, 0);
    await runAutonomyTick({ decide, now: morning });
    expect(inboxStore.listPending(morning.toISOString()).some((i) => i.title === subjectB)).toBe(true);

    updateAutonomySettings({ quietHours: null, dream: { enabled: true } });
  });
});
