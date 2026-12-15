import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryNotificationStore,
  createKvNotificationStore,
  MAX_NOTIFICATIONS,
  type NotificationKv,
} from '../server/notifications.ts';
import {
  buildBriefingPreamble,
  createKvDreamBriefingStore,
  MAX_PENDING_BRIEFING_ITEMS,
} from '../server/dreamBriefing.ts';
import {
  createInMemoryProactivityInboxStore,
  MAX_PENDING_INBOX,
  computePriority,
  type InboxItem,
} from '../server/proactivityInbox.ts';
import {
  createInMemoryGoalsStore,
  normalizeGoalTitle,
} from '../server/goals.ts';
import {
  buildDreamEvidence,
  MAX_BRIEFING_BULLETS,
} from '../server/dream.ts';
import { isQuietHours } from '../server/sensors.ts';
import { kvPort, readLastForegroundAt, touchForegroundActivity } from '../server/autonomyKv.ts';
import { defaultUsageStore, usageSnapshot } from '../server/usageMeter.ts';
import {
  dreamBriefingStore,
  dreamRunStore,
  getAutonomySettings,
  notificationStore,
  runAutonomyTick,
  runDreamNow,
  updateAutonomySettings,
} from '../server/autonomyStores.ts';

const T0 = new Date('2026-12-14T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0.getTime() + offsetMs).toISOString();
const EMPTY_PLAN = JSON.stringify({
  memoryCandidates: [], panelProposals: [], followUpProposals: [], briefingBullets: [], skillProposals: [],
});
const planWithBullet = (bullet: string) =>
  JSON.stringify({ memoryCandidates: [], panelProposals: [], followUpProposals: [], briefingBullets: [bullet], skillProposals: [] });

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
function spentCredits(): number {
  const snap = usageSnapshot(defaultUsageStore.getState()) as unknown as { creditsBySubsystem?: Record<string, number> };
  return Object.values(snap.creditsBySubsystem ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);
}
const DREAM_DEFAULTS = { enabled: true, nightlyTime: '03:00', minNewMessages: 5, idleMs: 7200000, catchUpAfterMs: 86400000 };

describe('notifications: rapid-event coalescing correctness', () => {
  it('coalesces into the newest MATCHING unread record within 10s, even with intervening records', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'dream_done', title: 'Dream finished', conversationId: 'c1', nowIso: iso(0) });
    store.push({ kind: 'agent_response', title: 'Mark replied', conversationId: 'c1', nowIso: iso(1_000) });
    const again = store.push({ kind: 'dream_done', title: 'Dream finished again', conversationId: 'c1', nowIso: iso(2_000) });
    expect(again.id).toBe(first.id);
    expect(again.count).toBe(2);
    expect(again.title).toBe('Dream finished again');
    expect(store.list()).toHaveLength(2);
    const late = store.push({ kind: 'dream_done', title: 'Dream later', conversationId: 'c1', nowIso: iso(11_000) });
    expect(late.id).not.toBe(first.id);
    expect(store.list()).toHaveLength(3);
  });

  it('does not coalesce a different conversation within the window', () => {
    const store = createInMemoryNotificationStore();
    const a = store.push({ kind: 'agent_response', title: 'Reply', conversationId: 'c1', nowIso: iso(0) });
    const b = store.push({ kind: 'agent_response', title: 'Reply', conversationId: 'c2', nowIso: iso(1_000) });
    expect(b.id).not.toBe(a.id);
    expect(store.list()).toHaveLength(2);
  });

  it('sanitize dedupes duplicate ids and duplicate unread dedupeKeys (counts merge)', () => {
    const { kv } = fakeNotificationKv({
      notificationsV1: [
        { id: 'n1', kind: 'dream_done', title: 'Dream finished', dedupeKey: 'dream:r1', count: 1, createdAt: iso(3_000) },
        { id: 'n1', kind: 'dream_done', title: 'Dream finished dup id', dedupeKey: 'dream:r1', count: 5, createdAt: iso(2_000) },
        { id: 'n2', kind: 'dream_done', title: 'Dream finished dup key', dedupeKey: 'dream:r1', count: 2, createdAt: iso(1_000) },
        { id: 'n3', kind: 'system', title: 'Other', count: 1, createdAt: iso(0) },
      ],
    });
    const store = createKvNotificationStore(kv);
    const listed = store.list();
    expect(listed.map((r) => r.id)).toEqual(['n1', 'n3']);
    expect(listed[0].count).toBe(3);
    expect(store.unreadCount()).toBe(2);
  });

  it('a pushed empty-title record does not vanish on the next load', () => {
    const store = createInMemoryNotificationStore();
    const rec = store.push({ kind: 'system', title: '', nowIso: iso(0) });
    const listed = store.list();
    expect(listed.map((r) => r.id)).toEqual([rec.id]);
    expect(listed[0].title).toBe('');
  });

  it('cap bypass inputs: huge/negative/NaN limits are clamped', () => {
    const store = createInMemoryNotificationStore();
    for (let i = 0; i < 5; i += 1) {
      store.push({ kind: 'system', title: 'n' + i, conversationId: 'c' + i, nowIso: iso(i * 20_000) });
    }
    expect(store.list({ limit: 1e9 })).toHaveLength(5);
    expect(store.list({ limit: -3 })).toHaveLength(1);
    expect(store.list({ limit: Number.NaN })).toHaveLength(5);
    expect(MAX_NOTIFICATIONS).toBe(100);
  });
});

