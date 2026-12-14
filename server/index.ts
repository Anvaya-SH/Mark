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
  FsDirEntry,
  HomeCard,
  ProactivityCardPayload,
  ProjectItem,
  ScheduledTaskItem,
} from '../shared/types.ts';
import {
  db,
  deleteHomeCard,
  deleteMemory,
  deleteSpecialty,
  deleteVaultSecret,
  getBilling,
  getConnectors,
  getHomeCards,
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
  listHandoffRuns,
  listMailMessages,
  listPhoneCalls,
  listSpecialties,
  listVaultSecrets,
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
  updatePreferences,
  updateWallet,
} from './db.ts';
import { sseBroker } from './sse.ts';
import { HARK_CONTRACT } from './hark.ts';
import { runAgentTurn } from './agent.ts';
import {
  createHomePanelLive,
  listHomePanels,
  removeHomePanelLive,
  updateHomePanelLive,
} from './homePanels.ts';
import { executeHandoffBatch, executeParallelHandoff } from './handoff.ts';
import {
  createMailDraft,
  dispatchMailMessage,
  endHarkCall,
  initiateHarkCall,
  runMemoryDream,
  runScheduledTaskWithSilence,
  runWideResearch,
} from './harkCapabilities.ts';
import {
  listVaultHandlesForModel,
  requestApprovalGate,
  resolveHarkApproval,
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
  completeLarkCoreOAuth,
  ensureLarkCoreRunning,
  getLarkCoreOAuthStatus,
  getLarkCoreStatus,
  importLarkCoreOAuth,
  logoutLarkCoreOAuth,
  startLarkCoreOAuth,
  syncLarkSpecialty,
} from './larkCoreClient.ts';
import { extractDailyMemories } from './memoryEngine.ts';
import {
  captureMicroVmScreenshot,
  execInMicroVm,
  getMicroVmStatus,
  startMicroVm,
  stopMicroVm,
} from './microvm.ts';
import {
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
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 15 * 1024 * 1024 } });
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

export const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use('/uploads', express.static(UPLOAD_DIR));

const CREATE_EXAMPLES = {
  title: 'Create a new panel',
  examples: [
    { text: 'Monitor GitHub repos & CI build status', icons: ['GitHub'] },
    { text: 'Track my weekly deep work focus streak', icons: ['Lark'] },
    { text: 'Live Hacker News front-page stories panel', icons: ['HackerNews'] },
    { text: 'Track my package deliveries in real time', icons: ['Amazon', 'UPS'] },
  ],
};

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'lark-api', timestamp: new Date().toISOString() });
});

const execFileAsync = promisify(execFile);
let agyCache: { ts: number; authenticated: boolean; models: { id: string; label: string }[] } | null = null;

