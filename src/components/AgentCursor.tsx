import React from 'react';
import { useReducedMotionPreference } from '../lib/perf';
import { EASE_SCENE } from '../lib/motion';

/**
 * The agent's visible cursor in browser previews (Antigravity-style):
 * a refined macOS-style pointer that glides between reported positions
 * (600ms so 700ms polls read as one continuous move), pops on physical
 * press, and pulses a ring. The tip sits exactly on the reported point.
 *
 * Size: 15px box (22px before, -31.8% linear). Tip is the path's first
 * point (6.5, 2.5) of the 24-unit viewBox, so margins are exactly
 * -(6.5, 2.5) * 15/24 = (-4.0625, -1.5625)px to pin it on the reported
 * point. Stroke is raised 1.1 -> 1.5 units so the outline still renders
 * at ~0.94px (was ~1.01px at 22px) instead of thinning with the glyph.
 *
 * Positioning is transform-only: the outer wrapper fills the preview and
 * is a size container, the inner 15px box translates by
 * calc(fraction * 100cqw/cqh) of it. The glide therefore runs on the
 * compositor — no left/top layout animation, no JS measurement, and
 * resizes re-resolve for free. Browsers without container units fall
 * back to the previous percentage left/top positioning.
 *
 * A non-finite fraction (e.g. a preview reporting height 0, so
 * y / height is Infinity or NaN) hides the cursor instead of pinning
 * it to the top-left corner over the wrong spot; finite out-of-range
 * fractions clamp to the nearest edge. Reduced motion (OS setting or
 * the low perf tier, via useReducedMotionPreference) removes the
 * glide, the press pop and the pulse ring.
 */

/** Glide duration in ms — under the ~700ms preview poll so moves read continuous. */
export const AGENT_CURSOR_GLIDE_MS = 600;
/** Cursor box size in px. */
export const AGENT_CURSOR_SIZE_PX = 15;
/** SVG tip offset in px at 15px: (6.5, 2.5) * 15/24. Margins cancel it. */
export const AGENT_CURSOR_TIP_X_PX = 4.0625;
export const AGENT_CURSOR_TIP_Y_PX = 1.5625;

const SCENE_EASE_CSS = `cubic-bezier(${EASE_SCENE.join(', ')})`;

/**
 * Validate a viewport fraction: finite numbers clamp into [0, 1];
 * anything else (NaN, ±Infinity, non-numbers from untrusted metadata)
 * returns null so the caller hides the cursor.
 */
export function clampCursorFraction(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.min(1, Math.max(0, value));
}

let containerUnitsSupported: boolean | null = null;
function supportsContainerUnits(): boolean {
  if (containerUnitsSupported === null) {
    try {
      containerUnitsSupported =
        typeof CSS === 'undefined' ||
        typeof CSS.supports !== 'function' ||
        CSS.supports('width: 1cqw');
    } catch {
      // A throwing CSS.supports must not crash the preview render; the
      // percentage left/top fallback path positions identically.
      containerUnitsSupported = false;
    }
  }
  return containerUnitsSupported;
}

export function AgentCursorArrow({
  fx,
  fy,
  pressedAt,
  testId = 'agent-cursor',
}: {
  /** Cursor position as viewport fractions (0..1). */
  fx: number;
  fy: number;
  /** Epoch ms of last physical press; pop + ring replay when this changes. */
  pressedAt?: number | null;
  testId?: string;
}) {
  const reduceMotion = useReducedMotionPreference();
  const cx = clampCursorFraction(fx);
  const cy = clampCursorFraction(fy);
  // Target gone or unusable (zero-size preview, NaN metadata): hide
  // rather than draw at 0,0 where the agent is not pointing.
  if (cx === null || cy === null) return null;

  const pressKey =
    typeof pressedAt === 'number' && Number.isFinite(pressedAt) && pressedAt > 0
      ? pressedAt
      : null;
  const showPressFx = pressKey !== null && !reduceMotion;
  const useCqw = supportsContainerUnits();
  const glide = `transform ${AGENT_CURSOR_GLIDE_MS}ms ${SCENE_EASE_CSS}`;

  return (
    <div
      aria-hidden="true"
      data-testid={`${testId}-wrap`}
      className="pointer-events-none absolute inset-0 z-10"
      style={useCqw ? { containerType: 'size' } : undefined}
    >
      <div
        className="absolute size-[15px]"
        style={
          useCqw
            ? {
                top: 0,
                left: 0,
                transform: `translate(calc(${cx} * 100cqw), calc(${cy} * 100cqh))`,
                transition: reduceMotion ? 'none' : glide,
              }
            : {
                left: `${cx * 100}%`,
                top: `${cy * 100}%`,
                transition: reduceMotion
                  ? 'none'
                  : `left ${AGENT_CURSOR_GLIDE_MS}ms ${SCENE_EASE_CSS}, top ${AGENT_CURSOR_GLIDE_MS}ms ${SCENE_EASE_CSS}`,
              }
        }
      >
        {showPressFx ? (
          <span key={pressKey} className="cursor-press-pulse absolute top-0 left-0 size-[15px] rounded-full border-2 border-white/90" />
        ) : null}
        <span
          key={pressKey ?? 0}
          className={showPressFx ? 'cursor-press-pop block size-[15px]' : 'block size-[15px]'}
        >
          <svg
            aria-hidden="true"
            data-testid={testId}
            className="size-[15px] drop-shadow-[0_2px_5px_rgba(0,0,0,0.4)]"
            viewBox="0 0 24 24"
            style={{ marginLeft: -AGENT_CURSOR_TIP_X_PX, marginTop: -AGENT_CURSOR_TIP_Y_PX }}
          >
            <path
              d="M6.5 2.5 L6.5 20 L10.8 16.3 L13.4 22.4 L15.7 21.4 L13.2 15.3 L18.4 15.3 Z"
              fill="white"
              stroke="rgba(0,0,0,0.55)"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      </div>
    </div>
  );
}