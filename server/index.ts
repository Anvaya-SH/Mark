import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import multer from 'multer';
import type {
  ApprovalKind,
  ChatMessage,
  ConversationSnapshot,
  FsDirEntry,
  HomeCard,
  ProactivityCardPayload,
  ProjectItem,
  ScheduledTaskItem,
} from '../shared/types.ts';
import {
  createConversation,
  db,
  deleteHomeCard,
  deleteMemory,
  deleteSpecialty,
  deleteVaultSecret,
  getBilling,
  getConnectors,
  getHomeCards,
  getSessionPrecis,
  getMemories,
  getMessageById,
  getMessages,
  getPreferences,
  getProject,
  getProjects,
  getScheduledTasks,
  getSpecialty,
  getWallet,
  listApprovalRequests,
  listComputerUseLogs,
  listConversations,
  listHandoffRuns,
  listMailMessages,
  listPhoneCalls,
  listSpecialties,
  listVaultSecrets,
  deleteConversation,
  deleteMessage,
  recallSessionMessages,
  renameConversation,
  refreshConversationPrecisSync,
  rowToMessage,
  saveHomeCard,
  saveMemory,
  saveMessage,
  saveProject,
  saveScheduledTask,
  saveSpecialty,
  toggleConnector,
  updateBilling,
  updateHomeCardWidgetState,
  updateMessageContent,
  updatePreferences,
  updateWallet,
  withTransaction,
} from './db.ts';
import { getMarkContext, getMarkPage, markBrowserStatus, selectMarkPage } from './markBrowser.ts';
import { resumeMarkPage } from './markHandoff.ts';
import { repairSchedule, scheduledTaskInput } from './schedule.ts';
import { orderAmountCents } from '../shared/order.ts';
import { sseBroker } from './sse.ts';
import { connectSpotify, disconnectSpotify, getSpotifyStatus, parseSpotifyChatAction } from './spotify.ts';
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  listWorkflows,
  resolveWorkflowExecution,
  updateWorkflow,
  WorkflowValidationError,
} from './workflows.ts';

export { runSpotifyAction } from './spotify.ts';
import { MARK_CONTRACT } from './mark.ts';
import { decideToolFree, getLiveRun, runAgentTurn } from './agent.ts';
import {
  buildTaskResumePrompt,
  createResumedTaskRun,
  createTaskRun,
  deriveCuaTaskForRun,
  executeTaskRun,
  finalizeTaskRun,
  getActiveTaskRun,
  getTaskRun,
  listTaskRuns,
  requestTaskCancel,
  TaskRunConflictError,
  TASK_RUN_RESUMABLE_STATUSES,
} from './taskRuns.ts';
import {
  abortAllCuaSessions,
  cuaGateState,
  evaluateCuaGate,
  executeCuaAction,
  getCuaStatus,
  isSensitiveWriteAllowed,
} from './cuaSession.ts';
import {
  captureAgentBrowserPreview,
  dispatchAgentBrowserInput,
  agentBrowserGoto,
  getAgentBrowserStatus,
  markAgentBrowserActivity,
  ensureAgentBrowserOnBoot,
  agentCursorClick,
  agentCursorType,
  syncAgentBrowserFromZen,
} from './agentBrowser.ts';
import { callCustomProviderChat, CustomProviderError, customProviderStatus, resolveCustomProvider } from './customProvider.ts';
import {
  createHomePanelLive,
  listHomePanels,
  removeHomePanelLive,
  updateHomePanelLive,
} from './homePanels.ts';
import { executeHandoffBatch, executeParallelHandoff } from './handoff.ts';
import { registerProactiveActions } from './proactiveActions.ts';
import { createKvPacedStore, registerPacedFollowUps, runDuePacedFollowUps, type PacedStore } from './pacedFollowUps.ts';
import { registerDreamRuns } from './dreamStore.ts';
import { registerNotifications } from './notifications.ts';
import { dreamRunStore, notificationStore, registerAutonomyRoutes, runAutonomyTick, runDreamNow } from './autonomyStores.ts';
import { buildVibePromptFragment, getVibeProfileSnapshot, registerVibeHook } from './vibeHook.ts';
import { stalenessDecision, nextRunFor, describeSkip, type ScheduleTaskKind } from './schedulePolicy.ts';
import { registerTextChannel } from './textChannel.ts';
import { registerSpendingWatch } from './spendingWatch.ts';
import { registerUsageMeter } from './usageMeter.ts';
import { createLifecycleService, registerConversationLifecycle, type LifecycleStore } from './conversationLifecycle.ts';
import {
  createMailDraft,
  dispatchMailMessage,
  endMarkCall,
  initiateMarkCall,
  runMemoryDream,
  runScheduledTaskWithSilence,
  ScheduleBusyError,
  runWideResearch,
} from './markCapabilities.ts';
import {
  listVaultHandlesForModel,
  requestApprovalGate,
  resolveMarkApproval,
  storeVaultSecret,
} from './vault.ts';
import { getVaultKeyStorageInfo, migrateVaultKeyToKeychain } from './vaultCrypto.ts';
import {
  getZenBridgeStatus,
  handleExtensionResponse,
  installZenNativeMessagingHost,
  sendZenCommand,
  startZenBridgeSocketServer,
} from './zenBridge.ts';
import {
  closeAllTerminalSessions,
  closeHostTerminalSessions,
  closeTerminalSession,
  createTerminalSession,
  execInTerminalSession,
  getTerminalSession,
  listTerminalSessions,
  resizeTerminalSession,
  signalTerminalSession,
  writeTerminalInput,
  type TerminalSandboxMode,
} from './terminalPty.ts';
import { fetchLiveWeather, unfurlUrl, validateWidgetTsx } from './tools.ts';
import {
  completeMarkCoreOAuth,
  ensureMarkCoreRunning,
  getMarkCoreOAuthStatus,
  getMarkCoreBaseUrl,
  getMarkCoreStatus,
  importMarkCoreOAuth,
  logoutMarkCoreOAuth,
  startMarkCoreOAuth,
  syncMarkSpecialty,
} from './markCoreClient.ts';
import { consolidateMemories, containsSensitiveMemory, extractDailyMemories } from './memoryEngine.ts';
import { buildAgentMemoryContext, profileLines, searchMemories } from './memoryContext.ts';
import {
  captureMicroVmScreenshot,
  execInMicroVm,
  getMicroVmStatus,
  startMicroVm,
  stopMicroVm,
} from './microvm.ts';
import {
  routesToMark,
  isComputerUseAborted,
  useMarkBrowser,
  abortComputerUse,
  attachBrowserCdp,
  blindFillVaultTarget,
  getBrowserStatus,
  getComputerUseStatus,
  launchConnectedBrowser,
  resetComputerUseAbort,
  runBrowserAction,
  runComputerUseAction,
} from './computerUse.ts';

const PORT = Number(process.env.PORT || 3100);
const UPLOAD_DIR = path.resolve(process.cwd(), 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    // Cap the on-disk name (preserve a short extension): an over-long
    // client filename would otherwise fail with ENAMETOOLONG (500).
    let safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (safe.length > 120) {
      const ext = safe.match(/\.[a-zA-Z0-9]{1,10}$/)?.[0] ?? '';
      safe = safe.slice(0, 120 - ext.length) + ext;
    }
    cb(null, `${Date.now()}-${safe || 'file'}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 15 * 1024 * 1024, files: 1, fields: 4, fieldSize: 64 * 1024, parts: 8 },
});
const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1, fields: 4, fieldSize: 64 * 1024, parts: 8 },
});

export const app = express();
app.use(cors());
// strict:false so primitive JSON roots reach the object-body guard below and
// get a precise 400 invalid_body instead of a generic parse failure.
app.use(express.json({ limit: '5mb', strict: false }));

function errorCodeForStatus(status: number): string {
  switch (status) {
    case 400: return 'invalid_request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not_found';
    case 409: return 'conflict';
    case 413: return 'payload_too_large';
    case 422: return 'unprocessable';
    case 429: return 'rate_limited';
    case 502: return 'bad_gateway';
    case 503: return 'service_unavailable';
    default: return status >= 500 ? 'internal_error' : 'request_error';
  }
}

// Consistent JSON error shape: every >=400 JSON response gains ok:false and a
// stable code (routes that already set them keep theirs untouched).
app.use((_req, res, next) => {
  const originalJson = res.json.bind(res) as (body: unknown) => Response;
  (res as unknown as { json: (body: unknown) => Response }).json = (body: unknown) => {
    if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body)) {
      const record = body as Record<string, unknown>;
      const normalized: Record<string, unknown> = { ok: false, ...record };
      if (!('code' in normalized)) normalized.code = errorCodeForStatus(res.statusCode);
      return originalJson(normalized);
    }
    return originalJson(body);
  };
  next();
});

// Every mutating JSON route expects an object body. Explicit null/array/
// primitive roots are client errors (400), never handler crashes (500).
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) { next(); return; }
  const body = (req as { body?: unknown }).body;
  if (body === undefined) {
    (req as { body: unknown }).body = {};
    next();
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ ok: false, error: 'Request body must be a JSON object.', code: 'invalid_body' });
    return;
  }
  next();
});

// Mark-capture backend slices (docs/mark-full-implementation-audit.md):
// proactive Action Buttons, paced follow-ups, text channel, spending watch,
// usage metering, and conversation lifecycle (archive/unread/feedback/rooms).
const kvGet = (key: string): any => {
  const row = db.prepare('SELECT valueJson FROM kv_store WHERE key = ?').get(key) as { valueJson: string } | undefined;
  return row ? JSON.parse(row.valueJson) : null;
};
const kvSet = (key: string, value: unknown): void => {
  db.prepare('INSERT INTO kv_store (key, valueJson) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson').run(key, JSON.stringify(value));
};
const pacedStore: PacedStore = createKvPacedStore({ get: kvGet, set: kvSet });
registerPacedFollowUps(app, { store: pacedStore });
registerDreamRuns(app, { store: dreamRunStore });
registerNotifications(app, { store: notificationStore, prefsKv: { get: kvGet, set: kvSet } });
registerAutonomyRoutes(app, { sensitiveWriteAllowed });
registerVibeHook();
registerProactiveActions(app, { decide: (prompt) => decideToolFree(prompt) });
registerSpendingWatch(app);
registerUsageMeter(app);
registerTextChannel(app, {
  runTurn: runAgentTurn,
  saveUserMessage: saveMessage,
  findOrCreateConversation: ({ from }) => {
    const routes: Record<string, string> = kvGet('textChannelRoutes') ?? {};
    if (!routes[from]) {
      routes[from] = createConversation({ title: `Text ${from}` }).id;
      kvSet('textChannelRoutes', routes);
    }
    return routes[from];
  },
});
const lifecycleStore: LifecycleStore = {
  archive(id, archived) {
    const s = kvGet('lifecycleState') ?? { archived: [] as string[], unread: [] as string[] };
    s.archived = archived ? [...new Set([...s.archived, id])] : s.archived.filter((x: string) => x !== id);
    kvSet('lifecycleState', s);
  },
  isArchived(id) { return ((kvGet('lifecycleState')?.archived ?? []) as string[]).includes(id); },
  setUnread(id, unread) {
    const s = kvGet('lifecycleState') ?? { archived: [] as string[], unread: [] as string[] };
    s.unread = unread ? [...new Set([...s.unread, id])] : s.unread.filter((x: string) => x !== id);
    kvSet('lifecycleState', s);
  },
  isUnread(id) { return ((kvGet('lifecycleState')?.unread ?? []) as string[]).includes(id); },
  listState() {
    const s = kvGet('lifecycleState') ?? { archived: [] as string[], unread: [] as string[] };
    return [...new Set([...s.archived, ...s.unread])].map((id: string) => ({
      conversationId: id, archived: s.archived.includes(id), unread: s.unread.includes(id),
    }));
  },
  forget(id) {
    const s = kvGet('lifecycleState') ?? { archived: [] as string[], unread: [] as string[] };
    s.archived = s.archived.filter((x: string) => x !== id);
    s.unread = s.unread.filter((x: string) => x !== id);
    kvSet('lifecycleState', s);
  },
};
const lifecycleService = createLifecycleService({
  lifecycleStore,
  persistFlag: (name, on) => kvSet(`lifecycle_flag:${name}`, on),
  initialFlags: {
    browser_recording_mode: kvGet('lifecycle_flag:browser_recording_mode') ?? undefined,
    training_consent: kvGet('lifecycle_flag:training_consent') ?? undefined,
    ai_disclaimer_everywhere: kvGet('lifecycle_flag:ai_disclaimer_everywhere') ?? undefined,
    rooms: kvGet('lifecycle_flag:rooms') ?? undefined,
  },
});
registerConversationLifecycle(app, lifecycleService);
app.use('/uploads', express.static(UPLOAD_DIR));

const CREATE_EXAMPLES = {
  title: 'Create a new panel',
  examples: [
    { text: 'Monitor GitHub repos & CI build status', icons: ['GitHub'] },
    { text: 'Track my weekly deep work focus streak', icons: ['Mark'] },
    { text: 'Live Hacker News front-page stories panel', icons: ['HackerNews'] },
    { text: 'Track my package deliveries in real time', icons: ['Amazon', 'UPS'] },
  ],
};

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'mark-api', timestamp: new Date().toISOString(), autonomy: { lastDreamAt: dreamRunStore.latest()?.ranAt ?? null, notificationsUnread: notificationStore.unreadCount() } });
});

const execFileAsync = promisify(execFile);
let agyCache: { ts: number; authenticated: boolean; models: { id: string; label: string }[] } | null = null;

app.get('/api/antigravity/status', async (_req, res) => {
  let oauthStatus: Record<string, unknown> = { connected: false, method: 'omniroute-antigravity-oauth' };
  if (process.env.MARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    try {
      oauthStatus = await getMarkCoreOAuthStatus();
    } catch {
      // keep default disconnected
    }
  }
  if (agyCache && Date.now() - agyCache.ts < 60_000) {
    res.json({
      ...agyCache,
      authenticated: Boolean(agyCache.authenticated || oauthStatus.connected),
      oauth: oauthStatus,
    });
    return;
  }
  try {
    const { stdout } = await execFileAsync('agy', ['models'], { timeout: 12000 });
    const rankOf = (id: string) => {
      if (id.endsWith('-low')) return 0;
      if (id.endsWith('-medium')) return 1;
      if (id.endsWith('-high')) return 2;
      if (id.endsWith('-xhigh')) return 3;
      return 4;
    };
    const labelHint = (id: string, base: string) => {
      if (id.endsWith('-low') && !/fast/i.test(base)) return base.replace('(Low)', '(Low · Fast)');
      if (id.endsWith('-medium') && !/balanced/i.test(base)) return base.replace('(Medium)', '(Medium · Balanced)');
      if (id.endsWith('-high') && !/deep/i.test(base)) return base.replace('(High)', '(High · Deep)');
      return base;
    };
    const models = stdout
      .split('\n')
      .map((line) => line.replace(/\r/g, '').trim())
      .filter((line) => /^gemini-|^claude-|^gpt-|^o\d/.test(line))
      .map((line) => {
        const [id, ...rest] = line.split(/\t+|\s{2,}/);
        const cleanId = id.trim();
        return { id: cleanId, label: labelHint(cleanId, (rest.join(' ') || cleanId).trim()) };
      })
      .sort((a, b) => rankOf(a.id) - rankOf(b.id));
    agyCache = { ts: Date.now(), authenticated: models.length > 0, models };
    res.json({
      ...agyCache,
      authenticated: Boolean(agyCache.authenticated || oauthStatus.connected),
      oauth: oauthStatus,
    });
  } catch {
    res.json({
      ts: Date.now(),
      authenticated: Boolean(oauthStatus.connected),
      models: [],
      oauth: oauthStatus,
    });
  }
});

// Custom provider (OpenAI-compatible, e.g. TokenHarbor via Mark agent config)
app.get('/api/custom-provider/status', (_req, res) => {
  try {
    res.json(customProviderStatus(getPreferences()));
  } catch {
    // Corrupt/legacy stored config (non-string fields) must not 500 here:
    // report a plain unconfigured status (never echoes the bad value).
    res.json({
      ok: false,
      activeProvider: null,
      name: 'Custom',
      slug: 'custom',
      baseUrl: '',
      model: '',
      keyEnv: '',
      keyConfigured: false,
      keySource: 'missing',
    });
  }
});

app.post('/api/custom-provider/test', async (req, res) => {
  const rawMessage = (req.body as { message?: unknown } | undefined)?.message;
  if (rawMessage !== undefined && typeof rawMessage !== 'string') {
    res.status(400).json({ ok: false, error: 'message must be a string.', code: 'invalid_request' });
    return;
  }
  try {
    const message = (rawMessage || 'Reply with exactly: Mark custom provider OK').slice(0, 500);
    const resolved = resolveCustomProvider(getPreferences());
    const reply = await callCustomProviderChat({
      resolved,
      messages: [{ role: 'user', content: message }],
      maxTokens: 120,
      timeoutMs: 60000,
    });
    res.json({
      ok: true,
      provider: resolved.name,
      slug: resolved.slug,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      modelUsed: reply.modelUsed,
      keySource: resolved.keySource,
      reply: reply.content.slice(0, 500),
    });
  } catch (err) {
    if (err instanceof CustomProviderError) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
      res.status(status).json({
        ok: false,
        error: err.message,
        kind: err.kind,
        status: err.status ?? null,
        retryable: err.retryable,
        providerCode: err.providerCode ?? null,
      });
      return;
    }
    // Untyped failures (e.g. corrupt stored config throwing in resolve)
    // get a generic 502 — the typed CustomProviderError path above keeps
    // its redacted detail, but raw TypeError text must never echo.
    res.status(502).json({ ok: false, error: 'Custom provider test failed. Check the provider configuration and try again.' });
  }
});

// OmniRoute-method Google Antigravity OAuth routes (proxied to Mark Core)
app.get('/api/auth/antigravity/status', async (_req, res) => {
  try {
    const status = await getMarkCoreOAuthStatus();
    res.json(status);
  } catch (err) {
    res.json({
      connected: false,
      method: 'omniroute-antigravity-oauth',
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/auth/antigravity/start', async (req, res) => {
  try {
    const host = req.get('host') || `127.0.0.1:${PORT}`;
    const proto = req.protocol || 'http';
    const bodyRedirectUri = (req.body as { redirectUri?: unknown })?.redirectUri;
    if (bodyRedirectUri !== undefined && typeof bodyRedirectUri !== 'string') {
      res.status(400).json({ ok: false, error: 'redirectUri must be a string.' });
      return;
    }
    const redirectUri =
      bodyRedirectUri ||
      `${proto}://${host}/api/auth/antigravity/callback`;
    const result = await startMarkCoreOAuth(redirectUri);
    res.json(result);
  } catch {
    res.status(502).json({ ok: false, error: 'Could not start Antigravity sign-in. Mark Core is unavailable.' });
  }
});

