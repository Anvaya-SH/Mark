/**
 * Mark memory retrieval engine.
 *
 * Pure, dependency-free scoring used to rank semantic memories and per-chat
 * précis against a query. It blends lexical relevance (BM25), recency,
 * salience, reinforcement (access count), intent match, and exact-key boosts so
 * the strongest, most current facts about the user surface first — without
 * needing an embedding service.
 */
import type { MemoryItem, MemoryKind, SessionPrecis } from '../shared/types.ts';

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'of', 'to', 'in', 'on', 'at', 'by',
  'for', 'with', 'about', 'into', 'from', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'do', 'does', 'did', 'doing', 'have', 'has', 'had', 'i', 'me', 'my', 'mine', 'we', 'our', 'you',
  'your', 'he', 'she', 'it', 'they', 'them', 'this', 'that', 'these', 'those', 'what', 'which',
  'who', 'when', 'where', 'why', 'how', 'can', 'could', 'should', 'would', 'will', 'shall', 'may',
  'might', 'must', 'yes', 'so', 'just', 'very', 'really', 'please', 'hey', 'ok',
  'okay', 'mark', 'user', 'prefers', 'like', 'want', 'need', 'get', 'got', 'also', 'too', 'than',
]);

/** Small intent-expansion map so natural queries hit the right memories. */
const SYNONYMS: Record<string, string[]> = {
  buy: ['order', 'purchase', 'cart', 'shop', 'checkout', 'price', 'cost'],
  purchase: ['buy', 'order', 'cart', 'shop'],
  order: ['buy', 'purchase', 'cart', 'checkout'],
  music: ['song', 'track', 'playlist', 'spotify', 'audio'],
  schedule: ['meeting', 'calendar', 'event', 'appointment', 'invite'],
  meeting: ['schedule', 'calendar', 'call', 'standup'],
  code: ['codebase', 'repo', 'git', 'project', 'deploy', 'build'],
  weather: ['forecast', 'temperature', 'rain', 'climate'],
  news: ['headlines', 'digest', 'articles'],
  email: ['mail', 'inbox', 'message', 'draft'],
  call: ['phone', 'ring', 'dial'],
  prefer: ['favorite', 'favourite', 'like', 'love', 'always', 'habit', 'style'],
  goal: ['target', 'objective', 'habit', 'streak', 'plan'],
  project: ['workspace', 'repo', 'codebase', 'folder', 'directory'],
  reminder: ['remind', 'deadline', 'due', 'todo', 'follow', 'later'],
  contact: ['person', 'colleague', 'friend', 'team', 'boss', 'manager'],
  health: ['water', 'sleep', 'run', 'workout', 'gym', 'diet', 'calories'],
};

