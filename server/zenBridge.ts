import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BrowserTabInfo, ZenBridgeStatus } from '../shared/types.ts';
import { logComputerUseAction } from './db.ts';
import { registerRedactedSecret, scrubUnknown } from './dlp.ts';
import { sseBroker } from './sse.ts';

export interface SyncedCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  expires?: number;
}

const HOST_NAME = 'sh.anvaya.lark_bridge';
const EXTENSION_ID = 'lark-bridge@anvaya.sh';
const LARK_HOME_DIR = process.env.LARK_HOME?.trim()
  ? path.resolve(process.env.LARK_HOME.trim())
  : path.join(os.homedir(), '.lark');
const SOCK_PATH = path.join(LARK_HOME_DIR, 'zen-bridge.sock');
const WRAPPER_BIN_PATH = path.join(LARK_HOME_DIR, 'bin', 'lark-zen-native-host');
const NATIVE_HOST_PY = path.resolve(process.cwd(), 'lark-backend', 'zen_native_host.py');
const EXTENSION_DIR = path.resolve(process.cwd(), 'extensions', 'lark-zen-bridge');
const ZEN_CONFIG_DIR = fs.existsSync(path.join(os.homedir(), '.config', 'zen'))
  ? path.join(os.homedir(), '.config', 'zen')
  : path.join(os.homedir(), '.zen');
const ZEN_HOSTS_DIR = path.join(ZEN_CONFIG_DIR, 'native-messaging-hosts');
const ZEN_DOT_HOSTS_DIR = path.join(os.homedir(), '.zen', 'native-messaging-hosts');
const MOZILLA_HOSTS_DIR = path.join(os.homedir(), '.mozilla', 'native-messaging-hosts');
const ZEN_MANIFEST_PATH = path.join(ZEN_HOSTS_DIR, `${HOST_NAME}.json`);
const ZEN_DOT_MANIFEST_PATH = path.join(ZEN_DOT_HOSTS_DIR, `${HOST_NAME}.json`);
const MOZILLA_MANIFEST_PATH = path.join(MOZILLA_HOSTS_DIR, `${HOST_NAME}.json`);

let bridgeServer: net.Server | null = null;
let activeClient: net.Socket | null = null;
let carryBuffer = '';
let activeTabs: BrowserTabInfo[] = [];
let lastSeenAt: number | undefined;
let lastSyncAt: number | undefined;
let syncedCookies: SyncedCookie[] = [];

const pendingRequests = new Map<
  string,
  { resolve: (res: Record<string, unknown>) => void; timer: NodeJS.Timeout }
>();

function readZenProfileNames(): string[] {
  const candidates = [
    path.join(os.homedir(), '.config', 'zen', 'profiles.ini'),
    path.join(os.homedir(), '.zen', 'profiles.ini'),
  ];
  const names: string[] = [];
  for (const iniPath of candidates) {
    if (!fs.existsSync(iniPath)) continue;
    try {
      const raw = fs.readFileSync(iniPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const m = line.match(/^Name=(.+)$/);
        if (m?.[1] && !names.includes(m[1].trim())) names.push(m[1].trim());
      }
    } catch {
      // Ignore unreadable ini
    }
  }
  return names;
}

export function installZenNativeMessagingHost(): {
  ok: boolean;
  manifestPath: string;
  extensionDir: string;
} {
  fs.mkdirSync(path.dirname(WRAPPER_BIN_PATH), { recursive: true, mode: 0o700 });
  const pyBin = fs.existsSync('/home/anvaya/.hermes/hermes-agent/venv/bin/python')
    ? '/home/anvaya/.hermes/hermes-agent/venv/bin/python'
    : 'python3';
  const script = `#!/usr/bin/env bash\nexec "${pyBin}" "${NATIVE_HOST_PY}" "$@"\n`;
  fs.writeFileSync(WRAPPER_BIN_PATH, script, { mode: 0o700 });
  fs.chmodSync(WRAPPER_BIN_PATH, 0o700);
  if (fs.existsSync(NATIVE_HOST_PY)) {
    fs.chmodSync(NATIVE_HOST_PY, 0o700);
  }

  const manifest = {
    name: HOST_NAME,
    description: 'Lark Zen Companion Bridge (Anvaya.sh)',
    path: WRAPPER_BIN_PATH,
    type: 'stdio',
    allowed_extensions: [EXTENSION_ID],
  };
  const payload = JSON.stringify(manifest, null, 2) + '\n';

  for (const [dir, filePath] of [
    [ZEN_HOSTS_DIR, ZEN_MANIFEST_PATH],
    [ZEN_DOT_HOSTS_DIR, ZEN_DOT_MANIFEST_PATH],
    [MOZILLA_HOSTS_DIR, MOZILLA_MANIFEST_PATH],
  ] as const) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, payload, { mode: 0o644 });
  }

  return {
    ok: true,
    manifestPath: ZEN_MANIFEST_PATH,
    extensionDir: EXTENSION_DIR,
  };
}

