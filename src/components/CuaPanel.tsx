import React from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Alert02Icon, RefreshIcon, Shield01Icon } from '@hugeicons/core-free-icons';
import type { CuaStatus } from '../lib/api';
import type { AttachmentItem, ChatMessage } from '@shared/types';
import { Button } from './ui/Button';
import { MarkCloseIcon } from './MarkIcons';

export interface ParsedCuaCommand {
  /** The command exactly as typed (outer whitespace trimmed) — sent verbatim, never rewritten. */
  literal: string;
  /** Task text after /cua, trimmed. Empty for a bare /cua. */
  task: string;
  bare: boolean;
}

/** True only for a bare, exact /cua (no task text) — Enter submits it in one press. */
export function isExactCuaCommand(raw: string): boolean {
  return raw.trim().toLowerCase() === '/cua';
}

// A tasked /cua draft sent to Settings (where enabling from chat is unsafe)
// must survive ChatView unmounting while Settings is shown. Read once on
// mount, then cleared — normal composer drafts elsewhere are unaffected.
export interface RetainedCuaDraft {
  literal: string;
  attachments: AttachmentItem[];
  replyTo: ChatMessage | null;
}
export function retainedCuaDraftKey(conversationId: string): string {
  return `mark:cua-draft:${conversationId}`;
}
export function readRetainedCuaDraft(conversationId: string): RetainedCuaDraft | null {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(retainedCuaDraftKey(conversationId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RetainedCuaDraft>;
    if (typeof parsed.literal !== 'string' || !parsed.literal) return null;
    return {
      literal: parsed.literal,
      attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
      replyTo: parsed.replyTo && typeof parsed.replyTo === 'object' ? (parsed.replyTo as ChatMessage) : null,
    };
  } catch {
    return null;
  }
}
export function retainCuaDraft(conversationId: string, draft: RetainedCuaDraft): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.setItem(retainedCuaDraftKey(conversationId), JSON.stringify(draft));
  } catch {
    // Draft retention is best-effort; the in-composer draft is never cleared in this path.
  }
}
export function clearRetainedCuaDraft(conversationId: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(retainedCuaDraftKey(conversationId));
  } catch {
    // ignore
  }
}

export function parseCuaCommand(raw: string): ParsedCuaCommand | null {
  const literal = raw.trim();
  if (!/^\/cua(?=\s|$)/i.test(literal)) return null;
  const task = literal.slice(4).trim();
  return { literal, task, bare: task.length === 0 };
}

/**
 * Why a /cua task must not be sent (or host control enabled) from chat right
 * now. Null means it is safe to proceed to the permission check. An engaged
 * Emergency Stop blocks here and is never cleared automatically.
 */
export function cuaBlockedReason(status: CuaStatus | null, error?: string | null): string | null {
  if (error) return `Couldn't verify computer control: ${error}`;
  if (!status) return "Couldn't verify computer control.";
  if (!status.ok) return status.error?.trim() || 'Computer control is unavailable on this device.';
  if (status.aborted) {
    return 'Emergency Stop is on, so computer control is paused. It does not reset automatically — review it in Settings → Computer use.';
  }
  return null;
}

export interface CuaPanelProps {
  status: CuaStatus | null;
  loading?: boolean;
  error?: string | null;
  emergencyBusy?: boolean;
  /** Locally latched right after a successful Emergency Stop; wins over stale status reads. */
  stopLatched?: boolean;
  onClose?: () => void;
  onRefresh?: () => void;
  onOpenSettings?: () => void;
  onEmergencyStop?: () => void;
}

