import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  AgentBrowserView,
  agentBrowserDisplayName,
  agentBrowserProfileLabel,
} from '../src/components/AgentBrowserView';
import { HostControlConfirmModal } from '../src/components/ComputerUseModal';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const viewSrc = read('src/components/AgentBrowserView.tsx');
const modalSrc = read('src/components/ComputerUseModal.tsx');
const noop = () => {};

describe('browser profile-isolation labelling', () => {
  it('labels both engines as isolated profiles, separate from the personal browser', () => {
    expect(agentBrowserProfileLabel()).toContain('Mark Browser (Gecko)');
    expect(agentBrowserProfileLabel()).toContain('dedicated isolated profile');
    expect(agentBrowserProfileLabel()).toContain('separate from your personal browser');
    expect(agentBrowserProfileLabel('chromium-cdp')).toContain('Agent Chromium (CDP)');
    expect(agentBrowserProfileLabel('chromium-cdp')).toContain('isolated agent profile');
    expect(agentBrowserProfileLabel('chromium-cdp')).toContain('separate from your personal Chrome/Zen');
    // Display names never claim the user's own Chrome.
    expect(agentBrowserDisplayName()).toBe('Mark Browser (Gecko)');
    expect(agentBrowserDisplayName('chromium-cdp')).toBe('Agent Chromium (CDP)');
  });

  it('always shows the isolation label in full mode, in both engines', () => {
    const mark = renderToStaticMarkup(<AgentBrowserView />);
    expect(mark).toContain('data-testid="agent-browser-view"');
    expect(mark).toContain('data-testid="agent-browser-profile-label"');
    expect(mark).toContain('dedicated isolated profile');
    expect(mark).toContain('is not running yet');
    expect(mark).toContain('data-testid="agent-browser-launch"');
    expect(mark).toContain('data-testid="agent-browser-url-input"');
    const chromium = renderToStaticMarkup(<AgentBrowserView browserEngine="chromium-cdp" />);
    expect(chromium).toContain('isolated agent profile');
    expect(chromium).toContain('separate from your personal Chrome');
    expect(chromium).not.toContain('agent uses this same browser');
  });

  it('keeps compact Home silent before the first poll, then reports disconnects', () => {
    // No preview yet (effects do not run in static markup): no Home clutter.
    expect(renderToStaticMarkup(<AgentBrowserView compact onOpenFull={noop} />)).toBe('');
    expect(viewSrc).toContain('if (!wasConnected && !stale) return null;');
    expect(viewSrc).toContain('home-agent-browser-disconnected');
    expect(viewSrc).toContain('home-agent-browser-retry');
    expect(viewSrc).toContain('Browser disconnected');
    expect(viewSrc).toContain('Preview stale');
  });
});

describe('browser disconnect / stale-preview recovery', () => {
  it('surfaces poll failures with a forced retry instead of freezing on a stale Live preview', () => {
    expect(viewSrc).toContain('setPreviewPollError');
    expect(viewSrc).toContain('opts?: { force?: boolean }');
    expect(viewSrc).toContain('data-testid="agent-browser-connection-error"');
    expect(viewSrc).toContain('data-testid="agent-browser-retry-preview"');
    expect(viewSrc).toContain('refresh({ force: true })');
    expect(viewSrc).toContain('Preview degraded');
    expect(viewSrc).toContain('Last captured');
    // A failed initial load must not claim the browser simply is not running.
    expect(viewSrc).toContain('preview unavailable');
  });

  it('pauses input/nav against a stale screenshot and re-enables on a fresh one', () => {
    expect(viewSrc).toContain('const controlEnabled = Boolean(preview?.connected) && hasLiveFrame && !previewStale && !preview?.error;');
    expect(viewSrc).toContain('disabled={!controlEnabled}');
    expect(viewSrc).toContain('tabIndex={controlEnabled ? 0 : -1}');
    expect(viewSrc).toContain('aria-disabled={!controlEnabled}');
    // Disconnected viewport is inert in static markup too.
    const html = renderToStaticMarkup(<AgentBrowserView />);
    expect(html).toContain('tabindex="-1"');
    expect(html).toContain('aria-disabled="true"');
  });

  it('announces action errors accessibly and offers a dismiss', () => {
    expect(viewSrc).toContain('data-testid="agent-browser-action-error"');
    expect(viewSrc).toContain('aria-label="Dismiss error"');
  });

  it('does not hide a live Learn recording on a transient poll failure', () => {
    expect(viewSrc).toContain('Keep the last known recording state');
  });
});

