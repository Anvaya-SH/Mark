import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Check,
  Globe,
  KeyRound,
  Lock,
  Minimize2,
  Monitor,
  OctagonAlert,
  Plus,
  RefreshCw,
  ShieldCheck,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  ApprovalRequestItem,
  ComputerUseStatus,
  UserPreferences,
  VaultSecretItem,
  ZenBridgeStatus,
} from '@shared/types';
import { api, type TerminalSessionItem } from '../lib/api';
import { Squircle } from './Squircle';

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
  const [keyStorage, setKeyStorage] = useState<{ storage: string; secretToolAvailable: boolean } | null>(null);
  const [approvals, setApprovals] = useState<ApprovalRequestItem[]>([]);
  const [vLabel, setVLabel] = useState('');
  const [vDomain, setVDomain] = useState('');
  const [vLoginId, setVLoginId] = useState('');
  const [vPassword, setVPassword] = useState('');
  const [vTotp, setVTotp] = useState('');
  const [vBusy, setVBusy] = useState(false);

  const termLogRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const refreshAll = useCallback(async () => {
    try {
      const [sessRes, cuRes, zenRes, vaultRes, aprRes] = await Promise.all([
        api.getTerminalSessions(true),
        api.getComputerUseStatus(),
        api.getZenBridgeStatus(),
        api.getVaultSecrets(),
        api.getApprovals('pending'),
      ]);
      setSessions(sessRes.sessions || []);
      setActiveSessionId((prev) => prev || sessRes.sessions?.[0]?.id || null);
      setCuStatus(cuRes);
      setZenStatus(zenRes);
      setVaultSecrets(vaultRes.secrets || []);
      setKeyStorage(vaultRes.keyStorage || null);
      setApprovals(aprRes.approvals || []);
    } catch {
      // Best-effort refresh
    }
  }, []);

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
      } catch {}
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
      } catch {}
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
      } catch {}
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

  const modal = (
    <AnimatePresence>
      {open && (
        <motion.div
          key="sovereign-workspace-overlay"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.18, ease: 'easeOut' } }}
          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
          className="fixed inset-0 z-[200] flex flex-col bg-[rgba(0,0,0,0.34)] backdrop-blur-md"
          onClick={onClose}
          data-testid="sovereign-workspace-modal"
        >
          {/* Exact Hark 88px overlay-top-bar */}
          <div
            data-testid="overlay-top-bar"
            onClick={(e) => e.stopPropagation()}
            className="mx-auto flex h-[88px] w-full shrink-0 items-center justify-between px-5"
          >
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Workspace"
              data-testid="workspace-close-btn"
              className="glass-regular modeT press-scale hover-wash flex h-[48px] w-[48px] items-center justify-center rounded-full border border-[var(--stroke-primary)] text-[var(--text-primary)] cursor-pointer"
            >
              <Minimize2 className="h-[18px] w-[18px]" />
            </button>

            {/* Centered Segmented Capsule */}
            <div className="glass-regular flex h-[48px] items-center rounded-full border border-[var(--stroke-primary)] p-[2px]">
              {(
                [
                  { id: 'terminal', label: 'Terminal', Icon: TerminalIcon },
                  { id: 'browser', label: 'Browser & Zen', Icon: Globe },
                  { id: 'host-vault', label: 'Host & Vault', Icon: ShieldCheck },
                ] as const
              ).map(({ id, label, Icon }) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    data-testid={`workspace-tab-${id}`}
                    className={`relative flex h-[44px] items-center gap-2 rounded-full px-4 text-[13.5px] font-medium transition-colors cursor-pointer ${
                      active ? 'text-[var(--fill-primary-on)]' : 'text-[var(--text-primary)] opacity-80 hover:opacity-100'
                    }`}
                  >
                    {active && (
                      <motion.span
                        layoutId="workspace-modal-tab-pill"
                        transition={{ type: 'spring', stiffness: 460, damping: 30, mass: 0.85 }}
                        className="absolute inset-0 rounded-full bg-[var(--fill-primary)] shadow-xs"
                      />
                    )}
                    <Icon className="relative z-10 h-3.5 w-3.5" />
                    <span className="relative z-10">{label}</span>
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={handleEmergencyStop}
              data-testid="workspace-emergency-stop"
              className="glass-regular press-scale flex h-[48px] items-center gap-2 rounded-full border border-rose-500/40 bg-rose-500/15 px-4 text-[12.5px] font-medium text-rose-400 hover:bg-rose-500/25 cursor-pointer"
            >
              <OctagonAlert className="h-4 w-4" />
              <span className="hidden sm:inline">Emergency Stop</span>
            </button>
          </div>

          {/* Centered Squircle Body */}
          <div className="flex flex-1 min-h-0 items-start justify-center px-4 pb-8 pt-1">
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 8, transition: { duration: 0.16, ease: 'easeOut' } }}
              transition={{ type: 'spring', stiffness: 420, damping: 28 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-[960px] max-h-full flex flex-col"
            >
              <Squircle radius={26} className="glass-solid modeT flex h-[calc(100vh-128px)] flex-col overflow-hidden shadow-2xl">
                {tab === 'terminal' && (
                  <div className="flex flex-1 min-h-0 flex-col p-5 gap-3" data-testid="workspace-terminal-pane">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        {(['bwrap', 'host', 'microvm'] as const).map((m) => (
                          <button
                            key={m}
                            type="button"
                            onClick={() => setSandboxMode(m)}
                            className={`rounded-full px-3 py-1 text-[11.5px] font-medium cursor-pointer border ${
                              sandboxMode === m
                                ? 'bg-[var(--fill-primary)] text-[var(--fill-primary-on)] border-transparent'
                                : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)] border-[var(--stroke-secondary)]'
                            }`}
                          >
                            {m === 'bwrap' ? 'Bubblewrap Sandbox' : m === 'microvm' ? 'Micro-VM Container' : 'Host Shell'}
                          </button>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={termBusy}
                          onClick={() => handleStartSession()}
                          data-testid="new-terminal-session-btn"
                          className="press-scale inline-flex items-center gap-1 rounded-full bg-[var(--fill-primary)] px-3 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>New Shell</span>
                        </button>
                        {activeSession?.running && (
                          <button
                            type="button"
                            onClick={() => void api.signalTerminal(activeSession.id, 'SIGINT')}
                            className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                          >
                            Ctrl+C
                          </button>
                        )}
                      </div>
                    </div>

                    {sessions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {sessions.map((s) => (
                          <div
                            key={s.id}
                            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] ${
                              s.id === activeSession?.id
                                ? 'border-[var(--stroke-primary)] bg-[var(--cell-bg)] text-[var(--text-primary)]'
                                : 'border-transparent bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => setActiveSessionId(s.id)}
                              className="cursor-pointer font-mono"
                            >
                              {s.title} · {s.sandbox} {s.running ? '●' : '○'}
                            </button>
                            <button
                              type="button"
                              onClick={() => void api.closeTerminalSession(s.id).then(refreshAll)}
                              aria-label="Close session"
                              className="opacity-60 hover:opacity-100 cursor-pointer"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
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
                      <div className="flex flex-1 items-center gap-2 rounded-full border border-[var(--stroke-primary)] bg-[var(--cell-bg)] px-4 py-2">
                        <span className="font-mono text-[12.5px] text-[var(--text-secondary)]">$</span>
                        <input
                          type="text"
                          value={cmdInput}
                          onChange={(e) => setCmdInput(e.target.value)}
                          placeholder="Run command or send stdin to interactive PTY…"
                          data-testid="terminal-command-input"
                          className="flex-1 bg-transparent font-mono text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={termBusy}
                        data-testid="terminal-send-btn"
                        className="press-scale rounded-full bg-[var(--fill-primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                      >
                        Run
                      </button>
                    </form>
                  </div>
                )}

                {tab === 'browser' && (
                  <div className="lark-scroll flex-1 min-h-0 overflow-y-auto p-5 space-y-4" data-testid="workspace-browser-pane">
                    {/* Zen Companion Sync Card */}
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
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                            zenStatus?.connected
                              ? 'bg-emerald-500/20 text-emerald-400'
                              : 'bg-[var(--fill-tertiary)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {zenStatus?.connected ? 'Zen Live Connected' : 'Bridge Ready'}
                        </span>
                      </div>

                      <div className="text-[11.5px] font-mono text-[var(--text-secondary)] break-all">
                        Extension: {zenStatus?.extensionDir} · Profiles: {zenStatus?.zenProfilesFound?.join(', ') || 'none detected'}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await api.openZenDebugging();
                            toast.info(r.note || 'Opened Zen debugging page');
                            await refreshAll();
                          }}
                          className="press-scale rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                        >
                          Open Zen about:debugging
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              const r = await api.syncZenSession();
                              toast.success(r.summary || 'Synced Zen session');
                              await refreshAll();
                            } catch (err) {
                              toast.error(err instanceof Error ? err.message : 'Enable Lark Bridge in Zen first');
                            }
                          }}
                          className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                        >
                          Sync Logged-In Zen Cookies
                        </button>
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
                        <button
                          type="button"
                          onClick={() => void refreshAll()}
                          className="rounded-full bg-[var(--fill-tertiary)] p-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          value={browserUrlInput}
                          onChange={(e) => setBrowserUrlInput(e.target.value)}
                          placeholder="https://..."
                          className="flex-1 min-w-[220px] rounded-full border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3.5 py-1.5 text-[12.5px] font-mono text-[var(--text-primary)] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await api.launchConnectedBrowser({ startUrl: browserUrlInput });
                            if (r.connected) toast.success('Agent Chromium ready');
                            else toast.error(r.error || 'Launch failed');
                            await refreshAll();
                          }}
                          className="rounded-full bg-[var(--fill-primary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer"
                        >
                          Launch Chromium CDP
                        </button>
                        <button
                          type="button"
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
                          className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                        >
                          Open in Lark Firefox
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await api.browserAction({ action: 'screenshot' });
                            if (r.screenshotBase64) setBrowserScreenshot(r.screenshotBase64);
                            else toast.error(r.error || 'Capture failed');
                          }}
                          className="rounded-full bg-[var(--fill-tertiary)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer"
                        >
                          Screenshot Tab
                        </button>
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
                    {/* Niri Wayland Host Computer Control */}
                    <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Monitor className="h-4 w-4 text-[var(--text-primary)]" />
                          <div>
                            <div className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                              Niri Wayland Host Desktop Control
                            </div>
                            <div className="text-[11.5px] text-[var(--text-secondary)]">
                              niri IPC · grim · ydotool · wtype · tesseract OCR · bwrap · secret-tool
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            const next = !preferences.hostControlAllowed;
                            await onUpdatePreferences({
                              hostControlAllowed: next,
                              computerUseMode: next ? 'host' : 'microvm',
                            });
                            await refreshAll();
                            toast.success(next ? 'Host desktop control enabled' : 'Host desktop control disabled');
                          }}
                          className={`rounded-full px-3.5 py-1.5 text-[12px] font-medium cursor-pointer ${
                            preferences.hostControlAllowed
                              ? 'bg-amber-500 text-black'
                              : 'bg-[var(--fill-tertiary)] text-[var(--text-primary)]'
                          }`}
                        >
                          {preferences.hostControlAllowed ? 'Host Control ON' : 'Enable Host Control'}
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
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
                          className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] cursor-pointer"
                        >
                          List Niri Windows
                        </button>
                        <button
                          type="button"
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
                          className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] cursor-pointer"
                        >
                          OCR Screen Coordinates
                        </button>
                        <button
                          type="button"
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
                          className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] cursor-pointer"
                        >
                          Capture Host Screen
                        </button>
                      </div>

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
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={async () => {
                                  await api.resolveApproval(apr.id, true);
                                  await refreshAll();
                                  toast.success('Approved');
                                }}
                                className="rounded-full bg-emerald-500 px-3 py-1 text-[11.5px] font-medium text-white cursor-pointer"
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                onClick={async () => {
                                  await api.resolveApproval(apr.id, false);
                                  await refreshAll();
                                }}
                                className="rounded-full bg-[var(--fill-tertiary)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] cursor-pointer"
                              >
                                Deny
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Zero-Knowledge Security Vault */}
                    <div className="rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Lock className="h-4 w-4 text-[var(--text-primary)]" />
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
                          <button
                            type="button"
                            onClick={async () => {
                              const r = await api.migrateVaultKeyToKeychain();
                              if (r.ok) toast.success('Master key moved to GNOME Keyring');
                              else toast.error(r.error || 'Migration failed');
                              await refreshAll();
                            }}
                            className="inline-flex items-center gap-1 rounded-full bg-[var(--fill-tertiary)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-primary)] cursor-pointer"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            <span>Wrap KEK in Keyring</span>
                          </button>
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
                                  {sec.hasTotp && (
                                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                                      2FA TOTP
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11px] font-mono text-[var(--text-secondary)]">
                                  {sec.domain || 'unbound'} · {sec.maskedLoginId ? `${sec.maskedLoginId} · ` : ''}{sec.maskedValue}
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5">
                                {(['browser', 'zen', 'desktop'] as const).map((tgt) => (
                                  <button
                                    key={tgt}
                                    type="button"
                                    onClick={async () => {
                                      try {
                                        const r = await api.blindFillVault({ secretId: sec.id, target: tgt });
                                        if (r.ok) toast.success(`Blind-filled ${r.filledFields?.join(', ')} into ${tgt}`);
                                        else toast.error(r.error || `Failed on ${tgt}`);
                                      } catch (err) {
                                        toast.error(err instanceof Error ? err.message : `Failed on ${tgt}`);
                                      }
                                    }}
                                    className="rounded-full bg-[var(--fill-tertiary)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--hover-wash)] cursor-pointer capitalize"
                                  >
                                    Fill {tgt}
                                  </button>
                                ))}
                                <button
                                  type="button"
                                  onClick={() => void api.deleteVaultSecret(sec.id).then(refreshAll)}
                                  className="p-1.5 text-[var(--text-secondary)] hover:text-rose-400 cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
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
                        <input
                          type="text"
                          value={vLabel}
                          onChange={(e) => setVLabel(e.target.value)}
                          placeholder="Label (e.g. GitHub)"
                          className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                        />
                        <input
                          type="text"
                          value={vDomain}
                          onChange={(e) => setVDomain(e.target.value)}
                          placeholder="Bound Domain (e.g. github.com)"
                          className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3 py-1.5 text-[12px] text-[var(--text-primary)] focus:outline-none"
                        />
                        <input
                          type="text"
                          value={vLoginId}
                          onChange={(e) => setVLoginId(e.target.value)}
                          placeholder="Login ID / Email (never visible to AI)"
                          className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3 py-1.5 text-[12px] font-mono text-[var(--text-primary)] focus:outline-none"
                        />
                        <input
                          type="password"
                          value={vPassword}
                          onChange={(e) => setVPassword(e.target.value)}
                          placeholder="Password / Secret"
                          className="rounded-xl border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3 py-1.5 text-[12px] font-mono text-[var(--text-primary)] focus:outline-none"
                        />
                        <input
                          type="password"
                          value={vTotp}
                          onChange={(e) => setVTotp(e.target.value)}
                          placeholder="2FA TOTP Base32 or otpauth:// (optional)"
                          className="sm:col-span-1 rounded-xl border border-[var(--stroke-secondary)] bg-[var(--bg-30)] px-3 py-1.5 text-[12px] font-mono text-[var(--text-primary)] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={vBusy || !vLabel.trim() || !vPassword.trim()}
                          className="press-scale inline-flex items-center justify-center gap-1.5 rounded-full bg-[var(--fill-primary)] px-4 py-1.5 text-[12px] font-medium text-[var(--fill-primary-on)] cursor-pointer disabled:opacity-40"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>Save Blind Login</span>
                        </button>
                      </form>
                    </div>
                  </div>
                )}
              </Squircle>
            </motion.div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (typeof document === 'undefined') return null;
  return createPortal(modal, document.body);
};
