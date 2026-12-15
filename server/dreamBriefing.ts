/**
 * Dream briefing — overnight items surfaced once, on the next chat turn.
 *
 * Audit §2 (Surfacing): after a dream, the first user turn gets a bounded
 * preamble block ("While you were away..."), marked delivered so it fires
 * exactly once. This module is the pure/injectable store behind that: no
 * model, network, or real-db access. Persistence is a {get,set} kv port
 * (see createKvPacedStore in pacedFollowUps.ts for the same pattern) or an
 * in-memory store for tests/default wiring. At most
 * MAX_DELIVERED_BRIEFING_ITEMS delivered items are retained.
 */

export type BriefingItemKind = 'dream' | 'task' | 'system';

export interface BriefingItem {
  id: string;
  kind: BriefingItemKind;
  title: string;
  detail?: string;
  prompt?: string;
  createdAt: string;
  deliveredAt?: string;
}

export interface BriefingItemInput {
  kind?: BriefingItem['kind'];
  title: string;
  detail?: string;
  prompt?: string;
}

export interface DreamBriefingStore {
  enqueue(
    items: { kind?: BriefingItem['kind']; title: string; detail?: string; prompt?: string }[],
    nowIso?: string,
  ): number;
  pending(): BriefingItem[];
  claim(nowIso?: string): BriefingItem[];
  pruneDelivered(keep?: number): void;
}

export interface DreamBriefingKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export const DREAM_BRIEFING_KV_KEY = 'dreamBriefing';
export const MAX_DELIVERED_BRIEFING_ITEMS = 20;
/** Undelivered backlog cap: dream runs enqueue a bounded batch, and items
 * only drain on a user turn, so an unbounded queue would grow forever. */
export const MAX_PENDING_BRIEFING_ITEMS = 100;
export const MAX_BRIEFING_TITLE_CHARS = 240;
export const MAX_BRIEFING_DETAIL_CHARS = 240;
export const MAX_BRIEFING_PROMPT_CHARS = 500;
export const DEFAULT_BRIEFING_PREAMBLE_MAX_CHARS = 1200;
export const BRIEFING_PREAMBLE_HEADER = 'While you were away (Mark worked overnight):';

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Dedupe key for a briefing title: lowercase, strip every non-alphanumeric
 * character. "Ship Portfolio!" and "ship portfolio" normalize identically.
 */
export function normalizeBriefingTitle(title: string): string {
  return typeof title === 'string'
    ? title.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '')
    : '';
}

function isBriefingKind(value: unknown): value is BriefingItemKind {
  return value === 'dream' || value === 'task' || value === 'system';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;
}

/** Accept an items array or the stored {items} shape; drop malformed entries. */
function sanitizeItems(raw: unknown): BriefingItem[] {
  let list: unknown[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else {
    const rec = asRecord(raw);
    if (rec && Array.isArray(rec.items)) list = rec.items as unknown[];
  }
  const out: BriefingItem[] = [];
  const seenIds = new Set<string>();
  const seenPendingKeys = new Set<string>();
  let pendingKept = 0;
  for (const entry of list) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const title = typeof rec.title === 'string' ? rec.title.trim().slice(0, MAX_BRIEFING_TITLE_CHARS) : '';
    if (!title) continue;
    const item: BriefingItem = {
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id : uid('briefing'),
      kind: isBriefingKind(rec.kind) ? rec.kind : 'dream',
      title,
      createdAt:
        typeof rec.createdAt === 'string' && rec.createdAt.trim()
          ? rec.createdAt
          : new Date().toISOString(),
    };
    if (typeof rec.detail === 'string' && rec.detail.trim()) {
      item.detail = rec.detail.trim().slice(0, MAX_BRIEFING_DETAIL_CHARS);
    }
    if (typeof rec.prompt === 'string' && rec.prompt.trim()) {
      item.prompt = rec.prompt.trim().slice(0, MAX_BRIEFING_PROMPT_CHARS);
    }
    if (typeof rec.deliveredAt === 'string' && rec.deliveredAt.trim()) {
      item.deliveredAt = rec.deliveredAt;
    }
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    if (!item.deliveredAt) {
      const key = briefingDedupeKey(item.title);
      if (seenPendingKeys.has(key)) continue;
      if (pendingKept >= MAX_PENDING_BRIEFING_ITEMS) continue;
      seenPendingKeys.add(key);
      pendingKept += 1;
    }
    out.push(item);
  }
  return out;
}

