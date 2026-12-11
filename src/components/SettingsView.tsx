import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  LarkCoreStatus,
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
import {
  Activity01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Brain01Icon,
  Calendar01Icon,
  Camera01Icon,
  ColorsIcon,
  ComputerTerminal01Icon,
  CpuIcon,
  CreditCardIcon,
  Database01Icon,
  Delete01Icon,
  Download01Icon,
  Globe02Icon,
  HelpCircleIcon,
  Key01Icon,
  LaptopIcon,
  LockIcon,
  PlayIcon,
  Plug01Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
  Shield01Icon,
  SparklesIcon,
  UserIcon,
  ZapIcon,
} from '@hugeicons/core-free-icons';
import { HarkBackIcon, HarkCloseIcon } from './HarkIcons';
import { api } from '../lib/api';
import { setPerfTier, usePerf } from '../lib/perf';
import { HostControlConfirmModal } from './ComputerUseModal';
import { GlassAccordion, GlassAccordionContent, GlassAccordionItem, GlassAccordionTrigger } from './liquid-glass/glass-accordion';
import { GlassActionButton } from './liquid-glass/glass-action-button';
import { GlassBadge } from './liquid-glass/glass-badge';
import { GlassButton } from './liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from './liquid-glass/glass-button-group';
import { GlassCard } from './liquid-glass/glass-card';
import { GlassDateReel } from './liquid-glass/glass-date-reel';
import { GlassInput } from './liquid-glass/glass-input';
import {
  GlassPopover,
  GlassPopoverContent,
  GlassPopoverDescription,
  GlassPopoverTitle,
  GlassPopoverTrigger,
} from './liquid-glass/glass-popover';
import { GlassSelect } from './liquid-glass/glass-select';
import { GlassSlideToConfirm } from './liquid-glass/glass-slide-to-confirm';
import { GlassTabs } from './liquid-glass/glass-tabs';
import { toast } from './liquid-glass/glass-toast';
import { Checkbox } from './liquid-glass/controls/Checkbox';
import { RangeSlider } from './liquid-glass/controls/RangeSlider';
import { Switch } from './liquid-glass/controls/Switch';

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
  onRunScheduledTask: (id: string) => Promise<void>;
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
    className={`flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors ${
      onClick ? 'hover:bg-[var(--hover-wash)] cursor-pointer' : 'cursor-default'
    }`}
  >
    <div className="flex items-center gap-3 min-w-0">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
        {icon}
      </span>
      <div className="min-w-0">
        <div className="text-[14px] font-medium text-[var(--text-primary)]">{title}</div>
        {subtitle && <div className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</div>}
      </div>
    </div>
    <div className="flex items-center gap-2 shrink-0 text-[var(--text-secondary)]">
      {trailing}
      {onClick && !trailing && <HugeiconsIcon icon={ArrowRight01Icon} className="size-4 opacity-60" />}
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
  const [accountQuery, setAccountQuery] = useState('');
  const [connectorsTab, setConnectorsTab] = useState<'connected' | 'suggested'>(
    connectors.some((c) => c.connected) ? 'connected' : 'suggested'
  );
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
  const [larkEngineStatus, setLarkEngineStatus] = useState<LarkCoreStatus | null>(null);
  const [extractingMemories, setExtractingMemories] = useState(false);
  const [dailyExtractResult, setDailyExtractResult] = useState<DailyMemoryExtractResult | null>(null);
  const [memoryError, setMemoryError] = useState('');
  const [sessions, setSessions] = useState<ConversationSummaryItem[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [profileLines, setProfileLines] = useState<string[]>([]);
  const [consolidating, setConsolidating] = useState(false);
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
  const [liveModelInput, setLiveModelInput] = useState(preferences.liveModel || 'gemini-4-live');
  const [pinInput, setPinInput] = useState(preferences.projectLockPin || '1234');
  const [apiKeyDrafts, setApiKeyDrafts] = useState<Record<string, string>>({
    groq: preferences.apiKeys.groq || '',
    gemini: preferences.apiKeys.gemini || '',
    openai: preferences.apiKeys.openai || '',
    anthropic: preferences.apiKeys.anthropic || '',
  });

  // Computer Use, Browser CDP & Micro-VM state
  const [computerUseStatus, setComputerUseStatus] = useState<ComputerUseStatus | null>(null);
  const [computerUseLogs, setComputerUseLogs] = useState<ComputerUseLogEntry[]>([]);
  const [vmScreenshot, setVmScreenshot] = useState<string | null>(null);
  const [vmExecCmd, setVmExecCmd] = useState('uname -a && google-chrome --version');
  const [vmExecResult, setVmExecResult] = useState<MicroVmExecResult | null>(null);
  const [vmBusy, setVmBusy] = useState(false);
  const [cdpUrlInput, setCdpUrlInput] = useState(preferences.connectedBrowserCdpUrl || 'http://127.0.0.1:9222');
  const [browserBusy, setBrowserBusy] = useState(false);
  const [hostConfirmOpen, setHostConfirmOpen] = useState(false);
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
    setLiveModelInput(preferences.liveModel || 'gemini-4-live');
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
    return () => {
      active = false;
    };
  }, [section]);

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

    let active = true;
    const pollLarkCore = () => {
      api
        .getLarkEngineStatus()
        .then((d) => {
          if (active) setLarkEngineStatus(d);
        })
        .catch(() => {
          if (active) {
            setLarkEngineStatus({
              engine: 'lark-core',
              vendor: 'Anvaya.sh',
              available: false,
              headless: true,
              error: 'Engine unreachable',
            });
          }
        });
    };
    pollLarkCore();
    const timer = setInterval(() => {
      pollLarkCore();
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
      <div className="lark-scroll fixed inset-0 z-40 overflow-y-auto px-4 pt-20 pb-16" data-testid="plans-view">
        <div className="mx-auto max-w-[920px]">
          <div className="mb-8 flex items-center justify-between gap-2">
            <GlassButton
              type="button"
              size="md"
              material="clear"
              icon={<HarkBackIcon size={16} />}
              iconPosition="start"
              onClick={() => onNavigate('hub')}
            >
              Settings
            </GlassButton>
            <GlassButton
              type="button"
              size="md"
              material="clear"
              className="w-10 !px-0"
              aria-label="Close Plans"
              icon={<HarkCloseIcon size={15} />}
              onClick={onClose}
            />
          </div>

          <h1
            className="text-center text-[38px] font-normal tracking-tight text-[var(--text-primary)] mb-8"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            Choose your Lark plan
          </h1>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="rounded-[24px] border border-[var(--stroke-primary)] glass-panel p-6 flex flex-col justify-between">
              <div>
                <div className="text-[22px] font-medium text-[var(--text-primary)]">lark pro</div>
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  $20<span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· Full Generative UI chat &amp; Home panels</li>
                  <li>· 1,000 monthly agent runs</li>
                  <li>· Unlimited Projects &amp; live Pages</li>
                </ul>
              </div>
              <GlassButton
                type="button"
                size="lg"
                material={billing.plan === 'pro' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro' ? '' : 'bg-[#3291FF] text-white'}`}
                disabled={billing.plan === 'pro'}
                onClick={() => onSwitchPlan('pro')}
              >
                {billing.plan === 'pro' ? 'Current plan' : 'Switch to pro'}
              </GlassButton>
            </div>

            <div className="rounded-[24px] border border-[var(--stroke-primary)] glass-panel p-6 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[22px] font-medium text-[var(--text-primary)]">lark pro²</span>
                  <GlassBadge dotColor="#3291FF">Top</GlassBadge>
                </div>
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  $100<span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· 5× capacity &amp; priority model routing</li>
                  <li>· Automated voice calls &amp; scheduled monitors</li>
                  <li>· Multi-step parallel research swarms</li>
                </ul>
              </div>
              <GlassButton
                type="button"
                size="lg"
                material={billing.plan === 'pro2' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro2' ? '' : 'bg-[#3291FF] text-white'}`}
                disabled={billing.plan === 'pro2'}
                onClick={() => onSwitchPlan('pro2')}
              >
                {billing.plan === 'pro2' ? 'Current plan' : 'Upgrade to pro²'}
              </GlassButton>
            </div>

            <div className="rounded-[24px] border border-[var(--stroke-primary)] glass-panel p-6 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[22px] font-medium text-[var(--text-primary)]">lark pro³</span>
                  <GlassTabs<'10x' | '20x'>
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
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {pro3Mult === '20x' ? '$400' : '$200'}
                  <span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· {pro3Mult === '20x' ? '20×' : '10×'} sustained throughput ceiling</li>
                  <li>· Dedicated background autonomous runtime</li>
                  <li>· Custom domains &amp; full organization memory</li>
                </ul>
              </div>
              <GlassButton
                type="button"
                size="lg"
                material={billing.plan === 'pro3' ? 'clear' : 'tinted'}
                className={`mt-6 w-full ${billing.plan === 'pro3' ? '' : 'bg-[#3291FF] text-white'}`}
                disabled={billing.plan === 'pro3'}
                onClick={() => onSwitchPlan('pro3', pro3Mult)}
              >
                {billing.plan === 'pro3' ? 'Current plan' : 'Upgrade to pro³'}
              </GlassButton>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const connectedList = connectors.filter((c) => c.connected);
  const suggestedList = connectors.filter(
    (c) =>
      !c.connected &&
      (!accountQuery.trim() ||
        c.name.toLowerCase().includes(accountQuery.toLowerCase()) ||
        c.description.toLowerCase().includes(accountQuery.toLowerCase()))
  );

  return (
    <div className="lark-scroll fixed inset-0 z-40 overflow-y-auto px-4 pt-20 pb-20" data-testid="settings-view">
      <div className="mx-auto max-w-[620px]">
        {/* Header Bar (40px md row) */}
        <div className="mb-5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {section !== 'hub' ? (
              <GlassButton
                type="button"
                size="md"
                material="clear"
                icon={<HarkBackIcon size={16} />}
                iconPosition="start"
                onClick={() => onNavigate('hub')}
              >
                Settings
              </GlassButton>
            ) : (
              <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">Settings</h1>
            )}
          </div>
          <GlassButton
            type="button"
            size="md"
            material="clear"
            className="w-10 !px-0"
            onClick={onClose}
            aria-label="Back to Chat"
            icon={<HarkCloseIcon size={15} />}
          />
        </div>

        {/* HUB */}
        {section === 'hub' && (
          <div className="space-y-4">
            <GlassCard className="rounded-[22px] p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[15px] font-semibold text-[var(--text-primary)]">{billing.planLabel}</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Resets in {billing.resetsInDays}d {billing.resetsInHours}h · {billing.usedCredits} / {billing.totalCredits} credits
                  </div>
                </div>
                <GlassButton
                  type="button"
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
                  onClick={() => onNavigate('plans')}
                >
                  Upgrade
                </GlassButton>
              </div>
              <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-[var(--fill-tertiary)]">
                <div
                  className="h-full rounded-full bg-[var(--fill-primary)] transition-all"
                  style={{ width: `${Math.max(4, billing.usagePercent)}%` }}
                />
              </div>
              <div className="mt-1.5 flex justify-between text-[11.5px] text-[var(--text-secondary)]">
                <span>{billing.usagePercent}% used</span>
                <span>Active cycle · Auto-renew</span>
              </div>
            </GlassCard>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              <SettingsRow
                icon={<HugeiconsIcon icon={UserIcon} className="size-4" />}
                title="Profile & Identity"
                subtitle={`${preferences.name} · ${preferences.location}`}
                onClick={() => onNavigate('profile')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Calendar01Icon} className="size-4" />}
                title="Scheduled Tasks"
                subtitle={`${scheduledTasks.filter((t) => t.enabled).length} active automations`}
                onClick={() => onNavigate('scheduled-tasks')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Plug01Icon} className="size-4" />}
                title="Connected Accounts"
                subtitle={`${connectedList.length} connected · ${connectors.length - connectedList.length} suggested`}
                onClick={() => onNavigate('connected-accounts')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={CreditCardIcon} className="size-4" />}
                title="Wallet & Lark Card"
                subtitle={`•••• ${wallet.last4} · Balance $${(wallet.balanceCents / 100).toFixed(2)}`}
                onClick={() => onNavigate('wallet')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Brain01Icon} className="size-4" />}
                title="Memory"
                subtitle={`${memories.filter((m) => m.status === 'accepted').length} facts · ${memories.filter((m) => m.status === 'pending').length} pending review`}
                onClick={() => onNavigate('memory')}
              />
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              <SettingsRow
                icon={<HugeiconsIcon icon={SparklesIcon} className="size-4" />}
                title="Lark Soul & Personality"
                subtitle="System prompt, tone, and executive style"
                onClick={() => onNavigate('soul')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Key01Icon} className="size-4" />}
                title="API Keys & Models"
                subtitle={`Active: ${preferences.activeProvider} (${preferences.activeModel})`}
                onClick={() => onNavigate('api-keys')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={LaptopIcon} className="size-4" />}
                title="Computer Use, Browser & Micro-VM"
                subtitle={`Mode: ${preferences.computerUseMode || 'microvm'} · Host Control ${preferences.hostControlAllowed ? 'Enabled' : 'Off'}`}
                testId="settings-computer-use-row"
                onClick={() => onNavigate('computer-use')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={ColorsIcon} className="size-4" />}
                title="Theme"
                subtitle={preferences.theme.charAt(0).toUpperCase() + preferences.theme.slice(1)}
                onClick={() => onNavigate('theme')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Database01Icon} className="size-4" />}
                title="Data & Export"
                subtitle="Download archive of threads, pages, and memory"
                onClick={() => onNavigate('data')}
              />
              <SettingsRow
                icon={<HugeiconsIcon icon={Shield01Icon} className="size-4" />}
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
            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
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
                      label=""
                      shape="circle"
                      size="sm"
                      color="#3291FF"
                      onChange={() => onUpdatePreferences({ theme: opt.id as ThemePreference })}
                    />
                  </div>
                );
              })}
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3">
              <div className="flex items-center justify-between gap-2" data-testid="grain-toggle-btn">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Backdrop &amp; Granular Finish</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">Organic matte film grain overlay</div>
                </div>
                <Switch
                  checked={preferences.grainOverlay ?? true}
                  label=""
                  onChange={(next) => onUpdatePreferences({ grainOverlay: next })}
                  size="md"
                  color="#3291FF"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {(
                  [
                    { id: 'ambient', label: 'Default (Black Hole & Alpine)', desc: 'Black Hole (Dark) / Etched Alpine (Light)' },
                    { id: 'kerr', label: 'Deep Space & Luminous', desc: 'Nebula (Dark) / Luminous Black Hole (Light)' },
                    { id: 'twilight', label: 'Twilight Horizon', desc: 'Diffused dusk mist artwork' },
                    { id: 'sky', label: 'Live Sky', desc: 'Real-time WebGL solar/lunar' },
                  ] as const
                ).map((wp) => {
                  const selected = (preferences.wallpaperMode || 'ambient') === wp.id;
                  return (
                    <div
                      key={wp.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => onUpdatePreferences({ wallpaperMode: wp.id })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          void onUpdatePreferences({ wallpaperMode: wp.id });
                        }
                      }}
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
                          <span className="shrink-0 rounded-full bg-[#3291FF]/20 px-2 py-0.5 text-[10.5px] font-medium text-[#3291FF]">
                            Active
                          </span>
                        )}
                      </div>
                      <div className="mt-1 text-[11.5px] text-[var(--text-secondary)]">{wp.desc}</div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div
              className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3"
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
                          <span className="shrink-0 rounded-full bg-[#3291FF]/20 px-2 py-0.5 text-[10.5px] font-medium text-[#3291FF]">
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

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Atmospheric Sky Time Preview</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Scrub solar altitude &amp; weather simulation live
                  </div>
                </div>
                {preferences.skySimHour !== null && (
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    onClick={() => onUpdatePreferences({ skySimHour: null, skySimWmoCode: null })}
                  >
                    Reset to Live
                  </GlassButton>
                )}
              </div>

              <RangeSlider
                label="Solar Hour"
                min={0}
                max={23.75}
                step={0.25}
                value={preferences.skySimHour ?? 7.2}
                onChange={(val) => onUpdatePreferences({ skySimHour: val })}
                size="md"
                color="#3291FF"
                startIcon="moon"
                endIcon="sun"
                showValue
              />

              <GlassButtonGroup size="sm" material="clear" aria-label="Weather simulation">
                {[
                  { label: 'Live', code: null },
                  { label: 'Clear', code: 0 },
                  { label: 'Cloudy', code: 2 },
                  { label: 'Haze', code: 48 },
                  { label: 'Rain', code: 63 },
                  { label: 'Storm', code: 95 },
                ].map((w) => (
                  <GlassButtonGroupItem
                    key={w.label}
                    onClick={() => onUpdatePreferences({ skySimWmoCode: w.code })}
                  >
                    {w.label}
                  </GlassButtonGroupItem>
                ))}
              </GlassButtonGroup>
            </div>
          </div>
        )}

        {/* WALLET & LARK CARD */}
        {section === 'wallet' && (
          <div className="space-y-4">
            <GlassCard
              material="tinted"
              className="rounded-[24px] bg-gradient-to-br from-zinc-700 via-zinc-900 to-black p-6 text-white shadow-xl"
            >
              <div className="flex items-center justify-between">
                <span className="text-[18px] font-semibold tracking-tight">Lark Card</span>
                <GlassBadge dotColor="#10b981">{`${Math.round(wallet.cashbackRate * 100)}%`}</GlassBadge>
              </div>
              <div className="mt-8 text-[28px] font-semibold tracking-tight tabular-nums">
                ${(wallet.balanceCents / 100).toFixed(2)}
              </div>
              <div className="mt-1 text-[12px] text-white/60">Available card balance</div>
              <div className="mt-6 flex items-center justify-between text-[13px]">
                <span className="font-mono tracking-widest">•••• •••• •••• {wallet.last4}</span>
                <span className="font-medium uppercase text-white/80">{wallet.holderName}</span>
              </div>
            </GlassCard>

            <div className="flex flex-wrap items-center gap-2">
              <GlassButton type="button" size="md" material="tinted" className="flex-1 bg-[#3291FF] text-white" onClick={() => onTopupWallet(50)}>
                + Add $50
              </GlassButton>
              <GlassButton type="button" size="md" material="clear" className="flex-1" onClick={onRedeemRewards}>
                Redeem ${(wallet.rewardsCents / 100).toFixed(2)}
              </GlassButton>
              <GlassButton
                type="button"
                size="md"
                material={wallet.frozen ? 'tinted' : 'clear'}
                className={`flex-1 ${wallet.frozen ? 'bg-rose-600 text-white' : ''}`}
                onClick={() => onUpdateWallet({ frozen: !wallet.frozen })}
              >
                {wallet.frozen ? 'Unfreeze Card' : 'Freeze Card'}
              </GlassButton>
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4">
              <div className="mb-3 text-[13px] font-semibold text-[var(--text-primary)]">Recent Activity</div>
              <div className="space-y-2.5">
                {wallet.transactions.map((tx) => (
                  <div key={tx.id} className="flex items-center justify-between text-[13px]">
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">{tx.merchant}</div>
                      <div className="text-[11.5px] text-[var(--text-secondary)]">
                        {new Date(tx.date).toLocaleDateString()} · +${(tx.cashbackCents / 100).toFixed(2)} rewards
                      </div>
                    </div>
                    <div className="text-right font-medium tabular-nums text-[var(--text-primary)]">
                      -${(tx.amountCents / 100).toFixed(2)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* Vault Secrets & Saved Cards */}
            <div
              className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3"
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
                    <GlassButton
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
                    </GlassButton>
                  )}
                  <GlassBadge>{String(vaultSecrets.length)}</GlassBadge>
                </div>
              </div>

              {vaultError && (
                <div className="rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">{vaultError}</div>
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
                        <div className="flex items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                            {sec.label}
                          </span>
                          {sec.handle && (
                            <span className="font-mono text-[10.5px] text-[var(--text-tertiary)]">{sec.handle}</span>
                          )}
                          {sec.hasTotp && <GlassBadge dotColor="#10b981">TOTP</GlassBadge>}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                          {sec.domain && <span className="truncate">{sec.domain} ·</span>}
                          {sec.maskedLoginId && <span className="font-mono">{sec.maskedLoginId} ·</span>}
                          <span className="font-mono">{sec.maskedValue}</span>
                        </div>
                      </div>
                      <GlassButton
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
                        icon={<HugeiconsIcon icon={Delete01Icon} />}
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
                    <GlassSelect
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
                  <GlassInput
                    size="lg"
                    value={vaultLabel}
                    onValueChange={setVaultLabel}
                    placeholder="Label (e.g. GitHub)"
                    aria-label="Vault secret label"
                    data-testid="vault-label-input"
                  />
                  <GlassInput
                    size="lg"
                    value={vaultDomain}
                    onValueChange={setVaultDomain}
                    placeholder="Domain (optional)"
                    aria-label="Vault domain"
                    data-testid="vault-domain-input"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <GlassInput
                    size="md"
                    value={vaultLoginId}
                    onValueChange={setVaultLoginId}
                    placeholder="Login ID / Email (blind to AI)"
                    aria-label="Vault login ID"
                    data-testid="vault-login-input"
                  />
                  <GlassInput
                    size="md"
                    type="password"
                    value={vaultTotp}
                    onValueChange={setVaultTotp}
                    placeholder="2FA TOTP Base32 (optional)"
                    aria-label="Vault TOTP secret"
                    data-testid="vault-totp-input"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <GlassInput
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
                  <GlassActionButton
                    size="lg"
                    material="tinted"
                    className="bg-[#3291FF] text-white shrink-0"
                    pendingLabel="Saving"
                    successLabel="Saved"
                    resetAfter={900}
                    onAction={saveVaultEntry}
                    disabled={vaultBusy || !vaultLabel.trim() || !vaultValue.trim()}
                    data-testid="vault-save-btn"
                  >
                    Save
                  </GlassActionButton>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* CONNECTED ACCOUNTS */}
        {section === 'connected-accounts' && (
          <div className="space-y-4" data-testid="connectors-section">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <GlassTabs<'connected' | 'suggested'>
                aria-label="Connector views"
                size="md"
                value={connectorsTab}
                onValueChange={setConnectorsTab}
                options={[
                  { value: 'connected', label: `Connected (${connectedList.length})` },
                  { value: 'suggested', label: `Suggested (${connectors.filter((c) => !c.connected).length})` },
                ]}
              />
              <span className="text-[12px] text-[var(--text-secondary)]">
                {connectors.length} integrations
              </span>
            </div>

            <GlassInput
              size="lg"
              start={<HugeiconsIcon icon={Search01Icon} />}
              value={accountQuery}
              onValueChange={setAccountQuery}
              placeholder="Search accounts & integrations…"
              aria-label="Search accounts and integrations"
              data-testid="connectors-search-input"
            />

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
                  return (
                    <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-6 text-center space-y-2.5">
                      <div className="text-[14px] font-medium text-[var(--text-primary)]">
                        {connectedList.length === 0 ? 'No connected accounts yet' : 'No matching connected accounts'}
                      </div>
                      <p className="text-[12.5px] text-[var(--text-secondary)]">
                        Connect apps from Suggested so Lark can read context and act on your behalf.
                      </p>
                      <GlassButton
                        type="button"
                        size="md"
                        material="tinted"
                        className="bg-[#3291FF] text-white"
                        onClick={() => setConnectorsTab('suggested')}
                      >
                        Browse Suggested
                      </GlassButton>
                    </div>
                  );
                }
                return (
                  <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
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
                              <span className="text-[14px] font-medium text-[var(--text-primary)]">{c.name}</span>
                              <span className="rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                                {c.category}
                              </span>
                            </div>
                            <div className="truncate text-[12px] text-[var(--text-secondary)]">
                              {c.accountLabel || c.domain} · {c.description}
                            </div>
                          </div>
                        </div>
                        <GlassButton
                          type="button"
                          size="sm"
                          material="clear"
                          onClick={() => onToggleConnector(c.id, false)}
                          data-testid={`connector-toggle-${c.id}`}
                        >
                          Disconnect
                        </GlassButton>
                      </div>
                    ))}
                  </div>
                );
              })()
            ) : (
              <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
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
                            <span className="text-[14px] font-medium text-[var(--text-primary)]">{c.name}</span>
                            <span className="rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                              {c.category}
                            </span>
                          </div>
                          <div className="truncate text-[12px] text-[var(--text-secondary)]">{c.description}</div>
                        </div>
                      </div>
                      <GlassButton
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[#3291FF] text-white shrink-0"
                        onClick={() => onToggleConnector(c.id, true)}
                        data-testid={`connector-toggle-${c.id}`}
                      >
                        Connect
                      </GlassButton>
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
            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3">
              <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">New Scheduled Automation</div>
              <GlassInput
                size="md"
                value={newTaskName}
                onValueChange={setNewTaskName}
                placeholder="Task title (e.g., Daily Hacker News Digest)"
                aria-label="Scheduled task title"
              />
              <GlassInput
                size="md"
                value={newTaskPrompt}
                onValueChange={setNewTaskPrompt}
                placeholder="Prompt for Lark to run"
                aria-label="Scheduled task prompt"
              />
              <div className="flex flex-wrap items-center gap-3">
                <GlassDateReel
                  mode="time"
                  minuteStep={5}
                  value={newTaskTime}
                  onValueChange={(next) => {
                    setNewTaskTime(next);
                    if (next) setNewTaskSchedule(`Every day at ${next}`);
                  }}
                  aria-label="Run time"
                />
                <GlassInput
                  size="md"
                  className="flex-1 min-w-[160px]"
                  value={newTaskSchedule}
                  onValueChange={setNewTaskSchedule}
                  aria-label="Schedule description"
                />
                <GlassActionButton
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white shrink-0"
                  pendingLabel="Creating"
                  successLabel="Added"
                  resetAfter={900}
                  disabled={!newTaskName.trim() || !newTaskPrompt.trim()}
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
                  icon={<HugeiconsIcon icon={PlusSignIcon} />}
                >
                  Add Task
                </GlassActionButton>
              </div>
            </div>

            <div className="space-y-3">
              {scheduledTasks.map((t) => (
                <div
                  key={t.id}
                  className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{t.name}</div>
                      <div className="text-[12px] text-[var(--text-secondary)]">{t.scheduleDescribe}</div>
                      <div className="mt-1 text-[12.5px] text-[var(--text-secondary)]">{t.prompt}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Switch
                        checked={t.enabled}
                        onChange={(next) => onToggleScheduledTask(t.id, next)}
                        size="sm"
                        color="#10b981"
                        label={t.enabled ? 'On' : 'Paused'}
                        labelSide="left"
                      />
                      <GlassButton
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[#3291FF] text-white"
                        disabled={runningTaskId === t.id}
                        onClick={async () => {
                          setRunningTaskId(t.id);
                          try {
                            await onRunScheduledTask(t.id);
                            flashSaved('Executed -> posted to Chat');
                          } finally {
                            setRunningTaskId(null);
                          }
                        }}
                        icon={<HugeiconsIcon icon={PlayIcon} />}
                      >
                        {runningTaskId === t.id ? 'Running…' : 'Run now'}
                      </GlassButton>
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
            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Daily Memory Extraction</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Distill preferences, facts, projects, contacts, routines &amp; reminders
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
                      labelSide="left"
                    />
                  </div>
                  <GlassActionButton
                    size="md"
                    material="tinted"
                    className="bg-[#3291FF] text-white"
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
                    icon={<HugeiconsIcon icon={SparklesIcon} />}
                    data-testid="extract-daily-memory-btn"
                  >
                    Extract Now
                  </GlassActionButton>
                </div>
              </div>

              {memoryError && (
                <div className="rounded-xl bg-rose-500/15 px-3 py-2 text-[12px] text-rose-300">{memoryError}</div>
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
                    <GlassBadge dotColor="#10b981">Digest</GlassBadge>
                  </div>
                  {dailyExtractResult.summary && (
                    <p className="text-[12px] text-[var(--text-secondary)]">{dailyExtractResult.summary}</p>
                  )}
                </div>
              )}
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">User Profile</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    The compact dossier Lark carries into every chat
                  </div>
                </div>
                <GlassActionButton
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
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
                  icon={<HugeiconsIcon icon={Brain01Icon} />}
                >
                  Consolidate
                </GlassActionButton>
              </div>
              {profileLines.length > 0 ? (
                <ul className="space-y-1">
                  {profileLines.map((line, i) => {
                    const clean = line.replace(/^-\s*/, '');
                    const match = clean.match(/^\*\*(.+?):\*\*\s*([\s\S]*)$/);
                    return (
                      <li key={i} className="text-[13px] leading-snug">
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
                  Nothing yet — Lark builds this from your chats automatically.
                </p>
              )}
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4 space-y-3">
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
                <GlassInput
                  size="md"
                  className="flex-1"
                  value={recallQuery}
                  onValueChange={setRecallQuery}
                  placeholder="Search past chats… e.g. 'things to buy' or 'headphones'"
                  aria-label="Search past chats"
                />
                <GlassButton
                  type="submit"
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white shrink-0"
                  disabled={recallLoading || !recallQuery.trim()}
                >
                  {recallLoading ? 'Searching…' : 'Recall'}
                </GlassButton>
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
                            <li key={i}>{b}</li>
                          ))}
                        </ul>
                      ) : (
                        <p className="text-[12.5px] text-[var(--text-secondary)]">{session.precis}</p>
                      )}
                      {matched.slice(0, 4).map((m) => (
                        <div key={m.id} className="flex items-start gap-2 text-[12px]">
                          <span className="mt-0.5 shrink-0 rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] uppercase text-[var(--text-secondary)]">
                            {m.role}
                          </span>
                          <span className="text-[var(--text-primary)]">{m.content.slice(0, 260)}</span>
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

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-4">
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
                <GlassInput
                  size="lg"
                  className="flex-1"
                  value={newMemoryText}
                  onValueChange={setNewMemoryText}
                  placeholder="Add a permanent fact for Lark to remember…"
                  aria-label="New memory fact"
                />
                <GlassButton
                  type="submit"
                  size="lg"
                  material="tinted"
                  className="bg-[#3291FF] text-white shrink-0"
                  disabled={!newMemoryText.trim()}
                >
                  Save
                </GlassButton>
              </form>
            </div>

            <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel divide-y divide-[var(--stroke-secondary)] overflow-hidden">
              {displayedMemories.map((m) => (
                <div key={m.id} className="flex items-start justify-between gap-3 px-4 py-3.5">
                  <div>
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
                      {m.status === 'pending' && <GlassBadge dotColor="#f59e0b">Review</GlassBadge>}
                    </div>
                    <div className="mt-1 text-[13.5px] text-[var(--text-primary)]">{m.content}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {m.status === 'pending' && (
                      <GlassButton
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[#3291FF] text-white"
                        onClick={() => onUpdateMemory(m.id, { status: 'accepted' })}
                      >
                        Approve
                      </GlassButton>
                    )}
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      className={`w-8 !px-0 ${m.pinned ? 'text-[#3291FF]' : ''}`}
                      aria-label={m.pinned ? 'Unpin memory' : 'Pin memory'}
                      title={m.pinned ? 'Unpin (stop always including)' : 'Pin to always include'}
                      onClick={() => onUpdateMemory(m.id, { pinned: !m.pinned })}
                      icon={<HugeiconsIcon icon={Brain01Icon} />}
                    />
                    <GlassButton
                      type="button"
                      size="sm"
                      material="clear"
                      className="w-8 !px-0"
                      aria-label="Delete memory"
                      onClick={() => onDeleteMemory(m.id)}
                      icon={<HugeiconsIcon icon={Delete01Icon} />}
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
            className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-5 space-y-4"
          >
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Display Name</label>
              <GlassInput
                size="md"
                value={profileName}
                onValueChange={setProfileName}
                aria-label="Display Name"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Honorific</label>
              <GlassInput
                size="md"
                value={profileHonorific}
                onValueChange={setProfileHonorific}
                aria-label="Honorific"
              />
            </div>
            <div>
              <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">City / Weather Location</label>
              <GlassInput
                size="md"
                value={profileLocation}
                onValueChange={setProfileLocation}
                aria-label="City or Weather Location"
              />
            </div>
            <div className="flex justify-end">
              <GlassButton type="submit" size="md" material="tinted" className="bg-[#3291FF] text-white">
                Save Profile
              </GlassButton>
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
            className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-5 space-y-3"
          >
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Lark Soul &amp; Instructions</div>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              Defines Lark’s core demeanor, honorifics, and when it produces Generative UI widgets and Pages.
            </p>
            <textarea
              rows={6}
              value={soulText}
              onChange={(e) => setSoulText(e.target.value)}
              className="w-full rounded-2xl bg-[var(--cell-bg)] p-3.5 text-[13.5px] leading-relaxed text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
            />
            <div className="flex justify-end">
              <GlassButton type="submit" size="md" material="tinted" className="bg-[#3291FF] text-white">
                Save Soul
              </GlassButton>
            </div>
          </form>
        )}

        {/* API KEYS & MODELS */}
        {section === 'api-keys' && (
          <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-5 space-y-4">
            <div
              className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-2"
              data-testid="lark-engine-card"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <HugeiconsIcon icon={CpuIcon} className="size-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                      Lark Engine (<span className="font-semibold">Anvaya.sh</span>)
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      TUI &amp; GUI Stripped — Attached to Lark Glass UI
                    </div>
                  </div>
                </div>
                <GlassBadge dotColor={larkEngineStatus?.available ? '#10b981' : '#94a3b8'}>
                  {larkEngineStatus === null ? 'Sync' : larkEngineStatus.available ? 'Online' : 'Idle'}
                </GlassBadge>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] pt-1 border-t border-[var(--stroke-secondary)]">
                <span>Agent: <strong className="text-[var(--text-primary)]">Lark</strong></span>
                <span>·</span>
                <span>Institute: <strong className="text-[var(--text-primary)]">{larkEngineStatus?.vendor || 'Anvaya.sh'}</strong></span>
                <span>·</span>
                <span className="tabular-nums">
                  Toolsets: <strong className="text-[var(--text-primary)]">{larkEngineStatus?.toolsCount ?? '—'}</strong>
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
                <GlassBadge dotColor={agyStatus?.oauth?.connected || agyStatus?.authenticated ? '#10b981' : '#94a3b8'}>
                  {agyStatus?.oauth?.connected || agyStatus?.authenticated ? 'Active' : 'Setup'}
                </GlassBadge>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <GlassButtonGroup size="lg" material="clear" aria-label="Antigravity OAuth actions">
                  <GlassButtonGroupItem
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
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem onClick={() => setShowOauthImport((v) => !v)}>
                    {showOauthImport ? 'Hide Paste' : 'Paste Token'}
                  </GlassButtonGroupItem>
                  {agyStatus?.oauth?.connected && (
                    <GlassButtonGroupItem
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
                    </GlassButtonGroupItem>
                  )}
                </GlassButtonGroup>

                <GlassPopover>
                  <GlassPopoverTrigger
                    className="w-12 !px-0"
                    aria-label="OAuth details"
                  >
                    <HugeiconsIcon icon={HelpCircleIcon} />
                  </GlassPopoverTrigger>
                  <GlassPopoverContent over="edge" side="bottom" className="w-80">
                    <GlassPopoverTitle>Google Antigravity &amp; Keys</GlassPopoverTitle>
                    <GlassPopoverDescription>
                      Google Antigravity OAuth powers the Lark/Hermes agent harness. Add a Gemini API Key for direct Gemini 4 Live audio streaming, and a Groq API Key for Whisper transcription.
                    </GlassPopoverDescription>
                  </GlassPopoverContent>
                </GlassPopover>
              </div>
              {showOauthImport && (
                <div className="flex items-center gap-2 pt-1">
                  <GlassInput
                    size="md"
                    className="flex-1"
                    value={oauthTokenInput}
                    onValueChange={setOauthTokenInput}
                    placeholder="Paste callback URL or 1//... refresh_token"
                    aria-label="OAuth token or callback URL"
                  />
                  <GlassButton
                    type="button"
                    size="md"
                    material="tinted"
                    className="bg-[#3291FF] text-white"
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
                  </GlassButton>
                </div>
              )}
              {oauthError && <div className="text-[11.5px] text-rose-400">{oauthError}</div>}
            </div>

            <GlassSelect
              label="Active Agent Runtime"
              className="w-full"
              value={preferences.activeProvider}
              onValueChange={(val) => {
                if (!val) return;
                const provider = val as UserPreferences['activeProvider'];
                const defaultModel =
                  provider === 'antigravity'
                    ? 'gemini-4-hydrogen-low'
                    : provider === 'lark-core'
                      ? larkEngineStatus?.activeModel || 'gemini-4-hydrogen-low'
                      : provider === 'openai'
                        ? 'gpt-4o'
                        : provider === 'anthropic'
                          ? 'claude-3-7-sonnet-latest'
                          : provider === 'gemini'
                            ? 'gemini-2.5-flash'
                            : 'lark-agent-v3';
                onUpdatePreferences({ activeProvider: provider, activeModel: defaultModel });
                flashSaved('Runtime switched');
              }}
              options={[
                { value: 'lark-core', label: 'Lark Core (Anvaya.sh — Headless Hermes)' },
                { value: 'antigravity', label: 'Google Antigravity (Background OAuth)' },
                { value: 'built-in', label: 'Lark Built-In Autonomous Engine' },
                { value: 'openai', label: 'OpenAI (GPT-4o / o3)' },
                { value: 'anthropic', label: 'Anthropic (Claude Sonnet / Opus)' },
                { value: 'gemini', label: 'Google Gemini (2.5 Flash / Pro)' },
              ]}
            />

            {preferences.activeProvider === 'antigravity' && agyStatus && agyStatus.models.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {agyStatus.models.map((m) => (
                  <GlassButton
                    key={m.id}
                    type="button"
                    size="sm"
                    material={preferences.activeModel === m.id ? 'tinted' : 'clear'}
                    className={preferences.activeModel === m.id ? 'bg-[#3291FF] text-white' : ''}
                    onClick={() => {
                      onUpdatePreferences({ activeModel: m.id });
                      flashSaved('Model switched');
                    }}
                  >
                    {m.label}
                  </GlassButton>
                ))}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">Model Identifier</label>
                <div className="flex items-center gap-2">
                  <GlassInput
                    size="md"
                    className="flex-1"
                    value={modelInput}
                    onValueChange={setModelInput}
                    aria-label="Model Identifier"
                  />
                  <GlassButton
                    type="button"
                    size="md"
                    material="clear"
                    onClick={async () => {
                      await onUpdatePreferences({ activeModel: modelInput.trim() });
                      flashSaved('Model saved');
                    }}
                  >
                    Apply
                  </GlassButton>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-[12px] text-[var(--text-secondary)]">
                  Live Voice Model (Gemini Live Bidirectional Audio)
                </label>
                <div className="flex items-center gap-2">
                  <GlassInput
                    size="md"
                    className="flex-1"
                    value={liveModelInput}
                    onValueChange={setLiveModelInput}
                    aria-label="Live Voice Model"
                    data-testid="live-model-input"
                  />
                  <GlassButton
                    type="button"
                    size="md"
                    material="clear"
                    onClick={async () => {
                      await onUpdatePreferences({ liveModel: liveModelInput.trim() || 'gemini-4-live' });
                      flashSaved('Live model saved');
                    }}
                  >
                    Apply
                  </GlassButton>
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
                ] as const
              ).map((prov) => (
                <div key={prov.id}>
                  <label className="mb-1.5 block text-[11.5px] uppercase tracking-wider text-[var(--text-secondary)]">
                    {prov.label}
                  </label>
                  <div className="flex items-center gap-2">
                    <GlassInput
                      size="md"
                      className="flex-1"
                      type="password"
                      value={apiKeyDrafts[prov.id] || ''}
                      onValueChange={(next) => setApiKeyDrafts((prev) => ({ ...prev, [prov.id]: next }))}
                      placeholder={`Enter ${prov.id} key (stored locally in data/lark.db)`}
                      aria-label={prov.label}
                      data-testid={`api-key-${prov.id}-input`}
                    />
                    <GlassButton
                      type="button"
                      size="md"
                      material="clear"
                      onClick={async () => {
                        await onUpdatePreferences({ apiKeys: { [prov.id]: apiKeyDrafts[prov.id] || '' } });
                        flashSaved('Key saved');
                      }}
                    >
                      Save
                    </GlassButton>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* DATA & EXPORT */}
        {section === 'data' && (
          <div className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-5 space-y-4">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Personal Data Archive</div>
            <p className="text-[13px] text-[var(--text-secondary)]">
              Export every thread, generated card, Page, Home widget, scheduled task, and accepted memory in structured JSON.
            </p>
            <GlassButton
              asChild
              size="lg"
              material="tinted"
              className="bg-[#3291FF] text-white"
              icon={<HugeiconsIcon icon={Download01Icon} />}
            >
              <a href="/api/export" download="lark-data-export.json">
                Export All Data (.json)
              </a>
            </GlassButton>
          </div>
        )}

        {/* COMPUTER USE, BROWSER & MICRO-VM (GlassAccordion tiles) */}
        {section === 'computer-use' && (
          <div className="space-y-4" data-testid="computer-use-section">
            {computerUseError && (
              <div className="rounded-2xl border border-rose-500/30 bg-rose-500/15 px-4 py-2.5 text-[12.5px] text-rose-300">
                {computerUseError}
              </div>
            )}

            <GlassAccordion variant="tiles" multiple defaultValue={['mode', 'microvm']}>
              <GlassAccordionItem value="mode">
                <GlassAccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Execution Target Mode</span>
                    <span className="shrink-0 rounded-full bg-[#3291FF]/20 px-2.5 py-0.5 text-[11px] font-medium text-[#3291FF]">
                      {preferences.computerUseMode === 'browser-cdp'
                        ? 'CDP'
                        : preferences.computerUseMode === 'host'
                          ? 'Host'
                          : 'VM'}
                    </span>
                  </div>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      {(
                        [
                          { id: 'microvm', label: 'Micro-VM Isolated', desc: 'Sandboxed Docker Xvfb + Chromium' },
                          { id: 'browser-cdp', label: 'Connected Browser', desc: 'Control active Chromium tabs via CDP' },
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
                </GlassAccordionContent>
              </GlassAccordionItem>

              <GlassAccordionItem value="microvm">
                <GlassAccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Docker Micro-VM</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${computerUseStatus?.microvm?.running ? 'bg-emerald-500/20 text-emerald-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {computerUseStatus?.microvm?.running ? 'Live' : 'Idle'}
                    </span>
                  </div>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[12px] text-[var(--text-secondary)]">
                        {computerUseStatus?.microvm?.containerName || 'lark-microvm'} · CDP :{computerUseStatus?.microvm?.cdpPort ?? 9223}
                      </span>
                      <div className="flex items-center gap-2">
                        <GlassButton
                          type="button"
                          size="sm"
                          material="tinted"
                          className="bg-[#3291FF] text-white"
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
                        </GlassButton>
                        <GlassButton
                          type="button"
                          size="sm"
                          material="clear"
                          disabled={vmBusy}
                          icon={<HugeiconsIcon icon={Camera01Icon} />}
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
                        </GlassButton>
                        {computerUseStatus?.microvm?.noVncUrl && (
                          <GlassButton
                            asChild
                            size="sm"
                            material="clear"
                            icon={<HugeiconsIcon icon={ArrowUpRight01Icon} />}
                            iconPosition="end"
                          >
                            <a href={computerUseStatus.microvm.noVncUrl} target="_blank" rel="noreferrer">
                              noVNC
                            </a>
                          </GlassButton>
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
                      <GlassInput
                        size="md"
                        className="flex-1"
                        start={<HugeiconsIcon icon={ComputerTerminal01Icon} />}
                        value={vmExecCmd}
                        onValueChange={setVmExecCmd}
                        placeholder="Run command inside Micro-VM…"
                        aria-label="Micro-VM command"
                      />
                      <GlassButton type="submit" size="md" material="clear" disabled={vmBusy}>
                        Run
                      </GlassButton>
                    </form>

                    {vmExecResult && (
                      <pre className="lark-scroll max-h-[140px] overflow-auto rounded-xl border border-[var(--stroke-secondary)] bg-black/40 p-2.5 text-[11.5px] font-mono text-[var(--text-primary)] whitespace-pre-wrap">
                        {vmExecResult.stdout || vmExecResult.stderr || `Exit ${vmExecResult.exitCode}`}
                      </pre>
                    )}
                  </div>
                </GlassAccordionContent>
              </GlassAccordionItem>

              <GlassAccordionItem value="browser">
                <GlassAccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Interconnected Agent Browser (CDP)</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${computerUseStatus?.browser?.connected || computerUseStatus?.zenBridge?.connected ? 'bg-emerald-500/20 text-emerald-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {computerUseStatus?.zenBridge?.connected
                        ? 'Linked'
                        : computerUseStatus?.browser?.connected
                          ? 'Active'
                          : 'Ready'}
                    </span>
                  </div>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  <div className="space-y-3 pt-1">
                    <GlassButtonGroup size="sm" material="clear" aria-label="Browser CDP actions">
                      <GlassButtonGroupItem
                        disabled={browserBusy}
                        data-testid="launch-cdp-browser-btn"
                        onClick={async () => {
                          setBrowserBusy(true);
                          setComputerUseError('');
                          try {
                            await api.launchConnectedBrowser();
                            await refreshComputerUse();
                            flashSaved('Agent Browser launched');
                          } catch (err) {
                            setComputerUseError(err instanceof Error ? err.message : 'Failed to launch browser');
                          } finally {
                            setBrowserBusy(false);
                          }
                        }}
                      >
                        <HugeiconsIcon icon={Globe02Icon} />
                        <span>{browserBusy ? 'Launching…' : 'Launch Agent Browser'}</span>
                      </GlassButtonGroupItem>
                      <GlassButtonGroupItem
                        data-testid="open-zen-bridge-btn"
                        onClick={async () => {
                          const r = await api.openZenDebugging();
                          flashSaved(r.ok ? 'Opened Zen about:debugging' : 'Zen Native Manifest ready');
                          await refreshComputerUse();
                        }}
                      >
                        Sync / Load Zen Extension
                      </GlassButtonGroupItem>
                    </GlassButtonGroup>

                    <div className="flex items-center gap-2">
                      <GlassInput
                        size="md"
                        className="flex-1"
                        value={cdpUrlInput}
                        onValueChange={setCdpUrlInput}
                        placeholder="http://127.0.0.1:9222"
                        aria-label="Browser CDP URL"
                      />
                      <GlassButton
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
                      </GlassButton>
                    </div>
                  </div>
                </GlassAccordionContent>
              </GlassAccordionItem>

              <GlassAccordionItem value="host">
                <GlassAccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2">
                    <span>Host Desktop Control &amp; Audit Log</span>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${preferences.hostControlAllowed ? 'bg-amber-500/20 text-amber-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'}`}>
                      {preferences.hostControlAllowed ? 'Active' : 'Safe'}
                    </span>
                  </div>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center justify-between gap-3">
                      <div className="text-[12px] text-[var(--text-secondary)]">
                        Off by default. Allows screen capture (grim), OCR (tesseract), window focus, and input.
                      </div>
                      <div data-testid="host-control-toggle">
                        <Switch
                          checked={Boolean(preferences.hostControlAllowed)}
                          label=""
                          size="md"
                          color="#f59e0b"
                          onChange={async (next) => {
                            if (!next) {
                              await onUpdatePreferences({
                                hostControlAllowed: false,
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
                      <GlassSlideToConfirm
                        size="sm"
                        fillClassName="bg-rose-600 text-white"
                        pendingLabel="Halting…"
                        successLabel="Halted"
                        resetAfter={1600}
                        icon={<HugeiconsIcon icon={Shield01Icon} />}
                        onConfirm={async () => {
                          await onUpdatePreferences({ hostControlAllowed: false, computerUseMode: 'microvm' });
                          await api.stopMicroVm().catch(() => {});
                          await refreshComputerUse();
                          flashSaved('Emergency Stop Executed');
                        }}
                      >
                        Slide for Emergency Stop All
                      </GlassSlideToConfirm>
                    </div>

                    <div className="flex items-center justify-between text-[12px] text-[var(--text-secondary)]">
                      <span className="inline-flex items-center gap-1.5">
                        <HugeiconsIcon icon={Activity01Icon} className="size-3.5" />
                        Live Audit Log ({computerUseLogs.length})
                      </span>
                      <GlassButton
                        type="button"
                        size="sm"
                        material="clear"
                        className="w-8 !px-0"
                        aria-label="Refresh status"
                        onClick={() => void refreshComputerUse()}
                        icon={<HugeiconsIcon icon={RefreshIcon} />}
                      />
                    </div>

                    <div
                      className="lark-scroll max-h-[180px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]"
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
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-medium text-[var(--text-primary)]">{log.action}</span>
                                <span className="rounded bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                  {log.mode}
                                </span>
                                <GlassBadge dotColor={!log.allowed ? '#f43f5e' : log.ok ? '#10b981' : '#f59e0b'}>
                                  {!log.allowed ? 'Deny' : log.ok ? 'OK' : 'Warn'}
                                </GlassBadge>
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
                </GlassAccordionContent>
              </GlassAccordionItem>

              <GlassAccordionItem value="handoff">
                <GlassAccordionTrigger>
                  <div className="flex w-full items-center justify-between pr-2" data-testid="handoff-specialties-section">
                    <span>Handoff² &amp; Specialties</span>
                    <GlassBadge>{String(handoffRuns.length)}</GlassBadge>
                  </div>
                </GlassAccordionTrigger>
                <GlassAccordionContent>
                  <div className="space-y-3 pt-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                        <HugeiconsIcon icon={ZapIcon} className="size-3.5" />
                        Batched multi-step automation &amp; macros
                      </span>
                      <GlassButton
                        type="button"
                        size="sm"
                        material="tinted"
                        className="bg-[#3291FF] text-white"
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
                      </GlassButton>
                    </div>

                    {lastHandoffResult && (
                      <div className="rounded-xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12px] flex items-center justify-between">
                        <span className="font-medium text-[var(--text-primary)]">
                          Batch {lastHandoffResult.id.slice(0, 8)} · {lastHandoffResult.steps.length} steps
                        </span>
                        <GlassBadge dotColor={lastHandoffResult.ok ? '#10b981' : '#f59e0b'}>
                          {lastHandoffResult.ok ? 'Done' : 'Fail'}
                        </GlassBadge>
                      </div>
                    )}

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="lark-scroll max-h-[140px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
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

                      <div className="lark-scroll max-h-[140px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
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
                </GlassAccordionContent>
              </GlassAccordionItem>
            </GlassAccordion>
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
            className="rounded-[22px] border border-[var(--stroke-primary)] glass-panel p-5 space-y-4"
          >
            <div>
              <div className="text-[14px] font-medium text-[var(--text-primary)]">Project Lock PIN</div>
              <p className="text-[12.5px] text-[var(--text-secondary)] mt-0.5 mb-2">
                Used to unlock sensitive projects marked with Project Lock.
              </p>
              <div className="flex items-center gap-2">
                <GlassInput
                  size="md"
                  className="w-48"
                  type="password"
                  value={pinInput}
                  onValueChange={setPinInput}
                  aria-label="Project Lock PIN"
                />
                <GlassButton type="submit" size="md" material="tinted" className="bg-[#3291FF] text-white">
                  Save PIN
                </GlassButton>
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
    </div>
  );
};
