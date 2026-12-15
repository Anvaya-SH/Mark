import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import {
  LIVE_CONNECT_TIMEOUT_MS,
  LiveConversationModal,
  liveStatusCopy,
  liveStatusOnSocketClose,
} from '../src/components/LiveConversationModal';
import {
  LIVE_PREVIEW_STALE_MS,
  LiveBrowserPreview,
  deriveLivePreviewState,
} from '../src/components/LiveBrowserPreview';
import type { AgentBrowserPreview } from '@shared/types';

// B23 round 2: state honesty after the fact — connect-timeout race (mic
// permission included), error/close teardown so tracks and audioLevel do
// not outlive the socket, frames/transcriptions landing after close must
// be discarded, PTT recorder error paths clean up, every Dialog close
// path tears down synchronously, and the preview stale check keeps
// ticking even when polls hang. No jsdom harness in this repo: pure
// exported helpers with fake frames + SSR markup + source-order guards,
// mirroring tests/liveConversationPolish.test.tsx. No real mic/camera/
// socket calls anywhere below.

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const modalSrc = () => read('src/components/LiveConversationModal.tsx');
const previewSrc = () => read('src/components/LiveBrowserPreview.tsx');
const noop = () => {};

const sliceBetween = (src: string, start: string, end: string) => {
  const a = src.indexOf(start);
  const b = end ? src.indexOf(end, a + start.length) : src.length;
  expect(a, 'start marker: ' + start).toBeGreaterThanOrEqual(0);
  expect(b, 'end marker: ' + end).toBeGreaterThan(a);
  return src.slice(a, b);
};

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

const CAPTURED = Date.parse('2026-12-14T09:30:00.000Z');

/* ---------------- pure transition honesty ---------------- */

describe('B23 round2 — socket transitions stay honest after teardown', () => {
  it('keeps the 10s connect budget as the single timeout constant', () => {
    expect(LIVE_CONNECT_TIMEOUT_MS).toBe(10_000);
  });

  it('maps intentional closes from every state without resurrecting live', () => {
    expect(liveStatusOnSocketClose('connected', true)).toBe('ended');
    expect(liveStatusOnSocketClose('connecting', true)).toBe('idle');
    expect(liveStatusOnSocketClose('error', true)).toBe('idle');
    expect(liveStatusOnSocketClose('ended', true)).toBe('idle');
    expect(liveStatusOnSocketClose('idle', true)).toBe('idle');
  });

  it('maps unexpected closes: live drops end, never-opened errors, terminal states hold', () => {
    expect(liveStatusOnSocketClose('connected', false)).toBe('ended');
    expect(liveStatusOnSocketClose('connecting', false)).toBe('error');
    expect(liveStatusOnSocketClose('error', false)).toBe('error');
    expect(liveStatusOnSocketClose('ended', false)).toBe('ended');
    expect(liveStatusOnSocketClose('idle', false)).toBe('idle');
  });

  it('never claims muted/live outside a connected socket, and loading wins over stale state', () => {
    expect(liveStatusCopy('idle', { muted: true, hasLiveKey: true }).label).toBe('Ready to go live');
    expect(liveStatusCopy('error', { muted: true }).tone).toBe('error');
    expect(liveStatusCopy('ended', { muted: true }).tone).toBe('ended');
    expect(liveStatusCopy('error', { loadingConfig: true }).label).toBe('Checking live setup…');
    expect(liveStatusCopy('connected', { muted: true }).label).toBe('Live · microphone muted');
  });
});

/* ---------------- stale preview thresholds ---------------- */

