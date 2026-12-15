import type { Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../server/index';
import { db, getBilling, getHomeCards, getMessages, getScheduledTasks, getWallet, saveMessage, updatePreferences } from '../server/db';
import { runAgentTurn } from '../server/agent';
import * as core from '../server/markCoreClient';
import { runScheduledTaskWithSilence } from '../server/markCapabilities';
import { repairSchedule, resolveSchedule } from '../server/schedule';

describe('local calendar and interval schedules', () => {
  it('uses the next local wall time, including noon, midnight and week rollover', () => {
    const sunday = new Date(2026, 11, 13, 9, 0);
    expect(resolveSchedule('Every Sunday at 9:00 AM', sunday)).toMatchObject({
      cronOrInterval: 'weekly:sun:09:00', nextRunAt: new Date(2026, 11, 20, 9).toISOString(),
    });
    expect(resolveSchedule('Every day at 12:00 PM', sunday)?.nextRunAt).toBe(new Date(2026, 11, 13, 12).toISOString());
    expect(resolveSchedule('Every day at 12:00 AM', sunday)?.nextRunAt).toBe(new Date(2026, 11, 14, 0).toISOString());
    expect(resolveSchedule('daily:17:35', sunday)?.nextRunAt).toBe(new Date(2026, 11, 13, 17, 35).toISOString());
    expect(resolveSchedule('Every day at 25:61', sunday)).toBeNull();
  });

  it('repairs a legacy time without resetting a valid overdue slot on the next boot', () => {
    const task = {
      id: 'old', name: 'Morning', prompt: 'News', enabled: false, runs: [],
      scheduleDescribe: 'Every day at 07:30', cronOrInterval: 'daily:09:00', nextRunAt: '2026-12-14T00:18:30.000Z',
    };
    const repaired = repairSchedule(task, new Date(2026, 11, 13, 10));
    expect(repaired).toMatchObject({ enabled: false, cronOrInterval: 'daily:07:30', nextRunAt: new Date(2026, 11, 14, 7, 30).toISOString() });
    expect(repairSchedule(repaired, new Date(2026, 11, 15))).toEqual(repaired);
  });

  it('skips missed intervals without shifting the cadence by the duration of the work', () => {
    const next = resolveSchedule('interval:15m', new Date('2026-12-13T09:33Z'), '2026-12-13T09:00Z');
    expect(next?.nextRunAt).toBe('2026-12-13T09:45:00.000Z');
  });
});

describe('integrated HTTP and persistence boundaries', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'fixture', dailyMemoryAutoExtract: false });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const send = (path: string, body: unknown = {}, method = 'POST') => fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = (text: string) => ({ text, toolEvents: [], modelUsed: 'fixture', engine: 'fixture' });
  function order(id: string, figure: string, cancelled = false) {
    saveMessage({
      id, conversationId: 'shop', role: 'assistant', content: 'Order', createdAt: new Date().toISOString(),
      presentation: { kind: 'order_summary', order: {
        merchant: 'Cafe', total: { label: 'Total', figure }, items: [], lines: [], status: cancelled ? 'cancelled' : 'pending',
      } },
    });
    return `/conversations/shop/order/${id}/pay`;
  }

  it('deduplicates concurrent authorizations, including the ledger and cashback', async () => {
    const path = order('coffee', '$12.50');
    const before = getWallet();
    const [a, b] = await Promise.all([send(path), send(path)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const after = getWallet();
    expect(after.balanceCents).toBe(before.balanceCents - 1250);
    expect(after.rewardsCents).toBe(before.rewardsCents + Math.round(1250 * before.cashbackRate));
    expect(after.transactions).toHaveLength(before.transactions.length + 1);
  });

  it('enforces the monthly limit against settled spend', async () => {
    const previous = getWallet();
    const path = order('over-limit', '$1.50');
    try {
      await send('/wallet', { monthlyLimitCents: 100 }, 'PATCH');
      const response = await send(path);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/monthly limit/);
      expect(getWallet().balanceCents).toBe(previous.balanceCents);
    } finally {
      await send('/wallet', { monthlyLimitCents: previous.monthlyLimitCents }, 'PATCH');
    }
  });

  it('rolls back a debit if the order status cannot be persisted', async () => {
    const path = order('rollback', 'USD 20');
    const before = getWallet();
    db.exec(`CREATE TEMP TRIGGER fail_order BEFORE UPDATE ON messages WHEN OLD.id = 'rollback'
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
    try {
      const res = await send(path);
      expect(res.status).toBe(500);
      expect(await res.json()).toHaveProperty('error');
      expect(getWallet()).toEqual(before);
    } finally {
      db.exec('DROP TRIGGER fail_order');
    }
  });

  it('rejects cross-chat actions, missing totals, cancelled orders and invalid top-ups without mutations', async () => {
    const before = getWallet();
    const path = order('unrelated', '$8');
    expect((await send(path.replace('/shop/', '/elsewhere/'))).status).toBe(404);
    expect((await send(order('unknown', 'TBD'))).status).toBe(400);
    expect((await send(order('cancelled', '$1', true))).status).toBe(409);
    expect((await send('/wallet/topup', { amountDollars: -500 })).status).toBe(400);
    expect((await send('/wallet', { balanceCents: 0 }, 'PATCH')).status).toBe(400);
    expect(getWallet()).toEqual(before);
    expect((await send('/conversations/elsewhere/messages', { content: 'ok', replyToMessageId: 'unrelated' })).status).toBe(400);
    expect((await send('/conversations/elsewhere/messages', { content: 'ok', projectId: 'missing' })).status).toBe(400);
    expect(getMessages('elsewhere')).toHaveLength(0);
  });

  it('exports every thread and project without including connection credentials', async () => {
    const { project } = await (await send('/projects', { title: 'Archive' })).json();
    for (const conversationId of ['archive-main', project.conversationId]) {
      saveMessage({ id: 'message-' + conversationId, conversationId, content: 'Archive this', role: 'user', createdAt: new Date().toISOString() });
    }
    const archive = await (await fetch(base + '/export')).json();
    for (const id of ['archive-main', project.conversationId]) {
      expect(archive.conversations.some((c: { id: string }) => c.id === id)).toBe(true);
      expect(archive.messages.some((m: { conversationId: string }) => m.conversationId === id)).toBe(true);
    }
    for (const key of ['apiKeys', 'projectLockPin', 'connectedBrowserCdpUrl', 'customProvider']) {
      expect(archive.preferences).not.toHaveProperty(key);
    }
  });

  it('returns JSON for bad input and API misses instead of the SPA shell', async () => {
    const bad = await fetch(base + '/preferences', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toHaveProperty('error');
    const missing = await fetch(base + '/not-a-route');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toHaveProperty('error');
  });

  it('preserves a pause during execution and refuses duplicate runs without posting the silent token', async () => {
    const response = await send('/scheduled-tasks', { name: 'Test', prompt: 'Quiet', scheduleDescribe: 'Every 15 minutes' });
    const { task } = await response.json();
    expect(task.cronOrInterval).toBe('interval:15m');
    const path = `/scheduled-tasks/${task.id}`;
    const initial = getMessages('conv-main').length;
    const pending = Promise.withResolvers<core.MarkCoreChatResult>();
    const provider = vi.spyOn(core, 'runMarkCoreTurnStream').mockReturnValueOnce(pending.promise);
    const run = runScheduledTaskWithSilence(task, { advanceNextRun: true });
    try {
      expect((await send(path + '/run')).status).toBe(409);
      expect((await send(path, { enabled: false, id: 'wrong', runs: ['fake'] }, 'PATCH')).status).toBe(200);
    } finally {
      pending.resolve(result('^)!<NO_MSG>'));
    }
    const outcome = await run;
    expect(outcome.suppressed).toBe(true);
    expect(outcome.task).toMatchObject({ enabled: false, id: task.id });
    expect(outcome.task.runs).toHaveLength(1);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(getMessages('conv-main')).toHaveLength(initial);
  });

  it('records a failed schedule and advances a due slot instead of repeating it every tick', async () => {
    expect((await send('/scheduled-tasks', { name: 'X', prompt: 'Y', scheduleDescribe: 'Every day at 99:99' })).status).toBe(400);
    const { task } = await (await send('/scheduled-tasks', { name: 'Check', prompt: 'Report' })).json();
    db.prepare('UPDATE scheduled_tasks SET nextRunAt = ? WHERE id = ?').run('2000-01-01T09:00:00Z', task.id);
    const find = () => getScheduledTasks().find((t) => t.id === task.id)!;
    vi.spyOn(core, 'runMarkCoreTurnStream').mockRejectedValueOnce(new Error('offline'));
    await expect(runScheduledTaskWithSilence(find(), { advanceNextRun: true })).rejects.toThrow();
    expect(find().runs[0].status).toBe('error');
    expect(Date.parse(find().nextRunAt)).toBeGreaterThan(Date.now());
  });

  it('clears the Home working state on failure and posts only in the requested chat', async () => {
    const card = getHomeCards().find((c) => c.id === 'hc-mark-launch-video')!;
    vi.spyOn(core, 'runMarkCoreTurnStream').mockRejectedValueOnce(new Error('offline'));
    const res = await send(`/home/cards/${card.id}/action`, { conversationId: 'home-target' });
    expect(res.status).toBe(502);
    expect(getHomeCards().find((c) => c.id === card.id)?.taskState).toBe(card.taskState);
    expect(getMessages('home-target').map((m) => m.role)).toEqual(['user']);
  });

  it('accounts for both concurrent conversations, even when replies complete out of order', async () => {
    const before = getBilling();
    const pending = Promise.withResolvers<core.MarkCoreChatResult>();
    vi.spyOn(core, 'runMarkCoreTurnStream').mockReturnValueOnce(pending.promise).mockResolvedValueOnce(result('Second'));
    const run = (id: string) => runAgentTurn({ conversationId: id, userMessageId: id, userText: 'Count' });
    const first = run('first');
    await run('second');
    pending.resolve(result('First'));
    await first;
    expect(getBilling().usedCredits).toBe(before.usedCredits + 8);
  });
});
