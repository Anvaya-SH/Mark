/**
 * Deterministic implicit Computer Use (CUA) intent detection.
 *
 * Returns true when the text is, on its face, a clear user request for Mark
 * to observe or operate the user's own desktop without an explicit /cua
 * prefix: list open windows, describe the screen, take a screenshot, read
 * on-screen text, open the managed editor and type into it, or an explicit
 * "control/use my computer to ..." task. Polite phrasing ("could you ...",
 * "please ...") counts the same as a bare imperative.
 *
 * This is intent detection only. It grants nothing: a true result must still
 * pass the existing admission gate (task mode, explicit Host Control, no
 * Emergency Stop) before anything reaches the desktop, exactly like a tasked
 * /cua message. Slash commands are never matched here — the literal /cua
 * path owns anything starting with "/".
 *
 * Conservative by design (false negatives fall back to /cua): negations,
 * how-to questions, quoted/reported/hypothetical speech, web/browser tasks,
 * coding/file tasks, and pasted logs or code are rejected.
 * No LLM classification, no I/O — pure string matching, safe to import from
 * both the browser bundle and the server.
 */

const SCREEN_NOUN = String.raw`(?:screen|desktop|display)`;
const SCREEN_ANCHOR = String.raw`(?:my|this|the)\s+(?:windows\s+|mac\s+|linux\s+)?${SCREEN_NOUN}`;
const COMPUTER_ANCHOR = String.raw`(?:my|this|the)\s+(?:computer|desktop|pc)`;
const WINDOW_NOUN = String.raw`(?:windows?|apps?|applications?|programs?)`;
// Imperative verbs in base and -ing form, so "would you mind taking a screenshot?" counts.
const TAKE_VERB = String.raw`(?:tak(?:e|ing)|grab(?:bing)?|captur(?:e|ing)|snap(?:ping)?|shoot(?:ing)?|get(?:ting)?|giv(?:e|ing)|send(?:ing)?|show(?:ing)?|mak(?:e|ing))`;
const LIST_VERB = String.raw`(?:list(?:ing)?|show(?:ing)?|display(?:ing)?|name|tell\s+me|get(?:ting)?)`;

interface CuaPattern {
  /** 1 = explicit computer control, 2 = observe screen/windows, 3 = editor/app action. */
  tier: 1 | 2 | 3;
  re: RegExp;
  validate?: (match: RegExpMatchArray, sentence: string) => boolean;
}

