import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const DEFAULT_PYTHON_BIN = '/home/anvaya/.hermes/hermes-agent/venv/bin/python';
const DEFAULT_PORT = 3101;

export interface LarkCoreChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface LarkCoreChatParams {
  prompt: string;
  history?: LarkCoreChatMessage[];
  projectPath?: string;
  systemPrompt?: string;
  model?: string;
  provider?: string;
  allowTools?: boolean;
}

export interface LarkCoreToolEvent {
  id?: string;
  tool: string;
  label?: string;
  status?: string;
  output?: string;
  durationMs?: number;
}

export interface LarkCoreChatResult {
  text: string;
  toolEvents: LarkCoreToolEvent[];
  modelUsed: string;
  engine: string;
  presentation?: Record<string, unknown>;
}

export interface LarkCoreIdentity {
  agent: string;
  institute: string;
  tagline?: string;
  engine: string;
  harnessEngine?: string;
  oauthProviders?: string[];
  capabilities?: string[];
  toolsets?: string[];
  toolsCount?: number;
  skillsCount?: number;
  pluginsCount?: number;
  memoryPath?: string;
  activeBackend?: Record<string, unknown>;
  guiRemoved?: boolean;
  tuiRemoved?: boolean;
}

export interface LarkCoreStatus {
  ok: boolean;
  running: boolean;
  url: string;
  agent: string;
  institute: string;
  engine: string;
  guiRemoved: boolean;
  tuiRemoved: boolean;
  version?: string;
  identity?: LarkCoreIdentity;
  error?: string;
}

let coreProcess: ChildProcess | null = null;
let startupPromise: Promise<void> | null = null;
let exitHooksRegistered = false;

export function getLarkCorePort(): number {
  const raw = Number(process.env.LARK_CORE_PORT || DEFAULT_PORT);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PORT;
}

export function getLarkCoreBaseUrl(): string {
  return process.env.LARK_CORE_URL || `http://127.0.0.1:${getLarkCorePort()}`;
}

function getPythonBin(): string {
  return process.env.LARK_PYTHON_BIN || DEFAULT_PYTHON_BIN;
}

function getApiScriptPath(): string {
  return path.resolve(process.cwd(), 'lark-backend', 'lark_api.py');
}

export function stopLarkCore(): void {
  if (!coreProcess) return;
  const proc = coreProcess;
  coreProcess = null;
  try {
    if (proc.pid && !proc.killed) {
      proc.kill('SIGTERM');
    }
  } catch {
    // ignore cleanup errors
  }
}

function registerExitHooks(): void {
  if (exitHooksRegistered) return;
  exitHooksRegistered = true;
  process.once('exit', () => {
    stopLarkCore();
  });
}

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 5000
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Lark Core HTTP ${res.status}: ${body || res.statusText}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function probeHealth(timeoutMs = 800): Promise<Record<string, unknown> | null> {
  try {
    return await fetchJsonWithTimeout<Record<string, unknown>>(
      `${getLarkCoreBaseUrl()}/health`,
      { method: 'GET' },
      timeoutMs
    );
  } catch {
    return null;
  }
}

export async function ensureLarkCoreRunning(): Promise<void> {
  if (process.env.VITEST || process.env.LARK_DISABLE_PYTHON_CORE === '1') {
    return;
  }

  const existing = await probeHealth(700);
  if (existing && existing.ok) {
    return;
  }

  if (startupPromise) {
    return startupPromise;
  }

  startupPromise = (async () => {
    const scriptPath = getApiScriptPath();
    const pythonBin = getPythonBin();
    if (!fs.existsSync(scriptPath) || !fs.existsSync(pythonBin)) {
      return;
    }

    registerExitHooks();

    const port = String(getLarkCorePort());
    const child = spawn(pythonBin, [scriptPath], {
      cwd: path.dirname(scriptPath),
      env: {
        ...process.env,
        LARK_CORE_PORT: port,
        PYTHONUNBUFFERED: '1',
      },
      detached: true,
      stdio: 'ignore',
    });

    child.unref();
    coreProcess = child;

    child.once('exit', () => {
      if (coreProcess === child) {
        coreProcess = null;
      }
    });

    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const health = await probeHealth(500);
      if (health && health.ok) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  })().finally(() => {
    startupPromise = null;
  });

  return startupPromise;
}

