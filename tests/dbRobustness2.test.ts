import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  db,
  getComputerUseEmergencyStopped,
  getConversationPrecisIndex,
  getMessages,
  getPreferences,
  getWallet,
  listApprovalRequests,
  listComputerUseLogs,
  listHandoffRuns,
  listMailMessages,
  listPhoneCalls,
  saveMessage,
  updatePreferences,
  verifyDatabasePragmas,
  withTransaction,
} from '../server/db';

// DB robustness round 2: EXPLAIN-verified hot-query indexes, idempotent
// one-time preference migrations (fastTier / liveModel / full-access
// enrolment, incl. simulated non-ephemeral DBs), nested-transaction
// rollback isolation, corrupt-JSON fallbacks and NaN/negative LIMIT
// clamping. Runs only against the runner's MARK_DB_PATH=:memory: database.

vi.setConfig({ testTimeout: 20000 });

const ISO = (i: number) => new Date(1700000000000 + i * 1000).toISOString();

function pragmaValue(name: string): unknown {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
  return Object.values(row)[0];
}

function explainDetail(sql: string, ...params: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' ');
}

function indexNames(table: string): string[] {
  const rows = db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ?').all('index', table) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function rawPrefs(): Record<string, unknown> | null {
  const row = db.prepare("SELECT valueJson FROM kv_store WHERE key = 'preferences'").get() as { valueJson: string } | undefined;
  return row ? (JSON.parse(row.valueJson) as Record<string, unknown>) : null;
}

function setRawPrefs(value: unknown): void {
  db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson')
    .run('preferences', typeof value === 'string' ? value : JSON.stringify(value));
}

function setRawKv(key: string, value: string): void {
  db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson').run(key, value);
}

const PRE_MIGRATION_PREFS = {
  name: 'Db2 User',
  theme: 'dark',
  wallpaperMode: 'twilight',
  activeModel: 'gemini-4-hydrogen-high',
  liveModel: 'gemini-4-live',
  fullAccess: false,
  hostControlAllowed: false,
  computerUseMode: 'microvm',
  apiKeys: {},
  customProvider: {},
};

