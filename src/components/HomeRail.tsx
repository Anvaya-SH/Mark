import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { sceneTransition, overlayInTransition, overlayOutTransition } from '../lib/motion';
import { usePerf } from '../lib/perf';
import type {
  HomeCard,
  HomeCardsResponse,
  ProactivityCardPayload,
  ResolvedTheme,
} from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  CloudIcon,
  GitBranchIcon,
  Mic01Icon,
  RainIcon,
  Sun01Icon,
} from '@hugeicons/core-free-icons';
import {
  MarkCheckIcon,
  MarkCloseIcon,
  MarkPlusIcon,
  MarkRefreshIcon,
  MarkSendIcon,
  MarkSparkleIcon,
} from './MarkIcons';
import { Button } from './ui/Button';
import { Input } from './ui/fields';
import { WidgetCard } from './WidgetRuntime';
import { AgentBrowserView } from './AgentBrowserView';
import { api } from '../lib/api';

interface HomeRailProps {
  open: boolean;
  data: HomeCardsResponse | null;
  theme: ResolvedTheme;
  onTriggerCardAction: (cardId: string, body: { prompt?: string; task?: string }) => Promise<void>;
  onDismissCard: (cardId: string) => Promise<void>;
  onCreatePanel: (prompt: string) => Promise<void>;
  onSendPromptToChat: (prompt: string) => void;
  onRetryLocation: () => void;
  onExpandHome: () => void;
  onCollapseHome: () => void;
  onStartConversation?: () => void;
  onOpenBrowser?: () => void;
  creatingPanel?: boolean;
  onCreatingChange?: (creating: boolean) => void;
  pendingPanelSkeletons?: Array<{ id: string; title?: string }>;
  onCancelSkeleton?: (tempId: string) => void;
  onWidgetAction?: (
    cardId: string,
    kind: string,
    payload?: { prompt?: string; url?: string; cardId?: string; state?: Record<string, unknown> }
  ) => void;
}

const MARK_PANEL_EXAMPLES = [
  { text: 'Time my commute' },
  { text: 'Track my package' },
  { text: 'Track my workouts' },
  { text: 'List local news stories' },
];

function WeatherGlyph({ code }: { code: number }) {
  if (code >= 61 && code <= 82) return <HugeiconsIcon icon={RainIcon} className="size-[18px] text-[var(--text-secondary)]" />;
  if (code <= 1) return <HugeiconsIcon icon={Sun01Icon} size={18} className="text-[var(--text-secondary)]" />;
  return <HugeiconsIcon icon={CloudIcon} className="size-[18px] text-[var(--text-secondary)]" />;
}

const LiveClockCollapsed: React.FC<{ onClick: () => void; reduced: boolean }> = ({ onClick, reduced }) => {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 10000);
    return () => clearInterval(id);
  }, []);

  const weekday = now.toLocaleDateString('en-US', { weekday: 'short' });
  const monthDay = now.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  const timeStr = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={reduced ? { duration: 0 } : sceneTransition()}
      className="pointer-events-none fixed inset-y-0 left-0 z-20 hidden min-[960px]:flex flex-col justify-center items-start pl-[36px] min-[1100px]:pl-[64px] select-none"
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onClick();
          }
        }}
        data-testid="home-collapsed-clock"
        aria-label="Open Home"
        className="pointer-events-auto cursor-pointer text-left whitespace-nowrap text-[var(--text-90)] transition-[opacity,color] duration-150 hover:opacity-75 motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
      >
        <div className="text-[44px] lg:text-[48px] font-normal leading-[1] tracking-[-0.02em] tabular-nums">
          {weekday}
        </div>
        <div className="text-[44px] lg:text-[48px] font-normal leading-[1] tracking-[-0.02em] tabular-nums">
          {monthDay}
        </div>
        <div className="text-[44px] lg:text-[48px] font-normal leading-[1] tracking-[-0.02em] tabular-nums">
          {timeStr}
        </div>
      </div>
    </motion.div>
  );
};

