import { describe, expect, it, vi } from 'vitest';
import type { HomeCard, MailMessageItem, MemoryItem, WalletCardData } from '../shared/types.ts';
import {
  considerProactiveActions,
  registerProactiveActions,
  scanProactiveActions,
  type ProactiveCardStore,
} from '../server/proactiveActions.ts';

const now = new Date('2026-12-12T12:00:00.000Z');

const memories: MemoryItem[] = [
  { id: 'mem-1', content: 'User follows Linear project updates closely', status: 'accepted', scope: 'projects', source: 'manual', createdAt: now.toISOString() },
  { id: 'mem-2', content: 'Rejected note about Linear', status: 'rejected', scope: 'projects', source: 'manual', createdAt: now.toISOString() },
];

const mail: MailMessageItem[] = [
  {
    id: 'mail-1', threadId: 'thread-1', from: 'billing@linear.app', to: ['vishu@mark.local'],
    subject: 'Linear invoice due', body: 'Your Linear invoice of $16.00 is due. Review the plan details.',
    status: 'received', createdAt: Date.parse('2026-12-11T09:00:00.000Z'),
  },
];

const wallet: WalletCardData = {
  id: 'card-mark-01', last4: '4829', holderName: 'VISHU', brand: 'Visa',
  balanceCents: 24850, monthlyLimitCents: 100000, perTxnLimitCents: 25000,
  cashbackRate: 0.02, rewardsCents: 1840, isDefault: true, frozen: false, autoReload: false,
  transactions: [
    { id: 'tx-1', merchant: 'Linear', domain: 'linear.app', amountCents: 1600, status: 'settled', date: '2026-12-10T00:00:00.000Z', cashbackCents: 32 },
    { id: 'tx-2', merchant: 'Blue Bottle Coffee', amountCents: 650, status: 'settled', date: '2026-12-09T00:00:00.000Z', cashbackCents: 13 },
  ],
};

const validAction = {
  title: 'Review Linear invoice',
  matter: 'Linear invoice',
  buttonLabel: 'Review',
  prompt: 'Review the Linear invoice for $16.00 and summarize the plan',
};

function generatedCard(title: string, index: number): HomeCard {
  return {
    id: 'hc-existing-' + index,
    kind: 'proactivity_card',
    placement: { order: index + 1, group: 'alerts', dismissible: true },
    payload: {
      action: 'Review', sentence: title, task: 'Review it', reason: '', matter: title,
      generated: true, title, evidenceSource: 'mail:mail-1',
      buttons: [{ type: 'prompt', label: 'Review', prompt: 'Review it' }],
    } as unknown as HomeCard['payload'],
    taskState: 'idle',
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

function fakeStore(initial: HomeCard[] = [], dismissed: string[] = []) {
  const cards = [...initial];
  const store: ProactiveCardStore = {
    getCards: () => cards,
    saveCard: (card) => { cards.push(card); },
    dismissedTitles: () => dismissed,
  };
  return { cards, store };
}

function fakeRes() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) { res.statusCode = code; return res; },
    json(payload: unknown) { res.body = payload; return res; },
  };
  return res;
}

