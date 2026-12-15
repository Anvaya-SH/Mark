/**
 * Autonomy integration layer (audit docs/mark-autonomy-audit.md, Phase 1).
 * Central wiring for the 15 slice modules: shared kv-backed stores,
 * Dream v2 runner, scheduler-tick driver, and autonomy HTTP routes.
 * The scheduler in server/index.ts calls runAutonomyTick; the model
 * `decide` is injected from index.ts (decideToolFree) so this module
 * never imports server/agent.ts.
 */
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import {
  db,
  dismissedPanelTitles,
  getHomeCards,
  getMemories,
  getMessages,
  getPreferences,
  getScheduledTasks,
  getWallet,
  listConversations,
  listHandoffRuns,
  listMailMessages,
  saveHomeCard,
  saveMemory,
} from './db.ts';
import { sseBroker } from './sse.ts';
import { consolidateMemories } from './memoryEngine.ts';
import { MAX_BRIEFING_BULLETS, runDreamPlan } from './dream.ts';
import { createKvDreamRunStore, type DreamRunStore, type DreamRunTrigger } from './dreamStore.ts';
import { createKvDreamBriefingStore, type DreamBriefingStore } from './dreamBriefing.ts';
import { createKvGoalsStore, type GoalsStore } from './goals.ts';
import { createKvProactivityInboxStore, type ProactivityInboxStore } from './proactivityInbox.ts';
import { createKvPanelRefreshStore, runDuePanelRefreshes, type PanelRefreshStore } from './panelRefresh.ts';
import { createKvPacedStore, schedulePacedSteps, type PacedStore } from './pacedFollowUps.ts';
import { buildHomePanelCard, findHomePanel, publishHomePanel, updateHomePanelLive } from './homePanels.ts';
import { analyzeSpending } from './spendingWatch.ts';
import { createSqliteBackup, listBackupFiles } from './backupManager.ts';
import { decideDreamDue, DEFAULT_DREAM_SETTINGS, type DreamScheduleSettings } from './dreamScheduler.ts';
import { backgroundBudgetCheck } from './autonomyTiers.ts';
import { evaluateSensors, isQuietHours, type SensorEvent, type SensorRule } from './sensors.ts';
import { defaultUsageStore, recordUsage, usageSnapshot } from './usageMeter.ts';

import { kvPort, notificationStore, readLastForegroundAt } from './autonomyKv.ts';
export { kvPort, notificationStore, touchForegroundActivity } from './autonomyKv.ts';

export const dreamRunStore: DreamRunStore = createKvDreamRunStore(kvPort);
export const dreamBriefingStore: DreamBriefingStore = createKvDreamBriefingStore(kvPort);
export const goalsStore: GoalsStore = createKvGoalsStore(kvPort);
export const inboxStore: ProactivityInboxStore = createKvProactivityInboxStore(kvPort);
export const panelRefreshStore: PanelRefreshStore = createKvPanelRefreshStore(kvPort);
export const pacedStoreShared: PacedStore = createKvPacedStore(kvPort);

export interface AutonomySettings {
  dream: DreamScheduleSettings;
  quietHours: { startHour: number; endHour: number } | null;
  backgroundBudgetCredits: number;
  /** Vibe inference prompt fragment (server/vibeHook.ts). Default on; opt-out in Settings. */
  vibeEnabled: boolean;
}

const SETTINGS_KEY = 'autonomySettings';

function normalizeHourField(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return ((Math.trunc(n) % 24) + 24) % 24;
}

function sanitizeQuietHours(raw: unknown): AutonomySettings['quietHours'] {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return { startHour: 23, endHour: 7 };
  const q = raw as { startHour?: unknown; endHour?: unknown };
  return {
    startHour: normalizeHourField(q.startHour, 23),
    endHour: normalizeHourField(q.endHour, 7),
  };
}