app.get('/api/auth/antigravity/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : undefined;
  const errParam = typeof req.query.error === 'string' ? req.query.error : '';
  if (errParam) {
    res.status(400).send(`<h2>Google Antigravity OAuth denied</h2><p>${escapeHtml(errParam)}</p>`);
    return;
  }
  if (!code) {
    res.status(400).send('<h2>Missing OAuth authorization code</h2>');
    return;
  }
  try {
    const host = req.get('host') || `127.0.0.1:${PORT}`;
    const proto = req.protocol || 'http';
    const result = await completeMarkCoreOAuth({
      code,
      state,
      redirectUri: `${proto}://${host}/api/auth/antigravity/callback`,
    });
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: true });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html><body style="font-family:Inter,sans-serif;background:#111;color:#f5f5f7;padding:40px;text-align:center">
      <h2>Google Antigravity OAuth Connected</h2>
      <p>${escapeHtml(String((result as any).email || 'Authenticated'))} · Project: ${escapeHtml(String((result as any).projectId || 'auto-discovered'))}</p>
      <p>You can close this tab and return to Mark.</p>
      <script>setTimeout(() => window.close(), 1200);</script>
    </body></html>`);
  } catch {
    res.status(500).send('<h2>OAuth exchange failed</h2><p>Return to Mark and try connecting again.</p>');
  }
});

app.post('/api/auth/antigravity/import', async (req, res) => {
  const { input, redirectUri } = (req.body || {}) as { input?: string; redirectUri?: string };
  if (typeof input !== 'string' || !input.trim()) {
    res.status(400).json({ ok: false, error: 'Callback URL or refresh token is required' });
    return;
  }
  if (redirectUri !== undefined && typeof redirectUri !== 'string') {
    res.status(400).json({ ok: false, error: 'redirectUri must be a string.' });
    return;
  }
  try {
    const result = await importMarkCoreOAuth(input.trim(), redirectUri);
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: Boolean(result.connected) });
    res.json(result);
  } catch {
    res.status(400).json({ ok: false, error: 'Import failed. Check the callback URL or refresh token and try again.' });
  }
});

app.post('/api/auth/antigravity/logout', async (_req, res) => {
  try {
    const result = await logoutMarkCoreOAuth();
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: false });
    res.json(result);
  } catch {
    res.status(502).json({ ok: false, error: 'Could not sign out of Antigravity. Mark Core is unavailable.' });
  }
});

app.get('/api/widget-styles', (_req, res) => {
  const stylesPath = path.resolve(process.cwd(), 'shared/widget-styles.json');
  res.sendFile(stylesPath);
});

app.get('/api/bootstrap', (_req, res) => {
  res.json({
    preferences: getPreferences(),
    billing: getBilling(),
    wallet: getWallet(),
    projects: getProjects(),
    connectors: getConnectors(),
    scheduledTasks: getScheduledTasks(),
    memories: getMemories(),
  });
});

// Mark feature contract (docs/mark-feature-spec.md, server/mark.ts)
app.get('/api/mark/contract', (_req, res) => {
  res.json(MARK_CONTRACT);
});

app.get('/api/mark/routes', (_req, res) => {
  res.json({ routes: MARK_CONTRACT.routes });
});

app.get('/api/mark/tools', (_req, res) => {
  res.json({ tools: MARK_CONTRACT.toolRegistry });
});

app.get('/api/mark/cards', (_req, res) => {
  res.json({
    presentationKinds: MARK_CONTRACT.presentationKinds,
    homeCardKinds: MARK_CONTRACT.homeCardKinds,
  });
});

app.get('/api/mark/flags', (_req, res) => {
  res.json({ flags: getPreferences().markFlags ?? {} });
});

app.post('/api/mark/flags', (req, res) => {
  const { key, enabled } = req.body as { key?: string; enabled?: boolean };
  if (typeof key !== 'string' || !key.trim() || typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'Expected body { key: string, enabled: boolean }' });
    return;
  }
  const current = getPreferences().markFlags ?? {};
  const updated = updatePreferences({ markFlags: { ...current, [key]: enabled } });
  res.json({ flags: updated.markFlags ?? {} });
});

app.get('/api/mark/plans', (_req, res) => {
  res.json({ plans: MARK_CONTRACT.plans });
});

function sseLastEventId(req: Request): string | undefined {
  const value = req.headers['last-event-id'];
  return typeof value === 'string' && value ? value : undefined;
}

// Snapshot and subscribe in the same synchronous turn so no patch can fall between them.
function conversationSnapshot(conversationId: string): ConversationSnapshot {
  return {
    conversationId,
    messages: getMessages(conversationId),
    liveRun: getLiveRun(conversationId),
    taskRuns: listTaskRuns(conversationId, 50),
  };
}
app.get('/api/sync/conversation', (req, res) => {
  const conversationId = String(req.query.conversationId || 'conv-main');
  sseBroker.subscribe(`conv:${conversationId}`, res, {
    event: 'snapshot',
    data: conversationSnapshot(conversationId),
  }, sseLastEventId(req));
});

app.get('/api/sync/poll', (req, res) => {
  const conversationId = String(req.query.conversationId || 'conv-main');
  res.json(conversationSnapshot(conversationId));
});

app.get('/api/user/events', (req, res) => {
  sseBroker.subscribe('user:events', res, {
    event: 'ready',
    data: { ts: new Date().toISOString() },
  }, sseLastEventId(req));
});

app.get('/api/user/events/poll', (_req, res) => {
  res.json({ ok: true, ts: new Date().toISOString() });
});

// Conversations, Précis Index & Individual Session Recall
app.get('/api/conversations', (req, res) => {
  const includeProjects = req.query.includeProjects === '1' || req.query.includeProjects === 'true';
  const archivedIds = new Set(lifecycleService.listArchived());
  res.json({
    conversations: listConversations(includeProjects).map((c) => ({
      ...c,
      archived: archivedIds.has(c.id),
    })),
  });
});

app.post('/api/conversations', (req, res) => {
  const { id, title, projectId } = (req.body || {}) as {
    id?: string;
    title?: string;
    projectId?: string | null;
  };
  if ((id != null && typeof id !== 'string') || (title != null && typeof title !== 'string') ||
      (projectId != null && typeof projectId !== 'string')) {
    res.status(400).json({ ok: false, error: 'Conversation id, title and projectId must be strings.' });
    return;
  }
  const conv = createConversation({ id, title, projectId });
  sseBroker.broadcastUserEvent('conversations_updated', { conversation: conv });
  res.status(201).json({ conversation: conv });
});

app.patch('/api/conversations/:id', (req, res) => {
  const title = req.body?.title;
  if (typeof title !== 'string' || !title.trim()) {
    res.status(400).json({ ok: false, error: 'A non-empty title is required' });
    return;
  }
  const conversation = renameConversation(req.params.id, title.trim());
  if (!conversation) {
    res.status(404).json({ ok: false, error: 'Conversation not found' });
    return;
  }
  sseBroker.broadcastUserEvent('conversations_updated', { conversation });
  res.json({ ok: true, conversation });
});

app.delete('/api/conversations/:id', (req, res) => {
  const id = req.params.id;
  if (!deleteConversation(id)) {
    res.status(404).json({ ok: false, error: 'Conversation not found' });
    return;
  }
  try { lifecycleService.forgetConversation(id); } catch { /* lifecycle is best-effort on delete */ }
  sseBroker.emit(`conv:${id}`, 'conversation_deleted', { conversationId: id });
  sseBroker.broadcastUserEvent('conversations_updated', { conversationId: id, deleted: true });
  res.json({ ok: true, deleted: id });
});

app.patch('/api/conversations/:id/messages/:msgId', (req, res) => {
  const content = req.body?.content;
  if (typeof content !== 'string' || !content.trim()) {
    res.status(400).json({ ok: false, error: 'A non-empty message is required' });
    return;
  }
  if (content.length > 20000) {
    res.status(400).json({ ok: false, error: 'Message is too long' });
    return;
  }
  const message = updateMessageContent(req.params.id, req.params.msgId, content.trim());
  if (!message) {
    res.status(404).json({ ok: false, error: 'Editable message not found' });
    return;
  }
  sseBroker.emit(`conv:${req.params.id}`, 'message_updated', message);
  sseBroker.broadcastUserEvent('conversations_updated', { conversation: listConversations().find((c) => c.id === req.params.id) });
  res.json({ ok: true, message });
});

app.delete('/api/conversations/:id/messages/:msgId', (req, res) => {
  const existing = getMessageById(req.params.msgId);
  if (!existing || existing.conversationId !== req.params.id) {
    res.status(404).json({ ok: false, error: 'Message not found' });
    return;
  }
  deleteMessage(req.params.msgId);
  sseBroker.emit(`conv:${req.params.id}`, 'message_deleted', { id: req.params.msgId, conversationId: req.params.id });
  sseBroker.broadcastUserEvent('conversations_updated', { conversation: listConversations().find((c) => c.id === req.params.id) });
  res.json({ ok: true, deleted: req.params.msgId });
});

app.post('/api/conversations/recall', (req, res) => {
  const { query, conversationId, dateHint, excludeConversationId, limit } = (req.body || {}) as {
    query?: string;
    conversationId?: string;
    dateHint?: string;
    excludeConversationId?: string;
    limit?: number;
  };
  if ((query != null && typeof query !== 'string') ||
      (conversationId != null && typeof conversationId !== 'string') ||
      (dateHint != null && typeof dateHint !== 'string') ||
      (excludeConversationId != null && typeof excludeConversationId !== 'string') ||
      (limit != null && (typeof limit !== 'number' || !Number.isFinite(limit)))) {
    res.status(400).json({ ok: false, error: 'Invalid recall request.' });
    return;
  }
  const sessions = recallSessionMessages({
    query,
    conversationId,
    dateHint,
    excludeConversationId,
    limit,
  });
  res.json({ ok: true, count: sessions.length, sessions });
});

app.post('/api/conversations/:id/compress', (req, res) => {
  refreshConversationPrecisSync(req.params.id);
  const conv = listConversations(true).find((c) => c.id === req.params.id);
  if (!conv) {
    res.status(404).json({ ok: false, error: 'Conversation not found' });
    return;
  }
  res.json({ ok: true, conversation: conv });
});

// Messages & Agent execution
app.get('/api/conversations/:id/messages', (req, res) => {
  res.json({ messages: getMessages(req.params.id) });
});

function sensitiveWriteAllowed(req: Request): boolean {
  return isSensitiveWriteAllowed({ headers: req.headers, remoteAddress: req.socket?.remoteAddress });
}

function denySensitiveWrite(res: Response): void {
  res.status(403).json({
    error: 'Refused: sensitive changes require a loopback, same-origin request context.',
    code: 'sensitive_write_forbidden',
  });
}

/** Cross-site browser reads of workflow/recording state are refused outright. */
function crossSiteReadBlocked(req: Request): boolean {
  const value = req.headers['sec-fetch-site'];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim().toLowerCase() === 'cross-site';
}

function denyCrossSiteRead(res: Response): void {
  res.status(403).json({
    error: 'Refused: cross-site reads are not allowed.',
    code: 'sensitive_write_forbidden',
  });
}

function taskBlocksSend(conversationId: string, res: Response): boolean {
  const taskRun = getActiveTaskRun(conversationId);
  if (!taskRun) return false;
  res.status(409).json({
    ok: false,
    conversationId,
    error: 'A task is already running in this conversation. Stop it or wait for it to finish before sending another message.',
    code: 'task_run_active',
    taskRun,
  });
  return true;
}

// ---------------------------------------------------------------------------
// Learned workflows (/learn) + recording routes
// ---------------------------------------------------------------------------

interface LearnRecorderRoutesModule {
  startLearnRecording: (opts?: { tabId?: string }) => Promise<unknown>;
  getLearnRecordingStatus: () => unknown;
  stopLearnRecording: () => Promise<{ state: unknown; steps: unknown; suggestedInstructions: string }>;
  cancelLearnRecording: () => unknown;
  addLearnRecordingNote: (note: string) => unknown;
}

async function loadLearnRecorderRoutes(): Promise<LearnRecorderRoutesModule | null> {
  try {
    // Sibling module (server/learnRecorder.ts) written in parallel; dynamic
    // import keeps this server loadable before it lands and mockable in tests.
    // @ts-ignore - sibling module may not exist yet
    const mod = (await import('./learnRecorder.ts')) as LearnRecorderRoutesModule;
    return mod && typeof mod.getLearnRecordingStatus === 'function' ? mod : null;
  } catch {
    return null;
  }
}

function learnRecorderUnavailable(res: Response): void {
  res.status(503).json({ ok: false, error: 'Learn recording is unavailable.', code: 'learn_recorder_unavailable' });
}

app.get('/api/workflows', (req, res) => {
  if (crossSiteReadBlocked(req)) { denyCrossSiteRead(res); return; }
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  const limit = Number(req.query.limit);
  const offset = Number(req.query.offset);
  const result = listWorkflows({
    q,
    limit: Number.isFinite(limit) && limit > 0 ? limit : undefined,
    offset: Number.isFinite(offset) && offset >= 0 ? offset : undefined,
  });
  res.json({ ok: true, workflows: result.workflows, total: result.total, limit: result.limit, offset: result.offset });
});

function workflowBody(req: Request): Record<string, unknown> {
  const body = (req.body ?? {}) as Record<string, unknown>;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
}

function isPlainRecord(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumberArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

function isPlainRecordArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => isPlainRecord(item));
}

function stringFieldsValid(body: Record<string, unknown>, fields: string[]): boolean {
  return fields.every((field) => body[field] === undefined || typeof body[field] === 'string');
}

/** Handoff actions must be plain objects (optionally one composite wrapper);
 * a null/primitive action crashes the executor's expansion with a 500. */
function validHandoffActions(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((action) => {
    if (!isPlainRecord(action)) return false;
    if ('composite' in action) {
      const composite = (action as { composite?: unknown }).composite;
      return isPlainRecord(composite) && isPlainRecordArray((composite as { steps?: unknown }).steps);
    }
    return true;
  });
}

app.post('/api/workflows', (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  try {
    const body = workflowBody(req);
    const workflow = createWorkflow({
      name: typeof body.name === 'string' ? body.name : '',
      slug: typeof body.slug === 'string' ? body.slug : undefined,
      aliases: Array.isArray(body.aliases) ? (body.aliases as string[]) : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
      source: body.source as never,
      instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
      steps: Array.isArray(body.steps) ? (body.steps as never) : undefined,
      parameters: Array.isArray(body.parameters) ? (body.parameters as string[]) : undefined,
      id: typeof body.id === 'string' ? body.id : undefined,
    });
    res.status(201).json({ ok: true, workflow });
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      res.status(400).json({ ok: false, error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Could not save workflow.' });
  }
});

app.patch('/api/workflows/:id', (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  try {
    const body = workflowBody(req);
    const patch: Parameters<typeof updateWorkflow>[1] = {};
    if (body.name !== undefined) patch.name = typeof body.name === 'string' ? body.name : '';
    if (body.slug !== undefined) patch.slug = typeof body.slug === 'string' ? body.slug : undefined;
    if (body.aliases !== undefined) patch.aliases = Array.isArray(body.aliases) ? (body.aliases as string[]) : [];
    if (body.description !== undefined) patch.description = typeof body.description === 'string' ? body.description : undefined;
    if (body.source !== undefined) patch.source = body.source as never;
    if (body.instructions !== undefined) patch.instructions = typeof body.instructions === 'string' ? body.instructions : undefined;
    if (body.steps !== undefined) patch.steps = Array.isArray(body.steps) ? (body.steps as never) : [];
    if (body.parameters !== undefined) patch.parameters = Array.isArray(body.parameters) ? (body.parameters as string[]) : undefined;
    const workflow = updateWorkflow(req.params.id, patch);
    if (!workflow) {
      res.status(404).json({ ok: false, error: 'Workflow not found', code: 'workflow_not_found' });
      return;
    }
    res.json({ ok: true, workflow });
  } catch (err) {
    if (err instanceof WorkflowValidationError) {
      res.status(400).json({ ok: false, error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Could not update workflow.' });
  }
});

app.delete('/api/workflows/:id', (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const deleted = deleteWorkflow(req.params.id);
  if (!deleted) {
    res.status(404).json({ ok: false, error: 'Workflow not found', code: 'workflow_not_found' });
    return;
  }
  res.json({ ok: true, deleted: true, id: req.params.id });
});

app.post('/api/learn/recording/start', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const recorder = await loadLearnRecorderRoutes();
  if (!recorder) { learnRecorderUnavailable(res); return; }
  try {
    const body = workflowBody(req);
    const tabId = typeof body.tabId === 'string' && body.tabId.trim() ? body.tabId : undefined;
    const state = await recorder.startLearnRecording(tabId ? { tabId } : undefined);
    res.json({ ok: true, state });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Could not start recording.' });
  }
});

app.get('/api/learn/recording/status', async (req, res) => {
  if (crossSiteReadBlocked(req)) { denyCrossSiteRead(res); return; }
  const recorder = await loadLearnRecorderRoutes();
  if (!recorder) { learnRecorderUnavailable(res); return; }
  const state = recorder.getLearnRecordingStatus() as Record<string, unknown>;
  res.json({ ok: true, state, ...state });
});

app.post('/api/learn/recording/stop', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const recorder = await loadLearnRecorderRoutes();
  if (!recorder) { learnRecorderUnavailable(res); return; }
  try {
    const result = await recorder.stopLearnRecording();
    res.json({ ok: true, state: result.state, steps: result.steps, suggestedInstructions: result.suggestedInstructions });
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Could not stop recording.' });
  }
});

app.post('/api/learn/recording/cancel', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const recorder = await loadLearnRecorderRoutes();
  if (!recorder) { learnRecorderUnavailable(res); return; }
  const state = recorder.cancelLearnRecording();
  res.json({ ok: true, state });
});

app.post('/api/learn/recording/note', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const recorder = await loadLearnRecorderRoutes();
  if (!recorder) { learnRecorderUnavailable(res); return; }
  const body = workflowBody(req);
  const note = typeof body.note === 'string' ? body.note.trim() : '';
  if (!note) {
    res.status(400).json({ ok: false, error: 'A recording note is required.', code: 'learn_note_required' });
    return;
  }
  const state = recorder.addLearnRecordingNote(note);
  res.json({ ok: true, state });
});

app.post('/api/conversations/:id/messages', async (req, res) => {
  const conversationId = req.params.id;
  const { content, replyToMessageId, attachments, projectId, mode, workflowId: bodyWorkflowId, args: bodyArgs, workflowArgs: bodyWorkflowArgs } = (req.body || {}) as {
    content?: string;
    replyToMessageId?: string;
    attachments?: ChatMessage['attachments'];
    projectId?: string;
    mode?: string;
    workflowId?: string;
    args?: string | Record<string, string>;
    workflowArgs?: string | Record<string, string>;
  };
  if ((content != null && typeof content !== 'string') ||
      (bodyWorkflowId != null && typeof bodyWorkflowId !== 'string') ||
      (bodyArgs != null && typeof bodyArgs !== 'string' && (typeof bodyArgs !== 'object' || Array.isArray(bodyArgs))) ||
      (bodyWorkflowArgs != null && typeof bodyWorkflowArgs !== 'string' && (typeof bodyWorkflowArgs !== 'object' || Array.isArray(bodyWorkflowArgs))) ||
      (bodyArgs != null && typeof bodyArgs === 'object' && !Array.isArray(bodyArgs) &&
        Object.values(bodyArgs).some((v) => typeof v !== 'string')) ||
      (bodyWorkflowArgs != null && typeof bodyWorkflowArgs === 'object' && !Array.isArray(bodyWorkflowArgs) &&
        Object.values(bodyWorkflowArgs).some((v) => typeof v !== 'string')) ||
      (attachments != null && (!Array.isArray(attachments) || attachments.some((a) =>
        !a || typeof a.id !== 'string' || typeof a.name !== 'string' || typeof a.url !== 'string' ||
        (a.mimeType !== undefined && typeof a.mimeType !== 'string') ||
        (a.kind !== undefined && typeof a.kind !== 'string') ||
        (a.size !== undefined && (typeof a.size !== 'number' || !Number.isFinite(a.size)))))) ||
      (mode != null && mode !== 'chat' && mode !== 'task')) {
    res.status(400).json({ error: 'Invalid message, attachment or send mode.' });
    return;
  }
  const explicitWorkflowId = typeof bodyWorkflowId === 'string' && bodyWorkflowId.trim() ? bodyWorkflowId.trim() : undefined;
  if (replyToMessageId != null && (typeof replyToMessageId !== 'string' ||
      getMessageById(replyToMessageId)?.conversationId !== conversationId)) {
    res.status(400).json({ error: 'Reply target is not in this conversation.' });
    return;
  }
  const trimmed = content?.trim() || '';
  if (!trimmed && (!attachments || attachments.length === 0) && !explicitWorkflowId) {
    res.status(400).json({ error: 'Empty message' });
    return;
  }

  // Scoped-desktop gate (before anything is persisted): the exact literal
  // /cua command, or a natural desktop request in the typed body of this
  // direct task-mode submission (even when sent while replying — only the
  // typed `trimmed` text is classified, never the quoted reply target or
  // an attachment name). Ordinary/chat turns stay unprivileged; an empty
  // /cua, missing Host Control, or Emergency Stop reject exactly as the
  // existing /cua gate handles them. Programmatic sends (Home cards,
  // choices, scheduled tasks) never pass through here as task runs.
  const cuaGate = evaluateCuaGate({ content: trimmed, mode, replyToMessageId, ...cuaGateState() });
  if (cuaGate.isCua) {
    if (!sensitiveWriteAllowed(req)) {
      denySensitiveWrite(res);
      return;
    }
    if ('gateError' in cuaGate) {
      res.status(cuaGate.gateError.status).json({ error: cuaGate.gateError.message, code: cuaGate.gateError.code });
      return;
    }
  }

  if (projectId != null && (typeof projectId !== 'string' || getProject(projectId)?.conversationId !== conversationId)) {
    res.status(400).json({ error: 'This conversation does not belong to the selected project.' });
    return;
  }

  if (taskBlocksSend(conversationId, res)) return;

  // Ensure conversation exists
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    conversationId,
    projectId ? 'Project Thread' : 'Mark Thread',
    projectId ?? null,
    new Date().toISOString(),
    new Date().toISOString()
  );

  const userMsg: ChatMessage = {
    id: uid('msg'),
    conversationId,
    role: 'user',
    content: trimmed || 'Shared attachment',
    replyToMessageId,
    attachments,
    createdAt: new Date().toISOString(),
    readAt: new Date().toISOString(),
  };

  // Learned-workflow execution: an explicit Run-button workflowId, or a
  // deterministic composer/task match. Only entered for direct task sends
  // (mode:'task') or an explicit workflowId — programmatic chat sends are
  // never hijacked into durable tasks. Never for CUA turns, slash commands
  // (/learn, /cua), or Spotify composer shortcuts; ambiguous matches ask
  // instead of guessing. Execution is sensitive-gated before anything is
  // persisted. An exact match claims a durable TaskRun carrying the
  // workflow provenance and executes via the workflow engine.
  {
    let spotifyShortcut = false;
    try { spotifyShortcut = parseSpotifyChatAction(trimmed) !== null; } catch { spotifyShortcut = false; }
    const workflowExcluded = cuaGate.isCua === true || trimmed.startsWith('/') || spotifyShortcut;
    const workflowBranchEligible = mode === 'task' || Boolean(explicitWorkflowId);
    if (!workflowExcluded && workflowBranchEligible) {
      if (explicitWorkflowId && !sensitiveWriteAllowed(req)) {
        denySensitiveWrite(res);
        return;
      }
      let workflow = explicitWorkflowId ? getWorkflow(explicitWorkflowId) : null;
      if (explicitWorkflowId && !workflow) {
        res.status(404).json({ error: 'Workflow not found', code: 'workflow_not_found' });
        return;
      }
      let resolvedWorkflowArgs: string | Record<string, string> | undefined =
        bodyWorkflowArgs !== undefined ? bodyWorkflowArgs : bodyArgs;
      if (!workflow) {
        const resolution = resolveWorkflowExecution(trimmed);
        if (resolution.kind === 'ambiguous') {
          saveMessage(userMsg);
          sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);
          const clarification: ChatMessage = {
            id: uid('msg'),
            conversationId,
            role: 'assistant',
            content: [
              'I found more than one learned workflow that could match that:',
              ...resolution.candidates.map((candidate) => `- ${candidate.name} (${candidate.slug})`),
              'Which one should I run? Reply with the workflow name and I will run exactly that one.',
            ].join('\n'),
            createdAt: new Date().toISOString(),
          };
          saveMessage(clarification);
          sseBroker.emit(`conv:${conversationId}`, 'message_added', clarification);
          res.status(202).json({
            userMessage: userMsg,
            assistantMessage: clarification,
            ambiguous: true,
            workflowCandidates: resolution.candidates.map((candidate) => ({ id: candidate.id, name: candidate.name, slug: candidate.slug })),
          });
          return;
        }
        if (resolution.kind === 'exact') {
          workflow = resolution.workflow;
          if (resolvedWorkflowArgs === undefined && resolution.args) resolvedWorkflowArgs = resolution.args;
        }
      } else {
        const resolution = resolveWorkflowExecution(trimmed);
        if (resolvedWorkflowArgs === undefined && resolution.kind === 'exact' && resolution.workflow.id === workflow.id && resolution.args) {
          resolvedWorkflowArgs = resolution.args;
        }
      }
      if (workflow) {
        if (!sensitiveWriteAllowed(req)) {
          denySensitiveWrite(res);
          return;
        }
        if (!trimmed) userMsg.content = `Run the ${workflow.name} workflow`;
        let taskRun;
        try {
          taskRun = createTaskRun({ conversationId, userMessageId: userMsg.id, workflowId: workflow.id, workflowName: workflow.name });
        } catch (err) {
          if (err instanceof TaskRunConflictError) {
            res.status(409).json({ error: err.message, code: err.code, taskRun: err.activeRun });
            return;
          }
          throw err;
        }
        try {
          saveMessage(userMsg);
        } catch (err) {
          finalizeTaskRun(taskRun.id, { status: 'failed', error: 'The task user message could not be saved.' });
          throw err;
        }
        sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);
        res.status(202).json({ userMessage: userMsg, taskRun, workflow });
        void executeTaskRun(taskRun.id, {
          userText: userMsg.content,
          userMessageId: userMsg.id,
          workflowArgs: resolvedWorkflowArgs,
        }).catch((err) => {
          console.error('Workflow task run error:', err);
        });
        return;
      }
    }
  }

  // Explicit task mode only (`mode: 'task'`): claim the durable run first,
  // then persist the same preserved user message and stream the reply into
  // this chat exactly like a normal turn. Ordinary chat is unchanged.
  if (mode === 'task') {
    let taskRun;
    try {
      taskRun = createTaskRun({ conversationId, userMessageId: userMsg.id });
    } catch (err) {
      if (err instanceof TaskRunConflictError) {
        res.status(409).json({ error: err.message, code: err.code, taskRun: err.activeRun });
        return;
      }
      throw err;
    }
    try {
      saveMessage(userMsg);
    } catch (err) {
      finalizeTaskRun(taskRun.id, { status: 'failed', error: 'The task user message could not be saved.' });
      throw err;
    }
    sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);

    res.status(202).json({ userMessage: userMsg, taskRun });

    void executeTaskRun(taskRun.id, {
      userText: trimmed || `Analyze uploaded file: ${attachments?.[0]?.name || 'attachment'}`,
      userMessageId: userMsg.id,
    }).catch((err) => {
      console.error('Task run error:', err);
    });
    return;
  }

  saveMessage(userMsg);
  sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);

  res.status(202).json({ userMessage: userMsg });

  runAgentTurn({
    conversationId,
    userText: trimmed || `Analyze uploaded file: ${attachments?.[0]?.name || 'attachment'}`,
    userMessageId: userMsg.id,
    projectId,
    fromComposer: true,
  }).catch((err) => {
    console.error('Agent error:', err);
  });
});

app.get('/api/conversations/:id/task-runs', (req, res) => {
  const limit = Number(req.query.limit);
  res.json({ runs: listTaskRuns(req.params.id, Number.isFinite(limit) && limit > 0 ? limit : 50) });
});

app.post('/api/conversations/:id/task-runs/:runId/cancel', async (req, res) => {
  const run = getTaskRun(req.params.runId);
  if (!run || run.conversationId !== req.params.id) {
    res.status(404).json({ error: 'Task run not found' });
    return;
  }
  const updated = await requestTaskCancel(run.id);
  res.json({ run: updated ?? run });
});

app.post('/api/conversations/:id/task-runs/:runId/resume', async (req, res) => {
  const conversationId = req.params.id;
  const source = getTaskRun(req.params.runId);
  if (!source || source.conversationId !== conversationId) {
    res.status(404).json({ error: 'Task run not found' });
    return;
  }
  if (!TASK_RUN_RESUMABLE_STATUSES.includes(source.status)) {
    res.status(409).json({
      error: `Only an interrupted, failed, or cancelled task can be resumed (this run is ${source.status}).`,
      run: source,
    });
    return;
  }
  const activeRun = getActiveTaskRun(conversationId);
  if (activeRun) {
    res.status(409).json({
      error: 'A task is already running in this conversation. Stop it or wait for it to finish before resuming another task.',
      code: 'task_run_active',
      taskRun: activeRun,
      run: source,
    });
    return;
  }

  const body = (req.body || {}) as { content?: string };
  if (body.content !== undefined && typeof body.content !== 'string') {
    res.status(400).json({ ok: false, error: 'Resume content must be a string.', code: 'invalid_request' });
    return;
  }
  const resumeContent = String(body.content || '').trim();
  const userMessageId = resumeContent ? uid('msg') : source.userMessageId;
  const resumePrompt = buildTaskResumePrompt(source);
  if (!resumePrompt) {
    res.status(409).json({ error: 'The original task message is missing. Send a new task with the goal you want to continue.' });
    return;
  }

  // Workflow runs resume through the workflow engine, which can drive the
  // browser: gate them like scoped-desktop resumes.
  if (source.workflowId && !sensitiveWriteAllowed(req)) {
    res.status(403).json({
      error: 'Refused: sensitive changes require a loopback, same-origin request context.',
      code: 'sensitive_write_forbidden',
      run: source,
    });
    return;
  }

  // Scoped-desktop derivation on resume comes from the original persisted
  // user message (deriveCuaTaskForRun walks the chain; explicit /cua or the
  // original implicit composer task) — never from this request's
  // mode/body flags, the resume note, or the previous model output.
  // Re-gate here so a revoked host permission cannot resume into a scoped
  // capability.
  if (deriveCuaTaskForRun(source).isCua) {
    if (!sensitiveWriteAllowed(req)) {
      res.status(403).json({
        error: 'Refused: sensitive changes require a loopback, same-origin request context.',
        code: 'sensitive_write_forbidden',
        run: source,
      });
      return;
    }
    const gate = cuaGateState();
    if (!gate.hostControlAllowed) {
      res.status(403).json({
        error: 'Host computer control is disabled — enable explicit permission in Settings > Computer Use, then resume the task.',
        code: 'host_control_disabled',
        run: source,
      });
      return;
    }
    if (gate.aborted) {
      res.status(409).json({
        error: 'Computer Use is paused by Emergency Stop. Reset Emergency Stop, then resume the task.',
        code: 'cua_aborted',
        run: source,
      });
      return;
    }
  }

  let run;
  try {
    run = createResumedTaskRun(source, userMessageId);
  } catch (err) {
    if (err instanceof TaskRunConflictError) {
      res.status(409).json({ error: err.message, code: err.code, taskRun: err.activeRun, run: source });
      return;
    }
    throw err;
  }

  let userMessage: ChatMessage | undefined;
  if (resumeContent) {
    userMessage = {
      id: userMessageId,
      conversationId,
      role: 'user',
      content: resumeContent,
      createdAt: new Date().toISOString(),
      readAt: new Date().toISOString(),
    };
    try {
      saveMessage(userMessage);
    } catch (err) {
      finalizeTaskRun(run.id, { status: 'failed', error: 'The resume user message could not be saved.' });
      throw err;
    }
    sseBroker.emit(`conv:${conversationId}`, 'message_added', userMessage);
  }

  // Explicit resume only: a brand-new run (resumedFrom set) gets the
  // original goal, retained draft and latest receipt states, with a direct
  // instruction to inspect before repeating ambiguous side effects.
  res.status(202).json({ run, ...(userMessage ? { userMessage } : {}) });

  void executeTaskRun(run.id, {
    userText: resumeContent ? `${resumePrompt}\n\nUser note with this resume: ${resumeContent}` : resumePrompt,
    userMessageId,
  }).catch((err) => {
    console.error('Task run error:', err);
  });
});

app.post('/api/conversations/:convId/choices/:msgId', async (req, res) => {
  const { convId, msgId } = req.params;
  const { answers, summaryText } = (req.body ?? {}) as { answers: Record<number, string[]>; summaryText: string };
  const msg = getMessageById(msgId);
  if (!msg || msg.conversationId !== convId || !msg.presentation?.choices) {
    res.status(404).json({ error: 'Choices message not found' });
    return;
  }
  if (taskBlocksSend(convId, res)) return;
  if (msg.presentation.choices.state !== 'open') {
    res.status(409).json({ error: 'These choices have already been resolved.' });
    return;
  }
  if (typeof summaryText !== 'string' || !summaryText.trim() || !answers || typeof answers !== 'object' || Array.isArray(answers) ||
      !Object.values(answers).every((values) => Array.isArray(values) && values.every((v) => typeof v === 'string'))) {
    res.status(400).json({ error: 'Select an answer first.' });
    return;
  }
  const updated: ChatMessage = {
    ...msg,
    updatedAt: new Date().toISOString(),
    presentation: {
      ...msg.presentation,
      choices: {
        ...msg.presentation.choices,
        state: 'answered',
        answers,
      },
    },
  };
  saveMessage(updated);
  sseBroker.emit(`conv:${convId}`, 'message_updated', updated);

  // Also record user's answer & respond
  const userMsg: ChatMessage = {
    id: uid('msg'),
    conversationId: convId,
    role: 'user',
    content: summaryText,
    replyToMessageId: msgId,
    createdAt: new Date().toISOString(),
    readAt: new Date().toISOString(),
  };
  saveMessage(userMsg);
  sseBroker.emit(`conv:${convId}`, 'message_added', userMsg);

  res.json({ ok: true });
  void runAgentTurn({
    conversationId: convId,
    userText: `Selected options: ${summaryText}`,
    userMessageId: userMsg.id,
  }).catch(() => { /* run_error is sent on the conversation stream. */ });
});

app.post('/api/conversations/:convId/action-items/:msgId/toggle', (req, res) => {
  const { convId, msgId } = req.params;
  const { itemId } = (req.body ?? {}) as { itemId: string };
  if (typeof itemId !== 'string') {
    res.status(400).json({ ok: false, error: 'itemId must be a string.', code: 'invalid_request' });
    return;
  }
  const msg = getMessageById(msgId);
  if (!msg || msg.conversationId !== convId || !msg.presentation?.actionItems?.some((item) => item.id === itemId)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const updated: ChatMessage = {
    ...msg,
    updatedAt: new Date().toISOString(),
    presentation: {
      ...msg.presentation,
      actionItems: msg.presentation.actionItems.map((it) => (it.id === itemId ? { ...it, done: !it.done } : it)),
    },
  };
  saveMessage(updated);
  sseBroker.emit(`conv:${convId}`, 'message_updated', updated);
  res.json({ message: updated });
});

app.post('/api/conversations/:convId/order/:msgId/pay', (req, res) => {
  const { convId, msgId } = req.params;
  const msg = getMessageById(msgId);
  if (!msg || msg.conversationId !== convId || !msg.presentation?.order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  const order = msg.presentation.order;
  const wallet = getWallet();
  if (order.status === 'paid') {
    res.json({ message: msg, wallet });
    return;
  }
  if (order.cancelled || order.status === 'cancelled') {
    res.status(409).json({ error: 'This order has been cancelled.' });
    return;
  }
  if (wallet.frozen) {
    res.status(400).json({ error: 'Mark Card is currently frozen. Unfreeze it in Wallet first.' });
    return;
  }
  const cents = orderAmountCents(order);
  if (cents === null) {
    res.status(400).json({ error: 'This order needs a valid USD total.' });
    return;
  }
  if (cents > wallet.perTxnLimitCents) {
    res.status(400).json({ error: 'This order exceeds the Mark Card transaction limit.' });
    return;
  }
  if (wallet.balanceCents < cents) {
    res.status(400).json({ error: 'Insufficient Mark Card balance' });
    return;
  }
  const month = new Date();
  month.setDate(1);
  month.setHours(0, 0, 0, 0);
  const spent = wallet.transactions.reduce((total, tx) =>
    tx.status === 'settled' && Date.parse(tx.date) >= month.getTime() ? total + tx.amountCents : total, 0);
  if (spent + cents > wallet.monthlyLimitCents) {
    res.status(400).json({ error: 'This order exceeds the Mark Card monthly limit.' });
    return;
  }
  const cashback = Math.round(cents * wallet.cashbackRate);
  const updated: ChatMessage = {
    ...msg,
    updatedAt: new Date().toISOString(),
    presentation: { ...msg.presentation, order: { ...order, status: 'paid' } },
  };
  // A retry must see either the previous balance and an unpaid order or both changes.
  // Use the shared transaction helper (txDepth-aware): a manual BEGIN here
  // would bypass txDepth and make updateWallet's own BEGIN IMMEDIATE throw
  // "cannot start a transaction within a transaction" (500 on every pay).
  withTransaction(() => {
    updateWallet({
      balanceCents: wallet.balanceCents - cents,
      rewardsCents: wallet.rewardsCents + cashback,
      transactions: [
        {
          id: uid('tx'),
          merchant: order.merchant,
          domain: order.site,
          amountCents: cents,
          status: 'settled',
          date: new Date().toISOString(),
          cashbackCents: cashback,
        },
        ...wallet.transactions,
      ],
    });
    saveMessage(updated);
  });
  sseBroker.emit(`conv:${convId}`, 'message_updated', updated);
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json({ message: updated, wallet: getWallet() });
});

app.post('/api/conversations/:convId/call/:msgId/end', (req, res) => {
  const { convId, msgId } = req.params;
  const msg = getMessageById(msgId);
  if (!msg || msg.conversationId !== convId || !msg.presentation?.callPlan) {
    res.status(404).json({ error: 'Call not found' });
    return;
  }
  const updated: ChatMessage = {
    ...msg,
    updatedAt: new Date().toISOString(),
    presentation: {
      ...msg.presentation,
      callPlan: { ...msg.presentation.callPlan, phase: 'ended' },
    },
  };
  saveMessage(updated);
  sseBroker.emit(`conv:${convId}`, 'message_updated', updated);
  res.json({ message: updated });
});

// Home Cards & Proactivity
app.get('/api/home/cards', async (req, res) => {
  if ((req.query.lat !== undefined && !Number.isFinite(Number(req.query.lat))) ||
      (req.query.lon !== undefined && !Number.isFinite(Number(req.query.lon)))) {
    res.status(400).json({ ok: false, error: 'lat and lon must be numbers.' });
    return;
  }
  const prefs = getPreferences();
  const latParam = req.query.lat ? Number(req.query.lat) : prefs.lat;
  const lonParam = req.query.lon ? Number(req.query.lon) : prefs.lon;
  const placeParam = req.query.place ? String(req.query.place) : prefs.location;
  const weather = await fetchLiveWeather(latParam, lonParam, placeParam);
  res.json({
    cards: getHomeCards(),
    weather,
    createExamples: CREATE_EXAMPLES,
  });
});

app.post('/api/home/cards/:id/action', async (req, res) => {
  const card = getHomeCards().find((c) => c.id === req.params.id);
  if (!card) {
    res.status(404).json({ error: 'Card not found' });
    return;
  }
  const { prompt, task, conversationId: requestedConversationId } = (req.body ?? {}) as {
    prompt?: string;
    task?: string;
    conversationId?: string;
  };
  const payload = (card.payload ?? {}) as Partial<ProactivityCardPayload> & Record<string, unknown>;
  const primaryButton = Array.isArray(payload.buttons) ? payload.buttons[0] : undefined;
  const payloadPrompt = primaryButton?.type === 'prompt' ? primaryButton.prompt : undefined;
  const payloadTask =
    (primaryButton?.type === 'task' ? primaryButton.task : undefined) ||
    (typeof payload.task === 'string' ? payload.task : undefined);
  if ((prompt != null && typeof prompt !== 'string') || (task != null && typeof task !== 'string')) {
    res.status(400).json({ error: 'Invalid Home action.' });
    return;
  }
  const queryText = prompt || task || payloadPrompt || payloadTask || 'Complete home card action';

  const mostRecentConversationId = (
    db.prepare('SELECT id FROM conversations WHERE projectId IS NULL ORDER BY updatedAt DESC LIMIT 1').get() as { id: string } | undefined
  )?.id;
  const conversationId =
    (typeof requestedConversationId === 'string' && requestedConversationId.trim()) ||
    card.conversationId ||
    mostRecentConversationId ||
    'conv-main';
  if (taskBlocksSend(conversationId, res)) return;
  if (card.taskState === 'working') {
    res.status(409).json({ error: 'This Home action is already running.' });
    return;
  }
  const nowIso = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    conversationId,
    'Mark Thread',
    null,
    nowIso,
    nowIso
  );

  const isMarkLaunchVideoCard =
    card.id === 'hc-mark-launch-video' ||
    payloadPrompt === 'Show me the Mark launch video in chat to learn how it works' ||
    queryText === 'Show me the Mark launch video in chat to learn how it works';

  const createdAtMs = Date.now();
  const userMsg: ChatMessage = isMarkLaunchVideoCard
    ? {
        id: uid('msg'),
        conversationId,
        role: 'user',
        content: 'Show me the Mark launch video',
        presentation: {
          kind: 'text',
          triggeredChip: {
            verb: 'Show',
            text: 'me the Mark launch video in chat to learn how it works',
            brand: 'Mark',
          },
        },
        createdAt: new Date(createdAtMs).toISOString(),
        readAt: new Date(createdAtMs).toISOString(),
      }
    : {
        id: uid('msg'),
        conversationId,
        role: 'user',
        content: queryText,
        createdAt: new Date(createdAtMs).toISOString(),
        readAt: new Date(createdAtMs).toISOString(),
      };
  saveMessage(userMsg);
  sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);

  const workingAt = new Date().toISOString();
  saveHomeCard({ ...card, taskState: 'working', updatedAt: workingAt });
  sseBroker.broadcastUserEvent('home_cards_updated');
  // Dismissal or a newer panel edit while the model runs takes precedence.
  const stillWorking = () => getHomeCards().some((c) =>
    c.id === card.id && c.taskState === 'working' && c.updatedAt === workingAt);
  let assistantMsg: ChatMessage;
  try {
    assistantMsg = await runAgentTurn({
      conversationId,
      userMessageId: userMsg.id,
      userText: isMarkLaunchVideoCard
        ? `${queryText}\nThe launch video is attached as a link card: https://www.youtube.com/watch?v=0PSV7e1KawA`
        : queryText,
      attachmentCard: isMarkLaunchVideoCard ? {
        kind: 'links',
        links: [{
          url: 'https://www.youtube.com/watch?v=0PSV7e1KawA',
          title: 'Watch — Mark launch video',
          siteName: 'youtube.com',
          description: 'See what Mark can do',
          favicon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=64',
          domain: 'youtube.com',
        }],
      } : undefined,
    });
  } catch {
    if (stillWorking()) saveHomeCard({ ...card, updatedAt: new Date().toISOString() });
    sseBroker.broadcastUserEvent('home_cards_updated', { cardId: card.id });
    res.status(502).json({ error: 'The Home action did not finish. Check the conversation before retrying.' });
    return;
  }
  const done = payload.done || (primaryButton?.type === 'task' ? primaryButton.done : undefined);
  const updatedCard: HomeCard = {
    ...card,
    taskState: 'done',
    conversationId,
    messageId: assistantMsg.id,
    payload: isMarkLaunchVideoCard ? {
      ...payload,
      sentence: 'Sent the Mark launch event in your chat',
      done: { action: 'Sent', sentence: 'Sent the Mark launch event in your chat' },
    } : done ? { ...payload, done } : payload,
    updatedAt: new Date().toISOString(),
  };
  if (stillWorking()) saveHomeCard(updatedCard);
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: updatedCard.id });
  res.json({
    ok: true,
    card: updatedCard,
    conversationId,
    userMessage: userMsg,
    assistantMessage: assistantMsg,
    messageIds: [userMsg.id, assistantMsg.id],
    messages: [userMsg, assistantMsg],
  });
});

