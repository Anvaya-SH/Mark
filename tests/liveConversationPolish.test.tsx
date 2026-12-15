import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  LIVE_CONNECT_TIMEOUT_MS,
  LiveConversationModal,
  getLiveFocusableElements,
  liveStatusCopy,
  liveStatusOnSocketClose,
  trapLiveTabIndex,
} from '../src/components/LiveConversationModal';
import {
  LIVE_PREVIEW_STALE_MS,
  LiveBrowserPreview,
  deriveLivePreviewState,
} from '../src/components/LiveBrowserPreview';
import { DUR } from '../src/lib/motion';
import type { AgentBrowserPreview } from '@shared/types';

// Slice A25: live modal states (connecting/live/muted/error/ended) must say
// what is true, the browser preview must never be a blank box or a stale
// frame claiming to be live, and mute/close/focus must be real affordances.
// There is no jsdom harness in this repo, so behaviour is pinned through
// the exported pure state helpers (fed fake frames) + SSR markup + the
// wiring strings in source, mirroring tests/searchDialogA11y.test.tsx.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const modalSrc = () => read('src/components/LiveConversationModal.tsx');
const previewSrc = () => read('src/components/LiveBrowserPreview.tsx');
const noop = () => {};

/* ------------------------- fake preview frames ------------------------- */

const fakeFrame = (over: Partial<AgentBrowserPreview> = {}): AgentBrowserPreview => ({
  connected: true,
  active: true,
  cdpUrl: 'http://127.0.0.1:9222',
  url: 'https://example.com/some/page?q=1',
  title: 'Example',
  viewport: { width: 1280, height: 800 },
  screenshotBase64: 'ZmFrZS1mcmFtZQ==',
  capturedAt: '2026-12-14T09:30:00.000Z',
  ...over,
});

const NOW = Date.parse('2026-12-14T09:30:02.000Z');

describe('LiveBrowserPreview — frame state derivation (fake frames)', () => {
  it('stays hidden before any browser frame exists (no box at all)', () => {
    expect(deriveLivePreviewState({ preview: null }).kind).toBe('hidden');
    expect(
      deriveLivePreviewState({
        preview: fakeFrame({ connected: false, active: false, screenshotBase64: null, error: 'Agent browser is not running' }),
      }).kind
    ).toBe('hidden');
    expect(
      deriveLivePreviewState({ preview: fakeFrame({ connected: false, screenshotBase64: null }) }).kind
    ).toBe('hidden');
  });

  it('reads a fresh connected frame as live, with the host in the pill label', () => {
    expect(LIVE_PREVIEW_STALE_MS).toBe(4000);
    const live = deriveLivePreviewState({ preview: fakeFrame(), nowMs: NOW });
    expect(live.kind).toBe('live');
    expect(live.host).toBe('example.com');
    expect(live.label).toBe('Browsing example.com');
    // No URL yet -> generic live label, still live.
    expect(deriveLivePreviewState({ preview: fakeFrame({ url: undefined }), nowMs: NOW }).label).toBe('Agent is browsing');
    // Unparseable URL never throws and degrades to the generic label.
    const bad = deriveLivePreviewState({ preview: fakeFrame({ url: 'not a url' }), nowMs: NOW });
    expect(bad.kind).toBe('live');
    expect(bad.host).toBe('');
  });

  it('surfaces verification as its own live/waiting label, never as browsing', () => {
    expect(
      deriveLivePreviewState({ preview: fakeFrame({ verificationRequired: true }), nowMs: NOW })
    ).toMatchObject({ kind: 'live', label: 'Verification needed · example.com' });
    const waiting = deriveLivePreviewState({
      preview: fakeFrame({ verificationRequired: true, screenshotBase64: null }),
      nowMs: NOW,
    });
    expect(waiting.kind).toBe('waiting');
    expect(waiting.label).toBe('Verification needed · example.com');
    expect(waiting.detail).toContain('paused');
  });

  it('waits honestly for the first frame instead of a blank black box', () => {
    const waiting = deriveLivePreviewState({
      preview: fakeFrame({ screenshotBase64: null }),
      nowMs: NOW,
    });
    expect(waiting.kind).toBe('waiting');
    expect(waiting.label).toBe('Waiting for first browser frame');
    expect(waiting.detail).toContain('starting');
    const retrying = deriveLivePreviewState({
      preview: fakeFrame({ screenshotBase64: null }),
      fetchFailed: true,
      nowMs: NOW,
    });
    expect(retrying.kind).toBe('waiting');
    expect(retrying.detail).toContain('Retrying');
  });

  it('interrupts honestly once a frame was shown: disconnect, fetch failure, starved, broken, stale', () => {
    const gone = deriveLivePreviewState({
      preview: fakeFrame({ connected: false, screenshotBase64: null, error: 'Agent browser is not running' }),
      hasShownFrame: true,
      nowMs: NOW,
    });
    expect(gone.kind).toBe('interrupted');
    expect(gone.label).toBe('Live preview interrupted');
    expect(gone.detail).toContain('Agent browser is not running');

    const fetchDead = deriveLivePreviewState({ preview: fakeFrame(), fetchFailed: true, hasShownFrame: true, nowMs: NOW });
    // A failed fetch must not keep claiming "live" on the last frame.
    expect(fetchDead.kind).toBe('interrupted');
    expect(fetchDead.detail).toContain('connection failed');

    const starved = deriveLivePreviewState({
      preview: fakeFrame({ screenshotBase64: null }),
      hasShownFrame: true,
      nowMs: NOW,
    });
    expect(starved.kind).toBe('interrupted');
    expect(starved.detail).toContain('no frame is arriving');

    const broken = deriveLivePreviewState({ preview: fakeFrame(), frameBroken: true, hasShownFrame: true, nowMs: NOW });
    expect(broken.kind).toBe('interrupted');
    expect(broken.detail).toContain("couldn't be displayed");

    const staleTs = Date.parse('2026-12-14T09:30:00.000Z');
    const stale = deriveLivePreviewState({ preview: fakeFrame(), hasShownFrame: true, nowMs: staleTs + 10_000 });
    expect(stale.kind).toBe('interrupted');
    expect(stale.detail).toContain('stopped updating');
    // Same frame inside the stale window is still live.
    expect(deriveLivePreviewState({ preview: fakeFrame(), nowMs: staleTs + 3_999 }).kind).toBe('live');
  });

  it('renders nothing on first paint, and wires img failure to the interrupted state', () => {
    expect(renderToStaticMarkup(<LiveBrowserPreview />)).toBe('');
    const src = previewSrc();
    expect(src).toContain('getAgentBrowserPreview');
    expect(src).toContain('onError={() => setBrokenSrc(src)}');
    expect(src).toContain('live-browser-preview-interrupted');
    expect(src).toContain('live-browser-preview-waiting');
    expect(src).toContain('data-preview-state={state.kind}');
    // No black placeholder box, and a 0x0 viewport can never be the aspect ratio.
    expect(src).not.toContain('bg-black');
    expect(src).toContain('vp.width > 0 && vp.height > 0');
    // Measured panel entrance is kept for the card itself.
    expect(src).toContain('duration: DUR.panel');
    expect(DUR.panel).toBe(0.45);
  });
});