function sanitizeNonNegative(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sanitizeDreamSettings(rawDream: unknown): DreamScheduleSettings {
  const raw = rawDream && typeof rawDream === 'object' ? (rawDream as Partial<DreamScheduleSettings>) : {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_DREAM_SETTINGS.enabled,
    nightlyTime:
      typeof raw.nightlyTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.nightlyTime)
        ? raw.nightlyTime
        : DEFAULT_DREAM_SETTINGS.nightlyTime,
    minNewMessages: sanitizeNonNegative(raw.minNewMessages, DEFAULT_DREAM_SETTINGS.minNewMessages),
    idleMs: sanitizeNonNegative(raw.idleMs, DEFAULT_DREAM_SETTINGS.idleMs),
    catchUpAfterMs: sanitizeNonNegative(raw.catchUpAfterMs, DEFAULT_DREAM_SETTINGS.catchUpAfterMs),
  };
}

export function getAutonomySettings(): AutonomySettings {
  const raw = (kvPort.get(SETTINGS_KEY) ?? {}) as Partial<AutonomySettings>;
  return {
    dream: sanitizeDreamSettings(raw.dream),
    quietHours: sanitizeQuietHours(raw.quietHours),
    backgroundBudgetCredits: sanitizeNonNegative(raw.backgroundBudgetCredits, 100000),
    vibeEnabled: typeof raw.vibeEnabled === 'boolean' ? raw.vibeEnabled : true,
  };
}

