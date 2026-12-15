/**
 * Vibe profile engine (slice A01).
 *
 * Pure, dependency-light, deterministic heuristics — no model call, no I/O.
 * Infers how a user writes (formality, brevity, humour, directness, emoji,
 * technical depth, decision style, greeting/signoff habits) from message
 * samples and/or accepted-memory strings, so the agent can mirror the user
 * ("Mirror the user's: ... Never: ...") instead of imposing one house style.
 *
 * Orchestrator wiring (agent.ts) is intentionally out of scope for this slice:
 * call inferVibeProfile(userSamples), persist/merge with mergeVibeProfiles,
 * and inject vibePromptSnippet(profile) (empty string when evidence is thin).
 *
 * v2 additions are backward-compatible: roman-Hindi/code-switch detection,
 * question-vs-command style, per-topic (technical/reflective/other) brevity
 * buckets, and thin-evidence confidence calibration. Older persisted or
 * hand-built profiles without the new fields are read defensively.
 */

export type DecisionStyle = 'directive' | 'exploratory' | 'deliberative' | 'deferential' | 'balanced';
export type GreetingHabit = 'formal' | 'warm' | 'playful' | 'minimal' | 'none' | 'mixed';
export type SignoffHabit = GreetingHabit;
export type VibeLevel = 'very low' | 'low' | 'moderate' | 'high' | 'very high';

export interface VibeSampleInput {
  text: string;
  /** Assistant/system samples are excluded: the profile describes the user. */
  role?: string;
  /** Relative evidence weight, clamped to [0.25, 4]. Default 1. */
  weight?: number;
}

export interface VibeOptions {
  /** Most recent non-empty samples kept. Default 500. Clamped [1, 5000]. */
  maxSamples?: number;
  /** Per-sample character cap (NFC-normalised). Default 20000. Clamped [100, 200000]. */
  maxSampleChars?: number;
}

export interface VibeStats {
  sampleCount: number;
  effectiveSampleWeight: number;
  ignoredSampleCount: number;
  truncatedSampleCount: number;
  wordCount: number;
  emojiCount: number;
  tokenCount: number;
  sentenceCount: number;
  avgWordsPerMessage: number;
  medianWordsPerMessage: number;
  avgSentenceLengthWords: number;
  exclamationCount: number;
  questionCount: number;
  questionRate: number;
  exclamationRate: number;
  uppercaseWordCount: number;
  contractionCount: number;
  greetingCount: number;
  signoffCount: number;
  codeSpanCount: number;
  linkCount: number;
  listLineRatio: number;
  imperativeRatio: number;
  hedgeHitsPer100Words: number;
  slangHitsPer100Words: number;
  formalPhraseHitsPer100Words: number;
  technicalHitsPer100Words: number;
  humorHitsPer100Words: number;
  emojiPer100Words: number;
  /** Weighted '?' count per sample (v2). */
  questionsPerSample: number;
  /** Weighted imperative-segment count per sample (v2). */
  imperativePerSample: number;
  /** All-caps word tokens / letter tokens in [0,1] (v2; shouting signal). */
  uppercaseRatio: number;
  /** Roman-Hindi (Hinglish) lexicon token hits, weighted (v2). */
  romanHindiTokenCount: number;
  /** Roman-Hindi tokens / Latin-script tokens in [0,1] (v2). */
  romanHindiRatio: number;
  /** Samples classified as Hinglish (roman Hindi + English), weighted (v2). */
  hinglishSampleCount: number;
  /** Share of sample weight classified as mixed-language (v2). */
  codeSwitchingRatio: number;
}

export interface VibeLabels {
  formality: VibeLevel;
  brevity: VibeLevel;
  humor: VibeLevel;
  directness: VibeLevel;
  emojiTolerance: VibeLevel;
  technicalDepth: VibeLevel;
}

export interface DecisionStyleScores {
  directive: number;
  exploratory: number;
  deliberative: number;
  deferential: number;
}

export type QuestionStyle = 'question-heavy' | 'command-heavy' | 'balanced';

/**
 * Average message length for one cheaply derivable topic bucket. Samples carry
 * no topic labels, so the only robust buckets are technical (technical/code
 * signal present), reflective (exploratory/deliberative phrasing, no technical
 * signal) and other. Buckets are exposed raw; guidance uses a bucket only
 * when it holds >= 2 samples.
 */
export interface TopicBrevityBucket {
  topic: 'technical' | 'reflective' | 'other';
  sampleCount: number;
  avgWordsPerMessage: number;
}

export interface VibeProfile {
  /** 0 = very casual/slang, 1 = formal/polished. */
  formality: number;
  /** 1 = prefers terse, lead-with-answer replies; 0 = prefers detail. */
  brevity: number;
  /** 0 = no humour signal, 1 = playful. `humour` is an identical alias. */
  humor: number;
  humour: number;
  /** 1 = blunt/imperative, 0 = hedged/diplomatic. */
  directness: number;
  /** 0 = never uses emoji, 1 = emoji-dense. */
  emojiTolerance: number;
  /** 0 = plain language, 1 = dense technical/code vocabulary. */
  technicalDepth: number;
  decisionStyle: DecisionStyle;
  decisionStyleScores: DecisionStyleScores;
  greetingHabit: GreetingHabit;
  signoffHabit: SignoffHabit;
  /** 0..1 overall evidence strength (words + distinct samples). */
  confidence: number;
  sampleCount: number;
  effectiveSampleWeight: number;
  labels: VibeLabels;
  scripts: string[];
  codeSwitching: boolean;
  /** Additive v2 fields; optional so older hand-built/persisted profiles stay valid. */
  romanHindiRatio?: number;
  codeSwitchingRatio?: number;
  questionsPerSample?: number;
  imperativePerSample?: number;
  questionStyle?: QuestionStyle;
  topicBrevity?: TopicBrevityBucket[];
  /** Relative spread (max-min)/max of eligible topic-bucket averages, [0,1]. */
  brevityVariance?: number;
  stats: VibeStats;
}

export const MAX_VIBE_SNIPPET_WORDS = 120;
export const MAX_VIBE_SAMPLE_CHARS = 20000;
export const MAX_VIBE_SAMPLES = 500;
/** Snippets are withheld below this evidence level (e.g. a lone "hi"). */
export const VIBE_SNIPPET_MIN_CONFIDENCE = 0.12;

const BT = String.fromCharCode(96); // backtick, avoids literal in regex-less code

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}
function clampScore(n: unknown, fallback = 0.5): number {
  const v = typeof n === 'number' ? n : Number.NaN;
  return Number.isFinite(v) ? clamp01(v) : fallback;
}
function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
const r3 = (n: number) => round(clamp01(n), 3);
const r4 = (n: number) => round(clamp01(n), 4);
/** Non-negative per-sample rate rounded to 4dp; unlike r4 it does not clamp to 1
 * (a sample can contain several questions/imperatives). */
function perSampleRate(v: unknown): number {
  const n = typeof v === 'number' ? v : Number.NaN;
  return Number.isFinite(n) && n > 0 ? round(n, 4) : 0;
}
/** Saturating 0..1 map for "hits per 100 words": rate == scale gives ~0.63. */
function saturate(ratePer100: number, scale: number): number {
  if (!(ratePer100 > 0)) return 0;
  return 1 - Math.exp(-ratePer100 / scale);
}

export function vibeLevelForScore(score: number): VibeLevel {
  const s = clampScore(score);
  if (s < 0.2) return 'very low';
  if (s < 0.4) return 'low';
  if (s < 0.6) return 'moderate';
  if (s < 0.8) return 'high';
  return 'very high';
}
export const vibeLevel = vibeLevelForScore;

function labelsFor(p: Pick<VibeProfile, 'formality' | 'brevity' | 'humor' | 'directness' | 'emojiTolerance' | 'technicalDepth'>): VibeLabels {
  return {
    formality: vibeLevelForScore(p.formality),
    brevity: vibeLevelForScore(p.brevity),
    humor: vibeLevelForScore(p.humor),
    directness: vibeLevelForScore(p.directness),
    emojiTolerance: vibeLevelForScore(p.emojiTolerance),
    technicalDepth: vibeLevelForScore(p.technicalDepth),
  };
}

function emptyStats(): VibeStats {
  return {
    sampleCount: 0, effectiveSampleWeight: 0, ignoredSampleCount: 0, truncatedSampleCount: 0,
    wordCount: 0, emojiCount: 0, tokenCount: 0, sentenceCount: 0,
    avgWordsPerMessage: 0, medianWordsPerMessage: 0, avgSentenceLengthWords: 0,
    exclamationCount: 0, questionCount: 0, questionRate: 0, exclamationRate: 0,
    uppercaseWordCount: 0, contractionCount: 0, greetingCount: 0, signoffCount: 0,
    codeSpanCount: 0, linkCount: 0, listLineRatio: 0, imperativeRatio: 0,
    hedgeHitsPer100Words: 0, slangHitsPer100Words: 0, formalPhraseHitsPer100Words: 0,
    technicalHitsPer100Words: 0, humorHitsPer100Words: 0, emojiPer100Words: 0,
    questionsPerSample: 0, imperativePerSample: 0, uppercaseRatio: 0,
    romanHindiTokenCount: 0, romanHindiRatio: 0, hinglishSampleCount: 0, codeSwitchingRatio: 0,
  };
}

