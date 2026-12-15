import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentBrowserPreview, LearnRecordingState } from '@shared/types';
import { api } from '../lib/api';
import { AgentCursorArrow } from './AgentCursor';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ComputerTerminal01Icon, LayoutGridIcon, RefreshIcon } from '@hugeicons/core-free-icons';
import { MarkPreferencesIcon, MarkSecurityIcon } from './MarkIcons';
import { Input } from './ui/fields';
import { Button } from './ui/Button';
import {
  dispatchLearnRecordingCancelled,
  dispatchLearnRecordingStopped,
  type LearnRecordingStoppedDetail,
} from './LearnPanel';

export type AgentBrowserEngine = 'mark' | 'chromium-cdp';

interface AgentBrowserViewProps {
  /** Compact = Home mini-preview: passive screenshot, click opens the full browser. */
  compact?: boolean;
  onOpenFull?: () => void;
  /** Selected browser engine. Defaults to Mark Browser (Gecko); Chromium CDP is the explicit legacy option. */
  browserEngine?: AgentBrowserEngine;
  /** Show-it recording state from the parent; when omitted the view polls live status itself. */
  learnRecording?: LearnRecordingState | null;
  onLearnRecordingStopped?: (detail: LearnRecordingStoppedDetail) => void;
  onLearnRecordingCancelled?: () => void;
  /** Opens Settings → Browser & Zen; shown in the verification banner when Zen Bridge is not connected. */
  onOpenBrowserSettings?: () => void;
  /** Workspace tool shortcuts from the new-tab Tools row (Terminal / Vault panes). */
  onOpenToolTab?: (tab: 'terminal' | 'host-vault') => void;
}

/** Display name for the selected engine — Mark copy never claims Chrome/CDP. */
export function agentBrowserDisplayName(engine?: AgentBrowserEngine): string {
  return engine === 'chromium-cdp' ? 'Agent Chromium (CDP)' : 'Mark Browser (Gecko)';
}

/** Persistent profile-isolation label: both engines run in a dedicated agent
 * profile, never the user's personal browser profile. */
export function agentBrowserProfileLabel(engine?: AgentBrowserEngine): string {
  return engine === 'chromium-cdp'
    ? 'Agent Chromium (CDP) · isolated agent profile — separate from your personal Chrome/Zen'
    : 'Mark Browser (Gecko) · dedicated isolated profile — separate from your personal browser';
}

/** A frame older than this is no longer "live" (this view polls every
 * 900ms full / 1200ms compact; the in-chat preview polls at 700ms). */
export const AGENT_BROWSER_PREVIEW_STALE_MS = 4000;

/** Pure freshness check: a successfully polled but old frame (cached/last
 * capture, stuck poll, hidden-tab pause) must never keep claiming "Live". */
export function isAgentBrowserPreviewStale(
  preview: Pick<AgentBrowserPreview, 'connected' | 'screenshotBase64' | 'capturedAt'> | null | undefined,
  nowMs: number,
): boolean {
  if (!preview?.connected || !preview.screenshotBase64) return false;
  const capturedAtMs = preview.capturedAt ? Date.parse(preview.capturedAt) : NaN;
  return Number.isFinite(capturedAtMs) && nowMs - capturedAtMs > AGENT_BROWSER_PREVIEW_STALE_MS;
}

/** Per-challenge attestation key: folds tab + URL so a tick for one
 * challenge can never carry over to the next page/tab challenge, even
 * while verificationRequired stays true across polls. Null when no
 * challenge is active. */
export function agentBrowserVerificationKey(
  preview: Pick<AgentBrowserPreview, 'verificationRequired' | 'tabId' | 'url'> | null | undefined,
): string | null {
  if (!preview?.verificationRequired) return null;
  return JSON.stringify([preview.tabId ?? '', preview.url ?? '']);
}

const BROWSER_SUGGESTED: Array<{ label: string; url: string }> = [
  { label: 'Brave Search', url: 'https://search.brave.com/' },
  { label: 'Mark', url: '' },
  { label: 'GitHub', url: 'https://github.com' },
  { label: 'Wikipedia', url: 'https://www.wikipedia.org' },
];

/**
 * New-tab home inside the browser stage (16:9): workspace Tools on top,
 * Suggested sites below — the Mark-flat take on a classic browser start
 * page. Suggested sites are fixed shortcuts (no tracking/history store).
 */
