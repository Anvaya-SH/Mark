import React, { useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Alert02Icon, Shield01Icon, Shield02Icon } from '@hugeicons/core-free-icons';
import { Button } from './ui/Button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/overlays';

interface HostControlConfirmModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void | Promise<void>;
}

export const HostControlConfirmModal: React.FC<HostControlConfirmModalProps> = ({
  open,
  onCancel,
  onConfirm,
}) => {
  const [confirming, setConfirming] = useState(false);

  // Fresh state each time the dialog opens; a second click while the
  // enable request is in flight must not re-fire the confirmation.
  useEffect(() => {
    if (open) setConfirming(false);
  }, [open]);

  // Restore focus to whatever opened the dialog (shared DialogContent
  // neither focuses nor restores — see the out-of-slice report).
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      if (previous && document.contains(previous)) previous.focus({ preventScroll: true });
    };
  }, [open]);

  const handleConfirm = async () => {
    if (confirming) return;
    setConfirming(true);
    try {
      await onConfirm();
    } finally {
      setConfirming(false);
    }
  };

  // Keep Tab cycling inside this high-privilege panel until the shared
  // dialog primitive traps focus itself.
  const trapTab = (e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Tab') return;
    const focusables = [...e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <Dialog alert open={open} onOpenChange={(next) => { if (!next && !confirming) onCancel(); }}>
      <DialogContent
        className="w-[min(92vw,440px)] !max-w-none"
        data-testid="host-control-confirm-modal"
        aria-label="Enable Full Host Computer Control"
        aria-describedby="host-control-warning host-control-audit-note"
        onKeyDown={trapTab}
      >
        <div className="flex items-center gap-3">
          <div aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-600 dark:text-amber-400">
            <HugeiconsIcon icon={Shield01Icon} className="size-5" />
          </div>
          <div>
            <DialogTitle>Enable Full Host Computer Control?</DialogTitle>
            <DialogDescription>
              High-privilege desktop automation permission — gated, audited, and revocable
            </DialogDescription>
          </div>
        </div>

        <div id="host-control-warning" className="mt-4 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-[13px] leading-relaxed text-[var(--text-primary)]">
          <div className="flex items-start gap-2">
            <span aria-hidden="true" className="mt-0.5 inline-flex shrink-0 text-amber-600 dark:text-amber-400">
              <HugeiconsIcon icon={Alert02Icon} className="size-4" />
            </span>
            <span>
              When enabled, Mark may <strong>see your screen</strong> and — only in windows it positively identifies as its own — <strong>focus, click and type</strong>. Elsewhere computer use stays read-only: Host Control does not give unrestricted control of other apps, your personal browser, or Full Access shell and file powers.
            </span>
          </div>
        </div>

        <p id="host-control-audit-note" className="mt-3 text-[12px] text-[var(--text-secondary)]">
          Every computer-use action is recorded in the local audit log (action and outcome only), and you can revoke access or trigger Emergency Stop at any time.
        </p>
        <p className="mt-2 text-[12px] leading-relaxed text-[var(--text-secondary)]">
          The agent browser is unchanged: it uses its own isolated profile, separate from your personal browser, and pauses for CAPTCHAs and verification for you to complete — Mark never solves them.
        </p>

        <DialogFooter>
          <DialogClose variant="quiet" autoFocus disabled={confirming} onClick={onCancel} data-testid="host-control-cancel-btn">
            Keep Off
          </DialogClose>
          <Button
            type="button"
            size="md"
            material="tinted"
            className="bg-amber-500 text-black font-semibold"
            icon={<HugeiconsIcon icon={Shield02Icon} />}
            disabled={confirming}
            onClick={() => void handleConfirm()}
            data-testid="host-control-confirm-btn"
          >
            {confirming ? 'Enabling…' : 'Allow Host Control'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
