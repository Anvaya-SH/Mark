import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  CallEnd01Icon,
  Cancel01Icon,
  Key01Icon,
  Mic01Icon,
  MicOff01Icon,
  SentIcon,
  SparklesIcon,
  VoiceIcon,
  VolumeHighIcon,
} from '@hugeicons/core-free-icons';
import type { LiveSessionConfig } from '@shared/types';
import { api } from '../lib/api';
import { Button } from './ui/Button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/overlays';
import { Input } from './ui/fields';

export interface LiveConversationModalProps {
  open: boolean;
  onClose: () => void;
  onOpenApiKeys?: () => void;
  onTurnCompleted?: (userText: string, assistantText: string) => void;
  conversationId?: string;
}

interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
}

export type LiveWsStatus = 'idle' | 'connecting' | 'connected' | 'error' | 'ended';

/** Give up on a socket that never opens instead of spinning on "Connecting…" forever. */
export const LIVE_CONNECT_TIMEOUT_MS = 10000;

export interface LiveStatusCopy {
  label: string;
  detail: string;
  tone: 'live' | 'connecting' | 'error' | 'ended' | 'idle';
}

/** Honest one-line state for the live socket: idle, connecting, live (muted or not), failed, ended. */
export function liveStatusCopy(
  status: LiveWsStatus,
  opts: { loadingConfig?: boolean; muted?: boolean; hasLiveKey?: boolean; configFailed?: boolean } = {}
): LiveStatusCopy {
  if (opts.loadingConfig) {
    return { label: 'Checking live setup…', detail: 'Loading session configuration', tone: 'connecting' };
  }
  switch (status) {
    case 'connecting':
      return { label: 'Connecting…', detail: 'Opening the live audio stream', tone: 'connecting' };
    case 'connected':
      return opts.muted
        ? { label: 'Live · microphone muted', detail: "Mark can't hear you until you unmute", tone: 'live' }
        : { label: 'Live audio active', detail: 'Listening — speak, or end the stream when done', tone: 'live' };
    case 'error':
      return { label: 'Live stream failed', detail: 'See the message below, or use Push-to-Talk', tone: 'error' };
    case 'ended':
      return { label: 'Live stream ended', detail: 'Restart the stream, or use Push-to-Talk', tone: 'ended' };
    default:
      return opts.configFailed
        ? { label: 'Live setup unavailable', detail: 'Push-to-Talk and typing below still work', tone: 'idle' }
        : {
            label: opts.hasLiveKey ? 'Ready to go live' : 'Voice fallback ready',
            detail: opts.hasLiveKey ? 'Start the stream when you are ready' : 'Push-to-Talk or type below',
            tone: 'idle',
          };
  }
}

/**
 * Socket-close transition. An intentional end of a live stream reads
 * "ended"; cancelling a connection that never opened resets to idle. An
 * unexpected close while live reads "ended", and one while still
 * connecting is an error — never a silent reset to idle.
 */
export function liveStatusOnSocketClose(prev: LiveWsStatus, intentional: boolean): LiveWsStatus {
  if (intentional) return prev === 'connected' ? 'ended' : 'idle';
  if (prev === 'connected') return 'ended';
  if (prev === 'connecting') return 'error';
  return prev;
}

export const LIVE_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Focusable candidates inside the live panel (mirrors SearchModal's collector). */
export function getLiveFocusableElements(container: ParentNode | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(LIVE_FOCUSABLE_SELECTOR)).filter((el) => {
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.tabIndex < 0) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
  });
}

/** Tab trap: wraps at both ends; focus outside the panel enters at an end. -1 when nothing is focusable. */
export function trapLiveTabIndex(count: number, currentIndex: number, shiftKey: boolean): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  if (shiftKey) return currentIndex === 0 ? count - 1 : currentIndex - 1;
  return currentIndex === count - 1 ? 0 : currentIndex + 1;
}
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