export function updateAutonomySettings(patch: Partial<AutonomySettings>): AutonomySettings {
  const base = getAutonomySettings();
  const merged: AutonomySettings = {
    ...base,
    ...patch,
    dream: { ...base.dream, ...(patch.dream ?? {}) },
  };
  // Persist through the same sanitizers reads use, so a malformed PUT can
  // never store quiet hours / dream fields the tick then misinterprets.
  const next: AutonomySettings = {
    dream: sanitizeDreamSettings(merged.dream),
    quietHours: sanitizeQuietHours(merged.quietHours),
    backgroundBudgetCredits: sanitizeNonNegative(merged.backgroundBudgetCredits, 100000),
    vibeEnabled: typeof merged.vibeEnabled === 'boolean' ? merged.vibeEnabled : true,
  };
  kvPort.set(SETTINGS_KEY, next);
  return next;
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const VALID_SCOPES = new Set(['personal', 'preferences', 'projects', 'organization']);

function countMessagesSince(sinceIso: string | null): number {
  let total = 0;
  const sinceMs = sinceIso ? Date.parse(sinceIso) : NaN;
  for (const conv of listConversations(true).slice(0, 50)) {
    for (const msg of getMessages(conv.id)) {
      if (!sinceIso || !Number.isFinite(sinceMs)) total += 1;
      else {
        const t = Date.parse(String((msg as { createdAt?: string }).createdAt ?? ''));
        if (Number.isFinite(t) && t > sinceMs) total += 1;
      }
    }
    if (total > 10000) break;
  }
  return total;
}

async function backupBeforeDream(): Promise<void> {
  const envPath = process.env.MARK_DB_PATH;
  if (!envPath || envPath === ':memory:' || process.env.VITEST) return;
  const dbPath = path.isAbsolute(envPath) ? envPath : path.resolve(process.cwd(), envPath);
  try {
    await createSqliteBackup({ dbPath, backupsDir: path.join(process.cwd(), 'data', 'backups'), retention: 7 });
  } catch (err) {
    console.error('[autonomy] pre-dream backup failed:', err instanceof Error ? err.message : err);
  }
}

export interface RunDreamResult {
  id: string;
  consolidatedCount: number;
  candidatesCreated: number;
  proactivityCardId: string;
  summary: string;
  ranAt: string;
  planSummary: { memories: number; panels: number; followups: number; briefing: number; skills: number };
  applied: { memories: number; panels: number; followups: number; briefing: number; skills: number };
  rejectedCount: number;
  briefingEnqueued: number;
}

let dreamInFlight: Promise<RunDreamResult> | null = null;

/**
 * Single-flight dream: a manual click racing the scheduler tick (or a
 * double-click) coalesces onto the in-flight run instead of running twice —
 * one decide, one briefing enqueue, one dream_done notification. The first
 * caller's decide/trigger win; later concurrent callers share its result.
 * Sequential calls are unaffected (the slot clears on settle).
 */
export function runDreamNow(args: {
  decide: (prompt: string) => Promise<string>;
  trigger?: DreamRunTrigger;
  nowIso?: string;
}): Promise<RunDreamResult> {
  if (dreamInFlight) return dreamInFlight;
  const promise = runDreamNowImpl(args);
  dreamInFlight = promise;
  const clear = () => {
    if (dreamInFlight === promise) dreamInFlight = null;
  };
  promise.then(clear, clear);
  return promise;
}

async function runDreamNowImpl(args: {
  decide: (prompt: string) => Promise<string>;
  trigger?: DreamRunTrigger;
  nowIso?: string;
}): Promise<RunDreamResult> {
  const started = Date.now();
  const ranAt =
    typeof args.nowIso === 'string' && Number.isFinite(Date.parse(args.nowIso))
      ? new Date(Date.parse(args.nowIso)).toISOString()
      : new Date().toISOString();
  await backupBeforeDream();

  const consolidation = consolidateMemories();
  const mergedCount = consolidation.mergedCount;

  // Persist open loops from recent message presentations before evidence.
  const recentMessages = listConversations(true).slice(0, 20).flatMap((conv) =>
    getMessages(conv.id).map((m) => ({
      id: m.id,
      conversationId: conv.id,
      presentation: (m.presentation ?? null) as never,
    })),
  );
  try {
    goalsStore.mergeDerivedLoops(recentMessages as never);
  } catch (err) {
    console.error('[autonomy] open-loop merge failed:', err);
  }

  const lastRun = dreamRunStore.latest();
  const { getConversationPrecisIndex } = await import('./db.ts');
  let spendingFlags: string[] = [];
  try {
    const findings = analyzeSpending(getWallet()?.transactions ?? []);
    spendingFlags = findings.suddenIncreases
      .slice(0, 5)
      .map((f) => `${f.merchant} latest charge rose by $${(f.increaseCents / 100).toFixed(2)} vs its usual median`);
  } catch {
    spendingFlags = [];
  }

  const input = {
    precis: getConversationPrecisIndex(undefined, 30).map((p) => ({
      conversationId: p.conversationId,
      title: p.title,
      summary: p.summary,
      bullets: p.bullets,
      openThreads: p.openThreads,
      updatedAt: p.updatedAt,
    })),
    memories: getMemories()
      .filter((m) => m.status !== 'rejected')
      .slice(-80)
      .map((m) => ({ content: m.content, status: m.status })),
    openLoops: goalsStore.listLoops('open').slice(0, 30).map((l) => ({ title: l.title, conversationId: l.conversationId })),
    interruptedTasks: (() => {
      try {
        const rows = db.prepare("SELECT id, status FROM task_runs WHERE status IN ('interrupted', 'failed') ORDER BY updatedAt DESC LIMIT 20").all() as Array<{ id: string; status: string }>;
        return rows.map((r) => ({ id: r.id, status: r.status, title: `task ${r.id.slice(-6)}` }));
      } catch {
        return [];
      }
    })(),
    scheduledRuns: getScheduledTasks()
      .flatMap((t) => t.runs.slice(0, 3).map((r) => ({ taskName: t.name, status: r.status, summary: r.summary, ranAt: r.ranAt })))
      .slice(0, 20),
    handoffStats: (() => {
      const runs = listHandoffRuns(20);
      return { okCount: runs.filter((r) => r.ok).length, total: runs.length };
    })(),
    spendingFlags,
    dismissedTitles: dismissedPanelTitles(),
    existingTitles: getHomeCards()
      .filter((c) => c.kind === 'widget')
      .map((c) => c.presentation?.header?.title ?? ''),
  };

  const { evidence, plan, rejected } = await runDreamPlan({
    input,
    decide: args.decide,
    dismissedTitles: input.dismissedTitles,
    existingTitles: input.existingTitles,
    sinceIso: lastRun?.ranAt,
  });

  const applied = { memories: 0, panels: 0, followups: 0, briefing: 0, skills: 0 };

  const existingMemoryNorms = new Set(
    getMemories().map((m) => m.content.trim().toLowerCase().replace(/\s+/g, ' ')),
  );
  for (const cand of plan.memoryCandidates) {
    const candNorm = cand.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (existingMemoryNorms.has(candNorm)) continue;
    existingMemoryNorms.add(candNorm);
    try {
      saveMemory({
        id: uid('mem'),
        content: cand.content,
        scope: (VALID_SCOPES.has(cand.scope ?? '') ? cand.scope : 'personal') as never,
        status: 'pending',
        source: 'Memory Dream',
        sourceType: 'daily-digest',
        extractedDate: ranAt.slice(0, 10),
        createdAt: ranAt,
      });
      applied.memories += 1;
      if (cand.kind === 'goal') {
        try {
          goalsStore.upsertGoal({ title: cand.content, sourceEvidence: 'Memory Dream' });
        } catch {
          /* goal title bounds are enforced by the goals store */
        }
      }
    } catch (err) {
      console.error('[autonomy] dream memory save failed:', err);
    }
  }

  let proactivePanels = getHomeCards().filter(
    (c) => c.kind === 'widget' && c.payload && typeof c.payload === 'object' && (c.payload as { proactive?: unknown }).proactive === true,
  ).length;
  for (const proposal of plan.panelProposals) {
    if (proactivePanels >= 3) break;
    try {
      const card = await buildHomePanelCard({
        title: proposal.title,
        iconPath: proposal.iconPath,
        items: proposal.items,
        goal: proposal.goal,
        unit: proposal.unit,
      });
      card.payload = { proactive: true } as never;
      publishHomePanel(card);
      proactivePanels += 1;
      applied.panels += 1;
    } catch (err) {
      console.error('[autonomy] dream panel publish failed:', err);
    }
  }

  for (const proposal of plan.followUpProposals) {
    try {
      schedulePacedSteps({
        conversationId: proposal.conversationId || 'conv-main',
        title: proposal.title,
        steps: proposal.steps.map((s) => ({ label: s.label, prompt: s.label, delayMs: s.delayMs })),
        store: pacedStoreShared,
      });
      applied.followups += 1;
    } catch (err) {
      console.error('[autonomy] dream paced schedule failed:', err);
    }
  }

  // Total briefing batch obeys the same MAX_BRIEFING_BULLETS cap as the
  // plan itself: synthetic panel/follow-up lines only fill remaining slots.
  const briefingItems = [
    ...plan.briefingBullets.map((b) => ({ kind: 'dream' as const, title: b })),
    ...(applied.panels > 0 ? [{ kind: 'dream' as const, title: `${applied.panels} new Home panel${applied.panels === 1 ? '' : 's'} pinned from last night's Dream` }] : []),
    ...(applied.followups > 0 ? [{ kind: 'dream' as const, title: `${applied.followups} follow-up${applied.followups === 1 ? '' : 's'} scheduled from Dream findings` }] : []),
  ].slice(0, MAX_BRIEFING_BULLETS);
  applied.briefing = dreamBriefingStore.enqueue(briefingItems, ranAt);

  // Backward-compatible Home insight card (existing UI + mark.test.ts contract).
  const prefs = getPreferences();
  const existingInsight = getHomeCards().find((c) => c.id === 'hc-memory-dream');
  const acceptedCount = getMemories().filter((m) => m.status === 'accepted').length;
  saveHomeCard({
    id: 'hc-memory-dream',
    kind: 'proactivity_card',
    payload: {
      kind: 'proactivity_card',
      accentText: `${acceptedCount} active · ${applied.memories} new proposals`,
      matter: `Memory Dream consolidated ${mergedCount} duplicate(s) and surfaced ${applied.memories} proposal(s) for ${prefs.name}`,
      brand: { symbol: 'sparkles' },
      buttons: [
        {
          type: 'prompt',
          label: 'Review',
          prompt: `Review my ${applied.memories} new Memory Dream proposals.`,
        },
      ],
    } as never,
    placement: { order: existingInsight?.placement.order ?? 15, group: 'proactivity', dismissible: true },
    createdAt: existingInsight?.createdAt || ranAt,
    updatedAt: ranAt,
  });

  try {
    recordUsage('memory_dream', defaultUsageStore);
  } catch {
    /* metering is best-effort */
  }

  const planSummary = {
    memories: plan.memoryCandidates.length,
    panels: plan.panelProposals.length,
    followups: plan.followUpProposals.length,
    briefing: plan.briefingBullets.length,
    skills: plan.skillProposals.length,
  };
  const record = dreamRunStore.append({
    ranAt,
    trigger: args.trigger ?? 'manual',
    stats: { ...evidence.stats, merged: mergedCount },
    planSummary,
    applied,
    rejectedCount: rejected.length,
    durationMs: Date.now() - started,
  });

  // Tick-triggered dreams (nightly/idle/catchup) must respect quiet hours
  // and must not stack a fresh unread dream_done on top of an existing one:
  // the briefing already surfaces on the next turn. When briefing items
  // were enqueued they ARE the surface, so no dream_done is pushed at all
  // (an empty tick dream still notifies). Manual dreams are user-initiated
  // and always notify. dedupeKey makes a same-run retry a coalesce instead
  // of a second record.
  const trigger = args.trigger ?? 'manual';
  const settingsNow = getAutonomySettings();
  const quietNow =
    trigger !== 'manual' &&
    settingsNow.quietHours !== null &&
    isQuietHours(new Date(ranAt), settingsNow.quietHours);
  const unreadDreamDone =
    trigger !== 'manual' &&
    notificationStore.list({ unreadOnly: true, limit: 100 }).some((n) => n.kind === 'dream_done');
  const briefingSurfaces = trigger !== 'manual' && applied.briefing > 0;
  if (!quietNow && !unreadDreamDone && !briefingSurfaces) {
    notificationStore.push({
      kind: 'dream_done',
      title: 'Dream finished',
      body: `${applied.memories} memory proposals · ${applied.panels} panels · ${applied.briefing} briefing items`,
      nowIso: ranAt,
      dedupeKey: `dream:${record.id}`,
    });
  }

  if (applied.memories > 0 || mergedCount > 0) {
    sseBroker.broadcastUserEvent('memory_updated', { dreamId: record.id });
  }
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: 'hc-memory-dream' });

  return {
    id: record.id,
    consolidatedCount: mergedCount,
    candidatesCreated: applied.memories,
    proactivityCardId: 'hc-memory-dream',
    summary: `Memory Dream finished: consolidated ${mergedCount} duplicate(s), proposed ${applied.memories} new candidate(s).`,
    ranAt,
    planSummary,
    applied,
    rejectedCount: rejected.length,
    briefingEnqueued: applied.briefing,
  };
}