describe('dreamBriefing: concurrent claim exactly-once + sanitize caps', () => {
  it('concurrent claims across two KV instances deliver each item exactly once', async () => {
    const kv = fakeBriefingKv();
    const a = createKvDreamBriefingStore(kv);
    const b = createKvDreamBriefingStore(kv);
    expect(a.enqueue([
      { title: 'Alpha B21' }, { title: 'Beta B21' }, { title: 'Gamma B21' },
      { title: 'Delta B21' }, { title: 'Epsilon B21' }, { title: 'Zeta B21' },
    ], iso(0))).toBe(6);
    const batches = await Promise.all([
      a.claim(iso(1_000)), b.claim(iso(2_000)), a.claim(iso(3_000)), b.claim(iso(4_000)),
    ]);
    const ids = batches.flat().map((i) => i.id);
    expect(ids).toHaveLength(6);
    expect(new Set(ids).size).toBe(6);
    expect(b.pending()).toEqual([]);
    const preamble = buildBriefingPreamble(batches.flat());
    expect(preamble).toContain('Alpha B21');
    expect(preamble).toContain('Zeta B21');
  });

  it('enqueue between claims is delivered by the next claim only', () => {
    const kv = fakeBriefingKv();
    const a = createKvDreamBriefingStore(kv);
    const b = createKvDreamBriefingStore(kv);
    a.enqueue([{ title: 'First wave B21' }], iso(0));
    const first = a.claim(iso(1_000));
    expect(first.map((i) => i.title)).toEqual(['First wave B21']);
    b.enqueue([{ title: 'Second wave B21' }], iso(2_000));
    const second = b.claim(iso(3_000));
    expect(second.map((i) => i.title)).toEqual(['Second wave B21']);
    expect(second[0].id).not.toBe(first[0].id);
    expect(a.claim(iso(4_000))).toEqual([]);
  });

  it('sanitize dedupes ids/titles and caps undelivered backlog at 100 under bypass seeds', () => {
    const seeded = {
      items: [
        { id: 'b1', kind: 'dream', title: 'Same finding', createdAt: iso(0) },
        { id: 'b2', kind: 'dream', title: 'same FINDING!', createdAt: iso(1_000) },
        { id: 'b1', kind: 'dream', title: 'Another title', createdAt: iso(2_000) },
        ...Array.from({ length: 103 }, (_, i) => ({
          id: 'bx' + i, kind: 'dream', title: 'distinct ' + i, createdAt: iso(3_000 + i * 1000),
        })),
      ],
    };
    const kv = fakeBriefingKv({ dreamBriefing: seeded });
    const store = createKvDreamBriefingStore(kv);
    const pending = store.pending();
    expect(MAX_PENDING_BRIEFING_ITEMS).toBe(100);
    expect(pending).toHaveLength(100);
    expect(new Set(pending.map((i) => i.id)).size).toBe(100);
    expect(pending.filter((i) => i.title === 'Same finding')).toHaveLength(1);
    expect(pending.some((i) => i.title === 'distinct 102')).toBe(false);
  });

  it('pruneDelivered clamps negative/NaN/huge keep values', () => {
    const kv = fakeBriefingKv();
    const store = createKvDreamBriefingStore(kv);
    const batch = Array.from({ length: 25 }, (_, i) => ({ title: 'prune-' + i }));
    store.enqueue(batch, iso(0));
    store.claim(iso(1_000));
    const deliveredCount = () =>
      ((kv.backing.get('dreamBriefing') as { items: { deliveredAt?: string }[] }).items)
        .filter((i) => i.deliveredAt).length;
    expect(deliveredCount()).toBe(20);
    store.pruneDelivered(1e9);
    expect(deliveredCount()).toBeLessThanOrEqual(20);
    store.pruneDelivered(Number.NaN);
    expect(deliveredCount()).toBeLessThanOrEqual(20);
    store.pruneDelivered(-3);
    expect(deliveredCount()).toBe(0);
  });
});

