import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import type { AgentBrowserPreview } from '@shared/types';
import { api } from '../lib/api';
import { DUR, EASE_PANEL } from '../lib/motion';
import { AgentCursorArrow } from './AgentCursor';

/** Polls run every 700ms, so a frame older than this is no longer "live". */
export const LIVE_PREVIEW_STALE_MS = 4000;

export type LivePreviewStateKind = 'hidden' | 'live' | 'waiting' | 'interrupted';

export interface LivePreviewState {
  kind: LivePreviewStateKind;
  host: string;
  label: string;
  detail: string;
}

function hostOf(preview: AgentBrowserPreview | null | undefined): string {
  try {
    return preview?.url ? new URL(preview.url).host : '';
  } catch {
    return '';
  }
}

function shortError(error: string): string {
  return error.length > 120 ? `${error.slice(0, 117)}…` : error;
}

/**
 * Pure frame-state derivation (testable with fake frames): the preview must
 * never sit as a black box silently claiming to be live. Once a real frame
 * has been shown, any later disconnect, fetch failure, broken image or
 * stale capture surfaces as `interrupted`; a connected browser whose first
 * frame has not arrived yet is `waiting`. Before the first frame a
 * disconnected poll stays hidden — the narration pill covers that phase.
 */
export function deriveLivePreviewState(opts: {
  preview: AgentBrowserPreview | null;
  fetchFailed?: boolean;
  frameBroken?: boolean;
  hasShownFrame?: boolean;
  nowMs?: number;
}): LivePreviewState {
  const { preview, fetchFailed = false, frameBroken = false, hasShownFrame = false } = opts;
  const host = hostOf(preview);
  const verificationRequired = Boolean(preview?.verificationRequired);
  const screenshot = preview?.screenshotBase64 || null;
  const capturedAtMs = preview?.capturedAt ? Date.parse(preview.capturedAt) : NaN;
  const stale =
    Number.isFinite(capturedAtMs) && opts.nowMs !== undefined && opts.nowMs - capturedAtMs > LIVE_PREVIEW_STALE_MS;

  if (preview?.connected && screenshot && !frameBroken && !stale && !fetchFailed) {
    return {
      kind: 'live',
      host,
      label: verificationRequired
        ? host
          ? `Verification needed · ${host}`
          : 'Browser verification needed'
        : host
          ? `Browsing ${host}`
          : 'Agent is browsing',
      detail: '',
    };
  }

  if (preview?.connected && screenshot && (frameBroken || stale || fetchFailed)) {
    return {
      kind: 'interrupted',
      host,
      label: 'Live preview interrupted',
      detail: frameBroken
        ? "The latest frame couldn't be displayed. Retrying…"
        : fetchFailed
          ? 'Preview connection failed. Retrying…'
          : 'The preview frame stopped updating. Retrying…',
    };
  }

  if ((preview?.connected || verificationRequired) && !hasShownFrame) {
    return {
      kind: 'waiting',
      host,
      label: verificationRequired
        ? host
          ? `Verification needed · ${host}`
          : 'Browser verification needed'
        : 'Waiting for first browser frame',
      detail: verificationRequired
        ? 'The agent is paused until verification is complete.'
        : fetchFailed
          ? 'Preview connection failed. Retrying…'
          : 'The browser is starting…',
    };
  }

  if (hasShownFrame) {
    return {
      kind: 'interrupted',
      host,
      label: 'Live preview interrupted',
      detail: fetchFailed
        ? 'Preview connection failed. Retrying…'
        : preview?.error
          ? `Browser disconnected — ${shortError(preview.error)}`
          : preview?.connected
            ? 'The browser is connected but no frame is arriving. Retrying…'
            : 'Browser disconnected. Retrying…',
    };
  }

  return { kind: 'hidden', host, label: '', detail: '' };
}

function validViewport(preview: AgentBrowserPreview | null | undefined) {
  const vp = preview?.viewport;
  return vp && vp.width > 0 && vp.height > 0 ? vp : null;
}

/**
 * Live in-chat browser preview while the agent is driving the browser
 * (Mark-style in-stream computer card): polls the browser preview ~every
 * 700ms and renders the agent's real cursor gliding/clicking on screen.
 * Renders nothing until the browser is actually expected; after that every
 * failure (no frame, broken frame, disconnect, stale frame) is shown as an
 * honest placeholder instead of a blank box or a stale "live" pill.
 */
