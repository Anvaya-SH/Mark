import React from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { AlertTriangle, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { Squircle } from './Squircle';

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
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-md p-4"
          data-testid="host-control-confirm-modal"
          onClick={onCancel}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: 8 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[440px]"
          >
            <Squircle radius={24} className="glass-solid modeT p-6 shadow-2xl">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-400">
                    <ShieldAlert className="h-5 w-5" />
                  </div>
                  <div>
                    <h3 className="text-[16px] font-semibold text-[var(--text-primary)]">
                      Enable Full Host Computer Control?
                    </h3>
                    <p className="text-[12px] text-[var(--text-secondary)]">
                      High-privilege desktop automation permission
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onCancel}
                  aria-label="Close confirmation"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="mt-4 rounded-2xl border border-amber-500/25 bg-amber-500/10 p-3.5 text-[13px] leading-relaxed text-[var(--text-primary)]">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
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

              <div className="mt-5 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  onClick={onCancel}
                  data-testid="host-control-cancel-btn"
                  className="rounded-full bg-[var(--fill-tertiary)] px-4 py-2 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                >
                  Keep Off
                </button>
                <button
                  type="button"
                  onClick={onConfirm}
                  data-testid="host-control-confirm-btn"
                  className="inline-flex items-center gap-1.5 rounded-full bg-amber-500 px-4 py-2 text-[13px] font-semibold text-black hover:opacity-90 cursor-pointer"
                >
                  <ShieldCheck className="h-4 w-4" />
                  <span>Allow Host Control</span>
                </button>
              </div>
            </Squircle>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
