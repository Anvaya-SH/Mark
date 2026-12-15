import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import {
  createInMemoryNotificationStore,
  createKvNotificationStore,
  registerNotifications,
  type NotificationKv,
  type NotificationRecord,
  type NotificationStore,
} from '../server/notifications.ts';

const T0 = new Date('2026-12-12T10:00:00.000Z');
const iso = (offsetMs: number) => new Date(T0.getTime() + offsetMs).toISOString();

function fakeKv(): { kv: NotificationKv; backing: Map<string, unknown> } {
  const backing = new Map<string, unknown>();
  return {
    backing,
    kv: {
      get: (key: string) => backing.get(key) ?? null,
      set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
    },
  };
}

describe('createInMemoryNotificationStore', () => {
  it('pushes records and lists them newest-first', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'agent_response', title: 'First', conversationId: 'conv-1', nowIso: iso(0) });
    const second = store.push({ kind: 'task_finished', title: 'Second', body: 'done', conversationId: 'conv-2', nowIso: iso(20_000) });
    const third = store.push({ kind: 'system', title: 'Third', nowIso: iso(40_000) });

    expect(first.id.startsWith('ntf-')).toBe(true);
    expect(first.count).toBe(1);
    expect(third.body).toBeUndefined();
    expect(third.conversationId).toBeUndefined();

    const listed = store.list();
    expect(listed.map((r) => r.id)).toEqual([third.id, second.id, first.id]);
    expect(listed.map((r) => r.title)).toEqual(['Third', 'Second', 'First']);
    expect(listed[1]).toMatchObject({ kind: 'task_finished', body: 'done', conversationId: 'conv-2', count: 1 });
  });

  it('coalesces a push 5s after the newest unread record: count 2, single record, latest title/body, anchored id+createdAt', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'agent_response', title: 'Working', body: 'step 1', conversationId: 'conv-1', nowIso: iso(0) });
    const second = store.push({ kind: 'agent_response', title: 'Working (latest)', body: 'step 2', conversationId: 'conv-1', nowIso: iso(5_000) });

    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect(second.count).toBe(2);
    expect(second.title).toBe('Working (latest)');
    expect(second.body).toBe('step 2');
    expect(store.list()).toHaveLength(1);
    expect(store.unreadCount()).toBe(1);
  });

  it('coalesces when conversationId is undefined on both pushes, and clears body when the latest push omits it', () => {
    const store = createInMemoryNotificationStore();
    store.push({ kind: 'dream_done', title: 'Dream', body: 'with body', nowIso: iso(0) });
    const coalesced = store.push({ kind: 'dream_done', title: 'Dream again', nowIso: iso(3_000) });

    expect(coalesced.count).toBe(2);
    expect(coalesced.body).toBeUndefined();
    expect(store.list()).toHaveLength(1);
  });

  it('does not coalesce at 11s, nor at exactly 10s (window is < 10000ms)', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'task_finished', title: 'One', conversationId: 'conv-1', nowIso: iso(0) });
    const late = store.push({ kind: 'task_finished', title: 'Two', conversationId: 'conv-1', nowIso: iso(11_000) });

    expect(late.id).not.toBe(first.id);
    expect(late.count).toBe(1);
    expect(store.list()).toHaveLength(2);
    expect(store.list()[0].id).toBe(late.id);

    const boundary = createInMemoryNotificationStore();
    const a = boundary.push({ kind: 'system', title: 'A', nowIso: iso(0) });
    const b = boundary.push({ kind: 'system', title: 'B', nowIso: iso(10_000) });
    expect(b.id).not.toBe(a.id);
    expect(boundary.list()).toHaveLength(2);
  });

  it('does not coalesce across a different conversationId or a different kind', () => {
    const store = createInMemoryNotificationStore();
    const first = store.push({ kind: 'agent_response', title: 'One', conversationId: 'conv-1', nowIso: iso(0) });
    const otherConv = store.push({ kind: 'agent_response', title: 'Two', conversationId: 'conv-2', nowIso: iso(5_000) });

    expect(otherConv.id).not.toBe(first.id);
    expect(store.list()).toHaveLength(2);

    const otherKind = store.push({ kind: 'task_failed', title: 'Three', conversationId: 'conv-2', nowIso: iso(6_000) });
    expect(otherKind.id).not.toBe(otherConv.id);
    expect(otherKind.count).toBe(1);
    expect(store.list()).toHaveLength(3);
  });

  it('coalesces into the newest MATCHING record even when another kind intervenes (B21 semantics)', () => {
    const store = createInMemoryNotificationStore();
    const agent = store.push({ kind: 'agent_response', title: 'Agent', conversationId: 'conv-1', nowIso: iso(0) });
    store.push({ kind: 'system', title: 'System', conversationId: 'conv-1', nowIso: iso(2_000) });
    const again = store.push({ kind: 'agent_response', title: 'Agent again', conversationId: 'conv-1', nowIso: iso(4_000) });

    expect(again.id).toBe(agent.id);
    expect(store.list()).toHaveLength(2);
    expect(store.list().find((r) => r.id === agent.id)?.count).toBe(2);
  });

  it('unreadCount and markAllRead: stamps readAt once, returns the updated count, and re-arms coalescing', () => {
    const store = createInMemoryNotificationStore();
    store.push({ kind: 'approval_needed', title: 'Approve A', conversationId: 'conv-1', nowIso: iso(0) });
    store.push({ kind: 'approval_needed', title: 'Approve A (coalesced)', conversationId: 'conv-1', nowIso: iso(4_000) });
    store.push({ kind: 'backup_done', title: 'Backup', nowIso: iso(30_000) });

    expect(store.unreadCount()).toBe(2);
    expect(store.markAllRead(iso(60_000))).toBe(2);
    expect(store.unreadCount()).toBe(0);
    expect(store.list().every((r) => r.readAt === iso(60_000))).toBe(true);
    expect(store.markAllRead(iso(70_000))).toBe(0);
    expect(store.list({ unreadOnly: true })).toEqual([]);

    // After a bulk read the newest record is read, so a same-kind push inside
    // the old window starts a fresh unread record instead of coalescing.
    const fresh = store.push({ kind: 'approval_needed', title: 'Approve B', conversationId: 'conv-1', nowIso: iso(65_000) });
    expect(fresh.count).toBe(1);
    expect(fresh.readAt).toBeUndefined();
    expect(store.unreadCount()).toBe(1);
    expect(store.list({ unreadOnly: true }).map((r) => r.id)).toEqual([fresh.id]);
  });

  it('paginates with afterId: returns only items older than the cursor record', () => {
    const store = createInMemoryNotificationStore();
    const pushed: NotificationRecord[] = [];
    for (let i = 0; i < 5; i += 1) {
      pushed.push(
        store.push({ kind: 'scheduled_done', title: `Run ${i}`, conversationId: `conv-${i}`, nowIso: iso(i * 20_000) }),
      );
    }
    // Newest-first: [4,3,2,1,0]
    const page1 = store.list({ limit: 2 });
    expect(page1.map((r) => r.title)).toEqual(['Run 4', 'Run 3']);

    const page2 = store.list({ limit: 2, afterId: page1[page1.length - 1].id });
    expect(page2.map((r) => r.title)).toEqual(['Run 2', 'Run 1']);

    const page3 = store.list({ limit: 2, afterId: page2[page2.length - 1].id });
    expect(page3.map((r) => r.title)).toEqual(['Run 0']);

    const page4 = store.list({ limit: 2, afterId: page3[0].id });
    expect(page4).toEqual([]);

    expect(store.list({ afterId: 'ntf-does-not-exist' })).toEqual([]);
    expect(store.list({ limit: 2 }).map((r) => r.id)).toEqual([pushed[4].id, pushed[3].id]);
  });

  it('retains only the 100 newest records', () => {
    const store = createInMemoryNotificationStore();
    for (let i = 0; i < 105; i += 1) {
      store.push({ kind: 'system', title: `N${i}`, conversationId: `conv-${i}`, nowIso: iso(i * 20_000) });
    }
    const listed = store.list();
    expect(listed).toHaveLength(100);
    expect(listed[0].title).toBe('N104');
    expect(listed[listed.length - 1].title).toBe('N5');
    expect(listed.some((r) => r.title === 'N4')).toBe(false);
    expect(store.list({ limit: 500 })).toHaveLength(100);
    expect(store.unreadCount()).toBe(100);
  });

  it('returns deep copies: mutating a returned record or list entry does not affect the store', () => {
    const store = createInMemoryNotificationStore();
    const pushed = store.push({ kind: 'system', title: 'Original', body: 'body', nowIso: iso(0) });
    pushed.title = 'Mutated';
    pushed.count = 99;

    const listed = store.list();
    listed[0].title = 'Mutated again';
    listed[0].readAt = iso(1_000);

    const reread = store.list()[0];
    expect(reread.title).toBe('Original');
    expect(reread.count).toBe(1);
    expect(reread.readAt).toBeUndefined();
    expect(store.unreadCount()).toBe(1);
  });
});