export async function getLarkCoreStatus(): Promise<LarkCoreStatus> {
  const url = getLarkCoreBaseUrl();
  if (process.env.VITEST || process.env.LARK_DISABLE_PYTHON_CORE === '1') {
    return {
      ok: false,
      running: false,
      url,
      agent: 'Lark',
      institute: 'Anvaya.sh',
      engine: 'lark-core',
      guiRemoved: true,
      tuiRemoved: true,
      error: 'Disabled in test environment',
    };
  }

  const health = await probeHealth(1200);
  if (!health || !health.ok) {
    return {
      ok: false,
      running: false,
      url,
      agent: 'Lark',
      institute: 'Anvaya.sh',
      engine: 'lark-core',
      guiRemoved: true,
      tuiRemoved: true,
      error: 'Lark Core sidecar is not listening',
    };
  }

  let identity: LarkCoreIdentity | undefined;
  try {
    identity = await fetchJsonWithTimeout<LarkCoreIdentity>(
      `${url}/v1/identity`,
      { method: 'GET' },
      2000
    );
  } catch {
    // identity endpoint optional if health succeeded
  }

  return {
    ok: true,
    running: true,
    url,
    agent: String(health.agent || 'Lark'),
    institute: String(health.institute || 'Anvaya.sh'),
    engine: String(health.engine || 'lark-core'),
    guiRemoved: Boolean(health.guiRemoved ?? true),
    tuiRemoved: Boolean(health.tuiRemoved ?? true),
    version: health.version ? String(health.version) : '1.0.0',
    identity,
  };
}

export async function runLarkCoreTurn(
  params: LarkCoreChatParams
): Promise<LarkCoreChatResult> {
  await ensureLarkCoreRunning();
  const payload: LarkCoreChatParams = {
    prompt: params.prompt,
    history: params.history ?? [],
    projectPath: params.projectPath,
    systemPrompt: params.systemPrompt,
    model: params.model,
    provider: params.provider,
    allowTools: params.allowTools ?? true,
  };
  const result = await fetchJsonWithTimeout<LarkCoreChatResult>(
    `${getLarkCoreBaseUrl()}/v1/chat`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    95000
  );
  return {
    text: result.text || '',
    toolEvents: Array.isArray(result.toolEvents) ? result.toolEvents : [],
    modelUsed: result.modelUsed || 'lark-core',
    engine: result.engine || 'lark-core',
    ...(result.presentation ? { presentation: result.presentation } : {}),
  };
}