export const CuaPanel: React.FC<CuaPanelProps> = ({
  status,
  loading = false,
  error = null,
  emergencyBusy = false,
  stopLatched = false,
  onClose,
  onRefresh,
  onOpenSettings,
  onEmergencyStop,
}) => {
  const actions = Array.isArray(status?.actions) ? status.actions : [];
  const allowed = status?.hostControlAllowed === true;
  const aborted = status?.aborted === true || stopLatched;
  const displayError = error || status?.error || null;
  return (
    <div
      data-testid="cua-onboarding-panel"
      role="region"
      aria-label="Computer control status"
      className="surface-panel modeT mb-2 w-full max-w-full min-w-0 mark-scroll max-h-[60dvh] overflow-y-auto rounded-[20px] border border-[var(--stroke-primary)] p-4"
    >
      <div className="flex items-start gap-3">
        <div aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
          <HugeiconsIcon icon={Shield01Icon} className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2">
            <h2 className="text-[15px] font-medium leading-[19px] text-[var(--text-primary)]">Computer control</h2>
            <code className="font-mono text-[12px] text-[var(--color-info)]">/cua</code>
          </div>
          <p className="mt-0.5 text-[12.5px] leading-[17px] text-[var(--text-secondary)]">
            Bare <code className="font-mono text-[12px]">/cua</code> only shows this status — nothing is sent or enabled.
          </p>
        </div>
        {onRefresh && (
          <Button
            type="button"
            size="sm"
            material="clear"
            bare
            className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={onRefresh}
            disabled={loading}
            aria-busy={loading || undefined}
            aria-label={loading ? "Refreshing computer control status…" : "Refresh computer control status"}
            data-testid="cua-refresh-btn"
            icon={<HugeiconsIcon icon={RefreshIcon} size={14} className={loading ? "motion-safe:animate-spin" : undefined} />}
          />
        )}
        {onClose && (
          <Button
            type="button"
            size="sm"
            material="clear"
            bare
            className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={onClose}
            aria-label="Close computer control status"
            data-testid="cua-panel-close-btn"
            icon={<MarkCloseIcon size={13} />}
          />
        )}
      </div>

      {displayError && (
        <div
          role="alert"
          data-testid="cua-status-error"
          className="mt-3 flex items-start gap-2 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12.5px] leading-[17px] text-[var(--text-secondary)]"
        >
          <HugeiconsIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0 text-[var(--system-orange)]" />
          <span className="min-w-0 [overflow-wrap:anywhere]">{displayError}</span>
        </div>
      )}

      <dl aria-busy={loading || undefined} className="mt-3 space-y-1.5 text-[12.5px] leading-[17px]">
        <div className="flex gap-2">
          <dt className="w-[104px] shrink-0 text-[var(--text-secondary)]">Platform</dt>
          <dd data-testid="cua-platform" className="min-w-0 [overflow-wrap:anywhere] font-medium text-[var(--text-primary)]">
            {status?.platform || (loading ? 'Detecting…' : !status && !displayError ? "Unknown — couldn't verify" : 'Unavailable')}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-[104px] shrink-0 text-[var(--text-secondary)]">Permission</dt>
          <dd data-testid="cua-permission-state" className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {loading && !status
              ? 'Checking…'
              : !status
                ? displayError
                  ? "Couldn't verify — refresh, or check the error above"
                  : "Couldn't verify — refresh to check"
                : allowed
                  ? 'Host control allowed — enabled by you in Settings'
                  : 'Host control off — read-only. /cua cannot enable it from chat; enable it in Settings → Computer use, then resend'}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-[104px] shrink-0 text-[var(--text-secondary)]">Emergency Stop</dt>
          <dd id="cua-stop-state-text" aria-live="polite" data-testid="cua-stop-state" className="min-w-0 [overflow-wrap:anywhere] text-[var(--text-secondary)]">
            {aborted
              ? 'On — control is paused and will not reset automatically'
              : !status
                ? loading
                  ? 'Checking…'
                  : "Unknown — couldn't verify"
                : 'Off'}
          </dd>
        </div>
      </dl>

      <div className="mt-3">
        <div className="text-[12.5px] text-[var(--text-secondary)]">Available control actions</div>
        {actions.length > 0 ? (
          <div data-testid="cua-actions" className="mt-1.5 flex flex-wrap gap-1.5">
            {actions.map((action) => (
              <span
                key={action}
                data-action={action}
                className="max-w-full [overflow-wrap:anywhere] rounded-full border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)]"
              >
                {action.replace(/_/g, ' ')}
              </span>
            ))}
          </div>
        ) : (
          <p data-testid="cua-actions-empty" className="mt-1 text-[12.5px] leading-[17px] text-[var(--text-secondary)]">
            {!status
              ? loading
                ? 'Checking available actions…'
                : "Couldn't check available actions yet — refresh to try again."
              : 'None reported on this device yet.'}
          </p>
        )}
      </div>

      <div
        data-testid="cua-host-control-disclosure"
        className="mt-3 rounded-[14px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2.5"
      >
        <div className="text-[12.5px] font-medium text-[var(--text-primary)]">What Host Control enables</div>
        <ul className="mt-1 list-disc space-y-1 pl-4 text-[12px] leading-[17px] text-[var(--text-secondary)]">
          <li>
            Full desktop observation: window titles and visible text read via OCR can be sent to your configured
            model.
          </li>
          <li>
            Input only in the managed editor when available and positively identified as Mark&apos;s own window;
            elsewhere /cua stays read-only and does not promise unrestricted control of other apps.
          </li>
        </ul>
        <p data-testid="cua-full-access-note" className="mt-1.5 text-[12px] leading-[17px] text-[var(--text-secondary)]">
          An active host mode is not Full Access: /cua needs Host Control only — you do not need to turn on Full
          Access.
        </p>
        {status && !allowed && (
          <p data-testid="cua-host-control-off-note" className="mt-1.5 text-[12px] leading-[17px] text-[var(--text-secondary)]">
            Host Control is off, so /cua will not send from chat and will not change any permission. Enable it in
            Settings → Computer use, then resend — your draft, attachments and reply are kept.
          </p>
        )}
      </div>
      <p className="mt-2 [overflow-wrap:anywhere] text-[12px] leading-[17px] text-[var(--text-secondary)]">
        How to start: type <code className="font-mono text-[11.5px]">/cua</code> followed by a task, e.g.{' '}
        <code className="font-mono text-[11.5px]">/cua open an editor and type a packing list</code>.
        It runs as a background task — progress and Stop appear above the composer. If Host Control is off, /cua
        won't send: enable it in Settings first, then resend the same draft. A clear direct request typed in natural words uses this same check, with its wording unchanged.
      </p>

      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        {onOpenSettings && (
          <Button
            type="button"
            size="sm"
            material="clear"
            onClick={onOpenSettings}
            data-testid="cua-open-settings-btn"
          >
            Computer-use settings
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          material="tinted"
          className="ml-auto bg-[var(--system-red)] font-semibold text-[var(--text-primary-on)]"
          aria-busy={emergencyBusy || undefined}
          aria-describedby="cua-stop-state-text"
          disabled={aborted || emergencyBusy || !onEmergencyStop}
          onClick={onEmergencyStop}
          data-testid="cua-emergency-stop-btn"
        >
          {aborted ? 'Emergency Stop is on' : emergencyBusy ? 'Stopping…' : 'Emergency Stop'}
        </Button>
      </div>
    </div>
  );
};