describe('proactivityInbox: cross-kind dedupe + sanitize cap', () => {
  it('same normalized title across different kinds does NOT swallow the second event', () => {
    const store = createInMemoryProactivityInboxStore();
    const first = store.add({
      kind: 'sensor', title: 'Flight delayed B21', salience: 0.5, urgency: 0.5, confidence: 1,
      dedupeKey: 'sensor:mail:flightdelayed', nowIso: iso(0),
    });
    expect(first.added).toBe(true);
    const other = store.add({
      kind: 'dream', title: 'Flight delayed B21', salience: 0.5, urgency: 0.5, confidence: 1,
      dedupeKey: 'dream:flight', nowIso: iso(1_000),
    });
    expect(other.added).toBe(true);
    expect(store.pendingCount()).toBe(2);
    const dup = store.add({
      kind: 'dream', title: 'flight  DELAYED B21!', salience: 1, urgency: 1, confidence: 1,
      dedupeKey: 'dream:other-key', nowIso: iso(2_000),
    });
    expect(dup).toEqual({ added: false, item: null, reason: 'duplicate' });
    expect(store.pendingCount()).toBe(2);
    const sameKey = store.add({
      kind: 'system', title: 'Unrelated wording', salience: 0, urgency: 0, confidence: 0,
      dedupeKey: 'sensor:mail:flightdelayed', nowIso: iso(3_000),
    });
    expect(sameKey.added).toBe(false);
    expect(sameKey.reason).toBe('duplicate');
  });

  it('sanitize merges pending duplicates and caps pending at MAX_PENDING_INBOX=20', () => {
    const base = { state: 'pending', createdAt: iso(0) } as const;
    const seeded = [
      { ...base, id: 'd1', kind: 'sensor', title: 'Bill due', salience: 0.1, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'bill-1' },
      { ...base, id: 'd2', kind: 'sensor', title: 'Bill due urgent', salience: 0.9, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'bill-1', createdAt: iso(1_000) },
      { ...base, id: 't1', kind: 'dream', title: 'Flight delayed', salience: 0.2, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'k-a' },
      { ...base, id: 't2', kind: 'dream', title: 'Flight Delayed!', salience: 0.3, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'k-b', createdAt: iso(1_000) },
      { ...base, id: 'x1', kind: 'proactive', title: 'Backup done', salience: 0.4, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'bk-1' },
      { ...base, id: 'x2', kind: 'system', title: 'Backup done', salience: 0.4, urgency: 0, confidence: 0, priority: 0, dedupeKey: 'bk-2', createdAt: iso(1_000) },
      ...Array.from({ length: 20 }, (_, i) => ({
        ...base, id: 'f' + i, kind: 'proactive', title: 'filler ' + i, salience: 0, urgency: 0, confidence: 0,
        priority: 0, dedupeKey: 'filler-' + i, createdAt: iso(2_000 + i * 1000),
      })),
    ] as unknown as InboxItem[];
    const store = createInMemoryProactivityInboxStore(seeded);
    expect(MAX_PENDING_INBOX).toBe(20);
    expect(store.pendingCount()).toBe(20);
    const listed = store.listPending(iso(100_000));
    const byId = new Map(listed.map((i) => [i.id, i]));
    expect(byId.get('d1')!.salience).toBe(0.9);
    expect(byId.get('d1')!.priority).toBe(computePriority({ salience: 0.9, urgency: 0, confidence: 0 }));
    expect(byId.has('d2')).toBe(false);
    expect(listed.filter((i) => i.title.toLowerCase().includes('flight delayed'))).toHaveLength(1);
    expect(byId.has('x1')).toBe(true);
    expect(byId.has('x2')).toBe(true);
  });

  it('cap bypass scores (NaN/Infinity/negative/huge) clamp to finite priority', () => {
    const store = createInMemoryProactivityInboxStore();
    const r = store.add({
      kind: 'proactive', title: 'Score probe B21', salience: Number.NaN, urgency: Number.POSITIVE_INFINITY,
      confidence: -5, nowIso: iso(0),
    });
    expect(r.added).toBe(true);
    expect(r.item!.priority).toBe(computePriority({ salience: 0, urgency: 0, confidence: 0 }));
    expect(Number.isFinite(r.item!.salience)).toBe(true);
  });
});

