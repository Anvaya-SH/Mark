import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GlassToaster, toast } from '@/components/liquid-glass/glass-toast';
import { runWithSweep } from './lib/sweep';
import type {
  AttachmentItem,
  BillingSummary,
  ChatMessage,
  ConnectorItem,
  ConversationSummaryItem,
  HomeCardsResponse,
  MemoryItem,
  ProjectItem,
  ResolvedTheme,
  ScheduledTaskItem,
  UserPreferences,
  WalletCardData,
} from '@shared/types';
import { MotionConfig } from 'framer-motion';
import { api } from './lib/api';
import { usePerf } from './lib/perf';
import { SkyCanvas } from './components/SkyCanvas';
import { GlassMotionProvider } from './components/liquid-glass/glass-motion';
import { TopBar, type ActiveTab } from './components/TopBar';
import { HomeRail } from './components/HomeRail';
import { ChatView, type LiveRunState } from './components/ChatView';
import type { SettingsSection } from './components/SettingsView';
import type { WorkspacePaneTab } from './components/SovereignWorkspaceModal';

// Heavy, on-demand views are code-split so first paint parses far less JS
// (the whole app was one ~1.8 MB chunk). Core chat/rail stay eager.
const ProjectsView = React.lazy(() => import('./components/ProjectsView').then((m) => ({ default: m.ProjectsView })));
const SiteViewer = React.lazy(() => import('./components/ProjectsView').then((m) => ({ default: m.SiteViewer })));
const SearchModal = React.lazy(() => import('./components/SearchModal').then((m) => ({ default: m.SearchModal })));
const SettingsView = React.lazy(() => import('./components/SettingsView').then((m) => ({ default: m.SettingsView })));
const LiveConversationModal = React.lazy(() => import('./components/LiveConversationModal').then((m) => ({ default: m.LiveConversationModal })));
const SovereignWorkspaceModal = React.lazy(() => import('./components/SovereignWorkspaceModal').then((m) => ({ default: m.SovereignWorkspaceModal })));

const MAIN_CONV_ID = 'conv-main';

