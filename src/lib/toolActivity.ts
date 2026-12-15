/** Tool-call IDs are for correlation, not user-facing labels. */
const CALL_ID = /^call_[\w-]+$/i;
// Provider correlation IDs (Anthropic toolu_…, OpenAI fc_…, function_call_…).
// The trailing digit requirement keeps real tool names such as "run_command" out.
const OPAQUE_ID = /^(?:toolu|fc|tool_call|function_call)[_-][\w-]*\d[\w-]*$/i;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_ID = /^[0-9a-f]{20,}$/i;
// Labels that only restate workflow state (or nothing at all). The status dot
// already carries running/done/error, so showing e.g. "running" as the label
// of a finished step would be a fake running state; fall through instead.
const PLACEHOLDER_LABELS = new Set([
  'running', 'pending', 'queued', 'in progress', 'working',
  'done', 'complete', 'completed', 'error', 'failed', 'failure',
  'success', 'succeeded', 'ok', 'unknown', 'null', 'undefined', 'none',
  'n/a', 'na', 'tool', 'action', 'tool action', 'terminal', 'call',
]);
// A leading status word the dot already conveys ("Running web_search",
// "Error: timeout"). Terminal-state words require a separator so plain
// phrases such as "Error handling guide" are left intact.
const LEADING_STATUS = /^(?:in progress|running|pending|queued|working)(?:[:\-\u2014\u2013\u00b7|]\s*|\s+)|(?:done|completed|complete|error|failed|failure|success)[:\-\u2014\u2013\u00b7|]\s+/i;

function hasLetterOrDigit(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

function cleanCandidate(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  let text = value.replace(/\s+/g, ' ').trim();
  if (!text || !hasLetterOrDigit(text)) return undefined;
  if (CALL_ID.test(text) || OPAQUE_ID.test(text) || UUID_ID.test(text) || LONG_HEX_ID.test(text)) return undefined;
  for (let i = 0; i < 3; i += 1) {
    const stripped = text.replace(LEADING_STATUS, '').trim();
    if (stripped === text) break;
    text = stripped;
  }
  if (!text || !hasLetterOrDigit(text)) return undefined;
  if (PLACEHOLDER_LABELS.has(text.toLowerCase())) return undefined;
  return text;
}

export function readableToolLabel(...candidates: Array<string | null | undefined>): string {
  for (const candidate of candidates) {
    const text = cleanCandidate(candidate);
    if (text) return text;
  }
  return 'Tool action';
}

export function readableStepLabel(label: string | null | undefined, tool: string | null | undefined): string {
  // Bare generic tool names ('terminal', 'call') and correlation IDs are
  // filtered by readableToolLabel, leaving the neutral fallback.
  return readableToolLabel(label, tool);
}
