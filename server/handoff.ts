import type {
  ApprovalRequestItem,
  HandoffAction,
  HandoffBatchRequest,
  HandoffBatchResult,
  HandoffBatchStepResult,
  ParallelHandoffRequest,
  ParallelHandoffResult,
  SpecialtyItem,
} from '../shared/types.ts';
import {
  isComputerUseAborted,
  loadPlaywright,
} from './computerUse.ts';
import { inspectBrowserChallenge } from './browserChallenge.ts';
import {
  getApprovalRequest,
  getPreferences,
  getSpecialty,
  listApprovalRequests,
  listSpecialties,
  logComputerUseAction,
  recordHandoffRun,
  saveSpecialty,
} from './db.ts';
import { considerSpecialtyCapture, expandActions } from './specialtyLearn.ts';
import { MICROVM_CDP_PORT } from './microvm.ts';
import { sseBroker } from './sse.ts';
import { detokenizeVaultSecretForHandoff, requestApprovalGate } from './vault.ts';
import { extractDomainHost } from './vaultCrypto.ts';

const DEFAULT_CDP_URL = 'http://127.0.0.1:9222';
const MAX_PARALLEL_HANDOFFS = 6;

function normalizeCdpUrl(raw?: string | null): string {
  const trimmed = (raw || DEFAULT_CDP_URL).trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

function detectPaymentOrSensitiveGate(action: HandoffAction, pageText: string): string | null {
  const targetHint = `${action.label || ''} ${action.selector || ''}`.toLowerCase();
  const body = pageText.toLowerCase();

  if (
    action.type === 'click' &&
    /\b(place order|complete purchase|pay now|confirm payment|submit payment)\b/.test(
      `${targetHint} ${body.slice(0, 1200)}`
    )
  ) {
    return 'Payment confirmation detected — requires explicit user approval before submitting.';
  }

  return null;
}

const HANDOFF_ACTION_TYPES = new Set([
  'navigate', 'fill', 'fill_vault_secret', 'click', 'press',
  'scroll', 'wait', 'extract', 'screenshot', 'pause_for_approval',
]);

function asTypedAction(value: unknown): HandoffAction | undefined {
  if (!value || typeof value !== 'object' || !('type' in value)) return undefined;
  const type = (value as { type: unknown }).type;
  if (typeof type !== 'string' || !HANDOFF_ACTION_TYPES.has(type)) {
    throw new Error(`unsupported specialty step type "${String(type)}"`);
  }
  return value as HandoffAction;
}

/**
 * Parse either a structured HandoffAction object or a string Specialty step
 * into a typed action. Unrecognized steps THROW instead of silently becoming
 * an extract: a batch that reports ok:true without ever performing the
 * intended click/fill is worse than a batch that fails loudly.
 */
export function parseSpecialtyStep(raw: unknown): HandoffAction {
  const typed = asTypedAction(raw);
  if (typed) return typed;
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('specialty step is empty');
  if (text.startsWith('{')) {
    try {
      const parsedTyped = asTypedAction(JSON.parse(text));
      if (parsedTyped) return parsedTyped;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('unsupported specialty step type')) throw err;
      // Not JSON after all — fall through to the natural-language parser.
    }
  }
  const urlMatch = text.match(/https?:\/\/[^\s]+/i);
  if (urlMatch && (/\b(go|open|visit|navigate)\b/i.test(text) || text === urlMatch[0])) {
    return { type: 'navigate', url: urlMatch[0], label: text };
  }
  if (/^wait\b/i.test(text)) {
    const unitMatch = text.match(/(\d+(?:\.\d+)?)\s*(ms|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes)\b/i);
    const bareMatch = text.match(/(\d+)\s*$/);
    let ms = 400;
    if (unitMatch) {
      const amount = Number(unitMatch[1]);
      const unit = unitMatch[2].toLowerCase();
      const factor = unit === 'ms' || unit.startsWith('millisecond')
        ? 1
        : unit === 'm' || unit.startsWith('min')
          ? 60_000
          : 1000;
      ms = Math.round(amount * factor);
    } else if (bareMatch) {
      ms = Number(bareMatch[1]);
    }
    return { type: 'wait', ms, label: text };
  }
  if (/^screenshot\b/i.test(text)) {
    return { type: 'screenshot', label: text };
  }
  if (/^extract\b/i.test(text)) {
    return { type: 'extract', label: text };
  }
  if (/^press\s+/i.test(text)) {
    return { type: 'press', key: text.replace(/^press\s+/i, '').trim() || 'Enter', label: text };
  }
  if (/^scroll\b/i.test(text)) {
    const up = /\bup\b/i.test(text);
    const amountMatch = text.match(/(\d+(?:\.\d+)?)\s*(px)?\b/i);
    const amount = amountMatch ? Number(amountMatch[1]) : 450;
    return { type: 'scroll', deltaY: up ? -amount : amount, label: text };
  }
  const clickMatch = text.match(/^click\s+(\S+)\s*$/i);
  if (clickMatch && (/^[#.\[]/.test(clickMatch[1]) || /^[a-zA-Z][\w-]*[#.]/.test(clickMatch[1]) || clickMatch[1].includes('='))) {
    return { type: 'click', selector: clickMatch[1], label: text };
  }
  throw new Error(`unrecognized specialty step "${text.slice(0, 80)}" — use a structured action step`);
}

async function readPageSnapshot(page: any): Promise<{ title: string; url: string; text: string; html: string }> {
  return page
    .evaluate(() => ({
      title: document.title || '',
      url: window.location.href || '',
      text: (document.body?.innerText || '').slice(0, 3000),
      html: (document.body?.innerHTML || '').slice(0, 2500),
    }))
    .catch(() => ({
      title: '',
      url: typeof page?.url === 'function' ? page.url() : '',
      text: '',
      html: '',
    }));
}

type ApprovalGateParams = {
  kind: ApprovalRequestItem['kind'];
  title: string;
  description: string;
  domain?: string;
};

/**
 * Reuse an identical still-pending gate instead of minting a duplicate on
 * every retry: a retried batch without approvalId previously piled up a new
 * pending approval per attempt, burying the one the user was asked about.
 */
function requestApprovalOnce(params: ApprovalGateParams): ApprovalRequestItem {
  const domain = params.domain || undefined;
  const existing = listApprovalRequests('pending').find((a) =>
    a.kind === params.kind &&
    a.title === params.title &&
    (a.domain || undefined) === domain &&
    (!a.expiresAt || a.expiresAt > Date.now()),
  );
  return existing ?? requestApprovalGate(params);
}

/** Pre-flight approval & Vault safety check before touching the browser or VM. */
function runPreFlightSafetyCheck(
  actions: HandoffAction[],
  req: HandoffBatchRequest
): { approval?: ApprovalRequestItem; reason?: string } {
  let inferredUrl: string | undefined;
  for (const act of actions) {
    if (act.type === 'navigate' && act.url) {
      inferredUrl = act.url;
    }
    if (act.type === 'pause_for_approval') {
      if (req.approvalId) {
        const existing = getApprovalRequest(req.approvalId);
        if (existing?.status === 'approved') continue;
      }
      const approval = requestApprovalOnce({
        kind: act.approvalKind || 'security_key',
        title: act.label || 'Approve sensitive Handoff² checkpoint',
        description: act.note || req.goal || 'Explicit human confirmation requested before continuing batch.',
        domain: extractDomainHost(inferredUrl) || undefined,
      });
      return {
        approval,
        reason: `Paused cleanly at checkpoint (${approval.kind}: ${approval.id}). Approve to resume.`,
      };
    }
    if (act.type === 'fill_vault_secret') {
      if (!act.secretId) {
        return { reason: 'secretId is required for fill_vault_secret' };
      }
      const detok = detokenizeVaultSecretForHandoff({
        secretId: act.secretId,
        targetUrl: act.url || inferredUrl,
        approvalId: req.approvalId,
      });
      if (!detok.ok) {
        return {
          approval: detok.approval,
          reason: detok.error,
        };
      }
    }
  }
  return {};
}

/**
 * Mark Handoff² Batch Executor:
 * Executes sequential UI/browser actions inside one CDP connection (`batchesSaved`
 * reduction over per-step turn RPCs), enforcing Vault domain scoping, 6-kind
 * Mark approvals, payment/CAPTCHA gates, and optional Specialty capture.
 */
export async function executeHandoffBatch(
  req: HandoffBatchRequest
): Promise<HandoffBatchResult> {
  const startedAt = Date.now();
  const id = `hr-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
  const target: 'microvm' | 'browser-cdp' = req.target === 'microvm' ? 'microvm' : 'browser-cdp';

  let actions = Array.isArray(req.actions) ? [...req.actions] : [];
  if (actions.length === 0 && req.specialtyId) {
    const sp = getSpecialty(req.specialtyId);
    if (sp?.steps?.length) {
      try {
        actions = sp.steps.map(parseSpecialtyStep);
      } catch (err) {
        const durationMs = Date.now() - startedAt;
        const error = err instanceof Error ? err.message : String(err);
        recordHandoffRun({
          id, target, goal: req.goal, ok: false, durationMs,
          stepsCount: 0, blockedReason: error, summary: error, createdAt: startedAt,
        });
        return {
          id, ok: false, target, durationMs, batchesSaved: 0, steps: [],
          blockedReason: error, error, createdAt: startedAt,
        };
      }
    }
  }
  actions = expandActions(actions);

  if (actions.length === 0) {
    const durationMs = Date.now() - startedAt;
    const error = 'At least one handoff action or valid specialtyId is required';
    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok: false,
      durationMs,
      stepsCount: 0,
      summary: error,
      createdAt: startedAt,
    });
    return {
      id,
      ok: false,
      target,
      durationMs,
      batchesSaved: 0,
      steps: [],
      error,
      createdAt: startedAt,
    };
  }

  if (isComputerUseAborted()) {
    const durationMs = Date.now() - startedAt;
    const blockedReason = 'Computer Use is paused by Emergency Stop';
    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok: false,
      durationMs,
      stepsCount: 0,
      needsApproval: true,
      blockedReason,
      summary: blockedReason,
      createdAt: startedAt,
    });
    return {
      id,
      ok: false,
      target,
      durationMs,
      batchesSaved: 0,
      steps: [],
      needsApproval: true,
      blockedReason,
      error: blockedReason,
      createdAt: startedAt,
    };
  }

  // Run Vault & Checkpoint pre-flight BEFORE launching CDP so sensitive requests pause immediately.
  const preFlight = runPreFlightSafetyCheck(actions, req);
  if (preFlight.reason) {
    const durationMs = Date.now() - startedAt;
    const needsApproval = Boolean(preFlight.approval);
    if (preFlight.approval) {
      sseBroker.broadcastUserEvent('approvals_updated', { approvalId: preFlight.approval.id });
    }
    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok: false,
      durationMs,
      stepsCount: 0,
      needsApproval,
      blockedReason: preFlight.reason,
      summary: preFlight.reason,
      createdAt: startedAt,
    });
    return {
      id,
      ok: false,
      target,
      durationMs,
      batchesSaved: 0,
      steps: [],
      needsApproval,
      approvalId: preFlight.approval?.id,
      blockedReason: preFlight.reason,
      error: preFlight.reason,
      createdAt: startedAt,
    };
  }

  const prefs = getPreferences();
  const cdpUrl = normalizeCdpUrl(
    req.cdpUrl ||
      (target === 'microvm'
        ? `http://127.0.0.1:${MICROVM_CDP_PORT}`
        : prefs.connectedBrowserCdpUrl || DEFAULT_CDP_URL)
  );

  const pw = await loadPlaywright();
  if (!pw) {
    const durationMs = Date.now() - startedAt;
    const error = 'Playwright runtime not available on host for Handoff² CDP execution';
    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok: false,
      durationMs,
      stepsCount: 0,
      summary: error,
      createdAt: startedAt,
    });
    return {
      id,
      ok: false,
      target,
      durationMs,
      batchesSaved: 0,
      steps: [],
      error,
      createdAt: startedAt,
    };
  }

  const steps: HandoffBatchStepResult[] = [];
  let browser: any = null;
  let page: any = null;
  let createdPage = false;
  let lastScreenshotBase64: string | undefined;
  let extractedSummary: string | undefined;
  let needsApproval = false;
  let approvalId: string | undefined;
  let blockedReason: string | undefined;
  let batchError: string | undefined;

  try {
    browser = await pw.chromium.connectOverCDP(cdpUrl, { timeout: 6000 });
    const contexts = browser.contexts();
    const context = contexts[0] || (await browser.newContext());
    // Every batch gets its OWN tab. Reusing pages[0] navigated the user's
    // existing first tab away and made parallel batches race on one page;
    // a fresh page in the same context keeps cookies/session without
    // touching any tab the user already had open.
    try {
      page = await context.newPage();
      createdPage = true;
    } catch {
      const pages: any[] = context.pages();
      page = pages[0] || (await context.newPage());
    }

    for (let i = 0; i < actions.length; i++) {
      const action = actions[i];
      const stepStart = Date.now();
      try {
        // Fail closed: only a positively-clear inspection proceeds. A
        // challenge pauses for the user (never auto-solved); an uninspectable
        // page also pauses — the previous truncated-text check proceeded
        // blind whenever snapshot evaluation failed.
        const inspection = await inspectBrowserChallenge(page);
        if (inspection.state !== 'clear') {
          needsApproval = true;
          blockedReason = inspection.state === 'challenge'
            ? 'CAPTCHA or anti-bot verification gate detected — paused cleanly for user intervention.'
            : 'Could not inspect the browser page for verification — paused cleanly; retry when the page has settled.';
          steps.push({
            index: i,
            type: action.type,
            ok: false,
            durationMs: Date.now() - stepStart,
            error: blockedReason,
          });
          break;
        }
        const preSnap = await readPageSnapshot(page);

        const paymentGate = detectPaymentOrSensitiveGate(action, preSnap.text);
        if (paymentGate) {
          let approvedAlready = false;
          if (req.approvalId) {
            const apr = getApprovalRequest(req.approvalId);
            approvedAlready = apr?.status === 'approved';
          }
          if (!approvedAlready) {
            const apr = requestApprovalOnce({
              kind: 'payment_challenge',
              title: `Approve payment step: ${action.label || action.selector || 'Checkout'}`,
              description: paymentGate,
              domain: extractDomainHost(preSnap.url) || undefined,
            });
            approvalId = apr.id;
            needsApproval = true;
            blockedReason = paymentGate;
            sseBroker.broadcastUserEvent('approvals_updated', { approvalId: apr.id });
            steps.push({
              index: i,
              type: action.type,
              ok: false,
              durationMs: Date.now() - stepStart,
              error: paymentGate,
            });
            break;
          }
        }

        let detail = action.label || action.type;

        switch (action.type) {
          case 'navigate': {
            if (!action.url) throw new Error('url is required for navigate');
            await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
            detail = `Navigated to ${page.url()}`;
            break;
          }
          case 'fill': {
            if (!action.selector) throw new Error('selector is required for fill');
            await page.locator(action.selector).first().fill(action.value ?? '', { timeout: 8000 });
            detail = `Filled ${action.selector}`;
            break;
          }
          case 'fill_vault_secret': {
            if (!action.selector) throw new Error('selector is required for fill_vault_secret');
            if (!action.secretId) throw new Error('secretId is required for fill_vault_secret');
            const detok = detokenizeVaultSecretForHandoff({
              secretId: action.secretId,
              targetUrl: page.url(),
              approvalId: req.approvalId,
            });
            if (!detok.ok) {
              needsApproval = detok.needsApproval;
              approvalId = detok.approval?.id;
              blockedReason = detok.error;
              if (detok.approval) {
                sseBroker.broadcastUserEvent('approvals_updated', { approvalId: detok.approval.id });
              }
              throw new Error(detok.error);
            }
            // Model-blind direct injection into DOM element; value never written to step detail or logs.
            await page.locator(action.selector).first().fill(detok.plaintextValue, { timeout: 8000 });
            detail = `Injected Vault secret "${detok.label}" (${detok.maskedValue}) into ${action.selector}`;
            break;
          }
          case 'pause_for_approval': {
            const approved =
              req.approvalId && getApprovalRequest(req.approvalId)?.status === 'approved';
            if (!approved) {
              const apr = requestApprovalOnce({
                kind: action.approvalKind || 'security_key',
                title: action.label || 'Approve sensitive Handoff² checkpoint',
                description: action.note || 'User confirmation requested before continuing Handoff²',
                domain: extractDomainHost(page.url()) || undefined,
              });
              approvalId = apr.id;
              needsApproval = true;
              blockedReason = `Paused at ${apr.kind} gate (${apr.id})`;
              sseBroker.broadcastUserEvent('approvals_updated', { approvalId: apr.id });
              throw new Error(blockedReason);
            }
            detail = `Verified approval checkpoint ${req.approvalId}`;
            break;
          }
          case 'click': {
            if (!action.selector) throw new Error('selector is required for click');
            await page.locator(action.selector).first().click({ timeout: 8000 });
            detail = `Clicked ${action.selector}`;
            break;
          }
          case 'press': {
            if (!action.key) throw new Error('key is required for press');
            await page.keyboard.press(action.key);
            detail = `Pressed ${action.key}`;
            break;
          }
          case 'scroll': {
            const dy = action.deltaY ?? 400;
            await page.mouse.wheel(0, dy);
            detail = `Scrolled ${dy}px`;
            break;
          }
          case 'wait': {
            const ms = Math.min(10000, Math.max(0, action.ms ?? 300));
            await page.waitForTimeout(ms);
            detail = `Waited ${ms}ms`;
            break;
          }
          case 'extract': {
            const snap = await readPageSnapshot(page);
            extractedSummary = snap.text;
            detail = `Extracted ${snap.text.length} chars from ${snap.title || snap.url}`;
            break;
          }
          case 'screenshot': {
            const buf: Buffer = await page.screenshot({ type: 'png' });
            lastScreenshotBase64 = buf.toString('base64');
            detail = `Captured PNG (${buf.byteLength} bytes)`;
            break;
          }
          default:
            throw new Error(`Unsupported handoff action type: ${String(action.type)}`);
        }

        steps.push({
          index: i,
          type: action.type,
          ok: true,
          detail,
          durationMs: Date.now() - stepStart,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        batchError = msg;
        steps.push({
          index: i,
          type: action.type,
          ok: false,
          durationMs: Date.now() - stepStart,
          error: msg,
        });
        break;
      }
    }

    const postSnap = await readPageSnapshot(page);
    if (!lastScreenshotBase64 && page) {
      const buf = await page.screenshot({ type: 'png' }).catch(() => null);
      if (buf) lastScreenshotBase64 = Buffer.from(buf).toString('base64');
    }

    const ok = !batchError && !needsApproval && steps.length === actions.length;
    const durationMs = Date.now() - startedAt;
    const domSummary = extractedSummary || postSnap.text;
    const batchesSaved = Math.max(0, steps.filter((s) => s.ok).length - 1);

    let specialtySaved: SpecialtyItem | undefined;
    const capture = considerSpecialtyCapture({
      actions, ok,
      explicitName: req.saveAsSpecialtyName,
      goal: req.goal,
      description: req.saveAsSpecialtyDescription,
      existingSpecialties: listSpecialties(),
    });
    if (capture.draft) {
      specialtySaved = saveSpecialty({
        ...capture.draft,
        triggerPattern: extractDomainHost(postSnap.url) || undefined,
      });
      sseBroker.broadcastUserEvent('specialties_updated', { specialtyId: specialtySaved.id });
    }

    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok,
      durationMs,
      stepsCount: steps.length,
      needsApproval,
      blockedReason,
      summary: ok
        ? `Executed ${steps.length} Handoff² step(s) on ${postSnap.title || postSnap.url || target} in ${durationMs}ms`
        : blockedReason || batchError || 'Handoff² batch incomplete',
      createdAt: startedAt,
    });

    logComputerUseAction({
      mode: target,
      action: 'handoff_batch',
      detail: { goal: req.goal, stepsCount: steps.length, batchesSaved, cdpUrl },
      allowed: !needsApproval,
      ok,
      resultSummary: ok
        ? `Handoff² batch ok (${steps.length} steps, ${durationMs}ms)`
        : blockedReason || batchError,
    });

    return {
      id,
      ok,
      target,
      durationMs,
      batchesSaved,
      steps,
      url: postSnap.url || undefined,
      title: postSnap.title || undefined,
      domSummary: domSummary || undefined,
      screenshotBase64: lastScreenshotBase64,
      needsApproval: needsApproval || undefined,
      approvalId,
      blockedReason,
      error: batchError || blockedReason,
      specialtySaved,
      createdAt: startedAt,
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const msg = err instanceof Error ? err.message : String(err);
    recordHandoffRun({
      id,
      target,
      goal: req.goal,
      ok: false,
      durationMs,
      stepsCount: steps.length,
      summary: msg,
      createdAt: startedAt,
    });
    logComputerUseAction({
      mode: target,
      action: 'handoff_batch',
      detail: { goal: req.goal, cdpUrl },
      allowed: true,
      ok: false,
      resultSummary: msg,
    });
    return {
      id,
      ok: false,
      target,
      durationMs,
      batchesSaved: 0,
      steps,
      error: msg,
      createdAt: startedAt,
    };
  } finally {
    if (createdPage) await page?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
  }
}

