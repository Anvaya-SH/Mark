import { containsSensitiveMemory } from './memoryEngine.ts';

/**
 * Persistent goals + open loops (audit §4.2 / §5 item 6).
 *
 * A goal is a cross-day object ("thing Mark is working toward for the
 * user") with a state, a next step, source evidence and a heartbeat.
 * An open loop is a smaller derived/manual item, persisted at
 * message-save/merge time instead of being re-derived by scanning
 * message presentations on every proactive scan
 * (proactiveActions.deriveOpenItems).
 *
 * Pure/injectable core: no model, network or real-db access in this
 * module. Time is injected via nowIso; persistence sits behind the
 * in-memory and {get,set} KV store ports (pacedFollowUps pattern).
 * All returned objects are structuredClone deep copies.
 */

export type GoalState = 'active' | 'blocked' | 'done' | 'dropped';
export type LoopState = 'open' | 'done' | 'dropped';

export interface Goal {
  id: string;
  title: string;
  state: GoalState;
  nextStep?: string;
  sourceEvidence?: string;
  createdAt: string;
  updatedAt: string;
  lastHeartbeatAt?: string;
}

export interface OpenLoop {
  id: string;
  title: string;
  conversationId?: string;
  state: LoopState;
  source: 'turn' | 'dream' | 'manual';
  createdAt: string;
  updatedAt: string;
}

export interface StructuralMessage {
  id: string;
  conversationId?: string;
  presentation?: {
    actionItems?: { title: string; done?: boolean }[];
    timeline?: { title: string; status?: string }[];
  } | null;
}

export interface GoalsKv {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
}

export interface GoalsStore {
  listGoals(): Goal[];
  upsertGoal(input: {
    title: string;
    state?: GoalState;
    nextStep?: string;
    sourceEvidence?: string;
    nowIso?: string;
  }): Goal;
  setGoalState(id: string, state: GoalState, nowIso?: string): Goal | null;
  heartbeatGoal(id: string, nowIso?: string): Goal | null;
  listLoops(state?: LoopState): OpenLoop[];
  upsertLoop(input: {
    title: string;
    conversationId?: string;
    state?: LoopState;
    source?: OpenLoop['source'];
    nowIso?: string;
  }): OpenLoop;
  setLoopState(id: string, state: LoopState, nowIso?: string): OpenLoop | null;
  mergeDerivedLoops(
    messages: StructuralMessage[],
    nowIso?: string,
  ): { added: number; updated: number };
}

export const MAX_GOAL_TITLE_LENGTH = 160;
export const GOALS_KV_KEY = 'goalsStoreV1';

const GOAL_STATES: ReadonlySet<GoalState> = new Set(['active', 'blocked', 'done', 'dropped']);
const LOOP_STATES: ReadonlySet<LoopState> = new Set(['open', 'done', 'dropped']);
const LOOP_SOURCES: ReadonlySet<OpenLoop['source']> = new Set(['turn', 'dream', 'manual']);

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return prefix + '-' + Date.now().toString(36) + '-' + uidCounter.toString(36) + '-' + Math.random().toString(36).slice(2, 7);
}

function resolveNowIso(nowIso?: string): string {
  return typeof nowIso === 'string' && nowIso.trim() ? nowIso.trim() : new Date().toISOString();
}

/** NFKC, lowercase, hyphen/underscore runs to spaces, collapse whitespace, trim, strip trailing punctuation. */
export function normalizeGoalTitle(title: string): string {
  if (typeof title !== 'string') return '';
  return title
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?,;:]+$/u, '')
    .trim();
}

function usableTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_GOAL_TITLE_LENGTH) return null;
  if (!normalizeGoalTitle(trimmed)) return null;
  if (containsSensitiveMemory(trimmed)) return null;
  return trimmed;
}

function assertUsableTitle(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || !normalizeGoalTitle(trimmed)) throw new Error('title is required');
  if (trimmed.length > MAX_GOAL_TITLE_LENGTH) {
    throw new Error('title must be at most ' + MAX_GOAL_TITLE_LENGTH + ' characters');
  }
  if (containsSensitiveMemory(trimmed)) {
    throw new Error('title contains sensitive content');
  }
  return trimmed;
}

