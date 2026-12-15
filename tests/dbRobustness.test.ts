import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_MESSAGES_PER_CONVERSATION,
  db,
  deleteHomeCard,
  dismissedPanelTitles,
  getBilling,
  getComputerUseEmergencyStopped,
  getConversationPrecisIndex,
  getHomeCards,
  getMemories,
  getMessageById,
  getMessages,
  getPhoneCall,
  getPreferences,
  getProject,
  getProjects,
  getScheduledTasks,
  getConnectors,
  getSpecialty,
  getVaultSecretCipherRow,
  getWallet,
  listApprovalRequests,
  listComputerUseLogs,
  listConversations,
  listMailMessages,
  listSpecialties,
  listVaultSecrets,
  rowToMessage,
  saveMessage,
  saveMemory,
  saveProject,
  saveScheduledTask,
  setSpotifyDesktopConnected,
  updateHomeCardWidgetState,
  withTransaction,
} from '../server/db';
import type { ProjectItem } from '../shared/types';

// DB robustness (A13): indexes, WAL/busy pragmas, transactional multi-write
// ops, corrupt-JSON resilience and bounded list queries. Runs against the
// runner's MARK_DB_PATH=:memory: database only.

vi.setConfig({ testTimeout: 20000 });

const ISO = (i: number) => new Date(1700000000000 + i * 1000).toISOString();

function pragmaValue<T>(name: string): T {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
  return Object.values(row)[0] as T;
}

function indexNames(table: string): string[] {
  const rows = db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND tbl_name = ?').all('index', table) as Array<{ name: string }>;
  return rows.map((r) => r.name);
}

function explainDetail(sql: string, ...params: unknown[]): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' ');
}

