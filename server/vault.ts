import type { ApprovalKind, ApprovalRequestItem, VaultSecretItem } from '../shared/types.ts';
import {
  createApprovalRequest,
  getApprovalRequest,
  getVaultSecretCipherRow,
  listApprovalRequests,
  listVaultSecrets,
  resolveApprovalRequest,
  saveVaultSecret,
  touchVaultSecretUsed,
} from './db.ts';
import { registerRedactedSecret, scrubSensitiveText, scrubUnknown } from './dlp.ts';
import {
  decryptVaultSecret,
  extractDomainHost,
  generateTotpCode,
  isDomainInScope,
  parseTotpInput,
} from './vaultCrypto.ts';

export interface VaultModelHandle {
  id: string;
  handle: string;
  label: string;
  domain?: string;
  kind: VaultSecretItem['kind'];
  availableFields: Array<'login_id' | 'password' | 'totp' | 'secret'>;
  approved: boolean;
}

export type DetokenizeBundleResult =
  | {
      ok: true;
      secretId: string;
      handle: string;
      label: string;
      kind: VaultSecretItem['kind'];
      domain?: string;
      loginId?: string;
      password?: string;
      totpCode?: string;
    }
  | {
      ok: false;
      needsApproval: boolean;
      error: string;
      approval?: ApprovalRequestItem;
    };

export type DetokenizeResult =
  | {
      ok: true;
      secretId: string;
      label: string;
      kind: VaultSecretItem['kind'];
      maskedValue: string;
      plaintextValue: string;
      domain?: string;
    }
  | {
      ok: false;
      needsApproval: boolean;
      error: string;
      approval?: ApprovalRequestItem;
    };

/**
 * Create a Mark human-in-the-loop approval gate across all 6 Mark approval kinds
 * (`secret_fill_approval`, `payment_challenge`, `device_permission`,
 * `mcp_tool_approval`, `security_key`, `phone_approval`).
 */
export function requestApprovalGate(params: {
  kind: ApprovalKind;
  title: string;
  description: string;
  domain?: string;
  secretId?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
  ttlSeconds?: number;
}): ApprovalRequestItem {
  const displayHint =
    params.kind === 'secret_fill_approval'
      ? 'secret_fill_approval'
      : params.kind === 'payment_challenge' || params.kind === 'security_key'
        ? 'secure_screen'
        : undefined;

  // Approval records are shown to the user and echoed back through agent
  // tool results, so registered secrets must never survive into them.
  const isSecretFillKind = params.kind === 'secret_fill_approval' || params.kind === 'payment_challenge';
  // A 0/negative/NaN ttl would reach the db layer as falsy and mean "never
  // expires" for a secret-fill approval; sanitize to the safe default.
  const rawTtl = params.ttlSeconds;
  const safeTtl =
    rawTtl !== undefined && Number.isFinite(rawTtl) && rawTtl > 0 ? Math.max(1, Math.trunc(rawTtl)) : undefined;
  return createApprovalRequest({
    ...params,
    title: scrubSensitiveText(params.title),
    description: scrubSensitiveText(params.description),
    domain: params.domain ? scrubSensitiveText(params.domain) : params.domain,
    metadata: params.metadata ? scrubUnknown(params.metadata) : params.metadata,
    // Secret-fill approvals expire: a stale pending prompt left open
    // indefinitely is a standing invitation to approve a fill long after
    // the original context is gone.
    ttlSeconds: safeTtl ?? (isSecretFillKind ? 300 : undefined),
    displayHint,
  });
}

/**
 * Server-side, domain-scoped, approval-gated detokenization for Handoff².
 * Never expose `plaintextValue` in logs, chat messages, or REST JSON responses:
 * pass it strictly into the local Playwright CDP locator `.fill(...)` call.
 */
