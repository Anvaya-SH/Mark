import React, { useState } from 'react';
import type { ConversationSummaryItem } from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Archive01Icon,
  ArchiveRestoreIcon,
  ComputerTerminal01Icon,
  Delete01Icon,
  PencilEdit01Icon,
  Share01Icon,
} from '@hugeicons/core-free-icons';
import {
  MarkCheckIcon,
  MarkClockIcon,
  MarkCloseIcon,
  MarkHomeIcon,
  MarkPlusIcon,
  MarkSearchIcon,
} from './MarkIcons';
import { Button } from './ui/Button';
import { Tabs } from './ui/fields';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/overlays';

export type ActiveTab = 'chat' | 'projects' | 'settings' | 'plans' | 'site';

// tokens.css shrinks bar buttons to 40px under 375px; keep every tap target >=44px.
const TAP44_SMALL = 'max-[480px]:min-w-11 max-[480px]:min-h-11';

interface TopBarProps {
  homeOpen: boolean;
  onToggleHome: () => void;
  activeTab: ActiveTab;
  onSwitchTab: (tab: 'chat' | 'projects') => void;
  onOpenSearch: () => void;
  onOpenSettings: () => void;
  onOpenWorkspace?: () => void;
  avatarText: string;
  blurredForCreatePanel?: boolean;
  /** Chat session controls shown beside the Chat/Projects slider (Chat tab only). */
  conversations?: ConversationSummaryItem[];
  activeConversationId?: string;
  onSelectConversation?: (conversationId: string) => void;
  onNewChat?: () => void;
  /** Chat management actions shown per row in the session switcher. */
  onRenameConversation?: (conversationId: string, title: string) => void | Promise<void>;
  onDeleteConversation?: (conversationId: string) => void | Promise<void>;
  onArchiveConversation?: (conversationId: string, archived: boolean) => void | Promise<void>;
  onShareConversation?: (conversationId: string) => void | Promise<void>;
}

