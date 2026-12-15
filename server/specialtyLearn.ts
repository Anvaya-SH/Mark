import type { HandoffAction, SpecialtyItem } from '../shared/types.ts';
import { scrubSensitiveText } from './dlp.ts';

/**
 * Slice E — Specialty auto-learn + Handoff² composite actions.
 *
 * Pure, deterministic helpers over plain HandoffAction batches. Nothing here
 * executes actions: central integration expands composites back to plain
 * actions before executeHandoffBatch, and persists drafts via saveSpecialty.
 *
 * Composite shape (local): shared/types.ts HandoffAction has NO composite
 * variant today, so compressed batches use
 *   CompressedAction = HandoffAction | { composite: { steps, signature } }
 * To adopt centrally, add to shared/types.ts either this exact wrapper as a
 * new union member, or the flatter equivalent on HandoffAction:
 *   type: 'composite' (new union member), steps?: HandoffAction[],
 *   signature?: string, label?: string
 * and map { composite: { steps, signature } } <-> { type: 'composite', steps, signature }.
 *
 * Safety: `fill_vault_secret` and `pause_for_approval` are boundaries. A
 * compressed subsequence never contains one and never spans one, so a
 * composite can never smuggle a secret fill or an approval checkpoint past
 * the executor's pre-flight gates. Compression is lossless: occurrences are
 * grouped by signature, but only concretely identical step sequences are
 * merged, so expandActions(compressActions(x)) deep-equals x even when two
 * signature-equal occurrences carry different fill values.
 */

/** A repeated run of plain actions collapsed into one composite token. */
export interface CompositeAction {
  composite: {
    steps: HandoffAction[];
    signature: string;
  };
}

export type CompressedAction = HandoffAction | CompositeAction;

export interface RepeatedPattern {
  signature: string;
  steps: HandoffAction[];
  count: number;
  firstIndex: number;
}

/** Ready to hand to saveSpecialty(): steps are JSON-serialized actions, as in handoff.ts capture. */
export interface SpecialtyDraft {
  name: string;
  description: string;
  steps: string[];
}

export type SpecialtyCaptureRejection =
  | 'run failed'
  | 'too few steps'
  | 'no name'
  | 'duplicate of existing'
  | 'no repeated pattern';

export interface ConsiderSpecialtyCaptureInput {
  actions: readonly HandoffAction[];
  ok: boolean;
  explicitName?: string;
  /** Alias for explicitName (audit-doc wording). */
  name?: string;
  goal?: string;
  description?: string;
  existingSpecialties?: readonly SpecialtyItem[];
}

export type ConsiderSpecialtyCaptureResult =
  | { draft: SpecialtyDraft }
  | { draft: null; reason: SpecialtyCaptureRejection };

function trimmed(value: string | undefined): string {
  return (value ?? '').trim();
}

/**
 * Stable per-action key: action type plus its locator fields only
 * (url for navigate, selector for fill/click/fill_vault_secret, key for
 * press, approvalKind for pause_for_approval). Deliberately excludes fill
 * `value`s and `secretId`s (user data / secret references, never pattern
 * identity), plus label/note/ms/deltaY.
 */
export function actionSignature(a: HandoffAction): string {
  switch (a.type) {
    case 'navigate':
      return `navigate:${trimmed(a.url)}`;
    case 'fill':
      return `fill:${trimmed(a.selector)}`;
    case 'fill_vault_secret':
      return `fill_vault_secret:${trimmed(a.selector)}`;
    case 'click':
      return `click:${trimmed(a.selector)}`;
    case 'press':
      return `press:${trimmed(a.key)}`;
    case 'pause_for_approval':
      return `pause_for_approval:${trimmed(a.approvalKind)}`;
    default:
      return a.type;
  }
}

export function isCompositeAction(a: CompressedAction): a is CompositeAction {
  return 'composite' in a;
}

