/**
 * Mark motion tokens — measured live on mark.com/chat (2026-12-11) by
 * intercepting the page's Web Animations (element.animate timings/keyframes).
 *
 * The premium feel is not any single animation; it is:
 *  1. ONE shared scene clock: home collapse, tab switch, rail/chat/composer
 *     shifts all run 200ms on the same custom ease, in lockstep.
 *  2. Custom linear() easings (spring-derived curves), never stock ease-out.
 *  3. Asymmetry: slow gentle exits are replaced by fast settled entrances
 *     (placeholder exit 700ms vs enter 240ms; overlay enter overshoots 320ms,
 *     exit is a flat 200ms ease-in).
 *  4. Blur is a depth cue, not decoration: text swaps blur out/in (2-4px),
 *     overlays blur the scene behind them. Surfaces themselves stay flat.
 *  5. Opacity-only bubble entrances (500ms) — no scale/y overshoot theatrics.
 */
import type { Transition, Variants } from 'framer-motion';

/** Exact measured 200ms scene curve (home collapse / tab wipe), as CSS linear(). */
export const EASE_SCENE_CSS =
  'linear(0 0%, 0.009 3.125%, 0.0333 6.25%, 0.0693 9.375%, 0.1138 12.5%, 0.1643 15.625%, 0.2186 18.75%, 0.2749 21.875%, 0.332 25%, 0.3886 28.125%, 0.4438 31.25%, 0.497 34.375%, 0.5477 37.5%, 0.5955 40.625%, 0.6402 43.75%, 0.6817 46.875%, 0.72 50%, 0.755 53.125%, 0.7869 56.25%, 0.8157 59.375%, 0.8416 62.5%, 0.8648 65.625%, 0.8855 68.75%, 0.9037 71.875%, 0.9198 75%, 0.9339 78.125%, 0.9461 81.25%, 0.9567 84.375%, 0.9658 87.5%, 0.9736 90.625%, 0.9801 93.75%, 0.9857 96.875%, 1 100%)';

/** Cubic-bezier fit of the 200ms scene curve for framer-motion. */
export const EASE_SCENE: [number, number, number, number] = [0.25, 0.1, 0.35, 0.9];
/** Composer placeholder / send-button entrance: 240ms. */
export const EASE_ENTER: [number, number, number, number] = [0.4, 0, 0.2, 1];
/** Overlay entrance (search pill, dialogs, menus): 320ms, slight overshoot, 70ms delay measured. */
export const EASE_OVERLAY_IN: [number, number, number, number] = [0.2, 0.9, 0.25, 1.1];
/** Overlay exit: 200ms flat ease-in, no overshoot. */
export const EASE_OVERLAY_OUT: [number, number, number, number] = [0.5, 0, 0.9, 0.4];
/** Agent bubble entrance: 500ms opacity-only on a spring-derived curve. */
export const EASE_BUBBLE: [number, number, number, number] = [0.16, 0.9, 0.24, 1.06];
/** Panel reveal (home cards landing in place): 450ms ease-out with blur. */
export const EASE_PANEL: [number, number, number, number] = [0.22, 1, 0.36, 1];

export const DUR = {
  scene: 0.2,
  press: 0.12,
  enter: 0.24,
  overlayIn: 0.32,
  overlayOut: 0.2,
  bubble: 0.5,
  replyHandoff: 0.12,
  panel: 0.45,
  narration: 0.467,
  receipt: 0.2,
  placeholderOut: 0.7,
} as const;

/** Shared-clock scene transition (rail + chat + composer + tab pill). */
export const sceneTransition = (extra?: Partial<Transition>): Transition => ({
  duration: DUR.scene,
  ease: EASE_SCENE,
  ...extra,
});

/** Overlay entrance used by dialogs, menus and the search pill. */
export const overlayInTransition = (delay = 0): Transition => ({
  duration: DUR.overlayIn,
  delay,
  ease: EASE_OVERLAY_IN,
});

export const overlayOutTransition: Transition = {
  duration: DUR.overlayOut,
  ease: EASE_OVERLAY_OUT,
};

/** User/agent bubble entrance: 400/500ms opacity, with the shared scene ease. */
export const bubbleTransition = (isUser: boolean): Transition =>
  sceneTransition({ duration: isUser ? 0.4 : DUR.bubble });

/** Text swap (narration pill, action-button labels): blur-out/in, asymmetric. */
export const textSwapVariants: Variants = {
  initial: { opacity: 0, y: 6, filter: 'blur(4px)' },
  animate: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { duration: 0.28, ease: EASE_ENTER } },
  exit: { opacity: 0, y: -4, filter: 'blur(2px)', transition: { duration: 0.18, ease: EASE_ENTER } },
};

/** Flat overlay panel (dialog/menu/popover): overshoot-blur settle in, flat fade out. */
export const overlayPanelVariants: Variants = {
  initial: { opacity: 0, scale: 0.97, y: 8, filter: 'blur(4px)' },
  animate: { opacity: 1, scale: 1, y: 0, filter: 'blur(0px)', transition: overlayInTransition(0.05) },
  exit: { opacity: 0, scale: 0.99, filter: 'blur(2px)', transition: overlayOutTransition },
};

/** Read-receipt / dots crossfade: 200ms ease-out blur swap. */
export const receiptVariants: Variants = {
  initial: { opacity: 0, filter: 'blur(4px)' },
  animate: { opacity: 1, filter: 'blur(0px)', transition: { duration: DUR.receipt, ease: 'easeOut' } },
  exit: { opacity: 0, filter: 'blur(4px)', transition: { duration: DUR.receipt, ease: 'easeOut' } },
};
