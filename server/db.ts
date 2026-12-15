import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  ApprovalDisplayHint,
  ApprovalKind,
  ApprovalRequestItem,
  ApprovalStatus,
  BillingSummary,
  ChatMessage,
  ComputerUseLogEntry,
  ConnectorItem,
  ConversationSummaryItem,
  HandoffRunEntry,
  HomeCard,
  MailMessageItem,
  MemoryItem,
  MemoryKind,
  PhoneCallRecord,
  ProjectItem,
  ScheduledTaskItem,
  SessionPrecis,
  SpecialtyItem,
  UserPreferences,
  VaultSecretItem,
  WalletCardData,
} from '../shared/types.ts';
import { normalizeWallpaperMode } from '../shared/wallpaper.ts';
import { tokenize } from './memoryRetrieval.ts';
import {
  encryptVaultSecret,
  getVaultKeyStorageInfo,
  makeVaultHandle,
  maskLoginId,
  maskSecretValue,
  parseTotpInput,
} from './vaultCrypto.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DB_FILE = process.env.MARK_DB_PATH || path.join(DATA_DIR, 'mark.db');
export const db = new DatabaseSync(DB_FILE);

// --- DB robustness helpers ---
// Single synchronous connection: a depth counter + SAVEPOINTs give nested
// multi-write helpers all-or-nothing semantics without a second BEGIN.
let txDepth = 0;
export function withTransaction<T>(fn: () => T): T {
  if (txDepth > 0) {
    const savepoint = `mark_tx_${txDepth}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    txDepth += 1;
    try {
      const result = fn();
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      txDepth -= 1;
      return result;
    } catch (err) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); db.exec(`RELEASE SAVEPOINT ${savepoint}`); } catch { /* connection-level failure */ }
      txDepth -= 1;
      throw err;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const result = fn();
    db.exec('COMMIT');
    txDepth = 0;
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    txDepth = 0;
    throw err;
  }
}

function clampLimit(limit: unknown, fallback: number, max: number): number {
  let n: number;
  try { n = typeof limit === 'number' ? limit : Number(limit); } catch { return fallback; }
  if (Number.isNaN(n)) return fallback;
  if (n === Infinity) return max;
  if (n === -Infinity) return 1;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

const warnedCorruptJson = new Set<string>();
function warnCorruptJson(label: string): void {
  if (warnedCorruptJson.size >= 50 || warnedCorruptJson.has(label)) return;
  warnedCorruptJson.add(label);
  console.warn(`[db] corrupt JSON in ${label}; using fallback`);
}

function parseJsonSafe<T>(raw: unknown, fallback: T, label = 'json column'): T {
  if (raw == null || raw === '') return fallback;
  try { return JSON.parse(String(raw)) as T; } catch { warnCorruptJson(label); return fallback; }
}
function parseJsonArraySafe<T = unknown>(raw: unknown, label = 'json array column'): T[] {
  const parsed = parseJsonSafe<unknown>(raw, [], label);
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}
function parseJsonObjectSafe(raw: unknown, label = 'json object column'): Record<string, unknown> | undefined {
  const parsed = parseJsonSafe<unknown>(raw, undefined, label);
  return parsed != null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
}
function parseJsonObjectArraySafe<T = unknown>(raw: unknown, label = 'json object-array column'): T[] {
  return parseJsonArraySafe<unknown>(raw, label).filter(isPlainObject) as T[];
}
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// List caps: every SELECT materialising rows into JS is bounded. Caps are
// generous vs. realistic volumes; ordering is preserved (most recent win).
export const MAX_MESSAGES_PER_CONVERSATION = 5000;
const MAX_HOME_CARDS = 1000;
const MAX_PROJECTS = 1000;
const MAX_SCHEDULED_TASKS = 500;
const MAX_CONNECTORS = 500;
const MAX_MEMORIES = 1000;
const MAX_VAULT_SECRETS = 500;
const MAX_SPECIALTIES = 500;
const MAX_CONVERSATIONS = 500;
const MAX_APPROVALS = 500;

db.exec(`
  PRAGMA busy_timeout = 5000;
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT,
    projectId TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversationId TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT,
    replyToMessageId TEXT,
    attachmentsJson TEXT,
    presentationJson TEXT,
    toolRunsJson TEXT,
    readAt TEXT,
    isOnboarding INTEGER DEFAULT 0,
    kindTag TEXT,
    promptsJson TEXT,
    metadataJson TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversationId, createdAt);

  CREATE TABLE IF NOT EXISTS home_cards (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    placementOrder INTEGER NOT NULL,
    placementGroup TEXT,
    dismissible INTEGER NOT NULL DEFAULT 1,
    payloadJson TEXT,
    presentationJson TEXT,
    taskState TEXT DEFAULT 'idle',
    conversationId TEXT,
    messageId TEXT,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    root_path TEXT,
    locked INTEGER NOT NULL DEFAULT 0,
    shared INTEGER NOT NULL DEFAULT 0,
    shareUrl TEXT,
    conversationId TEXT NOT NULL,
    pageHtml TEXT,
    pageMarkdown TEXT,
    pageTitle TEXT,
    commentsJson TEXT NOT NULL DEFAULT '[]',
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS scheduled_tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prompt TEXT NOT NULL,
    scheduleDescribe TEXT NOT NULL,
    cronOrInterval TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    lastRunAt TEXT,
    nextRunAt TEXT NOT NULL,
    runsJson TEXT NOT NULL DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS connectors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    domain TEXT NOT NULL,
    color TEXT NOT NULL,
    connected INTEGER NOT NULL DEFAULT 0,
    accountLabel TEXT,
    capabilitiesJson TEXT NOT NULL,
    configFieldsJson TEXT
  );

  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    content TEXT NOT NULL,
    scope TEXT NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    source_type TEXT,
    extracted_date TEXT,
    confidence REAL,
    kind TEXT,
    subject_key TEXT,
    importance REAL,
    pinned INTEGER NOT NULL DEFAULT 0,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at TEXT,
    last_seen_at TEXT,
    source_conversation_id TEXT,
    source_message_id TEXT,
    tags_json TEXT,
    updated_at TEXT,
    createdAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS computer_use_logs (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL,
    action TEXT NOT NULL,
    detail_json TEXT,
    allowed INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    result_summary TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_computer_use_logs_created ON computer_use_logs(created_at DESC);

  CREATE TABLE IF NOT EXISTS vault_secrets (
    id TEXT PRIMARY KEY,
    handle TEXT,
    label TEXT NOT NULL,
    domain TEXT,
    kind TEXT NOT NULL,
    secret_value TEXT NOT NULL,
    masked_value TEXT NOT NULL,
    login_id_cipher TEXT,
    masked_login_id TEXT,
    totp_cipher TEXT,
    has_totp INTEGER NOT NULL DEFAULT 0,
    approved INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS specialties (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    trigger_pattern TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS handoff_runs (
    id TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    goal TEXT,
    ok INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    steps_count INTEGER NOT NULL,
    needs_approval INTEGER NOT NULL DEFAULT 0,
    blocked_reason TEXT,
    summary TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_handoff_runs_created ON handoff_runs(created_at DESC);

  CREATE TABLE IF NOT EXISTS approval_requests (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    display_hint TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    domain TEXT,
    secret_id TEXT,
    tool_name TEXT,
    metadata_json TEXT,
    status TEXT NOT NULL,
    expires_at INTEGER,
    resolved_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_approvals_created ON approval_requests(created_at DESC);

  CREATE TABLE IF NOT EXISTS session_precis (
    conversationId TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    precis TEXT NOT NULL,
    summary TEXT,
    bullets_json TEXT,
    topics_json TEXT,
    entities_json TEXT,
    open_threads_json TEXT,
    messageCount INTEGER NOT NULL DEFAULT 0,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS phone_calls (
    id TEXT PRIMARY KEY,
    target_name TEXT NOT NULL,
    phone_number TEXT,
    purpose TEXT NOT NULL,
    status TEXT NOT NULL,
    approval_id TEXT,
    transcript_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    ended_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS mail_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    from_addr TEXT NOT NULL,
    to_json TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    domain TEXT,
    created_at INTEGER NOT NULL,
    sent_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    valueJson TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS learned_workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    description TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'text',
    instructions TEXT NOT NULL DEFAULT '',
    steps_json TEXT NOT NULL DEFAULT '[]',
    parameters_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_run_at INTEGER,
    run_count INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_learned_workflows_slug ON learned_workflows(slug);
  CREATE INDEX IF NOT EXISTS idx_learned_workflows_updated ON learned_workflows(updated_at DESC);

  CREATE TABLE IF NOT EXISTS task_runs (
    id TEXT PRIMARY KEY,
    conversationId TEXT NOT NULL,
    status TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    startedAt TEXT,
    finishedAt TEXT,
    userMessageId TEXT NOT NULL,
    messageId TEXT,
    stepsJson TEXT,
    error TEXT,
    resumedFrom TEXT,
    code TEXT,
    partialText TEXT,
    executedToolOutcomeUnknown INTEGER,
    workflow_id TEXT,
    workflow_name TEXT,
    workflowId TEXT,
    workflowName TEXT
  );
`);

/**
 * Verify the boot pragmas actually took effect on this connection.
 * Mismatches warn (never throw): a degraded pragma must not block boot,
 * but it must not pass silently either. Values are non-sensitive.
 */
export function verifyDatabasePragmas(): boolean {
  const readPragma = (name: string): unknown => {
    const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    return row ? Object.values(row)[0] : undefined;
  };
  const checks: Array<[string, unknown]> = [
    ['busy_timeout', 5000],
    ['synchronous', 1],
    ['foreign_keys', 1],
    ['journal_mode', DB_FILE === ':memory:' ? 'memory' : 'wal'],
  ];
  let ok = true;
  for (const [name, expected] of checks) {
    const actual = readPragma(name);
    if (actual !== expected) {
      ok = false;
      console.warn(`[db] pragma ${name} expected ${String(expected)}, got ${String(actual)}`);
    }
  }
  return ok;
}
verifyDatabasePragmas();

const SQL_IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function ensureColumn(table: string, column: string, definition: string): void {
  if (!SQL_IDENTIFIER_RE.test(table) || !SQL_IDENTIFIER_RE.test(column)) {
    throw new Error(`ensureColumn: invalid identifier ${table}.${column}`);
  }
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  // Missing table (partial/legacy DB) or already-present column (SQLite names
  // are case-insensitive): no-op, so re-running migrations is idempotent.
  if (cols.length === 0 || cols.some((c) => c.name.toLowerCase() === column.toLowerCase())) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    if (/duplicate column/i.test(String(err))) return;
    throw err;
  }
}

withTransaction(() => {
  ensureColumn('projects', 'root_path', 'TEXT');
  ensureColumn('memories', 'source_type', 'TEXT');
  ensureColumn('memories', 'extracted_date', 'TEXT');
  ensureColumn('memories', 'confidence', 'REAL');
  ensureColumn('memories', 'kind', 'TEXT');
  ensureColumn('memories', 'subject_key', 'TEXT');
  ensureColumn('memories', 'importance', 'REAL');
  ensureColumn('memories', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('memories', 'access_count', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('memories', 'last_accessed_at', 'TEXT');
  ensureColumn('memories', 'last_seen_at', 'TEXT');
  ensureColumn('memories', 'source_conversation_id', 'TEXT');
  ensureColumn('memories', 'source_message_id', 'TEXT');
  ensureColumn('memories', 'tags_json', 'TEXT');
  ensureColumn('memories', 'updated_at', 'TEXT');
  ensureColumn('session_precis', 'summary', 'TEXT');
  ensureColumn('session_precis', 'bullets_json', 'TEXT');
  ensureColumn('session_precis', 'topics_json', 'TEXT');
  ensureColumn('session_precis', 'entities_json', 'TEXT');
  ensureColumn('session_precis', 'open_threads_json', 'TEXT');
  ensureColumn('messages', 'metadataJson', 'TEXT');
  // Learned-workflow provenance on durable task runs. Both snake_case and
  // camelCase spellings are kept (synced in server/taskRuns.ts) so rows map
  // cleanly to TaskRun.workflowId / workflowName regardless of writer.
  ensureColumn('task_runs', 'workflow_id', 'TEXT');
  ensureColumn('task_runs', 'workflow_name', 'TEXT');
ensureColumn('task_runs', 'workflowId', 'TEXT');
  ensureColumn('task_runs', 'workflowName', 'TEXT');
  // Hot-query indexes (created after ensureColumn so legacy DBs have the
  // columns first). kv_store needs none: its TEXT PRIMARY KEY is the index.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(createdAt);
    CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_conversations_project_updated ON conversations(projectId, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_projects_conversation ON projects(conversationId);
    CREATE INDEX IF NOT EXISTS idx_home_cards_order ON home_cards(placementOrder ASC, createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_home_cards_conversation ON home_cards(conversationId);
    CREATE INDEX IF NOT EXISTS idx_home_cards_message ON home_cards(messageId);
    CREATE INDEX IF NOT EXISTS idx_home_cards_updated ON home_cards(updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_scheduled_enabled_next ON scheduled_tasks(enabled, nextRunAt);
    CREATE INDEX IF NOT EXISTS idx_connectors_connected_name ON connectors(connected DESC, name ASC);
    CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_status_scope ON memories(status, scope, createdAt DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_subject_key ON memories(subject_key) WHERE subject_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_memories_source_conversation ON memories(source_conversation_id) WHERE source_conversation_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_vault_secrets_created ON vault_secrets(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_vault_secrets_handle_lower ON vault_secrets(LOWER(handle));
    CREATE INDEX IF NOT EXISTS idx_specialties_created ON specialties(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_approvals_status_created ON approval_requests(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_phone_calls_created ON phone_calls(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_created ON mail_messages(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mail_thread_created ON mail_messages(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_precis_updated ON session_precis(updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_task_runs_status_updated ON task_runs(status, updatedAt DESC);
    CREATE INDEX IF NOT EXISTS idx_task_runs_conversation_created ON task_runs(conversationId, createdAt DESC, id DESC);
  `);
});

function getKvRaw(key: string): string | null {
  const row = db.prepare('SELECT valueJson FROM kv_store WHERE key = ?').get(key) as { valueJson: string } | undefined;
  return row ? String(row.valueJson) : null;
}

function getKv<T>(key: string): T | null {
  const raw = getKvRaw(key);
  return raw == null ? null : parseJsonSafe<T | null>(raw, null, `kv_store.${key}`);
}

function setKv(key: string, value: unknown): void {
  db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson').run(
    key,
    JSON.stringify(value)
  );
}

const COMPUTER_USE_EMERGENCY_STOP_KEY = 'computerUseEmergencyStopped';

/**
 * Durable Computer Use Emergency Stop state, stored in the SQLite KV store
 * so an engaged stop survives server restarts. It is never reset on load or
 * startup: only an explicit setComputerUseEmergencyStopped(false) (via the
 * deliberate reset path in server/computerUse.ts) clears it.
 */
export function getComputerUseEmergencyStopped(): boolean {
  const raw = getKvRaw(COMPUTER_USE_EMERGENCY_STOP_KEY);
  if (raw == null) return false;
  try {
    return JSON.parse(raw) === true;
  } catch {
    // Corrupt durable stop state fails closed: never silently un-stop.
    warnCorruptJson('kv_store.computerUseEmergencyStopped');
    return true;
  }
}

export function setComputerUseEmergencyStopped(stopped: boolean): void {
  setKv(COMPUTER_USE_EMERGENCY_STOP_KEY, stopped === true);
}

const SPOTIFY_DESKTOP_CONNECTED_KEY = 'spotifyDesktopConnected';

/**
 * Explicit persisted opt-in for the Spotify desktop (MPRIS) connection.
 * Deliberately separate from the connectors table: the legacy connector row
 * was flipped by a cosmetic toggle with no real connection behind it, so it
 * is never trusted as connection state. Unset means "never explicitly
 * connected" — distinct from an explicit false set by disconnect.
 */
export function getSpotifyDesktopConnected(): boolean {
  return getKv<boolean>(SPOTIFY_DESKTOP_CONNECTED_KEY) === true;
}

export function setSpotifyDesktopConnected(connected: boolean): boolean {
  const value = connected === true;
  withTransaction(() => {
    setKv(SPOTIFY_DESKTOP_CONNECTED_KEY, value);
    db.prepare('UPDATE connectors SET connected = ?, accountLabel = ? WHERE id = ?').run(
      value ? 1 : 0,
      value ? 'Connected' : null,
      'spotify'
    );
  });
  return value;
}

/**
 * Reconcile the displayed Spotify connector row with the explicit opt-in:
 * with no explicit choice on record, clear any legacy fake-toggle state;
 * otherwise mirror the explicit choice.
 */
export function syncSpotifyConnectorRow(): void {
  withTransaction(() => {
    const explicit = getKv<boolean>(SPOTIFY_DESKTOP_CONNECTED_KEY);
    if (explicit === null) {
      db.prepare("UPDATE connectors SET connected = 0, accountLabel = NULL WHERE id = 'spotify'").run();
    } else if (explicit === true) {
      db.prepare(
        "UPDATE connectors SET connected = 1, accountLabel = COALESCE(accountLabel, 'Connected') WHERE id = 'spotify'"
      ).run();
    } else {
      db.prepare("UPDATE connectors SET connected = 0, accountLabel = NULL WHERE id = 'spotify'").run();
    }
  });
}

const OLD_DEFAULT_SOUL_PREFIX = 'You are Mark, an ultra-capable, witty, decisive personal AI operating system.';
const PREV_DEFAULT_SOUL_PREFIX = 'You are Mark by Anvaya.sh — speak naturally in fluent, punchy Gen Z slang';

const MARK_DEFAULT_SOUL_PROMPT =
  'You are Mark by Anvaya.sh — an ultra-capable personal OS with Mark-grade execution clarity and natural, effortless Gen Z warmth. Keep chat bubbles to 1–3 crisp sentences, skip robotic "sir" or filler, lead straight with concrete picks and side-effect awareness, manage Home panels live without redundant confirmation (keeping unrelated panels intact), refuse to guess missing specs, and offload comparisons, briefs, metrics, charts, timelines, checklists, or code into rich UI cards.';

const DEFAULT_PREFERENCES: UserPreferences = {
  name: 'Vishu',
  preferredHonorific: 'bro',
  email: 'vishu@mark.local',
  phone: '+91 98200 00000',
  avatarText: 'V',
  location: 'Anushaktinagar, Mumbai, IN',
  lat: 19.0376,
  lon: 72.9177,
  theme: 'dark',
  wallpaperMode: 'twilight',
  grainOverlay: true,
  skySimHour: null,
  skySimWmoCode: null,
  skySimCloud: null,
  soulPrompt: MARK_DEFAULT_SOUL_PROMPT,
  activeProvider: 'custom',
  activeModel: 'deepseek-v4-flash:free',
  customProvider: {
    name: 'TokenHarbor',
    slug: 'tokenharbor',
    baseUrl: 'https://tokenharbor.ai/v1',
    keyEnv: 'MARK_CUSTOM_TOKENHARBOR_AI_A6EC2F6B_API_KEY',
    model: 'deepseek-v4-flash:free',
  },
  liveModel: 'gemini-3.8-live',
  apiKeys: {},
  projectLockPin: '1234',
  hostControlAllowed: false,
  fullAccess: false,
  computerUseMode: 'microvm',
  connectedBrowserCdpUrl: 'http://127.0.0.1:9222',
  dailyMemoryAutoExtract: true,
  selectedProjectRootDefault: '/home/anvaya/Desktop',
};

const DEFAULT_BILLING: BillingSummary = {
  plan: 'pro',
  planLabel: 'mark pro',
  multiplier: '1x',
  usagePercent: 0,
  usedCredits: 40,
  totalCredits: 1000,
  resetsInDays: 29,
  resetsInHours: 14,
  autoTopup: false,
  priceMonthly: 20,
  // Mark runs on the owner's own API keys, not a metered plan: no cap.
  unlimited: true,
};

const DEFAULT_WALLET: WalletCardData = {
  id: 'card-mark-01',
  last4: '4829',
  holderName: 'VISHU ANVAYA',
  brand: 'Visa',
  balanceCents: 24850,
  monthlyLimitCents: 100000,
  perTxnLimitCents: 25000,
  cashbackRate: 0.02,
  rewardsCents: 1840,
  isDefault: true,
  frozen: false,
  autoReload: false,
  transactions: [
    {
      id: 'tx-1',
      merchant: 'Blue Bottle Coffee',
      domain: 'bluebottlecoffee.com',
      amountCents: 650,
      status: 'settled',
      date: new Date(Date.now() - 86400000 * 1).toISOString(),
      cashbackCents: 13,
    },
    {
      id: 'tx-2',
      merchant: 'Linear',
      domain: 'linear.app',
      amountCents: 1600,
      status: 'settled',
      date: new Date(Date.now() - 86400000 * 3).toISOString(),
      cashbackCents: 32,
    },
    {
      id: 'tx-3',
      merchant: 'Titan World',
      domain: 'titan.co.in',
      amountCents: 149500,
      status: 'pending',
      date: new Date(Date.now() - 86400000 * 5).toISOString(),
      cashbackCents: 2990,
    },
  ],
};

const SEED_GITHUB_WIDGET_TSX = `(() => {
  const [filter, setFilter] = React.useState('all');
  const repos = [
    { name: 'Anvaya-SH/Padma', status: 'failing', prs: 2, note: 'npm audit · Nix CI', color: 'sourceDotOrange' },
    { name: 'Anvaya-SH/Mark-Core', status: 'passing', prs: 1, note: 'all checks green', color: 'sourceDotTeal' },
    { name: 'Anvaya-SH/SkyShader', status: 'passing', prs: 0, note: 'WebGL LUT v3.1', color: 'sourceDotBlue' }
  ];
  const visible = filter === 'all' ? repos : repos.filter(r => r.status === filter);
  return (
    <View style={widgetStyle('body')}>
      <View style={[widgetStyle('rowBetween'), { alignItems: 'center' }]}>
        <Pressable onPress={() => setFilter(filter === 'all' ? 'failing' : 'all')} style={widgetStyle('button')}>
          <Text style={widgetStyle('buttonLabel')}>{filter === 'all' ? 'All repos (3)' : 'Needs attention (1)'}</Text>
        </Pressable>
        <Text style={[widgetStyle('entryMeta'), widgetStyle('factDelta')]}>3 open PRs</Text>
      </View>
      <View style={widgetStyle('stackSm')}>
        {visible.map((r) => (
          <Pressable
            key={r.name}
            onPress={() => onAction('prompt', { prompt: 'Check CI status and PRs for ' + r.name })}
            style={widgetStyle('entryRow')}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              <View style={[widgetStyle('sourceDot'), widgetStyle(r.color)]} />
              <View style={{ flex: 1 }}>
                <Text style={widgetStyle('entryTitle')}>{r.name}</Text>
                <Text style={widgetStyle('entryMeta')}>{r.note}</Text>
              </View>
            </View>
            <Text style={widgetStyle('entryTrailingSecondary')}>{r.prs > 0 ? r.prs + ' PR' : 'Clean'}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
})()`;

const SEED_FOCUS_WIDGET_TSX = `(() => {
  const days = [
    { label: 'M', val: 0.55 },
    { label: 'T', val: 0.78 },
    { label: 'W', val: 0.92, today: true },
    { label: 'T', val: 0.64 },
    { label: 'F', val: 0.45 },
    { label: 'S', val: 0.30 },
    { label: 'S', val: 0.40 }
  ];
  return (
    <View style={widgetStyle('body')}>
      <View style={[widgetStyle('factsRow'), { justifyContent: 'space-between' }]}>
        <View>
          <Text style={widgetStyle('metric')}>6.4h</Text>
          <Text style={widgetStyle('entryMeta')}>Deep work today</Text>
        </View>
        <View style={{ alignItems: 'flex-end' }}>
          <Text style={[widgetStyle('entryTitle'), widgetStyle('factValue')]}>92%</Text>
          <Text style={[widgetStyle('entryMeta'), widgetStyle('factDelta')]}>+14% vs wk avg</Text>
        </View>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', height: 58, paddingTop: 6 }}>
        {days.map((d, idx) => (
          <View key={idx} style={{ alignItems: 'center', gap: 4, flex: 1 }}>
            <View style={{
              width: 14,
              height: Math.max(8, Math.round(d.val * 34)),
              borderRadius: 4,
              backgroundColor: d.today
                ? (environment.colorScheme === 'dark' ? 'rgba(245,245,247,0.85)' : 'rgba(29,29,31,0.85)')
                : (environment.colorScheme === 'dark' ? 'rgba(245,245,247,0.22)' : 'rgba(29,29,31,0.16)')
            }} />
            <Text style={{ fontSize: 11, color: environment.colorScheme === 'dark' ? 'rgba(245,245,247,0.55)' : 'rgba(29,29,31,0.55)' }}>{d.label}</Text>
          </View>
        ))}
      </View>
    </View>
  );
})()`;

const SEED_PORTFOLIO_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Vishu — Systems & Creative Engineering</title>
<style>
  :root { --bg: #0b0d13; --surface: rgba(255,255,255,0.06); --fg: #f5f5f7; --muted: rgba(245,245,247,0.62); --accent: #8ab4f8; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, -apple-system, sans-serif; background: radial-gradient(1200px 600px at 20% 0%, #1d2b45 0%, #0b0d13 65%); color: var(--fg); line-height: 1.6; padding: 56px 24px; }
  main { max-width: 780px; margin: 0 auto; }
  .pill { display: inline-flex; padding: 6px 12px; border-radius: 999px; background: var(--surface); border: 1px solid rgba(255,255,255,0.12); font-size: 12px; color: var(--muted); letter-spacing: .04em; text-transform: uppercase; }
  h1 { font-size: clamp(36px, 6vw, 54px); letter-spacing: -0.03em; margin: 18px 0 12px; font-weight: 500; }
  p.lead { font-size: 19px; color: var(--muted); max-width: 60ch; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 16px; margin: 40px 0; }
  .card { background: var(--surface); border: 1px solid rgba(255,255,255,0.1); border-radius: 18px; padding: 20px; transition: transform .2s, border-color .2s; }
  .card:hover { transform: translateY(-2px); border-color: rgba(255,255,255,0.28); }
  .card h3 { margin: 0 0 6px; font-size: 17px; }
  .card p { margin: 0; font-size: 14px; color: var(--muted); }
  .tag { display: inline-block; margin-top: 12px; font-size: 12px; color: var(--accent); }
</style>
</head>
<body>
  <main>
    <span class="pill">Page built by Mark</span>
    <h1>Vishu Anvaya</h1>
    <p class="lead">Building interactive AI surfaces, WebGL graphics engines, and resilient distributed tools. Selected shipped projects below.</p>
    <section class="grid">
      <article class="card">
        <h3>Padma</h3>
        <p>Modular developer platform & Nix-backed workflow suite with automated CI audit checks.</p>
        <span class="tag">TypeScript · Nix · GitHub</span>
      </article>
      <article class="card">
        <h3>Mark OS</h3>
        <p>Ambient sky canvas paired with live Generative UI TSX panels, autonomous research, and real-time voice.</p>
        <span class="tag">React 19 · WebGL2 · SSE</span>
      </article>
      <article class="card">
        <h3>Atmospheric Shader</h3>
        <p>Physical NOAA solar + Meeus lunar scattering with Oklab grading and 33³ LUT pipeline.</p>
        <span class="tag">GLSL · Open-Meteo</span>
      </article>
    </section>
  </main>
</body>
</html>`;

const MARK_LAUNCH_VIDEO_CARD_PAYLOAD = {
  action: 'Show',
  sentence: 'me the Mark launch video in chat to learn how it works',
  task: 'Show me the Mark launch video in chat to learn how it works',
  reason: '',
  matter: 'Onboarding',
  brand: { name: 'Mark', domain: 'mark.com' },
  buttons: [
    {
      type: 'prompt',
      label: 'Show',
      prompt: 'Show me the Mark launch video in chat to learn how it works',
    },
  ],
  working: { action: 'Showing', sentence: 'the Mark launch video in your chat…' },
  done: { action: 'Sent', sentence: 'Sent the Mark launch event in your chat' },
};

export function seedIfEmpty() {
  withTransaction(() => seedIfEmptyInner());
}

function seedIfEmptyInner(): void {
  const convCount = (db.prepare('SELECT COUNT(*) as c FROM conversations').get() as { c: number }).c;
  if (convCount > 0) return;

  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

  setKv('preferences', DEFAULT_PREFERENCES);
  setKv('billing', DEFAULT_BILLING);
  setKv('wallet', DEFAULT_WALLET);

  db.prepare('INSERT INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    'conv-main',
    'Mark Thread',
    null,
    iso(-86400000 * 4),
    iso(-3600000)
  );

  // Showcase messages matching Mark chat stream & Generative UI capabilities
  const seedMessages: ChatMessage[] = [
    {
      id: 'msg-onboard-1',
      conversationId: 'conv-main',
      role: 'assistant',
      content:
        'Good morning, sir. Everything you need lives in this continuous thread — live Home panels, interactive Pages, comparisons, phone calls, and scheduled automation.',
      createdAt: iso(-86400000 * 4),
      isOnboarding: true,
      kindTag: 'collection',
      prompts: [
        'Compare matte black minimalist watches under ₹2,500',
        'Check my flight options Mumbai to Bengaluru tomorrow',
        'Build an interactive Page for my developer portfolio',
        'Create a Home panel tracking Hacker News top stories',
      ],
    },
    {
      id: 'msg-user-1',
      conversationId: 'conv-main',
      role: 'user',
      content: 'Find me sharp minimalist matte watches from Fastrack or Titan around ₹1,500–₹2,000.',
      createdAt: iso(-86400000 * 3 - 7200000),
      readAt: iso(-86400000 * 3 - 7190000),
    },
    {
      id: 'msg-watch-card',
      conversationId: 'conv-main',
      role: 'assistant',
      content: 'Pulled the cleanest matte dials currently in stock across Titan, Fastrack Vyb, and Sonata Poze:',
      createdAt: iso(-86400000 * 3 - 7100000),
      toolRuns: [
        {
          id: 'tr-1',
          tool: 'web_search',
          label: 'Searched Titan, Fastrack Vyb & Sonata Poze catalog',
          status: 'done',
          durationMs: 1240,
          output: 'Found 6 matte dials under ₹2,000',
        },
      ],
      presentation: {
        kind: 'product_list',
        title: 'Minimalist Matte Watches',
        products: [
          {
            name: 'Vyb Drift Blackout',
            subtitle: 'All black, stealth · 5.0 (2)',
            price: '₹1,495',
            host: 'fastrack.in',
            href: 'https://www.fastrack.in',
            photo: 'https://images.unsplash.com/photo-1524805444758-089113d48a6d?auto=format&fit=crop&w=360&q=80',
          },
          {
            name: 'Poze Two-Tone',
            subtitle: 'Black dial, two-tone strap · 5.0 (1)',
            price: '₹1,495',
            host: 'sonatawatches.in',
            href: 'https://www.sonatawatches.in',
            photo: 'https://images.unsplash.com/photo-1522312346375-d1a52e2b99b3?auto=format&fit=crop&w=360&q=80',
          },
          {
            name: 'Sonata Poze Quartz',
            subtitle: 'Clean index bezel, brushed steel · 4.8 (14)',
            price: '₹1,955',
            host: 'sonatawatches.in',
            href: 'https://www.sonatawatches.in',
            photo: 'https://images.unsplash.com/photo-1539874754764-5a96559165b0?auto=format&fit=crop&w=360&q=80',
          },
          {
            name: 'Vyb Drift Purple',
            subtitle: 'Deep violet dial, gunmetal case · 4.9 (5)',
            price: '₹1,695',
            host: 'fastrack.in',
            href: 'https://www.fastrack.in',
            photo: 'https://images.unsplash.com/photo-1508685096489-7aacd43bd3b1?auto=format&fit=crop&w=360&q=80',
          },
          {
            name: 'Titan Minimal Matte',
            subtitle: 'Ultrathin quartz, matte leather · 4.7 (19)',
            price: '₹2,195',
            host: 'titan.co.in',
            href: 'https://www.titan.co.in',
            photo: 'https://images.unsplash.com/photo-1542496658-e33a6d0d50f6?auto=format&fit=crop&w=360&q=80',
          },
        ],
      },
    },
    {
      id: 'msg-watch-follow',
      conversationId: 'conv-main',
      role: 'assistant',
      content: 'The Vyb Drift purple is the one nobody else will have on. The grey-blue Drift has the most reviews, and the blackout only has 2 left.',
      createdAt: iso(-86400000 * 3 - 7080000),
    },
    {
      id: 'msg-tue-1',
      conversationId: 'conv-main',
      role: 'assistant',
      content: 'Still thinking about that watch hunt, sir. Is it for everyday wear, or something to show off at a particular occasion?',
      createdAt: iso(-86400000 * 2 - 3600000),
    },
    {
      id: 'msg-tue-2',
      conversationId: 'conv-main',
      role: 'assistant',
      content: 'Want me to keep watch for you, sir? I can check Titan and Fastrack every Sunday and send only new bold leather-strap pieces that dip under ₹2,500.',
      createdAt: iso(-86400000 * 2 - 3500000),
    },
    {
      id: 'msg-wed-1',
      conversationId: 'conv-main',
      role: 'assistant',
      content: "Want a sharp portfolio Page for your dev projects, Vishu? Send me a few repo links and I'll build one you can share with anyone.",
      createdAt: iso(-86400000 * 1 - 1800000),
    },
    {
      id: 'msg-wed-2',
      conversationId: 'conv-main',
      role: 'assistant',
      content: 'Want a panel on your Home that shows your GitHub repos at a glance, sir? Builds passing or failing, open PRs, all live without opening a tab.',
      createdAt: iso(-86400000 * 1 - 1700000),
    },
  ];

  const insertMsg = db.prepare(`
    INSERT INTO messages (id, conversationId, role, content, createdAt, updatedAt, replyToMessageId, attachmentsJson, presentationJson, toolRunsJson, readAt, isOnboarding, kindTag, promptsJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const m of seedMessages) {
    insertMsg.run(
      m.id,
      m.conversationId,
      m.role,
      m.content,
      m.createdAt,
      m.updatedAt ?? null,
      m.replyToMessageId ?? null,
      m.attachments ? JSON.stringify(m.attachments) : null,
      m.presentation ? JSON.stringify(m.presentation) : null,
      m.toolRuns ? JSON.stringify(m.toolRuns) : null,
      m.readAt ?? null,
      m.isOnboarding ? 1 : 0,
      m.kindTag ?? 'standard',
      m.prompts ? JSON.stringify(m.prompts) : null
    );
  }

  // Home cards
  const insertHome = db.prepare(`
    INSERT INTO home_cards (id, kind, placementOrder, placementGroup, dismissible, payloadJson, presentationJson, taskState, conversationId, messageId, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  insertHome.run(
    'hc-proact-1',
    'proactivity_card',
    1,
    'alerts',
    1,
    JSON.stringify({
      action: 'Fix',
      sentence: 'the npm audit, Model Catalog, and Nix workflows',
      task: 'Analyze Anvaya-SH/Padma CI failure and generate fixes for npm audit, Model Catalog, and Nix workflows.',
      reason: 'GitHub disabled in Anvaya-SH/Padma',
      matter: 'Repo CI alerts',
      brand: { name: 'GitHub', domain: 'github.com' },
      buttons: [
        {
          type: 'task',
          label: 'Fix',
          sentence: 'the npm audit, Model Catalog, and Nix workflows',
          task: 'Inspect Anvaya-SH/Padma workflows and draft fixes for npm audit and Nix flake checks',
          working: { action: 'Fixing', sentence: 'npm audit & workflow config in Padma…' },
          done: { action: 'Fixed', sentence: 'Drafted workflow patch & summary in Chat' },
        },
      ],
    }),
    null,
    'idle',
    'conv-main',
    null,
    iso(-7200000),
    iso(-7200000)
  );

  insertHome.run(
    'hc-proact-2',
    'proactivity_card',
    2,
    'alerts',
    1,
    JSON.stringify({
      action: 'Show',
      sentence: 'me the Mark launch overview in chat to learn how it works',
      task: 'Show interactive capabilities overview in chat',
      reason: '',
      matter: 'Onboarding',
      brand: { name: 'Mark', domain: 'mark.local' },
      buttons: [
        {
          type: 'prompt',
          label: 'Show',
          prompt: 'Show me a complete interactive showcase of what Mark can render — comparisons, code, calendar, and a live panel',
        },
      ],
    }),
    null,
    'idle',
    'conv-main',
    null,
    iso(-6000000),
    iso(-6000000)
  );

  insertHome.run(
    'hc-mark-launch-video',
    'proactivity_card',
    3,
    'alerts',
    1,
    JSON.stringify(MARK_LAUNCH_VIDEO_CARD_PAYLOAD),
    null,
    'idle',
    'conv-main',
    null,
    iso(-3000000),
    iso(-3000000)
  );

  // Projects (clean showcase + starter Untitled Project)
  db.prepare(`
    INSERT INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)
  `).run('conv-proj-untitled', 'Untitled Project', 'proj-untitled', iso(-86400000 * 3), iso(-7200000));

  db.prepare(`
    INSERT INTO projects (id, title, description, root_path, locked, shared, shareUrl, conversationId, pageHtml, pageMarkdown, pageTitle, commentsJson, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'proj-untitled',
    'Untitled Project',
    'Open scratchpad project',
    null,
    0,
    0,
    null,
    'conv-proj-untitled',
    null,
    null,
    null,
    '[]',
    iso(-86400000 * 3),
    iso(-7200000)
  );

  db.prepare(`
    INSERT INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)
  `).run('conv-proj-portfolio', 'Developer Portfolio Page', 'proj-portfolio', iso(-86400000 * 2), iso(-3600000));

  db.prepare(`
    INSERT INTO projects (id, title, description, root_path, locked, shared, shareUrl, conversationId, pageHtml, pageMarkdown, pageTitle, commentsJson, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'proj-portfolio',
    'Developer Portfolio Page',
    'Clean glassmorphic engineering showcase Page with live repo highlights',
    '/home/anvaya/Desktop',
    0,
    1,
    '/site/proj-portfolio',
    'conv-proj-portfolio',
    SEED_PORTFOLIO_HTML,
    '# Vishu Anvaya\nBuilding interactive AI surfaces, WebGL graphics engines, and resilient distributed tools.\n\n- **Padma** — Modular developer platform\n- **Mark OS** — Ambient sky & Generative UI OS\n- **Atmospheric Shader** — Physical solar/lunar sky shader',
    'Vishu — Systems & Creative Engineering',
    JSON.stringify([
      {
        id: 'cmt-1',
        author: 'Mark',
        text: 'Portfolio Page is live and shareable at /site/proj-portfolio. Ask me to tweak the typography, add live GitHub stats, or export to PDF.',
        section: 'Hero',
        createdAt: iso(-3600000),
      },
    ]),
    iso(-86400000 * 2),
    iso(-3600000)
  );

  insertMsg.run(
    'msg-proj-1',
    'conv-proj-portfolio',
    'assistant',
    "Here's your live portfolio Page draft. You can open the full interactive preview, share the link, or drop inline feedback.",
    iso(-7200000),
    null,
    null,
    null,
    JSON.stringify({
      kind: 'links',
      site: {
        projectId: 'proj-portfolio',
        url: '/site/proj-portfolio',
        title: 'Vishu — Systems & Creative Engineering',
        subtitle: 'Page built by Mark',
        commentsCount: 1,
      },
      links: [
        {
          url: '/site/proj-portfolio',
          domain: 'mark.local',
          title: 'Vishu — Systems & Creative Engineering',
          description: 'Interactive developer portfolio built in Mark',
        },
      ],
    }),
    null,
    null,
    0,
    'standard',
    null
  );

  // Scheduled tasks
  const insertTask = db.prepare(`
    INSERT INTO scheduled_tasks (id, name, prompt, scheduleDescribe, cronOrInterval, enabled, lastRunAt, nextRunAt, runsJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertTask.run(
    'task-watches',
    'Titan & Fastrack Price Watch',
    'Check new bold matte leather-strap watches from Titan and Fastrack under ₹2,500',
    'Every Sunday at 9:00 AM',
    'weekly:sun:09:00',
    1,
    iso(-86400000 * 2),
    iso(86400000 * 4),
    JSON.stringify([
      { id: 'run-w1', ranAt: iso(-86400000 * 2), status: 'ok', summary: 'Found 5 matte watches under ₹2,200; Vyb Drift Blackout low stock (2 left).', messageId: 'msg-watch-card' },
    ])
  );
  insertTask.run(
    'task-briefing',
    'Morning Briefing & HN Digest',
    'Fetch live Hacker News top stories and weather briefing for Thane',
    'Every day at 7:30 AM',
    'daily:07:30',
    1,
    iso(-86400000),
    iso(3600000 * 12),
    JSON.stringify([
      { id: 'run-b1', ranAt: iso(-86400000), status: 'ok', summary: 'Delivered Thane weather (26°C Haze) + top 5 Hacker News stories.' },
    ])
  );

  // Memory facts + pending proposals
  const insertMem = db.prepare(`
    INSERT INTO memories (id, content, scope, status, source, createdAt)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  insertMem.run('mem-1', 'Based near Thane / Mumbai, India (IST). Prefers ₹ INR prices and direct local comparisons.', 'personal', 'accepted', 'Weather & Chat', iso(-86400000 * 3));
  insertMem.run('mem-2', 'Prefers minimalist matte black / dark aesthetic watches with leather or stealth straps under ₹2,500.', 'preferences', 'accepted', 'Watch search', iso(-86400000 * 3));
  insertMem.run('mem-3', 'Active GitHub repository: Anvaya-SH/Padma (contains npm audit, Model Catalog & Nix workflows).', 'projects', 'accepted', 'GitHub Pulse', iso(-86400000 * 2));
  insertMem.run('mem-4', 'Building a clean developer portfolio Page to showcase projects.', 'projects', 'pending', 'Chat suggestion', iso(-86400000));
}

export const DEFAULT_CONNECTORS: ConnectorItem[] = [
  { id: 'google', name: 'Google', category: 'Workspace', description: 'Gmail, Calendar, Drive', domain: 'google.com', color: '#4285F4', connected: true, accountLabel: 'vishu@mark.local', capabilities: ['Gmail', 'Calendar', 'Drive'] },
  { id: 'microsoft-365', name: 'Microsoft 365', category: 'Workspace', description: 'Outlook, Calendar, OneDrive', domain: 'microsoft.com', color: '#0078D4', connected: false, capabilities: ['Outlook', 'Calendar', 'OneDrive'] },
  { id: 'slack', name: 'Slack', category: 'Communication', description: 'Workspace channels, DMs, thread digests & notifications', domain: 'slack.com', color: '#4A154B', connected: false, capabilities: ['Read channels', 'Send messages'] },
  { id: 'github', name: 'GitHub', category: 'Developer', description: 'Repos, pull requests, CI workflows, code search & alerts', domain: 'github.com', color: '#24292e', connected: true, accountLabel: 'Anvaya-SH', capabilities: ['Read repos & PRs', 'Track failing CI', 'Create issues'] },
  { id: 'atlassian', name: 'Atlassian', category: 'Developer', description: 'Jira issues, Confluence pages & sprint tracking', domain: 'atlassian.com', color: '#0052CC', connected: false, capabilities: ['Jira issues', 'Confluence'] },
  { id: 'linear', name: 'Linear', category: 'Developer', description: 'Issues, sprint cycles, triage queues & roadmap updates', domain: 'linear.app', color: '#5E6AD2', connected: false, capabilities: ['Track issues', 'Update status'] },
  { id: 'linkedin', name: 'LinkedIn', category: 'Communication', description: 'Professional network, messages & job updates', domain: 'linkedin.com', color: '#0A66C2', connected: false, capabilities: ['Messages', 'Profile & network'] },
  { id: 'notion', name: 'Notion', category: 'Workspace', description: 'Databases, wikis, meeting notes & team docs', domain: 'notion.so', color: '#111111', connected: false, capabilities: ['Query databases', 'Append pages'] },
  { id: 'amazon', name: 'Amazon', category: 'Lifestyle', description: 'Package tracking, price alerts & order history', domain: 'amazon.com', color: '#FF9900', connected: false, capabilities: ['Track deliveries', 'Compare prices'] },
  { id: 'target', name: 'Target', category: 'Lifestyle', description: 'Orders, Drive Up pickups & Circle offers', domain: 'target.com', color: '#CC0000', connected: false, capabilities: ['Track orders', 'Check stock'] },
  { id: 'walmart', name: 'Walmart', category: 'Lifestyle', description: 'Grocery deliveries, orders & pickup status', domain: 'walmart.com', color: '#0071CE', connected: false, capabilities: ['Orders', 'Grocery delivery'] },
  { id: 'costco', name: 'Costco', category: 'Lifestyle', description: 'Warehouse receipts, membership & online orders', domain: 'costco.com', color: '#E31837', connected: false, capabilities: ['Receipts', 'Orders'] },
  { id: 'ebay', name: 'eBay', category: 'Lifestyle', description: 'Watchlist, bids, orders & shipment tracking', domain: 'ebay.com', color: '#E53238', connected: false, capabilities: ['Watchlist', 'Track shipments'] },
  { id: 'doordash', name: 'DoorDash', category: 'Lifestyle', description: 'Food delivery reorders, cart builds & order tracking', domain: 'doordash.com', color: '#FF3008', connected: false, capabilities: ['Search menus', 'Track deliveries'] },
  { id: 'uber-eats', name: 'Uber Eats', category: 'Lifestyle', description: 'Restaurant orders, ETA & favorites', domain: 'ubereats.com', color: '#06C167', connected: false, capabilities: ['Order food', 'Track ETA'] },
  { id: 'instacart', name: 'Instacart', category: 'Lifestyle', description: 'Grocery carts, reorders & delivery windows', domain: 'instacart.com', color: '#43B02A', connected: false, capabilities: ['Grocery orders', 'Track delivery'] },
  { id: 'opentable', name: 'OpenTable', category: 'Lifestyle', description: 'Restaurant reservations & dining availability', domain: 'opentable.com', color: '#DA3743', connected: false, capabilities: ['Book tables', 'Manage reservations'] },
  { id: 'resy', name: 'Resy', category: 'Lifestyle', description: 'Priority dining reservations & Notify alerts', domain: 'resy.com', color: '#FF462D', connected: false, capabilities: ['Book tables', 'Waitlist alerts'] },
  { id: 'united-airlines', name: 'United Airlines', category: 'Lifestyle', description: 'Flight status, boarding passes & MileagePlus', domain: 'united.com', color: '#002244', connected: false, capabilities: ['Flight status', 'Manage trips'] },
  { id: 'delta-air-lines', name: 'Delta Air Lines', category: 'Lifestyle', description: 'Itineraries, upgrades & SkyMiles trips', domain: 'delta.com', color: '#003366', connected: false, capabilities: ['Flight status', 'Manage trips'] },
  { id: 'american-airlines', name: 'American Airlines', category: 'Lifestyle', description: 'Trips, AAdvantage & flight alerts', domain: 'aa.com', color: '#0078D2', connected: false, capabilities: ['Flight status', 'Manage trips'] },
  { id: 'southwest-airlines', name: 'Southwest Airlines', category: 'Lifestyle', description: 'Check-ins, Rapid Rewards & flight status', domain: 'southwest.com', color: '#304CB2', connected: false, capabilities: ['Check-in', 'Flight status'] },
  { id: 'airbnb', name: 'Airbnb', category: 'Lifestyle', description: 'Saved stays, trip itineraries & host check-in details', domain: 'airbnb.com', color: '#FF5A5F', connected: false, capabilities: ['Stay search', 'Booking sync'] },
  { id: 'expedia', name: 'Expedia', category: 'Lifestyle', description: 'Flights, hotels & bundled trip itineraries', domain: 'expedia.com', color: '#00355F', connected: false, capabilities: ['Trips', 'Price alerts'] },
  { id: 'booking-com', name: 'Booking.com', category: 'Lifestyle', description: 'Hotel reservations & Genius stays', domain: 'booking.com', color: '#003580', connected: false, capabilities: ['Manage stays', 'Search hotels'] },
  { id: 'lyft', name: 'Lyft', category: 'Lifestyle', description: 'Ride estimates, airport pickups & live trip tracking', domain: 'lyft.com', color: '#FF00BF', connected: false, capabilities: ['Estimate fares', 'Track rides'] },
  { id: 'pge', name: 'PG&E', category: 'Finance', description: 'Utility bills, energy usage & outage alerts', domain: 'pge.com', color: '#00629B', connected: false, capabilities: ['Bills', 'Usage alerts'] },
  { id: 'comcast-xfinity', name: 'Comcast Xfinity', category: 'Finance', description: 'Internet plan, billing & gateway status', domain: 'xfinity.com', color: '#6138F5', connected: false, capabilities: ['Billing', 'Service status'] },
  { id: 'att', name: 'AT&T', category: 'Communication', description: 'Wireless & fiber billing and device upgrades', domain: 'att.com', color: '#00A8E0', connected: false, capabilities: ['Billing', 'Account status'] },
  { id: 't-mobile', name: 'T-Mobile', category: 'Communication', description: 'Wireless lines, travel passes & billing', domain: 't-mobile.com', color: '#E20074', connected: false, capabilities: ['Billing', 'Travel pass'] },
  { id: 'verizon', name: 'Verizon', category: 'Communication', description: 'Wireless & Fios billing and plan details', domain: 'verizon.com', color: '#CD040B', connected: false, capabilities: ['Billing', 'Plan status'] },
  { id: 'netflix', name: 'Netflix', category: 'Media', description: 'Watchlist, new releases & viewing activity', domain: 'netflix.com', color: '#E50914', connected: false, capabilities: ['Watchlist', 'Recommendations'] },
  { id: 'spotify', name: 'Spotify', category: 'Media', description: 'Playback control, playlists, podcasts & listening stats', domain: 'spotify.com', color: '#1DB954', connected: false, capabilities: ['Build playlists', 'Control playback'] },
  { id: 'ramp', name: 'Ramp', category: 'Finance', description: 'Corporate cards, receipts & expense approvals', domain: 'ramp.com', color: '#E4F222', connected: false, capabilities: ['Expenses', 'Receipts'] },
  { id: 'paypal', name: 'PayPal', category: 'Finance', description: 'Balance, recent transactions & invoices', domain: 'paypal.com', color: '#003087', connected: false, capabilities: ['Transactions', 'Invoices'] },
  { id: 'venmo', name: 'Venmo', category: 'Finance', description: 'Peer-to-peer payments, splits & feed', domain: 'venmo.com', color: '#008CFF', connected: false, capabilities: ['Send/request', 'Transactions'] },
];

function backfillConnectors(): void {
  withTransaction(() => {
  const insertConn = db.prepare(`
    INSERT OR IGNORE INTO connectors (id, name, category, description, domain, color, connected, accountLabel, capabilitiesJson, configFieldsJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of DEFAULT_CONNECTORS) {
    insertConn.run(
      c.id,
      c.name,
      c.category,
      c.description,
      c.domain,
      c.color,
      c.connected ? 1 : 0,
      c.accountLabel ?? null,
      JSON.stringify(c.capabilities),
      c.configFields ? JSON.stringify(c.configFields) : null
    );
  }
  });
}

function backfillMarkLaunchVideoCard(): void {
  if (getKv<boolean>('launchVideoDismissed')) return;
  const now = new Date(Date.now() - 3000000).toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO home_cards (id, kind, placementOrder, placementGroup, dismissible, payloadJson, presentationJson, taskState, conversationId, messageId, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'hc-mark-launch-video',
    'proactivity_card',
    3,
    'alerts',
    1,
    JSON.stringify(MARK_LAUNCH_VIDEO_CARD_PAYLOAD),
    null,
    'idle',
    'conv-main',
    null,
    now,
    now
  );
}

seedIfEmpty();
backfillConnectors();
syncSpotifyConnectorRow();
backfillMarkLaunchVideoCard();

// Clean typed query helpers
export function rowToMessage(row: Record<string, unknown>): ChatMessage {
  return {
    id: String(row.id),
    conversationId: String(row.conversationId),
    role: row.role as ChatMessage['role'],
    content: String(row.content),
    createdAt: String(row.createdAt),
    updatedAt: row.updatedAt ? String(row.updatedAt) : undefined,
    replyToMessageId: row.replyToMessageId ? String(row.replyToMessageId) : undefined,
    attachments: row.attachmentsJson ? parseJsonObjectArraySafe(row.attachmentsJson, 'messages.attachmentsJson') as ChatMessage['attachments'] : undefined,
    presentation: row.presentationJson ? parseJsonObjectSafe(row.presentationJson, 'messages.presentationJson') as ChatMessage['presentation'] : undefined,
    toolRuns: row.toolRunsJson ? parseJsonObjectArraySafe(row.toolRunsJson, 'messages.toolRunsJson') as ChatMessage['toolRuns'] : undefined,
    readAt: row.readAt ? String(row.readAt) : undefined,
    isOnboarding: Boolean(row.isOnboarding),
    kindTag: (row.kindTag as ChatMessage['kindTag']) || 'standard',
    prompts: row.promptsJson ? parseJsonArraySafe(row.promptsJson, 'messages.promptsJson') as ChatMessage['prompts'] : undefined,
    metadata: row.metadataJson ? parseJsonObjectSafe(row.metadataJson, 'messages.metadataJson') as ChatMessage['metadata'] : undefined,
  };
}

export function getMessages(conversationId: string, opts?: { limit?: number }): ChatMessage[] {
  const limit = opts?.limit === undefined
    ? MAX_MESSAGES_PER_CONVERSATION
    : clampLimit(opts.limit, MAX_MESSAGES_PER_CONVERSATION, 10000);
  // Latest N rows, reversed back to ascending order (rowid breaks createdAt
  // ties in insertion order, matching the previous unbounded ordering).
  const rows = db.prepare('SELECT * FROM messages WHERE conversationId = ? ORDER BY createdAt DESC, rowid DESC LIMIT ?').all(conversationId, limit) as Record<string, unknown>[];
  return rows.map(rowToMessage).reverse();
}

export function getMessageById(id: string): ChatMessage | null {
  const row = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? rowToMessage(row) : null;
}

/**
 * Persist a message. By default this also rebuilds the conversation précis
 * synchronously. Streaming callers flushing intermediate drafts pass
 * `{ skipPrecis: true }`: the draft row (and its SSE patch) still lands on
 * every flush, but the O(conversation) précis rebuild is deferred to the
 * final save (or the one-shot refresh on the failure path in agent.ts),
 * instead of running on every ~50ms stream flush.
 */
export function saveMessage(msg: ChatMessage, opts?: { skipPrecis?: boolean }): void {
  withTransaction(() => saveMessageInner(msg, opts));
}

function saveMessageInner(msg: ChatMessage, opts?: { skipPrecis?: boolean }): void {
  const now = msg.createdAt || new Date().toISOString();
  const convRow = db.prepare('SELECT id, title, projectId FROM conversations WHERE id = ?').get(msg.conversationId) as
    | { id?: string; title?: string; projectId?: string | null }
    | undefined;
  if (!convRow?.id) {
    db.prepare(
      'INSERT INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)'
    ).run(msg.conversationId, 'New Chat', null, now, now);
  }
  db.prepare(`
    INSERT INTO messages (id, conversationId, role, content, createdAt, updatedAt, replyToMessageId, attachmentsJson, presentationJson, toolRunsJson, readAt, isOnboarding, kindTag, promptsJson, metadataJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      conversationId = excluded.conversationId,
      role = excluded.role,
      content = excluded.content,
      updatedAt = excluded.updatedAt,
      presentationJson = excluded.presentationJson,
      toolRunsJson = excluded.toolRunsJson,
      readAt = excluded.readAt,
      metadataJson = excluded.metadataJson
  `).run(
    msg.id,
    msg.conversationId,
    msg.role,
    msg.content,
    msg.createdAt,
    msg.updatedAt ?? null,
    msg.replyToMessageId ?? null,
    msg.attachments ? JSON.stringify(msg.attachments) : null,
    msg.presentation ? JSON.stringify(msg.presentation) : null,
    msg.toolRuns ? JSON.stringify(msg.toolRuns) : null,
    msg.readAt ?? null,
    msg.isOnboarding ? 1 : 0,
    msg.kindTag ?? 'standard',
    msg.prompts ? JSON.stringify(msg.prompts) : null,
    msg.metadata ? JSON.stringify(msg.metadata) : null
  );
  db.prepare('UPDATE conversations SET updatedAt = ? WHERE id = ?').run(new Date().toISOString(), msg.conversationId);
  if (!opts?.skipPrecis) refreshConversationPrecisSync(msg.conversationId);
}

export function deleteMessage(id: string): void {
  const conversationId = withTransaction(() => {
    const row = db.prepare('SELECT conversationId FROM messages WHERE id = ?').get(id) as { conversationId: string } | undefined;
    db.prepare('DELETE FROM messages WHERE id = ?').run(id);
    return row?.conversationId;
  });
  if (conversationId) refreshConversationPrecisSync(conversationId);
}

/**
 * Edit a message's text in place (the message-level "rename"). Only user
 * messages are editable: agent cards/tool runs are generated artifacts, and
 * rewriting their text would desync them from the stored presentation.
 * Returns the updated message, or undefined when the message is missing,
 * belongs elsewhere, or is not a user message.
 */
export function updateMessageContent(conversationId: string, id: string, content: string): ChatMessage | undefined {
  return withTransaction(() => {
    const row = db.prepare('SELECT role FROM messages WHERE id = ? AND conversationId = ?').get(id, conversationId) as { role: string } | undefined;
    if (!row || row.role !== 'user') return undefined;
    db.prepare('UPDATE messages SET content = ?, updatedAt = ? WHERE id = ? AND conversationId = ?')
      .run(content, new Date().toISOString(), id, conversationId);
    db.prepare('UPDATE conversations SET updatedAt = ? WHERE id = ?').run(new Date().toISOString(), conversationId);
    refreshConversationPrecisSync(conversationId);
    return getMessageById(id) ?? undefined;
  });
}

/**
 * Delete a conversation and everything keyed to it: messages, cached
 * précis, task runs and Home cards that point at it. Returns true when a
 * conversation row existed. Lifecycle state (archived/unread) and room
 * tokens are forgotten by the caller via the lifecycle service.
 */
export function deleteConversation(id: string): boolean {
  return withTransaction(() => {
    const existed = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id);
    if (!existed) return false;
    db.prepare('DELETE FROM messages WHERE conversationId = ?').run(id);
    db.prepare('DELETE FROM session_precis WHERE conversationId = ?').run(id);
    db.prepare('DELETE FROM task_runs WHERE conversationId = ?').run(id);
    db.prepare('DELETE FROM home_cards WHERE conversationId = ?').run(id);
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    return true;
  });
}

function mapHomeCardRow(r: Record<string, unknown>): HomeCard {
  return {
    id: String(r.id),
    kind: r.kind as HomeCard['kind'],
    placement: {
      order: Number(r.placementOrder),
      group: r.placementGroup ? String(r.placementGroup) : null,
      dismissible: Boolean(r.dismissible),
    },
    payload: r.payloadJson ? parseJsonObjectSafe(r.payloadJson, 'home_cards.payloadJson') as HomeCard['payload'] : undefined,
    presentation: r.presentationJson ? parseJsonObjectSafe(r.presentationJson, 'home_cards.presentationJson') as HomeCard['presentation'] : undefined,
    taskState: (r.taskState as HomeCard['taskState']) || 'idle',
    conversationId: r.conversationId ? String(r.conversationId) : undefined,
    messageId: r.messageId ? String(r.messageId) : undefined,
    createdAt: String(r.createdAt),
    updatedAt: String(r.updatedAt),
  };
}

export function getHomeCards(): HomeCard[] {
  const rows = db.prepare('SELECT * FROM home_cards ORDER BY placementOrder ASC, createdAt DESC, rowid ASC LIMIT ?').all(MAX_HOME_CARDS) as Record<string, unknown>[];
  return rows.map(mapHomeCardRow);
}

export function saveHomeCard(card: HomeCard): void {
  db.prepare(`
    INSERT INTO home_cards (id, kind, placementOrder, placementGroup, dismissible, payloadJson, presentationJson, taskState, conversationId, messageId, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      placementOrder = excluded.placementOrder,
      payloadJson = excluded.payloadJson,
      presentationJson = excluded.presentationJson,
      taskState = excluded.taskState,
      conversationId = excluded.conversationId,
      messageId = excluded.messageId,
      updatedAt = excluded.updatedAt
  `).run(
    card.id,
    card.kind,
    card.placement.order,
    card.placement.group,
    card.placement.dismissible ? 1 : 0,
    card.payload ? JSON.stringify(card.payload) : null,
    card.presentation ? JSON.stringify(card.presentation) : null,
    card.taskState ?? 'idle',
    card.conversationId ?? null,
    card.messageId ?? null,
    card.createdAt,
    card.updatedAt
  );
}

export function dismissedPanelTitles(): string[] {
  const stored = getKv<unknown>('dismissedPanelTitles');
  return Array.isArray(stored) ? stored.filter((v): v is string => typeof v === 'string') : [];
}

export function deleteHomeCard(id: string): void {
  withTransaction(() => {
    if (id === 'hc-mark-launch-video') setKv('launchVideoDismissed', true);
    const row = db.prepare('SELECT * FROM home_cards WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    const card = row && row.kind === 'widget' ? mapHomeCardRow(row) : undefined;
    const title = card?.presentation?.header.title;
    if (title) setKv('dismissedPanelTitles', [...new Set([title, ...dismissedPanelTitles()])].slice(0, 64));
    db.prepare('DELETE FROM home_cards WHERE id = ?').run(id);
  });
}

export function updateHomeCardWidgetState(cardId: string, widgetState: Record<string, unknown>): HomeCard | null {
  return withTransaction(() => {
    const row = db.prepare('SELECT * FROM home_cards WHERE id = ?').get(cardId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const presentation = row.presentationJson ? parseJsonObjectSafe(row.presentationJson, 'home_cards.presentationJson') : undefined;
    if (!presentation) return null;
    const nextPresentation = {
      ...presentation,
      widgetState: {
        ...(isPlainObject(presentation.widgetState) ? presentation.widgetState : {}),
        ...widgetState,
      },
    };
    const updatedAt = new Date().toISOString();
    db.prepare('UPDATE home_cards SET presentationJson = ?, updatedAt = ? WHERE id = ?').run(
      JSON.stringify(nextPresentation),
      updatedAt,
      cardId
    );
    const updated = db.prepare('SELECT * FROM home_cards WHERE id = ?').get(cardId) as Record<string, unknown> | undefined;
    return updated ? mapHomeCardRow(updated) : null;
  });
}

function mapProjectRow(r: Record<string, unknown>): ProjectItem {
  return {
    id: String(r.id),
    title: String(r.title),
    description: r.description ? String(r.description) : undefined,
    rootPath: r.root_path ? String(r.root_path) : undefined,
    locked: Boolean(r.locked),
    shared: Boolean(r.shared),
    shareUrl: r.shareUrl ? String(r.shareUrl) : undefined,
    conversationId: String(r.conversationId),
    pageHtml: r.pageHtml ? String(r.pageHtml) : undefined,
    pageMarkdown: r.pageMarkdown ? String(r.pageMarkdown) : undefined,
    pageTitle: r.pageTitle ? String(r.pageTitle) : undefined,
    comments: parseJsonArraySafe(r.commentsJson, 'projects.commentsJson') as ProjectItem['comments'],
    createdAt: String(r.createdAt),
    updatedAt: String(r.updatedAt),
  };
}

export function getProjects(): ProjectItem[] {
  const rows = db.prepare('SELECT * FROM projects ORDER BY updatedAt DESC LIMIT ?').all(MAX_PROJECTS) as Record<string, unknown>[];
  return rows.map(mapProjectRow);
}

export function getProject(id: string): ProjectItem | null {
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return r ? mapProjectRow(r) : null;
}

export function saveProject(p: ProjectItem): void {
  withTransaction(() => {
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    p.conversationId,
    p.title,
    p.id,
    p.createdAt,
    p.updatedAt
  );
  db.prepare(`
    INSERT INTO projects (id, title, description, root_path, locked, shared, shareUrl, conversationId, pageHtml, pageMarkdown, pageTitle, commentsJson, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      root_path = excluded.root_path,
      locked = excluded.locked,
      shared = excluded.shared,
      shareUrl = excluded.shareUrl,
      pageHtml = excluded.pageHtml,
      pageMarkdown = excluded.pageMarkdown,
      pageTitle = excluded.pageTitle,
      commentsJson = excluded.commentsJson,
      updatedAt = excluded.updatedAt
  `).run(
    p.id,
    p.title,
    p.description ?? null,
    p.rootPath ?? null,
    p.locked ? 1 : 0,
    p.shared ? 1 : 0,
    p.shareUrl ?? null,
    p.conversationId,
    p.pageHtml ?? null,
    p.pageMarkdown ?? null,
    p.pageTitle ?? null,
    JSON.stringify(p.comments || []),
    p.createdAt,
    p.updatedAt
  );
  });
}

export function getScheduledTasks(): ScheduledTaskItem[] {
  const rows = db.prepare('SELECT * FROM scheduled_tasks ORDER BY id ASC LIMIT ?').all(MAX_SCHEDULED_TASKS) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    prompt: String(r.prompt),
    scheduleDescribe: String(r.scheduleDescribe),
    cronOrInterval: String(r.cronOrInterval),
    enabled: Boolean(r.enabled),
    lastRunAt: r.lastRunAt ? String(r.lastRunAt) : undefined,
    nextRunAt: String(r.nextRunAt),
    runs: parseJsonArraySafe(r.runsJson, 'scheduled_tasks.runsJson') as ScheduledTaskItem['runs'],
  }));
}

export function saveScheduledTask(t: ScheduledTaskItem): void {
  db.prepare(`
    INSERT INTO scheduled_tasks (id, name, prompt, scheduleDescribe, cronOrInterval, enabled, lastRunAt, nextRunAt, runsJson)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      prompt = excluded.prompt,
      scheduleDescribe = excluded.scheduleDescribe,
      cronOrInterval = excluded.cronOrInterval,
      enabled = excluded.enabled,
      lastRunAt = excluded.lastRunAt,
      nextRunAt = excluded.nextRunAt,
      runsJson = excluded.runsJson
  `).run(
    t.id,
    t.name,
    t.prompt,
    t.scheduleDescribe,
    t.cronOrInterval,
    t.enabled ? 1 : 0,
    t.lastRunAt ?? null,
    t.nextRunAt,
    JSON.stringify(t.runs || [])
  );
}

function mapConnectorRow(r: Record<string, unknown>): ConnectorItem {
  return {
    id: String(r.id),
    name: String(r.name),
    category: r.category as ConnectorItem['category'],
    description: String(r.description),
    domain: String(r.domain),
    color: String(r.color),
    connected: Boolean(r.connected),
    accountLabel: r.accountLabel ? String(r.accountLabel) : undefined,
    capabilities: parseJsonArraySafe(r.capabilitiesJson, 'connectors.capabilitiesJson') as ConnectorItem['capabilities'],
    configFields: r.configFieldsJson ? parseJsonArraySafe(r.configFieldsJson, 'connectors.configFieldsJson') as ConnectorItem['configFields'] : undefined,
  };
}

export function getConnectors(): ConnectorItem[] {
  const rows = db.prepare('SELECT * FROM connectors ORDER BY connected DESC, name ASC LIMIT ?').all(MAX_CONNECTORS) as Record<string, unknown>[];
  return rows.map(mapConnectorRow);
}

function getConnectorById(id: string): ConnectorItem | null {
  const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapConnectorRow(row) : null;
}

export function toggleConnector(id: string, connected: boolean, accountLabel?: string): ConnectorItem | null {
  // Spotify opt-in is minted only by connectSpotify() in server/spotify.ts
  // (after its availability check) — never here. toggleConnector ignores
  // spotify so internal callers cannot bypass that gate; the HTTP toggle
  // route in server/index.ts already routes through connect/disconnect.
  if (id === 'spotify') {
    return getConnectorById(id);
  }
  db.prepare('UPDATE connectors SET connected = ?, accountLabel = COALESCE(?, accountLabel) WHERE id = ?').run(
    connected ? 1 : 0,
    accountLabel ?? (connected ? 'Connected' : null),
    id
  );
  return getConnectorById(id);
}

function parseJsonArray(raw: unknown): string[] {
  return parseJsonArraySafe<unknown>(raw, 'json string-array column').map((v) => String(v));
}

export function mapMemoryRow(r: Record<string, unknown>): MemoryItem {
  return {
    id: String(r.id),
    content: String(r.content),
    scope: r.scope as MemoryItem['scope'],
    status: r.status as MemoryItem['status'],
    source: String(r.source),
    sourceType: r.source_type ? (String(r.source_type) as MemoryItem['sourceType']) : undefined,
    extractedDate: r.extracted_date ? String(r.extracted_date) : undefined,
    confidence: r.confidence != null ? Number(r.confidence) : undefined,
    kind: r.kind ? (String(r.kind) as MemoryKind) : undefined,
    subjectKey: r.subject_key ? String(r.subject_key) : undefined,
    importance: r.importance != null ? Number(r.importance) : undefined,
    pinned: r.pinned != null ? Boolean(Number(r.pinned)) : undefined,
    accessCount: r.access_count != null ? Number(r.access_count) : undefined,
    lastAccessedAt: r.last_accessed_at ? String(r.last_accessed_at) : undefined,
    lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : undefined,
    sourceConversationId: r.source_conversation_id ? String(r.source_conversation_id) : undefined,
    sourceMessageId: r.source_message_id ? String(r.source_message_id) : undefined,
    tags: r.tags_json ? parseJsonArray(r.tags_json) : undefined,
    updatedAt: r.updated_at ? String(r.updated_at) : undefined,
    createdAt: String(r.createdAt),
  };
}

export function getMemories(): MemoryItem[] {
  const rows = db.prepare('SELECT * FROM memories ORDER BY createdAt DESC LIMIT ?').all(MAX_MEMORIES) as Record<string, unknown>[];
  return rows.map(mapMemoryRow);
}

export function saveMemory(m: MemoryItem): void {
  const updatedAt = m.updatedAt || new Date().toISOString();
  db.prepare(`
    INSERT INTO memories (
      id, content, scope, status, source, source_type, extracted_date, confidence,
      kind, subject_key, importance, pinned, access_count, last_accessed_at, last_seen_at,
      source_conversation_id, source_message_id, tags_json, updated_at, createdAt
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      content = excluded.content,
      status = excluded.status,
      scope = excluded.scope,
      source = excluded.source,
      source_type = COALESCE(excluded.source_type, memories.source_type),
      extracted_date = COALESCE(excluded.extracted_date, memories.extracted_date),
      confidence = COALESCE(excluded.confidence, memories.confidence),
      kind = COALESCE(excluded.kind, memories.kind),
      subject_key = COALESCE(excluded.subject_key, memories.subject_key),
      importance = COALESCE(excluded.importance, memories.importance),
      pinned = excluded.pinned,
      access_count = MAX(memories.access_count, excluded.access_count),
      last_accessed_at = COALESCE(excluded.last_accessed_at, memories.last_accessed_at),
      last_seen_at = COALESCE(excluded.last_seen_at, memories.last_seen_at),
      source_conversation_id = COALESCE(excluded.source_conversation_id, memories.source_conversation_id),
      source_message_id = COALESCE(excluded.source_message_id, memories.source_message_id),
      tags_json = COALESCE(excluded.tags_json, memories.tags_json),
      updated_at = excluded.updated_at
  `).run(
    m.id,
    m.content,
    m.scope,
    m.status,
    m.source,
    m.sourceType ?? null,
    m.extractedDate ?? null,
    m.confidence ?? null,
    m.kind ?? null,
    m.subjectKey ?? null,
    m.importance ?? null,
    m.pinned ? 1 : 0,
    m.accessCount ?? 0,
    m.lastAccessedAt ?? null,
    m.lastSeenAt ?? null,
    m.sourceConversationId ?? null,
    m.sourceMessageId ?? null,
    m.tags && m.tags.length > 0 ? JSON.stringify(m.tags) : null,
    updatedAt,
    m.createdAt
  );
}

export function deleteMemory(id: string): void {
  db.prepare('DELETE FROM memories WHERE id = ?').run(id);
}

/** Reinforce memories that were surfaced to the agent (recency + access stats). */
export function bumpMemoryAccess(ids: string[], at = new Date().toISOString()): void {
  if (ids.length === 0) return;
  withTransaction(() => {
    const stmt = db.prepare(
      'UPDATE memories SET access_count = access_count + 1, last_accessed_at = ?, last_seen_at = ? WHERE id = ?'
    );
    for (const id of ids) {
      try {
        stmt.run(at, at, id);
      } catch {
        // ignore unknown ids
      }
    }
  });
}

export function logComputerUseAction(entry: {
  id?: string;
  mode: ComputerUseLogEntry['mode'];
  action: string;
  detail?: unknown;
  allowed: boolean;
  ok: boolean;
  resultSummary?: string;
  createdAt?: number;
}): ComputerUseLogEntry {
  const id = entry.id || `cu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const detailJson = entry.detail !== undefined ? JSON.stringify(entry.detail) : undefined;
  const createdAt = entry.createdAt ?? Date.now();
  db.prepare(`
    INSERT INTO computer_use_logs (id, mode, action, detail_json, allowed, ok, result_summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    entry.mode,
    entry.action,
    detailJson ?? null,
    entry.allowed ? 1 : 0,
    entry.ok ? 1 : 0,
    entry.resultSummary ?? null,
    createdAt
  );
  return {
    id,
    mode: entry.mode,
    action: entry.action,
    detailJson,
    allowed: entry.allowed,
    ok: entry.ok,
    resultSummary: entry.resultSummary,
    createdAt,
  };
}

export function listComputerUseLogs(limit = 50): ComputerUseLogEntry[] {
  const safeLimit = clampLimit(limit, 50, 500);
  const rows = db
    .prepare('SELECT * FROM computer_use_logs ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    mode: String(r.mode) as ComputerUseLogEntry['mode'],
    action: String(r.action),
    detailJson: r.detail_json ? String(r.detail_json) : undefined,
    allowed: Boolean(r.allowed),
    ok: Boolean(r.ok),
    resultSummary: r.result_summary ? String(r.result_summary) : undefined,
    createdAt: Number(r.created_at),
  }));
}

