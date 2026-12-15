import { afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import { NO_MSG_SENTINEL } from '../server/markCapabilities.ts';
import {
  DEFAULT_PACED_STAGGER_MS,
  MAX_PACED_STEPS,
  cancelPacedChain,
  createKvPacedStore,
  listPacedChains,
  registerPacedFollowUps,
  runDuePacedFollowUps,
  schedulePacedSteps,
  type PacedChain,
  type PacedRunTurn,
  type PacedStore,
} from '../server/pacedFollowUps.ts';

const T0 = new Date('2026-12-12T10:00:00.000Z');
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs);

/** Fake store implementing the port, with a save counter for persistence assertions. */
class FakeStore implements PacedStore {
  chains: PacedChain[] = [];
  saveCount = 0;
  load(): PacedChain[] {
    return structuredClone(this.chains);
  }
  save(chains: PacedChain[]): void {
    this.saveCount += 1;
    this.chains = structuredClone(chains);
  }
}

function scheduleThree(store: FakeStore) {
  return schedulePacedSteps({
    conversationId: 'conv-1',
    title: 'Movie night',
    steps: [
      { label: 'Ticket', prompt: 'Find movie tickets' },
      { label: 'Parking', prompt: 'Check parking near the cinema' },
      { label: 'QR', prompt: 'Send the QR code', delayMs: 30 * 60_000 },
    ],
    store,
    now: T0,
  });
}

describe('schedulePacedSteps', () => {
  it('computes dueAt stagger: first step immediate, then default stagger, explicit delay honoured', () => {
    const store = new FakeStore();
    const chain = scheduleThree(store);
    expect(chain.steps.map((s) => s.dueAt)).toEqual([
      T0.toISOString(),
      at(DEFAULT_PACED_STAGGER_MS).toISOString(),
      at(30 * 60_000).toISOString(),
    ]);
    expect(chain.steps.map((s) => s.status)).toEqual(['pending', 'pending', 'pending']);
    expect(chain.steps.every((s) => s.chainId === chain.id)).toBe(true);
    expect(chain.conversationId).toBe('conv-1');
    expect(listPacedChains(store)).toHaveLength(1);
  });

  it('honours an explicit dueAt and derives a default label from the prompt', () => {
    const store = new FakeStore();
    const chain = schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [{ prompt: 'Remind me about the theatre', dueAt: at(3_600_000).toISOString() }],
      store,
      now: T0,
    });
    expect(chain.steps[0].dueAt).toBe(at(3_600_000).toISOString());
    expect(chain.steps[0].label).toBe('Remind me about the theatre');
    expect(chain.title).toBe(chain.steps[0].label);
  });

  it('rejects more than 8 steps, empty prompts, sensitive prompts, and horizons past 7 days', () => {
    const store = new FakeStore();
    const many = Array.from({ length: MAX_PACED_STEPS + 1 }, (_, i) => ({ prompt: `Step ${i + 1}` }));
    expect(() =>
      schedulePacedSteps({ conversationId: 'c', steps: many, store, now: T0 }),
    ).toThrow(/at most 8/);
    expect(() =>
      schedulePacedSteps({ conversationId: 'c', steps: [{ prompt: '   ' }], store, now: T0 }),
    ).toThrow(/prompt is required/);
    expect(() =>
      schedulePacedSteps({
        conversationId: 'c',
        steps: [{ prompt: 'Check this sk-abcdefghij1234567890 for me' }],
        store,
        now: T0,
      }),
    ).toThrow(/sensitive/);
    expect(() =>
      schedulePacedSteps({
        conversationId: 'c',
        steps: [{ prompt: 'Too far out', delayMs: 8 * 24 * 60 * 60 * 1000 }],
        store,
        now: T0,
      }),
    ).toThrow(/horizon/);
    expect(store.chains).toHaveLength(0);
  });
});

