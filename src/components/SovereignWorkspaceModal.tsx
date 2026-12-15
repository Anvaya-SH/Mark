import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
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
import { AgentBrowserView } from './AgentBrowserView';
import { Badge } from './ui/Button';
import { Button } from './ui/Button';
import { ButtonGroup, ButtonGroupItem } from './ui/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from './ui/overlays';
import { Input } from './ui/fields';
import { SlideToConfirm } from './ui/fields';
import { Tabs } from './ui/fields';
import { toast } from './ui/overlays';
import { Switch } from './ui/fields';

export type WorkspacePaneTab = 'terminal' | 'browser' | 'host-vault';

export const WORKSPACE_TAB_VALUES: readonly WorkspacePaneTab[] = ['terminal', 'browser', 'host-vault'];

const SANDBOX_TAB_VALUES = ['host'] as const;

/** Focusable candidates inside the workspace panel (mirrors SearchModal's trap). */
export const WORKSPACE_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getWorkspaceFocusableElements(container: ParentNode | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(WORKSPACE_FOCUSABLE_SELECTOR)).filter((el) => {
    if ((el as HTMLButtonElement).disabled) return false;
    if (el.tabIndex < 0) return false;
    if (el.getAttribute?.('aria-hidden') === 'true') return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    return true;
  });
}

/** Tab trap: wraps at both ends; focus outside the panel enters at an end. -1 when nothing is focusable. */
export function trapWorkspaceTabIndex(count: number, currentIndex: number, shiftKey: boolean): number {
  if (count <= 0) return -1;
  if (currentIndex < 0) return shiftKey ? count - 1 : 0;
  if (shiftKey) return currentIndex === 0 ? count - 1 : currentIndex - 1;
  return currentIndex === count - 1 ? 0 : currentIndex + 1;
}

/**
 * Tab-list arrow navigation (WAI APG, automatic activation): ArrowRight/Down and
 * ArrowLeft/Up wrap around the list, Home/End jump to the ends. -1 for other keys
 * or an empty list; focus outside the list enters at the nearest end.
 */
export function nextTabListIndex(count: number, currentIndex: number, key: string): number {
  if (count <= 0) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key !== 'ArrowRight' && key !== 'ArrowDown' && key !== 'ArrowLeft' && key !== 'ArrowUp') return -1;
  const delta = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
  if (currentIndex < 0) return delta > 0 ? 0 : count - 1;
  return (currentIndex + delta + count) % count;
}

export function isWorkspaceEscapeKey(key: string): boolean {
  return key === 'Escape' || key === 'Esc';
}

/**
 * True when `active` should be remembered as the opener to restore focus to:
 * a real element outside the panel — not body (nothing to return to) and not
 * already inside the panel. Covers openers that never took focus (mouse
 * clicks on non-focusable triggers, programmatic opens), which the focusin
 * recorder alone would miss.
 */
