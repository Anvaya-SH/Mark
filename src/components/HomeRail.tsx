import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import type {
  HomeCard,
  HomeCardsResponse,
  ProactivityCardPayload,
  ResolvedTheme,
} from '@shared/types';
import {
  Cloud,
  CloudFog,
  CloudRain,
  Sun,
  GitBranch,
  Plus,
  X,
  RefreshCw,
  ArrowUp,
  Sparkles,
  Loader2,
  Check,
  AudioLines,
} from 'lucide-react';
import { Squircle } from './Squircle';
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
  if (code >= 61 && code <= 82) return <CloudRain className="h-[18px] w-[18px] text-[var(--text-secondary)]" />;
  if (code === 45 || code === 48) return <CloudFog className="h-[18px] w-[18px] text-[var(--text-secondary)]" />;
  if (code <= 1) return <Sun className="h-[18px] w-[18px] text-[var(--text-secondary)]" />;
  return <Cloud className="h-[18px] w-[18px] text-[var(--text-secondary)]" />;
}

const LarkCrescentMark: React.FC = () => (
  <span className="mx-1.5 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-xs align-text-bottom">
    <svg viewBox="0 0 16 16" className="h-3 w-3 fill-current" aria-hidden="true">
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
      <button
        type="button"
        onClick={onClick}
        data-testid="home-collapsed-clock"
        title="Open Home"
        className="pointer-events-auto cursor-pointer bg-transparent border-0 p-0 text-left whitespace-nowrap transition-opacity duration-200 hover:opacity-75 active:scale-[0.99]"
      >
        <div className="text-[38px] lg:text-[48px] font-normal leading-none tracking-[-0.02em] tabular-nums text-[var(--text-90)] transition-colors duration-1000">
          {weekday}
        </div>
        <div className="text-[38px] lg:text-[48px] font-normal leading-none tracking-[-0.02em] tabular-nums text-[var(--text-90)] transition-colors duration-1000">
          {monthDay}
        </div>
        <div className="text-[38px] lg:text-[48px] font-normal leading-none tracking-[-0.02em] tabular-nums text-[var(--text-90)] transition-colors duration-1000">
          {timeStr}
        </div>
      </button>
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
  const [exampleSpinCount, setExampleSpinCount] = useState(0);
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

  const weatherPanelIdx = proactivityCards.length;
  const skeletonBaseIdx = weatherPanelIdx + (weather ? 1 : 0);
  const widgetBaseIdx = skeletonBaseIdx + pendingPanelSkeletons.length;
  const createPanelIdx = widgetBaseIdx + widgetCards.length;

  return (
    <AnimatePresence initial={false} mode="sync">
      {!open ? (
        <LiveClockCollapsed key="collapsed-clock" onClick={onExpandHome} />
      ) : (
        <motion.aside
          key="home-rail"
          data-testid="home-rail"
          initial={{ opacity: 0, x: -18 }}
          animate={{
            opacity: 1,
            x: 0,
            transition: { duration: 0.22, ease: HARK_EASE },
          }}
          exit={{
            opacity: 0,
            x: -16,
            transition: { duration: 0.16, ease: [0.4, 0, 1, 1] },
          }}
          className="lark-scroll pointer-events-auto fixed top-0 bottom-0 left-0 z-20 w-[340px] lg:w-[360px] xl:w-[420px] max-w-[90vw] overflow-y-auto px-[16px] pt-[84px] pb-8 border-r border-[var(--stroke-primary)] bg-[var(--rail-scrim)] backdrop-blur-[18px]"
        >
          <div className="flex flex-col gap-[12px]">
            {/* Proactivity Action Cards (width 388px on xl, 24px squircle, 94px min-height) */}
            <AnimatePresence initial={false}>
              {proactivityCards.map((card, idx) => {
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

                return (
                  <motion.div
                    key={card.id}
                    layout
                    initial={{ opacity: 0, y: 8 }}
                    animate={{
                      opacity: 1,
                      y: 0,
                      transition: {
                        duration: 0.24,
                        ease: HARK_EASE,
                        delay: idx * 0.035,
                        layout: { duration: 0.24, ease: [0.16, 1, 0.3, 1] },
                      },
                    }}
                    exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.16 } }}
                    className="group relative"
                  >
                    <Squircle
                      radius={24}
                      className={`glass-regular modeT pr-[16px] pl-[22px] hover:bg-[var(--hover-wash)] transition-all duration-[180ms] flex items-center ${
                        isWorking ? 'min-h-[66px] pt-[12px] pb-[13px]' : 'min-h-[94px] pt-[17px] pb-[19px]'
                      }`}
                    >
                      {card.placement?.dismissible && (
                        <motion.button
                          type="button"
                          whileTap={{ scale: 0.9 }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDismissCard(card.id);
                          }}
                          aria-label="Dismiss card"
                          className="absolute top-3 right-3 hidden h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors duration-150 group-hover:flex cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </motion.button>
                      )}

                      <motion.button
                        type="button"
                        whileTap={{ scale: 0.97 }}
                        transition={{ duration: 0.14, ease: HARK_EASE }}
                        onClick={() => {
                          if (!primaryBtn || isWorking) return;
                          if (primaryBtn.type === 'open_url') {
                            window.open(primaryBtn.url, '_blank', 'noopener');
                          } else {
                            setOptimisticWorking((prev) => ({ ...prev, [card.id]: true }));
                            const pAction =
                              primaryBtn.type === 'prompt'
                                ? onTriggerCardAction(card.id, { prompt: primaryBtn.prompt })
                                : onTriggerCardAction(card.id, { task: primaryBtn.task });
                            Promise.resolve(pAction).finally(() => {
                              setOptimisticWorking((prev) => {
                                const next = { ...prev };
                                delete next[card.id];
                                return next;
                              });
                            });
                          }
                        }}
                        className="w-full text-left cursor-pointer"
                        data-testid={`proactivity-card-${card.id}`}
                      >
                        <div className="text-[14px] leading-[1.45] text-[var(--text-primary)]">
                          <span
                            className="mr-2 -ml-1.5 inline-flex min-w-[34px] h-[31px] items-center justify-center gap-1 rounded-[8px] px-2.5 text-[13.5px] font-medium text-[var(--text-primary)] border border-[var(--stroke-primary)] align-baseline transition-all duration-[60ms] group-hover:brightness-110"
                            style={{ backgroundColor: theme === 'light' ? 'rgba(255, 255, 255, 0.92)' : 'var(--badge-bg)' }}
                          >
                            {isWorking && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            {isDone && <Check className="h-3.5 w-3.5 text-emerald-400" />}
                            {verb}
                          </span>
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

                        {p.reason && (
                          <div className="mt-2 flex items-center gap-2 text-[13px] text-[var(--text-secondary)]">
                            {p.brand?.name === 'GitHub' ? (
                              <GitBranch className="h-3.5 w-3.5 opacity-75" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5 opacity-75" />
                            )}
                            <span className="truncate">{p.reason}</span>
                          </div>
                        )}
                      </motion.button>
                    </Squircle>
                  </motion.div>
                );
              })}
            </AnimatePresence>

            {/* Weather Card (height 212-218px, radius 24px, tiles ~68px height) */}
            {weather && (
              <motion.div
                layout
                initial={{ opacity: 0, y: 8 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { duration: 0.24, ease: HARK_EASE, delay: weatherPanelIdx * 0.035 },
                }}
                transition={{ layout: { duration: 0.26, ease: HARK_EASE } }}
              >
                <Squircle radius={24} className="glass-regular modeT min-h-[218px] p-[16px]" data-testid="home-weather-card">
                  <div className="mb-[14px] flex h-[20px] items-center gap-2">
                    <WeatherGlyph code={weather.code} />
                    <span className="text-[14px] font-medium text-[var(--text-primary)]">{weather.place}</span>
                  </div>

                  <div className="relative grid grid-cols-3 gap-[6px]">
                    <div className="h-[68px] rounded-[12px] bg-[var(--cell-bg)] px-[12px] py-[8px] flex flex-col justify-between hover:bg-[var(--hover-wash)] transition-colors duration-150">
                      <div className="text-[12px] text-[var(--text-secondary)] truncate">{weather.condition}</div>
                      <div className="text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight">
                        {weather.tempC}°C
                      </div>
                    </div>
                    <div className="h-[68px] rounded-[12px] bg-[var(--cell-bg)] px-[12px] py-[8px] flex flex-col justify-between hover:bg-[var(--hover-wash)] transition-colors duration-150">
                      <div className="text-[12px] text-[var(--text-secondary)] truncate">Feels like</div>
                      <div className="text-[20px] font-medium tracking-tight text-[var(--text-primary)] tabular-nums leading-tight">
                        {weather.feelsLikeC}°
                      </div>
                    </div>
                    <div className="h-[68px] rounded-[12px] bg-[var(--cell-bg)] px-[12px] py-[8px] flex flex-col justify-between hover:bg-[var(--hover-wash)] transition-colors duration-150">
                      <div className="text-[12px] text-[var(--text-secondary)] truncate">Sunset</div>
                      <div className="text-[17px] font-medium text-[var(--text-primary)] tabular-nums whitespace-nowrap leading-tight pb-0.5">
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

                  <div className="mt-[14px] text-[12px] text-[var(--text-secondary)]">
                    {weather.isApproximate ? 'Based on approximate location.' : 'Updated from live weather feed.'}
                  </div>

                  <motion.button
                    type="button"
                    whileTap={{ scale: 0.97 }}
                    onClick={handleRetryLocation}
                    data-testid="weather-retry-btn"
                    className="mt-[12px] flex h-[34px] w-full items-center justify-center gap-1.5 rounded-[8px] bg-[var(--fill-tertiary)] border border-[var(--stroke-primary)] text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors duration-150 cursor-pointer"
                  >
                    <motion.span
                      animate={weatherRefreshing ? { rotate: 360 } : { rotate: 0 }}
                      transition={
                        weatherRefreshing
                          ? { duration: 0.9, repeat: Infinity, ease: 'linear' }
                          : { duration: 0.2 }
                      }
                      className="inline-flex items-center justify-center"
                    >
                      <RefreshCw className="h-3.5 w-3.5 opacity-75" />
                    </motion.span>
                    <span>{weather.isApproximate ? 'Try again' : 'Refresh location'}</span>
                  </motion.button>
                </Squircle>
              </motion.div>
            )}

            {/* Pending Home Panel Skeletons (right below Weather) */}
            <AnimatePresence initial={false}>
              {pendingPanelSkeletons.map((skel, sIdx) => (
                <motion.div
                  key={skel.id}
                  layout
                  initial={{ opacity: 0, y: 8, scale: 0.98 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    scale: 1,
                    transition: { duration: 0.26, ease: HARK_EASE, delay: sIdx * 0.04 },
                  }}
                  exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.16 } }}
                  className="group relative"
                >
                  <Squircle
                    radius={22}
                    data-testid="home-skeleton-panel"
                    aria-label="Your new panel is being built."
                    className="glass-regular modeT h-[160px] w-full p-4 flex flex-col justify-between"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-secondary)]" />
                        <span className="text-[13px] font-medium text-[var(--text-secondary)]">
                          {skel.title || 'Building panel…'}
                        </span>
                      </div>
                      {onCancelSkeleton && (
                        <button
                          type="button"
                          onClick={() => onCancelSkeleton(skel.id)}
                          aria-label="Cancel panel build"
                          className="hidden group-hover:flex h-6 w-6 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                    <div className="space-y-2.5">
                      <div className="hark-shimmer-pulse h-4 w-3/4 rounded-md bg-[var(--fill-tertiary)]" />
                      <div className="hark-shimmer-pulse h-12 w-full rounded-[12px] bg-[var(--cell-bg)]" />
                      <div className="hark-shimmer-pulse h-3 w-1/2 rounded-md bg-[var(--fill-tertiary)]" />
                    </div>
                  </Squircle>
                </motion.div>
              ))}
            </AnimatePresence>

            {/* Custom Generative UI TSX Widget Panels */}
            {widgetCards.map((card: HomeCard, wIdx) =>
              card.presentation ? (
                <motion.div
                  key={card.id}
                  layout
                  initial={{ opacity: 0, y: 8 }}
                  animate={{
                    opacity: 1,
                    y: 0,
                    transition: { duration: 0.24, ease: HARK_EASE, delay: (widgetBaseIdx + wIdx) * 0.035 },
                  }}
                >
                  <WidgetCard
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
                </motion.div>
              ) : null
            )}

            {/* Start a Conversation (Gemini 4 Live) Card */}
            <motion.div
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{
                opacity: 1,
                y: 0,
                transition: { duration: 0.24, ease: HARK_EASE, delay: createPanelIdx * 0.035 },
              }}
            >
              <Squircle radius={24} className="glass-regular modeT">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.97 }}
                  onClick={() => onStartConversation?.()}
                  data-testid="start-conversation-card"
                  className="flex w-full items-center gap-3.5 px-4 py-3.5 text-left hover:bg-[var(--hover-wash)] transition-colors duration-150 cursor-pointer"
                >
                  <div className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[var(--fill-tertiary)] border border-[var(--stroke-secondary)]">
                    <motion.span
                      aria-hidden="true"
                      animate={{ scale: [1, 1.28, 1], opacity: [0.35, 0.08, 0.35] }}
                      transition={{ duration: 2.2, repeat: Infinity, ease: 'easeInOut' }}
                      className="absolute inset-0 rounded-full bg-[var(--text-primary)]"
                    />
                    <AudioLines className="relative h-4.5 w-4.5 text-[var(--text-primary)]" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="text-[14px] font-medium text-[var(--text-primary)]">Start a Conversation</div>
                    <div className="text-[12px] text-[var(--text-secondary)]">Talk in real time · Gemini 4 Live</div>
                  </div>
                </motion.button>
              </Squircle>
            </motion.div>

            {/* + Create a new panel (exact height 48px, radius 24px, dims to opacity 0.35 while creating) */}
            <motion.div
              layout
              initial={{ opacity: 0, y: 8 }}
              animate={{
                opacity: creating ? 0.35 : 1,
                y: 0,
                transition: { duration: 0.24, ease: HARK_EASE, delay: (createPanelIdx + 1) * 0.035 },
              }}
            >
              <Squircle radius={24} className="glass-regular modeT">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.985 }}
                  onClick={() => setCreating(true)}
                  data-testid="create-panel-trigger"
                  className="flex h-[48px] w-full items-center justify-center gap-2 px-4 text-[14px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors duration-150 cursor-pointer"
                >
                  <Plus className="h-[16px] w-[16px] opacity-85" />
                  <span>Create a new panel</span>
                </motion.button>
              </Squircle>
            </motion.div>
          </div>
        </motion.aside>
      )}

      {/* Hark-style centered bottom capsule bar over the right Chat stage */}
      {creating && (
        <React.Fragment key="create-panel-stage">
          {/* Click-away dismiss layer over the right Chat stage */}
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
              transition: { duration: 0.52, ease: [0.2, 0.9, 0.25, 1.1] },
            }}
            exit={{
              y: 'calc(100% + 48px)',
              opacity: 0,
              transition: { duration: 0.38, ease: [0.5, 0, 0.9, 0.4] },
            }}
            className="pointer-events-none fixed bottom-0 left-0 md:left-[340px] lg:left-[360px] xl:left-[420px] right-0 z-40 flex flex-col items-center px-6 pb-8"
          >
            <div className="pointer-events-auto mb-3 glass-regular modeT rounded-full border border-[var(--stroke-primary)] px-3.5 py-1 text-[13px] font-medium text-[var(--text-primary)] tracking-tight shadow-sm">
              Create a new panel
            </div>

            <div className="pointer-events-auto flex w-full max-w-[560px] items-center justify-center gap-2.5">
              {/* [↻] 50x50 multi-turn spin button cycling -360deg per click */}
              <motion.button
                type="button"
                animate={{ rotate: exampleSpinCount * -360 }}
                transition={{ type: 'spring', stiffness: 260, damping: 16 }}
                whileTap={{ scale: 0.93 }}
                onClick={() => {
                  const nextIdx = exampleIdx + 1;
                  setExampleIdx(nextIdx);
                  setExampleSpinCount((c) => c + 1);
                  const nextEx = examples[nextIdx % examples.length];
                  if (nextEx) setPanelPrompt(nextEx.text);
                }}
                aria-label="Cycle example panel prompt"
                data-testid="create-panel-cycle-example"
                className="glass-solid modeT flex h-[50px] w-[50px] shrink-0 items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] transition-colors duration-150 cursor-pointer shadow-lg"
              >
                <RefreshCw className="h-[18px] w-[18px]" />
              </motion.button>

              {/* Capsule input pill */}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleSubmitPanel(panelPrompt);
                }}
                className="glass-solid modeT flex h-[50px] flex-1 items-center gap-2.5 rounded-full border border-[var(--stroke-primary)] pl-4 pr-2 shadow-xl"
              >
                <Sparkles className="h-4 w-4 shrink-0 text-[var(--text-secondary)]" />
                <input
                  type="text"
                  autoFocus
                  value={panelPrompt}
                  onChange={(e) => setPanelPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setCreating(false);
                    }
                  }}
                  placeholder={activeExample ? activeExample.text : 'What should this panel show?'}
                  data-testid="create-panel-input"
                  className="w-full bg-transparent text-[14.5px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
                />
                <motion.button
                  type="submit"
                  whileTap={{ scale: 0.92 }}
                  disabled={panelBusy || !panelPrompt.trim()}
                  data-testid="create-panel-submit"
                  className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)] disabled:opacity-35 cursor-pointer transition-opacity duration-150"
                >
                  {panelBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowUp className="h-4 w-4" />}
                </motion.button>
              </form>
            </div>
          </motion.div>
        </React.Fragment>
      )}
    </AnimatePresence>
  );
};