describe('B23 round2 — preview stale threshold and precedence (fake frames)', () => {
  it('is live at exactly the stale budget and interrupted 1ms past it', () => {
    expect(LIVE_PREVIEW_STALE_MS).toBe(4000);
    expect(deriveLivePreviewState({ preview: fakeFrame(), nowMs: CAPTURED + 4000 }).kind).toBe('live');
    const stale = deriveLivePreviewState({ preview: fakeFrame(), nowMs: CAPTURED + 4001 });
    expect(stale.kind).toBe('interrupted');
    expect(stale.detail).toContain('stopped updating');
  });

  it('prefers broken-frame, then fetch failure, then stale in its detail', () => {
    const broken = deriveLivePreviewState({
      preview: fakeFrame(),
      frameBroken: true,
      fetchFailed: true,
      nowMs: CAPTURED + 60_000,
    });
    expect(broken.detail).toContain("couldn't be displayed");
    const fetchDead = deriveLivePreviewState({
      preview: fakeFrame(),
      fetchFailed: true,
      nowMs: CAPTURED + 60_000,
    });
    expect(fetchDead.detail).toContain('connection failed');
    expect(fetchDead.detail).not.toContain('stopped updating');
  });

  it('a disconnected poll carrying an old screenshot is interrupted, never live', () => {
    const gone = deriveLivePreviewState({
      preview: fakeFrame({ connected: false }),
      hasShownFrame: true,
      nowMs: CAPTURED + 1000,
    });
    expect(gone.kind).toBe('interrupted');
    const starved = deriveLivePreviewState({
      preview: fakeFrame({ screenshotBase64: null }),
      hasShownFrame: true,
      nowMs: CAPTURED + 60_000,
    });
    expect(starved.kind).toBe('interrupted');
  });

  it('verification plus a stale frame reads interrupted, not browsing', () => {
    const state = deriveLivePreviewState({
      preview: fakeFrame({ verificationRequired: true }),
      hasShownFrame: true,
      nowMs: CAPTURED + 60_000,
    });
    expect(state.kind).toBe('interrupted');
    expect(state.label).toBe('Live preview interrupted');
  });

  it('ticks the wall clock every poll so a hung fetch still goes stale', () => {
    const src = previewSrc();
    expect(src).toContain('const [nowMs, setNowMs] = useState(() => Date.now());');
    expect(src).toContain('setNowMs(Date.now());');
    expect(src).toContain('}, 700);');
    // Derivation reads the tick state, not a one-shot render-time clock.
    expect(src).toContain('nowMs,');
    expect(src).not.toContain('nowMs: Date.now()');
  });

  it('renders nothing on first paint (no fabricated live box)', () => {
    expect(renderToStaticMarkup(<LiveBrowserPreview />)).toBe('');
  });
});

/* ---------------- connect timeout race + teardown ---------------- */

describe('B23 round2 — connect timeout covers mic wait; error/close tear audio down', () => {
  it('arms exactly one 10s timeout before getUserMedia, cancelled on open/error/close/stop', () => {
    const src = modalSrc();
    expect(src.split('}, LIVE_CONNECT_TIMEOUT_MS);').length - 1).toBe(1);
    const timeoutIdx = src.indexOf('connectTimeoutRef.current = setTimeout');
    const gumIdx = src.indexOf('navigator.mediaDevices.getUserMedia');
    expect(timeoutIdx).toBeGreaterThanOrEqual(0);
    expect(timeoutIdx).toBeLessThan(gumIdx);
    expect(src.split('clearConnectTimeout();').length - 1).toBeGreaterThanOrEqual(4);
    expect(src).toContain("setErrorMsg('Live connection timed out.");
  });

  it('guards late async landings with the session generation before any side effect', () => {
    const src = modalSrc();
    // Socket open for a closed modal sends no setup frame.
    expect(src).toContain('if (liveSessionRef.current !== session || !openRef.current) return;');
    // Processor frames from a dead session neither send nor move the level.
    const processor = sliceBetween(src, 'processor.onaudioprocess = (e) => {', 'source.connect(processor);');
    expect(processor.indexOf('liveSessionRef.current !== session')).toBeLessThan(
      processor.indexOf('e.inputBuffer.getChannelData(0)')
    );
    expect(processor).toContain('if (!mutedRef.current && ws.readyState === WebSocket.OPEN)');
  });

  it('discards in-flight socket frames after End/timeout/close before append or playback', () => {
    const src = modalSrc();
    const onmessage = sliceBetween(src, 'ws.onmessage = async (event) => {', 'ws.onerror = () => {');
    const guardIdx = onmessage.indexOf("wsStatusRef.current !== 'connected'");
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(guardIdx).toBeLessThan(onmessage.indexOf('for (const part of parts)'));
    expect(onmessage).toContain('liveSessionRef.current !== session || !openRef.current');
  });

  it('onerror tears down then re-asserts error; onclose tears down then re-asserts the mapped state', () => {
    const src = modalSrc();
    const onerror = sliceBetween(src, 'ws.onerror = () => {', 'ws.onclose = () => {');
    expect(onerror.indexOf('stopLiveAudio();')).toBeLessThan(onerror.indexOf("setWs('error')"));
    expect(onerror).toContain('clearConnectTimeout();');
    const onclose = sliceBetween(src, 'ws.onclose = () => {', 'const audioCtx = new AudioContext');
    expect(onclose).toContain('const next = liveStatusOnSocketClose(prev, intentional);');
    expect(onclose.indexOf('stopLiveAudio();')).toBeLessThan(onclose.indexOf('setWs(next);'));
    // The ended transcript line survives the teardown ordering.
    expect(onclose).toContain("appendEntry('system', 'Live stream ended.')");
  });

  it('a start failure landing after cancel/timeout/close cannot resurrect error over idle', () => {
    const src = modalSrc();
    const start = sliceBetween(src, 'const startGeminiLiveSession', 'const toggleMute');
    const catchIdx = start.indexOf('Microphone access denied or unavailable.');
    const guardIdx = start.indexOf('if (liveSessionRef.current !== session || !openRef.current) return;', catchIdx - 400);
    expect(catchIdx).toBeGreaterThanOrEqual(0);
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(guardIdx).toBeLessThan(catchIdx);
  });
});

