import type { Express } from 'express';
import { isNoMsgResponse } from './markCapabilities.ts';
import { containsSensitiveMemory } from './memoryEngine.ts';

/**
 * Paced multi-step follow-ups — Mark's movie-ticket -> parking -> QR primitive.
 *
 * A chain is an ordered queue of prompts pinned to one conversation. Steps run
 * strictly in schedule order: only the earliest non-terminal step of a chain is
 * runnable, and only once its dueAt has passed, so a later step can never pile
 * on top of (or jump ahead of) an earlier one. Each tick runs at most ONE step
 * per chain.
 *
 * Silence protocol: a step whose reply is NO_MSG (isNoMsgResponse) is marked
 * 'suppressed' and the chain moves on next tick. With an injected runTurn the
 * reply was never persisted, so there is nothing to delete. The default
 * runTurn (dynamic ./agent.ts) mirrors runScheduledTaskWithSilence: it passes
 * suppressIfNoMsg and deletes the saved NO_MSG message itself.
 *
 * Failure protocol: a throwing runTurn marks the step 'failed', records the
 * error, and halts the chain (later steps stay pending but blocked).
 */

export type PacedStepStatus = 'pending' | 'running' | 'done' | 'suppressed' | 'failed';

export interface PacedStep {
  id: string;
  chainId: string;
  label: string;
  prompt: string;
  dueAt: string;
  status: PacedStepStatus;
  messageId?: string;
  error?: string;
  ranAt?: string;
}

export interface PacedChain {
  id: string;
  conversationId: string;
  title: string;
  steps: PacedStep[];
  createdAt: string;
  halted?: boolean;
  haltedReason?: string;
  cancelled?: boolean;
}

export interface PacedStore {
  load(): PacedChain[];
  save(chains: PacedChain[]): void;
}

export interface PacedKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export const MAX_PACED_STEPS = 8;
export const MAX_PACED_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_PACED_STAGGER_MS = 60_000;
export const PACED_KV_KEY = 'pacedFollowUps';

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** In-memory PacedStore (default). Deep-copies on load/save so callers cannot mutate stored state by aliasing. */
export function createInMemoryPacedStore(initial: PacedChain[] = []): PacedStore {
  let chains = structuredClone(initial);
  return {
    load: () => structuredClone(chains),
    save: (next) => {
      chains = structuredClone(next);
    },
  };
}

/**
 * KV-backed PacedStore over any {get,set} port (e.g. db.ts kv_store).
 * Note db.ts getKv/setKv are not exported, so the integrator wires this port
 * from the exported db handle; see the integration snippet in the PR notes.
 */
export function createKvPacedStore(kv: PacedKv, key: string = PACED_KV_KEY): PacedStore {
  return {
    load: () => {
      const raw = kv.get(key);
      return Array.isArray(raw) ? (raw as PacedChain[]) : [];
    },
    save: (chains) => kv.set(key, chains),
  };
}

export interface PacedStepInput {
  label?: string;
  prompt: string;
  delayMs?: number;
  dueAt?: string;
}

export interface SchedulePacedStepsInput {
  conversationId: string;
  title?: string;
  steps: PacedStepInput[];
  store: PacedStore;
  now?: Date;
}

function resolveStepDueMs(
  step: PacedStepInput,
  index: number,
  nowMs: number,
  prevDueMs: number,
): number {
  if (step.dueAt != null) {
    const parsed = new Date(step.dueAt).getTime();
    if (!Number.isFinite(parsed)) {
      throw new Error(`Step ${index + 1} has an invalid dueAt: "${step.dueAt}"`);
    }
    return parsed;
  }
  if (step.delayMs != null) {
    if (!Number.isFinite(step.delayMs) || step.delayMs < 0) {
      throw new Error(`Step ${index + 1} delayMs must be a finite number >= 0`);
    }
    return nowMs + step.delayMs;
  }
  return index === 0 ? nowMs : prevDueMs + DEFAULT_PACED_STAGGER_MS;
}

/**
 * Create a paced chain. First unspecified step is due immediately (stagger 0);
 * later unspecified steps stagger DEFAULT_PACED_STAGGER_MS after the previous
 * step's dueAt. Explicit dueAt wins over delayMs when both are given.
 * Throws Error on validation failure (HTTP layer maps this to 400).
 */