function isBoundaryAction(a: HandoffAction): boolean {
  return a.type === 'fill_vault_secret' || a.type === 'pause_for_approval';
}

function cloneAction(a: HandoffAction): HandoffAction {
  return { ...a };
}

/**
 * Stable whole-batch key: JSON of the per-action signatures (unambiguous
 * even when a selector contains '>'). Composites contribute their stored
 * signature, so a compressed batch and its expansion signature alike.
 */
export function signatureOfBatch(actions: readonly CompressedAction[]): string {
  const tokens = actions.map((a) =>
    isCompositeAction(a) ? `composite(${a.composite.signature})` : actionSignature(a),
  );
  return JSON.stringify(tokens);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

interface PatternCandidate {
  length: number;
  starts: number[];
  steps: HandoffAction[];
  signature: string;
}

function isBetterPattern(candidate: PatternCandidate, best: PatternCandidate): boolean {
  if (candidate.length !== best.length) return candidate.length > best.length;
  if (candidate.starts.length !== best.starts.length) return candidate.starts.length > best.starts.length;
  const candidateFirst = candidate.starts[0] ?? 0;
  const bestFirst = best.starts[0] ?? 0;
  if (candidateFirst !== bestFirst) return candidateFirst < bestFirst;
  return candidate.signature < best.signature;
}

/**
 * Best repeated contiguous subsequence (length >= 2, >= 2 non-overlapping
 * occurrences), longest first, then most occurrences, then earliest.
 * Segments never include boundary actions, composite tokens, or blocked
 * positions. With `exact`, grouping also requires identical concrete steps
 * (the lossless compress rule); without it, grouping is signature-only
 * (the findRepeatedPatterns rule).
 */
function findBestPattern(
  work: readonly CompressedAction[],
  opts: { exact: boolean; blocked?: readonly boolean[] },
): PatternCandidate | null {
  const n = work.length;
  const maxLen = Math.floor(n / 2);
  if (maxLen < 2) return null;
  const blocked = opts.blocked ?? [];

  const plain: Array<HandoffAction | null> = work.map((a, i) => {
    if (isCompositeAction(a) || blocked[i] || isBoundaryAction(a)) return null;
    return a;
  });

  interface Group {
    length: number;
    firstSteps: HandoffAction[];
    starts: number[];
  }
  const groups = new Map<string, Group>();

  for (let start = 0; start < n; start += 1) {
    const first = plain[start];
    if (!first) continue;
    const sigs = [actionSignature(first)];
    const steps: HandoffAction[] = [first];
    for (let end = start + 1; end < n && end - start + 1 <= maxLen; end += 1) {
      const cur = plain[end];
      if (!cur) break;
      sigs.push(actionSignature(cur));
      steps.push(cur);
      const length = end - start + 1;
      if (length < 2) continue;
      const sigKey = JSON.stringify(sigs);
      const key = opts.exact ? `${sigKey}\u001f${stableStringify(steps)}` : sigKey;
      let group = groups.get(key);
      if (!group) {
        group = { length, firstSteps: steps.map(cloneAction), starts: [] };
        groups.set(key, group);
      }
      group.starts.push(start);
    }
  }

  let best: PatternCandidate | null = null;
  for (const group of groups.values()) {
    const starts: number[] = [];
    let cursor = -1;
    for (const s of group.starts) {
      if (s >= cursor) {
        starts.push(s);
        cursor = s + group.length;
      }
    }
    if (starts.length < 2) continue;
    const candidate: PatternCandidate = {
      length: group.length,
      starts,
      steps: group.firstSteps,
      signature: signatureOfBatch(group.firstSteps),
    };
    if (!best || isBetterPattern(candidate, best)) best = candidate;
  }
  return best;
}

/**
 * Collapse repeated contiguous subsequences into composites, greedy
 * longest-first and non-overlapping. Lossless and boundary-safe; see the
 * module header. Inputs are never mutated.
 */
export function compressActions(actions: readonly HandoffAction[]): CompressedAction[] {
  let work: CompressedAction[] = actions.map(cloneAction);
  for (let iter = 0; iter <= actions.length; iter += 1) {
    const best = findBestPattern(work, { exact: true });
    if (!best) break;
    const startSet = new Set(best.starts);
    const out: CompressedAction[] = [];
    for (let i = 0; i < work.length; ) {
      if (startSet.has(i)) {
        out.push({
          composite: {
            steps: best.steps.map(cloneAction),
            signature: best.signature,
          },
        });
        i += best.length;
      } else {
        out.push(work[i]);
        i += 1;
      }
    }
    work = out;
  }
  return work;
}

/** Inverse of compressActions: expand(compress(x)) deep-equals x. */
export function expandActions(actions: readonly CompressedAction[]): HandoffAction[] {
  const out: HandoffAction[] = [];
  for (const a of actions) {
    if (isCompositeAction(a)) {
      out.push(...a.composite.steps.map(cloneAction));
    } else {
      out.push(cloneAction(a));
    }
  }
  return out;
}

/**
 * Signature-level repeated patterns (fill values/secretIds ignored),
 * greedy longest-first with non-overlapping occurrence ranges. `steps` are
 * the concrete actions of the first occurrence.
 */
export function findRepeatedPatterns(actions: readonly HandoffAction[]): RepeatedPattern[] {
  const work: CompressedAction[] = actions.map(cloneAction);
  const occupied = work.map(() => false);
  const patterns: RepeatedPattern[] = [];
  for (let iter = 0; iter < work.length; iter += 1) {
    const best = findBestPattern(work, { exact: false, blocked: occupied });
    if (!best) break;
    patterns.push({
      signature: best.signature,
      steps: best.steps.map(cloneAction),
      count: best.starts.length,
      firstIndex: best.starts[0] ?? 0,
    });
    for (const s of best.starts) {
      for (let i = s; i < s + best.length; i += 1) occupied[i] = true;
    }
  }
  return patterns;
}

function specialtyStepToken(step: unknown): string {
  if (step !== null && typeof step === 'object' && 'type' in step) {
    const type = (step as { type: unknown }).type;
    if (typeof type === 'string') return actionSignature(step as HandoffAction);
  }
  const text = String(step ?? '').trim();
  if (text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && 'type' in parsed) {
        const type = (parsed as { type: unknown }).type;
        if (typeof type === 'string') return actionSignature(parsed as HandoffAction);
      }
    } catch {
      // Fall through: treat as a plain-text step.
    }
  }
  return `text:${text}`;
}

