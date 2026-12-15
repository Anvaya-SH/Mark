import type {
  ChatMessage,
  HomeCard,
  MailMessageItem,
  MemoryDreamResult,
  MemoryItem,
  PhoneCallRecord,
  ScheduledTaskItem,
  WideResearchResult,
  WideResearchTopicResult,
} from '../shared/types.ts';
import { ActiveTaskRunConflictError, runAgentTurn } from './agent.ts';
import { resolveSchedule } from './schedule.ts';
import {
  getScheduledTasks,
  getHomeCards,
  getMemories,
  getPhoneCall,
  getPreferences,
  getProjects,
  listHandoffRuns,
  listSpecialties,
  saveHomeCard,
  saveMailMessage,
  saveMemory,
  saveMessage,
  savePhoneCall,
  saveScheduledTask,
} from './db.ts';
import { consolidateMemories } from './memoryEngine.ts';
import { sseBroker } from './sse.ts';
import { fetchGitHubRepo, searchWebSummary } from './tools.ts';
import { requestApprovalGate } from './vault.ts';

export const NO_MSG_SENTINEL = '^)!<NO_MSG>';

function hostOfUrl(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Mark scheduled-task silent suppression predicate (`^)!<NO_MSG>` or `<NO_MSG>`). */
export function isNoMsgResponse(text?: string | null): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  // Models frequently wrap the sentinel in markdown backticks
  // ("`<NO_MSG>`", "^)!`<NO_MSG>`"); normalize them away or the
  // suppression leaks into chat as a literal pill and saves a message.
  const normalized = trimmed.replace(/`/g, '').trim();
  if (!normalized) return true;
  return (
    normalized === NO_MSG_SENTINEL ||
    normalized === '<NO_MSG>' ||
    normalized.startsWith(NO_MSG_SENTINEL) ||
    normalized.endsWith('<NO_MSG>')
  );
}

/** Build up to 6 sub-topics for Mark Wide Research fan-out. */
function deriveResearchTopics(query: string, explicitTopics?: string[]): string[] {
  if (explicitTopics && explicitTopics.length > 0) {
    return Array.from(new Set(explicitTopics.map((t) => t.trim()).filter(Boolean))).slice(0, 6);
  }
  const clean = query
    .replace(/^(wide research|deep research|research|compare)\s*(on|about)?\s*/i, '')
    .trim();
  const vsSplit = clean.split(/\s+(?:vs\.?|versus|,|and)\s+/i).map((s) => s.trim()).filter(Boolean);
  if (vsSplit.length >= 2) {
    return Array.from(new Set(vsSplit)).slice(0, 6);
  }
  const base = clean || query.trim();
  // An empty query stays empty — researching an invented topic would present
  // fabricated evidence as if the user had asked for it.
  if (!base) return [];
  return [
    `${base} architecture`,
    `${base} benchmarks`,
    `${base} pricing`,
    `${base} security model`,
  ];
}

/**
 * Mark `run_wide_research` engine:
 * Fans out sub-topics across parallel live web/GitHub probes (up to 6 concurrent,
 * matching Mark Pro) and compiles a 5-column comparison `table` presentation.
 * A topic only earns status 'ok' with a real linked source; topics without one
 * are marked 'fallback' with an explicit no-live-source summary — never dressed
 * up as verified evidence.
 */
export async function runWideResearch(
  query: string,
  explicitTopics?: string[]
): Promise<WideResearchResult> {
  const startedAt = Date.now();
  const id = uid('wr');
  const topics = deriveResearchTopics(query, explicitTopics);

  const settled = await Promise.all(
    topics.map(async (topic): Promise<WideResearchTopicResult> => {
      if (/^[\w.-]+\/[\w.-]+$/.test(topic)) {
        const gh = await fetchGitHubRepo(topic);
        if (gh) {
          return {
            topic,
            domain: hostOfUrl(gh.url) || 'github.com',
            title: gh.name,
            url: gh.url,
            summary: gh.description || `${gh.stars.toLocaleString()} ★ · ${gh.language}`,
            keyPoints: [`${gh.stars.toLocaleString()} stars`, `${gh.openIssues} open issues`, gh.language],
            status: 'ok',
          };
        }
      }
      const res = await searchWebSummary(topic);
      const primary = res.related[0];
      if (primary?.url) {
        return {
          topic,
          domain: hostOfUrl(primary.url),
          title: res.heading,
          url: primary.url,
          summary: res.abstract,
          keyPoints: [
            res.abstract.slice(0, 96).trim(),
            'Live source linked',
          ].filter(Boolean),
          status: 'ok' as const,
        };
      }
      // No live source returned: say so in the summary itself. Repeating the
      // search layer's placeholder abstract here would fabricate a finding.
      return {
        topic,
        title: res.heading,
        summary: `No live source returned for "${topic}".`,
        keyPoints: ['No live source returned', 'Unverified — no evidence linked'],
        status: 'fallback' as const,
      };
    })
  );

  const presentation = {
    kind: 'table' as const,
    table: {
      title: `Wide Research · ${query.slice(0, 48)}`,
      headers: ['Topic', 'Source', 'Key Finding', 'Evidence', 'Status'],
      rows: settled.map((r) => [
        r.title || r.topic,
        r.domain || 'web',
        r.summary.slice(0, 90) + (r.summary.length > 90 ? '…' : ''),
        r.url ? `Linked (${r.domain || 'source'})` : 'No live source',
        r.status === 'ok' ? 'Source linked' : 'Fallback',
      ]),
    },
  };

  return {
    id,
    query,
    topics,
    durationMs: Date.now() - startedAt,
    results: settled,
    presentation,
  };
}

/**
 * Mark `memory_dream` consolidation pass:
 * 1. Deduplicates overlapping memories
 * 2. Distills recent projects, Handoff² runs, Specialties & chat threads into pending memory candidates
 * 3. Publishes/updates an actionable Proactivity `insight` card on Home
 */
export function runMemoryDream(): MemoryDreamResult {
  const id = uid('dream');
  const ranAt = new Date().toISOString();
  const memories = getMemories();
  const projects = getProjects();
  const runs = listHandoffRuns(20);
  const specialties = listSpecialties();

  // Cross-corpus consolidation merges near-duplicates and decays stale facts.
  const consolidation = consolidateMemories();
  const consolidatedCount = consolidation.mergedCount;
  // Rejected memories count as "seen" too: excluding them re-proposes the
  // exact candidate the user already rejected, on every single run.
  const existingMemories = getMemories();
  const seenNormalized = new Set(
    existingMemories.map((m) => m.content.trim().toLowerCase().replace(/\s+/g, ' '))
  );
  // Dedupe by generating source as well as exact text: candidate text embeds
  // changing counts (e.g. "3 workflow(s)"), so exact-text dedupe alone emits a
  // fresh near-duplicate proposal every time the count moves.
  const seenSources = new Set(
    existingMemories.map((m) => m.source).filter((s): s is string => Boolean(s))
  );

  const candidateStatements: Array<{ content: string; scope: MemoryItem['scope']; source: string }> = [];

  if (projects.some((p) => p.rootPath)) {
    const roots = projects
      .filter((p) => p.rootPath)
      .slice(0, 2)
      .map((p) => p.rootPath)
      .join(', ');
    candidateStatements.push({
      content: `Active project workspace root directories include ${roots}.`,
      scope: 'projects',
      source: 'Memory Dream · Projects',
    });
  }

  if (specialties.length > 0) {
    candidateStatements.push({
      content: `User has ${specialties.length} reusable Handoff² Specialty workflow(s): ${specialties
        .slice(0, 3)
        .map((s) => s.name)
        .join(', ')}.`,
      scope: 'preferences',
      source: 'Memory Dream · Specialties',
    });
  }

  if (runs.length > 0) {
    const okCount = runs.filter((r) => r.ok).length;
    candidateStatements.push({
      content: `Recent Handoff² telemetry: ${okCount}/${runs.length} of the last ${runs.length} recorded batch run(s) succeeded.`,
      scope: 'personal',
      source: 'Memory Dream · Handoff²',
    });
  }

  let candidatesCreated = 0;
  for (const cand of candidateStatements) {
    const norm = cand.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenNormalized.has(norm) || seenSources.has(cand.source)) continue;
    seenNormalized.add(norm);
    seenSources.add(cand.source);
    saveMemory({
      id: uid('mem'),
      content: cand.content,
      scope: cand.scope,
      status: 'pending',
      source: cand.source,
      sourceType: 'daily-digest',
      extractedDate: ranAt.slice(0, 10),
      createdAt: ranAt,
    });
    candidatesCreated += 1;
  }

  const existingInsight = getHomeCards().find((c) => c.id === 'hc-memory-dream');
  const prefs = getPreferences();
  const proactivityCard: HomeCard = {
    id: 'hc-memory-dream',
    kind: 'proactivity_card',
    payload: {
      kind: 'proactivity_card',
      accentText: `${getMemories().filter((m) => m.status === 'accepted').length} active · ${candidatesCreated} new proposals`,
      matter: `Memory Dream consolidated ${consolidatedCount} duplicate(s) and surfaced ${candidatesCreated} proposal(s) for ${prefs.name}`,
      brand: { symbol: 'sparkles' },
      buttons: [
        {
          type: 'prompt',
          label: 'Review',
          prompt: `Review my ${candidatesCreated} new Memory Dream proposals and open Specialties (${specialties.length} saved).`,
        },
      ],
    },
    placement: {
      order: existingInsight?.placement.order ?? 15,
      group: 'proactivity',
      dismissible: true,
    },
    createdAt: existingInsight?.createdAt || ranAt,
    updatedAt: ranAt,
  };
  saveHomeCard(proactivityCard);

  if (candidatesCreated > 0 || consolidatedCount > 0) {
    sseBroker.broadcastUserEvent('memory_updated', { dreamId: id });
  }
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: proactivityCard.id });

  return {
    id,
    consolidatedCount,
    candidatesCreated,
    proactivityCardId: proactivityCard.id,
    summary: `Memory Dream finished: consolidated ${consolidatedCount} duplicate(s), proposed ${candidatesCreated} new candidate(s).`,
    ranAt,
  };
}

const runningSchedules = new Set<string>();

export class ScheduleBusyError extends Error {}

/** The timer and Run now share one claim. Never restore an old copy of a
 * task after generation: the user may have paused or rescheduled it. */
export async function runScheduledTaskWithSilence(task: ScheduledTaskItem, opts?: { advanceNextRun?: boolean }) {
  if (runningSchedules.has(task.id)) throw new ScheduleBusyError('This schedule is already running.');
  // A manual run that takes the due slot must consume it as well.
  const due = task.enabled && Date.parse(task.nextRunAt) <= Date.now();
  runningSchedules.add(task.id);
  try {
    const record = (status: 'ok' | 'error', summary: string, message?: ChatMessage) => {
      const latest = getScheduledTasks().find((t) => t.id === task.id);
      if (!latest) throw new Error('Scheduled task no longer exists.');
      const now = new Date();
      const ranAt = now.toISOString();
      const advance = (opts?.advanceNextRun || due) && latest.nextRunAt === task.nextRunAt &&
        latest.cronOrInterval === task.cronOrInterval;
      const next = advance ? resolveSchedule(latest.cronOrInterval, now, latest.nextRunAt) : null;
      const updated: ScheduledTaskItem = {
        ...latest,
        lastRunAt: ranAt,
        nextRunAt: next?.nextRunAt ?? latest.nextRunAt,
        enabled: latest.enabled && (!advance || !!next),
        runs: [{ id: uid('run'), ranAt, status, summary, messageId: message?.id }, ...latest.runs],
      };
      saveScheduledTask(updated);
      sseBroker.broadcastUserEvent('scheduled_tasks_updated', { taskId: task.id, suppressed: status === 'ok' && !message });
      return updated;
    };

    let msg: ChatMessage;
    try {
      msg = await runAgentTurn({
        conversationId: 'conv-main', userText: task.prompt, userMessageId: uid('sched'), suppressIfNoMsg: true,
      });
    } catch (err) {
      if (err instanceof ActiveTaskRunConflictError) throw new ScheduleBusyError('Wait for the active task to finish.');
      record('error', 'Run failed. Review the chat before retrying.');
      throw err;
    }
    if (isNoMsgResponse(msg.content) && !msg.presentation) {
      return { task: record('ok', 'Check complete. Nothing to report.'), suppressed: true };
    }
    const message: ChatMessage = {
      ...msg,
      presentation: {
        ...(msg.presentation ?? { kind: 'text' }),
        ornament: { ...msg.presentation?.ornament, scheduledTaskId: task.id, scheduledTaskName: task.name },
      },
    };
    saveMessage(message);
    sseBroker.emit('conv:conv-main', 'message_updated', message);
    return { task: record('ok', message.content.slice(0, 120) || task.name, message), suppressed: false, message };
  } finally {
    runningSchedules.delete(task.id);
  }
}

export function initiateMarkCall(input: {
  targetName: string;
  phoneNumber?: string;
  purpose: string;
  requireApproval?: boolean;
}): PhoneCallRecord {
  if (!input.purpose?.trim()) throw new Error('Call purpose is required');
  const createdAt = Date.now();
  const id = uid('call');
  const approval = input.requireApproval
    ? requestApprovalGate({
        kind: 'phone_approval',
        title: `Approve call to ${input.targetName}`,
        description: `Authorize Mark Voice to dial ${input.phoneNumber || input.targetName}: ${input.purpose}`,
        metadata: { callId: id, targetName: input.targetName },
      })
    : undefined;

  // There is no telephony transport in this runtime: this creates the call
  // record (and optionally an approval gate), it does not place a call or
  // open a live voice session. The record must say exactly that — claiming
  // "connected" here would fabricate a conversation that never happened.
  const targetLabel = input.targetName.trim() || 'Unknown Contact';
  const record: PhoneCallRecord = {
    id,
    targetName: targetLabel,
    phoneNumber: input.phoneNumber?.trim() || undefined,
    purpose: input.purpose.trim(),
    status: 'ringing',
    approvalId: approval?.id,
    transcript: [
      {
        speaker: 'system',
        text: approval
          ? `Awaiting phone approval (${approval.id}) before placing call to ${targetLabel}.`
          : `Call record created for ${targetLabel}${input.phoneNumber?.trim() ? ` (${input.phoneNumber.trim()})` : ''}: ${input.purpose.trim()} No telephony transport is configured, so no call was placed and no live voice session was opened from this record.`,
        at: new Date(createdAt).toISOString(),
      },
    ],
    createdAt,
  };
  savePhoneCall(record);
  if (approval) {
    sseBroker.broadcastUserEvent('approvals_updated', { approvalId: approval.id });
  }
  return record;
}

export function endMarkCall(callId: string, closingNote?: string): PhoneCallRecord | null {
  const current = getPhoneCall(callId);
  if (!current) return null;
  // Idempotent: ending an ended call must not append a second closing
  // transcript line or move endedAt (double-clicks / retries happen).
  if (current.status === 'ended') return current;
  const endedAt = Date.now();
  const next: PhoneCallRecord = {
    ...current,
    status: 'ended',
    endedAt,
    transcript: [
      ...current.transcript,
      {
        speaker: 'system',
        text: closingNote?.trim() || 'Call record ended.',
        at: new Date(endedAt).toISOString(),
      },
    ],
  };
  savePhoneCall(next);
  return next;
}

export function createMailDraft(input: {
  from?: string;
  to: string[];
  subject: string;
  body: string;
  domain?: string;
}): MailMessageItem {
  const recipients = (input.to || []).map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0 || recipients.some((r) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r))) {
    throw new Error('At least one valid email recipient address is required');
  }
  const createdAt = Date.now();
  const mail: MailMessageItem = {
    id: uid('mail'),
    threadId: uid('thr'),
    from: input.from?.trim() || 'assistant@mark.local',
    to: recipients,
    subject: input.subject.trim() || '(no subject)',
    body: input.body,
    status: 'draft',
    domain: input.domain?.trim() || 'mark.local',
    createdAt,
  };
  return saveMailMessage(mail);
}

export function dispatchMailMessage(input: {
  id?: string;
  from?: string;
  to?: string[];
  subject?: string;
  body?: string;
  domain?: string;
}, existing?: MailMessageItem | null): MailMessageItem {
  // A dispatched (or received) message is immutable history: dispatching it
  // again would silently re-send and rewrite sentAt.
  if (existing && existing.status !== 'draft') {
    throw new Error(
      existing.status === 'dispatched'
        ? 'Mail message has already been dispatched'
        : 'Only a mail draft can be dispatched',
    );
  }
  // Explicit recipients in the send request win over the draft's; an absent
  // or empty "to" falls back to the draft recipients.
  const rawRecipients = Array.isArray(input.to) && input.to.length > 0 ? input.to : existing?.to || [];
  const recipients = rawRecipients.map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0 || recipients.some((r) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r))) {
    throw new Error('At least one valid email recipient address is required');
  }
  const now = Date.now();
  const msg: MailMessageItem = existing
    ? {
        ...existing,
        from: input.from?.trim() || existing.from,
        to: recipients,
        subject: input.subject?.trim() || existing.subject,
        body: input.body ?? existing.body,
        domain: input.domain?.trim() || existing.domain,
        status: 'dispatched',
        sentAt: now,
      }
    : {
        id: uid('mail'),
        threadId: uid('thr'),
        from: input.from?.trim() || 'assistant@mark.local',
        to: recipients,
        subject: input.subject?.trim() || '(no subject)',
        body: input.body || '',
        status: 'dispatched',
        domain: input.domain?.trim() || 'mark.local',
        createdAt: now,
        sentAt: now,
      };
  return saveMailMessage(msg);
}