export function schedulePacedSteps(input: SchedulePacedStepsInput): PacedChain {
  const nowMs = (input.now ?? new Date()).getTime();
  if (!input.conversationId?.trim()) throw new Error('conversationId is required');
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new Error('steps must be a non-empty array');
  }
  if (input.steps.length > MAX_PACED_STEPS) {
    throw new Error(`steps must contain at most ${MAX_PACED_STEPS} steps`);
  }

  const chainId = uid('paced');
  let prevDueMs = nowMs;
  const steps: PacedStep[] = input.steps.map((raw, index) => {
    const prompt = typeof raw?.prompt === 'string' ? raw.prompt.trim() : '';
    if (!prompt) throw new Error(`Step ${index + 1} prompt is required`);
    const label =
      typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : prompt.slice(0, 60);
    if (containsSensitiveMemory(prompt) || containsSensitiveMemory(label)) {
      throw new Error(`Step ${index + 1} contains sensitive content and cannot be scheduled`);
    }
    const dueMs = resolveStepDueMs(raw, index, nowMs, prevDueMs);
    prevDueMs = dueMs;
    if (dueMs - nowMs > MAX_PACED_HORIZON_MS) {
      throw new Error(`Step ${index + 1} is beyond the ${MAX_PACED_HORIZON_MS / 86400000}-day scheduling horizon`);
    }
    return {
      id: uid('paced-step'),
      chainId,
      label,
      prompt,
      dueAt: new Date(dueMs).toISOString(),
      status: 'pending' as const,
    };
  });

  const chain: PacedChain = {
    id: chainId,
    conversationId: input.conversationId.trim(),
    title: input.title?.trim() || steps[0].label,
    steps,
    createdAt: new Date(nowMs).toISOString(),
  };
  const chains = input.store.load();
  chains.push(chain);
  input.store.save(chains);
  return chain;
}

export interface PacedTurnRequest {
  conversationId: string;
  userText: string;
}

export interface PacedTurnResult {
  id?: string;
  messageId?: string;
  content?: string | null;
}

export type PacedRunTurn = (req: PacedTurnRequest) => Promise<PacedTurnResult | string>;

export interface PacedRunOutcome {
  chainId: string;
  stepId: string;
  status: 'done' | 'suppressed' | 'failed';
  messageId?: string;
  error?: string;
}

export interface PacedRunSummary {
  outcomes: PacedRunOutcome[];
  chains: PacedChain[];
  ranAt: string;
}

/**
 * Default turn runner: dynamically imports ./agent.ts (avoids a static
 * paced -> agent -> markCapabilities cycle at module load) and mirrors
 * runScheduledTaskWithSilence, including deleting a suppressed NO_MSG reply.
 */
async function defaultRunTurn(req: PacedTurnRequest): Promise<PacedTurnResult> {
  const [{ runAgentTurn }, { deleteMessage }] = await Promise.all([
    import('./agent.ts'),
    import('./db.ts'),
  ]);
  const msg = await runAgentTurn({
    conversationId: req.conversationId,
    userText: req.userText,
    userMessageId: uid('paced'),
    suppressIfNoMsg: true,
  });
  if (isNoMsgResponse(msg.content)) deleteMessage(msg.id);
  return { id: msg.id, messageId: msg.id, content: msg.content };
}

/**
 * Run at most one due step per chain. Saves after the 'running' transition and
 * again after each step's outcome. A missing/empty reply content counts as
 * NO_MSG (isNoMsgResponse semantics), so injected runners should return content.
 */