export function detokenizeVaultSecretForHandoff(params: {
  secretId: string;
  targetUrl?: string;
  approvalId?: string;
}): DetokenizeResult {
  const row = getVaultSecretCipherRow(params.secretId);
  if (!row) {
    return {
      ok: false,
      needsApproval: false,
      error: 'Vault secret was not found',
    };
  }

  const targetHost = extractDomainHost(params.targetUrl);
  if (!isDomainInScope(row.domain, params.targetUrl)) {
    return {
      ok: false,
      needsApproval: false,
      error: `Vault secret "${scrubSensitiveText(row.label)}" is bound to "${scrubSensitiveText(String(row.domain))}" and cannot be filled on "${targetHost || 'unknown origin'}"`,
    };
  }

  let authorized = false;
  if (params.approvalId) {
    const apr = getApprovalRequest(params.approvalId);
    // An approval only ever authorizes the exact secret it was minted for,
    // under a secret-fill kind, on the origin it was minted for. A generic
    // or cross-secret approval must not become a standing fill permit.
    const binds =
      !!apr &&
      apr.secretId === row.id &&
      (apr.kind === 'secret_fill_approval' || apr.kind === 'payment_challenge') &&
      // A domain-bound approval presented without a target host proves
      // nothing about the origin: fail closed instead of skipping the check.
      (!apr.domain || (!!targetHost && isDomainInScope(apr.domain, params.targetUrl)));
    // The db layer only expires *pending* rows on read; an approval that was
    // granted and then left to expire would otherwise authorize forever.
    // Boundary matches the db: at expiresAt exactly, the approval is dead.
    const live = !!apr && (!apr.expiresAt || apr.expiresAt > Date.now());
    if (apr && binds && live && apr.status === 'approved') {
      authorized = true;
    } else if (apr && binds && apr.status === 'pending') {
      // Only a pending approval bound to this secret (and origin, when
      // bound) is echoed back; a mismatched pending approval falls through
      // to mint/find one for this secret instead of leaking the other's.
      return {
        ok: false,
        needsApproval: true,
        error: `Approval "${apr.id}" is still pending explicit user confirmation.`,
        approval: apr,
      };
    } else if (apr && apr.secretId === row.id && (apr.status === 'denied' || apr.status === 'expired')) {
      return {
        ok: false,
        needsApproval: true,
        error: `Approval "${apr.id}" is ${apr.status}. Requesting a fresh confirmation.`,
        approval: requestApprovalGate({
          kind: row.kind === 'payment_card' ? 'payment_challenge' : 'secret_fill_approval',
          title: `Approve filling ${row.label}`,
          description: `Allow Mark Handoff² to inject ${row.kind} (${row.maskedValue}) on ${targetHost || row.domain || 'active tab'}.`,
          domain: row.domain || targetHost || undefined,
          secretId: row.id,
        }),
      };
    }
  } else if (row.approved) {
    authorized = true;
  }

  if (!authorized) {
    // Reuse existing pending request for the same secret/domain if one is already waiting.
    const existingPending = listApprovalRequests('pending').find(
      (a) =>
        a.status === 'pending' &&
        a.secretId === row.id &&
        (a.kind === 'secret_fill_approval' || a.kind === 'payment_challenge') &&
        (!a.domain || (!!targetHost && isDomainInScope(a.domain, params.targetUrl)))
    );
    const approval =
      existingPending ||
      requestApprovalGate({
        kind: row.kind === 'payment_card' ? 'payment_challenge' : 'secret_fill_approval',
        title: `Approve filling ${row.label}`,
        description: `Authorize Secured by Mark Vault to fill ${row.maskedValue} into ${targetHost || row.domain || 'the active page'}.`,
        domain: row.domain || targetHost || undefined,
        secretId: row.id,
      });

    return {
      ok: false,
      needsApproval: true,
      error: `Secured by Mark Vault requires explicit approval (${approval.id}) before filling "${scrubSensitiveText(row.label)}" (${row.maskedValue}).`,
      approval,
    };
  }

  let plaintextValue: string;
  try {
    plaintextValue = decryptVaultSecret(row.secretValueCipher);
  } catch {
    return {
      ok: false,
      needsApproval: false,
      error: 'Vault secret could not be decrypted',
    };
  }
  registerRedactedSecret(plaintextValue);
  touchVaultSecretUsed(row.id);
  return {
    ok: true,
    secretId: row.id,
    label: scrubSensitiveText(row.label),
    kind: row.kind,
    maskedValue: row.maskedValue,
    plaintextValue,
    domain: row.domain,
  };
}

/**
 * Strictly opaque handle catalog exposed to LLM agents.
 * NEVER returns password, loginId, TOTP seed, or partial masked strings.
 */
export function listVaultHandlesForModel(): VaultModelHandle[] {
  return listVaultSecrets().map((item) => {
    const fields: VaultModelHandle['availableFields'] = [];
    if (item.hasLoginId) fields.push('login_id');
    fields.push(item.kind === 'login' ? 'password' : 'secret');
    if (item.hasTotp) fields.push('totp');
    return {
      id: item.id,
      // Labels/handles are user-supplied free text; scrub registered secrets
      // out of the model-facing catalog so a secret pasted into a label or
      // handle cannot ride along to the LLM.
      handle: scrubSensitiveText(item.handle || `vault://${item.id}`),
      label: scrubSensitiveText(item.label),
      domain: item.domain ? scrubSensitiveText(item.domain) : item.domain,
      kind: item.kind,
      availableFields: fields,
      approved: Boolean(item.approved),
    };
  });
}