describe('runDuePacedFollowUps', () => {
  it('keeps cancellation and new chains created while another step is running', async () => {
    const store = new FakeStore();
    const first = scheduleThree(store);
    await runDuePacedFollowUps({
      store, now: T0,
      runTurn: async () => {
        cancelPacedChain(first.id, store);
        scheduleThree(store);
        return { content: 'Finished first step', messageId: 'm1' };
      },
    });
    const chains = store.load();
    expect(chains).toHaveLength(2);
    expect(chains[0].cancelled).toBe(true);
    expect(chains[0].steps[0]).toMatchObject({ status: 'done', messageId: 'm1' });
    expect(chains[1].steps[0].status).toBe('pending');
  });

  it('runs only the earliest due step per chain per tick', async () => {
    const store = new FakeStore();
    scheduleThree(store);
    const runTurn = vi.fn<PacedRunTurn>(async ({ userText }) => ({
      id: `msg-${userText}`,
      content: `ok: ${userText}`,
    }));
    const tickAt = at(120_000); // steps 1 and 2 both due by now
    const first = await runDuePacedFollowUps({ store, runTurn, now: tickAt });
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn).toHaveBeenCalledWith({ conversationId: 'conv-1', userText: 'Find movie tickets' });
    expect(first.outcomes).toEqual([
      expect.objectContaining({ status: 'done', messageId: 'msg-Find movie tickets' }),
    ]);
    const afterFirst = listPacedChains(store)[0];
    expect(afterFirst.steps.map((s) => s.status)).toEqual(['done', 'pending', 'pending']);
    expect(afterFirst.steps[0].ranAt).toBe(tickAt.toISOString());

    await runDuePacedFollowUps({ store, runTurn, now: tickAt });
    expect(runTurn).toHaveBeenCalledTimes(2);
    expect(listPacedChains(store)[0].steps.map((s) => s.status)).toEqual([
      'done',
      'done',
      'pending',
    ]);
  });

  it('leaves not-yet-due steps untouched', async () => {
    const store = new FakeStore();
    schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [{ prompt: 'Later', delayMs: 3_600_000 }],
      store,
      now: T0,
    });
    const runTurn = vi.fn<PacedRunTurn>(async () => ({ id: 'm', content: 'hi' }));
    const summary = await runDuePacedFollowUps({ store, runTurn, now: at(1_000) });
    expect(runTurn).not.toHaveBeenCalled();
    expect(summary.outcomes).toEqual([]);
    expect(listPacedChains(store)[0].steps[0].status).toBe('pending');
  });

  it('suppresses a NO_MSG reply and makes the next step runnable on the next tick only', async () => {
    const store = new FakeStore();
    schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [
        { prompt: 'Silent check', delayMs: 0 },
        { prompt: 'Next thing', delayMs: 0 },
      ],
      store,
      now: T0,
    });
    const runTurn = vi
      .fn<PacedRunTurn>()
      .mockResolvedValueOnce({ id: 'm-silent', content: NO_MSG_SENTINEL })
      .mockResolvedValueOnce({ id: 'm-next', content: 'Here it is' });

    const first = await runDuePacedFollowUps({ store, runTurn, now: T0 });
    expect(first.outcomes[0].status).toBe('suppressed');
    expect(listPacedChains(store)[0].steps.map((s) => s.status)).toEqual(['suppressed', 'pending']);

    await runDuePacedFollowUps({ store, runTurn, now: T0 });
    const chain = listPacedChains(store)[0];
    expect(chain.steps.map((s) => s.status)).toEqual(['suppressed', 'done']);
    expect(chain.steps[1].messageId).toBe('m-next');
    expect(runTurn).toHaveBeenCalledTimes(2);
  });

  it('suppresses a backtick-wrapped NO_MSG reply (model markdown leak)', async () => {
    const store = new FakeStore();
    schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [{ prompt: 'Silent check', delayMs: 0 }],
      store,
      now: T0,
    });
    const runTurn = vi
      .fn<PacedRunTurn>()
      .mockResolvedValueOnce({ id: 'm-silent', content: '`<NO_MSG>`' });
    const first = await runDuePacedFollowUps({ store, runTurn, now: T0 });
    expect(first.outcomes[0].status).toBe('suppressed');
  });

  it('marks a throwing step failed, records the error, and halts the chain', async () => {
    const store = new FakeStore();
    schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [
        { prompt: 'Boom', delayMs: 0 },
        { prompt: 'Never runs', delayMs: 0 },
      ],
      store,
      now: T0,
    });
    const runTurn = vi.fn<PacedRunTurn>(async () => {
      throw new Error('provider down');
    });
    const summary = await runDuePacedFollowUps({ store, runTurn, now: T0 });
    expect(summary.outcomes[0]).toMatchObject({ status: 'failed', error: 'provider down' });
    const chain = listPacedChains(store)[0];
    expect(chain.halted).toBe(true);
    expect(chain.steps.map((s) => s.status)).toEqual(['failed', 'pending']);
    expect(chain.steps[0].error).toBe('provider down');

    await runDuePacedFollowUps({ store, runTurn, now: T0 });
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(listPacedChains(store)[0].steps[1].status).toBe('pending');
  });

  it('persists after each step (running transition + outcome)', async () => {
    const store = new FakeStore();
    schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [{ prompt: 'Once', delayMs: 0 }],
      store,
      now: T0,
    });
    const savesAfterSchedule = store.saveCount;
    await runDuePacedFollowUps({
      store,
      runTurn: async () => ({ id: 'm1', content: 'done' }),
      now: T0,
    });
    expect(store.saveCount).toBe(savesAfterSchedule + 2);
  });

  it('cancel prevents any run', async () => {
    const store = new FakeStore();
    const chain = schedulePacedSteps({
      conversationId: 'conv-1',
      steps: [{ prompt: 'Cancelled step', delayMs: 0 }],
      store,
      now: T0,
    });
    const cancelled = cancelPacedChain(chain.id, store);
    expect(cancelled?.cancelled).toBe(true);
    expect(cancelPacedChain('paced-missing', store)).toBeNull();

    const runTurn = vi.fn<PacedRunTurn>(async () => ({ id: 'm', content: 'hi' }));
    await runDuePacedFollowUps({ store, runTurn, now: T0 });
    expect(runTurn).not.toHaveBeenCalled();
    expect(listPacedChains(store)[0].steps[0].status).toBe('pending');
  });
});

