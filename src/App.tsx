import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Toaster, toast } from '@/components/ui/overlays';
import { runWithSweep } from './lib/sweep';
import type {
  AttachmentItem,
  BillingSummary,
  ChatMessage,
  ConnectorItem,
  ConversationSummaryItem,
  ConversationSnapshot,
  HomeCardsResponse,
  MemoryItem,
  ProjectItem,
  ResolvedTheme,
  ScheduledTaskItem,
  TaskRun,
  UserPreferences,
  WalletCardData,
} from '@shared/types';
import { MotionConfig } from 'framer-motion';
import { api } from './lib/api';
import { loadNotifyPrefs, notifyCompletion, saveNotifyPrefs } from './lib/notify';
import { usePerf } from './lib/perf';
import { DEFAULT_CONVERSATION_ID, readConversationSelection, resolveConversationSelection, saveConversationSelection } from './lib/conversationSelection';
import { SkyCanvas } from './components/SkyCanvas';
import { TopBar, type ActiveTab } from './components/TopBar';
import { HomeRail } from './components/HomeRail';
import { ChatView, type LiveRunState } from './components/ChatView';
import type { SettingsSection } from './components/SettingsView';
import type { WorkspacePaneTab } from './components/SovereignWorkspaceModal';
import { LEARN_RECORDING_CANCELLED_EVENT, LEARN_RECORDING_STOPPED_EVENT, type LearnRecordingStoppedDetail } from './components/LearnPanel';
// Heavy, on-demand views are code-split so first paint parses far less JS
// (the whole app was one ~1.8 MB chunk). Core chat/rail stay eager.
const ProjectsView = React.lazy(() => import('./components/ProjectsView').then((m) => ({ default: m.ProjectsView })));
const SiteViewer = React.lazy(() => import('./components/ProjectsView').then((m) => ({ default: m.SiteViewer })));
const SearchModal = React.lazy(() => import('./components/SearchModal').then((m) => ({ default: m.SearchModal })));
const SettingsView = React.lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const LiveConversationModal = React.lazy(() => import('./components/LiveConversationModal').then((m) => ({ default: m.LiveConversationModal })));
const SovereignWorkspaceModal = React.lazy(() => import('./components/SovereignWorkspaceModal').then((m) => ({ default: m.SovereignWorkspaceModal })));
function taskRunRank(status: TaskRun['status']): number {
  return status === 'running' ? 0 : status === 'stopping' ? 1 : 2;
}
/** REST results (initial GET, send/cancel/resume POSTs) can land after a newer
 *  SSE update already applied — e.g. completion beats the start POST home.
 *  Never regress a run to an older updatedAt, or to a lower status at the
 *  same instant; keep the richer steps/error/finish fields. */
function mergeTaskRun(prev: TaskRun, next: TaskRun): TaskRun {
  const prevT = Date.parse(prev.updatedAt) || 0;
  const nextT = Date.parse(next.updatedAt) || 0;
  if (nextT < prevT) return prev;
  if (nextT === prevT && taskRunRank(next.status) < taskRunRank(prev.status)) return prev;
  return {
    ...prev,
    ...next,
    steps: (next.steps?.length || 0) >= (prev.steps?.length || 0) ? next.steps : prev.steps,
    startedAt: next.startedAt || prev.startedAt,
    finishedAt: next.finishedAt || prev.finishedAt,
    messageId: next.messageId || prev.messageId,
    error: next.error || prev.error,
    resumedFrom: next.resumedFrom || prev.resumedFrom,
  };
}
export type AppRoute =
  | { tab: 'chat' }
  | { tab: 'projects'; projectId?: string | null }
  | { tab: 'site'; siteProjectId: string }
  | { tab: 'settings'; section: SettingsSection };

function routeSegment(pathname: string, index: number): string {
  const raw = pathname.split('/')[index] || '';
  try { return decodeURIComponent(raw); } catch { return raw; }
}
const SETTINGS_ROUTE_SECTIONS: SettingsSection[] = [
  'hub', 'profile', 'scheduled-tasks', 'connected-accounts', 'wallet',
  'memory', 'api-keys', 'computer-use', 'soul', 'theme', 'data', 'security', 'plans',
];
/** URL -> shell route. Pure so Back/Forward (popstate) and first load share one parser.
 *  Segment-exact (not substring) so /settings/wallet|profile|data|security
 *  survive reload/Back instead of falling through to hub; trailing segments
 *  (e.g. /chat/<msgId>, /project/<id>/<msgId>) do not corrupt the id. */
export function parseAppRoute(pathname: string): AppRoute {
  if (pathname.startsWith('/site/')) {
    const siteProjectId = routeSegment(pathname, 2);
    return siteProjectId ? { tab: 'site', siteProjectId } : { tab: 'chat' };
  }
  if (pathname.startsWith('/project/')) return { tab: 'projects', projectId: routeSegment(pathname, 2) || null };
  if (pathname === '/projects/new') return { tab: 'projects', projectId: null };
  if (pathname === '/projects' || pathname.startsWith('/projects/')) return { tab: 'projects', projectId: undefined };
  if (pathname === '/plans') return { tab: 'settings', section: 'plans' };
  if (pathname === '/settings' || pathname.startsWith('/settings/')) {
    const seg = routeSegment(pathname, 2);
    if (seg === 'connected-cards') return { tab: 'settings', section: 'wallet' };
    return { tab: 'settings', section: (SETTINGS_ROUTE_SECTIONS as string[]).includes(seg) ? (seg as SettingsSection) : 'hub' };
  }
  return { tab: 'chat' };
}

/** A snapshot generated before a just-sent message landed must not erase it:
 *  snapshot order stays authoritative, local-only rows (already persisted
 *  server-side, just missing from the stale snapshot) keep local order after it. */
export function mergeSnapshotMessages(snapshot: ChatMessage[], local: ChatMessage[], deletedIds?: ReadonlySet<string>): ChatMessage[] {
  if (!local.length) return snapshot;
  const ids = new Set(snapshot.map((m) => m.id));
  // Locally/server deleted rows must not resurrect via a stale snapshot.
  const localOnly = local.filter((m) => !ids.has(m.id) && !deletedIds?.has(m.id));
  const localById = new Map(local.map((m) => [m.id, m]));
  // A local row updated (SSE message_updated) after this snapshot was
  // generated must not be regressed to the snapshot's older content.
  let upgraded = false;
  let reused = false;
  const sameMessage = (a: ChatMessage, b: ChatMessage) =>
    a.updatedAt === b.updatedAt &&
    a.content === b.content &&
    JSON.stringify(a.presentation ?? null) === JSON.stringify(b.presentation ?? null) &&
    JSON.stringify(a.attachments ?? null) === JSON.stringify(b.attachments ?? null);
  const mergedSnapshot = snapshot.map((m) => {
    const localRow = localById.get(m.id);
    if (localRow && localRow !== m && (Date.parse(localRow.updatedAt || '') || 0) > (Date.parse(m.updatedAt || '') || 0)) {
      upgraded = true;
      return localRow;
    }
    // Unchanged by content: keep the local object reference so memoised
    // MessageRows skip re-render/re-parse on every snapshot (B05 report).
    if (localRow && localRow !== m && sameMessage(localRow, m)) {
      reused = true;
      return localRow;
    }
    return m;
  });
  if (!upgraded && !reused && !localOnly.length) return snapshot;
  return [...mergedSnapshot, ...localOnly];
}