/* ------------------------- live socket copy ------------------------- */

describe('LiveConversationModal — status honesty', () => {
  it('names every socket state, including muted and ended', () => {
    expect(liveStatusCopy('connecting')).toMatchObject({ label: 'Connecting…', tone: 'connecting' });
    expect(liveStatusCopy('connected')).toMatchObject({ label: 'Live audio active', tone: 'live' });
    expect(liveStatusCopy('connected', { muted: true })).toMatchObject({
      label: 'Live · microphone muted',
      detail: expect.stringContaining("can't hear you"),
      tone: 'live',
    });
    expect(liveStatusCopy('error')).toMatchObject({ label: 'Live stream failed', tone: 'error' });
    expect(liveStatusCopy('ended')).toMatchObject({ label: 'Live stream ended', tone: 'ended' });
    expect(liveStatusCopy('idle', { hasLiveKey: true }).label).toBe('Ready to go live');
    expect(liveStatusCopy('idle').label).toBe('Voice fallback ready');
    expect(liveStatusCopy('idle', { configFailed: true }).label).toBe('Live setup unavailable');
    // Loading wins over any stale socket state.
    expect(liveStatusCopy('ended', { loadingConfig: true }).label).toBe('Checking live setup…');
  });

  it('maps socket closes honestly: intentional end vs unexpected drop vs never-opened', () => {
    expect(liveStatusOnSocketClose('connected', true)).toBe('ended');
    expect(liveStatusOnSocketClose('connecting', true)).toBe('idle');
    expect(liveStatusOnSocketClose('connected', false)).toBe('ended');
    expect(liveStatusOnSocketClose('connecting', false)).toBe('error');
    expect(liveStatusOnSocketClose('error', false)).toBe('error');
    expect(liveStatusOnSocketClose('ended', false)).toBe('ended');
    expect(liveStatusOnSocketClose('idle', false)).toBe('idle');
    expect(LIVE_CONNECT_TIMEOUT_MS).toBe(10_000);
  });

  it('renders a labelled, live-region modal with real close affordances (SSR, open)', () => {
    const html = renderToStaticMarkup(<LiveConversationModal open onClose={noop} />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-labelledby="live-conversation-title"');
    expect(html).toContain('aria-describedby="live-conversation-description"');
    expect(html).toContain('id="live-conversation-title"');
    expect(html).toContain('id="live-conversation-description"');
    expect(html).toContain('data-testid="live-conversation-modal"');
    expect(html).toContain('data-testid="live-status"');
    expect(html).toContain('data-live-status="idle"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Voice fallback ready');
    expect(html).toContain('data-testid="live-close-btn"');
    expect(html).toContain('aria-label="Close live conversation"');
    expect(html).toContain('data-testid="live-footer-close-btn"');
    expect(html).toContain('data-testid="live-ptt-btn"');
    expect(html).toContain('data-testid="live-text-input"');
    // No fabricated model/state claims before config loads.
    expect(html).not.toContain('gemini-4-live');
    expect(html).not.toContain('Live Audio Active');
  });

  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(<LiveConversationModal open={false} onClose={noop} />);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('live-status');
  });

  it('keeps phone geometry: padded-inset sheet, 44px targets, shrinkable input, capped transcript', () => {
    const html = renderToStaticMarkup(<LiveConversationModal open onClose={noop} />);
    const src = modalSrc();
    expect(html).toContain('max-sm:p-4');
    expect(html).toContain('min-h-11');
    expect(src).toContain('max-sm:max-h-[120px]');
    expect(src).toContain('size-20 shrink-0');
    expect(src).toContain('sm:size-24');
    expect(src).toContain('flex min-w-0 items-center gap-2');
    expect(src).toContain('w-11');
    // Scene clock untouched.
    expect(DUR.scene).toBe(0.2);
  });
});