function controlTailValid(match: RegExpMatchArray): boolean {
  const tail = (match[1] ?? '').trim();
  if (!tail) return false;
  // A negated sub-task ("control my computer and don't take a screenshot") is not a clear task.
  if (/\b(?:don'?t|do\s+not|never)\b/i.test(tail)) return false;
  const stop = new Set(['please', 'thanks', 'thank', 'you', 'now', 'just']);
  const meaningful = tail
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0 && !stop.has(word));
  return meaningful.length >= 1;
}

const OPEN_APP_EXCLUDED = new Set([
  'browser', 'chrome', 'chromium', 'firefox', 'zen', 'edge', 'safari', 'opera',
  'file', 'files', 'folder', 'folders', 'document', 'documents', 'doc', 'docs',
  'terminal', 'console', 'shell', 'settings', 'link', 'url', 'website', 'webpage',
  'page', 'image', 'images', 'photo', 'photos', 'picture', 'pictures', 'video',
  'videos', 'email', 'inbox', 'src', 'repo', 'repository', 'code', 'editor',
]);

function openAppValid(match: RegExpMatchArray): boolean {
  const slot = (match[1] ?? '').trim().toLowerCase();
  if (!slot) return false;
  const words = slot.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  return words.every((word) => !OPEN_APP_EXCLUDED.has(word));
}

function screenshotFragmentValid(match: RegExpMatchArray, sentence: string): boolean {
  const index = match.index ?? 0;
  const before = sentence.slice(0, index);
  const clause = before.slice(Math.max(before.lastIndexOf(','), before.lastIndexOf(';')) + 1);
  if (/\b(?:please|can\s+you|could\s+you|would\s+you|give\s+me|show\s+me|send\s+me|just|need|want)\b/i.test(clause)) {
    return true;
  }
  // Bare fragment request: "A screenshot of my desktop, please."
  const prefix = clause.trim().toLowerCase();
  return (prefix === '' || prefix === 'a' || prefix === 'an' || prefix === 'the') && /\bplease\b/i.test(sentence);
}

function listWithAnchorValid(sentence: string): boolean {
  return /\b(?:on\s+(?:my|this)\s+(?:computer|desktop|screen|pc)|currently|right\s+now)\b|\bmy\s+(?:open\s+)?(?:windows?|apps?|applications?|programs?)\b|\b(?:windows?|apps?|applications?|programs?)\s+that\s+are\s+(?:open|running)\b/i.test(
    sentence,
  );
}

const PATTERNS: CuaPattern[] = [
  // --- Tier 1: explicit computer-control phrasing with a following task ---
  {
    tier: 1,
    re: new RegExp(
      String.raw`\b(?:control|operate|drive|use|using|take\s+over|take\s+control\s+of)\s+${COMPUTER_ANCHOR}\b(?:\s*(?:and|to|,|then|:))\s*([a-z0-9][^.!?;]*)`,
      'i',
    ),
    validate: controlTailValid,
  },
  {
    tier: 1,
    re: /\b(?:move|slide|control|use)\s+(?:my|the)\s+(?:mouse|cursor)\b/i,
  },

  // --- Tier 2: observe the screen / windows ---
  {
    tier: 2,
    re: new RegExp(String.raw`\b${TAKE_VERB}\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?(?:screen\s?-?\s?shot|screen\s+capture)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b${TAKE_VERB}\s+(?:me\s+)?(?:a\s+(?:look\s+at|picture\s+of)\s+)?${SCREEN_ANCHOR}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\b(?:take\s+a\s+look\s+at|look\s+at|see|seeing|view|check\s+out)\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b(?:screen\s?-?\s?shot|screen\s+capture)\s+of\s+${SCREEN_ANCHOR}\b`,
      'i',
    ),
    validate: screenshotFragmentValid,
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat(?:'s|s|\s+is(?:\s+currently)?)?\s+(?:on|showing\s+on|visible\s+on|displayed\s+on)\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat(?:'s|\s+is)\s+${SCREEN_ANCHOR}\s+(?:showing|saying|displaying|doing)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat\s+does\s+${SCREEN_ANCHOR}\s+say\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat(?:'s|\s+is)\s+(?:happening|going\s+on)\s+on\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bhow\s+does\s+${SCREEN_ANCHOR}\s+look\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b(?:show|showing|tell|telling|describe|describing|read|reading|see|seeing|check|checking)\s+(?:me\s+)?[^.!?;]{0,45}?\bon\s+${SCREEN_ANCHOR}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\b(?:show|showing|display|displaying|describe|describing)\s+(?:me\s+)?${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b(?:read|reading)\s+(?:me\s+)?(?:the\s+)?(?:text|words|wording|content)\b[^.!?;]{0,35}?\bon\s+${SCREEN_ANCHOR}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\b(?:ocr|transcribe|extract\s+(?:the\s+)?text)\b[^.!?;]{0,45}?\b(?:screen|desktop|display)\b`, 'i'),
  },
  // Window / app / workspace listing and active-window queries.
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat\s+${WINDOW_NOUN}\s+(?:are\s+)?(?:open|running)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\bwhich\s+${WINDOW_NOUN}\s+(?:is|are)\b[^.!?;]{0,45}?\b(?:open|running|active|focused|in\s+front|foreground|current)\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhich\s+${WINDOW_NOUN}\b[^.!?;]{0,35}?\b(?:open|running)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\bhow\s+many\s+(?:open\s+|running\s+)?${WINDOW_NOUN}\b[^.!?;]{0,35}?\b(?:open|running)\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\bwhat\s+(?:app|apps|window|windows|application|program)\s+(?:is\s+)?(?:currently\s+)?(?:open|active|focused|in\s+front|frontmost)\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat\s+is\s+the\s+(?:active|current|focused|foreground|frontmost)\s+(?:window|app|application|program)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat(?:'s|\s+is)\s+(?:currently\s+)?open\s+on\s+${COMPUTER_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat\s+(?:am\s+i|do\s+i\s+have)\b[^.!?;]{0,35}?\b(?:open|using|looking\s+at)\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\bwhat\s+${WINDOW_NOUN}\s+(?:do\s+)?i\s+have\s+(?:open|running)\b`, 'i'),
  },
  {
    tier: 2,
    // Imperative screenshot used as a verb, as in: screenshot my desktop
    re: new RegExp(String.raw`\bscreenshot\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b${LIST_VERB}\s+(?:me\s+)?(?:all\s+(?:of\s+)?(?:the\s+)?|the\s+|my\s+)?(?:open\s+|running\s+|currently\s+open\s+)?${WINDOW_NOUN}\s+(?:are\s+)?(?:open|running)\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b${LIST_VERB}\s+(?:me\s+)?(?:all\s+(?:of\s+)?(?:the\s+)?|the\s+)?(?:my\s+)?(?:open|running|active)\s+${WINDOW_NOUN}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b(?:list(?:ing)?|show(?:ing)?|display(?:ing)?|tell\s+me)\s+(?:me\s+)?(?:my|the|all\s+my)\s+${WINDOW_NOUN}\s+on\s+${COMPUTER_ANCHOR}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    re: new RegExp(String.raw`\b(?:list|show|display)\s+(?:me\s+)?(?:my\s+|the\s+)?workspaces?\b`, 'i'),
  },
  {
    tier: 2,
    re: new RegExp(
      String.raw`\b(?:give|giving|show|showing|get|getting|send|send\s+me|make|making)\s+(?:me\s+)?a\s+list\s+of\s+(?:my\s+|the\s+)?(?:open\s+|running\s+)?${WINDOW_NOUN}\b`,
      'i',
    ),
  },
  {
    tier: 2,
    // Verb + window noun + open/running, but only with a desktop anchor in the
    // sentence, so "list the windows open in the house" does not qualify.
    re: new RegExp(
      String.raw`\b(?:list|show|display|tell\s+me)\b[^.!?;]{0,55}?\b${WINDOW_NOUN}\b[^.!?;]{0,35}?\b(?:open|running)\b`,
      'i',
    ),
    validate: (_match, sentence) => listWithAnchorValid(sentence),
  },

  // --- Tier 3: open the managed editor / an app, or type into the editor ---
  {
    tier: 3,
    re: /\b(?:open|launch|start|bring\s+up|fire\s+up)\s+(?:a\s+|an\s+|the\s+|my\s+)?(?:text\s+)?(?:editor|notepad|note\s*pad|textedit|gedit|mousepad|leafpad)\b/i,
  },
  {
    tier: 3,
    re: /\b(?:type|typing|write|writing|enter|put|add|paste)\b[^.!?;]{0,70}?\b(?:into|in|on)\s+(?:a\s+|an\s+|the\s+|my\s+)?(?:text\s+)?(?:editor|notepad|note\s*pad|textedit)\b/i,
  },
  {
    tier: 3,
    re: new RegExp(
      String.raw`\b(?:open|launch|start)\s+(?:the\s+|a\s+|an\s+|my\s+)?([a-z][a-z0-9]*(?:\s+[a-z][a-z0-9]*){0,4}?)\s+on\s+(?:my|this)\s+(?:computer|desktop|pc)\b`,
      'i',
    ),
    validate: openAppValid,
  },
  {
    tier: 3,
    re: new RegExp(String.raw`\bclick(?:ing)?\b[^.!?;]{0,50}?\bon\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
  {
    tier: 3,
    re: new RegExp(String.raw`\bscrol(?:l|ling)\b[^.!?;]{0,40}?\bon\s+${SCREEN_ANCHOR}\b`, 'i'),
  },
];

// Sentence-level vetoes: a sentence matching any of these is never a desktop task.
const HOW_TO_RE = /\bhow\s+(?:do|does|did|can|could|would|should|to|am\s+i|is\s+it\s+possible\s+to)\b/i;
const WAY_TO_RE =
  /\b(?:is\s+there\s+(?:a|any)\s+way|a\s+way|any\s+way)\s+to\s+(?:take|grab|capture|list|show|read|control|open|see|describe|check|use)\b/i;
const HYPOTHETICAL_RE =
  /\b(?:what\s+if|if\s+i\s+(?:asked|told|say|said|wanted)|pretend|imagine|hypothetic\w*|role\s*-?\s*play)\b/i;
const REPORTED_RE =
  /\b(?:he|she|they)\s+(?:said|told|asked|says|asks)\b|\b(?:my\s+(?:friend|brother|sister|mom|dad|mother|father|partner|colleague|coworker|co-worker|boss|teacher)|the\s+(?:user|assistant|agent|system))\s+(?:said|told|asked|says|asks|wrote)\b|\bsomeone\s+(?:said|told|asked)\b/i;
const THIRD_PARTY_RE =
  /\b(?:tell|ask|remind|notify|message|email|text)\s+(?:him|her|them|my\s+(?:friend|brother|sister|mom|dad|partner|colleague|boss))\s+to\b/i;
const THIRD_PARTY_NAME_RE =
  /\b(?:tell|Tell|ask|Ask|remind|Remind|notify|Notify|message|Message|email|Email|text|Text)\s+[A-Z][a-z]+\s+to\b/;
const META_OBJECT_RE =
  /\b(?:write|draft|compose|create|generate|come\s+up\s+with|think\s+of)\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?(?:prompt|sentence|message|essay|poem|story|script|code|function|program|instructions?|example|speech|letter|email|post|tweet|paragraph)\b/i;
const BROWSER_TASK_RE =
  /https?:\/\/|\b[a-z0-9][a-z0-9-]*\.(?:com|org|net|io|dev|co|ai|gg)\b|\b(?:search\s+(?:the\s+)?web|browse\s+to|visit\s+(?:the\s+)?(?:website|site|page)|go\s+to\s+(?:the\s+)?(?:website|site|page|url)|open\b[^.!?;]{0,40}?\s+in\s+(?:my\s+|the\s+|a\s+)?browser)\b/i;
const BROWSER_ENGINE_TASK_RE =
  /\b(?:open|launch|navigate|visit|go\s+to|sign\s+in|log\s+in)\b[^.!?;]{0,60}?\b(?:in|on)\s+(?:my\s+|the\s+|a\s+)?(?:zen|chrome|chromium|firefox|edge|safari|opera|browser)\b/i;

/**
 * True when text is clearly a web/browser-surface task (a URL/domain, a web
 * search, or opening/signing in on a site in a named browser such as Zen).
 * Such tasks belong to the browser tools, not the scoped desktop route —
 * whose managed-editor safety boundary cannot click through a browser UI.
 * The editor/screenshot-of-my-desktop exceptions mirror the implicit
 * classifier's sentence veto, so a desktop task that merely mentions a URL
 * or a browser tab stays on the desktop surface.
 */
export function isBrowserTaskRequest(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const raw = text.trim();
  if (!raw || raw.length > 2000) return false;
  if (/\b(?:editor|notepad)\b|\bscreenshot\s+of\s+my\b/i.test(raw)) return false;
  return BROWSER_TASK_RE.test(raw) || BROWSER_ENGINE_TASK_RE.test(raw);
}
const BROWSER_OBJECT_RE =
  /\b(?:web\s?page|website|web\s?site|browser|tab|chrome|chromium|firefox|zen|edge|safari|opera|url|hyperlink)\b|https?:\/\/|\b[a-z0-9][a-z0-9-]*\.(?:com|org|net|io|dev|co|ai)\b/i;
const CODING_ABOUT_RE =
  /\b(?:write|create|build|code|program)\b[^.!?;]{0,60}?\b(?:script|program|function|code|app|application|tool|bot|tutorial|guide)\b/i;
const FILE_CODE_RE =
  /\b\w+\.(?:tsx?|jsx?|py|json|md|txt|html?|css|sh|rs|go|java|cpp|cc|c|ya?ml|toml|sql)\b|(?:^|\s)(?:~\/|\.\.\/|\.\/|\/)[\w./-]+|\b(?:src|server|backend|frontend|repo|repository|github|gitlab|pull\s+request|npm\s+(?:run|install|test))\b|\b(?:fix|debug|refactor)\b[^.!?;]{0,30}?\b(?:code|bug|error|function|file)\b/i;
const WINDOWS_PRODUCT_RE = /\bwindows\s+(?:terminal|11|10|update|settings|explorer)\b|\bmicrosoft\s+windows\b/i;
const NEGATION_RE =
  /\b(?:don'?t|do\s+not|never|not|no\s+need\s+to|stop|avoid|refrain\s+from|without)\b/i;
// Qualifiers that re-target a screen/window phrase away from this desktop:
// a browser surface, a film/TV screen, or physical windows in a place.
const BROWSER_CONTEXT_RE =
  /\bin\s+(?:the\s+|my\s+|a\s+)?(?:chrome|chromium|firefox|zen|edge|safari|opera|browser(?:\s+(?:tab|preview|window|page))?)\b/i;
const MEDIA_CONTEXT_RE = /\b(?:in|on)\s+(?:that|the|this|a|an)\s+(?:film|movie|show|series|play|cinema)\b/i;
const PHYSICAL_PLACE_RE =
  /\b(?:in|inside)\s+(?:my|our|the|this|a|an)\s+(?:house|home|living\s+room|bedroom|kitchen|bathroom|apartment|flat|condo|room|building|garage|basement|office)\b|\b(?:upstairs|downstairs)\b/i;
const REPORTED_SPEECH_PREFIX_RE =
  /\b(?:said|says|say|told|wrote|writes|stated|states|claimed|claims|according\s+to)\b/i;

function sentenceVetoed(sentence: string): boolean {
  if (HOW_TO_RE.test(sentence)) return true;
  if (WAY_TO_RE.test(sentence)) return true;
  if (HYPOTHETICAL_RE.test(sentence)) return true;
  if (REPORTED_RE.test(sentence)) return true;
  if (THIRD_PARTY_RE.test(sentence) || THIRD_PARTY_NAME_RE.test(sentence)) return true;
  if (META_OBJECT_RE.test(sentence)) return true;
  // A clear web/browser task stays on the browser surface, even when phrased
  // as "use my computer to ...", unless the same sentence is about the editor
  // or a screenshot of the user's own desktop. Merely mentioning "my screen"
  // inside a web task ("search the web and check my screen for a flight")
  // does not make it a desktop task.
  if (
    BROWSER_TASK_RE.test(sentence) &&
    !/\b(?:editor|notepad)\b|\bscreenshot\s+of\s+my\b/i.test(sentence)
  ) {
    return true;
  }
  return false;
}

function hasClauseNegation(sentence: string, matchIndex: number): boolean {
  const before = sentence.slice(0, matchIndex);
  const clauseStart = Math.max(before.lastIndexOf(','), before.lastIndexOf(';')) + 1;
  // "Don't forget to take a screenshot" is a request, not a negation of the task.
  const clause = before.slice(clauseStart).replace(/don'?t\s+forget\s+to/gi, '');
  const recentWords = clause.trim().split(/\s+/).filter(Boolean).slice(-8).join(' ');
  return NEGATION_RE.test(recentWords);
}

function hasReportedSpeechPrefix(sentence: string, matchIndex: number): boolean {
  // "Anna said to ...", "the tutorial says ...", "my notes say: ..." report
  // someone else's words; only a trigger in the user's own voice counts.
  return REPORTED_SPEECH_PREFIX_RE.test(sentence.slice(0, matchIndex));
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
 * True when text is a clear natural-language request to observe or operate
 * the user's own desktop (the situations a tasked /cua message handles),
 * without this function granting any permission or changing any state.
 */
export function isImplicitCuaRequest(text: unknown): boolean {
  if (typeof text !== 'string') return false;
  const raw = text.trim().replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  if (!raw) return false;
  // Slash commands (including literal /cua, which has its own gated path) are never implicit.
  if (raw.startsWith('/')) return false;
  // A leading > is quoted text, not the user's request.
  if (raw.startsWith('>')) return false;
  if (raw.length > 2000) return false;
  if (looksLikePastedLog(raw)) return false;

  const stripped = stripQuotedSpans(raw);
  if (stripped.replace(/["'`]/g, '').trim() === '') return false;

  // Sentence gaps only where punctuation is followed by whitespace, so domains
  // ("example.com") and filenames do not split a sentence in two.
  const sentences = stripped
    .split(/[.!?;]+\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    // A line starting with > is quoted material, not the user's own request.
    if (sentence.startsWith('>')) continue;
    if (sentenceVetoed(sentence)) continue;
    const codingAbout = CODING_ABOUT_RE.test(sentence);
    const fileCode = FILE_CODE_RE.test(sentence);
    for (const pattern of PATTERNS) {
      const flags = pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`;
      for (const match of sentence.matchAll(new RegExp(pattern.re.source, flags))) {
        const index = match.index ?? 0;
        if (pattern.validate && !pattern.validate(match, sentence)) continue;
        if (hasClauseNegation(sentence, index)) continue;
        if (hasReportedSpeechPrefix(sentence, index)) continue;
        // A browser/media qualifier targets another surface; a physical-place
        // qualifier targets real-world windows, not desktop windows.
        if (pattern.tier !== 1 && BROWSER_CONTEXT_RE.test(sentence)) continue;
        if (pattern.tier === 2 && MEDIA_CONTEXT_RE.test(sentence)) continue;
        if (/window/i.test(match[0]) && PHYSICAL_PLACE_RE.test(sentence)) continue;
        // Tier 2/3 (not explicit control) never wins for coding-about or file/code requests.
        if (pattern.tier !== 1 && codingAbout) continue;
        if (pattern.tier === 3 && fileCode) continue;
        // "Windows Terminal" / "Microsoft Windows" are products, not open windows.
        if (/window/i.test(match[0]) && WINDOWS_PRODUCT_RE.test(sentence)) continue;
        // Screenshots/reads of a webpage, tab or site belong to the browser surface.
        if (pattern.tier !== 1) {
          const objectWindow = sentence.slice(index, index + match[0].length + 48);
          const hasScreenAnchor = /(?:my|this|the)\s+(?:windows\s+|mac\s+|linux\s+)?(?:screen|desktop|display)\b/i.test(objectWindow);
          if (!hasScreenAnchor && BROWSER_OBJECT_RE.test(objectWindow)) continue;
        }
        return true;
      }
    }
  }
  return false;
}