/**
 * Assembles the memory block injected into Mark's system prompt each turn.
 *
 * Layered, strongest-first and size-budgeted: a synthesized user profile,
 * query-relevant memories (MMR-diverse), a working summary of the current chat
 * when it is long, the previous chat's précis (for seamless continuity), and a
 * ranked précis index. When a précis is not granular enough the model is told to
 * call the recall tools for the exact messages.
 */
import { bumpMemoryAccess, getConversationPrecisIndex, getMemories, getMessages, getSessionPrecis } from './db.ts';
import { dreamBriefingStore } from './autonomyStores.ts';
import { buildBriefingPreamble } from './dreamBriefing.ts';
import { scrubSensitiveText } from './dlp.ts';
import { jaccard, memoryImportance, rankMemories, rankPrecis, selectDiverseMemories, tokenize } from './memoryRetrieval.ts';
import type { MemoryItem, MemoryKind, SessionPrecis } from '../shared/types.ts';

export interface AgentMemoryContext {
  prompt: string;
  profile: MemoryItem[];
  relevant: MemoryItem[];
  lastSession?: SessionPrecis;
  precisIndex: SessionPrecis[];
}

const PROFILE_KINDS = new Set<MemoryKind>(['identity', 'preference']);
const MAX_PROMPT_CHARS = 4200;
const WORKING_MEMORY_MIN_MESSAGES = 14;
const WORKING_MEMORY_KEEP = 6;

const PROFILE_GROUPS: Array<{ label: string; kind: MemoryKind; max: number }> = [
  { label: 'Identity', kind: 'identity', max: 3 },
  { label: 'Preferences', kind: 'preference', max: 6 },
  { label: 'Active projects', kind: 'project', max: 3 },
  { label: 'People', kind: 'contact', max: 3 },
  { label: 'Goals', kind: 'goal', max: 3 },
  { label: 'Routines', kind: 'routine', max: 2 },
  { label: 'Open loops', kind: 'reminder', max: 2 },
  { label: 'Facts', kind: 'fact', max: 3 },
];

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const it of items) {
    if (seen.has(it.id)) continue;
    seen.add(it.id);
    out.push(it);
  }
  return out;
}