export const HomeRail: React.FC<HomeRailProps> = ({
  open,
  data,
  theme,
  onTriggerCardAction,
  onDismissCard,
  onCreatePanel,
  onSendPromptToChat,
  onRetryLocation,
  onExpandHome,
  onCollapseHome,
  onStartConversation,
  onOpenBrowser,
  creatingPanel: controlledCreating,
  onCreatingChange,
  pendingPanelSkeletons = [],
  onCancelSkeleton,
  onWidgetAction,
}) => {
  const prefersReduced = useReducedMotion();
  const reduced = usePerf().reduceMotion || Boolean(prefersReduced);
  // Keep panels alive through the slide, then release widget effects offscreen.
  const [panelsMounted, setPanelsMounted] = useState(open);
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    if (open || reduced) setPanelsMounted(open);
    if (!open) setScrolled(false);
  }, [open, reduced]);

  const [internalCreating, setInternalCreating] = useState(false);
  const creating = controlledCreating !== undefined ? controlledCreating : internalCreating;
  const setCreating = (next: boolean) => {
    setInternalCreating(next);
    onCreatingChange?.(next);
  };

  const [panelPrompt, setPanelPrompt] = useState('');
  const [panelBusy, setPanelBusy] = useState(false);
  const [exampleIdx, setExampleIdx] = useState(0);
  const [weatherRefreshing, setWeatherRefreshing] = useState(false);
  const [optimisticWorking, setOptimisticWorking] = useState<Record<string, boolean>>({});
  const [agentBrowserActive, setAgentBrowserActive] = useState(false);
  const [agentBrowserMode, setAgentBrowserMode] = useState<string | null>(null);

  // While the agent (or user) is driving the agent browser, show its mini preview here in Home.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    let pending = false;
    const load = () => {
      if (document.hidden || pending) return;
      pending = true;
      api.getAgentBrowserStatus()
        .then((s) => {
          if (!alive) return;
          setAgentBrowserActive(Boolean(s.active));
          setAgentBrowserMode(s.mode ?? null);
        })
        .catch(() => {})
        .finally(() => { pending = false; });
    };
    load();
    const id = setInterval(load, 3000);
    document.addEventListener('visibilitychange', load);
    return () => {
      alive = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', load);
    };
  }, [open]);

  const proactivityCards = (data?.cards || []).filter((c) => c.kind === 'proactivity_card');
  const widgetCards = (data?.cards || []).filter((c) => c.kind === 'widget' && c.presentation);
  const weather = data?.weather;
  const examples =
    data?.createExamples?.examples && data.createExamples.examples.length > 0
      ? data.createExamples.examples
      : MARK_PANEL_EXAMPLES;
  const activeExample = examples[exampleIdx % examples.length];

  useEffect(() => {
    if (!weatherRefreshing) return;
    const t = setTimeout(() => setWeatherRefreshing(false), 1600);
    return () => clearTimeout(t);
  }, [weather, weatherRefreshing]);

  useEffect(() => {
    if (!creating && !open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (creating) setCreating(false);
      else if (!document.querySelector('[role="dialog"], [role="menu"]')) {
        onCollapseHome();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [creating, open, onCollapseHome]);

  const handleRetryLocation = () => {
    setWeatherRefreshing(true);
    onRetryLocation();
  };

  const handleSubmitPanel = async (text: string) => {
    const clean = text.trim();
    if (!clean || panelBusy) return;
    setPanelBusy(true);
    try {
      setCreating(false);
      setPanelPrompt('');
      await onCreatePanel(clean);
    } finally {
      setPanelBusy(false);
    }
  };

  return (
    <AnimatePresence initial={false} mode="sync">
      {open && (
        <motion.div
          key="home-backdrop"
          aria-hidden="true"
          className="fixed inset-0 z-10 bg-[var(--rail-scrim)] md:hidden"
          onClick={onCollapseHome}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={reduced ? { duration: 0 } : sceneTransition()}
        />
      )}
      {!open && (
        <LiveClockCollapsed key="collapsed-clock" reduced={reduced} onClick={onExpandHome} />
      )}
      <div
        key="home-header-backdrop"
        aria-hidden="true"
        className={`home-header-backdrop home-scene lite-blur pointer-events-none fixed left-0 top-0 z-30 h-[123px] w-full sm:h-[67px] md:w-[340px] lg:w-[360px] xl:w-[420px] ${open && scrolled ? 'opacity-100' : 'opacity-0'}`}
      />
      <aside
        key="home-rail"
        aria-label="Home"
        data-testid={open ? 'home-rail' : undefined}
        inert={!open || creating}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 12)}
        onTransitionEnd={(e) => {
          if (!open && e.target === e.currentTarget && e.propertyName === 'translate') setPanelsMounted(false);
        }}
        className={`home-scene mark-scroll fixed inset-y-0 left-0 z-20 w-[340px] lg:w-[360px] xl:w-[420px] max-w-[90vw] overflow-y-auto overscroll-contain px-4 pt-[136px] pb-8 md:pt-[84px] transition-[translate] duration-200 [transition-timing-function:var(--ease-scene)] ${open ? 'translate-x-0' : '-translate-x-full'}`}
      >
        {(open || panelsMounted) && (
          <div className="flex flex-col gap-3">
            {/* Proactivity Action Cards (flat panel containers with premium action controls) */}
            {proactivityCards.map((card) => {
              const p = card.payload as ProactivityCardPayload;
              if (!p) return null;
              const isWorking = card.taskState === 'working' || Boolean(optimisticWorking[card.id]);
              const isDone = !isWorking && card.taskState === 'done';
              const primaryBtn = p.buttons?.[0];
              const task = primaryBtn?.type === 'task' ? primaryBtn : undefined;
              const state = isWorking ? p.working ?? task?.working : isDone ? p.done ?? task?.done : undefined;
              const verb = state?.action || (isWorking ? 'Working' : isDone ? 'Done' : p.action);
              const sentence = state?.sentence || p.sentence;

              const runCardAction = async () => {
                if (!primaryBtn || isWorking) return;
                if (primaryBtn.type === 'open_url') {
                  window.open(primaryBtn.url, '_blank', 'noopener');
                  return;
                }
                setOptimisticWorking((prev) => ({ ...prev, [card.id]: true }));
                try {
                  if (primaryBtn.type === 'prompt') {
                    await onTriggerCardAction(card.id, { prompt: primaryBtn.prompt });
                  } else {
                    await onTriggerCardAction(card.id, { task: primaryBtn.task });
                  }
                } finally {
                  setOptimisticWorking((prev) => {
                    const next = { ...prev };
                    delete next[card.id];
                    return next;
                  });
                }
              };

              return (
                <div
                  key={card.id}
                  data-testid={`proactivity-card-${card.id}`}
                  className="surface-panel rounded-[24px] p-4"
                >
                  <div className="flex items-start gap-2.5">
                    <Button
                      size="sm"
                      material={isDone ? 'tinted' : 'clear'}
                      className={`min-h-11 max-w-[45%] !px-3 ${isDone ? '' : 'bg-[var(--text-10)] hover:bg-[var(--text-15)]'}`}
                      disabled={!primaryBtn || isWorking}
                      aria-busy={isWorking}
                      icon={isDone ? <MarkCheckIcon size={14} /> : undefined}
                      onClick={runCardAction}
                    >
                      <span className="min-w-0 truncate">{verb}</span>
                    </Button>
                    <div className="min-w-0 flex-1 pt-1.5 text-[15px] leading-5 [overflow-wrap:anywhere]">
                      {sentence}
                      {p.reason && (
                        <div className="mt-2 flex items-center gap-1.5 text-[13px] leading-[18px] text-[var(--text-60)]">
                          {p.brand?.name === 'GitHub' ? (
                            <HugeiconsIcon icon={GitBranchIcon} size={14} className="shrink-0" />
                          ) : (
                            <MarkSparkleIcon size={14} className="shrink-0" />
                          )}
                          <span className="min-w-0 line-clamp-2" title={p.reason}>{p.reason}</span>
                        </div>
                      )}
                    </div>
                    {card.placement?.dismissible && (
                      <Button
                        bare
                        size="sm"
                        className="-mr-1 min-h-11 min-w-11 !px-0 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        onClick={() => onDismissCard(card.id)}
                        aria-label="Dismiss card"
                        icon={<MarkCloseIcon size={14} />}
                      />
                    )}
                  </div>
                </div>
              );
            })}

            {weather && (
              <section className="surface-panel rounded-[24px] p-4" aria-label="Weather" data-testid="home-weather-card">
                <div className="flex items-center gap-3">
                  <div className="shrink-0 text-[36px] leading-none tracking-tight tabular-nums">
                    {weather.tempC}°<span className="text-[20px]">C</span>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-medium" title={weather.place}>{weather.place}</div>
                    <div className="flex items-center gap-1.5 text-[13px] text-[var(--text-60)]">
                      <WeatherGlyph code={weather.code} />
                      <span className="truncate" title={weather.condition}>{weather.condition}</span>
                    </div>
                  </div>
                  <Button
                    bare
                    size="sm"
                    className="-mr-1 min-h-11 min-w-11 !px-0 text-[var(--text-60)] hover:text-[var(--text-primary)]"
                    icon={<MarkRefreshIcon size={14} />}
                    aria-label="Refresh location"
                    title="Refresh location"
                    disabled={weatherRefreshing}
                    aria-busy={weatherRefreshing}
                    onClick={handleRetryLocation}
                    data-testid="weather-retry-btn"
                  />
                </div>
                <div className={`mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[13px] tabular-nums text-[var(--text-60)] ${weatherRefreshing ? 'mark-shimmer-pulse' : ''}`}>
                  <span>Feels like <span className="text-[var(--text-primary)]">{weather.feelsLikeC}°</span></span>
                  <span>Sunset <span className="text-[var(--text-primary)]">{weather.sunsetTime}</span></span>
                </div>
                {weather.isApproximate && (
                  <div className="mt-1 text-[12px] text-[var(--text-secondary)]">Approximate location</div>
                )}
              </section>
            )}

            {/* Pending Home Panel Skeletons */}
            {pendingPanelSkeletons.map((skel) => (
              <div
                key={skel.id}
                data-testid="home-skeleton-panel"
                role="status"
                aria-busy="true"
                aria-label="Your new panel is being built."
                className="group relative min-w-0 rounded-[24px] surface-panel p-4 flex flex-col justify-between gap-3"
              >
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-secondary)]" title={skel.title || undefined}>
                    {skel.title || 'Building panel…'}
                  </span>
                  {onCancelSkeleton && (
                    <Button
                      type="button"
                      size="sm"
                      bare
                      className="min-h-11 min-w-11 !px-0"
                      onClick={() => onCancelSkeleton(skel.id)}
                      aria-label="Cancel panel build"
                      icon={<MarkCloseIcon size={14} />}
                    />
                  )}
                </div>
                <div aria-hidden="true" className="space-y-2">
                  <div className="mark-shimmer-surface relative overflow-hidden h-4 w-3/4 rounded-md bg-[var(--panel-skeleton-fill)]" />
                  <div className="mark-shimmer-surface relative overflow-hidden h-12 w-full rounded-[12px] bg-[var(--panel-skeleton-fill)]" />
                </div>
              </div>
            ))}

            {/* Custom Generative UI TSX Widget Panels */}
            {widgetCards.map((card: HomeCard) =>
              card.presentation ? (
                <div key={card.id} className="min-w-0">
                <WidgetCard
                  id={card.id}
                  presentation={card.presentation}
                  updatedAt={card.updatedAt}
                  theme={theme}
                  onAction={(kind, payload) => {
                    if (kind === 'widget_state') {
                      return onWidgetAction?.(card.id, kind, payload);
                    } else if (kind === 'open_url' && payload?.url) {
                      window.open(payload.url, '_blank', 'noopener');
                    } else if (payload?.prompt) {
                      onSendPromptToChat(payload.prompt);
                    } else {
                      return onWidgetAction?.(card.id, kind, payload);
                    }
                  }}
                  onDismiss={onDismissCard}
                  dismissible={card.placement?.dismissible ?? true}
                />
                </div>
              ) : null
            )}

            {/* Live agent-browser mini preview (only while the browser is in use) */}
            {agentBrowserActive && (
              <AgentBrowserView compact
                onOpenFull={onOpenBrowser}
                browserEngine={agentBrowserMode ? (agentBrowserMode === 'mark-firefox' ? 'mark' : 'chromium-cdp') : undefined}
              />
            )}

            {/* Start a Conversation (Gemini 4 Live) Card */}
            <div className="surface-panel rounded-[24px] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-medium text-[var(--text-primary)]">
                    Voice chat
                  </div>
                  <div className="text-[13px] text-[var(--text-60)]">
                    Gemini 4 Live
                  </div>
                </div>
                <Button
                  type="button"
                  size="md"
                  material="tinted"
                  className="min-h-11 min-w-11 bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus-ring)]"
                  icon={<HugeiconsIcon icon={Mic01Icon} size={16} strokeWidth={2.5} />}
                  onClick={() => onStartConversation?.()}
                  data-testid="start-conversation-card"
                >
                  Talk
                </Button>
              </div>
            </div>

            {/* + Create a new panel */}
            <Button
              type="button"
              size="lg"
              material="clear"
              className="w-full bg-[var(--regular-bg)] hover:bg-[var(--regular-solid-bg)]"
              disabled={creating}
              iconPosition="start"
              icon={<MarkPlusIcon size={16} />}
              onClick={() => setCreating(true)}
              data-testid="create-panel-trigger"
            >
              Create a new panel
            </Button>
          </div>
        )}
      </aside>

      {/* Centered bottom bar for creating a new panel */}
      {creating && (
        <React.Fragment key="create-panel-stage">
          <div
            onClick={() => setCreating(false)}
            aria-hidden="true"
            className="pointer-events-auto fixed inset-y-0 left-0 md:left-[340px] lg:left-[360px] xl:left-[420px] right-0 z-30"
          />
          <motion.div
            data-testid="create-panel-editor"
            initial={{ y: 'calc(100% + 48px)', opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            transition={reduced ? { duration: 0 } : overlayInTransition()}
            exit={{ y: 'calc(100% + 48px)', opacity: 0, transition: reduced ? { duration: 0 } : overlayOutTransition }}
            className="pointer-events-none fixed bottom-0 left-0 md:left-[340px] lg:left-[360px] xl:left-[420px] right-0 z-40 flex flex-col items-center px-4 pb-6"
          >
            <div className="pointer-events-auto mb-3 rounded-full surface-panel px-3.5 py-1 text-[13px] font-medium">
              Create a new panel
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSubmitPanel(panelPrompt);
              }}
              className="pointer-events-auto flex w-full max-w-[512px] items-center gap-2"
            >
              <Button
                type="button"
                size="lg"
                material="clear"
                className="w-12 min-w-11 min-h-11 !px-0 shrink-0"
                onClick={() => {
                  const nextIdx = exampleIdx + 1;
                  setExampleIdx(nextIdx);
                  const nextEx = examples[nextIdx % examples.length];
                  if (nextEx) setPanelPrompt(nextEx.text);
                }}
                aria-label="Cycle example panel prompt"
                data-testid="create-panel-cycle-example"
                icon={<MarkRefreshIcon size={15} />}
              />

              <Input
                size="lg"
                autoFocus
                className="min-w-0 flex-1"
                start={<MarkSparkleIcon size={15} />}
                value={panelPrompt}
                onValueChange={(next) => setPanelPrompt(next)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setCreating(false);
                  }
                }}
                placeholder={activeExample ? activeExample.text : 'What should this panel show?'}
                aria-label="New panel prompt"
                data-testid="create-panel-input"
              />

              <Button
                type="submit"
                size="lg"
                material="tinted"
                className="w-12 min-w-11 min-h-11 !px-0 shrink-0 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                disabled={panelBusy || !panelPrompt.trim()}
                data-testid="create-panel-submit"
                aria-label="Create panel"
                icon={<MarkSendIcon size={16} />}
              />
            </form>
          </motion.div>
        </React.Fragment>
      )}
    </AnimatePresence>
  );
};