/* ------------------------- focus trap ------------------------- */

describe('LiveConversationModal — focus trap math (fake elements)', () => {
  it('wraps Tab at both ends and pulls outside focus in at the correct end', () => {
    expect(trapLiveTabIndex(3, 0, false)).toBe(1);
    expect(trapLiveTabIndex(3, 2, false)).toBe(0);
    expect(trapLiveTabIndex(3, 0, true)).toBe(2);
    expect(trapLiveTabIndex(3, -1, false)).toBe(0);
    expect(trapLiveTabIndex(3, -1, true)).toBe(2);
    expect(trapLiveTabIndex(1, 0, false)).toBe(0);
    expect(trapLiveTabIndex(0, 0, true)).toBe(-1);
  });

  it('collects only enabled visible focusables', () => {
    type Fake = {
      disabled: boolean;
      tabIndex: number;
      getAttribute: (name: string) => string | null;
      getClientRects: () => unknown[];
    };
    const fake = (over: Partial<{ disabled: boolean; tabIndex: number; ariaHidden: boolean; rects: number }>): Fake => ({
      disabled: over.disabled ?? false,
      tabIndex: over.tabIndex ?? 0,
      getAttribute: (name) => (name === 'aria-hidden' && over.ariaHidden ? 'true' : null),
      getClientRects: () => Array.from({ length: over.rects ?? 1 }, () => ({})),
    });
    const input = fake({});
    const container = {
      querySelectorAll: (sel: string) => {
        expect(sel).toContain('button:not([disabled])');
        expect(sel).toContain('input:not([disabled])');
        expect(sel).not.toContain('[tabindex="0"]');
        return [input, fake({ disabled: true }), fake({ tabIndex: -1 }), fake({ ariaHidden: true }), fake({ rects: 0 })];
      },
    } as unknown as ParentNode;
    expect(getLiveFocusableElements(container)).toEqual([input]);
    expect(getLiveFocusableElements(null)).toEqual([]);
  });

  it('wires mute, connect timeout, session guards, speech cancel and the trap in-file', () => {
    const src = modalSrc();
    // Mute is a real affordance: pressed state + the mic track actually disabled, frames gated.
    expect(src).toContain('data-testid="live-mute-btn"');
    expect(src).toContain('aria-pressed={muted}');
    expect(src).toContain('track.enabled = !next');
    expect(src).toContain('if (!mutedRef.current && ws.readyState === WebSocket.OPEN)');
    // Connecting can be cancelled and times out instead of spinning forever.
    expect(src).toContain('data-testid="live-cancel-connect-btn"');
    expect(src).toContain('LIVE_CONNECT_TIMEOUT_MS');
    expect(src).toContain('clearConnectTimeout');
    // Async starts that resolve after close/end are discarded, tracks stopped.
    expect(src).toContain('liveSessionRef.current !== session');
    expect(src).toContain('pttDiscardRef');
    // Closing speech/PTT behind the modal is stopped, errors are announced.
    expect(src).toContain('speechSynthesis.cancel()');
    expect(src).toContain('role="alert"');
    expect(src).toContain('data-testid="live-error"');
    // Focus trap + restore, Escape through handleClose.
    expect(src).toContain("document.addEventListener('keydown', onKeyDown, true)");
    expect(src).toContain("document.addEventListener('focusin', onFocusIn, true)");
    expect(src).toContain('trapLiveTabIndex');
    expect(src).toContain('restoreFocus');
    expect(src).toContain('handleClose');
    // Ended honesty reaches the transcript + status, not just silence.
    expect(src).toContain("appendEntry('system', 'Live stream ended.')");
    expect(src).toContain('data-testid="live-end-btn"');
    expect(src).toContain('data-testid="live-start-btn"');
  });
});