/** Fresh neutral profile: all scores 0.5, confidence 0, no evidence. */
export function createEmptyVibeProfile(): VibeProfile {
  const base = {
    formality: 0.5, brevity: 0.5, humor: 0.5, directness: 0.5,
    emojiTolerance: 0.5, technicalDepth: 0.5,
  };
  return {
    ...base,
    humour: 0.5,
    decisionStyle: 'balanced',
    decisionStyleScores: { directive: 0, exploratory: 0, deliberative: 0, deferential: 0 },
    greetingHabit: 'none',
    signoffHabit: 'none',
    confidence: 0,
    sampleCount: 0,
    effectiveSampleWeight: 0,
    labels: labelsFor(base),
    scripts: [],
    codeSwitching: false,
    romanHindiRatio: 0,
    codeSwitchingRatio: 0,
    questionsPerSample: 0,
    imperativePerSample: 0,
    questionStyle: 'balanced',
    topicBrevity: [],
    brevityVariance: 0,
    stats: emptyStats(),
  };
}

export const EMPTY_VIBE_PROFILE: VibeProfile = (() => {
  const p = createEmptyVibeProfile();
  Object.freeze(p.decisionStyleScores);
  Object.freeze(p.labels);
  Object.freeze(p.scripts);
  Object.freeze(p.topicBrevity);
  Object.freeze(p.stats);
  return Object.freeze(p);
})();
export const DEFAULT_VIBE_PROFILE: VibeProfile = EMPTY_VIBE_PROFILE;

// ---------------------------------------------------------------- lexicons

const SLANG = new Set([
  'yeah', 'yep', 'nope', 'gonna', 'wanna', 'kinda', 'sorta', 'lol', 'lmao', 'rofl',
  'omg', 'btw', 'fr', 'bestie', 'dude', 'hella', 'nah', 'yesss', 'hii', 'heyy',
  'sup', 'yo', 'stfu', 'tbh', 'ngl', 'idk', 'yayy', 'woww',
]);
const LAUGHTER = new Set(['haha', 'hahaha', 'hehe', 'hehehe', 'lol', 'lmao', 'rofl', 'huy', 'ahaha']);
const HUMOR_WORDS = new Set(['funny', 'joke', 'jokes', 'joking', 'kidding', 'hilarious', 'silly', 'goofy']);
const PLAYFUL_EMOJI = new Set(['😂', '🤣', '😄', '😆', '😉', '😜', '🥳', '🎉', '💖', '✨', '🙌', '😭', '💀', '🫶', '😹', '🤪']);
const POLITE = new Set(['please', 'thank', 'thanks', 'kindly', 'appreciate', 'appreciated', 'grateful']);
const FORMAL_WORDS = new Set([
  'furthermore', 'therefore', 'moreover', 'consequently', 'regards', 'sincerely',
  'respectfully', 'dear', 'greetings', 'appreciate', 'grateful', 'kindly',
]);
const HEDGE_WORDS = new Set([
  'maybe', 'perhaps', 'possibly', 'might', 'sorry', 'guess',
]);
const HEDGE_PHRASES = [
  'i was wondering', 'just wondering', 'i think', 'kind of', 'sort of', 'not sure',
  'i guess', 'would you mind', 'any chance', 'could you', 'would you', 'if you could',
];
const FORMAL_PHRASES = [
  'i would like', 'would you please', 'could you please', 'thank you', 'please let me know',
  'i appreciate', 'at your convenience', 'for your attention', 'please find', 'best regards',
  'kind regards', 'warm regards', 'yours truly', 'with appreciation', 'grateful for',
  'thank you for your', 'thanks for your',
];
const EXPLORATORY_PHRASES = [
  'what if', 'what do you think', 'your thoughts', 'pros and cons', 'trade-off', 'tradeoff',
  'alternatives', 'options', 'either or', 'which is better', 'which should', 'recommend',
  'compare', 'thoughts?', 'what are my options',
];
const DELIBERATIVE_PHRASES = [
  'on the other hand', 'let me think', 'depending on', 'in the long run', 'step by step',
  'carefully', 'consider', 'however', 'meanwhile', 'that said', 'on reflection',
];
const DEFERENTIAL_PHRASES = [
  'you decide', 'your call', 'up to you', 'whatever you think', 'your choice',
  'you choose', 'you pick', 'whatever you prefer', 'best whatever', 'your judgment',
  'your judgement',
];
const IMPERATIVE_VERBS = new Set([
  'fix', 'add', 'remove', 'make', 'do', "don't", 'dont', 'send', 'check', 'write', 'create',
  'update', 'delete', 'rename', 'move', 'give', 'show', 'tell', 'explain', 'list', 'open',
  'close', 'start', 'stop', 'try', 'use', 'run', 'build', 'deploy', 'test', 'commit', 'ship',
  'patch', 'implement', 'refactor', 'draft', 'summarize', 'summarise', 'translate', 'convert',
  'fetch', 'get', 'set', 'put', 'take', 'bring', 'prepare', 'book', 'buy', 'order', 'call',
  'text', 'let', "let's", 'lets', 'wait', 'look', 'see', 'find', 'search', 'read', 'answer',
  'reply', 'describe', 'outline', 'compare', 'choose', 'pick', 'decide', 'plan', 'schedule',
]);
const IMPERATIVE_SKIP = new Set(['please', 'kindly', 'just', 'also', 'then', 'now', 'first', 'ok', 'okay', 'so']);
const TECHNICAL_WORDS = new Set([
  'api', 'bug', 'bugs', 'deploy', 'deployment', 'refactor', 'null', 'regex', 'function',
  'functions', 'commit', 'query', 'server', 'client', 'database', 'sql', 'json', 'http',
  'https', 'error', 'exception', 'stack', 'trace', 'cache', 'cache', 'endpoint', 'endpoints',
  'backend', 'frontend', 'runtime', 'compiler', 'variable', 'variables', 'class', 'method',
  'methods', 'test', 'tests', 'testing', 'unit', 'integration', 'pipeline', 'docker',
  'kubernetes', 'git', 'branch', 'merge', 'type', 'types', 'typescript', 'javascript',
  'python', 'rust', 'golang', 'linux', 'terminal', 'cli', 'sdk', 'library', 'framework',
  'module', 'modules', 'dependency', 'dependencies', 'async', 'await', 'promise', 'schema',
  'migration', 'migrate', 'auth', 'token', 'tokens', 'session', 'oauth', 'jwt', 'ssl',
  'tls', 'dns', 'proxy', 'websocket', 'webhook', 'cron', 'queue', 'latency', 'throughput',
  'concurrency', 'thread', 'threads', 'memory', 'cpu', 'gpu', 'kernel', 'driver', 'drivers',
  'algorithm', 'algorithms', 'dataset', 'model', 'models', 'embedding', 'embeddings',
  'vector', 'vectors', 'prompt', 'prompts', 'llm', 'inference', 'latency', 'edge', 'case',
  'cases', 'regression', 'vulnerability', 'exploit', 'patch', 'hotfix', 'rollback',
  'version', 'versions', 'release', 'build', 'builds', 'compile', 'compiles', 'lint',
  'nullish', 'boolean', 'string', 'integer', 'array', 'object', 'objects', 'interface',
  'interfaces', 'config', 'configuration', 'env', 'environment', 'log', 'logs', 'logging',
  'debug', 'debugging', 'inspect', 'profile', 'profiling', 'benchmark', 'benchmarks',
]);

/**
 * Distinctive roman-Hindi (Hinglish) tokens. Deliberately excludes highly
 * ambiguous short forms that are also common English words (main, to, the,
 * do, me, is, us, par, le, lo) so plain English rarely registers as Hindi;
 * detection needs >= 2 hits in a sample with English alongside (see infer).
 */