export const LiveConversationModal: React.FC<LiveConversationModalProps> = ({
  open,
  onClose,
  onOpenApiKeys,
  onTurnCompleted,
  conversationId,
}) => {
  const [config, setConfig] = useState<LiveSessionConfig | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [wsStatus, setWsStatus] = useState<LiveWsStatus>('idle');
  const [muted, setMuted] = useState(false);
  const [configFailed, setConfigFailed] = useState(false);
  const [pttRecording, setPttRecording] = useState(false);
  const [busyTurn, setBusyTurn] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [draftInput, setDraftInput] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptEntry[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const nextPlayTimeRef = useRef(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const pttChunksRef = useRef<Blob[]>([]);
  const panelRef = useRef<HTMLDivElement>(null);
  const outsideFocusRef = useRef<HTMLElement | null>(null);
  const closingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const wsStatusRef = useRef<LiveWsStatus>('idle');
  const mutedRef = useRef(false);
  const intentionalCloseRef = useRef(false);
  const liveSessionRef = useRef(0);
  const pttGenerationRef = useRef(0);
  const pttDiscardRef = useRef(false);
  const connectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const appendEntry = useCallback((role: TranscriptEntry['role'], text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setTranscript((prev) => [
      ...prev.slice(-14),
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role, text: clean },
    ]);
  }, []);

  const setWs = useCallback((next: LiveWsStatus) => {
    wsStatusRef.current = next;
    setWsStatus(next);
  }, []);

  const cancelSpeech = useCallback(() => {
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }, []);

  const clearConnectTimeout = useCallback(() => {
    if (connectTimeoutRef.current) {
      clearTimeout(connectTimeoutRef.current);
      connectTimeoutRef.current = null;
    }
  }, []);

  const stopLiveAudio = useCallback(() => {
    liveSessionRef.current += 1;
    intentionalCloseRef.current = true;
    clearConnectTimeout();
    cancelSpeech();
    try {
      processorRef.current?.disconnect();
    } catch {
      // ignore
    }
    processorRef.current = null;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    if (playCtxRef.current) {
      playCtxRef.current.close().catch(() => {});
      playCtxRef.current = null;
    }
    nextPlayTimeRef.current = 0;
    setWs(liveStatusOnSocketClose(wsStatusRef.current, true));
    mutedRef.current = false;
    setMuted(false);
    setAudioLevel(0);
  }, [cancelSpeech, clearConnectTimeout, setWs]);

  const stopPttRecorder = useCallback((discard = false) => {
    pttDiscardRef.current = discard;
    pttGenerationRef.current += 1;
    const rec = mediaRecorderRef.current;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    mediaRecorderRef.current = null;
    setPttRecording(false);
  }, []);

  useEffect(() => {
    if (!open) {
      stopPttRecorder(true);
      stopLiveAudio();
      return;
    }
    closingRef.current = false;
    // Fresh session each open: no stale transcript, status or config from a
    // previous sitting can masquerade as the current one.
    setConfig(null);
    setConfigFailed(false);
    setErrorMsg(null);
    setWs('idle');
    mutedRef.current = false;
    setMuted(false);
    setTranscript([]);
    setLoadingConfig(true);
    let cancelled = false;
    api
      .getLiveSessionConfig()
      .then((cfg) => {
        if (cancelled) return;
        setConfig(cfg);
        setConfigFailed(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setConfigFailed(true);
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load live session configuration.');
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false);
      });

    return () => {
      cancelled = true;
      stopPttRecorder(true);
      stopLiveAudio();
    };
  }, [open, setWs, stopLiveAudio, stopPttRecorder]);

  const restoreFocus = useCallback(() => {
    const target = outsideFocusRef.current;
    if (target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }, []);

  // Close + restore focus first, so the trap's focusin guard cannot pull
  // focus back into the exiting panel. Closing also discards any in-flight
  // push-to-talk recording instead of transcribing/speaking behind the
  // closed modal, and stops the live socket/mic immediately.
  const handleClose = useCallback(() => {
    closingRef.current = true;
    restoreFocus();
    stopPttRecorder(true);
    stopLiveAudio();
    onCloseRef.current();
  }, [restoreFocus, stopLiveAudio, stopPttRecorder]);

  // Remember the last element focused outside the panel, so close can restore it.
  useEffect(() => {
    const record = (e: FocusEvent) => {
      if (openRef.current || closingRef.current) return;
      if (e.target instanceof HTMLElement) outsideFocusRef.current = e.target;
    };
    document.addEventListener('focusin', record, true);
    return () => document.removeEventListener('focusin', record, true);
  }, []);

  // Initial focus lands on the close button; closes that bypass handleClose
  // (footer DialogClose, shared backdrop) still restore focus here.
  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      closingRef.current = false;
      const panel = panelRef.current;
      const active = document.activeElement;
      if (panel && (!active || !panel.contains(active))) {
        const target =
          panel.querySelector<HTMLElement>('[data-testid="live-close-btn"]') ?? getLiveFocusableElements(panel)[0];
        target?.focus({ preventScroll: true });
      }
      return;
    }
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreFocus();
      closingRef.current = false;
    }
  }, [open, restoreFocus]);

  // Dialog keyboard contract: Tab trapped in the panel, Escape closes.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      const panel = panelRef.current;
      if (!panel || e.key !== 'Tab') return;
      const focusables = getLiveFocusableElements(panel);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const idx = focusables.indexOf(document.activeElement as HTMLElement);
      const atEdge = idx < 0 || (e.shiftKey ? idx === 0 : idx === focusables.length - 1);
      if (atEdge) {
        e.preventDefault();
        focusables[trapLiveTabIndex(focusables.length, idx, e.shiftKey)]?.focus({ preventScroll: true });
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (closingRef.current) return;
      const panel = panelRef.current;
      const t = e.target;
      if (!panel || !(t instanceof Node) || panel.contains(t)) return;
      getLiveFocusableElements(panel)[0]?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [open, handleClose]);
  const playPcm24k = useCallback((base64Data: string) => {
    try {
      const pcm16 = base64ToInt16(base64Data);
      if (pcm16.length === 0) return;
      const ctx = playCtxRef.current || new AudioContext({ sampleRate: 24000 });
      playCtxRef.current = ctx;
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      const float32 = new Float32Array(pcm16.length);
      for (let i = 0; i < pcm16.length; i++) {
        float32[i] = pcm16[i] / 32768;
      }
      const buffer = ctx.createBuffer(1, float32.length, 24000);
      buffer.copyToChannel(float32, 0);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(ctx.destination);
      const now = ctx.currentTime;
      const startAt = Math.max(now, nextPlayTimeRef.current);
      src.start(startAt);
      nextPlayTimeRef.current = startAt + buffer.duration;
    } catch {
      // ignore playback decode errors
    }
  }, []);

  const startGeminiLiveSession = async () => {
    if (!config?.hasGeminiKey || !config.wsEndpoint || wsStatusRef.current === 'connecting' || wsStatusRef.current === 'connected') return;
    const session = ++liveSessionRef.current;
    intentionalCloseRef.current = false;
    mutedRef.current = false;
    setMuted(false);
    setErrorMsg(null);
    setWs('connecting');
    clearConnectTimeout();
    // The 10s budget covers the whole connecting phase (mic permission +
    // socket open), not just the socket: a permission prompt that is never
    // answered must not spin on "Connecting…" forever. stopLiveAudio bumps
    // the session, so a late getUserMedia resolution after timeout/cancel
    // is discarded by the session guard below (tracks stopped, no socket).
    connectTimeoutRef.current = setTimeout(() => {
      if (liveSessionRef.current !== session || wsStatusRef.current !== 'connecting') return;
      stopLiveAudio();
      setWs('error');
      setErrorMsg('Live connection timed out. Check your connection and try again, or use Push-to-Talk.');
    }, LIVE_CONNECT_TIMEOUT_MS);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      if (liveSessionRef.current !== session || !openRef.current) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      streamRef.current = stream;

      const wsUrl =
        config.geminiApiKey && !config.wsEndpoint.includes('key=')
          ? `${config.wsEndpoint}${config.wsEndpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(config.geminiApiKey)}`
          : config.wsEndpoint;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (liveSessionRef.current !== session || !openRef.current) return;
        clearConnectTimeout();
        setWs('connected');
        const modelName = config.liveModel.startsWith('models/')
          ? config.liveModel
          : `models/${config.liveModel}`;
        ws.send(
          JSON.stringify({
            setup: {
              model: modelName,
              generationConfig: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: 'Aoede' },
                  },
                },
                // Lowest-latency thinking on models that expose thinkingLevel.
                ...(config.liveModel.includes('gemini-4-live') || config.liveModel.includes('gemini-3.1-flash-live')
                  ? { thinkingConfig: { thinkingLevel: 'MINIMAL' } }
                  : {}),
              },
              // Fast endpointing: default server silence (~800ms) is the main
              // perceived turn latency; 450ms + sensitive ends cuts it ~350ms.
              realtimeInputConfig: {
                automaticActivityDetection: {
                  disabled: false,
                  startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
                  endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
                  prefixPaddingMs: 50,
                  silenceDurationMs: 450,
                },
              },
              systemInstruction: {
                parts: [
                  {
                    text: `You are Mark by Anvaya.sh — keep replies concise (1-2 crisp sentences), direct, and genuinely helpful.${(config as { vibeFragment?: string }).vibeFragment ? `\n\n${(config as { vibeFragment?: string }).vibeFragment}` : ''}`, 
                  },
                ],
              },
            },
          })
        );
        appendEntry('system', `Connected to ${config.liveModel} live stream.`);
      };

      ws.onmessage = async (event) => {
        try {
          const raw = typeof event.data === 'string' ? event.data : await (event.data as Blob).text();
          const msg = JSON.parse(raw) as {
            serverContent?: {
              modelTurn?: {
                parts?: Array<{
                  text?: string;
                  inlineData?: { mimeType?: string; data?: string };
                }>;
              };
            };
          };
          const parts = msg.serverContent?.modelTurn?.parts || [];
          // Frames that land after End/timeout/close belong to a dead
          // session: never append or play them (playback would even
          // recreate an AudioContext behind the closed modal).
          if (liveSessionRef.current !== session || !openRef.current || wsStatusRef.current !== 'connected') return;
          for (const part of parts) {
            if (part.text) appendEntry('assistant', part.text);
            if (part.inlineData?.data) playPcm24k(part.inlineData.data);
          }
        } catch {
          // ignore non-JSON frames
        }
      };

      ws.onerror = () => {
        if (liveSessionRef.current !== session || intentionalCloseRef.current) return;
        clearConnectTimeout();
        // Tear the mic/processor/playback down with the socket: leaving
        // them running kept audioLevel moving over an error status and
        // leaked tracks into the next attempt. stopLiveAudio bumps the
        // session (so the trailing onclose is ignored) and re-derives
        // status, so re-assert the honest error afterwards.
        stopLiveAudio();
        setWs('error');
        setErrorMsg('Gemini Live WebSocket connection failed. Check your Gemini API Key or use Push-to-Talk.');
      };

      ws.onclose = () => {
        if (liveSessionRef.current !== session) return;
        clearConnectTimeout();
        const prev = wsStatusRef.current;
        const intentional = intentionalCloseRef.current;
        if (!intentional && prev === 'connecting') {
          setErrorMsg('Live connection closed before it opened. Check your Gemini API Key or use Push-to-Talk.');
        }
        if (!intentional && prev === 'connected') {
          appendEntry('system', 'Live stream ended.');
        }
        const next = liveStatusOnSocketClose(prev, intentional);
        // An unexpected drop must also stop the mic/processor/playback —
        // otherwise tracks leak into a later attempt and audioLevel keeps
        // moving over the ended/error status. stopLiveAudio re-derives
        // status from the still-current one, so re-assert next after it.
        stopLiveAudio();
        setWs(next);
      };

      const audioCtx = new AudioContext({ sampleRate: 16000 });
      audioCtxRef.current = audioCtx;
      if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(2048, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        if (liveSessionRef.current !== session) return;
        const input = e.inputBuffer.getChannelData(0);
        let peak = 0;
        const pcm16 = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          if (Math.abs(s) > peak) peak = Math.abs(s);
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        setAudioLevel(mutedRef.current ? 0 : peak);
        if (!mutedRef.current && ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              realtimeInput: {
                mediaChunks: [
                  {
                    mimeType: 'audio/pcm;rate=16000',
                    data: arrayBufferToBase64(pcm16.buffer),
                  },
                ],
              },
            })
          );
        }
      };

      source.connect(processor);
      processor.connect(audioCtx.destination);
    } catch (err) {
      // A failure landing after Cancel/timeout/close (session bumped or
      // modal shut) must not resurrect an error over the idle/ended state
      // the user actually chose.
      if (liveSessionRef.current !== session || !openRef.current) return;
      stopLiveAudio();
      setWs('error');
      setErrorMsg(err instanceof Error ? err.message : 'Microphone access denied or unavailable.');
    }
  };

  const toggleMute = useCallback(() => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) setAudioLevel(0);
    for (const track of streamRef.current?.getAudioTracks() ?? []) track.enabled = !next;
  }, []);
  const runVoiceTurn = async (text: string) => {
    const clean = text.trim();
    if (!clean || busyTurn) return;
    setBusyTurn(true);
    setErrorMsg(null);
    appendEntry('user', clean);
    try {
      const res = await api.sendLiveVoiceTurn(clean, conversationId);
      if (!openRef.current) return;
      const reply = res.reply || 'Done.';
      appendEntry('assistant', reply);
      onTurnCompleted?.(clean, reply);
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(reply);
          utter.rate = 1.04;
          window.speechSynthesis.speak(utter);
        } catch {
          // ignore
        }
      }
    } catch (err) {
      if (openRef.current) setErrorMsg(err instanceof Error ? err.message : 'Live turn failed.');
    } finally {
      setBusyTurn(false);
    }
  };

  const togglePushToTalk = async () => {
    if (pttRecording) {
      stopPttRecorder(false);
      return;
    }
    pttDiscardRef.current = false;
    const generation = ++pttGenerationRef.current;
    setErrorMsg(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (pttGenerationRef.current !== generation || !openRef.current) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }
      const rec = new MediaRecorder(stream);
      pttChunksRef.current = [];
      let recFailed = false;
      rec.onerror = () => {
        recFailed = true;
        for (const t of stream.getTracks()) t.stop();
        if (mediaRecorderRef.current === rec) mediaRecorderRef.current = null;
        if (pttGenerationRef.current === generation && !pttDiscardRef.current && openRef.current) {
          setPttRecording(false);
          setErrorMsg('Recording failed. Check the microphone and try Push-to-Talk again.');
        }
      };
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) pttChunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        for (const t of stream.getTracks()) t.stop();
        if (recFailed || pttDiscardRef.current || !openRef.current) return;
        const blob = new Blob(pttChunksRef.current, { type: rec.mimeType || 'audio/webm' });
        if (blob.size === 0) return;
        const stopGeneration = pttGenerationRef.current;
        setBusyTurn(true);
        try {
          const tr = await api.transcribeAudio(blob, 'voice-turn.webm');
          // Closed (or a newer recording started) while transcription was
          // in flight: discard the result — no turn, no speech, no error.
          if (pttGenerationRef.current !== stopGeneration || pttDiscardRef.current || !openRef.current) return;
          if (tr.ok && tr.text) {
            await runVoiceTurn(tr.text);
          } else if ((tr as { needsKey?: boolean }).needsKey || /groq|key/i.test(tr.error || '')) {
            setErrorMsg('Groq API Key is required for Whisper voice transcription. Type below or add your key in Settings.');
          } else {
            setErrorMsg(tr.error || 'Could not transcribe audio.');
          }
        } catch (err) {
          if (pttGenerationRef.current === stopGeneration && openRef.current) {
            setErrorMsg(err instanceof Error ? err.message : 'Voice transcription failed.');
          }
        } finally {
          setBusyTurn(false);
        }
      };
      mediaRecorderRef.current = rec;
      try {
        rec.start();
      } catch (startErr) {
        for (const t of stream.getTracks()) t.stop();
        if (mediaRecorderRef.current === rec) mediaRecorderRef.current = null;
        throw startErr;
      }
      setPttRecording(true);
    } catch (err) {
      if (pttGenerationRef.current !== generation || !openRef.current) return;
      setPttRecording(false);
      setErrorMsg(err instanceof Error ? err.message : 'Microphone access denied.');
    }
  };

  const statusCopy = liveStatusCopy(wsStatus, {
    loadingConfig,
    muted,
    hasLiveKey: Boolean(config?.hasGeminiKey),
    configFailed,
  });
  const statusDotClass =
    wsStatus === 'connected'
      ? muted
        ? 'bg-amber-500'
        : 'bg-emerald-600'
      : wsStatus === 'error'
        ? 'bg-rose-500'
        : wsStatus === 'connecting'
          ? 'bg-amber-500 motion-safe:animate-pulse'
          : 'bg-[var(--text-tertiary)]';
  const descriptionCopy = loadingConfig
    ? 'Loading live session…'
    : config
      ? `${config.liveModel} · ${config.hasGeminiKey ? 'live audio available' : 'no live key — voice fallback'}`
      : 'Live setup unavailable — Push-to-Talk and typing still work';

  return (
    <Dialog open={open} onOpenChange={(next) => !next && handleClose()}>
      <DialogContent
        className="w-[min(92vw,480px)] !max-w-none max-h-[90dvh] flex flex-col max-sm:p-4"
        data-testid="live-conversation-modal"
        aria-labelledby="live-conversation-title"
        aria-describedby="live-conversation-description"
      >
        <div ref={panelRef} className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-start gap-2.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
            <HugeiconsIcon icon={VoiceIcon} className="size-4 text-[var(--text-primary)]" />
          </span>
          <div className="min-w-0 flex-1">
            <DialogTitle id="live-conversation-title">Start a Conversation</DialogTitle>
            <DialogDescription id="live-conversation-description">
              {descriptionCopy}
            </DialogDescription>
          </div>
          <DialogClose
            variant="quiet"
            className="h-11 w-11 shrink-0 !px-0"
            aria-label={wsStatus === 'connected' || wsStatus === 'connecting' ? 'End live stream and close' : 'Close live conversation'}
            data-testid="live-close-btn"
          >
            <HugeiconsIcon icon={Cancel01Icon} className="size-4" />
          </DialogClose>
        </div>

        <div
          className="mt-3 flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5"
          role="status"
          aria-live="polite"
          data-testid="live-status"
          data-live-status={wsStatus}
        >
          <span className={`size-2 shrink-0 rounded-full ${statusDotClass}`} aria-hidden="true" />
          <p className="text-[13px] font-medium text-[var(--text-primary)]">{statusCopy.label}</p>
          <p className="min-w-0 text-[12px] text-[var(--text-secondary)] max-sm:basis-full">{statusCopy.detail}</p>
        </div>
        {/* Orb & Transcript Stage */}
        <div className="mt-3 flex min-h-0 flex-1 flex-col items-center overflow-y-auto mark-scroll">
          <div className="relative flex size-20 shrink-0 items-center justify-center sm:size-24">
            <motion.div
              animate={
                wsStatus === 'connected' || pttRecording || busyTurn
                  ? {
                      scale: [1, 1.18 + audioLevel * 0.4, 1],
                      opacity: [0.35, 0.7, 0.35],
                    }
                  : { scale: [1, 1.06, 1], opacity: [0.2, 0.35, 0.2] }
              }
              transition={{ duration: 1.8, repeat: Infinity, ease: 'easeInOut' }}
              className="absolute inset-0 rounded-full bg-[var(--fill-tertiary)] border border-[var(--stroke-primary)]"
            />
            <div className="relative flex size-16 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-lg">
              {loadingConfig || wsStatus === 'connecting' || busyTurn ? (
                <span className="size-6 animate-spin rounded-full border-2 border-current border-t-transparent" />
              ) : wsStatus === 'connected' ? (
                <HugeiconsIcon icon={VolumeHighIcon} className="size-6" />
              ) : (
                <HugeiconsIcon icon={SparklesIcon} className="size-6" />
              )}
            </div>
          </div>

          {!loadingConfig && config && !config.hasGeminiKey && (
            <div className="mt-4 w-full rounded-[16px] bg-[var(--cell-bg)] p-3.5 border border-[var(--stroke-secondary)] text-[12.5px] text-[var(--text-secondary)] leading-relaxed">
              <div className="font-medium text-[var(--text-primary)] mb-1">
                Gemini API Key needed for real-time audio stream
              </div>
              <p>
                Google Antigravity OAuth powers Mark&apos;s agent harness and does not expose bidirectional live audio WebSockets. Add a Gemini API Key for direct{' '}
                <span className="font-medium text-[var(--text-primary)]">{config.liveModel}</span> streaming, or use Push-to-Talk below.
              </p>
              {onOpenApiKeys && (
                <div className="mt-2.5">
                  <Button
                    type="button"
                    size="sm"
                    material="tinted"
                    className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                    icon={<HugeiconsIcon icon={Key01Icon} />}
                    onClick={() => {
                      handleClose();
                      onOpenApiKeys();
                    }}
                    data-testid="live-open-api-keys"
                  >
                    Open Settings → API Keys
                  </Button>
                </div>
              )}
            </div>
          )}

          {errorMsg && (
            <div role="alert" data-testid="live-error" className="mt-3 w-full rounded-[12px] bg-rose-500/10 border border-rose-500/20 px-3 py-2 text-[12px] text-rose-400">
              {errorMsg}
            </div>
          )}

          {transcript.length > 0 && (
            <div role="log" aria-live="polite" aria-label="Live conversation transcript" className="mark-scroll mt-4 max-h-[160px] w-full overflow-y-auto space-y-2 rounded-[16px] bg-[var(--thin-bg)] p-3 border border-[var(--stroke-secondary)] max-sm:max-h-[120px]">
              {transcript.map((entry) => (
                <div
                  key={entry.id}
                  className={`text-[12.5px] leading-relaxed ${
                    entry.role === 'user'
                      ? 'text-right text-[var(--text-primary)] font-medium'
                      : entry.role === 'system'
                        ? 'text-center text-[11.5px] text-[var(--text-secondary)]'
                        : 'text-left text-[var(--text-secondary)]'
                  }`}
                >
                  {entry.text}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Controls */}
        <div className="mt-4 space-y-3 border-t border-[var(--stroke-secondary)] pt-4">
          <div className="flex flex-wrap items-center justify-center gap-2">
            {config?.hasGeminiKey ? (
              wsStatus === 'connected' ? (
                <>
                  <Button
                    type="button"
                    size="md"
                    material="tinted"
                    className="min-h-11 bg-rose-600 text-white"
                    icon={<HugeiconsIcon icon={CallEnd01Icon} />}
                    onClick={stopLiveAudio}
                    data-testid="live-end-btn"
                  >
                    End Live Stream
                  </Button>
                  <Button
                    type="button"
                    size="md"
                    material={muted ? 'tinted' : 'clear'}
                    className={muted ? 'min-h-11 bg-rose-600 text-white' : 'min-h-11'}
                    icon={<HugeiconsIcon icon={muted ? MicOff01Icon : Mic01Icon} />}
                    onClick={toggleMute}
                    aria-pressed={muted}
                    aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                    data-testid="live-mute-btn"
                  >
                    {muted ? 'Unmute' : 'Mute'}
                  </Button>
                </>
              ) : wsStatus === 'connecting' ? (
                <Button
                  type="button"
                  size="md"
                  material="clear"
                  className="min-h-11"
                  icon={<HugeiconsIcon icon={CallEnd01Icon} />}
                  onClick={stopLiveAudio}
                  data-testid="live-cancel-connect-btn"
                >
                  Cancel connection
                </Button>
              ) : (
                <Button
                  type="button"
                  size="md"
                  material="tinted"
                  className="min-h-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                  icon={<HugeiconsIcon icon={VoiceIcon} />}
                  onClick={startGeminiLiveSession}
                  data-testid="live-start-btn"
                >
                  Start Gemini Live
                </Button>
              )
            ) : null}

            <Button
              type="button"
              size="md"
              material={pttRecording ? 'tinted' : 'clear'}
              className={pttRecording ? 'min-h-11 bg-rose-600 text-white' : 'min-h-11'}
              disabled={busyTurn || wsStatus === 'connected' || wsStatus === 'connecting'}
              onClick={togglePushToTalk}
              data-testid="live-ptt-btn"
              icon={<HugeiconsIcon icon={pttRecording ? MicOff01Icon : Mic01Icon} />}
            >
              {pttRecording ? 'Stop & Send' : 'Push to Talk'}
            </Button>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const text = draftInput;
              setDraftInput('');
              void runVoiceTurn(text);
            }}
            className="flex min-w-0 items-center gap-2"
          >
            <Input
              size="md"
              className="min-w-0 flex-1"
              value={draftInput}
              onValueChange={(next) => setDraftInput(next)}
              placeholder="Or type a quick voice-turn message…"
              aria-label="Quick voice-turn message"
              data-testid="live-text-input"
            />
            <Button
              type="submit"
              size="md"
              material="tinted"
              className="min-h-11 w-11 !px-0 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
              disabled={busyTurn || !draftInput.trim()}
              aria-label="Send voice-turn message"
              icon={<HugeiconsIcon icon={SentIcon} />}
            />
          </form>
        </div>

          <DialogFooter>
            <DialogClose variant="quiet" data-testid="live-footer-close-btn">
              Close
            </DialogClose>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
};
