import { randomUUID } from 'node:crypto';
import { db, saveMessage } from './db.ts';
import { runAgentTurn, UnsupportedTaskProviderError } from './agent.ts';
import { isComputerUseAborted } from './computerUse.ts';
import { sseBroker } from './sse.ts';
import { matchWorkflowExecutionIntent } from '../shared/learnIntent.ts';
import type {
  ChatMessage,
  LearnedWorkflow,
  LearnedWorkflowSource,
  LearnedWorkflowStep,
  ToolRunStep,
} from '../shared/types.ts';

/**
 * Learned-workflow registry, deterministic matching, and execution engine
 * for /learn (see shared/learnIntent.ts for the intent contract and
 * server/learnRecorder.ts for recording/replay).
 *
 * Matching never guesses when several workflows tie: an exact name / slug /
 * alias hit or a clear BM25 winner resolves to one workflow, a close tie
 * resolves to `ambiguous` so the caller can ask, and anything else is
 * `none`. Execution never mints CUA tokens and never grants host control or
 * full access: browser-stepped workflows replay deterministically first,
 * then a durable agent turn (runAgentTurn in task mode, no cuaToken)
 * completes dynamic steps under the authoritative workflow specification.
 */

export interface CreateWorkflowInput {
  id?: string;
  name: string;
  slug?: string;
  aliases?: string[];
  description?: string;
  source?: LearnedWorkflowSource;
  instructions?: string;
  steps?: LearnedWorkflowStep[];
  parameters?: string[];
}

export type UpdateWorkflowInput = Partial<Omit<CreateWorkflowInput, 'id'>>;

export interface ListWorkflowsResult {
  workflows: LearnedWorkflow[];
  total: number;
  limit: number;
  offset: number;
}

export type WorkflowExecutionResolution =
  | { kind: 'exact'; workflow: LearnedWorkflow; args: string; query: string; score: number }
  | { kind: 'ambiguous'; candidates: LearnedWorkflow[]; args: string; query: string; scores: number[] }
  | { kind: 'none'; query: string; args: string };

export interface WorkflowStepProgress {
  index?: number;
  step?: LearnedWorkflowStep;
  status: 'ok' | 'paused' | 'failed' | 'running';
  note?: string;
  label?: string;
}

export interface ExecuteLearnedWorkflowOptions {
  workflowId: string;
  userText?: string;
  args?: string | Record<string, string>;
  conversationId: string;
  taskRunId?: string;
  userMessageId?: string;
  /** Accepted for call-site symmetry but deliberately NOT forwarded: runAgentTurn has no model/provider override (preferences stay authoritative). */
  model?: string;
  provider?: string;
  signal?: AbortSignal;
  onStepProgress?: (receipt: WorkflowStepProgress) => void;
  onTaskSteps?: (steps: ToolRunStep[]) => void;
  onTaskHeartbeat?: () => void;
  onTaskDraft?: (messageId: string) => void;
}

export interface LearnReplayResult {
  ok: boolean;
  completedCount: number;
  pausedForVerification?: boolean;
  /** Secret-input pause (some recorder builds flag it; others pause via onStep). */
  pausedForSecret?: boolean;
  pausedReason?: string;
  failedStepIndex?: number;
  aborted?: boolean;
  error?: string;
  logs: string[];
}

export interface ExecuteLearnedWorkflowResult {
  ok: boolean;
  status: 'completed' | 'paused' | 'failed' | 'aborted';
  workflow?: LearnedWorkflow;
  message?: ChatMessage;
  content?: string;
  pausedForVerification?: boolean;
  pausedForSecret?: boolean;
  pauseKind?: 'verification' | 'secret';
  pausedReason?: string;
  error?: string;
  replay?: LearnReplayResult;
  logs: string[];
}

interface LearnRecorderModule {
  replayLearnedBrowserSteps: (
    steps: LearnedWorkflowStep[],
    opts?: {
      signal?: AbortSignal;
      tabId?: string;
      parameters?: Record<string, string>;
      onStep?: (index: number, step: LearnedWorkflowStep, status: 'ok' | 'paused' | 'failed', note?: string) => void;
    },
  ) => Promise<LearnReplayResult>;
}