describe('createKvPacedStore', () => {
  it('round-trips chains through a Map-backed kv port', () => {
    const backing = new Map<string, unknown>();
    const kv = {
      get: (key: string) => backing.get(key) ?? null,
      set: (key: string, value: unknown) => void backing.set(key, structuredClone(value)),
    };
    const store = createKvPacedStore(kv);
    schedulePacedSteps({
      conversationId: 'conv-9',
      steps: [{ prompt: 'Persisted', delayMs: 0 }],
      store,
      now: T0,
    });
    const reopened = createKvPacedStore(kv);
    expect(listPacedChains(reopened)).toHaveLength(1);
    expect(listPacedChains(reopened)[0].steps[0].prompt).toBe('Persisted');
    expect(listPacedChains(reopened, { conversationId: 'conv-9' })).toHaveLength(1);
    expect(listPacedChains(reopened, { conversationId: 'other' })).toHaveLength(0);
  });
});

describe('registerPacedFollowUps', () => {
  let server: Server | undefined;
  let baseUrl = '';

  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  async function startApp(deps: Parameters<typeof registerPacedFollowUps>[1]) {
    const app = express();
    app.use(express.json());
    const store = registerPacedFollowUps(app, deps);
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once('listening', resolve));
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    return store;
  }

  it('serves schedule/list/cancel and honestly 501s run-due without a runTurn', async () => {
    const store = await startApp({ store: new FakeStore(), now: () => T0 });
    const scheduleRes = await fetch(`${baseUrl}/api/paced-followups/schedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'conv-http',
        steps: [{ prompt: 'HTTP step', delayMs: 0 }],
      }),
    });
    expect(scheduleRes.status).toBe(201);
    const { chain } = await scheduleRes.json();
    expect(chain.steps[0].dueAt).toBe(T0.toISOString());

    const listRes = await fetch(`${baseUrl}/api/paced-followups?conversationId=conv-http`);
    expect(((await listRes.json()) as { chains: unknown[] }).chains).toHaveLength(1);

    const runRes = await fetch(`${baseUrl}/api/paced-followups/run-due`, { method: 'POST' });
    expect(runRes.status).toBe(501);

    const cancelRes = await fetch(`${baseUrl}/api/paced-followups/${chain.id}/cancel`, {
      method: 'POST',
    });
    expect(cancelRes.status).toBe(200);
    expect(listPacedChains(store)[0].cancelled).toBe(true);

    const missingRes = await fetch(`${baseUrl}/api/paced-followups/paced-nope/cancel`, {
      method: 'POST',
    });
    expect(missingRes.status).toBe(404);
  });

  it('runs due steps over HTTP when a runTurn is injected', async () => {
    await startApp({
      store: new FakeStore(),
      now: () => T0,
      runTurn: async () => ({ id: 'm-http', content: 'ran over http' }),
    });
    const scheduleRes = await fetch(`${baseUrl}/api/paced-followups/schedule`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'conv-http',
        steps: [{ prompt: 'HTTP step', delayMs: 0 }],
      }),
    });
    expect(scheduleRes.status).toBe(201);
    const runRes = await fetch(`${baseUrl}/api/paced-followups/run-due`, { method: 'POST' });
    expect(runRes.status).toBe(200);
    const summary = await runRes.json();
    expect(summary.outcomes[0]).toMatchObject({ status: 'done', messageId: 'm-http' });
  });
});