app.delete('/api/home/cards/:id', (req, res) => {
  deleteHomeCard(req.params.id);
  sseBroker.broadcastUserEvent('home_panel_removed', { cardId: req.params.id });
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: req.params.id, removedId: req.params.id });
  res.json({ ok: true });
});

app.get('/api/home/panels', (_req, res) => {
  res.json({ ok: true, panels: listHomePanels() });
});

app.post('/api/home/panels/create', async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if ((body.prompt !== undefined && typeof body.prompt !== 'string') ||
      (body.title !== undefined && typeof body.title !== 'string')) {
    res.status(400).json({ ok: false, error: 'prompt and title must be strings' });
    return;
  }
  if ((body.quickButtons !== undefined && !isFiniteNumberArray(body.quickButtons)) ||
      (body.items !== undefined && !isPlainRecordArray(body.items))) {
    res.status(400).json({ ok: false, error: 'quickButtons must be numbers and items must be objects' });
    return;
  }
  const prompt = String(body.prompt || body.title || '').trim();
  if (!prompt) {
    res.status(400).json({ ok: false, error: 'prompt or title is required' });
    return;
  }
  try {
    const { card } = await createHomePanelLive({
      template: body.template === 'hydration' || body.template === 'hacker_news' || body.template === 'counter' ? body.template : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      prompt,
      goal: typeof body.goal === 'number' ? body.goal : undefined,
      unit: typeof body.unit === 'string' ? body.unit : undefined,
      quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
      items: Array.isArray(body.items) ? (body.items as Array<{ id?: string; label: string; block?: string; done?: boolean }>) : undefined,
      iconPath: typeof body.iconPath === 'string' ? body.iconPath : undefined,
      tsxBody: typeof body.tsxBody === 'string' ? body.tsxBody : undefined,
      widgetState: body.widgetState && typeof body.widgetState === 'object' ? (body.widgetState as Record<string, unknown>) : undefined,
      icon: typeof body.icon === 'string' ? (body.icon as 'drop' | 'spark' | 'flame' | 'github' | 'cart' | 'clock') : undefined,
    });
    res.json({
      ok: true,
      panel: {
        id: card.id,
        title: card.presentation?.header?.title || 'Panel',
        widgetState: card.presentation?.widgetState,
      },
      cards: getHomeCards(),
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.patch('/api/home/panels/:id', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if ((body.quickButtons !== undefined && !isFiniteNumberArray(body.quickButtons)) ||
      (body.addButtons !== undefined && !isFiniteNumberArray(body.addButtons)) ||
      (body.addItems !== undefined && !isPlainRecordArray(body.addItems))) {
    res.status(400).json({ ok: false, error: 'quickButtons/addButtons must be numbers and addItems must be objects' });
    return;
  }
  const result = updateHomePanelLive({
    panelId: req.params.id,
    targetTitle: typeof body.targetTitle === 'string' ? body.targetTitle : undefined,
    newTitle: typeof body.newTitle === 'string' ? body.newTitle : undefined,
    goal: typeof body.goal === 'number' ? body.goal : undefined,
    unit: typeof body.unit === 'string' ? body.unit : undefined,
    quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
    addButtons: Array.isArray(body.addButtons) ? body.addButtons.map(Number) : undefined,
    iconPath: typeof body.iconPath === 'string' ? body.iconPath : undefined,
    tsxBody: typeof body.tsxBody === 'string' ? body.tsxBody : undefined,
    widgetStatePatch: body.widgetStatePatch && typeof body.widgetStatePatch === 'object' ? (body.widgetStatePatch as Record<string, unknown>) : undefined,
    addItems: Array.isArray(body.addItems) ? (body.addItems as Array<{ label: string; block?: string }>) : undefined,
    checkItem: typeof body.checkItem === 'string' ? body.checkItem : undefined,
    uncheckItem: typeof body.uncheckItem === 'string' ? body.uncheckItem : undefined,
    instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
  });
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json({ ok: true, card: result.card, changes: result.changes, panels: listHomePanels() });
});

app.post('/api/home/panels/update', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if ((body.quickButtons !== undefined && !isFiniteNumberArray(body.quickButtons)) ||
      (body.addButtons !== undefined && !isFiniteNumberArray(body.addButtons)) ||
      (body.addItems !== undefined && !isPlainRecordArray(body.addItems))) {
    res.status(400).json({ ok: false, error: 'quickButtons/addButtons must be numbers and addItems must be objects' });
    return;
  }
  const result = updateHomePanelLive({
    panelId: typeof body.panelId === 'string' ? body.panelId : undefined,
    targetTitle: typeof body.targetTitle === 'string' ? body.targetTitle : typeof body.title === 'string' ? body.title : undefined,
    newTitle: typeof body.newTitle === 'string' ? body.newTitle : undefined,
    goal: typeof body.goal === 'number' ? body.goal : undefined,
    unit: typeof body.unit === 'string' ? body.unit : undefined,
    quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
    addButtons: Array.isArray(body.addButtons) ? body.addButtons.map(Number) : undefined,
    iconPath: typeof body.iconPath === 'string' ? body.iconPath : undefined,
    tsxBody: typeof body.tsxBody === 'string' ? body.tsxBody : undefined,
    widgetStatePatch: body.widgetStatePatch && typeof body.widgetStatePatch === 'object' ? (body.widgetStatePatch as Record<string, unknown>) : undefined,
    addItems: Array.isArray(body.addItems) ? (body.addItems as Array<{ label: string; block?: string }>) : undefined,
    checkItem: typeof body.checkItem === 'string' ? body.checkItem : undefined,
    uncheckItem: typeof body.uncheckItem === 'string' ? body.uncheckItem : undefined,
    instructions: typeof body.instructions === 'string' ? body.instructions : undefined,
  });
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json({ ok: true, card: result.card, changes: result.changes, panels: listHomePanels() });
});

app.post('/api/home/panels/remove', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const result = removeHomePanelLive({
    panelId: typeof body.panelId === 'string' ? body.panelId : undefined,
    targetTitle: typeof body.targetTitle === 'string' ? body.targetTitle : typeof body.title === 'string' ? body.title : undefined,
    query: typeof body.query === 'string' ? body.query : undefined,
  });
  if (!result.ok) {
    res.status(404).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/home/create-panel', async (req, res) => {
  const { prompt, conversationId } = req.body as { prompt: string; conversationId?: string };
  if ((prompt != null && typeof prompt !== 'string') ||
      (conversationId != null && typeof conversationId !== 'string')) {
    res.status(400).json({ error: 'Prompt and conversationId must be strings.' });
    return;
  }
  if (!prompt?.trim()) {
    res.status(400).json({ error: 'Prompt required' });
    return;
  }
  const msg = await runAgentTurn({
    conversationId: conversationId || 'conv-main',
    userText: `Create a Home panel: ${prompt.trim()}`,
    userMessageId: uid('msg'),
  });
  res.json({ ok: true, cards: getHomeCards(), message: msg });
});

app.post('/api/home/cards/:id/widget-action', (req, res) => {
  const { action, type, widgetState, payload } = (req.body || {}) as {
    action?: string;
    type?: string;
    widgetState?: Record<string, unknown>;
    payload?: { state?: Record<string, unknown>; widgetState?: Record<string, unknown> } & Record<string, unknown>;
  };
  if ((action !== undefined && typeof action !== 'string') ||
      (type !== undefined && typeof type !== 'string') ||
      (payload !== undefined && !isPlainRecord(payload)) ||
      (payload?.state !== undefined && !isPlainRecord(payload.state)) ||
      (payload?.widgetState !== undefined && !isPlainRecord(payload.widgetState)) ||
      (widgetState !== undefined && !isPlainRecord(widgetState))) {
    res.status(400).json({ ok: false, error: 'Invalid widget action.' });
    return;
  }
  const act = action || type;
  const nextState =
    widgetState && isPlainRecord(widgetState)
      ? widgetState
      : payload?.state && isPlainRecord(payload.state)
      ? payload.state
      : payload?.widgetState && isPlainRecord(payload.widgetState)
      ? payload.widgetState
      : payload && isPlainRecord(payload) && act === 'widget_state'
      ? payload
      : null;

  if (!nextState) {
    const existing = getHomeCards().find((c) => c.id === req.params.id);
    if (!existing) {
      res.status(404).json({ error: 'Card not found' });
      return;
    }
    res.json({ ok: true, card: existing });
    return;
  }

  const updated = updateHomeCardWidgetState(req.params.id, nextState);
  if (!updated) {
    res.status(404).json({ error: 'Card not found' });
    return;
  }
  sseBroker.broadcastUserEvent('home_panel_updated', { card: updated });
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: updated.id });
  res.json({ ok: true, card: updated });
});

