/**
 * Vibe signals — durable style/preference signals distilled from memories
 * and conversation précis text: how the user wants Mark to sound and work
 * (pet peeves like robotic/"sir" phrasing, response length, language such
 * as Hinglish, planning style).
 *
 * Pure and dependency-light (dlp scrubbing + retrieval token helpers):
 * no db, no network. Sensitive lines are dropped using the same patterns
 * as memoryEngine.containsSensitiveMemory (SECRET_LINE_RE + private-key
 * blocks + scrubSensitiveText), and excerpts are contact-redacted before
 * they are ever stored on a signal.
 *
 * V2 calibration (deterministic, no model calls):
 * - Staleness: a signal's newest backing timestamp (lastSeenAt / updatedAt /
 *   extractedDate / createdAt, max when several present) decays its
 *   confidence with a 180-day half-life toward a 0.55 floor. Absent or
 *   unparseable timestamps are neutral (factor 1, never a crash) and are
 *   still subject to the single-source cap below, so they cannot
 *   over-weight a signal.
 * - Temporary-context guardrail: emissions from clearly temporary lines
 *   (mood-of-the-day, one-off venting, health/finance distress) are
 *   penalised and flagged ephemeral; the prompt snippet never renders
 *   ephemeral signals. A durable emission of the same signal clears the
 *   flag (merge is AND), a temporary one alone never permanent-ises.
 * - Single-source cap: one distinct backing source caps confidence at
 *   VIBE_SINGLE_SOURCE_MAX_CONFIDENCE; only corroboration can exceed it.
 * - Contested signals: known opposite preference pairs (concise vs
 *   detailed, plan-first vs act-first, ...) are flagged contested and
 *   excluded from the snippet instead of silently coexisting in the
 *   prompt. Negated/antonym near-paraphrases never fold together in the
 *   paraphrase dedupe pass.
 */
import { scrubSensitiveText } from './dlp.ts';
import { jaccard, tokenSet } from './memoryRetrieval.ts';

export type VibeKind =
  | 'pet-peeve'
  | 'communication'
  | 'response-length'
  | 'language'
  | 'planning';

/** Minimum confidence for a signal to survive extraction / snippet rendering. */
export const VIBE_MIN_CONFIDENCE = 0.6;

const MAX_CONFIDENCE = 0.97;
/** Confidence gained per additional distinct corroborating source. */
const CORROBORATION_BOOST = 0.03;
/** Token-overlap at/above which two same-kind statements are one signal. */
const NEAR_DUPLICATE_JACCARD = 0.8;
/** One distinct backing source can never exceed this confidence. */
export const VIBE_SINGLE_SOURCE_MAX_CONFIDENCE = 0.89;
/** Confidence multiplier for temporary-context emissions (anti-creepiness). */
const TEMPORARY_CONTEXT_FACTOR = 0.45;
/** Staleness half-life in days for backing-source timestamps. */
const RECENCY_HALF_LIFE_DAYS = 180;
/** Weight floor so very old evidence decays but is not literally zeroed. */
const STALE_WEIGHT_FLOOR = 0.55;
/** Known opposite preference pairs: [kindA, keyA, kindB, keyB]. */
const CONFLICT_PAIRS: Array<readonly [VibeKind, string, VibeKind, string]> = [
  ['response-length', 'concise', 'response-length', 'detailed'],
  ['language', 'hinglish', 'language', 'english-only'],
  ['language', 'hindi', 'language', 'english-only'],
  ['communication', 'tone:casual-warm', 'communication', 'tone:formal-polite'],
  ['communication', 'addressing:sir', 'pet-peeve', 'addressing:no-sir'],
  ['planning', 'plan-first', 'planning', 'act-first'],
  ['planning', 'clarify-first', 'planning', 'act-first'],
];

const KIND_ORDER: VibeKind[] = ['pet-peeve', 'communication', 'response-length', 'language', 'planning'];

const KIND_LABELS: Record<VibeKind, string> = {
  'pet-peeve': 'Pet peeve',
  communication: 'Communication',
  'response-length': 'Response length',
  language: 'Language',
  planning: 'Planning',
};

/**
 * A memory or précis-like source. Structural on purpose: MemoryItem,
 * SessionPrecis, and plain {id, content} objects all satisfy it.
 */
export interface VibeSourceMemory {
  id?: string;
  conversationId?: string;
  content?: string;
  text?: string;
  /** Précis fields (SessionPrecis-like sources). */
  summary?: string;
  title?: string;
  bullets?: readonly string[];
  status?: string;
  confidence?: number;
  pinned?: boolean;
  kind?: string;
  scope?: string;
  subjectKey?: string;
  createdAt?: string;
  updatedAt?: string;
  extractedDate?: string;
  lastSeenAt?: string;
  tags?: readonly string[];
}

export interface VibeEvidence {
  sourceId: string;
  excerpt: string;
  confidence: number;
  /** True when this excerpt came from a temporary-context line. */
  ephemeral?: boolean;
}

