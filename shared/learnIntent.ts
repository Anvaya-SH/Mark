/**
 * Deterministic /learn command parsing and learned-workflow execution intent.
 *
 * parseLearnCommand recognizes the literal /learn slash command (bare, or
 * followed by instructions). matchWorkflowExecutionIntent reports a match
 * only for a clear, direct request to execute a named learned workflow
 * ("run the Client Response workflow for Acme"): the user names the
 * workflow, in an imperative/request position, with the word "workflow"
 * present. It extracts the workflow name as `query` and any trailing
 * instruction after the workflow reference as `args`; resolving `query`
 * against saved workflows is the caller's job.
 *
 * Conservative by design (false negatives fall back to ordinary chat):
 * slash commands, quoted material, negations, how-to/explanatory
 * questions, hypothetical or reported speech, and pasted logs/code are
 * rejected, as are generic requests with no explicit workflow name
 * ("run tests", "execute this script"). A true result grants nothing by
 * itself. No LLM classification, no I/O — pure string matching, safe to
 * import from both the browser bundle and the server, mirroring
 * shared/cuaIntent.ts.
 */

export function parseLearnCommand(text: string): { isLearn: boolean; bare: boolean; literal: string } {
  if (typeof text !== 'string') return { isLearn: false, bare: false, literal: '' };
  const trimmed = text.trim();
  // Exact word boundary: "/learn" must end the command or be followed by
  // whitespace, so "/learning ..." and "/learn2" are not /learn.
  const match = /^\/learn(?:\s+([\s\S]+))?$/i.exec(trimmed);
  if (!match) return { isLearn: false, bare: false, literal: '' };
  const literal = (match[1] ?? '').trim();
  return { isLearn: true, bare: literal === '', literal };
}

export function isExactLearnCommand(text: string): boolean {
  const parsed = parseLearnCommand(text);
  return parsed.isLearn && parsed.bare;
}

const VERB = String.raw`(?:run|running|execute|executing|do|doing|use|using|start|starting)`;
const DET = String.raw`(?:the|my|a|an|this|that)`;
const NAME_WORD = String.raw`[A-Za-z0-9][A-Za-z0-9'’\-&_]*`;
const NAME_A = String.raw`${NAME_WORD}(?:\s+${NAME_WORD}){0,7}?`;

interface WorkflowPattern {
  re: RegExp;
  /** "run workflow <name> ..." (name runs to the args delimiter or sentence end). */
  tail: boolean;
}

const PATTERNS: WorkflowPattern[] = [
  {
    tail: true,
    re: new RegExp(
      String.raw`\b${VERB}\s+workflows?\s+(?:${DET}\s+)?([A-Za-z0-9][^.!?;]*?)\s*$`,
      'i',
    ),
  },
  {
    tail: false,
    re: new RegExp(
      String.raw`\b${VERB}\s+(?:${DET}\s+)?(${NAME_A})\s+workflows?\b([^.!?;]*)`,
      'i',
    ),
  },
];

// Polite/request prefixes that may precede the verb in the same sentence.
// Anything else before the verb (a subject, "said to", "how do I", a
// negation, ...) means the sentence is not a direct request to Mark.
const PREFIX_TOKEN = String.raw`(?:don'?t\s+forget\s+to|do\s+me\s+a\s+favo(?:u)?r\s+and|i\s+(?:want|need)\s+to|i\s+(?:want|need)\s+you\s+to|i\s+(?:would\s+like|'d\s+like)\s+you\s+to|go\s+ahead\s+and|go\s+ahead|thank\s+you|thanks|can\s+you(?:\s+please)?|could\s+you(?:\s+please)?|would\s+you\s+mind(?:\s+please)?|would\s+you(?:\s+please)?|will\s+you|let'?s|let\s+me|please|kindly|just|now|so|and|then|hello|hey\s+mark|hi\s+mark|hey|hi|mark|okay|ok)`;
const PREFIX_RE = new RegExp(String.raw`^(?:${PREFIX_TOKEN}(?:[\s,]+|$)){0,4}$`, 'i');
const POLITE_QUESTION_RE = /^\s*(?:please[\s,]*)?(?:can|could|would|will)\s+you\b/i;
const QUESTION_WORD_RE = /^\s*(?:what|when|where|which|who|whom|why|how)\b/i;

const HOW_TO_RE = /\bhow\s+(?:do|does|did|can|could|would|should|to|am\s+i|is\s+it\s+possible\s+to)\b/i;
const WAY_TO_RE =
  /\b(?:is\s+there\s+(?:a|any)\s+way|a\s+way|any\s+way)\s+to\s+(?:take|list|show|read|control|open|see|describe|check|use|run|execute|do|start)\b/i;
const NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|not|no\s+need\s+to|stop|avoid|refrain\s+from|without)\b/i;
const REPORTED_SPEECH_PREFIX_RE =
  /\b(?:said|says|say|told|asked|wrote|writes|stated|states|claimed|claims|according\s+to)\b/i;
const HYPOTHETICAL_PREFIX_RE = /\b(?:if|imagine|pretend|suppose|hypothetic\w*)\b/i;
const EXPLAIN_PREFIX_RE =
  /\b(?:explain|describe|define|summariz(?:e|ing)|summaris(?:e|ing)|tell\s+me\s+about|what\s+is|what'?s)\b/i;

const NAME_EXACT_STOP = new Set([
  'this', 'that', 'it', 'them', 'one', 'workflow', 'workflows', 'please', 'now',
  'just', 'thing', 'things', 'the', 'a', 'an', 'my',
]);
const NAME_FIRST_STOP = new Set([
  'for', 'with', 'to', 'on', 'at', 'using', 'use', 'used', 'please', 'now',
  'just', 'this', 'that', 'it', 'them', 'the', 'a', 'an', 'my', 'your', 'his',
  'her', 'their', 'our', 'me', 'you', 'one', 'not', 'never', 'no', 'run',
  'running', 'execute', 'executing', 'do', 'doing', 'start', 'starting',
  "don't", 'dont',
]);
const NAME_FORBIDDEN_ANYWHERE = new Set(['not', 'never', "don't", 'dont']);
// Words that end a tail-form name ("run workflow <name> for Acme") and start args.
const ARGS_DELIMITER = new Set(['for', 'with', 'to', 'using', 'on', 'at', 'about', 'please']);

function requestPositionValid(before: string): boolean {
  const prefix = before.trim().replace(/[\s,]+$/, '');
  if (!prefix) return true;
  return PREFIX_RE.test(prefix);
}

function hasClauseNegation(sentence: string, matchIndex: number): boolean {
  const before = sentence.slice(0, matchIndex);
  const clauseStart = Math.max(before.lastIndexOf(','), before.lastIndexOf(';')) + 1;
  // "Don't forget to run ..." is a request, not a negation of the task.
  const clause = before.slice(clauseStart).replace(/don'?t\s+forget\s+to/gi, '');
  const recentWords = clause.trim().split(/\s+/).filter(Boolean).slice(-8).join(' ');
  return NEGATION_RE.test(recentWords);
}

function validateName(rawName: string): string | null {
  const name = rawName.replace(/\s+/g, ' ').trim().replace(/[,;:\s]+$/, '');
  if (!name) return null;
  const words = name.split(' ');
  if (words.length === 0 || words.length > 8) return null;
  if (!words.every((word) => /^[A-Za-z0-9][A-Za-z0-9'’\-&_]*$/.test(word))) return null;
  const lowerWords = words.map((word) => word.toLowerCase());
  if (NAME_EXACT_STOP.has(name.toLowerCase())) return null;
  if (NAME_FIRST_STOP.has(lowerWords[0])) return null;
  if (lowerWords.some((word) => NAME_FORBIDDEN_ANYWHERE.has(word))) return null;
  return name;
}

function splitWorkflowTail(tail: string): { name: string; args: string } | null {
  const text = tail.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  let name = text;
  let args = '';
  const words = [...text.matchAll(/\S+/g)];
  for (let i = 1; i < words.length; i++) {
    const word = words[i][0].replace(/[,;:]$/, '');
    // Only a lowercase delimiter starts args, so Title Case name words
    // ("Focus On Results") are not mistaken for trailing instructions.
    if (word === word.toLowerCase() && ARGS_DELIMITER.has(word)) {
      const at = words[i].index ?? 0;
      name = text.slice(0, at).trim();
      args = text.slice(at).trim();
      break;
    }
  }
  name = name.replace(/\s+workflows?$/i, '').trim();
  if (!name) return null;
  return { name, args };
}

function cleanArgs(rawArgs: string): string {
  const args = rawArgs
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[,;:\-–—\s]+/, '')
    .replace(/[,;.\s]+$/, '')
    .trim();
  return /^please$/i.test(args) ? '' : args;
}

function sentenceVetoed(sentence: string): boolean {
  if (HOW_TO_RE.test(sentence)) return true;
  if (WAY_TO_RE.test(sentence)) return true;
  return false;
}

function looksLikePastedLog(raw: string): boolean {
  if (raw.includes('```') || raw.includes('~~~')) return true;
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length >= 6) return true;
  const joined = lines.join('\n');
  const count = (re: RegExp) => (joined.match(re) ?? []).length;
  const timestamps = count(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/g);
  const logLevels = count(/\b(?:ERROR|WARN|WARNING|INFO|DEBUG|TRACE|FATAL)\b/g);
  const stackFrames = count(/^\s*at\s+[\w$.<>]+\s*\([^)]*:\d+:\d+\)/gm);
  if (stackFrames >= 2) return true;
  if (/traceback \(most recent call last\)/i.test(joined) && lines.length >= 2) return true;
  if (lines.length >= 3 && (timestamps >= 2 || logLevels >= 2 || (timestamps >= 1 && logLevels >= 1))) return true;
  return false;
}

/** Blank out quoted spans so triggers inside quotes never count as the user's own request. */
function stripQuotedSpans(input: string): string {
  let text = input.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  text = text.replace(/"[^"\n]*"/g, '""');
  text = text.replace(/`[^`\n]*`/g, '``');
  text = text.replace(/(^|[\s([{:—–-])'[^'\n]{2,}?'(?=[\s.,;:!?)\]}]|$)/g, "$1''");
  return text;
}

/**
 * True when text is a clear, direct request to execute a named learned
 * workflow. `query` is the workflow name as written (determiners such as
 * "the"/"my" stripped); `args` is any trailing instruction after the
 * workflow reference ("for Acme", "with client John", "to make a clip").
 * Unmatched results always carry empty query/args.
 */
export function matchWorkflowExecutionIntent(text: string): { matched: boolean; query: string; args: string } {
  const unmatched = { matched: false, query: '', args: '' };
  if (typeof text !== 'string') return unmatched;
  const raw = text.trim().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  if (!raw) return unmatched;
  // Slash commands (including literal /learn, which has its own path) are never implicit.
  if (raw.startsWith('/')) return unmatched;
  // A leading > is quoted text, not the user's request.
  if (raw.startsWith('>')) return unmatched;
  if (raw.length > 2000) return unmatched;
  if (looksLikePastedLog(raw)) return unmatched;

  const stripped = stripQuotedSpans(raw);
  if (stripped.replace(/["'`]/g, '').trim() === '') return unmatched;

  const chunks = stripped.match(/[^.!?;\n]+(?:[.!?;]+)?/g) ?? [];
  for (const chunk of chunks) {
    const sentenceWithTerminator = chunk.trim();
    if (!sentenceWithTerminator) continue;
    if (sentenceWithTerminator.startsWith('>')) continue;
    if (sentenceWithTerminator.startsWith('/')) continue;
    const isQuestion = sentenceWithTerminator.endsWith('?');
    const sentence = sentenceWithTerminator.replace(/[.!?;\s]+$/, '').trim();
    if (!sentence) continue;
    if (sentenceVetoed(sentence)) continue;
    if (QUESTION_WORD_RE.test(sentence)) continue;
    // A question counts only as a polite request ("Could you run ...?").
    if (isQuestion && !POLITE_QUESTION_RE.test(sentence)) continue;

    for (const pattern of PATTERNS) {
      const flags = pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`;
      for (const match of sentence.matchAll(new RegExp(pattern.re.source, flags))) {
        const index = match.index ?? 0;
        const before = sentence.slice(0, index);
        if (!requestPositionValid(before)) continue;
        // -ing verbs count only after "you" ("would you mind running ...?"),
        // never as a gerund statement subject ("Running ... takes an hour").
        const verbWord = (match[0].match(/^[A-Za-z]+/)?.[0] ?? '').toLowerCase();
        if (verbWord.endsWith('ing') && !/\b(?:you|mind)\b/i.test(before)) continue;
        if (hasClauseNegation(sentence, index)) continue;
        if (REPORTED_SPEECH_PREFIX_RE.test(before)) continue;
        if (HYPOTHETICAL_PREFIX_RE.test(before)) continue;
        if (EXPLAIN_PREFIX_RE.test(before)) continue;
        let rawName = '';
        let rawArgs = '';
        if (pattern.tail) {
          const split = splitWorkflowTail(match[1] ?? '');
          if (!split) continue;
          rawName = split.name;
          rawArgs = split.args;
        } else {
          rawName = match[1] ?? '';
          rawArgs = match[2] ?? '';
        }
        const query = validateName(rawName);
        if (!query) continue;
        return { matched: true, query, args: cleanArgs(rawArgs) };
      }
    }
  }
  return unmatched;
}