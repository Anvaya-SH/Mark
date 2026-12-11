import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Toaster, toast } from 'sonner';
import type {
  AttachmentItem,
  BillingSummary,
  ChatMessage,
  ConnectorItem,
  HomeCardsResponse,
  MemoryItem,
  ProjectItem,
  ResolvedTheme,
  ScheduledTaskItem,
  UserPreferences,
  WalletCardData,
} from '@shared/types';
import { api } from './lib/api';
import { SkyCanvas } from './components/SkyCanvas';
import { TopBar, type ActiveTab } from './components/TopBar';
import { HomeRail } from './components/HomeRail';
import { ChatView, type LiveRunState } from './components/ChatView';
import { ProjectsView, SiteViewer } from './components/ProjectsView';
import { SearchModal } from './components/SearchModal';
import { SettingsView, type SettingsSection } from './components/SettingsView';
import { LiveConversationModal } from './components/LiveConversationModal';
import { SovereignWorkspaceModal, type WorkspacePaneTab } from './components/SovereignWorkspaceModal';

const MAIN_CONV_ID = 'conv-main';

export function App() {
  const [homeOpen, setHomeOpen] = useState(true);
  const [activeTab, setActiveTab] = useState<ActiveTab>('chat');
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('hub');
  const [searchOpen, setSearchOpen] = useState(false);
  const [liveModalOpen, setLiveModalOpen] = useState(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState<WorkspacePaneTab>('terminal');

  const [preferences, setPreferences] = useState<UserPreferences | null>(null);
  const [billing, setBilling] = useState<BillingSummary | null>(null);
  const [wallet, setWallet] = useState<WalletCardData | null>(null);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [connectors, setConnectors] = useState<ConnectorItem[]>([]);
  const [scheduledTasks, setScheduledTasks] = useState<ScheduledTaskItem[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [homeCards, setHomeCards] = useState<HomeCardsResponse | null>(null);

  const [mainMessages, setMainMessages] = useState<ChatMessage[]>([]);
  const [projectMessages, setProjectMessages] = useState<ChatMessage[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [siteProjectId, setSiteProjectId] = useState<string | null>(null);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);

  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRunState>>({});
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>('dark');
  const [creatingPanel, setCreatingPanel] = useState(false);
  const [pendingPanelSkeletons, setPendingPanelSkeletons] = useState<Array<{ id: string; title?: string }>>([]);

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const activeConversationId =
    activeTab === 'projects' && activeProject ? activeProject.conversationId : MAIN_CONV_ID;

  const refreshBootstrap = useCallback(async () => {
    try {
      const data = await api.bootstrap();
      setPreferences(data.preferences);
      setBilling(data.billing);
      setWallet(data.wallet);
      setProjects(data.projects);
      setConnectors(data.connectors);
      setScheduledTasks(data.scheduledTasks);
      setMemories(data.memories);
    } catch (err) {
      console.error('Bootstrap error:', err);
    }
  }, []);

  const refreshHomeCards = useCallback(async (lat?: number, lon?: number, place?: string) => {
    try {
      const hc = await api.getHomeCards(lat, lon, place);
      setHomeCards(hc);
    } catch (err) {
      console.error('Home cards fetch error:', err);
    }
  }, []);

  // Initial load + URL route parser
  useEffect(() => {
    const p = window.location.pathname;
    if (p.startsWith('/site/')) {
      setSiteProjectId(p.replace('/site/', ''));
      setActiveTab('site');
    } else if (p.startsWith('/project/')) {
      setActiveProjectId(p.split('/')[2] || null);
      setActiveTab('projects');
    } else if (p.startsWith('/projects')) {
      setActiveTab('projects');
    } else if (p === '/plans') {
      setActiveTab('settings');
      setSettingsSection('plans');
    } else if (p.startsWith('/settings')) {
      setActiveTab('settings');
      if (p.includes('scheduled-tasks')) setSettingsSection('scheduled-tasks');
      else if (p.includes('connected-accounts')) setSettingsSection('connected-accounts');
      else if (p.includes('connected-cards')) setSettingsSection('wallet');
      else if (p.includes('theme')) setSettingsSection('theme');
      else if (p.includes('memory')) setSettingsSection('memory');
      else if (p.includes('computer-use')) setSettingsSection('computer-use');
      else if (p.includes('soul')) setSettingsSection('soul');
      else if (p.includes('api-keys')) setSettingsSection('api-keys');
      else setSettingsSection('hub');
    }

    refreshBootstrap();
    refreshHomeCards();
  }, [refreshBootstrap, refreshHomeCards]);

  // Global keyboard shortcut Cmd/Ctrl+K for Search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((s) => !s);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // SSE stream for User Events (home cards, billing, wallet, tasks, memory, projects)
  const prefsRef = useRef(preferences);
  prefsRef.current = preferences;

  useEffect(() => {
    const es = new EventSource('/api/user/events');
    es.addEventListener('user_event', (ev) => {
      try {
        const parsed = JSON.parse(ev.data) as {
          type: string;
          tempId?: string;
          title?: string;
        };
        if (parsed.type === 'home_panel_building') {
          const id = parsed.tempId || `skel-${Date.now()}`;
          setPendingPanelSkeletons((prev) =>
            prev.some((s) => s.id === id) ? prev : [...prev, { id, title: parsed.title }]
          );
        } else if (
          parsed.type === 'home_panel_updated' ||
          parsed.type === 'home_panel_removed' ||
          parsed.type === 'home_cards_updated'
        ) {
          if (parsed.tempId) {
            setPendingPanelSkeletons((prev) => prev.filter((s) => s.id !== parsed.tempId));
          } else {
            setPendingPanelSkeletons([]);
          }
          refreshHomeCards(prefsRef.current?.lat, prefsRef.current?.lon, prefsRef.current?.location);
        } else {
          refreshBootstrap();
        }
      } catch {
        // ignore parse noise
      }
    });
    return () => es.close();
  }, [refreshBootstrap, refreshHomeCards]);

  // SSE stream for active Conversation
  useEffect(() => {
    const convId = activeConversationId;
    const isMain = convId === MAIN_CONV_ID;
    const setMsgs = isMain ? setMainMessages : setProjectMessages;

    const es = new EventSource(`/api/sync/conversation?conversationId=${encodeURIComponent(convId)}`);
    es.addEventListener('snapshot', (ev) => {
      const data = JSON.parse(ev.data) as { messages: ChatMessage[] };
      setMsgs(data.messages || []);
    });
    es.addEventListener('message_added', (ev) => {
      const msg = JSON.parse(ev.data) as ChatMessage;
      setMsgs((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
    });
    es.addEventListener('message_updated', (ev) => {
      const msg = JSON.parse(ev.data) as ChatMessage;
      setMsgs((prev) => prev.map((m) => (m.id === msg.id ? msg : m)));
    });
    es.addEventListener('run_state', (ev) => {
      const rs = JSON.parse(ev.data) as LiveRunState & { conversationId: string };
      setLiveRuns((prev) => ({
        ...prev,
        [rs.conversationId]: { active: rs.active, narrative: rs.narrative, steps: rs.steps || [] },
      }));
    });

    return () => es.close();
  }, [activeConversationId]);

  const navigateRoute = (path: string) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
  };

  const handleSendToMain = async (
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[] }
  ) => {
    setActiveTab('chat');
    navigateRoute('/chat');
    try {
      await api.sendMessage(MAIN_CONV_ID, { content, ...opts });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
    }
  };

  const handleSendToProject = async (
    conversationId: string,
    projectId: string,
    content: string,
    opts?: { replyToMessageId?: string; attachments?: AttachmentItem[] }
  ) => {
    try {
      await api.sendMessage(conversationId, { content, projectId, ...opts });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
    }
  };

  const handleRetryLocation = () => {
    if (!navigator.geolocation) {
      toast.info('Refreshing atmospheric weather');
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
        toast.info('Using configured location for weather');
      },
      { timeout: 4000 }
    );
  };

  if (!preferences || !billing || !wallet) {
    return (
      <div className="relative h-full w-full bg-[#0d1424] flex items-center justify-center text-white/70 text-sm">
        Loading Lark…
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden">
      <SkyCanvas
        wallpaperMode={preferences.wallpaperMode || 'ambient'}
        grainOverlay={preferences.grainOverlay ?? true}
        themePreference={preferences.theme}
        simHour={preferences.skySimHour}
        simWmoCode={preferences.skySimWmoCode}
        simCloud={preferences.skySimCloud}
        lat={preferences.lat}
        lon={preferences.lon}
        onResolvedThemeChange={setResolvedTheme}
      />

      <Toaster theme={resolvedTheme} position="bottom-right" richColors />

      <TopBar
        homeOpen={homeOpen}
        onToggleHome={() => {
          if (activeTab !== 'chat') {
            setActiveTab('chat');
            setHomeOpen(true);
            navigateRoute('/chat');
          } else {
            setHomeOpen((o) => !o);
          }
        }}
        activeTab={activeTab}
        onSwitchTab={(tab) => {
          setActiveTab(tab);
          if (tab === 'chat') {
            navigateRoute('/chat');
          } else {
            setHomeOpen(false);
            navigateRoute(activeProjectId ? `/project/${activeProjectId}` : '/projects');
          }
        }}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenSettings={() => {
          setSettingsSection('hub');
          setActiveTab('settings');
          navigateRoute('/settings');
        }}
        onOpenWorkspace={() => {
          setWorkspaceTab('terminal');
          setWorkspaceOpen(true);
        }}
        avatarText={preferences.avatarText}
        blurredForCreatePanel={creatingPanel}
      />

      {/* Page Views with Hark crossfade */}
      <AnimatePresence mode="wait">
        {activeTab === 'chat' && (
          <motion.div
            key="view-chat"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.2, 0.9, 0.3, 1.08] }}
            className="absolute inset-0"
          >
            {/* Home Left Rail (shown cleanly on Chat view) */}
            <HomeRail
          open={homeOpen}
          data={homeCards}
          theme={resolvedTheme}
          onExpandHome={() => setHomeOpen(true)}
          onTriggerCardAction={async (cardId, body) => {
            setActiveTab('chat');
            await api.triggerHomeCardAction(cardId, body);
            await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
          }}
          onDismissCard={async (cardId) => {
            await api.dismissHomeCard(cardId);
            await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
          }}
          onCreatePanel={async (prompt) => {
            await api.createPanel(prompt);
            await refreshHomeCards(preferences.lat, preferences.lon, preferences.location);
            toast.success('Panel pinned to Home');
          }}
          onSendPromptToChat={(prompt) => handleSendToMain(prompt)}
          onRetryLocation={handleRetryLocation}
          onStartConversation={() => setLiveModalOpen(true)}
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
          conversationId={MAIN_CONV_ID}
          messages={mainMessages}
          liveRun={liveRuns[MAIN_CONV_ID] || { active: false, narrative: '', steps: [] }}
          homeOpen={homeOpen}
          blurredForCreatePanel={creatingPanel}
          highlightMessageId={highlightMsgId}
          onSendMessage={handleSendToMain}
          onSubmitChoices={async (msgId, ans, sum) => {
            await api.submitChoices(MAIN_CONV_ID, msgId, ans, sum);
          }}
          onToggleActionItem={async (msgId, itemId) => {
            await api.toggleActionItem(MAIN_CONV_ID, msgId, itemId);
          }}
          onPayOrder={async (msgId) => {
            const res = await api.payOrder(MAIN_CONV_ID, msgId);
            setWallet(res.wallet);
            toast.success('Order authorized with Lark Card');
          }}
          onEndCall={async (msgId) => {
            await api.endCall(MAIN_CONV_ID, msgId);
            toast.info('Call ended');
          }}
          onOpenSite={(projectId) => {
            setSiteProjectId(projectId);
            setActiveTab('site');
            navigateRoute(`/site/${projectId}`);
          }}
          onOpenConnectors={() => {
            setSettingsSection('connected-accounts');
            setActiveTab('settings');
            navigateRoute('/settings/connected-accounts');
          }}
          onOpenSettings={() => {
            setSettingsSection('api-keys');
            setActiveTab('settings');
            navigateRoute('/settings/api-keys');
          }}
          onOpenCreatePanel={() => {
            setHomeOpen(true);
            setTimeout(() => document.querySelector<HTMLButtonElement>('[data-testid="create-panel-trigger"]')?.click(), 80);
          }}
          onOpenNewProject={() => {
            setActiveProjectId(null);
            setActiveTab('projects');
            navigateRoute('/projects/new');
          }}
          onOpenScheduledTask={() => {
            setSettingsSection('scheduled-tasks');
            setActiveTab('settings');
            navigateRoute('/settings/scheduled-tasks');
          }}
          onConnectConnector={async (id) => {
            await api.toggleConnector(id, true);
            await refreshBootstrap();
            toast.success('Account connected');
          }}
        />
          </motion.div>
        )}

        {/* Projects Stage */}
        {activeTab === 'projects' && (
          <motion.div
            key="view-projects"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.2, 0.9, 0.3, 1.08] }}
            className="absolute inset-0"
          >
        <ProjectsView
          projects={projects}
          activeProjectId={activeProjectId}
          projectMessages={projectMessages}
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
          onOpenSite={(projectId) => {
            setSiteProjectId(projectId);
            setActiveTab('site');
            navigateRoute(`/site/${projectId}`);
          }}
          onSubmitChoices={(convId, msgId, ans, sum) => api.submitChoices(convId, msgId, ans, sum)}
          onToggleActionItem={(convId, msgId, itemId) => api.toggleActionItem(convId, msgId, itemId)}
          onPayOrder={async (convId, msgId) => {
            const res = await api.payOrder(convId, msgId);
            setWallet(res.wallet);
            toast.success('Order authorized with Lark Card');
          }}
          onEndCall={async (convId, msgId) => {
            await api.endCall(convId, msgId);
          }}
          onOpenConnectors={() => {
            setSettingsSection('connected-accounts');
            setActiveTab('settings');
          }}
          onOpenCreatePanel={() => {
            setHomeOpen(true);
            setTimeout(() => document.querySelector<HTMLButtonElement>('[data-testid="create-panel-trigger"]')?.click(), 80);
          }}
          onConnectConnector={async (id) => {
            await api.toggleConnector(id, true);
            await refreshBootstrap();
          }}
        />
          </motion.div>
        )}

        {/* Standalone Page Site Viewer */}
        {activeTab === 'site' && (
          <motion.div
            key="view-site"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.2, 0.9, 0.3, 1.08] }}
            className="absolute inset-0"
          >
        <SiteViewer
          project={projects.find((p) => p.id === siteProjectId) || null}
          onBack={() => {
            if (siteProjectId) setActiveProjectId(siteProjectId);
            setActiveTab('projects');
            navigateRoute(siteProjectId ? `/project/${siteProjectId}` : '/projects');
          }}
          onAddComment={async (projectId, text) => {
            await api.addProjectComment(projectId, text);
            await refreshBootstrap();
          }}
        />
          </motion.div>
        )}

        {/* Settings & Plans Overlay */}
        {activeTab === 'settings' && (
          <motion.div
            key="view-settings"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.2, 0.9, 0.3, 1.08] }}
            className="absolute inset-0"
          >
        <SettingsView
          section={settingsSection}
          onNavigate={(sec) => {
            setSettingsSection(sec);
            navigateRoute(sec === 'plans' ? '/plans' : sec === 'hub' ? '/settings' : `/settings/${sec}`);
          }}
          onClose={() => {
            setActiveTab('chat');
            navigateRoute('/chat');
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
          onToggleConnector={async (id, connected) => {
            await api.toggleConnector(id, connected);
            await refreshBootstrap();
            toast.success(connected ? 'Connected account' : 'Disconnected');
          }}
          onCreateScheduledTask={async (payload) => {
            await api.createScheduledTask(payload);
            await refreshBootstrap();
          }}
          onToggleScheduledTask={async (id, enabled) => {
            await api.updateScheduledTask(id, { enabled });
            await refreshBootstrap();
          }}
          onRunScheduledTask={async (id) => {
            await api.runScheduledTask(id);
            await refreshBootstrap();
          }}
          onUpdateWallet={async (patch) => {
            const updated = await api.updateWallet(patch);
            setWallet(updated);
          }}
          onTopupWallet={async (dollars) => {
            const updated = await api.topupWallet(dollars);
            setWallet(updated);
            toast.success(`Added $${dollars} to Lark Card`);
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
          </motion.div>
        )}
      </AnimatePresence>

      {/* Search Modal */}
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onJumpToMessage={(convId, msgId) => {
          setHighlightMsgId(msgId);
          setTimeout(() => setHighlightMsgId(null), 2600);
          const ownerProj = projects.find((p) => p.conversationId === convId);
          if (ownerProj) {
            setActiveProjectId(ownerProj.id);
            setActiveTab('projects');
            navigateRoute(`/project/${ownerProj.id}/${msgId}`);
          } else {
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

      {/* Live Voice Conversation Modal (Gemini 4 Live / Push-to-Talk) */}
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

      {/* Sovereign Terminal, Zen-Synced Browser & Blind Vault Modal */}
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
    </div>
  );
}

export default App;
