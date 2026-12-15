/**
 * Slice D — Spending watch, receipt actions, and order-status watcher.
 *
 * Local equivalent of Mark Card bill intelligence: find sudden settled-charge
 * increases and recurring (subscription-candidate) charges in the wallet,
 * publish "prompt" proactivity cards for them, suggest actions from a settled
 * receipt, and check an order status through an injected fetcher.
 *
 * Honesty rules enforced here:
 * - Pure analysis only ever reads the transactions it is handed. Empty or
 *   short history yields empty findings — nothing is invented.
 * - The default order fetcher reports { status: 'unknown' }. A real
 *   'shipped'/'delivered' status can only come from an injected fetcher.
 * - Card buttons are type 'prompt': tapping one executes through the existing
 *   POST /api/home/cards/:id/action endpoint, which runs the agent. Any actual
 *   cancel/return/negotiation happens in that agent/Handoff turn, behind the
 *   existing approval gates — the card matter text says so explicitly.
 * - No wallet secrets (number, holder, balance, limits) are copied into
 *   findings, cards, or prompts — merchant/domain/amounts/dates from the
 *   transaction data only.
 *
 * Pure functions take no clock: ordering and cadences derive from transaction
 * dates. The impure boundary (scanSpendingWatch / registerSpendingWatch) is
 * the only place that reads "now" or the live wallet/db.
 */
import type { Express, Request, Response } from 'express';
import type { HomeCard, ProactivityCardPayload, WalletCardData } from '../shared/types.ts';
import {
  getHomeCards as getHomeCardsDefault,
  getWallet as getWalletDefault,
  saveHomeCard as saveHomeCardDefault,
} from './db.ts';

export type SpendingTransaction = WalletCardData['transactions'][number];

export interface SuddenIncreaseFlag {
  merchant: string;
  domain?: string;
  latestCents: number;
  medianCents: number;
  increaseCents: number;
  /** latestCents / medianCents, rounded to 4 decimals. */
  ratio: number;
  /** Date of the latest (flagged) settled charge, as stored on the transaction. */
  date: string;
}

export interface RecurringCharge {
  merchant: string;
  domain?: string;
  count: number;
  medianCents: number;
  /** Date of the most recent settled charge, as stored on the transaction. */
  lastDate: string;
  /** Median gap between successive settled charges, in whole days. */
  cadenceDays: number;
  /** True when cadenceDays is in the roughly-monthly 20-45 day band. */
  roughlyMonthly: boolean;
}

export interface SpendingFindings {
  suddenIncreases: SuddenIncreaseFlag[];
  recurringCharges: RecurringCharge[];
}

export interface AnalyzeSpendingOptions {
  /** Latest charge must be at least this multiple of the prior median. Default 1.5. */
  suddenRatioThreshold?: number;
  /** Latest charge must also exceed the prior median by at least this many cents. Default 500 ($5). */
  minIncreaseCents?: number;
  /** Minimum prior settled charges needed before a sudden-increase flag. Default 2. */
  minPriors?: number;
  /** Minimum settled charges for a recurring-charge candidate. Default 3. */
  recurringMinCount?: number;
  /**
   * When true, recurring candidates must also be roughly monthly (see
   * RecurringCharge.roughlyMonthly). Default false: at least recurringMinCount
   * settled charges qualifies on its own, with cadenceDays reported.
   */
  requireMonthlyCadence?: boolean;
}

const DEFAULT_SUDDEN_RATIO = 1.5;
const DEFAULT_MIN_INCREASE_CENTS = 500;
const DEFAULT_MIN_PRIORS = 2;
const DEFAULT_RECURRING_MIN_COUNT = 3;
const DAY_MS = 86_400_000;

interface NormalizedTx {
  merchant: string;
  domain?: string;
  amountCents: number;
  date: string;
  time: number;
  id: string;
}

function sanitizeLabel(value: unknown, maxLength = 80): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeTitle(value: unknown): string {
  return sanitizeLabel(value, 240).normalize('NFKC').toLowerCase();
}