/** Below this visual/layout height ratio the OS keyboard is assumed open. */
export const SHELL_KEYBOARD_OPEN_RATIO = 0.75;
/** Returns the explicit shell box while the keyboard covers the layout viewport,
 *  or null (keep 100dvh) for desktop / URL-bar-only resizes. */
export function resolveShellViewport(
  layoutHeight: number,
  visualHeight: number,
  offsetTop: number,
): { heightPx: number; offsetYPx: number } | null {
  if (!Number.isFinite(layoutHeight) || !Number.isFinite(visualHeight) || layoutHeight <= 0 || visualHeight <= 0) return null;
  if (visualHeight >= layoutHeight) return null;
  // At/above the ratio with no pan offset is URL-bar chrome only. A panned
  // visual viewport (keyboard covering the layout viewport) pins the shell
  // at any shrink, so the composer bottom stays inside the visible area.
  if (visualHeight >= layoutHeight * SHELL_KEYBOARD_OPEN_RATIO && !(offsetTop > 0)) return null;
  return {
    heightPx: Math.round(Math.min(visualHeight, layoutHeight)),
    offsetYPx: Number.isFinite(offsetTop) && offsetTop > 0 ? Math.round(Math.min(offsetTop, Math.max(0, layoutHeight - visualHeight))) : 0,
  };
}

export const HIGHLIGHT_CLEAR_MS = 2600;
/** Server emits run_state(active:false) BEFORE run_error on failure, so the
 *  agent-response chime waits this long and yields if an error lands. */