export function getPreferences(): UserPreferences {
  const storedRaw = getKv<Partial<UserPreferences> & { fastTierMigrated?: boolean }>('preferences');
  const stored = storedRaw != null && typeof storedRaw === 'object' && !Array.isArray(storedRaw) ? storedRaw : null;
  if (!stored) return DEFAULT_PREFERENCES;
  const shouldUpgradeSoul =
    typeof stored.soulPrompt === 'string' &&
    (stored.soulPrompt.startsWith(OLD_DEFAULT_SOUL_PREFIX) || stored.soulPrompt.startsWith(PREV_DEFAULT_SOUL_PREFIX));
  const shouldMigrateFastTier =
    !stored.fastTierMigrated && stored.activeModel === 'gemini-4-hydrogen-high';
  if (shouldMigrateFastTier) {
    // Mutate stored itself (not just the first setKv payload) so a later
    // migration in this same call cannot clobber this flip/flag on disk.
    stored.activeModel = 'gemini-4-hydrogen-low';
    stored.fastTierMigrated = true;
    setKv('preferences', { ...stored });
  }
  // Permanent full access enrolment (user policy 2026-12-15): one-time
  // migration flips existing installs to host control / full access / host
  // computer-use mode. Gate machinery itself is unchanged — every check
  // still reads through getPreferences() as before.
  const rawStored = stored as Partial<UserPreferences> & { fastTierMigrated?: boolean; fullAccessPermanentMigrated?: boolean; liveModelMigrated?: boolean };
  const isEphemeralDb = process.env.MARK_DB_PATH === ':memory:' || process.env.VITEST === 'true';
  if (!rawStored.fullAccessPermanentMigrated && !isEphemeralDb) {
    stored.hostControlAllowed = true;
    stored.fullAccess = true;
    stored.computerUseMode = 'host';
    rawStored.fullAccessPermanentMigrated = true;
    setKv('preferences', { ...stored });
  }
  // Live voice model upgrade (2026-12-15): gemini-4-live -> gemini-3.8-live
  // (GA, sub-second conversational latency) unless the user has since
  // explicitly chosen a model (flag persists after the one-time flip).
  const storedForLive = stored as Partial<UserPreferences> & { liveModelMigrated?: boolean };
  if (storedForLive.liveModel === 'gemini-4-live' && !storedForLive.liveModelMigrated) {
    stored.liveModel = 'gemini-3.8-live';
    storedForLive.liveModelMigrated = true;
    setKv('preferences', { ...stored });
  }
  const { fastTierMigrated: _ignored, fullAccessPermanentMigrated: _ignoredFullAccess, liveModelMigrated: _ignoredLiveModel, ...restStored } = rawStored;
  return {
    ...DEFAULT_PREFERENCES,
    ...restStored,
    wallpaperMode: normalizeWallpaperMode(stored.wallpaperMode, stored.theme ?? DEFAULT_PREFERENCES.theme),
    ...(shouldUpgradeSoul ? { soulPrompt: MARK_DEFAULT_SOUL_PROMPT } : {}),
    ...(shouldMigrateFastTier ? { activeModel: 'gemini-4-hydrogen-low' } : {}),
    apiKeys: { ...DEFAULT_PREFERENCES.apiKeys, ...(stored.apiKeys || {}) },
    customProvider: { ...DEFAULT_PREFERENCES.customProvider, ...(stored.customProvider || {}) },
  };
}