describe('verification / challenge-paused honesty', () => {
  it('requires an explicit "I completed it myself" attestation before Resume', () => {
    expect(viewSrc).toContain('data-testid="agent-browser-verification-confirm"');
    expect(viewSrc).toContain('I completed the verification myself in this browser.');
    expect(viewSrc).toContain('disabled={resuming || !verificationConfirmed || !preview?.tabId}');
    expect(viewSrc).toContain('setVerificationConfirmed(false)');
    expect(viewSrc).toContain('if (!r.ok) throw new Error');
    expect(viewSrc).toContain('Mark never solves CAPTCHAs');
    expect(viewSrc).toContain('Mark never solves them');
  });

  it('treats an unchecked Zen Bridge as unknown, not disconnected, with a re-check', () => {
    expect(viewSrc).toContain('zenCheckFailed');
    expect(viewSrc).toContain('data-testid="agent-browser-retry-zen-status"');
    expect(viewSrc).toContain('setZenConnected(null)');
    expect(viewSrc).not.toContain('setZenConnected(false)');
    expect(viewSrc).toContain('data-testid="agent-browser-sync-zen-cookies"');
    expect(viewSrc).toContain('Sync Zen cookies');
    expect(viewSrc).toContain('api.syncZenSession()');
    expect(viewSrc).toContain('Browser & Zen');
  });

  it('announces the pause and only steals focus when the user is idle', () => {
    expect(viewSrc).toContain('data-testid="agent-browser-verification"');
    expect(viewSrc).toContain('document.activeElement === document.body');
    expect(viewSrc).toContain('verificationBannerRef.current?.focus({ preventScroll: true })');
  });
});

describe('browser viewport focus management', () => {
  it('never forwards Tab into the remote page, so keyboard focus can leave', () => {
    const tabAt = viewSrc.indexOf("e.key === 'Tab'");
    const forwardAt = viewSrc.indexOf("kind: 'key'");
    expect(tabAt).toBeGreaterThan(-1);
    expect(forwardAt).toBeGreaterThan(tabAt);
    expect(viewSrc).not.toContain("'Enter', 'Tab'");
    expect(viewSrc).toContain('focus-visible:ring-2 focus-visible:ring-[var(--color-info)]');
  });
});

describe('host-control confirm modal honesty', () => {
  it('renders a labelled dialog describing the gated scope and CAPTCHA pause', () => {
    const html = renderToStaticMarkup(
      <HostControlConfirmModal open onCancel={noop} onConfirm={noop} />,
    );
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Enable Full Host Computer Control"');
    expect(html).toContain('aria-describedby="host-control-warning host-control-audit-note"');
    expect(html).toContain('id="host-control-warning"');
    expect(html).toContain('id="host-control-audit-note"');
    expect(html).toContain('Keep Off');
    expect(html).toContain('Allow Host Control');
    expect(html).toContain('positively identifies as its own');
    expect(html).toContain('read-only');
    expect(html).toContain('never solves them');
    expect(html).toContain('isolated profile');
    // No whole-computer / run-apps overclaim against the window-identification gate.
    expect(html).not.toContain('hyprctl');
    expect(html).not.toContain('across your whole computer');
    expect(html).not.toContain('run apps');
  });

  it('renders nothing when closed', () => {
    const html = renderToStaticMarkup(
      <HostControlConfirmModal open={false} onCancel={noop} onConfirm={noop} />,
    );
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('host-control-warning');
  });

  it('focuses the safe default, traps Tab, restores focus, and blocks double-confirm', () => {
    expect(modalSrc).toContain('autoFocus');
    expect(modalSrc).toContain('data-testid="host-control-cancel-btn"');
    expect(modalSrc).toContain('trapTab');
    expect(modalSrc).toContain('querySelectorAll');
    expect(modalSrc).toContain('previous.focus({ preventScroll: true })');
    expect(modalSrc).toContain('if (!next && !confirming) onCancel()');
    expect(modalSrc).toContain('confirming');
    expect(modalSrc).toContain('Enabling…');
    expect(modalSrc).toContain('disabled={confirming}');
  });

  it('keeps amber warnings readable in the light theme', () => {
    expect(modalSrc).toContain('text-amber-600 dark:text-amber-400');
    expect(modalSrc).not.toContain('bg-amber-500/20 text-amber-400');
    expect(modalSrc).not.toContain('shrink-0 text-amber-400');
  });
});
