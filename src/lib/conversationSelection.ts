import type { ConversationSummaryItem, ProjectItem } from '@shared/types';

const STORAGE_KEY = 'mark.conversationSelection';
export const DEFAULT_CONVERSATION_ID = 'conv-main';

export type ConversationSelection = {
  mainId: string;
  last: { kind: 'main' } | { kind: 'project'; projectId: string };
};

/** IDs come from storage/network data: trim, and treat blanks as absent. */
function cleanId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function cleanLast(value: unknown): ConversationSelection['last'] {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as { kind?: unknown; projectId?: unknown };
    const projectId = record.kind === 'project' ? cleanId(record.projectId) : null;
    if (projectId) return { kind: 'project', projectId };
  }
  return { kind: 'main' };
}

/**
 * Latest main conversation by updatedAt. Ties (and missing/invalid dates)
 * keep the first entry, matching the server's updatedAt-DESC ordering while
 * staying correct if a cached list arrives reordered.
 */
function latestMainConversationId(conversations: ConversationSummaryItem[]): string | null {
  let bestId: string | null = null;
  let bestTime = -Infinity;
  for (const conversation of conversations) {
    if (!conversation || conversation.projectId || conversation.archived) continue;
    const id = cleanId(conversation.id);
    if (!id) continue;
    const parsed = Date.parse(String(conversation.updatedAt ?? ''));
    const time = Number.isFinite(parsed) ? parsed : -Infinity;
    if (bestId === null || time > bestTime) {
      bestId = id;
      bestTime = time;
    }
  }
  return bestId;
}

export function readConversationSelection(): ConversationSelection | null {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const mainId = cleanId((value as { mainId?: unknown }).mainId);
    if (!mainId) return null;
    return { mainId, last: cleanLast((value as { last?: unknown }).last) };
  } catch {
    // Storage can be unavailable or contain invalid data.
  }
  return null;
}

export function saveConversationSelection(selection: ConversationSelection) {
  // Never overwrite a stored selection with a blank transient ID.
  const mainId = cleanId(selection?.mainId);
  if (!mainId) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ mainId, last: cleanLast(selection.last) }));
  } catch {
    // Keep the app usable when browser storage is unavailable.
  }
}

export function resolveConversationSelection(
  saved: ConversationSelection | null,
  conversations: ConversationSummaryItem[] | null,
  projects: ProjectItem[] | null,
): ConversationSelection {
  const savedMainId = cleanId(saved?.mainId);
  const savedLast = savedMainId ? cleanLast(saved?.last) : { kind: 'main' as const };
  // null/undefined means "not loaded" (e.g. a failed fetch): preserve saved IDs.
  if (conversations == null) {
    return { mainId: savedMainId ?? DEFAULT_CONVERSATION_ID, last: savedLast };
  }
  const fallbackMainId = latestMainConversationId(conversations) ?? DEFAULT_CONVERSATION_ID;
  const mainId = savedMainId && conversations.some((c) => cleanId(c?.id) === savedMainId && !c?.projectId && !c?.archived)
    ? savedMainId
    : fallbackMainId;
  if (projects == null) return { mainId, last: savedLast };
  const savedProjectId = savedLast.kind === 'project' ? savedLast.projectId : null;
  const last = savedProjectId && !projects.some((p) => cleanId(p?.id) === savedProjectId)
    ? { kind: 'main' as const }
    : savedLast;
  return { mainId, last };
}
