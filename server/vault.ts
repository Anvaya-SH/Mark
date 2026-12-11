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
import { registerRedactedSecret } from './dlp.ts';
import {
  decryptVaultSecret,
  extractDomainHost,
  generateTotpCode,
  isDomainInScope,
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
 * Create a Hark human-in-the-loop approval gate across all 6 Hark approval kinds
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

  return createApprovalRequest({
    ...params,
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
      error: `Vault secret "${params.secretId}" was not found`,
    };
  }

  const targetHost = extractDomainHost(params.targetUrl);
  if (!isDomainInScope(row.domain, params.targetUrl)) {
    return {
      ok: false,
      needsApproval: false,
      error: `Vault secret "${row.label}" is bound to "${row.domain}" and cannot be filled on "${targetHost || 'unknown origin'}"`,
    };
  }

  let authorized = false;
  if (params.approvalId) {
    const apr = getApprovalRequest(params.approvalId);
    if (
      apr &&
      apr.status === 'approved' &&
      (!apr.secretId || apr.secretId === row.id)
    ) {
      authorized = true;
    } else if (apr && apr.status === 'pending') {
      return {
        ok: false,
        needsApproval: true,
        error: `Approval "${apr.id}" is still pending explicit user confirmation.`,
        approval: apr,
      };
    } else if (apr && (apr.status === 'denied' || apr.status === 'expired')) {
      return {
        ok: false,
        needsApproval: true,
        error: `Approval "${apr.id}" is ${apr.status}. Requesting a fresh confirmation.`,
        approval: requestApprovalGate({
          kind: row.kind === 'payment_card' ? 'payment_challenge' : 'secret_fill_approval',
          title: `Approve filling ${row.label}`,
          description: `Allow Lark Handoff² to inject ${row.kind} (${row.maskedValue}) on ${targetHost || row.domain || 'active tab'}.`,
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
        a.secretId === row.id &&
        (a.kind === 'secret_fill_approval' || a.kind === 'payment_challenge')
    );
    const approval =
      existingPending ||
      requestApprovalGate({
        kind: row.kind === 'payment_card' ? 'payment_challenge' : 'secret_fill_approval',
        title: `Approve filling ${row.label}`,
        description: `Authorize Secured by Hark Vault to fill ${row.maskedValue} into ${targetHost || row.domain || 'the active page'}.`,
        domain: row.domain || targetHost || undefined,
        secretId: row.id,
      });

    return {
      ok: false,
      needsApproval: true,
      error: `Secured by Hark Vault requires explicit approval (${approval.id}) before filling "${row.label}" (${row.maskedValue}).`,
      approval,
    };
  }

  const plaintextValue = decryptVaultSecret(row.secretValueCipher);
  registerRedactedSecret(plaintextValue);
  touchVaultSecretUsed(row.id);
  return {
    ok: true,
    secretId: row.id,
    label: row.label,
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
      handle: item.handle || `vault://${item.id}`,
      label: item.label,
      domain: item.domain,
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
  const loginId =
    wanted.has('login_id') && row.loginIdCipher ? decryptVaultSecret(row.loginIdCipher) : undefined;
  const password =
    wanted.has('password') || wanted.has('secret') ? res.plaintextValue : undefined;
  const totpCode =
    wanted.has('totp') && row.totpCipher
      ? generateTotpCode(decryptVaultSecret(row.totpCipher))
      : undefined;

  if (loginId) registerRedactedSecret(loginId);
  if (password) registerRedactedSecret(password);
  if (totpCode) registerRedactedSecret(totpCode);

  return {
    ok: true,
    secretId: row.id,
    handle: row.handle,
    label: row.label,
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
  return saveVaultSecret(input);
}

export function resolveHarkApproval(id: string, approved: boolean): ApprovalRequestItem | null {
  return resolveApprovalRequest(id, approved);
}
