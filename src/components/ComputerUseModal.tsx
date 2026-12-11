import React from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Alert02Icon, Shield01Icon, Shield02Icon } from '@hugeicons/core-free-icons';
import { GlassButton } from './liquid-glass/glass-button';
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog';

interface HostControlConfirmModalProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export const HostControlConfirmModal: React.FC<HostControlConfirmModalProps> = ({
  open,
  onCancel,
  onConfirm,
}) => {
  return (
    <GlassDialog alert open={open} onOpenChange={(next) => !next && onCancel()}>
      <GlassDialogContent
        className="w-[min(92vw,440px)] !max-w-none"
        data-testid="host-control-confirm-modal"
      >
        <div className="flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-400">
            <HugeiconsIcon icon={Shield01Icon} className="size-5" />
          </div>
          <div>
            <GlassDialogTitle>Enable Full Host Computer Control?</GlassDialogTitle>
            <GlassDialogDescription>
              High-privilege desktop automation permission
            </GlassDialogDescription>
          </div>
        </div>

        <div className="mt-4 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-[13px] leading-relaxed text-[var(--text-primary)]">
          <div className="flex items-start gap-2">
            <HugeiconsIcon icon={Alert02Icon} className="mt-0.5 size-4 shrink-0 text-amber-400" />
            <span>
              When enabled, Lark will be able to <strong>see your screen</strong> (<code className="font-mono text-[12px]">grim</code>),{' '}
              <strong>focus windows</strong> (<code className="font-mono text-[12px]">hyprctl</code>),{' '}
              <strong>click &amp; type</strong> (<code className="font-mono text-[12px]">ydotool</code>/<code className="font-mono text-[12px]">wtype</code>),
              and <strong>run apps</strong> across your whole computer.
            </span>
          </div>
        </div>

        <p className="mt-3 text-[12px] text-[var(--text-secondary)]">
          Every action is recorded in the local audit log, and you can revoke access or trigger Emergency Stop at any time.
        </p>

        <GlassDialogFooter>
          <GlassDialogClose variant="quiet" onClick={onCancel} data-testid="host-control-cancel-btn">
            Keep Off
          </GlassDialogClose>
          <GlassButton
            type="button"
            size="md"
            material="tinted"
            className="bg-amber-500 text-black font-semibold"
            icon={<HugeiconsIcon icon={Shield02Icon} />}
            onClick={onConfirm}
            data-testid="host-control-confirm-btn"
          >
            Allow Host Control
          </GlassButton>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  );
};
