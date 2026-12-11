import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { Minimize2 } from 'lucide-react';
import { Squircle } from '../Squircle';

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
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const modal = (
    <AnimatePresence>
      {open && (
        <motion.div
          key="hark-reader-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.18, ease: 'easeOut' } }}
          transition={{ duration: 0.24, ease: [0.2, 0.9, 0.3, 1.08] }}
          className="fixed inset-0 z-[200] flex flex-col bg-[rgba(0,0,0,0.28)] backdrop-blur-md"
          onClick={onClose}
          data-testid={testId}
        >
          {/* Exact Hark full-width overlay-top-bar (88px tall, 48x48 circular Minimize left, title center, actions right) */}
          <div
            data-testid="overlay-top-bar"
            onClick={(e) => e.stopPropagation()}
            className="mx-auto flex h-[88px] w-full shrink-0 items-center justify-between px-5"
          >
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              data-testid={`${testId}-close`}
              className="glass-regular modeT press-scale hover-wash flex h-[48px] w-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] cursor-pointer"
            >
              <Minimize2 className="h-[18px] w-[18px]" />
            </button>

            <div className="min-w-0 px-4 text-center">
              <div className="truncate text-[14.5px] font-medium tracking-[-0.014em] text-[var(--text-primary)] drop-shadow-xs">
                {topLabel}
              </div>
              {subtitle && (
                <div className="truncate text-[11.5px] text-[var(--text-secondary)]">{subtitle}</div>
              )}
            </div>

            <div className="flex min-w-[48px] items-center justify-end gap-2">{actions}</div>
          </div>

          {/* Centered Squircle Reader Card */}
          <div className="flex flex-1 min-h-0 items-start justify-center px-4 pb-8 pt-1">
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 8, transition: { duration: 0.16, ease: 'easeOut' } }}
              transition={{ type: 'spring', stiffness: 420, damping: 28 }}
              onClick={(e) => e.stopPropagation()}
              className={`w-full ${maxWidthClass} max-h-full flex flex-col`}
            >
              <Squircle radius={26} className="glass-solid modeT flex max-h-[calc(100vh-124px)] flex-col shadow-2xl">
                {children}
              </Squircle>
            </motion.div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (typeof document === 'undefined') return modal;
  return createPortal(modal, document.body);
};