export const LiveBrowserPreview: React.FC<{ className?: string; posterSrc?: string }> = ({ className = '', posterSrc }) => {
  const [preview, setPreview] = useState<AgentBrowserPreview | null>(null);
  const [fetchFailed, setFetchFailed] = useState(false);
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null);
  const [hasShownFrame, setHasShownFrame] = useState(false);
  const [lastFrame, setLastFrame] = useState<AgentBrowserPreview | null>(null);
  // Wall-clock tick: stale derivation must flip even when polls stop
  // producing new state (a hung fetch keeps pending true forever and
  // repeated failures bail out of setState) — otherwise the last frame
  // sits claiming to be live indefinitely.
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let alive = true;
    let pending = false;
    const load = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const p = await api.getAgentBrowserPreview();
        if (!alive) return;
        setNowMs(Date.now());
        setFetchFailed(false);
        setPreview(p);
        if (p.connected && p.screenshotBase64) {
          setHasShownFrame(true);
          setLastFrame(p);
        }
      } catch {
        // Keep the last poll: deriveLivePreviewState turns a failed fetch
        // after a shown frame into an interrupted placeholder (below),
        // instead of leaving a stale frame claiming to be live forever.
        if (alive) {
          setNowMs(Date.now());
          setFetchFailed(true);
        }
      } finally {
        pending = false;
      }
    };
    void load();
    const id = setInterval(() => {
      setNowMs(Date.now());
      void load();
    }, 700);
    document.addEventListener('visibilitychange', load);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, []);

  const src = preview?.screenshotBase64 ? `data:image/jpeg;base64,${preview.screenshotBase64}` : null;
  const state = deriveLivePreviewState({
    preview,
    fetchFailed,
    frameBroken: Boolean(src && brokenSrc === src),
    hasShownFrame,
    nowMs,
  });

  const verificationRequired = Boolean(preview?.verificationRequired);
  const cursor = preview?.cursor;
  const hasCursor = Boolean(cursor && cursor.width > 0 && cursor.height > 0);
  const aspectPreview = validViewport(preview) ? preview : lastFrame;
  const vp = validViewport(aspectPreview);
  const aspectRatio = vp ? `${vp.width} / ${vp.height}` : '16 / 10';
  const isLive = state.kind === 'live';

  // Poster mode (completed-run receipt): until a live frame actually
  // arrives, show the run's final screenshot instead of a blank box —
  // and once the browser disconnects, fall back to it honestly.
  if (!isLive && posterSrc && !hasShownFrame) {
    return (
      <div
        className={`relative w-full overflow-hidden rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] ${className}`}
        data-testid="live-browser-preview"
        data-preview-state="poster"
      >
        <div className="relative block w-full" style={{ aspectRatio }}>
          <img
            src={posterSrc}
            alt="Last browser capture"
            className="absolute inset-0 h-full w-full object-cover object-top"
            draggable={false}
            loading="lazy"
          />
        </div>
        <div className="absolute bottom-3 left-3 inline-flex max-w-[75%] items-center gap-1.5 rounded-full bg-white/90 px-3 py-1.5 text-[12px] font-medium text-neutral-900 shadow-sm">
          <span className="truncate">{state.kind === 'hidden' ? 'Last browser capture' : state.label}</span>
        </div>
      </div>
    );
  }
  if (state.kind === 'hidden') return null;

  return (
    <motion.div
      initial={{ opacity: 0, y: 10, scale: 0.99, filter: 'blur(4px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      transition={{ duration: DUR.panel, ease: EASE_PANEL }}
      className={`relative w-full overflow-hidden rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--thin-bg)] ${className}`}
      data-testid="live-browser-preview"
      data-preview-state={state.kind}
    >
      <div className="relative block w-full" style={{ aspectRatio }}>
        {isLive && src ? (
          <>
            <img
              src={src}
              alt="Live agent browser"
              className="absolute inset-0 h-full w-full object-cover object-top"
              draggable={false}
              onError={() => setBrokenSrc(src)}
            />
            {hasCursor && cursor ? (
              <AgentCursorArrow
                fx={cursor.x / cursor.width}
                fy={cursor.y / cursor.height}
                pressedAt={preview?.cursorPressedAt}
              />
            ) : null}
          </>
        ) : (
          <div className="absolute inset-0 flex items-center justify-center px-4 py-6">
            <div
              role="status"
              data-testid={
                state.kind === 'interrupted' ? 'live-browser-preview-interrupted' : 'live-browser-preview-waiting'
              }
              className="flex max-w-[320px] flex-col items-center gap-1 text-center"
            >
              <span className="relative flex size-2 shrink-0" aria-hidden="true">
                <span
                  className={`relative inline-flex size-2 rounded-full ${state.kind === 'interrupted' ? 'bg-amber-500' : 'bg-[var(--text-tertiary)]'}`}
                />
              </span>
              <p className="text-[13px] font-medium text-[var(--text-primary)]">{state.label}</p>
              {state.detail ? (
                <p className="text-[12px] leading-relaxed text-[var(--text-secondary)]">{state.detail}</p>
              ) : null}
            </div>
          </div>
        )}
      </div>
      {isLive ? (
        <div className="absolute bottom-3 left-3 inline-flex max-w-[75%] items-center gap-1.5 rounded-full bg-white/90 px-3 py-1.5 text-[12px] font-medium text-neutral-900 shadow-sm max-sm:bottom-2 max-sm:left-2 max-sm:max-w-[85%]">
          <span className="relative flex size-2 shrink-0" aria-hidden="true">
            {!verificationRequired && (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" />
            )}
            <span className={`relative inline-flex size-2 rounded-full ${verificationRequired ? 'bg-amber-500' : 'bg-emerald-600'}`} />
          </span>
          <span className="truncate">{state.label}</span>
        </div>
      ) : null}
    </motion.div>
  );
};