const KIND_TRIGGERS: Array<{ kind: MemoryKind; re: RegExp }> = [
  { kind: 'identity', re: /\b(i am|i'm|my name|call me|birthday|age\b|live in|based in|my email|my phone|my address|who am i)\b/i },
  { kind: 'preference', re: /\b(prefer|favourite|favorite|like|love|hate|always|never|style|theme|wallpaper|font|design|tone|voice)\b/i },
  { kind: 'project', re: /\b(project|repo|repository|workspace|codebase|app|build|deploy|ship|feature|bug|migrat)\b/i },
  { kind: 'contact', re: /\b(email|call|message|ping|meet|meeting with|colleague|friend|team|boss|manager|contact)\b/i },
  { kind: 'routine', re: /\b(every day|every morning|daily|weekly|routine|habit|streak|cadence|ritual)\b/i },
  { kind: 'reminder', re: /\b(remind|remember to|don'?t forget|deadline|due|follow up|todo|to-do|task)\b/i },
  { kind: 'goal', re: /\b(goal|target|objective|aim|plan to|want to achieve|milestone)\b/i },
];

export function stemLight(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`;
  if (word.endsWith('sses') || word.endsWith('ches') || word.endsWith('shes')) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1);
  if (word.endsWith('ing') && word.length > 5) return word.slice(0, -3);
  if (word.endsWith('ed') && word.length > 4) return word.slice(0, -2);
  return word;
}

export function tokenize(text: string): string[] {
  const raw = String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(' ')
    // Keep numeric tokens ("500", "2026") — they are the most discriminative
    // terms in prices/dates — and single digits. 'not'/'no' are deliberately
    // not stopwords so negated preferences can be told apart from positive ones.
    .filter((w) => (w.length >= 2 || /^\d$/.test(w) || /^[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]$/.test(w)) && !STOPWORDS.has(w));
  const out: string[] = [];
  for (const w of raw) {
    out.push(w);
    const stem = stemLight(w);
    if (stem !== w) out.push(stem);
    const syn = SYNONYMS[w];
    if (syn) for (const s of syn) out.push(s);
    // CJK runs have no spaces, so a whole-sentence token can never match a
    // short query ('抹茶' vs '抹茶を毎朝…'). Emit overlapping bigrams so
    // short CJK queries match inside longer CJK memories (and vice versa).
    const chars = [...w];
    if (chars.length > 2 && /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/.test(w)) {
      for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

export function tokenSet(text: string): Set<string> {
  return new Set(tokenize(text));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) if (b.has(t)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface CorpusStats {
  df: Map<string, number>;
  avgLen: number;
  n: number;
}

export function buildCorpusStats(docTokenLists: string[][]): CorpusStats {
  const df = new Map<string, number>();
  let total = 0;
  let tokens = 0;
  for (const list of docTokenLists) {
    if (list.length === 0) continue;
    total++;
    tokens += list.length;
    for (const term of new Set(list)) df.set(term, (df.get(term) || 0) + 1);
  }
  return { df, avgLen: total > 0 ? tokens / total : 1, n: Math.max(1, total) };
}

export function bm25(queryTokens: string[], docTokens: string[], stats: CorpusStats, k1 = 1.5, b = 0.75): number {
  if (docTokens.length === 0 || queryTokens.length === 0) return 0;
  const tf = new Map<string, number>();
  for (const t of docTokens) tf.set(t, (tf.get(t) || 0) + 1);
  let score = 0;
  const docLen = docTokens.length;
  for (const q of new Set(queryTokens)) {
    const f = tf.get(q);
    if (!f) continue;
    const df = stats.df.get(q) || 0;
    const idf = Math.log(1 + (stats.n - df + 0.5) / (df + 0.5));
    const denom = f + k1 * (1 - b + (b * docLen) / Math.max(1, stats.avgLen));
    score += idf * ((f * (k1 + 1)) / denom);
  }
  return score;
}

export function daysSince(iso: string | undefined, now: number): number {
  if (!iso) return 365;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 365;
  return Math.max(0, (now - t) / 86400000);
}

/** Exponential recency decay in [0, 1]; halfLife in days. */
export function recencyWeight(iso: string | undefined, now: number, halfLife = 21): number {
  const d = daysSince(iso, now);
  return Math.pow(0.5, d / halfLife);
}

const KIND_IMPORTANCE: Record<MemoryKind, number> = {
  identity: 1,
  preference: 0.9,
  project: 0.82,
  goal: 0.8,
  routine: 0.75,
  contact: 0.72,
  fact: 0.7,
  reminder: 0.78,
};

export function memoryImportance(m: MemoryItem): number {
  if (typeof m.importance === 'number' && Number.isFinite(m.importance)) return clamp01(m.importance);
  let base = m.kind ? KIND_IMPORTANCE[m.kind] : 0.65;
  if (m.scope === 'preferences') base = Math.max(base, 0.85);
  if (m.scope === 'projects') base = Math.max(base, 0.8);
  if (typeof m.confidence === 'number' && Number.isFinite(m.confidence)) {
    base = (base + clamp01(m.confidence)) / 2;
  }
  return clamp01(base);
}

function clamp01(x: number): number {
  if (typeof x !== 'number' || Number.isNaN(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/** Kind with scope fallback for legacy memories stored without a kind. */
function effectiveKind(m: MemoryItem): MemoryKind | undefined {
  if (m.kind) return m.kind;
  if (m.scope === 'preferences') return 'preference';
  if (m.scope === 'projects') return 'project';
  if (m.scope === 'organization') return 'contact';
  return 'fact';
}

export interface IntentProfile {
  kinds: Set<MemoryKind>;
  tokens: string[];
}

export function classifyIntent(query: string): IntentProfile {
  const kinds = new Set<MemoryKind>();
  for (const { kind, re } of KIND_TRIGGERS) {
    if (re.test(query)) kinds.add(kind);
  }
  return { kinds, tokens: tokenize(query) };
}

export interface ScoredMemory {
  memory: MemoryItem;
  score: number;
  parts: { lexical: number; recency: number; importance: number; reinforcement: number; intent: number; exact: number };
}

export interface RankMemoriesOptions {
  now?: number;
  limit?: number;
  kinds?: MemoryKind[];
}

/** Rank memories against a free-text query with a transparent score breakdown. */
export function rankMemories(
  memories: MemoryItem[],
  query: string,
  opts: RankMemoriesOptions = {}
): ScoredMemory[] {
  const now = opts.now ?? Date.now();
  const queryTokens = tokenize(query);
  const intent = classifyIntent(query);
  const normQuery = String(query || '').toLowerCase().trim();
  // Eligibility first (kind resolved with scope fallback so kind-less legacy
  // facts cannot leak through a kind filter), then corpus stats over the
  // eligible set only — rejected/filtered docs must not skew IDF.
  const eligible = memories.filter(
    (m) => m.status !== 'rejected' && (!opts.kinds || opts.kinds.includes(effectiveKind(m)!))
  );
  const corpus = buildCorpusStats(eligible.map((m) => tokenize(m.content)));

  const scored: ScoredMemory[] = eligible.map((m) => {
    const docTokens = tokenize(m.content);
    let lexical = bm25(queryTokens, docTokens, corpus);
    const recency = recencyWeight(m.lastSeenAt || m.extractedDate || m.createdAt, now, 21);
    const importance = memoryImportance(m);
    const reinforcement = Math.min(1, (m.accessCount || 0) / 8);
    let intentMatch = 0;
    const effKind = effectiveKind(m);
    if (effKind && intent.kinds.has(effKind)) intentMatch += 0.6;
    if (m.pinned) intentMatch += 0.5;
    let exact = 0;
    const lower = m.content.toLowerCase();
    if (normQuery.length >= 4 && lower.includes(normQuery)) exact += 2;
    if (m.subjectKey) {
      // Whole-segment match only: query token "art" must not hit "artwork".
      const segments = m.subjectKey.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      const segmentTokens = new Set<string>();
      for (const seg of segments) {
        segmentTokens.add(seg);
        segmentTokens.add(stemLight(seg));
      }
      if (queryTokens.some((t) => segmentTokens.has(t))) exact += 2.5;
    }
    if (queryTokens.length > 0 && queryTokens.every((t) => docTokens.includes(t))) {
      exact += 1;
      // Title-like exact name: a short memory containing every query token
      // is the named thing itself, not a generic mention of it. Boost it so
      // a long, recent, oft-repeated decoy cannot outrank the exact match
      // on recency/importance alone.
      if (docTokens.length <= 12) exact += 1;
    }

    // Normalize BM25 (unbounded) into a bounded lexical signal.
    const lexicalNorm = lexical / (1 + lexical);
    const score =
      lexicalNorm * 1.15 +
      recency * 0.35 +
      importance * 0.5 +
      reinforcement * 0.2 +
      intentMatch * 0.45 +
      exact * 0.35;

    return {
      memory: m,
      score,
      parts: { lexical: lexicalNorm, recency, importance, reinforcement, intent: intentMatch, exact },
    };
  });

  // For a specific query, recency and importance only rank matching memories;
  // they must not make an unrelated memory relevant. Pinned memories remain eligible.
  const matching = normQuery
    ? scored.filter((s) => s.memory.pinned || s.parts.lexical > 0 || s.parts.exact > 0)
    : scored;
  matching.sort((a, b) => b.score - a.score || (b.memory.lastSeenAt || b.memory.createdAt).localeCompare(a.memory.lastSeenAt || a.memory.createdAt));
  return opts.limit === undefined ? matching : matching.slice(0, Math.max(0, Math.floor(opts.limit)) || 0);
}

export interface ScoredPrecis {
  precis: SessionPrecis;
  score: number;
}

/** How strongly a query asks about recent things (0..1). */
export function temporalFreshnessHint(query: string): number {
  const q = String(query || '').toLowerCase();
  if (/\b(right now|just now|today|tonight|this morning|this afternoon|this evening)\b/.test(q)) return 1;
  if (/\b(yesterday|last night|earlier|recently|lately|these days|current|currently|nowadays)\b/.test(q)) return 0.8;
  if (/\b(this week|past week|last week|few days)\b/.test(q)) return 0.6;
  if (/\b(this month|past month|last month)\b/.test(q)) return 0.4;
  if (/\b(last year|years ago|back in|long ago)\b/.test(q)) return 0.1;
  return 0;
}

/**
 * Maximal-marginal-relevance selection: pick a small, high-scoring but *diverse*
 * set so one topic cannot crowd out the rest of what the user cares about.
 */
export function selectDiverseMemories(scored: ScoredMemory[], k: number, lambda = 0.72): ScoredMemory[] {
  if (k <= 0) return [];
  if (scored.length <= k) return scored;
  const pool = scored.map((s) => ({ s, tokens: tokenSet(s.memory.content) }));
  const maxScore = Math.max(...pool.map((p) => p.s.score));
  const minScore = Math.min(...pool.map((p) => p.s.score));
  const span = Math.max(1e-6, maxScore - minScore);
  const norm = (x: number) => (x - minScore) / span;
  // Pinned memories are promised always-on context ('pinned: always injected');
  // MMR must never diversity-drop them, so pre-select them (best score first).
  const pinnedPool = pool.filter((p) => p.s.memory.pinned).sort((x, y) => y.s.score - x.s.score);
  const selected: typeof pool = pinnedPool.slice(0, k);
  const pinnedSet = new Set(selected);
  const remaining = pool.filter((p) => !pinnedSet.has(p));
  while (selected.length < k && remaining.length > 0) {
    let bestIdx = 0;
    let bestVal = -Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const rel = norm(remaining[i].s.score);
      const sim = selected.length === 0 ? 0 : Math.max(...selected.map((sel) => jaccard(sel.tokens, remaining[i].tokens)));
      const val = lambda * rel - (1 - lambda) * sim;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = i;
      }
    }
    selected.push(remaining[bestIdx]);
    remaining.splice(bestIdx, 1);
  }
  return selected.map((p) => p.s);
}

/** Rank past-session précis for cross-chat recall (title/topics/entities weighted). */
export function rankPrecis(precisList: SessionPrecis[], query: string, opts: RankMemoriesOptions = {}): ScoredPrecis[] {
  const now = opts.now ?? Date.now();
  const queryTokens = tokenize(query);
  const temporal = temporalFreshnessHint(query);
  const docs = precisList.map((p) => [
    ...tokenize(p.title),
    ...tokenize(p.title),
    ...tokenize(p.summary),
    ...p.bullets.flatMap((b) => tokenize(b)),
    ...p.topics.flatMap((t) => tokenize(t)),
    ...p.topics.flatMap((t) => tokenize(t)),
    ...p.entities.flatMap((e) => tokenize(e)),
    ...p.entities.flatMap((e) => tokenize(e)),
  ]);
  const corpus = buildCorpusStats(docs);
  const halfLife = temporal >= 0.6 ? 5 : 14;
  const internal = precisList.map((p, i) => {
    const lexical = bm25(queryTokens, docs[i], corpus);
    const lexicalNorm = lexical / (1 + lexical);
    const recency = recencyWeight(p.updatedAt, now, halfLife);
    // Exact title match is the strongest précis signal: a chat titled with
    // the queried name must outrank a recent generic chat that merely
    // repeats the words in its summary.
    let titleBonus = 0;
    const normQ = String(query || '').toLowerCase().trim();
    const titleLower = String(p.title || '').toLowerCase();
    if (normQ.length >= 4 && titleLower.includes(normQ)) {
      titleBonus = 0.75;
    } else if (queryTokens.length > 0) {
      const titleTokens = tokenize(p.title);
      if ([...new Set(queryTokens)].every((t) => titleTokens.includes(t))) titleBonus = 0.4;
    }
    const score = lexicalNorm * 1.2 + recency * (0.4 + temporal * 0.4) + Math.min(1, p.messageCount / 20) * 0.1 + titleBonus;
    return { precis: p, score, lexical };
  });
  // Mirror rankMemories: with a real query, recency/popularity alone must not
  // surface an unrelated chat. Empty/stopword-only queries keep every précis.
  const filtered: ScoredPrecis[] = (queryTokens.length > 0 ? internal.filter((s) => s.lexical > 0) : internal).map(
    ({ precis: p, score }) => ({ precis: p, score }),
  );
  filtered.sort((a, b) => b.score - a.score || b.precis.updatedAt.localeCompare(a.precis.updatedAt));
  return opts.limit === undefined ? filtered : filtered.slice(0, Math.max(0, Math.floor(opts.limit)) || 0);
}