describe('proactive action buttons', () => {
  it('publishes no card when the model decides null', async () => {
    const { cards, store } = fakeStore();
    const decide = vi.fn(async (_prompt: string) => 'null');
    const created = await considerProactiveActions({ memories, mail, wallet, openItems: [], decide, now, store });
    expect(created).toEqual([]);
    expect(cards).toEqual([]);
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0][0]).toContain('Default to null');
    expect(decide.mock.calls[0][0]).toContain('Linear invoice due');
  });

  it('publishes one grounded prompt-button card from a valid action', async () => {
    const { cards, store } = fakeStore();
    const decide = async () => JSON.stringify([validAction]);
    const created = await considerProactiveActions({ memories, mail, wallet, openItems: [], decide, now, store });
    expect(created).toHaveLength(1);
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card.kind).toBe('proactivity_card');
    const payload = card.payload as unknown as {
      generated: boolean; title: string; evidenceSource: string; sentence: string;
      buttons: Array<{ type: string; label: string; prompt: string }>;
    };
    expect(payload.generated).toBe(true);
    expect(payload.title).toBe('Review Linear invoice');
    expect(payload.sentence).toBe('Linear invoice');
    expect(payload.evidenceSource).toBe('mail:mail-1');
    expect(payload.buttons).toEqual([{ type: 'prompt', label: 'Review', prompt: validAction.prompt }]);
  });

  it('suppresses duplicate titles against active cards and dismissed titles', async () => {
    const decide = async () => JSON.stringify([validAction]);

    const active = fakeStore([generatedCard('Review Linear invoice', 0)]);
    expect(await considerProactiveActions({ memories, mail, wallet, decide, now, store: active.store })).toEqual([]);
    expect(active.cards).toHaveLength(1);

    const dismissed = fakeStore([], ['Review Linear invoice']);
    expect(await considerProactiveActions({ memories, mail, wallet, decide, now, store: dismissed.store })).toEqual([]);
    expect(dismissed.cards).toEqual([]);
  });

  it('suppresses work at the active-generated cap without calling the model', async () => {
    const { cards, store } = fakeStore([0, 1, 2, 3, 4].map((i) => generatedCard('Existing topic ' + i, i)));
    const decide = vi.fn(async () => JSON.stringify([validAction]));
    expect(await considerProactiveActions({ memories, mail, wallet, decide, now, store })).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
    expect(cards).toHaveLength(5);
  });

  it('rejects sensitive content in a proposal', async () => {
    const { cards, store } = fakeStore();
    const decide = async () => JSON.stringify([{
      ...validAction,
      prompt: 'Review the Linear invoice using my password and api_key sk-abcdef123456',
    }]);
    expect(await considerProactiveActions({ memories, mail, wallet, decide, now, store })).toEqual([]);
    expect(cards).toEqual([]);
  });

  it('rejects ungrounded amounts and invented merchants', async () => {
    const amountStore = fakeStore();
    const inventedAmount = async () => JSON.stringify([{ ...validAction, prompt: 'Review the Linear charge of $999.00' }]);
    expect(await considerProactiveActions({ memories, mail, wallet, decide: inventedAmount, now, store: amountStore.store })).toEqual([]);
    expect(amountStore.cards).toEqual([]);

    const merchantStore = fakeStore();
    const inventedMerchant = async () => JSON.stringify([{
      title: 'Cancel Netflix subscription', matter: 'Netflix subscription', buttonLabel: 'Cancel',
      prompt: 'Cancel the Netflix subscription now',
    }]);
    expect(await considerProactiveActions({ memories, mail, wallet, decide: inventedMerchant, now, store: merchantStore.store })).toEqual([]);
    expect(merchantStore.cards).toEqual([]);
  });

  it('rejects over-length titles and prompts', async () => {
    const { cards, store } = fakeStore();
    const decide = async () => JSON.stringify([
      { ...validAction, title: 'Review Linear invoice ' + 'x'.repeat(50) },
      { ...validAction, title: 'Review the other Linear invoice', prompt: 'Review it. ' + 'detail '.repeat(80) },
    ]);
    expect(await considerProactiveActions({ memories, mail, wallet, decide, now, store })).toEqual([]);
    expect(cards).toEqual([]);
  });

  it('never calls the model with no evidence', async () => {
    const { cards, store } = fakeStore();
    const decide = vi.fn(async () => JSON.stringify([validAction]));
    expect(await considerProactiveActions({ memories: [], mail: [], wallet: null, openItems: [], decide, now, store })).toEqual([]);
    expect(decide).not.toHaveBeenCalled();
    expect(cards).toEqual([]);
  });

  it('scanProactiveActions reads injected state and publishes through the injected sink', async () => {
    const { cards, store } = fakeStore();
    const decide = async () => JSON.stringify(validAction);
    const created = await scanProactiveActions(decide, {
      ...store,
      getMemories: () => memories,
      listMail: () => mail,
      getWallet: () => wallet,
      getOpenItems: () => [],
      now,
    });
    expect(created).toHaveLength(1);
    expect(cards).toHaveLength(1);
    expect(cards[0].kind).toBe('proactivity_card');
  });

  it('registerProactiveActions returns an honest 501 without a decide function, and scans with one', async () => {
    let handler: ((req: unknown, res: unknown) => Promise<void>) | undefined;
    const app = { post: (_path: string, fn: typeof handler) => { handler = fn; } };

    registerProactiveActions(app as never);
    const denied = fakeRes();
    await handler!({}, denied);
    expect(denied.statusCode).toBe(501);
    expect(denied.body).toEqual({ error: 'No model decide function configured' });

    const { cards, store } = fakeStore();
    registerProactiveActions(app as never, {
      decide: async () => JSON.stringify([validAction]),
      deps: { ...store, getMemories: () => memories, listMail: () => mail, getWallet: () => wallet, getOpenItems: () => [], now },
    });
    const ok = fakeRes();
    await handler!({}, ok);
    expect((ok.body as { count: number }).count).toBe(1);
    expect(cards).toHaveLength(1);
  });
});