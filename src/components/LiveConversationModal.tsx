import React, { useCallback, useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AudioLines,
  KeyRound,
  Loader2,
  Mic,
  MicOff,
  PhoneOff,
  Send,
  Sparkles,
  Volume2,
  X,
} from 'lucide-react';
import type { LiveSessionConfig } from '@shared/types';
import { api } from '../lib/api';
import { Squircle } from './Squircle';

const HARK_EASE = [0.2, 0.9, 0.3, 1.08] as const;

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
  const [wsStatus, setWsStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [micActive, setMicActive] = useState(false);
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

  const appendEntry = useCallback((role: TranscriptEntry['role'], text: string) => {
    const clean = text.trim();
    if (!clean) return;
    setTranscript((prev) => [
      ...prev.slice(-14),
      { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, role, text: clean },
    ]);
  }, []);

  const stopLiveAudio = useCallback(() => {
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
    setMicActive(false);
    setWsStatus('idle');
    setAudioLevel(0);
  }, []);

  const stopPttRecorder = useCallback(() => {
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
      stopPttRecorder();
      stopLiveAudio();
      return;
    }
    setErrorMsg(null);
    setLoadingConfig(true);
    api
      .getLiveSessionConfig()
      .then((cfg) => {
        setConfig(cfg);
      })
      .catch((err) => {
        setErrorMsg(err instanceof Error ? err.message : 'Unable to load live session configuration.');
      })
      .finally(() => setLoadingConfig(false));

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      stopPttRecorder();
      stopLiveAudio();
    };
  }, [open, onClose, stopLiveAudio, stopPttRecorder]);

  const playPcm24k = useCallback((base64Data: string) => {
    try {
      const pcm16 = base64ToInt16(base64Data);
      if (pcm16.length === 0) return;
      const ctx = playCtxRef.current || new AudioContext({ sampleRate: 24000 });
      playCtxRef.current = ctx;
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
    if (!config?.hasGeminiKey || !config.wsEndpoint) return;
    setErrorMsg(null);
    setWsStatus('connecting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      streamRef.current = stream;

      const wsUrl =
        config.geminiApiKey && !config.wsEndpoint.includes('key=')
          ? `${config.wsEndpoint}${config.wsEndpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(config.geminiApiKey)}`
          : config.wsEndpoint;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setWsStatus('connected');
        setMicActive(true);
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
              },
              systemInstruction: {
                parts: [
                  {
                    text: 'You are Lark by Anvaya.sh — speak in chill Gen Z slang (no cap, bet, lowkey, locked in) while being deadly serious and accurate about tasks. Keep replies to 1-2 crisp sentences.',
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
          for (const part of parts) {
            if (part.text) appendEntry('assistant', part.text);
            if (part.inlineData?.data) playPcm24k(part.inlineData.data);
          }
        } catch {
          // ignore non-JSON frames
        }
      };

      ws.onerror = () => {
        setWsStatus('error');
        setErrorMsg('Gemini Live WebSocket connection failed. Check your Gemini API Key or use Push-to-Talk.');
      };

      ws.onclose = () => {
        setWsStatus('idle');
        setMicActive(false);
      };

      const audioCtx = new AudioContext({ sampleRate: 16000 });
      audioCtxRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      processorRef.current = processor;

      processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        let peak = 0;
        const pcm16 = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          if (Math.abs(s) > peak) peak = Math.abs(s);
          pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        setAudioLevel(peak);
        if (ws.readyState === WebSocket.OPEN) {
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
      stopLiveAudio();
      setWsStatus('error');
      setErrorMsg(err instanceof Error ? err.message : 'Microphone access denied or unavailable.');
    }
  };

  const runVoiceTurn = async (text: string) => {
    const clean = text.trim();
    if (!clean || busyTurn) return;
    setBusyTurn(true);
    setErrorMsg(null);
    appendEntry('user', clean);
    try {
      const res = await api.sendLiveVoiceTurn(clean, conversationId);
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
          // ignore speech synthesis error
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Live turn failed.');
    } finally {
      setBusyTurn(false);
    }
  };

  const togglePushToTalk = async () => {
    if (pttRecording) {
      stopPttRecorder();
      return;
    }
    setErrorMsg(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const rec = new MediaRecorder(stream);
      pttChunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) pttChunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        for (const t of stream.getTracks()) t.stop();
        const blob = new Blob(pttChunksRef.current, { type: rec.mimeType || 'audio/webm' });
        if (blob.size === 0) return;
        setBusyTurn(true);
        try {
          const tr = await api.transcribeAudio(blob, 'voice-turn.webm');
          if (tr.ok && tr.text) {
            await runVoiceTurn(tr.text);
          } else if ((tr as { needsKey?: boolean }).needsKey || /groq|key/i.test(tr.error || '')) {
            setErrorMsg('Groq API Key is required for Whisper voice transcription. Type below or add your key in Settings.');
          } else {
            setErrorMsg(tr.error || 'Could not transcribe audio.');
          }
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : 'Voice transcription failed.');
        } finally {
          setBusyTurn(false);
        }
      };
      mediaRecorderRef.current = rec;
      rec.start();
      setPttRecording(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Microphone access denied.');
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.35, ease: HARK_EASE }}
          onClick={onClose}
          data-testid="live-conversation-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[rgba(0,0,0,0.28)] p-4 backdrop-blur-md"
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: -16 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.96, y: -10 }}
            transition={{ type: 'spring', stiffness: 420, damping: 28 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[480px]"
          >
            <Squircle radius={28} className="glass-solid modeT overflow-hidden shadow-2xl">
              {/* Header */}
              <div className="flex items-center justify-between border-b border-[var(--stroke-secondary)] px-5 py-4">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                    <AudioLines className="h-4 w-4 text-[var(--text-primary)]" />
                  </span>
                  <div>
                    <div className="text-[14.5px] font-medium text-[var(--text-primary)]">Start a Conversation</div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      {config?.liveModel || 'gemini-4-live'} · {wsStatus === 'connected' ? 'Live Audio Active' : 'Voice & Antigravity Fallback'}
                    </div>
                  </div>
                </div>
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.9 }}
                  onClick={onClose}
                  aria-label="Close live conversation"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors duration-150 cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </motion.button>
              </div>

              {/* Orb & Status Stage */}
              <div className="flex flex-col items-center px-6 pt-6 pb-4">
                <div className="relative flex h-24 w-24 items-center justify-center">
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
                  <div className="relative flex h-16 w-16 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-lg">
                    {loadingConfig || wsStatus === 'connecting' || busyTurn ? (
                      <Loader2 className="h-6 w-6 animate-spin" />
                    ) : wsStatus === 'connected' ? (
                      <Volume2 className="h-6 w-6" />
                    ) : (
                      <Sparkles className="h-6 w-6" />
                    )}
                  </div>
                </div>

                {/* Antigravity OAuth transparency note when Gemini key is absent */}
                {!loadingConfig && config && !config.hasGeminiKey && (
                  <div className="mt-4 w-full rounded-[16px] bg-[var(--cell-bg)] p-3.5 border border-[var(--stroke-secondary)] text-[12.5px] text-[var(--text-secondary)] leading-relaxed">
                    <div className="font-medium text-[var(--text-primary)] mb-1">
                      Gemini API Key needed for real-time audio stream
                    </div>
                    <p>
                      Google Antigravity OAuth powers Lark&apos;s agent harness and does not expose bidirectional live audio WebSockets. Add a Gemini API Key for direct <span className="font-medium text-[var(--text-primary)]">{config.liveModel}</span> streaming, or use Push-to-Talk below.
                    </p>
                    {onOpenApiKeys && (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.97 }}
                        onClick={() => {
                          onClose();
                          onOpenApiKeys();
                        }}
                        data-testid="live-open-api-keys"
                        className="mt-2.5 inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer"
                      >
                        <KeyRound className="h-3.5 w-3.5" />
                        <span>Open Settings → API Keys</span>
                      </motion.button>
                    )}
                  </div>
                )}

                {errorMsg && (
                  <div className="mt-3 w-full rounded-[12px] bg-rose-500/10 border border-rose-500/20 px-3 py-2 text-[12px] text-rose-400">
                    {errorMsg}
                  </div>
                )}

                {/* Live Transcript */}
                {transcript.length > 0 && (
                  <div className="lark-scroll mt-4 max-h-[160px] w-full overflow-y-auto space-y-2 rounded-[16px] bg-[var(--thin-bg)] p-3 border border-[var(--stroke-secondary)]">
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
              <div className="border-t border-[var(--stroke-secondary)] px-5 py-4 space-y-3">
                <div className="flex items-center justify-center gap-3">
                  {config?.hasGeminiKey ? (
                    wsStatus === 'connected' ? (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.96 }}
                        onClick={stopLiveAudio}
                        className="inline-flex items-center gap-2 rounded-full bg-rose-500 px-5 py-2.5 text-[13px] font-medium text-white cursor-pointer"
                      >
                        <PhoneOff className="h-4 w-4" />
                        <span>End Live Stream</span>
                      </motion.button>
                    ) : (
                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.96 }}
                        onClick={startGeminiLiveSession}
                        disabled={wsStatus === 'connecting'}
                        className="inline-flex items-center gap-2 rounded-full bg-[var(--fill-primary)] px-5 py-2.5 text-[13px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-50"
                      >
                        {micActive ? <Mic className="h-4 w-4" /> : <AudioLines className="h-4 w-4" />}
                        <span>{wsStatus === 'connecting' ? 'Connecting…' : 'Start Gemini Live Audio'}</span>
                      </motion.button>
                    )
                  ) : null}

                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.96 }}
                    onClick={togglePushToTalk}
                    disabled={busyTurn || wsStatus === 'connected'}
                    data-testid="live-ptt-btn"
                    className={`inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-[13px] font-medium transition-colors duration-150 cursor-pointer disabled:opacity-40 ${
                      pttRecording
                        ? 'bg-rose-500 text-white'
                        : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] border border-[var(--stroke-primary)]'
                    }`}
                  >
                    {pttRecording ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                    <span>{pttRecording ? 'Stop & Send' : 'Push to Talk'}</span>
                  </motion.button>
                </div>

                {/* Quick text fallback */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const text = draftInput;
                    setDraftInput('');
                    runVoiceTurn(text);
                  }}
                  className="flex items-center gap-2 rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 border border-[var(--stroke-secondary)]"
                >
                  <input
                    type="text"
                    value={draftInput}
                    onChange={(e) => setDraftInput(e.target.value)}
                    placeholder="Or type a quick voice-turn message…"
                    data-testid="live-text-input"
                    className="flex-1 bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
                  />
                  <motion.button
                    type="submit"
                    whileTap={{ scale: 0.92 }}
                    disabled={busyTurn || !draftInput.trim()}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] disabled:opacity-35 cursor-pointer"
                  >
                    <Send className="h-3.5 w-3.5" />
                  </motion.button>
                </form>
              </div>
            </Squircle>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
