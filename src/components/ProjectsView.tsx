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
import type { AttachmentItem, ChatMessage, FsDirEntry, LearnedWorkflowStep, ProjectItem, TaskRun } from '@shared/types';
import { api } from '../lib/api';
import { runWithSweep } from '../lib/sweep';
import { ChatView, type LiveRunState } from './ChatView';
import { ActionButton } from './ui/Button';
import { Badge } from './ui/Button';
import { Button } from './ui/Button';
import { ButtonGroup, ButtonGroupItem } from './ui/Button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/overlays';
import { Input } from './ui/fields';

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
  historyLength: number | null;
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
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[]; mode?: 'task'; workflowId?: string }
  ) => Promise<boolean | void>;
  onOpenBrowserForLearn?: () => void;
  onOpenBrowserWorkspace?: () => void;
  learnReview?: { steps: LearnedWorkflowStep[]; suggestedInstructions?: string; nonce: number } | null;
  taskRuns?: TaskRun[];
  taskRunError?: string | null;
  onRetryTaskRuns?: () => void;
  onCancelTaskRun?: (runId: string) => Promise<TaskRun>;
  onResumeTaskRun?: (runId: string) => Promise<TaskRun>;
  onOpenSite: (projectId: string) => void;
  onSubmitChoices: (convId: string, msgId: string, answers: Record<number, string[]>, summary: string) => void;
  onToggleActionItem: (convId: string, msgId: string, itemId: string) => void;
  onPayOrder: (convId: string, msgId: string) => Promise<void>;
  onEndCall: (convId: string, msgId: string) => Promise<void>;
  onOpenConnectors: () => void;
  onEditMessage?: (convId: string, msgId: string, content: string) => Promise<void> | void;
  onDeleteMessage?: (convId: string, msgId: string) => Promise<void> | void;
  onOpenComputerUseSettings?: () => void;
  onOpenCreatePanel: () => void;
  onConnectConnector: (id: string) => void;
}

