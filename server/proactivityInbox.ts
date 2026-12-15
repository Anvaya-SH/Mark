/**
 * Unified proactivity inbox (autonomy audit section 4.4).
 *
 * One shared store behind every proactivity generator (dream, proactive
 * actions, panel follow-up, spending watch, sensor heads-ups, system
 * notices) instead of four generators with their own dedupe and dismissal
 * memory. Generators add items here; Home renders the inbox; nothing writes
 * Home directly. Priority is a single formula over salience / urgency /
 * confidence, pending items are capped, and snooze / act / dismiss are the
 * recorded outcomes later passes learn from.
 *
 * Pure and injectable: no model, network, or database access. Callers inject
 * timestamps (nowIso) and, for persistence, any { get, set } kv port shaped
 * like the db.ts kv store. Following the pacedFollowUps.ts store pattern:
 * load/save ports, structuredClone deep copies on every boundary, and
 * prefix-Date.now-counter ids.
 */

export type InboxKind = 'dream' | 'proactive' | 'panel' | 'spending' | 'sensor' | 'system';

export type InboxItemState = 'pending' | 'acted' | 'dismissed';

export interface InboxItem {
  id: string;
  kind: InboxKind;
  title: string;
  detail?: string;
  prompt?: string;
  salience: number;
  urgency: number;
  confidence: number;
  priority: number;
  dedupeKey: string;
  state: InboxItemState;
  snoozeUntil?: string;
  createdAt: string;
  actedAt?: string;
  dismissedAt?: string;
}

export interface ProactivityInboxState {
  items: InboxItem[];
}

export const MAX_PENDING_INBOX = 20;
export const PROACTIVITY_INBOX_KV_KEY = 'proactivityInbox';

export interface ComputePriorityInput {
  salience: number;
  urgency: number;
  confidence: number;
}

export interface AddInboxItemInput {
  kind: InboxKind;
  title: string;
  detail?: string;
  prompt?: string;
  salience: number;
  urgency: number;
  confidence: number;
  dedupeKey?: string;
  nowIso?: string;
}

export interface AddInboxItemResult {
  added: boolean;
  item: InboxItem | null;
  reason?: string;
}

export interface ProactivityInboxStore {
  add(input: AddInboxItemInput): AddInboxItemResult;
  listPending(nowIso?: string): InboxItem[];
  /** All items (any state, incl. snoozed), same ordering as listPending. Optional for foreign implementations. */
  listAll?(): InboxItem[];
  act(id: string, nowIso?: string): InboxItem | null;
  dismiss(id: string, nowIso?: string): InboxItem | null;
  snooze(id: string, untilIso: string): InboxItem | null;
  pendingCount(): number;
}

/** Minimal kv port (e.g. db.ts kv_store), as in pacedFollowUps.ts. */
export interface ProactivityInboxKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

const INBOX_KINDS = new Set<string>(['dream', 'proactive', 'panel', 'spending', 'sensor', 'system']);
const INBOX_STATES = new Set<string>(['pending', 'acted', 'dismissed']);

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Clamp one score to 0..1. Non-finite input (NaN, +/-Infinity, non-number) counts as 0. */
function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * Priority = 0.5*salience + 0.3*urgency + 0.2*confidence, each clamped to
 * 0..1 (non-finite => 0), rounded to 4 decimal places.
 */
export function computePriority(input: ComputePriorityInput): number {
  const salience = clamp01(input?.salience);
  const urgency = clamp01(input?.urgency);
  const confidence = clamp01(input?.confidence);
  const raw = 0.5 * salience + 0.3 * urgency + 0.2 * confidence;
  return Math.round(raw * 10_000) / 10_000;
}

/**
 * Canonical title form for dedupe: NFKC, lowercased, every run of
 * non-letter/non-number characters collapsed to a single space, trimmed.
 * So "Bill Due!", "  bill   due " and "BILL DUE" all normalize to "bill due".
 */