export function isRestorableOutsideFocus(active: HTMLElement | null, panel: ParentNode | null): boolean {
  if (!active) return false;
  if (active === active.ownerDocument?.body) return false;
  return !panel?.contains(active);
}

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
  const hostOnly = preferences.fullAccess === true && preferences.hostControlAllowed === true;
  const [selectedMode, setSelectedMode] = useState<TerminalSessionItem['sandbox']>('host');
  const sandboxMode = hostOnly ? 'host' : selectedMode;
  const [cmdInput, setCmdInput] = useState('');
  const [termBusy, setTermBusy] = useState(false);

  const [cuStatus, setCuStatus] = useState<ComputerUseStatus | null>(null);
  const [zenStatus, setZenStatus] = useState<ZenBridgeStatus | null>(null);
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

  // Dialog focus contract (mirrors SearchModal): the shared Dialog only closes
  // on Escape — no trap, initial focus or restore — so the workspace panel
  // traps Tab itself, lands on the selected tab on open, and restores the
  // opener's focus on close.
  const panelRef = useRef<HTMLDivElement>(null);
  const workspaceTabsRef = useRef<HTMLDivElement>(null);
  const sandboxTabsRef = useRef<HTMLDivElement>(null);
  const outsideFocusRef = useRef<HTMLElement | null>(null);
  const closingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId().replace(/[^a-zA-Z0-9]/g, '');
  const panelIdBase = `workspace-${titleId}`;

  // Remember the last element focused outside the panel, so close can restore it.
  // (The modal stays mounted in App, so this also catches the opener click/shortcut.)
  useEffect(() => {
    const record = (e: FocusEvent) => {
      if (openRef.current || closingRef.current) return;
      if (e.target instanceof HTMLElement) outsideFocusRef.current = e.target;
    };
    document.addEventListener('focusin', record, true);
    return () => document.removeEventListener('focusin', record, true);
  }, []);

  const restoreFocus = useCallback(() => {
    const target = outsideFocusRef.current;
    if (target && target.isConnected && typeof target.focus === 'function') {
      target.focus({ preventScroll: true });
    }
  }, []);

  // Close + restore focus first, so the trap's focusin guard cannot pull focus
  // back into the exiting panel.
  const handleClose = useCallback(() => {
    closingRef.current = true;
    restoreFocus();
    onCloseRef.current();
  }, [restoreFocus]);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      closingRef.current = false;
      // Land on the selected workspace tab; fall back to the first focusable.
      const panel = panelRef.current;
      // Capture the opener even if it never took focus (mouse/programmatic open).
      const activeEl = document.activeElement as HTMLElement | null;
      if (isRestorableOutsideFocus(activeEl, panel)) outsideFocusRef.current = activeEl;
      if (panel && (!document.activeElement || !panel.contains(document.activeElement))) {
        const selectedTab = panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        (selectedTab ?? getWorkspaceFocusableElements(panel)[0])?.focus({ preventScroll: true });
      }
      return;
    }
    // Closes that bypass handleClose (shared Dialog backdrop click) still restore focus.
    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      restoreFocus();
      // Re-arm outside-focus tracking for the next session (handleClose set this).
      closingRef.current = false;
    }
  }, [open, restoreFocus]);

  // Dialog keyboard contract: Tab trapped in the panel, Escape closes (capture
  // phase + stopPropagation so the shared Dialog's Escape cannot double-close),
  // and Arrow/Home/End move between tabs once focus is on a tab button — the
  // shared Tabs primitive has no roving tabindex or arrow handling of its own.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isWorkspaceEscapeKey(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        handleClose();
        return;
      }
      const panel = panelRef.current;
      if (!panel) return;
      if (e.key === 'Tab') {
        const focusables = getWorkspaceFocusableElements(panel);
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const idx = focusables.indexOf(document.activeElement as HTMLElement);
        const atEdge = idx < 0 || (e.shiftKey ? idx === 0 : idx === focusables.length - 1);
        if (atEdge) {
          e.preventDefault();
          focusables[trapWorkspaceTabIndex(focusables.length, idx, e.shiftKey)]?.focus({ preventScroll: true });
        }
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (!active || active.getAttribute?.('role') !== 'tab') return;
      const workspaceTabs = workspaceTabsRef.current;
      if (workspaceTabs?.contains(active)) {
        const tabs = Array.from(workspaceTabs.querySelectorAll<HTMLElement>('[role="tab"]'));
        const next = nextTabListIndex(tabs.length, tabs.indexOf(active), e.key);
        if (next >= 0) {
          e.preventDefault();
          e.stopPropagation();
          const value = WORKSPACE_TAB_VALUES[next];
          if (value) setTab(value);
          tabs[next]?.focus({ preventScroll: true });
        }
        return;
      }
      const sandboxTabs = sandboxTabsRef.current;
      if (sandboxTabs?.contains(active)) {
        const tabs = Array.from(sandboxTabs.querySelectorAll<HTMLElement>('[role="tab"]'));
        const next = nextTabListIndex(tabs.length, tabs.indexOf(active), e.key);
        if (next >= 0) {
          e.preventDefault();
          e.stopPropagation();
          const value = SANDBOX_TAB_VALUES[next];
          if (value) setSelectedMode(value);
          tabs[next]?.focus({ preventScroll: true });
        }
      }
    };
    const onFocusIn = (e: FocusEvent) => {
      if (closingRef.current) return;
      const panel = panelRef.current;
      const t = e.target;
      if (!panel || !(t instanceof Node) || panel.contains(t)) return;
      const selectedTab = panel.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      (selectedTab ?? getWorkspaceFocusableElements(panel)[0])?.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [open, handleClose]);

  // Roving tabindex + tab/tabpanel wiring for the shared Tabs primitive, which
  // renders every tab in the Tab order with no ids or aria-controls. Only the
  // selected tab stays tabbable; arrows (above) move focus and selection.
  useEffect(() => {
    if (!open) return;
    const wrap = workspaceTabsRef.current;
    if (!wrap) return;
    wrap.querySelectorAll<HTMLElement>('[role="tab"]').forEach((el, i) => {
      const value = WORKSPACE_TAB_VALUES[i];
      if (!value) return;
      el.tabIndex = value === tab ? 0 : -1;
      el.id = `${panelIdBase}-tab-${value}`;
      el.setAttribute('aria-controls', `${panelIdBase}-panel-${value}`);
    });
  }, [open, tab, panelIdBase]);

  useEffect(() => {
    if (!open || tab !== 'terminal' || hostOnly) return;
    const wrap = sandboxTabsRef.current;
    if (!wrap) return;
    wrap.querySelectorAll<HTMLElement>('[role="tab"]').forEach((el, i) => {
      const value = SANDBOX_TAB_VALUES[i];
      if (!value) return;
      el.tabIndex = value === sandboxMode ? 0 : -1;
      // Single-option mode toggle, not a tablist: no tabpanel exists for it, so
      // drop the primitive's dangling tab semantics and expose a pressed toggle.
      el.removeAttribute('role');
      el.removeAttribute('aria-selected');
      el.setAttribute('aria-pressed', String(value === sandboxMode));
    });
  }, [open, tab, hostOnly, sandboxMode]);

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
      if (cuRes) setCuStatus(cuRes);
      if (zenRes) setZenStatus(zenRes);
      setVaultSecrets(secRes.secrets || []);
      if (secRes.keyStorage) setKeyStorage(secRes.keyStorage);
      setApprovals((appRes.approvals || []).filter((a: ApprovalRequestItem) => a.status === 'pending'));
    } catch {
      // ignore transient polling noise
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

  // A running PTY cannot change its isolation when the mode changes.
  const modeSessions = useMemo(
    () => sessions.filter((session) => session.sandbox === sandboxMode),
    [sessions, sandboxMode]
  );
  const activeSession = modeSessions.find((s) => s.id === activeSessionId)
    ?? modeSessions.find((s) => s.running)
    ?? modeSessions[0];

  useEffect(() => {
    const el = termLogRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [activeSession?.buffer, tab]);

  const handleStartSession = async () => {
    setTermBusy(true);
    try {
      const res = await api.createTerminalSession({ sandbox: sandboxMode });
      setSessions((prev) => [res.session, ...prev.filter((s) => s.id !== res.session.id)]);
      setActiveSessionId(res.session.id);
      toast.success(`Started ${sandboxMode} PTY session`);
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
    await onUpdatePreferences({ hostControlAllowed: false, fullAccess: false, computerUseMode: 'microvm' }).catch(() => {});
    await refreshAll();
    toast.error('Emergency Stop triggered — Host control & PTY sessions halted');
  };

  // Actual running engine wins over the preference when status reports it:
  // Gecko reports mode 'mark-firefox'; legacy Chromium reports 'browser-cdp'.
  const browserEngine: 'mark' | 'chromium-cdp' =
    cuStatus?.browser?.mode === 'mark-firefox'
      ? 'mark'
      : cuStatus?.browser?.mode === 'browser-cdp'
        ? 'chromium-cdp'
        : (preferences.browserEngine ?? 'mark');
  const isMarkBrowser = browserEngine === 'mark';

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (!next) handleClose();
    }}>
      <DialogContent
        style={{ maxWidth: 980 }}
        aria-labelledby={titleId}
        aria-describedby={`${titleId}-description`}
        className="w-full h-[min(90dvh,840px)] flex flex-col !p-0 overflow-hidden"
        data-testid="sovereign-workspace-modal"
      >
      <div ref={panelRef} className="flex h-full min-h-0 flex-col overscroll-contain" data-testid="sovereign-workspace-panel">
        <DialogTitle id={titleId} className="sr-only">Sovereign Workspace</DialogTitle>
        <DialogDescription id={`${titleId}-description`} className="sr-only">
          Terminal PTY, Browser &amp; Zen Bridge, and Model-Blind Security Vault
        </DialogDescription>

        {/* Top Bar (48px row: lg buttons + lg tabs + md slide-to-confirm) */}
        <div
          data-testid="overlay-top-bar"
          className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--stroke-secondary)] px-3 py-2.5 sm:justify-between sm:px-5 sm:py-3.5"
        >
          <Button
            type="button"
            size="lg"
            material="clear"
            className="order-1 w-12 !px-0 shrink-0"
            onClick={handleClose}
            aria-label="Close Workspace"
            data-testid="workspace-close-btn"
            icon={<HugeiconsIcon icon={Minimize01Icon} />}
          />

          <div
            ref={workspaceTabsRef}
            data-testid="workspace-tabs"
            className="order-3 flex w-full min-w-0 max-w-full justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:order-2 sm:w-auto sm:flex-none sm:justify-center"
          >
          <Tabs<WorkspacePaneTab>
            aria-label="Workspace panes"
            className="max-w-full shrink-0"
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
                label: (
                  <>
                    <span className="sm:hidden">Browser</span>
                    <span className="hidden sm:inline">Browser &amp; Zen</span>
                  </>
                ),
                icon: <HugeiconsIcon icon={Globe02Icon} />,
                'aria-label': 'Browser and Zen',
              },
              {
                value: 'host-vault',
                label: (
                  <>
                    <span className="sm:hidden">Vault</span>
                    <span className="hidden sm:inline">Host &amp; Vault</span>
                  </>
                ),
                icon: <HugeiconsIcon icon={Shield02Icon} />,
                'aria-label': 'Host and Vault',
              },
            ]}
          />

          </div>
          <div className="order-2 min-w-0 flex-1 sm:order-3 sm:w-56 sm:flex-none" data-testid="workspace-emergency-stop">
            <SlideToConfirm
              size="md"
              fillClassName="bg-rose-600 text-white"
              pendingLabel="Halting…"
              successLabel="Halted"
              resetAfter={1600}
              icon={<HugeiconsIcon icon={Shield01Icon} />}
              onConfirm={handleEmergencyStop}
            >
              Emergency Stop
            </SlideToConfirm>
          </div>
        </div>

        {/* Pane Content */}
        {tab === 'terminal' && (
          <div role="tabpanel" id={`${panelIdBase}-panel-terminal`} aria-labelledby={`${panelIdBase}-tab-terminal`} className="flex flex-1 min-h-0 flex-col p-3 gap-3 sm:p-5" data-testid="workspace-terminal-pane">
            <div className="flex flex-wrap items-center justify-between gap-2">
              {hostOnly ? (
                <span className="text-sm font-medium" data-testid="host-shell-mode">Host Shell</span>
              ) : (
                <div ref={sandboxTabsRef} className="min-w-0 max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                <Tabs<'bwrap' | 'microvm' | 'host'>
                  aria-label="Sandbox mode"
                  className="max-w-full max-sm:[&_button]:min-h-11"
                  size="sm"
                  value={sandboxMode}
                  onValueChange={setSelectedMode}
                  options={[
                    { value: 'host', label: 'Host Shell' },
                  ]}
                />
                </div>
              )}

              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] max-sm:min-h-11"
                  disabled={termBusy}
                  onClick={() => void handleStartSession()}
                  data-testid="new-terminal-session-btn"
                  icon={<HugeiconsIcon icon={PlusSignIcon} />}
                >
                  New Shell
                </Button>
                {activeSession?.running && (
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    className="max-sm:min-h-11"
                    onClick={() => void api.signalTerminal(activeSession.id, 'SIGINT')}
                  >
                    Ctrl+C
                  </Button>
                )}
              </div>
            </div>

            {modeSessions.length > 0 && (
              <div
                className="flex flex-wrap items-center gap-2"
                role="group"
                aria-label="Terminal sessions"
                onKeyDown={(e) => {
                  const selected = (e.target as HTMLElement).closest?.('[data-session-select]');
                  if (!selected) return;
                  const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[data-session-select]'));
                  const next = nextTabListIndex(items.length, items.indexOf(selected as HTMLElement), e.key);
                  if (next >= 0) {
                    e.preventDefault();
                    items[next]?.focus({ preventScroll: true });
                  }
                }}
              >
                {modeSessions.map((s) => (
                  <ButtonGroup key={s.id} size="sm" className="max-sm:[&_button]:min-h-11 max-sm:[&_button]:min-w-11" material={s.id === activeSession?.id ? 'tinted' : 'clear'} aria-label={`Terminal ${s.title}`}>
                    <ButtonGroupItem data-session-select={s.id} aria-pressed={s.id === activeSession?.id} onClick={() => setActiveSessionId(s.id)}>
                      <span className="font-mono">
                        {s.title} · {s.sandbox} {s.running ? '●' : '○'}
                      </span>
                    </ButtonGroupItem>
                    <ButtonGroupItem
                      aria-label={`Close ${s.title}`}
                      onClick={() => void api.closeTerminalSession(s.id).then(refreshAll)}
                    >
                      <HugeiconsIcon icon={Cancel01Icon} />
                    </ButtonGroupItem>
                  </ButtonGroup>
                ))}
              </div>
            )}

            <pre
              ref={termLogRef}
              data-testid="terminal-output-view"
              className="mark-scroll flex-1 min-h-0 overflow-auto rounded-2xl border border-[var(--stroke-secondary)] bg-[#0c0e14] p-4 font-mono text-[12.5px] leading-[1.45] text-[#e7eaf0] whitespace-pre-wrap select-text"
            >
              {activeSession
                ? stripAnsiForDisplay(activeSession.buffer) || `Connected to ${activeSession.title} (${activeSession.cwd}). Ready.`
                : 'Click "New Shell" or type a command below to start a persistent shell.'}
            </pre>

            <form onSubmit={handleRunCommand} className="flex min-w-0 items-center gap-2">
              <Input
                size="lg"
                className="flex-1 min-w-0"
                inputClassName="max-sm:text-[16px]"
                start={<span className="font-mono text-xs">$</span>}
                value={cmdInput}
                onValueChange={(next) => setCmdInput(next)}
                placeholder="Run command or send stdin to interactive PTY…"
                aria-label="Terminal command"
                data-testid="terminal-command-input"
              />
              <Button
                type="submit"
                size="lg"
                material="tinted"
                className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] shrink-0"
                disabled={termBusy}
                data-testid="terminal-send-btn"
              >
                Run
              </Button>
            </form>
          </div>
        )}

        {tab === 'browser' && (
          <div role="tabpanel" id={`${panelIdBase}-panel-browser`} aria-labelledby={`${panelIdBase}-tab-browser`} className="flex flex-1 min-h-0 flex-col gap-4 overflow-hidden p-3 max-sm:overflow-auto sm:p-5 [@media(max-height:760px)]:overflow-auto" data-testid="workspace-browser-pane">
            {/* Controlled agent browser — Mark Browser (Gecko) by default; legacy Chromium CDP only when explicitly selected */}
            <div className="flex min-h-fit flex-1 flex-col gap-3 rounded-2xl border border-[var(--stroke-secondary)] bg-[var(--cell-bg)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-[14px] font-semibold text-[var(--text-primary)]">
                    {isMarkBrowser
                      ? 'Mark Browser'
                      : 'Mark Agent Browser — its own Chromium, synced with Zen'}
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)]">
                    {isMarkBrowser ? 'Gecko · Private Mark profile' : 'Chromium · Zen session sync'}
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  material="clear"
                  className="w-8 !px-0 max-sm:w-11 max-sm:min-h-11"
                  aria-label="Refresh browser status"
                  onClick={() => void refreshAll()}
                  icon={<HugeiconsIcon icon={RefreshIcon} />}
                />
              </div>

              <AgentBrowserView browserEngine={browserEngine} />
            </div>
          </div>
        )}

        {tab === 'host-vault' && (
          <div role="tabpanel" id={`${panelIdBase}-panel-host-vault`} aria-labelledby={`${panelIdBase}-tab-host-vault`} className="mark-scroll min-h-0 flex-1 space-y-4 overflow-y-auto p-3 sm:p-5" data-testid="workspace-host-vault-pane">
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
                      fullAccess: next ? preferences.fullAccess : false,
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

              <ButtonGroup size="sm" material="clear" className="max-w-full flex-wrap justify-start max-sm:[&_button]:min-h-11" aria-label="Host computer diagnostics">
                <ButtonGroupItem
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
                </ButtonGroupItem>
                <ButtonGroupItem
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
                </ButtonGroupItem>
                <ButtonGroupItem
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
                </ButtonGroupItem>
              </ButtonGroup>

              {hostScreenshot && (
                <img
                  src={`data:image/png;base64,${hostScreenshot}`}
                  alt="Host screen capture"
                  className="max-h-[200px] w-full rounded-xl border border-[var(--stroke-secondary)] object-contain bg-black/40"
                />
              )}
              {hostOutput && (
                <pre className="mark-scroll max-h-[140px] overflow-auto rounded-xl border border-[var(--stroke-secondary)] bg-[#0c0e14] p-3 font-mono text-[11.5px] text-[#e7eaf0] whitespace-pre-wrap">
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
                  <div key={apr.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[var(--cell-bg)] px-3 py-2">
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">{apr.title}</div>
                      <div className="truncate text-[11.5px] text-[var(--text-secondary)]">{apr.description}</div>
                    </div>
                    <ButtonGroup size="sm" material="clear" className="max-w-full flex-wrap justify-start max-sm:[&_button]:min-h-11" aria-label={`Approval for ${apr.title}`}>
                      <ButtonGroupItem
                        onClick={async () => {
                          await api.resolveApproval(apr.id, true);
                          await refreshAll();
                          toast.success('Approved');
                        }}
                      >
                        Approve
                      </ButtonGroupItem>
                      <ButtonGroupItem
                        onClick={async () => {
                          await api.resolveApproval(apr.id, false);
                          await refreshAll();
                        }}
                      >
                        Deny
                      </ButtonGroupItem>
                    </ButtonGroup>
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
                  <Button
                    type="button"
                    size="sm"
                    material="clear"
                    className="max-sm:min-h-11"
                    icon={<HugeiconsIcon icon={Key01Icon} />}
                    onClick={async () => {
                      const r = await api.migrateVaultKeyToKeychain();
                      if (r.ok) toast.success('Master key moved to GNOME Keyring');
                      else toast.error(r.error || 'Migration failed');
                      await refreshAll();
                    }}
                  >
                    Wrap KEK in Keyring
                  </Button>
                )}
              </div>

              <div className="divide-y divide-[var(--stroke-secondary)] rounded-xl border border-[var(--stroke-secondary)]">
                {vaultSecrets.length === 0 ? (
                  <div className="px-3 py-3 text-[12px] text-[var(--text-secondary)]">No Vault logins yet.</div>
                ) : (
                  vaultSecrets.map((sec) => (
                    <div key={sec.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <div className="min-w-0">
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="min-w-0 truncate font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                            {sec.handle || sec.label}
                          </span>
                          {sec.hasTotp && <Badge dotColor="#10b981">TOTP</Badge>}
                        </div>
                        <div className="truncate text-[11px] font-mono text-[var(--text-secondary)]">
                          {sec.domain || 'unbound'} · {sec.maskedLoginId ? `${sec.maskedLoginId} · ` : ''}{sec.maskedValue}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
                        <ButtonGroup size="sm" material="clear" className="max-w-full flex-wrap justify-start max-sm:[&_button]:min-h-11" aria-label={`Blind-fill ${sec.label}`}>
                          {(['browser', 'zen', 'desktop'] as const).map((tgt) => (
                            <ButtonGroupItem
                              key={tgt}
                              aria-label={`Blind-fill into ${tgt}`}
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
                              <span className="sm:hidden">{tgt}</span>
                              <span className="hidden sm:inline">Fill {tgt}</span>
                            </ButtonGroupItem>
                          ))}
                        </ButtonGroup>
                        <Button
                          type="button"
                          size="sm"
                          material="clear"
                          className="w-8 !px-0 max-sm:w-11 max-sm:min-h-11"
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
                <Input
                  size="md"
                  className="max-sm:h-11"
                  inputClassName="max-sm:text-[16px]"
                  value={vLabel}
                  onValueChange={setVLabel}
                  placeholder="Label (e.g. GitHub)"
                  aria-label="Vault label"
                />
                <Input
                  size="md"
                  className="max-sm:h-11"
                  inputClassName="max-sm:text-[16px]"
                  value={vDomain}
                  onValueChange={setVDomain}
                  placeholder="Bound Domain (e.g. github.com)"
                  aria-label="Bound domain"
                />
                <Input
                  size="md"
                  className="max-sm:h-11"
                  inputClassName="max-sm:text-[16px]"
                  value={vLoginId}
                  onValueChange={setVLoginId}
                  placeholder="Login ID / Email (never visible to AI)"
                  aria-label="Login ID"
                />
                <Input
                  size="md"
                  type="password"
                  className="max-sm:h-11"
                  inputClassName="max-sm:text-[16px]"
                  value={vPassword}
                  onValueChange={setVPassword}
                  placeholder="Password / Secret"
                  aria-label="Password or Secret"
                />
                <Input
                  size="md"
                  type="password"
                  className="max-sm:h-11"
                  inputClassName="max-sm:text-[16px]"
                  value={vTotp}
                  onValueChange={setVTotp}
                  placeholder="2FA TOTP Base32 or otpauth:// (optional)"
                  aria-label="TOTP secret"
                />
                <Button
                  type="submit"
                  size="md"
                  material="tinted"
                  className="bg-[var(--fill-primary)] text-[var(--fill-primary-on)] max-sm:min-h-11"
                  disabled={vBusy || !vLabel.trim() || !vPassword.trim()}
                  icon={<HugeiconsIcon icon={Tick01Icon} />}
                >
                  Save Blind Login
                </Button>
              </form>
            </div>
          </div>
        )}
      </div>
      </DialogContent>
    </Dialog>
  );
};