export async function runDuePacedFollowUps(opts: {
  store: PacedStore;
  runTurn?: PacedRunTurn;
  now?: Date;
}): Promise<PacedRunSummary> {
  const runTurn = opts.runTurn ?? defaultRunTurn;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const candidates = opts.store.load();
  const outcomes: PacedRunOutcome[] = [];

  for (const candidate of candidates) {
    const due = candidate.steps.find((s) => s.status === 'pending' || s.status === 'running');
    if (!due || due.status !== 'pending' || !(Date.parse(due.dueAt) <= nowMs)) continue;
    // A different tick may have claimed this step while we awaited an earlier chain.
    const chains = opts.store.load();
    const chain = chains.find((c) => c.id === candidate.id);
    if (!chain || chain.halted || chain.cancelled) continue;
    const head = chain.steps.find((s) => s.id === due.id);
    if (!head || head.status !== 'pending') continue;
    head.status = 'running';
    opts.store.save(chains);
    try {
      const result = await runTurn({ conversationId: chain.conversationId, userText: head.prompt });
      const normalized: PacedTurnResult = typeof result === 'string' ? { content: result } : result ?? {};
      if (isNoMsgResponse(normalized.content)) {
        head.status = 'suppressed';
      } else {
        head.status = 'done';
        head.messageId = normalized.messageId ?? normalized.id;
      }
    } catch (err) {
      head.status = 'failed';
      head.error = err instanceof Error ? err.message : String(err);
    }
    head.ranAt = now.toISOString();
    outcomes.push({
      chainId: chain.id, stepId: head.id, status: head.status,
      ...(head.messageId ? { messageId: head.messageId } : {}),
      ...(head.error ? { error: head.error } : {}),
    });
    // Only settle the claimed step. Retain cancellations, newly scheduled
    // chains and other ticks' receipts committed while the model was running.
    const latest = opts.store.load();
    const current = latest.find((c) => c.id === chain.id);
    const step = current?.steps.find((s) => s.id === head.id);
    if (!current || step?.status !== 'running') continue;
    Object.assign(step, head);
    if (head.status === 'failed') {
      current.halted = true;
      current.haltedReason = head.error;
    }
    opts.store.save(latest);
  }

  return { outcomes, chains: opts.store.load(), ranAt: now.toISOString() };
}

/** Cancel a chain: pending steps stay pending but the chain never runs again. Returns null if unknown. */
export function cancelPacedChain(chainId: string, store: PacedStore): PacedChain | null {
  const chains = store.load();
  const chain = chains.find((c) => c.id === chainId);
  if (!chain) return null;
  chain.cancelled = true;
  chain.halted = true;
  store.save(chains);
  return chain;
}

export function listPacedChains(
  store: PacedStore,
  opts?: { conversationId?: string },
): PacedChain[] {
  const chains = store.load();
  return opts?.conversationId ? chains.filter((c) => c.conversationId === opts.conversationId) : chains;
}

export interface PacedFollowUpDeps {
  store?: PacedStore;
  runTurn?: PacedRunTurn;
  now?: () => Date;
}

/**
 * HTTP surface. run-due honestly returns 501 when no runTurn was injected
 * (central integration decides whether to wire the agent-backed default).
 * Returns the store in use so the scheduler tick can share it.
 */
export function registerPacedFollowUps(app: Express, deps: PacedFollowUpDeps = {}): PacedStore {
  const store = deps.store ?? createInMemoryPacedStore();
  const now = () => deps.now?.() ?? new Date();

  app.post('/api/paced-followups/schedule', (req, res) => {
    const body = (req.body ?? {}) as {
      conversationId?: string;
      title?: string;
      steps?: PacedStepInput[];
    };
    try {
      const chain = schedulePacedSteps({
        conversationId: body.conversationId ?? '',
        title: body.title,
        steps: body.steps ?? [],
        store,
        now: now(),
      });
      res.status(201).json({ chain });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/paced-followups/run-due', async (_req, res) => {
    if (!deps.runTurn) {
      res.status(501).json({
        error:
          'Paced follow-up runner not configured: registerPacedFollowUps was called without a runTurn.',
      });
      return;
    }
    try {
      const summary = await runDuePacedFollowUps({ store, runTurn: deps.runTurn, now: now() });
      res.json(summary);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/paced-followups', (req, res) => {
    const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined;
    res.json({ chains: listPacedChains(store, { conversationId }) });
  });

  app.post('/api/paced-followups/:id/cancel', (req, res) => {
    const chain = cancelPacedChain(req.params.id, store);
    if (!chain) {
      res.status(404).json({ error: 'Paced chain not found' });
      return;
    }
    res.json({ chain });
  });

  return store;
}