const ROMAN_HINDI = new Set([
  'aaj', 'abhi', 'acha', 'accha', 'aisa', 'aisi', 'apka', 'aap', 'aapka', 'aapki', 'aapke',
  'aur', 'baad', 'baar', 'bahut', 'bas', 'bata', 'batao', 'bhai', 'bhi', 'bilkul', 'bohot',
  'chahiye', 'chahta', 'chahti', 'chahte', 'dost', 'ek', 'gaya', 'gayi', 'gaye',
  'hai', 'hain', 'hoga', 'hogi', 'honge', 'hua', 'hui', 'hum', 'humara', 'humari',
  'iska', 'iski', 'iske', 'ka', 'kab', 'kabhi', 'kahan', 'kal', 'kar', 'karke', 'karo', 'karna',
  'kaun', 'ke', 'ki', 'ko', 'kaisa', 'kaisi', 'kitna', 'kitne', 'kitni', 'kuch', 'koi',
  'kya', 'kyu', 'kyun', 'kyon', 'kyunki', 'lagta', 'lagti', 'lekin', 'liye',
  'mai', 'mat', 'matlab', 'mein', 'mera', 'meri', 'mere', 'mujhe', 'mujhko',
  'ne', 'nahi', 'nahin', 'pehle', 'phir', 'raha', 'rahi', 'rahe',
  'sab', 'sakta', 'sakti', 'sakte', 'samjho', 'se', 'shayad', 'suno',
  'tera', 'teri', 'tere', 'tha', 'thi', 'theek', 'thik', 'toh', 'tum', 'tumhara', 'tumhari',
  'uska', 'uski', 'uske', 'wahan', 'wala', 'wali', 'waala', 'wo', 'woh',
  'yaar', 'yaaron', 'yahan', 'ye', 'yeh', 'zaroor', 'zyada',
]);

const SCRIPT_PATTERNS: Array<[string, RegExp]> = [
  ['Latin', /\p{Script=Latin}/gu],
  ['Han', /\p{Script=Han}/gu],
  ['Hiragana', /\p{Script=Hiragana}/gu],
  ['Katakana', /\p{Script=Katakana}/gu],
  ['Hangul', /\p{Script=Hangul}/gu],
  ['Cyrillic', /\p{Script=Cyrillic}/gu],
  ['Arabic', /\p{Script=Arabic}/gu],
  ['Hebrew', /\p{Script=Hebrew}/gu],
  ['Devanagari', /\p{Script=Devanagari}/gu],
  ['Thai', /\p{Script=Thai}/gu],
  ['Greek', /\p{Script=Greek}/gu],
];
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

// ---------------------------------------------------------------- helpers

function countPhrases(lowerText: string, phrases: readonly string[]): number {
  let n = 0;
  for (const ph of phrases) {
    let idx = lowerText.indexOf(ph);
    while (idx !== -1) { n += 1; idx = lowerText.indexOf(ph, idx + ph.length); }
  }
  return n;
}

function wordMatches(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
}

function countWords(text: string): number {
  let n = 0;
  for (const m of wordMatches(text)) {
    CJK_RE.lastIndex = 0;
    const cjk = m.match(CJK_RE);
    n += cjk ? cjk.length : 1;
  }
  return n;
}

function sentenceSegments(text: string): string[] {
  return text.split(/[.!?。！？…]+|\r?\n+/).map((s) => s.trim()).filter(Boolean);
}

function isImperativeSegment(seg: string): boolean {
  const toks = wordMatches(seg.toLowerCase());
  let i = 0;
  while (i < toks.length && IMPERATIVE_SKIP.has(toks[i])) i += 1;
  return i < toks.length && IMPERATIVE_VERBS.has(toks[i]);
}

function classifyGreeting(text: string): GreetingHabit | null {
  const firstLine = (text.split(/\r?\n/)[0] ?? '').trim();
  const head = firstLine.slice(0, 48);
  if (/^(yo|sup|hiya|howdy|heyy+|hii+|hellooo+)\b/i.test(head)) return 'playful';
  if (/^(dear|greetings|good\s+(morning|afternoon|evening|day))\b/i.test(head)) return 'formal';
  if (/^hello\s+(mr|mrs|miss|ms|dr|professor)\b/i.test(head)) return 'formal';
  const words = wordMatches(firstLine);
  if (words.length >= 1 && words.length <= 2 && /^(hi+|hey+|hello)\s*[.!]?\s*$/i.test(firstLine)) return 'minimal';
  if (/^(hi+|hey+|hello|hiya|morning|afternoon|evening)\b/i.test(head)) return 'warm';
  if (words.length === 1 && /^(hi|hey)$/i.test(words[0])) return 'minimal';
  return null;
}

function classifySignoff(text: string): SignoffHabit | null {
  // Position-aware: a signoff phrase must sit near the very end (allowing a
  // trailing name/punctuation), so mid-message words like "love this" in a
  // playful text do not masquerade as a signoff.
  const trimmed = text.trim();
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const lastTwo = lines.slice(-2).join(' ');
  const zone = lastTwo.length <= 80 ? lastTwo : trimmed.slice(-55);
  const nearEnd = (re: RegExp): boolean => {
    const m = re.exec(zone);
    return !!m && m.index + m[0].length >= zone.length - 18;
  };
  if (nearEnd(/(best regards|kind regards|warm regards|regards|sincerely|respectfully|yours truly|with appreciation|thank you for your (attention|assistance|time|help)|thanks for your (attention|assistance|time|help))/i)) return 'formal';
  if (nearEnd(/(byeee+|ttyl|laters?\b|peace\b|cya\b|ciao\b|see ya\b)/i)) return 'playful';
  if (nearEnd(/(-\s*(thanks|thank you)|cheers\s*[!])/i)) return 'playful';
  if (nearEnd(/(thank you|thanks for|thanks|take care|talk soon|see you|love|xoxo|all the best)\b/i)) return 'warm';
  if (/\b(bye|thx|goodbye)\s*[.!]?\s*$/i.test(zone)) return 'minimal';
  return null;
}

function dominantHabit(counts: Partial<Record<GreetingHabit, number>>): GreetingHabit {
  const entries = Object.entries(counts).filter(([, v]) => (v ?? 0) > 0) as Array<[GreetingHabit, number]>;
  if (!entries.length) return 'none';
  entries.sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  const [top, topN] = entries[0];
  const second = entries[1]?.[1] ?? 0;
  if (topN / total >= 0.5 && topN > second) return top;
  return 'mixed';
}

function confidenceFromEvidence(sampleCount: number, effectiveTokens: number): number {
  if (!(sampleCount > 0) || !(effectiveTokens > 0)) return 0;
  const wordFactor = Math.min(1, effectiveTokens / 250);
  // v2 calibration: distinct-sample evidence saturates at 10 samples (was 8),
  // so e.g. two emoji-only samples (5 tokens) stay below the snippet threshold
  // instead of just clearing it, while established personas are unaffected.
  const sampleFactor = Math.min(1, sampleCount / 10);
  return r3(0.55 * wordFactor + 0.45 * sampleFactor);
}

function deriveQuestionStyle(questionsPerSample: number, imperativePerSample: number): QuestionStyle {
  const q = Number.isFinite(questionsPerSample) && questionsPerSample > 0 ? questionsPerSample : 0;
  const imp = Number.isFinite(imperativePerSample) && imperativePerSample > 0 ? imperativePerSample : 0;
  if (q >= 0.75 && q >= imp * 1.5) return 'question-heavy';
  if (imp >= 1.25 && imp >= q * 1.5) return 'command-heavy';
  return 'balanced';
}

type TopicName = TopicBrevityBucket['topic'];
const TOPIC_NAMES: TopicName[] = ['technical', 'reflective', 'other'];

/** Relative spread (max-min)/max across topic buckets with >= 2 samples. */
function brevityVarianceFromBuckets(buckets: readonly TopicBrevityBucket[]): number {
  const eligible = buckets.filter(
    (b) => b && b.sampleCount >= 2 && Number.isFinite(b.avgWordsPerMessage) && b.avgWordsPerMessage > 0,
  );
  if (eligible.length < 2) return 0;
  const avgs = eligible.map((b) => b.avgWordsPerMessage);
  const max = Math.max(...avgs);
  const min = Math.min(...avgs);
  return max > 0 ? r4((max - min) / max) : 0;
}

function brevityFromAvgUnits(avgUnits: number): number {
  const anchors: Array<[number, number]> = [
    [1, 0.97], [3, 0.95], [5, 0.88], [8, 0.78], [12, 0.68], [18, 0.58],
    [25, 0.42], [35, 0.32], [50, 0.22], [80, 0.12], [120, 0.05],
  ];
  if (avgUnits <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i += 1) {
    const [x1, y1] = anchors[i - 1];
    const [x2, y2] = anchors[i];
    if (avgUnits <= x2) return y1 + ((y2 - y1) * (avgUnits - x1)) / (x2 - x1);
  }
  return 0.05;
}

function classifyDecision(scores: DecisionStyleScores): DecisionStyle {
  if (scores.deferential >= 0.5 && scores.deferential >= scores.directive && scores.deferential >= scores.exploratory && scores.deferential >= scores.deliberative) return 'deferential';
  const ranked: Array<[DecisionStyle, number]> = [
    ['directive', scores.directive], ['exploratory', scores.exploratory], ['deliberative', scores.deliberative],
  ];
  ranked.sort((a, b) => b[1] - a[1]);
  if (ranked[0][1] >= 0.35) return ranked[0][0];
  if (scores.deferential >= 0.35) return 'deferential';
  return 'balanced';
}