export function normalizeInboxTitle(title: string): string {
  if (typeof title !== 'string') return '';
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function resolveNowIso(nowIso?: string): string {
  if (typeof nowIso === 'string' && Number.isFinite(Date.parse(nowIso))) return nowIso;
  return new Date().toISOString();
}

function timeOf(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function cleanOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Rebuild persisted items with sane scores: salience/urgency/confidence are
 * clamped to 0..1 (non-finite/non-numeric => 0) and priority is RECOMPUTED
 * from them, never trusted from storage — a corrupt or older-shape record
 * (NaN/string priority, unknown kind/state) must not corrupt listPending
 * ordering. Entries without a usable id/title/state are dropped.
 */
function sanitizeItems(raw: unknown): InboxItem[] {
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: unknown[] }).items)
      : [];
  const out: InboxItem[] = [];
  const seenIds = new Set<string>();
  const keptPendingByKey = new Map<string, InboxItem>();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const rawItem = entry as Record<string, unknown>;
    const id = typeof rawItem.id === 'string' && rawItem.id.trim() ? rawItem.id : null;
    const title =
      typeof rawItem.title === 'string' && rawItem.title.trim() ? rawItem.title.trim() : null;
    if (!id || !title) continue;
    if (typeof rawItem.state !== 'string' || !INBOX_STATES.has(rawItem.state)) continue;
    const salience = clamp01(Number(rawItem.salience));
    const urgency = clamp01(Number(rawItem.urgency));
    const confidence = clamp01(Number(rawItem.confidence));
    const dedupeKey =
      cleanOptionalString(rawItem.dedupeKey) ?? normalizeInboxTitle(title) ?? title.toLowerCase();
    const item: InboxItem = {
      id,
      kind: INBOX_KINDS.has(String(rawItem.kind)) ? (rawItem.kind as InboxKind) : 'system',
      title,
      salience,
      urgency,
      confidence,
      priority: computePriority({ salience, urgency, confidence }),
      dedupeKey: dedupeKey || title.toLowerCase(),
      state: rawItem.state as InboxItemState,
      createdAt:
        typeof rawItem.createdAt === 'string' && Number.isFinite(Date.parse(rawItem.createdAt))
          ? rawItem.createdAt
          : new Date(0).toISOString(),
    };
    const detail = cleanOptionalString(rawItem.detail);
    if (detail !== undefined) item.detail = detail;
    const prompt = cleanOptionalString(rawItem.prompt);
    if (prompt !== undefined) item.prompt = prompt;
    const snoozeUntil = cleanOptionalString(rawItem.snoozeUntil);
    if (snoozeUntil !== undefined) item.snoozeUntil = snoozeUntil;
    const actedAt = cleanOptionalString(rawItem.actedAt);
    if (actedAt !== undefined) item.actedAt = actedAt;
    const dismissedAt = cleanOptionalString(rawItem.dismissedAt);
    if (dismissedAt !== undefined) item.dismissedAt = dismissedAt;
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    if (item.state === 'pending') {
      const titleKey = normalizeInboxTitle(item.title);
      const keys = [item.dedupeKey];
      if (titleKey) keys.push(item.kind + ':' + titleKey);
      const kept = keys.map((k) => keptPendingByKey.get(k)).find((k) => k !== undefined);
      if (kept) {
        kept.salience = Math.max(kept.salience, item.salience);
        kept.urgency = Math.max(kept.urgency, item.urgency);
        kept.confidence = Math.max(kept.confidence, item.confidence);
        kept.priority = computePriority({ salience: kept.salience, urgency: kept.urgency, confidence: kept.confidence });
        for (const k of keys) keptPendingByKey.set(k, kept);
        continue;
      }
      for (const k of keys) keptPendingByKey.set(k, item);
    }
    out.push(item);
  }
  const pending = out.filter((i) => i.state === 'pending');
  if (pending.length > MAX_PENDING_INBOX) {
    const keepIds = new Set(
      [...pending]
        .sort((a, b) => b.priority - a.priority || timeOf(b.createdAt) - timeOf(a.createdAt))
        .slice(0, MAX_PENDING_INBOX)
        .map((i) => i.id),
    );
    return out.filter((i) => i.state !== 'pending' || keepIds.has(i.id));
  }
  return out;
}