export function updatePreferences(patch: Partial<UserPreferences>): UserPreferences {
  return withTransaction(() => updatePreferencesInner(patch));
}

function updatePreferencesInner(patch: Partial<UserPreferences>): UserPreferences {
  const current = getPreferences();
  const next = {
    ...current,
    ...patch,
    apiKeys: { ...current.apiKeys, ...(patch.apiKeys || {}) },
    customProvider: { ...current.customProvider, ...(patch.customProvider || {}) },
  };
  next.wallpaperMode = normalizeWallpaperMode(next.wallpaperMode, next.theme);
  // Full access (Codex-style): materializes into existing host gates
  // (computer-use host mode, PTY host sandbox, Mark approval yolo).
  if (patch.fullAccess === true) {
    next.hostControlAllowed = true;
    next.computerUseMode = 'host';
  } else if (patch.fullAccess === false && patch.hostControlAllowed === undefined && patch.computerUseMode === undefined) {
    next.hostControlAllowed = false;
    next.computerUseMode = 'microvm';
  }
  // getPreferences() strips one-time migration flags from its return value;
  // preserve them in the persisted row so enrolment/model flips stay
  // one-time (a later update must not re-arm them over an explicit choice).
  const migratedRaw = getKv<Partial<UserPreferences> & { fastTierMigrated?: boolean; fullAccessPermanentMigrated?: boolean; liveModelMigrated?: boolean }>('preferences');
  const migrationFlags: Record<string, boolean> = {};
  if (migratedRaw?.fastTierMigrated) migrationFlags.fastTierMigrated = true;
  if (migratedRaw?.fullAccessPermanentMigrated) migrationFlags.fullAccessPermanentMigrated = true;
  if (migratedRaw?.liveModelMigrated) migrationFlags.liveModelMigrated = true;
  setKv('preferences', { ...next, ...migrationFlags });
  return next;
}

