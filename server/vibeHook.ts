/**
 * Vibe wiring (orchestrator integration, 2026-12-14 sprint).
 * Registers the agent system-prompt hook (server/agent.ts seam from A14)
 * with a fragment inferred from the user's own recent messages
 * (server/vibeProfile.ts) and durable communication memories
 * (server/memoryVibe.ts). Cached: inference over 500 samples took ~0.7s,
 * so it recomputes only when the fingerprint changes (or every 10 min).
 * Opt-out: autonomySettings.vibeEnabled === false. Any failure -> no fragment.
 */
import { setAgentSystemPromptHook } from './agent.ts';
import { getMemories, getMessages, listConversations } from './db.ts';
import { inferVibeProfile, vibePromptSnippet } from './vibeProfile.ts';
import { extractVibeSignals, vibeSignalsPromptSnippet } from './memoryVibe.ts';
import { getAutonomySettings } from './autonomyStores.ts';

const MAX_CONVERSATIONS = 10;
const MAX_MESSAGES_PER_CONVERSATION = 28;
const MAX_SAMPLES = 200;
const MAX_SAMPLE_CHARS = 2000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_FRAGMENT_CHARS = 1600;

let cache: { fingerprint: string; snippet: string; computedAt: number } | null = null;

function fingerprint(conversationCount: number, memoryCount: number, latestUpdatedAt: string): string {
  return `${conversationCount}:${memoryCount}:${latestUpdatedAt}`;
}

export function buildVibePromptFragment(): string {
  try {
    if (getAutonomySettings().vibeEnabled === false) return '';
    const conversations = listConversations();
    const memories = getMemories();
    const latestUpdatedAt = conversations[0]?.updatedAt ?? '';
    const fp = fingerprint(conversations.length, memories.length, latestUpdatedAt);
    const now = Date.now();
    if (cache && cache.fingerprint === fp && now - cache.computedAt < CACHE_TTL_MS) {
      return cache.snippet;
    }
    const samples: string[] = [];
    for (const conv of conversations.slice(0, MAX_CONVERSATIONS)) {
      if (samples.length >= MAX_SAMPLES) break;
      const messages = getMessages(conv.id, { limit: MAX_MESSAGES_PER_CONVERSATION });
      for (const m of messages) {
        if (samples.length >= MAX_SAMPLES) break;
        if (m.role !== 'user' || typeof m.content !== 'string') continue;
        const text = m.content.trim();
        if (text) samples.push(text.slice(0, MAX_SAMPLE_CHARS));
      }
    }
    const profileSnippet = samples.length >= 3 ? vibePromptSnippet(inferVibeProfile(samples)) : '';
    const signalsSnippet = vibeSignalsPromptSnippet(extractVibeSignals(memories));
    const parts = [profileSnippet, signalsSnippet].filter(Boolean);
    const snippet = parts.length
      ? `## User vibe (inferred from their own messages and memories — mirror it naturally, never announce it)\n${parts.join('\n')}`
      : '';
    const capped = snippet.slice(0, MAX_FRAGMENT_CHARS);
    cache = { fingerprint: fp, snippet: capped, computedAt: now };
    return capped;
  } catch {
    return '';
  }
}

export function registerVibeHook(): void {
  setAgentSystemPromptHook(() => buildVibePromptFragment());
}

export function __resetVibeHookCacheForTests(): void {
  cache = null;
}