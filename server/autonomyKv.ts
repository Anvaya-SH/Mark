/**
 * Leaf kv/notification primitives for the autonomy layer.
 * Kept dependency-light (db + notifications factory only) so agent.ts and
 * taskRuns.ts can import the shared notification store without creating
 * an import cycle through autonomyStores.ts.
 */
import { db } from './db.ts';
import { createKvNotificationStore, type NotificationStore } from './notifications.ts';
import { loadSystemNotifyPrefs, notifyInputFromRecord, sendSystemNotification } from './systemNotify.ts';

export const kvPort = {
  get(key: string): unknown {
    // A corrupt/non-JSON kv row must degrade to "absent" (callers fall back
    // to defaults), never crash an autonomy tick or a dream completion.
    try {
      const row = db.prepare('SELECT valueJson FROM kv_store WHERE key = ?').get(key) as { valueJson: string } | undefined;
      return row ? JSON.parse(row.valueJson) : null;
    } catch {
      return null;
    }
  },
  set(key: string, value: unknown): void {
    const serialized = JSON.stringify(value) ?? 'null';
    db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson')
      .run(key, serialized);
  },
};

export const notificationStore: NotificationStore = createKvNotificationStore(kvPort, undefined, {
  // Rune-style system path: every newly created notification plays its
  // bundled sound on this machine and posts a desktop notification,
  // honouring the shared sound/system prefs. Fire-and-forget: a slow or
  // missing player/daemon must never delay or break the producer.
  onNewRecord: (record) => {
    void sendSystemNotification(notifyInputFromRecord(record), loadSystemNotifyPrefs(kvPort)).catch(() => {});
  },
});

export const LAST_FOREGROUND_KEY = 'autonomy.lastForegroundAt';

export function touchForegroundActivity(): void {
  try {
    kvPort.set(LAST_FOREGROUND_KEY, new Date().toISOString());
  } catch {
    /* best-effort */
  }
}

export function readLastForegroundAt(): string | null {
  try {
    const v = kvPort.get(LAST_FOREGROUND_KEY);
    return typeof v === 'string' && v && Number.isFinite(Date.parse(v)) ? v : null;
  } catch {
    return null;
  }
}