function resolveNowIso(nowIso?: string): string {
  return typeof nowIso === 'string' && nowIso.trim()
    ? nowIso
    : new Date().toISOString();
}

function resolveKeep(keep?: number): number {
  if (keep === undefined || !Number.isFinite(keep)) return MAX_DELIVERED_BRIEFING_ITEMS;
  return Math.max(0, Math.floor(keep));
}

function compareIso(a: string, b: string): number {
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  return (Number.isFinite(pa) ? pa : 0) - (Number.isFinite(pb) ? pb : 0);
}

/** Stable oldest-first ordering by createdAt (insertion order breaks ties). */
function oldestFirst(items: BriefingItem[]): BriefingItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((x, y) => compareIso(x.item.createdAt, y.item.createdAt) || x.index - y.index)
    .map(({ item }) => item);
}

/** Remove the oldest delivered items beyond `keep`; undelivered are never pruned. */
function pruneDeliveredItems(items: BriefingItem[], keep?: number): BriefingItem[] {
  const limit = resolveKeep(keep);
  const delivered = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => Boolean(item.deliveredAt));
  if (delivered.length <= limit) return [...items];
  const oldestDeliveredFirst = [...delivered].sort(
    (x, y) =>
      compareIso(x.item.deliveredAt ?? '', y.item.deliveredAt ?? '') || x.index - y.index,
  );
  const removeIndexes = new Set(
    oldestDeliveredFirst.slice(0, delivered.length - limit).map(({ index }) => index),
  );
  return items.filter((_, index) => !removeIndexes.has(index));
}

function briefingDedupeKey(title: string): string {
  // Titles with no alphanumeric characters normalize to '' — fall back to the
  // collapsed title so distinct punctuation-only titles don't collide.
  return normalizeBriefingTitle(title) || title.replace(/\s+/g, ' ').trim().toLowerCase();
}

function collapseWhitespaceText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** One preamble line, formatted exactly as buildBriefingPreamble formats it. */
function briefingLine(item: BriefingItem): string {
  const title = collapseWhitespaceText(item.title);
  const detail = typeof item.detail === 'string' ? collapseWhitespaceText(item.detail) : '';
  return detail ? `- ${title} \u2014 ${detail}` : `- ${title}`;
}

/**
 * Oldest-first prefix of pending items whose formatted preamble lines fit
 * maxChars — mirroring buildBriefingPreamble's truncation. Always returns at
 * least the first item (progress guarantee), so no item is silently consumed
 * without being surfaced and the head of the queue can never block forever.
 */
function claimablePrefix(pendingOldestFirst: BriefingItem[], maxChars: number): BriefingItem[] {
  const picked: BriefingItem[] = [];
  let used = BRIEFING_PREAMBLE_HEADER.length;
  for (const item of pendingOldestFirst) {
    const lineLength = 1 + briefingLine(item).length;
    if (picked.length > 0 && used + lineLength > maxChars) break;
    picked.push(item);
    used += lineLength;
  }
  return picked;
}