describe('goals: dedupe-key alignment with inbox normalization', () => {
  it('hyphen/underscore/fullwidth variants collide with spaced titles', () => {
    const store = createInMemoryGoalsStore();
    const loop = store.upsertLoop({ title: 'Book-flights', nowIso: iso(0) });
    const again = store.upsertLoop({ title: 'Book flights', nowIso: iso(1_000) });
    expect(again.id).toBe(loop.id);
    expect(store.upsertLoop({ title: 'Book_flights', nowIso: iso(2_000) }).id).toBe(loop.id);
    expect(store.listLoops()).toHaveLength(1);
    const goal = store.upsertGoal({ title: 'Ship-Portfolio', nowIso: iso(0) });
    expect(store.upsertGoal({ title: 'Ship Portfolio', nowIso: iso(1_000) }).id).toBe(goal.id);
    expect(store.listGoals()).toHaveLength(1);
    expect(normalizeGoalTitle('\uFF22ook-flights')).toBe('book flights');
    expect(normalizeGoalTitle('Watch Titan prices < \u20B92,500?')).toBe('watch titan prices < \u20B92,500');
  });
});

describe('dream evidence: cap enforcement under bypass inputs', () => {
  const precis = Array.from({ length: 30 }, (_, i) => ({
    conversationId: 'c' + i,
    title: 'Topic ' + i,
    summary: 'summary ' + i + ' ' + 's'.repeat(400),
    bullets: ['b'.repeat(100)],
    updatedAt: iso(i * 1000),
  }));
  const input = { precis, memories: [], openLoops: [], interruptedTasks: [], scheduledRuns: [] };

  it('negative/NaN/huge maxPrecis and maxChars are clamped to the measured defaults', () => {
    const small = { precis: Array.from({ length: 30 }, (_, i) => ({ conversationId: 'c' + i, title: 'Topic ' + i, summary: 's' + i, updatedAt: iso(i * 1000) })), memories: [], openLoops: [], interruptedTasks: [], scheduledRuns: [] };
    expect(buildDreamEvidence(small, { maxPrecis: -3 }).stats.precisScanned).toBe(0);
    expect(buildDreamEvidence(small, { maxPrecis: Number.NaN }).stats.precisScanned).toBe(24);
    expect(buildDreamEvidence(small, { maxPrecis: 1e9 }).stats.precisScanned).toBe(24);
    expect(buildDreamEvidence(small, { maxPrecis: 5 }).stats.precisScanned).toBe(5);
    expect(buildDreamEvidence(input, { maxChars: 200 }).snapshot.length).toBeLessThanOrEqual(200);
    expect(buildDreamEvidence(input, { maxChars: -1 }).snapshot).toBe('');
    expect(buildDreamEvidence(input, { maxChars: Number.NaN }).snapshot.length).toBeLessThanOrEqual(12000);
    expect(buildDreamEvidence(input, { maxChars: 1e9 }).snapshot.length).toBeLessThanOrEqual(12000);
    expect(MAX_BRIEFING_BULLETS).toBe(6);
  });
});