/**
 * Run up to 6 parallel Handoff² sessions concurrently (matching Mark Pro tier
 * concurrency). Each batch opens its own CDP connection and its own tab, so
 * targets genuinely run in parallel without sharing a page. Targets beyond
 * the cap are reported as explicit not-run failures — never silently dropped;
 * a throwing target fails only itself, not its siblings' results.
 */
export async function executeParallelHandoff(
  req: ParallelHandoffRequest
): Promise<ParallelHandoffResult> {
  const startedAt = Date.now();
  const id = `ph-${startedAt}-${Math.random().toString(36).slice(2, 7)}`;
  const allTargets = Array.isArray(req.targets) ? req.targets : [];
  const targets = allTargets.slice(0, MAX_PARALLEL_HANDOFFS);
  const droppedTargets = allTargets.slice(MAX_PARALLEL_HANDOFFS);
  const failedResult = (
    name: string,
    error: string,
    target?: ParallelHandoffRequest['targets'][number]['target'],
  ): HandoffBatchResult & { name: string } => ({
    id: `${id}-${name}`,
    ok: false,
    target: target === 'microvm' ? 'microvm' : 'browser-cdp',
    durationMs: 0,
    batchesSaved: 0,
    steps: [],
    error,
    createdAt: startedAt,
    name,
  });
  const ran = await Promise.all(
    targets.map(async (t, idx) => {
      const name = t.name || `Session ${idx + 1}`;
      try {
        const res = await executeHandoffBatch({
          target: t.target,
          cdpUrl: t.cdpUrl,
          goal: t.goal || t.name || `Parallel Handoff #${idx + 1}`,
          specialtyId: t.specialtyId,
          approvalId: t.approvalId,
          actions: t.actions || [],
        });
        return { ...res, name };
      } catch (err) {
        return failedResult(name, err instanceof Error ? err.message : String(err), t.target);
      }
    })
  );
  const dropped = droppedTargets.map((t, idx) =>
    failedResult(
      t.name || `Session ${MAX_PARALLEL_HANDOFFS + idx + 1}`,
      `Not run: parallel handoff is capped at ${MAX_PARALLEL_HANDOFFS} concurrent targets`,
      t.target,
    ),
  );
  const results = [...ran, ...dropped];
  return {
    id,
    ok: results.length > 0 && results.every((r) => r.ok),
    durationMs: Date.now() - startedAt,
    concurrency: ran.length,
    results,
  };
}