function formatMoney(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'merchant';
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function positiveOption(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeTransactions(transactions: readonly SpendingTransaction[]): NormalizedTx[] {
  const settled: NormalizedTx[] = [];
  for (const tx of transactions ?? []) {
    if (!tx || tx.status !== 'settled') continue;
    const merchant = sanitizeLabel(tx.merchant);
    if (!merchant) continue;
    const amountCents = Math.round(Number(tx.amountCents));
    if (!Number.isFinite(amountCents) || amountCents <= 0) continue;
    const time = Date.parse(String(tx.date ?? ''));
    if (!Number.isFinite(time)) continue;
    const domain = sanitizeLabel(tx.domain, 120) || undefined;
    settled.push({ merchant, domain, amountCents, date: String(tx.date), time, id: String(tx.id ?? '') });
  }
  return settled;
}

function groupTransactions(settled: NormalizedTx[]): Map<string, NormalizedTx[]> {
  const groups = new Map<string, NormalizedTx[]>();
  for (const tx of settled) {
    const key = tx.domain ? `domain:${tx.domain.toLowerCase()}` : `merchant:${tx.merchant.toLowerCase()}`;
    const group = groups.get(key);
    if (group) group.push(tx);
    else groups.set(key, [tx]);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => a.time - b.time || a.amountCents - b.amountCents || a.id.localeCompare(b.id));
  }
  return groups;
}

/**
 * Analyze settled wallet transactions for sudden increases and recurring
 * charges. Pure and deterministic: no clock, no I/O, no invented data.
 */
export function analyzeSpending(
  transactions: readonly SpendingTransaction[],
  opts: AnalyzeSpendingOptions = {},
): SpendingFindings {
  const ratioThreshold = positiveOption(opts.suddenRatioThreshold, DEFAULT_SUDDEN_RATIO);
  const minIncreaseCents = Math.max(0, Math.round(positiveOption(opts.minIncreaseCents, DEFAULT_MIN_INCREASE_CENTS)));
  const minPriors = Math.max(1, Math.round(positiveOption(opts.minPriors, DEFAULT_MIN_PRIORS)));
  const recurringMinCount = Math.max(2, Math.round(positiveOption(opts.recurringMinCount, DEFAULT_RECURRING_MIN_COUNT)));
  const requireMonthlyCadence = opts.requireMonthlyCadence === true;

  const suddenIncreases: SuddenIncreaseFlag[] = [];
  const recurringCharges: RecurringCharge[] = [];

  for (const group of groupTransactions(normalizeTransactions(transactions)).values()) {
    const latest = group[group.length - 1];
    const displayDomain = latest.domain;

    if (group.length - 1 >= minPriors) {
      const priors = group.slice(0, -1).map((entry) => entry.amountCents);
      const medianCents = Math.round(medianOf(priors));
      const increaseCents = latest.amountCents - medianCents;
      if (medianCents > 0 && latest.amountCents >= ratioThreshold * medianCents && increaseCents >= minIncreaseCents) {
        suddenIncreases.push({
          merchant: latest.merchant,
          domain: displayDomain,
          latestCents: latest.amountCents,
          medianCents,
          increaseCents,
          ratio: Math.round((latest.amountCents / medianCents) * 10000) / 10000,
          date: latest.date,
        });
      }
    }

    if (group.length >= recurringMinCount) {
      const gapsDays: number[] = [];
      for (let i = 1; i < group.length; i += 1) gapsDays.push((group[i].time - group[i - 1].time) / DAY_MS);
      const cadenceDays = gapsDays.length ? Math.round(medianOf(gapsDays)) : 0;
      const roughlyMonthly = cadenceDays >= 20 && cadenceDays <= 45;
      if (!requireMonthlyCadence || roughlyMonthly) {
        recurringCharges.push({
          merchant: latest.merchant,
          domain: displayDomain,
          count: group.length,
          medianCents: Math.round(medianOf(group.map((entry) => entry.amountCents))),
          lastDate: latest.date,
          cadenceDays,
          roughlyMonthly,
        });
      }
    }
  }

  suddenIncreases.sort((a, b) => b.increaseCents - a.increaseCents || a.merchant.localeCompare(b.merchant));
  recurringCharges.sort((a, b) => a.merchant.localeCompare(b.merchant));
  return { suddenIncreases, recurringCharges };
}

export type CashbackRateInput =
  | number
  | { rate?: number; rateBps?: number; bps?: number; unit?: 'fraction' | 'bps' };

function resolveCashbackFraction(rate: CashbackRateInput): number {
  if (typeof rate === 'number') {
    if (!Number.isFinite(rate) || rate <= 0) return 0;
    // A bare number > 1 can only be basis points (a fraction > 100% is not a
    // cashback rate); <= 1 is a fraction such as wallet.cashbackRate (0.02).
    return rate > 1 ? rate / 10000 : rate;
  }
  if (rate && typeof rate === 'object') {
    const bps = rate.rateBps ?? rate.bps;
    if (typeof bps === 'number' && Number.isFinite(bps) && bps > 0) return bps / 10000;
    if (typeof rate.rate === 'number' && Number.isFinite(rate.rate) && rate.rate > 0) {
      return rate.unit === 'bps' ? rate.rate / 10000 : rate.rate;
    }
  }
  return 0;
}

/**
 * Cashback accrued by a charge, in integer cents, rounded half up.
 * Accepts a fraction rate (0.05), a bare basis-points number (> 1, e.g. 500),
 * or an explicit { rate } / { rateBps } / { bps } object. Non-positive or
 * non-finite inputs accrue 0. Pure helper for the order-pay integration point.
 */
export function accrueCashback(amountCents: number, rate: CashbackRateInput): number {
  const amount = Number(amountCents);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const product = amount * resolveCashbackFraction(rate);
  if (!Number.isFinite(product) || product <= 0) return 0;
  return Math.floor(product + 0.5);
}

export interface BuildSpendingActionCardsOptions {
  /** ISO timestamp for createdAt/updatedAt. Defaults to the latest finding date (deterministic). */
  now?: string;
  /** placement.order for the first card; subsequent cards increment. Default 100. */
  placementOrderBase?: number;
}

function cardTimestamp(findings: SpendingFindings, now?: string): string {
  if (now && Number.isFinite(Date.parse(now))) return now;
  const dates = [
    ...findings.suddenIncreases.map((f) => f.date),
    ...findings.recurringCharges.map((f) => f.lastDate),
  ].filter((d) => Number.isFinite(Date.parse(d)));
  dates.sort();
  return dates[dates.length - 1] ?? new Date(0).toISOString();
}

/**
 * Build unsaved proactivity_card HomeCard drafts from spending findings.
 * Deterministic ids and placement; deduped against existingTitles (the
 * matter text of existing cards) and within the batch itself. Buttons are
 * 'prompt' buttons for POST /api/home/cards/:id/action.
 */
export function buildSpendingActionCards(
  findings: SpendingFindings,
  existingTitles: Iterable<string> = [],
  opts: BuildSpendingActionCardsOptions = {},
): HomeCard[] {
  const seen = new Set<string>();
  for (const title of existingTitles ?? []) {
    const normalized = normalizeTitle(title);
    if (normalized) seen.add(normalized);
  }

  const timestamp = cardTimestamp(findings, opts.now);
  const baseOrder = Number.isFinite(opts.placementOrderBase) ? Math.round(opts.placementOrderBase as number) : 100;
  const cards: HomeCard[] = [];

  const pushCard = (card: HomeCard, matter: string) => {
    const normalized = normalizeTitle(matter);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    cards.push(card);
  };

  for (const flag of findings.suddenIncreases ?? []) {
    const merchant = sanitizeLabel(flag.merchant);
    if (!merchant || !Number.isFinite(flag.latestCents) || !Number.isFinite(flag.medianCents)) continue;
    const matterText =
      `Review the sudden increase at ${merchant} — Mark will check what changed in chat; ` +
      'any negotiation or change happens through the agent/Handoff with your approval.';
    const prompt =
      `Review the sudden increase at ${merchant}: the latest settled charge was ${formatMoney(flag.latestCents)} ` +
      `on ${flag.date} versus a usual median of ${formatMoney(flag.medianCents)}. ` +
      'Check what changed and whether a safeguard or negotiation is worthwhile. ' +
      'Do not cancel or renegotiate anything without my approval.';
    const payload: ProactivityCardPayload = {
      action: 'Review',
      sentence: `the sudden increase at ${merchant}`,
      task: prompt,
      reason:
        `${merchant} jumped to ${formatMoney(flag.latestCents)} from a usual ${formatMoney(flag.medianCents)} ` +
        `(${formatMoney(flag.increaseCents)} more, ${flag.ratio}x).`,
      matter: matterText,
      brand: flag.domain ? { name: merchant, domain: flag.domain } : { name: merchant },
      buttons: [{ type: 'prompt', label: 'Review', prompt }],
      working: { action: 'Reviewing', sentence: `the sudden increase at ${merchant}…` },
      done: {
        action: 'Reviewed',
        sentence: `the ${merchant} charge in Chat — no change made without your approval`,
      },
    };
    pushCard(
      {
        id: `hc-spending-sudden-${slugify(flag.domain || merchant)}`,
        kind: 'proactivity_card',
        placement: { order: baseOrder + cards.length, group: 'proactivity', dismissible: true },
        payload,
        taskState: 'idle',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      matterText,
    );
  }

  for (const charge of findings.recurringCharges ?? []) {
    const merchant = sanitizeLabel(charge.merchant);
    if (!merchant || !Number.isFinite(charge.medianCents)) continue;
    const matterText =
      `Cancel my ${merchant} subscription — Mark will start in chat via the agent/Handoff; ` +
      'no cancellation happens without your approval.';
    const prompt =
      `Cancel my ${merchant} subscription: it has charged ${charge.count} times (median ${formatMoney(charge.medianCents)}, ` +
      `most recently on ${charge.lastDate}). Prepare the cancellation through the agent/Handoff and confirm with me ` +
      'before cancelling anything.';
    const payload: ProactivityCardPayload = {
      action: 'Cancel',
      sentence: `my ${merchant} subscription`,
      task: prompt,
      reason:
        `${merchant} charged ${charge.count} times at a median of ${formatMoney(charge.medianCents)} ` +
        `roughly every ${charge.cadenceDays} days; latest on ${charge.lastDate}.`,
      matter: matterText,
      brand: charge.domain ? { name: merchant, domain: charge.domain } : { name: merchant },
      buttons: [{ type: 'prompt', label: 'Cancel', prompt }],
      working: { action: 'Cancelling', sentence: `the ${merchant} subscription request…` },
      done: {
        action: 'Started',
        sentence: `the ${merchant} cancellation request in Chat — nothing cancelled without your approval`,
      },
    };
    pushCard(
      {
        id: `hc-spending-recurring-${slugify(charge.domain || merchant)}`,
        kind: 'proactivity_card',
        placement: { order: baseOrder + cards.length, group: 'proactivity', dismissible: true },
        payload,
        taskState: 'idle',
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      matterText,
    );
  }

  return cards;
}

export type ReceiptAction = { type: 'prompt'; label: string; prompt: string };

/**
 * Suggested receipt actions for one settled transaction: return / refund /
 * cancel-subscription prompt buttons. Pure. Pending/declined receipts and
 * unusable transactions yield no actions — a receipt tap must never invent a
 * return window or a subscription that the data does not show.
 */
export function receiptActions(tx: SpendingTransaction): ReceiptAction[] {
  if (!tx || tx.status !== 'settled') return [];
  const merchant = sanitizeLabel(tx.merchant);
  const amountCents = Math.round(Number(tx.amountCents));
  if (!merchant || !Number.isFinite(amountCents) || amountCents <= 0) return [];
  const when = Number.isFinite(Date.parse(String(tx.date ?? ''))) ? ` on ${String(tx.date)}` : '';
  const receipt = `my ${formatMoney(amountCents)} ${merchant} receipt${when}`;
  return [
    {
      type: 'prompt',
      label: 'Return',
      prompt:
        `Start a return for ${receipt}. Check the return policy and prepare the steps; ` +
        'confirm with me before submitting anything.',
    },
    {
      type: 'prompt',
      label: 'Refund',
      prompt:
        `Request a refund for ${receipt}. Check whether a refund applies and prepare the request; ` +
        'confirm with me before submitting anything.',
    },
    {
      type: 'prompt',
      label: 'Cancel',
      prompt:
        `Cancel my ${merchant} subscription if this receipt is a recurring charge from ${merchant}. ` +
        'Prepare the cancellation and confirm with me before cancelling anything.',
    },
  ];
}

export type OrderStatusFetcher = (orderId: string) => Promise<{ status: string }> | { status: string };

export interface OrderStatusResult {
  orderId: string;
  status: string;
  source: 'fetcher' | 'default';
  /** Present only when an injected fetcher failed; status is then honestly 'unknown'. */
  error?: 'fetcher_error';
}

/** Default fetcher: Mark has no carrier/order provider wired here, so unknown is the honest answer. */
export const defaultOrderStatusFetcher: OrderStatusFetcher = async () => ({ status: 'unknown' });

/**
 * Check an order's status through an injected fetcher. The default fetcher
 * returns 'unknown' — this module never fabricates 'shipped'/'delivered'.
 */
export async function checkOrderStatus(
  orderId: string,
  fetcher: OrderStatusFetcher = defaultOrderStatusFetcher,
): Promise<OrderStatusResult> {
  const id = sanitizeLabel(orderId, 200);
  if (!id) return { orderId: id, status: 'unknown', source: 'default' };
  try {
    const result = await fetcher(id);
    const status = sanitizeLabel(result?.status, 80).toLowerCase();
    return { orderId: id, status: status || 'unknown', source: fetcher === defaultOrderStatusFetcher ? 'default' : 'fetcher' };
  } catch {
    return { orderId: id, status: 'unknown', source: 'fetcher', error: 'fetcher_error' };
  }
}

export interface SpendingWatchDeps {
  /** Defaults to getWallet() from server/db.ts. */
  getWallet?: () => WalletCardData | Promise<WalletCardData>;
  /** Defaults to getHomeCards() from server/db.ts (unless listExistingTitles is given). */
  getHomeCards?: () => HomeCard[];
  /** Existing card titles/matters for dedupe; overrides title derivation from getHomeCards. */
  listExistingTitles?: () => Iterable<string> | Promise<Iterable<string>>;
  /** Defaults to saveHomeCard from server/db.ts. */
  saveHomeCard?: (card: HomeCard) => void | Promise<void>;
  /** ISO timestamp (or Date) stamped on created cards. Defaults to now, at this impure boundary. */
  now?: string | Date;
  /** placement.order for the first created card. Defaults to max existing order + 1. */
  placementOrderBase?: number;
  analyzeOptions?: AnalyzeSpendingOptions;
}

export interface SpendingWatchScanResult {
  findings: SpendingFindings;
  /** The exact HomeCard drafts that were published through the sink. */
  cardsCreated: HomeCard[];
  cardsCreatedCount: number;
}

function existingCardTitles(cards: HomeCard[]): string[] {
  const titles: string[] = [];
  for (const card of cards) {
    const payload = (card.payload ?? {}) as { matter?: unknown; sentence?: unknown; task?: unknown };
    for (const value of [payload.matter, payload.sentence, payload.task, card.presentation?.header.title]) {
      if (typeof value === 'string' && value.trim()) titles.push(value);
    }
  }
  return titles;
}

/**
 * Scan the wallet (getWallet() by default), analyze settled transactions, and
 * publish any new spending action cards through saveHomeCard (or an injected
 * sink). Existing cards are deduped by their matter/title text.
 */
export async function scanSpendingWatch(deps: SpendingWatchDeps = {}): Promise<SpendingWatchScanResult> {
  const wallet = await (deps.getWallet ? deps.getWallet() : getWalletDefault());
  const transactions = Array.isArray(wallet?.transactions) ? wallet.transactions : [];
  const findings = analyzeSpending(transactions, deps.analyzeOptions);
  if (!findings.suddenIncreases.length && !findings.recurringCharges.length) {
    return { findings, cardsCreated: [], cardsCreatedCount: 0 };
  }

  let existingCards: HomeCard[] = [];
  let existingTitles: string[];
  if (deps.listExistingTitles) {
    existingTitles = [...(await deps.listExistingTitles())];
    if (deps.getHomeCards) existingCards = deps.getHomeCards();
  } else {
    existingCards = (deps.getHomeCards ? deps.getHomeCards() : getHomeCardsDefault()) ?? [];
    existingTitles = existingCardTitles(existingCards);
  }

  const placementOrderBase =
    deps.placementOrderBase ??
    (existingCards.length ? Math.max(...existingCards.map((c) => c.placement?.order ?? 0)) + 1 : 1);
  const nowIso =
    deps.now instanceof Date ? deps.now.toISOString() : typeof deps.now === 'string' ? deps.now : new Date().toISOString();

  const cardsCreated = buildSpendingActionCards(findings, existingTitles, { now: nowIso, placementOrderBase });
  const sink = deps.saveHomeCard ?? saveHomeCardDefault;
  for (const card of cardsCreated) await sink(card);
  return { findings, cardsCreated, cardsCreatedCount: cardsCreated.length };
}

export type SpendingWatchRegistrarDeps = SpendingWatchDeps;

/**
 * Register GET /api/spending-watch (analysis only, publishes nothing) and
 * POST /api/spending-watch/scan (analyze + publish deduped action cards).
 */
export function registerSpendingWatch(app: Express, deps: SpendingWatchRegistrarDeps = {}): void {
  app.get('/api/spending-watch', async (_req: Request, res: Response) => {
    try {
      const wallet = await (deps.getWallet ? deps.getWallet() : getWalletDefault());
      const findings = analyzeSpending(Array.isArray(wallet?.transactions) ? wallet.transactions : [], deps.analyzeOptions);
      res.json({ ok: true, findings });
    } catch {
      res.status(500).json({ ok: false, error: 'spending analysis failed' });
    }
  });

  app.post('/api/spending-watch/scan', async (_req: Request, res: Response) => {
    try {
      const result = await scanSpendingWatch(deps);
      res.json({ ok: true, findings: result.findings, cardsCreated: result.cardsCreated, cardsCreatedCount: result.cardsCreatedCount });
    } catch {
      res.status(500).json({ ok: false, error: 'spending scan failed' });
    }
  });
}