function specialtyTokens(specialty: SpecialtyItem): string[] {
  return Array.isArray(specialty.steps) ? specialty.steps.map(specialtyStepToken) : [];
}

function containsContiguous(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

// Stored drafts persist to the specialties table and replay verbatim, so
// token-shaped material in values/URLs/labels must never be written down
// (mirrors EXTRA_SCRUBS in server/learnRecorder.ts). secretId references
// are kept: they are vault pointers, not secret material, and replay
// needs them to detokenize at execution time.
const DRAFT_SCRUBS: Array<{ re: RegExp; tag: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._~+\/-]{8,}/gi, tag: '[REDACTED:AUTH]' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, tag: '[REDACTED:JWT]' },
  { re: /\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, tag: '[REDACTED:JWT]' },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/g, tag: '[REDACTED:API_KEY]' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, tag: '[REDACTED:AWS_KEY]' },
];

const DRAFT_URL_PARAM_RE = /(password|passwd|passcode|pin|secret|token|api[_-]?key|apikey|access[_-]?token|id[_-]?token|code|otp|auth|cvv|cvc|key|session|sig)/i;

function scrubDraftText(value: string): string {
  let out = scrubSensitiveText(value.slice(0, 2000));
  for (const { re, tag } of DRAFT_SCRUBS) out = out.replace(re, tag);
  return out;
}

