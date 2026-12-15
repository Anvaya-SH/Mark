import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BillingSummary,
  ComputerUseLogEntry,
  ComputerUseMode,
  ComputerUseStatus,
  ConnectorItem,
  ConversationSummaryItem,
  DailyMemoryExtractResult,
  HandoffBatchResult,
  HandoffRunEntry,
  MarkCoreStatus,
  MemoryItem,
  MicroVmExecResult,
  ScheduledTaskItem,
  SpecialtyItem,
  ThemePreference,
  UserPreferences,
  VaultSecretItem,
  WalletCardData,
} from '@shared/types';
import { HugeiconsIcon } from '@hugeicons/react';
import { loadNotifyPrefs, saveNotifyPrefs, requestBrowserNotificationPermission, type NotifyPrefs } from '../lib/notify';
import {
  Activity01Icon,
  ArrowUpRight01Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  CpuIcon,
  CreditCardIcon,
  Globe02Icon,
  Key01Icon,
  Layers01Icon,
  LockIcon,
  PlayIcon,
  ZapIcon,
} from '@hugeicons/core-free-icons';
import {
  MarkBackIcon,
  MarkCameraIcon,
  MarkClockIcon,
  MarkCloseIcon,
  MarkDataIcon,
  MarkDeleteIcon,
  MarkDownloadIcon,
  MarkForwardChevronIcon,
  MarkInfoIcon,
  MarkPlugIcon,
  MarkPlusIcon,
  MarkRefreshIcon,
  MarkSearchIcon,
  MarkSecurityIcon,
  MarkSparkleIcon,
  MarkThemeIcon,
  MarkUserIcon,
} from './MarkIcons';
import { TOKENHARBOR_PROVIDER_PRESET } from '@shared/types';
import { fixedWallpaperTheme } from '@shared/wallpaper';
import { api, type SpotifyStatus } from '../lib/api';
import { setPerfTier, usePerf } from '../lib/perf';
import { HostControlConfirmModal } from './ComputerUseModal';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from './ui/fields';
import { ActionButton } from './ui/Button';
import { Badge } from './ui/Button';
import { Button } from './ui/Button';
import { ButtonGroup, ButtonGroupItem } from './ui/Button';
import { Card } from './ui/overlays';
import { DateReel } from './ui/fields';
import { Input } from './ui/fields';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from './ui/overlays';
import { Select } from './ui/fields';
import { SlideToConfirm } from './ui/fields';
import { Tabs } from './ui/fields';
import { toast } from './ui/overlays';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from './ui/overlays';
import { Checkbox } from './ui/fields';
import { RangeSlider } from './ui/fields';
import { Switch } from './ui/fields';

export type SettingsSection =
  | 'hub'
  | 'profile'
  | 'scheduled-tasks'
  | 'connected-accounts'
  | 'wallet'
  | 'memory'
  | 'api-keys'
  | 'computer-use'
  | 'soul'
  | 'theme'
  | 'data'
  | 'security'
  | 'plans';

interface SettingsViewProps {
  section: SettingsSection;
  onNavigate: (s: SettingsSection) => void;
  onClose: () => void;
  preferences: UserPreferences;
  billing: BillingSummary;
  wallet: WalletCardData;
  connectors: ConnectorItem[];
  scheduledTasks: ScheduledTaskItem[];
  memories: MemoryItem[];
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
  onSwitchPlan: (plan: 'pro' | 'pro2' | 'pro3', mult?: '1x' | '10x' | '20x') => Promise<void>;
  onToggleConnector: (id: string, connected: boolean) => Promise<void>;
  onCreateScheduledTask: (p: { name: string; prompt: string; scheduleDescribe?: string }) => Promise<void>;
  onToggleScheduledTask: (id: string, enabled: boolean) => Promise<void>;
  onRunScheduledTask: (id: string) => Promise<boolean>;
  onUpdateWallet: (patch: Partial<WalletCardData>) => Promise<void>;
  onTopupWallet: (dollars: number) => Promise<void>;
  onRedeemRewards: () => Promise<void>;
  onCreateMemory: (content: string, scope: MemoryItem['scope']) => Promise<void>;
  onUpdateMemory: (id: string, patch: Partial<MemoryItem>) => Promise<void>;
  onDeleteMemory: (id: string) => Promise<void>;
}

const SettingsRow: React.FC<{
  icon: React.ReactNode;
  title: string;
  subtitle?: string;
  trailing?: React.ReactNode;
  testId?: string;
  onClick?: () => void;
}> = ({ icon, title, subtitle, trailing, testId, onClick }) => (
  <div
    role={onClick ? 'button' : undefined}
    tabIndex={onClick ? 0 : undefined}
    onClick={onClick}
    onKeyDown={
      onClick
        ? (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onClick();
            }
          }
        : undefined
    }
    data-testid={testId}
    className={`flex min-h-14 w-full items-center justify-between gap-3 px-5 py-2 text-left transition-colors ${
      onClick ? 'hover:bg-[var(--hover-wash)] cursor-pointer' : 'cursor-default'
    }`}
  >
    <div className="flex min-w-0 flex-1 items-center gap-3">
      <span className="flex size-5 shrink-0 items-center justify-center text-[var(--text-80)]">
        {icon}
      </span>
      <div className="min-w-0">
        <div className="text-[15px] leading-5 font-medium text-[var(--text-primary)]">{title}</div>
        {subtitle && <div className="truncate text-[12px] leading-[17px] text-[var(--text-60)]" title={subtitle}>{subtitle}</div>}
      </div>
    </div>
    <div className="flex items-center gap-2 shrink-0 text-[var(--text-secondary)]">
      {trailing}
      {onClick && !trailing && <MarkForwardChevronIcon className="size-4 opacity-60" />}
    </div>
  </div>
);