describe('createKvNotificationStore', () => {
  it('round-trips through kv: a reopened store sees pushes, coalescing and markAllRead from the first', () => {
    const { kv, backing } = fakeKv();
    const store = createKvNotificationStore(kv);
    const first = store.push({ kind: 'task_finished', title: 'Job', body: 'ok', conversationId: 'conv-9', nowIso: iso(0) });
    const coalesced = store.push({ kind: 'task_finished', title: 'Job (again)', conversationId: 'conv-9', nowIso: iso(5_000) });
    expect(coalesced.id).toBe(first.id);
    expect(coalesced.count).toBe(2);
    expect(backing.has('notificationsV1')).toBe(true);

    const reopened = createKvNotificationStore(kv);
    expect(reopened.list()).toHaveLength(1);
    expect(reopened.list()[0]).toMatchObject({ id: first.id, title: 'Job (again)', count: 2, conversationId: 'conv-9' });
    expect(reopened.unreadCount()).toBe(1);

    expect(reopened.markAllRead(iso(9_000))).toBe(1);
    const again = createKvNotificationStore(kv);
    expect(again.unreadCount()).toBe(0);
    expect(again.list()[0].readAt).toBe(iso(9_000));
    expect(store.unreadCount()).toBe(0);
  });

  it('honours a custom kv key and treats a missing/non-array value as empty', () => {
    const { kv, backing } = fakeKv();
    const custom = createKvNotificationStore(kv, 'myNotifications');
    custom.push({ kind: 'system', title: 'Custom', nowIso: iso(0) });
    expect(backing.has('myNotifications')).toBe(true);
    expect(backing.has('notificationsV1')).toBe(false);
    expect(createKvNotificationStore(kv).list()).toEqual([]);

    backing.set('notificationsV1', 'not-an-array');
    expect(createKvNotificationStore(kv).list()).toEqual([]);
    expect(createKvNotificationStore(kv).unreadCount()).toBe(0);
  });
});