interface Acc {
  sampleCount: number; weightSum: number; ignored: number; truncated: number;
  words: number; emoji: number; sentences: number;
  exclam: number; question: number; contractions: number; slang: number;
  formalPhrases: number; formalWords: number; polite: number; tech: number;
  humorHits: number; hedge: number; exploratory: number; deliberative: number; deferential: number;
  imperative: number; capStarts: number; lowerStarts: number; letterStarts: number;
  terminal: number; fragments: number; allLower: number;
  uppercaseWords: number; digitTokens: number; codeSpans: number; links: number;
  listLines: number; totalLines: number; elongated: number;
  wordCounts: number[];
  greetingCounts: Partial<Record<GreetingHabit, number>>;
  signoffCounts: Partial<Record<GreetingHabit, number>>;
  scriptCounts: Record<string, number>;
  romanHindi: number; latinTokens: number; letterTokens: number;
  hinglishSamples: number; hinglishRaw: number; mixedSamples: number;
  topicBuckets: Record<TopicName, { n: number; weight: number; words: number }>;
}

function newAcc(): Acc {
  return {
    sampleCount: 0, weightSum: 0, ignored: 0, truncated: 0, words: 0, emoji: 0, sentences: 0,
    exclam: 0, question: 0, contractions: 0, slang: 0, formalPhrases: 0, formalWords: 0, polite: 0,
    tech: 0, humorHits: 0, hedge: 0, exploratory: 0, deliberative: 0, deferential: 0,
    imperative: 0, capStarts: 0, lowerStarts: 0, letterStarts: 0, terminal: 0, fragments: 0, allLower: 0,
    uppercaseWords: 0, digitTokens: 0, codeSpans: 0, links: 0, listLines: 0, totalLines: 0, elongated: 0,
    wordCounts: [], greetingCounts: {}, signoffCounts: {}, scriptCounts: {},
    romanHindi: 0, latinTokens: 0, letterTokens: 0,
    hinglishSamples: 0, hinglishRaw: 0, mixedSamples: 0,
    topicBuckets: {
      technical: { n: 0, weight: 0, words: 0 },
      reflective: { n: 0, weight: 0, words: 0 },
      other: { n: 0, weight: 0, words: 0 },
    },
  };
}

// ---------------------------------------------------------------- inference

/**
 * Infer a vibe profile from user message samples and/or accepted memories.
 * Accepts plain strings or { text, role?, weight? } objects. Assistant/system
 * samples are ignored. Empty, whitespace-only, non-string and duplicate-ish
 * inputs are handled safely; very long samples are capped deterministically.
 */
