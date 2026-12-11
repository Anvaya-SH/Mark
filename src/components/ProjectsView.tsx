import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Folder01Icon,
  FolderAddIcon,
  FolderOpenIcon,
  LockIcon,
  Message01Icon,
  RefreshIcon,
  Share08Icon,
  SidebarRight01Icon,
  SquareUnlock02Icon,
} from '@hugeicons/core-free-icons';
import type { AttachmentItem, ChatMessage, FsDirEntry, ProjectItem } from '@shared/types';
import { api } from '../lib/api';
import { runWithSweep } from '../lib/sweep';
import { ChatView, type LiveRunState } from './ChatView';
import { GlassActionButton } from './liquid-glass/glass-action-button';
import { GlassBadge } from './liquid-glass/glass-badge';
import { GlassButton } from './liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from './liquid-glass/glass-button-group';
import {
  GlassDialog,
  GlassDialogClose,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogFooter,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog';
import { GlassInput } from './liquid-glass/glass-input';

const PROJECT_STARTERS = [
  'Prep me for my day',
  'Order groceries for dinner tonight',
  'Build a clean launch website for my new product',
  'Plan a 4-day Autumn Kyoto itinerary with flights & hotels',
  'Review my GitHub repos and summarize open issues',
];

const DEFAULT_ROOT_PATH = '/home/anvaya/Desktop';

function formatDisplayPath(p?: string | null): string {
  if (!p) return '~/Desktop';
  if (p === '/home/anvaya') return '~';
  if (p.startsWith('/home/anvaya/')) return `~/${p.slice('/home/anvaya/'.length)}`;
  return p;
}

interface ProjectsViewProps {
  projects: ProjectItem[];
  activeProjectId: string | null;
  projectMessages: ChatMessage[];
  liveRun: LiveRunState;
  homeOpen: boolean;
  highlightMessageId?: string | null;
  projectLockPin: string;
  onSelectProject: (id: string | null) => void;
  onCreateProject: (initialPrompt: string, rootPath?: string) => Promise<void>;
  onUpdateProject: (id: string, patch: Partial<ProjectItem>) => Promise<void>;
  onSendProjectMessage: (
    conversationId: string,
    projectId: string,
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[] }
  ) => Promise<void>;
  onOpenSite: (projectId: string) => void;
  onSubmitChoices: (convId: string, msgId: string, answers: Record<number, string[]>, summary: string) => void;
  onToggleActionItem: (convId: string, msgId: string, itemId: string) => void;
  onPayOrder: (convId: string, msgId: string) => Promise<void>;
  onEndCall: (convId: string, msgId: string) => Promise<void>;
  onOpenConnectors: () => void;
  onOpenCreatePanel: () => void;
  onConnectConnector: (id: string) => void;
}