app.post('/api/home/validate-tsx', (req, res) => {
  const { body } = req.body as { body?: unknown };
  if (body !== undefined && typeof body !== 'string') {
    res.status(400).json({ ok: false, error: 'TSX body must be a string.' });
    return;
  }
  res.json(validateWidgetTsx(body || ''));
});

// Unfurling
app.get('/trpc/unfurl.get', async (req, res) => {
  const url = String(req.query.url || '');
  const meta = await unfurlUrl(url);
  res.json({ result: { data: meta } });
});

app.post('/api/unfurl', async (req, res) => {
  const { url } = req.body as { url?: unknown };
  if (url !== undefined && typeof url !== 'string') {
    res.status(400).json({ ok: false, error: 'URL must be a string.' });
    return;
  }
  if (!url?.trim()) {
    res.status(400).json({ ok: false, error: 'A URL is required.' });
    return;
  }
  res.json(await unfurlUrl(url));
});

// Global Search (Messages, Links, Projects, Cards)
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) {
    res.json({ topHit: null, links: [], messages: [], projects: [] });
    return;
  }
  const escapedQ = q.replace(/[\\%_]/g, (c) => '\\' + c);
  const like = `%${escapedQ}%`;
  const rows = db
    .prepare("SELECT * FROM messages WHERE content LIKE ? ESCAPE '\\' OR presentationJson LIKE ? ESCAPE '\\' ORDER BY createdAt DESC LIMIT 30")
    .all(like, like) as Record<string, unknown>[];
  const msgs = rows.map(rowToMessage);
  const matchingProjects = getProjects().filter(
    (p) =>
      p.title.toLowerCase().includes(q.toLowerCase()) ||
      (p.description || '').toLowerCase().includes(q.toLowerCase())
  );

  // Extract product/link hits for the "Links" horizontal strip shown in Mark/Mark Search
  const links: { title: string; subtitle?: string; url: string; domain: string; image?: string; messageId: string; conversationId: string }[] = [];
  for (const m of msgs) {
    if (m.presentation?.products) {
      for (const prod of m.presentation.products) {
        if (
          prod.name.toLowerCase().includes(q.toLowerCase()) ||
          (prod.host || '').toLowerCase().includes(q.toLowerCase()) ||
          (prod.subtitle || '').toLowerCase().includes(q.toLowerCase()) ||
          m.content.toLowerCase().includes(q.toLowerCase())
        ) {
          links.push({
            title: prod.name,
            subtitle: prod.price || prod.subtitle,
            url: prod.href || '#',
            domain: prod.host || 'product',
            image: prod.photo,
            messageId: m.id,
            conversationId: m.conversationId,
          });
        }
      }
    }
    if (m.presentation?.links) {
      for (const l of m.presentation.links) {
        links.push({
          title: l.title || l.domain,
          subtitle: l.description,
          url: l.url,
          domain: l.domain,
          image: l.image,
          messageId: m.id,
          conversationId: m.conversationId,
        });
      }
    }
  }

  const topHit =
    links[0]
      ? { kind: 'link' as const, title: links[0].title, subtitle: links[0].domain, url: links[0].url, image: links[0].image, messageId: links[0].messageId }
      : msgs[0]
      ? { kind: 'message' as const, title: msgs[0].content.slice(0, 80), subtitle: msgs[0].role === 'assistant' ? 'Mark' : 'You', messageId: msgs[0].id }
      : null;

  res.json({ topHit, links: links.slice(0, 12), messages: msgs, projects: matchingProjects });
});

