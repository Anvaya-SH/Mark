import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { bubbleTransition, DUR, EASE_BUBBLE, EASE_ENTER, EASE_SCENE } from '../lib/motion';
import { useReducedMotionPreference } from '../lib/perf';
import { readableStepLabel, readableToolLabel } from '../lib/toolActivity';
import { useTranscriptScroll } from '../lib/useTranscriptScroll';
import { MarkdownWithFallback, preloadMarkdown } from './lazyMarkdown';
import type { AttachmentItem, ChatMessage, ConversationSummaryItem, LearnedWorkflow, LearnedWorkflowStep, LiveRunState, TaskRun, TaskRunStatus, ToolRunStep } from '@shared/types';
import { isBrowserTaskRequest, isImplicitCuaRequest } from '@shared/cuaIntent';
import { isExactLearnCommand, matchWorkflowExecutionIntent, parseLearnCommand } from '@shared/learnIntent';
import { LearnPanel, type LearnPanelView, type LearnReviewData } from './LearnPanel';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowDown01Icon,
  ArrowTurnBackwardIcon,
  ComputerTerminal01Icon,
  Copy01Icon,
  Delete01Icon,
  PencilEdit01Icon,
  Share01Icon,
  File01Icon,
  FolderAddIcon,
  LayoutGridIcon,
  Mic01Icon,
  MicOff01Icon,
} from '@hugeicons/core-free-icons';
import {
  MarkCameraIcon,
  MarkCheckIcon,
  MarkClockIcon,
  MarkCloseIcon,
  MarkExtendIcon,
  MarkPlugIcon,
  MarkPlusIcon,
  MarkScrollDownIcon,
  MarkSendIcon,
  MarkSparkleIcon,
} from './MarkIcons';
import { api, type CuaStatus } from '../lib/api';
import { Badge } from './ui/Button';
import { Button } from './ui/Button';
import { ButtonGroup, ButtonGroupItem } from './ui/Button';
import { Card } from './ui/overlays';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/overlays';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/overlays';
import { toast } from './ui/overlays';
import { MessageCardDispatcher } from './cards/MessageCardDispatcher';
import { AgentCursorArrow } from './AgentCursor';
import { ComposerSurprise, isSurprise, type Surprise } from './ComposerSurprise';
import { LiveBrowserPreview } from './LiveBrowserPreview';
import { WidgetErrorBoundary } from './WidgetRuntime';
import {
  CuaPanel,
  clearRetainedCuaDraft,
  cuaBlockedReason,
  isExactCuaCommand,
  parseCuaCommand,
  readRetainedCuaDraft,
  retainCuaDraft,
} from './CuaPanel';
export type { LiveRunState } from '@shared/types';
interface SlashCommand {
  name: string;
  hint: string;
  action?: 'new' | 'clear' | 'cua' | 'learn';
}
const PLACEHOLDER_SUGGESTIONS = ['Prep me for my day', 'Book a cheap flight', 'Manage and sort my email', 'Teach me something new', 'Order groceries', 'Build a research report', 'Remind me of something I forgot', 'What do you remember about me?'];
const WORK_TILE_HALF = 'M7 6h12q1 0 1 1v1q0 1-1 1h-4q-1 0-1 1t-1 1H7q-1 0-1-1V7q0-1 1-1Z';