/* ---------------- mute + level reset ---------------- */

describe('B23 round2 — mute is track.enabled only; stop zeroes the level', () => {
  it('mute flips track.enabled (never stops tracks) and zeroes audioLevel synchronously', () => {
    const src = modalSrc();
    const mute = sliceBetween(src, 'const toggleMute', 'const runVoiceTurn');
    expect(mute).toContain('track.enabled = !next');
    expect(mute).toContain('if (next) setAudioLevel(0);');
    expect(mute).not.toContain('.stop()');
  });

  it('stopLiveAudio is the teardown that stops tracks and resets level + mute', () => {
    const src = modalSrc();
    const stop = sliceBetween(src, 'const stopLiveAudio', 'const stopPttRecorder');
    expect(stop).toContain('for (const track of streamRef.current.getTracks()) track.stop();');
    expect(stop).toContain('setAudioLevel(0);');
    expect(stop).toContain('mutedRef.current = false;');
    expect(stop).toContain('setMuted(false);');
    expect(stop).toContain('clearConnectTimeout();');
    expect(stop).toContain('liveSessionRef.current += 1;');
  });
});

/* ---------------- post-close async discards ---------------- */

describe('B23 round2 — transcription/turn results landing after close are discarded', () => {
  it('re-guards the PTT transcribe result by stop generation before any turn runs', () => {
    const src = modalSrc();
    const ptt = sliceBetween(src, 'const togglePushToTalk', 'const statusCopy');
    const transcribeIdx = ptt.indexOf('await api.transcribeAudio(blob');
    const guardIdx = ptt.indexOf('pttGenerationRef.current !== stopGeneration || pttDiscardRef.current || !openRef.current');
    const turnIdx = ptt.indexOf('await runVoiceTurn(tr.text)');
    expect(transcribeIdx).toBeGreaterThanOrEqual(0);
    expect(guardIdx).toBeGreaterThan(transcribeIdx);
    expect(guardIdx).toBeLessThan(turnIdx);
    expect(ptt).toContain('const stopGeneration = pttGenerationRef.current;');
    expect(ptt).toContain('if (pttGenerationRef.current === stopGeneration && openRef.current)');
  });

  it('voice-turn reply speech/append and its error path both require the modal still open', () => {
    const src = modalSrc();
    const turn = sliceBetween(src, 'const runVoiceTurn', 'const togglePushToTalk');
    const sendIdx = turn.indexOf('await api.sendLiveVoiceTurn(clean, conversationId)');
    const guardIdx = turn.indexOf('if (!openRef.current) return;', sendIdx);
    expect(guardIdx).toBeGreaterThan(sendIdx);
    expect(turn.indexOf('speechSynthesis.speak(utter)')).toBeGreaterThan(guardIdx);
    expect(turn).toContain('if (openRef.current) setErrorMsg(err instanceof Error ? err.message : ' + "'Live turn failed.');");
  });

  it('PTT recorder error and start() failure stop tracks and clear recording state', () => {
    const src = modalSrc();
    const ptt = sliceBetween(src, 'const togglePushToTalk', 'const statusCopy');
    expect(ptt).toContain('rec.onerror = () => {');
    expect(ptt).toContain('if (recFailed || pttDiscardRef.current || !openRef.current) return;');
    expect(ptt).toContain('setPttRecording(false);');
    const startCatch = ptt.indexOf('catch (startErr)');
    expect(startCatch).toBeGreaterThan(ptt.indexOf('rec.start()'));
    expect(ptt.slice(startCatch)).toContain('stream.getTracks()) t.stop()');
    expect(ptt).toContain('if (pttGenerationRef.current !== generation || !openRef.current) return;');
  });
});