function cleanup(): void {
  for (const table of [
    'messages', 'memories', 'home_cards', 'projects', 'scheduled_tasks',
    'specialties', 'phone_calls', 'mail_messages', 'approval_requests',
    'vault_secrets', 'session_precis', 'conversations', 'computer_use_logs',
    'handoff_runs', 'task_runs',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM kv_store WHERE key LIKE 'db2-%'").run();
  db.prepare("DELETE FROM kv_store WHERE key IN ('preferences', 'billing', 'wallet', 'computerUseEmergencyStopped')").run();
}

beforeEach(cleanup);
afterEach(cleanup);

describe('boot pragmas', () => {
  it('sets and verifies busy_timeout / synchronous / foreign_keys / journal_mode at boot', () => {
    expect(pragmaValue('busy_timeout')).toBe(5000);
    expect(pragmaValue('synchronous')).toBe(1); // NORMAL
    expect(pragmaValue('foreign_keys')).toBe(1); // ON
    expect(pragmaValue('journal_mode')).toBe('memory'); // :memory: databases cannot use WAL
    expect(verifyDatabasePragmas()).toBe(true);
  });
});

describe('hot-query indexes (EXPLAIN QUERY PLAN)', () => {
  it('has the round-2 indexes registered', () => {
    expect(indexNames('home_cards')).toContain('idx_home_cards_updated');
    expect(indexNames('task_runs')).toContain('idx_task_runs_conversation_created');
  });

  it('kv lookups use the PRIMARY KEY autoindex', () => {
    const plan = explainDetail('SELECT valueJson FROM kv_store WHERE key = ?', 'preferences');
    expect(plan).toContain('SEARCH kv_store USING INDEX sqlite_autoindex_kv_store_1');
  });

  it('messages-by-conversation (actual db.ts query) uses idx_messages_conv without a sort', () => {
    const plan = explainDetail(
      'SELECT * FROM messages WHERE conversationId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?', 'c1', 10,
    );
    expect(plan).toContain('SEARCH messages USING INDEX idx_messages_conv');
    expect(plan).not.toContain('USE TEMP B-TREE');
    const globalPlan = explainDetail('SELECT * FROM messages ORDER BY createdAt DESC LIMIT ?', 10);
    expect(globalPlan).toContain('idx_messages_created');
  });

  it('conversations ordering queries use the updated/project indexes', () => {
    const all = explainDetail(
      'SELECT c.id, c.title, c.projectId, c.createdAt, c.updatedAt FROM conversations c LEFT JOIN session_precis p ON p.conversationId = c.id ORDER BY c.updatedAt DESC, c.rowid DESC LIMIT ?', 10,
    );
    expect(all).toContain('idx_conversations_updated');
    const nonProject = explainDetail(
      'SELECT c.id, c.title, c.projectId, c.createdAt, c.updatedAt FROM conversations c LEFT JOIN session_precis p ON p.conversationId = c.id WHERE c.projectId IS NULL ORDER BY c.updatedAt DESC, c.rowid DESC LIMIT ?', 10,
    );
    expect(nonProject).toContain('SEARCH c USING INDEX idx_conversations_project_updated');
    const firstNonProject = explainDetail(
      'SELECT id FROM conversations WHERE projectId IS NULL ORDER BY updatedAt DESC LIMIT 1',
    );
    expect(firstNonProject).toContain('SEARCH conversations USING INDEX idx_conversations_project_updated');
  });

  it('memories ordering/status/subject lookups use their indexes', () => {
    expect(explainDetail('SELECT * FROM memories ORDER BY createdAt DESC LIMIT ?', 10))
      .toContain('SCAN memories USING INDEX idx_memories_created');
    expect(explainDetail('SELECT * FROM memories WHERE status = ? AND scope = ? ORDER BY createdAt DESC LIMIT ?', 'accepted', 'personal', 10))
      .toContain('SEARCH memories USING INDEX idx_memories_status_scope');
    expect(explainDetail('SELECT * FROM memories WHERE subject_key = ?', 'k'))
      .toContain('SEARCH memories USING INDEX idx_memories_subject_key');
    expect(explainDetail('SELECT * FROM memories WHERE source_conversation_id = ?', 'c1'))
      .toContain('SEARCH memories USING INDEX idx_memories_source_conversation');
  });

  it('home_cards by updatedAt (memoryEngine hot query) is index-ordered, no full scan/sort', () => {
    const plan = explainDetail(
      'SELECT id, kind, payloadJson, presentationJson, updatedAt FROM home_cards ORDER BY updatedAt DESC LIMIT 40',
    );
    expect(plan).toContain('SCAN home_cards USING INDEX idx_home_cards_updated');
    expect(plan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    const list = explainDetail(
      'SELECT * FROM home_cards ORDER BY placementOrder ASC, createdAt DESC, rowid ASC LIMIT ?', 10,
    );
    expect(list).toContain('idx_home_cards_order');
  });

  it('task_runs by conversation (taskRuns hot query) is a SEARCH on the new index', () => {
    const plan = explainDetail(
      'SELECT * FROM task_runs WHERE conversationId = ? ORDER BY createdAt DESC, id DESC LIMIT ?', 'c1', 10,
    );
    expect(plan).toContain('SEARCH task_runs USING INDEX idx_task_runs_conversation_created');
    expect(plan).not.toContain('USE TEMP B-TREE');
    const active = explainDetail(
      "SELECT * FROM task_runs WHERE conversationId = ? AND status IN ('running', 'stopping') ORDER BY createdAt DESC LIMIT 1", 'c1',
    );
    expect(active).toContain('SEARCH task_runs USING INDEX');
  });

  it('vault handle/id OR lookup and approval status listing use indexes', () => {
    const vault = explainDetail('SELECT * FROM vault_secrets WHERE id = ? OR LOWER(handle) = LOWER(?) LIMIT 1', 'x', 'x');
    expect(vault).toContain('MULTI-INDEX OR');
    expect(vault).toContain('idx_vault_secrets_handle_lower');
    expect(explainDetail('SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC LIMIT ?', 'pending', 10))
      .toContain('SEARCH approval_requests USING INDEX idx_approvals_status_created');
    expect(explainDetail('SELECT * FROM session_precis WHERE messageCount > 0 ORDER BY updatedAt DESC LIMIT ?', 10))
      .toContain('SCAN session_precis USING INDEX idx_precis_updated');
    expect(explainDetail('SELECT * FROM projects ORDER BY updatedAt DESC LIMIT ?', 10))
      .toContain('SCAN projects USING INDEX idx_projects_updated');
  });
});

describe('preference migration idempotency', () => {
  it('ephemeral DB: fastTier + liveModel migrate once, full-access enrolment never enrols', () => {
    setRawPrefs(PRE_MIGRATION_PREFS);
    const first = getPreferences();
    expect(first.activeModel).toBe('gemini-4-hydrogen-low');
    expect(first.liveModel).toBe('gemini-3.8-live');
    expect(first.fullAccess).toBe(false);
    expect(first.hostControlAllowed).toBe(false);
    expect(first.computerUseMode).toBe('microvm');
    const rawAfterFirst = rawPrefs();
    expect(rawAfterFirst).toMatchObject({
      activeModel: 'gemini-4-hydrogen-low',
      liveModel: 'gemini-3.8-live',
      fastTierMigrated: true,
      liveModelMigrated: true,
    });
    expect(rawAfterFirst?.fullAccessPermanentMigrated).toBeUndefined();
    const second = getPreferences();
    expect(second).toEqual(first);
    expect(rawPrefs()).toEqual(rawAfterFirst);
  });

  it('non-ephemeral DB: all three migrations converge in ONE call and stay no-op afterwards', () => {
    const savedPath = process.env.MARK_DB_PATH;
    const savedVitest = process.env.VITEST;
    // getPreferences() reads the ephemeral gate from env at call time; the
    // already-open handle stays on the test :memory: database throughout.
    process.env.MARK_DB_PATH = 'data/mark.db';
    process.env.VITEST = 'false';
    try {
      setRawPrefs(PRE_MIGRATION_PREFS);
      const first = getPreferences();
      expect(first).toMatchObject({
        activeModel: 'gemini-4-hydrogen-low',
        liveModel: 'gemini-3.8-live',
        fullAccess: true,
        hostControlAllowed: true,
        computerUseMode: 'host',
      });
      const rawAfterFirst = rawPrefs();
      expect(rawAfterFirst).toMatchObject({
        activeModel: 'gemini-4-hydrogen-low',
        liveModel: 'gemini-3.8-live',
        fullAccess: true,
        hostControlAllowed: true,
        computerUseMode: 'host',
        fastTierMigrated: true,
        liveModelMigrated: true,
        fullAccessPermanentMigrated: true,
      });
      const second = getPreferences();
      expect(second).toEqual(first);
      expect(rawPrefs()).toEqual(rawAfterFirst);

      // One-time means one-time: an explicit update afterwards must not be
      // re-armed by a later getPreferences() re-running the enrolment.
      const updated = updatePreferences({ fullAccess: false });
      expect(updated).toMatchObject({ fullAccess: false, hostControlAllowed: false, computerUseMode: 'microvm' });
      expect(rawPrefs()).toMatchObject({ fullAccessPermanentMigrated: true, fastTierMigrated: true, liveModelMigrated: true });
      const afterUpdate = getPreferences();
      expect(afterUpdate).toMatchObject({ fullAccess: false, hostControlAllowed: false, computerUseMode: 'microvm' });

      // Likewise a deliberate model choice after migration is not flipped back.
      updatePreferences({ activeModel: 'gemini-4-hydrogen-high', liveModel: 'gemini-4-live' });
      const chosen = getPreferences();
      expect(chosen.activeModel).toBe('gemini-4-hydrogen-high');
      expect(chosen.liveModel).toBe('gemini-4-live');
    } finally {
      if (savedPath === undefined) delete process.env.MARK_DB_PATH; else process.env.MARK_DB_PATH = savedPath;
      if (savedVitest === undefined) delete process.env.VITEST; else process.env.VITEST = savedVitest;
    }
  });
});

describe('nested transaction rollback isolation', () => {
  const kvHas = (key: string) => db.prepare('SELECT key FROM kv_store WHERE key = ?').get(key) !== undefined;
  const put = (key: string) => db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?)').run(key, '1');

  it('triple nesting: innermost rollback keeps outer+middle writes, siblings still commit', () => {
    withTransaction(() => {
      put('db2-tx-a');
      withTransaction(() => {
        put('db2-tx-b');
        try {
          withTransaction(() => {
            put('db2-tx-c');
            throw new Error('innermost boom');
          });
        } catch { /* savepoint rollback only */ }
        put('db2-tx-d');
        withTransaction(() => { put('db2-tx-e'); });
      });
      put('db2-tx-f');
    });
    for (const key of ['db2-tx-a', 'db2-tx-b', 'db2-tx-d', 'db2-tx-e', 'db2-tx-f']) expect(kvHas(key), key).toBe(true);
    expect(kvHas('db2-tx-c')).toBe(false);
    // Depth counter recovered: a fresh top-level transaction still works.
    withTransaction(() => { put('db2-tx-g'); });
    expect(kvHas('db2-tx-g')).toBe(true);
  });

  it('committed inner savepoint is still rolled back when the outer transaction fails', () => {
    expect(() => withTransaction(() => {
      put('db2-tx-outer');
      withTransaction(() => { put('db2-tx-inner'); });
      throw new Error('outer boom');
    })).toThrow('outer boom');
    expect(kvHas('db2-tx-outer')).toBe(false);
    expect(kvHas('db2-tx-inner')).toBe(false);
    withTransaction(() => { put('db2-tx-after'); });
    expect(kvHas('db2-tx-after')).toBe(true);
  });
});

describe('corrupt JSON fallbacks', () => {
  it('message JSON columns: corrupt and wrong-shape fall back instead of throwing', () => {
    saveMessage(
      { id: 'db2-msg', conversationId: 'db2-conv', role: 'assistant', content: 'hi', createdAt: ISO(1) },
      { skipPrecis: true },
    );
    db.prepare("UPDATE messages SET attachmentsJson = '{bad', presentationJson = '{bad', toolRunsJson = '{\"not\":\"an-array\"}', promptsJson = '42', metadataJson = '[1,2]' WHERE id = 'db2-msg'").run();
    const listed = getMessages('db2-conv');
    expect(listed).toHaveLength(1);
    expect(listed[0].attachments).toEqual([]);
    expect(listed[0].presentation).toBeUndefined();
    expect(listed[0].toolRuns).toEqual([]);
    expect(listed[0].prompts).toEqual([]);
    expect(listed[0].metadata).toBeUndefined();
  });

  it('attachments/toolRuns arrays filter non-object elements but keep valid objects', () => {
    saveMessage(
      { id: 'db2-msg2', conversationId: 'db2-conv', role: 'assistant', content: 'hi2', createdAt: ISO(2) },
      { skipPrecis: true },
    );
    db.prepare("UPDATE messages SET attachmentsJson = '[42, \"x\", {\"name\":\"a.png\"}]', toolRunsJson = '[null, {\"id\":\"t1\"}]' WHERE id = 'db2-msg2'").run();
    const msg = getMessages('db2-conv').find((m) => m.id === 'db2-msg2');
    expect(msg?.attachments).toHaveLength(1);
    expect(msg?.toolRuns).toHaveLength(1);
    expect(msg?.toolRuns?.[0].id).toBe('t1');
  });

  it('kv JSON columns: corrupt/wrong-shape preferences, wallet and emergency stop fall back', () => {
    setRawKv('preferences', '{bad');
    expect(getPreferences()).toMatchObject({ theme: 'dark', name: 'Vishu' });
    setRawKv('preferences', '"just-a-string"');
    expect(getPreferences()).toMatchObject({ theme: 'dark', name: 'Vishu' });
    setRawKv('wallet', '42');
    expect(getWallet().id).toBe('card-mark-01');
    db.prepare("DELETE FROM kv_store WHERE key = 'computerUseEmergencyStopped'").run();
    expect(getComputerUseEmergencyStopped()).toBe(false);
    setRawKv('computerUseEmergencyStopped', '{bad');
    expect(getComputerUseEmergencyStopped()).toBe(true); // fails closed
  });
});

describe('NaN / negative limit clamping', () => {
  function seedListRows(): void {
    const phone = db.prepare('INSERT INTO phone_calls (id, target_name, purpose, status, transcript_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const mail = db.prepare('INSERT INTO mail_messages (id, thread_id, from_addr, to_json, subject, body, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const handoff = db.prepare('INSERT INTO handoff_runs (id, target, ok, duration_ms, steps_count, created_at) VALUES (?, ?, 1, 1, 1, ?)');
    const logs = db.prepare('INSERT INTO computer_use_logs (id, mode, action, allowed, ok, created_at) VALUES (?, ?, ?, 1, 1, ?)');
    const approvals = db.prepare("INSERT INTO approval_requests (id, kind, title, description, status, created_at) VALUES (?, 'device_permission', 'T', 'D', 'pending', ?)");
    const precis = db.prepare('INSERT INTO session_precis (conversationId, title, precis, messageCount, updatedAt) VALUES (?, ?, ?, 2, ?)');
    withTransaction(() => {
      for (let i = 1; i <= 3; i++) {
        phone.run(`db2-phone-${i}`, 'T', 'p', 'done', '[]', i);
        mail.run(`db2-mail-${i}`, 'th', 'a@b.c', '[]', 's', 'b', 'sent', i);
        handoff.run(`db2-ho-${i}`, 't', i);
        logs.run(`db2-log-${i}`, 'agent', 'act', i);
        approvals.run(`db2-apr-${i}`, i);
        precis.run(`db2-p${i}`, 'T', 'summary', ISO(i));
      }
      for (let i = 1; i <= 3; i++) {
        saveMessage(
          { id: `db2-limit-msg-${i}`, conversationId: 'db2-limit-conv', role: 'user', content: 'x', createdAt: ISO(i) },
          { skipPrecis: true },
        );
      }
    });
  }

  it('NaN falls back to the default (all seeded rows), negatives/zero clamp to 1, fractions floor', () => {
    seedListRows();
    expect(listPhoneCalls(Number.NaN)).toHaveLength(3);
    expect(listPhoneCalls(-5)).toHaveLength(1);
    expect(listPhoneCalls(0)).toHaveLength(1);
    expect(listPhoneCalls(2.9)).toHaveLength(2);
    expect(listPhoneCalls(Number.POSITIVE_INFINITY)).toHaveLength(3);

    expect(listMailMessages(Number.NaN)).toHaveLength(3);
    expect(listMailMessages(-1)).toHaveLength(1);
    expect(listHandoffRuns(Number.NaN)).toHaveLength(3);
    expect(listHandoffRuns(-2)).toHaveLength(1);
    expect(listComputerUseLogs(Number.NaN)).toHaveLength(3);
    expect(listComputerUseLogs(-2)).toHaveLength(1);
    expect(listApprovalRequests('pending', Number.NaN)).toHaveLength(3);
    expect(listApprovalRequests('pending', -1)).toHaveLength(1);
    expect(getConversationPrecisIndex(undefined, Number.NaN)).toHaveLength(3);
    expect(getConversationPrecisIndex(undefined, -1)).toHaveLength(1);
  });

  it('getMessages clamps NaN/negative/fractional limits and never throws on exotic values', () => {
    seedListRows();
    expect(getMessages('db2-limit-conv', { limit: Number.NaN })).toHaveLength(3);
    expect(getMessages('db2-limit-conv', { limit: -3 })).toHaveLength(1);
    expect(getMessages('db2-limit-conv', { limit: 0 })).toHaveLength(1);
    expect(getMessages('db2-limit-conv', { limit: 2.7 })).toHaveLength(2);
    expect(() => listPhoneCalls(Symbol('db2') as unknown as number)).not.toThrow();
    expect(listPhoneCalls(Symbol('db2') as unknown as number)).toHaveLength(3);
    expect(() => getMessages('db2-limit-conv', { limit: 'bogus' as unknown as number })).not.toThrow();
    expect(getMessages('db2-limit-conv', { limit: 'bogus' as unknown as number })).toHaveLength(3);
  });
});