// Projects & Interactive Pages
app.get('/api/projects', (_req, res) => {
  res.json({ projects: getProjects() });
});

app.get('/api/projects/:id', (req, res) => {
  const proj = getProject(req.params.id);
  if (!proj) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }
  res.json({ project: proj, messages: getMessages(proj.conversationId) });
});

app.post('/api/projects', async (req, res) => {
  const { title, initialPrompt, rootPath } = req.body as {
    title?: string;
    initialPrompt?: string;
    rootPath?: string;
  };
  if ((title != null && typeof title !== 'string') ||
      (initialPrompt != null && typeof initialPrompt !== 'string') ||
      (rootPath != null && typeof rootPath !== 'string')) {
    res.status(400).json({ error: 'Project title, initialPrompt and rootPath must be strings.' });
    return;
  }
  const id = uid('proj');
  const convId = `conv-${id}`;
  const cleanTitle = (title || initialPrompt || 'Untitled Project').slice(0, 64);
  const now = new Date().toISOString();
  const project: ProjectItem = {
    id,
    title: cleanTitle,
    description: initialPrompt ? `Project created from "${initialPrompt}"` : undefined,
    rootPath: rootPath ? path.resolve(rootPath) : undefined,
    locked: false,
    shared: false,
    conversationId: convId,
    comments: [],
    createdAt: now,
    updatedAt: now,
  };
  saveProject(project);
  sseBroker.broadcastUserEvent('projects_updated', { projectId: id });
  res.status(201).json({ project });

  if (initialPrompt?.trim()) {
    const userMsg: ChatMessage = {
      id: uid('msg'),
      conversationId: convId,
      role: 'user',
      content: initialPrompt.trim(),
      createdAt: now,
      readAt: now,
    };
    saveMessage(userMsg);
    sseBroker.emit(`conv:${convId}`, 'message_added', userMsg);
    void runAgentTurn({ conversationId: convId, userText: initialPrompt.trim(), userMessageId: userMsg.id, projectId: id })
      .catch(() => { /* Project creation already succeeded; run_error reports generation failure. */ });
  }
});