export async function runLarkCoreTurnStream(
  params: LarkCoreChatParams,
  handlers: {
    onDelta?: (deltaText: string) => void;
    onTool?: (event: LarkCoreToolEvent) => void;
  } = {}
): Promise<LarkCoreChatResult> {
  await ensureLarkCoreRunning();
  const payload: LarkCoreChatParams = {
    prompt: params.prompt,
    history: params.history ?? [],
    projectPath: params.projectPath,
    systemPrompt: params.systemPrompt,
    model: params.model,
    provider: params.provider,
    allowTools: params.allowTools ?? true,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 95000);
  try {
    const res = await fetch(`${getLarkCoreBaseUrl()}/v1/chat/stream`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 404 || !res.body) {
      return await runLarkCoreTurn(params);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Lark Core HTTP ${res.status}: ${body || res.statusText}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulatedText = '';
    let finalResult: LarkCoreChatResult | null = null;
    const collectedTools: LarkCoreToolEvent[] = [];

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl = buffer.indexOf('\n');
      while (nl !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) {
          try {
            const ev = JSON.parse(line) as {
              type?: string;
              text?: string;
              event?: LarkCoreToolEvent;
              error?: string;
              toolEvents?: LarkCoreToolEvent[];
              modelUsed?: string;
              engine?: string;
              presentation?: Record<string, unknown>;
            };
            if (ev.type === 'delta' && ev.text) {
              accumulatedText += ev.text;
              handlers.onDelta?.(ev.text);
            } else if (ev.type === 'tool' && ev.event) {
              collectedTools.push(ev.event);
              handlers.onTool?.(ev.event);
            } else if (ev.type === 'error') {
              throw new Error(ev.error || 'Lark Core stream error');
            } else if (ev.type === 'done') {
              finalResult = {
                text: ev.text || accumulatedText,
                toolEvents: Array.isArray(ev.toolEvents) ? ev.toolEvents : collectedTools,
                modelUsed: ev.modelUsed || 'lark-core',
                engine: ev.engine || 'lark-core',
                ...(ev.presentation ? { presentation: ev.presentation } : {}),
              };
            }
          } catch (parseErr) {
            if (parseErr instanceof Error && parseErr.message !== 'Unexpected end of JSON input') {
              if (!line.startsWith('{')) continue;
              throw parseErr;
            }
          }
        }
        nl = buffer.indexOf('\n');
      }
    }

    if (finalResult) return finalResult;
    return {
      text: accumulatedText,
      toolEvents: collectedTools,
      modelUsed: params.model || 'lark-core',
      engine: 'lark-core',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function callLarkCoreMemoryExtract<T = Record<string, unknown>>(
  payload: Record<string, unknown> = {}
): Promise<T> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getLarkCoreBaseUrl()}/v1/memory/extract`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    20000
  );
}

export async function callLarkCoreComputerUse<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getLarkCoreBaseUrl()}/v1/computer-use`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function callLarkCoreBrowserCdp<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getLarkCoreBaseUrl()}/v1/browser/cdp`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function runLarkHandoffBatch<T = Record<string, unknown>>(
  payload: Record<string, unknown>
): Promise<T> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<T>(
    `${getLarkCoreBaseUrl()}/v1/handoff/batch`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
    30000
  );
}

export async function syncLarkSpecialty<T = Record<string, unknown>>(
  payload?: Record<string, unknown>
): Promise<T> {
  await ensureLarkCoreRunning();
  if (payload && payload.name) {
    return fetchJsonWithTimeout<T>(
      `${getLarkCoreBaseUrl()}/v1/specialties`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
      15000
    );
  }
  return fetchJsonWithTimeout<T>(
    `${getLarkCoreBaseUrl()}/v1/specialties`,
    { method: 'GET' },
    15000
  );
}

export async function getLarkCoreOAuthStatus(): Promise<Record<string, unknown>> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getLarkCoreBaseUrl()}/v1/oauth/antigravity/status`,
    { method: 'GET' },
    8000
  );
}

export async function startLarkCoreOAuth(redirectUri: string): Promise<Record<string, unknown>> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getLarkCoreBaseUrl()}/v1/oauth/antigravity/start`,
    { method: 'POST', body: JSON.stringify({ redirectUri }) },
    8000
  );
}

export async function completeLarkCoreOAuth(payload: {
  code: string;
  redirectUri?: string;
  state?: string;
}): Promise<Record<string, unknown>> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getLarkCoreBaseUrl()}/v1/oauth/antigravity/callback`,
    { method: 'POST', body: JSON.stringify(payload) },
    15000
  );
}

export async function importLarkCoreOAuth(input: string, redirectUri?: string): Promise<Record<string, unknown>> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getLarkCoreBaseUrl()}/v1/oauth/antigravity/import`,
    { method: 'POST', body: JSON.stringify({ input, redirectUri }) },
    15000
  );
}

export async function logoutLarkCoreOAuth(): Promise<Record<string, unknown>> {
  await ensureLarkCoreRunning();
  return fetchJsonWithTimeout<Record<string, unknown>>(
    `${getLarkCoreBaseUrl()}/v1/oauth/antigravity/logout`,
    { method: 'POST', body: JSON.stringify({}) },
    8000
  );
}