export const RUN_ERROR_NOTIFY_GRACE_MS = 300;
export const TASK_NOTIFY_SUPPRESS_MS = 8000;
export function App() {
  const perf = usePerf();
  const [homeOpen, setHomeOpen] = useState(() => window.matchMedia('(min-width: 48rem)').matches);
  const [shellViewport, setShellViewport] = useState<{ heightPx: number; offsetYPx: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setShellViewport((prev) => {
      const next = resolveShellViewport(window.innerHeight, vv.height, vv.offsetTop);
      // visualViewport scroll fires per tick; identical geometry must not
      // re-render the whole shell (composer/rail) during keyboard animation.
      if (prev === next) return prev;
      if (prev && next && prev.heightPx === next.heightPx && prev.offsetYPx === next.offsetYPx) return prev;
      return next;
    });
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  const closeHomeDrawer = useCallback(() => {
    if (!window.matchMedia('(min-width: 48rem)').matches) setHomeOpen(false);
  }, []);
  const [activeTab, setActiveTab] = useState<ActiveTab>('chat');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('hub');
  const [searchOpen, setSearchOpen] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspacePaneTab>('terminal');
  const [learnReview, setLearnReview] = useState<{ steps: import('@shared/types').LearnedWorkflowStep[]; suggestedInstructions?: string; nonce: number } | null>(null);
  const learnReviewNonceRef = useRef(0);
  const openBrowserForLearn = useCallback(() => {
    setWorkspaceTab('browser');
    setWorkspaceOpen(true);
  }, []);
  useEffect(() => {
    const onStopped = (ev: Event) => {
      const detail = (ev as CustomEvent<LearnRecordingStoppedDetail>).detail;
      setWorkspaceOpen(false);
      learnReviewNonceRef.current++;
      setLearnReview({
        steps: detail?.steps || [],
        suggestedInstructions: detail?.suggestedInstructions || '',
        nonce: learnReviewNonceRef.current,
      });
    };
    const onCancelled = () => {
      // Close the workspace only — the composer draft in the active chat is untouched.
      setWorkspaceOpen(false);
    };
    window.addEventListener(LEARN_RECORDING_STOPPED_EVENT, onStopped);
    window.addEventListener(LEARN_RECORDING_CANCELLED_EVENT, onCancelled);
    return () => {
      window.removeEventListener(LEARN_RECORDING_STOPPED_EVENT, onStopped);
      window.removeEventListener(LEARN_RECORDING_CANCELLED_EVENT, onCancelled);
    };
  }, []);
  const [preferences, setPreferences] = useState<UserPreferences | null>(null);
  const [billing, setBilling] = useState<BillingSummary | null>(null);
  const [wallet, setWallet] = useState<WalletCardData | null>(null);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const [connectors, setConnectors] = useState<ConnectorItem[]>([]);
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledTaskItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [homeCards, setHomeCards] = useState<HomeCardsResponse | null>(null);
  const [transcript, setTranscript] = useState<Pick<ConversationSnapshot, 'conversationId' | 'messages'> & {
    /** Rows from the latest snapshot are history and do not play an entrance. */
    historyLength: number | null;
  }>({
    conversationId: '', messages: [], historyLength: null,
  });
  const [conversations, setConversations] = useState<ConversationSummaryItem[]>([]);
  const [activeMainConvId, setActiveMainConvId] = useState<string>(DEFAULT_CONVERSATION_ID);
  const [selectionReady, setSelectionReady] = useState(false);
  const [retryingStartup, setRetryingStartup] = useState(false);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [siteProjectId, setSiteProjectId] = useState<string | null>(null);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);
  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRunState>>({});
  // Long-task runs keyed by conversation so status never leaks across chats/projects.
  const [taskRunsByConv, setTaskRunsByConv] = useState<Record<string, TaskRun[]>>({});
  const [taskRunErrorsByConv, setTaskRunErrorsByConv] = useState<Record<string, string>>({});
  const taskFetchInFlightRef = useRef<Set<string>>(new Set());
  const taskFetchPendingRef = useRef<Set<string>>(new Set());
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>('dark');
  const [creatingPanel, setCreatingPanel] = useState(false);
  const [pendingPanelSkeletons, setPendingPanelSkeletons] = useState<Array<{ id: string; title?: string }>>([]);
  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const activeConversationId =
    activeTab === 'projects' && activeProject ? activeProject.conversationId : activeMainConvId;
  const activeId = useRef(activeConversationId);
  const liveRunActiveRef = useRef<Record<string, boolean>>({});
  const lastTaskNotifyAtRef = useRef(0);
  const runNotifyTimersRef = useRef<Record<string, number>>({});
  const highlightTimerRef = useRef<number | undefined>(undefined);
  const newChatInFlightRef = useRef(false);
  useEffect(() => () => {
    Object.values(runNotifyTimersRef.current).forEach((t) => window.clearTimeout(t));
    if (highlightTimerRef.current !== undefined) window.clearTimeout(highlightTimerRef.current);
  }, []);
  activeId.current = activeConversationId;
  const messages = transcript.conversationId === activeConversationId ? transcript.messages : [];
  const historyLength = transcript.conversationId === activeConversationId ? transcript.historyLength : null;
  const messageRevision = useRef(0);
  const deletedMessageIdsRef = useRef<Set<string>>(new Set());
  const activeMainIdRef = useRef(activeMainConvId);
  activeMainIdRef.current = activeMainConvId;
  const appendMessage = useCallback((msg: ChatMessage) => {
    // A send can resolve after the user has switched chats or projects.
    if (msg.conversationId !== activeId.current) return;
    messageRevision.current++;
    setTranscript((prev) => {
      const sameConversation = prev.conversationId === msg.conversationId;
      const list = sameConversation ? prev.messages : [];
      if (list.some((m) => m.id === msg.id)) return prev;
      return {
        conversationId: msg.conversationId,
        messages: [...list, msg],
        historyLength: sameConversation ? prev.historyLength : null,
      };
    });
  }, []);
  const conversationRequest = useRef(0);
  const refreshConversations = useCallback(async () => {
    try {
      const request = ++conversationRequest.current;
      const res = await api.listConversations();
      if (request === conversationRequest.current) setConversations(res.conversations || []);
      return res.conversations || [];
    } catch {
      return null;
    }
  }, []);
  const mergeRuns = useCallback((convId: string, runs: TaskRun[]) => {
    setTaskRunsByConv((prev) => {
      const local = prev[convId] || [];
      const merged = new Map(local.map((r) => [r.id, r]));
      for (const run of runs) {
        const old = merged.get(run.id);
        merged.set(run.id, old ? mergeTaskRun(old, run) : run);
      }
      return { ...prev, [convId]: [...merged.values()] };
    });
    setTaskRunErrorsByConv((prev) => {
      if (!prev[convId]) return prev;
      const next = { ...prev };
      delete next[convId];
      return next;
    });
  }, []);
  const upsertTaskRun = useCallback((run: TaskRun) => {
    if (run?.id && run.conversationId) mergeRuns(run.conversationId, [run]);
  }, [mergeRuns]);
  const refreshTaskRuns = useCallback(async (convId: string) => {
    if (!convId) return;
    if (taskFetchInFlightRef.current.has(convId)) {
      // Queue exactly one trailing read: a start/stop landing mid-flight must
      // not be dropped just because the first read was already running.
      taskFetchPendingRef.current.add(convId);
      return;
    }
    taskFetchInFlightRef.current.add(convId);
    try {
      for (;;) {
        try {
          const res = await api.listTaskRuns(convId);
          mergeRuns(convId, res.runs);
        } catch {
          setTaskRunErrorsByConv((prev) => ({ ...prev, [convId]: 'Could not load task status.' }));
        }
        if (!taskFetchPendingRef.current.delete(convId)) break;
      }
    } finally {
      taskFetchInFlightRef.current.delete(convId);
    }
  }, [mergeRuns]);
  const bootstrapRequest = useRef(0);
  const refreshBootstrap = useCallback(async () => {
    try {
      const request = ++bootstrapRequest.current;
      const data = await api.bootstrap();
      if (request !== bootstrapRequest.current) return data.projects;
      setPreferences(data.preferences);
      setBilling(data.billing);
      setWallet(data.wallet);
      setProjects(data.projects);
      setConnectors(data.connectors);
      setScheduledTasks(data.scheduledTasks);
      setMemories(data.memories);
      return data.projects;
    } catch (err) {
      console.error('Bootstrap error:', err);
      return null;
    }
  }, []);
  const handleToggleConnector = useCallback(
    async (id: string, connected: boolean) => {
      try {
        const { connector, spotify } = await api.toggleConnector(id, connected);
        await refreshBootstrap();
        if (spotify?.error) {
          toast.error(spotify.error);
          return;
        }
        if (connected && !connector.connected) {
          toast.error(
            spotify
              ? 'Could not connect Spotify desktop. Open Spotify desktop on this computer, then try again.'
              : 'Could not connect account'
          );
          return;
        }
        toast.success(connected ? 'Connected account' : 'Disconnected');
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not update account');
      }
    },
    [refreshBootstrap]
  );
  const homeRequest = useRef(0);
  const refreshHomeCards = useCallback(async (lat?: number, lon?: number, place?: string) => {
    try {
      const request = ++homeRequest.current;
      const hc = await api.getHomeCards(lat, lon, place);
      if (request === homeRequest.current) setHomeCards(hc);
    } catch (err) {
      console.error('Home cards fetch error:', err);
    }
  }, []);
  const applyAppRoute = useCallback((route: AppRoute) => {
    if (route.tab === 'site') {
      setSiteProjectId(route.siteProjectId);
      setActiveTab('site');
    } else if (route.tab === 'projects') {
      if (route.projectId !== undefined) {
        if (
          route.projectId !== null &&
          projectsRef.current.length > 0 &&
          !projectsRef.current.some((project) => project.id === route.projectId)
        ) {
          setActiveProjectId(null);
          setActiveTab('chat');
          window.history.replaceState({}, '', '/chat');
          return;
        }
        setActiveProjectId(route.projectId);
      } else {
        // Bare /projects (Back to the list) clears any stale selection.
        setActiveProjectId(null);
      }
      setActiveTab('projects');
    } else if (route.tab === 'settings') {
      setSettingsSection(route.section);
      setActiveTab('settings');
    } else {
      setActiveTab('chat');
    }
  }, []);
  // Initial load + URL route parser
  useEffect(() => {
    const p = window.location.pathname;
    applyAppRoute(parseAppRoute(p));
    const saved = readConversationSelection();
    let disposed = false;
    let retry: number | undefined;
    const load = async () => {
      const [loadedProjects, loadedConversations] = await Promise.all([refreshBootstrap(), refreshConversations()]);
      if (disposed) return;
      if (!loadedProjects || !loadedConversations) {
        setRetryingStartup(true);
        retry = window.setTimeout(load, 3000);
        return;
      }
      const selection = resolveConversationSelection(saved, loadedConversations, loadedProjects);
      setActiveMainConvId(selection.mainId);
      const savedProjectId = selection.last.kind === 'project' ? selection.last.projectId : null;
      // A Back/Forward during bootstrap already applied its route; the
      // saved-selection restore below must not override that navigation.
      const navigatedDuringLoad = window.location.pathname !== p;
      if (!navigatedDuringLoad && p === '/' && savedProjectId && loadedProjects?.some((project) => project.id === savedProjectId)) {
        setActiveProjectId(savedProjectId);
        setActiveTab('projects');
        setHomeOpen(false);
      } else if (!navigatedDuringLoad && p.startsWith('/project/') && loadedProjects && !loadedProjects.some((project) => project.id === p.split('/')[2])) {
        setActiveProjectId(null);
        setActiveTab('chat');
        window.history.replaceState({}, '', '/chat');
      }
      setRetryingStartup(false);
      setSelectionReady(true);
      void refreshHomeCards();
    };
    void load();
    return () => {
      disposed = true;
      window.clearTimeout(retry);
    };
  }, [applyAppRoute, refreshBootstrap, refreshHomeCards, refreshConversations]);
  useEffect(() => {
    if (!selectionReady) return;
    if (activeTab === 'chat') {
      saveConversationSelection({ mainId: activeMainConvId, last: { kind: 'main' } });
    } else if (activeTab === 'projects' && activeProject) {
      saveConversationSelection({ mainId: activeMainConvId, last: { kind: 'project', projectId: activeProject.id } });
    }
  }, [selectionReady, activeTab, activeMainConvId, activeProject]);
  // Back/Forward: pushState navigations must be reversible.
  useEffect(() => {
    const onPop = () => applyAppRoute(parseAppRoute(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [applyAppRoute]);
  // Global keyboard shortcut Cmd/Ctrl+K for Search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // keyCode 229 covers IMEs that fire keydown without isComposing set;
      // Shift/Alt combos (Ctrl+Shift+K, Alt+Cmd+K) are not Search.
      if (e.repeat || e.isComposing || e.altKey || e.shiftKey || e.keyCode === 229) return;
      // The workspace terminal / live voice modal own the keyboard while open
      // (Ctrl+K is readline kill-line there) — never layer Search on top.
      if (workspaceOpen || liveModalOpen) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((s) => !s);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [workspaceOpen, liveModalOpen]);
  // SSE stream for User Events (home cards, billing, wallet, tasks, memory, projects)
  // EventSource reconnects dropped sockets itself; HTTP failures can instead
  // close it permanently. Recreate only closed sources, never duplicate live ones.
  const [userConnection, reconnectUser] = React.useReducer((n: number) => n + 1, 0);
  const [chatConnection, reconnectChat] = React.useReducer((n: number) => n + 1, 0);
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;
  useEffect(() => {
    const es = new EventSource('/api/user/events');
    let reconnecting = userConnection > 0;
    let retry: number | undefined;
    es.onerror = () => {
      reconnecting = true;
      if (es.readyState === EventSource.CLOSED) retry = window.setTimeout(reconnectUser, 5000);
    };
    es.addEventListener('ready', () => {
      if (!reconnecting) return;
      reconnecting = false;
      setPendingPanelSkeletons([]);
      void refreshBootstrap();
      void refreshConversations();
      void refreshHomeCards(prefsRef.current?.lat, prefsRef.current?.lon, prefsRef.current?.location);
    });
    es.addEventListener('user_event', (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as {
          type: string;
          payload?: { status?: TaskRun['status']; tempId?: string; title?: string; dreamId?: string };
        };
        const { tempId, title } = parsed.payload ?? {};
        if (parsed.type === 'home_panel_building') {
          const id = tempId || `skel-${Date.now()}`;
          setPendingPanelSkeletons((prev) =>
            prev.some((s) => s.id === id) ? prev : [...prev, { id, title }]
          );
        } else if (
          parsed.type === 'home_panel_updated' ||
          parsed.type === 'home_panel_removed' ||
          parsed.type === 'home_cards_updated'
        ) {
          if (tempId) {
            setPendingPanelSkeletons((prev) => prev.filter((s) => s.id !== tempId));
          }
          refreshHomeCards(prefsRef.current?.lat, prefsRef.current?.lon, prefsRef.current?.location);
        } else if (parsed.type === 'conversations_updated') {
          void refreshConversations().then((fresh) => {
            if (!fresh) return;
            const current = fresh.find((c) => c.id === activeMainIdRef.current);
            if (current && !current.archived && !current.projectId) return;
            const next = fresh.find((c) => !c.projectId && !c.archived);
            if (next && next.id !== activeMainIdRef.current) setActiveMainConvId(next.id);
          });
        } else if (parsed.type === 'memory_updated' && parsed.payload?.dreamId) {
          notifyCompletion({ kind: 'dream_done', title: 'Dream finished', body: 'Mark worked overnight — your briefing is ready in your next message.' }, { prefs: loadNotifyPrefs() });
        } else if (parsed.type === 'task_run_finished') {
          const taskStatus = parsed.payload?.status;
          lastTaskNotifyAtRef.current = Date.now();
          if (taskStatus === 'completed') { toast('Task completed.'); notifyCompletion({ kind: 'task_finished', title: 'Task completed', body: 'Mark finished a task.' }, { prefs: loadNotifyPrefs() }); }
          if (taskStatus === 'failed') { toast.error('Task failed. Open its chat for details.'); notifyCompletion({ kind: 'task_failed', title: 'Task failed', body: 'Open its chat for details.' }, { prefs: loadNotifyPrefs() }); }
          if (taskStatus === 'interrupted') { toast.error('Task interrupted. Open its chat to review and resume.'); notifyCompletion({ kind: 'task_failed', title: 'Task interrupted', body: 'Open its chat to review and resume.' }, { prefs: loadNotifyPrefs() }); }
        } else {
          refreshBootstrap();
          refreshConversations();
        }
      } catch {
        // ignore parse noise
      }
    });
    return () => {
      window.clearTimeout(retry);
      es.close();
    };
  }, [userConnection, refreshBootstrap, refreshHomeCards, refreshConversations]);
  // Server-held notification prefs win on load so the Settings toggles and
  // the server-side sound/system path stay in sync across tabs/devices.
  useEffect(() => {
    void api.getNotificationPrefs()
      .then(({ prefs }) => { saveNotifyPrefs(prefs); })
      .catch(() => {});
  }, []);
  // Shared-chat link (#room=<token>): join the room and open its chat.
  useEffect(() => {
    const match = window.location.hash.match(/#room=([A-Za-z0-9_-]+)/);
    if (!match) return;
    const token = match[1];
    window.history.replaceState({}, '', window.location.pathname + window.location.search);
    void (async () => {
      try {
        const { conversationId } = await api.joinSharedConversation(token);
        const [freshProjects] = await Promise.all([refreshBootstrap(), refreshConversations()]);
        const owner = freshProjects?.find((p) => p.conversationId === conversationId);
        if (owner) {
          setActiveProjectId(owner.id);
          setActiveTab('projects');
          window.history.pushState({}, '', `/project/${owner.id}`);
        } else {
          setActiveMainConvId(conversationId);
          setActiveTab('chat');
          window.history.pushState({}, '', '/chat');
        }
        toast.success('Shared chat opened');
      } catch {
        toast.error('That share link is no longer valid');
      }
    })();
    // Mount-only deep link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Missed changes are recovered by one authoritative snapshot. Poll only while
  // disconnected, and discard in-flight reads as soon as SSE takes over again.
  useEffect(() => {
    if (!selectionReady) return;
    const convId = activeConversationId;
    const es = new EventSource(`/api/sync/conversation?conversationId=${encodeURIComponent(convId)}`);
    let retry: number | undefined;
    let pollTimer: number | undefined;
    let poll: AbortController | undefined;
    const stopPolling = () => {
      window.clearTimeout(pollTimer);
      pollTimer = undefined;
      poll?.abort();
      poll = undefined;
    };
    const clearReplyChime = () => {
      const pendingTimer = runNotifyTimersRef.current[convId];
      if (pendingTimer !== undefined) {
        window.clearTimeout(pendingTimer);
        delete runNotifyTimersRef.current[convId];
      }
    };
    const scheduleReplyChime = () => {
      clearReplyChime();
      runNotifyTimersRef.current[convId] = window.setTimeout(() => {
        delete runNotifyTimersRef.current[convId];
        if (Date.now() - lastTaskNotifyAtRef.current > TASK_NOTIFY_SUPPRESS_MS) {
          notifyCompletion({ kind: 'agent_response', title: 'Mark replied', conversationId: convId }, { prefs: loadNotifyPrefs() });
        }
      }, RUN_ERROR_NOTIFY_GRACE_MS);
    };
    const applySnapshot = (data: ConversationSnapshot) => {
      if (data.conversationId && data.conversationId !== convId) return;
      const history = data.messages || [];
      setTranscript((prev) => {
        if (prev.conversationId !== convId) return { conversationId: convId, messages: history, historyLength: history.length };
        const merged = mergeSnapshotMessages(history, prev.messages, deletedMessageIdsRef.current);
        // historyLength tracks the merged rows so just-sent local-only rows
        // keep their entrance state instead of replaying as new history.
        return { conversationId: convId, messages: merged, historyLength: merged.length };
      });
      const liveRun = data.liveRun ?? { active: false, narrative: '', steps: [] };
      setLiveRuns((prev) => ({ ...prev, [convId]: liveRun }));
      // The snapshot is the first word on a (re)connect: seed the active ref
      // from liveRun so a run finished after a reload still gets its chime,
      // and an active snapshot cancels any chime a stale inactive edge queued.
      if (data.liveRun) {
        const wasActive = liveRunActiveRef.current[convId] === true;
        liveRunActiveRef.current[convId] = liveRun.active === true;
        if (liveRun.active === true) clearReplyChime();
        else if (wasActive) scheduleReplyChime();
      }
      if (data.taskRuns) mergeRuns(convId, data.taskRuns);
      else void refreshTaskRuns(convId);
    };
    const pollOnce = async () => {
      const controller = new AbortController();
      poll = controller;
      const revision = messageRevision.current;
      try {
        const data = await api.pollConversation(convId, controller.signal);
        if (!controller.signal.aborted && revision === messageRevision.current) applySnapshot(data);
      } catch {
        // Offline. Retry reads only; never replay a send.
      } finally {
        if (!controller.signal.aborted) pollTimer = window.setTimeout(pollOnce, 5000);
      }
    };
    es.onerror = () => {
      if (es.readyState === EventSource.CLOSED) retry = window.setTimeout(reconnectChat, 10000);
      if (pollTimer === undefined && !poll) pollTimer = window.setTimeout(pollOnce, 1200);
    };
    es.addEventListener('snapshot', (ev) => {
      stopPolling();
      applySnapshot(JSON.parse(ev.data));
    });
    es.addEventListener('message_added', (ev) => {
      appendMessage(JSON.parse(ev.data));
      void refreshConversations();
    });
    es.addEventListener('message_updated', (ev) => {
      const msg = JSON.parse(ev.data) as ChatMessage;
      if (msg.conversationId !== convId) return;
      // Bump so a poll snapshot generated before this update cannot regress it.
      messageRevision.current++;
      setTranscript((prev) => prev.conversationId !== convId ? prev : {
        ...prev,
        messages: prev.messages.map((m) => m.id === msg.id ? msg : m),
      });
    });
    es.addEventListener('message_deleted', (ev) => {
      try {
        const data = JSON.parse(ev.data) as { id: string; conversationId: string };
        if (data.conversationId !== convId) return;
        deletedMessageIdsRef.current.add(data.id);
        messageRevision.current++;
        setTranscript((prev) => (prev.conversationId !== convId ? prev : {
          ...prev,
          messages: prev.messages.filter((m) => m.id !== data.id),
        }));
      } catch { /* ignore parse noise */ }
    });
    es.addEventListener('run_error', (ev) => {
      // The server sends run_state(active:false) first; cancel its pending
      // chime so a failed turn never also plays "Mark replied".
      clearReplyChime();
      let message = 'Mark hit a problem. Please try again.';
      try { message = JSON.parse(ev.data).message || message; } catch { /* keep fallback */ }
      toast.error(message);
    });
    es.addEventListener('run_state', (ev) => {
      const rs = JSON.parse(ev.data) as LiveRunState & { conversationId: string };
      if (rs.conversationId === convId) {
        setLiveRuns((prev) => ({ ...prev, [convId]: rs }));
        const wasActive = liveRunActiveRef.current[convId] === true;
        const isActive = rs.active === true;
        liveRunActiveRef.current[convId] = isActive;
        // A poll snapshot in flight must not overwrite this transition.
        if (wasActive !== isActive) messageRevision.current++;
        if (isActive) clearReplyChime();
        if (wasActive && !isActive) scheduleReplyChime();
      }
    });
    es.addEventListener('task_run_updated', (ev) => {
      const data = JSON.parse(ev.data) as { run: TaskRun; userMessage?: ChatMessage };
      if (data.run?.conversationId === convId) upsertTaskRun(data.run);
      if (data.userMessage) appendMessage(data.userMessage);
    });
    return () => {
      window.clearTimeout(retry);
      es.close();
      stopPolling();
    };
  }, [selectionReady, chatConnection, activeConversationId, appendMessage, mergeRuns, refreshConversations, refreshTaskRuns, upsertTaskRun]);
  const navigateRoute = (path: string) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
  };
  const handleSendToMain = async (
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[]; mode?: 'task'; workflowId?: string }
  ) => {
    closeHomeDrawer();
    setActiveTab('chat');
    navigateRoute('/chat');
    saveConversationSelection({ mainId: activeMainConvId, last: { kind: 'main' } });
    try {
      const res = await api.sendMessage(activeMainConvId, { content, ...opts });
      if (res.taskRun) upsertTaskRun(res.taskRun);
      if (res.userMessage) appendMessage(res.userMessage);
      refreshConversations();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
      return false;
    }
  };
  const handleNewChat = async () => {
    if (newChatInFlightRef.current) return;
    newChatInFlightRef.current = true;
    closeHomeDrawer();
    setActiveTab('chat');
    navigateRoute('/chat');
    try {
      const { conversation } = await api.createConversation('New Chat');
      setActiveMainConvId(conversation.id);
      await refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start new chat');
    } finally {
      newChatInFlightRef.current = false;
    }
  };
  const handleSelectConversation = (convId: string) => {
    closeHomeDrawer();
    setActiveTab('chat');
    navigateRoute('/chat');
    setActiveMainConvId(convId);
  };
  const handleRenameConversation = useCallback(async (convId: string, title: string) => {
    try {
      await api.renameConversation(convId, title);
      await refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not rename chat');
    }
  }, [refreshConversations]);

  const switchAwayFromRemovedConversation = useCallback(async (removedId: string) => {
    if (removedId !== activeMainIdRef.current) return;
    const fresh = await refreshConversations();
    const next = fresh?.find((c) => !c.projectId && !c.archived);
    if (next) {
      setActiveMainConvId(next.id);
      return;
    }
    try {
      const { conversation } = await api.createConversation('New Chat');
      setActiveMainConvId(conversation.id);
      await refreshConversations();
    } catch { /* keep the stale id; the next send recreates the row server-side */ }
  }, [refreshConversations]);

  const handleDeleteConversation = useCallback(async (convId: string) => {
    try {
      await api.deleteConversation(convId);
      toast.success('Chat deleted');
      await switchAwayFromRemovedConversation(convId);
      await refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not delete chat');
    }
  }, [refreshConversations, switchAwayFromRemovedConversation]);

  const handleArchiveConversation = useCallback(async (convId: string, archived: boolean) => {
    try {
      if (archived) await api.archiveConversation(convId);
      else await api.unarchiveConversation(convId);
      toast.success(archived ? 'Chat archived' : 'Chat unarchived');
      if (archived) await switchAwayFromRemovedConversation(convId);
      await refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not archive chat');
    }
  }, [refreshConversations, switchAwayFromRemovedConversation]);

  const handleShareConversation = useCallback(async (convId: string) => {
    try {
      const { joinToken } = await api.shareConversation(convId);
      const link = `${window.location.origin}${window.location.pathname}#room=${joinToken}`;
      await navigator.clipboard.writeText(link);
      toast.success('Share link copied');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not create share link');
    }
  }, []);

  const handleEditMessage = useCallback(async (convId: string, msgId: string, content: string) => {
    const { message } = await api.updateMessage(convId, msgId, content);
    setTranscript((prev) => (prev.conversationId !== convId ? prev : {
      ...prev,
      messages: prev.messages.map((m) => (m.id === msgId ? message : m)),
    }));
  }, []);

  const handleDeleteMessage = useCallback(async (convId: string, msgId: string) => {
    deletedMessageIdsRef.current.add(msgId);
    if (deletedMessageIdsRef.current.size > 500) {
      deletedMessageIdsRef.current = new Set([...deletedMessageIdsRef.current].slice(-500));
    }
    try {
      await api.deleteMessage(convId, msgId);
    } catch (err) {
      deletedMessageIdsRef.current.delete(msgId);
      throw err;
    }
    setTranscript((prev) => (prev.conversationId !== convId ? prev : {
      ...prev,
      messages: prev.messages.filter((m) => m.id !== msgId),
    }));
    void refreshConversations();
  }, [refreshConversations]);
  const handleSendToProject = async (
    conversationId: string,
    projectId: string,
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[]; mode?: 'task'; workflowId?: string }
  ) => {
    saveConversationSelection({ mainId: activeMainConvId, last: { kind: 'project', projectId } });
    try {
      const res = await api.sendMessage(conversationId, { content, projectId, ...opts });
      if (res.taskRun) upsertTaskRun(res.taskRun);
      if (res.userMessage) appendMessage(res.userMessage);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
      return false;
    }
  };
  const handleCancelTaskRun = async (convId: string, runId: string) => {
    const { run } = await api.cancelTaskRun(convId, runId);
    upsertTaskRun(run);
    return run;
  };
  const handleResumeTaskRun = async (convId: string, runId: string) => {
    const res = await api.resumeTaskRun(convId, runId);
    upsertTaskRun(res.run);
    if (res.userMessage) appendMessage(res.userMessage);
    return res.run;
  };
  const openComputerUseSettings = () => {
    runWithSweep(() => {
      setSettingsSection('computer-use');
      setActiveTab('settings');
      navigateRoute('/settings/computer-use');
    });
  };
  const handleRetryLocation = () => {
    if (!navigator.geolocation) {
      toast('Refreshing atmospheric weather');
      refreshHomeCards(preferences?.lat, preferences?.lon, preferences?.location);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const lat = Number(pos.coords.latitude.toFixed(4));
        const lon = Number(pos.coords.longitude.toFixed(4));
        const updated = await api.updatePreferences({ lat, lon });
        setPreferences(updated);
        await refreshHomeCards(lat, lon, updated.location);
        toast.success(`Updated weather location (${lat}, ${lon})`);
      },
      () => {
        refreshHomeCards(preferences?.lat, preferences?.lon, preferences?.location);
        toast('Using configured location for weather');
      },
      { timeout: 4000 }
    );
  };
  const shellStyle = shellViewport
    ? { height: shellViewport.heightPx, transform: `translateY(${shellViewport.offsetYPx}px)` }
    : undefined;
  const lazyViewFallback = (
    <div className="absolute inset-0 flex items-center justify-center" role="status" aria-live="polite">
      <span className="text-sm text-[var(--text-secondary)]">Loading…</span>
    </div>
  );
  if (!selectionReady || !preferences || !billing || !wallet) {
    return (
      <div style={shellStyle} role="status" aria-live="polite" className="relative h-dvh w-full bg-[#08090a] flex items-center justify-center text-white/70 text-sm mark-panel-reveal">
        {retryingStartup ? 'Reconnecting to Mark…' : 'Loading Mark…'}
      </div>
    );
  }
  return (
    <MotionConfig reducedMotion={perf.reduceMotion ? 'always' : 'user'}>
    <div data-active-tab={activeTab} style={shellStyle} className="relative h-dvh w-full overflow-hidden">
      <SkyCanvas
        wallpaperMode={preferences.wallpaperMode}
        grainOverlay={preferences.grainOverlay ?? true}
        themePreference={preferences.theme}
        simHour={preferences.skySimHour}
        simWmoCode={preferences.skySimWmoCode}
        simCloud={preferences.skySimCloud}
        lat={preferences.lat}
        lon={preferences.lon}
        onResolvedThemeChange={setResolvedTheme}
      />
      <Toaster side="bottom" align="end" title="Notifications" />
      {/* The animated liquid glass runs on the main screen only (top bar, rail, chat). */}
      <TopBar
        homeOpen={homeOpen}
        onToggleHome={() => {
          if (activeTab !== 'chat') {
            runWithSweep(() => {
              setActiveTab('chat');
              setHomeOpen(true);
              navigateRoute('/chat');
            });
          } else {
            setHomeOpen((o) => !o);
          }
        }}
        activeTab={activeTab}
        onSwitchTab={(tab) => {
          runWithSweep(() => {
            setActiveTab(tab);
            if (tab === 'chat') {
              closeHomeDrawer();
              navigateRoute('/chat');
            } else {
              setHomeOpen(false);
              navigateRoute(activeProjectId ? `/project/${activeProjectId}` : '/projects');
            }
          });
        }}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenSettings={() => {
          runWithSweep(() => {
            setSettingsSection('hub');
            setActiveTab('settings');
            navigateRoute('/settings');
          });
        }}
        onOpenWorkspace={() => {
          setWorkspaceTab('terminal');
          setWorkspaceOpen(true);
        }}
        avatarText={preferences.avatarText}
        blurredForCreatePanel={creatingPanel}
        conversations={conversations}
        activeConversationId={activeMainConvId}
        onSelectConversation={handleSelectConversation}
        onNewChat={handleNewChat}
        onRenameConversation={handleRenameConversation}
        onDeleteConversation={handleDeleteConversation}
        onArchiveConversation={handleArchiveConversation}
        onShareConversation={handleShareConversation}
      />

      {/* Page views enter with the flat scene fade */}
      {activeTab === 'chat' && (
        <div key="view-chat" className="absolute inset-0">
        <HomeRail
          open={homeOpen}
          data={homeCards}
          theme={resolvedTheme}
          onExpandHome={() => setHomeOpen(true)}
          onCollapseHome={closeHomeDrawer}
          onTriggerCardAction={async (cardId, body) => {
            setActiveTab('chat');
            closeHomeDrawer();
            try {
              await api.triggerHomeCardAction(cardId, { ...body, conversationId: activeMainConvId });
            } catch (err) {
              toast.error(err instanceof Error ? err.message : 'Could not complete the Home action.');
            } finally {
              await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
            }
          }}
          onDismissCard={async (cardId) => {
            await api.dismissHomeCard(cardId);
            await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
          }}
          onCreatePanel={async (prompt) => { await handleSendToMain(`Create a Home panel: ${prompt}`); }}
          onSendPromptToChat={async (prompt) => { await handleSendToMain(prompt); }}
          onRetryLocation={handleRetryLocation}
          onStartConversation={() => setLiveModalOpen(true)}
          onOpenBrowser={() => {
            setWorkspaceTab('browser');
            setWorkspaceOpen(true);
          }}
          creatingPanel={creatingPanel}
          onCreatingChange={setCreatingPanel}
          pendingPanelSkeletons={pendingPanelSkeletons}
          onCancelSkeleton={(tempId) =>
            setPendingPanelSkeletons((prev) => prev.filter((s) => s.id !== tempId))
          }
          onWidgetAction={async (cardId, kind, payload) => {
            await api.triggerWidgetAction(cardId, {
              type: kind,
              widgetState: payload?.state,
              payload,
            });
            await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
          }}
        />

        {/* Chat Stage */}
        <ChatView
          conversationId={activeMainConvId}
          key={activeMainConvId}
          messages={messages}
          historyLength={historyLength}
          conversations={conversations}
          onNewChat={handleNewChat}
          onSelectConversation={handleSelectConversation}
          liveRun={liveRuns[activeMainConvId] || { active: false, narrative: '', steps: [] }}
          taskRuns={taskRunsByConv[activeMainConvId] || []}
          taskRunError={taskRunErrorsByConv[activeMainConvId] || null}
          onRetryTaskRuns={() => void refreshTaskRuns(activeMainConvId)}
          onCancelTaskRun={(runId) => handleCancelTaskRun(activeMainConvId, runId)}
          onResumeTaskRun={(runId) => handleResumeTaskRun(activeMainConvId, runId)}
          homeOpen={homeOpen}
          blurredForCreatePanel={creatingPanel}
          highlightMessageId={highlightMsgId}
          onSendMessage={handleSendToMain}
          onOpenBrowserForLearn={openBrowserForLearn}
          learnReview={learnReview}
          onOpenComputerUseSettings={openComputerUseSettings}
          onEditMessage={async (msgId, content) => { await handleEditMessage(activeMainConvId, msgId, content); }}
          onDeleteMessage={async (msgId) => { await handleDeleteMessage(activeMainConvId, msgId); }}
          onSubmitChoices={async (msgId, ans, sum) => {
            await api.submitChoices(activeMainConvId, msgId, ans, sum);
          }}
          onToggleActionItem={async (msgId, itemId) => {
            await api.toggleActionItem(activeMainConvId, msgId, itemId);
          }}
          onPayOrder={async (msgId) => {
            const res = await api.payOrder(activeMainConvId, msgId);
            setWallet(res.wallet);
            toast.success('Order authorized with Mark Card');
          }}
          onEndCall={async (msgId) => {
            await api.endCall(activeMainConvId, msgId);
            toast('Call ended');
          }}
          onOpenSite={(projectId) => {
            runWithSweep(() => {
              setSiteProjectId(projectId);
              setActiveTab('site');
              navigateRoute(`/site/${projectId}`);
            });
          }}
          onOpenConnectors={() => {
            runWithSweep(() => {
              setSettingsSection('connected-accounts');
              setActiveTab('settings');
              navigateRoute('/settings/connected-accounts');
            });
          }}
          onOpenSettings={() => {
            runWithSweep(() => {
              setSettingsSection('api-keys');
              setActiveTab('settings');
              navigateRoute('/settings/api-keys');
            });
          }}
          onOpenCreatePanel={() => {
            setActiveTab('chat');
            navigateRoute('/chat');
            setHomeOpen(true);
            setCreatingPanel(true);
          }}
          onOpenNewProject={() => {
            runWithSweep(() => {
              setActiveProjectId(null);
              setActiveTab('projects');
              navigateRoute('/projects/new');
            });
          }}
          onOpenScheduledTask={() => {
            runWithSweep(() => {
              setSettingsSection('scheduled-tasks');
              setActiveTab('settings');
              navigateRoute('/settings/scheduled-tasks');
            });
          }}
          onConnectConnector={(id) => handleToggleConnector(id, true)}
        />
        </div>
      )}
      {/* Projects Stage */}
      {activeTab === 'projects' && (
        <div key="view-projects" className="absolute inset-0 mark-view-in">
        <React.Suspense fallback={lazyViewFallback}>
        <ProjectsView
          projects={projects}
          activeProjectId={activeProjectId}
          projectMessages={messages}
          historyLength={historyLength}
          liveRun={liveRuns[activeConversationId] || { active: false, narrative: '', steps: [] }}
          homeOpen={homeOpen}
          highlightMessageId={highlightMsgId}
          projectLockPin={preferences.projectLockPin || '1234'}
          onSelectProject={(id) => {
            setActiveProjectId(id);
            navigateRoute(id ? `/project/${id}` : '/projects/new');
          }}
          onCreateProject={async (initialPrompt, rootPath) => {
            const { project } = await api.createProject({ initialPrompt, rootPath });
            await refreshBootstrap();
            setActiveProjectId(project.id);
            navigateRoute(`/project/${project.id}`);
          }}
          onUpdateProject={async (id, patch) => {
            await api.updateProject(id, patch);
            await refreshBootstrap();
            if (patch.shared) toast.success(`Share link copied (/site/${id})`);
          }}
          onSendProjectMessage={handleSendToProject}
          onOpenBrowserForLearn={openBrowserForLearn}
          learnReview={learnReview}
          onOpenComputerUseSettings={openComputerUseSettings}
          taskRuns={taskRunsByConv[activeConversationId] || []}
          taskRunError={taskRunErrorsByConv[activeConversationId] || null}
          onRetryTaskRuns={() => void refreshTaskRuns(activeConversationId)}
          onCancelTaskRun={(runId) => handleCancelTaskRun(activeConversationId, runId)}
          onResumeTaskRun={(runId) => handleResumeTaskRun(activeConversationId, runId)}
          onOpenSite={(projectId) => {
            setSiteProjectId(projectId);
            setActiveTab('site');
            navigateRoute(`/site/${projectId}`);
          }}
          onEditMessage={(convId, msgId, content) => handleEditMessage(convId, msgId, content)}
          onDeleteMessage={(convId, msgId) => handleDeleteMessage(convId, msgId)}
          onSubmitChoices={(convId, msgId, ans, sum) => api.submitChoices(convId, msgId, ans, sum)}
          onToggleActionItem={(convId, msgId, itemId) => api.toggleActionItem(convId, msgId, itemId)}
          onPayOrder={async (convId, msgId) => {
            const res = await api.payOrder(convId, msgId);
            setWallet(res.wallet);
            toast.success('Order authorized with Mark Card');
          }}
          onEndCall={async (convId, msgId) => {
            await api.endCall(convId, msgId);
          }}
          onOpenConnectors={() => {
            setSettingsSection('connected-accounts');
            setActiveTab('settings');
            navigateRoute('/settings/connected-accounts');
          }}
          onOpenCreatePanel={() => {
            setActiveTab('chat');
            navigateRoute('/chat');
            setHomeOpen(true);
            setCreatingPanel(true);
          }}
          onConnectConnector={(id) => handleToggleConnector(id, true)}
        />
        </React.Suspense>
        </div>
      )}
      {/* Standalone Page Site Viewer */}
      {activeTab === 'site' && (
        <div key="view-site" className="absolute inset-0 mark-view-in">
        <React.Suspense fallback={lazyViewFallback}>
        <SiteViewer
          project={projects.find((p) => p.id === siteProjectId) || null}
          onBack={() => {
            runWithSweep(() => {
              if (siteProjectId) setActiveProjectId(siteProjectId);
              setActiveTab('projects');
              navigateRoute(siteProjectId ? `/project/${siteProjectId}` : '/projects');
            });
          }}
          onAddComment={async (projectId, text) => {
            await api.addProjectComment(projectId, text);
            await refreshBootstrap();
          }}
        />
        </React.Suspense>
        </div>
      )}
      {/* Settings & Plans Overlay */}
      {activeTab === 'settings' && (
        <div key="view-settings" className="absolute inset-0 mark-view-in">
        <React.Suspense fallback={lazyViewFallback}>
        <SettingsView
          section={settingsSection}
          onNavigate={(sec) => {
            runWithSweep(() => {
              setSettingsSection(sec);
              navigateRoute(sec === 'plans' ? '/plans' : sec === 'hub' ? '/settings' : `/settings/${sec}`);
            });
          }}
          onClose={() => {
            runWithSweep(() => {
              setActiveTab('chat');
              navigateRoute('/chat');
            });
          }}
          preferences={preferences}
          billing={billing}
          wallet={wallet}
          connectors={connectors}
          scheduledTasks={scheduledTasks}
          memories={memories}
          onUpdatePreferences={async (patch) => {
            const updated = await api.updatePreferences(patch);
            setPreferences(updated);
          }}
          onSwitchPlan={async (plan, mult) => {
            const updated = await api.switchPlan(plan, mult);
            setBilling(updated);
            toast.success(`Switched to ${updated.planLabel}`);
          }}
          onToggleConnector={handleToggleConnector}
          onCreateScheduledTask={async (payload) => {
            await api.createScheduledTask(payload);
            await refreshBootstrap();
          }}
          onToggleScheduledTask={async (id, enabled) => {
            await api.updateScheduledTask(id, { enabled });
            await refreshBootstrap();
          }}
          onRunScheduledTask={async (id) => {
            const { suppressed } = await api.runScheduledTask(id);
            await refreshBootstrap();
            return suppressed;
          }}
          onUpdateWallet={async (patch) => {
            const updated = await api.updateWallet(patch);
            setWallet(updated);
          }}
          onTopupWallet={async (dollars) => {
            const updated = await api.topupWallet(dollars);
            setWallet(updated);
            toast.success(`Added $${dollars} to Mark Card`);
          }}
          onRedeemRewards={async () => {
            const updated = await api.redeemRewards();
            setWallet(updated);
            toast.success('Rewards credited to balance');
          }}
          onCreateMemory={async (content, scope) => {
            await api.createMemory(content, scope);
            await refreshBootstrap();
          }}
          onUpdateMemory={async (id, patch) => {
            await api.updateMemory(id, patch);
            await refreshBootstrap();
          }}
          onDeleteMemory={async (id) => {
            await api.deleteMemory(id);
            await refreshBootstrap();
          }}
        />
        </React.Suspense>
        </div>
      )}
      {/* Search Modal */}
      <React.Suspense fallback={searchOpen ? lazyViewFallback : null}>
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onJumpToMessage={(convId, msgId) => {
          setHighlightMsgId(msgId);
          window.clearTimeout(highlightTimerRef.current);
          highlightTimerRef.current = window.setTimeout(() => setHighlightMsgId(null), HIGHLIGHT_CLEAR_MS);
          const ownerProj = projects.find((p) => p.conversationId === convId);
          if (ownerProj) {
            setActiveProjectId(ownerProj.id);
            setActiveTab('projects');
            navigateRoute(`/project/${ownerProj.id}/${msgId}`);
          } else {
            setActiveMainConvId(convId);
            setActiveTab('chat');
            navigateRoute(`/chat/${msgId}`);
          }
        }}
        onOpenProject={(projId) => {
          setActiveProjectId(projId);
          setActiveTab('projects');
          navigateRoute(`/project/${projId}`);
        }}
      />
      </React.Suspense>
      {/* Live Voice Conversation Modal (Gemini 4 Live / Push-to-Talk) */}
      <React.Suspense fallback={liveModalOpen ? lazyViewFallback : null}>
      <LiveConversationModal
        open={liveModalOpen}
        onClose={() => setLiveModalOpen(false)}
        conversationId={activeConversationId}
        onOpenApiKeys={() => {
          setLiveModalOpen(false);
          setSettingsSection('api-keys');
          setActiveTab('settings');
          navigateRoute('/settings/api-keys');
        }}
        onTurnCompleted={() => {
          refreshBootstrap();
        }}
      />
      </React.Suspense>
      {/* Sovereign Terminal, Zen-Synced Browser & Blind Vault Modal */}
      <React.Suspense fallback={workspaceOpen ? lazyViewFallback : null}>
      <SovereignWorkspaceModal
        open={workspaceOpen}
        onClose={() => setWorkspaceOpen(false)}
        initialTab={workspaceTab}
        preferences={preferences}
        onUpdatePreferences={async (patch) => {
          const updated = await api.updatePreferences(patch);
          setPreferences(updated);
        }}
      />
      </React.Suspense>
    </div>
    </MotionConfig>
  );
}
export default App;