export const ProjectsView: React.FC<ProjectsViewProps> = ({
  projects,
  activeProjectId,
  projectMessages,
  liveRun,
  homeOpen: _homeOpen,
  highlightMessageId,
  projectLockPin,
  onSelectProject,
  onCreateProject,
  onUpdateProject,
  onSendProjectMessage,
  onOpenSite,
  onSubmitChoices,
  onToggleActionItem,
  onPayOrder,
  onEndCall,
  onOpenConnectors,
  onOpenCreatePanel,
  onConnectConnector,
}) => {
  const [starterIdx, setStarterIdx] = useState(0);
  const [newInput, setNewInput] = useState('');
  const [creating, setCreating] = useState(false);
  const [showPageSplit, setShowPageSplit] = useState(true);
  const [unlockedIds, setUnlockedIds] = useState<Set<string>>(() => new Set());
  const [pinEntry, setPinEntry] = useState('');
  const [pinError, setPinError] = useState('');

  const [selectedRootPath, setSelectedRootPath] = useState<string>(DEFAULT_ROOT_PATH);
  const [dirModalOpen, setDirModalOpen] = useState(false);
  const [dirCurrentPath, setDirCurrentPath] = useState<string>(DEFAULT_ROOT_PATH);
  const [dirParentPath, setDirParentPath] = useState<string | null>(null);
  const [dirEntries, setDirEntries] = useState<FsDirEntry[]>([]);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState('');
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [savingDir, setSavingDir] = useState(false);

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const isLockedGate = Boolean(activeProject?.locked && !unlockedIds.has(activeProject.id));

  useEffect(() => {
    setPinEntry('');
    setPinError('');
  }, [activeProjectId]);

  const loadDirectory = useCallback(async (targetPath?: string) => {
    setDirLoading(true);
    setDirError('');
    try {
      const res = await api.fsListDirs(targetPath);
      setDirCurrentPath(res.path);
      setDirParentPath(res.parentPath);
      setDirEntries(res.dirs);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : 'Unable to read directory');
    } finally {
      setDirLoading(false);
    }
  }, []);

  const openDirModal = useCallback(() => {
    const initial = activeProject?.rootPath || selectedRootPath || DEFAULT_ROOT_PATH;
    setShowNewFolderInput(false);
    setNewFolderName('');
    setDirModalOpen(true);
    void loadDirectory(initial);
  }, [activeProject?.rootPath, loadDirectory, selectedRootPath]);

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed || creatingFolder) return;
    setCreatingFolder(true);
    setDirError('');
    try {
      const res = await api.fsCreateDir(dirCurrentPath, trimmed);
      setNewFolderName('');
      setShowNewFolderInput(false);
      await loadDirectory(res.path || dirCurrentPath);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : 'Failed to create folder');
    } finally {
      setCreatingFolder(false);
    }
  };

  const handleConfirmDirectory = async () => {
    if (savingDir) return;
    setSavingDir(true);
    try {
      if (activeProject) {
        await onUpdateProject(activeProject.id, { rootPath: dirCurrentPath });
      } else {
        setSelectedRootPath(dirCurrentPath);
      }
      setDirModalOpen(false);
    } finally {
      setSavingDir(false);
    }
  };

  const breadcrumbs = useMemo(() => {
    const parts = dirCurrentPath.split('/').filter(Boolean);
    const items: { label: string; path: string }[] = [{ label: '/', path: '/' }];
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [dirCurrentPath]);

  const handleStartProject = async () => {
    const prompt = newInput.trim() || PROJECT_STARTERS[starterIdx];
    if (!prompt || creating) return;
    setCreating(true);
    try {
      setNewInput('');
      await onCreateProject(prompt, selectedRootPath);
    } finally {
      setCreating(false);
    }
  };

  const cycleStarter = () => {
    setStarterIdx((i) => (i + 1) % PROJECT_STARTERS.length);
  };

  return (
    <div
      className="relative flex h-dvh pt-[92px] pl-4 transition-all duration-300"
      data-testid="projects-workspace"
    >
      {/* Left Projects Navigation Rail (plain sidebar container with Liquid Glass buttons >= 8px apart) */}
      <aside className="lark-scroll w-[256px] shrink-0 overflow-y-auto pb-6 hidden sm:flex flex-col gap-2 pr-2">
        <GlassButton
          type="button"
          size="lg"
          material={!activeProjectId ? 'tinted' : 'clear'}
          className={`w-full justify-start ${
            !activeProjectId ? 'bg-[#3291FF] text-white' : ''
          }`}
          onClick={() => runWithSweep(() => onSelectProject(null))}
          data-testid="new-project-nav-btn"
        >
          New project
        </GlassButton>

        {projects.map((p) => {
          const active = p.id === activeProjectId;
          return (
            <GlassButton
              key={p.id}
              type="button"
              size="lg"
              material={active ? 'tinted' : 'clear'}
              className={`w-full justify-between ${
                active ? 'bg-[#3291FF] text-white' : ''
              }`}
              icon={p.locked ? <HugeiconsIcon icon={LockIcon} /> : undefined}
              iconPosition="end"
              onClick={() => runWithSweep(() => onSelectProject(p.id))}
              data-testid={`project-nav-${p.id}`}
            >
              <span className="truncate">{p.title}</span>
            </GlassButton>
          );
        })}
      </aside>

      {/* Main Stage */}
      <div className="relative flex-1 flex flex-col min-w-0 min-h-0">
        {!activeProject ? (
          <div className="relative flex flex-1 flex-col items-center justify-end pb-8 px-4 sm:pr-[256px]" data-testid="projects-empty">
            {/* Mobile quick nav */}
            <div className="mb-auto pt-12 flex flex-wrap justify-center gap-2 sm:hidden">
              {projects.map((p) => (
                <GlassButton
                  key={p.id}
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={() => onSelectProject(p.id)}
                >
                  {p.title}
                </GlassButton>
              ))}
            </div>

            <div className="flex w-full max-w-[540px] flex-col items-center gap-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleStartProject();
                }}
                className="flex w-full items-center gap-2"
              >
                <GlassButton
                  type="button"
                  size="lg"
                  material="clear"
                  className="w-12 !px-0 shrink-0"
                  onClick={cycleStarter}
                  aria-label="Cycle starter prompt"
                  data-testid="starter-cycle-btn"
                  icon={<HugeiconsIcon icon={RefreshIcon} />}
                />

                <GlassInput
                  size="lg"
                  className="flex-1"
                  value={newInput}
                  onValueChange={setNewInput}
                  placeholder={PROJECT_STARTERS[starterIdx]}
                  aria-label="New project prompt"
                  data-testid="new-project-prompt-input"
                />

                <GlassActionButton
                  size="lg"
                  material="tinted"
                  className="bg-[#3291FF] text-white shrink-0"
                  pendingLabel="Creating"
                  successLabel="Created"
                  resetAfter={600}
                  onAction={handleStartProject}
                  disabled={creating}
                  data-testid="new-project-submit-btn"
                >
                  Start
                </GlassActionButton>
              </form>

              <GlassButton
                type="button"
                size="sm"
                material="clear"
                icon={<HugeiconsIcon icon={Folder01Icon} />}
                onClick={openDirModal}
                data-testid="project-dir-picker-btn"
              >
                Folder: {formatDisplayPath(selectedRootPath)}
              </GlassButton>
            </div>
          </div>
        ) : isLockedGate ? (
          <div className="flex flex-1 items-center justify-center p-4">
            <div className="w-full max-w-[360px] rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] p-6 text-center backdrop-blur-xl">
              <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                <HugeiconsIcon icon={LockIcon} className="size-5 text-[var(--text-primary)]" />
              </div>
              <h3 className="text-[16px] font-semibold text-[var(--text-primary)]">{activeProject.title}</h3>
              <p className="mt-1 text-[13px] text-[var(--text-secondary)]">
                This project is locked. Enter PIN (default 1234) to unlock.
              </p>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (pinEntry === (projectLockPin || '1234')) {
                    setUnlockedIds((prev) => new Set(prev).add(activeProject.id));
                    setPinError('');
                  } else {
                    setPinError('Incorrect PIN');
                  }
                }}
                className="mt-4 space-y-3"
              >
                <GlassInput
                  size="md"
                  type="password"
                  value={pinEntry}
                  onValueChange={setPinEntry}
                  placeholder="Enter PIN"
                  aria-label="Project lock PIN"
                />
                {pinError && <div className="text-[12px] text-rose-400">{pinError}</div>}
                <GlassButton
                  type="submit"
                  size="md"
                  material="tinted"
                  className="w-full bg-[#3291FF] text-white"
                >
                  Unlock Project
                </GlassButton>
              </form>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col min-h-0">
            {/* Project Action Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-5 py-2.5">
              <div className="min-w-0 flex items-center gap-2">
                <h2 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
                  {activeProject.title}
                </h2>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  icon={<HugeiconsIcon icon={Folder01Icon} />}
                  onClick={openDirModal}
                  data-testid="project-dir-picker-btn"
                  title={activeProject.rootPath || 'Set project storage directory'}
                >
                  {formatDisplayPath(activeProject.rootPath || DEFAULT_ROOT_PATH)}
                </GlassButton>
                {activeProject.pageHtml && <GlassBadge dotColor="#10b981">Live</GlassBadge>}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <GlassButtonGroup size="sm" material="clear" aria-label="Project actions">
                  <GlassButtonGroupItem
                    onClick={() => onUpdateProject(activeProject.id, { locked: !activeProject.locked })}
                    aria-label={activeProject.locked ? 'Unlock project' : 'Lock project'}
                  >
                    <HugeiconsIcon icon={activeProject.locked ? LockIcon : SquareUnlock02Icon} />
                    <span>{activeProject.locked ? 'Locked' : 'Lock'}</span>
                  </GlassButtonGroupItem>

                  {activeProject.pageHtml && (
                    <>
                      <GlassButtonGroupItem
                        onClick={() => {
                          onUpdateProject(activeProject.id, { shared: true });
                          navigator.clipboard?.writeText(`${window.location.origin}/site/${activeProject.id}`);
                        }}
                      >
                        <HugeiconsIcon icon={Share08Icon} />
                        <span>Share</span>
                      </GlassButtonGroupItem>
                      <GlassButtonGroupItem onClick={() => setShowPageSplit((s) => !s)}>
                        <HugeiconsIcon icon={SidebarRight01Icon} />
                        <span className="hidden md:inline">{showPageSplit ? 'Hide Page' : 'Preview'}</span>
                      </GlassButtonGroupItem>
                      <GlassButtonGroupItem onClick={() => onOpenSite(activeProject.id)}>
                        <HugeiconsIcon icon={ArrowUpRight01Icon} />
                        <span>Open</span>
                      </GlassButtonGroupItem>
                    </>
                  )}
                </GlassButtonGroup>
              </div>
            </div>

            {/* Split Content: Scoped Chat + Live Page Preview */}
            <div className="relative flex flex-1 min-h-0 overflow-hidden">
              <div className="relative flex-1 min-w-0 h-full">
                <ChatView
                  conversationId={activeProject.conversationId}
                  messages={projectMessages}
                  liveRun={liveRun}
                  homeOpen={false}
                  embedded
                  highlightMessageId={highlightMessageId}
                  placeholder={`Message ${activeProject.title}…`}
                  onSendMessage={(content, opts) =>
                    onSendProjectMessage(activeProject.conversationId, activeProject.id, content, opts)
                  }
                  onSubmitChoices={(msgId, ans, sum) => onSubmitChoices(activeProject.conversationId, msgId, ans, sum)}
                  onToggleActionItem={(msgId, itemId) => onToggleActionItem(activeProject.conversationId, msgId, itemId)}
                  onPayOrder={(msgId) => onPayOrder(activeProject.conversationId, msgId)}
                  onEndCall={(msgId) => onEndCall(activeProject.conversationId, msgId)}
                  onOpenSite={onOpenSite}
                  onOpenConnectors={onOpenConnectors}
                  onOpenCreatePanel={onOpenCreatePanel}
                  onOpenNewProject={() => onSelectProject(null)}
                  onOpenScheduledTask={() => {}}
                  onConnectConnector={onConnectConnector}
                />
              </div>

              {activeProject.pageHtml && showPageSplit && (
                <div className="hidden xl:flex w-[44%] max-w-[520px] flex-col border-l border-[var(--stroke-secondary)] p-3">
                  <div className="glass-solid flex-1 flex flex-col overflow-hidden rounded-[20px] border border-[var(--stroke-primary)]">
                    <div className="flex items-center justify-between border-b border-[var(--stroke-secondary)] px-3.5 py-2 text-[12px]">
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {activeProject.pageTitle || activeProject.title}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                        <HugeiconsIcon icon={Message01Icon} className="size-3" />
                        {activeProject.comments.length}
                      </span>
                    </div>
                    <iframe
                      src={`/api/site/${encodeURIComponent(activeProject.id)}`}
                      title={activeProject.title}
                      className="flex-1 w-full border-0 bg-slate-950"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Directory Browser Modal */}
      <GlassDialog open={dirModalOpen} onOpenChange={(next) => !next && setDirModalOpen(false)}>
        <GlassDialogContent
          className="w-[min(92vw,520px)] !max-w-none max-h-[85dvh] flex flex-col"
          data-testid="project-dir-modal"
        >
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
              <HugeiconsIcon icon={FolderOpenIcon} className="size-4.5" />
            </div>
            <div>
              <GlassDialogTitle>Project Storage Directory</GlassDialogTitle>
              <GlassDialogDescription>
                Choose where Lark reads and writes workspace files
              </GlassDialogDescription>
            </div>
          </div>

          {/* Breadcrumb Path Bar */}
          <div className="mt-4 flex items-center gap-2 overflow-x-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-2 text-[12px]">
            {dirParentPath !== null && (
              <GlassButton
                type="button"
                size="sm"
                material="clear"
                className="w-8 !px-0 shrink-0"
                onClick={() => void loadDirectory(dirParentPath)}
                aria-label="Parent folder"
                icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
              />
            )}
            <div className="flex items-center gap-1 overflow-x-auto whitespace-nowrap font-mono">
              {breadcrumbs.map((bc, idx) => (
                <React.Fragment key={bc.path}>
                  {idx > 0 && <HugeiconsIcon icon={ArrowRight01Icon} className="size-3 shrink-0 opacity-45" />}
                  <GlassButton
                    type="button"
                    size="sm"
                    material={idx === breadcrumbs.length - 1 ? 'tinted' : 'clear'}
                    className={idx === breadcrumbs.length - 1 ? 'bg-[#3291FF] text-white' : ''}
                    onClick={() => void loadDirectory(bc.path)}
                  >
                    {bc.label}
                  </GlassButton>
                </React.Fragment>
              ))}
            </div>
          </div>

          {/* New Folder Row */}
          <div className="mt-3 flex items-center justify-between gap-2">
            {!showNewFolderInput ? (
              <GlassButton
                type="button"
                size="sm"
                material="clear"
                icon={<HugeiconsIcon icon={FolderAddIcon} />}
                onClick={() => setShowNewFolderInput(true)}
              >
                New Folder
              </GlassButton>
            ) : (
              <form onSubmit={handleCreateFolder} className="flex flex-1 items-center gap-2">
                <GlassInput
                  size="sm"
                  className="flex-1"
                  value={newFolderName}
                  onValueChange={setNewFolderName}
                  placeholder="New folder name…"
                  aria-label="New folder name"
                  autoFocus
                />
                <GlassButton
                  type="submit"
                  size="sm"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
                  disabled={creatingFolder || !newFolderName.trim()}
                >
                  {creatingFolder ? 'Creating…' : 'Create'}
                </GlassButton>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={() => {
                    setShowNewFolderInput(false);
                    setNewFolderName('');
                  }}
                >
                  Cancel
                </GlassButton>
              </form>
            )}
          </div>

          {dirError && (
            <div className="mt-2.5 rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">
              {dirError}
            </div>
          )}

          {/* Scrollable Folder List (plain rows for list performance) */}
          <div className="lark-scroll mt-3 h-[240px] overflow-y-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
            {dirLoading ? (
              <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--text-secondary)]">
                Loading folders…
              </div>
            ) : dirEntries.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--text-secondary)]">
                No subfolders here
              </div>
            ) : (
              dirEntries.map((entry) => (
                <div
                  key={entry.path}
                  role="button"
                  tabIndex={0}
                  onClick={() => void loadDirectory(entry.path)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void loadDirectory(entry.path);
                    }
                  }}
                  className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <HugeiconsIcon icon={Folder01Icon} className="size-4 shrink-0 text-[var(--text-secondary)]" />
                    <span className="truncate">{entry.name}</span>
                  </span>
                  <HugeiconsIcon icon={ArrowRight01Icon} className="size-3.5 shrink-0 opacity-45" />
                </div>
              ))
            )}
          </div>

          <GlassDialogFooter>
            <div className="mr-auto min-w-0 truncate font-mono text-[11.5px] text-[var(--text-secondary)] self-center">
              {formatDisplayPath(dirCurrentPath)}
            </div>
            <GlassDialogClose variant="quiet">Cancel</GlassDialogClose>
            <GlassButton
              type="button"
              size="md"
              material="tinted"
              className="bg-[#3291FF] text-white"
              onClick={handleConfirmDirectory}
              disabled={savingDir}
              data-testid="confirm-project-dir-btn"
            >
              {savingDir ? 'Saving…' : 'Select Folder'}
            </GlassButton>
          </GlassDialogFooter>
        </GlassDialogContent>
      </GlassDialog>
    </div>
  );
};

