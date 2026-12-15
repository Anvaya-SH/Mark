import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  AgentBrowserView,
  AGENT_BROWSER_PREVIEW_STALE_MS,
  agentBrowserProfileLabel,
  agentBrowserVerificationKey,
  isAgentBrowserPreviewStale,
} from '../src/components/AgentBrowserView';
import { HostControlConfirmModal } from '../src/components/ComputerUseModal';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const viewSrc = read('src/components/AgentBrowserView.tsx');
const modalSrc = read('src/components/ComputerUseModal.tsx');
const noop = () => {};
const count = (hay: string, needle: string) => hay.split(needle).length - 1;

const BASE = Date.parse('2026-12-15T12:00:00.000Z');
const frameAt = (ageMs: number) => new Date(BASE - ageMs).toISOString();

describe('stale-frame derivation (>4s honest, never fake Live)', () => {
  it('uses a 4000ms threshold against this view\'s 900/1200ms polls', () => {
    expect(AGENT_BROWSER_PREVIEW_STALE_MS).toBe(4000);
    expect(viewSrc).toContain('compact ? 1200 : 900');
    expect(viewSrc).toContain('nowMs - capturedAtMs > AGENT_BROWSER_PREVIEW_STALE_MS');
  });

  it('is fresh at/under 4s and stale over 4s', () => {
    const p = { connected: true, screenshotBase64: 'AAAA', capturedAt: frameAt(1000) };
    expect(isAgentBrowserPreviewStale(p, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale({ ...p, capturedAt: frameAt(4000) }, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale({ ...p, capturedAt: frameAt(4001) }, BASE)).toBe(true);
    expect(isAgentBrowserPreviewStale({ ...p, capturedAt: frameAt(60_000) }, BASE)).toBe(true);
    // Clock skew (frame timestamped in the future) is not stale.
    expect(isAgentBrowserPreviewStale({ ...p, capturedAt: frameAt(-5000) }, BASE)).toBe(false);
  });

  it('never marks disconnected, frameless, untimestamped, or null previews stale-by-age', () => {
    expect(isAgentBrowserPreviewStale({ connected: false, screenshotBase64: 'AAAA', capturedAt: frameAt(99999) }, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale({ connected: true, screenshotBase64: null, capturedAt: frameAt(99999) }, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale({ connected: true, screenshotBase64: 'AAAA' }, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale({ connected: true, screenshotBase64: 'AAAA', capturedAt: 'not-a-date' }, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale(null, BASE)).toBe(false);
    expect(isAgentBrowserPreviewStale(undefined, BASE)).toBe(false);
  });

  it('gates every "Live" claim and all input on freshness + a displayable frame', () => {
    expect(viewSrc).toContain('const previewStale = Boolean(previewPollError) || frameBroken || isAgentBrowserPreviewStale(preview, Date.now());');
    expect(viewSrc).toContain('const controlEnabled = Boolean(preview?.connected) && hasLiveFrame && !previewStale && !preview?.error;');
    expect(viewSrc).toContain('alt={previewStale ? `Last captured ${browserShortName} viewport (stale)`');
    expect(viewSrc).toContain('alt={stale ? `Last captured ${browserShortName} preview (stale)`');
    expect(viewSrc).toContain("'Preview stale'");
    // Compact must not claim "Agent is browsing" before any frame arrives.
    expect(viewSrc).toContain("!hasLiveFrame ? 'Preview loading'");
    // Degraded (connected + error) pauses too, and URL-Enter never navigates blind.
    expect(viewSrc).toContain('disabled={!controlEnabled}');
    expect(viewSrc).toContain('tabIndex={controlEnabled ? 0 : -1}');
    expect(count(viewSrc, 'if (!controlEnabled) return;')).toBeGreaterThanOrEqual(2);
  });

  it('renders the disconnected viewport inert in static markup (loading/empty state)', () => {
    const html = renderToStaticMarkup(<AgentBrowserView />);
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('is not running yet');
    expect(html).not.toContain('Live Mark Browser viewport');
  });
});

describe('broken-frame honesty (no blank broken-image boxes)', () => {
  it('tracks broken screenshot src in both views and falls back to a placeholder', () => {
    expect(viewSrc).toContain('brokenScreenshotSrc');
    expect(count(viewSrc, 'onError={() => setBrokenScreenshotSrc(screenshotSrc)}')).toBe(2);
    expect(count(viewSrc, 'screenshotSrc && !frameBroken')).toBe(2);
    expect(viewSrc).toContain('Preview frame couldn’t be displayed');
    expect(viewSrc).toContain("'Preview frame couldn’t be displayed — retry above.'");
    expect(viewSrc).toContain("\'Preview frame couldn’t be displayed. Input is paused — retry to recapture.\'");
  });
});

describe('stale/error recovery affordances (role=alert + keyboard-reachable Retry)', () => {
  it('full view: age-stale joins the alert block with a native-button Retry', () => {
    expect(viewSrc).toContain('{(previewStale || (connected && preview?.error)) && (');
    expect(viewSrc).toContain('data-testid="agent-browser-connection-error" role="alert"');
    expect(viewSrc).toContain('data-testid="agent-browser-retry-preview"');
    expect(viewSrc).toContain('Preview stale — the last frame stopped updating (over 4s old).');
    expect(count(viewSrc, 'refresh({ force: true })')).toBeGreaterThanOrEqual(3);
  });

  it('compact Home: connected-stale branch also gets Retry (was text-only)', () => {
    // Disconnected-stale branch + connected-stale branch both render one at a time.
    expect(count(viewSrc, 'data-testid="home-agent-browser-retry"')).toBe(2);
    expect(viewSrc).toContain('data-testid="home-agent-browser-stale" role="alert"');
    expect(viewSrc).toContain('Input is paused until it reconnects.');
  });
});

describe('CAPTCHA attestation resets per challenge (pure key + effect)', () => {
  const challenge = { verificationRequired: true, tabId: 't1', url: 'https://example.com/login' };

  it('keys by tab + URL: same challenge stable, new page/tab differs, cleared is null', () => {
    const key = agentBrowserVerificationKey(challenge);
    expect(key).not.toBeNull();
    expect(agentBrowserVerificationKey({ ...challenge })).toBe(key);
    // New challenge on the SAME tab (URL changed) while flag stayed true: new key.
    expect(agentBrowserVerificationKey({ ...challenge, url: 'https://example.com/checkout' })).not.toBe(key);
    // New challenge on another tab: new key.
    expect(agentBrowserVerificationKey({ ...challenge, tabId: 't2' })).not.toBe(key);
    // Cleared / absent: null (effect resets on the transition too).
    expect(agentBrowserVerificationKey({ ...challenge, verificationRequired: false })).toBeNull();
    expect(agentBrowserVerificationKey(null)).toBeNull();
    expect(agentBrowserVerificationKey(undefined)).toBeNull();
    expect(agentBrowserVerificationKey({ verificationRequired: true })).toBe(agentBrowserVerificationKey({ verificationRequired: true }));
  });

  it('wires the key into the reset effect and keeps Resume explicit-attestation-only', () => {
    expect(viewSrc).toContain('const verificationKey = agentBrowserVerificationKey(preview);');
    expect(viewSrc).toContain('}, [verificationKey]);');
    expect(viewSrc).not.toContain('}, [preview?.tabId, previewVerificationRequired]);');
    expect(viewSrc).toContain('disabled={resuming || !verificationConfirmed || !preview?.tabId}');
    expect(viewSrc).toContain('data-testid="agent-browser-verification-confirm"');
    expect(viewSrc).toContain('I completed the verification myself in this browser.');
    expect(count(viewSrc, 'setVerificationConfirmed(false)')).toBeGreaterThanOrEqual(2);
    expect(viewSrc).toContain('Mark never solves CAPTCHAs');
  });

  it('keeps user input available fresh-for-verification, labelled as completion (not agent control)', () => {
    // Agent automation is paused server-side; the human must be able to click
    // the check in a FRESH frame. The label must say so, not "control".
    expect(viewSrc).toContain('Click, scroll or type to complete the verification yourself.');
    expect(viewSrc).toContain("' · Paused for your verification'");
    expect(viewSrc).toContain("'Only you can interact with this tab right now.'");
    // controlEnabled deliberately does not include verificationRequired.
    expect(viewSrc).toContain('const controlEnabled = Boolean(preview?.connected) && hasLiveFrame && !previewStale && !preview?.error;');
  });
});

describe('isolated-profile labels in every rendered state, both engines', () => {
  it('labels both engines purely', () => {
    expect(agentBrowserProfileLabel()).toContain('dedicated isolated profile');
    expect(agentBrowserProfileLabel()).toContain('separate from your personal browser');
    expect(agentBrowserProfileLabel('chromium-cdp')).toContain('isolated agent profile');
    expect(agentBrowserProfileLabel('chromium-cdp')).toContain('separate from your personal Chrome/Zen');
  });

  it('renders the label in full-mode loading/empty state for both engines', () => {
    for (const engine of [undefined, 'chromium-cdp'] as const) {
      const html = renderToStaticMarkup(<AgentBrowserView browserEngine={engine} />);
      expect(html).toContain('data-testid="agent-browser-profile-label"');
      expect(html).toContain('data-testid="agent-browser-launch"');
    }
    const mark = renderToStaticMarkup(<AgentBrowserView />);
    expect(mark).toContain('dedicated isolated profile');
    const chromium = renderToStaticMarkup(<AgentBrowserView browserEngine="chromium-cdp" />);
    expect(chromium).toContain('isolated agent profile');
    expect(chromium).toContain('separate from your personal Chrome');
  });

  it('keeps the label in compact disconnected + connected branches (source)', () => {
    // Full (1) + compact disconnected (1) + compact connected (1).
    expect(count(viewSrc, 'data-testid="agent-browser-profile-label"')).toBeGreaterThanOrEqual(3);
    expect(viewSrc).toContain('home-agent-browser-disconnected');
    expect(viewSrc).toContain('Browser disconnected');
  });
});

describe('viewport keyboard escape + host-control copy vs gate', () => {
  it('never forwards Tab into the remote page', () => {
    const tabAt = viewSrc.indexOf("e.key === 'Tab'");
    const forwardAt = viewSrc.indexOf("kind: 'key'");
    expect(tabAt).toBeGreaterThan(-1);
    expect(forwardAt).toBeGreaterThan(tabAt);
    expect(viewSrc).toContain('Tab moves host focus out of the viewport');
  });

  it('modal copy matches the positive-ID gate: own windows only, read-only elsewhere', () => {
    const html = renderToStaticMarkup(<HostControlConfirmModal open onCancel={noop} onConfirm={noop} />);
    expect(html).toContain('only in windows it positively identifies as its own');
    expect(html).toContain('Elsewhere computer use stays read-only');
    expect(html).toContain('does not give unrestricted control of other apps, your personal browser');
    expect(html).toContain('never solves them');
    expect(html).toContain('isolated profile');
    expect(html).not.toContain('across your whole computer');
    expect(html).not.toContain('unrestricted control of your');
    expect(modalSrc).toContain('text-amber-600 dark:text-amber-400');
  });

  it('keeps both-theme + reduced-motion cues already in these surfaces', () => {
    expect(viewSrc).toContain('dark:text-amber-400');
    expect(viewSrc).toContain('motion-safe:animate-pulse');
    expect(modalSrc).toContain('dark:text-amber-400');
  });
});