export interface VibeSignal {
  kind: VibeKind;
  /** Stable slug within its kind, e.g. 'no-robotic', 'concise', 'hinglish'. */
  key: string;
  statement: string;
  confidence: number;
  evidence: VibeEvidence[];
  /** Distinct source memory / conversation ids backing this signal. */
  sourceIds: string[];
  /** Number of distinct corroborating sources. */
  occurrences: number;
  /** True when every backing emission was temporary-context; snippet-excluded. */
  ephemeral?: boolean;
  /** True when a known opposite preference is also present; snippet-excluded. */
  contested?: boolean;
  /** Newest backing-source timestamp (ISO) when any source carried one. */
  latestSeenAt?: string;
}

export interface ExtractVibeOptions {
  /** Override VIBE_MIN_CONFIDENCE. */
  minConfidence?: number;
  /** Also accept 'pending' memories (rejected are always excluded). */
  includePending?: boolean;
  /** Reference time for staleness decay (defaults to Date.now()). */
  now?: number;
}

export interface VibeSnippetOptions {
  minConfidence?: number;
  maxSignals?: number;
  maxChars?: number;
  /** Append backing source ids to each line (audit/citation mode). */
  includeEvidenceIds?: boolean;
}

// Mirrors SECRET_LINE_RE in server/memoryEngine.ts — keep in sync.
const SECRET_LINE_RE = /(api[_-]?key|secret|token|password|private[_-]?key|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9]{10,})/i;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i;

export function isSensitiveVibeText(text: string): boolean {
  return SECRET_LINE_RE.test(text) || PRIVATE_KEY_RE.test(text) || scrubSensitiveText(text) !== text;
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function redactContacts(text: string): string {
  return text
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/\b\+?\d[\d\s-]{7,}\d\b/g, '[redacted-phone]')
    .replace(/[A-Za-z0-9_-]{32,}/g, '[redacted]');
}

function cleanExcerpt(text: string, maxLen = 180): string {
  return redactContacts(text.replace(/\s+/g, ' ').trim()).slice(0, maxLen).trim();
}

/**
 * Split a source into safe candidate lines: private-key blocks removed
 * (complete or truncated, as in memoryEngine.redactSecrets), known secrets
 * scrubbed, then per-sentence filtering so one sensitive sentence does not
 * suppress safe neighbouring sentences — but a sensitive sentence itself
 * never produces a signal.
 */
function safeLines(raw: string): string[] {
  const withoutKeys = raw.replace(
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gi,
    '',
  );
  const scrubbed = scrubSensitiveText(withoutKeys);
  const lines: string[] = [];
  for (const chunk of scrubbed.split(/\r?\n/)) {
    for (const sentence of chunk.split(/(?<=[.!?])\s+/)) {
      const line = sentence.trim();
      if (line.length < 3) continue;
      if (SECRET_LINE_RE.test(line)) continue;
      if (isSensitiveVibeText(line)) continue;
      lines.push(line);
    }
  }
  return lines;
}

interface RulePattern {
  re: RegExp;
  /** Added to the rule base confidence when this (weaker) pattern matches. */
  delta?: number;
}

interface VibeRule {
  kind: VibeKind;
  key: string;
  statement: string;
  confidence: number;
  patterns: RulePattern[];
  exclude?: RegExp;
}

