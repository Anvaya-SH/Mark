import {
  BrowserChallengeHandoffs,
  CHALLENGE_UNKNOWN_MESSAGE,
  type BrowserHandoffResult,
} from './browserChallenge.ts';
import { markTabId } from './markBrowser.ts';

const handoffs = new BrowserChallengeHandoffs();
const observed = new WeakSet<object>();

const UNAVAILABLE: BrowserHandoffResult = {
  allowed: false,
  reason: 'inspection-unavailable',
  message: CHALLENGE_UNKNOWN_MESSAGE,
};

/** Stable tab id for a real page object; null for missing/invalid pages. */
function usableTabId(page: any): string | null {
  if (!page || (typeof page !== 'object' && typeof page !== 'function')) return null;
  return markTabId(page) || null;
}

function isClosedPage(page: any): boolean {
  try {
    return typeof page?.isClosed === 'function' ? !!page.isClosed() : false;
  } catch {
    return true;
  }
}

export function markPagePaused(page: any): boolean {
  const id = usableTabId(page);
  return id ? handoffs.isPaused(id) : false;
}

export function guardMarkPage(page: any): Promise<BrowserHandoffResult> {
  const id = usableTabId(page);
  // Fail closed without registering state: an absent or already-closed page
  // can never be inspected, and must not poison a shared id or leak a
  // permanently-paused entry (its close event will never fire).
  if (!id || isClosedPage(page)) return Promise.resolve(UNAVAILABLE);
  if (!observed.has(page)) {
    observed.add(page);
    try {
      // Observation is best-effort cleanup only — a page-like object without
      // .once() (or whose .once throws) must not break the guard itself.
      if (typeof page.once === 'function') {
        page.once('close', () => handoffs.forget(id));
      }
    } catch {
      // best-effort tracking only; guard() still tracks pause state by id
    }
  }
  return handoffs.guard(id, page);
}

export function resumeMarkPage(page: any): Promise<BrowserHandoffResult> {
  const id = usableTabId(page);
  if (!id || isClosedPage(page)) return Promise.resolve(UNAVAILABLE);
  return handoffs.resume(id, page);
}
