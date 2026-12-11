import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  BillingSummary,
  ComputerUseLogEntry,
  ComputerUseMode,
  ComputerUseStatus,
  ConnectorItem,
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
import {
  Activity,
  ArrowLeft,
  Brain,
  CalendarClock,
  Camera,
  Check,
  ChevronRight,
  Cpu,
  CreditCard,
  Database,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  Lock,
  Monitor,
  Moon,
  OctagonAlert,
  Palette,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  User,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../lib/api';
import { HostControlConfirmModal } from './ComputerUseModal';
import { Squircle } from './Squircle';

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
  <button
    type="button"
    onClick={onClick}
    disabled={!onClick}
    data-testid={testId}
    className={`flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors ${
      onClick ? 'hover:bg-[var(--hover-wash)] cursor-pointer' : 'cursor-default'
    }`}
  >
    <div className="flex items-center gap-3 min-w-0">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
        {icon}
      </span>
      <div className="min-w-0">
        <div className="text-[14px] font-medium text-[var(--text-primary)]">{title}</div>
        {subtitle && <div className="truncate text-[12px] text-[var(--text-secondary)]">{subtitle}</div>}
      </div>
    </div>
    <div className="flex items-center gap-2 shrink-0 text-[var(--text-secondary)]">
      {trailing}
      {onClick && !trailing && <ChevronRight className="h-4 w-4 opacity-60" />}
    </div>
  </button>
);