const ConnectorBrandIcon: React.FC<{ name: string; domain: string; color: string }> = ({
  name,
  domain,
  color,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  return (
    <span
      className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--stroke-secondary)]"
      style={{ backgroundColor: imgFailed ? color : 'var(--cell-bg)' }}
    >
      {!imgFailed && domain ? (
        <img
          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`}
          alt={name}
          onError={() => setImgFailed(true)}
          className="size-5 rounded-sm object-contain"
        />
      ) : (
        <span className="text-[13px] font-semibold text-white">{name.charAt(0).toUpperCase()}</span>
      )}
    </span>
  );
};

export interface VibeTrait {
  label: string;
  level: string;
}

const VIBE_SCORE_TRAITS: Array<[string, string]> = [
  ['formality', 'Formality'],
  ['brevity', 'Brevity'],
  ['humor', 'Humour'],
  ['directness', 'Directness'],
  ['emojiTolerance', 'Emoji tolerance'],
  ['technicalDepth', 'Technical depth'],
];

function vibeTraitText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function vibeTraitLevel(value: unknown): string {
  if (typeof value === 'string') return value.trim().slice(0, 40);
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 && value <= 1 ? String(Math.round(value * 100)) + '%' : String(value).slice(0, 40);
  }
  return '';
}

function prettifyVibeKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  const lowered = spaced.toLowerCase();
  return lowered ? lowered.charAt(0).toUpperCase() + lowered.slice(1) : key;
}

// Level thresholds mirror vibeLevelForScore in server/vibeProfile.ts.
function vibeLevelFromScore(score: number): string {
  if (score < 0.2) return 'very low';
  if (score < 0.4) return 'low';
  if (score < 0.6) return 'moderate';
  if (score < 0.8) return 'high';
  return 'very high';
}

function vibeTraitFromRecord(rec: Record<string, unknown>): VibeTrait | null {
  const fromKey = rec.label === undefined && rec.title === undefined && rec.name === undefined;
  let label = vibeTraitText(rec.label ?? rec.title ?? rec.name ?? rec.key, 80);
  if (fromKey && label) label = prettifyVibeKey(label);
  const level = vibeTraitLevel(rec.level ?? rec.value);
  if (!label || !level) return null;
  return { label, level };
}

function dedupeVibeTraits(traits: VibeTrait[]): VibeTrait[] {
  const seen = new Set<string>();
  const out: VibeTrait[] = [];
  for (const trait of traits) {
    const key = trait.label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trait);
    if (out.length >= 12) break;
  }
  return out;
}

function asVibeRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * Vibe snapshot -> trait chips. Only label/level-style fields are ever read
 * (traits list, labels map, or numeric scores); every other field is ignored,
 * so nothing derived from message text can reach the Settings UI.
 * Returns [] for absent/empty shapes (caller shows the honest empty state).
 */
export function normalizeVibeTraits(raw: unknown): VibeTrait[] {
  if (Array.isArray(raw)) {
    const traits: VibeTrait[] = [];
    for (const item of raw) {
      if (typeof item === 'string') {
        const match = item.match(/^([^:—]{1,80})[:—]\s*(.{1,40})$/);
        if (match) traits.push({ label: match[1].trim(), level: match[2].trim() });
        continue;
      }
      const rec = asVibeRecord(item);
      const trait = rec ? vibeTraitFromRecord(rec) : null;
      if (trait) traits.push(trait);
    }
    return dedupeVibeTraits(traits);
  }
  const root = asVibeRecord(raw);
  if (!root) return [];
  const candidate =
    asVibeRecord(root.profile) ?? asVibeRecord(root.snapshot) ?? asVibeRecord(root.vibeProfile) ?? asVibeRecord(root.data) ?? root;
  const noEvidence = typeof candidate.confidence === 'number' && candidate.confidence <= 0;
  for (const src of [candidate, root]) {
    const list = src.traits ?? src.items;
    if (Array.isArray(list)) {
      const traits = normalizeVibeTraits(list);
      if (traits.length > 0) return traits;
    }
  }
  if (noEvidence) return [];
  const labels = asVibeRecord(candidate.labels) ?? asVibeRecord(root.labels);
  if (labels) {
    const traits: VibeTrait[] = [];
    for (const [key, value] of Object.entries(labels)) {
      const level = vibeTraitLevel(value);
      if (level) traits.push({ label: prettifyVibeKey(key), level });
    }
    if (traits.length > 0) return dedupeVibeTraits(traits);
  }
  const scored: VibeTrait[] = [];
  for (const [key, label] of VIBE_SCORE_TRAITS) {
    const value = candidate[key] ?? root[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      const clamped = Math.min(1, Math.max(0, value));
      scored.push({ label, level: vibeLevelFromScore(clamped) });
    }
  }
  if (scored.length > 0) return dedupeVibeTraits(scored);
  const signals = candidate.signals ?? root.signals;
  if (Array.isArray(signals)) {
    const traits: VibeTrait[] = [];
    for (const item of signals) {
      const rec = asVibeRecord(item);
      const trait = rec ? vibeTraitFromRecord(rec) : null;
      if (trait) traits.push(trait);
    }
    return dedupeVibeTraits(traits);
  }
  return [];
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  section,
  onNavigate,
  onClose,
  preferences,
  billing,
  wallet,
  connectors,
  scheduledTasks,
  memories,
  onUpdatePreferences,
  onSwitchPlan,
  onToggleConnector,
  onCreateScheduledTask,
  onToggleScheduledTask,
  onRunScheduledTask,
  onUpdateWallet,
  onTopupWallet,
  onRedeemRewards,
  onCreateMemory,
  onUpdateMemory,
  onDeleteMemory,
}) => {
  const perfProfile = usePerf();
  const fixedAppearance = fixedWallpaperTheme(preferences.wallpaperMode);
  const appearance = fixedAppearance ?? preferences.theme;
  const liveSky = preferences.wallpaperMode === 'sky' || preferences.wallpaperMode === 'sky-night';
  const [pendingSolarHour, setPendingSolarHour] = useState<number | null>();
  const solarHour = pendingSolarHour === undefined ? preferences.skySimHour : pendingSolarHour;
  const solarSave = useRef(Promise.resolve());
  const latestSolarSave = useRef(0);

  const saveSolarPreview = (hour: number | null, resetWeather = false) => {
    if (!resetWeather && hour === solarHour) return;
    setPendingSolarHour(hour);
    const request = ++latestSolarSave.current;
    // Reflect the native range input immediately; save only the latest
    // queued position so a slower response cannot undo a later adjustment.
    solarSave.current = solarSave.current.then(async () => {
      if (!resetWeather && request !== latestSolarSave.current) return;
      try {
        await onUpdatePreferences({
          skySimHour: hour,
          ...(resetWeather ? { skySimWmoCode: null, skySimCloud: null } : {}),
        });
      } catch {
        if (request === latestSolarSave.current) toast.error('Could not update the sky preview.');
      } finally {
        if (request === latestSolarSave.current) setPendingSolarHour(undefined);
      }
    });
  };
  const [accountQuery, setAccountQuery] = useState('');
  const [connectorsTab, setConnectorsTab] = useState<'connected' | 'suggested'>(
    connectors.some((c) => c.connected) ? 'connected' : 'suggested'
  );
  const [spotifyStatus, setSpotifyStatus] = useState<SpotifyStatus | null>(null);
  const [spotifyLoading, setSpotifyLoading] = useState(false);
  const [spotifyBusy, setSpotifyBusy] = useState(false);
  const [spotifyError, setSpotifyError] = useState('');

  const spotifyRefreshInFlight = useRef(false);
  const spotifyBusyRef = useRef(false);
  const spotifyStatusSeq = useRef(0);
  const refreshSpotifyStatus = useCallback(async () => {
    if (spotifyRefreshInFlight.current || spotifyBusyRef.current) return null;
    const seq = ++spotifyStatusSeq.current;
    spotifyRefreshInFlight.current = true;
    setSpotifyLoading(true);
    try {
      const res = await api.getSpotifyStatus();
      if (seq !== spotifyStatusSeq.current) return null;
      setSpotifyStatus(res);
      setSpotifyError(res.error ?? '');
      return res;
    } catch (err) {
      if (seq !== spotifyStatusSeq.current) return null;
      setSpotifyError(err instanceof Error ? err.message : 'Could not check Spotify desktop.');
      return null;
    } finally {
      spotifyRefreshInFlight.current = false;
      setSpotifyLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section !== 'connected-accounts' && section !== 'hub') return;
    void refreshSpotifyStatus();
  }, [section, refreshSpotifyStatus]);

  // Recheck silently on return (e.g. after launching Spotify desktop and
  // alt-tabbing back) so an unavailable row recovers without navigating away.
  useEffect(() => {
    if (section !== 'connected-accounts' && section !== 'hub') return;
    const recheck = () => {
      if (spotifyBusyRef.current) return;
      if (document.visibilityState === 'visible') void refreshSpotifyStatus();
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [section, refreshSpotifyStatus]);

  const handleSpotifyConnect = async () => {
    if (spotifyBusyRef.current) return;
    const seq = ++spotifyStatusSeq.current;
    spotifyBusyRef.current = true;
    setSpotifyBusy(true);
    setSpotifyError('');
    try {
      const res = await api.connectSpotify();
      if (seq !== spotifyStatusSeq.current) return;
      setSpotifyStatus(res);
      if (res.error) {
        setSpotifyError(res.error);
      } else if (res.connected) {
        toast.success('Spotify desktop connected');
      }
    } catch (err) {
      if (seq !== spotifyStatusSeq.current) return;
      setSpotifyError(err instanceof Error ? err.message : 'Could not connect Spotify desktop.');
      try {
        const recheckSeq = ++spotifyStatusSeq.current;
        const fresh = await api.getSpotifyStatus();
        if (recheckSeq === spotifyStatusSeq.current) setSpotifyStatus(fresh);
      } catch {
        // Keep the action error and last known status if the recheck fails.
      }
    } finally {
      spotifyBusyRef.current = false;
      setSpotifyBusy(false);
    }
  };

  const handleSpotifyDisconnect = async () => {
    if (spotifyBusyRef.current) return;
    const seq = ++spotifyStatusSeq.current;
    spotifyBusyRef.current = true;
    setSpotifyBusy(true);
    setSpotifyError('');
    try {
      const res = await api.disconnectSpotify();
      if (seq !== spotifyStatusSeq.current) return;
      setSpotifyStatus(res);
      if (res.error) {
        setSpotifyError(res.error);
      } else if (!res.connected) {
        toast.success('Spotify disconnected');
      }
    } catch (err) {
      if (seq !== spotifyStatusSeq.current) return;
      setSpotifyError(err instanceof Error ? err.message : 'Could not disconnect Spotify desktop.');
      try {
        const recheckSeq = ++spotifyStatusSeq.current;
        const fresh = await api.getSpotifyStatus();
        if (recheckSeq === spotifyStatusSeq.current) setSpotifyStatus(fresh);
      } catch {
        // Keep the action error and last known status if the recheck fails.
      }
    } finally {
      spotifyBusyRef.current = false;
      setSpotifyBusy(false);
    }
  };
  const [newTaskName, setNewTaskName] = useState('');
  const [newTaskPrompt, setNewTaskPrompt] = useState('');
  const [newTaskSchedule, setNewTaskSchedule] = useState('Every day at 9:00 AM');
  const [newTaskTime, setNewTaskTime] = useState<string | null>('09:00');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [newMemoryText, setNewMemoryText] = useState('');
  const [pro3Mult, setPro3Mult] = useState<'10x' | '20x'>(billing.multiplier === '20x' ? '20x' : '10x');
  const [agyStatus, setAgyStatus] = useState<{
    authenticated: boolean;
    models: { id: string; label: string }[];
    oauth?: {
      connected?: boolean;
      email?: string | null;
      projectId?: string | null;
      method?: string;
    };
  } | null>(null);
  const [oauthTokenInput, setOauthTokenInput] = useState('');
  const [showOauthImport, setShowOauthImport] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthError, setOauthError] = useState('');
  const [markEngineStatus, setMarkEngineStatus] = useState<MarkCoreStatus | null>(null);
  const [extractingMemories, setExtractingMemories] = useState(false);
  const [dailyExtractResult, setDailyExtractResult] = useState<DailyMemoryExtractResult | null>(null);
  const [memoryError, setMemoryError] = useState('');
  const [sessions, setSessions] = useState<ConversationSummaryItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [profileLines, setProfileLines] = useState<string[]>([]);
  const [consolidating, setConsolidating] = useState(false);
  const [dreamLast, setDreamLast] = useState<{ id: string; ranAt: string; applied?: { memories: number; panels: number; followups: number; briefing: number } } | null>(null);
  const [dreamRuns, setDreamRuns] = useState<{ id: string; ranAt: string; trigger?: string; applied?: { memories?: number; panels?: number; followups?: number; briefing?: number } }[]>([]);
  const [dreamRunning, setDreamRunning] = useState(false);
  const [dreamError, setDreamError] = useState('');
  const [autonomyEnabled, setAutonomyEnabled] = useState(true);
  const [vibeEnabled, setVibeEnabled] = useState(true);
  const [vibeTraits, setVibeTraits] = useState<VibeTrait[]>([]);
  const [vibeClearing, setVibeClearing] = useState(false);
  // Defensive: the snapshot method is wired centrally later; absent => empty state.
  const loadVibeTraits = useCallback(async (isActive: () => boolean = () => true) => {
    try {
      const res = await (api as any).getVibeProfileSnapshot?.();
      if (isActive()) setVibeTraits(normalizeVibeTraits(res));
    } catch {
      if (isActive()) setVibeTraits([]);
    }
  }, []);
  const [notifyPrefs, setNotifyPrefs] = useState<NotifyPrefs>(() => loadNotifyPrefs());
  const [recallQuery, setRecallQuery] = useState('');
  const [recallLoading, setRecallLoading] = useState(false);
  const [recallResults, setRecallResults] = useState<
    Array<{
      conversationId: string;
      title: string;
      precis: string;
      bullets?: string[];
      updatedAt: string;
      matchedMessages: Array<{ id: string; role: string; content: string; createdAt: string }>;
    }>
  >([]);

  // Controlled local states for Profile / Soul / API Keys / Security fields
  const [profileName, setProfileName] = useState(preferences.name);
  const [profileHonorific, setProfileHonorific] = useState(preferences.preferredHonorific);
  const [profileLocation, setProfileLocation] = useState(preferences.location);
  const [soulText, setSoulText] = useState(preferences.soulPrompt);
  const [modelInput, setModelInput] = useState(preferences.activeModel);
  const [liveModelInput, setLiveModelInput] = useState(preferences.liveModel || 'gemini-3.8-live');
  const [pinInput, setPinInput] = useState(preferences.projectLockPin || '1234');
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Record<string, string>>({
    groq: preferences.apiKeys.groq || '',
    gemini: preferences.apiKeys.gemini || '',
    openai: preferences.apiKeys.openai || '',
    anthropic: preferences.apiKeys.anthropic || '',
    custom: preferences.apiKeys.custom || '',
  });
  const [customProviderDraft, setCustomProviderDraft] = useState({
    name: preferences.customProvider?.name || TOKENHARBOR_PROVIDER_PRESET.name,
    baseUrl: preferences.customProvider?.baseUrl || TOKENHARBOR_PROVIDER_PRESET.baseUrl,
    keyEnv: preferences.customProvider?.keyEnv || TOKENHARBOR_PROVIDER_PRESET.keyEnv,
    model: preferences.customProvider?.model || TOKENHARBOR_PROVIDER_PRESET.model,
  });
  const [customProviderStatus, setCustomProviderStatus] = useState<Awaited<ReturnType<typeof api.getCustomProviderStatus>> | null>(null);
  const [customProviderTestBusy, setCustomProviderTestBusy] = useState(false);
  const [customProviderTestResult, setCustomProviderTestResult] = useState('');
  const [customProviderTestError, setCustomProviderTestError] = useState('');

  // Computer Use, Browser & Micro-VM state
  const [computerUseStatus, setComputerUseStatus] = useState<ComputerUseStatus | null>(null);
  const [computerUseLogs, setComputerUseLogs] = useState<ComputerUseLogEntry[]>([]);
  const [vmScreenshot, setVmScreenshot] = useState<string | null>(null);
  const [vmExecCmd, setVmExecCmd] = useState('uname -a && google-chrome --version');
  const [vmExecResult, setVmExecResult] = useState<MicroVmExecResult | null>(null);
  const [vmBusy, setVmBusy] = useState(false);
  const [cdpUrlInput, setCdpUrlInput] = useState(preferences.connectedBrowserCdpUrl || 'http://127.0.0.1:9222');
  const browserEngine = preferences.browserEngine ?? 'mark';
  const isMarkBrowserEngine = browserEngine === 'mark';
  const [browserBusy, setBrowserBusy] = useState(false);
  const [zenSyncBusy, setZenSyncBusy] = useState(false);
  const [zenSyncedCount, setZenSyncedCount] = useState<number | null>(null);
  const [hostConfirmOpen, setHostConfirmOpen] = useState(false);
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const [computerUseError, setComputerUseError] = useState('');

  // Vault Secrets & Saved Cards (Wallet)
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretItem[]>([]);
  const [vaultKeyStorage, setVaultKeyStorage] = useState<{ storage: string; secretToolAvailable: boolean } | null>(null);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [vaultLabel, setVaultLabel] = useState('');
  const [vaultDomain, setVaultDomain] = useState('');
  const [vaultKind, setVaultKind] = useState<VaultSecretItem['kind']>('login');
  const [vaultLoginId, setVaultLoginId] = useState('');
  const [vaultValue, setVaultValue] = useState('');
  const [vaultTotp, setVaultTotp] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [vaultError, setVaultError] = useState('');

  // Handoff² & Specialties
  const [handoffRuns, setHandoffRuns] = useState<HandoffRunEntry[]>([]);
  const [specialties, setSpecialties] = useState<SpecialtyItem[]>([]);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [lastHandoffResult, setLastHandoffResult] = useState<HandoffBatchResult | null>(null);

  useEffect(() => {
    setProfileName(preferences.name);
    setProfileHonorific(preferences.preferredHonorific);
    setProfileLocation(preferences.location);
    setSoulText(preferences.soulPrompt);
    setModelInput(preferences.activeModel);
    setLiveModelInput(preferences.liveModel || 'gemini-3.8-live');
    setPinInput(preferences.projectLockPin || '1234');
    if (preferences.connectedBrowserCdpUrl) {
      setCdpUrlInput(preferences.connectedBrowserCdpUrl);
    }
  }, [preferences]);

  useEffect(() => {
    if (section !== 'memory') return;
    let active = true;
    setSessionsLoading(true);
    api
      .listConversations()
      .then((res) => {
        if (active) setSessions(res.conversations || []);
      })
      .catch(() => {
        if (active) setSessions([]);
      })
      .finally(() => {
        if (active) setSessionsLoading(false);
      });
    api
      .getMemoryProfile()
      .then((res) => {
        if (active) setProfileLines(res.lines || []);
      })
      .catch(() => {
        if (active) setProfileLines([]);
      });
    api
      .getDreamLast()
      .then((res) => {
        if (active) setDreamLast(res.run || null);
      })
      .catch(() => {});
    api
      .getDreamRuns(5)
      .then((res) => {
        if (active) setDreamRuns(res.runs || []);
      })
      .catch(() => {});
    api
      .getAutonomySettings()
      .then((res) => {
        if (active) setAutonomyEnabled(res.settings?.dream?.enabled ?? true);
        if (active) setVibeEnabled(res.settings?.vibeEnabled ?? true);
      })
      .catch(() => {});
    void loadVibeTraits(() => active);
    return () => {
      active = false;
    };
  }, [section, loadVibeTraits]);

  const runRecall = useCallback(async () => {
    const q = recallQuery.trim();
    if (!q) {
      setRecallResults([]);
      return;
    }
    setRecallLoading(true);
    try {
      const res = await api.recallSessions({ query: q, limit: 4 });
      setRecallResults(res.sessions || []);
    } catch {
      setRecallResults([]);
    } finally {
      setRecallLoading(false);
    }
  }, [recallQuery]);

  useEffect(() => {
    if (section !== 'api-keys') return;
    const loadAgy = () => {
      fetch('/api/antigravity/status')
        .then((r) => r.json())
        .then((d) => setAgyStatus(d))
        .catch(() => setAgyStatus({ authenticated: false, models: [] }));
    };
    loadAgy();
    api.getCustomProviderStatus().then((d) => setCustomProviderStatus(d)).catch(() => {});

    let active = true;
    const pollMarkCore = () => {
      api
        .getMarkEngineStatus()
        .then((d) => {
          if (active) setMarkEngineStatus(d);
        })
        .catch(() => {
          if (active) {
            setMarkEngineStatus({
              engine: 'mark-core',
              vendor: 'Anvaya.sh',
              available: false,
              headless: true,
              error: 'Engine unreachable',
            });
          }
        });
    };
    pollMarkCore();
    const timer = setInterval(() => {
      pollMarkCore();
      if (active) loadAgy();
    }, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [section]);

  const refreshVault = useCallback(async () => {
    setVaultLoading(true);
    try {
      const res = await api.getVaultSecrets();
      setVaultSecrets(res.secrets || []);
      setVaultKeyStorage(res.keyStorage || null);
      setVaultError('');
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : 'Unable to load vault secrets');
    } finally {
      setVaultLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section !== 'wallet') return;
    void refreshVault();
  }, [section, refreshVault]);

  const refreshComputerUse = useCallback(async () => {
    try {
      const [statusRes, logsRes, runsRes, specRes] = await Promise.all([
        api.getComputerUseStatus(),
        api.getComputerUseLogs(25),
        api.getHandoffRuns(15).catch(() => ({ runs: [] as HandoffRunEntry[] })),
        api.getSpecialties().catch(() => ({ specialties: [] as SpecialtyItem[] })),
      ]);
      setComputerUseStatus(statusRes);
      setComputerUseLogs(logsRes.logs || []);
      setHandoffRuns(runsRes.runs || []);
      setSpecialties(specRes.specialties || []);
      if (statusRes.microvm?.lastScreenshotBase64) {
        setVmScreenshot(statusRes.microvm.lastScreenshotBase64);
      }
      setComputerUseError('');
    } catch (err) {
      setComputerUseError(err instanceof Error ? err.message : 'Failed to load computer-use status');
    }
  }, []);

  useEffect(() => {
    if (section !== 'computer-use') return;
    void refreshComputerUse();
    const timer = setInterval(() => {
      void refreshComputerUse();
    }, 5000);
    return () => clearInterval(timer);
  }, [section, refreshComputerUse]);

  const displayedMemories = useMemo(() => {
    if (!dailyExtractResult?.memories?.length) return memories;
    const byId = new Map<string, MemoryItem>();
    for (const m of dailyExtractResult.memories) byId.set(m.id, m);
    for (const m of memories) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
    return Array.from(byId.values());
  }, [dailyExtractResult, memories]);

  const flashSaved = (msg = 'Saved') => {
    toast.success(msg);
  };

  const saveVaultEntry = async () => {
    if (!vaultLabel.trim() || !vaultValue.trim() || vaultBusy) return;
    setVaultBusy(true);
    setVaultError('');
    try {
      await api.saveVaultSecret({
        label: vaultLabel.trim(),
        domain: vaultDomain.trim() || undefined,
        kind: vaultKind,
        loginId: vaultLoginId.trim() || undefined,
        value: vaultValue.trim(),
        totpSecret: vaultTotp.trim() || undefined,
        approved: true,
      });
      setVaultLabel('');
      setVaultDomain('');
      setVaultLoginId('');
      setVaultValue('');
      setVaultTotp('');
      await refreshVault();
      flashSaved('Saved to Vault');
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : 'Failed to save secret');
    } finally {
      setVaultBusy(false);
    }
  };

  if (section === 'plans') {
    return (
      <div className="mark-scroll fixed inset-0 z-40 overflow-y-auto px-4 pt-20 pb-16" data-testid="plans-view">
        <div className="mx-auto max-w-[920px]">
          <div className="mb-8 flex items-center justify-between gap-2">
            <Button
              type="button"
              size="md"
              material="clear"
              icon={<MarkBackIcon size={16} />}
              iconPosition="start"
              onClick={() => onNavigate('hub')}
            >
              Settings
            </Button>
            <Button
              type="button"
              size="md"
              material="clear"
              className="w-10 !px-0"
              aria-label="Close Plans"
              icon={<MarkCloseIcon size={15} />}
              onClick={onClose}
            />
          </div>

          <h1
            className="text-center text-[44px] font-normal tracking-tight text-[var(--text-primary)] mb-8"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            Choose your Mark plan
          </h1>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-[24px] border border-[var(--stroke-primary)] surface-panel p-6 flex flex-col justify-between">
              <div>
                <div className="text-[34px] leading-none text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                  mark <span className="italic text-[var(--text-secondary)]">pro</span>
                </div>
                <div className="mt-3 flex items-baseline gap-1 text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                  <span className="text-[20px] text-[var(--text-secondary)]">$</span>
                  <span className="text-[44px] leading-none">20</span>
                  <span className="text-[15px] text-[var(--text-secondary)]">/ month</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· Full Generative UI chat &amp; Home panels</li>
                  <li>· 1,000 monthly agent runs</li>
                  <li>· Unlimited Projects &amp; live Pages</li>
                </ul>
              </div>
              <Button
                type="button"
                size="lg"
                material={billing.plan === 'pro' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro' ? '' : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'}`}
                disabled={billing.plan === 'pro'}
                onClick={() => onSwitchPlan('pro')}
              >
                {billing.plan === 'pro' ? 'Current plan' : 'Switch to pro'}
              </Button>
            </div>

            <div className="rounded-[24px] border border-[var(--stroke-primary)] surface-panel p-6 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[34px] leading-none text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                    mark <span className="italic text-[var(--text-secondary)]">pro</span><sup className="text-[16px]">2</sup>
                  </span>
                </div>
                <span className="mt-3 inline-flex w-fit rounded-full bg-[var(--fill-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--fill-primary-on)]">5× more usage</span>
                <div className="mt-3 flex items-baseline gap-1 text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                  <span className="text-[20px] text-[var(--text-secondary)]">$</span>
                  <span className="text-[44px] leading-none">100</span>
                  <span className="text-[15px] text-[var(--text-secondary)]">/ month</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· 5× capacity &amp; priority model routing</li>
                  <li>· Automated voice calls &amp; scheduled monitors</li>
                  <li>· Multi-step parallel research swarms</li>
                </ul>
              </div>
              <Button
                type="button"
                size="lg"
                material={billing.plan === 'pro2' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro2' ? '' : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'}`}
                disabled={billing.plan === 'pro2'}
                onClick={() => onSwitchPlan('pro2')}
              >
                {billing.plan === 'pro2' ? 'Current plan' : 'Upgrade to pro²'}
              </Button>
            </div>

            <div className="rounded-[24px] border border-[var(--stroke-primary)] surface-panel p-6 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[34px] leading-none text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                    mark <span className="italic text-[var(--text-secondary)]">pro</span><sup className="text-[16px]">3</sup>
                  </span>
                  <Tabs<'10x' | '20x'>
                    aria-label="Pro3 multiplier"
                    size="sm"
                    value={pro3Mult}
                    onValueChange={setPro3Mult}
                    options={[
                      { value: '10x', label: '10×' },
                      { value: '20x', label: '20×' },
                    ]}
                  />
                </div>
                <span className="mt-3 inline-flex w-fit rounded-full bg-[var(--fill-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--fill-primary-on)]">{pro3Mult === '20x' ? '20×' : '10×'} more usage</span>
                <div className="mt-3 flex items-baseline gap-1 text-[var(--text-primary)]" style={{ fontFamily: 'var(--font-serif)' }}>
                  <span className="text-[20px] text-[var(--text-secondary)]">$</span>
                  <span className="text-[44px] leading-none">{pro3Mult === '20x' ? '400' : '200'}</span>
                  <span className="text-[15px] text-[var(--text-secondary)]">/ month</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· {pro3Mult === '20x' ? '20×' : '10×'} sustained throughput ceiling</li>
                  <li>· Dedicated background autonomous runtime</li>
                  <li>· Custom domains &amp; full organization memory</li>
                </ul>
              </div>
              <Button
                type="button"
                size="lg"
                material={billing.plan === 'pro3' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro3' ? '' : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'}`}
                disabled={billing.plan === 'pro3'}
                onClick={() => onSwitchPlan('pro3', pro3Mult)}
              >
                {billing.plan === 'pro3' ? 'Current plan' : 'Upgrade to pro³'}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Spotify pairs with the local desktop app via /api/spotify/*, not the
  // generic connector toggle, so it is excluded here and rendered separately.
  const genericConnectors = connectors.filter((c) => c.id !== 'spotify');
  const connectedList = genericConnectors.filter((c) => c.connected);
  const suggestedList = genericConnectors.filter(
    (c) =>
      !c.connected &&
      (!accountQuery.trim() ||
        c.name.toLowerCase().includes(accountQuery.toLowerCase()) ||
        c.description.toLowerCase().includes(accountQuery.toLowerCase()))
  );
  const spotifyConnector = connectors.find((c) => c.id === 'spotify');
  const spotifyConnectedCount = spotifyStatus?.connected ? 1 : 0;
  const spotifyVisibleError = spotifyError || spotifyStatus?.error || '';
  const spotifyMatchesQuery =
    !accountQuery.trim() || 'spotify media desktop'.includes(accountQuery.trim().toLowerCase());
  const spotifyStatusText =
    spotifyLoading && !spotifyStatus
      ? 'Checking Spotify desktop…'
      : !spotifyStatus
        ? 'Couldn’t check Spotify desktop.'
        : spotifyStatus.connected
          ? spotifyStatus.available
            ? 'Connected · Spotify desktop is running on this computer'
            : 'Connected · Spotify desktop is offline — open Spotify desktop on this computer'
          : spotifyStatus.available
            ? 'Spotify desktop is running · connect Mark to pair with it locally'
            : 'Open Spotify desktop on this computer, then connect';

  return (
    <div className="mark-scroll fixed inset-0 z-40 overflow-y-auto px-4 pt-20 pb-20" data-testid="settings-view">
      <div className={`mx-auto ${section === 'hub' ? 'max-w-[548px]' : 'max-w-[620px]'}`}>
        <div className={`flex items-center justify-between gap-3 ${section === 'hub' ? 'surface-panel rounded-t-[24px] px-5 pt-5 pb-4' : 'mb-5'}`}>
          {section === 'hub' ? (
            <div className="flex min-w-0 items-center gap-3">
              <div aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-full bg-[var(--fill-primary)] pt-1 font-[family-name:var(--font-serif)] text-[21px] tracking-tight text-[var(--fill-primary-on)]">
                {(preferences.avatarText || preferences.name || 'M').slice(0, 2)}
              </div>
              <div className="min-w-0">
                <h1 className="truncate text-[28px] font-medium leading-8 tracking-tight" title={preferences.name}>
                  <span className="sr-only">Settings for </span>{preferences.name || 'Profile'}
                </h1>
                {preferences.email && (
                  <div className="truncate text-[13px] leading-5 text-[var(--text-60)]" title={preferences.email}>{preferences.email}</div>
                )}
              </div>
            </div>
          ) : (
            <Button
              size="md"
              material="clear"
              icon={<MarkBackIcon size={16} />}
              iconPosition="start"
              onClick={() => onNavigate('hub')}
            >
              Settings
            </Button>
          )}
          <Button
            size="lg"
            material="clear"
            className="w-12 !px-0"
            onClick={onClose}
            aria-label="Back to Chat"
            icon={<MarkCloseIcon size={16} />}
          />
        </div>

        {/* HUB */}
        {section === 'hub' && (
          <div className="space-y-4">
            <div className="surface-panel rounded-b-[24px] px-5 pb-5">
              <div className="flex items-center justify-between gap-3 border-t border-[var(--stroke-secondary)] pt-4">
                <div className="min-w-0">
                  <div className="font-[family-name:var(--font-serif)] text-[24px] leading-7 tracking-tight">
                    {billing.planLabel.startsWith('mark ') ? (
                      <>mark <span className="italic text-[var(--text-70)]">{billing.planLabel.slice(5)}</span></>
                    ) : billing.planLabel}
                  </div>
                  <div className="text-[12px] tabular-nums text-[var(--text-60)]">
                    {billing.usedCredits} / {billing.totalCredits} credits · {billing.usagePercent}% used
                  </div>
                </div>
                <Button size="md" material="tinted" onClick={() => onNavigate('plans')}>
                  Upgrade
                </Button>
              </div>
              <div className="mt-3 h-1 overflow-hidden rounded-full bg-[var(--text-10)]">
                <div
                  className="h-full rounded-full bg-[var(--fill-primary)]"
                  style={{ width: `${Math.min(100, Math.max(0, billing.usagePercent))}%` }}
                />
              </div>
              <div className="mt-2 flex flex-wrap justify-between gap-x-3 text-[12px] text-[var(--text-60)]">
                <span>Resets in {billing.resetsInDays}d {billing.resetsInHours}h</span>
                <span>Active cycle · Auto-renew</span>
              </div>
            </div>

            <div className="rounded-[20px] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              <SettingsRow
                icon={<MarkUserIcon size={16} />}
                title="Profile & Identity"
                subtitle={preferences.location}
                onClick={() => onNavigate('profile')}
              />
              <SettingsRow
                icon={<MarkClockIcon size={16} />}
                title="Scheduled Tasks"
                subtitle={`${scheduledTasks.filter((t) => t.enabled).length} active automations`}
                onClick={() => onNavigate('scheduled-tasks')}
              />
              <SettingsRow
                icon={<MarkPlugIcon size={16} />}
                title="Connected Accounts"
                subtitle={`${connectedList.length + spotifyConnectedCount} connected · ${Math.max(0, connectors.length - connectedList.length - spotifyConnectedCount)} suggested`}
                onClick={() => onNavigate('connected-accounts')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={CreditCardIcon} size={16} strokeWidth={2.5} />}
                title="Wallet & Mark Card"
                subtitle={`•••• ${wallet.last4} · Balance $${(wallet.balanceCents / 100).toFixed(2)}`}
                onClick={() => onNavigate('wallet')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Layers01Icon} size={16} strokeWidth={2.5} />}
                title="Memory"
                subtitle={`${memories.filter((m) => m.status === 'accepted').length} facts · ${memories.filter((m) => m.status === 'pending').length} pending review`}
                onClick={() => onNavigate('memory')}
              />
            </div>

            <div className="rounded-[20px] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              <SettingsRow
                icon={<MarkSparkleIcon size={16} />}
                title="Mark Soul & Personality"
                subtitle="System prompt, tone, and executive style"
                onClick={() => onNavigate('soul')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Key01Icon} size={16} strokeWidth={2.5} />}
                title="API Keys & Models"
                subtitle={`Active: ${preferences.activeProvider} (${preferences.activeModel})`}
                onClick={() => onNavigate('api-keys')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={ComputerIcon} size={16} strokeWidth={2.5} />}
                title="Computer Use, Browser & Micro-VM"
                subtitle={`Mode: ${preferences.computerUseMode || 'microvm'} · Host Control ${preferences.hostControlAllowed ? 'Enabled' : 'Off'}`}
                testId="settings-computer-use-row"
                onClick={() => onNavigate('computer-use')}
              />
              <SettingsRow
                icon={<MarkThemeIcon size={16} />}
                title="Theme"
                subtitle={appearance.charAt(0).toUpperCase() + appearance.slice(1)}
                onClick={() => onNavigate('theme')}
              />
              <SettingsRow
                icon={<MarkDataIcon size={16} />}
                title="Data & Export"
                subtitle="Download archive of threads, pages, and memory"
                onClick={() => onNavigate('data')}
              />
              <SettingsRow
                icon={<MarkSecurityIcon size={16} />}
                title="Security & Project Lock"
                subtitle="Manage workspace PIN & active sessions"
                onClick={() => onNavigate('security')}
              />
            </div>
          </div>
        )}

        {/* THEME & BACKDROP */}
        {section === 'theme' && (
          <div className="space-y-4">
            <h2 className="px-1 text-[20px] font-medium tracking-[-0.02em] text-[var(--text-primary)]">Theme</h2>
            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
              <div className="flex items-center justify-between gap-2" data-testid="grain-toggle-btn">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Backdrop &amp; Granular Finish</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">Organic matte film grain overlay</div>
                </div>
                <Switch
                  checked={preferences.grainOverlay ?? true}
                  aria-label="Backdrop and granular finish"
                  onChange={(next) => onUpdatePreferences({ grainOverlay: next })}
                  size="md"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    { id: 'mountain', label: 'Mountain', desc: 'Etched alpine landscape · Light' },
                    { id: 'twilight', label: 'Twilight Horizon', desc: 'Diffused dusk mist artwork' },
                    { id: 'sky', label: 'Live Sky', desc: 'Local sun, sky and weather' },
                    { id: 'sky-night', label: 'Live Sky at Night', desc: 'Stars, moonlight and drifting clouds' },
                  ] as const
                ).map((wp) => {
                  const selected = preferences.wallpaperMode === wp.id;
                  return (
                    <button
                      key={wp.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onUpdatePreferences({ wallpaperMode: wp.id })}
                      data-testid={`wallpaper-mode-${wp.id}`}
                      className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                        selected
                          ? 'border-[#3291FF]/60 bg-[var(--fill-tertiary)]'
                          : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[var(--text-primary)]">{wp.label}</span>
                        {selected && (
                          <span className="shrink-0 rounded-full bg-[var(--fill-primary)]/20 px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-info)]">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{wp.desc}</div>
                    </button>
                  );
                })}
              </div>
            </div>

            {fixedAppearance ? (
              <div className="flex min-h-14 items-center gap-2 rounded-[22px] border border-[var(--stroke-primary)] surface-panel px-4 py-3">
                <span className="text-[14px] font-medium text-[var(--text-primary)]">Appearance</span>
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {fixedAppearance === 'light' ? 'Mountain uses a light appearance.' : 'Live Sky at Night uses a dark appearance.'}
                </span>
              </div>
            ) : (
              <div role="radiogroup" aria-label="Appearance" className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
                {(
                  [
                    { id: 'auto', label: 'Auto' },
                    { id: 'system', label: 'System' },
                    { id: 'dark', label: 'Dark' },
                    { id: 'light', label: 'Light' },
                  ] as const
                ).map((opt) => {
                  const selected = preferences.theme === opt.id;
                  return (
                    <div
                      key={opt.id}
                      role="radio"
                      tabIndex={0}
                      aria-checked={selected}
                      onClick={() => onUpdatePreferences({ theme: opt.id as ThemePreference })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void onUpdatePreferences({ theme: opt.id as ThemePreference });
                        }
                      }}
                      data-testid={`theme-option-${opt.id}`}
                      className="flex h-[56px] w-full items-center justify-between px-4 hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                    >
                      <span className="text-[14.5px] font-normal text-[var(--text-primary)]">{opt.label}</span>
                      <Checkbox
                        checked={selected}
                        aria-label={`Appearance: ${opt.label}`}
                        shape="circle"
                        size="sm"

                        onChange={() => onUpdatePreferences({ theme: opt.id as ThemePreference })}
                      />
                    </div>
                  );
                })}
              </div>
            )}

            <div
              className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3"
              data-testid="performance-tier"
            >
              <div>
                <div className="text-[14px] font-medium text-[var(--text-primary)]">Performance</div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  {perfProfile.preference === 'auto'
                    ? `Auto — detected ${perfProfile.tier} on this device`
                    : `Manual — ${perfProfile.tier} fidelity`}
                </div>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(
                  [
                    { id: 'auto', label: 'Auto', desc: 'Match this device' },
                    { id: 'high', label: 'High fidelity', desc: 'Full blur + sky' },
                    { id: 'balanced', label: 'Balanced', desc: 'Lighter effects' },
                    { id: 'low', label: 'Low power', desc: 'Smoothest, solid glass' },
                  ] as const
                ).map((opt) => {
                  const selected = perfProfile.preference === opt.id;
                  return (
                    <div
                      key={opt.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setPerfTier(opt.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setPerfTier(opt.id);
                        }
                      }}
                      data-testid={`perf-tier-${opt.id}`}
                      className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                        selected
                          ? 'border-[#3291FF]/60 bg-[var(--fill-tertiary)]'
                          : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-medium text-[var(--text-primary)]">{opt.label}</span>
                        {selected && (
                          <span className="shrink-0 rounded-full bg-[var(--fill-primary)]/20 px-2 py-0.5 text-[10.5px] font-medium text-[var(--color-info)]">
                            On
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{opt.desc}</div>
                    </div>
                  );
                })}
              </div>
            </div>

            {liveSky && (
              <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[14px] font-medium text-[var(--text-primary)]">Sky Preview</div>
                    <div className="text-[12px] text-[var(--text-secondary)]">
                      {preferences.wallpaperMode === 'sky' ? 'Preview solar time and weather' : 'Preview clouds and visibility'}
                    </div>
                  </div>
                  {(preferences.skySimWmoCode != null || preferences.skySimCloud != null ||
                    (preferences.wallpaperMode === 'sky' && solarHour != null)) && (
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={() => {
                        if (preferences.wallpaperMode === 'sky') saveSolarPreview(null, true);
                        else void onUpdatePreferences({ skySimWmoCode: null, skySimCloud: null });
                      }}
                    >
                      Reset to Live
                    </Button>
                  )}
                </div>

                {preferences.wallpaperMode === 'sky' && (
                  <RangeSlider
                    label="Solar Hour"
                    min={0}
                    max={23.75}
                    step={0.25}
                    value={solarHour ?? 7.25}
                    onChange={saveSolarPreview}
                    size="md"
                    startIcon="moon"
                    endIcon="sun"
                    showValue
                  />
                )}

                <ButtonGroup size="sm" material="clear" aria-label="Weather simulation">
                  {[
                    { label: 'Live', code: null },
                    { label: 'Clear', code: 0 },
                    { label: 'Cloudy', code: 2 },
                    { label: 'Haze', code: 48 },
                    { label: 'Rain', code: 63 },
                    { label: 'Storm', code: 95 },
                  ].map((w) => (
                    <ButtonGroupItem
                      key={w.label}
                      aria-pressed={(preferences.skySimWmoCode ?? null) === w.code}
                      onClick={() => onUpdatePreferences({
                        skySimWmoCode: w.code,
                        ...(w.code === null ? { skySimCloud: null } : {}),
                      })}
                    >
                      {w.label}
                    </ButtonGroupItem>
                  ))}
                </ButtonGroup>
              </div>
            )}
          </div>
        )}

        {/* WALLET & MARK CARD */}
        {section === 'wallet' && (
          <div className="space-y-4">
            <Card
              material="tinted"
              className="rounded-[24px] bg-gradient-to-br from-zinc-700 via-zinc-900 to-black p-6 text-white shadow-xl"
            >
              <div className="flex items-center justify-between">
                <span className="text-[18px] font-semibold tracking-tight">Mark Card</span>
                <Badge dotColor="#10b981">{`${Math.round(wallet.cashbackRate * 100)}%`}</Badge>
              </div>
              <div className="mt-8 text-[28px] font-semibold tracking-tight tabular-nums">
                ${(wallet.balanceCents / 100).toFixed(2)}
              </div>
              <div className="mt-1 text-[12px] text-white/60">Available card balance</div>
              <div className="mt-6 flex items-center justify-between text-[13px]">
                <span className="shrink-0 font-mono tracking-widest">•••• •••• •••• {wallet.last4}</span>
                <span className="min-w-0 truncate font-medium uppercase text-white/80">{wallet.holderName}</span>
              </div>
            </Card>

            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="md" material="tinted" className="flex-1 bg-[var(--fill-primary)] text-[var(--fill-primary-on)]" onClick={() => onTopupWallet(50)}>
                + Add $50
              </Button>
              <Button type="button" size="md" material="clear" className="flex-1" onClick={onRedeemRewards}>
                Redeem ${(wallet.rewardsCents / 100).toFixed(2)}
              </Button>
              <Button
                type="button"
                size="md"
                material={wallet.frozen ? 'tinted' : 'clear'}
                className={`flex-1 ${wallet.frozen ? 'bg-rose-600 text-white' : ''}`}
                onClick={() => onUpdateWallet({ frozen: !wallet.frozen })}
              >
                {wallet.frozen ? 'Unfreeze Card' : 'Freeze Card'}
              </Button>
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4">
              <div className="mb-3 text-[13px] font-semibold text-[var(--text-primary)]">Recent Activity</div>
              <div className="space-y-2.5">
                {wallet.transactions.map((tx) => (
                  <div key={tx.id} className="flex items-center justify-between text-[13px]">
                    <div className="min-w-0">
                      <div className="break-words font-medium text-[var(--text-primary)]">{tx.merchant}</div>
                      <div className="text-[11.5px] text-[var(--text-secondary)]">
                        {new Date(tx.date).toLocaleDateString()} · +${(tx.cashbackCents / 100).toFixed(2)} rewards
                      </div>
                    </div>
                    <div className="shrink-0 text-right font-medium tabular-nums text-[var(--text-primary)]">
                      -${(tx.amountCents / 100).toFixed(2)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Vault Secrets & Saved Cards */}
            <div
              className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3"
              data-testid="wallet-vault-section"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HugeiconsIcon icon={LockIcon} className="size-4 text-[var(--text-primary)]" />
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      Vault Secrets &amp; Saved Cards
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      Model-blind AES-256-GCM Vault ({vaultKeyStorage?.storage || 'file'} KEK)
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {vaultKeyStorage?.secretToolAvailable && vaultKeyStorage.storage !== 'keychain' && (
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      onClick={async () => {
                        const r = await api.migrateVaultKeyToKeychain();
                        if (r.ok) {
                          flashSaved('Key wrapped in GNOME Keyring');
                          await refreshVault();
                        } else {
                          setVaultError(r.error || 'Keychain wrap failed');
                        }
                      }}
                    >
                      Move KEK to Keyring
                    </Button>
                  )}
                  <Badge>{String(vaultSecrets.length)}</Badge>
                </div>
              </div>

              {vaultError && (
                <div className="break-words rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">{vaultError}</div>
              )}

              <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                {vaultLoading && vaultSecrets.length === 0 ? (
                  <div className="px-3.5 py-3 text-[12px] text-[var(--text-secondary)]">Loading vault…</div>
                ) : vaultSecrets.length === 0 ? (
                  <div className="px-3.5 py-3 text-[12px] text-[var(--text-secondary)]">
                    No secrets or saved cards yet.
                  </div>
                ) : (
                  vaultSecrets.map((sec) => (
                    <div
                      key={sec.id}
                      data-testid={`vault-secret-row-${sec.id}`}
                      className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="min-w-0 truncate text-[13px] font-medium text-[var(--text-primary)]">
                            {sec.label}
                          </span>
                          {sec.handle && (
                            <span className="min-w-0 truncate font-mono text-[10.5px] text-[var(--text-tertiary)]">{sec.handle}</span>
                          )}
                          {sec.hasTotp && <Badge dotColor="#10b981">TOTP</Badge>}
                        </div>
                        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                          {sec.domain && <span className="min-w-0 truncate">{sec.domain} ·</span>}
                          {sec.maskedLoginId && <span className="min-w-0 truncate font-mono">{sec.maskedLoginId} ·</span>}
                          <span className="shrink-0 font-mono">{sec.maskedValue}</span>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        material="clear"
                        className="w-8 !px-0 shrink-0"
                        onClick={async () => {
                          await api.deleteVaultSecret(sec.id);
                          await refreshVault();
                          flashSaved('Secret removed');
                        }}
                        aria-label={`Delete ${sec.label}`}
                        data-testid={`delete-vault-secret-${sec.id}`}
                        icon={<MarkDeleteIcon />}
                      />
                    </div>
                  ))
                )}
              </div>

              <form
                data-testid="vault-add-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveVaultEntry();
                }}
                className="space-y-3 pt-2 border-t border-[var(--stroke-secondary)]"
              >
                <div className="text-[12px] font-medium text-[var(--text-primary)]">Add Secret / Card</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 items-end">
                  <div data-testid="vault-kind-select">
                    <Select
                      label="Type"
                      className="w-full"
                      value={vaultKind}
                      onValueChange={(val) => {
                        if (val) setVaultKind(val as VaultSecretItem['kind']);
                      }}
                      options={[
                        { value: 'login', label: 'Login' },
                        { value: 'api_key', label: 'API Key' },
                        { value: 'payment_card', label: 'Payment Card' },
                      ]}
                    />
                  </div>
                  <Input
                    size="lg"
                    className="w-full"
                    value={vaultLabel}
                    onValueChange={setVaultLabel}
                    placeholder="Label (e.g. GitHub)"
                    aria-label="Vault secret label"
                    data-testid="vault-label-input"
                  />
                  <Input
                    size="lg"
                    className="w-full"
                    value={vaultDomain}
                    onValueChange={setVaultDomain}
                    placeholder="Domain (optional)"
                    aria-label="Vault domain"
                    data-testid="vault-domain-input"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Input
                    size="md"
                    className="w-full"
                    value={vaultLoginId}
                    onValueChange={setVaultLoginId}
                    placeholder="Login ID / Email (blind to AI)"
                    aria-label="Vault login ID"
                    data-testid="vault-login-input"
                  />
                  <Input
                    size="md"
                    className="w-full"
                    type="password"
                    value={vaultTotp}
                    onValueChange={setVaultTotp}
                    placeholder="2FA TOTP Base32 (optional)"
                    aria-label="Vault TOTP secret"
                    data-testid="vault-totp-input"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    size="lg"
                    className="flex-1"
                    type="password"
                    value={vaultValue}
                    onValueChange={setVaultValue}
                    placeholder={
                      vaultKind === 'payment_card'
                        ? 'Card number (masked after save)'
                        : vaultKind === 'api_key'
                          ? 'Secret API key'
                          : 'Password or token'
                    }
                    aria-label="Vault secret value"
                    data-testid="vault-value-input"
                  />
                  <ActionButton
                    size="lg"
                    material="tinted"
                    className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                    pendingLabel="Saving"
                    successLabel="Saved"
                    resetAfter={900}
                    onAction={saveVaultEntry}
                    disabled={vaultBusy || !vaultLabel.trim() || !vaultValue.trim()}
                    data-testid="vault-save-btn"
                  >
                    Save
                  </ActionButton>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* CONNECTED ACCOUNTS */}
        {section === 'connected-accounts' && (
          <div className="space-y-4" data-testid="connectors-section">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Tabs<'connected' | 'suggested'>
                aria-label="Connector views"
                size="md"
                value={connectorsTab}
                onValueChange={setConnectorsTab}
                options={[
                  { value: 'connected', label: `Connected (${connectedList.length + spotifyConnectedCount})` },
                  { value: 'suggested', label: `Suggested (${genericConnectors.filter((c) => !c.connected).length + (spotifyStatus?.connected === false ? 1 : 0)})` },
                ]}
              />
              <span className="text-[12px] text-[var(--text-secondary)]">
                {connectors.length} integrations
              </span>
            </div>

            <Input
              size="lg"
              className="w-full"
              start={<MarkSearchIcon />}
              value={accountQuery}
              onValueChange={setAccountQuery}
              placeholder="Search accounts & integrations…"
              aria-label="Search accounts and integrations"
              data-testid="connectors-search-input"
            />

            {spotifyMatchesQuery && (
              <div
                data-testid="connector-row-spotify"
                className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel px-4 py-3.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <ConnectorBrandIcon
                      name={spotifyConnector?.name ?? 'Spotify'}
                      domain={spotifyConnector?.domain ?? 'spotify.com'}
                      color={spotifyConnector?.color ?? '#1DB954'}
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 truncate text-[14px] font-medium text-[var(--text-primary)]">Spotify</span>
                        <span className="shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                          {spotifyConnector?.category ?? 'Media'}
                        </span>
                        <span className="shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                          Local desktop
                        </span>
                      </div>
                      <div
                        data-testid="spotify-status"
                        className="truncate text-[12px] text-[var(--text-secondary)]"
                        title={spotifyStatusText}
                      >
                        {spotifyStatusText}
                      </div>
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        Pairs Mark with the Spotify desktop app on this computer — no web account connection.
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {spotifyStatus?.connected ? (
                      <>
                        {!spotifyStatus.available && (
                          <Button
                            type="button"
                            size="sm"
                            material="clear"
                            disabled={spotifyBusy || spotifyLoading}
                            onClick={() => void refreshSpotifyStatus()}
                            data-testid="spotify-refresh-btn"
                          >
                            Check again
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          material="clear"
                          disabled={spotifyBusy}
                          onClick={() => void handleSpotifyDisconnect()}
                          data-testid="connector-toggle-spotify"
                        >
                          {spotifyBusy ? 'Disconnecting…' : 'Disconnect'}
                        </Button>
                      </>
                    ) : spotifyLoading && !spotifyStatus ? (
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                        disabled
                        data-testid="connector-toggle-spotify"
                      >
                        Checking…
                      </Button>
                    ) : !spotifyStatus ? (
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                        disabled={spotifyLoading}
                        onClick={() => void refreshSpotifyStatus()}
                        data-testid="spotify-refresh-btn"
                      >
                        {spotifyLoading ? 'Checking…' : 'Check again'}
                      </Button>
                    ) : (
                      <>
                        {!spotifyStatus.available && (
                          <Button
                            type="button"
                            size="sm"
                            material="clear"
                            disabled={spotifyBusy || spotifyLoading}
                            onClick={() => void refreshSpotifyStatus()}
                            data-testid="spotify-refresh-btn"
                          >
                            Check again
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          material="tinted"
                          className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                          disabled={!spotifyStatus.available || spotifyBusy}
                          onClick={() => void handleSpotifyConnect()}
                          data-testid="connector-toggle-spotify"
                        >
                          {spotifyBusy ? 'Connecting…' : 'Connect'}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                {spotifyVisibleError && (
                  <div
                    data-testid="spotify-error"
                    role="alert"
                    className="break-words rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-[var(--color-error)]"
                  >
                    {spotifyVisibleError}
                  </div>
                )}
              </div>
            )}

            {connectorsTab === 'connected' ? (
              (() => {
                const filteredConnected = connectedList.filter(
                  (c) =>
                    !accountQuery.trim() ||
                    c.name.toLowerCase().includes(accountQuery.toLowerCase()) ||
                    c.description.toLowerCase().includes(accountQuery.toLowerCase()) ||
                    c.domain.toLowerCase().includes(accountQuery.toLowerCase())
                );
                if (filteredConnected.length === 0) {
                  if (spotifyStatus?.connected && spotifyMatchesQuery) return null;
                  return (
                    <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-6 text-center space-y-2.5">
                      <div className="text-[14px] font-medium text-[var(--text-primary)]">
                        {connectedList.length === 0 ? 'No connected accounts yet' : 'No matching connected accounts'}
                      </div>
                      <p className="text-[12.5px] text-[var(--text-secondary)]">
                        Connect apps from Suggested so Mark can read context and act on your behalf.
                      </p>
                      <Button
                        type="button"
                        size="md"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                        onClick={() => setConnectorsTab('suggested')}
                      >
                        Browse Suggested
                      </Button>
                    </div>
                  );
                }
                return (
                  <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
                    {filteredConnected.map((c) => (
                      <div
                        key={c.id}
                        data-testid={`connector-row-${c.id}`}
                        className="flex items-center justify-between gap-3 px-4 py-3.5"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <ConnectorBrandIcon name={c.name} domain={c.domain} color={c.color} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="min-w-0 truncate text-[14px] font-medium text-[var(--text-primary)]">{c.name}</span>
                              <span className="shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                                {c.category}
                              </span>
                            </div>
                            <div className="truncate text-[12px] text-[var(--text-secondary)]">
                              {c.accountLabel || c.domain} · {c.description}
                            </div>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          material="clear"
                          className="shrink-0"
                          onClick={() => onToggleConnector(c.id, false)}
                          data-testid={`connector-toggle-${c.id}`}
                        >
                          Disconnect
                        </Button>
                      </div>
                    ))}
                  </div>
                );
              })()
            ) : suggestedList.length === 0 && spotifyMatchesQuery && spotifyStatus ? null : (
              <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
                {suggestedList.length === 0 ? (
                  <div className="p-6 text-center text-[13px] text-[var(--text-secondary)]">
                    No suggested connectors match your search.
                  </div>
                ) : (
                  suggestedList.map((c) => (
                    <div
                      key={c.id}
                      data-testid={`connector-row-${c.id}`}
                      className="flex items-center justify-between gap-3 px-4 py-3.5"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <ConnectorBrandIcon name={c.name} domain={c.domain} color={c.color} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="min-w-0 truncate text-[14px] font-medium text-[var(--text-primary)]">{c.name}</span>
                            <span className="shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {c.category}
                            </span>
                          </div>
                          <div className="truncate text-[12px] text-[var(--text-secondary)]">{c.description}</div>
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                        onClick={() => onToggleConnector(c.id, true)}
                        data-testid={`connector-toggle-${c.id}`}
                      >
                        Connect
                      </Button>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {/* SCHEDULED TASKS */}
        {section === 'scheduled-tasks' && (
          <div className="space-y-4">
            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
              <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">New Scheduled Automation</div>
              <Input
                size="md"
                className="w-full"
                value={newTaskName}
                onValueChange={setNewTaskName}
                placeholder="Task title (e.g., Daily Hacker News Digest)"
                aria-label="Scheduled task title"
              />
              <Input
                size="md"
                className="w-full"
                value={newTaskPrompt}
                onValueChange={setNewTaskPrompt}
                placeholder="Prompt for Mark to run"
                aria-label="Scheduled task prompt"
              />
              <div className="flex flex-wrap items-center gap-3">
                <DateReel
                  mode="time"
                  minuteStep={5}
                  value={newTaskTime}
                  onValueChange={(next) => {
                    setNewTaskTime(next);
                    if (next) setNewTaskSchedule(`Every day at ${next}`);
                  }}
                  aria-label="Run time"
                />
                <Input
                  size="md"
                  className="flex-1 min-w-[160px]"
                  value={newTaskSchedule}
                  onValueChange={setNewTaskSchedule}
                  aria-label="Schedule description"
                />
                <ActionButton
                  size="md"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                  pendingLabel="Creating"
                  successLabel="Added"
                  resetAfter={900}
                  disabled={!newTaskName.trim() || !newTaskPrompt.trim()}
                  onActionError={(err) => toast.error(err instanceof Error ? err.message : 'Could not create task.')}
                  onAction={async () => {
                    if (!newTaskName.trim() || !newTaskPrompt.trim()) return;
                    await onCreateScheduledTask({
                      name: newTaskName,
                      prompt: newTaskPrompt,
                      scheduleDescribe: newTaskSchedule,
                    });
                    setNewTaskName('');
                    setNewTaskPrompt('');
                    flashSaved('Task created');
                  }}
                  icon={<MarkPlusIcon />}
                >
                  Add Task
                </ActionButton>
              </div>
            </div>

            <div className="space-y-3">
              {scheduledTasks.map((t) => (
                <div
                  key={t.id}
                  className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="break-words text-[14.5px] font-medium text-[var(--text-primary)]">{t.name}</div>
                      <div className="break-words text-[12px] text-[var(--text-secondary)]">{t.scheduleDescribe}</div>
                      <div className="mt-1 break-words text-[12.5px] text-[var(--text-secondary)]">{t.prompt}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Switch
                        checked={t.enabled}
                        onChange={(next) => onToggleScheduledTask(t.id, next).catch((err) =>
                          toast.error(err instanceof Error ? err.message : 'Could not update task.'))}
                        size="sm"
                        color="#10b981"
                        label={t.enabled ? 'On' : 'Paused'}
                        aria-label={`Scheduled task ${t.name}: ${t.enabled ? 'On' : 'Paused'}`}
                        labelSide="left"
                      />
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                        disabled={!!runningTaskId}
                        onClick={async () => {
                          setRunningTaskId(t.id);
                          try {
                            const silent = await onRunScheduledTask(t.id);
                            flashSaved(silent ? 'Check complete. Nothing to report.' : 'Posted to Chat');
                          } catch (err) {
                            toast.error(err instanceof Error ? err.message : 'Could not run task.');
                          } finally {
                            setRunningTaskId(null);
                          }
                        }}
                        icon={<HugeiconsIcon icon={PlayIcon} />}
                      >
                        {runningTaskId === t.id ? 'Running…' : 'Run now'}
                      </Button>
                    </div>
                  </div>
                  {t.runs.length > 0 && (
                    <div className="mt-3 border-t border-[var(--stroke-secondary)] pt-2.5 space-y-1 text-[12px] text-[var(--text-secondary)]">
                      {t.runs.slice(0, 2).map((r) => (
                        <div key={r.id} className="truncate">
                          <span className="text-[var(--text-primary)] font-medium">
                            {new Date(r.ranAt).toLocaleDateString()}:
                          </span>{' '}
                          {r.summary}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* MEMORY */}
        {section === 'memory' && (
          <div className="space-y-4">
            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Memory Extraction</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Auto extracts durable facts from new messages using your configured provider. Extract Now scans recent chats, panels, tasks, projects and local notes, and may use Antigravity.
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <div data-testid="daily-memory-auto-toggle">
                    <Switch
                      checked={preferences.dailyMemoryAutoExtract ?? true}
                      onChange={async (next) => {
                        await onUpdatePreferences({ dailyMemoryAutoExtract: next });
                        flashSaved(next ? 'Auto-extract enabled' : 'Auto-extract paused');
                      }}
                      size="sm"
                      color="#10b981"
                      label="Auto"
                      aria-label="Auto-extract memories automatically"
                      labelSide="left"
                    />
                  </div>
                  <ActionButton
                    size="md"
                    material="tinted"
                    className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                    pendingLabel="Extracting"
                    successLabel="Extracted"
                    resetAfter={1400}
                    disabled={extractingMemories}
                    onAction={async () => {
                      setExtractingMemories(true);
                      setMemoryError('');
                      try {
                        const res = await api.extractDailyMemories();
                        setDailyExtractResult(res);
                        flashSaved(`Extracted ${res.extractedCount} memories`);
                      } catch (err) {
                        setMemoryError(err instanceof Error ? err.message : 'Extraction failed');
                      } finally {
                        setExtractingMemories(false);
                      }
                    }}
                    icon={<MarkSparkleIcon size={16} />}
                    data-testid="extract-daily-memory-btn"
                  >
                    Extract Now
                  </ActionButton>
                </div>
              </div>

              {memoryError && (
                <div className="break-words rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">{memoryError}</div>
              )}

              {dailyExtractResult && (
                <div
                  className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3 text-[12.5px] space-y-2"
                  data-testid="daily-memory-extract-summary"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-[var(--text-primary)]">
                      Extracted {dailyExtractResult.extractedCount} item{dailyExtractResult.extractedCount === 1 ? '' : 's'} ({dailyExtractResult.date})
                    </span>
                    <Badge dotColor="#10b981">Digest</Badge>
                  </div>
                  {dailyExtractResult.summary && (
                    <p className="text-[12px] text-[var(--text-secondary)]">{dailyExtractResult.summary}</p>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Dream &amp; Notifications</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Dream runs overnight and when idle: it scans your chats, memories and open loops, proposes memories and panels, then briefs you on your next message. When Mark finishes work it plays a short sound and posts a system notification on this machine.
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]" data-testid="dream-last-run">
                    {dreamLast
                      ? `Last Dream ${new Date(dreamLast.ranAt).toLocaleString()} · ${dreamLast.applied?.memories ?? 0} memory proposals · ${dreamLast.applied?.panels ?? 0} panels · ${dreamLast.applied?.briefing ?? 0} briefing items`
                      : 'No Dream run yet — run one now or wait for tonight.'}
                    {dreamRuns.length > 0 && (
                      <ul className="mt-1.5 space-y-0.5" data-testid="dream-runs-history">
                        {dreamRuns.slice(0, 5).map((r) => (
                          <li key={r.id} className="truncate">
                            {new Date(r.ranAt).toLocaleString()}{r.trigger ? ` · ${r.trigger}` : ''}{r.applied ? ` · ${r.applied.memories ?? 0} memories · ${r.applied.panels ?? 0} panels` : ''}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
                <ActionButton
                  size="md"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                  pendingLabel="Dreaming"
                  successLabel="Dream done"
                  resetAfter={2000}
                  disabled={dreamRunning}
                  onAction={async () => {
                    setDreamRunning(true);
                    setDreamError('');
                    try {
                      const res = await api.runDreamNow();
                      flashSaved(res.summary);
                      const last = await api.getDreamLast();
                      setDreamLast(last.run || null);
                    } catch (err) {
                      setDreamError(err instanceof Error ? err.message : 'Dream failed');
                    } finally {
                      setDreamRunning(false);
                    }
                  }}
                  icon={<MarkSparkleIcon size={16} />}
                  data-testid="run-dream-btn"
                >
                  Run Dream Now
                </ActionButton>
              </div>
              {dreamError && (
                <div className="break-words rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">{dreamError}</div>
              )}
              <div className="flex flex-wrap items-center gap-5">
                <Switch
                  checked={autonomyEnabled}
                  onChange={async (next) => {
                    setAutonomyEnabled(next);
                    try {
                      await api.updateAutonomySettings({ dream: { enabled: next } });
                      flashSaved(next ? 'Dream enabled' : 'Dream paused');
                    } catch {
                      setAutonomyEnabled(!next);
                    }
                  }}
                  size="sm"
                  color="#10b981"
                  label="Dream"
                  labelSide="right"
                />
                <Switch
                  checked={vibeEnabled}
                  onChange={async (next) => {
                    setVibeEnabled(next);
                    try {
                      await api.updateAutonomySettings({ vibeEnabled: next });
                      if (next) void loadVibeTraits();
                      else setVibeTraits([]);
                      flashSaved(next ? 'Vibe matching on' : 'Vibe matching off');
                    } catch {
                      setVibeEnabled(!next);
                    }
                  }}
                  size="sm"
                  color="#10b981"
                  label="Vibe matching"
                  labelSide="right"
                />
                <p className="w-full text-[12px] leading-relaxed text-[var(--text-secondary)]">
                  Mark infers how you like answers — brevity, directness, humour, formality — from your own messages and memories, then mirrors it naturally. Inferred only, never announced. Turn off anytime; nothing is inferred while off.
                </p>
                <Switch
                  checked={notifyPrefs.sound}
                  onChange={(next) => {
                    const merged = saveNotifyPrefs({ sound: next });
                    setNotifyPrefs(merged);
                    void api.updateNotificationPrefs(merged).catch(() => {});
                    flashSaved(next ? 'Completion sound on' : 'Completion sound muted');
                  }}
                  size="sm"
                  color="#10b981"
                  label="Sound"
                  labelSide="right"
                />
                <Switch
                  checked={notifyPrefs.browser}
                  onChange={async (next) => {
                    if (!next) {
                      const merged = saveNotifyPrefs({ browser: false });
                      setNotifyPrefs(merged);
                      void api.updateNotificationPrefs(merged).catch(() => {});
                      return;
                    }
                    const perm = await requestBrowserNotificationPermission();
                    if (perm === 'granted') {
                      const merged = saveNotifyPrefs({ browser: true });
                      setNotifyPrefs(merged);
                      void api.updateNotificationPrefs(merged).catch(() => {});
                      flashSaved('Browser notifications on');
                    } else {
                      flashSaved('Browser notification permission not granted');
                    }
                  }}
                  size="sm"
                  color="#10b981"
                  label="Browser notifications"
                  labelSide="right"
                />
                <Switch
                  checked={notifyPrefs.system}
                  onChange={(next) => {
                    const merged = saveNotifyPrefs({ system: next });
                    setNotifyPrefs(merged);
                    void api.updateNotificationPrefs(merged).catch(() => {});
                    flashSaved(next ? 'System notifications on' : 'System notifications off');
                  }}
                  size="sm"
                  color="#10b981"
                  label="System notifications"
                  labelSide="right"
                />
                <ActionButton
                  size="sm"
                  material="tinted"
                  pendingLabel="Sending"
                  successLabel="Sent"
                  resetAfter={2000}
                  onAction={async () => {
                    const res = await api.testNotification();
                    flashSaved(res.ok ? 'Test notification sent' : 'No notification channel available on this machine');
                  }}
                  data-testid="test-notification-btn"
                >
                  Test notification
                </ActionButton>
              </div>
              <div className="min-w-0 space-y-2 border-t border-[var(--stroke-primary)] pt-3" data-testid="vibe-inferred-section">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">What Mark has inferred</div>
                {vibeTraits.length > 0 ? (
                  <ul className="flex min-w-0 flex-wrap gap-1.5" data-testid="vibe-inferred-traits">
                    {vibeTraits.map((trait) => (
                      <li
                        key={trait.label}
                        className="flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1 ring-1 ring-[var(--stroke-secondary)]"
                      >
                        <span className="min-w-0 truncate text-[12px] font-medium text-[var(--text-primary)]">{trait.label}</span>
                        <span className="min-w-0 shrink-0 break-words text-[12px] text-[var(--text-secondary)]">{trait.level}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="min-w-0 break-words text-[12px] leading-relaxed text-[var(--text-secondary)]" data-testid="vibe-inferred-empty">
                    Not enough chats yet — Mark infers style from your messages as you talk. Nothing is inferred while Vibe matching is off.
                  </p>
                )}
                {vibeEnabled && (
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      disabled={vibeClearing}
                      data-testid="vibe-clear-btn"
                      onClick={async () => {
                        if (vibeClearing) return;
                        setVibeClearing(true);
                        setVibeEnabled(false);
                        try {
                          await api.updateAutonomySettings({ vibeEnabled: false });
                          setVibeTraits([]);
                          flashSaved('Vibe matching off');
                        } catch {
                          setVibeEnabled(true);
                        } finally {
                          setVibeClearing(false);
                        }
                      }}
                    >
                      Turn off and clear cached vibe
                    </Button>
                    <p className="min-w-0 flex-1 break-words text-[12px] leading-relaxed text-[var(--text-secondary)]">
                      Turning off stops inference; the cached vibe recomputes empty.
                    </p>
                  </div>
                )}
              </div>
            </div>
            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">User Profile</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    The compact dossier Mark carries into every chat
                  </div>
                </div>
                <ActionButton
                  size="md"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                  pendingLabel="Consolidating"
                  successLabel="Consolidated"
                  resetAfter={1400}
                  disabled={consolidating}
                  onAction={async () => {
                    setConsolidating(true);
                    try {
                      const res = await api.consolidateMemory();
                      const refreshed = await api.getMemoryProfile();
                      setProfileLines(refreshed.lines || []);
                      flashSaved(`Merged ${res.mergedCount} · decayed ${res.decayedCount}`);
                    } catch (err) {
                      setMemoryError(err instanceof Error ? err.message : 'Consolidation failed');
                    } finally {
                      setConsolidating(false);
                    }
                  }}
                  icon={<HugeiconsIcon icon={Layers01Icon} size={16} strokeWidth={2.5} />}
                >
                  Consolidate
                </ActionButton>
              </div>
              {profileLines.length > 0 ? (
                <ul className="space-y-1">
                  {profileLines.map((line, i) => {
                    const clean = line.replace(/^-\s*/, '');
                    const match = clean.match(/^\*\*(.+?):\*\*\s*([\s\S]*)$/);
                    return (
                      <li key={i} className="break-words text-[13px] leading-snug">
                        {match ? (
                          <>
                            <span className="font-medium text-[var(--text-primary)]">{match[1]}:</span>{' '}
                            <span className="text-[var(--text-secondary)]">{match[2]}</span>
                          </>
                        ) : (
                          <span className="text-[var(--text-primary)]">{clean.replace(/\*\*/g, '')}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-[12px] text-[var(--text-secondary)]">
                  Nothing yet — Mark builds this from your chats automatically.
                </p>
              )}
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4 space-y-3">
              <div>
                <div className="text-[14px] font-medium text-[var(--text-primary)]">Chat Précis &amp; Recall</div>
                <div className="text-[12px] text-[var(--text-secondary)]">
                  A small bulleted précis of every chat, plus keyword search across older sessions
                </div>
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  await runRecall();
                }}
                className="flex items-center gap-2"
              >
                <Input
                  size="md"
                  className="flex-1"
                  value={recallQuery}
                  onValueChange={setRecallQuery}
                  placeholder="Search past chats… e.g. 'things to buy' or 'headphones'"
                  aria-label="Search past chats"
                />
                <Button
                  type="submit"
                  size="md"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                  disabled={recallLoading || !recallQuery.trim()}
                >
                  {recallLoading ? 'Searching…' : 'Recall'}
                </Button>
              </form>

              <div className="space-y-2">
                {(recallResults.length > 0 ? recallResults : sessions.slice(0, 6)).map((session) => {
                  const convId = 'conversationId' in session ? session.conversationId : session.id;
                  const bullets = 'bullets' in session && session.bullets ? session.bullets : [];
                  const matched = 'matchedMessages' in session ? session.matchedMessages : [];
                  return (
                    <div
                      key={convId}
                      className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {session.title || 'Chat'}
                        </span>
                        <span className="shrink-0 text-[11px] text-[var(--text-secondary)]">
                          {String(session.updatedAt).slice(0, 10)}
                        </span>
                      </div>
                      {bullets.length > 0 ? (
                        <ul className="list-disc space-y-0.5 pl-4 text-[12.5px] text-[var(--text-secondary)]">
                          {bullets.slice(0, 4).map((b, i) => (
                            <li key={i} className="break-words">{b}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="break-words text-[12.5px] text-[var(--text-secondary)]">{session.precis}</p>
                      )}
                      {matched.slice(0, 4).map((m) => (
                        <div key={m.id} className="flex items-start gap-2 text-[12px]">
                          <span className="mt-0.5 shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] uppercase text-[var(--text-secondary)]">
                            {m.role}
                          </span>
                          <span className="min-w-0 break-words text-[var(--text-primary)]">{m.content.slice(0, 260)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
                {!sessionsLoading && sessions.length === 0 && recallResults.length === 0 && (
                  <p className="text-[12px] text-[var(--text-secondary)]">No saved chats yet.</p>
                )}
              </div>
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-4">
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newMemoryText.trim()) return;
                  await onCreateMemory(newMemoryText.trim(), 'personal');
                  setNewMemoryText('');
                  flashSaved('Memory added');
                }}
                className="flex items-center gap-2"
              >
                <Input
                  size="lg"
                  className="flex-1"
                  value={newMemoryText}
                  onValueChange={setNewMemoryText}
                  placeholder="Add a permanent fact for Mark to remember…"
                  aria-label="New memory fact"
                />
                <Button
                  type="submit"
                  size="lg"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                  disabled={!newMemoryText.trim()}
                >
                  Save
                </Button>
              </form>
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              {displayedMemories.map((m) => (
                <div key={m.id} className="flex items-start justify-between gap-3 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] uppercase font-medium text-[var(--text-secondary)]">
                        {m.scope}
                      </span>
                      {m.kind && (
                        <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] uppercase font-medium text-[var(--accent-primary,#3291FF)]">
                          {m.kind}
                        </span>
                      )}
                      {(m.sourceType || m.source) && (
                        <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                          {m.sourceType || m.source}
                        </span>
                      )}
                      {m.status === 'pending' && <Badge dotColor="#f59e0b">Review</Badge>}
                    </div>
                    <div className="mt-1 break-words text-[13.5px] text-[var(--text-primary)]">{m.content}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {m.status === 'pending' && (
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                        onClick={() => onUpdateMemory(m.id, { status: 'accepted' })}
                      >
                        Approve
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      className={`w-8 !px-0 ${m.pinned ? 'text-[var(--color-info)]' : ''}`}
                      aria-label={m.pinned ? 'Unpin memory' : 'Pin memory'}
                      title={m.pinned ? 'Unpin (stop always including)' : 'Pin to always include'}
                      onClick={() => onUpdateMemory(m.id, { pinned: !m.pinned })}
                      icon={<HugeiconsIcon icon={Layers01Icon} size={16} strokeWidth={2.5} />}
                    />
                    <Button
                      type="button"
                      size="sm"
                      material="clear"
                      className="w-8 !px-0"
                      aria-label="Delete memory"
                      onClick={() => onDeleteMemory(m.id)}
                      icon={<MarkDeleteIcon />}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* PROFILE */}
        {section === 'profile' && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await onUpdatePreferences({
                name: profileName,
                avatarText: profileName.charAt(0).toUpperCase() || 'V',
                preferredHonorific: profileHonorific,
                location: profileLocation,
              });
              flashSaved('Profile updated');
            }}
            className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5 space-y-4"
          >
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Display Name</label>
              <Input
                size="md"
                className="w-full"
                value={profileName}
                onValueChange={setProfileName}
                aria-label="Display Name"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Honorific</label>
              <Input
                size="md"
                className="w-full"
                value={profileHonorific}
                onValueChange={setProfileHonorific}
                aria-label="Honorific"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">City / Weather Location</label>
              <Input
                size="md"
                className="w-full"
                value={profileLocation}
                onValueChange={setProfileLocation}
                aria-label="City or Weather Location"
              />
            </div>
            <div className="flex justify-end">
              <Button type="submit" size="md" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]">
                Save Profile
              </Button>
            </div>
          </form>
        )}

        {/* SOUL */}
        {section === 'soul' && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await onUpdatePreferences({ soulPrompt: soulText });
              flashSaved('Soul updated');
            }}
            className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5 space-y-3"
          >
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Mark Soul &amp; Instructions</div>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              Defines Mark’s core demeanor, honorifics, and when it produces Generative UI widgets and Pages.
            </p>
            <div className="flex flex-wrap gap-1.5" data-testid="soul-preset-chips">
              {[
                { label: 'Professional', text: 'Write in a polished, professional tone. Complete sentences, courteous, no slang.' },
                { label: 'Friendly', text: 'Write like a warm, friendly peer. Relaxed and human; light humour is ok.' },
                { label: 'Efficient', text: 'Be efficient and direct. Lead with the answer, minimal words, no filler.' },
                { label: 'Direct JARVIS', text: "Direct JARVIS mode: crisp, decisive, chief-of-staff clarity. Short sentences, options with a clear pick, no corporate filler, no 'sir'." },
              ].map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => setSoulText(preset.text)}
                  data-testid={`soul-preset-${preset.label.toLowerCase().replace(/[^a-z]+/g, '-')}`}
                  className="press-scale inline-flex min-h-9 cursor-pointer items-center rounded-full border border-[var(--stroke-secondary)] bg-[var(--fill-tertiary)] px-3 text-[12px] font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--hover-wash)]"
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <textarea
              rows={6}
              value={soulText}
              onChange={(e) => setSoulText(e.target.value)}
              aria-label="Mark Soul and Instructions"
              className="w-full rounded-2xl bg-[var(--cell-bg)] p-3.5 text-[13.5px] leading-relaxed text-[var(--text-primary)] border border-[var(--stroke-secondary)] transition-colors duration-200 focus:outline-none focus-visible:border-[var(--stroke-composer)]"
            />
            <div className="flex justify-end">
              <Button type="submit" size="md" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]">
                Save Soul
              </Button>
            </div>
          </form>
        )}

        {/* API KEYS & MODELS */}
        {section === 'api-keys' && (
          <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5 space-y-4">
            <div
              className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-2"
              data-testid="mark-engine-card"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <HugeiconsIcon icon={CpuIcon} className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      Mark Engine (<span className="font-semibold">Anvaya.sh</span>)
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      TUI &amp; GUI Stripped — Attached to Mark UI
                    </div>
                  </div>
                </div>
                <Badge dotColor={markEngineStatus?.ready ? '#10b981' : '#94a3b8'}>
                  {!markEngineStatus ? 'Sync' : markEngineStatus.warming ? 'Warming up' :
                    markEngineStatus.ready ? 'Online' : markEngineStatus.available ? 'Not ready' : 'Idle'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] pt-1 border-t border-[var(--stroke-secondary)]">
                <span>Agent: <strong className="text-[var(--text-primary)]">Mark</strong></span>
                <span>·</span>
                <span>Institute: <strong className="text-[var(--text-primary)]">{markEngineStatus?.vendor || 'Anvaya.sh'}</strong></span>
                <span>·</span>
                <span className="tabular-nums">
                  Tools: <strong className="text-[var(--text-primary)]">{markEngineStatus?.toolsCount ?? '—'}</strong>
                </span>
              </div>
            </div>

            {/* Google Antigravity OmniRoute OAuth Card */}
            <div className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                    Google Antigravity OAuth
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)] truncate">
                    {agyStatus?.oauth?.connected
                      ? `OmniRoute OAuth · ${agyStatus.oauth.email || 'Authenticated'}`
                      : agyStatus?.authenticated
                        ? `Authenticated via agy CLI (${agyStatus.models.length} models)`
                        : 'Sign in with Google Antigravity OAuth or paste refresh token'}
                  </div>
                </div>
                <Badge dotColor={agyStatus?.oauth?.connected || agyStatus?.authenticated ? '#10b981' : '#94a3b8'}>
                  {agyStatus?.oauth?.connected || agyStatus?.authenticated ? 'Active' : 'Setup'}
                </Badge>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <ButtonGroup size="lg" material="clear" aria-label="Antigravity OAuth actions">
                  <ButtonGroupItem
                    disabled={oauthBusy}
                    onClick={async () => {
                      setOauthBusy(true);
                      setOauthError('');
                      try {
                        const { authUrl } = await api.startAntigravityOAuth();
                        window.open(authUrl, '_blank', 'noopener,noreferrer');
                      } catch (err) {
                        setOauthError(err instanceof Error ? err.message : 'Unable to start Google OAuth');
                      } finally {
                        setOauthBusy(false);
                      }
                    }}
                  >
                    {agyStatus?.oauth?.connected ? 'Reconnect Google' : 'Connect Google Antigravity'}
                  </ButtonGroupItem>
                  <ButtonGroupItem onClick={() => setShowOauthImport((v) => !v)}>
                    {showOauthImport ? 'Hide Paste' : 'Paste Token'}
                  </ButtonGroupItem>
                  {agyStatus?.oauth?.connected && (
                    <ButtonGroupItem
                      disabled={oauthBusy}
                      onClick={async () => {
                        setOauthBusy(true);
                        try {
                          await api.logoutAntigravityOAuth();
                          const next = await fetch('/api/antigravity/status').then((r) => r.json());
                          setAgyStatus(next);
                          flashSaved('OAuth disconnected');
                        } finally {
                          setOauthBusy(false);
                        }
                      }}
                    >
                      Disconnect
                    </ButtonGroupItem>
                  )}
                </ButtonGroup>

                <Popover>
                  <PopoverTrigger
                    className="w-12 !px-0"
                    aria-label="OAuth details"
                  >
                    <MarkInfoIcon />
                  </PopoverTrigger>
                  <PopoverContent over="edge" side="bottom" className="w-80">
                    <PopoverTitle>Google Antigravity &amp; Keys</PopoverTitle>
                    <PopoverDescription>
                      Google Antigravity OAuth powers the Mark/Mark agent harness. Add a Gemini API Key for direct Gemini 4 Live audio streaming, and a Groq API Key for Whisper transcription.
                    </PopoverDescription>
                  </PopoverContent>
                </Popover>
              </div>
              {showOauthImport && (
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    size="md"
                    className="flex-1"
                    value={oauthTokenInput}
                    onValueChange={setOauthTokenInput}
                    placeholder="Paste callback URL or 1//... refresh_token"
                    aria-label="OAuth token or callback URL"
                  />
                  <Button
                    type="button"
                    size="md"
                    material="tinted"
                    className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                    disabled={oauthBusy || !oauthTokenInput.trim()}
                    onClick={async () => {
                      setOauthBusy(true);
                      setOauthError('');
                      try {
                        await api.importAntigravityOAuth(oauthTokenInput.trim());
                        setOauthTokenInput('');
                        setShowOauthImport(false);
                        const next = await fetch('/api/antigravity/status').then((r) => r.json());
                        setAgyStatus(next);
                        flashSaved('Google Antigravity OAuth connected');
                      } catch (err) {
                        setOauthError(err instanceof Error ? err.message : 'OAuth import failed');
                      } finally {
                        setOauthBusy(false);
                      }
                    }}
                  >
                    Save Token
                  </Button>
                </div>
              )}
              {oauthError && <div className="break-words text-[11.5px] text-rose-400">{oauthError}</div>}
            </div>

            <Select
              label="Active Agent Runtime"
              className="w-full"
              value={preferences.activeProvider}
              onValueChange={(val) => {
                if (!val) return;
                const provider = val as UserPreferences['activeProvider'];
                const defaultModel =
                  provider === 'antigravity'
                    ? 'gemini-4-hydrogen-low'
                    : provider === 'mark-core'
                      ? markEngineStatus?.activeModel || 'gemini-4-hydrogen-low'
                      : provider === 'openai'
                        ? 'gpt-4o'
                        : provider === 'anthropic'
                          ? 'claude-3-7-sonnet-latest'
                          : provider === 'gemini'
                            ? 'gemini-2.5-flash'
                            : provider === 'custom'
                              ? TOKENHARBOR_PROVIDER_PRESET.model
                              : 'mark-agent-v3';
                if (provider === 'custom') {
                  setCustomProviderDraft({
                    name: TOKENHARBOR_PROVIDER_PRESET.name,
                    baseUrl: TOKENHARBOR_PROVIDER_PRESET.baseUrl,
                    keyEnv: TOKENHARBOR_PROVIDER_PRESET.keyEnv,
                    model: TOKENHARBOR_PROVIDER_PRESET.model,
                  });
                  onUpdatePreferences({
                    activeProvider: provider,
                    activeModel: TOKENHARBOR_PROVIDER_PRESET.model,
                    customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
                  });
                } else {
                  onUpdatePreferences({ activeProvider: provider, activeModel: defaultModel });
                }
                flashSaved('Runtime switched');
              }}
              options={[
                { value: 'mark-core', label: 'Mark Core (Anvaya.sh — Headless Mark)' },
                { value: 'antigravity', label: 'Google Antigravity (Background OAuth)' },
                { value: 'built-in', label: 'Mark Built-In Autonomous Engine' },
                { value: 'openai', label: 'OpenAI (GPT-4o / o3)' },
                { value: 'anthropic', label: 'Anthropic (Claude Sonnet / Opus)' },
                { value: 'gemini', label: 'Google Gemini (2.5 Flash / Pro)' },
                { value: 'custom', label: 'Custom provider (OpenAI-compatible) — TokenHarbor preset' },
              ]}
            />

            {preferences.activeProvider === 'antigravity' && agyStatus && agyStatus.models.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {agyStatus.models.map((m) => (
                  <Button
                    key={m.id}
                    type="button"
                    size="sm"
                    material={preferences.activeModel === m.id ? 'tinted' : 'clear'}
                    className={preferences.activeModel === m.id ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]' : ''}
                    onClick={() => {
                      onUpdatePreferences({ activeModel: m.id });
                      flashSaved('Model switched');
                    }}
                  >
                    {m.label}
                  </Button>
                ))}
              </div>
            )}

            {preferences.activeProvider === 'custom' && (
              <div className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-3" data-testid="custom-provider-card">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium text-[var(--text-primary)]">Custom Provider</div>
                    <div className="text-[12px] text-[var(--text-secondary)] truncate">
                      {customProviderStatus
                        ? `${customProviderStatus.name} · ${customProviderStatus.model} · key ${customProviderStatus.keyConfigured ? `configured (${customProviderStatus.keySource})` : 'not found'}`
                        : 'OpenAI-compatible endpoint. Key is read from Mark agent config (~/.mark/.env).'}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    material="tinted"
                    className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                    data-testid="add-tokenharbor-provider"
                    onClick={async () => {
                      setCustomProviderDraft({
                        name: TOKENHARBOR_PROVIDER_PRESET.name,
                        baseUrl: TOKENHARBOR_PROVIDER_PRESET.baseUrl,
                        keyEnv: TOKENHARBOR_PROVIDER_PRESET.keyEnv,
                        model: TOKENHARBOR_PROVIDER_PRESET.model,
                      });
                      setModelInput(TOKENHARBOR_PROVIDER_PRESET.model);
                      await onUpdatePreferences({
                        activeProvider: 'custom',
                        activeModel: TOKENHARBOR_PROVIDER_PRESET.model,
                        customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
                      });
                      api.getCustomProviderStatus().then((d) => setCustomProviderStatus(d)).catch(() => {});
                      flashSaved('TokenHarbor provider added');
                    }}
                  >
                    Add TokenHarbor
                  </Button>
                </div>
                <p className="text-[11.5px] text-[var(--text-secondary)]">
                  TokenHarbor preset: <code>https://tokenharbor.ai/v1</code> · model <code>deepseek-v4.1-flash:free</code>. The API key is taken from Mark agent config via env var{' '}
                  <code>{TOKENHARBOR_PROVIDER_PRESET.keyEnv}</code> in <code>~/.mark/.env</code> — it is never copied into Mark&apos;s repo or database. Paste an override below only if you need a different key.
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {(
                    [
                      { id: 'name', label: 'Provider Name' },
                      { id: 'baseUrl', label: 'Base URL' },
                      { id: 'keyEnv', label: 'API Key Env Var (Mark ~/.mark/.env)' },
                      { id: 'model', label: 'Custom Provider Model' },
                    ] as const
                  ).map((field) => (
                    <div key={field.id}>
                      <label className="mb-1.5 block text-[11.5px] uppercase tracking-wider text-[var(--text-secondary)]">{field.label}</label>
                      <Input
                        size="md"
                        className="w-full"
                        value={customProviderDraft[field.id]}
                        onValueChange={(next) => setCustomProviderDraft((prev) => ({ ...prev, [field.id]: next }))}
                        aria-label={field.label}
                        data-testid={`custom-provider-${field.id}-input`}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="md"
                    material="clear"
                    onClick={async () => {
                      const slug = customProviderDraft.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'custom';
                      await onUpdatePreferences({
                        activeModel: customProviderDraft.model.trim() || TOKENHARBOR_PROVIDER_PRESET.model,
                        customProvider: {
                          name: customProviderDraft.name.trim(),
                          slug,
                          baseUrl: customProviderDraft.baseUrl.trim(),
                          keyEnv: customProviderDraft.keyEnv.trim(),
                          model: customProviderDraft.model.trim(),
                        },
                      });
                      setModelInput(customProviderDraft.model.trim());
                      api.getCustomProviderStatus().then((d) => setCustomProviderStatus(d)).catch(() => {});
                      flashSaved('Custom provider saved');
                    }}
                  >
                    Save Custom Provider
                  </Button>
                  <Button
                    type="button"
                    size="md"
                    material="clear"
                    disabled={customProviderTestBusy}
                    data-testid="test-custom-provider"
                    onClick={async () => {
                      setCustomProviderTestBusy(true);
                      setCustomProviderTestError('');
                      setCustomProviderTestResult('');
                      try {
                        const res = await api.testCustomProvider();
                        setCustomProviderTestResult(`${res.provider} · ${res.modelUsed}: ${res.reply}`);
                      } catch (err) {
                        setCustomProviderTestError(err instanceof Error ? err.message : 'Custom provider test failed');
                      } finally {
                        setCustomProviderTestBusy(false);
                      }
                    }}
                  >
                    {customProviderTestBusy ? 'Testing…' : 'Test Provider'}
                  </Button>
                </div>
                {customProviderTestResult && <div className="break-words text-[12px] text-emerald-400">{customProviderTestResult}</div>}
                {customProviderTestError && <div className="break-words text-[11.5px] text-rose-400">{customProviderTestError}</div>}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Model Identifier</label>
                <div className="flex items-center gap-2">
                  <Input
                    size="md"
                    className="flex-1"
                    value={modelInput}
                    onValueChange={setModelInput}
                    aria-label="Model Identifier"
                  />
                  <Button
                    type="button"
                    size="md"
                    material="clear"
                    onClick={async () => {
                      await onUpdatePreferences({ activeModel: modelInput.trim() });
                      flashSaved('Model saved');
                    }}
                  >
                    Apply
                  </Button>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">
                  Live Voice Model (Gemini Live Bidirectional Audio)
                </label>
                <div className="flex items-center gap-2">
                  <Input
                    size="md"
                    className="flex-1"
                    value={liveModelInput}
                    onValueChange={setLiveModelInput}
                    aria-label="Live Voice Model"
                    data-testid="live-model-input"
                  />
                  <Button
                    type="button"
                    size="md"
                    material="clear"
                    onClick={async () => {
                      await onUpdatePreferences({ liveModel: liveModelInput.trim() || 'gemini-3.8-live' });
                      flashSaved('Live model saved');
                    }}
                  >
                    Apply
                  </Button>
                </div>
              </div>
            </div>

            <div className="space-y-3 pt-2 border-t border-[var(--stroke-secondary)]">
              {(
                [
                  { id: 'groq', label: 'GROQ API KEY (Mic Whisper Transcription)' },
                  { id: 'gemini', label: 'GEMINI API KEY (Gemini 4 Live Audio)' },
                  { id: 'openai', label: 'OPENAI API KEY' },
                  { id: 'anthropic', label: 'ANTHROPIC API KEY' },
                  { id: 'custom', label: 'CUSTOM PROVIDER API KEY (optional override — default: Mark ~/.mark/.env)' },
                ] as const
              ).map((prov) => (
                <div key={prov.id}>
                  <label className="mb-1.5 block text-[11.5px] uppercase tracking-wider text-[var(--text-secondary)]">
                    {prov.label}
                  </label>
                  <div className="flex items-center gap-2">
                    <Input
                      size="md"
                      className="flex-1"
                      type="password"
                      value={apiKeyDrafts[prov.id] || ''}
                      onValueChange={(next) => setApiKeyDrafts((prev) => ({ ...prev, [prov.id]: next }))}
                      placeholder={`Enter ${prov.id} key (stored locally in data/mark.db)`}
                      aria-label={prov.label}
                      data-testid={`api-key-${prov.id}-input`}
                    />
                    <Button
                      type="button"
                      size="md"
                      material="clear"
                      onClick={async () => {
                        await onUpdatePreferences({ apiKeys: { [prov.id]: apiKeyDrafts[prov.id] || '' } });
                        flashSaved('Key saved');
                      }}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* DATA & EXPORT */}
        {section === 'data' && (
          <div className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5 space-y-4">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Personal Data Archive</div>
            <p className="text-[13px] text-[var(--text-secondary)]">
              Export every thread, generated card, Page, Home widget, scheduled task, and accepted memory in structured JSON.
            </p>
            <Button
              asChild
              size="lg"
              material="tinted"
              className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
              icon={<MarkDownloadIcon />}
            >
              <a href="/api/export" download="mark-data-export.json">
                Export All Data (.json)
              </a>
            </Button>
          </div>
        )}

        {/* COMPUTER USE, BROWSER & MICRO-VM (Accordion tiles) */}
        {section === 'computer-use' && (
          <div className="space-y-4" data-testid="computer-use-section">
            {computerUseError && (
              <div className="break-words rounded-2xl border border-rose-500/30 bg-rose-500/15 px-4 py-2.5 text-[12.5px] text-rose-300">
                {computerUseError}
              </div>
            )}

            <Accordion variant="tiles" multiple defaultValue={['mode', 'microvm']}>
              <AccordionItem value="mode">
                <AccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Execution Target Mode</span>
                    <span className="shrink-0 rounded-full bg-[var(--fill-primary)]/20 px-2.5 py-0.5 text-[11px] font-medium text-[var(--color-info)]">
                      {preferences.computerUseMode === 'browser-cdp'
                        ? (isMarkBrowserEngine ? 'Gecko' : 'CDP')
                        : preferences.computerUseMode === 'host'
                          ? 'Host'
                          : 'VM'}
                    </span>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {(
                        [
                          { id: 'microvm', label: 'Micro-VM Isolated', desc: 'Sandboxed Docker Xvfb + Chromium' },
                          { id: 'browser-cdp', label: 'Connected Browser', desc: isMarkBrowserEngine ? 'Control tabs in Mark Browser' : 'Control active Chromium tabs via CDP' },
                          { id: 'host', label: 'Full Host Computer', desc: 'Whole-desktop grim / hyprctl / ydotool' },
                        ] as const
                      ).map((m) => {
                        const selected = (preferences.computerUseMode || 'microvm') === m.id;
                        return (
                          <div
                            key={m.id}
                            role="button"
                            tabIndex={0}
                            data-testid={`computer-use-mode-${m.id}`}
                            onClick={async () => {
                              if (m.id === 'host' && !preferences.hostControlAllowed) {
                                setHostConfirmOpen(true);
                                return;
                              }
                              await onUpdatePreferences({ computerUseMode: m.id as ComputerUseMode });
                              flashSaved(`Mode: ${m.label}`);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                void onUpdatePreferences({ computerUseMode: m.id as ComputerUseMode });
                              }
                            }}
                            className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                              selected
                                ? 'border-[#3291FF]/60 bg-[var(--fill-tertiary)]'
                                : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                            }`}
                          >
                            <div className="text-[13px] font-medium text-[var(--text-primary)]">{m.label}</div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{m.desc}</div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem value="microvm">
                <AccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Docker Micro-VM</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${computerUseStatus?.microvm?.running ? 'bg-emerald-500/20 text-emerald-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {computerUseStatus?.microvm?.running ? 'Live' : 'Idle'}
                    </span>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12px] text-[var(--text-secondary)]">
                        {computerUseStatus?.microvm?.containerName || 'mark-microvm'} · CDP :{computerUseStatus?.microvm?.cdpPort ?? 9223}
                      </span>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          material="tinted"
                          className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                          disabled={vmBusy}
                          data-testid="microvm-toggle-btn"
                          onClick={async () => {
                            setVmBusy(true);
                            setComputerUseError('');
                            try {
                              if (computerUseStatus?.microvm?.running) {
                                await api.stopMicroVm();
                                flashSaved('Micro-VM stopped');
                              } else {
                                await api.startMicroVm();
                                flashSaved('Micro-VM started');
                              }
                              await refreshComputerUse();
                            } catch (err) {
                              setComputerUseError(err instanceof Error ? err.message : 'Micro-VM toggle failed');
                            } finally {
                              setVmBusy(false);
                            }
                          }}
                        >
                          {vmBusy ? 'Working…' : computerUseStatus?.microvm?.running ? 'Stop VM' : 'Start VM'}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          material="clear"
                          disabled={vmBusy}
                          icon={<MarkCameraIcon />}
                          onClick={async () => {
                            setVmBusy(true);
                            setComputerUseError('');
                            try {
                              const shot = await api.screenshotMicroVm();
                              setVmScreenshot(shot.base64Png);
                              flashSaved('Captured VM screen');
                            } catch (err) {
                              setComputerUseError(err instanceof Error ? err.message : 'Screenshot failed');
                            } finally {
                              setVmBusy(false);
                            }
                          }}
                        >
                          Screenshot
                        </Button>
                        {computerUseStatus?.microvm?.noVncUrl && (
                          <Button
                            asChild
                            size="sm"
                            material="clear"
                            icon={<HugeiconsIcon icon={ArrowUpRight01Icon} />}
                            iconPosition="end"
                          >
                            <a href={computerUseStatus.microvm.noVncUrl} target="_blank" rel="noreferrer">
                              noVNC
                            </a>
                          </Button>
                        )}
                      </div>
                    </div>

                    {vmScreenshot && (
                      <div className="overflow-hidden rounded-2xl border border-[var(--stroke-primary)] bg-black/50">
                        <img
                          src={vmScreenshot.startsWith('data:') ? vmScreenshot : `data:image/png;base64,${vmScreenshot}`}
                          alt="Micro-VM Live Screen"
                          className="w-full max-h-[240px] object-contain"
                        />
                      </div>
                    )}

                    <form
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!vmExecCmd.trim() || vmBusy) return;
                        setVmBusy(true);
                        setComputerUseError('');
                        try {
                          const res = await api.execMicroVmCommand(vmExecCmd.trim());
                          setVmExecResult(res);
                        } catch (err) {
                          setComputerUseError(err instanceof Error ? err.message : 'VM exec failed');
                        } finally {
                          setVmBusy(false);
                        }
                      }}
                      className="flex items-center gap-2"
                    >
                      <Input
                        size="md"
                        className="flex-1"
                        start={<HugeiconsIcon icon={ComputerTerminal01Icon} />}
                        value={vmExecCmd}
                        onValueChange={setVmExecCmd}
                        placeholder="Run command inside Micro-VM…"
                        aria-label="Micro-VM command"
                      />
                      <Button type="submit" size="md" material="clear" disabled={vmBusy}>
                        Run
                      </Button>
                    </form>

                    {vmExecResult && (
                      <pre className="mark-scroll max-h-[140px] overflow-auto rounded-xl border border-[var(--stroke-secondary)] bg-black/40 p-2.5 text-[11.5px] font-mono text-[var(--text-primary)] whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {vmExecResult.stdout || vmExecResult.stderr || `Exit ${vmExecResult.exitCode}`}
                      </pre>
                    )}
                  </div>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem value="browser">
                <AccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>{isMarkBrowserEngine ? 'Mark Browser (Gecko)' : 'Agent Browser (Chromium CDP)'}</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${computerUseStatus?.browser?.connected || computerUseStatus?.zenBridge?.connected ? 'bg-emerald-500/20 text-emerald-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {computerUseStatus?.zenBridge?.connected
                        ? 'Linked'
                        : computerUseStatus?.browser?.connected
                          ? 'Active'
                          : 'Ready'}
                    </span>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2" role="group" aria-label="Browser engine">
                      {(
                        [
                          { id: 'mark', label: 'Mark Browser (Gecko)', desc: 'Default. Mark’s dedicated isolated Gecko browser — separate from your personal browser. Verification pauses for you to complete manually.' },
                          { id: 'chromium-cdp', label: 'Chromium CDP (legacy)', desc: 'Explicit legacy option. Isolated Chromium controlled via CDP.' },
                        ] as const
                      ).map((engineOption) => {
                        const selected = browserEngine === engineOption.id;
                        return (
                          <div
                            key={engineOption.id}
                            role="button"
                            tabIndex={0}
                            data-testid={`browser-engine-${engineOption.id}`}
                            onClick={async () => {
                              await onUpdatePreferences({ browserEngine: engineOption.id });
                              flashSaved(`Browser engine: ${engineOption.label}`);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                void onUpdatePreferences({ browserEngine: engineOption.id });
                              }
                            }}
                            className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                              selected
                                ? 'border-[#3291FF]/60 bg-[var(--fill-tertiary)]'
                                : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                            }`}
                          >
                            <div className="text-[13px] font-medium text-[var(--text-primary)]">{engineOption.label}</div>
                            <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{engineOption.desc}</div>
                          </div>
                        );
                      })}
                    </div>

                    <ButtonGroup size="sm" material="clear" aria-label="Browser actions">
                      <ButtonGroupItem
                        disabled={browserBusy}
                        data-testid="launch-cdp-browser-btn"
                        onClick={async () => {
                          setBrowserBusy(true);
                          setComputerUseError('');
                          try {
                            if (isMarkBrowserEngine) {
                              const preview = await api.getAgentBrowserPreview(true);
                              if (!preview.connected) throw new Error(preview.error || 'Mark Browser did not start');
                              flashSaved('Mark Browser launched');
                            } else {
                              await api.launchConnectedBrowser();
                              flashSaved('Agent Browser launched');
                            }
                            await refreshComputerUse();
                          } catch (err) {
                            setComputerUseError(err instanceof Error ? err.message : 'Failed to launch browser');
                          } finally {
                            setBrowserBusy(false);
                          }
                        }}
                      >
                        <HugeiconsIcon icon={Globe02Icon} />
                        <span>{browserBusy ? 'Launching…' : isMarkBrowserEngine ? 'Launch Mark Browser' : 'Launch Agent Browser'}</span>
                      </ButtonGroupItem>
                      <ButtonGroupItem
                        data-testid="open-zen-bridge-btn"
                        onClick={async () => {
                          const r = await api.openZenDebugging();
                          flashSaved(r.ok ? 'Opened Zen about:debugging' : 'Zen Native Manifest ready');
                          await refreshComputerUse();
                        }}
                      >
                        Sync / Load Zen Extension
                      </ButtonGroupItem>
                      <ButtonGroupItem
                        disabled={zenSyncBusy || !computerUseStatus?.zenBridge?.connected}
                        data-testid="sync-zen-session-btn"
                        title={computerUseStatus?.zenBridge?.connected ? 'Copy signed-in Zen cookies into Mark Browser' : 'Connect Zen Bridge first (Sync / Load Zen Extension)'}
                        onClick={async () => {
                          setZenSyncBusy(true);
                          setComputerUseError('');
                          try {
                            const r = await api.syncZenSession();
                            if (!r.ok) throw new Error(r.error || 'Zen session sync failed');
                            const data = (r.data ?? {}) as { zenSyncedCookies?: unknown; cookiesSynced?: unknown };
                            const n = typeof data.zenSyncedCookies === 'number'
                              ? data.zenSyncedCookies
                              : typeof data.cookiesSynced === 'number'
                                ? data.cookiesSynced
                                : null;
                            setZenSyncedCount(n);
                            flashSaved(n != null ? `Synced ${n} signed-in cookie${n === 1 ? '' : 's'} to Mark Browser` : 'Zen session synced to Mark Browser');
                            await refreshComputerUse();
                          } catch (err) {
                            setComputerUseError(err instanceof Error ? err.message : 'Zen session sync failed');
                          } finally {
                            setZenSyncBusy(false);
                          }
                        }}
                      >
                        <span>{zenSyncBusy ? 'Syncing…' : 'Sync signed-in session cookies'}</span>
                      </ButtonGroupItem>
                    </ButtonGroup>

                    <div className="text-[12px] leading-relaxed text-[var(--text-secondary)] space-y-1" data-testid="sync-zen-session-guidance">
                      {computerUseStatus?.zenBridge?.connected ? (
                        <p>
                          Zen Bridge is connected
                          {(computerUseStatus?.zenBridge?.syncedCookiesCount ?? 0) > 0
                            ? ` — ${computerUseStatus?.zenBridge?.syncedCookiesCount} signed-in cookies available from Zen`
                            : ''}
                          . Sync copies them into Mark Browser’s isolated Gecko profile (your Zen profile itself is never touched or driven).
                        </p>
                      ) : (
                        <p>
                          Zen Bridge is not connected yet — use “Sync / Load Zen Extension” above and enable it in Zen, then sync signed-in cookies here.
                        </p>
                      )}
                      <p>
                        Syncing signed-in cookies from Zen — and preferring web_search for research — avoids repeated “I am not a robot” checks. Real CAPTCHAs still pause for you to complete in the Browser workspace; Mark never solves them automatically.
                      </p>
                      {zenSyncedCount != null && (
                        <p role="status" data-testid="sync-zen-session-status">
                          {zenSyncedCount} signed-in cookie{zenSyncedCount === 1 ? '' : 's'} synced to Mark Browser.
                        </p>
                      )}
                    </div>
                    {isMarkBrowserEngine ? (
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        CDP attach is for the legacy Chromium engine only. Mark Browser (Gecko) needs no CDP URL — launch it above, then use the Browser workspace to watch or take over.
                      </div>
                    ) : (
                    <div className="flex items-center gap-2">
                      <Input
                        size="md"
                        className="flex-1"
                        value={cdpUrlInput}
                        onValueChange={setCdpUrlInput}
                        placeholder="http://127.0.0.1:9222"
                        aria-label="Browser CDP URL"
                      />
                      <Button
                        type="button"
                        size="md"
                        material="clear"
                        disabled={browserBusy}
                        onClick={async () => {
                          setBrowserBusy(true);
                          setComputerUseError('');
                          try {
                            await onUpdatePreferences({ connectedBrowserCdpUrl: cdpUrlInput.trim() });
                            await api.attachBrowserCdp(cdpUrlInput.trim());
                            await refreshComputerUse();
                            flashSaved('CDP attached');
                          } catch (err) {
                            setComputerUseError(err instanceof Error ? err.message : 'Failed to attach CDP');
                          } finally {
                            setBrowserBusy(false);
                          }
                        }}
                      >
                        Attach CDP
                      </Button>
                    </div>
                    )}
                  </div>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem value="host">
                <AccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Host Desktop Control &amp; Audit Log</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${preferences.hostControlAllowed ? 'bg-amber-500/20 text-amber-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {preferences.hostControlAllowed ? 'Active' : 'Safe'}
                    </span>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center justify-between gap-3 rounded-[16px] border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3" data-testid="full-access-row">
                      <div>
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">Full access</div>
                        <div className="text-[12px] text-[var(--text-secondary)]">Coder + PA mode, like Codex full access: host shell, files anywhere, desktop and browser control without approval prompts. Emergency Stop below revokes it.</div>
                      </div>
                      <div className="shrink-0" data-testid="full-access-toggle">
                        <Switch
                          checked={Boolean(preferences.fullAccess)}
                          aria-label="Full access"
                          size="md"
                          color="#f59e0b"
                          onChange={async (next) => {
                            if (next) {
                              // Full Access is broader than Host Control and was
                              // previously enabled with no confirmation at all.
                              setFullAccessConfirmOpen(true);
                              return;
                            }
                            await onUpdatePreferences({ fullAccess: false });
                            await refreshComputerUse();
                            flashSaved('Full access off');
                          }}
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        Off by default. Allows screen capture (grim), OCR (tesseract), window focus, and input.
                      </div>
                      <div className="shrink-0" data-testid="host-control-toggle">
                        <Switch
                          checked={Boolean(preferences.hostControlAllowed)}
                          aria-label="Host control"
                          size="md"
                          color="#f59e0b"
                          onChange={async (next) => {
                            if (!next) {
                              await onUpdatePreferences({
                                hostControlAllowed: false,
                                fullAccess: false,
                                computerUseMode: preferences.computerUseMode === 'host' ? 'microvm' : preferences.computerUseMode,
                              });
                              await refreshComputerUse();
                              flashSaved('Host control disabled');
                            } else {
                              setHostConfirmOpen(true);
                            }
                          }}
                        />
                      </div>
                    </div>

                    <div data-testid="emergency-stop-btn">
                      <SlideToConfirm
                        size="sm"
                        fillClassName="bg-rose-600 text-white"
                        pendingLabel="Halting…"
                        successLabel="Halted"
                        resetAfter={1600}
                        icon={<HugeiconsIcon icon={LockIcon} size={16} />}
                        onConfirm={async () => {
                          await api.abortComputerUse().catch(() => {});
                          await onUpdatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' });
                          await api.stopMicroVm().catch(() => {});
                          await refreshComputerUse();
                          flashSaved('Emergency Stop Executed');
                        }}
                      >
                        Slide for Emergency Stop All
                      </SlideToConfirm>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3" data-testid="computer-use-reset-row">
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        Emergency Stop stays on until you reset it here. Resetting only clears the stop — it does not
                        enable Host Control or Full Access.
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        material="clear"
                        className="shrink-0"
                        disabled={computerUseStatus?.aborted !== true}
                        data-testid="computer-use-reset-abort-btn"
                        onClick={async () => {
                          await api.resetComputerUseAbort();
                          await refreshComputerUse();
                          flashSaved('Emergency Stop reset — Host Control remains off unless you enable it');
                        }}
                      >
                        Reset Emergency Stop
                      </Button>
                    </div>

                    <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
                      <span className="inline-flex items-center gap-1.5">
                        <HugeiconsIcon icon={Activity01Icon} className="size-3.5" />
                        Live Audit Log ({computerUseLogs.length})
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        material="clear"
                        className="w-8 !px-0"
                        aria-label="Refresh status"
                        onClick={() => void refreshComputerUse()}
                        icon={<MarkRefreshIcon />}
                      />
                    </div>

                    <div
                      className="mark-scroll max-h-[180px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]"
                      data-testid="computer-use-audit-log"
                    >
                      {computerUseLogs.length === 0 ? (
                        <div className="px-3 py-4 text-center text-[12px] text-[var(--text-secondary)]">
                          No computer-use actions recorded yet.
                        </div>
                      ) : (
                        computerUseLogs.map((log) => (
                          <div key={log.id} className="flex items-start justify-between gap-2 px-3 py-2 text-[11.5px]">
                            <div className="min-w-0">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="min-w-0 truncate font-mono font-medium text-[var(--text-primary)]">{log.action}</span>
                                <span className="rounded bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                  {log.mode}
                                </span>
                                <Badge dotColor={!log.allowed ? '#f43f5e' : log.ok ? '#10b981' : '#f59e0b'}>
                                  {!log.allowed ? 'Deny' : log.ok ? 'OK' : 'Warn'}
                                </Badge>
                              </div>
                              {log.resultSummary && (
                                <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                  {log.resultSummary}
                                </div>
                              )}
                            </div>
                            <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-tertiary)]">
                              {new Date(log.createdAt).toLocaleTimeString()}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </AccordionContent>
              </AccordionItem>

              <AccordionItem value="handoff">
                <AccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2" data-testid="handoff-specialties-section">
                    <span>Handoff² &amp; Specialties</span>
                    <span className="shrink-0 rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                      {handoffRuns.length}
                    </span>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                        <HugeiconsIcon icon={ZapIcon} className="size-3.5" />
                        Batched multi-step automation &amp; macros
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]"
                        disabled={handoffBusy}
                        data-testid="run-sample-handoff-btn"
                        onClick={async () => {
                          setHandoffBusy(true);
                          setComputerUseError('');
                          try {
                            const target =
                              preferences.computerUseMode === 'browser-cdp' ? 'browser-cdp' : 'microvm';
                            const res = await api.runHandoffBatch({
                              target,
                              goal: 'Sample Handoff² viewport & summary check',
                              actions: [
                                { type: 'screenshot', label: 'Capture viewport' },
                                { type: 'extract', label: 'Summarize DOM' },
                              ],
                            });
                            setLastHandoffResult(res);
                            await refreshComputerUse();
                            flashSaved('Handoff² batch complete');
                          } catch (err) {
                            setComputerUseError(err instanceof Error ? err.message : 'Sample Handoff² batch failed');
                          } finally {
                            setHandoffBusy(false);
                          }
                        }}
                      >
                        {handoffBusy ? 'Running…' : 'Run Sample Handoff'}
                      </Button>
                    </div>

                    {lastHandoffResult && (
                      <div className="rounded-xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12px] flex items-center justify-between">
                        <span className="font-medium text-[var(--text-primary)]">
                          Batch {lastHandoffResult.id.slice(0, 8)} · {lastHandoffResult.steps.length} steps
                        </span>
                        <Badge dotColor={lastHandoffResult.ok ? '#10b981' : '#f59e0b'}>
                          {lastHandoffResult.ok ? 'Done' : 'Fail'}
                        </Badge>
                      </div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="mark-scroll max-h-[140px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                        {handoffRuns.length === 0 ? (
                          <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">No batched runs yet.</div>
                        ) : (
                          handoffRuns.map((run) => (
                            <div key={run.id} className="px-3 py-2 text-[11.5px]">
                              <div className="truncate font-medium text-[var(--text-primary)]">{run.goal || run.target}</div>
                              <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                                {run.stepsCount} steps · {run.durationMs}ms
                              </div>
                            </div>
                          ))
                        )}
                      </div>

                      <div className="mark-scroll max-h-[140px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                        {specialties.length === 0 ? (
                          <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">No specialties yet.</div>
                        ) : (
                          specialties.map((spec) => (
                            <div key={spec.id} className="px-3 py-2 text-[11.5px]">
                              <div className="truncate font-medium text-[var(--text-primary)]">{spec.name}</div>
                              <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                                {spec.description}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>
        )}

        {/* SECURITY & PIN */}
        {section === 'security' && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              await onUpdatePreferences({ projectLockPin: pinInput });
              flashSaved('PIN updated');
            }}
            className="rounded-[22px] border border-[var(--stroke-primary)] surface-panel p-5 space-y-4"
          >
            <div>
              <div className="text-[14px] font-medium text-[var(--text-primary)]">Project Lock PIN</div>
              <p className="text-[12.5px] text-[var(--text-secondary)] mt-0.5 mb-2">
                Used to unlock sensitive projects marked with Project Lock.
              </p>
              <div className="flex items-center gap-2">
                <Input
                  size="md"
                  className="w-48"
                  type="password"
                  value={pinInput}
                  onValueChange={setPinInput}
                  aria-label="Project Lock PIN"
                />
                <Button type="submit" size="md" material="tinted" className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)]">
                  Save PIN
                </Button>
              </div>
            </div>
            <div className="border-t border-[var(--stroke-secondary)] pt-3 text-[12.5px] text-[var(--text-secondary)]">
              Active Session: Linux Desktop · Chrome WebView · SSE Sync Active
            </div>
          </form>
        )}
      </div>

      <HostControlConfirmModal
        open={hostConfirmOpen}
        onCancel={() => setHostConfirmOpen(false)}
        onConfirm={async () => {
          setHostConfirmOpen(false);
          await onUpdatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
          await refreshComputerUse();
          flashSaved('Host control enabled');
        }}
      />
      <Dialog open={fullAccessConfirmOpen} onOpenChange={(next) => !next && setFullAccessConfirmOpen(false)}>
        <DialogContent className="w-[min(92vw,440px)] !max-w-none" data-testid="full-access-confirm-modal">
          <DialogTitle>Enable Full Access?</DialogTitle>
          <DialogDescription>
            Full Access is broader than Host Control: the agent can use the host shell, read and write files
            anywhere, and control the desktop and browser without approval prompts.
          </DialogDescription>
          <p className="mt-3 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            /cua tasks and computer control only need Host Control — Full Access is not required for them. You can
            turn Full Access off again, or trigger Emergency Stop, at any time.
          </p>
          <DialogFooter>
            <DialogClose variant="quiet" onClick={() => setFullAccessConfirmOpen(false)} data-testid="full-access-cancel-btn">
              Keep Off
            </DialogClose>
            <Button
              type="button"
              size="md"
              material="tinted"
              className="bg-amber-500 font-semibold text-black"
              data-testid="full-access-confirm-btn"
              onClick={async () => {
                setFullAccessConfirmOpen(false);
                await onUpdatePreferences({ fullAccess: true });
                await refreshComputerUse();
                flashSaved('Full access on — agent can act freely on this machine');
              }}
            >
              Enable Full Access
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
