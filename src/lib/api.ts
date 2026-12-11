import type {
  ApprovalRequestItem,
  BillingSummary,
  BrowserActionPayload,
  BrowserActionResult,
  BrowserStatus,
  ChatMessage,
  ComputerUseActionPayload,
  ComputerUseActionResult,
  ComputerUseLogEntry,
  ComputerUseStatus,
  ConnectorItem,
  DailyMemoryExtractResult,
  FsListDirsResponse,
  HandoffBatchRequest,
  HandoffBatchResult,
  HandoffRunEntry,
  HomeCard,
  HomeCardsResponse,
  LarkCoreStatus,
  LinkUnfurl,
  LiveSessionConfig,
  LiveVoiceTurnResult,
  MemoryItem,
  MicroVmExecResult,
  MicroVmScreenshot,
  MicroVmStatus,
  ProjectItem,
  ScheduledTaskItem,
  SpecialtyItem,
  TranscribeAudioResult,
  UserPreferences,
  VaultSecretItem,
  WalletCardData,
  ZenBridgeStatus,
} from '@shared/types';

export interface TerminalSessionItem {
  id: string;
  title: string;
  cwd: string;
  sandbox: 'host' | 'bwrap' | 'microvm';
  pid?: number;
  pgid?: number;
  running: boolean;
  exitCode?: number | null;
  createdAt: number;
  lastActivityAt: number;
  buffer: string;
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init?.headers || {}) },
    ...init,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    throw new Error(text || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  bootstrap: () =>
    jsonFetch<{
      preferences: UserPreferences;
      billing: BillingSummary;
      wallet: WalletCardData;
      projects: ProjectItem[];
      connectors: ConnectorItem[];
      scheduledTasks: ScheduledTaskItem[];
      memories: MemoryItem[];
    }>('/api/bootstrap'),

  getMessages: (conversationId: string) =>
    jsonFetch<{ messages: ChatMessage[] }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`),

  sendMessage: (
    conversationId: string,
    payload: { content: string; replyToMessageId?: string; attachments?: ChatMessage['attachments']; projectId?: string }
  ) =>
    jsonFetch<{ userMessage: ChatMessage }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  submitChoices: (convId: string, msgId: string, answers: Record<number, string[]>, summaryText: string) =>
    jsonFetch<{ ok: boolean }>(`/api/conversations/${encodeURIComponent(convId)}/choices/${encodeURIComponent(msgId)}`, {
      method: 'POST',
      body: JSON.stringify({ answers, summaryText }),
    }),

  toggleActionItem: (convId: string, msgId: string, itemId: string) =>
    jsonFetch<{ message: ChatMessage }>(
      `/api/conversations/${encodeURIComponent(convId)}/action-items/${encodeURIComponent(msgId)}/toggle`,
      { method: 'POST', body: JSON.stringify({ itemId }) }
    ),

  payOrder: (convId: string, msgId: string) =>
    jsonFetch<{ message: ChatMessage; wallet: WalletCardData }>(
      `/api/conversations/${encodeURIComponent(convId)}/order/${encodeURIComponent(msgId)}/pay`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  endCall: (convId: string, msgId: string) =>
    jsonFetch<{ message: ChatMessage }>(
      `/api/conversations/${encodeURIComponent(convId)}/call/${encodeURIComponent(msgId)}/end`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  getHomeCards: (lat?: number, lon?: number, place?: string) => {
    const qs = new URLSearchParams({ widgetRuntimeVersion: '3.1.0' });
    if (lat != null && lon != null) {
      qs.set('lat', String(lat));
      qs.set('lon', String(lon));
    }
    if (place) qs.set('place', place);
    return jsonFetch<HomeCardsResponse>(`/api/home/cards?${qs.toString()}`);
  },

  triggerHomeCardAction: (id: string, body: { prompt?: string; task?: string }) =>
    jsonFetch<{ ok: boolean }>(`/api/home/cards/${encodeURIComponent(id)}/action`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  dismissHomeCard: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/home/cards/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  createPanel: (prompt: string) =>
    jsonFetch<{ ok: boolean }>('/api/home/create-panel', {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    }),

  search: (q: string) =>
    jsonFetch<{
      topHit: { kind: 'link' | 'message'; title: string; subtitle?: string; url?: string; image?: string; messageId: string } | null;
      links: { title: string; subtitle?: string; url: string; domain: string; image?: string; messageId: string; conversationId: string }[];
      messages: ChatMessage[];
      projects: ProjectItem[];
    }>(`/api/search?q=${encodeURIComponent(q)}`),

  getProjects: () => jsonFetch<{ projects: ProjectItem[] }>('/api/projects'),
  getProject: (id: string) =>
    jsonFetch<{ project: ProjectItem; messages: ChatMessage[] }>(`/api/projects/${encodeURIComponent(id)}`),
  createProject: (payload: { title?: string; initialPrompt?: string; rootPath?: string }) =>
    jsonFetch<{ project: ProjectItem }>('/api/projects', { method: 'POST', body: JSON.stringify(payload) }),
  updateProject: (id: string, patch: Partial<ProjectItem>) =>
    jsonFetch<{ project: ProjectItem }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  addProjectComment: (id: string, text: string, section?: string) =>
    jsonFetch<{ project: ProjectItem }>(`/api/projects/${encodeURIComponent(id)}/comments`, {
      method: 'POST',
      body: JSON.stringify({ text, section }),
    }),

  unfurl: (url: string) =>
    jsonFetch<LinkUnfurl>('/api/unfurl', { method: 'POST', body: JSON.stringify({ url }) }),

  uploadFile: async (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/files/upload', { method: 'POST', body: fd });
    if (!res.ok) throw new Error('Upload failed');
    return res.json() as Promise<NonNullable<ChatMessage['attachments']>[number]>;
  },

  updatePreferences: (patch: Partial<UserPreferences>) =>
    jsonFetch<UserPreferences>('/api/preferences', { method: 'PATCH', body: JSON.stringify(patch) }),

  updateBilling: (patch: Partial<BillingSummary>) =>
    jsonFetch<BillingSummary>('/api/billing', { method: 'PATCH', body: JSON.stringify(patch) }),
  switchPlan: (plan: 'pro' | 'pro2' | 'pro3', multiplier?: '1x' | '10x' | '20x') =>
    jsonFetch<BillingSummary>('/api/billing/plan', { method: 'POST', body: JSON.stringify({ plan, multiplier }) }),

  updateWallet: (patch: Partial<WalletCardData>) =>
    jsonFetch<WalletCardData>('/api/wallet', { method: 'PATCH', body: JSON.stringify(patch) }),
  topupWallet: (amountDollars: number) =>
    jsonFetch<WalletCardData>('/api/wallet/topup', { method: 'POST', body: JSON.stringify({ amountDollars }) }),
  redeemRewards: () =>
    jsonFetch<WalletCardData>('/api/wallet/redeem', { method: 'POST', body: JSON.stringify({}) }),

  createScheduledTask: (payload: { name: string; prompt: string; scheduleDescribe?: string }) =>
    jsonFetch<{ task: ScheduledTaskItem }>('/api/scheduled-tasks', { method: 'POST', body: JSON.stringify(payload) }),
  updateScheduledTask: (id: string, patch: Partial<ScheduledTaskItem>) =>
    jsonFetch<{ task: ScheduledTaskItem }>(`/api/scheduled-tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  runScheduledTask: (id: string) =>
    jsonFetch<{ task: ScheduledTaskItem; message: ChatMessage }>(
      `/api/scheduled-tasks/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  toggleConnector: (id: string, connected: boolean, accountLabel?: string) =>
    jsonFetch<{ connector: ConnectorItem }>(`/api/connectors/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ connected, accountLabel }),
    }),

  createMemory: (content: string, scope: MemoryItem['scope'] = 'personal') =>
    jsonFetch<{ memory: MemoryItem }>('/api/memory', { method: 'POST', body: JSON.stringify({ content, scope }) }),
  updateMemory: (id: string, patch: Partial<MemoryItem>) =>
    jsonFetch<{ memory: MemoryItem }>(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteMemory: (id: string) => jsonFetch<{ ok: boolean }>(`/api/memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  extractDailyMemories: (opts?: { date?: string; query?: string }) =>
    jsonFetch<DailyMemoryExtractResult>('/api/memory/extract-daily', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),

  fsListDirs: (dirPath?: string) => {
    const qs = dirPath ? `?path=${encodeURIComponent(dirPath)}` : '';
    return jsonFetch<FsListDirsResponse>(`/api/fs/dirs${qs}`);
  },

  fsCreateDir: (parentPath: string, name: string) =>
    jsonFetch<{ ok: boolean; path: string }>('/api/fs/dirs', {
      method: 'POST',
      body: JSON.stringify({ parentPath, name }),
    }),

  getLarkEngineStatus: () => jsonFetch<LarkCoreStatus>('/api/lark-core/status'),

  getMicroVmStatus: () => jsonFetch<MicroVmStatus>('/api/microvm/status'),

  startMicroVm: (opts?: { workspacePath?: string; browserProfilePath?: string }) =>
    jsonFetch<MicroVmStatus>('/api/microvm/start', {
      method: 'POST',
      body: JSON.stringify(opts || {}),
    }),

  stopMicroVm: () =>
    jsonFetch<{ ok: boolean }>('/api/microvm/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  screenshotMicroVm: () =>
    jsonFetch<MicroVmScreenshot>('/api/microvm/screenshot', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  execMicroVmCommand: (command: string, timeoutMs?: number) =>
    jsonFetch<MicroVmExecResult>('/api/microvm/exec', {
      method: 'POST',
      body: JSON.stringify({ command, timeoutMs }),
    }),

  getBrowserStatus: () => jsonFetch<BrowserStatus>('/api/browser/status'),

  launchConnectedBrowser: (opts?: number | { cdpPort?: number; startUrl?: string; userDataDir?: string }) =>
    jsonFetch<BrowserStatus>('/api/browser/launch', {
      method: 'POST',
      body: JSON.stringify(typeof opts === 'number' ? { cdpPort: opts } : opts || {}),
    }),

  attachBrowserCdp: (cdpUrl?: string) =>
    jsonFetch<BrowserStatus>('/api/browser/attach', {
      method: 'POST',
      body: JSON.stringify({ cdpUrl }),
    }),

  browserAction: (payload: BrowserActionPayload) =>
    jsonFetch<BrowserActionResult>('/api/browser/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getComputerUseStatus: () => jsonFetch<ComputerUseStatus>('/api/computer-use/status'),

  runComputerUseAction: (payload: ComputerUseActionPayload) =>
    jsonFetch<ComputerUseActionResult>('/api/computer-use/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getComputerUseLogs: (limit?: number) => {
    const qs = limit != null ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return jsonFetch<{ logs: ComputerUseLogEntry[] }>(`/api/computer-use/logs${qs}`);
  },

  transcribeAudio: async (audioBlob: Blob, filename = 'recording.webm'): Promise<TranscribeAudioResult> => {
    const fd = new FormData();
    fd.append('audio', audioBlob, filename);
    const res = await fetch('/api/transcribe', { method: 'POST', body: fd });
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(text || `HTTP ${res.status}`);
    }
    return res.json() as Promise<TranscribeAudioResult>;
  },

  getLiveSessionConfig: () => jsonFetch<LiveSessionConfig>('/api/live/config'),

  sendLiveVoiceTurn: (transcript: string, conversationId?: string) =>
    jsonFetch<LiveVoiceTurnResult>('/api/live/turn', {
      method: 'POST',
      body: JSON.stringify({ transcript, conversationId }),
    }),

  triggerWidgetAction: (
    cardId: string,
    action: { type?: string; widgetState?: Record<string, unknown>; payload?: Record<string, unknown> }
  ) =>
    jsonFetch<{ card: HomeCard }>(`/api/home/cards/${encodeURIComponent(cardId)}/widget-action`, {
      method: 'POST',
      body: JSON.stringify(action),
    }),

  getVaultSecrets: () =>
    jsonFetch<{
      secrets: VaultSecretItem[];
      keyStorage?: { storage: 'env' | 'keychain' | 'file'; secretToolAvailable: boolean };
    }>('/api/vault/secrets'),

  saveVaultSecret: (payload: {
    id?: string;
    handle?: string;
    label: string;
    domain?: string;
    kind: VaultSecretItem['kind'];
    value: string;
    loginId?: string;
    totpSecret?: string;
    approved?: boolean;
  }) =>
    jsonFetch<{ secret: VaultSecretItem }>('/api/vault/secrets', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteVaultSecret: (id: string) =>
    jsonFetch<{ ok: boolean }>(`/api/vault/secrets/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  blindFillVault: (payload: {
    secretId: string;
    target: 'browser' | 'microvm' | 'zen' | 'desktop';
    fields?: Array<'login_id' | 'password' | 'totp' | 'secret'>;
    approvalId?: string;
    submit?: boolean;
    targetUrl?: string;
  }) =>
    jsonFetch<{
      ok: boolean;
      needsApproval?: boolean;
      approval?: ApprovalRequestItem;
      handle?: string;
      origin?: string;
      filledFields?: string[];
      error?: string;
    }>('/api/vault/blind-fill', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  migrateVaultKeyToKeychain: () =>
    jsonFetch<{ ok: boolean; storage: string; error?: string }>('/api/vault/keychain/migrate', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getApprovals: (status?: string) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return jsonFetch<{ approvals: ApprovalRequestItem[] }>(`/api/approvals${qs}`);
  },

  resolveApproval: (id: string, approved: boolean) =>
    jsonFetch<{ approval: ApprovalRequestItem }>(`/api/approvals/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    }),

  abortComputerUse: () =>
    jsonFetch<{ aborted: boolean }>('/api/computer-use/abort', { method: 'POST', body: JSON.stringify({}) }),

  resetComputerUseAbort: () =>
    jsonFetch<{ aborted: boolean }>('/api/computer-use/reset-abort', { method: 'POST', body: JSON.stringify({}) }),

  getTerminalSessions: (includeBuffer = true) =>
    jsonFetch<{ sessions: TerminalSessionItem[] }>(`/api/terminal/sessions?buffer=${includeBuffer ? '1' : '0'}`),

  createTerminalSession: (payload: {
    cwd?: string;
    sandbox?: 'host' | 'bwrap' | 'microvm';
    title?: string;
  }) =>
    jsonFetch<{ session: TerminalSessionItem }>('/api/terminal/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  execTerminal: (
    sessionId: string,
    payload: { command: string; cwd?: string; sandbox?: 'host' | 'bwrap' | 'microvm'; approveElevated?: boolean }
  ) =>
    jsonFetch<{
      ok: boolean;
      blocked?: boolean;
      needsApproval?: boolean;
      sessionId: string;
      sandbox: string;
      exitCode: number | null;
      output: string;
      error?: string;
    }>(`/api/terminal/sessions/${encodeURIComponent(sessionId)}/exec`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  sendTerminalInput: (sessionId: string, data: string) =>
    jsonFetch<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sessionId)}/input`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    }),

  signalTerminal: (sessionId: string, sig: 'SIGINT' | 'SIGTERM' | 'SIGKILL' = 'SIGINT') =>
    jsonFetch<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sessionId)}/signal`, {
      method: 'POST',
      body: JSON.stringify({ sig }),
    }),

  closeTerminalSession: (sessionId: string) =>
    jsonFetch<{ ok: boolean }>(`/api/terminal/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    }),

  getZenBridgeStatus: () => jsonFetch<ZenBridgeStatus>('/api/zen-bridge/status'),

  installZenManifest: () =>
    jsonFetch<{ ok: boolean; manifestPath: string; extensionDir: string }>('/api/zen-bridge/install-manifest', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  openZenDebugging: () =>
    jsonFetch<{ ok: boolean; manifestPath: string; extensionDir: string; note?: string }>(
      '/api/zen-bridge/open-debugging',
      { method: 'POST', body: JSON.stringify({}) }
    ),

  syncZenSession: () =>
    jsonFetch<BrowserActionResult>('/api/zen-bridge/sync-session', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  zenBridgeAction: (payload: Record<string, unknown>) =>
    jsonFetch<Record<string, unknown>>('/api/zen-bridge/action', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getSpecialties: () => jsonFetch<{ specialties: SpecialtyItem[] }>('/api/specialties'),

  saveSpecialty: (payload: {
    id?: string;
    name: string;
    description: string;
    steps: string[];
    triggerPattern?: string;
  }) =>
    jsonFetch<{ specialty: SpecialtyItem }>('/api/specialties', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  runHandoffBatch: (req: HandoffBatchRequest) =>
    jsonFetch<HandoffBatchResult>('/api/handoff/batch', {
      method: 'POST',
      body: JSON.stringify(req),
    }),

  getHandoffRuns: (limit?: number) => {
    const qs = limit != null ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return jsonFetch<{ runs: HandoffRunEntry[] }>(`/api/handoff/runs${qs}`);
  },

  getAntigravityOAuthStatus: () =>
    jsonFetch<{
      connected: boolean;
      email?: string | null;
      projectId?: string | null;
      method?: string;
    }>('/api/auth/antigravity/status'),

  startAntigravityOAuth: () =>
    jsonFetch<{ ok: boolean; authUrl: string; state: string; redirectUri: string }>(
      '/api/auth/antigravity/start',
      { method: 'POST', body: JSON.stringify({}) }
    ),

  importAntigravityOAuth: (input: string) =>
    jsonFetch<{
      ok: boolean;
      connected: boolean;
      email?: string | null;
      projectId?: string | null;
      error?: string;
    }>('/api/auth/antigravity/import', {
      method: 'POST',
      body: JSON.stringify({ input }),
    }),

  logoutAntigravityOAuth: () =>
    jsonFetch<{ ok: boolean; connected: boolean }>('/api/auth/antigravity/logout', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};
