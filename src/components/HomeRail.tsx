import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type {
  HomeCard,
  HomeCardsResponse,
  ProactivityCardPayload,
  ResolvedTheme,
} from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  ArrowUp01Icon,
  Cancel01Icon,
  CloudIcon,
  GitBranchIcon,
  Mic01Icon,
  PlusSignIcon,
  RainIcon,
  RefreshIcon,
  SparklesIcon,
  Sun01Icon,
  Tick01Icon,
} from '@hugeicons/core-free-icons';
import { GlassButton } from './liquid-glass/glass-button';
import { GlassCard } from './liquid-glass/glass-card';
import { GlassInput } from './liquid-glass/glass-input';
import { WidgetCard } from './WidgetRuntime';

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
  onStartConversation?: () => void;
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

const HARK_PANEL_EXAMPLES = [
  { text: 'Time my commute' },
  { text: 'Track my package' },
  { text: 'Track my workouts' },
  { text: 'List local news stories' },
];

function WeatherGlyph({ code }: { code: number }) {
  if (code >= 61 && code <= 82) return <HugeiconsIcon icon={RainIcon} className="size-[18px] text-[var(--text-secondary)]" />;
  if (code <= 1) return <HugeiconsIcon icon={Sun01Icon} className="size-[18px] text-[var(--text-secondary)]" />;
  return <HugeiconsIcon icon={CloudIcon} className="size-[18px] text-[var(--text-secondary)]" />;
}

const LarkCrescentMark: React.FC = () => (
  <span className="mx-1.5 inline-flex size-[18px] items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-xs align-text-bottom">
    <svg viewBox="0 0 16 16" className="size-3 fill-current" aria-hidden="true">
      <path d="M9.8 2.2a5.8 5.8 0 1 0 4 9.9 4.9 4.9 0 0 1-4-9.9z" />
    </svg>
  </span>
);

const LiveClockCollapsed: React.FC<{ onClick: () => void }> = ({ onClick }) => {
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
      initial={{ opacity: 0, x: -16, filter: 'blur(6px)' }}
      animate={{ opacity: 1, x: 0, filter: 'blur(0px)' }}
      exit={{ opacity: 0, x: -12, filter: 'blur(4px)' }}
      transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      className="pointer-events-none fixed inset-y-0 left-0 z-20 hidden md:flex flex-col justify-center items-start pl-[36px] lg:pl-[64px] select-none"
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
        className="pointer-events-auto cursor-pointer text-left whitespace-nowrap transition-opacity duration-200 hover:opacity-75"
      >
        <div className="text-[40px] lg:text-[44px] font-normal leading-[48px] tracking-[-0.025em] tabular-nums text-[var(--text-90)]">
          {weekday}
        </div>
        <div className="text-[40px] lg:text-[44px] font-normal leading-[48px] tracking-[-0.025em] tabular-nums text-[var(--text-90)]">
          {monthDay}
        </div>
        <div className="text-[40px] lg:text-[44px] font-normal leading-[48px] tracking-[-0.025em] tabular-nums text-[var(--text-90)]">
          {timeStr}
        </div>
      </div>
    </motion.div>
  );
};