beforeEach(() => {
  for (const table of [
    'messages', 'memories', 'home_cards', 'projects', 'scheduled_tasks',
    'specialties', 'phone_calls', 'mail_messages', 'approval_requests',
    'vault_secrets', 'session_precis', 'conversations', 'computer_use_logs',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM kv_store WHERE key LIKE 'dbrob-%'").run();
});

afterEach(() => {
  db.prepare("DELETE FROM kv_store WHERE key LIKE 'dbrob-%'").run();
  db.prepare("DELETE FROM kv_store WHERE key IN ('preferences', 'billing', 'wallet', 'computerUseEmergencyStopped', 'spotifyDesktopConnected', 'dismissedPanelTitles')").run();
  db.prepare("DELETE FROM connectors WHERE id = 'dbrob-conn'").run();
  // Restore a clean connector row state for any later spotify assertions.
  setSpotifyDesktopConnected(false);
  db.prepare("DELETE FROM kv_store WHERE key = 'spotifyDesktopConnected'").run();
});

describe('pragmas and indexes', () => {
  it('sets busy_timeout=5000, synchronous=NORMAL(1), foreign_keys=ON', () => {
    expect(pragmaValue<number>('busy_timeout')).toBe(5000);
    expect(pragmaValue<number>('synchronous')).toBe(1);
    expect(pragmaValue<number>('foreign_keys')).toBe(1);
    // :memory: databases cannot use WAL (journal stays 'memory'); file DBs get WAL.
    expect(pragmaValue<string>('journal_mode')).toBe('memory');
  });

  it('creates hot-query indexes for messages, memories, approvals, vault handle', () => {
    expect(indexNames('messages')).toEqual(expect.arrayContaining(['idx_messages_conv', 'idx_messages_created']));
    expect(indexNames('memories')).toEqual(expect.arrayContaining([
      'idx_memories_created', 'idx_memories_status_scope', 'idx_memories_subject_key', 'idx_memories_source_conversation',
    ]));
    expect(indexNames('approval_requests')).toEqual(expect.arrayContaining(['idx_approvals_status_created']));
    expect(indexNames('vault_secrets')).toEqual(expect.arrayContaining([
      'idx_vault_secrets_created', 'idx_vault_secrets_handle_lower',
    ]));
    expect(indexNames('conversations')).toEqual(expect.arrayContaining([
      'idx_conversations_updated', 'idx_conversations_project_updated',
    ]));
    expect(indexNames('mail_messages')).toEqual(expect.arrayContaining(['idx_mail_created', 'idx_mail_thread_created']));
    // kv_store is keyed by its TEXT PRIMARY KEY autoindex — no extra index needed.
    expect(indexNames('kv_store').length).toBeGreaterThanOrEqual(1);
  });

  it('query plans use the new indexes', () => {
    expect(explainDetail(
      'SELECT * FROM messages WHERE conversationId = ? ORDER BY createdAt ASC, rowid ASC', 'conv-x',
    )).toContain('idx_messages_conv');
    expect(explainDetail(
      "SELECT * FROM memories WHERE status = ? AND scope = ?", 'accepted', 'personal',
    )).toContain('idx_memories_status_scope');
    expect(explainDetail(
      'SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC', 'pending',
    )).toContain('idx_approvals_status_created');
    expect(explainDetail(
      'SELECT * FROM vault_secrets WHERE LOWER(handle) = LOWER(?)', 'h',
    )).toContain('idx_vault_secrets_handle_lower');
  });

  it('ensure-column migrations are idempotent (each column present exactly once)', () => {
    const colsOf = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['subject_key', 'tags_json', 'updated_at', 'access_count', 'source_conversation_id']) {
      expect(colsOf('memories').filter((c) => c === col)).toHaveLength(1);
    }
    expect(colsOf('task_runs').filter((c) => c === 'workflowId')).toHaveLength(1);
    // Repeated vault listings re-run the vault column migration; must not throw or duplicate.
    listVaultSecrets();
    listVaultSecrets();
    expect(colsOf('vault_secrets').filter((c) => c === 'handle')).toHaveLength(1);
    expect(colsOf('vault_secrets').filter((c) => c === 'totp_cipher')).toHaveLength(1);
  });
});

describe('corrupt JSON resilience', () => {
  it('rowToMessage tolerates corrupt and wrong-shape JSON columns', () => {
    const msg = rowToMessage({
      id: 'm1', conversationId: 'c1', role: 'assistant', content: 'hello',
      createdAt: '2026-01-01T00:00:00.000Z',
      attachmentsJson: '{bad', presentationJson: '{bad', toolRunsJson: '42',
      promptsJson: '"not-an-array"', metadataJson: '[1,2]',
    });
    expect(msg.content).toBe('hello');
    expect(msg.attachments).toEqual([]);
    expect(msg.presentation).toBeUndefined();
    expect(msg.toolRuns).toEqual([]);
    expect(msg.prompts).toEqual([]);
    expect(msg.metadata).toBeUndefined();
  });

  it('corrupt message rows do not crash getMessages/getMessageById', () => {
    saveMessage(
      { id: 'dbrob-msg', conversationId: 'dbrob-conv', role: 'user', content: 'hi', createdAt: ISO(1) },
      { skipPrecis: true },
    );
    db.prepare("UPDATE messages SET presentationJson = '{bad', attachmentsJson = '42' WHERE id = 'dbrob-msg'").run();
    const listed = getMessages('dbrob-conv');
    expect(listed).toHaveLength(1);
    expect(listed[0].presentation).toBeUndefined();
    expect(listed[0].attachments).toEqual([]);
    expect(getMessageById('dbrob-msg')?.content).toBe('hi');
  });

  it('corrupt kv rows fall back to defaults instead of throwing', () => {
    const setRaw = (key: string, value: string) =>
      db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson').run(key, value);
    setRaw('preferences', '{bad');
    expect(getPreferences().theme).toBe('dark');
    expect(getPreferences().name).toBe('Vishu');
    setRaw('billing', '"just-a-string"');
    expect(getBilling().plan).toBe('pro');
    setRaw('wallet', '42');
    expect(getWallet().id).toBe('card-mark-01');
    setRaw('dismissedPanelTitles', '{bad');
    expect(dismissedPanelTitles()).toEqual([]);
  });

  it('computer-use emergency stop fails closed on corrupt kv, open when unset', () => {
    db.prepare("DELETE FROM kv_store WHERE key = 'computerUseEmergencyStopped'").run();
    expect(getComputerUseEmergencyStopped()).toBe(false);
    db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('computerUseEmergencyStopped', '{bad')").run();
    expect(getComputerUseEmergencyStopped()).toBe(true);
  });

  it('listings tolerate corrupt JSON rows across tables', () => {
    // home_cards
    db.prepare("INSERT INTO home_cards (id, kind, placementOrder, payloadJson, presentationJson, createdAt, updatedAt) VALUES ('dbrob-hc', 'widget', 1, '{bad', '{bad', ?, ?)").run(ISO(1), ISO(1));
    const card = getHomeCards().find((c) => c.id === 'dbrob-hc');
    expect(card?.payload).toBeUndefined();
    expect(card?.presentation).toBeUndefined();

    // projects
    const project: ProjectItem = {
      id: 'dbrob-proj', title: 'P', conversationId: 'dbrob-conv-p',
      createdAt: ISO(1), updatedAt: ISO(2), locked: false, shared: false, comments: [],
    };
    saveProject(project);
    db.prepare("UPDATE projects SET commentsJson = '{bad' WHERE id = 'dbrob-proj'").run();
    expect(getProject('dbrob-proj')?.comments).toEqual([]);
    expect(getProjects().find((p) => p.id === 'dbrob-proj')?.comments).toEqual([]);

    // scheduled tasks (valid JSON, wrong shape)
    saveScheduledTask({
      id: 'dbrob-task', name: 'T', prompt: 'p', scheduleDescribe: 'daily',
      cronOrInterval: 'daily:09:00', enabled: true, nextRunAt: ISO(9), runs: [],
    });
    db.prepare("UPDATE scheduled_tasks SET runsJson = '42' WHERE id = 'dbrob-task'").run();
    expect(getScheduledTasks().find((t) => t.id === 'dbrob-task')?.runs).toEqual([]);

    // connectors
    db.prepare("INSERT INTO connectors (id, name, category, description, domain, color, connected, capabilitiesJson) VALUES ('dbrob-conn', 'DBRob', 'Test', 'd', 'example.com', '#fff', 0, '{bad')").run();
    expect(getConnectors().find((c) => c.id === 'dbrob-conn')?.capabilities).toEqual([]);

    // specialties
    db.prepare("INSERT INTO specialties (id, name, description, steps_json, created_at) VALUES ('dbrob-spec', 'S', 'd', '{bad', 1)").run();
    expect(getSpecialty('dbrob-spec')?.steps).toEqual([]);
    expect(listSpecialties().find((s) => s.id === 'dbrob-spec')?.steps).toEqual([]);

    // approvals
    db.prepare("INSERT INTO approval_requests (id, kind, title, description, metadata_json, status, created_at) VALUES ('dbrob-apr', 'device_permission', 'T', 'D', '{bad', 'pending', 1)").run();
    expect(listApprovalRequests('pending').find((a) => a.id === 'dbrob-apr')?.metadata).toBeUndefined();

    // phone calls
    db.prepare("INSERT INTO phone_calls (id, target_name, purpose, status, transcript_json, created_at) VALUES ('dbrob-call', 'T', 'p', 'done', '{bad', 1)").run();
    expect(getPhoneCall('dbrob-call')?.transcript).toEqual([]);

    // mail
    db.prepare("INSERT INTO mail_messages (id, thread_id, from_addr, to_json, subject, body, status, created_at) VALUES ('dbrob-mail', 'th', 'a@b.c', '{bad', 's', 'b', 'sent', 1)").run();
    expect(listMailMessages(10).find((m) => m.id === 'dbrob-mail')?.to).toEqual([]);

    // memories (tags)
    saveMemory({ id: 'dbrob-mem', content: 'fact', scope: 'personal', status: 'accepted', source: 'test', createdAt: ISO(1) });
    db.prepare("UPDATE memories SET tags_json = '{bad' WHERE id = 'dbrob-mem'").run();
    expect(getMemories().find((m) => m.id === 'dbrob-mem')?.tags).toEqual([]);
  });

  it('updateHomeCardWidgetState returns null on corrupt presentation, merges on valid', () => {
    db.prepare("INSERT INTO home_cards (id, kind, placementOrder, presentationJson, createdAt, updatedAt) VALUES ('dbrob-hc-bad', 'widget', 1, '{bad', ?, ?)").run(ISO(1), ISO(1));
    expect(updateHomeCardWidgetState('dbrob-hc-bad', { b: 2 })).toBeNull();

    const presentation = JSON.stringify({ header: { title: 'T' }, widgetState: { a: 1 } });
    db.prepare("INSERT INTO home_cards (id, kind, placementOrder, presentationJson, createdAt, updatedAt) VALUES ('dbrob-hc-ok', 'widget', 2, ?, ?, ?)").run(presentation, ISO(1), ISO(1));
    const updated = updateHomeCardWidgetState('dbrob-hc-ok', { b: 2 });
    const state = (updated?.presentation as unknown as { widgetState?: Record<string, unknown> } | undefined)?.widgetState;
    expect(state).toEqual({ a: 1, b: 2 });

    // deleteHomeCard reads the same row directly; corrupt presentation must not throw.
    expect(() => deleteHomeCard('dbrob-hc-bad')).not.toThrow();
    expect(getHomeCards().find((c) => c.id === 'dbrob-hc-bad')).toBeUndefined();
  });
});

describe('transaction atomicity', () => {
  it('withTransaction rolls back on throw and commits on success', () => {
    expect(() => withTransaction(() => {
      db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('dbrob-tx-a', '1')").run();
      throw new Error('boom');
    })).toThrow('boom');
    expect(db.prepare("SELECT key FROM kv_store WHERE key = 'dbrob-tx-a'").get()).toBeUndefined();

    withTransaction(() => {
      db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('dbrob-tx-a', '1')").run();
    });
    expect((db.prepare("SELECT valueJson FROM kv_store WHERE key = 'dbrob-tx-a'").get() as { valueJson: string }).valueJson).toBe('1');
  });

  it('nested withTransaction uses a savepoint (inner rollback keeps outer writes)', () => {
    withTransaction(() => {
      db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('dbrob-tx-outer', '1')").run();
      try {
        withTransaction(() => {
          db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('dbrob-tx-inner', '1')").run();
          throw new Error('inner boom');
        });
      } catch { /* expected: savepoint rollback only */ }
      db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('dbrob-tx-after', '1')").run();
    });
    expect(db.prepare("SELECT key FROM kv_store WHERE key = 'dbrob-tx-outer'").get()).toBeDefined();
    expect(db.prepare("SELECT key FROM kv_store WHERE key = 'dbrob-tx-inner'").get()).toBeUndefined();
    expect(db.prepare("SELECT key FROM kv_store WHERE key = 'dbrob-tx-after'").get()).toBeDefined();
  });

  it('saveProject is atomic: a failing project insert rolls back its conversation row', () => {
    expect(() => saveProject({
      id: 'dbrob-proj-atomic',
      title: null as unknown as string,
      conversationId: 'dbrob-conv-atomic',
      createdAt: ISO(1), updatedAt: ISO(1), locked: false, shared: false, comments: [],
    })).toThrow();
    expect(db.prepare("SELECT id FROM conversations WHERE id = 'dbrob-conv-atomic'").get()).toBeUndefined();
    expect(getProject('dbrob-proj-atomic')).toBeNull();
  });

  it('setSpotifyDesktopConnected writes kv and connector row together', () => {
    expect(setSpotifyDesktopConnected(true)).toBe(true);
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(true);
    expect(setSpotifyDesktopConnected(false)).toBe(false);
    expect(getConnectors().find((c) => c.id === 'spotify')?.connected).toBe(false);
  });
});

describe('bounded list queries', () => {
  it('getMessages caps at 5000 latest rows (ascending) and honours an explicit limit', () => {
    expect(MAX_MESSAGES_PER_CONVERSATION).toBe(5000);
    const stmt = db.prepare('INSERT INTO messages (id, conversationId, role, content, createdAt) VALUES (?, ?, ?, ?, ?)');
    withTransaction(() => {
      for (let i = 0; i < 5005; i++) stmt.run(`dbrob-msg-${i}`, 'dbrob-cap', 'user', 'x', ISO(i));
    });
    const all = getMessages('dbrob-cap');
    expect(all).toHaveLength(5000);
    expect(all[0].id).toBe('dbrob-msg-5');
    expect(all[all.length - 1].id).toBe('dbrob-msg-5004');
    expect(getMessages('dbrob-cap', { limit: 3 }).map((m) => m.id)).toEqual(['dbrob-msg-5002', 'dbrob-msg-5003', 'dbrob-msg-5004']);
  });

  it('getMemories caps at 1000 newest-first', () => {
    const stmt = db.prepare('INSERT INTO memories (id, content, scope, status, source, createdAt) VALUES (?, ?, ?, ?, ?, ?)');
    withTransaction(() => {
      for (let i = 0; i < 1005; i++) stmt.run(`dbrob-mem-${i}`, 'x', 'personal', 'accepted', 'test', ISO(i));
    });
    const memories = getMemories();
    expect(memories).toHaveLength(1000);
    expect(memories[0].id).toBe('dbrob-mem-1004');
  });

  it('listConversations caps at 500 newest-first', () => {
    const stmt = db.prepare('INSERT INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, NULL, ?, ?)');
    withTransaction(() => {
      for (let i = 0; i < 505; i++) stmt.run(`dbrob-conv-${i}`, 'T', ISO(i), ISO(i));
    });
    const conversations = listConversations(true);
    expect(conversations).toHaveLength(500);
    expect(conversations[0].id).toBe('dbrob-conv-504');
  });

  it('listApprovalRequests bounds both branches and clamps limits (incl. NaN)', () => {
    const stmt = db.prepare("INSERT INTO approval_requests (id, kind, title, description, status, created_at) VALUES (?, 'device_permission', 'T', 'D', 'pending', ?)");
    withTransaction(() => {
      for (let i = 0; i < 505; i++) stmt.run(`dbrob-apr-${i}`, i);
    });
    expect(listApprovalRequests('pending')).toHaveLength(500);
    expect(listApprovalRequests()).toHaveLength(500);
    expect(listApprovalRequests('pending', 2)).toHaveLength(2);
    expect(listApprovalRequests('pending', Number.NaN)).toHaveLength(500);
    expect(listApprovalRequests('pending', 99999)).toHaveLength(500);
  });

  it('listComputerUseLogs clamps NaN/zero/fractional limits instead of throwing', () => {
    const stmt = db.prepare('INSERT INTO computer_use_logs (id, mode, action, allowed, ok, created_at) VALUES (?, ?, ?, 1, 1, ?)');
    withTransaction(() => {
      for (let i = 1; i <= 3; i++) stmt.run(`dbrob-log-${i}`, 'agent', 'act', i);
    });
    expect(listComputerUseLogs(Number.NaN)).toHaveLength(3);
    expect(listComputerUseLogs(0)).toHaveLength(1);
    expect(listComputerUseLogs(2.9).map((l) => l.id)).toEqual(['dbrob-log-3', 'dbrob-log-2']);
  });

  it('listVaultSecrets caps at 500 and handle lookup is case-insensitive', () => {
    const stmt = db.prepare("INSERT INTO vault_secrets (id, handle, label, kind, secret_value, masked_value, created_at) VALUES (?, ?, ?, 'password', 'x', 'x', ?)");
    withTransaction(() => {
      for (let i = 0; i < 505; i++) stmt.run(`dbrob-vs-${i}`, `h-${i}`, `L${i}`, i);
    });
    const secrets = listVaultSecrets();
    expect(secrets).toHaveLength(500);
    expect(secrets[0].label).toBe('L504');
    expect(getVaultSecretCipherRow('H-7')?.id).toBe('dbrob-vs-7');
  });

  it('getHomeCards caps at 1000', () => {
    const stmt = db.prepare("INSERT INTO home_cards (id, kind, placementOrder, createdAt, updatedAt) VALUES (?, 'widget', ?, ?, ?)");
    withTransaction(() => {
      for (let i = 0; i < 1005; i++) stmt.run(`dbrob-hc-${i}`, i, ISO(i), ISO(i));
    });
    expect(getHomeCards()).toHaveLength(1000);
  });

  it('getConversationPrecisIndex queries précis rows directly with a clamped limit', () => {
    const stmt = db.prepare('INSERT INTO session_precis (conversationId, title, precis, messageCount, updatedAt) VALUES (?, ?, ?, 2, ?)');
    withTransaction(() => {
      for (let i = 1; i <= 3; i++) stmt.run(`dbrob-p${i}`, 'T', 'summary', ISO(i));
    });
    expect(getConversationPrecisIndex(undefined, 2).map((p) => p.conversationId)).toEqual(['dbrob-p3', 'dbrob-p2']);
    expect(getConversationPrecisIndex('dbrob-p3', 10).map((p) => p.conversationId)).toEqual(['dbrob-p2', 'dbrob-p1']);
    expect(getConversationPrecisIndex(undefined, Number.NaN)).toHaveLength(3);
    expect(getConversationPrecisIndex(undefined, 1)).toHaveLength(1);
  });
});
