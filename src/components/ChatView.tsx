import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { AttachmentItem, ChatMessage, ToolRunStep } from '@shared/types';
import { toast } from 'sonner';
import {
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  ChevronRight,
  Copy,
  FilePlus,
  FolderPlus,
  LayoutGrid,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  Plug,
  Plus,
  Reply,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { Squircle } from './Squircle';
import { MessageCardDispatcher } from './cards/MessageCardDispatcher';

export interface LiveRunState {
  active: boolean;
  narrative: string;
  steps: ToolRunStep[];
}

interface ComputerUseToolEvent {
  id?: string;
  tool?: string;
  action?: string;
  label?: string;
  status?: 'running' | 'done' | 'error' | string;
  detail?: string;
  durationMs?: number;
}

interface HandoffBatchSummary {
  id?: string;
  title?: string;
  status?: 'running' | 'done' | 'error' | string;
  steps?: Array<{ id?: string; label: string; status?: string; detail?: string }>;
}

interface VaultApprovalSummary {
  id?: string;
  label: string;
  scope?: string;
  approved?: boolean;
}

interface ChatMessageMetadata {
  computerUseScreenshot?: string;
  toolEvents?: ComputerUseToolEvent[];
  handoffBatch?: HandoffBatchSummary;
  vaultApproval?: VaultApprovalSummary;
}

function getMessageMetadata(msg: ChatMessage): ChatMessageMetadata | undefined {
  return (msg as ChatMessage & { metadata?: ChatMessageMetadata }).metadata;
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

interface ChatViewProps {
  conversationId: string;
  messages: ChatMessage[];
  liveRun: LiveRunState;
  homeOpen: boolean;
  embedded?: boolean;
  highlightMessageId?: string | null;
  placeholder?: string;
  onSendMessage: (
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[] }
  ) => Promise<void>;
  onSubmitChoices: (msgId: string, answers: Record<number, string[]>, summaryText: string) => void;
  onToggleActionItem: (msgId: string, itemId: string) => void;
  onPayOrder: (msgId: string) => Promise<void>;
  onEndCall: (msgId: string) => Promise<void>;
  onOpenSite: (projectId: string) => void;
  onOpenConnectors: () => void;
  onOpenCreatePanel: () => void;
  onOpenNewProject: () => void;
  onOpenScheduledTask: (taskId: string) => void;
  onConnectConnector: (connectorId: string) => void;
  onOpenSettings?: () => void;
  blurredForCreatePanel?: boolean;
}

function formatDateDivider(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'Today';
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

export const ChatView: React.FC<ChatViewProps> = ({
  conversationId,
  messages,
  liveRun,
  homeOpen,
  embedded = false,
  highlightMessageId,
  placeholder = 'Message Lark',
  onSendMessage,
  onSubmitChoices,
  onToggleActionItem,
  onPayOrder,
  onEndCall,
  onOpenSite,
  onOpenConnectors,
  onOpenCreatePanel,
  onOpenNewProject,
  onOpenScheduledTask,
  onConnectConnector,
  onOpenSettings,
  blurredForCreatePanel = false,
}) => {
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(null);
  const [attachments, setAttachments] = useState<AttachmentItem[]>([]);
  const [plusOpen, setPlusOpen] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [inspectedRuns, setInspectedRuns] = useState<ToolRunStep[] | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [screenshotLightbox, setScreenshotLightbox] = useState<string | null>(null);

  const listRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<{ stop: () => void } | null>(null);

  const messageMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  const didInitialScrollRef = useRef<string | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const seenConvRef = useRef<string | null>(null);
  if (seenConvRef.current !== conversationId) {
    seenConvRef.current = conversationId;
    seenIdsRef.current = new Set(messages.length > 1 ? messages.map((m) => m.id) : []);
  } else if (seenIdsRef.current.size === 0 && messages.length > 2) {
    for (const m of messages) seenIdsRef.current.add(m.id);
  }

  useEffect(() => {
    for (const m of messages) seenIdsRef.current.add(m.id);
  }, [conversationId, messages]);

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  };

  const lastMsgContentLen = messages.length > 0 ? messages[messages.length - 1].content.length : 0;

  useEffect(() => {
    if (messages.length > 0 && didInitialScrollRef.current !== conversationId) {
      didInitialScrollRef.current = conversationId;
      requestAnimationFrame(() => scrollToBottom('auto'));
      return;
    }
    if (atBottom) scrollToBottom('smooth');
  }, [conversationId, messages.length, liveRun.active, atBottom]);

  useEffect(() => {
    if (!atBottom || messages.length === 0) return;
    const el = listRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(() => {
      el.scrollTop = el.scrollHeight;
    });
    return () => cancelAnimationFrame(raf);
  }, [lastMsgContentLen, atBottom, messages.length]);

  useEffect(() => {
    if (!highlightMessageId) return;
    const node = document.querySelector(`[data-message-id="${highlightMessageId}"]`);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [highlightMessageId, messages.length]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(140, Math.max(24, ta.scrollHeight))}px`;
  }, [input]);

  const handleScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    setAtBottom(nearBottom);
  };

  const handleSubmit = async () => {
    const text = input.trim();
    if ((!text && attachments.length === 0) || sending) return;
    setSending(true);
    const prevReply = replyTo?.id;
    const prevAtt = [...attachments];
    setInput('');
    setReplyTo(null);
    setAttachments([]);
    try {
      await onSendMessage(text, { replyToMessageId: prevReply, attachments: prevAtt });
      setAtBottom(true);
      setTimeout(() => scrollToBottom('smooth'), 60);
    } finally {
      setSending(false);
    }
  };

  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      try {
        const uploaded = await api.uploadFile(file);
        setAttachments((prev) => [...prev, uploaded]);
      } catch (err) {
        console.error('Upload error:', err);
      }
    }
  };

  const uploadAudioForTranscription = async (blob: Blob, filename: string) => {
    setTranscribing(true);
    try {
      const data = await api.transcribeAudio(blob, filename);
      const transcript = (data.text || '').trim();
      if (transcript) {
        setInput((prev) => (prev.trim() ? `${prev.trim()} ${transcript}` : transcript));
        requestAnimationFrame(() => textareaRef.current?.focus());
      } else if (data.error) {
        if ((data as { needsKey?: boolean }).needsKey) {
          toast.error('Add a Groq API key in Settings → API Keys for Whisper mic transcription.', {
            action: {
              label: 'Settings',
              onClick: () => (onOpenSettings ? onOpenSettings() : onOpenConnectors()),
            },
          });
        } else {
          toast.error(data.error);
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Transcription failed';
      const needsKey = /groq|api.?key|401|400|missing|needsKey/i.test(msg);
      toast.error(
        needsKey ? 'Add a Groq API key in Settings → API Keys for Whisper mic transcription.' : msg,
        needsKey
          ? {
              action: {
                label: 'Settings',
                onClick: () => (onOpenSettings ? onOpenSettings() : onOpenConnectors()),
              },
            }
          : undefined
      );
    } finally {
      setTranscribing(false);
    }
  };

  const toggleDictation = async () => {
    if (recording) {
      speechRecRef.current?.stop();
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        mediaRecorderRef.current.stop();
      } else {
        audioStreamRef.current?.getTracks().forEach((t) => t.stop());
      }
      audioCtxRef.current?.close().catch(() => {});
      setRecording(false);
      return;
    }

    setRecording(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      audioStreamRef.current = stream;

      if (typeof MediaRecorder !== 'undefined') {
        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : '';
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
        recordedChunksRef.current = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            recordedChunksRef.current.push(ev.data);
          }
        };
        recorder.onstop = () => {
          audioStreamRef.current?.getTracks().forEach((t) => t.stop());
          const chunks = recordedChunksRef.current;
          recordedChunksRef.current = [];
          if (chunks.length > 0) {
            const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
            const ext = (recorder.mimeType || '').includes('mp4') ? 'm4a' : 'webm';
            void uploadAudioForTranscription(blob, `dictation.${ext}`);
          }
        };
        mediaRecorderRef.current = recorder;
        recorder.start(250);
        return;
      }

      const ctx = new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.audioWorklet) {
        try {
          await ctx.audioWorklet.addModule('/worklets/audio-capture-processor.js');
          const src = ctx.createMediaStreamSource(stream);
          const node = new AudioWorkletNode(ctx, 'audio-capture-processor');
          src.connect(node);
        } catch {
          // Worklet optional if browser speech API runs
        }
      }
    } catch {
      // Fall back cleanly to SpeechRecognition if mic permissions or MediaRecorder unavailable
    }

    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => unknown; webkitSpeechRecognition?: new () => unknown }).SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => unknown }).webkitSpeechRecognition;

    if (SpeechRec) {
      const rec = new SpeechRec() as {
        continuous: boolean;
        interimResults: boolean;
        onresult: (ev: { results: ArrayLike<{ 0: { transcript: string }; isFinal: boolean }> }) => void;
        onerror: () => void;
        onend: () => void;
        start: () => void;
        stop: () => void;
      };
      rec.continuous = true;
      rec.interimResults = true;
      rec.onresult = (ev) => {
        let transcript = '';
        for (let i = 0; i < ev.results.length; i++) {
          transcript += ev.results[i][0].transcript + ' ';
        }
        setInput(transcript.trim());
      };
      rec.onerror = () => setRecording(false);
      rec.onend = () => setRecording(false);
      rec.start();
      speechRecRef.current = rec;
    } else {
      setRecording(false);
      toast.error('Microphone access is unavailable in this browser.');
    }
  };

  const lastUserMsgId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') return messages[i].id;
    }
    return null;
  }, [messages]);

  return (
    <div
      className={`relative flex h-full flex-col transition-all duration-300 stage-blur-transition ${
        embedded ? '' : homeOpen ? 'pt-[68px] lg:pl-[360px] xl:pl-[420px]' : 'pt-[68px]'
      } ${blurredForCreatePanel ? 'creating-panel-stage-blur' : ''}`}
      data-testid="chat-column"
    >
      {/* Message List cleanly bounded between header and composer */}
      <div
        ref={listRef}
        onScroll={handleScroll}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          handleFilesSelected(e.dataTransfer.files);
        }}
        data-testid="message-list"
        className="lark-scroll feathered-chat-mask flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-4"
      >
        <div className="mx-auto flex w-full max-w-[512px] flex-col gap-[12px]">
          {messages.map((msg, idx) => {
            const prev = messages[idx - 1];
            const showDate =
              !prev || formatDateDivider(prev.createdAt) !== formatDateDivider(msg.createdAt);
            const isUser = msg.role === 'user';
            const quoted = msg.replyToMessageId ? messageMap.get(msg.replyToMessageId) : undefined;
            const highlighted = highlightMessageId === msg.id;
            const hasFooterAttachment = Boolean(msg.presentation?.triggeredChip || msg.presentation?.ctaButton);
            const trimmedMsgText = (msg.content || '').trim();
            const isCompactDockedCaption =
              trimmedMsgText.length > 0 &&
              trimmedMsgText.length <= 185 &&
              !/\n\n|^#+\s|^[-*]\s/m.test(trimmedMsgText);
            const isOverlayCapableCard = Boolean(
              msg.presentation &&
                ['table', 'product_grid', 'product_list', 'flight_list'].includes(msg.presentation.kind)
            );
            const showBubbleAfterCard = Boolean(
              !isUser &&
                msg.content &&
                msg.presentation &&
                [
                  'table',
                  'summary',
                  'document',
                  'product_grid',
                  'product_list',
                  'flight_list',
                  'code',
                  'website_hero',
                  'links',
                  'images',
                  'metrics',
                  'timeline',
                  'chart',
                  'checklist',
                  'action_items',
                ].includes(msg.presentation.kind)
            );
            const hasDockedOverlay = Boolean(
              showBubbleAfterCard && isOverlayCapableCard && isCompactDockedCaption && !hasFooterAttachment
            );
            const isNewArrival = !seenIdsRef.current.has(msg.id);

            const bubbleNode = msg.content ? (
              <motion.div
                data-testid={hasDockedOverlay ? 'card-ornament' : undefined}
                initial={hasDockedOverlay && isNewArrival ? { opacity: 0, y: 8 } : false}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.34, delay: hasDockedOverlay ? 0.08 : 0, ease: [0.22, 1, 0.36, 1] }}
                className={`relative flex items-end gap-1.5 max-w-[88%] ${isUser ? 'flex-row-reverse' : 'flex-row'} ${
                  hasDockedOverlay
                    ? '-mt-[16px] ml-[16px] z-10'
                    : showBubbleAfterCard
                      ? 'mt-3 ml-0'
                      : ''
                }`}
              >
                <Squircle
                  radius={24}
                  data-testid="message-bubble"
                  strokeColor={isUser ? 'var(--stroke-secondary)' : 'var(--stroke-primary)'}
                  className={`modeT max-w-[424px] min-h-[48px] px-[16px] py-[14.5px] text-[14.5px] leading-[19px] tracking-[-0.012em] select-text ${
                    isUser
                      ? 'glass-regular text-[var(--text-primary)]'
                      : 'glass-solid text-[var(--text-primary)]'
                  }`}
                  style={{
                    backgroundColor: isUser
                      ? 'var(--bubble-user-bg)'
                      : hasDockedOverlay
                        ? 'var(--bubble-tuck-bg)'
                        : 'var(--bubble-agent-bg)',
                  }}
                >
                  <div data-testid="message-text" className="hark-prose prose prose-sm max-w-none [&_p]:m-0 [&_p+p]:mt-2 [&_a]:underline">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        a: ({ href, children }) => {
                          if (href?.startsWith('#lark:') || href?.startsWith('#hark:')) {
                            const prompt = decodeURIComponent(href.replace(/^#(lark|hark):/, ''));
                            return (
                              <button
                                type="button"
                                onClick={() => onSendMessage(prompt)}
                                className="font-medium underline cursor-pointer"
                              >
                                {children}
                              </button>
                            );
                          }
                          return (
                            <a href={href} target="_blank" rel="noreferrer">
                              {children}
                            </a>
                          );
                        },
                      }}
                    >
                      {msg.content}
                    </ReactMarkdown>
                  </div>

                  {/* Onboarding prompt pills */}
                  {msg.prompts && msg.prompts.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {msg.prompts.map((pr, pIdx) => (
                        <button
                          key={pIdx}
                          type="button"
                          onClick={() => onSendMessage(pr)}
                          className="rounded-full border border-[var(--stroke-primary)] bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer text-left"
                        >
                          {pr}
                        </button>
                      ))}
                    </div>
                  )}
                </Squircle>

                {/* Hover timestamp & action buttons (Hark exact 75ms hover delay) */}
                <div className="opacity-0 group-hover:opacity-100 transition-opacity duration-100 delay-75 flex items-center gap-1 pb-1">
                  {formatMessageTime(msg.createdAt) && (
                    <span className="whitespace-nowrap shrink-0 px-1 text-[10.5px] tabular-nums text-[var(--text-tertiary)] select-none">
                      {formatMessageTime(msg.createdAt)}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => setReplyTo(msg)}
                    title="Reply"
                    className="pressable flex h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <Reply className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(msg.content);
                      setCopiedId(msg.id);
                      setTimeout(() => setCopiedId(null), 1400);
                    }}
                    title="Copy"
                    className="pressable flex h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    {copiedId === msg.id ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                  </button>
                  {!isUser && msg.toolRuns && msg.toolRuns.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setInspectedRuns(msg.toolRuns || null)}
                      title={`Inspect ${msg.toolRuns.length} tool run(s)`}
                      className="pressable flex h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <Terminal className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </motion.div>
            ) : null;

            return (
              <React.Fragment key={msg.id}>
                {showDate && (
                  <div className="my-2 flex justify-center select-none">
                    <span className="glass-regular modeT rounded-full border border-[var(--stroke-primary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-xs">
                      {formatDateDivider(msg.createdAt)}
                    </span>
                  </div>
                )}

                <motion.div
                  data-message-id={msg.id}
                  initial={
                    !isNewArrival
                      ? false
                      : isUser
                        ? { opacity: 0, y: 10, scale: 0.98 }
                        : { opacity: 0, y: 14, scale: 0.984, filter: 'blur(4px)' }
                  }
                  animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
                  transition={{
                    duration: isUser ? 0.24 : 0.44,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  className={`group flex flex-col ${isUser ? 'items-end' : 'items-start'} ${
                    highlighted ? 'ring-2 ring-[var(--color-info)] rounded-2xl p-1' : ''
                  }`}
                >
                  {/* Quoted reply parent */}
                  {quoted && (
                    <div
                      data-testid="reply-chain"
                      className="mb-1 flex items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)] max-w-[82%]"
                    >
                      <Reply className="h-3 w-3 shrink-0" />
                      <span className="truncate">{quoted.content}</span>
                    </div>
                  )}

                  {/* User Attachments */}
                  {msg.attachments && msg.attachments.length > 0 && (
                    <div className="mb-1.5 flex flex-wrap gap-2 justify-end">
                      {msg.attachments.map((att) =>
                        att.kind === 'image' ? (
                          <img
                            key={att.id}
                            src={att.url}
                            alt={att.name}
                            className="max-h-48 max-w-[260px] rounded-2xl border border-[var(--stroke-primary)] object-cover"
                          />
                        ) : (
                          <a
                            key={att.id}
                            href={att.url}
                            target="_blank"
                            rel="noreferrer"
                            className="glass-regular flex items-center gap-2 rounded-xl border border-[var(--stroke-primary)] px-3 py-2 text-[12.5px] text-[var(--text-primary)]"
                          >
                            <Paperclip className="h-3.5 w-3.5" />
                            <span>{att.name}</span>
                          </a>
                        )
                      )}
                    </div>
                  )}

                  {!isUser && msg.presentation?.intro && (
                    <div className="mb-1.5 flex items-end max-w-[88%]">
                      <Squircle
                        radius={24}
                        strokeColor="var(--stroke-primary)"
                        className="modeT glass-solid max-w-[424px] min-h-[48px] px-[16px] py-[14.5px] text-[14.5px] leading-[19px] tracking-[-0.012em] text-[var(--text-primary)] select-text"
                        style={{ backgroundColor: 'var(--bubble-agent-bg)' }}
                      >
                        <div className="hark-prose prose prose-sm max-w-none [&_p]:m-0 [&_p+p]:mt-2">
                          <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.presentation.intro}</ReactMarkdown>
                        </div>
                      </Squircle>
                    </div>
                  )}

                  {!showBubbleAfterCard && bubbleNode}

                  {/* Computer-Use, Handoff² Batch & Vault Approval Receipts */}
                  {!isUser && (() => {
                    const meta = getMessageMetadata(msg);
                    const hasReceipts =
                      meta?.computerUseScreenshot ||
                      (meta?.toolEvents && meta.toolEvents.length > 0) ||
                      meta?.handoffBatch ||
                      meta?.vaultApproval;
                    if (!hasReceipts) {
                      return null;
                    }
                    return (
                      <div className="mt-1.5 flex w-full max-w-[424px] flex-col gap-1.5" data-testid="computer-use-receipt">
                        {meta?.handoffBatch && (
                          <div
                            data-testid="handoff-batch-receipt"
                            className="glass-thin modeT rounded-[14px] border border-[var(--stroke-primary)] px-3 py-2 text-[12px]"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-medium text-[var(--text-primary)]">
                                {meta.handoffBatch.title || 'Handoff² Batch'}
                              </span>
                              <span className="rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                                {meta.handoffBatch.status || 'done'}
                              </span>
                            </div>
                            {meta.handoffBatch.steps && meta.handoffBatch.steps.length > 0 && (
                              <div className="mt-1.5 flex flex-col gap-1">
                                {meta.handoffBatch.steps.map((st, sIdx) => (
                                  <div key={st.id || sIdx} className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                                    <span
                                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                        st.status === 'error'
                                          ? 'bg-[var(--system-red)]'
                                          : st.status === 'running'
                                            ? 'bg-[var(--color-info)] animate-pulse'
                                            : 'bg-[var(--system-green)]'
                                      }`}
                                    />
                                    <span className="truncate text-[var(--text-primary)]">{st.label}</span>
                                    {st.detail && <span className="truncate">{st.detail}</span>}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                        {meta?.vaultApproval && (
                          <div
                            data-testid="vault-approval-receipt"
                            className="glass-thin modeT flex items-center justify-between gap-2 rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-1.5 text-[12px]"
                          >
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              Vault · {meta.vaultApproval.label}
                            </span>
                            <span
                              className={`shrink-0 text-[11px] font-medium ${
                                meta.vaultApproval.approved ? 'text-[var(--system-green)]' : 'text-[var(--text-secondary)]'
                              }`}
                            >
                              {meta.vaultApproval.approved ? 'Approved' : meta.vaultApproval.scope || 'Pending'}
                            </span>
                          </div>
                        )}
                        {meta.computerUseScreenshot && (
                          <Squircle radius={18} className="glass-regular modeT overflow-hidden p-1.5">
                            <button
                              type="button"
                              onClick={() => setScreenshotLightbox(meta.computerUseScreenshot || null)}
                              className="group/shot relative block w-full overflow-hidden rounded-[13px] bg-[var(--cell-bg)] cursor-zoom-in"
                            >
                              <img
                                src={meta.computerUseScreenshot}
                                alt="Computer Use capture"
                                className="max-h-[220px] w-full object-cover transition-transform duration-200 group-hover/shot:scale-[1.02]"
                                loading="lazy"
                              />
                              <span className="glass-thin absolute top-2 left-2 rounded-full border border-[var(--stroke-primary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-primary)]">
                                Computer Use
                              </span>
                            </button>
                          </Squircle>
                        )}
                        {meta.toolEvents && meta.toolEvents.length > 0 && (
                          <div className="flex flex-col gap-1">
                            {meta.toolEvents.map((ev, evIdx) => (
                              <div
                                key={ev.id || evIdx}
                                className="glass-thin modeT flex items-center justify-between gap-2 rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-1.5 text-[12px]"
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span
                                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                      ev.status === 'error'
                                        ? 'bg-[var(--system-red)]'
                                        : ev.status === 'running'
                                          ? 'bg-[var(--color-info)] animate-pulse'
                                          : 'bg-[var(--system-green)]'
                                    }`}
                                  />
                                  <span className="truncate font-medium text-[var(--text-primary)]">
                                    {ev.label || ev.action || ev.tool || 'Action'}
                                  </span>
                                  {ev.detail && (
                                    <span className="truncate text-[var(--text-secondary)]">{ev.detail}</span>
                                  )}
                                </div>
                                {typeof ev.durationMs === 'number' && (
                                  <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--text-tertiary)]">
                                    {ev.durationMs}ms
                                  </span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Generative UI Card Attachment */}
                  {msg.presentation && (
                    <motion.div
                      key={`${msg.id}-${msg.presentation.kind}`}
                      initial={{ opacity: 0, y: 12, scale: 0.985, filter: 'blur(3px)' }}
                      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
                      transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
                      className="mt-1 w-full"
                    >
                      <MessageCardDispatcher
                        message={msg}
                        hasOrnament={hasDockedOverlay}
                        onSendMessage={(txt) => onSendMessage(txt)}
                        onReplyMessage={(m) => setReplyTo(m)}
                        onSubmitChoices={onSubmitChoices}
                        onToggleActionItem={onToggleActionItem}
                        onPayOrder={onPayOrder}
                        onEndCall={onEndCall}
                        onOpenSite={onOpenSite}
                        onConnectConnector={onConnectConnector}
                        onOpenScheduledTask={onOpenScheduledTask}
                      />

                      {(msg.presentation.triggeredChip || msg.presentation.ctaButton) && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {msg.presentation.triggeredChip && (
                            <div
                              data-testid="triggered-chip"
                              className="glass-regular hark-pill-slide inline-flex items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] shadow-xs"
                            >
                              {msg.presentation.triggeredChip.verb && (
                                <span className="font-semibold text-[var(--text-primary)]">
                                  {msg.presentation.triggeredChip.verb}
                                </span>
                              )}
                              <span>{msg.presentation.triggeredChip.text}</span>
                              <span aria-hidden="true" className="text-[11px] opacity-85">
                                ↴
                              </span>
                            </div>
                          )}
                          {msg.presentation.ctaButton && (
                            <button
                              type="button"
                              data-testid="presentation-cta-btn"
                              onClick={() => {
                                const cta = msg.presentation?.ctaButton;
                                if (!cta) return;
                                if (cta.connectConnectorId) {
                                  onConnectConnector(cta.connectConnectorId);
                                } else if (cta.actionPrompt) {
                                  void onSendMessage(cta.actionPrompt);
                                } else {
                                  onOpenConnectors();
                                }
                              }}
                              className="press-scale inline-flex h-[34px] items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-4 text-[13px] font-medium text-[var(--fill-primary-on)] shadow-xs hover:opacity-90 transition-opacity cursor-pointer"
                            >
                              <span>{msg.presentation.ctaButton.label}</span>
                            </button>
                          )}
                        </div>
                      )}
                    </motion.div>
                  )}

                  {showBubbleAfterCard && bubbleNode}

                  {/* Read Receipt + Hark 4-dot waiting indicator */}
                  {isUser && msg.id === lastUserMsgId && msg.readAt && (() => {
                    const lastIsUser = messages.length > 0 && messages[messages.length - 1].id === msg.id;
                    const showTypingDots = lastIsUser && (liveRun.active || sending);
                    return (
                      <div
                        data-testid="read-receipt"
                        style={{ textShadow: 'var(--text-backdrop-shadow)' }}
                        className="mt-1 pr-1 flex items-center gap-[6px] text-[12px] font-medium leading-[1.2] text-[var(--text-secondary)] whitespace-nowrap pointer-events-none select-none"
                      >
                        <AnimatePresence initial={false}>
                          {showTypingDots && (
                            <motion.span
                              key="typing-dots"
                              initial={{ opacity: 0, width: 0 }}
                              animate={{ opacity: 1, width: 16 }}
                              exit={{ opacity: 0, width: 0 }}
                              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                              data-testid="typing-dots"
                              aria-hidden="true"
                              className="inline-flex items-center justify-center relative top-[1px] overflow-visible"
                            >
                              <svg width="16" height="16" viewBox="-50 -50 100 100" overflow="visible" aria-hidden="true" focusable="false">
                                <circle className="hark-typing-dot" cx="-49.5" cy="0" r="7.5" opacity="0.42" fill="currentColor" />
                                <circle className="hark-typing-dot" cx="-16.5" cy="0" r="7.5" opacity="0.42" fill="currentColor" />
                                <circle className="hark-typing-dot" cx="16.5" cy="0" r="7.5" opacity="0.42" fill="currentColor" />
                                <circle className="hark-typing-dot" cx="49.5" cy="0" r="7.5" opacity="0.42" fill="currentColor" />
                              </svg>
                            </motion.span>
                          )}
                        </AnimatePresence>
                        <span>Read</span>
                      </div>
                    );
                  })()}
                </motion.div>
              </React.Fragment>
            );
          })}

          {/* Borderless Ambient Tool Activity Whisper (only rendered when concrete tool narration is active) */}
          <AnimatePresence>
            {liveRun.active && Boolean(liveRun.narrative?.trim()) && (
              <motion.div
                data-testid="live-run-pill"
                initial={{ opacity: 0, y: 6, filter: 'blur(4px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -4, filter: 'blur(4px)' }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="flex items-start pl-1"
              >
                <button
                  type="button"
                  onClick={() => liveRun.steps.length > 0 && setInspectedRuns(liveRun.steps)}
                  className="group/whisper pressable inline-flex items-center gap-2.5 rounded-full px-2.5 py-1.5 text-[13px] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                >
                  <span className="flex items-end gap-[2.5px] h-3" aria-hidden="true">
                    <span className="lark-wave-bar w-[2px] h-3 rounded-full bg-[var(--text-primary)]" />
                    <span className="lark-wave-bar w-[2px] h-3 rounded-full bg-[var(--text-primary)]" />
                    <span className="lark-wave-bar w-[2px] h-3 rounded-full bg-[var(--text-primary)]" />
                  </span>
                  <div className="overflow-hidden">
                    <AnimatePresence mode="wait">
                      <motion.span
                        key={liveRun.narrative}
                        initial={{ opacity: 0, y: 4, filter: 'blur(4px)' }}
                        animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                        exit={{ opacity: 0, y: -4, filter: 'blur(4px)' }}
                        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                        className="lark-thinking-shimmer inline-block font-medium"
                      >
                        {liveRun.narrative}
                      </motion.span>
                    </AnimatePresence>
                  </div>
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Scroll to bottom floating pill */}
      {!atBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          data-testid="scroll-to-bottom"
          aria-label="Scroll to latest"
          className="glass-regular absolute bottom-[78px] left-1/2 z-30 -translate-x-1/2 flex h-8 w-8 items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] shadow-md hover:scale-105 transition-transform cursor-pointer"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      )}

      {/* Composer Bar pinned cleanly at bottom of flex column (width 512px, height 48px, bottomMargin 32px) */}
      <div className="relative z-30 shrink-0 px-4 pb-[32px] pt-2">
        <div className="pointer-events-auto mx-auto w-full max-w-[512px] relative">
          {/* Pending reply / attachments pills */}
          {(replyTo || attachments.length > 0) && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {replyTo && (
                <div className="glass-solid flex items-center gap-2 rounded-full border border-[var(--stroke-primary)] px-3 py-1 text-[12px] text-[var(--text-primary)]">
                  <Reply className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                  <span className="max-w-[260px] truncate">{replyTo.content}</span>
                  <button type="button" onClick={() => setReplyTo(null)} className="cursor-pointer opacity-70 hover:opacity-100">
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="glass-solid flex items-center gap-2 rounded-full border border-[var(--stroke-primary)] px-3 py-1 text-[12px] text-[var(--text-primary)]"
                >
                  <Paperclip className="h-3 w-3" />
                  <span className="max-w-[160px] truncate">{att.name}</span>
                  <button
                    type="button"
                    onClick={() => setAttachments((p) => p.filter((x) => x.id !== att.id))}
                    className="cursor-pointer opacity-70 hover:opacity-100"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* `+` Menu Popover (Hark upward spring reveal) */}
          <AnimatePresence>
            {plusOpen && (
              <motion.div
                initial={{ opacity: 0, y: 24, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 12, scale: 0.97 }}
                transition={{ duration: 0.42, ease: [0.2, 0.9, 0.3, 1.08] }}
                className="absolute right-12 bottom-[58px] z-40 w-52"
              >
                <Squircle radius={18} className="glass-solid modeT p-1.5 shadow-xl">
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                  >
                    <FilePlus className="h-4 w-4 text-[var(--text-secondary)]" />
                    <span>Upload file</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      if (fileInputRef.current) {
                        fileInputRef.current.accept = 'image/*';
                        fileInputRef.current.click();
                      }
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                  >
                    <Camera className="h-4 w-4 text-[var(--text-secondary)]" />
                    <span>Take or add photo</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      onOpenCreatePanel();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                  >
                    <LayoutGrid className="h-4 w-4 text-[var(--text-secondary)]" />
                    <span>Create Home panel</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      onOpenNewProject();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                  >
                    <FolderPlus className="h-4 w-4 text-[var(--text-secondary)]" />
                    <span>New project</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPlusOpen(false);
                      onOpenConnectors();
                    }}
                    className="flex w-full items-center gap-2.5 rounded-[12px] px-3 py-2 text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                  >
                    <Plug className="h-4 w-4 text-[var(--text-secondary)]" />
                    <span>Connectors</span>
                  </button>
                </Squircle>
              </motion.div>
            )}
          </AnimatePresence>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => handleFilesSelected(e.target.files)}
          />

          {/* Main Composer Capsule (height 48px, radius 24px, smooth height + handoff inner glow) */}
          <div
            className="glass-regular modeT flex min-h-[48px] items-center gap-2 rounded-[24px] border border-[var(--stroke-composer)] px-[16px] py-[7px] transition-[height,box-shadow] duration-300 shadow-lg"
            style={{
              backgroundColor: 'var(--composer-bg)',
              boxShadow: composerFocused || liveRun.active ? 'var(--handoff-inner-glow)' : undefined,
            }}
          >
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  handleSubmit();
                }
              }}
              rows={1}
              placeholder={placeholder}
              data-testid="chat-input"
              className="lark-scroll max-h-[140px] flex-1 resize-none bg-transparent py-0.5 text-[14.5px] leading-[19px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] transition-[height] duration-700 focus:outline-none"
            />

            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => setPlusOpen((o) => !o)}
                aria-label="Add attachment or tool"
                data-testid="composer-plus-btn"
                className="press-scale hover-wash flex h-8 w-8 items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                <Plus className={`h-4.5 w-4.5 transition-transform duration-200 ${plusOpen ? 'rotate-45' : ''}`} />
              </button>

              <AnimatePresence mode="popLayout" initial={false}>
                {!input.trim() && attachments.length === 0 ? (
                  <motion.button
                    key="composer-mic"
                    type="button"
                    onClick={toggleDictation}
                    disabled={transcribing}
                    aria-label={transcribing ? 'Transcribing audio' : recording ? 'Stop recording' : 'Voice dictation'}
                    data-testid="composer-mic-btn"
                    initial={{ opacity: 0, scale: 0.72 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.72 }}
                    transition={{ duration: 0.16, ease: [0.2, 0.9, 0.3, 1.08] }}
                    className={`press-scale flex h-8 w-8 items-center justify-center rounded-full transition-colors cursor-pointer disabled:opacity-60 ${
                      recording
                        ? 'bg-rose-500 text-white animate-pulse'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {transcribing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : recording ? (
                      <MicOff className="h-4 w-4" />
                    ) : (
                      <Mic className="h-4 w-4" />
                    )}
                  </motion.button>
                ) : (
                  <motion.button
                    key="composer-send"
                    type="button"
                    onClick={handleSubmit}
                    disabled={sending}
                    aria-label="Send message"
                    data-testid="composer-send-btn"
                    initial={{ opacity: 0, scale: 0.72 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.72 }}
                    transition={{ duration: 0.16, ease: [0.2, 0.9, 0.3, 1.08] }}
                    className="press-scale flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90 transition-opacity cursor-pointer disabled:opacity-40"
                  >
                    <ArrowUp className="h-4 w-4" />
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </div>

      {/* Expanded Agent Activity Workspace Drawer (`expanded-aaw-footprint`) */}
      <AnimatePresence>
        {inspectedRuns && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setInspectedRuns(null)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-md"
          >
            <div onClick={(e) => e.stopPropagation()} className="w-full max-w-[540px]" data-testid="expanded-aaw-footprint">
              <Squircle radius={24} className="glass-solid modeT p-5 shadow-2xl">
                <div className="flex items-center justify-between border-b border-[var(--stroke-secondary)] pb-3 mb-3">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-[var(--color-info)]" />
                    <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                      Lark Agent Activity ({inspectedRuns.length} steps)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setInspectedRuns(null)}
                    className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                <div className="space-y-2.5 max-h-[60vh] overflow-y-auto lark-scroll">
                  {inspectedRuns.map((st) => (
                    <div key={st.id} className="rounded-[14px] bg-[var(--cell-bg)] p-3 border border-[var(--stroke-secondary)]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[var(--text-primary)]">{st.label}</span>
                        <span className="text-[11px] font-mono text-[var(--text-secondary)]">
                          {st.durationMs ? `${st.durationMs}ms` : st.status}
                        </span>
                      </div>
                      {st.output && <div className="mt-1 text-[12px] text-[var(--text-secondary)]">{st.output}</div>}
                    </div>
                  ))}
                </div>
              </Squircle>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Computer-Use Screenshot Lightbox */}
      <AnimatePresence>
        {screenshotLightbox && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setScreenshotLightbox(null)}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-md cursor-zoom-out"
          >
            <motion.img
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.24, ease: [0.2, 0.9, 0.3, 1.08] }}
              src={screenshotLightbox}
              alt="Computer Use full capture"
              className="max-h-[85vh] max-w-[90vw] rounded-2xl shadow-2xl object-contain"
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
