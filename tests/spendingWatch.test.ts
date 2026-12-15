import { describe, expect, it, vi } from 'vitest';
import type { WalletCardData } from '../shared/types.ts';
import {
  accrueCashback,
  analyzeSpending,
  buildSpendingActionCards,
  checkOrderStatus,
  receiptActions,
  registerSpendingWatch,
  scanSpendingWatch,
  type SpendingTransaction,
} from '../server/spendingWatch.ts';

type TxPatch = Partial<SpendingTransaction>;

function tx(id: string, patch: TxPatch = {}): SpendingTransaction {
  return {
    id,
    merchant: 'Acme',
    domain: 'acme.example',
    amountCents: 1000,
    status: 'settled',
    date: '2026-01-01T00:00:00.000Z',
    cashbackCents: 0,
    ...patch,
  };
}

function walletWith(transactions: SpendingTransaction[]): WalletCardData {
  return {
    id: 'card-test',
    last4: '0000',
    holderName: 'TEST HOLDER',
    brand: 'Visa',
    balanceCents: 100000,
    monthlyLimitCents: 100000,
    perTxnLimitCents: 25000,
    cashbackRate: 0.02,
    rewardsCents: 0,
    isDefault: true,
    frozen: false,
    autoReload: false,
    transactions,
  };
}

const suddenSeries = (latestCents: number): SpendingTransaction[] => [
  tx('s1', { amountCents: 1000, date: '2026-01-01T00:00:00.000Z' }),
  tx('s2', { amountCents: 1200, date: '2026-01-02T00:00:00.000Z' }),
  tx('s3', { amountCents: 800, date: '2026-01-03T00:00:00.000Z' }),
  tx('s4', { amountCents: latestCents, date: '2026-01-04T00:00:00.000Z' }),
];

