import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { MarkShrinkIcon } from '../MarkIcons';
import { Button } from '../ui/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/overlays';

interface MarkReaderOverlayProps {
  open: boolean;
  onClose: () => void;
  topLabel?: string;
  subtitle?: string;
  actions?: React.ReactNode;
  maxWidthClass?: string;
  testId?: string;
  children: React.ReactNode;
}

export const MarkReaderOverlay: React.FC<MarkReaderOverlayProps> = ({
  open,
  onClose,
  topLabel = 'Reader',
  subtitle,
  actions,
  maxWidthClass = 'max-w-[720px]',
  testId = 'mark-reader',
  children,
}) => {
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    if (!open) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = closeRef.current?.closest<HTMLElement>('[role="dialog"]');
    closeRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !dialog) return;
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
      )).filter((element) => element.getClientRects().length > 0);
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) {
        event.preventDefault();
        return;
      }
      if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        data-testid={testId}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className={`w-full ${maxWidthClass} flex flex-col !p-0 overflow-hidden`}
        style={{ maxHeight: 'min(82dvh, 720px)' }}
      >
        {/* Full-width 48px Reader header */}
        <div
          data-testid="overlay-top-bar"
          className="grid w-full shrink-0 grid-cols-[3rem_minmax(0,1fr)] items-center gap-2 border-b border-[var(--stroke-secondary)] px-4 py-3 sm:grid-cols-[3rem_minmax(0,1fr)_auto] sm:px-5 sm:py-4"
        >
          <Button
            ref={closeRef}
            type="button"
            size="lg"
            material="clear"
            className="w-12 !px-0 shrink-0"
            onClick={onClose}
            aria-label="Close"
            data-testid={`${testId}-close`}
            icon={<MarkShrinkIcon size={16} />}
          />

          <div className="min-w-0 px-2 text-center">
            <DialogTitle id={titleId} className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)]">
              {topLabel}
            </DialogTitle>
            <DialogDescription id={descriptionId} className={subtitle ? 'truncate text-[11.5px] text-[var(--text-secondary)]' : 'sr-only'}>
              {subtitle || 'Expanded reader view'}
            </DialogDescription>
          </div>

          {actions && <div className="col-span-2 flex min-w-0 items-center justify-end gap-2 overflow-x-auto sm:col-span-1">{actions}</div>}
        </div>

        {/* Internally scrolling reader body */}
        <div className="mark-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
          {children}
        </div>
      </DialogContent>
    </Dialog>,
    document.body
  );
};