export const TopBar: React.FC<TopBarProps> = ({
  homeOpen,
  onToggleHome,
  activeTab,
  onSwitchTab,
  onOpenSearch,
  onOpenSettings,
  onOpenWorkspace,
  avatarText,
  blurredForCreatePanel = false,
  conversations = [],
  activeConversationId,
  onSelectConversation,
  onNewChat,
  onRenameConversation,
  onDeleteConversation,
  onArchiveConversation,
  onShareConversation,
}) => {
  const isProjects = activeTab === 'projects' || activeTab === 'site';
  const isChat = activeTab === 'chat';
  const homeActive = homeOpen && isChat;
  const sessionTitle = conversations.find((conversation) => conversation.id === activeConversationId)?.title || 'Main Chat';
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  const mainConversations = conversations.filter((c) => !c.projectId && !c.archived);
  const archivedConversations = conversations.filter((c) => !c.projectId && c.archived);
  const hasRowActions = Boolean(onRenameConversation || onDeleteConversation || onArchiveConversation || onShareConversation);

  const rowActionBtn = 'flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]';

  const renderConversationRow = (conversation: ConversationSummaryItem) => {
    if (renamingId === conversation.id) {
      return (
        <form
          key={conversation.id}
          className="flex items-center gap-1 px-2 py-1.5"
          data-testid={`session-rename-${conversation.id}`}
          onSubmit={(e) => {
            e.preventDefault();
            const title = renameDraft.trim();
            setRenamingId(null);
            if (title && title !== conversation.title) void onRenameConversation?.(conversation.id, title);
          }}
        >
          <input
            autoFocus
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setRenamingId(null); }}
            aria-label="Chat title"
            className="min-w-0 flex-1 rounded-[10px] bg-[var(--fill-tertiary)] px-2.5 py-1.5 text-sm text-[var(--text-primary)] outline-none"
          />
          <button type="submit" aria-label="Save title" className={rowActionBtn}>
            <MarkCheckIcon size={14} />
          </button>
          <button type="button" aria-label="Cancel rename" className={rowActionBtn} onClick={() => setRenamingId(null)}>
            <MarkCloseIcon size={14} />
          </button>
        </form>
      );
    }
    if (confirmingDeleteId === conversation.id) {
      return (
        <div key={conversation.id} className="flex items-center gap-2 px-3 py-2" data-testid={`session-delete-confirm-${conversation.id}`}>
          <span className="min-w-0 flex-1 truncate text-[13px] text-[var(--text-primary)]">Delete this chat?</span>
          <button
            type="button"
            className="shrink-0 rounded-full bg-rose-500/20 px-3 py-1 text-[12px] font-medium text-rose-300"
            aria-label={`Confirm delete ${conversation.title || 'chat'}`}
            onClick={() => { setConfirmingDeleteId(null); void onDeleteConversation?.(conversation.id); }}
          >
            Delete
          </button>
          <button
            type="button"
            className="shrink-0 rounded-full px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={() => setConfirmingDeleteId(null)}
          >
            Cancel
          </button>
        </div>
      );
    }
    return (
      <div key={conversation.id} className="group flex items-start gap-0.5" data-testid={`session-row-${conversation.id}`}>
        <DropdownMenuItem
          onSelect={() => onSelectConversation?.(conversation.id)}
          className="!h-auto min-h-11 min-w-0 flex-1 items-start py-2 gap-2 text-[var(--text-primary)]"
          data-testid={`session-item-${conversation.id}`}
        >
          <span className="flex min-w-0 flex-1 flex-col text-left">
            <span className="truncate font-medium text-[var(--text-primary)]">
              {conversation.title || 'New Chat'}
            </span>
            {conversation.precis && (
              <span className="line-clamp-2 text-[11px] font-normal text-[var(--text-secondary)]">
                {conversation.precis}
              </span>
            )}
          </span>
          {conversation.id === activeConversationId && (
            <MarkCheckIcon size={13} className="mt-0.5 shrink-0 text-[var(--color-info)]" />
          )}
        </DropdownMenuItem>
        {hasRowActions && (
          <div className="flex shrink-0 items-center gap-0.5 pt-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
            {onRenameConversation && (
              <button
                type="button"
                className={rowActionBtn}
                aria-label={`Rename ${conversation.title || 'chat'}`}
                title="Rename chat"
                data-testid={`session-rename-btn-${conversation.id}`}
                onClick={() => { setConfirmingDeleteId(null); setRenameDraft(conversation.title || ''); setRenamingId(conversation.id); }}
              >
                <HugeiconsIcon icon={PencilEdit01Icon} size={14} />
              </button>
            )}
            {onShareConversation && (
              <button
                type="button"
                className={rowActionBtn}
                aria-label={`Share ${conversation.title || 'chat'}`}
                title="Copy share link"
                data-testid={`session-share-btn-${conversation.id}`}
                onClick={() => void onShareConversation(conversation.id)}
              >
                <HugeiconsIcon icon={Share01Icon} size={14} />
              </button>
            )}
            {onArchiveConversation && (
              <button
                type="button"
                className={rowActionBtn}
                aria-label={`${conversation.archived ? 'Unarchive' : 'Archive'} ${conversation.title || 'chat'}`}
                title={conversation.archived ? 'Unarchive chat' : 'Archive chat'}
                data-testid={`session-archive-btn-${conversation.id}`}
                onClick={() => void onArchiveConversation(conversation.id, !conversation.archived)}
              >
                <HugeiconsIcon icon={conversation.archived ? ArchiveRestoreIcon : Archive01Icon} size={14} />
              </button>
            )}
            {onDeleteConversation && (
              <button
                type="button"
                className={rowActionBtn}
                aria-label={`Delete ${conversation.title || 'chat'}`}
                title="Delete chat"
                data-testid={`session-delete-btn-${conversation.id}`}
                onClick={() => { setRenamingId(null); setConfirmingDeleteId(conversation.id); }}
              >
                <HugeiconsIcon icon={Delete01Icon} size={14} />
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <header
      data-testid="top-bar"
      inert={blurredForCreatePanel}
      className={`top-controls pointer-events-none fixed top-0 left-0 right-0 z-40 px-2 sm:px-4 pt-3.5 stage-blur-transition [&_button_svg]:size-4 ${
        blurredForCreatePanel ? 'creating-panel-stage-blur' : ''
      }`}
    >
      <div className="relative flex w-full items-center justify-between gap-1 sm:gap-2">
        {/* Left: Home rail toggle + chat session switcher / new chat (all 48px) */}
        <div className="pointer-events-auto flex items-center gap-2">
          <Button
            type="button"
            size="lg"
            material={homeActive ? 'tinted' : 'clear'}
            tint={homeActive ? 0.25 : 0.08}
            className={`${TAP44_SMALL} w-12 !px-0 ${
              homeActive
                ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90'
                : ''
            }`}
            icon={<MarkHomeIcon size={16} />}
            onClick={onToggleHome}
            aria-expanded={homeActive}
            aria-label={homeActive ? 'Collapse Home' : 'Open Home'}
            data-testid="home-toggle-btn"
          />
          {isChat && (onNewChat || onSelectConversation) && (
            <div className="relative z-10 flex min-w-0 items-center gap-2" data-testid="topbar-chat-session">
              {onSelectConversation ? (
                <DropdownMenu>
                  {/* Built-in trigger (not asChild): it renders the popover trigger, so the
                      menu opens with the standard overlay settle. */}
                  <DropdownMenuTrigger
                    size="lg"
                    data-testid="session-switcher-btn"
                    aria-label={`Switch chat: ${sessionTitle}`}
                    className={`${TAP44_SMALL} w-12 !px-0 overflow-hidden min-[900px]:w-auto min-[900px]:max-w-[180px] min-[900px]:!px-5 lg:max-w-[230px]`}
                  >
                    <MarkClockIcon size={16} />
                    <span className="hidden min-w-0 truncate min-[900px]:inline">
                      {sessionTitle}
                    </span>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="max-h-80 w-[320px] max-w-[calc(100vw-88px)] overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-testid="session-switcher-menu">
                    {mainConversations.map(renderConversationRow)}
                    {archivedConversations.length > 0 && (
                      <>
                        <DropdownMenuSeparator />
                        <div className="px-3 pt-1 pb-0.5 text-[11px] font-medium tracking-wide text-[var(--text-secondary)]">Archived</div>
                        {archivedConversations.map(renderConversationRow)}
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="inline-flex h-12 max-w-[160px] items-center truncate text-[13px] text-[var(--text-secondary)] lg:max-w-[240px]">
                  {sessionTitle}
                </span>
              )}
              {onNewChat && (
                <Button
                  type="button"
                  size="lg"
                  material="clear"
                  className={`${TAP44_SMALL} w-12 !px-0 shrink-0`}
                  onClick={onNewChat}
                  aria-label="New Chat"
                  title="New Chat"
                  data-testid="new-chat-btn"
                  icon={<MarkPlusIcon size={16} />}
                />
              )}
            </div>
          )}

        </div>

        {/* Center: Chat / Projects segmented lens */}
        <div
          className={`home-scene pointer-events-auto absolute -translate-x-1/2 flex min-w-0 items-center gap-2 transition-[left] duration-200 [transition-timing-function:var(--ease-scene)] ${
            homeActive
              ? 'top-14 md:top-0 left-1/2 md:left-[min(calc(50%+170px),calc(100%-280px))] lg:left-[calc(50%+180px)] xl:left-[calc(50%+210px)]'
              : 'top-14 sm:top-0 left-1/2'
          }`}
        >
          <Tabs<'chat' | 'projects'>
            className="!border-0 !p-0.5 max-sm:[&_button]:px-2.5 max-[480px]:[&_button]:min-w-11 max-[480px]:[&_button]:min-h-11"
            aria-label="Primary views"
            size="lg"
            value={isProjects ? 'projects' : 'chat'}
            onValueChange={(next) => onSwitchTab(next)}
            options={[
              { value: 'chat', label: 'Chat', 'aria-label': 'Chat' },
              { value: 'projects', label: 'Projects', 'aria-label': 'Projects' },
            ]}
          />
        </div>

        {/* Right: Sovereign workspace, Search, Settings avatar */}
        <div className="pointer-events-auto flex items-center gap-2">
          {onOpenWorkspace && (
            <Button
              type="button"
              size="lg"
              material="clear"
              className={`${TAP44_SMALL} w-12 !px-0`}
              icon={<HugeiconsIcon icon={ComputerTerminal01Icon} size={16} strokeWidth={2.5} />}
              onClick={onOpenWorkspace}
              aria-label="Open Sovereign Terminal & Browser"
              title="Sovereign Terminal, Browser & Blind Vault"
              data-testid="top-workspace-btn"
            />
          )}

          <Button
            type="button"
            size="lg"
            material="clear"
            aria-label="Search"
            className={`${TAP44_SMALL} w-12 !px-0 min-[1100px]:w-auto min-[1100px]:!px-6`}
            icon={<MarkSearchIcon size={16} />}
            onClick={onOpenSearch}
            data-testid="top-search-btn"
          >
            <span className="hidden min-[1100px]:inline">Search</span>
          </Button>

          <Button
            type="button"
            size="lg"
            material="tinted"
            className={`${TAP44_SMALL} w-12 !px-0 overflow-hidden`}
            onClick={onOpenSettings}
            data-testid="top-avatar-btn"
            aria-label="Open Settings"
          >
            <span className="max-w-full truncate pt-1 font-[family-name:var(--font-serif)] text-[21px] leading-none tracking-tight">
              {(avatarText || 'V').slice(0, 2)}
            </span>
          </Button>
        </div>
      </div>
    </header>
  );
};