app.patch('/api/projects/:id', (req, res) => {
  const existing = getProject(req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const patch = (req.body ?? {}) as Partial<ProjectItem>;
  if ((patch.title !== undefined && typeof patch.title !== 'string') ||
      (patch.description !== undefined && typeof patch.description !== 'string') ||
      (patch.pageHtml !== undefined && typeof patch.pageHtml !== 'string') ||
      (patch.pageMarkdown !== undefined && typeof patch.pageMarkdown !== 'string') ||
      (patch.rootPath !== undefined && typeof patch.rootPath !== 'string') ||
      (patch.locked !== undefined && typeof patch.locked !== 'boolean') ||
      (patch.shared !== undefined && typeof patch.shared !== 'boolean') ||
      (patch.comments !== undefined && (!Array.isArray(patch.comments) || patch.comments.some((c) => !isPlainRecord(c))))) {
    res.status(400).json({ error: 'Invalid project fields.' });
    return;
  }
  const updated: ProjectItem = {
    ...existing,
    ...patch,
    id: existing.id,
    conversationId: existing.conversationId,
    createdAt: existing.createdAt,
    shareUrl: patch.shared === true ? `/site/${existing.id}` : existing.shareUrl,
    updatedAt: new Date().toISOString(),
  };
  saveProject(updated);
  sseBroker.broadcastUserEvent('projects_updated', { projectId: existing.id });
  res.json({ project: updated });
});

app.post('/api/projects/:id/comments', (req, res) => {
  const existing = getProject(req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const { author, text, section } = req.body as { author?: string; text: string; section?: string };
  if ((author !== undefined && typeof author !== 'string') ||
      (section !== undefined && typeof section !== 'string') ||
      typeof text !== 'string' || !text.trim()) {
    res.status(400).json({ error: 'A comment text is required.' });
    return;
  }
  const updated: ProjectItem = {
    ...existing,
    comments: [
      ...existing.comments,
      {
        id: uid('cmt'),
        author: author || getPreferences().name,
        text: String(text || '').trim(),
        section: section || 'Page',
        createdAt: new Date().toISOString(),
      },
    ],
    updatedAt: new Date().toISOString(),
  };
  saveProject(updated);
  sseBroker.broadcastUserEvent('projects_updated', { projectId: existing.id });
  res.json({ project: updated });
});

function serveProjectSite(req: Request, res: Response) {
  const proj = getProject(String(req.params.projectId));
  if (!proj || !proj.pageHtml) {
    res.status(404).send('<h1>Page not found</h1>');
    return;
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(proj.pageHtml);
}

app.get('/api/site/:projectId', serveProjectSite);
app.get('/site/:projectId', serveProjectSite);

// Printable PDF/HTML summary export (matches /api/messages/:id/pdf)
app.get('/api/messages/:id/pdf', (req, res) => {
  const msg = getMessageById(req.params.id);
  if (!msg) {
    res.status(404).send('Not found');
    return;
  }
  const title = msg.presentation?.title || 'Mark Summary';
  const body = msg.presentation?.markdown || msg.content;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${title.replace(/</g, '&lt;')}</title>
  <style>body{font-family:-apple-system,Inter,sans-serif;max-width:740px;margin:48px auto;padding:0 24px;color:#1d1d1f;line-height:1.6}
  pre{background:#f5f5f7;padding:16px;border-radius:12px;overflow:auto}
  @media print{.no-print{display:none}}</style></head>
  <body><div class="no-print" style="margin-bottom:20px"><button onclick="window.print()" style="padding:8px 16px;border-radius:999px;border:1px solid #ddd;cursor:pointer">Print / Save PDF</button></div>
  <h1>${title.replace(/</g, '&lt;')}</h1><pre style="white-space:pre-wrap;font-family:inherit;background:transparent;padding:0">${body.replace(/</g, '&lt;')}</pre></body></html>`);
});

// File upload
app.post('/api/files/upload', upload.single('file'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: 'No file uploaded' });
    return;
  }
  const isImg = req.file.mimetype.startsWith('image/');
  res.json({
    id: uid('att'),
    name: req.file.originalname,
    mimeType: req.file.mimetype,
    size: req.file.size,
    url: `/uploads/${req.file.filename}`,
    kind: isImg ? 'image' : 'file',
  });
});

// Preferences, Billing, Plans, Wallet, Scheduled Tasks, Connectors, Memory
app.get('/api/preferences', (_req, res) => res.json(getPreferences()));
app.patch('/api/preferences', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  // Typed-field validation: a wrong-typed value stored here later crashes
  // readers that call .trim()/.toLowerCase() on it (500s in live/config,
  // transcribe, custom-provider). null clears string fields downstream
  // via ||'' reads, so it stays allowed for those; unknown fields pass.
  const stringFields = ['name', 'preferredHonorific', 'email', 'phone', 'avatarText', 'location',
    'soulPrompt', 'activeModel', 'liveModel', 'projectLockPin', 'selectedProjectRootDefault',
    'connectedBrowserCdpUrl'];
  const numberFields = ['lat', 'lon', 'lastDailyMemoryAt'];
  const nullableNumberFields = ['skySimHour', 'skySimWmoCode', 'skySimCloud'];
  const booleanFields = ['grainOverlay', 'hostControlAllowed', 'fullAccess', 'dailyMemoryAutoExtract'];
  const customProviderTextBad = body.customProvider !== undefined && (
    !isPlainRecord(body.customProvider) ||
    ['name', 'slug', 'baseUrl', 'keyEnv', 'model'].some((key) => {
      const value = (body.customProvider as Record<string, unknown>)[key];
      return value !== undefined && value !== null && typeof value !== 'string';
    }));
  const invalidPreferences =
    stringFields.some((f) => body[f] !== undefined && body[f] !== null && typeof body[f] !== 'string') ||
    numberFields.some((f) => body[f] !== undefined && (typeof body[f] !== 'number' || !Number.isFinite(body[f]))) ||
    nullableNumberFields.some((f) => body[f] !== undefined && body[f] !== null && (typeof body[f] !== 'number' || !Number.isFinite(body[f]))) ||
    booleanFields.some((f) => body[f] !== undefined && typeof body[f] !== 'boolean') ||
    (body.theme !== undefined && !['auto', 'system', 'dark', 'light'].includes(body.theme as string)) ||
    (body.wallpaperMode !== undefined && !['mountain', 'twilight', 'sky', 'sky-night'].includes(body.wallpaperMode as string)) ||
    (body.activeProvider !== undefined && !['antigravity', 'mark-core', 'built-in', 'openai', 'anthropic', 'gemini', 'custom'].includes(body.activeProvider as string)) ||
    (body.computerUseMode !== undefined && !['microvm', 'browser-cdp', 'host'].includes(body.computerUseMode as string)) ||
    (body.browserEngine !== undefined && !['mark', 'chromium-cdp'].includes(body.browserEngine as string)) ||
    (body.apiKeys !== undefined && (!isPlainRecord(body.apiKeys) ||
      Object.values(body.apiKeys as Record<string, unknown>).some((v) => v !== undefined && v !== null && typeof v !== 'string'))) ||
    customProviderTextBad ||
    (body.markFlags !== undefined && (!isPlainRecord(body.markFlags) ||
      Object.values(body.markFlags as Record<string, unknown>).some((v) => typeof v !== 'boolean')));
  if (invalidPreferences) {
    res.status(400).json({ error: 'Invalid preferences.' });
    return;
  }
  if (('hostControlAllowed' in body || 'fullAccess' in body) && !sensitiveWriteAllowed(req)) {
    denySensitiveWrite(res);
    return;
  }
  const updated = updatePreferences(req.body);
  if (!updated.hostControlAllowed) {
    closeHostTerminalSessions();
    abortAllCuaSessions();
  }
  sseBroker.broadcastUserEvent('preferences_updated');
  res.json(updated);
});

app.get('/api/billing', (_req, res) => res.json(getBilling()));
app.patch('/api/billing', (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  const numericFields = ['usagePercent', 'usedCredits', 'totalCredits', 'resetsInDays', 'priceMonthly'];
  const invalidBilling =
    numericFields.some((f) => body[f] !== undefined && (typeof body[f] !== 'number' || !Number.isFinite(body[f]) || (body[f] as number) < 0)) ||
    (body.plan !== undefined && !['free', 'pro', 'pro2', 'pro3', 'pro4'].includes(body.plan as string)) ||
    (body.planLabel !== undefined && typeof body.planLabel !== 'string') ||
    (body.multiplier !== undefined && !['1x', '2x', '10x', '20x'].includes(body.multiplier as string)) ||
    (body.autoTopup !== undefined && typeof body.autoTopup !== 'boolean');
  if (invalidBilling) {
    res.status(400).json({ error: 'Invalid billing settings.' });
    return;
  }
  const updated = updateBilling(req.body);
  sseBroker.broadcastUserEvent('billing_updated');
  res.json(updated);
});
app.post('/api/billing/plan', (req, res) => {
  const { plan, multiplier } = req.body as { plan: 'pro' | 'pro2' | 'pro3'; multiplier?: '1x' | '10x' | '20x' };
  if (!['pro', 'pro2', 'pro3'].includes(plan) ||
      (multiplier !== undefined && !['1x', '10x', '20x'].includes(multiplier))) {
    res.status(400).json({ error: 'Invalid billing plan.' });
    return;
  }
  const map = {
    pro: { planLabel: 'mark pro', totalCredits: 1000, priceMonthly: 20, multiplier: '1x' as const },
    pro2: { planLabel: 'mark pro²', totalCredits: 5000, priceMonthly: 100, multiplier: '10x' as const },
    pro3: { planLabel: 'mark pro³', totalCredits: 12000, priceMonthly: 200, multiplier: (multiplier === '20x' ? '20x' : '10x') as '10x' | '20x' },
  };
  const cfg = map[plan] || map.pro;
  const cur = getBilling();
  const updated = updateBilling({
    plan,
    ...cfg,
    usagePercent: Math.min(100, Math.round((cur.usedCredits / cfg.totalCredits) * 100)),
  });
  sseBroker.broadcastUserEvent('billing_updated');
  res.json(updated);
});

app.get('/api/wallet', (_req, res) => res.json(getWallet()));
app.patch('/api/wallet', (req, res) => {
  const patch = req.body ?? {};
  const allowed = ['frozen', 'holderName', 'autoReload', 'isDefault', 'monthlyLimitCents', 'perTxnLimitCents'];
  if (Object.keys(patch).some((key) => !allowed.includes(key) ||
      (key === 'holderName' ? typeof patch[key] !== 'string' :
        key.endsWith('Cents') ? !Number.isSafeInteger(patch[key]) || patch[key] < 0 : typeof patch[key] !== 'boolean'))) {
    res.status(400).json({ error: 'Invalid Mark Card settings.' });
    return;
  }
  const updated = updateWallet(patch);
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json(updated);
});
app.post('/api/wallet/topup', (req, res) => {
  const amount = req.body?.amountDollars;
  const amountCents = typeof amount === 'number' ? Math.round(amount * 100) : 0;
  const cur = getWallet();
  if (typeof amount !== 'number' || amountCents < 500 || amount !== amountCents / 100 ||
      !Number.isSafeInteger(cur.balanceCents + amountCents)) {
    res.status(400).json({ error: 'Enter a valid top-up of at least $5.00.' });
    return;
  }
  const updated = updateWallet({ balanceCents: cur.balanceCents + amountCents });
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json(updated);
});
app.post('/api/wallet/redeem', (_req, res) => {
  const cur = getWallet();
  if (cur.rewardsCents <= 0) {
    res.json(cur);
    return;
  }
  const updated = updateWallet({
    balanceCents: cur.balanceCents + cur.rewardsCents,
    rewardsCents: 0,
  });
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json(updated);
});

app.get('/api/scheduled-tasks', (_req, res) => res.json({ tasks: getScheduledTasks() }));
const scheduleError = 'Add a name, prompt and a schedule such as “Every day at 09:00”, “Every Sunday at 9:00 AM” or “Every 15 minutes”.';
app.post('/api/scheduled-tasks', (req, res) => {
  const fields = scheduledTaskInput(req.body ?? {});
  if (!fields) {
    res.status(400).json({ error: scheduleError });
    return;
  }
  const task: ScheduledTaskItem = { ...fields, id: uid('task'), runs: [] };
  saveScheduledTask(task);
  sseBroker.broadcastUserEvent('scheduled_tasks_updated');
  res.status(201).json({ task });
});
app.patch('/api/scheduled-tasks/:id', (req, res) => {
  const cur = getScheduledTasks().find((t) => t.id === req.params.id);
  if (!cur) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const fields = scheduledTaskInput(req.body ?? {}, cur);
  if (!fields) {
    res.status(400).json({ error: scheduleError });
    return;
  }
  const task = { ...cur, ...fields };
  saveScheduledTask(task);
  sseBroker.broadcastUserEvent('scheduled_tasks_updated');
  res.json({ task });
});
app.post('/api/scheduled-tasks/:id/run', async (req, res) => {
  const cur = getScheduledTasks().find((t) => t.id === req.params.id);
  if (!cur) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  try {
    res.json(await runScheduledTaskWithSilence(cur));
  } catch (err) {
    if (err instanceof ScheduleBusyError) res.status(409).json({ error: err.message });
    else res.status(502).json({ error: 'Run failed. Review the chat before retrying.' });
  }
});

// Spotify desktop (MPRIS) connection: live availability is name presence on
// the session bus only; `connected` is the explicit persisted opt-in.
app.get('/api/spotify/status', async (_req, res) => {
  res.json(await getSpotifyStatus());
});

app.post('/api/spotify/connect', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) {
    denySensitiveWrite(res);
    return;
  }
  res.json(await connectSpotify());
});

app.post('/api/spotify/disconnect', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) {
    denySensitiveWrite(res);
    return;
  }
  res.json(await disconnectSpotify());
});

app.get('/api/connectors', (_req, res) => res.json({ connectors: getConnectors() }));
app.post('/api/connectors/:id/toggle', async (req, res) => {
  const { connected, accountLabel } = req.body as { connected: boolean; accountLabel?: string };
  if ((connected !== undefined && typeof connected !== 'boolean') ||
      (accountLabel !== undefined && typeof accountLabel !== 'string')) {
    res.status(400).json({ error: 'Invalid connector toggle.' });
    return;
  }
  // Spotify replaces the fake toggle: same loopback/same-origin guard and
  // the real explicit opt-in (see server/spotify.ts).
  if (req.params.id === 'spotify') {
    if (!sensitiveWriteAllowed(req)) {
      denySensitiveWrite(res);
      return;
    }
    const spotify = Boolean(connected) ? await connectSpotify() : await disconnectSpotify();
    const updated = getConnectors().find((c) => c.id === 'spotify');
    if (!updated) {
      res.status(404).json({ error: 'Connector not found' });
      return;
    }
    sseBroker.broadcastUserEvent('connectors_updated');
    res.json({ connector: updated, spotify });
    return;
  }
  const updated = toggleConnector(req.params.id, Boolean(connected), accountLabel);
  if (!updated) {
    res.status(404).json({ error: 'Connector not found' });
    return;
  }
  sseBroker.broadcastUserEvent('connectors_updated');
  res.json({ connector: updated });
});

app.get('/api/memory', (_req, res) => res.json({ memories: getMemories() }));

// Layered memory retrieval: ranked relevant memories for a query, and the exact
// context block injected into the agent system prompt.
app.get('/api/memory/relevant', (req, res) => {
  const query = String(req.query.q || '');
  const rawLimit = Number(req.query.limit);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(30, rawLimit)) : 8;
  res.json({ ok: true, query, memories: searchMemories(query, limit) });
});

// Synthesized user profile (grouped, deduped, compact).
app.get('/api/memory/profile', (_req, res) => {
  res.json({ ok: true, lines: profileLines() });
});

// Safe vibe snapshot only (counts/trait bands — never raw samples or memory text).
app.get('/api/vibe-profile', (_req, res) => {
  const snapshot = getVibeProfileSnapshot();
  res.json({ ok: true, profile: snapshot, ...snapshot });
});

// Run cross-corpus consolidation (merge near-duplicates + decay stale facts).
app.post('/api/memory/consolidate', (_req, res) => {
  const result = consolidateMemories();
  sseBroker.broadcastUserEvent('memory_updated', { consolidation: result });
  res.json({ ok: true, ...result });
});

app.get('/api/memory/context', (req, res) => {
  const conversationId = req.query.conversationId ? String(req.query.conversationId) : undefined;
  const query = String(req.query.q || '');
  const ctx = buildAgentMemoryContext({ conversationId, query, trackAccess: false });
  res.json({
    ok: true,
    prompt: ctx.prompt,
    profile: ctx.profile,
    relevant: ctx.relevant,
    lastSession: ctx.lastSession,
    precisIndex: ctx.precisIndex,
  });
});

app.get('/api/conversations/:id/precis', (req, res) => {
  const precis = getSessionPrecis(req.params.id);
  if (!precis) {
    res.status(404).json({ ok: false, error: 'No précis for conversation' });
    return;
  }
  res.json({ ok: true, precis });
});
app.post('/api/memory', (req, res) => {
  const { content, scope } = req.body as { content: string; scope?: 'personal' | 'preferences' | 'projects' | 'organization' };
  const fact = typeof content === 'string' ? content.trim() : '';
  if (!fact || containsSensitiveMemory(fact)) {
    res.status(400).json({ ok: false, error: !fact ? 'Memory content is required' : 'Sensitive information cannot be saved to memory' });
    return;
  }
  if (scope !== undefined && !(['personal', 'preferences', 'projects', 'organization'] as string[]).includes(scope)) {
    res.status(400).json({ ok: false, error: 'Invalid memory scope.' });
    return;
  }
  const existing = getMemories().find((memory) => memory.status === 'accepted' && memory.content === fact);
  if (existing) {
    const memory = existing.sourceType === 'manual' ? existing : { ...existing, sourceType: 'manual' as const, updatedAt: new Date().toISOString() };
    if (memory !== existing) {
      saveMemory(memory);
      sseBroker.broadcastUserEvent('memory_updated');
    }
    res.json({ memory });
    return;
  }
  const item = {
    id: uid('mem'),
    content: fact,
    scope: scope || 'personal',
    status: 'accepted' as const,
    source: 'Manual entry',
    sourceType: 'manual' as const,
    createdAt: new Date().toISOString(),
  };
  saveMemory(item);
  sseBroker.broadcastUserEvent('memory_updated');
  res.status(201).json({ memory: item });
});
app.patch('/api/memory/:id', (req, res) => {
  const existing = getMemories().find((m) => m.id === req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const contentEdited = req.body?.content !== undefined && req.body.content !== existing.content;
  if (contentEdited) {
    const fact = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    if (!fact || containsSensitiveMemory(fact)) {
      res.status(400).json({ ok: false, error: !fact ? 'Memory content is required' : 'Sensitive information cannot be saved to memory' });
      return;
    }
  }
  const patchBody = req.body as Record<string, unknown>;
  if ((patchBody.scope !== undefined && !(['personal', 'preferences', 'projects', 'organization'] as unknown[]).includes(patchBody.scope)) ||
      (patchBody.status !== undefined && !(['accepted', 'pending', 'rejected'] as unknown[]).includes(patchBody.status)) ||
      (patchBody.tags !== undefined && (!Array.isArray(patchBody.tags) || patchBody.tags.some((t) => typeof t !== 'string'))) ||
      (patchBody.confidence !== undefined && (typeof patchBody.confidence !== 'number' || !Number.isFinite(patchBody.confidence) || patchBody.confidence < 0 || patchBody.confidence > 1)) ||
      (patchBody.pinned !== undefined && typeof patchBody.pinned !== 'boolean') ||
      (patchBody.accessCount !== undefined && (typeof patchBody.accessCount !== 'number' || !Number.isFinite(patchBody.accessCount) || patchBody.accessCount < 0))) {
    res.status(400).json({ ok: false, error: 'Invalid memory fields.' });
    return;
  }
  const updated = {
    ...existing,
    ...req.body,
    id: existing.id,
    createdAt: existing.createdAt,
    ...(contentEdited ? { sourceType: 'manual' as const } : {}),
    updatedAt: new Date().toISOString(),
  };
  saveMemory(updated);
  sseBroker.broadcastUserEvent('memory_updated');
  res.json({ memory: updated });
});
app.delete('/api/memory/:id', (req, res) => {
  deleteMemory(req.params.id);
  sseBroker.broadcastUserEvent('memory_updated');
  res.json({ ok: true });
});

app.get('/api/export', (_req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="mark-data-export.json"');
  res.setHeader('Cache-Control', 'no-store');
  const { apiKeys, projectLockPin, connectedBrowserCdpUrl, customProvider, ...preferences } = getPreferences();
  const messages = db.prepare('SELECT * FROM messages ORDER BY createdAt, rowid').all().map(rowToMessage);
  res.json({
    exportedAt: new Date().toISOString(),
    preferences,
    billing: getBilling(),
    conversations: listConversations(true),
    messages,
    projects: getProjects(),
    homeCards: getHomeCards(),
    scheduledTasks: getScheduledTasks(),
    memories: getMemories(),
  });
});

// Mark Core (Anvaya.sh forked headless Mark backend)
app.get('/api/mark-core/status', async (_req, res) => {
  try {
    const status = await getMarkCoreStatus();
    res.json({
      ...status,
      agent: status.agent || 'Mark',
      institute: status.institute || 'Anvaya.sh',
      vendor: 'Anvaya.sh' as const,
      engine: 'mark-core' as const,
      guiRemoved: true,
      tuiRemoved: true,
      available: Boolean(status.ok || status.running),
      headless: true,
      toolsCount: status.identity?.toolsCount,
      version: status.version || '1.0.0',
    });
  } catch (err) {
    res.json({
      ok: false,
      running: false,
      available: false,
      headless: true,
      url: getMarkCoreBaseUrl(),
      agent: 'Mark',
      institute: 'Anvaya.sh',
      vendor: 'Anvaya.sh' as const,
      engine: 'mark-core' as const,
      guiRemoved: true,
      tuiRemoved: true,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// Safe Filesystem Directory Picker for Projects
const HOME_DIR = os.homedir();
const TMP_DIR = path.resolve(os.tmpdir());

function isAllowedFsPath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  return (
    resolved === HOME_DIR ||
    resolved.startsWith(HOME_DIR + path.sep) ||
    resolved === TMP_DIR ||
    resolved.startsWith(TMP_DIR + path.sep)
  );
}

function listSubdirectories(dirPath: string): FsDirEntry[] {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const dirs: FsDirEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.') && entry.name !== '.mark') continue;
    if (entry.name === 'node_modules') continue;
    const full = path.join(dirPath, entry.name);
    let hasChildren = false;
    try {
      const sub = fs.readdirSync(full, { withFileTypes: true });
      hasChildren = sub.some((s) => s.isDirectory() && !s.name.startsWith('.'));
    } catch {
      hasChildren = false;
    }
    dirs.push({ name: entry.name, path: full, hasChildren });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return dirs;
}

function handleFsList(req: Request, res: Response) {
  const raw = typeof req.query.path === 'string' ? req.query.path : '';
  if (raw.includes('\0')) {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }
  const defaultRoot = path.join(HOME_DIR, 'Desktop');
  const requested = raw.trim()
    ? raw.trim() === '~'
      ? HOME_DIR
      : raw.trim().startsWith('~/')
      ? path.join(HOME_DIR, raw.trim().slice(2))
      : raw.trim()
    : fs.existsSync(defaultRoot)
    ? defaultRoot
    : HOME_DIR;

  const resolved = path.resolve(requested);
  if (!isAllowedFsPath(resolved)) {
    res.status(403).json({ error: 'Path outside allowed user workspace' });
    return;
  }
  let isDir = false;
  let dirs: FsDirEntry[] = [];
  try {
    isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
    if (isDir) dirs = listSubdirectories(resolved);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      res.status(403).json({ error: 'Directory is not readable' });
      return;
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      res.status(404).json({ error: 'Directory not found' });
      return;
    }
    throw err;
  }
  if (!isDir) {
    res.status(404).json({ error: 'Directory not found' });
    return;
  }

  const parent = path.dirname(resolved);
  const parentPath = parent !== resolved && isAllowedFsPath(parent) ? parent : null;
  res.json({
    path: resolved,
    parentPath,
    dirs,
  });
}

function handleFsMkdir(req: Request, res: Response) {
  const { parentPath, name } = (req.body || {}) as { parentPath?: string; name?: string };
  if ((parentPath !== undefined && typeof parentPath !== 'string') ||
      (name !== undefined && typeof name !== 'string')) {
    res.status(400).json({ error: 'Folder name and parent path must be strings.' });
    return;
  }
  const rawParent = String(parentPath || '').trim() || path.join(HOME_DIR, 'Desktop');
  const rawName = String(name || '').trim();
  if (!rawName || rawParent.includes('\0') || rawName.includes('\0')) {
    res.status(400).json({ error: 'Folder name is required' });
    return;
  }
  if (rawName === '.' || rawName === '..' || rawName.includes('/') || rawName.includes('\\')) {
    res.status(400).json({ error: 'Invalid folder name' });
    return;
  }
  const resolvedParent = path.resolve(rawParent);
  if (!isAllowedFsPath(resolvedParent)) {
    res.status(403).json({ error: 'Parent path outside allowed user workspace' });
    return;
  }
  if (!fs.existsSync(resolvedParent) || !fs.statSync(resolvedParent).isDirectory()) {
    res.status(404).json({ error: 'Parent directory not found' });
    return;
  }
  const target = path.join(resolvedParent, rawName);
  if (!isAllowedFsPath(target)) {
    res.status(403).json({ error: 'Target path outside allowed user workspace' });
    return;
  }
  try {
    let targetIsDir = false;
    if (fs.existsSync(target)) {
      try { targetIsDir = fs.statSync(target).isDirectory(); } catch { targetIsDir = false; }
      if (!targetIsDir) {
        res.status(409).json({ error: 'A file or folder already exists there.' });
        return;
      }
    }
    fs.mkdirSync(target, { recursive: true });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code === 'EEXIST') {
      res.status(409).json({ error: 'A file or folder already exists there.' });
      return;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      res.status(403).json({ error: 'Folder could not be created.' });
      return;
    }
    throw err;
  }
  let dirs: FsDirEntry[] = [];
  try { dirs = listSubdirectories(resolvedParent); } catch { dirs = []; }
  const parent = path.dirname(resolvedParent);
  res.status(201).json({
    ok: true,
    dir: { name: rawName, path: target, hasChildren: false },
    path: resolvedParent,
    parentPath: parent !== resolvedParent && isAllowedFsPath(parent) ? parent : null,
    dirs,
  });
}

app.get('/api/fs/dirs', handleFsList);
app.get('/api/fs/list', handleFsList);
app.post('/api/fs/dirs', handleFsMkdir);
app.post('/api/fs/mkdir', handleFsMkdir);

// Daily Memory Extraction
app.post('/api/memory/extract-daily', async (req, res) => {
  try {
    const opts = (req.body || {}) as { date?: string; query?: string; useLlm?: boolean };
    if ((opts.date !== undefined && typeof opts.date !== 'string') ||
        (opts.query !== undefined && typeof opts.query !== 'string') ||
        (opts.useLlm !== undefined && typeof opts.useLlm !== 'boolean')) {
      res.status(400).json({ ok: false, error: 'Invalid extraction options.' });
      return;
    }
    const result = await extractDailyMemories(db, opts);
    updatePreferences({ lastDailyMemoryAt: Date.now() });
    sseBroker.broadcastUserEvent('memory_updated');
    sseBroker.broadcastUserEvent('preferences_updated');
    res.json(result);
  } catch (err) {
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

// Micro-VM Endpoints
app.get('/api/microvm/status', async (_req, res) => {
  res.json(await getMicroVmStatus());
});

app.post('/api/microvm/start', async (req, res) => {
  const startOpts = (req.body || {}) as { workspacePath?: unknown; browserProfilePath?: unknown };
  if ((startOpts.workspacePath !== undefined && typeof startOpts.workspacePath !== 'string') ||
      (startOpts.browserProfilePath !== undefined && typeof startOpts.browserProfilePath !== 'string')) {
    res.status(400).json({ ok: false, error: 'Micro-VM path options must be strings.' });
    return;
  }
  try {
    const status = await startMicroVm(req.body || {});
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/microvm/stop', async (_req, res) => {
  res.json(await stopMicroVm());
});

app.post('/api/microvm/screenshot', async (_req, res) => {
  try {
    res.json(await captureMicroVmScreenshot());
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/microvm/exec', async (req, res) => {
  const { command, timeoutMs } = (req.body || {}) as { command?: string; timeoutMs?: number };
  if (typeof command !== 'string' || !command.trim()) {
    res.status(400).json({ ok: false, exitCode: 1, stdout: '', stderr: 'Command is required' });
    return;
  }
  if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) {
    res.status(400).json({ ok: false, exitCode: 1, stdout: '', stderr: 'timeoutMs must be a number.' });
    return;
  }
  res.json(await execInMicroVm(command, timeoutMs));
});

// Browser workspace and agent controls
app.get('/api/browser/status', async (req, res) => {
  const cdpUrl = typeof req.query.cdpUrl === 'string' ? req.query.cdpUrl : undefined;
  if (cdpUrl) {
    res.json(await getBrowserStatus(cdpUrl));
    return;
  }
  res.json(await getAgentBrowserStatus());
});

app.post('/api/browser/launch', async (req, res) => {
  const launchOpts = (req.body || {}) as { cdpPort?: unknown; startUrl?: unknown; userDataDir?: unknown; headed?: unknown };
  if ((launchOpts.cdpPort !== undefined && (typeof launchOpts.cdpPort !== 'number' || !Number.isFinite(launchOpts.cdpPort))) ||
      (launchOpts.startUrl !== undefined && typeof launchOpts.startUrl !== 'string') ||
      (launchOpts.userDataDir !== undefined && typeof launchOpts.userDataDir !== 'string') ||
      (launchOpts.headed !== undefined && typeof launchOpts.headed !== 'boolean')) {
    res.status(400).json({ ok: false, error: 'Invalid browser launch options.' });
    return;
  }
  const launched = await launchConnectedBrowser(req.body || {});
  if (launched.connected) markAgentBrowserActivity('user', 'launch');
  res.json(launched);
});

app.get('/api/browser/preview', async (req, res) => {
  const launch = req.query.launch === '1' || req.query.launch === 'true';
  const preview = await captureAgentBrowserPreview(launch);
  res.json(preview);
});

app.post('/api/browser/goto', async (req, res) => {
  const body = (req.body || {}) as { url?: string; source?: string };
  if ((body.url !== undefined && typeof body.url !== 'string') ||
      (body.source !== undefined && typeof body.source !== 'string')) {
    res.status(400).json({ ok: false, error: 'url and source must be strings.' });
    return;
  }
  const source = body.source === 'agent' ? 'agent' : 'user';
  if (source === 'agent' && isComputerUseAborted()) {
    res.status(409).json({ ok: false, error: 'Computer Use is paused by Emergency Stop' });
    return;
  }
  const result = await agentBrowserGoto(String(body.url || ''), source);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/browser/input', async (req, res) => {
  const body = (req.body || {}) as { kind?: string; source?: string };
  const kinds = ['click', 'dblclick', 'mouse_move', 'wheel', 'key', 'text', 'insert_text', 'history', 'reload', 'cursor_click', 'cursor_type'];
  if (!body.kind || !kinds.includes(body.kind)) {
    res.status(400).json({ ok: false, error: 'Invalid input kind' });
    return;
  }
  const inputRecord = body as Record<string, unknown>;
  if ((inputRecord.text !== undefined && typeof inputRecord.text !== 'string') ||
      (inputRecord.key !== undefined && typeof inputRecord.key !== 'string') ||
      (inputRecord.tabId !== undefined && typeof inputRecord.tabId !== 'string') ||
      (inputRecord.url !== undefined && typeof inputRecord.url !== 'string') ||
      (inputRecord.selector !== undefined && typeof inputRecord.selector !== 'string') ||
      ['x', 'y', 'deltaY'].some((k) => inputRecord[k] !== undefined && (typeof inputRecord[k] !== 'number' || !Number.isFinite(inputRecord[k])))) {
    res.status(400).json({ ok: false, error: 'Invalid browser input fields.' });
    return;
  }
  const source = body.source === 'agent' ? 'agent' : 'user';
  const { source: _ignored, engine: _engine, ...input } = body as any;
  if (source === 'agent' && isComputerUseAborted()) {
    res.status(409).json({ ok: false, error: 'Computer Use is paused by Emergency Stop' });
    return;
  }
  if (input.tabId && (!useMarkBrowser() || !(await markBrowserStatus()).tabs.some(t => t.id === input.tabId && t.active))) {
    res.status(409).json({ ok: false, error: 'The active tab changed. Check the preview first.' });
    return;
  }
  const result = await dispatchAgentBrowserInput(input, source);
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/browser/attach', async (req, res) => {
  const { cdpUrl } = (req.body || {}) as { cdpUrl?: string };
  if (cdpUrl !== undefined && typeof cdpUrl !== 'string') {
    res.status(400).json({ ok: false, error: 'cdpUrl must be a string.' });
    return;
  }
  res.json(await attachBrowserCdp(cdpUrl));
});

app.post('/api/agent-browser/tabs', async (req, res) => {
  const { action, tabId } = req.body ?? {};
  if (!useMarkBrowser() || !['create', 'select', 'close'].includes(action) ||
      (action !== 'create' && (typeof tabId !== 'string' || !tabId.trim()))) {
    res.status(400).json({ ok: false, error: 'Invalid Mark Browser tab request.' });
    return;
  }
  try {
    if (action === 'create') {
      selectMarkPage(await (await getMarkContext()).newPage());
    } else {
      const page = await getMarkPage(tabId);
      if (action === 'close') await page.close();
    }
    markAgentBrowserActivity('user', action);
    res.json({ ok: true });
  } catch {
    res.status(409).json({ ok: false, error: 'The tab is no longer available.' });
  }
});

app.post('/api/agent-browser/resume', async (req, res) => {
  if (req.get('sec-fetch-site') === 'cross-site') {
    res.status(403).json({ ok: false, error: 'Resume from the Mark workspace.' });
    return;
  }
  const tabId = req.body?.tabId;
  if (!useMarkBrowser() || typeof tabId !== 'string' || !tabId ||
      !(await markBrowserStatus()).tabs.some((tab) => tab.active && tab.id === tabId)) {
    res.status(409).json({ ok: false, error: 'This tab is no longer active. Refresh the browser preview.' });
    return;
  }
  const result = await resumeMarkPage(await getMarkPage(tabId));
  if (!result.allowed) {
    res.status(409).json({ ok: false, error: result.message });
    return;
  }
  markAgentBrowserActivity('user', 'resume');
  res.json({ ok: true });
});

app.post('/api/browser/action', async (req, res) => {
  if (req.body?.engine != null && !['mark', 'mark-firefox', 'chromium-cdp', 'microvm', 'zen'].includes(req.body.engine)) {
    res.status(400).json({ ok: false, error: 'Unknown browser engine.' });
    return;
  }
  if (req.body?.action !== undefined && typeof req.body.action !== 'string') {
    res.status(400).json({ ok: false, error: 'Action must be a string.' });
    return;
  }
  if (!req.body?.action || isComputerUseAborted()) {
    res.status(400).json({ ok: false, error: isComputerUseAborted() ? 'Computer Use is paused by Emergency Stop' : 'Action required' });
    return;
  }
  const act = String((req.body as { action?: string })?.action || '');
  if (!routesToMark(req.body.engine) && (act === 'cursor_click' || act === 'cursor_type')) {
    if (req.body.tabId || useMarkBrowser() || (req.body.engine && req.body.engine !== 'chromium-cdp')) {
      res.status(400).json({ ok: false, error: 'Cannot route cursor to this browser target.' });
      return;
    }
    const body = (req.body || {}) as { x?: number; y?: number; text?: string };
    if ((act === 'cursor_click' && (typeof body.x !== 'number' || !Number.isFinite(body.x) || typeof body.y !== 'number' || !Number.isFinite(body.y))) ||
        (act === 'cursor_type' && body.text !== undefined && typeof body.text !== 'string')) {
      res.status(400).json({ ok: false, error: 'Invalid cursor input.' });
      return;
    }
    const cursorResult = act === 'cursor_click'
      ? await agentCursorClick(Number(body.x), Number(body.y), 'agent')
      : await agentCursorType(String(body.text || ''), 'agent');
    if (cursorResult.ok) markAgentBrowserActivity('agent', act);
    res.status(cursorResult.ok ? 200 : 400).json({ ok: cursorResult.ok, action: act, summary: cursorResult.summary, url: cursorResult.url, title: cursorResult.title, error: cursorResult.error });
    return;
  }
  const result = await runBrowserAction(req.body);
  if (result.ok || result.verificationRequired) {
    // Agent (or UI) browser use: surface the live mini-preview in Home.
    markAgentBrowserActivity('agent', String((req.body as { action?: string })?.action || 'browser_action'));
  }
  res.status(result.ok ? 200 : 400).json(result);
});

// Computer Use Endpoints (strict hostControlAllowed permission gate)
app.get('/api/computer-use/status', async (_req, res) => {
  res.json(await getComputerUseStatus());
});

app.post('/api/computer-use/action', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) {
    denySensitiveWrite(res);
    return;
  }
  const result = await runComputerUseAction(req.body || {});
  if (result.statusCode === 403 || !result.allowed) {
    res.status(403).json(result);
    return;
  }
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/computer-use/abort', (_req, res) => {
  closeAllTerminalSessions();
  abortAllCuaSessions();
  res.json(abortComputerUse());
});

app.post('/api/computer-use/reset-abort', (req, res) => {
  if (!sensitiveWriteAllowed(req)) {
    denySensitiveWrite(res);
    return;
  }
  res.json(resetComputerUseAbort());
});

app.get('/api/computer-use/logs', (req, res) => {
  const limit = Number(req.query.limit || 50);
  res.json({ logs: listComputerUseLogs(Number.isFinite(limit) ? limit : 50) });
});

// Scoped desktop driver route. Status is safe capability metadata for the UI.
// Actions require the per-attempt X-Mark-CUA-Token issued to Python Core for
// a verified scoped desktop task run; browser cross-site calls are refused outright,
// and the token is never accepted from query/body or the model.
app.get('/api/cua/status', async (_req, res) => {
  res.json(await getCuaStatus());
});

app.post('/api/cua/action', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) {
    res.status(403).json({ ok: false, error: 'CUA actions are accepted only from Mark Core on a loopback, same-origin context.', code: 'sensitive_write_forbidden' });
    return;
  }
  const outcome = await executeCuaAction({ token: req.get('x-mark-cua-token'), body: req.body });
  res.status(outcome.status).json(outcome.body);
});

// Interactive POSIX PTY Terminal Endpoints
app.get('/api/terminal/sessions', (req, res) => {
  const includeBuffer = req.query.buffer === '1' || req.query.buffer === 'true';
  res.json({ sessions: listTerminalSessions(includeBuffer) });
});

app.get('/api/terminal/stream', (req, res) => {
  sseBroker.subscribe('terminal', res, {
    event: 'terminal_snapshot',
    data: { sessions: listTerminalSessions(true) },
  }, sseLastEventId(req));
});

app.post('/api/terminal/sessions', (req, res) => {
  const { id, title, cwd, sandbox, cols, rows } = (req.body || {}) as {
    id?: string;
    title?: string;
    cwd?: string;
    sandbox?: TerminalSandboxMode;
    cols?: number;
    rows?: number;
  };
  if ((id !== undefined && typeof id !== 'string') ||
      (title !== undefined && typeof title !== 'string') ||
      (cwd !== undefined && typeof cwd !== 'string') ||
      (sandbox !== undefined && !(['host', 'bwrap', 'microvm'] as string[]).includes(sandbox)) ||
      (cols !== undefined && (typeof cols !== 'number' || !Number.isFinite(cols))) ||
      (rows !== undefined && (typeof rows !== 'number' || !Number.isFinite(rows)))) {
    res.status(400).json({ ok: false, error: 'Invalid terminal session request.' });
    return;
  }
  // createTerminalSession always runs a host shell (legacy bwrap/microvm
  // requests are mapped to host inside), so every creation needs Host
  // Control — not only an explicit sandbox:'host'.
  if (!getPreferences().hostControlAllowed) {
    res.status(403).json({ ok: false, error: 'Host terminal requires Host Control permission' });
    return;
  }
  let session: ReturnType<typeof createTerminalSession>;
  try {
    session = createTerminalSession({ id, title, cwd, sandbox, cols, rows });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (message.includes('session limit')) {
      res.status(409).json({ ok: false, error: message });
      return;
    }
    if (message.includes('Host')) {
      res.status(403).json({ ok: false, error: 'Host terminal requires Host Control permission' });
      return;
    }
    throw err;
  }
  res.status(201).json({ session });
});

app.get('/api/terminal/sessions/:id', (req, res) => {
  const session = getTerminalSession(req.params.id);
  if (!session) {
    res.status(404).json({ error: 'Terminal session not found' });
    return;
  }
  res.json({ session });
});

app.post('/api/terminal/sessions/:id/exec', async (req, res) => {
  const { command, cwd, sandbox, timeoutMs, approveElevated } = (req.body || {}) as {
    command?: string;
    cwd?: string;
    sandbox?: TerminalSandboxMode;
    timeoutMs?: number;
    approveElevated?: boolean;
  };
  if (typeof command !== 'string' || !command.trim()) {
    res.status(400).json({ ok: false, error: 'command is required' });
    return;
  }
  if ((cwd !== undefined && typeof cwd !== 'string') ||
      (sandbox !== undefined && !(['host', 'bwrap', 'microvm'] as string[]).includes(sandbox)) ||
      (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs))) ||
      (approveElevated !== undefined && typeof approveElevated !== 'boolean')) {
    res.status(400).json({ ok: false, error: 'Invalid terminal exec request.' });
    return;
  }
  const result = await execInTerminalSession({
    sessionId: req.params.id,
    cwd,
    sandbox,
    command,
    timeoutMs,
    approveElevated,
  });
  if (result.blocked) {
    res.status(403).json(result);
    return;
  }
  if (result.needsApproval) {
    res.status(409).json(result);
    return;
  }
  res.json(result);
});

app.post('/api/terminal/sessions/:id/input', (req, res) => {
  const { data } = (req.body || {}) as { data?: string };
  if (typeof data !== 'string') {
    res.status(400).json({ ok: false, error: 'data string required' });
    return;
  }
  const ok = writeTerminalInput(req.params.id, data);
  res.status(ok ? 200 : 404).json({ ok });
});

app.post('/api/terminal/sessions/:id/resize', (req, res) => {
  const { cols, rows } = (req.body || {}) as { cols?: number; rows?: number };
  if ((cols !== undefined && (typeof cols !== 'number' || !Number.isFinite(cols))) ||
      (rows !== undefined && (typeof rows !== 'number' || !Number.isFinite(rows)))) {
    res.status(400).json({ ok: false, error: 'cols and rows must be numbers.' });
    return;
  }
  const ok = resizeTerminalSession(req.params.id, Number(cols || 110), Number(rows || 30));
  res.status(ok ? 200 : 404).json({ ok });
});

app.post('/api/terminal/sessions/:id/signal', (req, res) => {
  const { sig } = (req.body || {}) as { sig?: 'SIGINT' | 'SIGTERM' | 'SIGKILL' };
  if (sig !== undefined && !(['SIGINT', 'SIGTERM', 'SIGKILL'] as string[]).includes(sig)) {
    res.status(400).json({ ok: false, error: 'Invalid signal.' });
    return;
  }
  const ok = signalTerminalSession(req.params.id, sig || 'SIGTERM');
  res.status(ok ? 200 : 404).json({ ok });
});

app.delete('/api/terminal/sessions/:id', (req, res) => {
  res.json({ ok: closeTerminalSession(req.params.id) });
});

// Zen Browser Companion Bridge & Session Sync Endpoints
app.get('/api/zen-bridge/status', (_req, res) => {
  res.json(getZenBridgeStatus());
});

app.post('/api/zen-bridge/install-manifest', (req, res) => {
  // Installing a native-messaging host is a sensitive write: loopback, same-origin only.
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  res.json(installZenNativeMessagingHost());
});

app.post('/api/zen-bridge/action', async (req, res) => {
  // Driving the Zen bridge is a sensitive write: loopback, same-origin only.
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const result = await sendZenCommand((req.body || {}) as Record<string, unknown>);
  res.status(result.ok === true ? 200 : 400).json(result);
});

app.post('/api/zen-bridge/sync-session', async (req, res) => {
  // Injecting signed-in Zen cookies into Mark Browser is a sensitive write:
  // loopback, same-origin request context only (the explicit click path).
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  // This explicit user-facing route is the ONLY sync caller allowed to
  // launch Mark Browser (Gecko) for the injection. Generic/agent
  // runBrowserAction({ action: 'sync_from_zen' }) defaults to
  // launchIfNeeded: false and never launches silently.
  const synced = await syncAgentBrowserFromZen({ launchIfNeeded: true });
  res.status(synced.ok ? 200 : 400).json({
    ok: synced.ok,
    action: 'sync_from_zen',
    tabs: synced.tabs ?? [],
    ...(synced.summary ? { summary: synced.summary } : {}),
    ...(synced.error ? { error: synced.error } : {}),
    data: {
      cookiesSynced: synced.cookiesSynced,
      zenSyncedCookies: synced.zenSyncedCookies,
      markBrowserSyncedCookies: synced.zenSyncedCookies,
      launchedMarkBrowser: synced.launchedMarkBrowser,
      ...(synced.originsCount !== undefined ? { originsCount: synced.originsCount } : {}),
    },
  });
});

app.post('/api/zen-bridge/open-debugging', async (req, res) => {
  // Launching Zen is a host action: loopback, same-origin only (like sync-session).
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const manifest = installZenNativeMessagingHost();
  const opened = await runComputerUseAction({
    mode: 'host',
    action: 'launch_app',
    appCommand: 'zen-browser --new-tab about:debugging#/runtime/this-firefox',
  });
  res.json({
    ok: opened.ok,
    manifestPath: manifest.manifestPath,
    extensionDir: manifest.extensionDir,
    note: opened.ok
      ? 'Opened Zen about:debugging — click Load Temporary Add-on and pick extensions/mark-zen-bridge/manifest.json'
      : opened.error,
  });
});

app.post('/api/zen-bridge/extension-reply', (req, res) => {
  // Replies can carry synced cookies: same sensitive-write gate as sync-session.
  // (The extension now replies via the native port only; this route stays for
  // in-flight replies but must never accept unauthenticated cookie injection.)
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  const { reqId, result } = (req.body || {}) as { reqId?: string; result?: Record<string, unknown> };
  if (reqId) handleExtensionResponse(reqId, result || {});
  res.json({ ok: true });
});

// Groq Whisper Audio Transcription (Mic)
app.post('/api/transcribe', audioUpload.single('audio'), async (req, res) => {
  if (!req.file) {
    res.status(400).json({ ok: false, text: '', error: 'Audio file is required' });
    return;
  }
  const prefs = getPreferences();
  const groqKey = ((typeof prefs.apiKeys?.groq === 'string' ? prefs.apiKeys.groq : '') || process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) {
    res.status(400).json({
      ok: false,
      needsKey: true,
      text: '',
      error: 'Groq API key is not set. Add it in Settings → API Keys & Models for Whisper mic transcription.',
    });
    return;
  }
  try {
    const form = new FormData();
    const blob = new Blob([new Uint8Array(req.file.buffer)], {
      type: req.file.mimetype || 'audio/webm',
    });
    form.append('file', blob, req.file.originalname || 'recording.webm');
    form.append('model', 'whisper-large-v3-turbo');
    form.append('response_format', 'json');

    const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${groqKey}` },
      body: form,
    });
    if (!groqRes.ok) {
      const errText = await groqRes.text().catch(() => '');
      res.status(groqRes.status).json({
        ok: false,
        text: '',
        error: `Groq Whisper failed (${groqRes.status}): ${errText.slice(0, 200)}`,
      });
      return;
    }
    const data = (await groqRes.json()) as { text?: string };
    res.json({
      ok: true,
      text: String(data.text || '').trim(),
      provider: 'groq',
      model: 'whisper-large-v3-turbo',
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      text: '',
      error: err instanceof Error ? err.message : 'Transcription error',
    });
  }
});

// Gemini Live Audio Session Config & Push-to-Talk Voice Turn
app.get('/api/live/config', (_req, res) => {
  const prefs = getPreferences();
  const geminiApiKey = ((typeof prefs.apiKeys?.gemini === 'string' ? prefs.apiKeys.gemini : '') || process.env.GEMINI_API_KEY || '').trim();
  const hasGeminiKey = Boolean(geminiApiKey);
  const hasGroqKey = Boolean(((typeof prefs.apiKeys?.groq === 'string' ? prefs.apiKeys.groq : '') || process.env.GROQ_API_KEY || '').trim());
  const liveModel = typeof prefs.liveModel === 'string' && prefs.liveModel ? prefs.liveModel : 'gemini-3.8-live';
  const baseWs =
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  res.json({
    hasGeminiKey,
    ...(hasGeminiKey ? { geminiApiKey } : {}),
    liveModel,
    vibeFragment: buildVibePromptFragment(),
    wsEndpoint: hasGeminiKey ? `${baseWs}?key=${encodeURIComponent(geminiApiKey)}` : baseWs,
    antigravitySupportsLiveAudio: false,
    hasGroqKey,
  });
});

app.post('/api/live/turn', async (req, res) => {
  const { transcript, conversationId } = (req.body || {}) as {
    transcript?: string;
    conversationId?: string;
  };
  if (conversationId != null && typeof conversationId !== 'string') {
    res.status(400).json({ error: 'Invalid conversation.' });
    return;
  }
  const trimmed = typeof transcript === 'string' ? transcript.trim() : '';
  if (!trimmed) {
    res.status(400).json({ ok: false, reply: '', conversationId: conversationId || 'conv-main', error: 'Transcript is required' });
    return;
  }
  const convId = conversationId || 'conv-main';
  if (taskBlocksSend(convId, res)) return;
  const now = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    convId,
    'Mark Thread',
    null,
    now,
    now
  );
  const userMsg: ChatMessage = {
    id: uid('msg'),
    conversationId: convId,
    role: 'user',
    content: trimmed,
    createdAt: now,
    readAt: now,
  };
  saveMessage(userMsg);
  sseBroker.emit(`conv:${convId}`, 'message_added', userMsg);

  try {
    const assistantMsg = await runAgentTurn({
      conversationId: convId,
      userText: trimmed,
      userMessageId: userMsg.id,
    });
    res.json({
      ok: true,
      reply: assistantMsg.content,
      conversationId: convId,
      userMessage: userMsg,
      assistantMessage: assistantMsg,
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      reply: '',
      conversationId: convId,
      userMessage: userMsg,
      error: err instanceof Error ? err.message : 'Live voice turn failed',
    });
  }
});