export const SiteViewer: React.FC<{
  project: ProjectItem | null;
  onBack: () => void;
  onAddComment: (projectId: string, text: string) => Promise<void>;
}> = ({ project, onBack, onAddComment }) => {
  const [commentText, setCommentText] = useState('');
  const [showComments, setShowComments] = useState(false);

  if (!project) {
    return (
      <div className="flex h-dvh items-center justify-center text-[var(--text-secondary)]">
        Page not found.
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-slate-950 pt-[72px]" data-testid="site-viewer">
      <div className="glass-regular flex items-center justify-between gap-2 border-b border-[var(--stroke-primary)] px-5 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <GlassButton
            type="button"
            size="md"
            material="clear"
            icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
            onClick={onBack}
          >
            Back to Project
          </GlassButton>
          <span className="truncate text-[14px] font-medium text-[var(--text-primary)]">
            {project.pageTitle || project.title}
          </span>
        </div>

        <GlassButton
          type="button"
          size="md"
          material="tinted"
          className="bg-[#3291FF] text-white shrink-0"
          icon={<HugeiconsIcon icon={Message01Icon} />}
          onClick={() => setShowComments((s) => !s)}
        >
          Comments ({project.comments.length})
        </GlassButton>
      </div>

      <div className="relative flex flex-1 min-h-0">
        <iframe
          src={`/api/site/${encodeURIComponent(project.id)}`}
          title={project.pageTitle || project.title}
          className="h-full flex-1 border-0"
        />

        {showComments && (
          <aside className="glass-solid w-80 border-l border-[var(--stroke-primary)] p-4 flex flex-col min-h-0">
            <h3 className="text-[14px] font-semibold text-[var(--text-primary)] mb-3">Page Comments</h3>
            <div className="lark-scroll flex-1 min-h-0 space-y-2.5 overflow-y-auto">
              {project.comments.map((c) => (
                <div key={c.id} className="rounded-xl bg-[var(--cell-bg)] p-3 text-[12.5px]">
                  <div className="font-medium text-[var(--text-primary)]">{c.author}</div>
                  <div className="mt-1 text-[var(--text-secondary)]">{c.text}</div>
                </div>
              ))}
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!commentText.trim()) return;
                await onAddComment(project.id, commentText.trim());
                setCommentText('');
              }}
              className="mt-3 flex items-center gap-2"
            >
              <GlassInput
                size="md"
                className="flex-1"
                value={commentText}
                onValueChange={setCommentText}
                placeholder="Leave a comment…"
                aria-label="Comment text"
              />
              <GlassButton
                type="submit"
                size="md"
                material="tinted"
                className="bg-[#3291FF] text-white shrink-0"
              >
                Post
              </GlassButton>
            </form>
          </aside>
        )}
      </div>
    </div>
  );
};
