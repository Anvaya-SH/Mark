import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { AttachmentItem, ChatMessage, FsDirEntry, ProjectItem } from '@shared/types';
import {
  ArrowLeft,
  ArrowUp,
  ChevronRight,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderPlus,
  Lock,
  MessageSquare,
  PanelRightClose,
  PanelRightOpen,
  RefreshCw,
  Share2,
  Unlock,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import { ChatView, type LiveRunState } from './ChatView';
import { Squircle } from './Squircle';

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
  const [spinCount, setSpinCount] = useState(0);
  const [newInput, setNewInput] = useState('');
  const [creating, setCreating] = useState(false);
  const [showPageSplit, setShowPageSplit] = useState(true);
  const [unlockedIds, setUnlockedIds] = useState<Set<string>>(() => new Set());
  const [pinEntry, setPinEntry] = useState('');
  const [pinError, setPinError] = useState('');

  // Project Storage Directory Selector state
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

  const handleStartProject = async (e?: React.FormEvent) => {
    e?.preventDefault();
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
    setSpinCount((c) => c + 1);
    setStarterIdx((i) => (i + 1) % PROJECT_STARTERS.length);
  };

  const activeStarterWords = PROJECT_STARTERS[starterIdx].split(' ');

  return (
    <div
      className="relative flex h-full pt-[96px] pl-[16px] transition-all duration-300"
      data-testid="projects-workspace"
    >
      {/* Clean Large Typographic Left Projects Column (width 256px, height 58px per row, font 20px, px-6 py-4 matching hark.com) */}
      <aside
        style={{ textShadow: 'var(--text-backdrop-shadow)' }}
        className="lark-scroll w-[256px] shrink-0 overflow-y-auto pb-6 hidden sm:flex flex-col gap-1 pr-2"
      >
        <motion.button
          type="button"
          onClick={() => onSelectProject(null)}
          data-testid="new-project-nav-btn"
          initial={{ opacity: 0, x: -6 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1], delay: 0.04 }}
          style={{ transition: 'background .18s ease, color .18s ease' }}
          className={`flex h-[54px] w-full items-center rounded-[16px] px-[20px] py-[14px] text-left text-[20px] leading-[26px] font-medium cursor-pointer ${
            !activeProjectId
              ? 'glass-thin border border-[var(--stroke-primary)] text-[var(--text-primary)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--thin-bg)] hover:text-[var(--text-primary)]'
          }`}
        >
          New project
        </motion.button>

        <div className="flex flex-col gap-1">
          {projects.map((p, idx) => {
            const active = p.id === activeProjectId;
            return (
              <motion.button
                key={p.id}
                type="button"
                onClick={() => onSelectProject(p.id)}
                data-testid={`project-nav-${p.id}`}
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1], delay: 0.05 + idx * 0.03 }}
                style={{ transition: 'background .18s ease, color .18s ease' }}
                className={`flex h-[54px] w-full items-center justify-between gap-2 rounded-[16px] px-[20px] py-[14px] text-left text-[20px] leading-[26px] font-medium cursor-pointer ${
                  active
                    ? 'glass-thin border border-[var(--stroke-primary)] text-[var(--text-primary)]'
                    : 'text-[var(--text-primary)] opacity-90 hover:bg-[var(--thin-bg)] hover:opacity-100'
                }`}
              >
                <span className="truncate">{p.title}</span>
                {p.locked && <Lock className="h-4 w-4 shrink-0 opacity-80" />}
              </motion.button>
            );
          })}
        </div>
      </aside>

      {/* Main Stage */}
      <div className="relative flex-1 flex flex-col min-w-0">
        {!activeProject ? (
          /* Minimalist New Project Canvas: 50px cycle + 454x48 capsule + 32px white send arrow */
          <div className="relative flex flex-1 flex-col items-center justify-end pb-[32px] px-4 sm:pr-[256px]" data-testid="projects-empty">
            {/* Mobile quick pills only on narrow viewports */}
            <div className="mb-auto pt-12 flex flex-wrap justify-center gap-2 sm:hidden">
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onSelectProject(p.id)}
                  className="glass-regular rounded-full px-3 py-1 text-[13px] text-[var(--text-primary)]"
                >
                  {p.title}
                </button>
              ))}
            </div>

            <div className="flex w-full max-w-[512px] flex-col items-center gap-2.5">
              <form
                onSubmit={handleStartProject}
                className="flex w-full items-center justify-center gap-[8px]"
              >
                <button
                  type="button"
                  onClick={cycleStarter}
                  title="Cycle starter prompt"
                  data-testid="starter-cycle-btn"
                  className="glass-regular press-scale flex h-[50px] w-[50px] shrink-0 items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                >
                  <RefreshCw
                    className="h-[16px] w-[16px] opacity-85"
                    style={{
                      transform: `rotate(${spinCount * -1800}deg)`,
                      transition: 'transform 0.72s cubic-bezier(0.22, 1, 0.36, 1)',
                    }}
                  />
                </button>

                <div
                  className="glass-regular relative flex h-[48px] w-full max-w-[454px] items-center gap-2 rounded-[24px] border border-[var(--stroke-composer)] pl-[20px] pr-[8px] shadow-lg"
                  style={{ backgroundColor: 'var(--composer-bg)' }}
                >
                  <input
                    type="text"
                    value={newInput}
                    onChange={(e) => setNewInput(e.target.value)}
                    placeholder={PROJECT_STARTERS[starterIdx]}
                    data-testid="new-project-prompt-input"
                    className={`relative z-10 flex-1 bg-transparent text-[14.5px] text-[var(--text-primary)] focus:outline-none ${
                      !newInput ? 'placeholder:text-transparent' : 'placeholder:text-[var(--text-secondary)]'
                    }`}
                  />
                  {!newInput && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute left-[20px] right-[48px] flex items-center gap-[0.28em] overflow-hidden whitespace-nowrap text-[14.5px] text-[var(--text-secondary)]"
                    >
                      <AnimatePresence mode="wait">
                        <motion.span key={starterIdx} className="inline-flex items-center gap-[0.28em] truncate">
                          {activeStarterWords.map((word, wIdx) => (
                            <motion.span
                              key={`${starterIdx}-${wIdx}`}
                              initial={{ opacity: 0, filter: 'blur(6px)', y: 2 }}
                              animate={{ opacity: 1, filter: 'blur(0px)', y: 0 }}
                              exit={{ opacity: 0, filter: 'blur(6px)', y: -2 }}
                              transition={{
                                duration: 0.28,
                                delay: wIdx * 0.025,
                                ease: [0.22, 1, 0.36, 1],
                              }}
                              className="inline-block"
                            >
                              {word}
                            </motion.span>
                          ))}
                        </motion.span>
                      </AnimatePresence>
                    </div>
                  )}
                  <button
                    type="submit"
                    disabled={creating}
                    data-testid="new-project-submit-btn"
                    className="press-scale relative z-10 flex h-[32px] w-[32px] shrink-0 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer disabled:opacity-40"
                  >
                    <ArrowUp className="h-[16px] w-[16px]" />
                  </button>
                </div>
              </form>

              {/* Compact Frosted Folder Pill */}
              <button
                type="button"
                onClick={openDirModal}
                data-testid="project-dir-picker-btn"
                className="glass-regular press-scale inline-flex items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3 py-1 text-[12px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
              >
                <Folder className="h-3.5 w-3.5 opacity-80" />
                <span>Folder:</span>
                <span className="font-medium text-[var(--text-primary)] font-mono text-[11.5px]">
                  {formatDisplayPath(selectedRootPath)}
                </span>
              </button>
            </div>
          </div>
        ) : isLockedGate ? (
          /* PIN Gate when Project Lock is enabled */
          <div className="flex flex-1 items-center justify-center p-4">
            <Squircle radius={24} className="glass-solid modeT w-full max-w-[360px] p-6 text-center">
              <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-[var(--fill-tertiary)]">
                <Lock className="h-5 w-5 text-[var(--text-primary)]" />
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
                className="mt-4 space-y-2.5"
              >
                <input
                  type="password"
                  value={pinEntry}
                  onChange={(e) => setPinEntry(e.target.value)}
                  placeholder="Enter PIN"
                  className="w-full rounded-xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3.5 py-2 text-center text-[15px] tracking-widest text-[var(--text-primary)] focus:outline-none"
                />
                {pinError && <div className="text-[12px] text-rose-400">{pinError}</div>}
                <button
                  type="submit"
                  className="w-full rounded-full bg-[var(--fill-primary)] py-2 text-[13px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                >
                  Unlock Project
                </button>
              </form>
            </Squircle>
          </div>
        ) : (
          /* Active Project Workspace */
          <div className="flex h-full flex-col">
            {/* Project Action Header */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--stroke-secondary)] px-5 py-2.5">
              <div className="min-w-0 flex items-center gap-2.5">
                <h2 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
                  {activeProject.title}
                </h2>
                <button
                  type="button"
                  onClick={openDirModal}
                  data-testid="project-dir-picker-btn"
                  title={activeProject.rootPath || 'Set project storage directory'}
                  className="glass-regular inline-flex items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-2.5 py-0.5 text-[11.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                >
                  <Folder className="h-3 w-3 opacity-80" />
                  <span className="truncate max-w-[180px] font-mono">
                    {formatDisplayPath(activeProject.rootPath || DEFAULT_ROOT_PATH)}
                  </span>
                </button>
                {activeProject.pageHtml && (
                  <span className="rounded-full bg-[var(--fill-tertiary)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    Page Active
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => onUpdateProject(activeProject.id, { locked: !activeProject.locked })}
                  title={activeProject.locked ? 'Disable Project Lock' : 'Enable Project Lock'}
                  className="glass-regular flex h-8 items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                >
                  {activeProject.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                  <span>{activeProject.locked ? 'Locked' : 'Lock'}</span>
                </button>

                {activeProject.pageHtml && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        onUpdateProject(activeProject.id, { shared: true });
                        navigator.clipboard?.writeText(`${window.location.origin}/site/${activeProject.id}`);
                      }}
                      className="glass-regular flex h-8 items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      <Share2 className="h-3.5 w-3.5" />
                      <span>Share Page</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowPageSplit((s) => !s)}
                      className="glass-regular flex h-8 items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      {showPageSplit ? <PanelRightClose className="h-3.5 w-3.5" /> : <PanelRightOpen className="h-3.5 w-3.5" />}
                      <span className="hidden md:inline">{showPageSplit ? 'Hide Page' : 'Preview Page'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenSite(activeProject.id)}
                      className="flex h-8 items-center gap-1 rounded-full bg-[var(--fill-primary)] px-3 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Open</span>
                    </button>
                  </>
                )}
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
                  <Squircle radius={20} className="glass-solid flex-1 flex flex-col overflow-hidden">
                    <div className="flex items-center justify-between border-b border-[var(--stroke-secondary)] px-3.5 py-2 text-[12px]">
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {activeProject.pageTitle || activeProject.title}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
                        <MessageSquare className="h-3 w-3" />
                        {activeProject.comments.length}
                      </span>
                    </div>
                    <iframe
                      src={`/api/site/${encodeURIComponent(activeProject.id)}`}
                      title={activeProject.title}
                      className="flex-1 w-full border-0 bg-slate-950"
                    />
                  </Squircle>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Frosted Glass Directory Browser Modal */}
      <AnimatePresence>
        {dirModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-md p-4"
            data-testid="project-dir-modal"
            onClick={() => setDirModalOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 8 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[500px]"
            >
              <Squircle radius={24} className="glass-solid modeT p-5 shadow-2xl">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                      <FolderOpen className="h-4.5 w-4.5" />
                    </div>
                    <div>
                      <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                        Project Storage Directory
                      </h3>
                      <p className="text-[12px] text-[var(--text-secondary)]">
                        Choose where Lark reads and writes workspace files
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDirModalOpen(false)}
                    aria-label="Close directory picker"
                    className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                {/* Breadcrumb Path Bar */}
                <div className="mt-4 flex items-center gap-1 overflow-x-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-2.5 py-2 text-[12px]">
                  {dirParentPath !== null && (
                    <button
                      type="button"
                      onClick={() => void loadDirectory(dirParentPath)}
                      title="Parent folder"
                      className="mr-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--fill-tertiary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      <ArrowLeft className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <div className="flex items-center gap-0.5 overflow-x-auto whitespace-nowrap font-mono">
                    {breadcrumbs.map((bc, idx) => (
                      <React.Fragment key={bc.path}>
                        {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-45" />}
                        <button
                          type="button"
                          onClick={() => void loadDirectory(bc.path)}
                          className={`rounded-md px-1.5 py-0.5 transition-colors cursor-pointer ${
                            idx === breadcrumbs.length - 1
                              ? 'bg-[var(--fill-tertiary)] font-medium text-[var(--text-primary)]'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {bc.label}
                        </button>
                      </React.Fragment>
                    ))}
                  </div>
                </div>

                {/* New Folder Inline Row */}
                <div className="mt-3 flex items-center justify-between gap-2">
                  {!showNewFolderInput ? (
                    <button
                      type="button"
                      onClick={() => setShowNewFolderInput(true)}
                      className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      <FolderPlus className="h-3.5 w-3.5" />
                      <span>New Folder</span>
                    </button>
                  ) : (
                    <form onSubmit={handleCreateFolder} className="flex flex-1 items-center gap-2">
                      <input
                        type="text"
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        placeholder="New folder name…"
                        autoFocus
                        className="flex-1 rounded-full border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={creatingFolder || !newFolderName.trim()}
                        className="rounded-full bg-[var(--fill-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                      >
                        {creatingFolder ? 'Creating…' : 'Create'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowNewFolderInput(false);
                          setNewFolderName('');
                        }}
                        className="rounded-full bg-[var(--fill-tertiary)] px-2.5 py-1.5 text-[12px] text-[var(--text-secondary)] cursor-pointer"
                      >
                        Cancel
                      </button>
                    </form>
                  )}
                </div>

                {dirError && (
                  <div className="mt-2.5 rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">
                    {dirError}
                  </div>
                )}

                {/* Scrollable Folder List */}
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
                      <button
                        key={entry.path}
                        type="button"
                        onClick={() => void loadDirectory(entry.path)}
                        className="flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left text-[13px] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                      >
                        <span className="flex items-center gap-2.5 min-w-0">
                          <Folder className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                          <span className="truncate">{entry.name}</span>
                        </span>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-45" />
                      </button>
                    ))
                  )}
                </div>

                {/* Footer Actions */}
                <div className="mt-4 flex items-center justify-between gap-3">
                  <div className="min-w-0 truncate font-mono text-[11.5px] text-[var(--text-secondary)]">
                    {formatDisplayPath(dirCurrentPath)}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setDirModalOpen(false)}
                      className="rounded-full bg-[var(--fill-tertiary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleConfirmDirectory}
                      disabled={savingDir}
                      data-testid="confirm-project-dir-btn"
                      className="press-scale rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer disabled:opacity-40"
                    >
                      {savingDir ? 'Saving…' : 'Select This Folder'}
                    </button>
                  </div>
                </div>
              </Squircle>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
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
      <div className="flex h-full items-center justify-center text-[var(--text-secondary)]">
        Page not found.
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-slate-950 pt-[64px]" data-testid="site-viewer">
      <div className="glass-regular flex items-center justify-between border-b border-[var(--stroke-primary)] px-5 py-2.5">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={onBack}
            className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1 text-[12.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
          >
            ← Back to Project
          </button>
          <span className="text-[14px] font-medium text-[var(--text-primary)]">
            {project.pageTitle || project.title}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setShowComments((s) => !s)}
          className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-3.5 py-1 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          <span>Comments ({project.comments.length})</span>
        </button>
      </div>

      <div className="relative flex flex-1 min-h-0">
        <iframe
          src={`/api/site/${encodeURIComponent(project.id)}`}
          title={project.pageTitle || project.title}
          className="h-full flex-1 border-0"
        />

        {showComments && (
          <aside className="glass-solid w-80 border-l border-[var(--stroke-primary)] p-4 flex flex-col">
            <h3 className="text-[14px] font-semibold text-[var(--text-primary)] mb-3">Page Comments</h3>
            <div className="lark-scroll flex-1 space-y-2.5 overflow-y-auto">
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
              className="mt-3 flex gap-2"
            >
              <input
                type="text"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder="Leave a comment…"
                className="flex-1 rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[13px] text-[var(--text-primary)] focus:outline-none"
              />
              <button
                type="submit"
                className="rounded-full bg-[var(--fill-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
              >
                Post
              </button>
            </form>
          </aside>
        )}
      </div>
    </div>
  );
};