const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'new', hint: 'Start a new chat', action: 'new' },
  { name: 'panel', hint: 'Create a Home panel — /panel weather in Mumbai' },
  { name: 'remember', hint: 'Save a memory — /remember I prefer concise replies' },
  { name: 'research', hint: 'Wide research — /research solid-state batteries' },
  { name: 'weather', hint: 'Weather — /weather Anushaktinagar, Mumbai' },
  { name: 'clear', hint: 'Clear the composer', action: 'clear' },
  { name: 'cua', hint: 'Computer control — bare shows status, /cua <task> runs a task', action: 'cua' },
  { name: 'learn', hint: 'Teach Mark — bare shows workflows, /learn <instructions> teaches by text', action: 'learn' },
];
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
  browserSummary?: string;
  browserUrl?: string;
  cursorFx?: number;
  cursorFy?: number;
  toolEvents?: ComputerUseToolEvent[];
  handoffBatch?: HandoffBatchSummary;
  vaultApproval?: VaultApprovalSummary;
  memoryReceipt?: { memoryId: string; label: string };
}
function getMessageMetadata(msg: ChatMessage): ChatMessageMetadata | undefined {
  return (msg as ChatMessage & { metadata?: ChatMessageMetadata }).metadata;
}
const messageTime = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' });
function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return messageTime.format(d);
}
function taskStatusLabel(status: TaskRunStatus): string {
  switch (status) {
    case 'running': return 'Task running';
    case 'stopping': return 'Stopping task';
    case 'completed': return 'Task completed';
    case 'failed': return 'Task failed';
    case 'interrupted': return 'Task interrupted';
    case 'cancelled': return 'Task cancelled';
  }
}
function taskDotClass(status: TaskRunStatus): string {
  switch (status) {
    case 'running': return 'bg-[var(--color-info)] motion-safe:animate-pulse';
    case 'stopping': return 'bg-[var(--text-secondary)] motion-safe:animate-pulse';
    case 'completed': return 'bg-[var(--system-green)]';
    case 'failed': return 'bg-[var(--system-red)]';
    case 'interrupted': return 'bg-[var(--system-orange)]';
    case 'cancelled': return 'bg-[var(--text-tertiary)]';
  }
}
interface ChatViewProps {
  conversationId: string;
  messages: ChatMessage[];
  historyLength: number | null;
  conversations?: ConversationSummaryItem[];
  onNewChat?: () => void;
  onSelectConversation?: (conversationId: string) => void;
  liveRun: LiveRunState;
  taskRuns?: TaskRun[];
  taskRunError?: string | null;
  onRetryTaskRuns?: () => void;
  onCancelTaskRun?: (runId: string) => Promise<TaskRun>;
  onResumeTaskRun?: (runId: string) => Promise<TaskRun>;
  homeOpen: boolean;
  embedded?: boolean;
  highlightMessageId?: string | null;
  placeholder?: string;
  onSendMessage: (
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[]; mode?: 'task'; workflowId?: string }
  ) => Promise<boolean | void>;
  onOpenBrowserForLearn?: () => void;
  /** Expand opens the actual live browser workspace (not the screenshot
   *  lightbox) when wired by the host; lightbox is the fallback. */
  onOpenBrowserWorkspace?: () => void;
  learnReview?: { steps: LearnedWorkflowStep[]; suggestedInstructions?: string; nonce: number } | null;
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
  onOpenComputerUseSettings?: () => void;
  /** Edit one of my own messages in place (text only; does not re-run Mark). */
  onEditMessage?: (msgId: string, content: string) => Promise<void> | void;
  /** Delete a message from this chat. */
  onDeleteMessage?: (msgId: string) => Promise<void> | void;
  blurredForCreatePanel?: boolean;
}
// Silent scheduled-check replies are never content: a pure NO_MSG
// sentinel (models often backtick-wrap it) renders nothing. The row
// stays in `messages` (search/quotes unaffected); only paint is skipped.
function isNoMsgSentinelContent(content: string): boolean {
  const normalized = content.replace(/`/g, '').trim();
  return normalized === '^)!<NO_MSG>' || normalized === '<NO_MSG>';
}

function formatDateDivider(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'Today';
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}
// SSE updates replace only the changed message. Keep the rest of the transcript
// mounted without re-parsing Markdown or restarting card work on every update.
type MessageActions = Pick<ChatViewProps,
  | 'onSendMessage' | 'onSubmitChoices' | 'onToggleActionItem' | 'onPayOrder' | 'onEndCall'
  | 'onOpenSite' | 'onConnectConnector' | 'onOpenScheduledTask' | 'onOpenConnectors'
  | 'onEditMessage' | 'onDeleteMessage' | 'onOpenBrowserWorkspace'
>;

interface MessageRowProps {
  msg: ChatMessage;
  quoted?: ChatMessage;
  divider?: string;
  highlighted: boolean;
  copied: boolean;
  screenshotDismissed: boolean;
  isNewArrival: boolean;
  reduceMotion: boolean;
  lastUser: boolean;
  waitingForReply: boolean;
  actions: MessageActions;
  setReplyTo: (msg: ChatMessage) => void;
  setCopiedId: (id: string | null) => void;
  setInspectedRuns: (runs: ToolRunStep[] | null) => void;
  setScreenshotLightbox: (url: string | null) => void;
  setDismissedCompShots: React.Dispatch<React.SetStateAction<Set<string>>>;
  /** Newest browser receipt in the transcript: shown as a live preview
   *  (poster fallback) instead of a static screenshot. */
  isLatestBrowserShot?: boolean;
}

const MessageRow = React.memo(function MessageRow({
  msg, quoted, divider, highlighted, copied, screenshotDismissed, isNewArrival, reduceMotion,
  lastUser, waitingForReply, actions, setReplyTo, setCopiedId, setInspectedRuns,
  setScreenshotLightbox, setDismissedCompShots, isLatestBrowserShot,
}: MessageRowProps) {
  const {
    onSendMessage, onSubmitChoices, onToggleActionItem, onPayOrder, onEndCall,
    onOpenSite, onConnectConnector, onOpenScheduledTask, onOpenConnectors,
    onEditMessage, onDeleteMessage, onOpenBrowserWorkspace,
  } = actions;
  const [receiptUndone, setReceiptUndone] = React.useState(false);
  const [editing, setEditing] = React.useState(false);
  const [editDraft, setEditDraft] = React.useState('');
  const [deleteArmed, setDeleteArmed] = React.useState(false);
  const time = formatMessageTime(msg.createdAt);
  const isUser = msg.role === 'user';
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
  const bubbleNode = msg.content ? (
    <motion.div
      data-testid={hasDockedOverlay ? 'card-ornament' : undefined}
      initial={hasDockedOverlay && isNewArrival ? { opacity: 0 } : false}
      animate={{ opacity: 1 }}
      transition={{ ...bubbleTransition(isUser), delay: hasDockedOverlay ? 0.08 : 0 }}
      className={`relative flex min-w-0 items-end gap-1.5 max-w-full ${isUser ? 'flex-row-reverse' : 'flex-row'} ${
        hasDockedOverlay
          ? '-mt-[16px] ml-[16px] !max-w-[calc(100%-16px)] z-10'
          : showBubbleAfterCard
            ? 'mt-3 ml-0'
            : ''
      } ${highlighted ? '' : 'message-cv'}`}
    >
      <div
        data-testid="message-bubble"
        className="min-w-0 max-w-[424px] min-h-[48px] [overflow-wrap:anywhere] rounded-[24px] px-4 py-[14.5px] text-[15px] leading-[19px] tracking-[-0.012em] select-text text-[var(--text-primary)]"
        style={{
          backgroundColor: isUser
            ? 'var(--bubble-user-bg)'
            : hasDockedOverlay
              ? 'var(--bubble-tuck-bg)'
              : 'var(--bubble-agent-bg)',
        }}
      >
        {editing ? (
          <form
            data-testid="message-edit-form"
            className="flex min-w-[220px] flex-col gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const content = editDraft.trim();
              if (!content) return;
              try {
                await onEditMessage?.(msg.id, content);
                setEditing(false);
              } catch (err) {
                toast.error(err instanceof Error ? err.message : 'Could not edit message');
              }
            }}
          >
            <textarea
              autoFocus
              value={editDraft}
              onChange={(e) => setEditDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setEditing(false); }}
              aria-label="Edit message"
              rows={Math.min(8, Math.max(2, editDraft.split('\n').length))}
              className="w-full resize-y rounded-[14px] bg-transparent px-1 py-0.5 text-[15px] leading-[19px] text-[var(--text-primary)] outline-none"
            />
            <div className="flex items-center gap-2 self-end">
              <Button type="button" size="sm" material="clear" onClick={() => setEditing(false)}>Cancel</Button>
              <Button type="submit" size="sm" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]">Save</Button>
            </div>
          </form>
        ) : (
        <div data-testid="message-text" className="mark-prose prose prose-sm max-w-none [&_p]:m-0 [&_p+p]:mt-2 [&_a]:underline">
          <MarkdownWithFallback content={msg.content} components={{
              a: ({ href, children }) => {
                if (href?.startsWith('#mark:') || href?.startsWith('#mark:')) {
                  const prompt = decodeURIComponent(href.replace(/^#(mark|mark):/, ''));
                  return (
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => onSendMessage(prompt)}
                    >
                      {children}
                    </Button>
                  );
                }
                return (
                  <a href={href} target="_blank" rel="noreferrer">
                    {children}
                  </a>
                );
              },
              pre: ({ children }) => (
                <pre className="max-w-full overflow-x-auto">{children}</pre>
              ),
              table: ({ children }) => (
                <div className="max-w-full overflow-x-auto">
                  <table className="w-full">{children}</table>
                </div>
              ),
              img: ({ src, alt }) => (
                <img src={src} alt={alt ?? ''} loading="lazy" decoding="async" className="h-auto max-w-full" />
              ),
            }}
          />
        </div>
        )}
        {/* Onboarding prompt pills */}
        {msg.prompts && msg.prompts.length > 0 && (
          <div className="mt-3 flex flex-wrap gap-2">
            {msg.prompts.map((pr, pIdx) => (
              <Button
                key={pIdx}
                type="button"
                size="sm"
                material="clear"
                onClick={() => onSendMessage(pr)}
              >
                {pr}
              </Button>
            ))}
          </div>
        )}
      </div>
      {/* Hover timestamp & message action group */}
      <div className={`message-actions sticky bottom-[22px] shrink-0 opacity-0 focus-within:opacity-100 transition-opacity duration-100 delay-75 flex flex-col items-center @[720px]/transcript:w-0 @[720px]/transcript:flex-row @[720px]/transcript:gap-2 @[720px]/transcript:pb-1 ${isUser ? '@[720px]/transcript:justify-end' : ''}`}>
        {time && (
          <span className="whitespace-nowrap shrink-0 px-1 text-[10.5px] leading-3 tabular-nums text-[var(--text-60)] select-none">
            {time}
          </span>
        )}
        <ButtonGroup size="sm" material="clear" aria-label="Message actions" className="bg-[var(--regular-bg)] [&_button]:text-[var(--text-primary)]">
          <ButtonGroupItem onClick={() => setReplyTo(msg)} aria-label="Reply">
            <HugeiconsIcon icon={ArrowTurnBackwardIcon} size={14} />
          </ButtonGroupItem>
          <ButtonGroupItem
            onClick={() => {
              navigator.clipboard.writeText(msg.content);
              setCopiedId(msg.id);
              setTimeout(() => setCopiedId(null), 1400);
            }}
            aria-label={copied ? 'Copied' : 'Copy message'}
          >
            {copied ? <MarkCheckIcon size={14} /> : <HugeiconsIcon icon={Copy01Icon} size={14} />}
          </ButtonGroupItem>
          <ButtonGroupItem
            onClick={async () => {
              const text = `${isUser ? 'You' : 'Mark'}: ${msg.content}`;
              try {
                if (navigator.share) {
                  await navigator.share({ text });
                  return;
                }
                throw new Error('no native share');
              } catch {
                try {
                  await navigator.clipboard.writeText(text);
                  toast.success('Message copied for sharing');
                } catch {
                  toast.error('Could not copy message');
                }
              }
            }}
            aria-label="Share message"
          >
            <HugeiconsIcon icon={Share01Icon} size={14} />
          </ButtonGroupItem>
          {isUser && onEditMessage && (
            <ButtonGroupItem
              onClick={() => { setDeleteArmed(false); setEditDraft(msg.content); setEditing(true); }}
              aria-label="Edit message"
            >
              <HugeiconsIcon icon={PencilEdit01Icon} size={14} />
            </ButtonGroupItem>
          )}
          {onDeleteMessage && (
            <ButtonGroupItem
              onClick={() => {
                if (!deleteArmed) {
                  setDeleteArmed(true);
                  window.setTimeout(() => setDeleteArmed(false), 3000);
                  return;
                }
                setDeleteArmed(false);
                void (async () => {
                  try {
                    await onDeleteMessage(msg.id);
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : 'Could not delete message');
                  }
                })();
              }}
              aria-label={deleteArmed ? 'Confirm delete message' : 'Delete message'}
              className={deleteArmed ? 'text-rose-400' : undefined}
            >
              {deleteArmed ? <span className="px-1 text-[11px] font-medium">Delete?</span> : <HugeiconsIcon icon={Delete01Icon} size={14} />}
            </ButtonGroupItem>
          )}
          {!isUser && msg.toolRuns && msg.toolRuns.length > 0 && (
            <ButtonGroupItem
              onClick={() => setInspectedRuns(msg.toolRuns || null)}
              aria-label={`Inspect ${msg.toolRuns.length} tool run(s)`}
            >
              <HugeiconsIcon icon={ComputerTerminal01Icon} size={14} />
            </ButtonGroupItem>
          )}
        </ButtonGroup>
      </div>
    </motion.div>
  ) : null;
  return (
    <>
      {divider && (
        <div className="my-2 flex justify-center select-none">
          <span className="surface-regular modeT rounded-full border border-[var(--stroke-primary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] shadow-xs">
            {divider}
          </span>
        </div>
      )}
      <motion.div
        data-message-id={msg.id}
        initial={!isNewArrival ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={bubbleTransition(isUser)}
        className={`group flex min-w-0 max-w-full flex-col ${isUser ? 'items-end' : 'items-start'} ${
          highlighted ? 'ring-2 ring-[var(--color-info)] rounded-2xl' : 'message-cv'
        }`}
      >
        {/* Quoted reply parent */}
        {quoted && (
          <div
            data-testid="reply-chain"
            className="mb-1 flex items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)] max-w-[82%]"
          >
            <HugeiconsIcon icon={ArrowTurnBackwardIcon} size={12} className="shrink-0" />
            <span className="min-w-0 truncate">{quoted.content}</span>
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
                  decoding="async"
                  className="max-h-48 max-w-[min(260px,100%)] rounded-2xl border border-[var(--stroke-primary)] object-cover"
                />
              ) : (
                <a
                  key={att.id}
                  href={att.url}
                  target="_blank"
                  rel="noreferrer"
                  className="surface-regular flex max-w-full min-w-0 items-center gap-2 rounded-xl border border-[var(--stroke-primary)] px-3 py-2 text-[12.5px] text-[var(--text-primary)]"
                >
                  <HugeiconsIcon icon={File01Icon} size={14} />
                  <span className="min-w-0 truncate">{att.name}</span>
                </a>
              )
            )}
          </div>
        )}
        {!isUser && msg.presentation?.intro && (
          <div className="mb-1.5 flex items-end max-w-[88%]">
            <div
              className="min-w-0 max-w-[424px] min-h-[48px] [overflow-wrap:anywhere] rounded-[24px] px-4 py-[14.5px] text-[15px] leading-[19px] tracking-[-0.012em] select-text text-[var(--text-primary)]"
              style={{ backgroundColor: 'var(--bubble-agent-bg)' }}
            >
              <div className="mark-prose prose prose-sm max-w-none [&_p]:m-0 [&_p+p]:mt-2">
                <MarkdownWithFallback content={msg.presentation.intro} components={{
                    pre: ({ children }) => (
                      <pre className="max-w-full overflow-x-auto">{children}</pre>
                    ),
                    table: ({ children }) => (
                      <div className="max-w-full overflow-x-auto">
                        <table className="w-full">{children}</table>
                      </div>
                    ),
                    img: ({ src, alt }) => (
                      <img src={src} alt={alt ?? ''} loading="lazy" decoding="async" className="h-auto max-w-full" />
                    ),
                  }}
                />
              </div>
            </div>
          </div>
        )}
        {!showBubbleAfterCard && bubbleNode}
        {/* Computer-Use, Handoff² Batch & Vault Approval Receipts */}
        {!isUser && (() => {
          const meta = getMessageMetadata(msg);
          const openExpandedPreview = () => {
            if (onOpenBrowserWorkspace) onOpenBrowserWorkspace();
            else setScreenshotLightbox(meta?.computerUseScreenshot || null);
          };
          const hasReceipts =
            meta?.computerUseScreenshot ||
            (meta?.toolEvents && meta.toolEvents.length > 0) ||
            meta?.handoffBatch ||
            meta?.vaultApproval ||
            meta?.memoryReceipt;
          if (!hasReceipts) {
            return null;
          }
          return (
            <div className="mt-1.5 flex w-full max-w-[424px] flex-col gap-1.5" data-testid="computer-use-receipt">
              {meta?.handoffBatch && (
                <div
                  data-testid="handoff-batch-receipt"
                  className="surface-thin modeT rounded-[14px] border border-[var(--stroke-primary)] px-3 py-2 text-[12px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                      {meta.handoffBatch.title || 'Handoff² Batch'}
                    </span>
                    <span className="shrink-0 rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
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
                                  ? 'bg-[var(--color-info)] motion-safe:animate-pulse'
                                  : 'bg-[var(--system-green)]'
                            }`}
                          />
                          <span className="min-w-0 truncate text-[var(--text-primary)]">{readableToolLabel(st.label)}</span>
                          {st.detail && <span className="min-w-0 truncate">{st.detail}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {meta?.memoryReceipt && !receiptUndone && (
                <div
                  data-testid="memory-receipt"
                  className="surface-thin modeT flex items-center justify-between gap-2 rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-1.5 text-[12px]"
                >
                  <span className="min-w-0 truncate text-[var(--text-secondary)]">
                    Memory updated: <span className="text-[var(--text-primary)]">{meta.memoryReceipt.label}</span>
                  </span>
                  <button
                    type="button"
                    data-testid="memory-receipt-undo"
                    aria-label="Undo memory save"
                    onClick={async () => {
                      try { await api.deleteMemory(meta.memoryReceipt!.memoryId); } catch { /* chip still dismisses locally */ }
                      setReceiptUndone(true);
                    }}
                    className="press-scale shrink-0 cursor-pointer font-medium text-[var(--text-primary)] hover:opacity-80"
                  >
                    Undo
                  </button>
                </div>
              )}
              {meta?.vaultApproval && (
                <div
                  data-testid="vault-approval-receipt"
                  className="surface-thin modeT flex items-center justify-between gap-2 rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-1.5 text-[12px]"
                >
                  <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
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
              {meta.computerUseScreenshot && !screenshotDismissed && isLatestBrowserShot && (
                <div className={`relative w-full ${onOpenBrowserWorkspace ? 'cursor-pointer' : ''}`} data-testid="computer-preview-card-live" onClick={onOpenBrowserWorkspace ? () => onOpenBrowserWorkspace() : undefined}>
                  <LiveBrowserPreview posterSrc={meta.computerUseScreenshot} />
                  <div className="absolute right-3 bottom-3 z-10 flex items-center gap-2">
                    <button
                      type="button"
                      aria-label="Expand computer preview"
                      className="flex size-9 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow-sm transition-transform active:scale-95"
                      onClick={(e) => { e.stopPropagation(); openExpandedPreview(); }}
                    >
                      <MarkExtendIcon size={16} />
                    </button>
                    <button
                      type="button"
                      aria-label="Dismiss computer preview"
                      className="flex size-9 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow-sm transition-transform active:scale-95"
                      onClick={(e) => { e.stopPropagation(); setDismissedCompShots((prev) => new Set(prev).add(msg.id)); }}
                    >
                      <MarkCloseIcon size={14} />
                    </button>
                  </div>
                </div>
              )}
              {meta.computerUseScreenshot && !screenshotDismissed && !isLatestBrowserShot && (
                <motion.div
                  initial={isNewArrival ? { opacity: 0, y: 10, scale: 0.99, filter: 'blur(4px)' } : false}
                  animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
                  transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
                  className="relative w-full overflow-hidden rounded-[24px] border border-[var(--stroke-primary)] bg-black"
                  data-testid="computer-preview-card"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => openExpandedPreview()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openExpandedPreview();
                      }
                    }}
                    aria-label="Preview Computer Use capture"
                    className="relative block aspect-[3/2] w-full cursor-zoom-in"
                  >
                    <img
                      src={meta.computerUseScreenshot}
                      alt="Computer Use capture"
                      className="absolute inset-0 h-full w-full object-cover object-top"
                      loading="lazy"
                    />
                  </div>
                  {typeof meta.cursorFx === 'number' && typeof meta.cursorFy === 'number' && (
                    <AgentCursorArrow fx={meta.cursorFx} fy={meta.cursorFy} testId="computer-card-cursor" />
                  )}
                  <div className="absolute bottom-3 left-3 inline-flex max-w-[75%] items-center gap-1.5 rounded-full bg-white/90 px-3 py-1.5 text-[12px] font-medium text-neutral-900 shadow-sm">
                    <MarkCheckIcon size={12} className="shrink-0 text-emerald-600" />
                    <span className="truncate">{meta.browserSummary || 'Done'}</span>
                  </div>
                  <div className="absolute right-3 bottom-3 flex items-center gap-2">
                    <button
                      type="button"
                      aria-label="Expand computer preview"
                      className="flex size-9 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow-sm transition-transform active:scale-95"
                      onClick={(e) => {
                        e.stopPropagation();
                        openExpandedPreview();
                      }}
                    >
                      <MarkExtendIcon size={16} />
                    </button>
                    <button
                      type="button"
                      aria-label="Dismiss computer preview"
                      className="flex size-9 items-center justify-center rounded-full bg-white/90 text-neutral-900 shadow-sm transition-transform active:scale-95"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDismissedCompShots((prev) => new Set(prev).add(msg.id));
                      }}
                    >
                      <MarkCloseIcon size={14} />
                    </button>
                  </div>
                </motion.div>
              )}
              {meta.toolEvents && meta.toolEvents.length > 0 && (
                <div className="flex flex-col gap-1">
                  {meta.toolEvents.map((ev, evIdx) => (
                    <div
                      key={ev.id || evIdx}
                      className="surface-thin modeT flex items-center justify-between gap-2 rounded-[12px] border border-[var(--stroke-secondary)] px-3 py-1.5 text-[12px]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            ev.status === 'error'
                              ? 'bg-[var(--system-red)]'
                              : ev.status === 'running'
                                ? 'bg-[var(--color-info)] motion-safe:animate-pulse'
                                : 'bg-[var(--system-green)]'
                          }`}
                        />
                        <span className="min-w-0 truncate font-medium text-[var(--text-primary)]">
                          {readableToolLabel(ev.label, ev.action, ev.tool)}
                        </span>
                        {ev.detail && (
                          <span className="min-w-0 truncate text-[var(--text-secondary)]">{ev.detail}</span>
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
            initial={isNewArrival ? { opacity: 0 } : false}
            animate={{ opacity: 1 }}
            transition={bubbleTransition(isUser)}
            className="mt-1 w-full min-w-0 max-w-full"
          >
            <WidgetErrorBoundary fallbackTitle="Card couldn't render" fallbackText="This card arrived in an unexpected shape. The conversation is unaffected.">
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
            </WidgetErrorBoundary>
            {(msg.presentation.triggeredChip || msg.presentation.ctaButton) && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {msg.presentation.triggeredChip && (
                  <div
                    data-testid="triggered-chip"
                    className="surface-regular mark-pill-slide inline-flex max-w-full [overflow-wrap:anywhere] items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-secondary)] shadow-xs"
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
                  <Button
                    type="button"
                    size="md"
                    material="tinted"
                    className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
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
                  >
                    {msg.presentation.ctaButton.label}
                  </Button>
                )}
              </div>
            )}
          </motion.div>
        )}
        {showBubbleAfterCard && bubbleNode}
        {/* Read receipt */}
        {isUser && lastUser && msg.readAt && (
          <div
            data-testid="read-receipt"
            style={{ textShadow: 'var(--text-backdrop-shadow)' }}
            className="mt-1 pr-1 flex items-center gap-[6px] text-[12px] font-medium leading-[1.2] text-[var(--text-secondary)] whitespace-nowrap pointer-events-none select-none"
          >
            <motion.span animate={{ opacity: waitingForReply ? 0 : 1, filter: waitingForReply && !reduceMotion ? 'blur(4px)' : 'blur(0px)' }} transition={{ duration: reduceMotion ? 0 : DUR.receipt, ease: 'easeOut' }}>Read</motion.span>
          </div>
        )}
      </motion.div>
    </>
  );
});

export const ChatView: React.FC<ChatViewProps> = ({
  conversationId,
  messages,
  historyLength,
  conversations = [],
  onNewChat,
  onSelectConversation,
  liveRun,
  taskRuns = [],
  taskRunError = null,
  onRetryTaskRuns,
  onCancelTaskRun,
  onResumeTaskRun,
  homeOpen,
  embedded = false,
  highlightMessageId,
  placeholder = 'Message Mark',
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
  onOpenComputerUseSettings,
  onEditMessage,
  onDeleteMessage,
  onOpenBrowserWorkspace,
  onOpenBrowserForLearn,
  learnReview,
  blurredForCreatePanel = false,
}) => {
  const [retainedCuaDraft] = useState(() => readRetainedCuaDraft(conversationId));
  useEffect(() => {
    if (retainedCuaDraft) clearRetainedCuaDraft(conversationId);
    // Read-once on mount only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Warm the markdown chunk while the shell settles so messages rarely
  // paint through the plain-text Suspense fallback.
  useEffect(() => { preloadMarkdown(); }, []);
  const [input, setInput] = useState(() => retainedCuaDraft?.literal ?? '');
  const [surprise, setSurprise] = useState<Surprise | null>(null);
  useEffect(() => {
    if (!surprise) return;
    const timer = window.setTimeout(() => setSurprise(null), 4200);
    return () => window.clearTimeout(timer);
  }, [surprise]);
  const [sending, setSending] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatMessage | null>(() => retainedCuaDraft?.replyTo ?? null);
  const [attachments, setAttachments] = useState<AttachmentItem[]>(() => retainedCuaDraft?.attachments ?? []);
  const [plusOpen, setPlusOpen] = useState(false);
  const reduceMotion = useReducedMotionPreference();
  const { listRef, contentRef, atBottom, followLatest, revealMessage } = useTranscriptScroll(historyLength, reduceMotion);
  const [inspectedRuns, setInspectedRuns] = useState<ToolRunStep[] | null>(null);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [composerFocused, setComposerFocused] = useState(false);
  const [suggestionIdx, setSuggestionIdx] = useState(0);
  const showSuggestions = !input.trim();
  const showSend = sending || !showSuggestions || attachments.length > 0;
  useEffect(() => {
    if (!showSuggestions) return;
    const id = setInterval(() => {
      if (!document.hidden) setSuggestionIdx((i) => (i + 1) % (PLACEHOLDER_SUGGESTIONS.length + 1));
    }, 4200);
    return () => clearInterval(id);
  }, [showSuggestions]);
  const [screenshotLightbox, setScreenshotLightbox] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [dismissedCompShots, setDismissedCompShots] = useState(() => new Set<string>());
  const [taskMode, setTaskMode] = useState(false);
  const [cuaPanelOpen, setCuaPanelOpen] = useState(false);
  const [cuaStatus, setCuaStatus] = useState<CuaStatus | null>(null);
  const [cuaLoading, setCuaLoading] = useState(false);
  const [cuaError, setCuaError] = useState<string | null>(null);
  const [cuaEmergencyBusy, setCuaEmergencyBusy] = useState(false);
  const [cuaStopLatched, setCuaStopLatched] = useState(false);
  const cuaStatusRequestRef = useRef(0);
  const [learnOpen, setLearnOpen] = useState(false);
  const [learnView, setLearnView] = useState<LearnPanelView>('library');
  const [learnPrefill, setLearnPrefill] = useState('');
  const [learnReviewData, setLearnReviewData] = useState<LearnReviewData | null>(null);
  const [learnSession, setLearnSession] = useState(0);
  const learnReviewNonceRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const nonce = learnReview?.nonce;
    if (nonce == null || learnReviewNonceRef.current === nonce) return;
    learnReviewNonceRef.current = nonce;
    setLearnReviewData({ steps: learnReview?.steps || [], suggestedInstructions: learnReview?.suggestedInstructions || '' });
    setLearnView('review');
    setLearnPrefill('');
    setLearnSession((s) => s + 1);
    setLearnOpen(true);
  }, [learnReview]);
  const [taskBusyId, setTaskBusyId] = useState<string | null>(null);
  const [resumeTarget, setResumeTarget] = useState<TaskRun | null>(null);
  const [dismissedTaskId, setDismissedTaskId] = useState<string | null>(null);
  // Runs are stored per conversation in App; filter again so a stale prop list
  // can never show another chat's (or project's) task here.
  const visibleTaskRuns = useMemo(
    () => (taskRuns || []).filter((r) => !r.conversationId || r.conversationId === conversationId),
    [taskRuns, conversationId]
  );
  const latestTaskRun = useMemo(() => {
    let best: TaskRun | undefined;
    for (const r of visibleTaskRuns) {
      if (!best || new Date(r.createdAt).getTime() >= new Date(best.createdAt).getTime()) best = r;
    }
    return best;
  }, [visibleTaskRuns]);
  const activeTaskRun = useMemo(() => {
    let best: TaskRun | undefined;
    for (const r of visibleTaskRuns) {
      if (r.status !== 'running' && r.status !== 'stopping') continue;
      if (!best || new Date(r.updatedAt).getTime() >= new Date(best.updatedAt).getTime()) best = r;
    }
    return best;
  }, [visibleTaskRuns]);
  useEffect(() => {
    setSurprise(null);
    setTaskMode(false);
    setResumeTarget(null);
    setTaskBusyId(null);
    setDismissedTaskId(null);
    setCuaPanelOpen(false);
    setCuaStopLatched(false);
    setLearnOpen(false);
  }, [conversationId]);
  useEffect(() => {
    if (activeTaskRun) setTaskMode(false);
  }, [activeTaskRun]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const speechRecRef = useRef<{ stop: () => void } | null>(null);
  const recordingSession = useRef(0);
  useEffect(() => () => {
    recordingSession.current++;
    const recorder = mediaRecorderRef.current;
    if (recorder) recorder.onstop = null;
    audioStreamRef.current?.getTracks().forEach((track) => track.stop());
    void audioCtxRef.current?.close().catch(() => {});
    speechRecRef.current?.stop();
  }, []);
  const messageMap = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  const seenIdsRef = useRef<Set<string>>(new Set());
  // Seed the first batch synchronously: rows already present at mount are
  // history, never new arrivals — even before historyLength lands. The
  // post-commit effect below alone would be too late for that first paint.
  const primedRef = useRef(false);
  if (!primedRef.current) {
    primedRef.current = true;
    for (const m of messages) seenIdsRef.current.add(m.id);
  }
  useEffect(() => {
    for (const m of messages) seenIdsRef.current.add(m.id);
  }, [messages]);
  const highlightReady = Boolean(highlightMessageId && messageMap.has(highlightMessageId));
  useEffect(() => {
    if (!highlightReady || !highlightMessageId) return;
    const node = listRef.current?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(highlightMessageId)}"]`);
    if (node) revealMessage(node);
  }, [highlightReady, highlightMessageId, listRef, revealMessage]);
  useLayoutEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(140, Math.max(19, ta.scrollHeight))}px`;
  }, [input]);
  const slashQuery = input.startsWith('/') ? input.slice(1).toLowerCase() : null;
  const slashMatches = slashQuery === null ? [] : SLASH_COMMANDS.filter((c) => c.name.startsWith(slashQuery));
  const slashOpen = slashQuery !== null && !slashDismissed && slashMatches.length > 0;
  const slashActive = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));
  const selectSlashCommand = (cmd: SlashCommand) => {
    setSlashDismissed(false);
    setSlashIndex(0);
    if (cmd.action === 'new') {
      setInput('');
      onNewChat?.();
      return;
    }
    if (cmd.action === 'clear') {
      setInput('');
      textareaRef.current?.focus();
      return;
    }
    if (cmd.action === 'learn') {
      // Prefix only — bare /learn is recognised on submit (one Enter), and
      // nothing is fetched or executed merely by selecting the command.
      const next = '/learn ';
      setInput(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(next.length, next.length);
        }
      });
      return;
    }
    if (cmd.action === 'cua') {
      // Prefix only — bare /cua is recognised on submit, and nothing is
      // fetched or enabled merely by selecting or typing the command.
      const next = '/cua ';
      setInput(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(next.length, next.length);
        }
      });
      return;
    }
    const next = `/${cmd.name} `;
    setInput(next);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.length, next.length);
      }
    });
  };
  const refreshCuaStatus = async (opts?: { authoritative?: boolean }): Promise<{ status: CuaStatus | null; error: string | null }> => {
    // A deliberate re-check (reopen / panel Refresh) is authoritative and may
    // clear the Emergency Stop latch. The refresh right after a stop is not:
    // a delayed or stale read must never unlatch it (request counter also
    // drops every response to a request issued before the latest one).
    if (opts?.authoritative) setCuaStopLatched(false);
    const req = ++cuaStatusRequestRef.current;
    setCuaLoading(true);
    try {
      const status = await api.getCuaStatus();
      if (req === cuaStatusRequestRef.current) {
        setCuaStatus(status);
        setCuaError(status.error || null);
      }
      return { status, error: null };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Could not check computer control.';
      if (req === cuaStatusRequestRef.current) {
        setCuaError(error);
      }
      return { status: null, error };
    } finally {
      if (req === cuaStatusRequestRef.current) setCuaLoading(false);
    }
  };
  const openCuaPanel = () => {
    setCuaPanelOpen(true);
    void refreshCuaStatus({ authoritative: true });
  };
  const openLearnPanel = (view: LearnPanelView, prefill = '') => {
    setLearnView(view);
    setLearnPrefill(prefill);
    setLearnReviewData(null);
    setLearnSession((s) => s + 1);
    setLearnOpen(true);
  };
  const handleShowItForLearn = async () => {
    // Already recording (e.g. modal was closed mid-show)? Just reopen the
    // browser cleanly instead of starting a second recording.
    try {
      const status = await api.getLearnRecordingStatus();
      if (status.state?.active) {
        onOpenBrowserForLearn?.();
        return;
      }
    } catch {
      // Status check is best-effort; fall through to starting a recording.
    }
    await api.startLearnRecording();
    onOpenBrowserForLearn?.();
  };
  const runLearnWorkflow = async (workflow: LearnedWorkflow, content?: string): Promise<boolean> => {
    if (sending) return false;
    if (activeTaskRun) {
      toast('A task is already running in this chat — stop it above the composer before running a workflow.');
      return false;
    }
    setSending(true);
    setSurprise(null);
    setTaskMode(false);
    followLatest();
    try {
      const ok = await onSendMessage(content?.trim() || ('Run the ' + workflow.name + ' workflow'), {
        mode: 'task' as const,
        workflowId: workflow.id,
      });
      if (ok === false) return false;
      setLearnOpen(false);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not run this workflow.');
      return false;
    } finally {
      setSending(false);
    }
  };
  const sendCuaTask = async (pending: {
    literal: string;
    rawInput: string;
    replyTo: ChatMessage | null;
    attachments: AttachmentItem[];
  }) => {
    const restoreDraft = () => {
      setInput((cur) => (cur.trim() ? cur : pending.rawInput));
      setAttachments((cur) => (cur.length > 0 ? cur : pending.attachments));
      const replyMsg = pending.replyTo;
      if (replyMsg) setReplyTo((cur) => cur || replyMsg);
    };
    setSending(true);
    setSurprise(null);
    setInput('');
    setReplyTo(null);
    setAttachments([]);
    setCuaPanelOpen(false);
    setTaskMode(false);
    followLatest();
    try {
      // The original literal text, verbatim — an explicit /cua command or a natural
      // request, never prefixed — through the existing task path.
      const ok = await onSendMessage(pending.literal, {
        replyToMessageId: pending.replyTo?.id,
        attachments: pending.attachments,
        mode: 'task' as const,
      });
      if (ok === false) {
        restoreDraft();
      } else {
        clearRetainedCuaDraft(conversationId);
      }
    } catch (err) {
      restoreDraft();
      toast.error(err instanceof Error ? err.message : 'Could not start the computer-control task. Your draft was kept.');
    } finally {
      setSending(false);
    }
  };
  const openCuaSettings = () => {
    const cuaNow = parseCuaCommand(input);
    // Retain a tasked implicit draft verbatim too, so the Settings round-trip
    // restores the exact natural wording the user typed.
    const retainedLiteral = cuaNow && !cuaNow.bare
      ? cuaNow.literal
      : !cuaNow && isImplicitCuaRequest(input.trim())
        ? input.trim()
        : null;
    if (retainedLiteral) {
      retainCuaDraft(conversationId, { literal: retainedLiteral, attachments, replyTo });
    }
    if (onOpenComputerUseSettings) onOpenComputerUseSettings();
    else onOpenSettings?.();
  };
  const handleCuaEmergencyStop = async () => {
    if (cuaEmergencyBusy || cuaStatus?.aborted || cuaStopLatched) return;
    setCuaEmergencyBusy(true);
    try {
      await api.abortComputerUse();
      // Latch first, refresh second: the open panel must show the stop
      // immediately, and the refresh below cannot regress it to Off.
      setCuaStopLatched(true);
      setCuaStatus((prev) => (prev ? { ...prev, aborted: true } : prev));
      toast.success('Emergency Stop is on — computer control is paused and will not reset automatically.');
      await refreshCuaStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not trigger Emergency Stop.');
    } finally {
      setCuaEmergencyBusy(false);
    }
  };
  const handleSubmit = async () => {
    let text = input.trim();
    // /learn is purely local: bare opens the workflow library, tasked opens
    // Teach by text prefilled — nothing is sent to the model either way.
    const learnCommand = parseLearnCommand(text);
    if (learnCommand.isLearn) {
      setInput('');
      setSurprise(null);
      openLearnPanel(learnCommand.bare ? 'library' : 'teach', learnCommand.literal);
      textareaRef.current?.focus();
      return;
    }
    // /cua is handled before every other slash rewrite: a tasked command is
    // sent as the original literal text with mode 'task' (never rewritten into
    // an ordinary prompt), and a bare /cua is a purely local status panel.
    const cua = parseCuaCommand(text);
    // Clear natural computer-use requests without the command enter this same
    // gated branch; their text is sent unchanged (never prefixed). The server
    // independently re-evaluates the same shared classifier for typed tasks.
    const implicitCua = !cua && isImplicitCuaRequest(text);
    // A clear browser/Zen/URL task typed with the /cua prefix stays on the
    // browser surface: send it as an ordinary durable task (the server gate
    // agrees) instead of trapping it in the scoped desktop route, which
    // cannot click through a browser window and needs no Host Control here.
    const cuaBrowserTask = !!cua && !cua.bare && isBrowserTaskRequest(cua.task);
    if (cuaBrowserTask) {
      if (sending) return;
      if (activeTaskRun) {
        toast('A task is already running in this chat — your draft is kept. Stop it above the composer before starting another.');
        return;
      }
      await sendCuaTask({
        literal: cua.literal,
        rawInput: input,
        replyTo,
        attachments: [...attachments],
      });
      return;
    }
    if (cua || implicitCua) {
      if (cua?.bare) {
        setInput('');
        setSurprise(null);
        openCuaPanel();
        textareaRef.current?.focus();
        return;
      }
      if (sending) return;
      if (activeTaskRun) {
        openCuaPanel();
        toast('A task is already running in this chat — your draft is kept. Stop it above the composer before starting another.');
        return;
      }
      const pending = {
        // Preserve the user's exact wording: the explicit command literal,
        // or the natural request as typed.
        literal: cua ? cua.literal : text,
        rawInput: input,
        replyTo,
        attachments: [...attachments],
      };
      setSending(true);
      setCuaPanelOpen(true);
      const { status, error } = await refreshCuaStatus();
      const effectiveStatus = status && cuaStopLatched ? { ...status, aborted: true } : status;
      const blocked = cuaBlockedReason(effectiveStatus, error);
      if (blocked) {
        setSending(false);
        retainCuaDraft(conversationId, { literal: pending.literal, attachments: pending.attachments, replyTo: pending.replyTo });
        setCuaError(blocked);
        toast.error(blocked + ' Your draft is kept in the composer.');
        textareaRef.current?.focus();
        return;
      }
      if (!status) {
        setSending(false);
        return;
      }
      if (!status.hostControlAllowed) {
        // No in-chat grant path: this flow never mutates host permission. The user
        // enables Host Control explicitly in Settings, then resubmits — the
        // composer draft, attachments and reply stay put throughout (and are
        // retained across the Settings round-trip by openCuaSettings below).
        setSending(false);
        retainCuaDraft(conversationId, { literal: pending.literal, attachments: pending.attachments, replyTo: pending.replyTo });
        const msg = 'Host control is off — nothing was sent and no permission was changed. Enable Host Control in Settings → Computer use, then resend; your draft, attachments and reply are kept here.';
        setCuaError(msg);
        toast.error(msg);
        textareaRef.current?.focus();
        return;
      }
      await sendCuaTask(pending);
      return;
    }
    // Natural learned-workflow execution ("run the Client Response workflow"):
    // never resolve or pre-select a workflow client-side — send the literal
    // text as a task with NO workflowId so the server resolves it exactly or
    // returns its clarification list on ambiguous matches. Only the explicit
    // Run button in LearnPanel passes a workflowId. Spotify playback phrases
    // are never workflow execution, even if they mention running/pausing.
    const workflowIntent = matchWorkflowExecutionIntent(text);
    const isSpotifyPlayback = /\bspotify\b/i.test(text) && /\b(play|pause|resume|skip|shuffle|repeat|stop|next|previous)\b/i.test(text);
    if (workflowIntent.matched && !isSpotifyPlayback) {
      if (sending) return;
      if (activeTaskRun) {
        toast('A task is already running in this chat — your draft is kept. Stop it above the composer before starting another.');
        return;
      }
      const rawInput = input;
        const prevReplyMsg = replyTo;
        const prevReply = replyTo?.id;
        const prevAtt = [...attachments];
        setSending(true);
        setSurprise(null);
        setInput('');
        setReplyTo(null);
        setAttachments([]);
        setTaskMode(false);
        followLatest();
        try {
          const ok = await onSendMessage(text, { replyToMessageId: prevReply, attachments: prevAtt, mode: 'task' as const });
          if (ok === false) {
            setInput((cur) => (cur.trim() ? cur : rawInput));
            setAttachments((cur) => (cur.length > 0 ? cur : prevAtt));
            if (prevReplyMsg) setReplyTo((cur) => cur || prevReplyMsg);
          }
        } catch (err) {
          setInput((cur) => (cur.trim() ? cur : rawInput));
          setAttachments((cur) => (cur.length > 0 ? cur : prevAtt));
          if (prevReplyMsg) setReplyTo((cur) => cur || prevReplyMsg);
          toast.error(err instanceof Error ? err.message : 'Could not run this workflow. Your draft was kept.');
        } finally {
          setSending(false);
        }
      return;
    }
    const slashMatch = text.match(/^\/(new|panel|remember|research|weather|clear)\b[ \t]*(.*)$/i);
    if (slashMatch) {
      const cmd = slashMatch[1].toLowerCase();
      const rest = (slashMatch[2] || '').trim();
      if (cmd === 'new') {
        setInput('');
        onNewChat?.();
        return;
      }
      if (cmd === 'clear') {
        setInput('');
        return;
      }
      if (cmd === 'remember' && rest) text = `Please remember ${rest}`;
      else if (cmd === 'panel' && rest) text = `Create a Home panel that shows ${rest}`;
      else if (cmd === 'research' && rest) text = `Do wide research on ${rest}`;
      else if (cmd === 'weather') text = rest ? `What's the weather in ${rest} right now?` : "What's the weather right now?";
    }
    if ((!text && attachments.length === 0) || sending) return;
    // A running/stopping task owns this conversation until it ends — the API
    // rejects further sends. Keep the draft editable; just don't submit it.
    if (activeTaskRun) return;
    // Hidden local commands never enter the conversation or consume a pending reply, attachment or task.
    const command = text.toLowerCase();
    if (isSurprise(command)) {
      setInput('');
      setSurprise(command);
      textareaRef.current?.focus();
      return;
    }
    setSurprise(null);
    const sendAsTask = taskMode && !activeTaskRun;
    const rawInput = input;
    const prevReplyMsg = replyTo;
    setSending(true);
    const prevReply = replyTo?.id;
    const prevAtt = [...attachments];
    setInput('');
    setReplyTo(null);
    setAttachments([]);
    followLatest();
    try {
      const ok = await onSendMessage(text, { replyToMessageId: prevReply, attachments: prevAtt, ...(sendAsTask ? { mode: 'task' as const } : {}) });
      if (ok === false) {
        // App already surfaced the single error toast. Restore the draft
        // (unless the user typed something new while the send was in flight).
        setInput((cur) => (cur.trim() ? cur : rawInput));
        setAttachments((cur) => (cur.length > 0 ? cur : prevAtt));
        if (prevReplyMsg) setReplyTo((cur) => cur || prevReplyMsg);
      } else if (sendAsTask) {
        setTaskMode(false);
      }
    } finally {
      setSending(false);
    }
  };
  const handleStopTask = async (run: TaskRun) => {
    if (!onCancelTaskRun || taskBusyId) return;
    setTaskBusyId(run.id);
    try {
      await onCancelTaskRun(run.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not stop this task.');
    } finally {
      setTaskBusyId(null);
    }
  };
  const confirmResumeTask = async () => {
    const target = resumeTarget;
    if (!target || !onResumeTaskRun || taskBusyId) return;
    setTaskBusyId(target.id);
    try {
      await onResumeTaskRun(target.id);
      setResumeTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not resume this task.');
    } finally {
      setTaskBusyId(null);
    }
  };
  const handleFilesSelected = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    for (const file of Array.from(files)) {
      try {
        const uploaded = await api.uploadFile(file);
        setAttachments((prev) => [...prev, uploaded]);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Upload failed.');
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
              onAction: () => (onOpenSettings ? onOpenSettings() : onOpenConnectors()),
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
                onAction: () => (onOpenSettings ? onOpenSettings() : onOpenConnectors()),
              },
            }
          : undefined
      );
    } finally {
      setTranscribing(false);
    }
  };
  const toggleDictation = async () => {
    const session = ++recordingSession.current;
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
      if (recordingSession.current !== session) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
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
    if (recordingSession.current !== session) return;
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
  // App provides fresh callbacks as live events arrive. Dispatch through the
  // latest committed handlers so cached cards always target the active chat.
  const handlers = {
    onSendMessage, onSubmitChoices, onToggleActionItem, onPayOrder, onEndCall,
    onOpenSite, onConnectConnector, onOpenScheduledTask, onOpenConnectors,
    onEditMessage, onDeleteMessage, onOpenBrowserWorkspace,
  };
  const latest = useRef(handlers);
  React.useLayoutEffect(() => { latest.current = handlers; });
  const actions = useMemo<MessageActions>(() => ({
    onSendMessage: (...args) => latest.current.onSendMessage(...args),
    onSubmitChoices: (...args) => latest.current.onSubmitChoices(...args),
    onToggleActionItem: (...args) => latest.current.onToggleActionItem(...args),
    onPayOrder: (...args) => latest.current.onPayOrder(...args),
    onEndCall: (...args) => latest.current.onEndCall(...args),
    onOpenSite: (...args) => latest.current.onOpenSite(...args),
    onConnectConnector: (...args) => latest.current.onConnectConnector(...args),
    onOpenScheduledTask: (...args) => latest.current.onOpenScheduledTask(...args),
    onOpenConnectors: (...args) => latest.current.onOpenConnectors(...args),
    onEditMessage: (...args) => latest.current.onEditMessage?.(...args),
    onDeleteMessage: (...args) => latest.current.onDeleteMessage?.(...args),
    onOpenBrowserWorkspace: (...args) => latest.current.onOpenBrowserWorkspace?.(...args),
  }), []);

  const lastMessageId = messages.at(-1)?.id;
  const [recentActivity, setRecentActivity] = useState<{ run: LiveRunState; lastMessageId: string | undefined } | null>(null);
  useEffect(() => {
    if (liveRun.active) setRecentActivity({ run: liveRun, lastMessageId });
  }, [liveRun, lastMessageId]);
  useEffect(() => {
    if (liveRun.active || !recentActivity) return;
    // The run-state and first reply can land in separate frames. Keep the
    // slot until the reply arrives, or briefly fade it away on its own.
    const timer = window.setTimeout(() => setRecentActivity(null), DUR.replyHandoff * 1000);
    return () => window.clearTimeout(timer);
  }, [liveRun.active, recentActivity]);
  const activity = liveRun.active ? liveRun : recentActivity?.lastMessageId === lastMessageId ? recentActivity?.run : undefined;
  const waitingForReply = Boolean(activity) || sending;
  const narrative = activity?.narrative?.trim();
  const activityLabel = !narrative || /^call\s+\S+/i.test(narrative) ? 'Working…' : narrative;
  const taskStep = latestTaskRun?.steps?.[(latestTaskRun.steps?.length || 0) - 1];
  const taskStepText = latestTaskRun?.error || (taskStep ? readableStepLabel(taskStep.label, taskStep.tool) : '');
  const taskIsResumable = latestTaskRun
    ? latestTaskRun.status === 'failed' || latestTaskRun.status === 'interrupted' || latestTaskRun.status === 'cancelled'
    : false;
  const today = new Date().toDateString();
  const lastBrowserShotId = [...messages].reverse().find((m) => m.metadata?.computerUseScreenshot)?.id;
  const messageRows = useMemo(() => {
    let previousDay: string | undefined;
    return messages.map((msg, idx) => {
      if (msg.role === 'assistant' && isNoMsgSentinelContent(msg.content)) return null;
      const day = new Date(msg.createdAt).toDateString();
      const divider = day === previousDay ? undefined : formatDateDivider(msg.createdAt);
      previousDay = day;
      return (
        <MessageRow
          key={msg.id}
          msg={msg}
          quoted={msg.replyToMessageId ? messageMap.get(msg.replyToMessageId) : undefined}
          divider={divider}
          highlighted={highlightMessageId === msg.id}
          copied={copiedId === msg.id}
          screenshotDismissed={dismissedCompShots.has(msg.id)}
          isNewArrival={!reduceMotion && idx >= (historyLength ?? 0) && !seenIdsRef.current.has(msg.id)}
          reduceMotion={reduceMotion}
          lastUser={msg.id === lastUserMsgId}
          waitingForReply={waitingForReply && idx === messages.length - 1}
          actions={actions}
          setReplyTo={setReplyTo}
          setCopiedId={setCopiedId}
          setInspectedRuns={setInspectedRuns}
          setScreenshotLightbox={setScreenshotLightbox}
          setDismissedCompShots={setDismissedCompShots}
          isLatestBrowserShot={msg.id === lastBrowserShotId}
        />
      );
    });
  }, [messages, messageMap, historyLength, reduceMotion, highlightMessageId, copiedId, dismissedCompShots, lastUserMsgId, waitingForReply, actions, today, lastBrowserShotId]);
  return (
    <div
      className={`home-scene relative flex h-full flex-col transition-[padding] duration-200 [transition-timing-function:var(--ease-scene)] ${
        embedded ? '' : 'pt-[124px] sm:pt-[68px]'
      } ${!embedded && homeOpen ? 'max-md:invisible md:pl-[340px] lg:pl-[360px] xl:pl-[420px]' : ''} ${blurredForCreatePanel ? 'creating-panel-stage-blur' : ''}`}
      inert={blurredForCreatePanel}
      data-testid="chat-column"
    >
      {/* Chat name (session switcher) + new-chat (+) live in TopBar beside the Home button. */}
      {/* Message List cleanly bounded between header and composer */}
      <div
        ref={listRef}
        style={{ overflowAnchor: atBottom ? 'none' : undefined }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          handleFilesSelected(e.dataTransfer.files);
        }}
        data-testid="message-list"
        className="@container/transcript mark-scroll feathered-chat-mask flex-1 min-h-0 overflow-y-auto px-4 pt-3 pb-4"
      >
        <div ref={contentRef} className="relative mx-auto flex w-full max-w-[512px] flex-col gap-[12px]">
          {messageRows}
          {/* Live browser preview while the agent drives the browser (cursor visible) */}
          {liveRun.active && /browser|micro-?vm|tab\b|website|webpage|navigate|scroll|click|type|open\s+https?:/i.test(liveRun.narrative || '') && (
            <div className="flex w-full max-w-[424px] flex-col">
              <LiveBrowserPreview />
            </div>
          )}
          {/* Only the label changes between steps; the glyph keeps its place in the loop. */}
          <AnimatePresence mode="popLayout" initial={false}>
            {activity && (
              <motion.div
                data-testid="live-run-pill"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0, pointerEvents: 'none', transition: { duration: reduceMotion ? 0 : DUR.replyHandoff, ease: EASE_SCENE } }}
                transition={{ duration: reduceMotion ? 0 : DUR.scene, ease: EASE_SCENE }}
                className="flex items-start"
              >
                <button
                  type="button"
                  disabled={!activity.steps.length}
                  onClick={() => setInspectedRuns(activity.steps)}
                  className="flex min-h-11 max-w-full items-center gap-2 rounded-full border border-[var(--stroke-primary)] bg-transparent pl-3 pr-4 text-[13px] font-medium text-[var(--text-secondary)] enabled:active:scale-[0.98]"
                >
                  <svg aria-hidden="true" className="shrink-0" width="26" height="24" viewBox="0 0 26 24" fill="currentColor">
                    <g className="mark-work-tiles">
                      <path className="mark-work-piece" opacity=".9" d={WORK_TILE_HALF} />
                      <g transform="rotate(180 13 12)" opacity=".62">
                        <path className="mark-work-piece mark-work-piece--trailing" d={WORK_TILE_HALF} />
                      </g>
                    </g>
                  </svg>
                  <span role="status" className="min-w-0 truncate text-left opacity-80">
                    <AnimatePresence mode="wait" initial={false}>
                      <motion.span
                        key={activityLabel}
                        className="block truncate"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0, transition: { duration: reduceMotion ? 0 : DUR.press } }}
                        transition={{ duration: reduceMotion ? 0 : DUR.narration, ease: EASE_SCENE }}
                      >
                        {activityLabel}
                      </motion.span>
                    </AnimatePresence>
                  </span>
                  {activity.steps.length > 0 && <HugeiconsIcon icon={ArrowDown01Icon} size={14} className="shrink-0 opacity-50" />}
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Composer Bar pinned cleanly at bottom of flex column */}
      <div className="relative z-30 shrink-0 px-4 pb-6 pt-2">
        <div className="pointer-events-auto mx-auto w-full max-w-[512px] relative">
          {!atBottom && (
            <div className="absolute bottom-full left-1/2 z-30 mb-3 -translate-x-1/2">
              <Button
                type="button"
                size="md"
                material="clear"
                className="w-10 !px-0 border border-[var(--stroke-primary)] bg-[var(--regular-opaque-bg)] text-[var(--text-primary)] shadow-md hover:bg-[var(--cell-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-info)]"
                onClick={followLatest}
                data-testid="scroll-to-bottom"
                aria-label="Scroll to latest"
                icon={<MarkScrollDownIcon />}
              />
            </div>
          )}
          {slashOpen && (
            <motion.div
              initial={{ opacity: 0, y: 6, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
              className="absolute right-0 bottom-full left-0 z-40 mb-2 overflow-hidden rounded-[20px] border border-[var(--stroke-primary)] surface-panel p-1.5"
              data-testid="slash-command-menu"
              role="listbox"
              aria-label="Slash commands"
            >
              {slashMatches.map((cmd, idx) => (
                <button
                  key={cmd.name}
                  type="button"
                  role="option"
                  aria-selected={idx === slashActive}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    selectSlashCommand(cmd);
                  }}
                  className={`flex w-full items-center gap-3 rounded-[14px] px-3 py-2 text-left ${idx === slashActive ? 'bg-[var(--fill-tertiary)]' : 'hover:bg-[var(--hover-wash)]'}`}
                >
                  <span className="font-mono text-[13px] font-medium text-[var(--color-info)]">{'/' + cmd.name}</span>
                  <span className="truncate text-[12.5px] text-[var(--text-secondary)]">{cmd.hint}</span>
                </button>
              ))}
            </motion.div>
          )}
          {/* Task-run status: latest run for this conversation, above the composer.
              The message list stays fully visible underneath it. */}
          {/* /learn workflow library / teach / review panel (bare /learn, /learn <text>, or a stopped Show-it recording) */}
          {learnOpen && (
            <LearnPanel
              key={learnSession}
              initialView={learnView}
              initialInstructions={learnPrefill}
              reviewSteps={learnReviewData?.steps}
              suggestedInstructions={learnReviewData?.suggestedInstructions}
              onClose={() => setLearnOpen(false)}
              onOpenBrowserForLearn={onOpenBrowserForLearn}
              onShowIt={handleShowItForLearn}
              onRunWorkflow={runLearnWorkflow}
            />
          )}
          {/* /cua onboarding/status panel (bare /cua or a blocked tasked /cua) */}
          {cuaPanelOpen && (
            <CuaPanel
              status={cuaStatus}
              loading={cuaLoading}
              error={cuaError}
              emergencyBusy={cuaEmergencyBusy}
              stopLatched={cuaStopLatched}
              onClose={() => setCuaPanelOpen(false)}
              onRefresh={() => void refreshCuaStatus({ authoritative: true })}
              onOpenSettings={onOpenComputerUseSettings || onOpenSettings ? openCuaSettings : undefined}
              onEmergencyStop={() => void handleCuaEmergencyStop()}
            />
          )}
          {taskRunError && visibleTaskRuns.length === 0 && (
            <div
              data-testid="task-run-error"
              role="alert"
              className="surface-regular modeT mb-2 flex items-center gap-2 rounded-[20px] border border-[var(--stroke-primary)] px-3 py-2 text-[12.5px] text-[var(--text-secondary)]"
            >
              <span className="min-w-0 flex-1 truncate">{taskRunError}</span>
              {onRetryTaskRuns && (
                <Button type="button" size="sm" material="clear" onClick={onRetryTaskRuns} data-testid="task-run-retry">
                  Retry
                </Button>
              )}
            </div>
          )}
          <AnimatePresence initial={false}>
            {latestTaskRun && latestTaskRun.id !== dismissedTaskId && (
              <motion.div
                key={latestTaskRun.id}
                data-testid="task-run-status"
                data-task-status={latestTaskRun.status}
                role="status"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: DUR.scene, ease: EASE_SCENE }}
                className="surface-regular modeT mb-2 flex items-center gap-2 rounded-[20px] border border-[var(--stroke-primary)] px-3 py-2 text-[12.5px]"
              >
                <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${taskDotClass(latestTaskRun.status)}`} />
                <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                  <span className="shrink-0 font-medium text-[var(--text-primary)]">{taskStatusLabel(latestTaskRun.status)}</span>
                  {taskStepText && (
                    <span title={taskStepText} className="min-w-0 truncate text-[var(--text-secondary)]">
                      {taskStepText}
                    </span>
                  )}
                  {!!latestTaskRun.steps?.length && (
                    <span className="shrink-0 text-[var(--text-tertiary)]">
                      · {latestTaskRun.steps.length} {latestTaskRun.steps.length === 1 ? 'step' : 'steps'}
                    </span>
                  )}
                </div>
                {!!latestTaskRun.steps?.length && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    bare
                    className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    onClick={() => setInspectedRuns(latestTaskRun.steps || null)}
                    aria-label="View task steps"
                    data-testid="task-steps-btn"
                    icon={<HugeiconsIcon icon={ComputerTerminal01Icon} size={14} />}
                  />
                )}
                {latestTaskRun.status === 'running' && onCancelTaskRun && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    disabled={taskBusyId === latestTaskRun.id}
                    onClick={() => void handleStopTask(latestTaskRun)}
                    data-testid="task-stop-btn"
                  >
                    Stop
                  </Button>
                )}
                {latestTaskRun.status === 'stopping' && onCancelTaskRun && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    disabled={taskBusyId === latestTaskRun.id}
                    onClick={() => void handleStopTask(latestTaskRun)}
                    data-testid="task-check-stop-btn"
                    title="Ask again whether this task stopped"
                  >
                    {taskBusyId === latestTaskRun.id ? 'Checking…' : 'Check stop'}
                  </Button>
                )}
                {latestTaskRun.status === 'stopping' && !onCancelTaskRun && (
                  <span className="shrink-0 text-[var(--text-secondary)]">Stopping…</span>
                )}
                {taskIsResumable && onResumeTaskRun && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    disabled={taskBusyId === latestTaskRun.id}
                    onClick={() => setResumeTarget(latestTaskRun)}
                    data-testid="task-resume-btn"
                  >
                    Resume
                  </Button>
                )}
                {latestTaskRun.status === 'completed' && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    bare
                    className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    onClick={() => setDismissedTaskId(latestTaskRun.id)}
                    aria-label="Dismiss task status"
                    data-testid="task-dismiss-btn"
                    icon={<MarkCloseIcon size={13} />}
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>
          {/* Pending reply / attachments pills */}
          {(replyTo || attachments.length > 0 || taskMode) && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {replyTo && (
                <div className="surface-solid flex max-w-full items-center gap-2 rounded-full border border-[var(--stroke-primary)] pl-3 pr-1 py-1 text-[12px] text-[var(--text-primary)]">
                  <HugeiconsIcon icon={ArrowTurnBackwardIcon} size={13} className="text-[var(--text-secondary)]" />
                  <span className="max-w-[260px] truncate">{replyTo.content}</span>
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    className="w-8 !px-0"
                    onClick={() => setReplyTo(null)}
                    aria-label="Clear reply"
                    icon={<MarkCloseIcon size={13} />}
                  />
                </div>
              )}
              {attachments.map((att) => (
                <div
                  key={att.id}
                  className="surface-solid flex items-center gap-2 rounded-full border border-[var(--stroke-primary)] pl-3 pr-1 py-1 text-[12px] text-[var(--text-primary)]"
                >
                  <HugeiconsIcon icon={File01Icon} size={14} />
                  <span className="max-w-[160px] truncate">{att.name}</span>
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    className="w-8 !px-0"
                    onClick={() => setAttachments((p) => p.filter((x) => x.id !== att.id))}
                    aria-label={`Remove ${att.name}`}
                    icon={<MarkCloseIcon size={13} />}
                  />
                </div>
              ))}
              {taskMode && (
                <div
                  data-testid="task-mode-chip"
                  className="surface-solid flex max-w-full items-center gap-2 rounded-full border border-[var(--stroke-primary)] pl-3 pr-1 py-1 text-[12px] text-[var(--text-primary)]"
                >
                  <MarkClockIcon size={13} />
                  <span className="truncate">Task — runs in background</span>
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    className="w-8 !px-0"
                    onClick={() => setTaskMode(false)}
                    aria-label="Turn off task mode"
                    icon={<MarkCloseIcon size={13} />}
                  />
                </div>
              )}
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => handleFilesSelected(e.target.files)}
          />
          {/* Main Composer Capsule (40px md action row spaced by gap-2 >= 8px) */}
          {surprise && <ComposerSurprise name={surprise} />}
          <div
            className={`flex min-h-[48px] items-center gap-1.5 rounded-[24px] border border-transparent px-2 py-1 ${
              reduceMotion ? '' : 'transition-[box-shadow] duration-200 [transition-timing-function:var(--ease-scene)]'
            }`}
            style={{
              backgroundColor: 'var(--composer-bg)',
              boxShadow: liveRun.active ? 'var(--handoff-inner-glow)' : undefined,
            }}
          >
            <div className="relative min-w-0 flex-1">
              {!input.trim() && (
                <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
                  <AnimatePresence initial={false} custom={Boolean(input.trim())}>
                    <motion.span
                      key={suggestionIdx}
                      initial={{ opacity: 0, y: 3, filter: 'blur(4px)' }}
                      animate={{ opacity: 1, y: 0, filter: 'blur(0px)', transition: { duration: DUR.enter, ease: EASE_ENTER } }}
                      exit={((typing: boolean) => ({ opacity: 0, y: -3, filter: 'blur(2px)', transition: { duration: typing ? 0.15 : DUR.placeholderOut, ease: typing ? ([0.4, 0, 0.2, 1] as const) : EASE_BUBBLE } })) as never}
                      className="absolute inset-0 flex items-center pl-2 text-[15px] leading-[19px] tracking-[-0.01em] text-[var(--text-secondary)]"
                    >
                      {suggestionIdx === 0 ? placeholder : PLACEHOLDER_SUGGESTIONS[(suggestionIdx - 1) % PLACEHOLDER_SUGGESTIONS.length]}
                    </motion.span>
                  </AnimatePresence>
                </div>
              )}
            <textarea
              ref={textareaRef}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setSurprise(e.target.value === '11:11' ? '/wish' : null);
                setSlashIndex(0);
                setSlashDismissed(false);
              }}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && surprise) {
                  e.preventDefault();
                  setSurprise(null);
                  return;
                }
                if (slashOpen) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % slashMatches.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashDismissed(true);
                    return;
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    if (isExactLearnCommand(input)) {
                      void handleSubmit();
                      return;
                    }
                    if (isExactCuaCommand(input)) {
                      void handleSubmit();
                      return;
                    }
                    selectSlashCommand(slashMatches[slashActive]);
                    return;
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              rows={1}
              placeholder={input ? placeholder : ''}
              data-testid="chat-input"
              className="m-0 block max-h-[140px] w-full resize-none overflow-y-auto bg-transparent pl-2 py-0 text-[15px] leading-[19px] tracking-[-0.01em] caret-[var(--text-primary)] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden focus:outline-none"
            />
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <DropdownMenu open={plusOpen} onOpenChange={setPlusOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    size="md"
                    material="clear"
                    bare
                    className="!h-8 w-8 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    aria-label="Add attachment or tool"
                    data-testid="composer-plus-btn"
                    icon={<MarkPlusIcon />}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top">
                  <DropdownMenuItem
                    disabled={Boolean(activeTaskRun)}
                    onSelect={() => setTaskMode((v) => !v)}
                    data-testid="composer-task-toggle"
                    aria-checked={taskMode}
                    title={activeTaskRun ? 'A task is already running in this chat' : 'Send the next message as a long-running task'}
                  >
                    <MarkClockIcon size={16} />
                    <span>Run as task</span>
                    {activeTaskRun && <span className="text-[11px] text-[var(--text-tertiary)]">running</span>}
                    {taskMode && <MarkCheckIcon size={14} className="ml-auto text-[var(--text-secondary)]" />}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onSelect={() => {
                      if (fileInputRef.current) {
                        fileInputRef.current.accept = '';
                        fileInputRef.current.click();
                      }
                    }}
                  >
                    <MarkPlusIcon />
                    <span>Upload file</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      if (fileInputRef.current) {
                        fileInputRef.current.accept = 'image/*';
                        fileInputRef.current.click();
                      }
                    }}
                  >
                    <MarkCameraIcon />
                    <span>Take or add photo</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onSelect={() => {
                      setInput('/');
                      setSlashDismissed(false);
                      setSlashIndex(0);
                      requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                  >
                    <MarkSparkleIcon />
                    <span>Commands — type /</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onOpenCreatePanel}>
                    <HugeiconsIcon icon={LayoutGridIcon} size={16} strokeWidth={2.5} />
                    <span>Create Home panel</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onOpenNewProject}>
                    <HugeiconsIcon icon={FolderAddIcon} size={16} strokeWidth={2.5} />
                    <span>New project</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onOpenConnectors}>
                    <MarkPlugIcon />
                    <span>Connectors</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                type="button"
                size="md"
                material={showSend ? 'tinted' : 'clear'}
                bare={!showSend}
                className={`chat-composer-action !size-9 !px-0 ${
                  showSend ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]' :
                    recording ? 'bg-rose-500 text-white motion-safe:animate-pulse' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                disabled={showSend ? sending || Boolean(activeTaskRun) : transcribing}
                aria-busy={sending || undefined}
                onClick={showSend ? () => void handleSubmit() : toggleDictation}
                aria-label={showSend
                  ? sending ? 'Sending…' : activeTaskRun ? 'Send unavailable while a task is running' : taskMode ? 'Send as task' : 'Send'
                  : transcribing ? 'Transcribing audio' : recording ? 'Stop recording' : 'Voice dictation'}
                data-testid={showSend ? 'composer-send-btn' : 'composer-mic-btn'}
                icon={
                  <span aria-hidden="true" className="grid place-items-center">
                    <span className={`chat-composer-glyph col-start-1 row-start-1 ${showSend ? 'opacity-0' : 'opacity-100'}`}>
                      <HugeiconsIcon icon={recording ? MicOff01Icon : Mic01Icon} size={16} strokeWidth={2.5} />
                    </span>
                    <span className={`chat-composer-glyph col-start-1 row-start-1 ${showSend ? 'opacity-100' : 'opacity-0'}`}>
                      <MarkSendIcon />
                    </span>
                  </span>
                }
              />
            </div>
          </div>
        </div>
      </div>
      {/* Resume-task confirmation: resuming can repeat work that already took effect. */}
      <Dialog open={Boolean(resumeTarget)} onOpenChange={(next) => !next && setResumeTarget(null)}>
        <DialogContent className="w-[min(92vw,480px)] !max-w-none" data-testid="task-resume-dialog">
          <DialogTitle>Resume this task?</DialogTitle>
          <DialogDescription>
            Some steps may have already happened outside Mark, and Mark can't always tell what finished.
            Resuming could repeat an action — for example sending a message or submitting a form.
            Only resume if repeating that work is safe.
          </DialogDescription>
          {resumeTarget?.error && (
            <div className="mt-3 text-[12.5px] text-[var(--system-red)]">{resumeTarget.error}</div>
          )}
          <DialogFooter>
            <DialogClose variant="quiet">Not now</DialogClose>
            <Button
              type="button"
              size="md"
              material="tinted"
              disabled={Boolean(taskBusyId)}
              aria-busy={taskBusyId === resumeTarget?.id}
              onClick={() => void confirmResumeTask()}
              data-testid="task-resume-confirm"
            >
              {taskBusyId === resumeTarget?.id ? 'Resuming…' : 'Resume task'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Expanded Agent Activity Workspace Drawer (`expanded-aaw-footprint`) */}
      <Dialog open={Boolean(inspectedRuns)} onOpenChange={(next) => !next && setInspectedRuns(null)}>
        <DialogContent
          className="w-[min(92vw,560px)] !max-w-none max-h-[80dvh] flex flex-col"
          data-testid="expanded-aaw-footprint"
        >
          <div className="flex items-center gap-2">
            <MarkSparkleIcon size={16} className="text-[var(--color-info)]" />
            <DialogTitle>
              Mark Agent Activity ({inspectedRuns?.length || 0} steps)
            </DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            Detailed tool execution trace for this turn.
          </DialogDescription>
          <div className="mt-3 min-h-0 flex-1 space-y-2.5 overflow-y-auto mark-scroll">
            {(inspectedRuns || []).map((st) => (
              <div key={st.id} className="rounded-[14px] bg-[var(--cell-bg)] p-3 border border-[var(--stroke-secondary)]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--text-primary)]">{readableStepLabel(st.label, st.tool)}</span>
                  <span className="text-[11px] font-mono text-[var(--text-secondary)]">
                    {st.durationMs ? `${st.durationMs}ms` : st.status}
                  </span>
                </div>
                {st.output && <div className="mt-1 text-[12px] text-[var(--text-secondary)]">{st.output}</div>}
              </div>
            ))}
          </div>
          <DialogFooter>
            <DialogClose variant="quiet">Close</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Computer-Use Screenshot Lightbox */}
      <Dialog open={Boolean(screenshotLightbox)} onOpenChange={(next) => !next && setScreenshotLightbox(null)}>
        <DialogContent className="w-[min(92vw,960px)] !max-w-none !p-3">
          <DialogTitle className="sr-only">Computer Use full capture</DialogTitle>
          <DialogDescription className="sr-only">Full resolution screenshot from agent run</DialogDescription>
          {screenshotLightbox && (
            <img
              src={screenshotLightbox}
              alt="Computer Use full capture"
              className="max-h-[82vh] w-full rounded-2xl object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
};