const ConnectorBrandIcon: React.FC<{ name: string; domain: string; color: string }> = ({
  name,
  domain,
  color,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  return (
    <span
      className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--stroke-secondary)]"
      style={{ backgroundColor: imgFailed ? color : 'var(--cell-bg)' }}
    >
      {!imgFailed && domain ? (
        <img
          src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`}
          alt={name}
          onError={() => setImgFailed(true)}
          className="h-5 w-5 rounded-sm object-contain"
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
  const [accountQuery, setAccountQuery] = useState('');
  const [connectorsTab, setConnectorsTab] = useState<'connected' | 'suggested'>(
    connectors.some((c) => c.connected) ? 'connected' : 'suggested'
  );
  const [newTaskName, setNewTaskName] = useState('');
  const [newTaskPrompt, setNewTaskPrompt] = useState('');
  const [newTaskSchedule, setNewTaskSchedule] = useState('Every day at 9:00 AM');
  const [runningTaskId, setRunningTaskId] = useState<string | null>(null);
  const [newMemoryText, setNewMemoryText] = useState('');
  const [pro3Mult, setPro3Mult] = useState<'10x' | '20x'>(billing.multiplier === '20x' ? '20x' : '10x');
  const [savedNotice, setSavedNotice] = useState('');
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

  // Handoff² & Specialties (Computer Use)
  const [handoffRuns, setHandoffRuns] = useState<HandoffRunEntry[]>([]);
  const [specialties, setSpecialties] = useState<SpecialtyItem[]>([]);
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [lastHandoffResult, setLastHandoffResult] = useState<HandoffBatchResult | null>(null);

  useEffect(() => {
    if (preferences.connectedBrowserCdpUrl) {
      setCdpUrlInput(preferences.connectedBrowserCdpUrl);
    }
  }, [preferences.connectedBrowserCdpUrl]);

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
    setSavedNotice(msg);
    setTimeout(() => setSavedNotice(''), 1800);
  };

  if (section === 'plans') {
    return (
      <div className="lark-scroll fixed inset-0 z-40 overflow-y-auto px-4 pt-20 pb-16" data-testid="plans-view">
        <div className="mx-auto max-w-[920px]">
          <div className="mb-8 flex items-center justify-between">
            <button
              type="button"
              onClick={() => onNavigate('hub')}
              className="glass-regular flex items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--text-primary)] cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Settings</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="glass-regular flex h-9 w-9 items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <h1
            className="text-center text-[38px] font-normal tracking-tight text-[var(--text-primary)] mb-8"
            style={{ fontFamily: 'var(--font-serif)' }}
          >
            Choose your Lark plan
          </h1>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Pro */}
            <Squircle radius={24} className="glass-solid modeT p-6 flex flex-col justify-between">
              <div>
                <div className="text-[22px] font-medium text-[var(--text-primary)]">lark pro</div>
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  $20<span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· Full Generative UI chat & Home panels</li>
                  <li>· 1,000 monthly agent runs</li>
                  <li>· Unlimited Projects & live Pages</li>
                </ul>
              </div>
              <button
                type="button"
                onClick={() => onSwitchPlan('pro')}
                className={`mt-6 w-full rounded-full py-2.5 text-[13px] font-medium cursor-pointer ${
                  billing.plan === 'pro'
                    ? 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                    : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                }`}
              >
                {billing.plan === 'pro' ? 'Current plan' : 'Switch to pro'}
              </button>
            </Squircle>

            {/* Pro^2 */}
            <Squircle radius={24} className="glass-solid modeT p-6 flex flex-col justify-between border border-[var(--stroke-primary)]">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-[22px] font-medium text-[var(--text-primary)]">lark pro²</span>
                  <span className="rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)]">
                    Popular
                  </span>
                </div>
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  $100<span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· 5× capacity & priority model routing</li>
                  <li>· Automated voice calls & scheduled monitors</li>
                  <li>· Multi-step parallel research swarms</li>
                </ul>
              </div>
              <button
                type="button"
                onClick={() => onSwitchPlan('pro2')}
                className={`mt-6 w-full rounded-full py-2.5 text-[13px] font-medium cursor-pointer ${
                  billing.plan === 'pro2'
                    ? 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                    : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                }`}
              >
                {billing.plan === 'pro2' ? 'Current plan' : 'Upgrade to pro²'}
              </button>
            </Squircle>

            {/* Pro^3 */}
            <Squircle radius={24} className="glass-solid modeT p-6 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[22px] font-medium text-[var(--text-primary)]">lark pro³</span>
                  <div className="flex rounded-full bg-[var(--fill-tertiary)] p-0.5 text-[11px] font-medium">
                    {(['10x', '20x'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setPro3Mult(m)}
                        className={`rounded-full px-2 py-0.5 cursor-pointer ${
                          pro3Mult === m ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]' : 'text-[var(--text-secondary)]'
                        }`}
                      >
                        {m.replace('x', '×')}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mt-2 text-[28px] font-semibold tabular-nums text-[var(--text-primary)]">
                  {pro3Mult === '20x' ? '$400' : '$200'}
                  <span className="text-[13px] font-normal text-[var(--text-secondary)]"> / mo</span>
                </div>
                <ul className="mt-5 space-y-2.5 text-[13px] text-[var(--text-secondary)]">
                  <li>· {pro3Mult === '20x' ? '20×' : '10×'} sustained throughput ceiling</li>
                  <li>· Dedicated background autonomous runtime</li>
                  <li>· Custom domains & full organization memory</li>
                </ul>
              </div>
              <button
                type="button"
                onClick={() => onSwitchPlan('pro3', pro3Mult)}
                className={`mt-6 w-full rounded-full py-2.5 text-[13px] font-medium cursor-pointer ${
                  billing.plan === 'pro3'
                    ? 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                    : 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                }`}
              >
                {billing.plan === 'pro3' ? 'Current plan' : 'Upgrade to pro³'}
              </button>
            </Squircle>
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
      <div className="mx-auto max-w-[600px]">
        {/* Header Bar */}
        <div className="mb-5 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            {section !== 'hub' ? (
              <button
                type="button"
                onClick={() => onNavigate('hub')}
                className="glass-regular flex h-9 items-center gap-1.5 rounded-full border border-[var(--stroke-primary)] px-3.5 text-[13px] font-medium text-[var(--text-primary)] cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                <span>Settings</span>
              </button>
            ) : (
              <h1 className="text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">Settings</h1>
            )}
          </div>
          <div className="flex items-center gap-2">
            {savedNotice && <span className="text-[12px] text-emerald-400 font-medium">{savedNotice}</span>}
            <button
              type="button"
              onClick={onClose}
              aria-label="Back to Chat"
              className="glass-regular flex h-9 w-9 items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* HUB */}
        {section === 'hub' && (
          <div className="space-y-4">
            {/* Usage & Plan Card */}
            <Squircle radius={22} className="glass-solid modeT p-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[15px] font-semibold text-[var(--text-primary)]">{billing.planLabel}</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Resets in {billing.resetsInDays}d {billing.resetsInHours}h · {billing.usedCredits} / {billing.totalCredits} credits
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => onNavigate('plans')}
                  className="rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                >
                  Upgrade
                </button>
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
            </Squircle>

            <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
              <SettingsRow
                icon={<User className="h-4 w-4" />}
                title="Profile & Identity"
                subtitle={`${preferences.name} · ${preferences.location}`}
                onClick={() => onNavigate('profile')}
              />
              <SettingsRow
                icon={<CalendarClock className="h-4 w-4" />}
                title="Scheduled Tasks"
                subtitle={`${scheduledTasks.filter((t) => t.enabled).length} active automations`}
                onClick={() => onNavigate('scheduled-tasks')}
              />
              <SettingsRow
                icon={<Plug className="h-4 w-4" />}
                title="Connected Accounts"
                subtitle={`${connectedList.length} connected · ${connectors.length - connectedList.length} suggested`}
                onClick={() => onNavigate('connected-accounts')}
              />
              <SettingsRow
                icon={<CreditCard className="h-4 w-4" />}
                title="Wallet & Lark Card"
                subtitle={`•••• ${wallet.last4} · Balance $${(wallet.balanceCents / 100).toFixed(2)}`}
                onClick={() => onNavigate('wallet')}
              />
              <SettingsRow
                icon={<Brain className="h-4 w-4" />}
                title="Memory"
                subtitle={`${memories.filter((m) => m.status === 'accepted').length} facts · ${memories.filter((m) => m.status === 'pending').length} pending review`}
                onClick={() => onNavigate('memory')}
              />
            </Squircle>

            <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
              <SettingsRow
                icon={<Sparkles className="h-4 w-4" />}
                title="Lark Soul & Personality"
                subtitle="System prompt, tone, and executive style"
                onClick={() => onNavigate('soul')}
              />
              <SettingsRow
                icon={<KeyRound className="h-4 w-4" />}
                title="API Keys & Models"
                subtitle={`Active: ${preferences.activeProvider} (${preferences.activeModel})`}
                onClick={() => onNavigate('api-keys')}
              />
              <SettingsRow
                icon={<Laptop className="h-4 w-4" />}
                title="Computer Use, Browser & Micro-VM"
                subtitle={`Mode: ${preferences.computerUseMode || 'microvm'} · Host Control ${preferences.hostControlAllowed ? 'Enabled' : 'Off'}`}
                testId="settings-computer-use-row"
                onClick={() => onNavigate('computer-use')}
              />
              <SettingsRow
                icon={<Palette className="h-4 w-4" />}
                title="Theme"
                subtitle={preferences.theme.charAt(0).toUpperCase() + preferences.theme.slice(1)}
                onClick={() => onNavigate('theme')}
              />
              <SettingsRow
                icon={<Database className="h-4 w-4" />}
                title="Data & Export"
                subtitle="Download archive of threads, pages, and memory"
                onClick={() => onNavigate('data')}
              />
              <SettingsRow
                icon={<Shield className="h-4 w-4" />}
                title="Security & Project Lock"
                subtitle="Manage workspace PIN & active sessions"
                onClick={() => onNavigate('security')}
              />
            </Squircle>
          </div>
        )}

        {/* THEME & BACKDROP */}
        {section === 'theme' && (
          <div className="space-y-4">
            <h2 className="px-1 text-[20px] font-medium tracking-[-0.02em] text-[var(--text-primary)]">Theme</h2>
            <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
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
                  <button
                    key={opt.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => onUpdatePreferences({ theme: opt.id as ThemePreference })}
                    data-testid={`theme-option-${opt.id}`}
                    className="flex h-[58px] w-full items-center justify-between px-4 text-left hover:bg-[var(--hover-wash)] transition-colors cursor-pointer"
                  >
                    <span
                      className={`text-[14.5px] font-normal tracking-[-0.01em] ${
                        opt.id === 'auto' && !selected ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]'
                      }`}
                    >
                      {opt.label}
                    </span>
                    <span
                      className={`flex h-[18px] w-[18px] items-center justify-center rounded-full border transition-colors ${
                        selected
                          ? 'border-[var(--text-primary)]'
                          : 'border-[var(--stroke-primary)]'
                      }`}
                    >
                      {selected && <span className="h-[10px] w-[10px] rounded-full bg-[var(--text-primary)]" />}
                    </span>
                  </button>
                );
              })}
            </Squircle>

            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="text-[14px] font-medium text-[var(--text-primary)]">Backdrop & Granular Finish</div>
                <button
                  type="button"
                  onClick={() => onUpdatePreferences({ grainOverlay: !(preferences.grainOverlay ?? true) })}
                  data-testid="grain-toggle-btn"
                  className={`rounded-full px-3 py-1 text-[11.5px] font-medium cursor-pointer transition-colors ${
                    (preferences.grainOverlay ?? true)
                      ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                      : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                  }`}
                >
                  Grain: {(preferences.grainOverlay ?? true) ? 'On' : 'Off'}
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'ambient', label: 'Default (Black Hole & Alpine)', desc: 'Black Hole (Dark) / Etched Alpine (Light)' },
                    { id: 'kerr', label: 'Deep Space & Luminous Black Hole', desc: 'Nebula (Dark) / Luminous Black Hole (Light)' },
                    { id: 'twilight', label: 'Twilight Horizon', desc: 'Diffused dusk mist artwork' },
                    { id: 'sky', label: 'Live Sky', desc: 'Real-time WebGL solar/lunar' },
                  ] as const
                ).map((wp) => {
                  const selected = (preferences.wallpaperMode || 'ambient') === wp.id;
                  return (
                    <button
                      key={wp.id}
                      type="button"
                      onClick={() => onUpdatePreferences({ wallpaperMode: wp.id })}
                      data-testid={`wallpaper-mode-${wp.id}`}
                      className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                        selected
                          ? 'border-[var(--text-primary)] bg-[var(--fill-tertiary)]'
                          : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                      }`}
                    >
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">{wp.label}</div>
                      <div className="text-[11.5px] text-[var(--text-secondary)]">{wp.desc}</div>
                    </button>
                  );
                })}
              </div>
            </Squircle>

            {/* Atmospheric Shader Preview Controls */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Atmospheric Sky Time Preview</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Scrub WebGL solar altitude & weather simulation live
                  </div>
                </div>
                {preferences.skySimHour !== null && (
                  <button
                    type="button"
                    onClick={() => onUpdatePreferences({ skySimHour: null, skySimWmoCode: null })}
                    className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-primary)] cursor-pointer"
                  >
                    Reset to Live
                  </button>
                )}
              </div>

              <div>
                <div className="flex justify-between text-[12px] text-[var(--text-secondary)] mb-1">
                  <span>Solar Hour</span>
                  <span className="tabular-nums">
                    {preferences.skySimHour === null
                      ? 'Live local clock'
                      : `${Math.floor(preferences.skySimHour)}:${String(Math.round((preferences.skySimHour % 1) * 60)).padStart(2, '0')}`}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={23.75}
                  step={0.25}
                  value={preferences.skySimHour ?? 7.2}
                  onChange={(e) => onUpdatePreferences({ skySimHour: Number(e.target.value) })}
                  className="w-full accent-[var(--fill-primary)]"
                />
              </div>

              <div className="flex flex-wrap gap-1.5">
                {[
                  { label: 'Live', code: null },
                  { label: 'Clear Sky', code: 0 },
                  { label: 'Partly Cloudy', code: 2 },
                  { label: 'Haze', code: 48 },
                  { label: 'Rain', code: 63 },
                  { label: 'Storm', code: 95 },
                ].map((w) => (
                  <button
                    key={w.label}
                    type="button"
                    onClick={() => onUpdatePreferences({ skySimWmoCode: w.code })}
                    className={`rounded-full px-3 py-1 text-[12px] font-medium cursor-pointer ${
                      preferences.skySimWmoCode === w.code
                        ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                        : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
                    }`}
                  >
                    {w.label}
                  </button>
                ))}
              </div>
            </Squircle>
          </div>
        )}

        {/* WALLET & LARK CARD */}
        {section === 'wallet' && (
          <div className="space-y-4">
            {/* Metallic Card Preview */}
            <Squircle
              radius={24}
              className="relative overflow-hidden bg-gradient-to-br from-zinc-700 via-zinc-900 to-black p-6 text-white shadow-xl"
            >
              <div className="flex items-center justify-between">
                <span className="text-[18px] font-semibold tracking-tight">Lark Card</span>
                <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-medium">
                  {Math.round(wallet.cashbackRate * 100)}% Cash Back
                </span>
              </div>
              <div className="mt-8 text-[28px] font-semibold tracking-tight tabular-nums">
                ${(wallet.balanceCents / 100).toFixed(2)}
              </div>
              <div className="mt-1 text-[12px] text-white/60">Available card balance</div>
              <div className="mt-6 flex items-center justify-between text-[13px]">
                <span className="font-mono tracking-widest">•••• •••• •••• {wallet.last4}</span>
                <span className="font-medium uppercase text-white/80">{wallet.holderName}</span>
              </div>
            </Squircle>

            <div className="grid grid-cols-3 gap-2.5">
              <button
                type="button"
                onClick={() => onTopupWallet(50)}
                className="glass-solid rounded-2xl border border-[var(--stroke-primary)] py-3 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
              >
                + Add $50
              </button>
              <button
                type="button"
                onClick={onRedeemRewards}
                className="glass-solid rounded-2xl border border-[var(--stroke-primary)] py-3 text-[13px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
              >
                Redeem ${(wallet.rewardsCents / 100).toFixed(2)}
              </button>
              <button
                type="button"
                onClick={() => onUpdateWallet({ frozen: !wallet.frozen })}
                className={`rounded-2xl border py-3 text-[13px] font-medium cursor-pointer ${
                  wallet.frozen
                    ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                    : 'glass-solid border-[var(--stroke-primary)] text-[var(--text-primary)]'
                }`}
              >
                {wallet.frozen ? 'Unfreeze Card' : 'Freeze Card'}
              </button>
            </div>

            <Squircle radius={22} className="glass-solid modeT p-4">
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
            </Squircle>

            {/* Vault Secrets & Saved Cards */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3" data-testid="wallet-vault-section">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 text-[var(--text-primary)]" />
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      Vault Secrets &amp; Saved Cards
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      Model-blind AES-256-GCM Vault — login IDs, passwords &amp; TOTP inject server-side ({vaultKeyStorage?.storage || 'file'} KEK)
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  {vaultKeyStorage?.secretToolAvailable && vaultKeyStorage.storage !== 'keychain' && (
                    <button
                      type="button"
                      onClick={async () => {
                        const r = await api.migrateVaultKeyToKeychain();
                        if (r.ok) {
                          flashSaved('Key wrapped in GNOME Keyring');
                          await refreshVault();
                        } else {
                          setVaultError(r.error || 'Keychain wrap failed');
                        }
                      }}
                      className="rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                    >
                      Move KEK to Keyring
                    </button>
                  )}
                  <span className="rounded-full bg-[var(--fill-tertiary)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    {vaultSecrets.length} stored
                  </span>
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
                          <span className="rounded-md bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] uppercase font-medium text-[var(--text-secondary)]">
                            {sec.kind.replace('_', ' ')}
                          </span>
                          {sec.hasTotp && (
                            <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                              TOTP
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
                          {sec.domain && <span className="truncate">{sec.domain} ·</span>}
                          {sec.maskedLoginId && <span className="font-mono">{sec.maskedLoginId} ·</span>}
                          <span className="font-mono">{sec.maskedValue}</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteVaultSecret(sec.id);
                          await refreshVault();
                          flashSaved('Secret removed');
                        }}
                        aria-label={`Delete ${sec.label}`}
                        data-testid={`delete-vault-secret-${sec.id}`}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>

              <form
                data-testid="vault-add-form"
                onSubmit={async (e) => {
                  e.preventDefault();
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
                }}
                className="space-y-2 pt-2 border-t border-[var(--stroke-secondary)]"
              >
                <div className="text-[12px] font-medium text-[var(--text-primary)]">Add Secret / Card</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    value={vaultKind}
                    onChange={(e) => setVaultKind(e.target.value as VaultSecretItem['kind'])}
                    data-testid="vault-kind-select"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                  >
                    <option value="login">Login</option>
                    <option value="api_key">API Key</option>
                    <option value="payment_card">Payment Card</option>
                  </select>
                  <input
                    type="text"
                    value={vaultLabel}
                    onChange={(e) => setVaultLabel(e.target.value)}
                    placeholder="Label (e.g. GitHub, Visa)"
                    data-testid="vault-label-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                  />
                  <input
                    type="text"
                    value={vaultDomain}
                    onChange={(e) => setVaultDomain(e.target.value)}
                    placeholder="Domain (optional)"
                    data-testid="vault-domain-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={vaultLoginId}
                    onChange={(e) => setVaultLoginId(e.target.value)}
                    placeholder="Login ID / Email (optional, blind to AI)"
                    data-testid="vault-login-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                  <input
                    type="password"
                    value={vaultTotp}
                    onChange={(e) => setVaultTotp(e.target.value)}
                    placeholder="2FA TOTP Base32 or otpauth:// (optional)"
                    data-testid="vault-totp-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={vaultValue}
                    onChange={(e) => setVaultValue(e.target.value)}
                    placeholder={
                      vaultKind === 'payment_card'
                        ? 'Card number (masked after save)'
                        : vaultKind === 'api_key'
                          ? 'Secret API key'
                          : 'Password or token'
                    }
                    data-testid="vault-value-input"
                    className="flex-1 rounded-full border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3.5 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={vaultBusy || !vaultLabel.trim() || !vaultValue.trim()}
                    data-testid="vault-save-btn"
                    className="press-scale rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                  >
                    {vaultBusy ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </form>
            </Squircle>
          </div>
        )}

        {/* CONNECTED ACCOUNTS */}
        {section === 'connected-accounts' && (
          <div className="space-y-4" data-testid="connectors-section">
            {/* Hark Connected | Suggested Segmented Pill Header */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                className="glass-regular inline-flex items-center rounded-full border border-[var(--stroke-primary)] p-1"
                role="tablist"
                aria-label="Connector views"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={connectorsTab === 'connected'}
                  data-testid="connectors-tab-connected"
                  onClick={() => setConnectorsTab('connected')}
                  className={`rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
                    connectorsTab === 'connected'
                      ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Connected ({connectedList.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={connectorsTab === 'suggested'}
                  data-testid="connectors-tab-suggested"
                  onClick={() => setConnectorsTab('suggested')}
                  className={`rounded-full px-4 py-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
                    connectorsTab === 'suggested'
                      ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  Suggested ({connectors.filter((c) => !c.connected).length})
                </button>
              </div>
              <span className="text-[12px] text-[var(--text-secondary)]">
                {connectors.length} integrations
              </span>
            </div>

            <input
              type="text"
              value={accountQuery}
              onChange={(e) => setAccountQuery(e.target.value)}
              placeholder="Search accounts & integrations…"
              data-testid="connectors-search-input"
              className="glass-solid w-full rounded-full border border-[var(--stroke-primary)] px-4 py-2.5 text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none"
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
                    <Squircle radius={22} className="glass-solid modeT p-6 text-center space-y-2.5">
                      <div className="text-[14px] font-medium text-[var(--text-primary)]">
                        {connectedList.length === 0 ? 'No connected accounts yet' : 'No matching connected accounts'}
                      </div>
                      <p className="text-[12.5px] text-[var(--text-secondary)]">
                        Connect apps from Suggested so Lark can read context and act on your behalf.
                      </p>
                      <button
                        type="button"
                        onClick={() => setConnectorsTab('suggested')}
                        className="rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                      >
                        Browse Suggested
                      </button>
                    </Squircle>
                  );
                }
                return (
                  <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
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
                            {c.capabilities && c.capabilities.length > 0 && (
                              <div className="mt-1 truncate text-[11px] text-[var(--text-tertiary)]">
                                {c.capabilities.slice(0, 3).join(' · ')}
                              </div>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onToggleConnector(c.id, false)}
                          data-testid={`connector-toggle-${c.id}`}
                          className="press-scale shrink-0 rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                        >
                          Disconnect
                        </button>
                      </div>
                    ))}
                  </Squircle>
                );
              })()
            ) : (
              <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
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
                          {c.capabilities && c.capabilities.length > 0 && (
                            <div className="mt-1 truncate text-[11px] text-[var(--text-tertiary)]">
                              {c.capabilities.slice(0, 3).join(' · ')}
                            </div>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onToggleConnector(c.id, true)}
                        data-testid={`connector-toggle-${c.id}`}
                        className="press-scale shrink-0 rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer"
                      >
                        Connect
                      </button>
                    </div>
                  ))
                )}
              </Squircle>
            )}
          </div>
        )}

        {/* SCHEDULED TASKS */}
        {section === 'scheduled-tasks' && (
          <div className="space-y-4">
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-2.5">
              <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">New Scheduled Automation</div>
              <input
                type="text"
                value={newTaskName}
                onChange={(e) => setNewTaskName(e.target.value)}
                placeholder="Task title (e.g., Daily Hacker News Digest)"
                className="w-full rounded-xl bg-[var(--cell-bg)] px-3 py-2 text-[13px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
              <input
                type="text"
                value={newTaskPrompt}
                onChange={(e) => setNewTaskPrompt(e.target.value)}
                placeholder="Prompt for Lark to run"
                className="w-full rounded-xl bg-[var(--cell-bg)] px-3 py-2 text-[13px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newTaskSchedule}
                  onChange={(e) => setNewTaskSchedule(e.target.value)}
                  className="flex-1 rounded-xl bg-[var(--cell-bg)] px-3 py-2 text-[13px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
                />
                <button
                  type="button"
                  onClick={async () => {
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
                  className="inline-flex items-center gap-1 rounded-full bg-[var(--fill-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                >
                  <Plus className="h-3.5 w-3.5" /> Add
                </button>
              </div>
            </Squircle>

            <div className="space-y-3">
              {scheduledTasks.map((t) => (
                <Squircle key={t.id} radius={22} className="glass-solid modeT p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[14.5px] font-medium text-[var(--text-primary)]">{t.name}</div>
                      <div className="text-[12px] text-[var(--text-secondary)]">{t.scheduleDescribe}</div>
                      <div className="mt-1 text-[12.5px] text-[var(--text-secondary)]">{t.prompt}</div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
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
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--fill-primary)] px-3 py-1 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                      >
                        <Play className="h-3 w-3" />
                        <span>{runningTaskId === t.id ? 'Running…' : 'Run now'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleScheduledTask(t.id, !t.enabled)}
                        className={`rounded-full px-3 py-1 text-[12px] font-medium cursor-pointer ${
                          t.enabled ? 'bg-emerald-500/20 text-emerald-400' : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                        }`}
                      >
                        {t.enabled ? 'On' : 'Paused'}
                      </button>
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
                </Squircle>
              ))}
            </div>
          </div>
        )}

        {/* MEMORY */}
        {section === 'memory' && (
          <div className="space-y-4">
            {/* Daily Memory Extraction Card */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Daily Memory Extraction</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Distill preferences, facts, projects, contacts, routines &amp; reminders from today&apos;s activity
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      const next = !(preferences.dailyMemoryAutoExtract ?? true);
                      await onUpdatePreferences({ dailyMemoryAutoExtract: next });
                      flashSaved(next ? 'Auto-extract enabled' : 'Auto-extract paused');
                    }}
                    data-testid="daily-memory-auto-toggle"
                    className={`rounded-full px-3 py-1 text-[11.5px] font-medium cursor-pointer transition-colors ${
                      (preferences.dailyMemoryAutoExtract ?? true)
                        ? 'bg-emerald-500/20 text-emerald-300'
                        : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                    }`}
                  >
                    Auto-Extract: {(preferences.dailyMemoryAutoExtract ?? true) ? 'On' : 'Off'}
                  </button>
                  <button
                    type="button"
                    disabled={extractingMemories}
                    onClick={async () => {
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
                    data-testid="extract-daily-memory-btn"
                    className="press-scale inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] hover:opacity-90 cursor-pointer disabled:opacity-45"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>{extractingMemories ? 'Extracting…' : 'Extract Daily Memories Now'}</span>
                  </button>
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
                    <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[10.5px] font-medium text-emerald-300">
                      daily-digest
                    </span>
                  </div>
                  {dailyExtractResult.summary && (
                    <p className="text-[12px] text-[var(--text-secondary)]">{dailyExtractResult.summary}</p>
                  )}
                  <div className="flex flex-wrap gap-1.5">
                    {(['preference', 'fact', 'project', 'contact', 'routine', 'reminder'] as const).map((cat) => (
                      <span
                        key={cat}
                        className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                      >
                        {cat}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </Squircle>

            <Squircle radius={22} className="glass-solid modeT p-4">
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newMemoryText.trim()) return;
                  await onCreateMemory(newMemoryText.trim(), 'personal');
                  setNewMemoryText('');
                  flashSaved('Memory added');
                }}
                className="flex gap-2"
              >
                <input
                  type="text"
                  value={newMemoryText}
                  onChange={(e) => setNewMemoryText(e.target.value)}
                  placeholder="Add a permanent fact for Lark to remember…"
                  className="flex-1 rounded-full bg-[var(--cell-bg)] px-4 py-2 text-[13.5px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
                />
                <button
                  type="submit"
                  className="rounded-full bg-[var(--fill-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                >
                  Save
                </button>
              </form>
            </Squircle>

            <Squircle radius={22} className="glass-solid modeT divide-y divide-[var(--stroke-secondary)]">
              {displayedMemories.map((m) => (
                <div key={m.id} className="flex items-start justify-between gap-3 px-4 py-3.5">
                  <div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] uppercase font-medium text-[var(--text-secondary)]">
                        {m.scope}
                      </span>
                      {(m.sourceType || m.source) && (
                        <span className="rounded-md bg-[var(--fill-tertiary)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                          {m.sourceType || m.source}
                        </span>
                      )}
                      {typeof m.confidence === 'number' && (
                        <span className="rounded-md bg-sky-500/15 px-2 py-0.5 text-[10.5px] font-medium text-sky-300 tabular-nums">
                          {Math.round(m.confidence * 100)}% conf
                        </span>
                      )}
                      {m.status === 'pending' && (
                        <span className="rounded-md bg-amber-500/20 px-2 py-0.5 text-[10.5px] font-medium text-amber-300">
                          Proposal
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[13.5px] text-[var(--text-primary)]">{m.content}</div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {m.status === 'pending' && (
                      <button
                        type="button"
                        onClick={() => onUpdateMemory(m.id, { status: 'accepted' })}
                        className="rounded-full bg-[var(--fill-primary)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                      >
                        Approve
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onDeleteMemory(m.id)}
                      className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </Squircle>
          </div>
        )}

        {/* PROFILE */}
        {section === 'profile' && (
          <Squircle radius={22} className="glass-solid modeT p-5 space-y-3">
            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">Display Name</label>
              <input
                type="text"
                defaultValue={preferences.name}
                onBlur={(e) => {
                  onUpdatePreferences({ name: e.target.value, avatarText: e.target.value.charAt(0).toUpperCase() || 'V' });
                  flashSaved();
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[14px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>
            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">Honorific</label>
              <input
                type="text"
                defaultValue={preferences.preferredHonorific}
                onBlur={(e) => {
                  onUpdatePreferences({ preferredHonorific: e.target.value });
                  flashSaved();
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[14px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>
            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">City / Weather Location</label>
              <input
                type="text"
                defaultValue={preferences.location}
                onBlur={(e) => {
                  onUpdatePreferences({ location: e.target.value });
                  flashSaved();
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[14px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>
          </Squircle>
        )}

        {/* SOUL */}
        {section === 'soul' && (
          <Squircle radius={22} className="glass-solid modeT p-5 space-y-3">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Lark Soul & Instructions</div>
            <p className="text-[12.5px] text-[var(--text-secondary)]">
              Defines Lark’s core demeanor, honorifics, and when it produces Generative UI widgets and Pages.
            </p>
            <textarea
              rows={6}
              defaultValue={preferences.soulPrompt}
              onBlur={(e) => {
                onUpdatePreferences({ soulPrompt: e.target.value });
                flashSaved('Soul updated');
              }}
              className="w-full rounded-2xl bg-[var(--cell-bg)] p-3.5 text-[13.5px] leading-relaxed text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
            />
          </Squircle>
        )}

        {/* API KEYS & MODELS */}
        {section === 'api-keys' && (
          <Squircle radius={22} className="glass-solid modeT p-5 space-y-4">
            {/* Lark Engine (Anvaya.sh — Forked Hermes Headless Core) Live Card */}
            <div
              className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-2"
              data-testid="lark-engine-card"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <Cpu className="h-4 w-4" />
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
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    larkEngineStatus?.available
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                  }`}
                >
                  {larkEngineStatus === null ? 'Checking…' : larkEngineStatus.available ? 'Online' : 'Standby'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] pt-1 border-t border-[var(--stroke-secondary)]">
                <span>Agent: <strong className="text-[var(--text-primary)]">Lark</strong></span>
                <span>·</span>
                <span>Institute: <strong className="text-[var(--text-primary)]">{larkEngineStatus?.vendor || 'Anvaya.sh'}</strong></span>
                <span>·</span>
                <span className="tabular-nums">
                  Toolsets: <strong className="text-[var(--text-primary)]">{larkEngineStatus?.toolsCount ?? '—'}</strong>
                </span>
                {larkEngineStatus?.version && (
                  <>
                    <span>·</span>
                    <span className="font-mono">v{larkEngineStatus.version}</span>
                  </>
                )}
              </div>
            </div>

            {/* Google Antigravity OmniRoute OAuth Card */}
            <div className="rounded-2xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-medium text-[var(--text-primary)]">
                    Google Antigravity OAuth ({agyStatus?.oauth?.connected ? 'Connected' : agyStatus?.authenticated ? 'CLI Active' : 'Not Connected'})
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)] truncate">
                    {agyStatus?.oauth?.connected
                      ? `OmniRoute OAuth · ${agyStatus.oauth.email || 'Authenticated'}${agyStatus.oauth.projectId ? ` · ${agyStatus.oauth.projectId}` : ''}`
                      : agyStatus?.authenticated
                        ? `Authenticated via agy CLI (${agyStatus.models.length} models) — connect OAuth for direct Cloud Code SSE`
                        : 'Sign in with Google Antigravity OAuth or paste refresh token / callback URL'}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    agyStatus?.oauth?.connected || agyStatus?.authenticated
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                  }`}
                >
                  {agyStatus?.oauth?.connected ? 'OAuth Active' : agyStatus?.authenticated ? 'Active' : 'Connect'}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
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
                  className="rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-50"
                >
                  {agyStatus?.oauth?.connected ? 'Reconnect Google' : 'Connect Google Antigravity'}
                </button>
                <button
                  type="button"
                  onClick={() => setShowOauthImport((v) => !v)}
                  className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] cursor-pointer"
                >
                  {showOauthImport ? 'Hide Paste Import' : 'Paste Callback / Refresh Token'}
                </button>
                {agyStatus?.oauth?.connected && (
                  <button
                    type="button"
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
                    className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] text-rose-400 cursor-pointer"
                  >
                    Disconnect
                  </button>
                )}
              </div>
              {showOauthImport && (
                <div className="space-y-2 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={vaultLoginId}
                    onChange={(e) => setVaultLoginId(e.target.value)}
                    placeholder="Login ID / Email (optional, blind to AI)"
                    data-testid="vault-login-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                  <input
                    type="password"
                    value={vaultTotp}
                    onChange={(e) => setVaultTotp(e.target.value)}
                    placeholder="2FA TOTP Base32 or otpauth:// (optional)"
                    data-testid="vault-totp-input"
                    className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
                <div className="flex gap-2">
                    <input
                      type="text"
                      value={oauthTokenInput}
                      onChange={(e) => setOauthTokenInput(e.target.value)}
                      placeholder="Paste http://.../callback?code=... or 1//... refresh_token"
                      className="flex-1 rounded-xl bg-[var(--regular-bg)] px-3 py-2 text-[12.5px] font-mono text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
                    />
                    <button
                      type="button"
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
                      className="rounded-xl bg-[var(--fill-primary)] px-3.5 py-2 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-50"
                    >
                      Save Token
                    </button>
                  </div>
                </div>
              )}
              {oauthError && <div className="text-[11.5px] text-rose-400">{oauthError}</div>}
            </div>

            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">Active Agent Runtime</label>
              <select
                value={preferences.activeProvider}
                onChange={(e) => {
                  const provider = e.target.value as UserPreferences['activeProvider'];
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
                  flashSaved('Model switched');
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2.5 text-[14px] text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              >
                <option value="lark-core">Lark Core (Anvaya.sh — Headless Hermes Engine)</option>
                <option value="antigravity">Google Antigravity (Background OAuth / agy CLI)</option>
                <option value="built-in">Lark Built-In Autonomous Engine (Offline Fast)</option>
                <option value="openai">OpenAI (GPT-4o / o3)</option>
                <option value="anthropic">Anthropic (Claude Sonnet / Opus)</option>
                <option value="gemini">Google Gemini (2.5 Flash / Pro)</option>
              </select>
            </div>

            {preferences.activeProvider === 'antigravity' && agyStatus && agyStatus.models.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {agyStatus.models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => {
                      onUpdatePreferences({ activeModel: m.id });
                      flashSaved('Model switched');
                    }}
                    className={`rounded-full px-3 py-1 text-[12px] font-medium cursor-pointer ${
                      preferences.activeModel === m.id
                        ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)]'
                        : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">Model Identifier</label>
              <input
                type="text"
                defaultValue={preferences.activeModel}
                onBlur={(e) => {
                  onUpdatePreferences({ activeModel: e.target.value });
                  flashSaved();
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[13.5px] font-mono text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>

            <div>
              <label className="text-[12px] text-[var(--text-secondary)]">
                Live Voice Model (Gemini Live Bidirectional Audio)
              </label>
              <input
                type="text"
                defaultValue={preferences.liveModel || 'gemini-4-live'}
                data-testid="live-model-input"
                onBlur={(e) => {
                  onUpdatePreferences({ liveModel: e.target.value.trim() || 'gemini-4-live' });
                  flashSaved('Live model saved');
                }}
                className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[13.5px] font-mono text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>

            {/* Provider & Voice Key Clarification */}
            <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-3 text-[12px] leading-relaxed text-[var(--text-secondary)] space-y-1">
              <div>
                <strong className="text-[var(--text-primary)]">Google Antigravity OAuth</strong> is the sole OAuth provider for the Lark / Hermes agent &amp; chat harness.
              </div>
              <div>
                <strong className="text-[var(--text-primary)]">Gemini API Key</strong> enables real-time <strong className="text-[var(--text-primary)]">Gemini 4 Live</strong> bidirectional audio streaming.
              </div>
              <div>
                <strong className="text-[var(--text-primary)]">Groq API Key</strong> enables <strong className="text-[var(--text-primary)]">Whisper</strong> microphone transcription (<code className="font-mono text-[11px]">whisper-large-v3-turbo</code>).
              </div>
            </div>

            <div className="space-y-2.5 pt-2 border-t border-[var(--stroke-secondary)]">
              {(
                [
                  { id: 'groq', label: 'GROQ API KEY (Mic Whisper Transcription)' },
                  { id: 'gemini', label: 'GEMINI API KEY (Gemini 4 Live Audio)' },
                  { id: 'openai', label: 'OPENAI API KEY' },
                  { id: 'anthropic', label: 'ANTHROPIC API KEY' },
                ] as const
              ).map((prov) => (
                <div key={prov.id}>
                  <label className="text-[12px] uppercase tracking-wider text-[var(--text-secondary)]">
                    {prov.label}
                  </label>
                  <input
                    type="password"
                    defaultValue={preferences.apiKeys[prov.id] || ''}
                    data-testid={`api-key-${prov.id}-input`}
                    placeholder={`Enter ${prov.id} key (stored locally in data/lark.db)`}
                    onBlur={(e) => {
                      onUpdatePreferences({ apiKeys: { [prov.id]: e.target.value } });
                      flashSaved('Key saved');
                    }}
                    className="mt-1 w-full rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[13px] font-mono text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
                  />
                </div>
              ))}
            </div>
          </Squircle>
        )}

        {/* DATA & EXPORT */}
        {section === 'data' && (
          <Squircle radius={22} className="glass-solid modeT p-5 space-y-4">
            <div className="text-[14px] font-medium text-[var(--text-primary)]">Personal Data Archive</div>
            <p className="text-[13px] text-[var(--text-secondary)]">
              Export every thread, generated card, Page, Home widget, scheduled task, and accepted memory in structured JSON.
            </p>
            <a
              href="/api/export"
              download="lark-data-export.json"
              className="inline-flex items-center gap-2 rounded-full bg-[var(--fill-primary)] px-4 py-2 text-[13px] font-medium text-[var(--fill-primary-on)]"
            >
              <Download className="h-4 w-4" />
              <span>Export All Data (.json)</span>
            </a>
          </Squircle>
        )}

        {/* COMPUTER USE, BROWSER & MICRO-VM */}
        {section === 'computer-use' && (
          <div className="space-y-4" data-testid="computer-use-section">
            {computerUseError && (
              <div className="rounded-2xl border border-rose-500/30 bg-rose-500/15 px-4 py-2.5 text-[12.5px] text-rose-300">
                {computerUseError}
              </div>
            )}

            {/* Execution Mode Selector */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">Execution Target Mode</div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Choose where Lark performs autonomous GUI and browser actions
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshComputerUse()}
                  title="Refresh status"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--fill-tertiary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {(
                  [
                    { id: 'microvm', label: 'Micro-VM Isolated', desc: 'Sandboxed Docker Xvfb + Chromium' },
                    { id: 'browser-cdp', label: 'Connected Logged-In Browser', desc: 'Control active Chromium tabs via CDP' },
                    { id: 'host', label: 'Full Host Computer', desc: 'Whole-desktop grim / hyprctl / ydotool' },
                  ] as const
                ).map((m) => {
                  const selected = (preferences.computerUseMode || 'microvm') === m.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`computer-use-mode-${m.id}`}
                      onClick={async () => {
                        if (m.id === 'host' && !preferences.hostControlAllowed) {
                          setHostConfirmOpen(true);
                          return;
                        }
                        await onUpdatePreferences({ computerUseMode: m.id as ComputerUseMode });
                        flashSaved(`Mode: ${m.label}`);
                      }}
                      className={`rounded-2xl border p-3 text-left transition-colors cursor-pointer ${
                        selected
                          ? 'border-[var(--text-primary)] bg-[var(--fill-tertiary)]'
                          : 'border-[var(--stroke-secondary)] hover:bg-[var(--hover-wash)]'
                      }`}
                    >
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">{m.label}</div>
                      <div className="mt-0.5 text-[11.5px] text-[var(--text-secondary)]">{m.desc}</div>
                    </button>
                  );
                })}
              </div>
            </Squircle>

            {/* Docker Micro-VM Control */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <Cpu className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="text-[14px] font-medium text-[var(--text-primary)]">Docker Micro-VM</div>
                    <div className="text-[12px] text-[var(--text-secondary)]">
                      {computerUseStatus?.microvm?.containerName || 'lark-microvm'} · CDP :{computerUseStatus?.microvm?.cdpPort ?? 9223}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                      computerUseStatus?.microvm?.running
                        ? 'bg-emerald-500/20 text-emerald-400'
                        : computerUseStatus?.microvm?.imageReady === false
                          ? 'bg-amber-500/20 text-amber-300'
                          : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                    }`}
                  >
                    {computerUseStatus?.microvm?.running
                      ? 'Running'
                      : computerUseStatus?.microvm?.imageReady === false
                        ? 'Building / Not Built'
                        : 'Stopped'}
                  </span>
                  <button
                    type="button"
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
                    className="press-scale rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                  >
                    {vmBusy ? 'Working…' : computerUseStatus?.microvm?.running ? 'Stop VM' : 'Start VM'}
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={vmBusy}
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
                  className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer disabled:opacity-40"
                >
                  <Camera className="h-3.5 w-3.5" />
                  <span>Capture Live Screen</span>
                </button>
                {computerUseStatus?.microvm?.noVncUrl && (
                  <a
                    href={computerUseStatus.microvm.noVncUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    <span>Open noVNC</span>
                  </a>
                )}
              </div>

              {vmScreenshot && (
                <div className="overflow-hidden rounded-2xl border border-[var(--stroke-primary)] bg-black/50">
                  <img
                    src={vmScreenshot.startsWith('data:') ? vmScreenshot : `data:image/png;base64,${vmScreenshot}`}
                    alt="Micro-VM Live Screen"
                    className="w-full max-h-[260px] object-contain"
                  />
                </div>
              )}

              {/* Quick Micro-VM Command Runner */}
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
                className="flex gap-2 pt-1"
              >
                <div className="relative flex-1">
                  <Terminal className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-secondary)]" />
                  <input
                    type="text"
                    value={vmExecCmd}
                    onChange={(e) => setVmExecCmd(e.target.value)}
                    placeholder="Run command inside Micro-VM…"
                    className="w-full rounded-full border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] pl-8 pr-3.5 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={vmBusy}
                  className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer disabled:opacity-40"
                >
                  Run
                </button>
              </form>

              {vmExecResult && (
                <pre className="lark-scroll max-h-[140px] overflow-auto rounded-xl border border-[var(--stroke-secondary)] bg-black/40 p-2.5 text-[11.5px] font-mono text-[var(--text-primary)] whitespace-pre-wrap">
                  {vmExecResult.stdout || vmExecResult.stderr || `Exit ${vmExecResult.exitCode}`}
                </pre>
              )}
            </Squircle>

            {/* Interconnected Agent Browser (CDP) */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <Globe className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="text-[14px] font-medium text-[var(--text-primary)]">
                      Interconnected Agent Browser (CDP)
                    </div>
                    <div className="text-[12px] text-[var(--text-secondary)]">
                    {computerUseStatus?.browser?.tabs.length ? `${computerUseStatus.browser.tabs.length} CDP tab(s)` : 'CDP'} ·{' '}
                    {computerUseStatus?.zenBridge?.connected
                      ? `Zen Live (${computerUseStatus.zenBridge.activeTabs.length} tabs, ${computerUseStatus.zenBridge.syncedCookiesCount} cookies synced)`
                      : `Zen Bridge ready (${computerUseStatus?.zenBridge?.zenProfilesFound?.length || 0} profile)`}
                    </div>
                  </div>
                </div>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    computerUseStatus?.browser?.connected || computerUseStatus?.zenBridge?.connected
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                  }`}
                >
                  {computerUseStatus?.zenBridge?.connected
                    ? 'Zen Linked'
                    : computerUseStatus?.browser?.connected
                      ? 'CDP Connected'
                      : 'Ready'}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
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
                  className="press-scale rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                >
                  {browserBusy ? 'Launching…' : 'Launch Agent-Controlled Browser'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const r = await api.openZenDebugging();
                    flashSaved(r.ok ? 'Opened Zen about:debugging' : 'Zen Native Manifest ready');
                    await refreshComputerUse();
                  }}
                  data-testid="open-zen-bridge-btn"
                  className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                >
                  Sync / Load Zen Extension
                </button>
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={cdpUrlInput}
                  onChange={(e) => setCdpUrlInput(e.target.value)}
                  placeholder="http://127.0.0.1:9222"
                  className="flex-1 rounded-full border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] px-3.5 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                />
                <button
                  type="button"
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
                  className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer disabled:opacity-40"
                >
                  Attach CDP
                </button>
              </div>

              {computerUseStatus?.browser?.tabs && computerUseStatus.browser.tabs.length > 0 && (
                <div className="lark-scroll max-h-[130px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                  {computerUseStatus.browser.tabs.map((tab) => (
                    <div key={tab.id} className="px-3 py-2 text-[12px]">
                      <div className="truncate font-medium text-[var(--text-primary)]">{tab.title || 'Untitled tab'}</div>
                      <div className="truncate font-mono text-[11px] text-[var(--text-secondary)]">{tab.url}</div>
                    </div>
                  ))}
                </div>
              )}
            </Squircle>

            {/* Full Host Whole-Computer Control Gate & Audit Log */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[14px] font-medium text-[var(--text-primary)]">
                    Full Host Whole-Computer Control
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    Off by default. Allows screen capture (grim), OCR (tesseract), window/workspace focus (niri msg), and input (ydotool/wtype).
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(preferences.hostControlAllowed)}
                  data-testid="host-control-toggle"
                  onClick={async () => {
                    if (preferences.hostControlAllowed) {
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
                  className={`relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    preferences.hostControlAllowed ? 'bg-amber-500' : 'bg-[var(--fill-tertiary)]'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                      preferences.hostControlAllowed ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--stroke-secondary)]">
                <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                  <Activity className="h-3.5 w-3.5" />
                  <span>Live Audit Log ({computerUseLogs.length})</span>
                </div>
                <button
                  type="button"
                  data-testid="emergency-stop-btn"
                  onClick={async () => {
                    await onUpdatePreferences({ hostControlAllowed: false, computerUseMode: 'microvm' });
                    await api.stopMicroVm().catch(() => {});
                    await refreshComputerUse();
                    flashSaved('Emergency Stop Executed');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/20 border border-rose-500/40 px-3 py-1 text-[12px] font-medium text-rose-300 hover:bg-rose-500/30 cursor-pointer"
                >
                  <OctagonAlert className="h-3.5 w-3.5" />
                  <span>Emergency Stop All</span>
                </button>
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
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                              !log.allowed
                                ? 'bg-rose-500/20 text-rose-300'
                                : log.ok
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-amber-500/20 text-amber-300'
                            }`}
                          >
                            {!log.allowed ? 'Blocked' : log.ok ? 'OK' : 'Error'}
                          </span>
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
            </Squircle>

            {/* Handoff² & Specialties */}
            <Squircle radius={22} className="glass-solid modeT p-4 space-y-3" data-testid="handoff-specialties-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--fill-tertiary)] text-[var(--text-primary)]">
                    <Zap className="h-4 w-4" />
                  </span>
                  <div>
                    <div className="text-[14px] font-medium text-[var(--text-primary)]">
                      Handoff² &amp; Specialties
                    </div>
                    <div className="text-[12px] text-[var(--text-secondary)]">
                      Batched multi-step browser automation &amp; memorized reusable macros
                    </div>
                  </div>
                </div>
                <button
                  type="button"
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
                      flashSaved(res.ok ? 'Handoff² batch complete' : 'Handoff² batch finished');
                    } catch (err) {
                      setComputerUseError(err instanceof Error ? err.message : 'Sample Handoff² batch failed');
                    } finally {
                      setHandoffBusy(false);
                    }
                  }}
                  className="press-scale rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                >
                  {handoffBusy ? 'Running…' : 'Run Sample Handoff Batch'}
                </button>
              </div>

              {lastHandoffResult && (
                <div className="rounded-xl border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-3 py-2 text-[12px]">
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-[var(--text-primary)]">
                      Batch {lastHandoffResult.id.slice(0, 8)} · {lastHandoffResult.steps.length} steps
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10.5px] font-medium ${
                        lastHandoffResult.ok
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : 'bg-amber-500/20 text-amber-300'
                      }`}
                    >
                      {lastHandoffResult.ok ? `${lastHandoffResult.durationMs}ms` : lastHandoffResult.blockedReason || 'Failed'}
                    </span>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {/* Recent Handoff² Runs */}
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Recent Handoff² Runs ({handoffRuns.length})
                  </div>
                  <div className="lark-scroll max-h-[150px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                    {handoffRuns.length === 0 ? (
                      <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">
                        No batched runs recorded yet.
                      </div>
                    ) : (
                      handoffRuns.map((run) => (
                        <div key={run.id} className="px-3 py-2 text-[11.5px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {run.goal || run.target}
                            </span>
                            <span
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                run.needsApproval
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : run.ok
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-rose-500/20 text-rose-300'
                              }`}
                            >
                              {run.needsApproval ? 'Approval' : run.ok ? 'OK' : 'Failed'}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[10.5px] text-[var(--text-secondary)] tabular-nums">
                            {run.stepsCount} steps · {run.durationMs}ms · {run.target}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>

                {/* Memorized Specialties */}
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Memorized Specialties ({specialties.length})
                  </div>
                  <div className="lark-scroll max-h-[150px] overflow-y-auto rounded-xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] divide-y divide-[var(--stroke-secondary)]">
                    {specialties.length === 0 ? (
                      <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">
                        No specialties saved yet.
                      </div>
                    ) : (
                      specialties.map((spec) => (
                        <div key={spec.id} className="px-3 py-2 text-[11.5px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-medium text-[var(--text-primary)]">{spec.name}</span>
                            <span className="shrink-0 rounded bg-[var(--fill-tertiary)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                              {spec.steps.length} steps
                            </span>
                          </div>
                          <div className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                            {spec.description}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </Squircle>
          </div>
        )}

        {/* SECURITY & PIN */}
        {section === 'security' && (
          <Squircle radius={22} className="glass-solid modeT p-5 space-y-4">
            <div>
              <div className="text-[14px] font-medium text-[var(--text-primary)]">Project Lock PIN</div>
              <p className="text-[12.5px] text-[var(--text-secondary)] mt-0.5">
                Used to unlock sensitive projects marked with Project Lock.
              </p>
              <input
                type="password"
                defaultValue={preferences.projectLockPin || '1234'}
                onBlur={(e) => {
                  onUpdatePreferences({ projectLockPin: e.target.value });
                  flashSaved('PIN updated');
                }}
                className="mt-2 w-48 rounded-xl bg-[var(--cell-bg)] px-3.5 py-2 text-[14px] font-mono text-[var(--text-primary)] border border-[var(--stroke-secondary)] focus:outline-none"
              />
            </div>
            <div className="border-t border-[var(--stroke-secondary)] pt-3 text-[12.5px] text-[var(--text-secondary)]">
              Active Session: Linux Desktop · Chrome WebView · SSE Sync Active
            </div>
          </Squircle>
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