function scrubDraftUrl(value: string): string {
  const cleaned = scrubDraftText(value);
  try {
    const url = new URL(cleaned);
    let changed = false;
    for (const key of [...url.searchParams.keys()]) {
      if (DRAFT_URL_PARAM_RE.test(key.slice(0, 200))) { url.searchParams.set(key, '[REDACTED]'); changed = true; }
    }
    if (url.password) { url.password = '[REDACTED]'; changed = true; }
    return changed ? url.toString().slice(0, 2000) : cleaned;
  } catch {
    return cleaned.replace(/([?&#](?:password|passwd|passcode|pin|secret|token|api[_-]?key|apikey|access[_-]?token|id[_-]?token|code|otp|auth|cvv|cvc|key|session|sig)=)[^&\s#]+/gi, '$1[REDACTED]');
  }
}

function scrubbedAction(a: HandoffAction): HandoffAction {
  const out: HandoffAction = { ...a };
  const record = out as unknown as Record<string, unknown>;
  for (const field of ['value', 'label', 'note', 'selector', 'key'] as const) {
    const v = record[field];
    if (typeof v === 'string') record[field] = scrubDraftText(v);
  }
  if (typeof out.url === 'string') out.url = scrubDraftUrl(out.url);
  return out;
}

/**
 * Pure auto-capture proposer; persistence stays with the caller
 * (saveSpecialty). Rules, in order:
 * 1. `ok` must be true, else 'run failed'.
 * 2. At least 3 actions, else 'too few steps'.
 * 3. Whole-batch signature equal to an existing specialty's ->
 *    'duplicate of existing'.
 * 4. Without an explicit name, the batch must show reuse: either its
 *    compressed form contains a composite (a repeated pattern inside the
 *    batch), or it has >= 5 steps and an existing specialty's signature
 *    (>= 2 tokens) occurs contiguously inside it. Otherwise
 *    'no repeated pattern'.
 * 5. Name source, in priority order: explicitName/name, goal, first
 *    action label. None -> 'no name' (never invent a name from nothing).
 */
export function considerSpecialtyCapture(
  input: ConsiderSpecialtyCaptureInput,
): ConsiderSpecialtyCaptureResult {
  const { actions, ok } = input;
  if (!ok) return { draft: null, reason: 'run failed' };
  if (actions.length < 3) return { draft: null, reason: 'too few steps' };

  const existing = input.existingSpecialties ?? [];
  const batchTokens = actions.map(actionSignature);
  const batchSignature = JSON.stringify(batchTokens);
  const existingTokens = existing.map(specialtyTokens);
  if (existingTokens.some((t) => t.length > 0 && JSON.stringify(t) === batchSignature)) {
    return { draft: null, reason: 'duplicate of existing' };
  }

  const explicitName = trimmed(input.explicitName || input.name) || undefined;
  if (!explicitName) {
    const hasPattern = compressActions(actions).some(isCompositeAction);
    const hasKnownSignature =
      actions.length >= 5 &&
      existingTokens.some((t) => t.length >= 2 && containsContiguous(batchTokens, t));
    if (!hasPattern && !hasKnownSignature) {
      return { draft: null, reason: 'no repeated pattern' };
    }
  }

  const goal = trimmed(input.goal) || undefined;
  const firstLabel = actions.map((a) => trimmed(a.label)).find((v) => v.length > 0);
  const name = explicitName ?? goal ?? firstLabel;
  if (!name) return { draft: null, reason: 'no name' };

  const description =
    trimmed(input.description) || goal || `Captured ${actions.length}-step Handoff² workflow`;
  return {
    draft: {
      name: scrubDraftText(name),
      description: scrubDraftText(description),
      steps: actions.map((a) => JSON.stringify(scrubbedAction(a))),
    },
  };
}