function createStore(
  loadItems: () => InboxItem[],
  saveItems: (items: InboxItem[]) => void,
): ProactivityInboxStore {
  return {
    add(input: AddInboxItemInput): AddInboxItemResult {
      if (!input || typeof input.title !== 'string' || !input.title.trim()) {
        return { added: false, item: null, reason: 'invalid_title' };
      }
      if (!INBOX_KINDS.has(input.kind)) {
        return { added: false, item: null, reason: 'invalid_kind' };
      }
      const title = input.title.trim();
      const detail =
        typeof input.detail === 'string' && input.detail.trim() ? input.detail.trim() : undefined;
      const prompt =
        typeof input.prompt === 'string' && input.prompt.trim() ? input.prompt.trim() : undefined;
      const salience = clamp01(input.salience);
      const urgency = clamp01(input.urgency);
      const confidence = clamp01(input.confidence);
      const normalizedTitle = normalizeInboxTitle(title);
      const dedupeKey =
        typeof input.dedupeKey === 'string' && input.dedupeKey.trim()
          ? input.dedupeKey.trim()
          : normalizedTitle || title.toLowerCase();

      const items = loadItems();
      const pending = items.filter((item) => item.state === 'pending');
      // Explicit dedupeKey is producer identity (same event across kinds);
      // title matching is scoped to the same kind so a dream item cannot
      // swallow an unrelated sensor/system item with the same headline.
      const duplicate = pending.find(
        (item) =>
          item.dedupeKey === dedupeKey ||
          (item.kind === input.kind &&
            normalizedTitle !== '' &&
            normalizeInboxTitle(item.title) === normalizedTitle),
      );
      if (duplicate) {
        // Same event re-reported: keep first wording, but never lose a
        // more-urgent re-report — raise scores to the max seen and recompute
        // priority so listPending ordering reflects the latest evidence.
        const raisedSalience = Math.max(clamp01(duplicate.salience), salience);
        const raisedUrgency = Math.max(clamp01(duplicate.urgency), urgency);
        const raisedConfidence = Math.max(clamp01(duplicate.confidence), confidence);
        if (
          raisedSalience !== duplicate.salience ||
          raisedUrgency !== duplicate.urgency ||
          raisedConfidence !== duplicate.confidence
        ) {
          duplicate.salience = raisedSalience;
          duplicate.urgency = raisedUrgency;
          duplicate.confidence = raisedConfidence;
          duplicate.priority = computePriority({
            salience: raisedSalience,
            urgency: raisedUrgency,
            confidence: raisedConfidence,
          });
          saveItems(items);
        }
        return { added: false, item: null, reason: 'duplicate' };
      }
      if (pending.length >= MAX_PENDING_INBOX) {
        return { added: false, item: null, reason: 'inbox_full' };
      }

      const item: InboxItem = {
        id: uid('inbox'),
        kind: input.kind,
        title,
        ...(detail !== undefined ? { detail } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        salience,
        urgency,
        confidence,
        priority: computePriority({ salience, urgency, confidence }),
        dedupeKey,
        state: 'pending',
        createdAt: resolveNowIso(input.nowIso),
      };
      items.push(item);
      saveItems(items);
      return { added: true, item: structuredClone(item) };
    },

    listPending(nowIso?: string): InboxItem[] {
      const nowMs = timeOf(resolveNowIso(nowIso));
      return loadItems()
        .filter((item) => item.state === 'pending')
        .filter((item) => {
          if (!item.snoozeUntil) return true;
          const snoozeMs = Date.parse(item.snoozeUntil);
          return !Number.isFinite(snoozeMs) || snoozeMs <= nowMs;
        })
        .sort((a, b) => {
          const pa = Number.isFinite(a.priority) ? a.priority : 0;
          const pb = Number.isFinite(b.priority) ? b.priority : 0;
          return pb - pa || timeOf(b.createdAt) - timeOf(a.createdAt);
        })
        .map((item) => structuredClone(item));
    },

    listAll(): InboxItem[] {
      return loadItems()
        .sort((a, b) => {
          const pa = Number.isFinite(a.priority) ? a.priority : 0;
          const pb = Number.isFinite(b.priority) ? b.priority : 0;
          return pb - pa || timeOf(b.createdAt) - timeOf(a.createdAt);
        })
        .map((item) => structuredClone(item));
    },

    act(id: string, nowIso?: string): InboxItem | null {
      const items = loadItems();
      const item = items.find((entry) => entry.id === id);
      if (!item) return null;
      if (item.state !== 'pending') return structuredClone(item);
      item.state = 'acted';
      item.actedAt = resolveNowIso(nowIso);
      saveItems(items);
      return structuredClone(item);
    },

    dismiss(id: string, nowIso?: string): InboxItem | null {
      const items = loadItems();
      const item = items.find((entry) => entry.id === id);
      if (!item) return null;
      if (item.state !== 'pending') return structuredClone(item);
      item.state = 'dismissed';
      item.dismissedAt = resolveNowIso(nowIso);
      saveItems(items);
      return structuredClone(item);
    },

    snooze(id: string, untilIso: string): InboxItem | null {
      if (typeof untilIso !== 'string' || !Number.isFinite(Date.parse(untilIso))) return null;
      const items = loadItems();
      const item = items.find((entry) => entry.id === id);
      if (!item) return null;
      if (item.state !== 'pending') return structuredClone(item);
      item.snoozeUntil = untilIso;
      saveItems(items);
      return structuredClone(item);
    },

    pendingCount(): number {
      return loadItems().filter((item) => item.state === 'pending').length;
    },
  };
}

/** In-memory store (default). Deep-copies on the way in and out so callers cannot mutate stored state by aliasing. */
export function createInMemoryProactivityInboxStore(
  initial: InboxItem[] | ProactivityInboxState = [],
): ProactivityInboxStore {
  let items = sanitizeItems(initial);
  return createStore(
    () => structuredClone(items),
    (next) => {
      items = structuredClone(next);
    },
  );
}

/**
 * KV-backed store over any { get, set } port (e.g. db.ts kv_store), storing
 * a single { items } object under `key` (default 'proactivityInbox').
 * Loads and saves on every operation, so two store instances over the same
 * kv observe each other's writes.
 */
export function createKvProactivityInboxStore(
  kv: ProactivityInboxKv,
  key: string = PROACTIVITY_INBOX_KV_KEY,
): ProactivityInboxStore {
  return createStore(
    () => sanitizeItems(kv.get(key)),
    (next) => kv.set(key, { items: structuredClone(next) } satisfies ProactivityInboxState),
  );
}