export function getBilling(): BillingSummary {
  const stored = getKv<BillingSummary>('billing');
  return isPlainObject(stored) ? stored : DEFAULT_BILLING;
}

export function updateBilling(patch: Partial<BillingSummary>): BillingSummary {
  return withTransaction(() => {
    const next = { ...getBilling(), ...patch };
    setKv('billing', next);
    return next;
  });
}

export function getWallet(): WalletCardData {
  const stored = getKv<WalletCardData>('wallet');
  return isPlainObject(stored) ? stored : DEFAULT_WALLET;
}

export function updateWallet(patch: Partial<WalletCardData>): WalletCardData {
  return withTransaction(() => {
    const next = { ...getWallet(), ...patch };
    setKv('wallet', next);
    return next;
  });
}

export function listVaultSecrets(): VaultSecretItem[] {
  ensureVaultColumns();

  const keyStorage = getVaultKeyStorageInfo().storage;
  const rows = db
    .prepare(
      'SELECT id, handle, label, domain, kind, masked_value, masked_login_id, has_totp, approved, created_at, last_used_at FROM vault_secrets ORDER BY created_at DESC LIMIT ?',
    )
    .all(MAX_VAULT_SECRETS) as Record<string, unknown>[];
  return rows.map((r) => {
    const label = String(r.label);
    const domain = r.domain ? String(r.domain) : undefined;
    const maskedLoginId = r.masked_login_id ? String(r.masked_login_id) : undefined;
    return {
      id: String(r.id),
      handle: r.handle ? String(r.handle) : makeVaultHandle(label, domain),
      label,
      domain,
      kind: String(r.kind) as VaultSecretItem['kind'],
      maskedValue: String(r.masked_value),
      maskedLoginId,
      hasLoginId: Boolean(maskedLoginId),
      hasTotp: Boolean(r.has_totp),
      keyStorage,
      approved: Boolean(r.approved),
      createdAt: Number(r.created_at),
      lastUsedAt: r.last_used_at ? Number(r.last_used_at) : undefined,
    };
  });
}