async function refreshPanelById(panelId: string): Promise<boolean> {
  const panel = findHomePanel({ panelId });
  if (!panel) return false;
  const title = panel.presentation?.header?.title ?? '';
  if (/hacker\s*news|hn\s*digest/i.test(title)) {
    const built = await buildHomePanelCard({ template: 'hacker_news', title });
    const body = (built.presentation as { body?: string } | undefined)?.body;
    if (!body) return false;
    const res = updateHomePanelLive({ panelId, tsxBody: body }) as { error?: string };
    return !res.error;
  }
  // Phase 1 refreshes Hacker News template panels only; other panels record
  // an honest failure (backoff in panelRefresh) rather than a fake success.
  throw new Error('unsupported_template_phase1');
}

const DEFAULT_SENSOR_RULES: SensorRule[] = [
  { id: 'mail-default', kind: 'mail', enabled: true, minImportance: 0.4 },
];

const SENSOR_SEEN_KEY = 'autonomy.sensorSeenKeysV1';
const MAX_SENSOR_SEEN_KEYS = 200;

function readSensorSeenKeys(): Set<string> {
  try {
    const value = kvPort.get(SENSOR_SEEN_KEY);
    if (!Array.isArray(value)) return new Set();
    return new Set(value.filter((k): k is string => typeof k === 'string').slice(-MAX_SENSOR_SEEN_KEYS));
  } catch {
    return new Set();
  }
}