export function inferVibeProfile(
  samples: ReadonlyArray<string | VibeSampleInput | null | undefined | unknown> | null | undefined,
  options?: VibeOptions,
): VibeProfile {
  const maxSamples = Math.min(5000, Math.max(1, Math.floor(options?.maxSamples ?? MAX_VIBE_SAMPLES) || MAX_VIBE_SAMPLES));
  const maxChars = Math.min(200000, Math.max(100, Math.floor(options?.maxSampleChars ?? MAX_VIBE_SAMPLE_CHARS) || MAX_VIBE_SAMPLE_CHARS));

  const raw: Array<string | VibeSampleInput> = [];
  let ignored = 0;
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (typeof s === 'string') { raw.push(s); continue; }
      if (s && typeof s === 'object') {
        const o = s as { text?: unknown; role?: unknown };
        const role = typeof o.role === 'string' ? o.role.toLowerCase() : '';
        if (role === 'assistant' || role === 'system') { ignored += 1; continue; }
        if (typeof o.text === 'string') { raw.push(s as VibeSampleInput); continue; }
      }
      ignored += 1;
    }
  }

  // Keep the most recent samples when over the cap.
  const kept = raw.slice(-maxSamples);
  const acc = newAcc();
  acc.ignored = ignored + Math.max(0, raw.length - kept.length);

  for (const item of kept) {
    const textRaw = typeof item === 'string' ? item : item.text;
    const role = typeof item === 'string' ? '' : (item.role ?? '');
    if (role === 'assistant' || role === 'system') { acc.ignored += 1; continue; }
    if (typeof textRaw !== 'string') { acc.ignored += 1; continue; }
    let text = textRaw.normalize('NFC');
    if (!text.trim()) { acc.ignored += 1; continue; }
    if (text.length > maxChars) { text = text.slice(0, maxChars); acc.truncated += 1; }

    const weightRaw = typeof item === 'string' ? 1 : (item.weight ?? 1);
    const w = Number.isFinite(weightRaw) ? Math.min(4, Math.max(0.25, weightRaw as number)) : 1;

    const lower = text.toLowerCase();
    const tokens = wordMatches(lower);
    const origTokens = wordMatches(text);
    const words = countWords(text);
    const emojiMatches = text.match(/(\p{Extended_Pictographic}|\p{Regional_Indicator}{2})/gu) ?? [];
    const emojiCount = emojiMatches.length;
    const segments = sentenceSegments(text);
    const sentenceCount = Math.max(segments.length, words > 0 || emojiCount > 0 ? 1 : 0);

    // v2 per-sample locals (unweighted; folded into weighted acc below)
    let techThis = 0;
    let reflectiveThis = 0;
    const latinThis = tokens.reduce((n, t) => n + (/[a-z]/.test(t) ? 1 : 0), 0);
    const romanThis = tokens.reduce((n, t) => n + (ROMAN_HINDI.has(t) ? 1 : 0), 0);
    const letterTokensThis = origTokens.reduce((n, t) => n + (/\p{L}/u.test(t) ? 1 : 0), 0);
    const englishApproxThis = Math.max(0, latinThis - romanThis);
    const hinglishThis =
      romanThis >= 2 && englishApproxThis >= 2 && latinThis > 0 && romanThis / latinThis >= 0.12;

    acc.sampleCount += 1;
    acc.weightSum += w;
    acc.words += w * words;
    acc.emoji += w * emojiCount;
    acc.sentences += w * sentenceCount;
    acc.wordCounts.push(words + emojiCount);
    acc.romanHindi += w * romanThis;
    acc.latinTokens += w * latinThis;
    acc.letterTokens += w * letterTokensThis;
    if (hinglishThis) { acc.hinglishSamples += w; acc.hinglishRaw += 1; }

    for (const t of tokens) {
      if (SLANG.has(t)) acc.slang += w;
      if (LAUGHTER.has(t) || HUMOR_WORDS.has(t)) acc.humorHits += w;
      if (POLITE.has(t)) acc.polite += w;
      if (FORMAL_WORDS.has(t)) acc.formalWords += w;
      if (TECHNICAL_WORDS.has(t)) techThis += 1;
      if (HEDGE_WORDS.has(t)) acc.hedge += w;
      if (/'(re|ve|ll|d|m|s)$|n't$/.test(t)) acc.contractions += w;
      if (/(.)\1\1/.test(t) && t.length >= 4) acc.elongated += w;
    }
    for (const t of origTokens) {
      // All-caps alone is shouting, not technical depth (v2): acronyms that are
      // genuinely technical (API, SQL, ...) already hit TECHNICAL_WORDS above.
      if (/^[A-Z]{2,6}$/.test(t)) acc.uppercaseWords += w;
      if (/^[a-z]+_[a-z0-9_]+$/.test(t) || /^[a-z]+(?:[A-Z][a-z]+)+/.test(t) || /\d/.test(t) && /[a-zA-Z]/.test(t)) techThis += 1;
      if (/^\d+$/.test(t)) acc.digitTokens += w;
    }

    acc.humorHits += w * emojiMatches.filter((e) => PLAYFUL_EMOJI.has(e)).length;
    acc.formalPhrases += w * countPhrases(lower, FORMAL_PHRASES);
    acc.formalWords += w * countPhrases(lower, ['please']);
    acc.hedge += w * countPhrases(lower, HEDGE_PHRASES);
    const exploratoryThis = countPhrases(lower, EXPLORATORY_PHRASES);
    const deliberativeThis = countPhrases(lower, DELIBERATIVE_PHRASES);
    acc.exploratory += w * exploratoryThis;
    acc.deliberative += w * deliberativeThis;
    reflectiveThis = exploratoryThis + deliberativeThis;
    acc.deferential += w * countPhrases(lower, DEFERENTIAL_PHRASES);

    const fenceCount = (text.match(/```/g) ?? []).length;
    const inlineCode = (text.match(new RegExp(BT + '[^' + BT + '\\n]+' + BT, 'g')) ?? []).length;
    acc.codeSpans += w * (inlineCode + Math.floor(fenceCount / 2) * 3);
    if (inlineCode + fenceCount > 0) techThis += inlineCode + fenceCount;
    acc.links += w * ((text.match(/https?:\/\/|www\./g) ?? []).length);
    techThis += ((text.match(/\b[\w-]+\.(?:ts|tsx|js|jsx|py|json|md|css|html|yml|yaml|toml|sh)\b/g) ?? []).length) * 2;
    techThis += (text.match(/(?:^|\s)(?:[\w.-]+\/)+[\w.-]+/g) ?? []).length;
    acc.tech += w * techThis;

    const bucketTopic: TopicName = techThis > 0 ? 'technical' : reflectiveThis > 0 ? 'reflective' : 'other';
    const bucket = acc.topicBuckets[bucketTopic];
    bucket.n += 1;
    bucket.weight += w;
    bucket.words += w * words;

    acc.exclam += w * ((text.match(/!/g) ?? []).length);
    acc.question += w * ((text.match(/[?？]/g) ?? []).length);
    acc.terminal += w * ((text.match(/[.!?。！？]/g) ?? []).length);

    for (const seg of segments) {
      if (isImperativeSegment(seg)) acc.imperative += w;
      const first = seg.match(/^[\p{L}]/u)?.[0] ?? '';
      if (first) {
        acc.letterStarts += w;
        if (/\p{Lu}/u.test(first)) acc.capStarts += w;
        else if (/\p{Ll}/u.test(first)) acc.lowerStarts += w;
      }
      const segLower = seg.toLowerCase();
      const segToks = new Set(wordMatches(segLower));
      let hedged = HEDGE_PHRASES.some((p) => segLower.includes(p));
      if (!hedged) { for (const hw of HEDGE_WORDS) if (segToks.has(hw)) { hedged = true; break; } }
      if (hedged) acc.hedge += w * 0; // sentence-level hedge already in phrase/word hits; keep acc stable
    }

    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    acc.totalLines += w * Math.max(1, lines.length);
    acc.listLines += w * lines.filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+/.test(l)).length;

    if (words <= 3 && !/[.!?。！？]/.test(text)) acc.fragments += w;
    const letters = text.match(/\p{L}/gu) ?? [];
    if (letters.length >= 4 && !/\p{Lu}/u.test(text)) acc.allLower += w;

    const g = classifyGreeting(text);
    if (g) acc.greetingCounts[g] = (acc.greetingCounts[g] ?? 0) + w;
    const s = classifySignoff(text);
    if (s) acc.signoffCounts[s] = (acc.signoffCounts[s] ?? 0) + w;

    let scriptKindsThis = 0;
    for (const [name, re] of SCRIPT_PATTERNS) {
      re.lastIndex = 0;
      const m = text.match(re);
      if (m) { scriptKindsThis += 1; acc.scriptCounts[name] = (acc.scriptCounts[name] ?? 0) + w * m.length; }
    }
    if (hinglishThis || scriptKindsThis >= 2) acc.mixedSamples += w;
    // CJK word counts counted per char above; script totals use weighted chars.
  }

  if (acc.sampleCount === 0 || acc.weightSum === 0) {
    const empty = createEmptyVibeProfile();
    empty.stats.ignoredSampleCount = acc.ignored;
    empty.stats.truncatedSampleCount = acc.truncated;
    return empty;
  }

  const per100 = (hits: number) => (acc.words > 0 ? (hits / acc.words) * 100 : 0);
  const totalWordsFloat = acc.words;
  const effectiveTokens = acc.words + acc.emoji;
  const avgWordsPerMessage = totalWordsFloat / acc.weightSum;
  const avgUnitsPerMessage = effectiveTokens / acc.weightSum;
  const avgSentenceLength = acc.sentences > 0 ? totalWordsFloat / acc.sentences : avgWordsPerMessage;
  const questionRate = acc.sentences > 0 ? acc.question / acc.sentences : 0;
  const exclamationRate = acc.sentences > 0 ? acc.exclam / acc.sentences : 0;
  const imperativeRatio = acc.sentences > 0 ? acc.imperative / acc.sentences : 0;
  const capRatio = acc.letterStarts > 0 ? acc.capStarts / acc.letterStarts : 0.5;
  const lowerRatio = acc.letterStarts > 0 ? acc.lowerStarts / acc.letterStarts : 0;
  const terminalRatio = acc.sentences > 0 ? Math.min(1, acc.terminal / acc.sentences) : 0;
  const listLineRatio = acc.totalLines > 0 ? acc.listLines / acc.totalLines : 0;

  // --- v2 additions
  const questionsPerSample = acc.weightSum > 0 ? acc.question / acc.weightSum : 0;
  const imperativePerSample = acc.weightSum > 0 ? acc.imperative / acc.weightSum : 0;
  const uppercaseRatio = clamp01(acc.letterTokens > 0 ? acc.uppercaseWords / acc.letterTokens : 0);
  const romanHindiRatio = clamp01(acc.latinTokens > 0 ? acc.romanHindi / acc.latinTokens : 0);
  const codeSwitchingRatio = clamp01(acc.weightSum > 0 ? acc.mixedSamples / acc.weightSum : 0);
  const topicBrevity: TopicBrevityBucket[] = TOPIC_NAMES.map((topic) => {
    const b = acc.topicBuckets[topic];
    return {
      topic,
      sampleCount: b.n,
      avgWordsPerMessage: round(b.weight > 0 ? b.words / b.weight : 0, 2),
    };
  }).filter((b) => b.sampleCount > 0);
  const brevityVariance = brevityVarianceFromBuckets(topicBrevity);

  // --- formality
  let formality = 0.5;
  formality += 0.32 * saturate(per100(acc.formalPhrases + acc.formalWords * 0.5), 3);
  formality += 0.1 * saturate(per100(acc.polite), 3);
  formality += 0.16 * (capRatio - 0.5) * 2 * 0.5 + 0.08 * (capRatio - lowerRatio);
  formality -= 0.14 * lowerRatio;
  formality += 0.07 * (terminalRatio - 0.5) * 2;
  formality += 0.16 * ((Math.min(25, Math.max(4, avgSentenceLength)) - 14.5) / 10.5);
  formality -= 0.1 * Math.min(1, acc.fragments / acc.sampleCount);
  formality -= 0.28 * saturate(per100(acc.slang), 4);
  formality -= 0.1 * Math.min(1, acc.allLower / acc.sampleCount);
  formality -= 0.1 * saturate(per100(acc.emoji), 2);
  formality -= 0.06 * Math.min(1, (acc.contractions / Math.max(1, acc.sentences)));
  // Shouting (mostly all-caps words) is not formality either (v2).
  formality -= 0.25 * clamp01((uppercaseRatio - 0.35) / 0.65);
  formality += 0.06 * ((acc.greetingCounts.formal ?? 0) > 0 ? 1 : 0);
  formality += 0.06 * ((acc.signoffCounts.formal ?? 0) > 0 ? 1 : 0);
  formality = clamp01(formality);

  // --- brevity (detail preference lowers it)
  let brevity = brevityFromAvgUnits(avgUnitsPerMessage);
  brevity -= 0.08 * listLineRatio;
  brevity -= 0.06 * saturate(acc.codeSpans / acc.weightSum, 1);
  brevity = clamp01(brevity);

  // --- humour / playfulness
  // Denominator includes emoji tokens so emoji-only samples still register humour.
  const humorDenom = Math.max(1, acc.words + acc.emoji);
  const humorHitsPer100 = ((acc.humorHits + acc.elongated * 0.7) / humorDenom) * 100;
  let humor = 0.72 * saturate(humorHitsPer100, 3) + 0.18 * saturate(exclamationRate, 1.2) + 0.1 * saturate(per100(acc.emoji), 4);
  if (acc.humorHits === 0 && acc.elongated === 0) humor = saturate(exclamationRate, 1.2) * 0.12;
  humor = clamp01(humor);

  // --- directness
  let directness = 0.5;
  directness += 0.34 * (imperativeRatio - 0.2);
  directness -= 0.22 * saturate(per100(acc.hedge), 4);
  directness -= 0.08 * saturate(per100(acc.polite), 3);
  directness += 0.12 * (brevity - 0.5);
  directness -= 0.08 * Math.min(1, questionRate);
  directness += 0.03 * saturate(exclamationRate, 1);
  directness = clamp01(directness);

  // --- emoji tolerance
  const emojiPer100 = acc.words > 0 ? (acc.emoji / acc.words) * 100 : (acc.emoji > 0 ? 100 : 0);
  const emojiTolerance = acc.emoji === 0 ? 0 : clamp01(0.25 + 0.75 * saturate(emojiPer100, 3));

  // --- technical depth
  const techPer100 = per100(acc.tech);
  let technicalDepth = saturate(techPer100, 5);
  technicalDepth = clamp01(0.85 * technicalDepth + 0.15 * saturate(acc.codeSpans / acc.weightSum, 1.5));
  if (acc.tech === 0) technicalDepth = 0;

  // --- decision style
  const directive = clamp01(imperativeRatio * 1.15);
  const exploratory = clamp01(0.7 * saturate(per100(acc.exploratory), 4) + 0.3 * Math.min(1, questionRate));
  const deliberative = clamp01(saturate(per100(acc.deliberative) + per100(acc.hedge) * 0.4, 5));
  const deferential = clamp01(saturate(acc.deferential / acc.weightSum, 0.3));
  const decisionScores: DecisionStyleScores = { directive: r3(directive), exploratory: r3(exploratory), deliberative: r3(deliberative), deferential: r3(deferential) };
  const decisionStyle = classifyDecision(decisionScores);

  // --- confidence + scripts
  const confidence = confidenceFromEvidence(acc.sampleCount, effectiveTokens);
  const scriptEntries = Object.entries(acc.scriptCounts).filter(([, v]) => v > 0);
  const totalScriptLetters = scriptEntries.reduce((s, [, v]) => s + v, 0);
  const scripts = scriptEntries
    .filter(([, v]) => totalScriptLetters > 0 && v / totalScriptLetters >= 0.08)
    .map(([name]) => name)
    .sort();

  const sortedCounts = [...acc.wordCounts].sort((a, b) => a - b);
  const median = sortedCounts.length
    ? (sortedCounts.length % 2 === 1
      ? sortedCounts[Math.floor(sortedCounts.length / 2)]
      : (sortedCounts[sortedCounts.length / 2 - 1] + sortedCounts[sortedCounts.length / 2]) / 2)
    : 0;

  const scores = {
    formality: r3(formality), brevity: r3(brevity), humor: r3(humor),
    directness: r3(directness), emojiTolerance: r3(emojiTolerance), technicalDepth: r3(technicalDepth),
  };

  // v2 thin-evidence calibration lives at the snippet gate, not here: scores
  // stay faithful measurements of the observed samples (existing tests pin
  // single-sample technicalDepth and tiny emoji-sample extremes), while
  // vibePromptSnippet withholds guidance below the confidence threshold
  // and for fewer than 2 samples.

  return {
    ...scores,
    humour: scores.humor,
    decisionStyle,
    decisionStyleScores: decisionScores,
    greetingHabit: dominantHabit(acc.greetingCounts),
    signoffHabit: dominantHabit(acc.signoffCounts),
    confidence,
    sampleCount: acc.sampleCount,
    effectiveSampleWeight: round(acc.weightSum, 3),
    labels: labelsFor(scores),
    scripts,
    codeSwitching: scripts.length >= 2 || acc.hinglishRaw >= 2,
    romanHindiRatio: r4(romanHindiRatio),
    codeSwitchingRatio: r4(codeSwitchingRatio),
    questionsPerSample: perSampleRate(questionsPerSample),
    imperativePerSample: perSampleRate(imperativePerSample),
    questionStyle: deriveQuestionStyle(questionsPerSample, imperativePerSample),
    topicBrevity,
    brevityVariance,
    stats: {
      sampleCount: acc.sampleCount,
      effectiveSampleWeight: round(acc.weightSum, 3),
      ignoredSampleCount: acc.ignored,
      truncatedSampleCount: acc.truncated,
      wordCount: Math.round(totalWordsFloat),
      emojiCount: Math.round(acc.emoji),
      tokenCount: Math.round(effectiveTokens),
      sentenceCount: Math.round(acc.sentences),
      avgWordsPerMessage: round(avgWordsPerMessage, 2),
      medianWordsPerMessage: round(median, 2),
      avgSentenceLengthWords: round(avgSentenceLength, 2),
      exclamationCount: Math.round(acc.exclam),
      questionCount: Math.round(acc.question),
      questionRate: r4(questionRate),
      exclamationRate: r4(exclamationRate),
      uppercaseWordCount: Math.round(acc.uppercaseWords),
      contractionCount: Math.round(acc.contractions),
      greetingCount: Math.round(Object.values(acc.greetingCounts).reduce((s, v) => s + (v ?? 0), 0)),
      signoffCount: Math.round(Object.values(acc.signoffCounts).reduce((s, v) => s + (v ?? 0), 0)),
      codeSpanCount: Math.round(acc.codeSpans),
      linkCount: Math.round(acc.links),
      listLineRatio: r4(listLineRatio),
      imperativeRatio: r4(imperativeRatio),
      hedgeHitsPer100Words: round(per100(acc.hedge), 2),
      slangHitsPer100Words: round(per100(acc.slang), 2),
      formalPhraseHitsPer100Words: round(per100(acc.formalPhrases), 2),
      technicalHitsPer100Words: round(techPer100, 2),
      humorHitsPer100Words: round(humorHitsPer100, 2),
      emojiPer100Words: round(emojiPer100, 2),
      questionsPerSample: perSampleRate(questionsPerSample),
      imperativePerSample: perSampleRate(imperativePerSample),
      uppercaseRatio: r4(uppercaseRatio),
      romanHindiTokenCount: Math.round(acc.romanHindi),
      romanHindiRatio: r4(romanHindiRatio),
      hinglishSampleCount: Math.round(acc.hinglishSamples),
      codeSwitchingRatio: r4(codeSwitchingRatio),
    },
  };
}

// ---------------------------------------------------------------- snippet

function wordCountOf(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

/**
 * Short system-prompt block (<=120 words): "Mirror the user's: ... Never: ..."
 * Returns '' when confidence is below VIBE_SNIPPET_MIN_CONFIDENCE or the
 * profile carries no evidence, so thin profiles never steer the agent.
 */
export function vibePromptSnippet(profile: VibeProfile | null | undefined): string {
  if (!profile || typeof profile !== 'object') return '';
  const sampleCount = typeof profile.sampleCount === 'number' && Number.isFinite(profile.sampleCount) ? profile.sampleCount : 0;
  let confidence = clampScore(profile.confidence, sampleCount > 0 ? 0.5 : 0);
  if (sampleCount === 0 && confidence === 0) return '';
  if (confidence < VIBE_SNIPPET_MIN_CONFIDENCE) return '';
  // v2: one sample alone never steers the agent, however long it is.
  if (sampleCount < 2) return '';

  const formality = clampScore(profile.formality);
  const brevity = clampScore(profile.brevity);
  const humor = clampScore(profile.humor ?? (profile as { humour?: number }).humour);
  const directness = clampScore(profile.directness);
  const emojiTolerance = clampScore(profile.emojiTolerance);
  const technicalDepth = clampScore(profile.technicalDepth);
  const decisionStyle = profile.decisionStyle ?? 'balanced';
  // Additive v2 reads, defensive for older/hand-built profiles missing fields.
  const pStats = (profile.stats ?? {}) as Partial<VibeStats>;
  const qStyle: QuestionStyle =
    profile.questionStyle === 'question-heavy' || profile.questionStyle === 'command-heavy' || profile.questionStyle === 'balanced'
      ? profile.questionStyle
      : deriveQuestionStyle(
          perSampleRate(profile.questionsPerSample ?? pStats.questionsPerSample),
          perSampleRate(profile.imperativePerSample ?? pStats.imperativePerSample),
        );
  const romanHindiRatio = clampScore(profile.romanHindiRatio ?? pStats.romanHindiRatio, 0);
  const hinglishSampleCount =
    typeof pStats.hinglishSampleCount === 'number' && Number.isFinite(pStats.hinglishSampleCount)
      ? (pStats.hinglishSampleCount as number)
      : 0;
  const topicBrevity = (Array.isArray(profile.topicBrevity) ? profile.topicBrevity : []).filter(
    (b) => b && typeof b === 'object' && Number.isFinite(b.sampleCount) && Number.isFinite(b.avgWordsPerMessage),
  );

  const mirror: string[] = [];
  if (brevity >= 0.7) mirror.push('brief: lead with the answer, then stop');
  else if (brevity >= 0.55) mirror.push('concise answers');
  else if (brevity <= 0.35) mirror.push('detailed answers with context');
  else if (brevity <= 0.48) mirror.push('fairly detailed answers');

  if (directness >= 0.75) mirror.push('direct: state the point plainly');
  else if (directness >= 0.6) mirror.push('direct tone');
  else if (directness <= 0.35) mirror.push('gentle, diplomatic tone');

  if (formality >= 0.7) mirror.push('formal, complete sentences');
  else if (formality >= 0.55) mirror.push('polished, professional tone');
  else if (formality <= 0.3) mirror.push('casual, relaxed tone; not stiff');
  else if (formality <= 0.45) mirror.push('plain, informal tone');

  if (technicalDepth >= 0.7) mirror.push('technical depth: precise terms, skip basic explanations');
  else if (technicalDepth >= 0.5) mirror.push('comfortable with technical terms');
  else if (technicalDepth <= 0.25) mirror.push('plain language; explain jargon');

  if (humor >= 0.7) mirror.push('playful; light humour welcome');
  else if (humor >= 0.55) mirror.push('light humour');
  else if (humor <= 0.2) mirror.push('straightforward; no jokes needed');

  if (emojiTolerance >= 0.7) mirror.push('emoji welcome');
  else if (emojiTolerance >= 0.45) mirror.push('occasional emoji');
  else if (emojiTolerance <= 0.15) mirror.push('no emoji');

  switch (decisionStyle) {
    case 'directive': mirror.push('decisive: act on instructions without re-asking'); break;
    case 'exploratory': mirror.push('exploratory: offer options and trade-offs'); break;
    case 'deliberative': mirror.push('deliberative: weigh considerations step by step'); break;
    case 'deferential': mirror.push('when asked to decide, give a clear recommendation'); break;
    default: break;
  }

  if (qStyle === 'question-heavy') mirror.push('question-led: answer the question asked first');
  else if (qStyle === 'command-heavy') mirror.push('command-led: act first, confirm briefly');

  const techBucket = topicBrevity.find((b) => b.topic === 'technical' && b.sampleCount >= 2);
  const reflectiveBucket = topicBrevity.find((b) => b.topic === 'reflective' && b.sampleCount >= 2);
  const topicVariance =
    typeof profile.brevityVariance === 'number' && Number.isFinite(profile.brevityVariance)
      ? clampScore(profile.brevityVariance, 0)
      : brevityVarianceFromBuckets(topicBrevity);
  if (techBucket && reflectiveBucket && topicVariance >= 0.35) {
    if (techBucket.avgWordsPerMessage <= reflectiveBucket.avgWordsPerMessage * 0.65) {
      mirror.push('brief on technical asks, fuller on reflective topics');
    } else if (reflectiveBucket.avgWordsPerMessage <= techBucket.avgWordsPerMessage * 0.65) {
      mirror.push('fuller on technical asks, briefer on reflective topics');
    }
  }

  const scripts: string[] = Array.isArray(profile.scripts) ? profile.scripts : [];
  const codeSwitching = profile.codeSwitching === true || scripts.length >= 2;
  const hinglish = romanHindiRatio >= 0.1 && hinglishSampleCount >= 2;
  if (hinglish) mirror.push('mixes Roman Hindi with English; mirror that mix naturally');
  else if (codeSwitching) mirror.push('mixing languages/scripts as they do');

  if (profile.greetingHabit && profile.greetingHabit !== 'none' && profile.greetingHabit !== 'mixed') {
    mirror.push('greeting habit: ' + profile.greetingHabit);
  }
  if (profile.signoffHabit && profile.signoffHabit !== 'none' && profile.signoffHabit !== 'mixed') {
    mirror.push('signoff habit: ' + profile.signoffHabit);
  }

  const neverCandidates: string[] = [];
  if (emojiTolerance <= 0.15) neverCandidates.push('add emoji');
  if (formality >= 0.7) neverCandidates.push('use slang');
  if (formality <= 0.3) neverCandidates.push('sound stiff or corporate');
  if (brevity >= 0.7) neverCandidates.push('pad or ramble');
  if (brevity <= 0.3) neverCandidates.push('answer in bare one-liners');
  if (directness >= 0.75) neverCandidates.push('hedge or bury the lead');
  if (directness <= 0.35) neverCandidates.push('be blunt');
  if (humor <= 0.2) neverCandidates.push('force jokes');
  if (technicalDepth >= 0.7) neverCandidates.push('over-explain basics');
  if (technicalDepth <= 0.25) neverCandidates.push('dump unexplained jargon');

  const mirrorText = mirror.length ? mirror.join('; ') : 'balanced, plain style';
  const neverText = neverCandidates.slice(0, 4).join(', ') || 'overdo it';
  let snippet = "Mirror the user's: " + mirrorText + ". Never: " + neverText + '.';

  // Hard cap: drop lowest-priority mirror phrases, then any never-items, then slice.
  while (wordCountOf(snippet) > MAX_VIBE_SNIPPET_WORDS && mirror.length > 1) {
    mirror.pop();
    snippet = "Mirror the user's: " + mirror.join('; ') + ". Never: " + neverText + '.';
  }
  let neverList = neverCandidates.slice(0, 4);
  while (wordCountOf(snippet) > MAX_VIBE_SNIPPET_WORDS && neverList.length > 1) {
    neverList = neverList.slice(0, -1);
    snippet = "Mirror the user's: " + mirrorText + ". Never: " + neverList.join(', ') + '.';
  }
  if (wordCountOf(snippet) > MAX_VIBE_SNIPPET_WORDS) {
    snippet = snippet.trim().split(/\s+/).slice(0, MAX_VIBE_SNIPPET_WORDS).join(' ');
  }
  return snippet;
}

// ---------------------------------------------------------------- merging

function sanitizeProfile(p: VibeProfile | null | undefined): VibeProfile {
  if (!p || typeof p !== 'object') return createEmptyVibeProfile();
  const humor = clampScore(p.humor ?? (p as { humour?: number }).humour);
  const scores = {
    formality: clampScore(p.formality), brevity: clampScore(p.brevity), humor,
    directness: clampScore(p.directness), emojiTolerance: clampScore(p.emojiTolerance),
    technicalDepth: clampScore(p.technicalDepth),
  };
  const ds = p.decisionStyleScores ?? { directive: 0, exploratory: 0, deliberative: 0, deferential: 0 };
  const decisionStyleScores: DecisionStyleScores = {
    directive: r3(clampScore(ds.directive, 0)), exploratory: r3(clampScore(ds.exploratory, 0)),
    deliberative: r3(clampScore(ds.deliberative, 0)), deferential: r3(clampScore(ds.deferential, 0)),
  };
  const styles: DecisionStyle[] = ['directive', 'exploratory', 'deliberative', 'deferential', 'balanced'];
  const decisionStyle = styles.includes(p.decisionStyle) ? p.decisionStyle : classifyDecision(decisionStyleScores);
  const habits: GreetingHabit[] = ['formal', 'warm', 'playful', 'minimal', 'none', 'mixed'];
  const st = { ...emptyStats(), ...(p.stats ?? {}) };
  const scripts = Array.isArray(p.scripts) ? [...p.scripts] : [];
  const romanHindiRatio = r4(clampScore(p.romanHindiRatio ?? st.romanHindiRatio, 0));
  const codeSwitchingRatio = r4(clampScore(p.codeSwitchingRatio ?? st.codeSwitchingRatio, 0));
  const questionsPerSample = perSampleRate(p.questionsPerSample ?? st.questionsPerSample);
  const imperativePerSample = perSampleRate(p.imperativePerSample ?? st.imperativePerSample);
  const questionStyle: QuestionStyle =
    p.questionStyle === 'question-heavy' || p.questionStyle === 'command-heavy' || p.questionStyle === 'balanced'
      ? p.questionStyle
      : deriveQuestionStyle(questionsPerSample, imperativePerSample);
  const topicBrevity: TopicBrevityBucket[] = (Array.isArray(p.topicBrevity) ? p.topicBrevity : [])
    .filter((b) => b && TOPIC_NAMES.includes(b.topic) && Number.isFinite(b.sampleCount) && Number.isFinite(b.avgWordsPerMessage))
    .map((b) => ({
      topic: b.topic,
      sampleCount: Math.max(0, Math.floor(b.sampleCount)),
      avgWordsPerMessage: round(Math.max(0, b.avgWordsPerMessage), 2),
    }));
  const brevityVariance =
    typeof p.brevityVariance === 'number' && Number.isFinite(p.brevityVariance)
      ? r4(clampScore(p.brevityVariance, 0))
      : brevityVarianceFromBuckets(topicBrevity);
  return {
    ...scores, humour: humor,
    decisionStyle, decisionStyleScores,
    greetingHabit: habits.includes(p.greetingHabit) ? p.greetingHabit : 'none',
    signoffHabit: habits.includes(p.signoffHabit) ? p.signoffHabit : 'none',
    confidence: clampScore(p.confidence, 0),
    sampleCount: Math.max(0, Math.floor(typeof p.sampleCount === 'number' && Number.isFinite(p.sampleCount) ? p.sampleCount : (st.sampleCount ?? 0))),
    effectiveSampleWeight: round(Math.max(0, typeof p.effectiveSampleWeight === 'number' && Number.isFinite(p.effectiveSampleWeight) ? p.effectiveSampleWeight : (st.effectiveSampleWeight ?? 0)), 3),
    labels: labelsFor(scores),
    scripts,
    codeSwitching: p.codeSwitching === true || scripts.length >= 2 || st.hinglishSampleCount >= 2,
    romanHindiRatio,
    codeSwitchingRatio,
    questionsPerSample,
    imperativePerSample,
    questionStyle,
    topicBrevity,
    brevityVariance,
    stats: st,
  };
}

/**
 * Weighted merge of two profiles (e.g. samples-profile + memories-profile).
 * Weights are effectiveSampleWeight, falling back to sampleCount. An empty
 * profile contributes nothing; merging two empties yields the empty profile.
 * Habit fields become 'mixed' when two non-'none' habits disagree.
 */
export function mergeVibeProfiles(a: VibeProfile | null | undefined, b: VibeProfile | null | undefined): VibeProfile {
  const pa = sanitizeProfile(a);
  const pb = sanitizeProfile(b);
  const wa = pa.effectiveSampleWeight > 0 ? pa.effectiveSampleWeight : pa.sampleCount;
  const wb = pb.effectiveSampleWeight > 0 ? pb.effectiveSampleWeight : pb.sampleCount;
  if (wa === 0 && wb === 0) return createEmptyVibeProfile();
  if (wa === 0) return pb;
  if (wb === 0) return pa;

  const wavg = (x: number, y: number) => r3((x * wa + y * wb) / (wa + wb));
  const humor = wavg(pa.humor, pb.humor);
  const scores = {
    formality: wavg(pa.formality, pb.formality), brevity: wavg(pa.brevity, pb.brevity), humor,
    directness: wavg(pa.directness, pb.directness), emojiTolerance: wavg(pa.emojiTolerance, pb.emojiTolerance),
    technicalDepth: wavg(pa.technicalDepth, pb.technicalDepth),
  };
  const decisionStyleScores: DecisionStyleScores = {
    directive: wavg(pa.decisionStyleScores.directive, pb.decisionStyleScores.directive),
    exploratory: wavg(pa.decisionStyleScores.exploratory, pb.decisionStyleScores.exploratory),
    deliberative: wavg(pa.decisionStyleScores.deliberative, pb.decisionStyleScores.deliberative),
    deferential: wavg(pa.decisionStyleScores.deferential, pb.decisionStyleScores.deferential),
  };

  const habitMerge = (x: GreetingHabit, y: GreetingHabit): GreetingHabit => {
    if (x === y) return x;
    if (x === 'none') return y;
    if (y === 'none') return x;
    return 'mixed';
  };

  const s = (k: keyof VibeStats) => Math.round(((pa.stats[k] as number) * wa + (pb.stats[k] as number) * wb) / (wa + wb));
  const sum = (k: keyof VibeStats) => Math.round((pa.stats[k] as number) + (pb.stats[k] as number));
  const scripts = [...new Set([...pa.scripts, ...pb.scripts])].sort();
  const sampleCount = pa.sampleCount + pb.sampleCount;
  const romanHindiRatio = r4(((pa.romanHindiRatio ?? 0) * wa + (pb.romanHindiRatio ?? 0) * wb) / (wa + wb));
  const codeSwitchingRatio = r4(((pa.codeSwitchingRatio ?? 0) * wa + (pb.codeSwitchingRatio ?? 0) * wb) / (wa + wb));
  const questionsPerSample = perSampleRate(((pa.questionsPerSample ?? 0) * wa + (pb.questionsPerSample ?? 0) * wb) / (wa + wb));
  const imperativePerSample = perSampleRate(((pa.imperativePerSample ?? 0) * wa + (pb.imperativePerSample ?? 0) * wb) / (wa + wb));
  const topicBrevity: TopicBrevityBucket[] = TOPIC_NAMES.flatMap((topic) => {
    const ba = pa.topicBrevity?.find((b) => b.topic === topic);
    const bb = pb.topicBrevity?.find((b) => b.topic === topic);
    const n = (ba?.sampleCount ?? 0) + (bb?.sampleCount ?? 0);
    if (n <= 0) return [];
    const avg = (((ba?.avgWordsPerMessage ?? 0) * (ba?.sampleCount ?? 0)) + ((bb?.avgWordsPerMessage ?? 0) * (bb?.sampleCount ?? 0))) / n;
    return [{ topic, sampleCount: n, avgWordsPerMessage: round(avg, 2) }];
  });
  const brevityVariance = brevityVarianceFromBuckets(topicBrevity);
  const weightSum = pa.effectiveSampleWeight + pb.effectiveSampleWeight;
  const tokenCount = sum('tokenCount');
  const confidence = confidenceFromEvidence(sampleCount, Math.max(tokenCount, pa.stats.wordCount + pb.stats.wordCount));

  const stats: VibeStats = {
    sampleCount, effectiveSampleWeight: round(weightSum, 3),
    ignoredSampleCount: pa.stats.ignoredSampleCount + pb.stats.ignoredSampleCount,
    truncatedSampleCount: pa.stats.truncatedSampleCount + pb.stats.truncatedSampleCount,
    wordCount: sum('wordCount'), emojiCount: sum('emojiCount'), tokenCount,
    sentenceCount: sum('sentenceCount'),
    avgWordsPerMessage: wordCountSum(pa, pb, wa, wb),
    medianWordsPerMessage: round((pa.stats.medianWordsPerMessage * wa + pb.stats.medianWordsPerMessage * wb) / (wa + wb), 3),
    avgSentenceLengthWords: round((pa.stats.avgSentenceLengthWords * wa + pb.stats.avgSentenceLengthWords * wb) / (wa + wb), 3),
    exclamationCount: sum('exclamationCount'), questionCount: sum('questionCount'),
    questionRate: r4((pa.stats.questionRate * wa + pb.stats.questionRate * wb) / (wa + wb)),
    exclamationRate: r4((pa.stats.exclamationRate * wa + pb.stats.exclamationRate * wb) / (wa + wb)),
    uppercaseWordCount: sum('uppercaseWordCount'), contractionCount: sum('contractionCount'),
    greetingCount: sum('greetingCount'), signoffCount: sum('signoffCount'),
    codeSpanCount: sum('codeSpanCount'), linkCount: sum('linkCount'),
    listLineRatio: r4((pa.stats.listLineRatio * wa + pb.stats.listLineRatio * wb) / (wa + wb)),
    imperativeRatio: r4((pa.stats.imperativeRatio * wa + pb.stats.imperativeRatio * wb) / (wa + wb)),
    hedgeHitsPer100Words: round((pa.stats.hedgeHitsPer100Words * wa + pb.stats.hedgeHitsPer100Words * wb) / (wa + wb), 2),
    slangHitsPer100Words: round((pa.stats.slangHitsPer100Words * wa + pb.stats.slangHitsPer100Words * wb) / (wa + wb), 2),
    formalPhraseHitsPer100Words: round((pa.stats.formalPhraseHitsPer100Words * wa + pb.stats.formalPhraseHitsPer100Words * wb) / (wa + wb), 2),
    technicalHitsPer100Words: round((pa.stats.technicalHitsPer100Words * wa + pb.stats.technicalHitsPer100Words * wb) / (wa + wb), 2),
    humorHitsPer100Words: round((pa.stats.humorHitsPer100Words * wa + pb.stats.humorHitsPer100Words * wb) / (wa + wb), 2),
    emojiPer100Words: round((pa.stats.emojiPer100Words * wa + pb.stats.emojiPer100Words * wb) / (wa + wb), 2),
    questionsPerSample: perSampleRate((pa.stats.questionsPerSample * wa + pb.stats.questionsPerSample * wb) / (wa + wb)),
    imperativePerSample: perSampleRate((pa.stats.imperativePerSample * wa + pb.stats.imperativePerSample * wb) / (wa + wb)),
    uppercaseRatio: r4((pa.stats.uppercaseRatio * wa + pb.stats.uppercaseRatio * wb) / (wa + wb)),
    romanHindiTokenCount: sum('romanHindiTokenCount'),
    romanHindiRatio: r4((pa.stats.romanHindiRatio * wa + pb.stats.romanHindiRatio * wb) / (wa + wb)),
    hinglishSampleCount: sum('hinglishSampleCount'),
    codeSwitchingRatio: r4((pa.stats.codeSwitchingRatio * wa + pb.stats.codeSwitchingRatio * wb) / (wa + wb)),
  };
  void s;

  return {
    ...scores, humour: humor,
    decisionStyle: classifyDecision(decisionStyleScores),
    decisionStyleScores,
    greetingHabit: habitMerge(pa.greetingHabit, pb.greetingHabit),
    signoffHabit: habitMerge(pa.signoffHabit, pb.signoffHabit),
    confidence,
    sampleCount,
    effectiveSampleWeight: round(weightSum, 3),
    labels: labelsFor(scores),
    scripts,
    codeSwitching: scripts.length >= 2 || stats.hinglishSampleCount >= 2,
    romanHindiRatio,
    codeSwitchingRatio,
    questionsPerSample,
    imperativePerSample,
    questionStyle: deriveQuestionStyle(questionsPerSample, imperativePerSample),
    topicBrevity,
    brevityVariance,
    stats,
  };
}

function wordCountSum(pa: VibeProfile, pb: VibeProfile, wa: number, wb: number): number {
  const totalWords = pa.stats.wordCount + pb.stats.wordCount;
  const totalWeight = wa + wb;
  return totalWeight > 0 ? round(totalWords / totalWeight, 2) : 0;
}