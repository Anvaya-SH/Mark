import type { Express } from 'express';
import {
  loadSystemNotifyPrefs,
  saveSystemNotifyPrefs,
  sendSystemNotification,
  notifyInputFromRecord,
  type NotifyPrefsKv,
  type SystemNotifyPrefs,
  type SystemNotifyResult,
} from './systemNotify.ts';

/**
 * Notifications store (A11) — unified in-app notification records shared by
 * the autonomy generators (agent responses, finished/failed tasks,
 * approvals, dream/backup/schedule completions).
 *
 * Records are kept newest-first. A push coalesces into the newest UNREAD
 * record when it has the same kind and conversationId (undefined counts as
 * equal) and landed <10s after that record's createdAt anchor: count++
 * and title/body update to the latest, while id and createdAt stay anchored
 * so the record does not jump the queue or extend its own window.
 *
 * Retention is the 100 newest records. Both factories return deep copies
 * (structuredClone) so callers cannot mutate stored state by aliasing,
 * mirroring server/pacedFollowUps.ts.
 */

export type NotificationKind =
  | 'agent_response'
  | 'task_finished'
  | 'task_failed'
  | 'approval_needed'
  | 'dream_done'
  | 'scheduled_done'
  | 'backup_done'
  | 'system';

export interface NotificationRecord {
  id: string;
  kind: NotificationKind;
  title: string;
  body?: string;
  conversationId?: string;
  /** Producer-supplied stable identity for one event (retry-safe dedupe). */
  dedupeKey?: string;
  count: number;
  createdAt: string;
  readAt?: string;
}

export interface NotificationPushInput {
  kind: NotificationKind;
  title: string;
  body?: string;
  conversationId?: string;
  /**
   * Stable identity for a single event. When set, a later push with the same
   * kind + conversationId + dedupeKey coalesces into the existing UNREAD
   * record (count++, latest title/body) regardless of the 10s window or
   * intervening records, so a producer retry never double-notifies.
   */
  dedupeKey?: string;
  nowIso?: string;
}

export interface NotificationListOptions {
  limit?: number;
  afterId?: string;
  unreadOnly?: boolean;
}

export interface NotificationStore {
  push(input: NotificationPushInput): NotificationRecord;
  list(opts?: NotificationListOptions): NotificationRecord[];
  markAllRead(nowIso?: string): number;
  unreadCount(): number;
}

export interface NotificationKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export const NOTIFICATIONS_KV_KEY = 'notificationsV1';
export const MAX_NOTIFICATIONS = 100;
export const NOTIFICATION_COALESCE_MS = 10_000;
export const DEFAULT_NOTIFICATION_LIMIT = 30;

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function resolveNowIso(nowIso?: string): string {
  if (nowIso != null) {
    const ms = Date.parse(nowIso);
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return new Date().toISOString();
}

/** Clamp a page limit to 1..MAX_NOTIFICATIONS; absent/invalid input falls back. */
function clampLimit(raw: unknown, fallback: number): number {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_NOTIFICATIONS, Math.floor(n)));
}

interface NotificationBackend {
  load(): NotificationRecord[];
  save(records: NotificationRecord[]): void;
}

function normalizeConversationId(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function normalizeDedupeKey(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Drop malformed persisted records and coerce counts, so a corrupt or
 * older-shape kv entry cannot poison coalescing (NaN counts), ordering, or
 * unread counts. Valid records round-trip unchanged.
 */
function sanitizeRecords(raw: unknown): NotificationRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: NotificationRecord[] = [];
  const seenIds = new Set<string>();
  const seenUnreadEvents = new Map<string, NotificationRecord>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    if (typeof rec.kind !== 'string' || !rec.kind.trim()) continue;
    if (typeof rec.title !== 'string') continue;
    if (typeof rec.createdAt !== 'string' || !Number.isFinite(Date.parse(rec.createdAt))) continue;
    const count =
      typeof rec.count === 'number' && Number.isFinite(rec.count)
        ? Math.max(1, Math.floor(rec.count))
        : 1;
    const clean: NotificationRecord = {
      id: rec.id,
      kind: rec.kind as NotificationKind,
      title: rec.title,
      count,
      createdAt: rec.createdAt,
    };
    if (typeof rec.body === 'string') clean.body = rec.body;
    const conversationId = normalizeConversationId(rec.conversationId);
    if (conversationId !== undefined) clean.conversationId = conversationId;
    const dedupeKey = normalizeDedupeKey(rec.dedupeKey);
    if (dedupeKey !== undefined) clean.dedupeKey = dedupeKey;
    if (typeof rec.readAt === 'string' && Number.isFinite(Date.parse(rec.readAt))) {
      clean.readAt = rec.readAt;
    }
    if (seenIds.has(clean.id)) continue;
    seenIds.add(clean.id);
    if (clean.readAt == null && clean.dedupeKey !== undefined) {
      const eventKey = JSON.stringify([clean.kind, clean.conversationId ?? '', clean.dedupeKey]);
      const kept = seenUnreadEvents.get(eventKey);
      if (kept) {
        const merged = kept.count + clean.count;
        kept.count = Number.isFinite(merged) ? merged : kept.count;
        continue;
      }
      seenUnreadEvents.set(eventKey, clean);
    }
    out.push(clean);
  }
  return out.slice(0, MAX_NOTIFICATIONS);
}