function createDreamBriefingStoreEngine(
  loadAll: () => BriefingItem[],
  saveAll: (items: BriefingItem[]) => void,
): DreamBriefingStore {
  const persist = (items: BriefingItem[]): void => {
    saveAll(pruneDeliveredItems(items, MAX_DELIVERED_BRIEFING_ITEMS));
  };

  return {
    enqueue(items, nowIso) {
      if (!Array.isArray(items) || items.length === 0) return 0;
      const all = loadAll();
      const createdAt = resolveNowIso(nowIso);
      const undelivered = all.filter((item) => !item.deliveredAt);
      const undeliveredKeys = new Set(undelivered.map((item) => briefingDedupeKey(item.title)));
      let pendingCount = undelivered.length;
      let added = 0;
      for (const raw of items as unknown[]) {
        const rec = asRecord(raw);
        if (!rec) continue;
        const title =
          typeof rec.title === 'string'
            ? rec.title.trim().slice(0, MAX_BRIEFING_TITLE_CHARS)
            : '';
        if (!title) continue;
        const key = briefingDedupeKey(title);
        if (undeliveredKeys.has(key)) continue;
        if (pendingCount >= MAX_PENDING_BRIEFING_ITEMS) break;
        undeliveredKeys.add(key);
        const item: BriefingItem = {
          id: uid('briefing'),
          kind: isBriefingKind(rec.kind) ? rec.kind : 'dream',
          title,
          createdAt,
        };
        if (typeof rec.detail === 'string' && rec.detail.trim()) {
          item.detail = rec.detail.trim().slice(0, MAX_BRIEFING_DETAIL_CHARS);
        }
        if (typeof rec.prompt === 'string' && rec.prompt.trim()) {
          item.prompt = rec.prompt.trim().slice(0, MAX_BRIEFING_PROMPT_CHARS);
        }
        all.push(item);
        pendingCount += 1;
        added += 1;
      }
      if (added > 0) persist(all);
      return added;
    },

    pending() {
      return structuredClone(
        oldestFirst(loadAll().filter((item) => !item.deliveredAt)),
      );
    },

    claim(nowIso) {
      // Synchronous load -> mark -> save: with no await between them, two
      // concurrent turns (or two store instances over one kv) cannot both
      // claim the same item in this single-process server — the second
      // claim loads the already-delivered state. Only the prefix that fits
      // the preamble bound is claimed; the remainder stays pending for the
      // next turn instead of being marked delivered unseen.
      const all = loadAll();
      const pendingOldestFirst = oldestFirst(all.filter((item) => !item.deliveredAt));
      if (pendingOldestFirst.length === 0) return [];
      const claimed = claimablePrefix(pendingOldestFirst, DEFAULT_BRIEFING_PREAMBLE_MAX_CHARS);
      const deliveredAt = resolveNowIso(nowIso);
      const claimedIds = new Set(claimed.map((item) => item.id));
      for (const item of all) {
        if (!item.deliveredAt && claimedIds.has(item.id)) item.deliveredAt = deliveredAt;
      }
      const result = structuredClone(claimed);
      persist(all);
      return result;
    },

    pruneDelivered(keep) {
      persist(pruneDeliveredItems(loadAll(), keep));
    },
  };
}

/** In-memory DreamBriefingStore (default). Deep-copies in and out. */
export function createInMemoryDreamBriefingStore(
  initial: BriefingItem[] | { items: BriefingItem[] } = [],
): DreamBriefingStore {
  let items = pruneDeliveredItems(
    sanitizeItems(initial),
    MAX_DELIVERED_BRIEFING_ITEMS,
  );
  return createDreamBriefingStoreEngine(
    () => structuredClone(items),
    (next) => {
      items = structuredClone(next);
    },
  );
}

function readKvItems(kv: DreamBriefingKv, key: string): BriefingItem[] {
  let raw: unknown;
  try {
    raw = kv.get(key);
  } catch {
    return [];
  }
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
  }
  return sanitizeItems(raw);
}

/**
 * KV-backed DreamBriefingStore over any {get,set} port (e.g. db.ts kv_store).
 * Stored shape is {items}, keeping at most MAX_DELIVERED_BRIEFING_ITEMS
 * delivered items.
 */
export function createKvDreamBriefingStore(
  kv: DreamBriefingKv,
  key: string = DREAM_BRIEFING_KV_KEY,
): DreamBriefingStore {
  return createDreamBriefingStoreEngine(
    () => readKvItems(kv, key),
    (items) => kv.set(key, { items: structuredClone(items) }),
  );
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Bounded "While you were away" preamble for the next chat turn, or null when
 * there is nothing to surface. Lines are dropped from the end until the result
 * fits maxChars; the result never exceeds maxChars.
 */
export function buildBriefingPreamble(
  items: BriefingItem[],
  maxChars: number = DEFAULT_BRIEFING_PREAMBLE_MAX_CHARS,
): string | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const limit =
    maxChars === Infinity
      ? Infinity
      : Number.isFinite(maxChars)
        ? Math.max(0, Math.floor(maxChars))
        : DEFAULT_BRIEFING_PREAMBLE_MAX_CHARS;
  if (limit <= 0) return null;

  const lines: string[] = [];
  for (const item of items) {
    if (!item || typeof item.title !== 'string') continue;
    const title = collapseWhitespace(item.title);
    if (!title) continue;
    const detail =
      typeof item.detail === 'string' ? collapseWhitespace(item.detail) : '';
    lines.push(detail ? `- ${title} \u2014 ${detail}` : `- ${title}`);
  }
  if (lines.length === 0) return null;

  // The bound wins over the header when maxChars is smaller than the header.
  if (BRIEFING_PREAMBLE_HEADER.length > limit) {
    return BRIEFING_PREAMBLE_HEADER.slice(0, limit) || null;
  }

  let result = BRIEFING_PREAMBLE_HEADER;
  for (const line of lines) {
    const candidate = `${result}\n${line}`;
    if (candidate.length > limit) break;
    result = candidate;
  }
  return result;
}
