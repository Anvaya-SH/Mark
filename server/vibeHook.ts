/**
 * Vibe wiring (orchestrator integration, 2026-12-14 sprint).
 * Registers the agent system-prompt hook (server/agent.ts seam from A14)
 * with a fragment inferred from the user's own recent messages
 * (server/vibeProfile.ts) and durable communication memories
 * (server/memoryVibe.ts). Cached: inference over 500 samples took ~0.7s,
 * so it recomputes only when the fingerprint changes (or every 10 min).
 * Opt-out: autonomySettings.vibeEnabled === false. Any failure -> no fragment.
 *
 * Cache fingerprint (strengthened B04): the old fingerprint was
 * (conversationCount, memoryCount, conversations[0].updatedAt) — count-only
 * memory edits and changes to older conversations left it stale. It is now
 * built from data the cache check already loads, with no extra DB scans:
 * - sampled conversations (first MAX_CONVERSATIONS from listConversations,
 *   which orders by updatedAt DESC): id + updatedAt + messageCount each.
 *   saveMessage bumps conversations.updatedAt and deleteMessage refreshes
 *   the précis messageCount, so appends/edits/deletes in ANY sampled
 *   conversation (not just the newest) change the fingerprint.
 * - memories (already fully loaded by getMemories): count, max updatedAt,
 *   max createdAt, and a rolling content hash over id/status/createdAt/
 *   updatedAt/content. The hash catches in-place content edits that keep
 *   the same row count and even the same updatedAt (saveMemory honours a
 *   caller-supplied updatedAt). Access counters / lastSeenAt are excluded
 *   on purpose: bumpMemoryAccess touches them without changing content,
 *   and including them would churn the cache on every surfaced memory.
 * Message *content* is deliberately not hashed: that would require fetching
 * sample messages on every cache hit. An in-place message edit within the
 * same millisecond as the previous save in the same conversation can share
 * the old fingerprint, bounded by the 10-minute TTL.
 *
 * Snapshot safety: getVibeProfileSnapshot() exposes only enabled, counts,
 * confidence, trait bands and the fragment length. Raw message samples and
 * memory contents are never included (traits are fixed level labels from
 * vibeProfile bands), so a distinctive secret sentence in either source
 * cannot leak through the Settings UI snapshot.
 */
import { setAgentSystemPromptHook } from './agent.ts';
import { getMemories, getMessages, listConversations } from './db.ts';
import {
  inferVibeProfile,
  vibeLevelForScore,
  vibePromptSnippet,
  type VibeLevel,
  type VibeProfile,
} from './vibeProfile.ts';
import { extractVibeSignals, vibeSignalsPromptSnippet } from './memoryVibe.ts';
import { getAutonomySettings } from './autonomyStores.ts';

const MAX_CONVERSATIONS = 10;
const MAX_MESSAGES_PER_CONVERSATION = 28;
const MAX_SAMPLES = 200;
const MAX_SAMPLE_CHARS = 2000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_FRAGMENT_CHARS = 1600;

export interface VibeTraitSnapshot {
  key: string;
  label: string;
  level: string;
}

export interface VibeProfileSnapshot {
  enabled: boolean;
  sampleCount: number;
  confidence: number;
  traits: VibeTraitSnapshot[];
  snippetChars: number;
}

type VibeTraitKey = keyof VibeProfile['labels'];

const TRAIT_DEFS: Array<{ key: VibeTraitKey; label: string }> = [
  { key: 'formality', label: 'Formality' },
  { key: 'brevity', label: 'Brevity' },
  { key: 'humor', label: 'Humor' },
  { key: 'directness', label: 'Directness' },
  { key: 'emojiTolerance', label: 'Emoji tolerance' },
  { key: 'technicalDepth', label: 'Technical depth' },
];

interface VibeComputation {
  snippet: string;
  profile: VibeProfile | null;
  sampleCount: number;
}

interface VibeCacheEntry extends VibeComputation {
  fingerprint: string;
  computedAt: number;
}

let cache: VibeCacheEntry | null = null;

function isVibeEnabled(): boolean {
  return getAutonomySettings().vibeEnabled !== false;
}

/** Cheap rolling hash (djb2-style) over already-loaded strings. */
function mixHash(hash: number, text: string): number {
  let h = hash;
  for (let i = 0; i < text.length; i += 1) {
    h = (Math.imul(h, 31) + text.charCodeAt(i)) | 0;
  }
  return h;
}