const BrowserHome: React.FC<{
  onNavigate: (url: string) => void;
  onOpenToolTab?: (tab: 'terminal' | 'host-vault') => void;
  onOpenBrowserSettings?: () => void;
  onRefresh: () => void;
}> = ({ onNavigate, onOpenToolTab, onOpenBrowserSettings, onRefresh }) => {
  const [moreTools, setMoreTools] = useState(false);
  const toolCard = 'flex items-center gap-2.5 rounded-[14px] bg-[var(--fill-tertiary)] px-3.5 py-3 text-left text-[13px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--hover-wash)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-info)]';
  const suggested = BROWSER_SUGGESTED.map((s) => ({
    ...s,
    url: s.url || (typeof window !== 'undefined' ? window.location.origin : ''),
  }));
  return (
    <div className="absolute inset-0 overflow-y-auto bg-[var(--cell-bg)] px-5 py-9 sm:px-8" data-testid="browser-home">
      <div className="mx-auto w-full max-w-[640px]">
        <div className="text-[13px] font-medium text-[var(--text-primary)]">Tools</div>
        <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
          <button type="button" className={toolCard} onClick={() => onOpenToolTab?.('terminal')} data-testid="browser-home-tool-terminal">
            <HugeiconsIcon icon={ComputerTerminal01Icon} size={16} className="shrink-0 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 truncate">Terminal</span>
            <span className="shrink-0 text-[11px] text-[var(--text-tertiary)]">Workspace</span>
          </button>
          <button type="button" className={toolCard} onClick={() => onOpenToolTab?.('host-vault')} data-testid="browser-home-tool-vault">
            <MarkSecurityIcon size={16} className="shrink-0 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 truncate">Vault</span>
            <span className="shrink-0 text-[11px] text-[var(--text-tertiary)]">Workspace</span>
          </button>
          <button
            type="button"
            className={toolCard}
            aria-expanded={moreTools}
            onClick={() => setMoreTools((v) => !v)}
            data-testid="browser-home-more-tools"
          >
            <HugeiconsIcon icon={LayoutGridIcon} size={16} className="shrink-0 text-[var(--text-secondary)]" />
            <span className="min-w-0 flex-1 truncate">More tools…</span>
            <HugeiconsIcon icon={ArrowDown01Icon} size={14} className={`shrink-0 text-[var(--text-tertiary)] transition-transform ${moreTools ? 'rotate-180' : ''}`} />
          </button>
          {moreTools && (
            <>
              {onOpenBrowserSettings && (
                <button type="button" className={toolCard} onClick={onOpenBrowserSettings} data-testid="browser-home-open-settings">
                  <MarkPreferencesIcon size={16} className="shrink-0 text-[var(--text-secondary)]" />
                  <span className="min-w-0 flex-1 truncate">Browser &amp; Zen settings</span>
                </button>
              )}
              <button type="button" className={toolCard} onClick={onRefresh} data-testid="browser-home-refresh">
                <HugeiconsIcon icon={RefreshIcon} size={16} className="shrink-0 text-[var(--text-secondary)]" />
                <span className="min-w-0 flex-1 truncate">Refresh preview</span>
              </button>
            </>
          )}
        </div>

        <div className="mt-7 text-[13px] font-medium text-[var(--text-primary)]">Suggested</div>
        <div className="mt-3 grid grid-cols-4 gap-2 max-sm:grid-cols-2">
          {suggested.map((site) => (
            <button
              key={site.label}
              type="button"
              className="group flex flex-col items-center gap-2 rounded-[16px] px-2 py-3 transition-colors hover:bg-[var(--hover-wash)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-info)]"
              title={site.url}
              onClick={() => onNavigate(site.url)}
              data-testid={`browser-home-suggested-${site.label.toLowerCase().replace(/\s+/g, '-')}`}
            >
              <span className="flex size-11 items-center justify-center rounded-[12px] bg-[var(--fill-primary)] font-[family-name:var(--font-serif)] text-[19px] text-[var(--fill-primary-on)]">
                {site.label.slice(0, 1)}
              </span>
              <span className="w-full truncate text-center text-[11.5px] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]">{site.label}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
/**
 * Live preview/control surface for Mark's dedicated agent browser.
 * Full mode: clickable/scrollable/typeable viewport mirroring the real
 * browser window the agent drives. Compact mode: Home mini-preview.
 */
export const AgentBrowserView: React.FC<AgentBrowserViewProps> = ({ compact = false, onOpenFull, browserEngine, learnRecording, onLearnRecordingStopped, onLearnRecordingCancelled, onOpenBrowserSettings, onOpenToolTab }) => {
  const isMarkBrowser = browserEngine !== 'chromium-cdp';
  const browserName = agentBrowserDisplayName(browserEngine);
  const browserShortName = isMarkBrowser ? 'Mark Browser' : 'Agent Browser';
  const [preview, setPreview] = useState<AgentBrowserPreview | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [launching, setLaunching] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [zenConnected, setZenConnected] = useState<boolean | null>(null);
  const [zenSyncBusy, setZenSyncBusy] = useState(false);
  const [zenSyncedMessage, setZenSyncedMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [previewPollError, setPreviewPollError] = useState<string | null>(null);
  const [previewRetrying, setPreviewRetrying] = useState(false);
  const [brokenScreenshotSrc, setBrokenScreenshotSrc] = useState<string | null>(null);
  const [wasConnected, setWasConnected] = useState(false);
  const [verificationConfirmed, setVerificationConfirmed] = useState(false);
  const [zenCheckFailed, setZenCheckFailed] = useState(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const verificationBannerRef = useRef<HTMLDivElement>(null);
  const screenshotSrc = preview?.screenshotBase64 ? `data:image/jpeg;base64,${preview.screenshotBase64}` : null;
  const frameBroken = Boolean(screenshotSrc && brokenScreenshotSrc === screenshotSrc);
  const hasLiveFrame = Boolean(screenshotSrc) && !frameBroken;
  // Input is only honest against a fresh, displayable preview: a failed
  // poll, an over-4s-old frame, a broken image, or a degraded capture all
  // pause control until a fresh frame arrives via Retry/next poll.
  const previewStale = Boolean(previewPollError) || frameBroken || isAgentBrowserPreviewStale(preview, Date.now());
  const controlEnabled = Boolean(preview?.connected) && hasLiveFrame && !previewStale && !preview?.error;
  const urlFocusedRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const [polledLearnRecording, setPolledLearnRecording] = useState<LearnRecordingState | null>(null);
  const [learnNote, setLearnNote] = useState('');
  const [learnBusy, setLearnBusy] = useState(false);
  const activeLearnRecording = learnRecording !== undefined ? learnRecording : polledLearnRecording;

  const refreshLearnRecording = useCallback(async () => {
    if (learnRecording !== undefined) return;
    try {
      const res = await api.getLearnRecordingStatus();
      setPolledLearnRecording(res.state || null);
    } catch {
      // Keep the last known recording state: a transient poll failure must
      // not silently hide an active recording (stop/cancel surface errors).
    }
  }, [learnRecording]);

  useEffect(() => {
    if (compact || learnRecording !== undefined) return;
    void refreshLearnRecording();
    const id = setInterval(() => void refreshLearnRecording(), 1500);
    return () => clearInterval(id);
  }, [compact, learnRecording, refreshLearnRecording]);

  // Only consulted while the verification banner is up, to decide whether
  // the banner offers a direct Zen-cookie sync or points at Settings.
  const previewVerificationRequired = Boolean(preview?.verificationRequired);
  const checkZenBridge = useCallback(async () => {
    setZenCheckFailed(false);
    try {
      const s = await api.getZenBridgeStatus();
      setZenConnected(s.connected);
    } catch {
      // Unknown is not “not connected”: keep zenConnected null so the banner
      // offers a re-check instead of claiming Zen Bridge is disconnected.
      setZenConnected(null);
      setZenCheckFailed(true);
    }
  }, []);
  useEffect(() => {
    if (!previewVerificationRequired) return;
    void checkZenBridge();
  }, [checkZenBridge, previewVerificationRequired]);
  // The explicit “I completed it myself” attestation resets per tab/challenge:
  // the key folds in tab + URL, so a new challenge page (even on the same tab,
  // with verificationRequired still true) never inherits a prior tick.
  const verificationKey = agentBrowserVerificationKey(preview);
  useEffect(() => {
    setVerificationConfirmed(false);
  }, [verificationKey]);
  // When a challenge first pauses automation, move focus to the banner only
  // if the user is not already interacting (URL bar, viewport, note field).
  const wasVerificationRequiredRef = useRef(false);
  useEffect(() => {
    const was = wasVerificationRequiredRef.current;
    wasVerificationRequiredRef.current = previewVerificationRequired;
    if (!was && previewVerificationRequired && document.activeElement === document.body) {
      verificationBannerRef.current?.focus({ preventScroll: true });
    }
  }, [previewVerificationRequired]);

  const stopLearnRecording = useCallback(async () => {
    if (learnBusy) return;
    setLearnBusy(true);
    setActionError('');
    try {
      const res = await api.stopLearnRecording();
      setPolledLearnRecording(res.state || null);
      const detail: LearnRecordingStoppedDetail = {
        steps: res.steps || res.state?.steps || [],
        suggestedInstructions: res.suggestedInstructions || '',
        state: res.state,
      };
      if (onLearnRecordingStopped) onLearnRecordingStopped(detail);
      else dispatchLearnRecordingStopped(detail);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not stop the recording.');
    } finally {
      setLearnBusy(false);
    }
  }, [learnBusy, onLearnRecordingStopped]);

  const cancelLearnRecording = useCallback(async () => {
    if (learnBusy) return;
    setLearnBusy(true);
    setActionError('');
    try {
      await api.cancelLearnRecording();
      setPolledLearnRecording(null);
      if (onLearnRecordingCancelled) onLearnRecordingCancelled();
      else dispatchLearnRecordingCancelled();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not cancel the recording.');
    } finally {
      setLearnBusy(false);
    }
  }, [learnBusy, onLearnRecordingCancelled]);

  const addLearnNote = useCallback(async () => {
    const note = learnNote.trim();
    if (!note || learnBusy) return;
    setLearnBusy(true);
    setActionError('');
    try {
      const res = await api.addLearnRecordingNote(note);
      if (res.state) setPolledLearnRecording(res.state);
      setLearnNote('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not add that note.');
    } finally {
      setLearnBusy(false);
    }
  }, [learnBusy, learnNote]);

  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());

  const refresh = useCallback(async (opts?: { force?: boolean }) => {
    if (refreshInFlightRef.current || (document.hidden && !opts?.force)) return null;
    refreshInFlightRef.current = true;
    if (opts?.force) setPreviewRetrying(true);
    try {
      const next = await api.getAgentBrowserPreview(false);
      setPreview(next);
      setPreviewPollError(null);
      if (next.connected) setWasConnected(true);
      if (!compact && next.url && !urlFocusedRef.current) setUrlInput(next.url === 'about:blank' ? '' : next.url);
      return next;
    } catch (err) {
      setPreviewPollError(err instanceof Error ? err.message : 'Preview request failed');
      return null;
    } finally {
      refreshInFlightRef.current = false;
      if (opts?.force) setPreviewRetrying(false);
    }
  }, [compact]);

  useEffect(() => {
    void refresh();
    const id = setInterval(() => void refresh(), compact ? 1200 : 900);
    return () => clearInterval(id);
  }, [compact, refresh]);

  const launch = useCallback(async () => {
    setLaunching(true);
    setActionError('');
    try {
      const r = urlInput.trim()
        ? await api.agentBrowserGoto(urlInput.trim(), 'user')
        : await api.getAgentBrowserPreview(true).then(p => ({ ok: p.connected, error: p.error }));
      if (!r.ok) setActionError(r.error || 'Could not launch the agent browser');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Launch failed');
    } finally {
      setLaunching(false);
    }
  }, [refresh, urlInput]);

  // Explicit user action only: automation resumes solely after the user
  // confirms they completed any verification themselves. Never auto-solved.
  const resumeAutomation = useCallback(async () => {
    const tabId = preview?.tabId;
    if (!tabId || resuming) return;
    setResuming(true);
    setActionError('');
    try {
      const r = await api.resumeMarkBrowser(tabId);
      if (!r.ok) throw new Error('Could not resume automation — verification may still be incomplete.');
      setVerificationConfirmed(false);
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not resume automation — verification may still be incomplete.');
    } finally {
      setResuming(false);
    }
  }, [preview?.tabId, refresh, resuming]);

  // Explicit user action only (verification banner): copies signed-in Zen
  // cookies into Mark Browser. Never runs automatically; never solves a CAPTCHA.
  const syncZenCookies = useCallback(async () => {
    if (zenSyncBusy) return;
    setZenSyncBusy(true);
    setActionError('');
    try {
      const r = await api.syncZenSession();
      if (!r.ok) throw new Error(r.error || 'Zen cookie sync failed');
      const data = (r.data ?? {}) as { zenSyncedCookies?: unknown };
      const n = typeof data.zenSyncedCookies === 'number' ? data.zenSyncedCookies : null;
      setZenSyncedMessage(n != null ? `Synced ${n} signed-in cookie${n === 1 ? '' : 's'} from Zen.` : 'Zen signed-in cookies synced.');
      await refresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Could not sync Zen cookies — connect Zen Bridge in Settings → Browser & Zen, then try again.');
    } finally {
      setZenSyncBusy(false);
    }
  }, [refresh, zenSyncBusy]);

  const queueAction = useCallback(
    (action: () => Promise<{ ok: boolean; error?: string }>, fallback: string) => {
      // Keep navigation and input in the same order the user requested them.
      inputQueueRef.current = inputQueueRef.current.then(async () => {
        try {
          const result = await action();
          if (!result.ok) throw new Error(result.error || fallback);
          setActionError('');
          void refresh();
        } catch (err) {
          setActionError(err instanceof Error ? err.message : fallback);
        }
      });
      return inputQueueRef.current;
    },
    [refresh]
  );

  const sendInput = useCallback(
    (input: Parameters<typeof api.agentBrowserInput>[0]) =>
      queueAction(() => api.agentBrowserInput({ ...input, tabId: isMarkBrowser ? preview?.tabId : undefined, source: 'user' }), 'Browser input failed'),
    [queueAction, preview?.tabId, isMarkBrowser]
  );

  const toPageCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const img = imgRef.current;
      const vp = preview?.viewport;
      if (!img || !vp?.width || !vp?.height) return null;
      const rect = img.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return null;
      const naturalW = img.naturalWidth || vp.width;
      const naturalH = img.naturalHeight || vp.height;
      const scale = Math.min(rect.width / naturalW, rect.height / naturalH);
      const dispW = naturalW * scale;
      const dispH = naturalH * scale;
      const left = rect.left + (rect.width - dispW) / 2;
      const top = rect.top + (rect.height - dispH) / 2;
      if (clientX < left || clientX > left + dispW || clientY < top || clientY > top + dispH) return null;
      const fx = (clientX - left) / dispW;
      const fy = (clientY - top) / dispH;
      return { x: Math.min(vp.width - 1, Math.floor(fx * vp.width)), y: Math.min(vp.height - 1, Math.floor(fy * vp.height)) };
    },
    [preview?.viewport]
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || compact || !controlEnabled) return;
    const handleWheel = (e: WheelEvent) => {
      const pt = toPageCoords(e.clientX, e.clientY);
      if (!pt || !e.deltaY) return;
      // React's wheel listener can be passive, so use a non-passive listener
      // to keep the host page from scrolling along with the remote page.
      e.preventDefault();
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientHeight : 1;
      void sendInput({ kind: 'wheel', ...pt, deltaY: e.deltaY * unit });
    };
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, [compact, controlEnabled, sendInput, toPageCoords]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (compact || !controlEnabled || e.nativeEvent.isComposing) return;
    // Tab moves host focus out of the viewport — never forwarded into the
    // remote page, so keyboard users can always leave this surface.
    if (e.key === 'Tab') return;
    const modifiers = (e.ctrlKey ? 2 : 0) | (e.altKey ? 1 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
    // Let the browser deliver a paste event so the clipboard text reaches the remote page.
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
    if (e.ctrlKey || e.metaKey || e.altKey) {
      e.preventDefault();
      void sendInput({ kind: 'key', key: e.key, modifiers });
      return;
    }
    if (e.key.length === 1) {
      e.preventDefault();
      void sendInput({ kind: 'key', key: e.key });
      return;
    }
    if (['Enter', 'Backspace', 'Escape', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
      e.preventDefault();
      void sendInput({ kind: 'key', key: e.key, modifiers });
    }
  };

  if (compact) {
    const verificationRequired = Boolean(preview?.verificationRequired);
    const stale = previewStale;
    if (!preview?.connected) {
      // Before the first successful poll stay silent (no Home clutter); once
      // the browser has run or polling is failing, say so honestly instead
      // of vanishing or keeping a stale Live card on screen.
      if (!wasConnected && !stale) return null;
      const discHost = (() => {
        try { return preview?.url ? new URL(preview.url).host : browserShortName; } catch { return browserShortName; }
      })();
      return (
        <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-3 space-y-2" data-testid="home-agent-browser-preview">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-[var(--text-primary)]">{browserShortName}</span>
            <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-medium text-rose-600 dark:text-rose-400">{stale ? 'Preview unavailable' : 'Browser disconnected'}</span>
          </div>
          <div className="truncate text-[11px] text-[var(--text-secondary)]">{discHost}</div>
          <div data-testid="agent-browser-profile-label" className="truncate text-[10.5px] text-[var(--text-tertiary)]">{agentBrowserProfileLabel(browserEngine)}</div>
          <div role={stale ? 'alert' : 'status'} data-testid="home-agent-browser-disconnected" className="text-[11px] text-rose-600 dark:text-rose-400">
            {stale ? 'Couldn’t reach the browser preview — it may have disconnected.' : `${browserName} is not connected.`}
          </div>
          {stale && (
            <Button type="button" size="sm" material="clear" className="w-full" disabled={previewRetrying} onClick={() => void refresh({ force: true })} data-testid="home-agent-browser-retry">
              {previewRetrying ? 'Retrying…' : 'Retry preview'}
            </Button>
          )}
          {onOpenFull && (
            <Button type="button" size="sm" material="clear" className="w-full" onClick={onOpenFull}>
              Open {browserShortName}
            </Button>
          )}
        </div>
      );
    }
    const host = (() => {
      try { return preview.url ? new URL(preview.url).host : browserShortName; } catch { return browserShortName; }
    })();
    return (
      <div
        className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-3 space-y-2"
        data-testid="home-agent-browser-preview"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-[var(--text-primary)]">{browserShortName}</span>
          <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-medium ${verificationRequired || stale || !hasLiveFrame ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400' : 'bg-emerald-500/15 text-emerald-500'}`}>
            {verificationRequired ? 'Verification needed' : stale ? 'Preview stale' : !hasLiveFrame ? 'Preview loading' : preview.active ? (preview.lastSource === 'agent' ? 'Agent is browsing' : 'You are controlling') : 'Connected'}
          </span>
        </div>
        <div className="truncate text-[11px] text-[var(--text-secondary)]">{host}</div>
        <div data-testid="agent-browser-profile-label" className="truncate text-[10.5px] text-[var(--text-tertiary)]">{agentBrowserProfileLabel(browserEngine)}</div>
        {stale && (
          <div data-testid="home-agent-browser-stale" role="alert" className="flex flex-wrap items-center gap-2 text-[11px] text-rose-600 dark:text-rose-400">
            <span className="min-w-0 flex-1">Connection lost — this preview may be out of date. Input is paused until it reconnects.</span>
            <Button type="button" size="sm" material="clear" className="shrink-0" disabled={previewRetrying} onClick={() => void refresh({ force: true })} data-testid="home-agent-browser-retry">
              {previewRetrying ? 'Retrying…' : 'Retry preview'}
            </Button>
          </div>
        )}
        {verificationRequired && (
          <div className="text-[11px] text-amber-600 dark:text-amber-400">
            Complete the verification in {browserShortName}, then resume automation there.
          </div>
        )}
        {/* Mouse convenience only — the Open button below is the single keyboard tab stop for this action. */}
        <div
          className="block w-full cursor-pointer"
          onClick={onOpenFull}
        >
          {screenshotSrc && !frameBroken ? (
            <div className="relative mx-auto w-fit max-w-full">
              <img
                ref={imgRef}
                src={screenshotSrc}
                alt={stale ? `Last captured ${browserShortName} preview (stale)` : `Live ${browserShortName} preview`}
                className="block max-h-[150px] w-auto max-w-full rounded-xl border border-[var(--stroke-secondary)] bg-black/60"
                draggable={false}
                onError={() => setBrokenScreenshotSrc(screenshotSrc)}
              />
              {preview?.cursor && preview.cursor.width > 0 ? (<AgentCursorArrow fx={preview.cursor.x / preview.cursor.width} fy={preview.cursor.y / preview.cursor.height} pressedAt={preview.cursorPressedAt} />) : null}
            </div>
          ) : (
            <div className="flex h-[90px] items-center justify-center rounded-xl bg-[var(--cell-bg)] text-[12px] text-[var(--text-secondary)]">
              {frameBroken ? 'Preview frame couldn’t be displayed.' : 'Preview loading…'}
            </div>
          )}
        </div>
        {onOpenFull && (
          <Button type="button" size="sm" material="clear" className="w-full" onClick={onOpenFull}>
            Open {browserShortName}
          </Button>
        )}
      </div>
    );
  }

  const connected = Boolean(preview?.connected);
  const showBrowserHome = connected && (preview?.url === 'about:blank' || !preview?.url);
  const verificationRequired = Boolean(preview?.verificationRequired);
  const vp = preview?.viewport;
  const controlLabel = !connected
    ? ''
    : verificationRequired
      ? ' · Paused for your verification'
      : previewStale
        ? ' · Preview stale — input paused until it reconnects'
        : !hasLiveFrame
          ? ' · No preview frame yet — input paused'
          : preview?.active
            ? preview.lastSource === 'agent' ? ' · Agent is controlling this browser' : ' · You are controlling this browser'
            : ' · Idle — no one is controlling it right now';
  const viewportLabel = !connected
    ? `${browserName} viewport. Browser is not running.`
    : previewStale
      ? `${browserName} viewport (preview stale, input paused).`
      : !hasLiveFrame
        ? `${browserName} viewport (no preview frame, input paused).`
        : verificationRequired
          ? `${browserName} viewport. Click, scroll or type to complete the verification yourself.`
          : `${browserName} viewport. Click, scroll or type to control the browser.`;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="agent-browser-view">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[20px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)]" data-testid="browser-chrome">
      <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto px-3 pt-2.5" aria-label="Browser tabs">
        {(preview?.tabs ?? []).map(tab => (
          <div key={tab.id} className={`flex max-w-52 shrink-0 items-center gap-0.5 rounded-full py-1 pl-3 pr-1 ${tab.id === preview?.tabId ? 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'}`}>
            <button type="button" title={tab.url} aria-pressed={tab.id === preview?.tabId}
              className="min-w-0 flex-1 truncate text-left text-xs outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-info)]"
              onClick={() => void queueAction(() => api.markBrowserTab('select', tab.id), 'Could not select tab')}>
              {tab.title || (tab.url === 'about:blank' ? 'New tab' : tab.url)}
            </button>
            <button type="button" aria-label={`Close tab ${tab.title || 'New tab'}`} className="flex size-5 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]"
              onClick={() => void queueAction(() => api.markBrowserTab('close', tab.id), 'Could not close tab')}>×</button>
          </div>
        ))}
        <Button size="sm" material="clear" className="w-8 !px-0 shrink-0" aria-label="New tab" disabled={!connected} onClick={() => void queueAction(() => api.markBrowserTab('create'), 'Could not open tab')}>+</Button>
        <span className="ml-auto hidden shrink-0 text-[11px] text-[var(--text-tertiary)] md:inline">{browserName}</span>
      </div>
      {activeLearnRecording?.active && (
        <div
          data-testid="learn-recording-bar"
          role="region"
          aria-label="Show-it recording"
          className="surface-panel flex flex-wrap items-center gap-2 rounded-[16px] border border-[var(--stroke-primary)] px-3 py-2"
        >
          <span className="flex shrink-0 items-center gap-1.5 text-[12.5px] font-medium text-[var(--text-primary)]">
            <span aria-hidden="true" className="size-2 rounded-full bg-rose-500 motion-safe:animate-pulse" />
            Recording
          </span>
          <span data-testid="learn-recording-steps" className="shrink-0 text-[12px] text-[var(--text-secondary)]">
            {activeLearnRecording.stepCount ?? activeLearnRecording.steps?.length ?? 0} steps
          </span>
          {(activeLearnRecording.pausedForVerification || verificationRequired) && (
            <span data-testid="learn-recording-verification-notice" role="status" className="shrink-0 text-[11.5px] text-amber-600 dark:text-amber-400">
              Paused for your verification — complete it in the browser, then Resume automation below.
            </span>
          )}
          <Input
            size="sm"
            className="min-w-[160px] flex-1"
            value={learnNote}
            onValueChange={setLearnNote}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void addLearnNote();
              }
            }}
            placeholder="Add a note for this step…"
            aria-label="Recording note"
            data-testid="learn-recording-note-input"
          />
          <Button
            type="button"
            size="sm"
            material="clear"
            disabled={learnBusy || !learnNote.trim()}
            onClick={() => void addLearnNote()}
            data-testid="learn-recording-note-btn"
          >
            Add note
          </Button>
          <Button
            type="button"
            size="sm"
            material="clear"
            disabled={learnBusy}
            onClick={() => void cancelLearnRecording()}
            data-testid="learn-recording-cancel-btn"
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            material="tinted"
            disabled={learnBusy}
            onClick={() => void stopLearnRecording()}
            data-testid="learn-recording-stop-btn"
          >
            {learnBusy ? 'Saving…' : 'Stop & Save'}
          </Button>
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pt-1.5 pb-2.5">
        <div className="flex shrink-0 items-center gap-0.5 rounded-full bg-[var(--fill-tertiary)] p-1">
        <Button
          type="button" size="md" material="clear" className="w-10 !px-0" disabled={!controlEnabled}
          aria-label="Back" title="Back"
          onClick={() => void sendInput({ kind: 'history', delta: -1 })}
          icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
        />
        <Button
          type="button" size="md" material="clear" className="w-10 !px-0" disabled={!controlEnabled}
          aria-label="Forward" title="Forward"
          onClick={() => void sendInput({ kind: 'history', delta: 1 })}
          icon={<HugeiconsIcon icon={ArrowRight01Icon} />}
        />
        <Button
          type="button" size="md" material="clear" className="w-10 !px-0" disabled={!controlEnabled}
          aria-label="Reload page" title="Reload page"
          onClick={() => void sendInput({ kind: 'reload' })}
          icon={<HugeiconsIcon icon={RefreshIcon} />}
        />
        </div>
        <Input
          size="md"
          className="mx-auto min-w-[180px] flex-1 max-w-[720px] !rounded-full"
          value={urlInput}
          onValueChange={setUrlInput}
          onFocus={() => { urlFocusedRef.current = true; }}
          onBlur={() => { urlFocusedRef.current = false; }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              // No fresh frame (stale/broken/missing): don't navigate blind.
              // Launch below still uses the typed URL while disconnected.
              if (!controlEnabled) return;
              void queueAction(() => api.agentBrowserGoto(urlInput, 'user'), 'Navigation failed');
            }
          }}
          placeholder="Search with Brave or enter a URL"
          aria-label={`${browserShortName} URL`}
          data-testid="agent-browser-url-input"
        />
        {!connected && (
          <Button
            type="button" size="md" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]" disabled={launching}
            onClick={() => void launch()}
          >
            {launching ? 'Launching…' : 'Launch'}
          </Button>
        )}
        <Button
          type="button" size="md" material="clear" className="w-10 !px-0 shrink-0" disabled={previewRetrying}
          aria-label="Refresh preview" title="Refresh preview"
          onClick={() => void refresh({ force: true })}
          icon={<HugeiconsIcon icon={RefreshIcon} />}
        />
      </div>

      {(previewStale || (connected && preview?.error)) && (
        <div data-testid="agent-browser-connection-error" role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2">
          <span className="min-w-0 flex-1 text-[12px] text-[var(--text-primary)]">
            {previewPollError
              ? connected
                ? 'Connection lost — showing the last preview. Input is paused until the preview reconnects.'
                : 'Couldn’t reach the browser preview. The browser may be disconnected, or Mark may be unreachable.'
              : frameBroken
                ? 'Preview frame couldn’t be displayed. Input is paused — retry to recapture.'
                : previewStale
                  ? 'Preview stale — the last frame stopped updating (over 4s old). Input is paused until it reconnects.'
                  : `Preview degraded: ${preview?.error}`}
          </span>
          <Button type="button" size="sm" material="clear" disabled={previewRetrying} onClick={() => void refresh({ force: true })} data-testid="agent-browser-retry-preview">
            {previewRetrying ? 'Retrying…' : 'Retry preview'}
          </Button>
        </div>
      )}
      {actionError && (
        <div data-testid="agent-browser-action-error" role="alert" className="flex items-center gap-2 text-[11.5px] text-rose-600 dark:text-rose-400">
          <span className="min-w-0 flex-1">{actionError}</span>
          <Button type="button" size="sm" material="clear" aria-label="Dismiss error" onClick={() => setActionError('')}>Dismiss</Button>
        </div>
      )}
      {connected && verificationRequired && (
        <div ref={verificationBannerRef} tabIndex={-1} className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-3.5 py-3 space-y-2 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-info)]" data-testid="agent-browser-verification" role="alert">
          <div className="text-[13px] font-medium text-[var(--text-primary)]">Verification needs you</div>
          <p className="text-[12px] text-[var(--text-secondary)]">
            Automation is paused. Complete the check in the preview below yourself, tick the confirmation, then resume — for a paused task you can also choose Resume in chat. Mark never solves CAPTCHAs.
          </p>
          <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-primary)]">
            <input type="checkbox" checked={verificationConfirmed} onChange={(e) => setVerificationConfirmed(e.target.checked)} data-testid="agent-browser-verification-confirm" className="size-4 shrink-0 cursor-pointer accent-amber-500" />
            I completed the verification myself in this browser.
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button" size="sm" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
              disabled={resuming || !verificationConfirmed || !preview?.tabId}
              onClick={() => void resumeAutomation()}
              data-testid="agent-browser-resume"
              title={preview?.tabId ? (verificationConfirmed ? 'Resume automation after verification' : 'Confirm you completed the verification first') : 'Waiting for the browser tab…'}
            >
              {resuming ? 'Resuming…' : 'Resume automation'}
            </Button>
            {!preview?.tabId && (
              <span className="text-[11px] text-[var(--text-secondary)]">Waiting for the browser tab to be ready…</span>
            )}
            {preview?.tabId && !verificationConfirmed && !resuming && (
              <span className="text-[11px] text-[var(--text-secondary)]">Tick the confirmation above once you have finished the check.</span>
            )}
          </div>
          <p className="text-[12px] text-[var(--text-secondary)]">
            Tip: syncing signed-in Zen cookies — and preferring web_search — reduces repeat “I am not a robot” checks. Real CAPTCHAs still pause for you here; Mark never solves them.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {zenConnected ? (
              isMarkBrowser ? (
                <Button
                  type="button" size="sm" material="clear"
                  disabled={zenSyncBusy}
                  onClick={() => void syncZenCookies()}
                  data-testid="agent-browser-sync-zen-cookies"
                  title={`Copy signed-in Zen cookies into ${browserName}`}
                >
                  {zenSyncBusy ? 'Syncing…' : 'Sync Zen cookies'}
                </Button>
              ) : (
                <span className="text-[11px] text-[var(--text-secondary)]">Zen cookie sync applies to Mark Browser (Gecko), not Agent Chromium (CDP).</span>
              )
            ) : zenCheckFailed ? (
              <>
                <span className="text-[11px] text-[var(--text-secondary)]">Couldn’t check Zen Bridge status.</span>
                <Button type="button" size="sm" material="clear" onClick={() => void checkZenBridge()} data-testid="agent-browser-retry-zen-status">Check again</Button>
                {onOpenBrowserSettings && (
                  <Button type="button" size="sm" material="clear" onClick={onOpenBrowserSettings} data-testid="agent-browser-open-zen-settings" title="Open Settings → Browser & Zen to connect Zen Bridge">
                    Open Settings → Browser &amp; Zen
                  </Button>
                )}
              </>
            ) : zenConnected === false && onOpenBrowserSettings ? (
              <Button
                type="button" size="sm" material="clear"
                onClick={onOpenBrowserSettings}
                data-testid="agent-browser-open-zen-settings"
                title="Open Settings → Browser & Zen to connect Zen Bridge"
              >
                Open Settings → Browser &amp; Zen
              </Button>
            ) : zenConnected === false ? (
              <span className="text-[11px] text-[var(--text-secondary)]">
                Connect Zen Bridge in Settings → Browser &amp; Zen to sync signed-in cookies.
              </span>
            ) : (
              <span className="text-[11px] text-[var(--text-secondary)]">Checking Zen Bridge…</span>
            )}
            {zenSyncedMessage && (
              <span className="text-[11px] text-[var(--text-secondary)]" role="status" data-testid="agent-browser-zen-synced-message">
                {zenSyncedMessage}
              </span>
            )}
          </div>
        </div>
      )}
      <div className="flex min-h-0 flex-1 items-start justify-center px-3 pb-3" style={{ containerType: 'size' }}>
      <div
        ref={viewportRef}
        className="@container relative w-full overflow-hidden rounded-[16px] border border-[var(--stroke-secondary)] bg-black/70 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-info)]"
        style={{ aspectRatio: '16 / 9', width: 'min(100%, calc(100cqh * 16 / 9))', maxHeight: '100%' }}
        tabIndex={controlEnabled ? 0 : -1}
        role="application"
        aria-label={viewportLabel}
        aria-disabled={!controlEnabled}
        data-testid="agent-browser-viewport"
        onKeyDown={handleKeyDown}
        onPaste={(e) => {
          if (!controlEnabled) return;
          const text = e.clipboardData.getData('text/plain');
          if (text) {
            e.preventDefault();
            void sendInput({ kind: 'insert_text', text });
          }
        }}
        onCompositionEnd={(e) => {
          if (controlEnabled && e.data) void sendInput({ kind: 'insert_text', text: e.data });
        }}
        onMouseDown={(e) => { if (controlEnabled) e.currentTarget.focus(); }}
        onClick={(e) => {
          if (!controlEnabled || e.button !== 0) return;
          const pt = toPageCoords(e.clientX, e.clientY);
          if (pt) void sendInput({ kind: 'click', x: pt.x, y: pt.y, clickCount: e.detail === 2 ? 2 : 1 });
        }}
      >
        {showBrowserHome ? (
          <BrowserHome
            onNavigate={(url) => void queueAction(() => api.agentBrowserGoto(url, 'user'), 'Navigation failed')}
            onOpenToolTab={onOpenToolTab}
            onOpenBrowserSettings={onOpenBrowserSettings}
            onRefresh={() => void refresh()}
          />
        ) : screenshotSrc && !frameBroken ? (
          <div className="absolute inset-0">
            <img
              ref={imgRef}
              src={screenshotSrc}
              alt={previewStale ? `Last captured ${browserShortName} viewport (stale)` : `Live ${browserShortName} viewport`}
              className="absolute inset-0 h-full w-full object-contain"
              draggable={false}
              onError={() => setBrokenScreenshotSrc(screenshotSrc)}
            />
            {preview?.cursor && preview.cursor.width > 0 ? (<AgentCursorArrow fx={preview.cursor.x / preview.cursor.width} fy={preview.cursor.y / preview.cursor.height} pressedAt={preview.cursorPressedAt} />) : null}
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <div className="text-[13px] text-[var(--text-secondary)]">
              {connected
                ? frameBroken ? 'Preview frame couldn’t be displayed — retry above.' : preview?.error ? 'Preview couldn’t be captured — see the message above.' : previewPollError ? 'Preview unavailable — retry above.' : 'Capturing preview…'
                : isMarkBrowser
                  ? 'Launch Mark Browser to see and control it here — the agent uses this same dedicated Gecko browser, separate from your personal browser.'
                  : 'Launch the agent Chromium to see and control it here — it runs in an isolated agent profile, separate from your personal Chrome.'}
            </div>
            {!connected && (
              <Button
                type="button" size="md" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                disabled={launching}
                onClick={() => void launch()}
                data-testid="agent-browser-launch"
              >
                {launching ? 'Launching…' : `Launch ${browserShortName}`}
              </Button>
            )}
          </div>
        )}
      </div>
      </div>
      </div>
      <div data-testid="agent-browser-profile-label" className="truncate text-[11px] text-[var(--text-secondary)]">
        {agentBrowserProfileLabel(browserEngine)}
      </div>
      <div className="truncate text-[11.5px] text-[var(--text-secondary)]">
        {connected
          ? `${preview?.title || 'Page'} · ${preview?.url || ''}${controlLabel}`
          : previewPollError
            ? `${browserName} preview unavailable — could not reach Mark.`
            : `${browserShortName} is not running yet.`}
      </div>
      {connected && (
        <div className="hidden sm:block text-[11px] text-[var(--text-secondary)]">
          {verificationRequired ? 'Only you can interact with this tab right now.' : previewStale ? 'Input is paused until the preview reconnects.' : !hasLiveFrame ? 'Input is paused until the first preview frame arrives.' : 'Click, scroll or type in the preview to control this tab.'}
        </div>
      )}
    </div>
  );
};