function rememberSensorKeys(keys: string[]): void {
  if (keys.length === 0) return;
  try {
    const seen = [...readSensorSeenKeys()];
    const present = new Set(seen);
    for (const key of keys) {
      if (!present.has(key)) {
        seen.push(key);
        present.add(key);
      }
    }
    kvPort.set(SENSOR_SEEN_KEY, seen.slice(-MAX_SENSOR_SEEN_KEYS));
  } catch {
    /* dedupe memory is best-effort */
  }
}

export async function runAutonomyTick(args: {
  decide: (prompt: string) => Promise<string>;
  now?: Date;
}): Promise<void> {
  const now = args.now instanceof Date && Number.isFinite(args.now.getTime()) ? args.now : new Date();
  const settings = getAutonomySettings();

  try {
    const lastRun = dreamRunStore.latest();
    const lastForegroundAt = readLastForegroundAt();
    const foregroundIdleMs = lastForegroundAt ? Math.max(0, now.getTime() - Date.parse(lastForegroundAt)) : undefined;
    const decision = decideDreamDue({
      now,
      lastRunAtIso: lastRun?.ranAt ?? null,
      newMessagesSinceLastRun: countMessagesSince(lastRun?.ranAt ?? null),
      foregroundIdleMs,
      settings: settings.dream,
    });
    if (decision.due) {
      let spent = 0;
      try {
        const snap = usageSnapshot(defaultUsageStore.getState()) as unknown as { creditsBySubsystem?: Record<string, number> };
        const lifetime = Object.values(snap.creditsBySubsystem ?? {}).reduce((a, b) => a + (Number(b) || 0), 0);
        // Daily baseline: counters are lifetime-only, so "spent today" is
        // lifetime minus the lifetime total at local-day rollover (persisted
        // in kv). Without this, budget check compared lifetime spend to a
        // daily budget and skipped Dream forever once lifetime > budget.
        const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const baselineRaw = kvPort.get('usageDailyBaseline') as { date?: unknown; baseline?: unknown } | null;
        let baseline = lifetime;
        if (baselineRaw && baselineRaw.date === dayKey && typeof baselineRaw.baseline === 'number' && Number.isFinite(baselineRaw.baseline)) {
          baseline = baselineRaw.baseline;
        } else {
          kvPort.set('usageDailyBaseline', { date: dayKey, baseline: lifetime });
        }
        spent = Math.max(0, lifetime - baseline);
      } catch {
        spent = 0;
      }
      const budget = backgroundBudgetCheck({
        spentTodayCredits: spent,
        budgetCredits: settings.backgroundBudgetCredits,
        estimatedCredits: 12,
      });
      if (budget.allowed) {
        await runDreamNow({ decide: args.decide, trigger: decision.trigger ?? 'nightly', nowIso: now.toISOString() });
      } else {
        console.error('[autonomy] dream skipped by background budget:', budget.reason);
      }
    }
  } catch (err) {
    console.error('[autonomy] dream tick failed:', err);
  }

  try {
    const dayMs = 24 * 60 * 60 * 1000;
    const events: SensorEvent[] = listMailMessages(20)
      .filter((m) => m.status === 'received' && now.getTime() - Number(m.createdAt) < dayMs)
      .map((m) => ({
        kind: 'mail' as const,
        title: m.subject || `Mail from ${m.from}`,
        detail: m.from,
        atIso: new Date(Number(m.createdAt)).toISOString(),
        importance: 0.5,
      }));
    if (events.length > 0) {
      const { candidates } = evaluateSensors({
        events,
        rules: DEFAULT_SENSOR_RULES,
        now,
        quietHours: settings.quietHours,
      });
      // Producer-side seen-set: the tick re-evaluates the last 24h of mail
      // every minute, and the inbox only dedupes against PENDING items — so
      // without this, dismissed/acted mail resurfaces within a minute.
      // Keys are remembered once a candidate is enqueued (or found already
      // pending); quiet-hours-suppressed and inbox-full candidates are NOT
      // remembered, so they can still surface later.
      const seenKeys = readSensorSeenKeys();
      const newlySeen: string[] = [];
      for (const c of candidates) {
        if (seenKeys.has(c.dedupeKey)) continue;
        const result = inboxStore.add({
          kind: 'sensor',
          title: c.title,
          detail: c.detail,
          salience: c.salience,
          urgency: c.urgency,
          confidence: c.confidence,
          dedupeKey: c.dedupeKey,
        });
        if (result.added || result.reason === 'duplicate') {
          seenKeys.add(c.dedupeKey);
          newlySeen.push(c.dedupeKey);
        }
      }
      rememberSensorKeys(newlySeen);
    }
  } catch (err) {
    console.error('[autonomy] sensor tick failed:', err);
  }

  try {
    await runDuePanelRefreshes({ store: panelRefreshStore, now, refresh: refreshPanelById });
  } catch (err) {
    console.error('[autonomy] panel refresh tick failed:', err);
  }
}