export interface NotificationStoreHooks {
  /** Fired once for each newly created record (never for coalesced pushes). */
  onNewRecord?: (record: NotificationRecord) => void;
}

function createNotificationStore(backend: NotificationBackend, hooks: NotificationStoreHooks = {}): NotificationStore {
  const load = (): NotificationRecord[] => sanitizeRecords(backend.load());
  const save = (records: NotificationRecord[]): void => {
    backend.save(structuredClone(records.slice(0, MAX_NOTIFICATIONS)));
  };

  return {
    push(input) {
      const createdAt = resolveNowIso(input.nowIso);
      const nowMs = Date.parse(createdAt);
      const records = load();
      const conversationId = normalizeConversationId(input.conversationId);
      const dedupeKey = normalizeDedupeKey(input.dedupeKey);
      const title = typeof input.title === 'string' ? input.title : '';

      const applyCoalesce = (target: NotificationRecord): NotificationRecord => {
        target.count = (Number.isFinite(target.count) ? target.count : 1) + 1;
        if (title.trim()) target.title = title;
        if (input.body === undefined) delete target.body;
        else if (typeof input.body === 'string') target.body = input.body;
        save(records);
        return structuredClone(target);
      };

      // Explicit same-event dedupe: a producer retry with a stable dedupeKey
      // coalesces into the existing unread record wherever it sits, at any
      // age. This is the retry-after-crash double-notify guard.
      if (dedupeKey !== undefined) {
        const sameEvent = records.find(
          (r) =>
            r.readAt == null &&
            r.kind === input.kind &&
            r.conversationId === conversationId &&
            r.dedupeKey === dedupeKey,
        );
        if (sameEvent) return applyCoalesce(sameEvent);
      }

      // Records are newest-first, so the first match is the newest matching
      // unread record. Intervening records of other kinds/conversations do
      // not block coalescing; a future-dated anchor (negative delta) is
      // skipped. Window is [0, 10s) anchored at createdAt, never extended.
      const matchingUnread = records.find((r) => {
        if (r.readAt != null || r.kind !== input.kind || r.conversationId !== conversationId) return false;
        const createdMs = Date.parse(r.createdAt);
        const deltaMs = Number.isFinite(createdMs) ? nowMs - createdMs : NaN;
        return Number.isFinite(deltaMs) && deltaMs >= 0 && deltaMs < NOTIFICATION_COALESCE_MS;
      });
      if (matchingUnread) return applyCoalesce(matchingUnread);

      const record: NotificationRecord = {
        id: uid('ntf'),
        kind: input.kind,
        title,
        ...(typeof input.body === 'string' ? { body: input.body } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(dedupeKey !== undefined ? { dedupeKey } : {}),
        count: 1,
        createdAt,
      };
      records.unshift(record);
      save(records);
      try {
        hooks.onNewRecord?.(structuredClone(record));
      } catch { /* notification hooks are best-effort */ }
      return structuredClone(record);
    },

    list(opts: NotificationListOptions = {}) {
      let records = load();
      if (opts.unreadOnly) records = records.filter((r) => r.readAt == null);
      if (opts.afterId != null && opts.afterId !== '') {
        const index = records.findIndex((r) => r.id === opts.afterId);
        if (index === -1) return [];
        records = records.slice(index + 1);
      }
      const limit = clampLimit(opts.limit, MAX_NOTIFICATIONS);
      return structuredClone(records.slice(0, limit));
    },

    markAllRead(nowIso?: string) {
      const readAt = resolveNowIso(nowIso);
      const records = load();
      let updated = 0;
      for (const record of records) {
        if (record.readAt == null) {
          record.readAt = readAt;
          updated += 1;
        }
      }
      if (updated > 0) save(records);
      return updated;
    },

    unreadCount() {
      return load().filter((r) => r.readAt == null).length;
    },
  };
}

/** In-memory NotificationStore (default). Deep-copies on load/save. */
export function createInMemoryNotificationStore(hooks: NotificationStoreHooks = {}): NotificationStore {
  let records: NotificationRecord[] = [];
  return createNotificationStore({
    load: () => structuredClone(records),
    save: (next) => {
      records = structuredClone(next);
    },
  }, hooks);
}

/**
 * KV-backed NotificationStore over any {get,set} port (e.g. db.ts kv_store,
 * wired by the orchestrator as { get: kvGet, set: kvSet } like paced).
 * Records persist newest-first under `key` (default 'notificationsV1').
 */
export function createKvNotificationStore(
  kv: NotificationKv,
  key: string = NOTIFICATIONS_KV_KEY,
  hooks: NotificationStoreHooks = {},
): NotificationStore {
  return createNotificationStore({
    load: () => {
      const raw = kv.get(key);
      return Array.isArray(raw) ? structuredClone(raw as NotificationRecord[]) : [];
    },
    save: (records) => kv.set(key, structuredClone(records)),
  }, hooks);
}

export interface RegisterNotificationsDeps {
  store?: NotificationStore;
  /** kv backing for the sound/system prefs (defaults in-memory). */
  prefsKv?: NotifyPrefsKv;
  /** Test-notification sender (defaults to a forced system notification). */
  sendTestNotification?: () => Promise<SystemNotifyResult>;
}

export interface ServerNotifyPrefs extends SystemNotifyPrefs {
  browser: boolean;
}

function memoryPrefsKv(): NotifyPrefsKv {
  let value: unknown = null;
  return {
    get: () => value,
    set: (_key, next) => { value = next; },
  };
}

function loadServerNotifyPrefs(kv: NotifyPrefsKv): ServerNotifyPrefs {
  const base = loadSystemNotifyPrefs(kv);
  let browser = false;
  try {
    const raw = kv.get('notifyPrefsV1');
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const b = (raw as Record<string, unknown>).browser;
      if (typeof b === 'boolean') browser = b;
    }
  } catch { /* keep default */ }
  return { ...base, browser };
}