app.get('/api/antigravity/status', async (_req, res) => {
  let oauthStatus: Record<string, unknown> = { connected: false, method: 'omniroute-antigravity-oauth' };
  if (process.env.LARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    try {
      oauthStatus = await getLarkCoreOAuthStatus();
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

// OmniRoute-method Google Antigravity OAuth routes (proxied to Lark Core)
app.get('/api/auth/antigravity/status', async (_req, res) => {
  try {
    const status = await getLarkCoreOAuthStatus();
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
    const redirectUri =
      (req.body as { redirectUri?: string })?.redirectUri ||
      `${proto}://${host}/api/auth/antigravity/callback`;
    const result = await startLarkCoreOAuth(redirectUri);
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.get('/api/auth/antigravity/callback', async (req, res) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : undefined;
  const errParam = typeof req.query.error === 'string' ? req.query.error : '';
  if (errParam) {
    res.status(400).send(`<h2>Google Antigravity OAuth denied</h2><p>${errParam}</p>`);
    return;
  }
  if (!code) {
    res.status(400).send('<h2>Missing OAuth authorization code</h2>');
    return;
  }
  try {
    const host = req.get('host') || `127.0.0.1:${PORT}`;
    const proto = req.protocol || 'http';
    const result = await completeLarkCoreOAuth({
      code,
      state,
      redirectUri: `${proto}://${host}/api/auth/antigravity/callback`,
    });
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: true });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html><html><body style="font-family:Inter,sans-serif;background:#111;color:#f5f5f7;padding:40px;text-align:center">
      <h2>Google Antigravity OAuth Connected</h2>
      <p>${String((result as any).email || 'Authenticated')} · Project: ${String((result as any).projectId || 'auto-discovered')}</p>
      <p>You can close this tab and return to Lark.</p>
      <script>setTimeout(() => window.close(), 1200);</script>
    </body></html>`);
  } catch (err) {
    res.status(500).send(`<h2>OAuth exchange failed</h2><pre>${err instanceof Error ? err.message : String(err)}</pre>`);
  }
});

app.post('/api/auth/antigravity/import', async (req, res) => {
  const { input, redirectUri } = (req.body || {}) as { input?: string; redirectUri?: string };
  if (!input?.trim()) {
    res.status(400).json({ ok: false, error: 'Callback URL or refresh token is required' });
    return;
  }
  try {
    const result = await importLarkCoreOAuth(input.trim(), redirectUri);
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: Boolean(result.connected) });
    res.json(result);
  } catch (err) {
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/auth/antigravity/logout', async (_req, res) => {
  try {
    const result = await logoutLarkCoreOAuth();
    agyCache = null;
    sseBroker.broadcastUserEvent('antigravity_oauth_updated', { connected: false });
    res.json(result);
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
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

// Hark feature contract (docs/hark-feature-spec.md, server/hark.ts)
app.get('/api/hark/contract', (_req, res) => {
  res.json(HARK_CONTRACT);
});

app.get('/api/hark/routes', (_req, res) => {
  res.json({ routes: HARK_CONTRACT.routes });
});

app.get('/api/hark/tools', (_req, res) => {
  res.json({ tools: HARK_CONTRACT.toolRegistry });
});

app.get('/api/hark/cards', (_req, res) => {
  res.json({
    presentationKinds: HARK_CONTRACT.presentationKinds,
    homeCardKinds: HARK_CONTRACT.homeCardKinds,
  });
});

app.get('/api/hark/flags', (_req, res) => {
  res.json({ flags: getPreferences().harkFlags ?? {} });
});

app.post('/api/hark/flags', (req, res) => {
  const { key, enabled } = req.body as { key?: string; enabled?: boolean };
  if (typeof key !== 'string' || !key.trim() || typeof enabled !== 'boolean') {
    res.status(400).json({ error: 'Expected body { key: string, enabled: boolean }' });
    return;
  }
  const current = getPreferences().harkFlags ?? {};
  const updated = updatePreferences({ harkFlags: { ...current, [key]: enabled } });
  res.json({ flags: updated.harkFlags ?? {} });
});

app.get('/api/hark/plans', (_req, res) => {
  res.json({ plans: HARK_CONTRACT.plans });
});

// SSE sync streams matching Hark protocol
app.get('/api/sync/conversation', (req, res) => {
  const conversationId = String(req.query.conversationId || 'conv-main');
  const messages = getMessages(conversationId);
  sseBroker.subscribe(`conv:${conversationId}`, res, {
    event: 'snapshot',
    data: { conversationId, messages },
  });
});

app.get('/api/sync/poll', (req, res) => {
  const conversationId = String(req.query.conversationId || 'conv-main');
  res.json({ conversationId, messages: getMessages(conversationId) });
});

app.get('/api/user/events', (_req, res) => {
  sseBroker.subscribe('user:events', res, {
    event: 'ready',
    data: { ts: new Date().toISOString() },
  });
});

app.get('/api/user/events/poll', (_req, res) => {
  res.json({ ok: true, ts: new Date().toISOString() });
});

// Messages & Agent execution
app.get('/api/conversations/:id/messages', (req, res) => {
  res.json({ messages: getMessages(req.params.id) });
});

app.post('/api/conversations/:id/messages', async (req, res) => {
  const conversationId = req.params.id;
  const { content, replyToMessageId, attachments, projectId } = req.body as {
    content?: string;
    replyToMessageId?: string;
    attachments?: ChatMessage['attachments'];
    projectId?: string;
  };
  const trimmed = String(content || '').trim();
  if (!trimmed && (!attachments || attachments.length === 0)) {
    res.status(400).json({ error: 'Empty message' });
    return;
  }

  // Ensure conversation exists
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    conversationId,
    projectId ? 'Project Thread' : 'Lark Thread',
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
  saveMessage(userMsg);
  sseBroker.emit(`conv:${conversationId}`, 'message_added', userMsg);

  res.status(202).json({ userMessage: userMsg });

  runAgentTurn({
    conversationId,
    userText: trimmed || `Analyze uploaded file: ${attachments?.[0]?.name || 'attachment'}`,
    userMessageId: userMsg.id,
    projectId,
  }).catch((err) => {
    console.error('Agent error:', err);
  });
});

app.post('/api/conversations/:convId/choices/:msgId', async (req, res) => {
  const { convId, msgId } = req.params;
  const { answers, summaryText } = req.body as { answers: Record<number, string[]>; summaryText: string };
  const msg = getMessageById(msgId);
  if (!msg || !msg.presentation?.choices) {
    res.status(404).json({ error: 'Choices message not found' });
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
  await runAgentTurn({
    conversationId: convId,
    userText: `Selected options: ${summaryText}`,
    userMessageId: userMsg.id,
  });
});

app.post('/api/conversations/:convId/action-items/:msgId/toggle', (req, res) => {
  const { convId, msgId } = req.params;
  const { itemId } = req.body as { itemId: string };
  const msg = getMessageById(msgId);
  if (!msg || !msg.presentation?.actionItems) {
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
  if (!msg || !msg.presentation?.order) {
    res.status(404).json({ error: 'Order not found' });
    return;
  }
  const wallet = getWallet();
  if (wallet.frozen) {
    res.status(400).json({ error: 'Lark Card is currently frozen. Unfreeze it in Wallet first.' });
    return;
  }
  const numStr = msg.presentation.order.total.figure.replace(/[^0-9.]/g, '');
  const cents = Math.round(Number(numStr || '15.39') * 100);
  if (wallet.balanceCents < cents) {
    res.status(400).json({ error: 'Insufficient Lark Card balance' });
    return;
  }
  const cashback = Math.round(cents * wallet.cashbackRate);
  updateWallet({
    balanceCents: wallet.balanceCents - cents,
    rewardsCents: wallet.rewardsCents + cashback,
    transactions: [
      {
        id: uid('tx'),
        merchant: msg.presentation.order.merchant,
        domain: msg.presentation.order.site,
        amountCents: cents,
        status: 'settled',
        date: new Date().toISOString(),
        cashbackCents: cashback,
      },
      ...wallet.transactions,
    ],
  });

  const updated: ChatMessage = {
    ...msg,
    updatedAt: new Date().toISOString(),
    presentation: {
      ...msg.presentation,
      order: { ...msg.presentation.order, status: 'paid' },
    },
  };
  saveMessage(updated);
  sseBroker.emit(`conv:${convId}`, 'message_updated', updated);
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json({ message: updated, wallet: getWallet() });
});

app.post('/api/conversations/:convId/call/:msgId/end', (req, res) => {
  const { convId, msgId } = req.params;
  const msg = getMessageById(msgId);
  if (!msg || !msg.presentation?.callPlan) {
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
  const queryText = prompt || task || payloadPrompt || payloadTask || 'Complete home card action';

  const mostRecentConversationId = (
    db.prepare('SELECT id FROM conversations ORDER BY updatedAt DESC LIMIT 1').get() as { id: string } | undefined
  )?.id;
  const conversationId =
    (typeof requestedConversationId === 'string' && requestedConversationId.trim()) ||
    card.conversationId ||
    mostRecentConversationId ||
    'conv-main';
  const nowIso = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    conversationId,
    'Lark Thread',
    null,
    nowIso,
    nowIso
  );

  const isHarkLaunchVideoCard =
    card.id === 'hc-hark-launch-video' ||
    payloadPrompt === 'Show me the Hark launch video in chat to learn how it works' ||
    queryText === 'Show me the Hark launch video in chat to learn how it works';

  saveHomeCard({ ...card, taskState: 'working', updatedAt: new Date().toISOString() });
  sseBroker.broadcastUserEvent('home_cards_updated');

  const createdAtMs = Date.now();
  const userMsg: ChatMessage = isHarkLaunchVideoCard
    ? {
        id: uid('msg'),
        conversationId,
        role: 'user',
        content: 'Show me the Hark launch video',
        presentation: {
          kind: 'text',
          triggeredChip: {
            verb: 'Show',
            text: 'me the Hark launch video in chat to learn how it works',
            brand: 'Hark',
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

  if (isHarkLaunchVideoCard) {
    const assistantMsg: ChatMessage = {
      id: uid('msg'),
      conversationId,
      role: 'assistant',
      content: "Here's the Hark launch video — see what Hark can do.",
      presentation: {
        kind: 'links',
        links: [
          {
            url: 'https://www.youtube.com/watch?v=0PSV7e1KawA',
            title: 'Watch — Hark launch video',
            siteName: 'youtube.com',
            description: 'See what Hark can do',
            favicon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=64',
            domain: 'youtube.com',
          },
        ],
      },
      createdAt: new Date(createdAtMs + 1).toISOString(),
    };
    saveMessage(assistantMsg);
    sseBroker.emit(`conv:${conversationId}`, 'message_added', assistantMsg);

    const updatedCard: HomeCard = {
      ...card,
      taskState: 'done',
      conversationId,
      messageId: assistantMsg.id,
      payload: {
        ...payload,
        sentence: 'Sent the Hark launch event in your chat',
        done: { action: 'Sent', sentence: 'Sent the Hark launch event in your chat' },
      },
      updatedAt: new Date().toISOString(),
    };
    saveHomeCard(updatedCard);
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
    return;
  }

  const assistantMsg = await runAgentTurn({ conversationId, userText: queryText, userMessageId: userMsg.id });
  const buttonRecord = (Array.isArray(payload.buttons) ? payload.buttons[0] : undefined) as
    | Record<string, unknown>
    | undefined;
  const buttonDone = buttonRecord?.done as { action: string; sentence: string } | undefined;
  const topDone = payload.done as { action: string; sentence: string } | undefined;
  const resolvedDone = topDone || buttonDone;
  const updatedCard: HomeCard = {
    ...card,
    taskState: 'done',
    conversationId,
    messageId: assistantMsg.id,
    payload: resolvedDone ? { ...payload, done: resolvedDone } : payload,
    updatedAt: new Date().toISOString(),
  };
  saveHomeCard(updatedCard);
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
  const prompt = String(body.prompt || body.title || '').trim();
  if (!prompt) {
    res.status(400).json({ ok: false, error: 'prompt or title is required' });
    return;
  }
  try {
    const { card } = await createHomePanelLive({
      title: typeof body.title === 'string' ? body.title : undefined,
      prompt,
      goal: typeof body.goal === 'number' ? body.goal : undefined,
      unit: typeof body.unit === 'string' ? body.unit : undefined,
      quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
      items: Array.isArray(body.items) ? (body.items as Array<{ id?: string; label: string; block?: string; done?: boolean }>) : undefined,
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
  const result = updateHomePanelLive({
    panelId: req.params.id,
    targetTitle: typeof body.targetTitle === 'string' ? body.targetTitle : undefined,
    newTitle: typeof body.newTitle === 'string' ? body.newTitle : undefined,
    goal: typeof body.goal === 'number' ? body.goal : undefined,
    unit: typeof body.unit === 'string' ? body.unit : undefined,
    quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
    addButtons: Array.isArray(body.addButtons) ? body.addButtons.map(Number) : undefined,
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
  const result = updateHomePanelLive({
    panelId: typeof body.panelId === 'string' ? body.panelId : undefined,
    targetTitle: typeof body.targetTitle === 'string' ? body.targetTitle : typeof body.title === 'string' ? body.title : undefined,
    newTitle: typeof body.newTitle === 'string' ? body.newTitle : undefined,
    goal: typeof body.goal === 'number' ? body.goal : undefined,
    unit: typeof body.unit === 'string' ? body.unit : undefined,
    quickButtons: Array.isArray(body.quickButtons) ? body.quickButtons.map(Number) : undefined,
    addButtons: Array.isArray(body.addButtons) ? body.addButtons.map(Number) : undefined,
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
  const act = action || type;
  const nextState =
    widgetState && typeof widgetState === 'object'
      ? widgetState
      : payload?.state && typeof payload.state === 'object'
      ? payload.state
      : payload?.widgetState && typeof payload.widgetState === 'object'
      ? payload.widgetState
      : payload && typeof payload === 'object' && act === 'widget_state'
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
  const { body } = req.body as { body: string };
  res.json(validateWidgetTsx(String(body || '')));
});

// Unfurling
app.get('/trpc/unfurl.get', async (req, res) => {
  const url = String(req.query.url || '');
  const meta = await unfurlUrl(url);
  res.json({ result: { data: meta } });
});

app.post('/api/unfurl', async (req, res) => {
  const { url } = req.body as { url: string };
  res.json(await unfurlUrl(String(url || '')));
});

// Global Search (Messages, Links, Projects, Cards)
app.get('/api/search', (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) {
    res.json({ topHit: null, links: [], messages: [], projects: [] });
    return;
  }
  const like = `%${q}%`;
  const rows = db
    .prepare('SELECT * FROM messages WHERE content LIKE ? OR presentationJson LIKE ? ORDER BY createdAt DESC LIMIT 30')
    .all(like, like) as Record<string, unknown>[];
  const msgs = rows.map(rowToMessage);
  const matchingProjects = getProjects().filter(
    (p) =>
      p.title.toLowerCase().includes(q.toLowerCase()) ||
      (p.description || '').toLowerCase().includes(q.toLowerCase())
  );

  // Extract product/link hits for the "Links" horizontal strip shown in Lark/Hark Search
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
      ? { kind: 'message' as const, title: msgs[0].content.slice(0, 80), subtitle: msgs[0].role === 'assistant' ? 'Lark' : 'You', messageId: msgs[0].id }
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
    await runAgentTurn({ conversationId: convId, userText: initialPrompt.trim(), userMessageId: userMsg.id, projectId: id });
  }
});

app.patch('/api/projects/:id', (req, res) => {
  const existing = getProject(req.params.id);
  if (!existing) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const patch = req.body as Partial<ProjectItem>;
  const updated: ProjectItem = {
    ...existing,
    ...patch,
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
  const title = msg.presentation?.title || 'Lark Summary';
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
  const updated = updatePreferences(req.body);
  sseBroker.broadcastUserEvent('preferences_updated');
  res.json(updated);
});

app.get('/api/billing', (_req, res) => res.json(getBilling()));
app.patch('/api/billing', (req, res) => {
  const updated = updateBilling(req.body);
  sseBroker.broadcastUserEvent('billing_updated');
  res.json(updated);
});
app.post('/api/billing/plan', (req, res) => {
  const { plan, multiplier } = req.body as { plan: 'pro' | 'pro2' | 'pro3'; multiplier?: '1x' | '10x' | '20x' };
  const map = {
    pro: { planLabel: 'lark pro', totalCredits: 1000, priceMonthly: 20, multiplier: '1x' as const },
    pro2: { planLabel: 'lark pro²', totalCredits: 5000, priceMonthly: 100, multiplier: '10x' as const },
    pro3: { planLabel: 'lark pro³', totalCredits: 12000, priceMonthly: 200, multiplier: (multiplier === '20x' ? '20x' : '10x') as '10x' | '20x' },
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
  const updated = updateWallet(req.body);
  sseBroker.broadcastUserEvent('wallet_updated');
  res.json(updated);
});
app.post('/api/wallet/topup', (req, res) => {
  const amountCents = Math.max(500, Math.round(Number(req.body.amountDollars || 50) * 100));
  const cur = getWallet();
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
app.post('/api/scheduled-tasks', (req, res) => {
  const { name, prompt, scheduleDescribe, cronOrInterval } = req.body as {
    name: string;
    prompt: string;
    scheduleDescribe?: string;
    cronOrInterval?: string;
  };
  const task: ScheduledTaskItem = {
    id: uid('task'),
    name: name.trim(),
    prompt: prompt.trim(),
    scheduleDescribe: scheduleDescribe || 'Every day at 9:00 AM',
    cronOrInterval: cronOrInterval || 'daily:09:00',
    enabled: true,
    nextRunAt: new Date(Date.now() + 86400000).toISOString(),
    runs: [],
  };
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
  const next = { ...cur, ...req.body };
  saveScheduledTask(next);
  sseBroker.broadcastUserEvent('scheduled_tasks_updated');
  res.json({ task: next });
});
app.post('/api/scheduled-tasks/:id/run', async (req, res) => {
  const cur = getScheduledTasks().find((t) => t.id === req.params.id);
  if (!cur) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  const outcome = await runScheduledTaskWithSilence(cur);
  res.json(outcome);
});

app.get('/api/connectors', (_req, res) => res.json({ connectors: getConnectors() }));
app.post('/api/connectors/:id/toggle', (req, res) => {
  const { connected, accountLabel } = req.body as { connected: boolean; accountLabel?: string };
  const updated = toggleConnector(req.params.id, Boolean(connected), accountLabel);
  if (!updated) {
    res.status(404).json({ error: 'Connector not found' });
    return;
  }
  sseBroker.broadcastUserEvent('connectors_updated');
  res.json({ connector: updated });
});

app.get('/api/memory', (_req, res) => res.json({ memories: getMemories() }));
app.post('/api/memory', (req, res) => {
  const { content, scope } = req.body as { content: string; scope?: 'personal' | 'preferences' | 'projects' | 'organization' };
  const item = {
    id: uid('mem'),
    content: String(content || '').trim(),
    scope: scope || 'personal',
    status: 'accepted' as const,
    source: 'Manual entry',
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
  const updated = { ...existing, ...req.body };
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
  const { apiKeys: _apiKeys, projectLockPin: _projectLockPin, ...safePreferences } = getPreferences();
  res.setHeader('Content-Disposition', 'attachment; filename="lark-data-export.json"');
  res.json({
    exportedAt: new Date().toISOString(),
    preferences: safePreferences,
    billing: getBilling(),
    messages: getMessages('conv-main'),
    projects: getProjects(),
    homeCards: getHomeCards(),
    scheduledTasks: getScheduledTasks(),
    memories: getMemories(),
  });
});

// Lark Core (Anvaya.sh forked headless Hermes backend)
app.get('/api/lark-core/status', async (_req, res) => {
  try {
    const status = await getLarkCoreStatus();
    res.json({
      ...status,
      agent: status.agent || 'Lark',
      institute: status.institute || 'Anvaya.sh',
      vendor: 'Anvaya.sh' as const,
      engine: 'lark-core' as const,
      guiRemoved: true,
      tuiRemoved: true,
      available: Boolean(status.ok || status.running),
      headless: true,
      toolsCount:
        typeof status.identity?.toolsCount === 'number'
          ? status.identity.toolsCount
          : status.identity?.toolsets?.length
            ? 67
            : status.ok
              ? 67
              : undefined,
      version: status.version || '1.0.0',
    });
  } catch (err) {
    res.json({
      ok: false,
      running: false,
      available: false,
      headless: true,
      url: 'http://127.0.0.1:3101',
      agent: 'Lark',
      institute: 'Anvaya.sh',
      vendor: 'Anvaya.sh' as const,
      engine: 'lark-core' as const,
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
    if (entry.name.startsWith('.') && entry.name !== '.lark') continue;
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
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    res.status(404).json({ error: 'Directory not found' });
    return;
  }

  const parent = path.dirname(resolved);
  const parentPath = parent !== resolved && isAllowedFsPath(parent) ? parent : null;
  res.json({
    path: resolved,
    parentPath,
    dirs: listSubdirectories(resolved),
  });
}

function handleFsMkdir(req: Request, res: Response) {
  const { parentPath, name } = (req.body || {}) as { parentPath?: string; name?: string };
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
  fs.mkdirSync(target, { recursive: true });
  const parent = path.dirname(resolvedParent);
  res.status(201).json({
    ok: true,
    dir: { name: rawName, path: target, hasChildren: false },
    path: resolvedParent,
    parentPath: parent !== resolvedParent && isAllowedFsPath(parent) ? parent : null,
    dirs: listSubdirectories(resolvedParent),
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
  if (!command?.trim()) {
    res.status(400).json({ ok: false, exitCode: 1, stdout: '', stderr: 'Command is required' });
    return;
  }
  res.json(await execInMicroVm(command, timeoutMs));
});

// Interconnected Browser CDP Endpoints
app.get('/api/browser/status', async (req, res) => {
  const cdpUrl = typeof req.query.cdpUrl === 'string' ? req.query.cdpUrl : undefined;
  res.json(await getBrowserStatus(cdpUrl));
});

app.post('/api/browser/launch', async (req, res) => {
  res.json(await launchConnectedBrowser(req.body || {}));
});

app.post('/api/browser/attach', async (req, res) => {
  const { cdpUrl } = (req.body || {}) as { cdpUrl?: string };
  res.json(await attachBrowserCdp(cdpUrl));
});

app.post('/api/browser/action', async (req, res) => {
  const result = await runBrowserAction(req.body);
  res.status(result.ok ? 200 : 400).json(result);
});

// Computer Use Endpoints (strict hostControlAllowed permission gate)
app.get('/api/computer-use/status', async (_req, res) => {
  res.json(await getComputerUseStatus());
});

app.post('/api/computer-use/action', async (req, res) => {
  const result = await runComputerUseAction(req.body || {});
  if (result.statusCode === 403 || !result.allowed) {
    res.status(403).json(result);
    return;
  }
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/computer-use/abort', (_req, res) => {
  closeAllTerminalSessions();
  res.json(abortComputerUse());
});

app.post('/api/computer-use/reset-abort', (_req, res) => {
  res.json(resetComputerUseAbort());
});

app.get('/api/computer-use/logs', (req, res) => {
  const limit = Number(req.query.limit || 50);
  res.json({ logs: listComputerUseLogs(Number.isFinite(limit) ? limit : 50) });
});

// Interactive POSIX PTY Terminal Endpoints
app.get('/api/terminal/sessions', (req, res) => {
  const includeBuffer = req.query.buffer === '1' || req.query.buffer === 'true';
  res.json({ sessions: listTerminalSessions(includeBuffer) });
});

app.get('/api/terminal/stream', (_req, res) => {
  sseBroker.subscribe('terminal', res, {
    event: 'terminal_snapshot',
    data: { sessions: listTerminalSessions(true) },
  });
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
  const session = createTerminalSession({ id, title, cwd, sandbox, cols, rows });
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
  if (!command?.trim()) {
    res.status(400).json({ ok: false, error: 'command is required' });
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
  const ok = resizeTerminalSession(req.params.id, Number(cols || 110), Number(rows || 30));
  res.status(ok ? 200 : 404).json({ ok });
});

app.post('/api/terminal/sessions/:id/signal', (req, res) => {
  const { sig } = (req.body || {}) as { sig?: 'SIGINT' | 'SIGTERM' | 'SIGKILL' };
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

app.post('/api/zen-bridge/install-manifest', (_req, res) => {
  res.json(installZenNativeMessagingHost());
});

app.post('/api/zen-bridge/action', async (req, res) => {
  const result = await sendZenCommand((req.body || {}) as Record<string, unknown>);
  res.status(result.ok === true ? 200 : 400).json(result);
});

app.post('/api/zen-bridge/sync-session', async (_req, res) => {
  const result = await runBrowserAction({ action: 'sync_from_zen' });
  res.status(result.ok ? 200 : 400).json(result);
});

app.post('/api/zen-bridge/open-debugging', async (_req, res) => {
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
      ? 'Opened Zen about:debugging — click Load Temporary Add-on and pick extensions/lark-zen-bridge/manifest.json'
      : opened.error,
  });
});

app.post('/api/zen-bridge/extension-reply', (req, res) => {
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
  const groqKey = (prefs.apiKeys?.groq || process.env.GROQ_API_KEY || '').trim();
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

// Gemini 4 Live Audio Session Config & Push-to-Talk Voice Turn
app.get('/api/live/config', (_req, res) => {
  const prefs = getPreferences();
  const geminiApiKey = (prefs.apiKeys?.gemini || process.env.GEMINI_API_KEY || '').trim();
  const hasGeminiKey = Boolean(geminiApiKey);
  const hasGroqKey = Boolean((prefs.apiKeys?.groq || process.env.GROQ_API_KEY || '').trim());
  const liveModel = prefs.liveModel || 'gemini-4-live';
  const baseWs =
    'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
  res.json({
    hasGeminiKey,
    ...(hasGeminiKey ? { geminiApiKey } : {}),
    liveModel,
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
  const trimmed = String(transcript || '').trim();
  if (!trimmed) {
    res.status(400).json({ ok: false, reply: '', conversationId: conversationId || 'conv-main', error: 'Transcript is required' });
    return;
  }
  const convId = conversationId || 'conv-main';
  const now = new Date().toISOString();
  db.prepare('INSERT OR IGNORE INTO conversations (id, title, projectId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)').run(
    convId,
    'Lark Thread',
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
  if (!label?.trim() || !value?.trim()) {
    res.status(400).json({ error: 'Label and value are required' });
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
      approved,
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
  if (!secretId?.trim()) {
    res.status(400).json({ ok: false, error: 'secretId or handle is required' });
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
  if (!kind || !title?.trim()) {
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
  const resolved = resolveHarkApproval(req.params.id, Boolean(approved));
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
  if (!name?.trim()) {
    res.status(400).json({ error: 'Specialty name is required' });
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
  if (process.env.LARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    void syncLarkSpecialty({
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
  if (!query?.trim() && (!Array.isArray(topics) || topics.length === 0)) {
    res.status(400).json({ error: 'Research query or topics array is required' });
    return;
  }
  const result = await runWideResearch(String(query || topics?.join(' vs ') || '').trim(), topics);
  res.json(result);
});

app.post('/api/memory/dream', (_req, res) => {
  const result = runMemoryDream();
  res.json(result);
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
  if (!purpose?.trim()) {
    res.status(400).json({ error: 'Call purpose is required' });
    return;
  }
  const call = initiateHarkCall({
    targetName: targetName?.trim() || 'Outbound Contact',
    phoneNumber,
    purpose: purpose.trim(),
    requireApproval,
  });
  res.status(201).json({ call });
});

app.post('/api/calls/:id/end', (req, res) => {
  const { note } = (req.body || {}) as { note?: string };
  const call = endHarkCall(req.params.id, note);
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
  if (!Array.isArray(to) || to.length === 0) {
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
  if (process.env.LARK_DB_PATH !== ':memory:' && !process.env.VITEST) {
    startZenBridgeSocketServer();
    try {
      installZenNativeMessagingHost();
    } catch (err) {
      console.error('Zen native messaging manifest warning:', err);
    }
    ensureLarkCoreRunning().catch((err) => {
      console.error('Lark Core startup warning:', err);
    });
  }
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Lark API listening on http://localhost:${PORT}`);
  });
  setInterval(async () => {
    const now = Date.now();
    for (const task of getScheduledTasks()) {
      if (!task.enabled) continue;
      if (new Date(task.nextRunAt).getTime() <= now) {
        try {
          await runScheduledTaskWithSilence(task, { advanceNextRun: true });
        } catch (err) {
          console.error('Scheduler run failed:', err);
        }
      }
    }
  }, 60_000);
}