export function startZenBridgeSocketServer(): void {
  if (bridgeServer || process.env.VITEST || process.env.LARK_DB_PATH === ':memory:') return;
  try {
    fs.mkdirSync(LARK_HOME_DIR, { recursive: true, mode: 0o700 });
    if (fs.existsSync(SOCK_PATH)) {
      fs.unlinkSync(SOCK_PATH);
    }
    bridgeServer = net.createServer((socket) => {
      activeClient = socket;
      lastSeenAt = Date.now();
      carryBuffer = '';

      socket.on('data', (chunk) => {
        lastSeenAt = Date.now();
        carryBuffer += chunk.toString('utf8');
        let idx = carryBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = carryBuffer.slice(0, idx).trim();
          carryBuffer = carryBuffer.slice(idx + 1);
          idx = carryBuffer.indexOf('\n');
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as {
              type?: string;
              reqId?: string;
              tabs?: BrowserTabInfo[];
              result?: Record<string, unknown>;
            };
            if (msg.type === 'hello' && Array.isArray(msg.tabs)) {
              activeTabs = msg.tabs;
              sseBroker.broadcastUserEvent('zen_bridge_updated', {
                connected: true,
                tabsCount: activeTabs.length,
              });
            } else if (msg.type === 'response' && msg.reqId) {
              handleExtensionResponse(msg.reqId, msg.result || {});
            }
          } catch {
            // Ignore malformed NDJSON frames
          }
        }
      });

      socket.on('close', () => {
        if (activeClient === socket) {
          activeClient = null;
          sseBroker.broadcastUserEvent('zen_bridge_updated', { connected: false });
        }
      });
      socket.on('error', () => {
        if (activeClient === socket) activeClient = null;
      });
    });

    bridgeServer.listen(SOCK_PATH, () => {
      try {
        fs.chmodSync(SOCK_PATH, 0o600);
      } catch {
        // Ignore chmod failure
      }
    });
    bridgeServer.on('error', () => {
      bridgeServer = null;
    });
  } catch {
    bridgeServer = null;
  }
}

export function ingestZenSessionCookies(cookies: SyncedCookie[], tabs?: BrowserTabInfo[]): void {
  syncedCookies = Array.isArray(cookies) ? cookies.slice(0, 500) : [];
  for (const c of syncedCookies) {
    // Register high-entropy session cookie tokens with DLP scrubber
    if (c.value && c.value.length >= 16) registerRedactedSecret(c.value);
  }
  if (Array.isArray(tabs)) activeTabs = tabs;
  lastSyncAt = Date.now();
}

export function getSyncedCookiesForPlaywright(): SyncedCookie[] {
  return [...syncedCookies];
}

export function handleExtensionResponse(reqId: string, result: Record<string, unknown>): void {
  if (result.action === 'sync_from_zen' && Array.isArray(result.cookies)) {
    ingestZenSessionCookies(
      result.cookies as SyncedCookie[],
      Array.isArray(result.tabs) ? (result.tabs as BrowserTabInfo[]) : undefined,
    );
  }
  const waiter = pendingRequests.get(reqId);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  pendingRequests.delete(reqId);
  waiter.resolve(result);
}

export async function sendZenCommand(
  payload: Record<string, unknown>,
  timeoutMs = 10000,
): Promise<Record<string, unknown>> {
  if (!activeClient || activeClient.destroyed) {
    return {
      ok: false,
      connected: false,
      error:
        'Zen Companion Bridge is not connected yet. Install/enable extensions/lark-zen-bridge in Zen Browser (about:debugging) or use Lark Managed Chromium/Firefox.',
    };
  }

  const reqId = `zen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(reqId);
      resolve({ ok: false, error: `Zen Bridge timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    pendingRequests.set(reqId, {
      timer,
      resolve: (rawResult) => {
        const action = String(payload.action || 'command');
        if (action === 'sync_from_zen') {
          const safe = {
            ok: rawResult.ok === true,
            action: 'sync_from_zen',
            tabs: rawResult.tabs || [],
            originsCount: Array.isArray(rawResult.origins) ? rawResult.origins.length : 0,
            cookiesSynced: Array.isArray(rawResult.cookies) ? rawResult.cookies.length : 0,
          };
          logComputerUseAction({
            mode: 'browser-cdp',
            action: 'zen_sync',
            allowed: true,
            ok: safe.ok,
            resultSummary: `Synced ${safe.cookiesSynced} cookies across ${safe.originsCount} origins from Zen`,
          });
          resolve(safe);
          return;
        }
        // Scrub any sensitive page strings unless this is our internal blind fill verdict
        const clean = action === 'blind_fill' ? rawResult : scrubUnknown(rawResult);
        logComputerUseAction({
          mode: 'browser-cdp',
          action: `zen:${action}`,
          allowed: true,
          ok: clean.ok === true,
          resultSummary: String(clean.summary || clean.error || `${action} in Zen`),
        });
        resolve(clean);
      },
    });

    activeClient!.write(JSON.stringify({ type: 'command', reqId, payload }) + '\n');
  });
}

export function getZenBridgeStatus(): ZenBridgeStatus {
  const manifestReady = fs.existsSync(ZEN_MANIFEST_PATH);
  const zenInstalled =
    fs.existsSync('/usr/bin/zen-browser') || fs.existsSync('/opt/zen-browser-bin/zen-bin');
  return {
    connected: Boolean(activeClient && !activeClient.destroyed),
    extensionInstalledHint: Boolean(activeClient || fs.existsSync(EXTENSION_DIR)),
    nativeHostManifestInstalled: manifestReady,
    nativeHostManifestPath: ZEN_MANIFEST_PATH,
    extensionDir: EXTENSION_DIR,
    socketPath: SOCK_PATH,
    zenInstalled,
    zenProfilesFound: readZenProfileNames(),
    activeTabs: [...activeTabs],
    lastSeenAt,
    syncedCookiesCount: syncedCookies.length,
    lastSyncAt,
  };
}