/* ---------------- close routing, focus, preserved config ---------------- */

describe('B23 round2 — every close path tears down via handleClose; live config preserved', () => {
  it('routes Dialog onOpenChange and the API-keys jump through handleClose', () => {
    const src = modalSrc();
    expect(src).toContain('onOpenChange={(next) => !next && handleClose()}');
    expect(src).not.toContain('onOpenChange={(next) => !next && onClose()}');
    const keysIdx = src.indexOf('data-testid="live-open-api-keys"');
    expect(keysIdx).toBeGreaterThan(0);
    expect(src.slice(keysIdx - 400, keysIdx)).toContain('handleClose();');
  });

  it('handleClose restores focus before discarding PTT/audio and before onClose fires', () => {
    const src = modalSrc();
    const close = sliceBetween(src, 'const handleClose = useCallback', '// Remember the last element');
    const restore = close.indexOf('restoreFocus();');
    const discardPtt = close.indexOf('stopPttRecorder(true);');
    const stopAudio = close.indexOf('stopLiveAudio();');
    const notify = close.indexOf('onCloseRef.current();');
    expect(restore).toBeGreaterThanOrEqual(0);
    expect(restore).toBeLessThan(discardPtt);
    expect(discardPtt).toBeLessThan(stopAudio);
    expect(stopAudio).toBeLessThan(notify);
  });

  it('preserves the fast-VAD live defaults and conditional MINIMAL thinking verbatim', () => {
    const src = modalSrc();
    expect(src).toContain('silenceDurationMs: 450');
    expect(src).toContain('prefixPaddingMs: 50');
    expect(src).toContain("startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH'");
    expect(src).toContain("endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH'");
    expect(src).toContain("config.liveModel.includes('gemini-4-live')");
    expect(src).toContain("config.liveModel.includes('gemini-3.1-flash-live')");
    expect(src).toContain("{ thinkingConfig: { thinkingLevel: 'MINIMAL' } }");
  });

  it('SSR open state carries the modal testids and no resurrected docked pill', () => {
    const html = renderToStaticMarkup(<LiveConversationModal open onClose={noop} />);
    expect(html).toContain('data-testid="live-conversation-modal"');
    expect(html).toContain('data-testid="live-status"');
    expect(html).toContain('data-live-status="idle"');
    expect(html).toContain('data-testid="live-ptt-btn"');
    expect(html).toContain('data-testid="live-text-input"');
    expect(html).toContain('data-testid="live-close-btn"');
    expect(html).not.toContain('live-dock-btn');
    expect(modalSrc()).not.toContain('live-dock-btn');
  });

  it('SSR closed state renders no dialog chrome', () => {
    const html = renderToStaticMarkup(<LiveConversationModal open={false} onClose={noop} />);
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain('live-status');
    expect(html).not.toContain('live-ptt-btn');
  });
});