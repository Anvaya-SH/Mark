import { describe, expect, it } from 'vitest';
import {
  BrowserChallengeHandoffs,
  classifyBrowserChallenge,
  inspectBrowserChallenge,
  type BrowserChallengeEvidence,
  type ChallengePage,
} from '../server/browserChallenge';

const evidence = (partial: Partial<BrowserChallengeEvidence> = {}): BrowserChallengeEvidence => ({
  title: '', text: '', visibleFrames: [], visibleWidgets: [], ...partial,
});
const pageFor = (value: BrowserChallengeEvidence): ChallengePage => ({
  evaluate: async <T>() => value as T,
});

describe('browser challenge detection', () => {
  it('detects verification prompts and visible challenge frames/widgets', () => {
    expect(classifyBrowserChallenge(evidence({ text: "I'm not a robot" })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Verify you are human to continue' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Checking your browser before accessing this site' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ visibleFrames: [{ src: 'https://www.google.com/recaptcha/api2/anchor', title: '', name: '' }] })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ visibleFrames: [{ src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x', title: '', name: '' }] })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ visibleWidgets: ['h-captcha'] })).state).toBe('challenge');
  });

  it('does not flag ordinary mentions, unrelated frames, or invisible recaptcha', () => {
    expect(classifyBrowserChallenge(evidence({ text: 'Our website uses CAPTCHA to protect your account.' })).state).toBe('clear');
    expect(classifyBrowserChallenge(evidence({ visibleFrames: [{ src: 'https://example.com/recaptcha-guide', title: 'Video', name: '' }] })).state).toBe('clear');
    expect(classifyBrowserChallenge(evidence({ visibleFrames: [{ src: 'https://www.google.com/recaptcha/api2/anchor?size=invisible&k=x', title: 'reCAPTCHA', name: '' }] })).state).toBe('clear');
  });

  it('treats an inspection failure as unknown, not clear', async () => {
    const page: ChallengePage = { evaluate: async () => { throw new Error('navigating'); } };
    expect(await inspectBrowserChallenge(page)).toEqual({ state: 'unknown' });
  });

  it('does not flag long-form prose that only mentions generic verification wording', () => {
    const longProse = `${'This long article explains everyday web security and browsing habits in detail. '.repeat(60)}It mentions in passing that some sites show a security verification check, and that a human verification required flow can frustrate readers.`;
    expect(longProse.length).toBeGreaterThan(2500);
    expect(classifyBrowserChallenge(evidence({ text: longProse }))).toEqual({ state: 'clear' });
  });

  it('still flags short verification pages, explicit prompts, and visible widgets on long pages', () => {
    expect(classifyBrowserChallenge(evidence({ text: 'Security verification check' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Human verification required' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'I am not a robot' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Are you a robot?' })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: 'Unusual traffic from your computer network' })).state).toBe('challenge');

    const longProse = 'This long article explains everyday web security and browsing habits in detail. '.repeat(60);
    expect(longProse.length).toBeGreaterThan(2500);
    expect(classifyBrowserChallenge(evidence({ text: `${longProse} I'm not a robot` })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: `${longProse} Verify you are human to continue` })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: `${longProse} Checking your browser before accessing this site` })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({
      text: longProse,
      visibleFrames: [{ src: 'https://www.google.com/recaptcha/api2/anchor', title: '', name: '' }],
    })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({
      text: longProse,
      visibleFrames: [{ src: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x', title: '', name: '' }],
    })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: longProse, visibleWidgets: ['cf-turnstile'] })).state).toBe('challenge');
    expect(classifyBrowserChallenge(evidence({ text: longProse, visibleWidgets: ['g-recaptcha'] })).state).toBe('challenge');
  });

  it('recovers when inspection hits a transient destroyed execution context', async () => {
    let clearCalls = 0;
    const settling: ChallengePage = {
      evaluate: async <T>() => {
        clearCalls += 1;
        if (clearCalls === 1) throw new Error('Execution context was destroyed, most likely because of a navigation.');
        return evidence() as T;
      },
    };
    expect(await inspectBrowserChallenge(settling)).toEqual({ state: 'clear' });
    expect(clearCalls).toBe(2);

    let challengeCalls = 0;
    const settlingOntoChallenge: ChallengePage = {
      evaluate: async <T>() => {
        challengeCalls += 1;
        if (challengeCalls < 3) throw new Error('Execution context was destroyed, most likely because of a navigation.');
        return evidence({ text: "I'm not a robot" }) as T;
      },
    };
    expect(await inspectBrowserChallenge(settlingOntoChallenge)).toEqual({ state: 'challenge', reason: 'verification-text' });
    expect(challengeCalls).toBe(3);
  });

  it('retries transient navigation errors but returns unknown for persistent or non-navigation failures', async () => {
    let transientCalls = 0;
    const alwaysTransient: ChallengePage = {
      evaluate: async () => { transientCalls += 1; throw new Error('Cannot find context with specified id'); },
    };
    expect(await inspectBrowserChallenge(alwaysTransient)).toEqual({ state: 'unknown' });
    expect(transientCalls).toBe(3);

    let navigatingCalls = 0;
    const navigating: ChallengePage = {
      evaluate: async () => { navigatingCalls += 1; throw new Error('navigating'); },
    };
    expect(await inspectBrowserChallenge(navigating)).toEqual({ state: 'unknown' });
    expect(navigatingCalls).toBe(1);
  });
});

describe('explicit user handoff', () => {
  it('pauses per target until a user resumes and the challenge has cleared', async () => {
    const handoffs = new BrowserChallengeHandoffs();
    const clear = pageFor(evidence());
    const blocked = pageFor(evidence({ text: 'Verify you are human' }));
    expect(await handoffs.guard('a', blocked)).toMatchObject({ allowed: false, reason: 'challenge' });
    expect(await handoffs.guard('a', clear)).toMatchObject({ allowed: false, reason: 'awaiting-user' });
    expect(await handoffs.guard('b', clear)).toEqual({ allowed: true });
    expect(await handoffs.resume('a', blocked)).toMatchObject({ allowed: false, reason: 'challenge' });
    expect(await handoffs.resume('a', clear)).toEqual({ allowed: true });
    expect(await handoffs.guard('a', clear)).toEqual({ allowed: true });
  });

  it('keeps the handoff paused if resume cannot inspect the page', async () => {
    const handoffs = new BrowserChallengeHandoffs();
    const failed: ChallengePage = { evaluate: async () => { throw new Error('navigating'); } };
    expect(await handoffs.guard('a', failed)).toMatchObject({ allowed: false, reason: 'inspection-unavailable' });
    expect(await handoffs.resume('a', failed)).toMatchObject({ allowed: false, reason: 'inspection-unavailable' });
    expect(await handoffs.guard('a', pageFor(evidence()))).toMatchObject({ allowed: false, reason: 'awaiting-user' });
    handoffs.forget('a');
    expect(await handoffs.guard('a', pageFor(evidence()))).toEqual({ allowed: true });
  });
});
