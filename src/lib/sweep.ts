import { flushSync } from 'react-dom';
import { sweepPage, type SweepFrom } from '@/components/liquid-glass/glass-sweep';

/**
 * Performs a UI view or route change inside Liquid Glass `sweepPage`,
 * falling back cleanly to running `change()` directly when WebGL/View Transitions
 * are inactive (reduced motion, headless capture, or nested sweep).
 */
export function runWithSweep(
  change: () => void,
  opts?: { x?: number; y?: number; keep?: Element | null; from?: SweepFrom }
): void {
  const canQuery = typeof window !== 'undefined';
  const x = opts?.x ?? (canQuery ? window.innerWidth / 2 : 0);
  const y = opts?.y ?? 32;

  const played = sweepPage({
    at: { x, y },
    keep: opts?.keep ?? undefined,
    from: opts?.from ?? 'center',
    work: Promise.resolve(),
    change: () => flushSync(change),
  });

  if (!played) {
    change();
  }
}