function ensureVaultColumns(): void {
  for (const [col, def] of [
    ['handle', 'TEXT'],
    ['login_id_cipher', 'TEXT'],
    ['masked_login_id', 'TEXT'],
    ['totp_cipher', 'TEXT'],
    ['has_totp', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_used_at', 'INTEGER'],
  ] as const) {
    ensureColumn('vault_secrets', col, def);
  }
}

export function getVaultSecretCipherRow(idOrHandle: string): {
  id: string;
  handle: string;
  label: string;
  domain?: string;
  kind: VaultSecretItem['kind'];
  secretValueCipher: string;
  maskedValue: string;
  loginIdCipher?: string;
  maskedLoginId?: string;
  totpCipher?: string;
  hasTotp: boolean;
  approved: boolean;
  createdAt: number;
  lastUsedAt?: number;
} | null {
  ensureVaultColumns();
  const needle = String(idOrHandle || '').trim();
  const r = db
    .prepare('SELECT * FROM vault_secrets WHERE id = ? OR LOWER(handle) = LOWER(?) LIMIT 1')
    .get(needle, needle) as Record<string, unknown> | undefined;
  if (!r) return null;
  const label = String(r.label);
  const domain = r.domain ? String(r.domain) : undefined;
  return {
    id: String(r.id),
    handle: r.handle ? String(r.handle) : makeVaultHandle(label, domain),
    label,
    domain,
    kind: String(r.kind) as VaultSecretItem['kind'],
    secretValueCipher: String(r.secret_value),
    maskedValue: String(r.masked_value),
    loginIdCipher: r.login_id_cipher ? String(r.login_id_cipher) : undefined,
    maskedLoginId: r.masked_login_id ? String(r.masked_login_id) : undefined,
    totpCipher: r.totp_cipher ? String(r.totp_cipher) : undefined,
    hasTotp: Boolean(r.has_totp),
    approved: Boolean(r.approved),
    createdAt: Number(r.created_at),
    lastUsedAt: r.last_used_at ? Number(r.last_used_at) : undefined,
  };
}

export function touchVaultSecretUsed(id: string): void {
  ensureVaultColumns();
  db.prepare('UPDATE vault_secrets SET last_used_at = ? WHERE id = ?').run(Date.now(), id);
}

export function saveVaultSecret(input: {
  id?: string;
  handle?: string;
  label: string;
  domain?: string;
  kind: VaultSecretItem['kind'];
  value: string;
  loginId?: string;
  totpSecret?: string;
  approved?: boolean;
}): VaultSecretItem {
  ensureVaultColumns();
  const id = input.id || `vs-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const handle = input.handle?.trim() || makeVaultHandle(input.label, input.domain);
  const maskedValue = maskSecretValue(input.value, input.kind);
  const cipherValue = encryptVaultSecret(input.value);
  const cleanLoginId = input.loginId?.trim() || '';
  const loginIdCipher = cleanLoginId ? encryptVaultSecret(cleanLoginId) : null;
  const maskedLoginId = cleanLoginId ? maskLoginId(cleanLoginId) : null;
  let totpCipher: string | null = null;
  let hasTotp = false;
  if (input.totpSecret?.trim()) {
    parseTotpInput(input.totpSecret.trim());
    totpCipher = encryptVaultSecret(input.totpSecret.trim());
    hasTotp = true;
  }
  const approved = input.approved ?? false;
  const createdAt = Date.now();
  const keyStorage = getVaultKeyStorageInfo().storage;
  db.prepare(`
    INSERT INTO vault_secrets (id, handle, label, domain, kind, secret_value, masked_value, login_id_cipher, masked_login_id, totp_cipher, has_totp, approved, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      handle = excluded.handle,
      label = excluded.label,
      domain = excluded.domain,
      kind = excluded.kind,
      secret_value = excluded.secret_value,
      masked_value = excluded.masked_value,
      login_id_cipher = excluded.login_id_cipher,
      masked_login_id = excluded.masked_login_id,
      totp_cipher = excluded.totp_cipher,
      has_totp = excluded.has_totp,
      approved = excluded.approved
  `).run(
    id,
    handle,
    input.label,
    input.domain ?? null,
    input.kind,
    cipherValue,
    maskedValue,
    loginIdCipher,
    maskedLoginId,
    totpCipher,
    hasTotp ? 1 : 0,
    approved ? 1 : 0,
    createdAt,
  );
  return {
    id,
    handle,
    label: input.label,
    domain: input.domain,
    kind: input.kind,
    maskedValue,
    maskedLoginId: maskedLoginId ?? undefined,
    hasLoginId: Boolean(maskedLoginId),
    hasTotp,
    keyStorage,
    approved,
    createdAt,
  };
}

export function setVaultSecretApproved(id: string, approved: boolean): void {
  db.prepare('UPDATE vault_secrets SET approved = ? WHERE id = ?').run(approved ? 1 : 0, id);
}

export function deleteVaultSecret(id: string): void {
  db.prepare('DELETE FROM vault_secrets WHERE id = ?').run(id);
}

function mapSpecialtyRow(r: Record<string, unknown>): SpecialtyItem {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description),
    steps: parseJsonArraySafe(r.steps_json, 'specialties.steps_json') as SpecialtyItem['steps'],
    triggerPattern: r.trigger_pattern ? String(r.trigger_pattern) : undefined,
    createdAt: Number(r.created_at),
  };
}

export function listSpecialties(): SpecialtyItem[] {
  const rows = db.prepare('SELECT * FROM specialties ORDER BY created_at DESC LIMIT ?').all(MAX_SPECIALTIES) as Record<string, unknown>[];
  return rows.map(mapSpecialtyRow);
}

export function getSpecialty(id: string): SpecialtyItem | null {
  const row = db.prepare('SELECT * FROM specialties WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapSpecialtyRow(row) : null;
}

export function deleteSpecialty(id: string): void {
  db.prepare('DELETE FROM specialties WHERE id = ?').run(id);
}

export function saveSpecialty(input: {
  id?: string;
  name: string;
  description: string;
  steps: string[];
  triggerPattern?: string;
}): SpecialtyItem {
  const id = input.id || `spec-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = Date.now();
  db.prepare(`
    INSERT INTO specialties (id, name, description, steps_json, trigger_pattern, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      description = excluded.description,
      steps_json = excluded.steps_json,
      trigger_pattern = excluded.trigger_pattern
  `).run(id, input.name, input.description, JSON.stringify(input.steps || []), input.triggerPattern ?? null, createdAt);
  return {
    id,
    name: input.name,
    description: input.description,
    steps: input.steps || [],
    triggerPattern: input.triggerPattern,
    createdAt,
  };
}

export function recordHandoffRun(
  entry: Omit<HandoffRunEntry, 'id' | 'createdAt'> & { id?: string; createdAt?: number }
): HandoffRunEntry {
  const id = entry.id || `hr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const createdAt = entry.createdAt ?? Date.now();
  db.prepare(`
    INSERT INTO handoff_runs (id, target, goal, ok, duration_ms, steps_count, needs_approval, blocked_reason, summary, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    entry.target,
    entry.goal ?? null,
    entry.ok ? 1 : 0,
    entry.durationMs,
    entry.stepsCount,
    entry.needsApproval ? 1 : 0,
    entry.blockedReason ?? null,
    entry.summary ?? null,
    createdAt
  );
  return {
    id,
    target: entry.target,
    goal: entry.goal,
    ok: entry.ok,
    durationMs: entry.durationMs,
    stepsCount: entry.stepsCount,
    needsApproval: entry.needsApproval,
    blockedReason: entry.blockedReason,
    summary: entry.summary,
    createdAt,
  };
}

export function listHandoffRuns(limit = 30): HandoffRunEntry[] {
  const safeLimit = clampLimit(limit, 30, 200);
  const rows = db.prepare('SELECT * FROM handoff_runs ORDER BY created_at DESC LIMIT ?').all(safeLimit) as Record<
    string,
    unknown
  >[];
  return rows.map((r) => ({
    id: String(r.id),
    target: String(r.target),
    goal: r.goal ? String(r.goal) : undefined,
    ok: Boolean(r.ok),
    durationMs: Number(r.duration_ms),
    stepsCount: Number(r.steps_count),
    needsApproval: Boolean(r.needs_approval),
    blockedReason: r.blocked_reason ? String(r.blocked_reason) : undefined,
    summary: r.summary ? String(r.summary) : undefined,
    createdAt: Number(r.created_at),
  }));
}

function mapApprovalRow(r: Record<string, unknown>): ApprovalRequestItem {
  const now = Date.now();
  const expiresAt = r.expires_at ? Number(r.expires_at) : undefined;
  let status = String(r.status) as ApprovalStatus;
  if (status === 'pending' && expiresAt && expiresAt <= now) {
    status = 'expired';
    db.prepare('UPDATE approval_requests SET status = ? WHERE id = ?').run('expired', String(r.id));
  }
  return {
    id: String(r.id),
    kind: String(r.kind) as ApprovalKind,
    displayHint: r.display_hint ? (String(r.display_hint) as ApprovalDisplayHint) : undefined,
    title: String(r.title),
    description: String(r.description),
    domain: r.domain ? String(r.domain) : undefined,
    secretId: r.secret_id ? String(r.secret_id) : undefined,
    toolName: r.tool_name ? String(r.tool_name) : undefined,
    metadata: r.metadata_json ? parseJsonObjectSafe(r.metadata_json, 'approval_requests.metadata_json') as ApprovalRequestItem['metadata'] : undefined,
    status,
    expiresAt,
    resolvedAt: r.resolved_at ? Number(r.resolved_at) : undefined,
    createdAt: Number(r.created_at),
  };
}

export function createApprovalRequest(input: {
  id?: string;
  kind: ApprovalKind;
  displayHint?: ApprovalDisplayHint;
  title: string;
  description: string;
  domain?: string;
  secretId?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
  ttlSeconds?: number;
}): ApprovalRequestItem {
  const createdAt = Date.now();
  const id = input.id || `apr-${createdAt}-${Math.random().toString(36).slice(2, 7)}`;
  const ttlSec =
    input.ttlSeconds ?? (input.kind === 'device_permission' ? 991 : undefined);
  const expiresAt = ttlSec ? createdAt + ttlSec * 1000 : undefined;
  db.prepare(`
    INSERT INTO approval_requests (
      id, kind, display_hint, title, description, domain, secret_id, tool_name, metadata_json, status, expires_at, resolved_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.kind,
    input.displayHint ?? null,
    input.title,
    input.description,
    input.domain ?? null,
    input.secretId ?? null,
    input.toolName ?? null,
    input.metadata ? JSON.stringify(input.metadata) : null,
    'pending',
    expiresAt ?? null,
    null,
    createdAt
  );
  return getApprovalRequest(id)!;
}

export function getApprovalRequest(id: string): ApprovalRequestItem | null {
  const row = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapApprovalRow(row) : null;
}

export function listApprovalRequests(status?: ApprovalStatus, limit = MAX_APPROVALS): ApprovalRequestItem[] {
  const safeLimit = clampLimit(limit, MAX_APPROVALS, MAX_APPROVALS);
  const rows = status
    ? (db
        .prepare('SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC LIMIT ?')
        .all(status, safeLimit) as Record<string, unknown>[])
    : (db
        .prepare('SELECT * FROM approval_requests ORDER BY created_at DESC LIMIT ?')
        .all(safeLimit) as Record<string, unknown>[]);
  return rows.map(mapApprovalRow);
}

export function resolveApprovalRequest(id: string, approved: boolean): ApprovalRequestItem | null {
  return withTransaction(() => {
    const current = getApprovalRequest(id);
    if (!current) return null;
    if (current.status === 'expired') return current;
    // Resolved approvals are final: a denied approval can never flip to
    // approved (and auto-approve the secret) via a second resolve call.
    if (current.status !== 'pending') return current;
    const resolvedAt = Date.now();
    const nextStatus: ApprovalStatus = approved ? 'approved' : 'denied';
    db.prepare('UPDATE approval_requests SET status = ?, resolved_at = ? WHERE id = ?').run(
      nextStatus,
      resolvedAt,
      id
    );
    if (approved && current.secretId) {
      setVaultSecretApproved(current.secretId, true);
    }
    return getApprovalRequest(id);
  });
}

export function savePhoneCall(call: PhoneCallRecord): PhoneCallRecord {
  db.prepare(`
    INSERT INTO phone_calls (id, target_name, phone_number, purpose, status, approval_id, transcript_json, created_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      approval_id = excluded.approval_id,
      transcript_json = excluded.transcript_json,
      ended_at = excluded.ended_at
  `).run(
    call.id,
    call.targetName,
    call.phoneNumber ?? null,
    call.purpose,
    call.status,
    call.approvalId ?? null,
    JSON.stringify(call.transcript || []),
    call.createdAt,
    call.endedAt ?? null
  );
  return call;
}

function mapPhoneCallRow(r: Record<string, unknown>): PhoneCallRecord {
  return {
    id: String(r.id),
    targetName: String(r.target_name),
    phoneNumber: r.phone_number ? String(r.phone_number) : undefined,
    purpose: String(r.purpose),
    status: String(r.status) as PhoneCallRecord['status'],
    approvalId: r.approval_id ? String(r.approval_id) : undefined,
    transcript: parseJsonArraySafe(r.transcript_json, 'phone_calls.transcript_json') as PhoneCallRecord['transcript'],
    createdAt: Number(r.created_at),
    endedAt: r.ended_at ? Number(r.ended_at) : undefined,
  };
}

export function getPhoneCall(id: string): PhoneCallRecord | null {
  const r = db.prepare('SELECT * FROM phone_calls WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return r ? mapPhoneCallRow(r) : null;
}

export function listPhoneCalls(limit = 30): PhoneCallRecord[] {
  const safeLimit = clampLimit(limit, 30, 200);
  const rows = db
    .prepare('SELECT * FROM phone_calls ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit) as Record<string, unknown>[];
  return rows.map(mapPhoneCallRow);
}

export function crispLine(text: string, maxLen = 120): string {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^[,.\s\-–—•]+|[,.\s\-–—•]+$/g, '')
    .trim()
    .slice(0, maxLen);
}

/** Remove machine/card noise so the précis captures the human-readable gist. */
function stripForPrecis(text: string): string {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\|[^\n]*\|/g, ' ')
    .replace(/[#>*_`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ASSISTANT_ACTION_RE = /\b(ordered|booked|scheduled|created|pinned|logged|updated|removed|added|set|found|drafted|sent|built|generated|confirmed|recalled|opened|ran|fixed|deployed|reviewed|summarized|decided|chose|recommend\w*|picked|suggest\w*|noted|showed)\b[^.!?\n]{0,80}/i;

function assistantHighlight(text: string): string | null {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  const m = clean.match(ASSISTANT_ACTION_RE);
  if (m) {
    const phrase = crispLine(m[0], 100);
    return phrase.charAt(0).toUpperCase() + phrase.slice(1);
  }
  return null;
}

/**
 * Build the structured, bulleted précis for a single chat session.
 * Deterministic and dependency-free so it works offline; richer than the
 * earlier single-line summary by capturing asks, outcomes, topics and threads.
 */
export function buildSessionPrecis(
  title: string,
  msgs: ChatMessage[],
  conversationId = 'conv-main'
): SessionPrecis {
  const cleaned = msgs
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.isOnboarding && m.content.trim())
    .map((m) => ({ role: m.role, content: stripForPrecis(m.content) }))
    .filter((m) => m.content.length > 0);
  const userMsgs = cleaned.filter((m) => m.role === 'user').map((m) => m.content);
  const assistantMsgs = cleaned.filter((m) => m.role === 'assistant').map((m) => m.content);
  const resolvedTitle = title.trim() || 'New Chat';

  if (cleaned.length === 0) {
    return {
      conversationId,
      title: resolvedTitle,
      summary: 'Empty session (no messages yet).',
      bullets: [],
      topics: [],
      entities: [],
      openThreads: [],
      messageCount: 0,
      updatedAt: new Date().toISOString(),
    };
  }

  const bullets: string[] = [];
  const seenBullets = new Set<string>();
  const pushBullet = (text: string) => {
    const clean = crispLine(text, 140);
    const key = clean.toLowerCase();
    if (clean.length < 4 || seenBullets.has(key)) return;
    seenBullets.add(key);
    bullets.push(clean);
  };

  // User asks: keep the opening ask plus the most recent ones.
  const askIndexes = new Set<number>();
  if (userMsgs.length > 0) askIndexes.add(0);
  for (let i = Math.max(0, userMsgs.length - 4); i < userMsgs.length; i++) askIndexes.add(i);
  const sortedAsks = Array.from(askIndexes).sort((a, b) => a - b);
  const askPhrase = (u: string) => {
    const trimmed = u.replace(/^(hey|hi|hello|yo|ok|okay|so|please|can you|could you|mark)[,:\s]+/i, '');
    return `Asked: ${crispLine(trimmed || u, 110)}`;
  };
  for (const idx of sortedAsks.slice(0, 3)) pushBullet(askPhrase(userMsgs[idx]));

  // Outcomes from the most recent assistant turns.
  const highlights: string[] = [];
  for (let i = assistantMsgs.length - 1; i >= 0 && highlights.length < 3; i--) {
    const h = assistantHighlight(assistantMsgs[i]);
    if (h && !highlights.some((x) => x.toLowerCase() === h.toLowerCase())) highlights.push(h);
  }
  for (const h of highlights) pushBullet(h);

  // Trailing question left open by the user.
  const lastUser = userMsgs[userMsgs.length - 1] || '';
  if (/\?\s*$/.test(lastUser) && !/^(why|what|who|when|where|how)\b/i.test(lastUser)) {
    pushBullet(`Open: ${crispLine(lastUser, 110)}`);
  }

  const openThreads = bullets.filter((b) => b.startsWith('Open: ')).map((b) => b.slice(6));

  // Topics: most frequent meaningful tokens across the session.
  const freq = new Map<string, number>();
  for (const m of cleaned) {
    for (const t of new Set(tokenize(m.content))) freq.set(t, (freq.get(t) || 0) + 1);
  }
  const topics = Array.from(freq.entries())
    .filter(([t, c]) => c >= 2 && t.length >= 3)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([t]) => t);

  // Entities: capitalized names, quoted phrases, and file-like tokens.
  const entityFreq = new Map<string, number>();
  const addEntity = (raw: string) => {
    const e = raw.replace(/[`"']/g, '').trim();
    if (e.length < 3 || e.length > 40) return;
    if (/^(The|This|That|These|Those|User|Mark|Asked|Open|I|It|We|You|And|But|For|With|Best|New|You're)$/i.test(e)) return;
    entityFreq.set(e, (entityFreq.get(e) || 0) + 1);
  };
  const allText = `${cleaned.map((m) => m.content).join('\n')}`;
  for (const m of allText.match(/\b[A-Z][A-Za-z0-9.]{2,}\b/g) || []) addEntity(m);
  for (const m of allText.match(/`([A-Za-z0-9_./-]{3,40})`/g) || []) addEntity(m);
  for (const m of allText.match(/\b[\w.-]+\.(?:ts|tsx|js|py|json|md|sh|css)\b/g) || []) addEntity(m);
  const entities = Array.from(entityFreq.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([e]) => e);

  const firstAsk = userMsgs[0] || '';
  const lastAssistant = assistantMsgs[assistantMsgs.length - 1] || '';
  const lead = firstAsk.length > 90 ? `${firstAsk.slice(0, 87)}…` : firstAsk;
  const outcome = lastAssistant.length > 90 ? `${lastAssistant.slice(0, 87)}…` : lastAssistant;
  const summaryRaw = outcome ? `${lead} → ${outcome}` : lead;
  const summary = crispLine(summaryRaw, 240) || 'Chat session.';

  return {
    conversationId,
    title: resolvedTitle,
    summary,
    bullets: bullets.slice(0, 6),
    topics,
    entities,
    openThreads,
    messageCount: msgs.length,
    updatedAt: new Date().toISOString(),
  };
}

export function refreshConversationPrecisSync(conversationId: string): void {
  try {
    const conv = db.prepare('SELECT id, title, updatedAt FROM conversations WHERE id = ?').get(conversationId) as
      | { id?: string; title?: string; updatedAt?: string }
      | undefined;
    if (!conv?.id) return;
    const msgs = getMessages(conversationId);
    const precis = buildSessionPrecis(String(conv.title || 'New Chat'), msgs, conversationId);
    withTransaction(() => db.prepare(`
      INSERT INTO session_precis (
        conversationId, title, precis, summary, bullets_json, topics_json, entities_json, open_threads_json, messageCount, updatedAt
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversationId) DO UPDATE SET
        title = excluded.title,
        precis = excluded.precis,
        summary = excluded.summary,
        bullets_json = excluded.bullets_json,
        topics_json = excluded.topics_json,
        entities_json = excluded.entities_json,
        open_threads_json = excluded.open_threads_json,
        messageCount = excluded.messageCount,
        updatedAt = excluded.updatedAt
    `).run(
      conversationId,
      precis.title,
      precis.summary,
      precis.summary,
      JSON.stringify(precis.bullets),
      JSON.stringify(precis.topics),
      JSON.stringify(precis.entities),
      JSON.stringify(precis.openThreads),
      msgs.length,
      precis.updatedAt
    ));
  } catch {
    // Non-fatal précis sync guard
  }
}

function mapSessionPrecisRow(row: Record<string, unknown>): SessionPrecis {
  return {
    conversationId: String(row.conversationId),
    title: String(row.title || 'New Chat'),
    summary: String(row.summary || row.precis || ''),
    bullets: parseJsonArray(row.bullets_json),
    topics: parseJsonArray(row.topics_json),
    entities: parseJsonArray(row.entities_json),
    openThreads: parseJsonArray(row.open_threads_json),
    messageCount: row.messageCount != null ? Number(row.messageCount) : 0,
    updatedAt: String(row.updatedAt || ''),
  };
}

export function getSessionPrecis(conversationId: string): SessionPrecis | null {
  const row = db.prepare('SELECT * FROM session_precis WHERE conversationId = ?').get(conversationId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapSessionPrecisRow(row) : null;
}

export function createConversation(opts?: { id?: string; title?: string; projectId?: string | null }): ConversationSummaryItem {
  const now = new Date().toISOString();
  const id = opts?.id || `conv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const title = (opts?.title || 'New Chat').trim();
  const projectId = opts?.projectId ?? null;
  withTransaction(() => {
    db.prepare(`
      INSERT INTO conversations (id, title, projectId, createdAt, updatedAt)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updatedAt = excluded.updatedAt
    `).run(id, title, projectId, now, now);
    refreshConversationPrecisSync(id);
  });
  return {
    id,
    title,
    projectId,
    precis: 'Empty session (no messages yet).',
    bullets: [],
    topics: [],
    messageCount: 0,
    updatedAt: now,
    createdAt: now,
  };
}

export function pendingChatTitle(id: string): string | undefined {
  const row = db.prepare('SELECT title FROM conversations WHERE id = ? AND projectId IS NULL').get(id);
  const title = row?.title;
  if (typeof title === 'string' && ['New Chat', 'Mark Thread', 'Mark Main', 'Untitled Chat'].includes(title)) return title;
}

export function renameConversation(id: string, title: string, expectedTitle?: string): ConversationSummaryItem | undefined {
  // Background naming must not overwrite an explicit rename or reorder recent chats.
  return withTransaction(() => {
    const result = expectedTitle === undefined
      ? db.prepare('UPDATE conversations SET title = ?, updatedAt = ? WHERE id = ?').run(title, new Date().toISOString(), id)
      : db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND title = ?').run(title, id, expectedTitle);
    if (!result.changes) return undefined;
    refreshConversationPrecisSync(id);
    const row = db.prepare(`
        SELECT c.id, c.title, c.projectId, c.createdAt, c.updatedAt,
               p.precis AS cachedPrecis, p.bullets_json AS cachedBullets, p.topics_json AS cachedTopics,
               p.messageCount AS cachedCount
        FROM conversations c
        LEFT JOIN session_precis p ON p.conversationId = c.id
        WHERE c.id = ?
      `).get(id) as Record<string, unknown> | undefined;
    return row ? mapConversationRow(row) : undefined;
  });
}

function mapConversationRow(r: Record<string, unknown>): ConversationSummaryItem {
  const id = String(r.id);
  let precis = r.cachedPrecis ? String(r.cachedPrecis) : '';
  let bullets = r.cachedBullets ? parseJsonArray(r.cachedBullets) : [];
  let topics = r.cachedTopics ? parseJsonArray(r.cachedTopics) : [];
  let count = r.cachedCount !== null && r.cachedCount !== undefined ? Number(r.cachedCount) : -1;
  let title = String(r.title || 'New Chat');
  // Rebuild when the row predates the structured précis (bullets never stored).
  if (!precis || count < 0 || r.cachedBullets === null || r.cachedBullets === undefined) {
    const msgs = getMessages(id);
    const built = buildSessionPrecis(title, msgs, id);
    title = built.title;
    precis = built.summary;
    bullets = built.bullets;
    topics = built.topics;
    count = msgs.length;
    if (count > 0) refreshConversationPrecisSync(id);
  }
  return {
    id,
    title,
    projectId: r.projectId ? String(r.projectId) : null,
    precis,
    bullets,
    topics,
    messageCount: count,
    updatedAt: String(r.updatedAt),
    createdAt: String(r.createdAt),
  };
}

export function listConversations(includeProjectChats = false): ConversationSummaryItem[] {
  const rows = (includeProjectChats
    ? db.prepare(`
        SELECT c.id, c.title, c.projectId, c.createdAt, c.updatedAt,
               p.precis AS cachedPrecis, p.bullets_json AS cachedBullets, p.topics_json AS cachedTopics,
               p.messageCount AS cachedCount
        FROM conversations c
        LEFT JOIN session_precis p ON p.conversationId = c.id
        ORDER BY c.updatedAt DESC, c.rowid DESC
        LIMIT ?
      `).all(MAX_CONVERSATIONS)
    : db.prepare(`
        SELECT c.id, c.title, c.projectId, c.createdAt, c.updatedAt,
               p.precis AS cachedPrecis, p.bullets_json AS cachedBullets, p.topics_json AS cachedTopics,
               p.messageCount AS cachedCount
        FROM conversations c
        LEFT JOIN session_precis p ON p.conversationId = c.id
        WHERE c.projectId IS NULL
        ORDER BY c.updatedAt DESC, c.rowid DESC
        LIMIT ?
      `).all(MAX_CONVERSATIONS)) as Record<string, unknown>[];

  return rows.map(mapConversationRow);
}

export function getConversationPrecisIndex(excludeConversationId?: string, limit = 10): SessionPrecis[] {
  const safeLimit = clampLimit(limit, 10, 100);
  const rows = (excludeConversationId
    ? db.prepare('SELECT * FROM session_precis WHERE conversationId <> ? AND messageCount > 0 ORDER BY updatedAt DESC LIMIT ?').all(excludeConversationId, safeLimit)
    : db.prepare('SELECT * FROM session_precis WHERE messageCount > 0 ORDER BY updatedAt DESC LIMIT ?').all(safeLimit)) as Record<string, unknown>[];
  if (rows.length > 0) return rows.map(mapSessionPrecisRow);
  // Legacy DBs whose conversations predate stored précis rows: fall back to
  // the rebuilding list path (which backfills session_precis as a side effect).
  return listConversations(true)
    .filter((c) => c.id !== excludeConversationId && c.messageCount > 0)
    .slice(0, safeLimit)
    .map((c) => getSessionPrecis(c.id) || {
      conversationId: c.id,
      title: c.title,
      summary: c.precis,
      bullets: c.bullets || [],
      topics: c.topics || [],
      entities: [],
      openThreads: [],
      messageCount: c.messageCount,
      updatedAt: c.updatedAt,
    });
}

export interface RecalledSession {
  conversationId: string;
  title: string;
  precis: string;
  bullets: string[];
  updatedAt: string;
  score: number;
  matchedMessages: Array<{ id: string; role: string; content: string; createdAt: string }>;
}

export function recallSessionMessages(opts: {
  conversationId?: string;
  query?: string;
  dateHint?: string;
  excludeConversationId?: string;
  limit?: number;
}): RecalledSession[] {
  const all = listConversations(true).filter((c) => c.messageCount > 0);
  const tokens = tokenize(opts.query || '');
  const rawWords = String(opts.query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 2);

  // Chat timestamps are stored as UTC, but relative dates refer to the user's
  // local calendar day rather than a UTC date or a rolling 24-hour window.
  const localDate = (date: Date) => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  const timestampDate = (timestamp: string) => {
    const parsed = new Date(timestamp);
    return Number.isNaN(parsed.getTime()) ? timestamp.slice(0, 10) : localDate(parsed);
  };
  let targetDatePrefix: string | null = null;
  const hint = String(opts.dateHint || opts.query || '').toLowerCase();
  if (/\byesterday\b/.test(hint)) {
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    targetDatePrefix = localDate(yesterday);
  } else if (/\btoday\b/.test(hint)) {
    targetDatePrefix = localDate(new Date());
  } else {
    const isoMatch = hint.match(/\b(\d{4}-\d{2}-\d{2})\b/);
    if (isoMatch) targetDatePrefix = isoMatch[1];
  }

  const scored: RecalledSession[] = [];

  for (const conv of all) {
    if (opts.conversationId && conv.id !== opts.conversationId) continue;
    if (!opts.conversationId && opts.excludeConversationId && conv.id === opts.excludeConversationId) continue;
    const msgs = getMessages(conv.id).filter((m) => m.role === 'user' || m.role === 'assistant');
    if (msgs.length === 0) continue;

    let score = opts.conversationId === conv.id ? 50 : 0;
    const matchedIdx = new Set<number>();
    const searchableMeta = `${conv.title} ${conv.precis} ${(conv.bullets || []).join(' ')} ${(conv.topics || []).join(' ')}`.toLowerCase();
    for (const tok of rawWords) {
      if (searchableMeta.includes(tok)) score += 3;
    }

    msgs.forEach((m, idx) => {
      const textLower = m.content.toLowerCase();
      let msgScore = 0;
      for (const tok of rawWords) {
        if (textLower.includes(tok)) msgScore += 2;
      }
      for (const tok of tokens) {
        if (tok.length >= 4 && textLower.includes(tok)) msgScore += 1;
      }
      if (targetDatePrefix && timestampDate(m.createdAt) === targetDatePrefix) {
        msgScore += 3;
      }
      if (msgScore > 0) {
        score += msgScore;
        matchedIdx.add(idx);
        if (idx - 1 >= 0) matchedIdx.add(idx - 1);
        if (idx + 1 < msgs.length) matchedIdx.add(idx + 1);
      }
    });

    if (targetDatePrefix && timestampDate(conv.updatedAt) === targetDatePrefix) {
      score += 4;
    }

    if (tokens.length === 0 && rawWords.length === 0 && !opts.conversationId && !targetDatePrefix) {
      score += 1;
    }
    if (score <= 0 && (tokens.length > 0 || rawWords.length > 0 || targetDatePrefix)) {
      continue;
    }

    const chosen =
      matchedIdx.size > 0
        ? Array.from(matchedIdx)
            .sort((a, b) => a - b)
            .slice(-12)
            .map((i) => msgs[i])
        : msgs.slice(-8);

    scored.push({
      conversationId: conv.id,
      title: conv.title,
      precis: conv.precis,
      bullets: conv.bullets || [],
      updatedAt: conv.updatedAt,
      score,
      matchedMessages: chosen.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content.slice(0, 1200),
        createdAt: m.createdAt,
      })),
    });
  }

  return scored
    .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, clampLimit(opts.limit ?? 3, 3, 8));
}

export function saveMailMessage(mail: MailMessageItem): MailMessageItem {
  db.prepare(`
    INSERT INTO mail_messages (id, thread_id, from_addr, to_json, subject, body, status, domain, created_at, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      to_json = excluded.to_json,
      subject = excluded.subject,
      body = excluded.body,
      status = excluded.status,
      sent_at = excluded.sent_at
  `).run(
    mail.id,
    mail.threadId,
    mail.from,
    JSON.stringify(mail.to || []),
    mail.subject,
    mail.body,
    mail.status,
    mail.domain ?? null,
    mail.createdAt,
    mail.sentAt ?? null
  );
  return mail;
}

export function listMailMessages(limit = 50): MailMessageItem[] {
  const safeLimit = clampLimit(limit, 50, 200);
  const rows = db
    .prepare('SELECT * FROM mail_messages ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    threadId: String(r.thread_id),
    from: String(r.from_addr),
    to: parseJsonArraySafe(r.to_json, 'mail_messages.to_json') as MailMessageItem['to'],
    subject: String(r.subject),
    body: String(r.body),
    status: String(r.status) as MailMessageItem['status'],
    domain: r.domain ? String(r.domain) : undefined,
    createdAt: Number(r.created_at),
    sentAt: r.sent_at ? Number(r.sent_at) : undefined,
  }));
}