/**
 * System-only credential resolver returning separated loginId, password, and live TOTP code.
 * Never serialized back to REST or LLM tool responses; all resolved secrets enter DLP redaction.
 */
export function detokenizeVaultBundleForSystem(params: {
  secretId: string;
  targetUrl?: string;
  approvalId?: string;
  fields?: Array<'login_id' | 'password' | 'totp' | 'secret'>;
}): DetokenizeBundleResult {
  const res = detokenizeVaultSecretForHandoff({
    secretId: params.secretId,
    targetUrl: params.targetUrl,
    approvalId: params.approvalId,
  });
  if (!res.ok) return res;

  const row = getVaultSecretCipherRow(params.secretId);
  if (!row) {
    return { ok: false, needsApproval: false, error: 'Vault secret disappeared' };
  }

  const wanted = new Set(params.fields && params.fields.length > 0 ? params.fields : ['login_id', 'password', 'secret']);
  let loginId: string | undefined;
  let totpCode: string | undefined;
  let totpSeed: string | undefined;
  try {
    loginId =
      wanted.has('login_id') && row.loginIdCipher ? decryptVaultSecret(row.loginIdCipher) : undefined;
    if (wanted.has('totp') && row.totpCipher) {
      totpSeed = decryptVaultSecret(row.totpCipher);
      totpCode = generateTotpCode(totpSeed);
    }
  } catch {
    return { ok: false, needsApproval: false, error: 'Vault secret could not be decrypted' };
  }
  const password =
    wanted.has('password') || wanted.has('secret') ? res.plaintextValue : undefined;

  if (loginId) registerRedactedSecret(loginId);
  if (password) registerRedactedSecret(password);
  if (totpCode) registerRedactedSecret(totpCode);
  if (totpSeed) {
    // The seed itself is the crown jewel: registering only the live code
    // would leave the seed free to surface in a page dump, and the code
    // from an adjacent 30s window free once the window rolls.
    registerRedactedSecret(totpSeed);
    try {
      const spec = parseTotpInput(totpSeed);
      registerRedactedSecret(spec.secret);
      const nowMs = Date.now();
      const stepMs = spec.period * 1000;
      registerRedactedSecret(generateTotpCode(totpSeed, nowMs - stepMs));
      registerRedactedSecret(generateTotpCode(totpSeed, nowMs + stepMs));
    } catch {
      // Seed already registered above; neighbor-code registration is best effort.
    }
  }

  return {
    ok: true,
    secretId: row.id,
    handle: scrubSensitiveText(row.handle),
    label: scrubSensitiveText(row.label),
    kind: row.kind,
    domain: row.domain,
    loginId,
    password,
    totpCode,
  };
}

export function storeVaultSecret(input: {
  id?: string;
  handle?: string;
  label: string;
  domain?: string;
  kind: VaultSecretItem['kind'];
  value: string;
  loginId?: string;
  totpSecret?: string;
  approved?: boolean;
}): VaultSecretItem {
  const saved = saveVaultSecret(input);
  // Register immediately so browser dumps, terminal output, and audit logs
  // scrub these values from the moment they are stored, not only after the
  // first detokenization.
  registerRedactedSecret(input.value);
  if (input.loginId) registerRedactedSecret(input.loginId);
  if (input.totpSecret) {
    registerRedactedSecret(input.totpSecret);
    try {
      registerRedactedSecret(parseTotpInput(input.totpSecret).secret);
    } catch {
      // saveVaultSecret already validated the TOTP input; ignore defensively.
    }
  }
  return {
    ...saved,
    handle: saved.handle ? scrubSensitiveText(saved.handle) : saved.handle,
    label: scrubSensitiveText(saved.label),
    domain: saved.domain ? scrubSensitiveText(saved.domain) : saved.domain,
  };
}

export function resolveMarkApproval(id: string, approved: boolean): ApprovalRequestItem | null {
  // The db resolver happily flips a denied approval to approved (and marks
  // its secret approved) on a second resolve. A decision, once made, and an
  // expiry, once passed, must both be final at this boundary.
  const current = getApprovalRequest(id);
  if (!current) return null;
  if (current.status !== 'pending') return current;
  return resolveApprovalRequest(id, approved);
}
