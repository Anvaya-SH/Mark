import type {
  AgentBrowserInput,
  AgentBrowserPreview,
  AgentBrowserStatus,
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
  ConversationSummaryItem,
  ConversationSnapshot,
  DailyMemoryExtractResult,
  FsListDirsResponse,
  HandoffBatchRequest,
  HandoffBatchResult,
  HandoffRunEntry,
  HomeCard,
  HomeCardsResponse,
  MarkCoreStatus,
  LearnedWorkflow,
  LearnedWorkflowSource,
  LearnedWorkflowStep,
  LearnRecordingState,
  LinkUnfurl,
  LiveSessionConfig,
  LiveVoiceTurnResult,
  MemoryItem,
  MicroVmExecResult,
  MicroVmScreenshot,
  MicroVmStatus,
  ProjectItem,
  ScheduledTaskItem,
  SendMessageMode,
  SpecialtyItem,
  TaskRun,
  TranscribeAudioResult,
  UserPreferences,
  VaultSecretItem,
  WalletCardData,
  ZenBridgeStatus,
} from '@shared/types';
import { normalizeWallpaperMode } from '@shared/wallpaper';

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

export interface CuaStatus {
  ok: boolean;
  platform: string;
  actions: string[];
  hostControlAllowed: boolean;
  aborted: boolean;
  error?: string;
}

export interface SpotifyStatus {
  available: boolean;
  connected: boolean;
  error?: string;
}

export interface ListWorkflowsParams {
  q?: string;
  limit?: number;
  offset?: number;
}

export interface CreateWorkflowPayload {
  name: string;
  description?: string;
  aliases?: string[];
  source: LearnedWorkflowSource;
  instructions: string;
  steps?: LearnedWorkflowStep[];
}

export type UpdateWorkflowPayload = Partial<Omit<CreateWorkflowPayload, 'name' | 'source'>> & {
  name?: string;
  source?: LearnedWorkflowSource;
};

export interface StopLearnRecordingResult {
  state: LearnRecordingState;
  steps: LearnedWorkflowStep[];
  suggestedInstructions: string;
}

export type ApiErrorCode = 'http' | 'network' | 'timeout' | 'invalid_response';

/** UI-safe error: message never carries raw HTML, stack traces, or proxy pages. */
export class ApiError extends Error {
  readonly status?: number;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
  constructor(message: string, options: { status?: number; code: ApiErrorCode; retryable?: boolean }) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
  }
}

const DEFAULT_READ_TIMEOUT_MS = 15000;
const PREVIEW_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 300000;
const MAX_GET_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 250;
const RETRY_MAX_DELAY_MS = 2000;
const RETRYABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const MAX_SERVER_MESSAGE_LEN = 240;
const STACK_LIKE =
  /(^|\n)\s*at\s+\S+|\sat\s+[\w$.]+\s*\(|Traceback \(most recent call last\)|node_modules|\b(?:server|src|backend)\/[\w./-]+\.(?:ts|tsx|js|mjs):\d+/;

interface JsonFetchInit extends RequestInit {
  timeoutMs?: number;
}

function makeAbortError(): Error {
  const err = new Error('The request was aborted.');
  err.name = 'AbortError';
  return err;
}

function sanitizeServerMessage(raw: unknown): string | undefined {
  let value: unknown = raw;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    value = (value as { message?: unknown }).message;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text || text.length > MAX_SERVER_MESSAGE_LEN) return undefined;
  if (text.includes('<') || STACK_LIKE.test(text)) return undefined;
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean)?.slice(0, MAX_SERVER_MESSAGE_LEN);
}

async function responseError(res: Response): Promise<ApiError> {
  const fallback = `Request failed (HTTP ${res.status}).`;
  let message: string | undefined;
  try {
    const text = typeof res.text === 'function' ? (await res.text().catch(() => '')).trim() : '';
    if (text) {
      try {
        const body = JSON.parse(text) as unknown;
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          const record = body as Record<string, unknown>;
          message = sanitizeServerMessage(record.error) ?? sanitizeServerMessage(record.message);
        } else {
          message = sanitizeServerMessage(body);
        }
      } catch {
        message = sanitizeServerMessage(text);
      }
    }
  } catch {
    // Fall through to the generic message below.
  }
  return new ApiError(message ?? fallback, {
    status: res.status,
    code: 'http',
    retryable: RETRYABLE_HTTP_STATUS.has(res.status),
  });
}

function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers?.get?.('retry-after')?.trim();
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.min(seconds * 1000, RETRY_MAX_DELAY_MS);
}