export function App() {
  const perf = usePerf();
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
  const [conversations, setConversations] = useState<ConversationSummaryItem[]>([]);
  const [activeMainConvId, setActiveMainConvId] = useState<string>(MAIN_CONV_ID);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [siteProjectId, setSiteProjectId] = useState<string | null>(null);
  const [highlightMsgId, setHighlightMsgId] = useState<string | null>(null);

  const [liveRuns, setLiveRuns] = useState<Record<string, LiveRunState>>({});
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>('dark');
  const [creatingPanel, setCreatingPanel] = useState(false);
  const [pendingPanelSkeletons, setPendingPanelSkeletons] = useState<Array<{ id: string; title?: string }>>([]);

  const activeProject = projects.find((p) => p.id === activeProjectId) || null;
  const activeConversationId =
    activeTab === 'projects' && activeProject ? activeProject.conversationId : activeMainConvId;

  const refreshConversations = useCallback(async () => {
    try {
      const res = await api.listConversations();
      setConversations(res.conversations || []);
    } catch {
      // ignore fetch error
    }
  }, []);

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
    refreshConversations();
  }, [refreshBootstrap, refreshHomeCards, refreshConversations]);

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
        } else if (parsed.type === 'conversations_updated') {
          refreshConversations();
        } else {
          refreshBootstrap();
          refreshConversations();
        }
      } catch {
        // ignore parse noise
      }
    });
    return () => es.close();
  }, [refreshBootstrap, refreshHomeCards, refreshConversations]);

  // SSE stream for active Conversation
  useEffect(() => {
    const convId = activeConversationId;
    const isMain = convId === activeMainConvId;
    const setMsgs = isMain ? setMainMessages : setProjectMessages;

    const es = new EventSource(`/api/sync/conversation?conversationId=${encodeURIComponent(convId)}`);
    es.addEventListener('snapshot', (ev) => {
      const data = JSON.parse(ev.data) as { messages: ChatMessage[] };
      setMsgs(data.messages || []);
    });
    es.addEventListener('message_added', (ev) => {
      const msg = JSON.parse(ev.data) as ChatMessage;
      setMsgs((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      refreshConversations();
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
  }, [activeConversationId, activeMainConvId, refreshConversations]);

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
      await api.sendMessage(activeMainConvId, { content, ...opts });
      refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to send message');
    }
  };

  const handleNewChat = async () => {
    setActiveTab('chat');
    navigateRoute('/chat');
    try {
      const { conversation } = await api.createConversation('New Chat');
      setMainMessages([]);
      setActiveMainConvId(conversation.id);
      await refreshConversations();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start new chat');
    }
  };

  const handleSelectConversation = (convId: string) => {
    setActiveTab('chat');
    navigateRoute('/chat');
    setMainMessages([]);
    setActiveMainConvId(convId);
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

  if (!preferences || !billing || !wallet) {
    return (
      <div className="relative h-dvh w-full bg-[#08090a] flex items-center justify-center text-white/70 text-sm">
        Loading Lark…
      </div>
    );
  }

  return (
    <MotionConfig reducedMotion={perf.reduceMotion ? 'always' : 'user'}>
    <div className="relative h-dvh w-full overflow-hidden">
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

      <GlassToaster side="bottom" align="end" title="Notifications" />

      {/* The animated liquid glass runs on the main screen only (top bar, rail, chat). */}
      <GlassMotionProvider enabled>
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
      />
      </GlassMotionProvider>

      {/* Page Views turned with Liquid Glass sweepPage */}
      {activeTab === 'chat' && (
        <div key="view-chat" className="absolute inset-0">
          <GlassMotionProvider enabled={false}>
            {/* Home Left Rail (static frosted glass so sidebar cards don't spike drawImage) */}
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
          </GlassMotionProvider>

          <GlassMotionProvider enabled>
        {/* Chat Stage */}
        <ChatView
          conversationId={activeMainConvId}
          messages={mainMessages}
          conversations={conversations}
          onNewChat={handleNewChat}
          onSelectConversation={handleSelectConversation}
          liveRun={liveRuns[activeMainConvId] || { active: false, narrative: '', steps: [] }}
          homeOpen={homeOpen}
          blurredForCreatePanel={creatingPanel}
          highlightMessageId={highlightMsgId}
          onSendMessage={handleSendToMain}
          onSubmitChoices={async (msgId, ans, sum) => {
            await api.submitChoices(activeMainConvId, msgId, ans, sum);
          }}
          onToggleActionItem={async (msgId, itemId) => {
            await api.toggleActionItem(activeMainConvId, msgId, itemId);
          }}
          onPayOrder={async (msgId) => {
            const res = await api.payOrder(activeMainConvId, msgId);
            setWallet(res.wallet);
            toast.success('Order authorized with Lark Card');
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
            setHomeOpen(true);
            setTimeout(() => document.querySelector<HTMLButtonElement>('[data-testid="create-panel-trigger"]')?.click(), 80);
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
          onConnectConnector={async (id) => {
            await api.toggleConnector(id, true);
            await refreshBootstrap();
            toast.success('Account connected');
          }}
        />
          </GlassMotionProvider>
        </div>
      )}

      {/* Projects Stage */}
      {activeTab === 'projects' && (
        <div key="view-projects" className="absolute inset-0">
        <React.Suspense fallback={null}>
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
        </React.Suspense>
        </div>
      )}

      {/* Standalone Page Site Viewer */}
      {activeTab === 'site' && (
        <div key="view-site" className="absolute inset-0">
        <React.Suspense fallback={null}>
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
        <div key="view-settings" className="absolute inset-0">
        <React.Suspense fallback={null}>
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
        </React.Suspense>
        </div>
      )}

      {/* Search Modal */}
      <React.Suspense fallback={null}>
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
      <React.Suspense fallback={null}>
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
      <React.Suspense fallback={null}>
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