export function registerAutonomyRoutes(
  app: Express,
  deps: { sensitiveWriteAllowed: (req: Request) => boolean },
): void {
  const deny = (res: Response) => res.status(403).json({ error: 'Refused: sensitive changes require a loopback, same-origin request context.', code: 'sensitive_write_forbidden' });

  app.get('/api/autonomy/settings', (_req, res) => {
    res.json({ settings: getAutonomySettings() });
  });
  app.put('/api/autonomy/settings', (req, res) => {
    if (!deps.sensitiveWriteAllowed(req)) return deny(res);
    const body = (req.body ?? {}) as Partial<AutonomySettings>;
    res.json({ settings: updateAutonomySettings(body) });
  });
  app.get('/api/goals', (_req, res) => {
    res.json({ goals: goalsStore.listGoals(), loops: goalsStore.listLoops() });
  });
  app.get('/api/inbox', (req, res) => {
    const all = String((req.query as Record<string, string>).all ?? '') === '1';
    const items = all && inboxStore.listAll ? inboxStore.listAll() : inboxStore.listPending();
    res.json({ items, pendingCount: inboxStore.pendingCount() });
  });
  app.post('/api/inbox/:id/act', (req, res) => {
    if (!deps.sensitiveWriteAllowed(req)) return deny(res);
    res.json({ item: inboxStore.act(req.params.id) });
  });
  app.post('/api/inbox/:id/dismiss', (req, res) => {
    if (!deps.sensitiveWriteAllowed(req)) return deny(res);
    res.json({ item: inboxStore.dismiss(req.params.id) });
  });
  app.post('/api/inbox/:id/snooze', (req, res) => {
    if (!deps.sensitiveWriteAllowed(req)) return deny(res);
    const body = (req.body ?? {}) as { untilIso?: string; hours?: number };
    const untilIso = body.untilIso ?? new Date(Date.now() + (Number(body.hours) > 0 ? Number(body.hours) : 24) * 3600000).toISOString();
    res.json({ item: inboxStore.snooze(req.params.id, untilIso) });
  });
  app.get('/api/panels/refresh-specs', (_req, res) => {
    res.json({ specs: panelRefreshStore.list() });
  });
  app.post('/api/panels/refresh-specs', (req, res) => {
    if (!deps.sensitiveWriteAllowed(req)) return deny(res);
    const spec = (req.body ?? {}) as never;
    res.json({ spec: panelRefreshStore.upsert(spec) });
  });
  app.get('/api/autonomy/health', async (_req, res) => {
    let lastBackupAt: string | null = null;
    try {
      const backups = await listBackupFiles(path.join(process.cwd(), 'data', 'backups'));
      lastBackupAt = backups[0] ? new Date(backups[0].mtimeMs).toISOString() : null;
    } catch {
      lastBackupAt = null;
    }
    const lastDream = dreamRunStore.latest();
    res.json({
      ok: true,
      dream: { enabled: getAutonomySettings().dream.enabled, lastRunAt: lastDream?.ranAt ?? null, lastRunId: lastDream?.id ?? null },
      lastBackupAt,
      goals: goalsStore.listGoals().filter((g) => g.state === 'active').length,
      openLoops: goalsStore.listLoops('open').length,
      inboxPending: inboxStore.pendingCount(),
      notificationsUnread: notificationStore.unreadCount(),
    });
  });
}