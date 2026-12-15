import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export const TRANSCRIPT_BOTTOM_MARGIN = 24;
const FOLLOW_TIME_MS = 50;

export function isWithinBottomMargin(scrollTop: number, maxTop: number, margin: number = TRANSCRIPT_BOTTOM_MARGIN): boolean {
  return maxTop - scrollTop <= margin;
}

/**
 * Follow-state after a scroll/resize reading. Pure so the anchoring rules can
 * be tested without a DOM:
 * - No movement (ResizeObserver growth/shrink or a browser clamp reading):
 *   keep the previous state, so streaming growth alone can neither drop a
 *   follower nor hijack a reader who scrolled up.
 * - Any upward movement unfollows, however small.
 * - Downward movement follows only once within TRANSCRIPT_BOTTOM_MARGIN
 *   of the bottom.
 */
export function nextTranscriptFollowing({
  following,
  top,
  previousTop,
  maxTop,
  margin = TRANSCRIPT_BOTTOM_MARGIN,
}: {
  following: boolean;
  top: number;
  previousTop: number;
  maxTop: number;
  margin?: number;
}): boolean {
  if (top === previousTop) return following;
  if (top < previousTop) return false;
  return isWithinBottomMargin(top, maxTop, margin);
}

export function useTranscriptScroll(historyLength: number | null, reduceMotion: boolean) {
  const listRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const instant = useRef(reduceMotion);
  const loadedHistory = useRef(false);
  const controls = useRef<{
    follow: () => void;
    settle: () => void;
    reveal: (message: HTMLElement) => void;
  } | null>(null);

  // ChatView is keyed by conversation. Only its own viewport can be followed.
  useLayoutEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!list || !content) return;

    let disposed = false;
    let following = true;
    // A smooth reveal drives scroll itself; scroll readings during it must
    // not flip follow-state (or start the follow animation) mid-reveal.
    let revealing = false;
    let revealTargetTop = 0;
    let touchStartY: number | null = null;
    let frame: number | null = null;
    let lastFrameTime = 0;
    let lastWrittenTop = list.scrollTop;
    const bottom = () => Math.max(0, list.scrollHeight - list.clientHeight);
    const writeTop = (top: number) => {
      list.scrollTop = top;
      lastWrittenTop = list.scrollTop;
    };
    const stop = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
    // User gesture intent beats a pending follow frame that no scroll event
    // has caught up with yet (trackpad/wheel-up during streaming).
    const releaseToUser = () => {
      revealing = false;
      if (!following) return;
      following = false;
      setAtBottom(false);
      stop();
    };
    const settle = () => {
      revealing = false;
      stop();
      const maxTop = bottom();
      if (following && list.scrollTop < maxTop) writeTop(maxTop);
    };
    const readScroll = () => {
      if (disposed) return;
      const maxTop = bottom();
      const top = list.scrollTop;
      // Ignore our own scroll events and the browser clamping after a shrink.
      const previousTop = Math.min(lastWrittenTop, maxTop);
      lastWrittenTop = top;
      if (revealing) {
        if (Math.abs(top - revealTargetTop) <= 1) revealing = false;
        return;
      }
      const next = nextTranscriptFollowing({ following, top, previousTop, maxTop });
      if (next !== following) {
        following = next;
        setAtBottom(next);
      }
      if (!following) stop();
    };
    const advance = (time: number) => {
      frame = null;
      if (disposed) return;
      readScroll();
      if (!following || revealing) return;

      const maxTop = bottom();
      const distance = maxTop - list.scrollTop;
      if (distance <= 0) return;
      // Ease toward the latest position without resetting on each streamed line.
      const elapsed = Math.max(0, Math.min(32, time - lastFrameTime));
      const step = Math.ceil(distance * (1 - Math.exp(-elapsed / FOLLOW_TIME_MS)));
      writeTop(list.scrollTop + Math.max(1, step));
      lastFrameTime = time;
      if (maxTop - lastWrittenTop > 1) frame = requestAnimationFrame(advance);
    };
    const schedule = () => {
      if (!following || revealing) return;
      if (instant.current) {
        settle();
      } else if (frame === null && list.scrollTop < bottom()) {
        lastFrameTime = performance.now();
        frame = requestAnimationFrame(advance);
      }
    };
    const myControls = {
      follow() {
        revealing = false;
        following = true;
        lastWrittenTop = list.scrollTop;
        setAtBottom(true);
        schedule();
      },
      settle,
      reveal(message: HTMLElement) {
        const viewport = list.getBoundingClientRect();
        const row = message.getBoundingClientRect();
        const center = list.scrollTop + row.top - viewport.top - (viewport.height - row.height) / 2;
        const maxTop = bottom();
        const target = Math.max(0, Math.min(maxTop, center));
        if (Math.abs(target - list.scrollTop) <= 1) return;
        stop();
        revealing = !instant.current;
        revealTargetTop = target;
        following = target === maxTop;
        setAtBottom(following);
        if (instant.current) writeTop(target);
        else list.scrollTo({ top: target, behavior: 'smooth' });
      },
    };
    controls.current = myControls;
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) releaseToUser();
    };
    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      // Finger moving down scrolls toward older messages: user takes over.
      if (touchStartY !== null && y !== undefined && y - touchStartY > 8) releaseToUser();
    };
    const onTouchEnd = () => {
      touchStartY = null;
    };
    const onScrollEnd = () => {
      revealing = false;
    };
    list.addEventListener('scroll', readScroll, { passive: true });
    list.addEventListener('wheel', onWheel, { passive: true });
    list.addEventListener('touchstart', onTouchStart, { passive: true });
    list.addEventListener('touchmove', onTouchMove, { passive: true });
    list.addEventListener('touchend', onTouchEnd, { passive: true });
    list.addEventListener('touchcancel', onTouchEnd, { passive: true });
    list.addEventListener('scrollend', onScrollEnd, { passive: true });
    // Streaming growth fires the observer many times per frame; coalesce
    // the layout reads (scrollHeight/scrollTop) into one per animation
    // frame instead of a forced layout per callback.
    let roFrame: number | null = null;
    const observer = new ResizeObserver(() => {
      if (roFrame !== null) return;
      roFrame = requestAnimationFrame(() => {
        roFrame = null;
        readScroll();
        schedule();
      });
    });
    observer.observe(content);
    observer.observe(list);

    return () => {
      disposed = true;
      stop();
      if (roFrame !== null) cancelAnimationFrame(roFrame);
      observer.disconnect();
      list.removeEventListener('scroll', readScroll);
      list.removeEventListener('wheel', onWheel);
      list.removeEventListener('touchstart', onTouchStart);
      list.removeEventListener('touchmove', onTouchMove);
      list.removeEventListener('touchend', onTouchEnd);
      list.removeEventListener('touchcancel', onTouchEnd);
      list.removeEventListener('scrollend', onScrollEnd);
      // Only clear controls this effect instance installed (StrictMode
      // remount installs a fresh set before/after this cleanup).
      if (controls.current === myControls) controls.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    instant.current = reduceMotion;
    if (reduceMotion) controls.current?.settle();
  }, [reduceMotion]);

  useLayoutEffect(() => {
    if (loadedHistory.current || historyLength === null) return;
    loadedHistory.current = true;
    controls.current?.settle();
  }, [historyLength]);

  return {
    listRef,
    contentRef,
    atBottom,
    followLatest: useCallback(() => controls.current?.follow(), []),
    revealMessage: useCallback((message: HTMLElement) => controls.current?.reveal(message), []),
  };
}
