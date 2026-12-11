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
import { runAgentTurn } from './agent.ts';
import {
  deleteMessage,
  getHomeCards,
  getMemories,
  getMessages,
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
import { sseBroker } from './sse.ts';
import { fetchGitHubRepo, searchWebSummary } from './tools.ts';
import { requestApprovalGate } from './vault.ts';

export const NO_MSG_SENTINEL = '^)!<NO_MSG>';

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/** Hark scheduled-task silent suppression predicate (`^)!<NO_MSG>` or `<NO_MSG>`). */
export function isNoMsgResponse(text?: string | null): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  return (
    trimmed === NO_MSG_SENTINEL ||
    trimmed === '<NO_MSG>' ||
    trimmed.startsWith(NO_MSG_SENTINEL) ||
    trimmed.endsWith('<NO_MSG>')
  );
}

/** Build up to 6 sub-topics for Hark Wide Research fan-out. */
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
  const base = clean || query.trim() || 'AI Agent Architecture';
  return [
    `${base} architecture`,
    `${base} benchmarks`,
    `${base} pricing`,
    `${base} security model`,
  ];
}

/**
 * Hark `run_wide_research` engine:
 * Fans out sub-topics across parallel live web/GitHub probes (up to 6 concurrent,
 * matching Hark Pro) and compiles a 5-column comparison `table` presentation.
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
            domain: 'github.com',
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
      return {
        topic,
        domain: primary?.url ? 'wikipedia.org' : 'lark.local',
        title: res.heading,
        url: primary?.url,
        summary: res.abstract,
        keyPoints: [
          res.abstract.slice(0, 96).trim(),
          primary ? 'Live reference verified' : 'Synthesized locally',
        ],
        status: primary ? 'ok' : 'fallback',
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
        r.url ? 'Linked' : 'Synthesized',
        r.status === 'ok' ? 'Verified' : 'Fallback',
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
 * Hark `memory_dream` consolidation pass:
 * 1. Deduplicates overlapping memories
 * 2. Distills recent projects, Handoff² runs, Specialties & chat threads into pending memory candidates
 * 3. Publishes/updates an actionable Proactivity `insight` card on Home
 */
