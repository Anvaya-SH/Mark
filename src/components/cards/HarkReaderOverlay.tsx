import React from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Minimize01Icon } from '@hugeicons/core-free-icons';
import { GlassButton } from '../liquid-glass/glass-button';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from '../liquid-glass/glass-dialog';

interface HarkReaderOverlayProps {
  open: boolean;
  onClose: () => void;
  topLabel?: string;
  subtitle?: string;
  actions?: React.ReactNode;
  maxWidthClass?: string;
  testId?: string;
  children: React.ReactNode;
}

export const HarkReaderOverlay: React.FC<HarkReaderOverlayProps> = ({
  open,
  onClose,
  topLabel = 'Reader',
  subtitle,
  actions,
  maxWidthClass = 'max-w-[720px]',
  testId = 'hark-reader',
  children,
}) => {
  return (
    <GlassDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <GlassDialogContent
        data-testid={testId}
        className={`w-[min(94vw,960px)] ${maxWidthClass} max-h-[calc(100dvh-2rem)] flex flex-col !p-0 overflow-hidden`}
      >
        {/* Full-width 48px Reader header */}
        <div
          data-testid="overlay-top-bar"
          className="flex w-full shrink-0 items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-5 py-4"
        >
          <GlassButton
            type="button"
            size="lg"
            material="clear"
            className="w-12 !px-0 shrink-0"
            onClick={onClose}
            aria-label="Close"
            data-testid={`${testId}-close`}
            icon={<HugeiconsIcon icon={Minimize01Icon} />}
          />

          <div className="min-w-0 px-2 text-center">
            <GlassDialogTitle className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
              {topLabel}
            </GlassDialogTitle>
            <GlassDialogDescription className={subtitle ? 'truncate text-[11.5px] text-[var(--text-secondary)]' : 'sr-only'}>
              {subtitle || 'Expanded reader view'}
            </GlassDialogDescription>
          </div>

          <div className="flex min-w-12 items-center justify-end gap-2">{actions}</div>
        </div>

        {/* Internally scrolling reader body */}
        <div className="lark-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
};
