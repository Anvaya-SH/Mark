import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Cancel01Icon,
  ComputerIcon,
  ComputerTerminal01Icon,
  Delete01Icon,
  Globe02Icon,
  Key01Icon,
  LockIcon,
  Minimize01Icon,
  PlusSignIcon,
  RefreshIcon,
  Shield01Icon,
  Shield02Icon,
  Tick01Icon,
} from '@hugeicons/core-free-icons';
import type {
  ApprovalRequestItem,
  ComputerUseStatus,
  UserPreferences,
  VaultSecretItem,
  ZenBridgeStatus,
} from '@shared/types';
import { api, type TerminalSessionItem } from '../lib/api';
import { GlassBadge } from './liquid-glass/glass-badge';
import { GlassButton } from './liquid-glass/glass-button';
import { GlassButtonGroup, GlassButtonGroupItem } from './liquid-glass/glass-button-group';
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from './liquid-glass/glass-dialog';
import { GlassInput } from './liquid-glass/glass-input';
import { GlassSlideToConfirm } from './liquid-glass/glass-slide-to-confirm';
import { GlassTabs } from './liquid-glass/glass-tabs';
import { toast } from './liquid-glass/glass-toast';
import { Switch } from './liquid-glass/controls/Switch';

export type WorkspacePaneTab = 'terminal' | 'browser' | 'host-vault';

interface SovereignWorkspaceModalProps {
  open: boolean;
  onClose: () => void;
  initialTab?: WorkspacePaneTab;
  preferences: UserPreferences;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => Promise<void>;
}

function stripAnsiForDisplay(raw: string): string {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n');
}