/** Slice without splitting a surrogate pair at the boundary (emoji-safe). */
function sliceSafe(text: string, max: number): string {
  const sliced = text.slice(0, max);
  const last = sliced.charCodeAt(sliced.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
}

function oneLine(text: string, max = 220): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${sliceSafe(clean, max - 1)}…` : clean;
}

// DLP boundary for context snippets: mirror the extraction-side definition of
// secret-shaped text (memoryEngine SECRET_LINE_RE + PEM + credential scrub)
// so a legacy/seeded secret-bearing row can never surface in the prompt,
// profile lines, or search results.
const SECRET_LINE_RE = /((?:api[_-]?key|secret|token|password|private[_-]?key)\s*[:=]\s*\S+|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9]{10,})/i;

function hasSensitiveText(text: unknown): boolean {
  const s = String(text || '');
  return SECRET_LINE_RE.test(s) || /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i.test(s) || scrubSensitiveText(s) !== s;
}

/** Drop secret-shaped lines, then scrub credential assignments from the rest. */
function safeContextText(text: unknown): string {
  const kept = String(text || '')
    .split('\n')
    .filter((line) => !hasSensitiveText(line))
    .join('\n');
  return scrubSensitiveText(kept);
}

function snippet(text: unknown, max = 220): string {
  return oneLine(safeContextText(text), max);
}

const NEGATION_TOKENS = new Set([
  'not', 'no', 'never', 'none', 'without',
  'doesn', 'don', 'isn', 'aren', 'wasn', 'weren', 'won', 'cant', 'couldn', 'shouldn', 'hasn', 'haven',
  'doesnt', 'dont', 'isnt', 'arent', 'wasnt', 'werent', 'wont', 'hasnt', 'havent',
]);

function hasNegation(text: string): boolean {
  return tokenize(text).some((t) => NEGATION_TOKENS.has(t));
}

const TOPIC_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'with', 'is', 'are', 'was',
  'user', 'prefers', 'prefer', 'does', 'do', 'did',
]);

/**
 * Raw topic tokens with negation markers removed, for polarity-aware
 * dedupe. Deliberately NOT the retrieval tokenizer: its stem/synonym
 * expansion is asymmetric ('prefer' expands, the stripped 'Prefers' lead
 * does not), which hid the overlap between a statement and its negation.
 */
function topicTokens(text: string): Set<string> {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !TOPIC_STOPWORDS.has(w) && !NEGATION_TOKENS.has(w)),
  );
}

function kindOf(m: MemoryItem): MemoryKind {
  if (m.kind) return m.kind;
  if (m.scope === 'preferences') return 'preference';
  if (m.scope === 'projects') return 'project';
  if (m.scope === 'organization') return 'contact';
  return 'fact';
}

/** Strip the extraction-only lead-in so profile lines read naturally. */
function stripLead(content: string): string {
  const cleaned = String(content || '')
    .replace(/^(user preference|preference|active project|active coding project|scheduled routine|routine|reminder|contact|active home item|user is|user)\s*[:\-]\s*/i, '')
    .replace(/^prefers\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 120 ? `${sliceSafe(cleaned, 117)}…` : cleaned;
}

/** Select always-on profile facts: pinned, identity, or preference memories. */
export function selectProfileMemories(memories: MemoryItem[], limit = 16): MemoryItem[] {
  // Defense in depth: callers pre-filter to accepted, but a rejected entry
  // (or an unpinned pending one) must never become always-on profile text.
  const eligible = memories.filter(
    (m) =>
      typeof m.content === 'string' &&
      !hasSensitiveText(m.content) &&
      m.status !== 'rejected' &&
      (m.pinned || m.status === 'accepted') &&
      (m.pinned || PROFILE_KINDS.has(kindOf(m)) || m.scope === 'preferences'),
  );
  const kindRank = (m: MemoryItem) => (kindOf(m) === 'identity' ? 0 : kindOf(m) === 'preference' ? 1 : 2);
  return eligible
    .map((m) => ({
      m,
      imp:
        typeof m.importance === 'number' && Number.isFinite(m.importance)
          ? m.importance
          : typeof m.confidence === 'number' && Number.isFinite(m.confidence)
            ? m.confidence
            : kindOf(m) === 'identity'
              ? 1
              : 0.85,
    }))
    .sort(
      (a, b) =>
        Number(b.m.pinned) - Number(a.m.pinned) ||
        kindRank(a.m) - kindRank(b.m) ||
        b.imp - a.imp ||
        (b.m.lastSeenAt || b.m.createdAt).localeCompare(a.m.lastSeenAt || a.m.createdAt),
    )
    .slice(0, Math.max(0, limit))
    .map((x) => x.m);
}

export interface SynthesizedProfile {
  lines: string[];
  used: MemoryItem[];
}

/**
 * Collapse raw facts into a compact, grouped profile that reads like a dossier
 * instead of a flat dump — fewer tokens, higher signal.
 */
export function synthesizeProfile(memories: MemoryItem[]): SynthesizedProfile {
  const lines: string[] = [];
  const used: MemoryItem[] = [];
  const claimed = new Set<string>();

  for (const group of PROFILE_GROUPS) {
    const items = memories.filter(
      (m) =>
        !claimed.has(m.id) &&
        typeof m.content === 'string' &&
        !hasSensitiveText(m.content) &&
        kindOf(m) === group.kind &&
        m.status !== 'rejected' &&
        (m.pinned || m.status === 'accepted'),
    );
    const picked: Array<{ text: string; tokens: Set<string>; negated: boolean; memory: MemoryItem }> = [];
    for (const m of items) {
      claimed.add(m.id);
      if (picked.length >= group.max) break;
      const text = stripLead(m.content);
      if (!text) continue;
      // Compare on negation-stripped topic tokens: a negated statement about
      // the same topic ("does not prefer quiet mornings…") overlaps its
      // positive twin almost completely once 'not' is set aside, while raw
      // tokens (plus synonym expansion) hide that overlap.
      const tokens = topicTokens(text);
      const negated = hasNegation(text);
      const dupIdx = picked.findIndex((e) => jaccard(e.tokens, tokens) > 0.7);
      if (dupIdx === -1) {
        picked.push({ text, tokens, negated, memory: m });
        used.push(m);
        continue;
      }
      // Same topic, opposite polarity: the fresher statement supersedes in
      // the profile instead of the stale positive silently winning by
      // importance order. Same-polarity paraphrases still collapse.
      const prev = picked[dupIdx];
      const candidateTime = m.lastSeenAt || m.createdAt || '';
      const prevTime = prev.memory.lastSeenAt || prev.memory.createdAt || '';
      if (prev.negated !== negated && candidateTime > prevTime) {
        const usedIdx = used.indexOf(prev.memory);
        if (usedIdx >= 0) used[usedIdx] = m;
        else used.push(m);
        picked[dupIdx] = { text, tokens, negated, memory: m };
      }
    }
    if (picked.length > 0) lines.push(`- **${group.label}:** ${picked.map((e) => e.text).join('; ')}`);
  }
  return { lines, used };
}

export interface BuildContextOptions {
  conversationId?: string;
  query?: string;
  memoryLimit?: number;
  precisLimit?: number;
  trackAccess?: boolean;
  includeBriefing?: boolean;
  /**
   * Explicit context scope for isolation: null declares a main (non-project)
   * chat, so project-scoped memories are excluded from profile and relevant
   * memories; a string declares a project chat (project-scoped memories
   * included); undefined keeps the legacy unfiltered behaviour for callers
   * that do not declare a context. Memory rows carry scope but no projectId,
   * so per-project partitioning inside the projects scope is not possible
   * with the current schema.
   */
  projectId?: string | null;
}

export function buildAgentMemoryContext(opts: BuildContextOptions = {}): AgentMemoryContext {
  const query = opts.query || '';
  const memoryLimit = opts.memoryLimit ?? 8;
  const precisLimit = opts.precisLimit ?? 5;

  const mainContext = opts.projectId === null;
  const allMemories = getMemories().filter(
    (m) =>
      m.status === 'accepted' &&
      typeof m.content === 'string' &&
      !hasSensitiveText(m.content) &&
      !(mainContext && m.scope === 'projects'),
  );
  const profileSources = selectProfileMemories(allMemories);
  const { lines: profileLines, used: profileUsed } = synthesizeProfile(profileSources);
  const profileUsedIds = new Set(profileUsed.map((m) => m.id));

  const ranked = rankMemories(allMemories, query, { limit: 30 }).filter((s) => !profileUsedIds.has(s.memory.id));
  const diverse = selectDiverseMemories(ranked, memoryLimit).map((s) => s.memory);
  const relevant = dedupeById([...profileUsed, ...diverse]);

  const sections: Array<{ priority: number; text: string }> = [];

  if (profileLines.length > 0) {
    sections.push({ priority: 1, text: ['## User profile (what Mark knows)', ...profileLines].join('\n') });
  }

  if (diverse.length > 0) {
    sections.push({
      priority: 2,
      text: ['## Relevant memories for this request', ...diverse.map((m) => `- ${oneLine(m.content)}`)].join('\n'),
    });
  }

  // Working memory: keep the shape of a long current chat even after early turns scroll away.
  if (opts.conversationId) {
    const msgs = getMessages(opts.conversationId);
    if (msgs.length >= WORKING_MEMORY_MIN_MESSAGES) {
      const self = getSessionPrecis(opts.conversationId);
      const bulletLines = self ? self.bullets.slice(-WORKING_MEMORY_KEEP).map((b) => `  • ${snippet(b, 150)}`) : [];
      if (bulletLines.length > 0) {
        sections.push({
          priority: 3,
          text: [
            '## This chat so far (keep continuity inside this long conversation)',
            ...bulletLines,
          ].join('\n'),
        });
      }
    }
  }

  const precisPool = getConversationPrecisIndex(opts.conversationId, 12);
  const lastSession = precisPool[0];
  const last = lastSession && lastSession.conversationId !== opts.conversationId ? lastSession : undefined;
  if (last) {
    sections.push({
      priority: 4,
      text: [
        '## Your most recent chat with this user (continuity — pick up naturally, do not ask them to repeat)',
        `- [${last.updatedAt.slice(0, 10)}] "${snippet(last.title, 60)}": ${snippet(last.summary)}`,
        ...last.bullets.slice(0, 5).map((b) => `  • ${snippet(b, 160)}`),
      ].join('\n'),
    });
  }

  const related = rankPrecis(precisPool, query, { limit: precisLimit }).map((s) => s.precis);
  const precisIndex: SessionPrecis[] = [];
  const seenConv = new Set<string>();
  for (const p of [last, ...related].filter(Boolean) as SessionPrecis[]) {
    if (seenConv.has(p.conversationId)) continue;
    seenConv.add(p.conversationId);
    precisIndex.push(p);
    if (precisIndex.length >= precisLimit) break;
  }
  const otherIndex = precisIndex.filter((p) => p.conversationId !== last?.conversationId && p.conversationId !== opts.conversationId);
  if (otherIndex.length > 0) {
    sections.push({
      priority: 5,
      text: [
        '## Related past chats (précis index)',
        ...otherIndex.map((p) =>
          [
            `- [${p.conversationId} | ${p.updatedAt.slice(0, 10)}] "${snippet(p.title, 60)}": ${snippet(p.summary)}`,
            ...p.bullets.slice(0, 3).map((b) => `    • ${snippet(b, 150)}`),
          ].join('\n')
        ),
      ].join('\n'),
    });
  }

  // Claim the briefing only after every fallible read above has succeeded:
  // claim() is the deliver-once boundary, so a throw during assembly must
  // not burn an undelivered briefing. It remains priority 0 in the prompt.
  if (opts.includeBriefing) {
    try {
      const preamble = buildBriefingPreamble(dreamBriefingStore.claim());
      const safePreamble = preamble ? safeContextText(preamble) : null;
      if (safePreamble && safePreamble.trim()) sections.push({ priority: 0, text: safePreamble });
    } catch {
      /* briefing delivery is best-effort and deliver-once */
    }
  }

  // Assemble under a size budget, highest priority first. An oversized
  // section is truncated to the remaining budget when at least half of it
  // (or all of it, when nothing is kept yet) can survive; otherwise it is
  // skipped whole and smaller later sections still get their chance — the
  // old code broke out entirely, dropping every later section.
  sections.sort((a, b) => a.priority - b.priority);
  const kept: string[] = [];
  let used = 0;
  for (const s of sections) {
    const sep = kept.length > 0 ? 2 : 0;
    const remaining = MAX_PROMPT_CHARS - used - sep;
    if (remaining < 160) continue;
    if (s.text.length <= remaining) {
      kept.push(s.text);
      used += sep + s.text.length;
      continue;
    }
    // Priority sections (briefing 0, profile 1, relevant 2) truncate-survive:
    // they take what budget remains instead of being skipped whole while
    // lower-priority bulk sections (working memory, precis) spend it.
    // Bulk sections keep the skip-whole behaviour so a smaller later
    // section can still fit after an oversized one is dropped.
    if (kept.length === 0 || s.priority <= 2 || remaining >= s.text.length / 2) {
      const slice = sliceSafe(s.text, Math.max(0, remaining - 1));
      const lastNl = slice.lastIndexOf('\n');
      const cut = lastNl > remaining * 0.6 ? slice.slice(0, lastNl) : slice;
      kept.push(cut + '…');
      used += sep + cut.length + 1;
    }
    // else: skip this section whole; a later, smaller section may still fit.
  }

  const MEMORY_RULE =
    'Memory rule: use the profile, memories and précis above for continuity and planning. When you need exact items, prices, names, decisions, dates, or wording from an earlier chat, call `mark_recall_session` (keyword or date), `mark_read_session` (full session by conversation_id), or `mark_search_memory` instead of guessing.';
  if (kept.length > 0 && used + 2 + MEMORY_RULE.length <= MAX_PROMPT_CHARS) {
    kept.push(MEMORY_RULE);
    used += 2 + MEMORY_RULE.length;
  }

  const prompt = kept.length > 0 ? `\n\n${kept.join('\n\n')}` : '';

  if (opts.trackAccess !== false && relevant.length > 0) {
    // Reinforce only memories actually visible in the kept prompt; bumping
    // truncated-out entries would falsely boost them in future ranking.
    const visible = relevant.filter((m) => {
      const needles = [stripLead(m.content).slice(0, 60), oneLine(m.content, 220).slice(0, 60)];
      return needles.some((n) => n.length >= 10 && prompt.includes(n));
    });
    if (visible.length > 0) bumpMemoryAccess(visible.map((m) => m.id));
  }

  return { prompt, profile: profileSources, relevant, lastSession: last ?? lastSession, precisIndex };
}

/** Tool/API entry point: the synthesized profile lines only. */
export function profileLines(memories?: MemoryItem[]): string[] {
  const raw = memories ?? getMemories().filter((m) => m.status === 'accepted');
  const source = raw.filter((m) => typeof m.content === 'string' && !hasSensitiveText(m.content));
  return synthesizeProfile(selectProfileMemories(source)).lines;
}

export interface ScoredMemoryView {
  id: string;
  content: string;
  kind?: string;
  scope: string;
  importance: number;
  score: number;
}

/** Tool/API entry point: rank user memories against a free-text query. */
export function searchMemories(query: string, limit = 10): ScoredMemoryView[] {
  const memories = getMemories().filter(
    (m) => m.status === 'accepted' && typeof m.content === 'string' && !hasSensitiveText(m.content),
  );
  return rankMemories(memories, query, { limit }).map((s) => ({
    id: s.memory.id,
    content: s.memory.content,
    kind: s.memory.kind,
    scope: s.memory.scope,
    importance: memoryImportance(s.memory),
    score: Number(s.score.toFixed(4)),
  }));
}