describe('analyzeSpending', () => {
  it('flags a sudden increase at the 1.5x / +$5 threshold', () => {
    const findings = analyzeSpending(suddenSeries(2000));
    expect(findings.suddenIncreases).toHaveLength(1);
    const flag = findings.suddenIncreases[0];
    expect(flag).toMatchObject({
      merchant: 'Acme',
      domain: 'acme.example',
      latestCents: 2000,
      medianCents: 1000,
      increaseCents: 1000,
      ratio: 2,
      date: '2026-01-04T00:00:00.000Z',
    });
  });

  it('does not flag below either threshold, or on a ratio-only / amount-only spike', () => {
    // 1.49x and +$4.99: neither condition met.
    expect(analyzeSpending(suddenSeries(1499)).suddenIncreases).toEqual([]);
    // 2x but only +$1.00 over a $1.00 median: ratio met, $5 increase not met.
    const small = [
      tx('a', { amountCents: 100, date: '2026-01-01T00:00:00.000Z' }),
      tx('b', { amountCents: 100, date: '2026-01-02T00:00:00.000Z' }),
      tx('c', { amountCents: 200, date: '2026-01-03T00:00:00.000Z' }),
    ];
    expect(analyzeSpending(small).suddenIncreases).toEqual([]);
    // +$20.00 but only 1.2x a $100.00 median: amount met, ratio not met.
    const large = [
      tx('a', { amountCents: 10000, date: '2026-01-01T00:00:00.000Z' }),
      tx('b', { amountCents: 10000, date: '2026-01-02T00:00:00.000Z' }),
      tx('c', { amountCents: 12000, date: '2026-01-03T00:00:00.000Z' }),
    ];
    expect(analyzeSpending(large).suddenIncreases).toEqual([]);
  });

  it('does not flag a single charge, empty history, or a pending spike (settled only)', () => {
    expect(analyzeSpending([])).toEqual({ suddenIncreases: [], recurringCharges: [] });
    expect(analyzeSpending([tx('only')])).toEqual({ suddenIncreases: [], recurringCharges: [] });
    const pendingLatest = [
      ...suddenSeries(1000).slice(0, 3),
      tx('p', { amountCents: 99999, status: 'pending', date: '2026-01-04T00:00:00.000Z' }),
    ];
    expect(analyzeSpending(pendingLatest).suddenIncreases).toEqual([]);
  });

  it('detects a monthly recurring charge as a subscription candidate', () => {
    const streamBox = [
      tx('r1', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-01-01T00:00:00.000Z' }),
      tx('r2', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-02-01T00:00:00.000Z' }),
      tx('r3', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-03-01T00:00:00.000Z' }),
    ];
    const findings = analyzeSpending(streamBox);
    expect(findings.recurringCharges).toHaveLength(1);
    expect(findings.recurringCharges[0]).toMatchObject({
      merchant: 'StreamBox',
      domain: 'streambox.example',
      count: 3,
      medianCents: 1600,
      lastDate: '2026-03-01T00:00:00.000Z',
      cadenceDays: 30,
      roughlyMonthly: true,
    });
    // Two charges are not a recurring candidate.
    expect(analyzeSpending(streamBox.slice(0, 2)).recurringCharges).toEqual([]);
  });
});

describe('accrueCashback', () => {
  it('accrues from a fraction rate, bare bps, and explicit rate objects', () => {
    expect(accrueCashback(10000, 0.05)).toBe(500);
    expect(accrueCashback(10000, 500)).toBe(500);
    expect(accrueCashback(10000, { rateBps: 500 })).toBe(500);
    expect(accrueCashback(10000, { rate: 0.05 })).toBe(500);
  });

  it('rounds half up to integer cents and accrues 0 on unusable input', () => {
    expect(accrueCashback(25, 0.02)).toBe(1); // 0.5 -> 1 (half up)
    expect(accrueCashback(199, { bps: 500 })).toBe(10); // 9.95 -> 10
    expect(accrueCashback(0, 0.05)).toBe(0);
    expect(accrueCashback(-500, 0.05)).toBe(0);
    expect(accrueCashback(1000, -0.05)).toBe(0);
  });
});

describe('buildSpendingActionCards', () => {
  it('builds prompt-button proactivity cards and dedupes by existing title', () => {
    const findings = analyzeSpending([
      ...suddenSeries(2000),
      tx('r1', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-01-01T00:00:00.000Z' }),
      tx('r2', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-02-01T00:00:00.000Z' }),
      tx('r3', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-03-01T00:00:00.000Z' }),
    ]);
    const cards = buildSpendingActionCards(findings, [], { now: '2026-03-02T00:00:00.000Z' });
    // Acme's 4-charge sudden series also meets the >=3-charges recurring rule,
    // so the batch is: Acme sudden + Acme recurring + StreamBox recurring.
    expect(cards).toHaveLength(3);
    expect(cards.every((c) => c.kind === 'proactivity_card' && c.taskState === 'idle')).toBe(true);

    const sudden = cards[0];
    const recurring = cards.find((c) => ((c.payload as { buttons: { prompt: string }[] }).buttons[0].prompt.startsWith('Cancel my StreamBox subscription')))!;
    const suddenPayload = sudden.payload as { matter: string; buttons: { type: string; prompt: string }[] };
    expect(suddenPayload.buttons[0].type).toBe('prompt');
    expect(suddenPayload.buttons[0].prompt.startsWith('Review the sudden increase at Acme')).toBe(true);
    expect(suddenPayload.matter).toContain('with your approval');

    const recurringPayload = recurring.payload as { matter: string; buttons: { type: string; prompt: string }[] };
    expect(recurringPayload.buttons[0].type).toBe('prompt');
    expect(recurringPayload.buttons[0].prompt.startsWith('Cancel my StreamBox subscription')).toBe(true);
    expect(recurringPayload.matter).toContain('no cancellation happens without your approval');

    // No wallet secrets leak into cards (synthetic values used only in fixtures).
    const serialized = JSON.stringify(cards);
    expect(serialized).not.toContain('0000');
    expect(serialized).not.toContain('TEST HOLDER');

    const existingTitles = cards.map((c) => (c.payload as { matter: string }).matter);
    expect(buildSpendingActionCards(findings, existingTitles, { now: '2026-03-02T00:00:00.000Z' })).toEqual([]);
  });
});

describe('receiptActions', () => {
  it('suggests return/refund/cancel prompts for a settled receipt only', () => {
    const actions = receiptActions(tx('receipt', { merchant: 'Acme', amountCents: 1299, date: '2026-01-05T00:00:00.000Z' }));
    expect(actions.map((a) => a.label)).toEqual(['Return', 'Refund', 'Cancel']);
    expect(actions.every((a) => a.type === 'prompt' && a.prompt.includes('Acme'))).toBe(true);
    expect(receiptActions(tx('pending', { status: 'pending' }))).toEqual([]);
  });
});

describe('checkOrderStatus', () => {
  it("defaults honestly to 'unknown' and never fabricates a carrier state", async () => {
    await expect(checkOrderStatus('order-1')).resolves.toEqual({ orderId: 'order-1', status: 'unknown', source: 'default' });
    await expect(checkOrderStatus('order-2', async () => ({ status: 'Shipped' }))).resolves.toEqual({
      orderId: 'order-2',
      status: 'shipped',
      source: 'fetcher',
    });
    await expect(
      checkOrderStatus('order-3', async () => {
        throw new Error('provider down');
      }),
    ).resolves.toEqual({ orderId: 'order-3', status: 'unknown', source: 'fetcher', error: 'fetcher_error' });
  });
});

describe('scanSpendingWatch + registerSpendingWatch', () => {
  const scannedWallet = () =>
    walletWith([
      ...suddenSeries(2000),
      tx('r1', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-02-01T00:00:00.000Z' }),
      tx('r2', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-03-01T00:00:00.000Z' }),
      tx('r3', { merchant: 'StreamBox', domain: 'streambox.example', amountCents: 1600, date: '2026-04-01T00:00:00.000Z' }),
    ]);

  it('publishes cards through the injected sink and dedupes on rescan', async () => {
    const published: unknown[] = [];
    const deps = {
      getWallet: () => scannedWallet(),
      getHomeCards: () => [],
      saveHomeCard: vi.fn((card: unknown) => {
        published.push(card);
      }),
      now: '2026-04-02T00:00:00.000Z',
    };
    const first = await scanSpendingWatch(deps);
    expect(first.findings.suddenIncreases).toHaveLength(1);
    // Acme (4 settled charges) and StreamBox (3) both meet the >=3 recurring rule.
    expect(first.findings.recurringCharges).toHaveLength(2);
    expect(first.cardsCreated).toHaveLength(3);
    expect(first.cardsCreatedCount).toBe(3);
    expect(published).toHaveLength(3);
    expect(deps.saveHomeCard).toHaveBeenCalledTimes(3);

    const rescanTitles = first.cardsCreated.map((c) => (c.payload as { matter: string }).matter);
    const second = await scanSpendingWatch({ ...deps, listExistingTitles: () => rescanTitles, getHomeCards: () => first.cardsCreated });
    expect(second.cardsCreated).toEqual([]);
    expect(published).toHaveLength(3);
  });

  it('registers analysis-only GET and publishing POST endpoints', async () => {
    const handlers = new Map<string, (req: unknown, res: unknown) => Promise<void>>();
    const fakeApp = {
      get: (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => handlers.set(`GET ${path}`, handler),
      post: (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => handlers.set(`POST ${path}`, handler),
    };
    const saved: unknown[] = [];
    registerSpendingWatch(fakeApp as never, {
      getWallet: () => scannedWallet(),
      getHomeCards: () => [],
      saveHomeCard: (card: unknown) => {
        saved.push(card);
      },
      now: '2026-04-02T00:00:00.000Z',
    });

    const makeRes = () => {
      const res = {
        statusCode: 200,
        body: undefined as unknown,
        status(code: number) {
          this.statusCode = code;
          return this;
        },
        json(payload: unknown) {
          this.body = payload;
          return this;
        },
      };
      return res;
    };

    const getRes = makeRes();
    await handlers.get('GET /api/spending-watch')!({}, getRes);
    expect(getRes.statusCode).toBe(200);
    expect((getRes.body as { findings: { suddenIncreases: unknown[] } }).findings.suddenIncreases).toHaveLength(1);
    expect(saved).toHaveLength(0);

    const postRes = makeRes();
    await handlers.get('POST /api/spending-watch/scan')!({}, postRes);
    expect(postRes.statusCode).toBe(200);
    expect(saved).toHaveLength(3);
    expect((postRes.body as { cardsCreatedCount: number }).cardsCreatedCount).toBe(3);
  });
});