function fingerprint(
  conversations: ReturnType<typeof listConversations>,
  memories: ReturnType<typeof getMemories>,
): string {
  const sampled = conversations
    .slice(0, MAX_CONVERSATIONS)
    .map((c) => `${c.id}@${c.updatedAt ?? ''}#${c.messageCount ?? 0}`)
    .join(',');
  let maxMemoryUpdatedAt = '';
  let maxMemoryCreatedAt = '';
  let memoryHash = 5381;
  for (const m of memories) {
    const updatedAt = m.updatedAt ?? '';
    const createdAt = m.createdAt ?? '';
    if (updatedAt > maxMemoryUpdatedAt) maxMemoryUpdatedAt = updatedAt;
    if (createdAt > maxMemoryCreatedAt) maxMemoryCreatedAt = createdAt;
    memoryHash = mixHash(memoryHash, m.id);
    memoryHash = mixHash(memoryHash, m.status);
    memoryHash = mixHash(memoryHash, createdAt);
    memoryHash = mixHash(memoryHash, updatedAt);
    memoryHash = mixHash(memoryHash, String(m.content?.length ?? 0));
    memoryHash = mixHash(memoryHash, m.content ?? '');
  }
  const memoryHashPart = (memoryHash >>> 0).toString(36);
  return `${conversations.length}|${sampled}|${memories.length}|${maxMemoryUpdatedAt}|${maxMemoryCreatedAt}|${memoryHashPart}`;
}

function getVibeComputation(): VibeComputation {
  const conversations = listConversations();
  const memories = getMemories();
  const fp = fingerprint(conversations, memories);
  const now = Date.now();
  if (cache && cache.fingerprint === fp && now - cache.computedAt < CACHE_TTL_MS) {
    return cache;
  }
  const samples: string[] = [];
  for (const conv of conversations.slice(0, MAX_CONVERSATIONS)) {
    if (samples.length >= MAX_SAMPLES) break;
    const messages = getMessages(conv.id, { limit: MAX_MESSAGES_PER_CONVERSATION });
    for (const m of messages) {
      if (samples.length >= MAX_SAMPLES) break;
      if (m.role !== 'user' || m.isOnboarding || typeof m.content !== 'string') continue;
      const text = m.content.trim();
      if (text) samples.push(text.slice(0, MAX_SAMPLE_CHARS));
    }
  }
  const profile = samples.length >= 3 ? inferVibeProfile(samples) : null;
  const profileSnippet = profile ? vibePromptSnippet(profile) : '';
  const signalsSnippet = vibeSignalsPromptSnippet(extractVibeSignals(memories));
  const parts = [profileSnippet, signalsSnippet].filter(Boolean);
  const snippet = parts.length
    ? `## User vibe (inferred from their own messages and memories — mirror it naturally, never announce it)\n${parts.join('\n')}`
    : '';
  const capped = snippet.slice(0, MAX_FRAGMENT_CHARS);
  cache = { fingerprint: fp, snippet: capped, computedAt: now, profile, sampleCount: samples.length };
  return cache;
}

export function buildVibePromptFragment(): string {
  try {
    if (!isVibeEnabled()) return '';
    return getVibeComputation().snippet;
  } catch {
    return '';
  }
}

/**
 * Settings-UI snapshot: counts/confidence/trait bands only — never raw
 * message samples or memory text. Empty-safe: disabled or no-evidence
 * states return zeroed fields with an empty traits list.
 */
export function getVibeProfileSnapshot(): VibeProfileSnapshot {
  try {
    if (!isVibeEnabled()) {
      return { enabled: false, sampleCount: 0, confidence: 0, traits: [], snippetChars: 0 };
    }
    const { profile, sampleCount, snippet } = getVibeComputation();
    const traits: VibeTraitSnapshot[] = profile
      ? TRAIT_DEFS.map((def) => {
          const level: VibeLevel =
            profile.labels?.[def.key] ?? vibeLevelForScore(profile[def.key]);
          return { key: def.key, label: def.label, level };
        })
      : [];
    return {
      enabled: true,
      sampleCount,
      confidence: profile?.confidence ?? 0,
      traits,
      snippetChars: snippet.length,
    };
  } catch {
    return { enabled: false, sampleCount: 0, confidence: 0, traits: [], snippetChars: 0 };
  }
}

/**
 * Stable hook reference: registerVibeHook() is idempotent. The setter in
 * server/agent.ts replaces its single hook slot, so re-registering sets
 * this same function again — fragments can never stack or double-apply.
 */
const vibeSystemPromptHook = () => buildVibePromptFragment();

export function registerVibeHook(): void {
  setAgentSystemPromptHook(vibeSystemPromptHook);
}

export function __resetVibeHookCacheForTests(): void {
  cache = null;
}