// Handoff² Batch & Parallel Execution, Vault, Approvals, Specialties, Wide Research, Dream, Calls & Mail
app.post('/api/handoff/batch', async (req, res) => {
  const batchBody = (req.body || {}) as Record<string, unknown>;
  if (!stringFieldsValid(batchBody, ['target', 'cdpUrl', 'goal', 'specialtyId', 'approvalId', 'saveAsSpecialtyName', 'saveAsSpecialtyDescription']) ||
      (batchBody.actions !== undefined && !validHandoffActions(batchBody.actions))) {
    res.status(400).json({ ok: false, error: 'Invalid handoff batch request.' });
    return;
  }
  try {
    const result = await executeHandoffBatch(req.body || {});
    sseBroker.broadcastUserEvent('handoff_updated', { runId: result.id, ok: result.ok });
    res.json(result);
  } catch (err) {
    res.status(500).json({
      id: uid('hr'),
      ok: false,
      target: 'browser-cdp',
      durationMs: 0,
      batchesSaved: 0,
      steps: [],
      error: err instanceof Error ? err.message : String(err),
      createdAt: Date.now(),
    });
  }
});

app.post('/api/handoff/parallel', async (req, res) => {
  const parallelBody = (req.body || {}) as Record<string, unknown>;
  const targetsValid = parallelBody.targets === undefined || (
    Array.isArray(parallelBody.targets) && parallelBody.targets.every((t) =>
      isPlainRecord(t) &&
      stringFieldsValid(t as Record<string, unknown>, ['name', 'target', 'cdpUrl', 'goal', 'specialtyId', 'approvalId']) &&
      ((t as Record<string, unknown>).actions === undefined || validHandoffActions((t as Record<string, unknown>).actions))));
  if (!targetsValid) {
    res.status(400).json({ ok: false, error: 'Invalid parallel handoff request.' });
    return;
  }
  try {
    const result = await executeParallelHandoff(req.body || { targets: [] });
    sseBroker.broadcastUserEvent('handoff_updated', { batchId: result.id, ok: result.ok });
    res.json(result);
  } catch (err) {
    res.status(500).json({
      id: uid('ph'),
      ok: false,
      durationMs: 0,
      concurrency: 0,
      results: [],
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/handoff/runs', (req, res) => {
  const limit = Number(req.query.limit || 30);
  res.json({ runs: listHandoffRuns(Number.isFinite(limit) ? limit : 30) });
});

app.get('/api/vault/secrets', (_req, res) => {
  res.json({ secrets: listVaultSecrets(), keyStorage: getVaultKeyStorageInfo() });
});

app.get('/api/vault/handles', (_req, res) => {
  // Strictly opaque handle metadata for LLM agent use (never passwords/loginIds/totp)
  res.json({ handles: listVaultHandlesForModel() });
});

app.post('/api/vault/secrets', (req, res) => {
  const { label, domain, kind, value, loginId, totpSecret, handle, approved } = (req.body || {}) as {
    label?: string;
    domain?: string;
    kind?: 'login' | 'api_key' | 'payment_card';
    value?: string;
    loginId?: string;
    totpSecret?: string;
    handle?: string;
    approved?: boolean;
  };
  if ([label, domain, value, loginId, totpSecret, handle].some((v) => v !== undefined && typeof v !== 'string') ||
      typeof label !== 'string' || !label.trim() || typeof value !== 'string' || !value.trim()) {
    res.status(400).json({ error: 'Label and value are required' });
    return;
  }
  if (kind !== undefined && !(['login', 'api_key', 'payment_card'] as string[]).includes(kind)) {
    res.status(400).json({ error: 'Invalid secret kind.' });
    return;
  }
  if (approved !== undefined && typeof approved !== 'boolean') {
    res.status(400).json({ error: 'approved must be a boolean.' });
    return;
  }
  try {
    const secret = storeVaultSecret({
      label: label.trim(),
      domain: domain?.trim(),
      kind: kind || 'api_key',
      value: value.trim(),
      loginId: loginId?.trim() || undefined,
      totpSecret: totpSecret?.trim() || undefined,
      handle: handle?.trim() || undefined,
      approved: typeof approved === 'boolean' ? approved : undefined,
    });
    sseBroker.broadcastUserEvent('vault_updated');
    res.status(201).json({ secret });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/vault/blind-fill', async (req, res) => {
  const { secretId, target, fields, approvalId, submit, targetUrl } = (req.body || {}) as {
    secretId?: string;
    target?: 'browser' | 'microvm' | 'zen' | 'desktop';
    fields?: Array<'login_id' | 'password' | 'totp' | 'secret'>;
    approvalId?: string;
    submit?: boolean;
    targetUrl?: string;
  };
  if (typeof secretId !== 'string' || !secretId.trim()) {
    res.status(400).json({ ok: false, error: 'secretId or handle is required' });
    return;
  }
  if ((target !== undefined && !(['browser', 'microvm', 'zen', 'desktop'] as string[]).includes(target)) ||
      (fields !== undefined && (!Array.isArray(fields) || fields.some((f) => typeof f !== 'string'))) ||
      (submit !== undefined && typeof submit !== 'boolean') ||
      (approvalId !== undefined && typeof approvalId !== 'string') ||
      (targetUrl !== undefined && typeof targetUrl !== 'string')) {
    res.status(400).json({ ok: false, error: 'Invalid blind-fill request.' });
    return;
  }
  const result = await blindFillVaultTarget({
    secretId: secretId.trim(),
    target: target || 'browser',
    fields,
    approvalId,
    submit,
    targetUrl,
  });
  sseBroker.broadcastUserEvent('vault_updated');
  if (result.needsApproval) {
    res.status(409).json(result);
    return;
  }
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/vault/keychain/migrate', (_req, res) => {
  const out = migrateVaultKeyToKeychain();
  sseBroker.broadcastUserEvent('vault_updated');
  res.status(out.ok ? 200 : 400).json(out);
});

app.delete('/api/vault/secrets/:id', (req, res) => {
  deleteVaultSecret(req.params.id);
  sseBroker.broadcastUserEvent('vault_updated');
  res.json({ ok: true });
});

app.get('/api/approvals', (req, res) => {
  const status = typeof req.query.status === 'string' ? (req.query.status as any) : undefined;
  res.json({ approvals: listApprovalRequests(status) });
});

app.post('/api/approvals', (req, res) => {
  const { kind, title, description, domain, secretId, toolName, metadata, ttlSeconds } = (req.body || {}) as {
    kind?: ApprovalKind;
    title?: string;
    description?: string;
    domain?: string;
    secretId?: string;
    toolName?: string;
    metadata?: Record<string, unknown>;
    ttlSeconds?: number;
  };
  if (typeof kind !== 'string' || !kind.trim() || typeof title !== 'string' || !title.trim() ||
      (description !== undefined && typeof description !== 'string') ||
      (domain !== undefined && typeof domain !== 'string') ||
      (secretId !== undefined && typeof secretId !== 'string') ||
      (toolName !== undefined && typeof toolName !== 'string') ||
      (metadata !== undefined && (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))) ||
      (ttlSeconds !== undefined && (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)))) {
    res.status(400).json({ error: 'Approval kind and title are required' });
    return;
  }
  const approval = requestApprovalGate({
    kind,
    title: title.trim(),
    description: String(description || title).trim(),
    domain: domain?.trim(),
    secretId: secretId?.trim(),
    toolName: toolName?.trim(),
    metadata,
    ttlSeconds,
  });
  sseBroker.broadcastUserEvent('approvals_updated', { approvalId: approval.id });
  res.status(201).json({ approval });
});

app.post('/api/approvals/:id/resolve', (req, res) => {
  const { approved } = (req.body || {}) as { approved?: boolean };
  // A truthy string like "false" must never approve: boolean or 400.
  if (typeof approved !== 'boolean') {
    res.status(400).json({ error: 'approved must be a boolean.' });
    return;
  }
  const resolved = resolveMarkApproval(req.params.id, approved);
  if (!resolved) {
    res.status(404).json({ error: 'Approval request not found' });
    return;
  }
  sseBroker.broadcastUserEvent('approvals_updated', { approvalId: resolved.id, status: resolved.status });
  res.json({ approval: resolved });
});

app.get('/api/specialties', (_req, res) => {
  res.json({ specialties: listSpecialties() });
});

app.post('/api/specialties', (req, res) => {
  const { name, description, steps, triggerPattern } = (req.body || {}) as {
    name?: string;
    description?: string;
    steps?: string[];
    triggerPattern?: string;
  };
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Specialty name is required' });
    return;
  }
  if ((description !== undefined && typeof description !== 'string') ||
      (triggerPattern !== undefined && typeof triggerPattern !== 'string') ||
      (steps !== undefined && !Array.isArray(steps))) {
    res.status(400).json({ error: 'Invalid specialty fields.' });
    return;
  }
  const specialty = saveSpecialty({
    name: name.trim(),
    description: String(description || '').trim(),
    steps: Array.isArray(steps)
      ? steps.map((s) => (typeof s === 'string' ? s : JSON.stringify(s)))
      : [],
    triggerPattern: triggerPattern?.trim(),
  });
  if (process.env.MARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    void syncMarkSpecialty({
      id: specialty.id,
      name: specialty.name,
      description: specialty.description,
      steps: specialty.steps,
      triggerPattern: specialty.triggerPattern,
    }).catch(() => undefined);
  }
  sseBroker.broadcastUserEvent('specialties_updated');
  res.status(201).json({ specialty });
});

app.post('/api/specialties/:id/run', async (req, res) => {
  const sp = getSpecialty(req.params.id);
  if (!sp) {
    res.status(404).json({ error: 'Specialty not found' });
    return;
  }
  if ((req.body as { goal?: unknown } | undefined)?.goal !== undefined &&
      typeof (req.body as { goal?: unknown }).goal !== 'string') {
    res.status(400).json({ error: 'goal must be a string.' });
    return;
  }
  if ((req.body as { actions?: unknown } | undefined)?.actions !== undefined &&
      !validHandoffActions((req.body as { actions?: unknown }).actions)) {
    res.status(400).json({ error: 'actions must be an array of action objects.' });
    return;
  }
  const result = await executeHandoffBatch({
    ...(req.body || {}),
    specialtyId: sp.id,
    goal: (req.body as any)?.goal || `Replay Specialty: ${sp.name}`,
    actions: Array.isArray((req.body as any)?.actions) ? (req.body as any).actions : [],
  });
  res.json({ specialty: sp, result });
});

app.delete('/api/specialties/:id', (req, res) => {
  deleteSpecialty(req.params.id);
  sseBroker.broadcastUserEvent('specialties_updated');
  res.json({ ok: true });
});

app.post('/api/research/wide', async (req, res) => {
  const { query, topics } = (req.body || {}) as { query?: string; topics?: string[] };
  if ((query !== undefined && typeof query !== 'string') ||
      (topics !== undefined && (!Array.isArray(topics) || topics.some((t) => typeof t !== 'string')))) {
    res.status(400).json({ error: 'Research query must be a string and topics a string array' });
    return;
  }
  if (!query?.trim() && (!Array.isArray(topics) || topics.length === 0)) {
    res.status(400).json({ error: 'Research query or topics array is required' });
    return;
  }
  const result = await runWideResearch(String(query || topics?.join(' vs ') || '').trim(), topics);
  res.json(result);
});

app.post('/api/memory/dream', async (req, res) => {
  if (!sensitiveWriteAllowed(req)) { denySensitiveWrite(res); return; }
  try {
    const decide = (prompt: string) => Promise.race<string>([
      decideToolFree(prompt),
      new Promise<string>((_, reject) => setTimeout(() => reject(new Error('dream decide timed out')), 20000)),
    ]);
    const result = await runDreamNow({ decide, trigger: 'manual' });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/calls', (_req, res) => {
  res.json({ calls: listPhoneCalls() });
});

app.post('/api/calls', (req, res) => {
  const { targetName, phoneNumber, purpose, requireApproval } = (req.body || {}) as {
    targetName?: string;
    phoneNumber?: string;
    purpose?: string;
    requireApproval?: boolean;
  };
  if (typeof purpose !== 'string' || !purpose.trim()) {
    res.status(400).json({ error: 'Call purpose is required' });
    return;
  }
  if ((targetName !== undefined && typeof targetName !== 'string') ||
      (phoneNumber !== undefined && typeof phoneNumber !== 'string') ||
      (requireApproval !== undefined && typeof requireApproval !== 'boolean')) {
    res.status(400).json({ error: 'Invalid call request.' });
    return;
  }
  const call = initiateMarkCall({
    targetName: targetName?.trim() || 'Outbound Contact',
    phoneNumber,
    purpose: purpose.trim(),
    requireApproval,
  });
  res.status(201).json({ call });
});

app.post('/api/calls/:id/end', (req, res) => {
  const { note } = (req.body || {}) as { note?: string };
  if (note !== undefined && typeof note !== 'string') {
    res.status(400).json({ error: 'note must be a string.' });
    return;
  }
  const call = endMarkCall(req.params.id, note);
  if (!call) {
    res.status(404).json({ error: 'Call not found' });
    return;
  }
  res.json({ call });
});

app.get('/api/mail', (_req, res) => {
  res.json({ messages: listMailMessages() });
});

app.post('/api/mail/draft', (req, res) => {
  const { from, to, subject, body, domain } = (req.body || {}) as {
    from?: string;
    to?: string[];
    subject?: string;
    body?: string;
    domain?: string;
  };
  if ((from !== undefined && typeof from !== 'string') ||
      (subject !== undefined && typeof subject !== 'string') ||
      (body !== undefined && typeof body !== 'string') ||
      (domain !== undefined && typeof domain !== 'string')) {
    res.status(400).json({ error: 'Invalid mail draft.' });
    return;
  }
  if (!Array.isArray(to) || to.length === 0 || to.some((r) => typeof r !== 'string' || !r.trim())) {
    res.status(400).json({ error: 'Recipients array (to) is required' });
    return;
  }
  const mail = createMailDraft({
    from,
    to,
    subject: subject || '(no subject)',
    body: body || '',
    domain,
  });
  res.status(201).json({ mail });
});

app.post('/api/mail/:id/send', (req, res) => {
  try {
    const existing = listMailMessages(100).find((m) => m.id === req.params.id) || null;
    if (!existing && !Array.isArray((req.body || {}).to)) {
      res.status(404).json({ error: 'Mail draft not found' });
      return;
    }
    const mail = dispatchMailMessage(req.body || {}, existing);
    res.json({ mail });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Keep API misses and parser/upload failures out of the SPA HTML fallback.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Unknown API route.' });
});
const apiError: express.ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const large = err.code === 'LIMIT_FILE_SIZE';
    res.status(large ? 413 : 400).json({ ok: false, error: large ? 'File exceeds the upload limit.' : 'Invalid upload.', code: large ? 'payload_too_large' : 'invalid_upload' });
    return;
  }
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
    const large = err.type === 'entity.too.large';
    res.status(large ? 413 : 400).json({ ok: false, error: large ? 'Request is too large.' : 'Invalid JSON body.', code: large ? 'payload_too_large' : 'invalid_json' });
    return;
  }
  const status = typeof err?.status === 'number' ? err.status
    : typeof err?.statusCode === 'number' ? err.statusCode : undefined;
  if (status !== undefined && status >= 400 && status < 500) {
    res.status(status).json({ ok: false, error: 'Request failed.', code: errorCodeForStatus(status) });
    return;
  }
  console.error('API request failed:', err instanceof Error ? err.name : 'Unknown error');
  res.status(500).json({ ok: false, error: 'Mark could not complete the request.', code: 'internal_error' });
};
// Global (not /api-scoped) so non-/api JSON routes such as /trpc also answer
// with the JSON error shape instead of Express's HTML error page.
app.use(apiError);