function saveServerNotifyPrefs(kv: NotifyPrefsKv, partial: Partial<ServerNotifyPrefs>): ServerNotifyPrefs {
  const current = loadServerNotifyPrefs(kv);
  const merged: ServerNotifyPrefs = {
    sound: typeof partial.sound === 'boolean' ? partial.sound : current.sound,
    system: typeof partial.system === 'boolean' ? partial.system : current.system,
    browser: typeof partial.browser === 'boolean' ? partial.browser : current.browser,
  };
  saveSystemNotifyPrefs(kv, merged);
  try { kv.set('notifyPrefsV1', { ...merged }); } catch { /* best-effort */ }
  return { ...merged };
}

/**
 * HTTP surface: GET /api/notifications?limit=&afterId=&unreadOnly=1 and
 * POST /api/notifications/read.
 *
 * Write-guard: the orchestrator guards writes centrally (the loopback
 * same-origin sensitive-write guard in server/index.ts wraps POST routes),
 * so this module intentionally adds no local auth. Returns the store in
 * use so producers can share it.
 */
export function registerNotifications(
  app: Express,
  deps: RegisterNotificationsDeps = {},
): NotificationStore {
  const store = deps.store ?? createInMemoryNotificationStore();
  const prefsKv = deps.prefsKv ?? memoryPrefsKv();

  app.get('/api/notifications', (req, res) => {
    const limit = clampLimit(req.query.limit, DEFAULT_NOTIFICATION_LIMIT);
    const afterId =
      typeof req.query.afterId === 'string' && req.query.afterId ? req.query.afterId : undefined;
    const rawUnreadOnly =
      typeof req.query.unreadOnly === 'string' ? req.query.unreadOnly : undefined;
    const unreadOnly = rawUnreadOnly === '1' || rawUnreadOnly?.toLowerCase() === 'true';
    res.json({
      notifications: store.list({ limit, afterId, unreadOnly }),
      unread: store.unreadCount(),
    });
  });

  app.post('/api/notifications/read', (_req, res) => {
    const updated = store.markAllRead();
    res.json({ updated });
  });

  // Sound/system prefs shared with the frontend toggles. The server reads
  // sound/system from the same kv record when a notification fires, so the
  // Settings switches take effect even with no tab open.
  app.get('/api/notifications/prefs', (_req, res) => {
    res.json({ prefs: loadServerNotifyPrefs(prefsKv) });
  });

  app.put('/api/notifications/prefs', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prefs = saveServerNotifyPrefs(prefsKv, {
      ...(typeof body.sound === 'boolean' ? { sound: body.sound } : {}),
      ...(typeof body.system === 'boolean' ? { system: body.system } : {}),
      ...(typeof body.browser === 'boolean' ? { browser: body.browser } : {}),
    });
    res.json({ prefs });
  });

  // Settings "test": play the done sound and post a real desktop
  // notification now, bypassing the on/off prefs.
  app.post('/api/notifications/test', async (_req, res) => {
    try {
      const result = deps.sendTestNotification
        ? await deps.sendTestNotification()
        : await sendSystemNotification(
            { kind: 'system', title: 'Mark test notification', body: 'System notifications and sound are working.' },
            loadSystemNotifyPrefs(prefsKv),
            {},
            { force: true },
          );
      res.json({ ok: result.sent || result.soundPlayed, ...result });
    } catch {
      res.status(500).json({ ok: false, error: 'test notification failed' });
    }
  });

  return store;
}
