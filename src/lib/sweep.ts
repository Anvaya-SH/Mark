/**
 * View-change helper. Mark switches views with a flat 200ms scene slide
 * (see src/lib/motion.ts), so Mark no longer runs a WebGL sweep: changes
 * apply immediately and CSS/framer scene transitions carry the motion.
 */
export type SweepFrom = 'center' | 'top' | 'bottom' | 'left' | 'right';

export function runWithSweep(
  change: () => void,
  _opts?: { x?: number; y?: number; keep?: Element | null; from?: SweepFrom }
): void {
  change();
}