export const ProjectsView: React.FC<ProjectsViewProps> = ({
  projects,
  activeProjectId,
  projectMessages,
  historyLength,
  liveRun,
  homeOpen: _homeOpen,
  highlightMessageId,
  projectLockPin,
  onSelectProject,
  onCreateProject,
  onUpdateProject,
  onSendProjectMessage,
  taskRuns,
  taskRunError,
  onRetryTaskRuns,
  onCancelTaskRun,
  onResumeTaskRun,
  onOpenSite,
  onSubmitChoices,
  onToggleActionItem,
  onPayOrder,
  onEndCall,
  onEditMessage,
  onDeleteMessage,
  onOpenConnectors,
  onOpenComputerUseSettings,
  onOpenBrowserForLearn,
  onOpenBrowserWorkspace,
  learnReview,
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
      className="relative flex h-dvh pt-[92px] pl-4 transition-[padding] duration-200 [transition-timing-function:var(--ease-scene)]"
      data-testid="projects-workspace"
    >
      {/* Left Projects Navigation Rail (plain sidebar container with flat buttons >= 8px apart) */}
      <aside className="mark-scroll w-[256px] shrink-0 overflow-y-auto pb-6 hidden sm:flex flex-col gap-2 pr-2">
        <Button
          type="button"
          size="lg"
          material="clear"
          className="!h-[58px] w-full justify-start rounded-[12px] bg-transparent px-6 text-[15px] text-[var(--text-secondary)] hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]"
          aria-current={!activeProjectId ? 'page' : undefined}
          onClick={() => runWithSweep(() => onSelectProject(null))}
          data-testid="new-project-nav-btn"
        >
          New project
        </Button>

        {projects.map((p) => {
          const active = p.id === activeProjectId;
          return (
            <Button
              key={p.id}
              type="button"
              size="lg"
              material="clear"
              className={`!h-[58px] w-full min-w-0 justify-between rounded-[12px] px-6 text-[15px] ${active ? 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]' : 'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--hover-wash)] hover:text-[var(--text-primary)]'}`}
              icon={p.locked ? <HugeiconsIcon icon={LockIcon} /> : undefined}
              iconPosition="end"
              aria-current={active ? 'page' : undefined}
              title={p.title}
              onClick={() => runWithSweep(() => onSelectProject(p.id))}
              data-testid={`project-nav-${p.id}`}
            >
              <span className="min-w-0 truncate">{p.title}</span>
            </Button>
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
                <Button
                  key={p.id}
                  type="button"
                  size="sm"
                  material="clear"
                  className="max-w-full min-w-0 overflow-hidden"
                  icon={p.locked ? <HugeiconsIcon icon={LockIcon} /> : undefined}
                  title={p.title}
                  onClick={() => onSelectProject(p.id)}
                >
                  <span className="min-w-0 truncate">{p.title}</span>
                </Button>
              ))}
            </div>

            <div className="flex w-full max-w-[540px] flex-col items-center gap-3">
              {projects.length === 0 && (
                <p className="text-center text-[13px] text-[var(--text-tertiary)]" data-testid="projects-empty-list">
                  No projects yet — start your first project below.
                </p>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleStartProject();
                }}
                className="flex w-full items-center gap-2"
              >
                <Button
                  type="button"
                  size="lg"
                  material="clear"
                  className="w-12 !px-0 shrink-0"
                  onClick={cycleStarter}
                  aria-label="Cycle starter prompt"
                  data-testid="starter-cycle-btn"
                  icon={<HugeiconsIcon icon={RefreshIcon} />}
                />

                <Input
                  size="lg"
                  className="min-w-0 flex-1"
                  value={newInput}
                  onValueChange={setNewInput}
                  placeholder={PROJECT_STARTERS[starterIdx]}
                  aria-label="New project prompt"
                  data-testid="new-project-prompt-input"
                />

                <ActionButton
                  size="lg"
                  material="tinted"
                  className="rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                  pendingLabel="Creating"
                  successLabel="Created"
                  resetAfter={600}
                  onAction={handleStartProject}
                  disabled={creating}
                  data-testid="new-project-submit-btn"
                >
                  Start
                </ActionButton>
              </form>

              <Button
                type="button"
                size="sm"
                material="clear"
                className="max-w-full min-w-0 overflow-hidden sm:max-w-[320px]"
                icon={<HugeiconsIcon icon={Folder01Icon} />}
                onClick={openDirModal}
                title={selectedRootPath}
                data-testid="project-dir-picker-btn"
              >
                <span className="min-w-0 flex-1 truncate">Folder: {formatDisplayPath(selectedRootPath)}</span>
              </Button>
            </div>
          </div>
        ) : isLockedGate ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4">
            <Button
              type="button"
              size="sm"
              material="clear"
              className="max-w-full shrink-0"
              icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
              onClick={() => runWithSweep(() => onSelectProject(null))}
              aria-label="Back to projects"
              data-testid="locked-project-back-btn"
            >
              <span className="hidden min-[430px]:inline">Back to projects</span>
            </Button>
            <div className="w-full max-w-[360px] rounded-[24px] border border-[var(--stroke-primary)] surface-panel p-6 text-center" data-testid="project-lock-gate">
              <div className="mx-auto mb-3 flex size-11 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                <HugeiconsIcon icon={LockIcon} className="size-5 text-[var(--text-primary)]" />
              </div>
              <h3 className="min-w-0 truncate text-[16px] font-semibold text-[var(--text-primary)]" title={activeProject.title}>{activeProject.title}</h3>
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
                <Input
                  size="md"
                  type="password"
                  value={pinEntry}
                  onValueChange={setPinEntry}
                  placeholder="Enter PIN"
                  aria-label="Project lock PIN"
                />
                {pinError && (<div className="text-[12px] text-[var(--system-red)]" role="alert" data-testid="project-pin-error">{pinError}</div>)}
                <Button
                  type="submit"
                  size="md"
                  material="tinted"
                  className="w-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                >
                  Unlock Project
                </Button>
              </form>
            </div>
          </div>
        ) : (
          <div className="flex h-full flex-col min-h-0">
            {/* Project Action Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-5 py-2.5">
              <div className="min-w-0 flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  material="clear"
                  bare
                  icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
                  onClick={() => runWithSweep(() => onSelectProject(null))}
                  aria-label="Back to projects"
                  data-testid="project-back-btn"
                  className="w-8 shrink-0 !px-0 sm:hidden"
                />
                <h2 className="min-w-0 truncate text-[15px] font-semibold text-[var(--text-primary)]" title={activeProject.title}>
                  {activeProject.title}
                </h2>
                <Button
                  type="button"
                  size="sm"
                  material="clear"
                  className="max-w-[42vw] min-w-0 overflow-hidden sm:max-w-[240px]"
                  icon={<HugeiconsIcon icon={Folder01Icon} />}
                  onClick={openDirModal}
                  data-testid="project-dir-picker-btn"
                  title={activeProject.rootPath || 'Set project storage directory'}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {formatDisplayPath(activeProject.rootPath || DEFAULT_ROOT_PATH)}
                  </span>
                </Button>
                {activeProject.pageHtml && <Badge dotColor="#10b981">Live</Badge>}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <ButtonGroup size="sm" material="clear" aria-label="Project actions">
                  <ButtonGroupItem
                    onClick={() => onUpdateProject(activeProject.id, { locked: !activeProject.locked })}
                    aria-label={activeProject.locked ? 'Unlock project' : 'Lock project'}
                  >
                    <HugeiconsIcon icon={activeProject.locked ? LockIcon : SquareUnlock02Icon} />
                    <span>{activeProject.locked ? 'Locked' : 'Lock'}</span>
                  </ButtonGroupItem>

                  {activeProject.pageHtml && (
                    <>
                      <ButtonGroupItem
                        onClick={() => {
                          onUpdateProject(activeProject.id, { shared: true });
                          navigator.clipboard?.writeText(`${window.location.origin}/site/${activeProject.id}`);
                        }}
                      >
                        <HugeiconsIcon icon={Share08Icon} />
                        <span>Share</span>
                      </ButtonGroupItem>
                      <ButtonGroupItem onClick={() => setShowPageSplit((s) => !s)} aria-label={showPageSplit ? 'Hide page preview' : 'Preview page'} aria-expanded={showPageSplit} data-testid="project-preview-toggle">
                        <HugeiconsIcon icon={SidebarRight01Icon} />
                        <span className="hidden md:inline">{showPageSplit ? 'Hide Page' : 'Preview'}</span>
                      </ButtonGroupItem>
                      <ButtonGroupItem onClick={() => onOpenSite(activeProject.id)}>
                        <HugeiconsIcon icon={ArrowUpRight01Icon} />
                        <span>Open</span>
                      </ButtonGroupItem>
                    </>
                  )}
                </ButtonGroup>
              </div>
            </div>

            {/* Split Content: Scoped Chat + Live Page Preview */}
            <div className="relative flex flex-1 min-h-0 flex-col overflow-hidden xl:flex-row">
              <div className="relative min-h-0 min-w-0 flex-1">
                <ChatView
                  key={activeProject.conversationId}
                  conversationId={activeProject.conversationId}
                  messages={projectMessages}
                  historyLength={historyLength}
                  liveRun={liveRun}
                  homeOpen={false}
                  embedded
                  highlightMessageId={highlightMessageId}
                  placeholder={`Message ${activeProject.title}…`}
                  taskRuns={taskRuns}
                  taskRunError={taskRunError}
                  onRetryTaskRuns={onRetryTaskRuns}
                  onCancelTaskRun={onCancelTaskRun}
                  onResumeTaskRun={onResumeTaskRun}
                  onSendMessage={(content, opts) =>
                    onSendProjectMessage(activeProject.conversationId, activeProject.id, content, opts)
                  }
                  onSubmitChoices={(msgId, ans, sum) => onSubmitChoices(activeProject.conversationId, msgId, ans, sum)}
                  onToggleActionItem={(msgId, itemId) => onToggleActionItem(activeProject.conversationId, msgId, itemId)}
                  onPayOrder={(msgId) => onPayOrder(activeProject.conversationId, msgId)}
                  onEndCall={(msgId) => onEndCall(activeProject.conversationId, msgId)}
                  onEditMessage={onEditMessage ? (msgId, content) => onEditMessage(activeProject.conversationId, msgId, content) : undefined}
                  onDeleteMessage={onDeleteMessage ? (msgId) => onDeleteMessage(activeProject.conversationId, msgId) : undefined}
                  onOpenSite={onOpenSite}
                  onOpenConnectors={onOpenConnectors}
                  onOpenBrowserForLearn={onOpenBrowserForLearn}
                  onOpenBrowserWorkspace={onOpenBrowserWorkspace}
                  learnReview={learnReview}
                  onOpenComputerUseSettings={onOpenComputerUseSettings}
                  onOpenCreatePanel={onOpenCreatePanel}
                  onOpenNewProject={() => onSelectProject(null)}
                  onOpenScheduledTask={() => {}}
                  onConnectConnector={onConnectConnector}
                />
              </div>

              {activeProject.pageHtml && showPageSplit && (
                <div className="flex h-[42%] min-h-[160px] w-full shrink-0 flex-col border-t border-[var(--stroke-secondary)] p-3 xl:h-auto xl:min-h-0 xl:w-[44%] xl:max-w-[520px] xl:border-l xl:border-t-0" data-testid="project-page-preview">
                  <div className="surface-solid flex min-h-0 flex-1 flex-col overflow-hidden rounded-[20px] border border-[var(--stroke-primary)]">
                    <div className="flex items-center justify-between border-b border-[var(--stroke-secondary)] px-3.5 py-2 text-[12px]">
                      <span className="min-w-0 truncate font-medium text-[var(--text-primary)]" title={activeProject.pageTitle || activeProject.title}>
                        {activeProject.pageTitle || activeProject.title}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-[var(--text-secondary)]">
                        <HugeiconsIcon icon={Message01Icon} className="size-3" />
                        {activeProject.comments.length}
                      </span>
                    </div>
                    <iframe
                      src={`/api/site/${encodeURIComponent(activeProject.id)}`}
                      title={activeProject.title}
                      className="min-h-0 flex-1 w-full border-0 bg-slate-950"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Directory Browser Modal */}
      <Dialog open={dirModalOpen} onOpenChange={(next) => !next && setDirModalOpen(false)}>
        <DialogContent
          className="w-[min(92vw,520px)] !max-w-none max-h-[85dvh] flex flex-col"
          data-testid="project-dir-modal"
        >
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
              <HugeiconsIcon icon={FolderOpenIcon} className="size-4.5" />
            </div>
            <div>
              <DialogTitle>Project Storage Directory</DialogTitle>
              <DialogDescription>
                Choose where Mark reads and writes workspace files
              </DialogDescription>
            </div>
          </div>

          {/* Breadcrumb Path Bar */}
          <div className="mt-4 flex items-center gap-2 overflow-x-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-2 text-[12px]">
            {dirParentPath !== null && (
              <Button
                type="button"
                size="sm"
                material="clear"
                className="w-8 !px-0 shrink-0"
                onClick={() => void loadDirectory(dirParentPath)}
                aria-label="Parent folder"
                icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
              />
            )}
            <div className="flex items-center gap-2 overflow-x-auto whitespace-nowrap font-mono">
              {breadcrumbs.map((bc, idx) => (
                <React.Fragment key={bc.path}>
                  {idx > 0 && <HugeiconsIcon icon={ArrowRight01Icon} className="size-3 shrink-0 opacity-45" />}
                  <Button
                    type="button"
                    size="sm"
                    material={idx === breadcrumbs.length - 1 ? 'tinted' : 'clear'}
                    className={idx === breadcrumbs.length - 1 ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]' : ''}
                    onClick={() => void loadDirectory(bc.path)}
                    title={bc.path}
                  >
                    {bc.label}
                  </Button>
                </React.Fragment>
              ))}
            </div>
          </div>

          {/* New Folder Row */}
          <div className="mt-3 flex items-center justify-between gap-2">
            {!showNewFolderInput ? (
              <Button
                type="button"
                size="sm"
                material="clear"
                icon={<HugeiconsIcon icon={FolderAddIcon} />}
                onClick={() => setShowNewFolderInput(true)}
              >
                New Folder
              </Button>
            ) : (
              <form onSubmit={handleCreateFolder} className="flex flex-1 items-center gap-2">
                <Input
                  size="sm"
                  className="flex-1"
                  value={newFolderName}
                  onValueChange={setNewFolderName}
                  placeholder="New folder name…"
                  aria-label="New folder name"
                  autoFocus
                />
                <Button
                  type="submit"
                  size="sm"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                  disabled={creatingFolder || !newFolderName.trim()}
                >
                  {creatingFolder ? 'Creating…' : 'Create'}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={() => {
                    setShowNewFolderInput(false);
                    setNewFolderName('');
                  }}
                >
                  Cancel
                </Button>
              </form>
            )}
          </div>

          {dirError && (
            <div className="mt-2.5 rounded-xl bg-[var(--system-red)]/15 px-3 py-2 text-[12px] text-[var(--system-red)]" role="alert">
              {dirError}
            </div>
          )}

          {/* Scrollable Folder List (plain rows for list performance) */}
          <div className="mark-scroll mt-3 h-[240px] overflow-y-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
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
                    <span className="min-w-0 truncate" title={entry.path}>{entry.name}</span>
                  </span>
                  <HugeiconsIcon icon={ArrowRight01Icon} className="size-3.5 shrink-0 opacity-45" />
                </div>
              ))
            )}
          </div>

          <DialogFooter>
            <div className="mr-auto min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-secondary)] self-center" title={dirCurrentPath}>
              {formatDisplayPath(dirCurrentPath)}
            </div>
            <DialogClose variant="quiet">Cancel</DialogClose>
            <Button
              type="button"
              size="md"
              material="tinted"
              className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
              onClick={handleConfirmDirectory}
              disabled={savingDir}
              data-testid="confirm-project-dir-btn"
            >
              {savingDir ? 'Saving…' : 'Select Folder'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
      <div className="flex h-dvh flex-col items-center justify-center gap-3 p-4 text-[var(--text-secondary)]">
        <p>Page not found.</p>
        <Button
          type="button"
          size="md"
          material="clear"
          icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
          onClick={onBack}
          aria-label="Back to Project"
          data-testid="site-viewer-back-btn"
        >
          Back to Project
        </Button>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-slate-950 pt-[72px]" data-testid="site-viewer">
      <div className="surface-regular flex items-center justify-between gap-2 border-b border-[var(--stroke-primary)] px-5 py-2.5">
        <div className="flex items-center gap-3 min-w-0">
          <Button
            type="button"
            size="md"
            material="clear"
            icon={<HugeiconsIcon icon={ArrowLeft01Icon} />}
            onClick={onBack}
            aria-label="Back to Project"
            data-testid="site-viewer-back-btn"
          >
            <span className="hidden min-[430px]:inline">Back to Project</span>
          </Button>
          <span className="min-w-0 truncate text-[14px] font-medium text-[var(--text-primary)]" title={project.pageTitle || project.title}>
            {project.pageTitle || project.title}
          </span>
        </div>

        <Button
          type="button"
          size="md"
          material="tinted"
          className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
          icon={<HugeiconsIcon icon={Message01Icon} />}
          onClick={() => setShowComments((s) => !s)}
        >
          Comments ({project.comments.length})
        </Button>
      </div>

      <div className="relative flex flex-1 min-h-0 flex-col sm:flex-row">
        <iframe
          src={`/api/site/${encodeURIComponent(project.id)}`}
          title={project.pageTitle || project.title}
          className="min-h-0 w-full flex-1 border-0"
        />

        {showComments && (
          <aside className="surface-solid flex max-h-[48dvh] w-full shrink-0 flex-col border-t border-[var(--stroke-primary)] p-4 sm:max-h-none sm:w-80 sm:border-l sm:border-t-0">
            <h3 className="text-[14px] font-semibold text-[var(--text-primary)] mb-3">Page Comments</h3>
            <div className="mark-scroll flex-1 min-h-0 space-y-2.5 overflow-y-auto">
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
              <Input
                size="md"
                className="flex-1"
                value={commentText}
                onValueChange={setCommentText}
                placeholder="Leave a comment…"
                aria-label="Comment text"
              />
              <Button
                type="submit"
                size="md"
                material="tinted"
                className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
              >
                Post
              </Button>
            </form>
          </aside>
        )}
      </div>
    </div>
  );
};