function backoffMs(attempt: number): number {
  return Math.min(RETRY_BASE_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? makeAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? makeAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchOnce(url: string, init: JsonFetchInit, timeoutMs: number | undefined): Promise<Response> {
  const callerSignal = init.signal ?? undefined;
  if (callerSignal?.aborted) throw callerSignal.reason ?? makeAbortError();
  const { timeoutMs: _timeoutMs, signal: _signal, ...rest } = init;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let onCallerAbort: (() => void) | undefined;
  if (timeoutMs != null || callerSignal) {
    controller = new AbortController();
    if (callerSignal) {
      onCallerAbort = () => controller?.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (timeoutMs != null) {
      timer = setTimeout(() => {
        timedOut = true;
        controller?.abort();
      }, timeoutMs);
    }
  }
  try {
    return await fetch(url, { ...rest, signal: controller?.signal });
  } catch (err) {
    if (callerSignal?.aborted) throw err;
    if (timedOut) {
      throw new ApiError('Request timed out. Please try again.', { code: 'timeout', retryable: false });
    }
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new ApiError('Could not reach the server. Check your connection and try again.', {
      code: 'network',
      retryable: true,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}

async function parseSuccessBody<T>(res: Response): Promise<T> {
  if (res.status === 204) return undefined as T;
  if (typeof res.text === 'function') {
    const text = await res.text().catch(() => '');
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ApiError('Received an unexpected response from the server.', {
        status: res.status,
        code: 'invalid_response',
      });
    }
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new ApiError('Received an unexpected response from the server.', {
      status: res.status,
      code: 'invalid_response',
    });
  }
}

function buildJsonHeaders(init?: JsonFetchInit): Record<string, string> {
  const headers: Record<string, string> = {};
  const src = init?.headers;
  if (src instanceof Headers) src.forEach((value, key) => { headers[key] = value; });
  else if (Array.isArray(src)) for (const [key, value] of src) headers[key] = value;
  else if (src) Object.assign(headers, src);
  const hasContentType = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
  if (!hasContentType && !(init?.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  return headers;
}

async function jsonFetch<T>(url: string, init?: JsonFetchInit): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const isGet = method === 'GET';
  const timeoutMs = init?.timeoutMs ?? (isGet ? DEFAULT_READ_TIMEOUT_MS : undefined);
  const callerSignal = init?.signal ?? undefined;
  const headers = buildJsonHeaders(init);
  const maxAttempts = isGet ? MAX_GET_ATTEMPTS : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (callerSignal?.aborted) throw callerSignal.reason ?? makeAbortError();
    let res: Response;
    try {
      res = await fetchOnce(url, { ...init, headers }, timeoutMs);
    } catch (err) {
      // Retry idempotent GETs only (network failures); never replay a mutation,
      // a caller abort, or a timeout that already waited for the full budget.
      if (isGet && err instanceof ApiError && err.code === 'network' && attempt < maxAttempts - 1) {
        await abortableSleep(backoffMs(attempt), callerSignal);
        continue;
      }
      throw err;
    }
    if (!res.ok) {
      const retryAfter = retryAfterMs(res);
      const err = await responseError(res);
      if (isGet && err.retryable && attempt < maxAttempts - 1) {
        await abortableSleep(retryAfter ?? backoffMs(attempt), callerSignal);
        continue;
      }
      throw err;
    }
    return parseSuccessBody<T>(res);
  }
  throw new ApiError('Request failed.', { code: 'network' });
}

async function formFetch<T>(url: string, body: FormData): Promise<T> {
  const res = await fetchOnce(url, { method: 'POST', body }, UPLOAD_TIMEOUT_MS);
  if (!res.ok) throw await responseError(res);
  return parseSuccessBody<T>(res);
}

// Home, chat and the workspace can request the same expensive screenshot.
// Share only overlapping reads; never retain a completed frame or merge launches.
let previewInFlight: Promise<AgentBrowserPreview> | undefined;

function normalizeBackdrop(preferences: UserPreferences): UserPreferences {
  if (!preferences || typeof preferences !== 'object') return preferences;
  return {
    ...preferences,
    wallpaperMode: normalizeWallpaperMode(preferences.wallpaperMode, preferences.theme),
  };
}

export const api = {
  bootstrap: (signal?: AbortSignal) =>
    jsonFetch<{
      preferences: UserPreferences;
      billing: BillingSummary;
      wallet: WalletCardData;
      projects: ProjectItem[];
      connectors: ConnectorItem[];
      scheduledTasks: ScheduledTaskItem[];
      memories: MemoryItem[];
    }>('/api/bootstrap', { signal, timeoutMs: 15000 })
      .then(data => ({ ...data, preferences: normalizeBackdrop(data.preferences) })),

  pollConversation: (id: string, signal?: AbortSignal) =>
    jsonFetch<ConversationSnapshot>(`/api/sync/poll?conversationId=${encodeURIComponent(id)}`, {
      signal,
      timeoutMs: 10000,
    }),

  getMessages: (conversationId: string, signal?: AbortSignal) =>
    jsonFetch<{ messages: ChatMessage[] }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, { signal }),

  listConversations: (signal?: AbortSignal) =>
    jsonFetch<{ conversations: ConversationSummaryItem[] }>('/api/conversations', { signal, timeoutMs: 15000 }),

  createConversation: (title?: string) =>
    jsonFetch<{ conversation: ConversationSummaryItem }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),

  renameConversation: (conversationId: string, title: string) =>
    jsonFetch<{ ok: boolean; conversation: ConversationSummaryItem }>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      { method: 'PATCH', body: JSON.stringify({ title }) }
    ),

  deleteConversation: (conversationId: string) =>
    jsonFetch<{ ok: boolean; deleted: string }>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      { method: 'DELETE' }
    ),

  archiveConversation: (conversationId: string) =>
    jsonFetch<{ conversationId: string; archived: boolean }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/archive`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  unarchiveConversation: (conversationId: string) =>
    jsonFetch<{ conversationId: string; archived: boolean }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/unarchive`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  /** Mint a share (room) link token for a chat; opening it joins the room. */
  shareConversation: (conversationId: string) =>
    jsonFetch<{ roomId: string; joinToken: string }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ conversationId }),
    }),

  joinSharedConversation: (token: string) =>
    jsonFetch<{ conversationId: string }>('/api/rooms/join', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),

  deleteMessage: (conversationId: string, messageId: string) =>
    jsonFetch<{ ok: boolean; deleted: string }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' }
    ),

  updateMessage: (conversationId: string, messageId: string, content: string) =>
    jsonFetch<{ ok: boolean; message: ChatMessage }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'PATCH', body: JSON.stringify({ content }) }
    ),

  recallSessions: (opts: { query?: string; conversationId?: string; dateHint?: string; excludeConversationId?: string; limit?: number }) =>
    jsonFetch<{
      ok: boolean;
      count: number;
      sessions: Array<{
        conversationId: string;
        title: string;
        precis: string;
        bullets?: string[];
        updatedAt: string;
        matchedMessages: Array<{ id: string; role: string; content: string; createdAt: string }>;
      }>;
    }>('/api/conversations/recall', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  getConversationPrecis: (conversationId: string) =>
    jsonFetch<{ ok: boolean; precis: ConversationSummaryItem & { bullets: string[]; topics: string[]; entities: string[]; openThreads: string[] } }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/precis`
    ),

  getMemoryProfile: () =>
    jsonFetch<{ ok: boolean; lines: string[] }>('/api/memory/profile'),

  consolidateMemory: () =>
    jsonFetch<{ ok: boolean; scanned: number; mergedCount: number; decayedCount: number }>('/api/memory/consolidate', {
      method: 'POST',
    }),

  getDreamLast: () =>
    jsonFetch<{ run: { id: string; ranAt: string; applied?: { memories: number; panels: number; followups: number; briefing: number } } | null }>('/api/memory/dream/last'),

  getDreamRuns: (limit = 5) =>
    jsonFetch<{ runs: { id: string; ranAt: string; trigger?: string; applied?: { memories?: number; panels?: number; followups?: number; briefing?: number } }[] }>(`/api/memory/dream/runs?limit=${limit}`),

  runDreamNow: () =>
    jsonFetch<{ summary: string; consolidatedCount: number; candidatesCreated: number; briefingEnqueued?: number }>('/api/memory/dream', {
      method: 'POST',
    }),

  getAutonomySettings: () =>
    jsonFetch<{ settings: { dream: { enabled: boolean }; vibeEnabled: boolean; backgroundBudgetCredits: number } }>('/api/autonomy/settings'),

  getVibeProfileSnapshot: () =>
    jsonFetch<{
      enabled: boolean;
      sampleCount: number;
      confidence: number;
      traits: { key: string; label: string; level: string }[];
      snippetChars: number;
    }>('/api/vibe-profile'),

  updateAutonomySettings: (patch: { dream?: { enabled?: boolean }; vibeEnabled?: boolean }) =>
    jsonFetch<{ settings: { dream: { enabled: boolean }; vibeEnabled: boolean } }>('/api/autonomy/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  getNotifications: (limit = 30) =>
    jsonFetch<{ notifications: unknown[]; unread: number }>(`/api/notifications?limit=${limit}`),

  markNotificationsRead: () => jsonFetch<{ updated: number }>('/api/notifications/read', { method: 'POST' }),

  getNotificationPrefs: () =>
    jsonFetch<{ prefs: { sound: boolean; system: boolean; browser: boolean } }>('/api/notifications/prefs'),

  updateNotificationPrefs: (prefs: { sound?: boolean; system?: boolean; browser?: boolean }) =>
    jsonFetch<{ prefs: { sound: boolean; system: boolean; browser: boolean } }>('/api/notifications/prefs', {
      method: 'PUT',
      body: JSON.stringify(prefs),
    }),

  testNotification: () =>
    jsonFetch<{ ok: boolean; soundPlayed: boolean; sent: boolean; soundFile: string; reason?: string }>('/api/notifications/test', { method: 'POST', body: JSON.stringify({}) }),

  searchMemory: (query: string, limit = 8) =>
    jsonFetch<{
      ok: boolean;
      query: string;
      memories: Array<{ id: string; content: string; kind?: string; scope: string; importance: number; score: number }>;
    }>(`/api/memory/relevant?q=${encodeURIComponent(query)}&limit=${limit}`),

  sendMessage: (
    conversationId: string,
    payload: { content: string; replyToMessageId?: string; attachments?: ChatMessage['attachments']; projectId?: string; mode?: SendMessageMode; workflowId?: string },
    signal?: AbortSignal
  ) =>
    jsonFetch<{ userMessage: ChatMessage; taskRun?: TaskRun }>(`/api/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    }),

  listTaskRuns: (conversationId: string, signal?: AbortSignal) =>
    jsonFetch<{ runs: TaskRun[] }>(`/api/conversations/${encodeURIComponent(conversationId)}/task-runs`, { signal }),

  cancelTaskRun: (conversationId: string, runId: string) =>
    jsonFetch<{ run: TaskRun }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/task-runs/${encodeURIComponent(runId)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  resumeTaskRun: (conversationId: string, runId: string) =>
    jsonFetch<{ run: TaskRun; userMessage?: ChatMessage }>(
      `/api/conversations/${encodeURIComponent(conversationId)}/task-runs/${encodeURIComponent(runId)}/resume`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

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

  getHomeCards: (lat?: number, lon?: number, place?: string, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ widgetRuntimeVersion: '3.1.0' });
    if (lat != null && lon != null) {
      qs.set('lat', String(lat));
      qs.set('lon', String(lon));
    }
    if (place) qs.set('place', place);
    return jsonFetch<HomeCardsResponse>(`/api/home/cards?${qs.toString()}`, { signal });
  },

  triggerHomeCardAction: (id: string, body: { prompt?: string; task?: string; conversationId?: string }) =>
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

  search: (q: string, signal?: AbortSignal) =>
    jsonFetch<{
      topHit: { kind: 'link' | 'message'; title: string; subtitle?: string; url?: string; image?: string; messageId: string } | null;
      links: { title: string; subtitle?: string; url: string; domain: string; image?: string; messageId: string; conversationId: string }[];
      messages: ChatMessage[];
      projects: ProjectItem[];
    }>(`/api/search?q=${encodeURIComponent(q)}`, { signal }),

  getProjects: (signal?: AbortSignal) => jsonFetch<{ projects: ProjectItem[] }>('/api/projects', { signal }),
  getProject: (id: string, signal?: AbortSignal) =>
    jsonFetch<{ project: ProjectItem; messages: ChatMessage[] }>(`/api/projects/${encodeURIComponent(id)}`, { signal }),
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
    return formFetch<NonNullable<ChatMessage['attachments']>[number]>('/api/files/upload', fd);
  },

  updatePreferences: (patch: Partial<UserPreferences>) =>
    jsonFetch<UserPreferences>('/api/preferences', { method: 'PATCH', body: JSON.stringify(patch) })
      .then(normalizeBackdrop),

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
    jsonFetch<{ task: ScheduledTaskItem; suppressed: boolean; message?: ChatMessage }>(
      `/api/scheduled-tasks/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: JSON.stringify({}) }
    ),

  toggleConnector: (id: string, connected: boolean, accountLabel?: string) =>
    jsonFetch<{ connector: ConnectorItem; spotify?: SpotifyStatus }>(`/api/connectors/${encodeURIComponent(id)}/toggle`, {
      method: 'POST',
      body: JSON.stringify({ connected, accountLabel }),
    }),

  getSpotifyStatus: () => jsonFetch<SpotifyStatus>('/api/spotify/status'),

  connectSpotify: () =>
    jsonFetch<SpotifyStatus>('/api/spotify/connect', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  disconnectSpotify: () =>
    jsonFetch<SpotifyStatus>('/api/spotify/disconnect', {
      method: 'POST',
      body: JSON.stringify({}),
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

  getMarkEngineStatus: () => jsonFetch<MarkCoreStatus>('/api/mark-core/status'),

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

  markBrowserTab: (action: 'create' | 'select' | 'close', tabId?: string) =>
    jsonFetch<{ ok: boolean }>('/api/agent-browser/tabs', {
      method: 'POST', body: JSON.stringify({ action, tabId }),
    }),

  resumeMarkBrowser: (tabId: string) =>
    jsonFetch<{ ok: boolean }>('/api/agent-browser/resume', {
      method: 'POST', body: JSON.stringify({ tabId }),
    }),

  getAgentBrowserStatus: () => jsonFetch<AgentBrowserStatus>('/api/browser/status'),

  getAgentBrowserPreview: (launch = false) => {
    if (launch) return jsonFetch<AgentBrowserPreview>('/api/browser/preview?launch=1', { timeoutMs: PREVIEW_TIMEOUT_MS });
    previewInFlight ??= jsonFetch<AgentBrowserPreview>('/api/browser/preview', { timeoutMs: PREVIEW_TIMEOUT_MS })
      .finally(() => { previewInFlight = undefined; });
    return previewInFlight;
  },

  agentBrowserGoto: (url: string, source: 'agent' | 'user' = 'user') =>
    jsonFetch<{ ok: boolean; url?: string; error?: string }>('/api/browser/goto', {
      method: 'POST',
      body: JSON.stringify({ url, source }),
    }),

  agentBrowserInput: (input: AgentBrowserInput & { source?: 'agent' | 'user' }) =>
    jsonFetch<{ ok: boolean; error?: string }>('/api/browser/input', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  getComputerUseStatus: () => jsonFetch<ComputerUseStatus>('/api/computer-use/status'),

  getCuaStatus: () => jsonFetch<CuaStatus>('/api/cua/status'),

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
    return formFetch<TranscribeAudioResult>('/api/transcribe', fd);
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

  listWorkflows: (params?: ListWorkflowsParams) => {
    const qs = new URLSearchParams();
    if (params?.q) qs.set('q', params.q);
    if (params?.limit != null) qs.set('limit', String(params.limit));
    if (params?.offset != null) qs.set('offset', String(params.offset));
    const suffix = qs.toString();
    return jsonFetch<{ workflows: LearnedWorkflow[]; total: number }>(suffix ? '/api/workflows?' + suffix : '/api/workflows');
  },

  createWorkflow: (payload: CreateWorkflowPayload) =>
    jsonFetch<{ workflow: LearnedWorkflow }>('/api/workflows', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateWorkflow: (id: string, payload: UpdateWorkflowPayload) =>
    jsonFetch<{ workflow: LearnedWorkflow }>('/api/workflows/' + encodeURIComponent(id), {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteWorkflow: (id: string) =>
    jsonFetch<{ deleted: boolean }>('/api/workflows/' + encodeURIComponent(id), { method: 'DELETE' }),

  startLearnRecording: () =>
    jsonFetch<{ state: LearnRecordingState }>('/api/learn/recording/start', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  getLearnRecordingStatus: () =>
    jsonFetch<{ state: LearnRecordingState }>('/api/learn/recording/status'),

  stopLearnRecording: () =>
    jsonFetch<StopLearnRecordingResult>('/api/learn/recording/stop', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  cancelLearnRecording: () =>
    jsonFetch<{ state: LearnRecordingState }>('/api/learn/recording/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  addLearnRecordingNote: (note: string) =>
    jsonFetch<{ state: LearnRecordingState }>('/api/learn/recording/note', {
      method: 'POST',
      body: JSON.stringify({ note }),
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

  getCustomProviderStatus: () =>
    jsonFetch<{
      ok: boolean;
      activeProvider: string;
      name: string;
      slug: string;
      baseUrl: string;
      model: string;
      keyEnv: string;
      keyConfigured: boolean;
      keySource: string;
    }>('/api/custom-provider/status'),

  testCustomProvider: (message?: string) =>
    jsonFetch<{
      ok: boolean;
      provider: string;
      slug: string;
      baseUrl: string;
      model: string;
      modelUsed: string;
      keySource: string;
      reply: string;
    }>('/api/custom-provider/test', {
      method: 'POST',
      body: JSON.stringify({ message: message || 'Reply with exactly: Mark custom provider OK' }),
    }),
};