function trimmedOrUndefined(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function assertGoalState(state: GoalState): GoalState {
  if (!GOAL_STATES.has(state)) throw new Error('Invalid goal state: ' + String(state));
  return state;
}

function assertLoopState(state: LoopState): LoopState {
  if (!LOOP_STATES.has(state)) throw new Error('Invalid loop state: ' + String(state));
  return state;
}

/**
 * Pure derivation of open loops from structural messages, mirroring
 * proactiveActions.deriveOpenItems but retaining done state:
 * actionItems done => done else open; timeline status 'done' => done
 * else open. Last occurrence wins per normalized title. Empty,
 * over-160-char and sensitive titles are skipped.
 */
export function deriveOpenLoops(
  messages: StructuralMessage[],
): Array<{ title: string; conversationId?: string; state: LoopState }> {
  if (!Array.isArray(messages)) return [];
  const byNormalized = new Map<
    string,
    { title: string; conversationId?: string; state: LoopState }
  >();

  const consider = (rawTitle: unknown, state: LoopState, conversationId?: string) => {
    const title = usableTitle(rawTitle);
    if (!title) return;
    const conv = trimmedOrUndefined(conversationId);
    byNormalized.set(normalizeGoalTitle(title), {
      title,
      ...(conv ? { conversationId: conv } : {}),
      state,
    });
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const presentation = msg.presentation;
    if (!presentation) continue;
    for (const item of presentation.actionItems ?? []) {
      if (!item || typeof item !== 'object') continue;
      consider(item.title, item.done ? 'done' : 'open', msg.conversationId);
    }
    for (const item of presentation.timeline ?? []) {
      if (!item || typeof item !== 'object') continue;
      const status = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
      consider(item.title, status === 'done' ? 'done' : 'open', msg.conversationId);
    }
  }

  return [...byNormalized.values()].map((entry) => ({ ...entry }));
}

interface PersistedGoalsState {
  goals: Goal[];
  loops: OpenLoop[];
}

function sanitizeGoalState(value: unknown): GoalState {
  return typeof value === 'string' && GOAL_STATES.has(value as GoalState)
    ? (value as GoalState)
    : 'active';
}

function sanitizeLoopState(value: unknown): LoopState {
  return typeof value === 'string' && LOOP_STATES.has(value as LoopState)
    ? (value as LoopState)
    : 'open';
}

function sanitizeLoopSource(value: unknown): OpenLoop['source'] {
  return typeof value === 'string' && LOOP_SOURCES.has(value as OpenLoop['source'])
    ? (value as OpenLoop['source'])
    : 'manual';
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Rebuild persisted state with valid states/sources and ONE entry per
 * normalized title (first wins — upsertGoal/upsertLoop address entries by
 * normalized title, so duplicates would shadow each other in lists).
 * Blank-title entries are dropped; unknown states coerce to the open/active
 * default rather than leaking an unrecognised state to consumers.
 */
function normalizePersisted(raw: unknown): PersistedGoalsState {
  if (!raw || typeof raw !== 'object') return { goals: [], loops: [] };
  const record = raw as { goals?: unknown; loops?: unknown };
  const goals: Goal[] = [];
  const seenGoalTitles = new Set<string>();
  if (Array.isArray(record.goals)) {
    for (const entry of record.goals) {
      if (!entry || typeof entry !== 'object') continue;
      const g = entry as Record<string, unknown>;
      const id = typeof g.id === 'string' && g.id.trim() ? g.id : null;
      const title = typeof g.title === 'string' && g.title.trim() ? g.title.trim() : null;
      if (!id || !title) continue;
      const key = normalizeGoalTitle(title);
      if (!key || seenGoalTitles.has(key)) continue;
      seenGoalTitles.add(key);
      const goal: Goal = {
        id,
        title,
        state: sanitizeGoalState(g.state),
        createdAt:
          typeof g.createdAt === 'string' && Number.isFinite(Date.parse(g.createdAt))
            ? g.createdAt
            : new Date(0).toISOString(),
        updatedAt:
          typeof g.updatedAt === 'string' && Number.isFinite(Date.parse(g.updatedAt))
            ? g.updatedAt
            : new Date(0).toISOString(),
      };
      const nextStep = optionalTrimmedString(g.nextStep);
      if (nextStep) goal.nextStep = nextStep;
      const sourceEvidence = optionalTrimmedString(g.sourceEvidence);
      if (sourceEvidence) goal.sourceEvidence = sourceEvidence;
      const lastHeartbeatAt = optionalTrimmedString(g.lastHeartbeatAt);
      if (lastHeartbeatAt) goal.lastHeartbeatAt = lastHeartbeatAt;
      goals.push(goal);
    }
  }
  const loops: OpenLoop[] = [];
  const seenLoopTitles = new Set<string>();
  if (Array.isArray(record.loops)) {
    for (const entry of record.loops) {
      if (!entry || typeof entry !== 'object') continue;
      const l = entry as Record<string, unknown>;
      const id = typeof l.id === 'string' && l.id.trim() ? l.id : null;
      const title = typeof l.title === 'string' && l.title.trim() ? l.title.trim() : null;
      if (!id || !title) continue;
      const key = normalizeGoalTitle(title);
      if (!key || seenLoopTitles.has(key)) continue;
      seenLoopTitles.add(key);
      const loop: OpenLoop = {
        id,
        title,
        state: sanitizeLoopState(l.state),
        source: sanitizeLoopSource(l.source),
        createdAt:
          typeof l.createdAt === 'string' && Number.isFinite(Date.parse(l.createdAt))
            ? l.createdAt
            : new Date(0).toISOString(),
        updatedAt:
          typeof l.updatedAt === 'string' && Number.isFinite(Date.parse(l.updatedAt))
            ? l.updatedAt
            : new Date(0).toISOString(),
      };
      const conversationId = optionalTrimmedString(l.conversationId);
      if (conversationId) loop.conversationId = conversationId;
      loops.push(loop);
    }
  }
  return structuredClone({ goals, loops });
}

function createGoalsStore(
  load: () => PersistedGoalsState,
  save: (state: PersistedGoalsState) => void,
): GoalsStore {
  const findGoalIndex = (state: PersistedGoalsState, normalized: string) =>
    state.goals.findIndex((g) => normalizeGoalTitle(g.title) === normalized);
  const findLoopIndex = (state: PersistedGoalsState, normalized: string) =>
    state.loops.findIndex((l) => normalizeGoalTitle(l.title) === normalized);

  return {
    listGoals(): Goal[] {
      return structuredClone(load().goals);
    },

    upsertGoal(input): Goal {
      const title = assertUsableTitle(input?.title);
      const now = resolveNowIso(input.nowIso);
      const state = load();
      const index = findGoalIndex(state, normalizeGoalTitle(title));
      if (index >= 0) {
        const existing = state.goals[index];
        existing.title = title;
        if (input.state !== undefined) existing.state = assertGoalState(input.state);
        if (input.nextStep !== undefined) {
          const nextStep = trimmedOrUndefined(input.nextStep);
          if (nextStep) existing.nextStep = nextStep;
          else delete existing.nextStep;
        }
        if (input.sourceEvidence !== undefined) {
          const sourceEvidence = trimmedOrUndefined(input.sourceEvidence);
          if (sourceEvidence) existing.sourceEvidence = sourceEvidence;
          else delete existing.sourceEvidence;
        }
        existing.updatedAt = now;
        save(state);
        return structuredClone(existing);
      }
      const nextStep = trimmedOrUndefined(input.nextStep);
      const sourceEvidence = trimmedOrUndefined(input.sourceEvidence);
      const goal: Goal = {
        id: uid('goal'),
        title,
        state: input.state !== undefined ? assertGoalState(input.state) : 'active',
        ...(nextStep ? { nextStep } : {}),
        ...(sourceEvidence ? { sourceEvidence } : {}),
        createdAt: now,
        updatedAt: now,
      };
      state.goals.push(goal);
      save(state);
      return structuredClone(goal);
    },

    setGoalState(id, goalState, nowIso): Goal | null {
      assertGoalState(goalState);
      const state = load();
      const goal = state.goals.find((g) => g.id === id);
      if (!goal) return null;
      goal.state = goalState;
      goal.updatedAt = resolveNowIso(nowIso);
      save(state);
      return structuredClone(goal);
    },

    heartbeatGoal(id, nowIso): Goal | null {
      const state = load();
      const goal = state.goals.find((g) => g.id === id);
      if (!goal) return null;
      const now = resolveNowIso(nowIso);
      goal.lastHeartbeatAt = now;
      goal.updatedAt = now;
      save(state);
      return structuredClone(goal);
    },

    listLoops(loopState?): OpenLoop[] {
      const loops = load().loops;
      const filtered = loopState !== undefined ? loops.filter((l) => l.state === loopState) : loops;
      return structuredClone(filtered);
    },

    upsertLoop(input): OpenLoop {
      const title = assertUsableTitle(input?.title);
      if (input.source !== undefined && !LOOP_SOURCES.has(input.source)) {
        throw new Error('Invalid loop source: ' + String(input.source));
      }
      const now = resolveNowIso(input.nowIso);
      const state = load();
      const index = findLoopIndex(state, normalizeGoalTitle(title));
      if (index >= 0) {
        const existing = state.loops[index];
        existing.title = title;
        if (input.state !== undefined) existing.state = assertLoopState(input.state);
        if (input.source !== undefined) existing.source = input.source;
        if (input.conversationId !== undefined) {
          const conversationId = trimmedOrUndefined(input.conversationId);
          if (conversationId) existing.conversationId = conversationId;
          else delete existing.conversationId;
        }
        existing.updatedAt = now;
        save(state);
        return structuredClone(existing);
      }
      const conversationId = trimmedOrUndefined(input.conversationId);
      const loop: OpenLoop = {
        id: uid('loop'),
        title,
        ...(conversationId ? { conversationId } : {}),
        state: input.state !== undefined ? assertLoopState(input.state) : 'open',
        source: input.source ?? 'manual',
        createdAt: now,
        updatedAt: now,
      };
      state.loops.push(loop);
      save(state);
      return structuredClone(loop);
    },

    setLoopState(id, loopState, nowIso): OpenLoop | null {
      assertLoopState(loopState);
      const state = load();
      const loop = state.loops.find((l) => l.id === id);
      if (!loop) return null;
      loop.state = loopState;
      loop.updatedAt = resolveNowIso(nowIso);
      save(state);
      return structuredClone(loop);
    },

    mergeDerivedLoops(messages, nowIso): { added: number; updated: number } {
      const derived = deriveOpenLoops(messages);
      const now = resolveNowIso(nowIso);
      const state = load();
      let added = 0;
      let updated = 0;
      for (const entry of derived) {
        const index = findLoopIndex(state, normalizeGoalTitle(entry.title));
        if (index < 0) {
          state.loops.push({
            id: uid('loop'),
            title: entry.title,
            ...(entry.conversationId ? { conversationId: entry.conversationId } : {}),
            state: entry.state,
            source: 'turn',
            createdAt: now,
            updatedAt: now,
          });
          added += 1;
          continue;
        }
        const existing = state.loops[index];
        // A terminal loop (done/dropped — set explicitly or by an earlier
        // derived pass) must never be resurrected to open by re-merging the
        // same stale message presentations on every dream. Reopening stays
        // possible only via an explicit upsertLoop/setLoopState.
        if ((existing.state === 'done' || existing.state === 'dropped') && entry.state === 'open') {
          continue;
        }
        const nextConversationId = entry.conversationId ?? existing.conversationId;
        if (existing.state !== entry.state || existing.conversationId !== nextConversationId) {
          existing.state = entry.state;
          if (nextConversationId) existing.conversationId = nextConversationId;
          else delete existing.conversationId;
          existing.updatedAt = now;
          updated += 1;
        }
      }
      if (added > 0 || updated > 0) save(state);
      return { added, updated };
    },
  };
}

/** In-memory GoalsStore (default). Deep-copies on load/save. */
export function createInMemoryGoalsStore(): GoalsStore {
  let state: PersistedGoalsState = { goals: [], loops: [] };
  return createGoalsStore(
    () => structuredClone(state),
    (next) => {
      state = structuredClone(next);
    },
  );
}

/**
 * KV-backed GoalsStore over any {get,set} port (e.g. db.ts kv_store),
 * persisting {goals, loops} under key (default 'goalsStoreV1').
 */
export function createKvGoalsStore(kv: GoalsKv, key: string = GOALS_KV_KEY): GoalsStore {
  return createGoalsStore(
    () => normalizePersisted(kv.get(key)),
    (next) => kv.set(key, structuredClone(next)),
  );
}
