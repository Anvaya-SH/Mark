/**
 * Leaf kv/notification primitives for the autonomy layer.
 * Kept dependency-light (db + notifications factory only) so agent.ts and
 * taskRuns.ts can import the shared notification store without creating
 * an import cycle through autonomyStores.ts.
 */
import { db } from './db.ts';
import { createKvNotificationStore, type NotificationStore } from './notifications.ts';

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

export const notificationStore: NotificationStore = createKvNotificationStore(kvPort);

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
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}