const HARK_EASE = [0.2, 0.9, 0.3, 1.08] as const;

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
  onStartConversation,
  creatingPanel: controlledCreating,
  onCreatingChange,
  pendingPanelSkeletons = [],
  onCancelSkeleton,
  onWidgetAction,
}) => {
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

  const proactivityCards = (data?.cards || []).filter((c) => c.kind === 'proactivity_card');
  const widgetCards = (data?.cards || []).filter((c) => c.kind === 'widget' && c.presentation);
  const weather = data?.weather;
  const examples =
    data?.createExamples?.examples && data.createExamples.examples.length > 0
      ? data.createExamples.examples
      : HARK_PANEL_EXAMPLES;
  const activeExample = examples[exampleIdx % examples.length];

  useEffect(() => {
    if (!weatherRefreshing) return;
    const t = setTimeout(() => setWeatherRefreshing(false), 1600);
    return () => clearTimeout(t);
  }, [weather, weatherRefreshing]);

  useEffect(() => {
    if (!creating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setCreating(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [creating]);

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
      {!open ? (
        <LiveClockCollapsed key="collapsed-clock" onClick={onExpandHome} />
      ) : (
        <aside
          key="home-rail"
          data-testid="home-rail"
          className="lark-scroll pointer-events-auto fixed top-0 bottom-0 left-0 z-20 w-[340px] lg:w-[360px] xl:w-[420px] max-w-[90vw] overflow-y-auto px-4 pt-[84px] pb-8 border-r border-[var(--stroke-primary)] bg-[var(--rail-scrim)] backdrop-blur-[18px]"
        >
          <div className="flex flex-col gap-3">
            {/* Proactivity Action Cards (plain panel containers with Liquid Glass action controls) */}
            {proactivityCards.map((card) => {
              const p = card.payload as ProactivityCardPayload;
              if (!p) return null;
              const isWorking = card.taskState === 'working' || Boolean(optimisticWorking[card.id]);
              const isDone = !isWorking && card.taskState === 'done';
              const verb = isWorking
                ? p.working?.action || (p.action === 'Fix' ? 'Fixing' : 'Working')
                : isDone
                  ? p.done?.action || 'Done'
                  : p.action;
              const sentence = isWorking
                ? p.working?.sentence || p.sentence
                : isDone
                  ? p.done?.sentence || p.sentence
                  : p.sentence;
              const primaryBtn = p.buttons?.[0];
              const hasLarkMark = /lark/i.test(sentence);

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
                  className="group relative rounded-[24px] border border-[var(--stroke-primary)] bg-[var(--regular-bg)] p-4 backdrop-blur-xl"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 text-[14px] leading-[1.45] text-[var(--text-primary)]">
                      <GlassButton
                        type="button"
                        size="sm"
                        material={isDone ? 'tinted' : 'clear'}
                        className={`mr-2 align-baseline ${
                          isDone ? 'bg-emerald-600/80 text-white' : ''
                        }`}
                        disabled={!primaryBtn || isWorking}
                        icon={
                          isDone ? (
                            <HugeiconsIcon icon={Tick01Icon} />
                          ) : undefined
                        }
                        onClick={runCardAction}
                      >
                        {verb}
                      </GlassButton>
                      {hasLarkMark ? (
                        <>
                          <span>me the</span>
                          <LarkCrescentMark />
                          <span>{sentence.replace(/^me the\s*/i, '')}</span>
                        </>
                      ) : (
                        <span>{sentence}</span>
                      )}
                    </div>

                    {card.placement?.dismissible && (
                      <GlassButton
                        type="button"
                        size="sm"
                        material="clear"
                        className="w-8 !px-0 shrink-0"
                        onClick={() => onDismissCard(card.id)}
                        aria-label="Dismiss card"
                        icon={<HugeiconsIcon icon={Cancel01Icon} />}
                      />
                    )}
                  </div>

                  {p.reason && (
                    <div className="mt-2.5 flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
                      {p.brand?.name === 'GitHub' ? (
                        <HugeiconsIcon icon={GitBranchIcon} className="size-3.5 opacity-75" />
                      ) : (
                        <HugeiconsIcon icon={SparklesIcon} className="size-3.5 opacity-75" />
                      )}
                      <span className="truncate">{p.reason}</span>
                    </div>
                  )}
                </div>
              );
            })}

            {/* Weather Stat Card (GlassCard content tile over imagery/backdrop) */}
            {weather && (
              <GlassCard className="rounded-[24px] p-4" data-testid="home-weather-card">
                <div className="mb-3.5 flex items-center gap-2">
                  <WeatherGlyph code={weather.code} />
                  <span className="text-[14px] font-medium text-[var(--text-primary)]">{weather.place}</span>
                </div>

                <div className="relative grid grid-cols-3 gap-2">
                  <div className="rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-2 flex flex-col justify-between">
                    <div className="text-[12px] text-[var(--text-secondary)] truncate">{weather.condition}</div>
                    <div className="mt-1 text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight">
                      {weather.tempC}°C
                    </div>
                  </div>
                  <div className="rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-2 flex flex-col justify-between">
                    <div className="text-[12px] text-[var(--text-secondary)] truncate">Feels like</div>
                    <div className="mt-1 text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight">
                      {weather.feelsLikeC}°
                    </div>
                  </div>
                  <div className="rounded-[12px] border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-2 flex flex-col justify-between">
                    <div className="text-[12px] text-[var(--text-secondary)] truncate">Sunset</div>
                    <div className="mt-1 text-[17px] font-medium text-[var(--text-primary)] tabular-nums whitespace-nowrap leading-tight pb-0.5">
                      {weather.sunsetTime}
                    </div>
                  </div>
                  {weatherRefreshing && (
                    <div
                      aria-hidden="true"
                      className="hark-shimmer-pulse pointer-events-none absolute inset-0 rounded-[12px]"
                      style={{ backgroundColor: 'var(--text-20)' }}
                    />
                  )}
                </div>

                <div className="mt-3 text-[12px] text-[var(--text-secondary)]">
                  {weather.isApproximate ? 'Based on approximate location.' : 'Updated from live weather feed.'}
                </div>

                <div className="mt-3">
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    className="w-full"
                    icon={<HugeiconsIcon icon={RefreshIcon} />}
                    onClick={handleRetryLocation}
                    data-testid="weather-retry-btn"
                  >
                    {weather.isApproximate ? 'Try again' : 'Refresh location'}
                  </GlassButton>
                </div>
              </GlassCard>
            )}

            {/* Pending Home Panel Skeletons */}
            {pendingPanelSkeletons.map((skel) => (
              <div
                key={skel.id}
                data-testid="home-skeleton-panel"
                aria-label="Your new panel is being built."
                className="group relative rounded-[22px] border border-[var(--stroke-primary)] bg-[var(--regular-bg)] p-4 backdrop-blur-xl flex flex-col justify-between gap-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-[var(--text-secondary)]">
                    {skel.title || 'Building panel…'}
                  </span>
                  {onCancelSkeleton && (
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      className="w-8 !px-0"
                      onClick={() => onCancelSkeleton(skel.id)}
                      aria-label="Cancel panel build"
                      icon={<HugeiconsIcon icon={Cancel01Icon} />}
                    />
                  )}
                </div>
                <div className="space-y-2">
                  <div className="hark-shimmer-pulse h-4 w-3/4 rounded-md bg-[var(--fill-tertiary)]" />
                  <div className="hark-shimmer-pulse h-12 w-full rounded-[12px] bg-[var(--cell-bg)]" />
                </div>
              </div>
            ))}

            {/* Custom Generative UI TSX Widget Panels */}
            {widgetCards.map((card: HomeCard) =>
              card.presentation ? (
                <WidgetCard
                  key={card.id}
                  id={card.id}
                  presentation={card.presentation}
                  updatedAt={card.updatedAt}
                  theme={theme}
                  onAction={(kind, payload) => {
                    if (kind === 'widget_state') {
                      onWidgetAction?.(card.id, kind, payload);
                    } else if (kind === 'open_url' && payload?.url) {
                      window.open(payload.url, '_blank', 'noopener');
                    } else if (payload?.prompt) {
                      onSendPromptToChat(payload.prompt);
                    } else {
                      onWidgetAction?.(card.id, kind, payload);
                    }
                  }}
                  onDismiss={onDismissCard}
                />
              ) : null
            )}

            {/* Start a Conversation (Gemini 4 Live) Card */}
            <GlassCard className="rounded-[24px] p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">
                    Start a Conversation
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Real-time voice · Gemini 4 Live
                  </div>
                </div>
                <GlassButton
                  type="button"
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white shrink-0"
                  icon={<HugeiconsIcon icon={Mic01Icon} />}
                  onClick={() => onStartConversation?.()}
                  data-testid="start-conversation-card"
                >
                  Talk
                </GlassButton>
              </div>
            </GlassCard>

            {/* + Create a new panel */}
            <GlassButton
              type="button"
              size="lg"
              material="clear"
              className="w-full"
              disabled={creating}
              icon={<HugeiconsIcon icon={PlusSignIcon} />}
              onClick={() => setCreating(true)}
              data-testid="create-panel-trigger"
            >
              Create a new panel
            </GlassButton>
          </div>
        </aside>
      )}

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
            animate={{
              y: 0,
              opacity: 1,
              transition: { duration: 0.36, ease: HARK_EASE },
            }}
            exit={{
              y: 'calc(100% + 48px)',
              opacity: 0,
              transition: { duration: 0.24, ease: [0.5, 0, 0.9, 0.4] },
            }}
            className="pointer-events-none fixed bottom-0 left-0 md:left-[340px] lg:left-[360px] xl:left-[420px] right-0 z-40 flex flex-col items-center px-6 pb-8"
          >
            <div className="pointer-events-auto mb-3 rounded-full border border-[var(--stroke-primary)] bg-[var(--regular-solid-bg)] px-3.5 py-1 text-[13px] font-medium text-[var(--text-primary)] tracking-tight shadow-sm backdrop-blur-xl">
              Create a new panel
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSubmitPanel(panelPrompt);
              }}
              className="pointer-events-auto flex w-full max-w-[560px] items-center gap-2"
            >
              <GlassButton
                type="button"
                size="lg"
                material="clear"
                className="w-12 !px-0 shrink-0"
                onClick={() => {
                  const nextIdx = exampleIdx + 1;
                  setExampleIdx(nextIdx);
                  const nextEx = examples[nextIdx % examples.length];
                  if (nextEx) setPanelPrompt(nextEx.text);
                }}
                aria-label="Cycle example panel prompt"
                data-testid="create-panel-cycle-example"
                icon={<HugeiconsIcon icon={RefreshIcon} />}
              />

              <GlassInput
                size="lg"
                autoFocus
                className="flex-1"
                start={<HugeiconsIcon icon={SparklesIcon} />}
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

              <GlassButton
                type="submit"
                size="lg"
                material="tinted"
                className="w-12 !px-0 shrink-0 bg-[#3291FF] text-white"
                disabled={panelBusy || !panelPrompt.trim()}
                data-testid="create-panel-submit"
                aria-label="Create panel"
                icon={<HugeiconsIcon icon={ArrowUp01Icon} />}
              />
            </form>
          </motion.div>
        </React.Fragment>
      )}
    </AnimatePresence>
  );
};