// Serve production Vite bundle when built
const distDir = path.resolve(process.cwd(), 'dist');
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

const isMainModule =
  Boolean(process.argv[1]) &&
  (() => {
    try {
      return fs.realpathSync(process.argv[1]) === fs.realpathSync(new URL(import.meta.url).pathname);
    } catch {
      return process.argv[1] === new URL(import.meta.url).pathname;
    }
  })();

if (isMainModule) {
  for (const task of getScheduledTasks()) {
    const repaired = repairSchedule(task);
    if (repaired !== task) saveScheduledTask(repaired);
  }
  // An interrupted process cannot complete an in-memory Home action.
  db.prepare("UPDATE home_cards SET taskState = 'idle' WHERE taskState = 'working'").run();
  if (process.env.MARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    startZenBridgeSocketServer();
    try {
      installZenNativeMessagingHost();
    } catch (err) {
      console.error('Zen native messaging manifest warning:', err);
    }
    ensureMarkCoreRunning().catch((err) => {
      console.error('Mark Core startup warning:', err);
    });
    setTimeout(() => { void ensureAgentBrowserOnBoot().catch(() => {}); }, 2500);
  }
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Mark API listening on http://localhost:${PORT}`);
  });
  setInterval(() => { void runSchedulerTickOnce(); }, 60_000);
}

async function runScheduledTasksTick(): Promise<void> {
    const due = getScheduledTasks().filter((t) => t.enabled && Date.parse(t.nextRunAt) <= Date.now());
    for (const candidate of due) {
      // A previous item may have taken longer than a tick. Recheck the claim.
      const task = getScheduledTasks().find((t) => t.id === candidate.id);
      if (!task?.enabled || task.nextRunAt !== candidate.nextRunAt) continue;
      const staleKind: ScheduleTaskKind = /briefing/i.test(task.name) ? 'briefing' : /watch|price/i.test(task.name) ? 'watch' : 'task';
      const stale = stalenessDecision({ kind: staleKind, scheduledForIso: task.nextRunAt });
      if (stale.action === 'skip_stale') {
        const next = nextRunFor(task.cronOrInterval, new Date(), task.nextRunAt);
        if (next) saveScheduledTask({ ...task, nextRunAt: next.nextRunAt });
        sseBroker.broadcastUserEvent('scheduled_tasks_updated', { taskId: task.id, skippedStale: true });
        console.info(`[schedule] ${describeSkip(staleKind)} (${task.name})`);
        continue;
      }
      try {
        const schedResult = await runScheduledTaskWithSilence(task, { advanceNextRun: true });
        if (schedResult && !schedResult.suppressed) {
          try { notificationStore.push({ kind: 'scheduled_done', title: task.name, body: 'Scheduled task finished.' }); } catch { /* best-effort */ }
        }
      } catch (err) {
        if (!(err instanceof ScheduleBusyError)) console.error('Scheduler run failed:', err);
      }
    }
}

export interface SchedulerTickSteps {
  scheduled?: () => Promise<void>;
  paced?: () => Promise<void>;
  autonomy?: () => Promise<void>;
}

let schedulerTickInFlight: Promise<void> | null = null;

/**
 * One scheduler pass (due scheduled tasks, paced follow-ups, autonomy tick).
 * Overlapping interval fires are skipped while a previous pass is still
 * running, and no step failure can escape as an unhandled rejection.
 */
export async function runSchedulerTickOnce(steps: SchedulerTickSteps = {}): Promise<'ran' | 'skipped'> {
  if (schedulerTickInFlight) return 'skipped';
  // Claim the guard before the tick IIFE runs any step synchronously, so a
  // step that re-enters runSchedulerTickOnce in its synchronous prefix is
  // also skipped instead of starting an overlapping pass.
  let finishTick!: () => void;
  const inFlight = new Promise<void>((resolve) => { finishTick = resolve; });
  schedulerTickInFlight = inFlight;
  const tick = (async () => {
    try {
      await (steps.scheduled ?? runScheduledTasksTick)();
    } catch (err) {
      console.error('Scheduler tick failed:', err);
    }
    try {
      await (steps.paced ?? (() => runDuePacedFollowUps({ store: pacedStore })))();
    } catch (err) {
      console.error('Paced follow-ups failed:', err);
    }
    try {
      await (steps.autonomy ?? (() => runAutonomyTick({ decide: (prompt) => decideToolFree(prompt) })))();
    } catch (err) {
      console.error('Autonomy tick failed:', err);
    }
  })();
  try {
    await tick;
    return 'ran';
  } finally {
    if (schedulerTickInFlight === inFlight) schedulerTickInFlight = null;
    finishTick();
  }
}