describe('registerNotifications', () => {
  let server: Server | undefined;
  let baseUrl = '';

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function startApp(store: NotificationStore) {
    const app = express();
    app.use(express.json());
    registerNotifications(app, { store });
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    return store;
  }

  function seed(store: NotificationStore, count: number): NotificationRecord[] {
    const pushed: NotificationRecord[] = [];
    for (let i = 0; i < count; i += 1) {
      pushed.push(
        store.push({ kind: 'scheduled_done', title: `Run ${i}`, conversationId: `conv-${i}`, nowIso: iso(i * 20_000) }),
      );
    }
    return pushed;
  }

  it('GET /api/notifications returns newest-first { notifications, unread }, honours limit/afterId/unreadOnly, and clamps limit to 1..100 with default 30', async () => {
    const store = createInMemoryNotificationStore();
    const seeded = seed(store, 35);
    await startApp(store);

    const all = await (await fetch(`${baseUrl}/api/notifications`)).json();
    expect(all.unread).toBe(35);
    expect(all.notifications).toHaveLength(30);
    expect(all.notifications[0].id).toBe(seeded[34].id);

    const limited = await (await fetch(`${baseUrl}/api/notifications?limit=2`)).json();
    expect(limited.notifications.map((n: NotificationRecord) => n.title)).toEqual(['Run 34', 'Run 33']);
    expect(limited.unread).toBe(35);

    const clampedHigh = await (await fetch(`${baseUrl}/api/notifications?limit=500`)).json();
    expect(clampedHigh.notifications).toHaveLength(35);

    const clampedLow = await (await fetch(`${baseUrl}/api/notifications?limit=0`)).json();
    expect(clampedLow.notifications).toHaveLength(1);

    const invalid = await (await fetch(`${baseUrl}/api/notifications?limit=banana`)).json();
    expect(invalid.notifications).toHaveLength(30);

    const page2 = await (
      await fetch(`${baseUrl}/api/notifications?limit=2&afterId=${limited.notifications[1].id}`)
    ).json();
    expect(page2.notifications.map((n: NotificationRecord) => n.title)).toEqual(['Run 32', 'Run 31']);
  });


  it('serves GET unreadOnly=1 and POST /api/notifications/read', async () => {
    const store = createInMemoryNotificationStore();
    seed(store, 3);
    await startApp(store);

    const before = await (await fetch(`${baseUrl}/api/notifications?unreadOnly=1`)).json();
    expect(before.notifications).toHaveLength(3);
    expect(before.unread).toBe(3);

    const readRes = await fetch(`${baseUrl}/api/notifications/read`, { method: 'POST' });
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({ updated: 3 });

    const after = await (await fetch(`${baseUrl}/api/notifications?unreadOnly=1`)).json();
    expect(after.notifications).toEqual([]);
    expect(after.unread).toBe(0);

    const listed = await (await fetch(`${baseUrl}/api/notifications`)).json();
    expect(listed.notifications).toHaveLength(3);
    expect(listed.notifications.every((n: NotificationRecord) => typeof n.readAt === 'string')).toBe(true);

    const reread = await fetch(`${baseUrl}/api/notifications/read`, { method: 'POST' });
    expect(await reread.json()).toEqual({ updated: 0 });
  });

  it('defaults to an in-memory store when none is injected', async () => {
    const app = express();
    app.use(express.json());
    const returned = registerNotifications(app);
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    returned.push({ kind: 'system', title: 'Via returned store', nowIso: iso(0) });
    const body = await (await fetch(`${baseUrl}/api/notifications`)).json();
    expect(body.unread).toBe(1);
    expect(body.notifications[0].title).toBe('Via returned store');
  });
});