describe('quiet hours: wrap table + settings sanitize edges', () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 14, h, m, 0);
  it('overnight wrap 22-07, normal window, and equal start/end', () => {
    const wrap = { startHour: 22, endHour: 7 };
    expect(isQuietHours(at(21, 59), wrap)).toBe(false);
    expect(isQuietHours(at(22, 0), wrap)).toBe(true);
    expect(isQuietHours(at(23, 30), wrap)).toBe(true);
    expect(isQuietHours(at(0, 0), wrap)).toBe(true);
    expect(isQuietHours(at(6, 59), wrap)).toBe(true);
    expect(isQuietHours(at(7, 0), wrap)).toBe(false);
    expect(isQuietHours(at(12, 0), wrap)).toBe(false);
    const day = { startHour: 7, endHour: 22 };
    expect(isQuietHours(at(6, 59), day)).toBe(false);
    expect(isQuietHours(at(7, 0), day)).toBe(true);
    expect(isQuietHours(at(21, 59), day)).toBe(true);
    expect(isQuietHours(at(22, 0), day)).toBe(false);
    for (const eq of [{ startHour: 7, endHour: 7 }, { startHour: 0, endHour: 0 }, { startHour: 23, endHour: 23 }]) {
      expect(isQuietHours(at(0), eq)).toBe(false);
      expect(isQuietHours(at(7), eq)).toBe(false);
      expect(isQuietHours(at(12), eq)).toBe(false);
      expect(isQuietHours(at(23), eq)).toBe(false);
    }
  });

  it('settings round-trip preserves wrap/equal windows and sanitizes NaN hours to defaults', () => {
    updateAutonomySettings({ quietHours: { startHour: 22, endHour: 7 } });
    expect(getAutonomySettings().quietHours).toEqual({ startHour: 22, endHour: 7 });
    updateAutonomySettings({ quietHours: { startHour: 7, endHour: 7 } });
    expect(getAutonomySettings().quietHours).toEqual({ startHour: 7, endHour: 7 });
    expect(isQuietHours(at(12), getAutonomySettings().quietHours!)).toBe(false);
    updateAutonomySettings({ quietHours: { startHour: Number.NaN, endHour: Number.POSITIVE_INFINITY } as never });
    expect(getAutonomySettings().quietHours).toEqual({ startHour: 23, endHour: 7 });
    updateAutonomySettings({ quietHours: null });
    expect(getAutonomySettings().quietHours).toBeNull();
  });
});

describe('autonomyKv: foreground timestamp validation', () => {
  it('garbage persisted timestamps read as null; valid ISO passes through', () => {
    kvPort.set('autonomy.lastForegroundAt', 'not-a-date');
    expect(readLastForegroundAt()).toBeNull();
    kvPort.set('autonomy.lastForegroundAt', iso(0));
    expect(readLastForegroundAt()).toBe(iso(0));
    touchForegroundActivity();
    expect(Number.isFinite(Date.parse(readLastForegroundAt() ?? ''))).toBe(true);
  });
});