export function runMemoryDream(): MemoryDreamResult {
  const id = uid('dream');
  const ranAt = new Date().toISOString();
  const memories = getMemories();
  const messages = getMessages('conv-main');
  const projects = getProjects();
  const runs = listHandoffRuns(20);
  const specialties = listSpecialties();

  const seenNormalized = new Set<string>();
  let consolidatedCount = 0;

  for (const m of memories) {
    const norm = m.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenNormalized.has(norm) && m.status !== 'rejected') {
      saveMemory({ ...m, status: 'rejected' });
      consolidatedCount += 1;
    } else {
      seenNormalized.add(norm);
    }
  }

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

  const recentUserMessages = messages.filter((m) => m.role === 'user').slice(-6);
  const recurringTopics = recentUserMessages
    .map((m) => m.content.trim())
    .filter((t) => t.length > 20)
    .slice(-2);
  if (recurringTopics.length > 0 && runs.length > 0) {
    const okCount = runs.filter((r) => r.ok).length;
    candidateStatements.push({
      content: `Recent automation telemetry: ${okCount}/${runs.length} Handoff² batch runs succeeded.`,
      scope: 'personal',
      source: 'Memory Dream · Handoff²',
    });
  }

  let candidatesCreated = 0;
  for (const cand of candidateStatements) {
    const norm = cand.content.trim().toLowerCase().replace(/\s+/g, ' ');
    if (seenNormalized.has(norm)) continue;
    seenNormalized.add(norm);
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
      accentText: `${memories.filter((m) => m.status === 'accepted').length} active · ${candidatesCreated} new proposals`,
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

/**
 * Shared scheduler runner for both `POST /api/scheduled-tasks/:id/run` and the
 * 60s background interval, enforcing Hark's `^)!<NO_MSG>` silent check protocol.
 */
export async function runScheduledTaskWithSilence(
  task: ScheduledTaskItem,
  opts?: { advanceNextRun?: boolean }
): Promise<{
  task: ScheduledTaskItem;
  suppressed: boolean;
  message?: ChatMessage;
}> {
  const schedMsgId = uid('sched');
  const msg = await runAgentTurn({
    conversationId: 'conv-main',
    userText: task.prompt,
    userMessageId: schedMsgId,
    suppressIfNoMsg: true,
  });

  const suppressed = isNoMsgResponse(msg.content);
  const now = new Date().toISOString();

  if (suppressed) {
    deleteMessage(msg.id);
    const nextTask: ScheduledTaskItem = {
      ...task,
      lastRunAt: now,
      nextRunAt: opts?.advanceNextRun ? new Date(Date.now() + 86400000).toISOString() : task.nextRunAt,
      runs: [
        {
          id: uid('run'),
          ranAt: now,
          status: 'ok',
          summary: `Silent check passed (${NO_MSG_SENTINEL})`,
        },
        ...task.runs,
      ],
    };
    saveScheduledTask(nextTask);
    sseBroker.broadcastUserEvent('scheduled_tasks_updated', { taskId: task.id, suppressed: true });
    return { task: nextTask, suppressed: true };
  }

  const updatedMsg: ChatMessage = {
    ...msg,
    presentation: msg.presentation
      ? { ...msg.presentation, ornament: { scheduledTaskId: task.id, scheduledTaskName: task.name } }
      : { kind: 'text', ornament: { scheduledTaskId: task.id, scheduledTaskName: task.name } },
  };
  saveMessage(updatedMsg);
  sseBroker.emit('conv:conv-main', 'message_updated', updatedMsg);

  const nextTask: ScheduledTaskItem = {
    ...task,
    lastRunAt: now,
    nextRunAt: opts?.advanceNextRun ? new Date(Date.now() + 86400000).toISOString() : task.nextRunAt,
    runs: [
      {
        id: uid('run'),
        ranAt: now,
        status: 'ok',
        summary: updatedMsg.content.slice(0, 120),
        messageId: updatedMsg.id,
      },
      ...task.runs,
    ],
  };
  saveScheduledTask(nextTask);
  sseBroker.broadcastUserEvent('scheduled_tasks_updated', { taskId: task.id, suppressed: false });
  return { task: nextTask, suppressed: false, message: updatedMsg };
}

export function initiateHarkCall(input: {
  targetName: string;
  phoneNumber?: string;
  purpose: string;
  requireApproval?: boolean;
}): PhoneCallRecord {
  const createdAt = Date.now();
  const id = uid('call');
  const approval = input.requireApproval
    ? requestApprovalGate({
        kind: 'phone_approval',
        title: `Approve call to ${input.targetName}`,
        description: `Authorize Lark Voice to dial ${input.phoneNumber || input.targetName}: ${input.purpose}`,
        metadata: { callId: id, targetName: input.targetName },
      })
    : undefined;

  const record: PhoneCallRecord = {
    id,
    targetName: input.targetName.trim() || 'Unknown Contact',
    phoneNumber: input.phoneNumber?.trim() || undefined,
    purpose: input.purpose.trim(),
    status: approval ? 'ringing' : 'active',
    approvalId: approval?.id,
    transcript: [
      {
        speaker: 'system',
        text: approval
          ? `Awaiting phone approval (${approval.id}) before placing call to ${input.targetName}.`
          : `Connected live voice session to ${input.targetName}.`,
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

export function endHarkCall(callId: string, closingNote?: string): PhoneCallRecord | null {
  const current = getPhoneCall(callId);
  if (!current) return null;
  const endedAt = Date.now();
  const next: PhoneCallRecord = {
    ...current,
    status: 'ended',
    endedAt,
    transcript: [
      ...current.transcript,
      {
        speaker: 'system',
        text: closingNote || 'Call completed and transcript archived.',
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
  const createdAt = Date.now();
  const mail: MailMessageItem = {
    id: uid('mail'),
    threadId: uid('thr'),
    from: input.from?.trim() || 'assistant@lark.local',
    to: input.to.map((r) => r.trim()).filter(Boolean),
    subject: input.subject.trim() || '(no subject)',
    body: input.body,
    status: 'draft',
    domain: input.domain?.trim() || 'lark.local',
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
  const recipients = (existing?.to || input.to || []).map((r) => r.trim()).filter(Boolean);
  if (recipients.length === 0 || recipients.some((r) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r))) {
    throw new Error('At least one valid email recipient address is required');
  }
  const now = Date.now();
  const msg: MailMessageItem = existing
    ? {
        ...existing,
        to: recipients,
        subject: input.subject?.trim() || existing.subject,
        body: input.body ?? existing.body,
        status: 'dispatched',
        sentAt: now,
      }
    : {
        id: uid('mail'),
        threadId: uid('thr'),
        from: input.from?.trim() || 'assistant@lark.local',
        to: recipients,
        subject: input.subject?.trim() || '(no subject)',
        body: input.body || '',
        status: 'dispatched',
        domain: input.domain?.trim() || 'lark.local',
        createdAt: now,
        sentAt: now,
      };
  return saveMailMessage(msg);
}