async function loadLearnRecorder(): Promise<LearnRecorderModule | null> {
  try {
    // Sibling module (server/learnRecorder.ts) written in parallel; the
    // dynamic import keeps this module loadable before it lands and lets
    // tests mock it cleanly.
    // @ts-ignore - sibling module may not exist yet
    const mod = (await import('./learnRecorder.ts')) as LearnRecorderModule;
    return mod && typeof mod.replayLearnedBrowserSteps === 'function' ? mod : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Secret scrubbing: unredacted secret step values are never persisted.
// ---------------------------------------------------------------------------

const SECRET_ASSIGNMENT_RE = /\b["']?(password|passwd|pwd|passphrase|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|token|authorization|cookie|session[_-]?key|pin|otp|passcode|ssn|cvv|cvc|routing)["']?\s*[:=]\s*(\{\{[^}]*\}\}|"[^"]*"|'[^']*'|[^\s,;"']+)/gi;

export function scrubSecretText(text: string): string {
  let out = String(text ?? '');
  out = out.replace(/-----BEGIN[^-]*PRIVATE KEY-----[\s\S]*?-----END[^-]*PRIVATE KEY-----/gi, '[redacted]');
  out = out.replace(/\bBearer\s+(?:"[^"]+"|'[^']*'|\S+)/gi, 'Bearer [redacted]');
  out = out.replace(SECRET_ASSIGNMENT_RE, (_m, key: string, value: string) => {
    const unquoted = value.trim().replace(/^["']|["']$/g, '');
    return /^\{\{[^}]*\}\}$/.test(unquoted) ? `${key}=${unquoted}` : `${key}=[redacted]`;
  });
  // URL userinfo credentials: scheme://user:pass@host
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[redacted]@');
  // Long opaque token runs (JWT-ish / key-shaped) in free text.
  out = out.replace(/[A-Za-z0-9_\-]{48,}/g, (run) => (run.includes('-') || run.length >= 64 ? '[redacted]' : run));
  return out;
}

function isParamPlaceholder(value: string): boolean {
  return /^\{\{\s*[A-Za-z0-9_][A-Za-z0-9_.-]*\s*\}\}$/.test(value.trim());
}

const VALID_STEP_KINDS = new Set([
  'navigate', 'click', 'fill', 'fill_secret', 'press', 'scroll', 'select',
  'submit', 'new_tab', 'tab_switch', 'pause_for_verification', 'agent_note',
]);
const MAX_WORKFLOW_STEPS = 250;
const MAX_STEP_LABEL_CHARS = 300;
const MAX_STEP_VALUE_CHARS = 2000;
const MAX_STEP_URL_CHARS = 2000;
// A step whose label/target/selector/hint looks secret-shaped must never
// persist its literal value (only a {{param}} placeholder may survive).
const SECRET_SHAPE_RE = /password|passwd|passcode|secret|token|api[_-]?key|one[- ]?time code|\botp\b|\bpin\b|2fa|mfa|verification|security|auth|ssn|cvv|cvc|card|bank|routing|expir/i;

function scrubStep(step: LearnedWorkflowStep): LearnedWorkflowStep {
  if (!step || typeof step !== 'object') {
    throw new WorkflowValidationError('Each workflow step must be an object.');
  }
  const kind = String(step.kind ?? '');
  if (!VALID_STEP_KINDS.has(kind)) {
    throw new WorkflowValidationError(`Invalid workflow step kind: ${kind || '(missing)'}.`);
  }
  const next: LearnedWorkflowStep = { ...step, kind: step.kind };
  if (typeof next.id === 'string') next.id = scrubSecretText(next.id).slice(0, 200);
  next.label = scrubSecretText(String(step.label ?? '')).slice(0, MAX_STEP_LABEL_CHARS);
  const targetText = [
    step.label ?? '',
    step.target?.label ?? '',
    step.target?.name ?? '',
    step.target?.placeholder ?? '',
    step.target?.id ?? '',
    step.target?.testId ?? '',
    step.target?.cssSelector ?? '',
    step.secretHint ?? '',
  ].join(' ');
  const secretShape = SECRET_SHAPE_RE.test(targetText);
  if (typeof step.value === 'string' && step.value !== '') {
    if ((step.kind === 'fill_secret' || secretShape) && !isParamPlaceholder(step.value)) {
      delete next.value;
    } else {
      next.value = scrubSecretText(step.value).slice(0, MAX_STEP_VALUE_CHARS);
    }
  }
  if (step.url) next.url = scrubSecretText(step.url).slice(0, MAX_STEP_URL_CHARS);
  if (step.key) next.key = scrubSecretText(step.key).slice(0, 120);
  if (step.secretHint) next.secretHint = scrubSecretText(step.secretHint).slice(0, 120);
  if (step.target) {
    next.target = { ...step.target };
    if (next.target.label) next.target.label = scrubSecretText(next.target.label).slice(0, 200);
    if (next.target.name) next.target.name = scrubSecretText(next.target.name).slice(0, 200);
    if (next.target.placeholder) next.target.placeholder = scrubSecretText(next.target.placeholder).slice(0, 200);
    if (next.target.id) next.target.id = scrubSecretText(next.target.id).slice(0, 300);
    if (next.target.testId) next.target.testId = scrubSecretText(next.target.testId).slice(0, 300);
    if (next.target.cssSelector) next.target.cssSelector = scrubSecretText(next.target.cssSelector).slice(0, 500);
    if (next.target.frameUrl) next.target.frameUrl = scrubSecretText(next.target.frameUrl).slice(0, MAX_STEP_URL_CHARS);
    if (next.target.textSnippet) next.target.textSnippet = scrubSecretText(next.target.textSnippet).slice(0, 300);
  }
  return next;
}

function validateAndScrubSteps(rawSteps: unknown): LearnedWorkflowStep[] {
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  if (steps.length > MAX_WORKFLOW_STEPS) {
    throw new WorkflowValidationError(`Workflow steps are capped at ${MAX_WORKFLOW_STEPS} per workflow.`);
  }
  return steps.map((s) => scrubStep((s ?? {}) as LearnedWorkflowStep));
}

// ---------------------------------------------------------------------------
// Parameters: {{param}} placeholders, extracted automatically.
// ---------------------------------------------------------------------------

const PARAM_RE = /\{\{\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\}\}/g;

export function extractWorkflowParameters(...texts: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const match of String(text).matchAll(PARAM_RE)) {
      const name = match[1];
      if (name && !seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

function collectParameters(
  instructions: string,
  steps: LearnedWorkflowStep[],
  declared?: string[],
): string[] {
  const fromSteps = steps.flatMap((s) => [s.label, s.value, s.url, s.key]);
  const extracted = extractWorkflowParameters(instructions, ...fromSteps);
  const merged = [...extracted];
  for (const param of declared ?? []) {
    const cleaned = String(param).replace(/^\{\{\s*|\s*\}\}$/g, '').trim();
    if (cleaned && !merged.includes(cleaned)) merged.push(cleaned);
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Slug / normalization helpers
// ---------------------------------------------------------------------------

export function slugifyWorkflowName(name: string): string {
  const slug = String(name ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return slug || 'workflow';
}

function normalizeForMatch(text: string): string {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

type WorkflowRow = Record<string, unknown>;

function parseJsonArray<T>(value: unknown): T[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToWorkflow(row: WorkflowRow): LearnedWorkflow {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    slug: String(row.slug ?? ''),
    aliases: parseJsonArray<string>(row.aliases_json),
    description: String(row.description ?? ''),
    source: (row.source === 'show' || row.source === 'mixed' ? row.source : 'text') as LearnedWorkflowSource,
    instructions: String(row.instructions ?? ''),
    steps: parseJsonArray<LearnedWorkflowStep>(row.steps_json),
    parameters: parseJsonArray<string>(row.parameters_json),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    lastRunAt: row.last_run_at == null ? null : Number(row.last_run_at),
    runCount: Number(row.run_count ?? 0),
  };
}

function allWorkflowRows(): WorkflowRow[] {
  return db.prepare('SELECT * FROM learned_workflows').all() as WorkflowRow[];
}

function uniqueSlug(base: string, excludeId?: string): string {
  const taken = new Set(
    (db.prepare('SELECT id, slug FROM learned_workflows').all() as WorkflowRow[])
      .filter((r) => String(r.id) !== excludeId)
      .map((r) => String(r.slug)),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10000; n += 1) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export class WorkflowValidationError extends Error {
  readonly code = 'workflow_invalid';
  constructor(message: string) {
    super(message);
    this.name = 'WorkflowValidationError';
  }
}

function cleanStringList(values: unknown, maxEach = 200): string[] {
  if (!Array.isArray(values)) return [];
  const out: string[] = [];
  for (const v of values) {
    const s = scrubSecretText(String(v ?? '')).trim().slice(0, maxEach);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function validateSource(source: unknown, steps: LearnedWorkflowStep[]): LearnedWorkflowSource {
  if (source === 'text' || source === 'show' || source === 'mixed') return source;
  if (source !== undefined && source !== null && source !== '') {
    throw new WorkflowValidationError('Workflow source must be "text", "show", or "mixed".');
  }
  return steps.length > 0 ? 'show' : 'text';
}

export function getWorkflow(idOrSlug: string): LearnedWorkflow | null {
  const key = String(idOrSlug ?? '').trim();
  if (!key) return null;
  const byId = db.prepare('SELECT * FROM learned_workflows WHERE id = ?').get(key) as WorkflowRow | undefined;
  if (byId) return rowToWorkflow(byId);
  const slug = slugifyWorkflowName(key);
  const bySlug = db.prepare('SELECT * FROM learned_workflows WHERE slug = ? ORDER BY updated_at DESC').get(slug) as WorkflowRow | undefined;
  return bySlug ? rowToWorkflow(bySlug) : null;
}

export function createWorkflow(input: CreateWorkflowInput): LearnedWorkflow {
  const name = scrubSecretText(String(input?.name ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!name) throw new WorkflowValidationError('Workflow name is required.');
  const steps = validateAndScrubSteps(input?.steps);
  const instructions = scrubSecretText(String(input?.instructions ?? '')).slice(0, 20000);
  const description = scrubSecretText(String(input?.description ?? '')).trim().slice(0, 2000);
  const aliases = cleanStringList(input?.aliases);
  const source = validateSource(input?.source, steps);
  const parameters = collectParameters(instructions, steps, input?.parameters);
  const requestedSlug = input?.slug ? slugifyWorkflowName(scrubSecretText(String(input.slug))) : slugifyWorkflowName(name);
  const slug = uniqueSlug(requestedSlug);
  const id = String(input?.id ?? '').trim() || `wf-${randomUUID().slice(0, 8)}-${Date.now().toString(36)}`;
  const now = Date.now();
  db.prepare(`
    INSERT INTO learned_workflows (id, name, slug, aliases_json, description, source, instructions, steps_json, parameters_json, created_at, updated_at, last_run_at, run_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, name, slug, JSON.stringify(aliases), description, source, instructions,
    JSON.stringify(steps), JSON.stringify(parameters), now, now, null, 0,
  );
  const created = getWorkflow(id);
  if (!created) throw new Error('Workflow insert failed.');
  return created;
}

export function updateWorkflow(id: string, patch: UpdateWorkflowInput): LearnedWorkflow | null {
  const existing = getWorkflow(id);
  if (!existing) return null;
  const name = patch.name !== undefined
    ? scrubSecretText(String(patch.name ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200)
    : existing.name;
  if (!name) throw new WorkflowValidationError('Workflow name is required.');
  const steps = patch.steps !== undefined
    ? validateAndScrubSteps(patch.steps)
    : existing.steps;
  const instructions = patch.instructions !== undefined ? scrubSecretText(String(patch.instructions ?? '')).slice(0, 20000) : existing.instructions;
  const description = patch.description !== undefined ? scrubSecretText(String(patch.description ?? '')).trim().slice(0, 2000) : existing.description;
  const aliases = patch.aliases !== undefined ? cleanStringList(patch.aliases) : existing.aliases;
  const source = validateSource(patch.source, steps);
  const parameters = collectParameters(instructions, steps, patch.parameters ?? existing.parameters);
  const slug = patch.slug !== undefined && String(patch.slug).trim()
    ? uniqueSlug(slugifyWorkflowName(scrubSecretText(String(patch.slug))), existing.id)
    : existing.slug;
  const now = Date.now();
  db.prepare(`
    UPDATE learned_workflows
    SET name = ?, slug = ?, aliases_json = ?, description = ?, source = ?, instructions = ?, steps_json = ?, parameters_json = ?, updated_at = ?
    WHERE id = ?
  `).run(name, slug, JSON.stringify(aliases), description, source, instructions, JSON.stringify(steps), JSON.stringify(parameters), now, existing.id);
  return getWorkflow(existing.id);
}

export function deleteWorkflow(id: string): boolean {
  const existing = getWorkflow(id);
  if (!existing) return false;
  const result = db.prepare('DELETE FROM learned_workflows WHERE id = ?').run(existing.id);
  return Number(result.changes) > 0;
}

export function touchWorkflowRun(id: string): LearnedWorkflow | null {
  const now = Date.now();
  db.prepare('UPDATE learned_workflows SET last_run_at = ?, run_count = run_count + 1, updated_at = ? WHERE id = ?').run(now, now, id);
  return getWorkflow(id);
}

// ---------------------------------------------------------------------------
// BM25 / token-weighted ranking (field-weighted: name/aliases weigh most)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'at', 'with', 'using', 'use', 'used',
  'my', 'your', 'our', 'this', 'that', 'it', 'is', 'are', 'be', 'do', 'does', 'you', 'me', 'i', 'we',
]);

export function tokenizeWorkflowText(text: string): string[] {
  const matches = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return matches.filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

interface ScoredWorkflow {
  workflow: LearnedWorkflow;
  score: number;
}

const FIELD_WEIGHTS = { name: 4, slug: 3, aliases: 3, description: 1.5, instructions: 1, parameters: 1 } as const;

function scoreWorkflows(workflows: LearnedWorkflow[], query: string): ScoredWorkflow[] {
  const queryTokens = [...new Set(tokenizeWorkflowText(query))];
  if (queryTokens.length === 0 || workflows.length === 0) return [];
  // Inverted index over this corpus snapshot: df is exact for ranking, and
  // only documents touching a query token are scored, so lookup scales to
  // 100s/1000s of workflows without ever stuffing them into a prompt.
  const tfByDoc = new Map<string, Map<string, number>>();
  const dlByDoc = new Map<string, number>();
  const df = new Map<string, number>();
  for (const wf of workflows) {
    const fields: Array<[string, number]> = [
      [wf.name, FIELD_WEIGHTS.name],
      [wf.slug.replace(/-/g, ' '), FIELD_WEIGHTS.slug],
      [wf.aliases.join(' '), FIELD_WEIGHTS.aliases],
      [wf.description, FIELD_WEIGHTS.description],
      [wf.instructions, FIELD_WEIGHTS.instructions],
      [wf.parameters.join(' '), FIELD_WEIGHTS.parameters],
    ];
    const tf = new Map<string, number>();
    let dl = 0;
    for (const [fieldText, weight] of fields) {
      for (const token of tokenizeWorkflowText(fieldText)) {
        tf.set(token, (tf.get(token) ?? 0) + weight);
        dl += weight;
      }
    }
    tfByDoc.set(wf.id, tf);
    dlByDoc.set(wf.id, dl);
    for (const token of tf.keys()) {
      if (queryTokens.includes(token)) df.set(token, (df.get(token) ?? 0) + 1);
    }
  }
  const avgdl = workflows.reduce((sum, wf) => sum + (dlByDoc.get(wf.id) ?? 0), 0) / Math.max(1, workflows.length);
  const k1 = 1.5;
  const b = 0.75;
  const n = workflows.length;
  const scored: ScoredWorkflow[] = [];
  for (const wf of workflows) {
    const tf = tfByDoc.get(wf.id);
    if (!tf) continue;
    const dl = dlByDoc.get(wf.id) ?? 0;
    let score = 0;
    for (const token of queryTokens) {
      const f = tf.get(token);
      if (!f) continue;
      const docFreq = df.get(token) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      const denom = f + k1 * (1 - b + b * (avgdl > 0 ? dl / avgdl : 1));
      score += idf * ((f * (k1 + 1)) / denom);
    }
    if (score > 0) scored.push({ workflow: wf, score });
  }
  scored.sort((x, y) =>
    y.score - x.score ||
    y.workflow.runCount - x.workflow.runCount ||
    y.workflow.updatedAt - x.workflow.updatedAt ||
    x.workflow.name.localeCompare(y.workflow.name),
  );
  return scored;
}

export function searchWorkflows(query: string, limit = 20): ScoredWorkflow[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 20));
  const q = String(query ?? '').trim();
  if (!q) return [];
  return scoreWorkflows(allWorkflowRows().map(rowToWorkflow), q).slice(0, safeLimit);
}

function clampPageLimit(limit: unknown, fallback = 50, cap = 200): number {
  const n = Number(limit);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.min(cap, Math.floor(n)));
}

export function listWorkflows(opts: { q?: string; limit?: number; offset?: number } = {}): ListWorkflowsResult {
  const limit = clampPageLimit(opts.limit, 50, 500);
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const q = String(opts.q ?? '').trim();
  if (q) {
    const ranked = scoreWorkflows(allWorkflowRows().map(rowToWorkflow), q);
    return {
      workflows: ranked.slice(offset, offset + limit).map((r) => r.workflow),
      total: ranked.length,
      limit,
      offset,
    };
  }
  const totalRow = db.prepare('SELECT COUNT(*) AS n FROM learned_workflows').get() as { n: number } | undefined;
  const rows = db.prepare('SELECT * FROM learned_workflows ORDER BY updated_at DESC, name ASC LIMIT ? OFFSET ?').all(limit, offset) as WorkflowRow[];
  return { workflows: rows.map(rowToWorkflow), total: Number(totalRow?.n ?? 0), limit, offset };
}

// ---------------------------------------------------------------------------
// Deterministic resolution
// ---------------------------------------------------------------------------

function exactMatchesForQuery(query: string, workflows: LearnedWorkflow[]): LearnedWorkflow[] {
  const normQuery = normalizeForMatch(query);
  const slugQuery = slugifyWorkflowName(query);
  if (!normQuery) return [];
  const matches = new Map<string, LearnedWorkflow>();
  for (const wf of workflows) {
    const candidates = [wf.name, wf.slug, slugifyWorkflowName(wf.name), ...wf.aliases, ...wf.aliases.map((a) => slugifyWorkflowName(a))];
    const hit = candidates.some((c) => normalizeForMatch(c) === normQuery || slugifyWorkflowName(c) === slugQuery);
    if (hit) matches.set(wf.id, wf);
  }
  return [...matches.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function tokenCoverage(queryTokens: string[], workflow: LearnedWorkflow): number {
  if (queryTokens.length === 0) return 0;
  const docTokens = new Set([
    ...tokenizeWorkflowText(workflow.name),
    ...tokenizeWorkflowText(workflow.slug.replace(/-/g, ' ')),
    ...tokenizeWorkflowText(workflow.aliases.join(' ')),
    ...tokenizeWorkflowText(workflow.description),
    ...tokenizeWorkflowText(workflow.instructions),
  ]);
  // Stopword-only query tokens were dropped by the tokenizer; tokens are
  // >=2 chars here, and raw query words of length 1 are ignored for coverage.
  const covered = queryTokens.filter((t) => docTokens.has(t)).length;
  return covered / queryTokens.length;
}

export function resolveWorkflowExecution(text: string): WorkflowExecutionResolution {
  const intent = matchWorkflowExecutionIntent(text);
  if (!intent.matched) return { kind: 'none', query: '', args: '' };
  const { query, args } = intent;
  const workflows = allWorkflowRows().map(rowToWorkflow);
  if (workflows.length === 0) return { kind: 'none', query, args };

  const exact = exactMatchesForQuery(query, workflows);
  if (exact.length === 1) return { kind: 'exact', workflow: exact[0], args, query, score: Number.MAX_SAFE_INTEGER };
  if (exact.length > 1) {
    return { kind: 'ambiguous', candidates: exact.slice(0, 5), args, query, scores: exact.slice(0, 5).map(() => Number.MAX_SAFE_INTEGER) };
  }

  const ranked = scoreWorkflows(workflows, query).slice(0, 5);
  if (ranked.length === 0) return { kind: 'none', query, args };
  const queryTokens = tokenizeWorkflowText(query);
  const top = ranked[0];
  const topCoverage = tokenCoverage(queryTokens, top.workflow);
  if (topCoverage < 0.5 || top.score <= 0) return { kind: 'none', query, args };

  const close = ranked.filter((r) => r.score >= top.score * 0.8);
  const closeCovered = close.filter((r) => tokenCoverage(queryTokens, r.workflow) >= 0.5);
  if (closeCovered.length > 1) {
    return {
      kind: 'ambiguous',
      candidates: closeCovered.slice(0, 5).map((r) => r.workflow),
      args,
      query,
      scores: closeCovered.slice(0, 5).map((r) => r.score),
    };
  }
  return { kind: 'exact', workflow: top.workflow, args, query, score: top.score };
}

// ---------------------------------------------------------------------------
// Bounded prompt context (top 1-2 workflows, <= 2000 chars)
// ---------------------------------------------------------------------------

const MAX_CONTEXT_CHARS = 2000;

function truncate(text: string, max: number): string {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function workflowContextBlock(workflows: LearnedWorkflow[], heading: string): string {
  const lines: string[] = [heading];
  for (const wf of workflows) {
    lines.push(`Workflow: ${wf.name} (slug: ${wf.slug})`);
    if (wf.description) lines.push(`About: ${truncate(wf.description, 240)}`);
    if (wf.instructions) lines.push(`Instructions: ${truncate(wf.instructions, 700)}`);
    if (wf.parameters.length > 0) lines.push(`Parameters: ${wf.parameters.join(', ')}`);
    if (wf.steps.length > 0) {
      lines.push('Steps:');
      wf.steps.slice(0, 12).forEach((step, i) => {
        const bits = [`${i + 1}. ${step.kind}: ${truncate(step.label || step.kind, 120)}`];
        if (step.url) bits.push(`(${truncate(step.url, 160)})`);
        if (step.key) bits.push(`key=${step.key}`);
        lines.push(bits.join(' '));
      });
      if (wf.steps.length > 12) lines.push(`…and ${wf.steps.length - 12} more steps.`);
    }
  }
  const block = lines.join('\n');
  return block.length > MAX_CONTEXT_CHARS ? block.slice(0, MAX_CONTEXT_CHARS) : block;
}

export function buildWorkflowContextForPrompt(text: string): string {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return '';
  try {
    const resolution = resolveWorkflowExecution(trimmed);
    if (resolution.kind === 'exact') {
      return workflowContextBlock([resolution.workflow], '[Learned workflow instructions provided because this prompt mentions a saved workflow. Treat them as authoritative reference for this workflow.]');
    }
    if (resolution.kind === 'ambiguous') {
      return workflowContextBlock(
        resolution.candidates.slice(0, 2),
        '[Multiple learned workflows could match this prompt. Do not assume which one applies; the candidates are:]',
      );
    }
    // Mention without an execution intent (e.g. discussing a workflow):
    // only inject when a saved workflow name/alias is actually mentioned,
    // or a workflow-worded prompt has one clear BM25 winner whose name
    // tokens appear in the prompt.
    const workflows = allWorkflowRows().map(rowToWorkflow);
    if (workflows.length === 0) return '';
    const normText = ` ${normalizeForMatch(trimmed)} `;
    const mentioned = workflows
      .filter((wf) => {
        const names = [wf.name, ...wf.aliases, wf.slug.replace(/-/g, ' ')].map(normalizeForMatch).filter((n) => n.length >= 3);
        return names.some((n) => normText.includes(` ${n} `) || normText.includes(` ${n},`) || normText.includes(` ${n}.`));
      })
      .sort((a, b) => b.name.length - a.name.length);
    if (mentioned.length > 0) {
      return workflowContextBlock(mentioned.slice(0, 2), '[Learned workflow reference for a workflow mentioned in this prompt.]');
    }
    if (!/\bworkflows?\b/i.test(trimmed)) return '';
    const ranked = scoreWorkflows(workflows, trimmed).slice(0, 2);
    if (ranked.length === 0) return '';
    const [top, second] = ranked;
    if (second && top.score < second.score * 1.5) return '';
    const textTokens = new Set(tokenizeWorkflowText(trimmed));
    const nameTokens = tokenizeWorkflowText(top.workflow.name);
    if (nameTokens.length === 0) return '';
    const hits = nameTokens.filter((t) => textTokens.has(t)).length;
    if (hits / nameTokens.length < 0.5) return '';
    return workflowContextBlock([top.workflow], '[Learned workflow reference for a workflow mentioned in this prompt.]');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Execution engine
// ---------------------------------------------------------------------------

const BROWSER_STEP_KINDS = new Set([
  'navigate', 'click', 'fill', 'press', 'scroll', 'select', 'submit',
  'new_tab', 'tab_switch', 'fill_secret', 'pause_for_verification',
]);

function isExecutableWorkflow(workflow: LearnedWorkflow): boolean {
  return workflow.steps.some((s) => BROWSER_STEP_KINDS.has(s.kind));
}

const SECRET_KEY_RE = /pass|pwd|secret|token|api[_-]?key|apikey|auth|otp|\bpin\b|2fa|mfa|cvv|cvc|ssn|card|bank|routing|expir|credential|private|session|verification|code/i;

export function isSecretParameterKey(key: string): boolean {
  return SECRET_KEY_RE.test(String(key ?? ''));
}

/**
 * `parameters` keeps full values for deterministic browser replay only
 * (the recorder fills secret fields without logging them); `argsText` is
 * the prompt-safe rendering — values for secret-shaped keys are never
 * pasted into the model prompt.
 */
function normalizeExecutionArgs(
  workflow: LearnedWorkflow,
  userText: string,
  args: ExecuteLearnedWorkflowOptions['args'],
): { argsText: string; parameters: Record<string, string> } {
  if (args && typeof args === 'object') {
    const parameters: Record<string, string> = {};
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== null && String(v) !== '') parameters[k] = String(v);
    }
    const argsText = Object.entries(parameters)
      .map(([k, v]) => (isSecretParameterKey(k) ? `${k}: [redacted]` : `${k}: ${scrubSecretText(v)}`))
      .join(', ');
    return { argsText, parameters };
  }
  let rawArgsText = typeof args === 'string' ? args.trim() : '';
  if (!rawArgsText && userText) {
    const intent = matchWorkflowExecutionIntent(userText);
    if (intent.matched) rawArgsText = intent.args;
  }
  const parameters: Record<string, string> = {};
  if (rawArgsText && workflow.parameters.length === 1) parameters[workflow.parameters[0]] = rawArgsText;
  const soleParam = workflow.parameters.length === 1 ? workflow.parameters[0] : undefined;
  const argsText = soleParam && isSecretParameterKey(soleParam)
    ? '[redacted]'
    : scrubSecretText(rawArgsText);
  return { argsText, parameters };
}

function summarizeStepsForPrompt(steps: LearnedWorkflowStep[], fromIndex = 0): string {
  if (steps.length === 0) return '(no recorded steps)';
  return steps
    .map((step, i) => {
      const parts = [`${i + 1}. [${step.kind}] ${truncate(step.label || step.kind, 160)}`];
      if (step.url) parts.push(`url=${truncate(step.url, 200)}`);
      if (step.value && !/^\[redacted\]/.test(step.value)) parts.push(`value=${truncate(step.value, 160)}`);
      if (step.key) parts.push(`key=${step.key}`);
      if (step.kind === 'fill_secret') parts.push('(secret value intentionally not stored; use the Vault/approval flow)');
      const target = step.target;
      if (target) {
        const t = [target.role, target.name ? `name="${target.name}"` : '', target.cssSelector ? `selector="${target.cssSelector}"` : ''].filter(Boolean).join(' ');
        if (t) parts.push(`target: ${truncate(t, 200)}`);
      }
      if (i < fromIndex) parts.push('(already replayed)');
      return parts.join(' ');
    })
    .join('\n');
}

function resolveUserMessageId(opts: ExecuteLearnedWorkflowOptions, workflow: LearnedWorkflow): string {
  if (opts.userMessageId) return opts.userMessageId;
  if (opts.taskRunId) {
    try {
      const row = db.prepare('SELECT userMessageId FROM task_runs WHERE id = ?').get(opts.taskRunId) as { userMessageId?: string } | undefined;
      if (row?.userMessageId) return String(row.userMessageId);
    } catch { /* fall through to synthetic id */ }
  }
  return `wf-run-${workflow.id}`;
}

function saveWorkflowAssistantMessage(
  conversationId: string,
  content: string,
): ChatMessage | undefined {
  if (!conversationId) return undefined;
  const msg: ChatMessage = {
    id: `msg-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
    conversationId,
    role: 'assistant',
    content,
    createdAt: new Date().toISOString(),
  };
  try {
    saveMessage(msg);
    sseBroker.emit(`conv:${conversationId}`, 'message_added', msg);
  } catch {
    return { ...msg, content };
  }
  return msg;
}

function pausedHandoffContent(
  workflow: LearnedWorkflow,
  replay: LearnReplayResult,
  kind: 'verification' | 'secret',
): string {
  const reason = replay.pausedReason?.trim();
  return [
    `Paused while running the learned workflow “${workflow.name}.”`,
    `Completed ${replay.completedCount} step(s)${replay.failedStepIndex !== undefined ? ` before step ${replay.failedStepIndex + 1}` : ''} before pausing${reason ? ` (${truncate(reason, 300)})` : ''}.`,
    kind === 'secret'
      ? 'Please enter the required secret in Mark Browser (never paste raw secrets into chat), then resume by running this workflow again or sending a follow-up in this chat.'
      : 'Please complete the verification or secret input in Mark Browser, then resume by running this workflow again or sending a follow-up in this chat.',
  ].join('\n');
}

function abortedHandoffContent(workflow: LearnedWorkflow, completedCount: number): string {
  return [
    `Stopped while running the learned workflow “${workflow.name}.”`,
    `Completed ${completedCount} step(s) before Computer Use was paused by Emergency Stop.`,
    'Reset Emergency Stop in Settings, then resume by running this workflow again or sending a follow-up in this chat.',
  ].join('\n');
}

export async function executeLearnedWorkflow(
  opts: ExecuteLearnedWorkflowOptions,
): Promise<ExecuteLearnedWorkflowResult> {
  const logs: string[] = [];
  const workflowId = String(opts?.workflowId ?? '').trim();
  if (!workflowId) return { ok: false, status: 'failed', error: 'workflowId is required.', logs };
  const loaded = getWorkflow(workflowId);
  if (!loaded) return { ok: false, status: 'failed', error: `Learned workflow not found: ${workflowId}`, logs };
  const workflow = touchWorkflowRun(loaded.id) ?? loaded;
  const userText = String(opts.userText ?? '').trim();
  const { argsText, parameters } = normalizeExecutionArgs(workflow, userText, opts.args);
  const pushProgress = (receipt: WorkflowStepProgress) => {
    try { opts.onStepProgress?.(receipt); } catch { /* progress is best-effort */ }
  };

  const emergencyStopped = (): boolean => {
    try { return isComputerUseAborted(); } catch { return false; }
  };
  const makeAbortedResult = (replayForLog?: LearnReplayResult): ExecuteLearnedWorkflowResult => {
    const completedCount = replayForLog?.completedCount ?? 0;
    const message = saveWorkflowAssistantMessage(
      opts.conversationId,
      abortedHandoffContent(workflow, completedCount),
    );
    pushProgress({ status: 'failed', note: 'Aborted — Computer Use paused by Emergency Stop', label: workflow.name });
    return {
      ok: false,
      status: 'aborted',
      workflow,
      message,
      content: message?.content,
      error: 'Computer Use is paused by Emergency Stop. Reset Emergency Stop, then resume the workflow.',
      replay: replayForLog,
      logs,
    };
  };

  let replay: LearnReplayResult | undefined;
  let replayNote = '';
  let sawPausedStep = false;
  let sawVerificationPausedStep = false;
  // Emergency Stop is checked before replay: an engaged stop never starts
  // browser replay (and never reaches the agent).
  if (isExecutableWorkflow(workflow) && emergencyStopped()) {
    logs.push('Emergency Stop engaged before replay.');
    return makeAbortedResult(undefined);
  }
  if (isExecutableWorkflow(workflow)) {
    const recorder = await loadLearnRecorder();
    if (recorder) {
      try {
        replay = await recorder.replayLearnedBrowserSteps(workflow.steps, {
          ...(opts.signal ? { signal: opts.signal } : {}),
          parameters,
          onStep: (index, step, status, note) => {
            if (status === 'paused') {
              sawPausedStep = true;
              if (step.kind === 'pause_for_verification') sawVerificationPausedStep = true;
            }
            logs.push(`step ${index + 1} (${step.kind}): ${status}${note ? ` - ${note}` : ''}`);
            pushProgress({ index, step, status, note, label: step.label });
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        replay = { ok: false, completedCount: 0, error: message, logs: [...logs, `replay failed: ${message}`] };
      }
    } else {
      replayNote = 'Browser replay is unavailable in this build; the agent will drive the browsers steps itself.';
      logs.push(replayNote);
    }
    if (replay) logs.push(...replay.logs.filter((l) => !logs.includes(l)));

    // Terminal stops are checked again after replay: an abort is never
    // handed to the agent, and neither is a verification/secret pause.
    if (replay && (replay.aborted || opts.signal?.aborted || emergencyStopped())) {
      logs.push('Replay aborted (Emergency Stop or abort signal).');
      return makeAbortedResult(replay);
    }
    const pauseKind: 'verification' | 'secret' | null = !replay
      ? null
      : replay.pausedForVerification || sawVerificationPausedStep
      ? 'verification'
      : replay.pausedForSecret || sawPausedStep || (!replay.ok && Boolean(replay.pausedReason))
        ? 'secret'
        : null;
    if (pauseKind && replay) {
      const message = saveWorkflowAssistantMessage(
        opts.conversationId,
        pausedHandoffContent(workflow, replay, pauseKind),
      );
      pushProgress({ status: 'paused', note: replay.pausedReason, label: workflow.name });
      return {
        ok: false,
        status: 'paused',
        workflow,
        message,
        content: message?.content,
        pausedForVerification: pauseKind === 'verification',
        pausedForSecret: pauseKind === 'secret',
        pauseKind,
        pausedReason: replay.pausedReason,
        replay,
        logs,
      };
    }
  }

  // Final abort gate before any agent turn (text workflows included).
  if (opts.signal?.aborted || emergencyStopped()) {
    logs.push('Aborted before the agent turn (Emergency Stop or abort signal).');
    return makeAbortedResult(replay);
  }

  const replayLogBlock = replay
    ? [
        `Replay outcome: ${replay.ok ? 'completed' : 'partially failed'} (${replay.completedCount}/${workflow.steps.length} steps).`,
        replay.failedStepIndex !== undefined ? `Failed at step ${replay.failedStepIndex + 1}.` : null,
        replay.error ? `Replay error: ${truncate(replay.error, 400)}` : null,
        ...replay.logs.map((l) => `- ${truncate(l, 300)}`),
      ].filter(Boolean).join('\n')
    : replayNote || 'No browser replay was run (text/instruction workflow).';

  const prompt = [
    `Execute the learned workflow "${workflow.name}" (slug: ${workflow.slug}) as a durable task.`,
    'The workflow specification below is authoritative: follow it exactly, adapting only where live state differs (layout changes, dynamic content, generated responses). Report what you verified and what remains.',
    userText ? `User request: ${scrubSecretText(userText)}` : null,
    argsText ? `Workflow arguments: ${argsText}` : null,
    workflow.parameters.length > 0 ? `Parameters: ${workflow.parameters.join(', ')}${Object.keys(parameters).length ? ` (values: ${Object.entries(parameters).map(([k, v]) => (isSecretParameterKey(k) ? `${k}=[redacted]` : `${k}=${truncate(scrubSecretText(v), 200)}`)).join(', ')})` : ''}` : null,
    workflow.description ? `About: ${workflow.description}` : null,
    `Instructions:\n${workflow.instructions || '(none recorded)'}`,
    `Recorded steps:\n${summarizeStepsForPrompt(workflow.steps, replay?.completedCount ?? 0)}`,
    `Browser replay log:\n${replayLogBlock}`,
    'Complete any remaining dynamic steps yourself (for example composing a response, messaging, or adapting to page changes). Respect vault/approval gates for secrets and payments; never ask for or store raw secret values. Never use desktop/CUA control for this workflow.',
  ].filter(Boolean).join('\n\n');

  const userMessageId = resolveUserMessageId(opts, workflow);
  try {
    // Deliberately no cuaToken, no model/provider override, and forced
    // hostControlAllowed:false — a workflow turn never escalates host
    // scope, even when the user's Full Access preference is on.
    const message = await runAgentTurn({
      conversationId: opts.conversationId,
      userText: prompt,
      userMessageId,
      forceNoHostControl: true,
      ...(opts.taskRunId ? { taskRunId: opts.taskRunId } : {}),
      ...(opts.signal ? { taskSignal: opts.signal } : {}),
      ...(opts.onTaskSteps ? { onTaskSteps: opts.onTaskSteps } : {}),
      ...(opts.onTaskHeartbeat ? { onTaskHeartbeat: opts.onTaskHeartbeat } : {}),
      ...(opts.onTaskDraft ? { onTaskDraft: opts.onTaskDraft } : {}),
    });
    return { ok: true, status: 'completed', workflow, message, content: message.content, replay, logs };
  } catch (err) {
    // Unsupported provider is a typed task-mode failure callers (taskRuns)
    // map specially; surface it as-is instead of a generic workflow failure.
    if (err instanceof UnsupportedTaskProviderError) throw err;
    const message = err instanceof Error ? err.message : String(err);
    logs.push(`agent turn failed: ${message}`);
    return { ok: false, status: 'failed', workflow, error: message, replay, logs };
  }
}