const RULES: VibeRule[] = [
  // ---- Pet peeves -------------------------------------------------------
  {
    kind: 'pet-peeve',
    key: 'no-robotic',
    statement: 'Avoid robotic or stiff phrasing; sound natural.',
    confidence: 0.9,
    patterns: [
      { re: /\b(?:don'?t|do\s+not|never|stop|avoid|no)\b[^.!?\n]{0,30}\b(?:robotic|bot[- ]like|stiff|corporate)\b/i },
      { re: /\b(?:hate|dislike|avoid)\b[^.!?\n]{0,30}\b(?:robotic|bot[- ]like|stiff)\b/i },
      { re: /\b(?:robotic|bot[- ]like)\s+(?:tone|phrasing|style|voice|replies|responses?)\b/i, delta: -0.1 },
    ],
  },
  {
    kind: 'pet-peeve',
    key: 'addressing:no-sir',
    statement: 'Do not address the user as "sir"; skip the honorific.',
    confidence: 0.92,
    patterns: [
      { re: /\b(?:don'?t|do\s+not|never|stop|avoid|skip|drop)\b[^.!?\n]{0,30}\b(?:call(?:ing)?\s+(?:me\s+)?sir|say\s+sir|the\s+word\s+sir|skip\s+(?:the\s+)?sir)/i },
      { re: /\b(?:no|avoid|skip|sir)\b[^.!?\n]{0,30}\bsir["']?\s+phrasing\b/i },
      { re: /\bno\s+(?:more\s+)?(?:sir|honorifics?)\b/i, delta: -0.05 },
      { re: /\b(?:hate|dislike|avoid)\b[^.!?\n]{0,30}\bsir\b/i, delta: -0.05 },
    ],
  },
  {
    kind: 'pet-peeve',
    key: 'verbosity:no-fluff',
    statement: 'Skip fluff, filler and long preambles; get to the point.',
    confidence: 0.85,
    patterns: [
      { re: /\b(?:no|skip|avoid|hate|dislike)\b[^.!?\n]{0,25}\b(?:fluff|filler|padding|waffle|long\s+preambles?|unnecessary\s+intro)/i },
      { re: /\b(?:straight\s+to\s+the\s+point|get\s+to\s+the\s+point)\b/i, delta: -0.05 },
    ],
  },
  {
    kind: 'pet-peeve',
    key: 'confirmation:excessive',
    statement: "Don't over-ask for confirmation; proceed when reasonable.",
    confidence: 0.88,
    patterns: [
      { re: /\b(?:hate|dislike|avoid|don'?t|stop|no\s+more|enough\s+with)\b[^.!?\n]{0,40}\b(?:asking|confirmation|confirm(?:ing)?|permission|check(?:ing)?\s+(?:with\s+me|first))\b/i },
    ],
  },
  {
    kind: 'pet-peeve',
    key: 'repetition',
    statement: "Don't repeat yourself or echo the user's words back unnecessarily.",
    confidence: 0.85,
    patterns: [
      { re: /\b(?:don'?t|stop|never)\b[^.!?\n]{0,25}\brepeat\b/i },
    ],
  },
  {
    kind: 'pet-peeve',
    key: 'apology:excessive',
    statement: 'Avoid excessive apologies.',
    confidence: 0.83,
    patterns: [
      { re: /\b(?:stop|don'?t|no\s+more|avoid)\b[^.!?\n]{0,25}\bapolog/i },
    ],
  },

  // ---- Communication style ----------------------------------------------
  {
    kind: 'communication',
    key: 'tone:casual-warm',
    statement: 'Use a casual, warm, natural tone.',
    confidence: 0.85,
    patterns: [
      { re: /\b(?:prefer|like|love|want|keep(?:ing)?|use|using|sound)\b[^.!?\n]{0,35}\b(?:casual|warm|friendly|natural|laid[- ]back|chill)\b/i },
      { re: /\bgen\s*z\s+(?:tone|vibe|style|warmth)\b/i, delta: -0.05 },
      { re: /\b(?:casual|warm|friendly)\s+(?:tone|style|vibe|voice|replies|responses?)\b/i, delta: -0.07 },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|not|hate|dislike|avoid|no)\b[^.!?,;\n]{0,35}\b(?:casual|warm|friendly|natural|laid[- ]back|chill)\b/i,
  },
  {
    kind: 'communication',
    key: 'tone:direct',
    statement: 'Lead with the answer or result; be direct.',
    confidence: 0.84,
    patterns: [
      { re: /\b(?:lead|start|begin)\b[^.!?\n]{0,30}\b(?:with\s+the\s+(?:answer|result|recommendation|picks?)|straight\s+away|directly)\b/i },
      { re: /\bdirect\s+(?:style|approach|tone|answers?)\b/i, delta: -0.05 },
    ],
  },
  {
    kind: 'communication',
    key: 'tone:humorous',
    statement: 'Light humour is welcome when it fits.',
    confidence: 0.82,
    patterns: [
      { re: /\b(?:prefer|like|love|want|use|add)\b[^.!?\n]{0,30}\b(?:humor|humour|jokes?|witty|playful)\b/i },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|not|hate|dislike|avoid|no)\b[^.!?,;\n]{0,35}\b(?:humor|humour|jokes?|witty|playful)\b/i,
  },
  {
    kind: 'communication',
    key: 'tone:formal-polite',
    statement: 'Use a formal, professional tone.',
    confidence: 0.8,
    patterns: [
      { re: /\b(?:prefer|like|want|keep)\b[^.!?\n]{0,30}\b(?:formal|professional|polite|proper)\b/i },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|avoid|hate|dislike|no)\b[^.!?\n]{0,30}\b(?:formal|robotic)\b/i,
  },
  {
    kind: 'communication',
    key: 'addressing:sir',
    statement: 'Address the user as "sir" (preferred honorific).',
    confidence: 0.88,
    patterns: [
      { re: /\bcall\s+me\s+sir\b/i },
      { re: /\b(?:address|refer\s+to)\b[^.!?\n]{0,25}\bas\s+sir\b/i },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|stop|avoid|no|skip)\b[^.!?\n]{0,30}\bsir\b/i,
  },
  {
    kind: 'communication',
    key: 'format:bullets',
    statement: 'Prefer bullet points for lists.',
    confidence: 0.8,
    patterns: [
      { re: /\b(?:prefer|like|want|use|give|in|as)\b[^.!?\n]{0,25}\bbullets?\b/i },
      { re: /\bbullet\s+(?:points?|lists?|format)\b/i, delta: -0.05 },
    ],
  },

  // ---- Response length ----------------------------------------------------
  {
    kind: 'response-length',
    key: 'concise',
    statement: 'Keep replies brief and crisp.',
    confidence: 0.88,
    patterns: [
      { re: /\b(?:prefer|like|want|keep|give|make|stay)\b[^.!?\n]{0,35}\b(?:brief|concise|short|crisp|terse|compact)\b/i },
      { re: /\b(?:brief|concise|short|crisp)\s+(?:answers?|replies|responses?|summaries|explanations?)\b/i, delta: -0.04 },
      { re: /\b1\s*[-\u2013\u2014]\s*3\s+sentences?\b/i },
      { re: /\b(?:hate|dislike|avoid)\b[^.!?\n]{0,30}\b(?:long|lengthy|wordy|rambling)\b[^.!?\n]{0,20}\b(?:replies|answers?|responses?)\b/i },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|not|hate|dislike|avoid|no)\b[^.!?,;\n]{0,30}\b(?:brief|concise|short|crisp|terse)\b/i,
  },
  {
    kind: 'response-length',
    key: 'detailed',
    statement: 'Give detailed, thorough answers.',
    confidence: 0.87,
    patterns: [
      { re: /\b(?:prefer|like|want|give|go)\b[^.!?\n]{0,35}\b(?:detailed|in[- ]depth|thorough|elaborate|deep[- ]dive)\b/i },
      { re: /\b(?:detailed|in[- ]depth|thorough)\s+(?:answers?|replies|responses?|explanations?|breakdowns?|plans?)\b/i, delta: -0.04 },
      { re: /\b(?:love|like|prefer|enjoy)\b[^.!?\n]{0,30}\b(?:long|lengthy)\b[^.!?\n]{0,20}\b(?:replies|answers?|responses?)\b/i },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|not|hate|dislike|avoid|no)\b[^.!?,;\n]{0,30}\b(?:detailed|thorough|elaborate|long|lengthy)\b/i,
  },

  // ---- Language -----------------------------------------------------------
  {
    kind: 'language',
    key: 'hinglish',
    statement: 'Hinglish (Hindi-English mix) is welcome and preferred.',
    confidence: 0.9,
    patterns: [
      { re: /\b(?:prefer|prefers|like|likes|use|uses|using|write|writes|speak|speaks|reply|respond|answer)\b[^.!?\n]{0,40}\bhinglish\b/i },
      { re: /\benglish\b[^.!?\n]{0,30}\bmixed\s+with\s+hindi\b/i, delta: -0.05 },
      { re: /\bhindi\b[^.!?\n]{0,30}\b(?:mixed|mix)\b[^.!?\n]{0,20}\benglish\b/i, delta: -0.05 },
      { re: /\bhinglish\b/i, delta: -0.18 },
    ],
    exclude: /\b(?:don'?t|do\s+not|never|no|avoid)\b[^.!?\n]{0,30}\bhinglish\b/i,
  },
  {
    kind: 'language',
    key: 'hindi',
    statement: 'Hindi is the preferred language.',
    confidence: 0.85,
    patterns: [
      { re: /\b(?:reply|respond|answer|speak|write)\b[^.!?\n]{0,25}\bin\s+hindi\b/i },
      { re: /\bprefers?\s+hindi\b/i },
    ],
  },
  {
    kind: 'language',
    key: 'english-only',
    statement: 'Use English only; avoid Hindi/Hinglish.',
    confidence: 0.86,
    patterns: [
      { re: /\benglish\s+only\b/i },
      { re: /\bonly\s+english\b/i },
      { re: /\b(?:don'?t|no|never|avoid)\b[^.!?\n]{0,25}\b(?:hindi|hinglish)\b/i },
    ],
  },

  // ---- Planning style -----------------------------------------------------
  {
    kind: 'planning',
    key: 'plan-first',
    statement: 'Show the plan or outline before acting.',
    confidence: 0.9,
    patterns: [
      { re: /\bplan\s+first\b/i },
      { re: /\b(?:show|give|share|present)\b[^.!?\n]{0,25}\bplan\b[^.!?\n]{0,25}\b(?:first|before)\b/i },
      { re: /\b(?:outline|plan)\b[^.!?\n]{0,30}\bbefore\s+(?:acting|starting|beginning|you\s+(?:start|act|begin))/i },
      { re: /\bask\s+(?:me\s+)?before\s+(?:acting|starting|proceeding|doing\s+anything)/i, delta: -0.05 },
    ],
  },
  {
    kind: 'planning',
    key: 'act-first',
    statement: 'Act without unnecessary confirmation; just do the work.',
    confidence: 0.9,
    patterns: [
      { re: /\bjust\s+do\s+it\b/i },
      { re: /\bno\s+need\s+to\s+(?:ask|confirm)\b/i },
      { re: /\bgo\s+ahead\s+and\s+(?:do|build|fix|make|implement)\b/i, delta: -0.05 },
      { re: /\bact\s+(?:first|without\s+asking)\b/i },
    ],
  },
  {
    kind: 'planning',
    key: 'step-by-step',
    statement: 'Present work step by step.',
    confidence: 0.84,
    patterns: [
      { re: /\b(?:prefer|like|want|show|give|present|in)\b[^.!?\n]{0,25}\bstep[- ]by[- ]step\b/i },
      { re: /\bstep[- ]by[- ]step\b/i, delta: -0.12 },
    ],
  },
  {
    kind: 'planning',
    key: 'options-first',
    statement: 'Show options or a comparison before deciding.',
    confidence: 0.82,
    patterns: [
      { re: /\b(?:give|show|present)\b[^.!?\n]{0,30}\b(?:options?|choices?|pros\s+and\s+cons|trade[- ]offs?)\b/i },
      { re: /\bcompare\s+(?:options?|choices?)\s+first\b/i },
    ],
  },
  {
    kind: 'planning',
    key: 'clarify-first',
    statement: 'Ask clarifying questions before proceeding when unsure.',
    confidence: 0.8,
    patterns: [
      { re: /\bask\s+(?:clarifying\s+|follow[- ]up\s+)?questions?\s+first\b/i },
      { re: /\bclarify\s+(?:first|before)\b/i },
    ],
  },
];

/** Fallback for novel tone/style phrasing no specific rule covers. */
const GENERIC_TONE_RE = /\b(?:prefer|prefers|like|likes|want|wants)\b[^.!?\n]{0,30}?\b([a-z][a-z -]{2,30})\s+(?:tone|style|vibe|voice|phrasing|wording)\b/i;
const HEDGE_RE = /\b(?:maybe|might|perhaps|possibly|thinking\s+about|considering|not\s+sure|unsure|someday)\b/i;
const STRONG_RE = /\b(?:always|never|please|really|definitely|strictly)\b/i;
const GENERIC_STOPWORDS = new Set(['a', 'an', 'the', 'more', 'most', 'really', 'very']);

/** Clearly temporary disclosures: mood-of-the-day, one-off venting, distress. */
const TEMPORARY_RE = /\b(?:today|tonight|this\s+(?:morning|afternoon|evening)|right\s+now|just\s+now|at\s+the\s+moment|for\s+now|feeling\s+(?:terrible|awful|bad|down|stressed|anxious|sad|ill|sick|great|amazing|low|rough)|bad\s+(?:day|mood)|rough\s+day|off\s+day|in\s+a\s+(?:bad|terrible|awful)\s+mood|venting|need\s+to\s+vent|so\s+(?:stressed|frustrated|annoyed|tired|sad|overwhelmed|angry)|i'?m\s+(?:stressed|frustrated|annoyed|overwhelmed|depressed|anxious|sick|ill|in\s+pain)|can'?t\s+sleep|couldn'?t\s+sleep|insomnia|panic\s+attack|hospital|doctor\s+(?:said|told)|therapist|diagnosed|depression|laid\s+off|lost\s+my\s+job|can'?t\s+afford|eviction|debt\s+collector|overdraft|medical\s+bill|health\s+scare)\b/i;
const TEMPORARY_TAG_RE = /\b(?:temporary|ephemeral|transient|one[- ]off|mood|venting)\b/i;
/** Negation aimed at a tone/style noun suppresses the generic positive fallback. */
const NEGATED_TONE_RE = /\b(?:don'?t|do\s+not|never|not|no|hate|dislike|avoid|stop)\b[^.!?,;\n]{0,40}\b(?:tone|style|vibe|voice|phrasing|wording)\b/i;
const NEGATION_TOKENS = new Set(['no', 'not', 'never', 'avoid', 'skip', 'hate', 'dislike', 'don', 'cannot', 'wont']);
const ANTONYM_TOKEN_PAIRS: Array<readonly [string, string]> = [
  ['hate', 'love'],
  ['brief', 'detailed'],
  ['concise', 'detailed'],
  ['formal', 'casual'],
  ['always', 'never'],
];

function isTemporaryContext(line: string, source: VibeSourceMemory): boolean {
  if (TEMPORARY_RE.test(line)) return true;
  const tags = Array.isArray(source.tags) ? source.tags.join(' ') : '';
  return TEMPORARY_TAG_RE.test(tags);
}

function validTimestamp(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() && !Number.isNaN(Date.parse(v)) ? v : undefined;
}

/** Newest parseable backing timestamp, or undefined when none is usable. */
function sourceTimestamp(source: VibeSourceMemory): string | undefined {
  let best: string | undefined;
  let bestTime = -Infinity;
  for (const cand of [source.lastSeenAt, source.updatedAt, source.extractedDate, source.createdAt]) {
    const v = validTimestamp(cand);
    if (!v) continue;
    const t = Date.parse(v);
    if (t > bestTime) { bestTime = t; best = v; }
  }
  return best;
}

function mergeLatestSeenAt(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Staleness multiplier in [STALE_WEIGHT_FLOOR, 1]; absent/invalid -> 1 (neutral). */
function vibeStalenessFactor(latestSeenAt: string | undefined, now: number): number {
  const v = validTimestamp(latestSeenAt);
  if (!v || !Number.isFinite(now)) return 1;
  const ageDays = Math.max(0, (now - Date.parse(v)) / 86400000);
  const recency = Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
  return STALE_WEIGHT_FLOOR + (1 - STALE_WEIGHT_FLOOR) * recency;
}

/**
 * True when two statements likely mean opposite things despite high token
 * overlap: negation present on only one side, or an antonym token flipped.
 * Such pairs must never paraphrase-fold together.
 */
function statementsContradictory(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  const aNeg = [...a].some((t) => NEGATION_TOKENS.has(t));
  const bNeg = [...b].some((t) => NEGATION_TOKENS.has(t));
  if (aNeg !== bNeg) return true;
  for (const [x, y] of ANTONYM_TOKEN_PAIRS) {
    if ((a.has(x) && b.has(y)) || (a.has(y) && b.has(x))) return true;
  }
  return false;
}

function genericToneSignal(line: string): { key: string; statement: string } | null {
  if (NEGATED_TONE_RE.test(line)) return null;
  const m = GENERIC_TONE_RE.exec(line);
  if (!m) return null;
  const capture = cleanExcerpt(m[1], 40);
  const words = capture.toLowerCase().split(/[^a-z]+/).filter((w) => w && !GENERIC_STOPWORDS.has(w));
  if (words.length === 0) return null;
  const slug = words.slice(-3).join('-');
  return { key: 'tone:' + slug, statement: 'Preferred tone: ' + capture + '.' };
}

function scoreEmission(base: number, source: VibeSourceMemory, line: string): number {
  let confidence = base;
  if (STRONG_RE.test(line)) confidence += 0.03;
  if (HEDGE_RE.test(line)) confidence *= 0.55;
  if (isTemporaryContext(line, source)) confidence *= TEMPORARY_CONTEXT_FACTOR;
  if (typeof source.confidence === 'number' && Number.isFinite(source.confidence)) {
    confidence *= clamp01(source.confidence);
  }
  if (source.pinned) confidence += 0.04;
  return round3(Math.min(MAX_CONFIDENCE, Math.max(0, confidence)));
}

function sourceTexts(source: VibeSourceMemory): string[] {
  const texts: string[] = [];
  if (typeof source.content === 'string' && source.content.trim()) texts.push(source.content);
  if (typeof source.text === 'string' && source.text.trim()) texts.push(source.text);
  if (typeof source.summary === 'string' && source.summary.trim()) texts.push(source.summary);
  if (typeof source.title === 'string' && source.title.trim()) texts.push(source.title);
  if (Array.isArray(source.bullets)) {
    for (const b of source.bullets) {
      if (typeof b === 'string' && b.trim()) texts.push(b);
    }
  }
  return texts;
}

function sourceIdOf(source: VibeSourceMemory | string, index: number): string {
  if (typeof source === 'string') return 'entry-' + index;
  const id = source.id || source.conversationId;
  return id && String(id).trim() ? String(id) : 'entry-' + index;
}

/**
 * Merge signals that describe the same preference: same kind+key always
 * merges; same-kind statements with >=0.8 token jaccard merge as paraphrases,
 * unless they look contradictory (negation on one side only, or an antonym
 * token flipped) — those never fold. Confidence is the max (idempotent);
 * evidence/sourceIds are unioned. Ephemeral (temporary-context) flags merge
 * with AND (one durable emission clears it); contested flags merge with OR.
 * Known opposite pairs are then flagged contested, and signals backed by a
 * single distinct source are capped at VIBE_SINGLE_SOURCE_MAX_CONFIDENCE.
 * Signals carrying sensitive text are dropped.
 */
export function dedupeVibeSignals(signals: readonly VibeSignal[]): VibeSignal[] {
  const byKey = new Map<string, VibeSignal>();
  for (const raw of signals) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = raw.kind;
    const key = String(raw.key || '').trim().toLowerCase();
    const statement = String(raw.statement || '').trim();
    if (!KIND_ORDER.includes(kind) || !key || !statement) continue;
    if (isSensitiveVibeText(statement)) continue;
    const evidence: VibeEvidence[] = [];
    for (const ev of raw.evidence || []) {
      if (!ev || !ev.sourceId || !ev.excerpt) continue;
      if (isSensitiveVibeText(ev.excerpt)) continue;
      const evEphemeral = typeof ev.ephemeral === 'boolean' ? ev.ephemeral : raw.ephemeral === true;
      evidence.push({ sourceId: String(ev.sourceId), excerpt: cleanExcerpt(String(ev.excerpt)), confidence: round3(clamp01(Number(ev.confidence) || 0)), ...(evEphemeral ? { ephemeral: true } : {}) });
    }
    if (evidence.length === 0 && (!raw.sourceIds || raw.sourceIds.length === 0)) continue;
    const effEphemeral = evidence.length > 0 ? evidence.every((e) => e.ephemeral === true) : raw.ephemeral === true;
    const latestSeenAt = validTimestamp(raw.latestSeenAt);
    const sourceIds = [...new Set([...(raw.sourceIds || []), ...evidence.map((e) => e.sourceId)].map(String))];
    const confidence = round3(clamp01(Number(raw.confidence) || 0));
    const mapKey = kind + '|' + key;
    const existing = byKey.get(mapKey);
    if (!existing) {
      const stored: VibeSignal = { kind, key, statement: cleanExcerpt(statement, 220), confidence, evidence, sourceIds, occurrences: sourceIds.length || evidence.length };
      if (effEphemeral) stored.ephemeral = true;
      if (raw.contested === true) stored.contested = true;
      if (latestSeenAt) stored.latestSeenAt = latestSeenAt;
      byKey.set(mapKey, stored);
      continue;
    }
    if (confidence > existing.confidence) {
      existing.confidence = confidence;
      existing.statement = cleanExcerpt(statement, 220);
    }
    if (!(existing.ephemeral === true && effEphemeral)) delete existing.ephemeral;
    if (existing.contested === true || raw.contested === true) existing.contested = true;
    const mergedLatest = mergeLatestSeenAt(existing.latestSeenAt, latestSeenAt);
    if (mergedLatest) existing.latestSeenAt = mergedLatest;
    for (const ev of evidence) {
      if (!existing.evidence.some((e) => e.sourceId === ev.sourceId && e.excerpt === ev.excerpt)) existing.evidence.push(ev);
    }
    for (const id of sourceIds) {
      if (!existing.sourceIds.includes(id)) existing.sourceIds.push(id);
    }
    existing.occurrences = existing.sourceIds.length || existing.evidence.length;
  }

  // Paraphrase pass: merge same-kind statements that are near-identical.
  const merged = [...byKey.values()].sort((a, b) => b.confidence - a.confidence);
  const kept: VibeSignal[] = [];
  const keptTokens: Array<Set<string>> = [];
  for (const sig of merged) {
    const tokens = tokenSet(sig.statement);
    let folded = false;
    for (let i = 0; i < kept.length; i++) {
      if (kept[i].kind !== sig.kind) continue;
      if (jaccard(keptTokens[i], tokens) >= NEAR_DUPLICATE_JACCARD && !statementsContradictory(keptTokens[i], tokens)) {
        for (const ev of sig.evidence) {
          if (!kept[i].evidence.some((e) => e.sourceId === ev.sourceId && e.excerpt === ev.excerpt)) kept[i].evidence.push(ev);
        }
        for (const id of sig.sourceIds) {
          if (!kept[i].sourceIds.includes(id)) kept[i].sourceIds.push(id);
        }
        kept[i].occurrences = kept[i].sourceIds.length || kept[i].evidence.length;
        if (!(kept[i].ephemeral === true && sig.ephemeral === true)) delete kept[i].ephemeral;
        if (kept[i].contested === true || sig.contested === true) kept[i].contested = true;
        const foldedLatest = mergeLatestSeenAt(kept[i].latestSeenAt, sig.latestSeenAt);
        if (foldedLatest) kept[i].latestSeenAt = foldedLatest;
        folded = true;
        break;
      }
    }
    if (!folded) {
      kept.push(sig);
      keptTokens.push(tokens);
    }
  }

  // Contested: known opposite preferences present at once never render
  // silently side by side in the prompt snippet (see vibeSignalsPromptSnippet).
  const byKindKey = new Map<string, VibeSignal>();
  for (const sig of kept) byKindKey.set(sig.kind + '|' + sig.key, sig);
  for (const [kindA, keyA, kindB, keyB] of CONFLICT_PAIRS) {
    const a = byKindKey.get(kindA + '|' + keyA);
    const b = byKindKey.get(kindB + '|' + keyB);
    if (a && b) { a.contested = true; b.contested = true; }
  }
  // Single-source calibration: corroboration is the only way past the cap.
  for (const sig of kept) {
    if ((sig.occurrences || 0) <= 1) {
      sig.confidence = round3(Math.min(sig.confidence, VIBE_SINGLE_SOURCE_MAX_CONFIDENCE));
    }
  }

  return kept.sort(
    (a, b) =>
      b.confidence - a.confidence ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      a.key.localeCompare(b.key),
  );
}

/**
 * Extract deduped, evidence-cited vibe signals from memories and/or
 * conversation précis objects (or raw strings). Low-confidence and
 * sensitive material never reaches the output.
 */
export function extractVibeSignals(
  memories: readonly (VibeSourceMemory | string)[],
  opts: ExtractVibeOptions = {},
): VibeSignal[] {
  const minConfidence = opts.minConfidence ?? VIBE_MIN_CONFIDENCE;
  const raw: VibeSignal[] = [];

  (memories || []).forEach((source, index) => {
    if (typeof source !== 'string') {
      const status = String(source.status || '').trim().toLowerCase();
      if (status === 'rejected') return;
      if (status && status !== 'accepted' && !(opts.includePending && status === 'pending')) return;
    }
    const sourceId = sourceIdOf(source, index);
    const texts = typeof source === 'string' ? [source] : sourceTexts(source);
    const sourceObj: VibeSourceMemory = typeof source === 'string' ? {} : source;
    const sourceTs = typeof source === 'string' ? undefined : sourceTimestamp(source);
    for (const text of texts) {
      for (const line of safeLines(text)) {
        const temporary = isTemporaryContext(line, sourceObj);
        const matchedKeys = new Set<string>();
        for (const rule of RULES) {
          if (rule.exclude && rule.exclude.test(line)) continue;
          let bestDelta: number | null = null;
          for (const pattern of rule.patterns) {
            if (pattern.re.test(line)) {
              const delta = pattern.delta ?? 0;
              if (bestDelta === null || delta > bestDelta) bestDelta = delta;
            }
          }
          if (bestDelta === null) continue;
          matchedKeys.add(rule.key);
          const confidence = scoreEmission(rule.confidence + bestDelta, sourceObj, line);
          const excerpt = cleanExcerpt(line);
          if (!excerpt || isSensitiveVibeText(excerpt)) continue;
          raw.push({
            kind: rule.kind,
            key: rule.key,
            statement: rule.statement,
            confidence,
            evidence: [{ sourceId, excerpt, confidence, ...(temporary ? { ephemeral: true } : {}) }],
            sourceIds: [sourceId],
            occurrences: 1,
            ...(temporary ? { ephemeral: true } : {}),
            ...(sourceTs ? { latestSeenAt: sourceTs } : {}),
          });
        }
        // Novel tone phrasing, only when no specific tone rule claimed the line.
        const hasSpecificTone = [...matchedKeys].some((k) => k.startsWith('tone:'));
        if (!hasSpecificTone) {
          const generic = genericToneSignal(line);
          if (generic && !matchedKeys.has(generic.key)) {
            const confidence = scoreEmission(0.72, sourceObj, line);
            const excerpt = cleanExcerpt(line);
            if (excerpt && !isSensitiveVibeText(excerpt) && !isSensitiveVibeText(generic.statement)) {
              raw.push({
                kind: 'communication',
                key: generic.key,
                statement: generic.statement,
                confidence,
                evidence: [{ sourceId, excerpt, confidence, ...(temporary ? { ephemeral: true } : {}) }],
                sourceIds: [sourceId],
                occurrences: 1,
                ...(temporary ? { ephemeral: true } : {}),
                ...(sourceTs ? { latestSeenAt: sourceTs } : {}),
              });
            }
          }
        }
      }
    }
  });

  const deduped = dedupeVibeSignals(raw);
  // Corroboration: distinct sources agreeing on one signal raise confidence.
  for (const sig of deduped) {
    if (sig.occurrences > 1) {
      sig.confidence = round3(Math.min(MAX_CONFIDENCE, sig.confidence + CORROBORATION_BOOST * (sig.occurrences - 1)));
    }
  }
  // Staleness: decay by the newest backing timestamp, after corroboration,
  // so stale corroboration cannot resurrect an old preference over the bar.
  const now = opts.now ?? Date.now();
  for (const sig of deduped) {
    sig.confidence = round3(sig.confidence * vibeStalenessFactor(sig.latestSeenAt, now));
  }
  return deduped
    .filter((s) => s.confidence >= minConfidence)
    .sort(
      (a, b) =>
        b.confidence - a.confidence ||
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        a.key.localeCompare(b.key),
    );
}

/**
 * Render signals as a compact prompt block. Returns '' when nothing
 * survives filtering, so callers can concatenate unconditionally.
 */
export function vibeSignalsPromptSnippet(
  signals: readonly VibeSignal[],
  opts: VibeSnippetOptions = {},
): string {
  const minConfidence = opts.minConfidence ?? VIBE_MIN_CONFIDENCE;
  const maxSignals = Math.max(0, opts.maxSignals ?? 12);
  const maxChars = Math.max(0, opts.maxChars ?? 1200);
  if (maxSignals === 0 || maxChars === 0) return '';

  const eligible = dedupeVibeSignals(signals || [])
    // Ephemeral (temporary-context) and contested (opposite pairs present)
    // signals never permanent-ise into the prompt, at any threshold.
    .filter((s) => s.confidence >= minConfidence && s.ephemeral !== true && s.contested !== true)
    .sort(
      (a, b) =>
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        b.confidence - a.confidence ||
        a.key.localeCompare(b.key),
    )
    .slice(0, maxSignals);
  if (eligible.length === 0) return '';

  const header = '## User vibe (durable style preferences — follow naturally, do not announce them)';
  const lines: string[] = [header];
  let used = header.length;
  for (const sig of eligible) {
    const citation = opts.includeEvidenceIds && sig.sourceIds.length > 0
      ? ' [mem: ' + sig.sourceIds.slice(0, 3).join(', ') + ']'
      : '';
    const line = '- ' + KIND_LABELS[sig.kind] + ': ' + sig.statement + citation;
    if (used + 1 + line.length > maxChars && lines.length > 1) break;
    lines.push(line);
    used += 1 + line.length;
  }
  const out = lines.join('\n');
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}