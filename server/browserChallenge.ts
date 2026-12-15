/** Evidence is deliberately limited to visible page content and frame metadata. */
export interface BrowserChallengeEvidence {
  title: string;
  text: string;
  visibleFrames: Array<{ src: string; title: string; name: string }>;
  visibleWidgets: string[];
}

export type BrowserChallengeInspection =
  | { state: 'clear' }
  | { state: 'challenge'; reason: 'verification-text' | 'challenge-frame' | 'challenge-widget' }
  | { state: 'unknown' };

// Explicit robot/human prompts are always a challenge, however long the page.
// The weaker "security/human verification required/check" phrasing only counts
// on short/interstitial-style pages: on long-form prose (>2500 chars) with no
// explicit prompt and no visible challenge frame/widget it is an incidental
// mention, not a gate. Real CAPTCHAs are never bypassed by this refinement.
const STRONG_VERIFICATION_TEXT = /\bi(?: am|'m|’m) not a robot\b|\byou(?: are|’re|'re) not a robot\b|\bare you (?:a robot|a human|human)\b|verify (?:that )?you(?: are|’re|'re) (?:a )?human|confirm (?:that )?you(?: are|’re|'re) (?:a )?human|prove (?:that )?you(?: are|’re|'re) (?:a )?human|checking your browser before accessing|unusual traffic from your computer network|complete (?:the |this )?(?:security )?(?:check|verification)(?: to (?:continue|proceed))?/i;
const WEAK_VERIFICATION_TEXT = /(?:security|human) verification (?:is )?(?:required|check)/i;

/** Match challenge prompts, not mentions of CAPTCHAs or hidden widget scripts. */
export function classifyBrowserChallenge(evidence: BrowserChallengeEvidence): BrowserChallengeInspection {
  const text = `${evidence.title}\n${evidence.text}`.toLowerCase();
  if (STRONG_VERIFICATION_TEXT.test(text)) {
    return { state: 'challenge', reason: 'verification-text' };
  }
  if (text.length <= 2500 && WEAK_VERIFICATION_TEXT.test(text)) {
    return { state: 'challenge', reason: 'verification-text' };
  }
  // Cloudflare managed interstitials: the document title is exactly
  // "Just a moment..." on a near-empty page before any widget frame
  // exists. Title-only + short body avoids flagging long articles that
  // merely mention the phrase.
  if (/^just a moment[.…]*$/i.test(evidence.title.trim()) && text.length <= 2500) {
    return { state: 'challenge', reason: 'verification-text' };
  }
  if (evidence.visibleFrames.some(({ src, title, name }) => {
    const metadata = `${src} ${title} ${name}`.toLowerCase();
    if (/[?&]size=invisible(?:&|\s|$)/.test(metadata)) return false;
    return /(?:google\.com|recaptcha\.net)\/recaptcha\/|hcaptcha\.com\/captcha|challenges\.cloudflare\.com\/|gstatic\.com\/recaptcha\/|funcaptcha\.com\/|arkoselabs\.com\/|(?:^|\s)(?:recaptcha|hcaptcha|turnstile)(?:\s|$)/.test(metadata);
  })) return { state: 'challenge', reason: 'challenge-frame' };
  if (evidence.visibleWidgets.some((name) => /^(?:cf-turnstile|g-recaptcha|h-captcha)$/.test(name.trim().toLowerCase()))) {
    return { state: 'challenge', reason: 'challenge-widget' };
  }
  return { state: 'clear' };
}

/** Playwright page/compatible interface; no page text is returned to the caller. */
export interface ChallengePage {
  evaluate<T>(fn: () => T): Promise<T>;
}

const TRANSIENT_NAVIGATION_ERROR = /execution context was destroyed|cannot find context|most likely because of a navigation/i;

function isTransientNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return TRANSIENT_NAVIGATION_ERROR.test(message);
}

export async function inspectBrowserChallenge(page: ChallengePage): Promise<BrowserChallengeInspection> {
  const collectEvidence = () => {
    const visible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 30 || rect.height < 30) return false;
      for (let node: Element | null = el; node; node = node.parentElement) {
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      }
      return true;
    };
    return {
      title: document.title || '',
      text: (document.body?.innerText || '').slice(0, 20000),
      visibleFrames: Array.from(document.querySelectorAll('iframe')).filter(visible).map((frame) => ({
        src: frame.getAttribute('src') || '',
        title: frame.getAttribute('title') || '',
        name: frame.getAttribute('name') || '',
      })),
      visibleWidgets: Array.from(document.querySelectorAll('.cf-turnstile, .g-recaptcha, .h-captcha')).filter(visible)
        .filter((el) => el.getAttribute('data-size') !== 'invisible')
        .flatMap((el) => ['cf-turnstile', 'g-recaptcha', 'h-captcha'].filter((name) => el.classList.contains(name))),
    };
  };
  // A navigation can destroy the execution context mid-inspect; retry those
  // transient failures briefly instead of pausing on a since-settled page.
  // Any other (or persistent) failure stays 'unknown' -- never treated clear.
  for (let attempt = 0; ; attempt++) {
    try {
      const evidence = await page.evaluate(collectEvidence);
      return classifyBrowserChallenge(evidence);
    } catch (error) {
      if (!isTransientNavigationError(error) || attempt >= 2) return { state: 'unknown' };
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
    }
  }
}

export const CHALLENGE_HANDOFF_MESSAGE =
  'Browser verification needs your attention. Complete it in the browser, then explicitly resume the agent. Do not share verification codes with the agent.';
export const CHALLENGE_UNKNOWN_MESSAGE =
  'Could not inspect the browser page for verification. Automation is paused; check the page and explicitly resume.';

export type BrowserHandoffResult =
  | { allowed: true }
  | { allowed: false; reason: 'challenge' | 'inspection-unavailable' | 'awaiting-user'; message: string };

/**
 * The caller must use a stable browser target ID, not a Playwright Page object,
 * because connections can be recreated. Only a user-initiated endpoint should
 * call resume(). User input and screenshots must remain available while paused.
 */
export class BrowserChallengeHandoffs {
  private readonly paused = new Set<string>();

  isPaused(targetId: string): boolean {
    return this.paused.has(targetId);
  }

  async guard(targetId: string, page: ChallengePage): Promise<BrowserHandoffResult> {
    if (this.paused.has(targetId)) {
      return { allowed: false, reason: 'awaiting-user', message: CHALLENGE_HANDOFF_MESSAGE };
    }
    return this.inspectAndPause(targetId, page);
  }

  async resume(targetId: string, page: ChallengePage): Promise<BrowserHandoffResult> {
    const result = await this.inspectAndPause(targetId, page);
    if (result.allowed) this.paused.delete(targetId);
    return result;
  }

  /** Remove state only when the browser target is permanently closed. */
  forget(targetId: string): void {
    this.paused.delete(targetId);
  }

  private async inspectAndPause(targetId: string, page: ChallengePage): Promise<BrowserHandoffResult> {
    const inspection = await inspectBrowserChallenge(page);
    if (inspection.state === 'clear') return { allowed: true };
    this.paused.add(targetId);
    return inspection.state === 'challenge'
      ? { allowed: false, reason: 'challenge', message: CHALLENGE_HANDOFF_MESSAGE }
      : { allowed: false, reason: 'inspection-unavailable', message: CHALLENGE_UNKNOWN_MESSAGE };
  }
}