export const SovereignWorkspaceModal: React.FC<SovereignWorkspaceModalProps> = ({
  open,
  onClose,
  initialTab = 'terminal',
  preferences,
  onUpdatePreferences,
}) => {
  const [tab, setTab] = useState<WorkspacePaneTab>(initialTab);
  const [sessions, setSessions] = useState<TerminalSessionItem[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sandboxMode, setSandboxMode] = useState<'bwrap' | 'host' | 'microvm'>('bwrap');
  const [cmdInput, setCmdInput] = useState('');
  const [termBusy, setTermBusy] = useState(false);

  const [cuStatus, setCuStatus] = useState<ComputerUseStatus | null>(null);
  const [zenStatus, setZenStatus] = useState<ZenBridgeStatus | null>(null);
  const [browserUrlInput, setBrowserUrlInput] = useState('https://github.com');
  const [browserScreenshot, setBrowserScreenshot] = useState<string | null>(null);
  const [hostOutput, setHostOutput] = useState<string>('');
  const [hostScreenshot, setHostScreenshot] = useState<string | null>(null);
  const [hostBusy, setHostBusy] = useState(false);

  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretItem[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequestItem[]>([]);
  const [keyStorage, setKeyStorage] = useState<{ storage: string; secretToolAvailable: boolean } | null>(null);
  const [vLabel, setVLabel] = useState('');
  const [vDomain, setVDomain] = useState('');
  const [vLoginId, setVLoginId] = useState('');
  const [vPassword, setVPassword] = useState('');
  const [vTotp, setVTotp] = useState('');
  const [vBusy, setVBusy] = useState(false);

  const termLogRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const refreshAll = useCallback(async () => {
    try {
      const [termRes, cuRes, zenRes, secRes, appRes] = await Promise.all([
        api.getTerminalSessions(true).catch(() => ({ sessions: [] })),
        api.getComputerUseStatus().catch(() => null),
        api.getZenBridgeStatus().catch(() => null),
        api.getVaultSecrets().catch(() => ({ secrets: [], keyStorage: { storage: 'file', secretToolAvailable: false } })),
        api.getApprovals('pending').catch(() => ({ approvals: [] })),
      ]);
      setSessions(termRes.sessions || []);
      if (termRes.sessions?.length && !activeSessionId) {
        setActiveSessionId(termRes.sessions[0].id);
      }
      if (cuRes) setCuStatus(cuRes);
      if (zenRes) setZenStatus(zenRes);
      setVaultSecrets(secRes.secrets || []);
      if (secRes.keyStorage) setKeyStorage(secRes.keyStorage);
      setApprovals((appRes.approvals || []).filter((a: ApprovalRequestItem) => a.status === 'pending'));
    } catch {
      // ignore transient polling noise
    }
  }, [activeSessionId]);

  useEffect(() => {
    if (!open) return;
    void refreshAll();
    const es = new EventSource('/api/terminal/stream');
    es.addEventListener('terminal_snapshot', (ev) => {
      try {
        const d = JSON.parse(ev.data) as { sessions?: TerminalSessionItem[] };
        if (Array.isArray(d.sessions)) {
          setSessions(d.sessions);
          if (d.sessions[0]) {
            setActiveSessionId((prev) => prev || d.sessions![0].id);
          }
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('terminal_output', (ev) => {
      try {
        const d = JSON.parse(ev.data) as { sessionId: string; chunk: string };
        setSessions((prev) =>
          prev.map((s) =>
            s.id === d.sessionId
              ? { ...s, buffer: (s.buffer + d.chunk).slice(-128 * 1024), lastActivityAt: Date.now() }
              : s
          )
        );
      } catch {
        // ignore
      }
    });
    es.addEventListener('terminal_session', (ev) => {
      try {
        const sess = JSON.parse(ev.data) as TerminalSessionItem;
        if (sess?.id) {
          setSessions((prev) =>
            prev.some((s) => s.id === sess.id)
              ? prev.map((s) => (s.id === sess.id ? { ...sess, buffer: s.buffer || sess.buffer } : s))
              : [sess, ...prev]
          );
        }
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [open, refreshAll]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || sessions[0] || null,
    [sessions, activeSessionId]
  );

  useEffect(() => {
    const el = termLogRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSession?.buffer, tab]);

  const handleStartSession = async (overrideSandbox?: 'bwrap' | 'host' | 'microvm') => {
    setTermBusy(true);
    try {
      const sb = overrideSandbox || sandboxMode;
      const res = await api.createTerminalSession({ sandbox: sb });
      setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
      setActiveSessionId(res.session.id);
      toast.success(`Started ${sb} PTY session`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Unable to start PTY');
    } finally {
      setTermBusy(false);
    }
  };

  const handleRunCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    const cmd = cmdInput;
    if (!cmd.trim()) return;
    setCmdInput('');
    setTermBusy(true);
    try {
      let sid = activeSession?.id;
      if (!sid || !activeSession?.running) {
        const created = await api.createTerminalSession({ sandbox: sandboxMode });
        sid = created.session.id;
        setSessions((prev) => [created.session, ...prev.filter((s) => s.id !== created.session.id)]);
        setActiveSessionId(sid);
        await new Promise((r) => setTimeout(r, 140));
      }
      await api.sendTerminalInput(sid, cmd.endsWith('\n') ? cmd : `${cmd}\n`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Terminal write failed');
    } finally {
      setTermBusy(false);
    }
  };

  const handleEmergencyStop = async () => {
    await api.abortComputerUse().catch(() => {});
    await onUpdatePreferences({ hostControlAllowed: false, computerUseMode: 'microvm' }).catch(() => {});
    await refreshAll();
    toast.error('Emergency Stop triggered — Host control & PTY sessions halted');
  };

  return (
    <GlassDialog open={open} onOpenChange={(next) => !next && onClose()}>
      <GlassDialogContent
        className="w-[min(95vw,980px)] !max-w-none h-[min(90dvh,840px)] flex flex-col !p-0 overflow-hidden"
        data-testid="sovereign-workspace-modal"
      >
        <GlassDialogTitle className="sr-only">Sovereign Workspace</GlassDialogTitle>
        <GlassDialogDescription className="sr-only">
          Terminal PTY, Browser &amp; Zen Bridge, and Model-Blind Security Vault
        </GlassDialogDescription>

        {/* Top Bar (48px row: lg buttons + lg tabs + md slide-to-confirm) */}
        <div
          data-testid="overlay-top-bar"
          className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--stroke-secondary)] px-5 py-3.5"
        >
          <GlassButton
            type="button"
            size="lg"
            material="clear"
            className="w-12 !px-0 shrink-0"
            onClick={onClose}
            aria-label="Close Workspace"
            data-testid="workspace-close-btn"
            icon={<HugeiconsIcon icon={Minimize01Icon} />}
          />

          <GlassTabs<WorkspacePaneTab>
            aria-label="Workspace panes"
            size="lg"
            value={tab}
            onValueChange={setTab}
            options={[
              {
                value: 'terminal',
                label: 'Terminal',
                icon: <HugeiconsIcon icon={ComputerTerminal01Icon} />,
                'aria-label': 'Terminal',
              },
              {
                value: 'browser',
                label: 'Browser & Zen',
                icon: <HugeiconsIcon icon={Globe02Icon} />,
                'aria-label': 'Browser and Zen',
              },
              {
                value: 'host-vault',
                label: 'Host & Vault',
                icon: <HugeiconsIcon icon={Shield02Icon} />,
                'aria-label': 'Host and Vault',
              },
            ]}
          />

          <div className="w-56 shrink-0" data-testid="workspace-emergency-stop">
            <GlassSlideToConfirm
              size="md"
              fillClassName="bg-rose-600 text-white"
              pendingLabel="Halting…"
              successLabel="Halted"
              resetAfter={1600}
              icon={<HugeiconsIcon icon={Shield01Icon} />}
              onConfirm={handleEmergencyStop}
            >
              Emergency Stop
            </GlassSlideToConfirm>
          </div>
        </div>

        {/* Pane Content */}
        {tab === 'terminal' && (
          <div className="flex flex-1 min-h-0 flex-col p-5 gap-3" data-testid="workspace-terminal-pane">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <GlassTabs<'bwrap' | 'microvm' | 'host'>
                aria-label="Sandbox mode"
                size="sm"
                value={sandboxMode}
                onValueChange={setSandboxMode}
                options={[
                  { value: 'bwrap', label: 'Bubblewrap' },
                  { value: 'microvm', label: 'Micro-VM' },
                  { value: 'host', label: 'Host Shell' },
                ]}
              />

              <div className="flex items-center gap-2">
                <GlassButton
                  type="button"
                  size="sm"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
                  disabled={termBusy}
                  onClick={() => void handleStartSession()}
                  data-testid="new-terminal-session-btn"
                  icon={<HugeiconsIcon icon={PlusSignIcon} />}
                >
                  New Shell
                </GlassButton>
                {activeSession?.running && (
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    onClick={() => void api.signalTerminal(activeSession.id, 'SIGINT')}
                  >
                    Ctrl+C
                  </GlassButton>
                )}
              </div>
            </div>

            {sessions.length > 0 && (
              <div className="flex flex-wrap items-center gap-2">
                {sessions.map((s) => (
                  <GlassButtonGroup key={s.id} size="sm" material={s.id === activeSession?.id ? 'tinted' : 'clear'} aria-label={`Terminal ${s.title}`}>
                    <GlassButtonGroupItem onClick={() => setActiveSessionId(s.id)}>
                      <span className="font-mono">
                        {s.title} · {s.sandbox} {s.running ? '●' : '○'}
                      </span>
                    </GlassButtonGroupItem>
                    <GlassButtonGroupItem
                      aria-label={`Close ${s.title}`}
                      onClick={() => void api.closeTerminalSession(s.id).then(refreshAll)}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} />
                    </GlassButtonGroupItem>
                  </GlassButtonGroup>
                ))}
              </div>
            )}

            <pre
              ref={termLogRef}
              data-testid="terminal-output-view"
              className="lark-scroll flex-1 min-h-0 overflow-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[#0c0e14] p-4 font-mono text-[12.5px] leading-[1.45] text-[#e7eaf0] whitespace-pre-wrap select-text"
            >
              {activeSession
                ? stripAnsiForDisplay(activeSession.buffer) || `Connected to ${activeSession.title} (${activeSession.cwd}). Ready.`
                : 'Click "New Shell" or type a command below to start a persistent Bubblewrap/Host POSIX PTY.'}
            </pre>

            <form onSubmit={handleRunCommand} className="flex items-center gap-2">
              <GlassInput
                size="lg"
                className="flex-1"
                start={<span className="font-mono text-xs">$</span>}
                value={cmdInput}
                onValueChange={(next) => setCmdInput(next)}
                placeholder="Run command or send stdin to interactive PTY…"
                aria-label="Terminal command"
                data-testid="terminal-command-input"
              />
              <GlassButton
                type="submit"
                size="lg"
                material="tinted"
                className="bg-[#3291FF] text-white shrink-0"
                disabled={termBusy}
                data-testid="terminal-send-btn"
              >
                Run
              </GlassButton>
            </form>
          </div>
        )}

        {tab === 'browser' && (
          <div className="lark-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-4" data-testid="workspace-browser-pane">
            {/* Zen Companion Sync */}
            <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                    Zen Browser Companion &amp; Session Sync
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    {zenStatus?.connected
                      ? `Connected live · ${zenStatus.activeTabs.length} Zen tab(s) · ${zenStatus.syncedCookiesCount} session cookies mirrored`
                      : `Native Host ready · Load extensions/lark-zen-bridge in Zen to drive logged-in tabs directly`}
                  </div>
                </div>
                <GlassBadge dotColor={zenStatus?.connected ? '#10b981' : '#94a3b8'}>
                  {zenStatus?.connected ? 'Live' : 'Ready'}
                </GlassBadge>
              </div>

              <div className="text-[11.5px] font-mono text-[var(--text-secondary)] break-all">
                Extension: {zenStatus?.extensionDir} · Profiles: {zenStatus?.zenProfilesFound?.join(', ') || 'none detected'}
              </div>

              <div className="flex flex-wrap gap-2">
                <GlassButton
                  type="button"
                  size="sm"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
                  onClick={async () => {
                    const r = await api.openZenDebugging();
                    toast(r.note || 'Opened Zen debugging page');
                    await refreshAll();
                  }}
                >
                  Open Zen about:debugging
                </GlassButton>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  onClick={async () => {
                    try {
                      const r = await api.syncZenSession();
                      toast.success(r.summary || 'Synced Zen session');
                      await refreshAll();
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : 'Enable Lark Bridge in Zen first');
                    }
                  }}
                >
                  Sync Logged-In Zen Cookies
                </GlassButton>
              </div>
            </div>

            {/* Controlled Chromium CDP & Lark Firefox */}
            <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                    Lark Agent Browser (Chromium CDP &amp; Playwright Firefox)
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    {cuStatus?.browser?.connected
                      ? `CDP Connected · ${cuStatus.browser.tabs.length} tab(s) at ${cuStatus.browser.cdpUrl}`
                      : 'Launch managed Chromium CDP or persistent Firefox with synced Zen cookies'}
                  </div>
                </div>
                <GlassButton
                  type="button"
                  size="sm"
                  material="clear"
                  className="w-8 !px-0"
                  aria-label="Refresh browser status"
                  onClick={() => void refreshAll()}
                  icon={<HugeiconsIcon icon={RefreshIcon} />}
                />
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <GlassInput
                  size="md"
                  className="flex-1 min-w-[220px]"
                  value={browserUrlInput}
                  onValueChange={(next) => setBrowserUrlInput(next)}
                  placeholder="https://..."
                  aria-label="Target URL"
                />
                <GlassButtonGroup size="md" material="clear" aria-label="Browser actions">
                  <GlassButtonGroupItem
                    onClick={async () => {
                      const r = await api.launchConnectedBrowser({ startUrl: browserUrlInput });
                      if (r.connected) toast.success('Agent Chromium ready');
                      else toast.error(r.error || 'Launch failed');
                      await refreshAll();
                    }}
                  >
                    Launch Chromium
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={async () => {
                      const r = await api.browserAction({
                        action: 'open_tab',
                        engine: 'lark-firefox',
                        url: browserUrlInput,
                      });
                      if (r.ok) toast.success(r.summary || 'Opened Lark Firefox tab');
                      else toast.error(r.error || 'Failed');
                      await refreshAll();
                    }}
                  >
                    Open Firefox
                  </GlassButtonGroupItem>
                  <GlassButtonGroupItem
                    onClick={async () => {
                      const r = await api.browserAction({ action: 'screenshot' });
                      if (r.screenshotBase64) setBrowserScreenshot(r.screenshotBase64);
                      else toast.error(r.error || 'Capture failed');
                    }}
                  >
                    Screenshot
                  </GlassButtonGroupItem>
                </GlassButtonGroup>
              </div>

              {browserScreenshot && (
                <img
                  src={`data:image/jpeg;base64,${browserScreenshot}`}
                  alt="Controlled browser view"
                  className="max-h-[260px] w-full rounded-xl border border-[var(--stroke-secondary)] object-contain bg-black/50"
                />
              )}
            </div>
          </div>
        )}

        {tab === 'host-vault' && (
          <div className="lark-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-4" data-testid="workspace-host-vault-pane">
            {/* Host Desktop Control */}
            <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HugeiconsIcon icon={ComputerIcon} className="size-4 text-[var(--text-primary)]" />
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      Wayland Host Desktop Control
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      hyprctl / niri IPC · grim · ydotool · wtype · tesseract OCR · bwrap · secret-tool
                    </div>
                  </div>
                </div>
                <Switch
                  checked={Boolean(preferences.hostControlAllowed)}
                  onChange={async (next) => {
                    await onUpdatePreferences({
                      hostControlAllowed: next,
                      computerUseMode: next ? 'host' : 'microvm',
                    });
                    await refreshAll();
                    toast.success(next ? 'Host desktop control enabled' : 'Host desktop control disabled');
                  }}
                  size="md"
                  color="#f59e0b"
                  label={preferences.hostControlAllowed ? 'Host Control ON' : 'Host Control OFF'}
                  labelSide="left"
                />
              </div>

              <GlassButtonGroup size="sm" material="clear" aria-label="Host computer diagnostics">
                <GlassButtonGroupItem
                  disabled={hostBusy}
                  onClick={async () => {
                    setHostBusy(true);
                    try {
                      const r = await api.runComputerUseAction({ mode: 'host', action: 'list_windows' });
                      setHostOutput(JSON.stringify(r.data || r, null, 2));
                    } catch (err) {
                      setHostOutput(err instanceof Error ? err.message : 'Host control disabled');
                    } finally {
                      setHostBusy(false);
                    }
                  }}
                >
                  List Windows
                </GlassButtonGroupItem>
                <GlassButtonGroupItem
                  disabled={hostBusy}
                  onClick={async () => {
                    setHostBusy(true);
                    try {
                      const r = await api.runComputerUseAction({ mode: 'host', action: 'ocr_screen' });
                      setHostOutput(JSON.stringify(r.data || r, null, 2));
                    } catch (err) {
                      setHostOutput(err instanceof Error ? err.message : 'OCR failed');
                    } finally {
                      setHostBusy(false);
                    }
                  }}
                >
                  OCR Screen
                </GlassButtonGroupItem>
                <GlassButtonGroupItem
                  disabled={hostBusy}
                  onClick={async () => {
                    setHostBusy(true);
                    try {
                      const r = await api.runComputerUseAction({ mode: 'host', action: 'screenshot' });
                      if (r.screenshotBase64) setHostScreenshot(r.screenshotBase64);
                    } catch (err) {
                      setHostOutput(err instanceof Error ? err.message : 'Screenshot failed');
                    } finally {
                      setHostBusy(false);
                    }
                  }}
                >
                  Capture Screen
                </GlassButtonGroupItem>
              </GlassButtonGroup>

              {hostScreenshot && (
                <img
                  src={`data:image/png;base64,${hostScreenshot}`}
                  alt="Host screen capture"
                  className="max-h-[200px] w-full rounded-xl border border-[var(--stroke-secondary)] object-contain bg-black/40"
                />
              )}
              {hostOutput && (
                <pre className="lark-scroll max-h-[140px] overflow-auto rounded-xl border border-[var(--stroke-secondary)] bg-[#0c0e14] p-3 font-mono text-[11.5px] text-[#e7eaf0] whitespace-pre-wrap">
                  {hostOutput}
                </pre>
              )}
            </div>

            {/* Pending Approvals */}
            {approvals.length > 0 && (
              <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-4 space-y-2">
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  Pending Vault / Action Approvals ({approvals.length})
                </div>
                {approvals.map((apr) => (
                  <div key={apr.id} className="flex items-center justify-between gap-3 rounded-xl bg-[var(--cell-bg)] px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{apr.title}</div>
                      <div className="truncate text-[11.5px] text-[var(--text-secondary)]">{apr.description}</div>
                    </div>
                    <GlassButtonGroup size="sm" material="clear" aria-label={`Approval for ${apr.title}`}>
                      <GlassButtonGroupItem
                        onClick={async () => {
                          await api.resolveApproval(apr.id, true);
                          await refreshAll();
                          toast.success('Approved');
                        }}
                      >
                        Approve
                      </GlassButtonGroupItem>
                      <GlassButtonGroupItem
                        onClick={async () => {
                          await api.resolveApproval(apr.id, false);
                          await refreshAll();
                        }}
                      >
                        Deny
                      </GlassButtonGroupItem>
                    </GlassButtonGroup>
                  </div>
                ))}
              </div>
            )}

            {/* Zero-Knowledge Security Vault */}
            <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <HugeiconsIcon icon={LockIcon} className="size-4 text-[var(--text-primary)]" />
                  <div>
                    <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                      Model-Blind Security Vault
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)]">
                      Agent sees ONLY opaque handles — Login IDs, Passwords &amp; TOTP inject strictly server-side ({keyStorage?.storage || 'file'} KEK)
                    </div>
                  </div>
                </div>
                {keyStorage?.secretToolAvailable && keyStorage.storage !== 'keychain' && (
                  <GlassButton
                    type="button"
                    size="sm"
                    material="clear"
                    icon={<HugeiconsIcon icon={Key01Icon} />}
                    onClick={async () => {
                      const r = await api.migrateVaultKeyToKeychain();
                      if (r.ok) toast.success('Master key moved to GNOME Keyring');
                      else toast.error(r.error || 'Migration failed');
                      await refreshAll();
                    }}
                  >
                    Wrap KEK in Keyring
                  </GlassButton>
                )}
              </div>

              <div className="divide-y divide-[var(--stroke-secondary)] rounded-xl border border-[var(--stroke-secondary)]">
                {vaultSecrets.length === 0 ? (
                  <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">No Vault logins yet.</div>
                ) : (
                  vaultSecrets.map((sec) => (
                    <div key={sec.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                            {sec.handle || sec.label}
                          </span>
                          {sec.hasTotp && <GlassBadge dotColor="#10b981">TOTP</GlassBadge>}
                        </div>
                        <div className="text-[11px] font-mono text-[var(--text-secondary)]">
                          {sec.domain || 'unbound'} · {sec.maskedLoginId ? `${sec.maskedLoginId} · ` : ''}{sec.maskedValue}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <GlassButtonGroup size="sm" material="clear" aria-label={`Blind-fill ${sec.label}`}>
                          {(['browser', 'zen', 'desktop'] as const).map((tgt) => (
                            <GlassButtonGroupItem
                              key={tgt}
                              onClick={async () => {
                                try {
                                  const r = await api.blindFillVault({ secretId: sec.id, target: tgt });
                                  if (r.ok) toast.success(`Blind-filled ${r.filledFields?.join(', ')} into ${tgt}`);
                                  else toast.error(r.error || `Failed on ${tgt}`);
                                } catch (err) {
                                  toast.error(err instanceof Error ? err.message : `Failed on ${tgt}`);
                                }
                              }}
                            >
                              Fill {tgt}
                            </GlassButtonGroupItem>
                          ))}
                        </GlassButtonGroup>
                        <GlassButton
                          type="button"
                          size="sm"
                          material="clear"
                          className="w-8 !px-0"
                          aria-label={`Delete ${sec.label}`}
                          onClick={() => void api.deleteVaultSecret(sec.id).then(refreshAll)}
                          icon={<HugeiconsIcon icon={Delete01Icon} />}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>

              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!vLabel.trim() || !vPassword.trim() || vBusy) return;
                  setVBusy(true);
                  try {
                    await api.saveVaultSecret({
                      label: vLabel.trim(),
                      domain: vDomain.trim() || undefined,
                      kind: 'login',
                      loginId: vLoginId.trim() || undefined,
                      value: vPassword.trim(),
                      totpSecret: vTotp.trim() || undefined,
                      approved: true,
                    });
                    setVLabel('');
                    setVDomain('');
                    setVLoginId('');
                    setVPassword('');
                    setVTotp('');
                    await refreshAll();
                    toast.success('Blind Login saved to Vault');
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : 'Save failed');
                  } finally {
                    setVBusy(false);
                  }
                }}
                className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2 border-t border-[var(--stroke-secondary)]"
              >
                <GlassInput
                  size="md"
                  value={vLabel}
                  onValueChange={setVLabel}
                  placeholder="Label (e.g. GitHub)"
                  aria-label="Vault label"
                />
                <GlassInput
                  size="md"
                  value={vDomain}
                  onValueChange={setVDomain}
                  placeholder="Bound Domain (e.g. github.com)"
                  aria-label="Bound domain"
                />
                <GlassInput
                  size="md"
                  value={vLoginId}
                  onValueChange={setVLoginId}
                  placeholder="Login ID / Email (never visible to AI)"
                  aria-label="Login ID"
                />
                <GlassInput
                  size="md"
                  type="password"
                  value={vPassword}
                  onValueChange={setVPassword}
                  placeholder="Password / Secret"
                  aria-label="Password or Secret"
                />
                <GlassInput
                  size="md"
                  type="password"
                  value={vTotp}
                  onValueChange={setVTotp}
                  placeholder="2FA TOTP Base32 or otpauth:// (optional)"
                  aria-label="TOTP secret"
                />
                <GlassButton
                  type="submit"
                  size="md"
                  material="tinted"
                  className="bg-[#3291FF] text-white"
                  disabled={vBusy || !vLabel.trim() || !vPassword.trim()}
                  icon={<HugeiconsIcon icon={Tick01Icon} />}
                >
                  Save Blind Login
                </GlassButton>
              </form>
            </div>
          </div>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
};