describe('autonomyStores integration: tick clock, triple-notify, budget race', () => {
  it('runAutonomyTick propagates its injected now into the dream run (ranAt + quiet check share one clock)', async () => {
    updateAutonomySettings({ quietHours: null, backgroundBudgetCredits: 100000, dream: { ...DREAM_DEFAULTS, minNewMessages: 0, catchUpAfterMs: 0 } });
    const injected = new Date(2027, 5, 1, 12, 0, 0);
    let calls = 0;
    await runAutonomyTick({ decide: async () => { calls += 1; return EMPTY_PLAN; }, now: injected });
    expect(calls).toBe(1);
    expect(dreamRunStore.latest()?.ranAt).toBe(injected.toISOString());
    updateAutonomySettings({ dream: DREAM_DEFAULTS });
  });

  it('tick dream with briefing items does not also push dream_done; empty tick dream still notifies; manual always notifies', async () => {
    updateAutonomySettings({ quietHours: null, backgroundBudgetCredits: 100000, dream: DREAM_DEFAULTS });
    const noonIso = new Date(2026, 10, 14, 12, 0, 0).toISOString();

    notificationStore.markAllRead();
    const empty = await runDreamNow({ decide: async () => EMPTY_PLAN, trigger: 'nightly', nowIso: noonIso });
    expect(empty.briefingEnqueued).toBe(0);
    expect(notificationStore.list({ limit: 100 }).filter((n) => n.dedupeKey === 'dream:' + empty.id)).toHaveLength(1);

    notificationStore.markAllRead();
    const tick = await runDreamNow({
      decide: async () => planWithBullet('tick briefing surface only B21'),
      trigger: 'nightly', nowIso: noonIso,
    });
    expect(tick.briefingEnqueued).toBe(1);
    expect(dreamBriefingStore.pending().some((i) => i.title === 'tick briefing surface only B21')).toBe(true);
    expect(notificationStore.list({ limit: 100 }).filter((n) => n.dedupeKey === 'dream:' + tick.id)).toHaveLength(0);
    expect(notificationStore.list({ unreadOnly: true, limit: 100 }).filter((n) => n.kind === 'dream_done')).toHaveLength(0);

    const manual = await runDreamNow({
      decide: async () => planWithBullet('manual surface B21'),
      trigger: 'manual', nowIso: noonIso,
    });
    expect(notificationStore.list({ unreadOnly: true, limit: 100 }).filter((n) => n.dedupeKey === 'dream:' + manual.id)).toHaveLength(1);
    expect(dreamBriefingStore.pending().some((i) => i.title === 'manual surface B21')).toBe(true);
  });

  it('budget race: two concurrent ticks spend exactly one dream; the next sequential tick is blocked', async () => {
    const spentBefore = spentCredits();
    updateAutonomySettings({
      quietHours: null,
      backgroundBudgetCredits: spentBefore + 12,
      dream: { ...DREAM_DEFAULTS, minNewMessages: 0, catchUpAfterMs: 0 },
    });
    kvPort.set('usageDailyBaseline', { date: '2028-01-15', baseline: 0 });
    const tickNow = new Date(2028, 0, 15, 12, 0, 0);
    let calls = 0;
    let release!: (v: string) => void;
    const gated = () => new Promise<string>((resolve) => { calls += 1; release = resolve; });
    const p1 = runAutonomyTick({ decide: gated, now: tickNow });
    const p2 = runAutonomyTick({ decide: gated, now: tickNow });
    await vi.waitFor(() => expect(calls).toBe(1));
    release(EMPTY_PLAN);
    await Promise.all([p1, p2]);
    expect(calls).toBe(1);
    expect(spentCredits()).toBe(spentBefore + 12);

    const later = new Date(tickNow.getTime() + 60_000);
    await runAutonomyTick({ decide: async () => { calls += 1; return EMPTY_PLAN; }, now: later });
    expect(calls).toBe(1);
    expect(spentCredits()).toBe(spentBefore + 12);

    updateAutonomySettings({ backgroundBudgetCredits: 100000, dream: DREAM_DEFAULTS });
  });
});