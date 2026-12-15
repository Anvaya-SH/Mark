import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { BrowserTabInfo, ZenBridgeStatus } from '../shared/types.ts';
import { logComputerUseAction } from './db.ts';
import { registerRedactedSecret, scrubUnknown } from './dlp.ts';
import { sseBroker } from './sse.ts';
import { REPO_ROOT, requireBackendPythonBin, requireBackendScript } from './backendPath.ts';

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

const HOST_NAME = 'sh.anvaya.mark_bridge';
const EXTENSION_ID = 'mark-bridge@anvaya.sh';
const MARK_HOME_DIR = process.env.MARK_HOME?.trim()
  ? path.resolve(process.env.MARK_HOME.trim())
  : path.join(os.homedir(), '.mark');
const SOCK_PATH = path.join(MARK_HOME_DIR, 'zen-bridge.sock');
const WRAPPER_BIN_PATH = path.join(MARK_HOME_DIR, 'bin', 'mark-zen-native-host');
const EXTENSION_DIR = path.join(REPO_ROOT, 'extensions', 'mark-zen-bridge');
const ZEN_CONFIG_DIR = fs.existsSync(path.join(os.homedir(), '.config', 'zen'))
  ? path.join(os.homedir(), '.config', 'zen')
  : path.join(os.homedir(), '.zen');
const ZEN_HOSTS_DIR = path.join(ZEN_CONFIG_DIR, 'native-messaging-hosts');
const ZEN_DOT_HOSTS_DIR = path.join(os.homedir(), '.zen', 'native-messaging-hosts');
const MOZILLA_HOSTS_DIR = path.join(os.homedir(), '.mozilla', 'native-messaging-hosts');
const ZEN_MANIFEST_PATH = path.join(ZEN_HOSTS_DIR, `${HOST_NAME}.json`);
const ZEN_DOT_MANIFEST_PATH = path.join(ZEN_DOT_HOSTS_DIR, `${HOST_NAME}.json`);
const MOZILLA_MANIFEST_PATH = path.join(MOZILLA_HOSTS_DIR, `${HOST_NAME}.json`);

// Matches the native host's own 32MiB frame ceiling (zen_native_host.py):
// a Zen screenshot response is legitimately multi-megabyte base64.
export const ZEN_BRIDGE_MAX_FRAME_BYTES = 33_554_432;
export const ZEN_BRIDGE_MIN_TIMEOUT_MS = 100;
export const ZEN_BRIDGE_MAX_TIMEOUT_MS = 120_000;
export const ZEN_BRIDGE_DEFAULT_TIMEOUT_MS = 10_000;
// The extension's popup "sync now" path sends an unsolicited sync response
// under this fixed id (handleNativeCommand in background.js); it is the only
// response allowed to ingest cookies without a live pending request.
const POPUP_SYNC_REQ_ID = 'popup-sync';
let zenRequestSeq = 0;

/** Monotonic + random ids: never collide within the same millisecond. */
export function nextZenBridgeRequestId(): string {
  zenRequestSeq += 1;
  return `zen-${zenRequestSeq.toString(36)}-${randomUUID().slice(0, 8)}`;
}

export function normalizeZenBridgeTimeoutMs(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs)) return ZEN_BRIDGE_DEFAULT_TIMEOUT_MS;
  return Math.min(
    ZEN_BRIDGE_MAX_TIMEOUT_MS,
    Math.max(ZEN_BRIDGE_MIN_TIMEOUT_MS, Math.floor(timeoutMs)),
  );
}

let bridgeServer: net.Server | null = null;
let activeClient: net.Socket | null = null;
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
  // Fail before writing anything if the repo-local backend is not
  // provisioned — never point the native-host wrapper at the legacy
  // installed-agent venv or a system python3.
  const pyBin = requireBackendPythonBin();
  const nativeHostPy = requireBackendScript('zen_native_host.py');
  fs.mkdirSync(path.dirname(WRAPPER_BIN_PATH), { recursive: true, mode: 0o700 });
  const script = `#!/usr/bin/env bash\nexec "${pyBin}" "${nativeHostPy}" "$@"\n`;
  fs.writeFileSync(WRAPPER_BIN_PATH, script, { mode: 0o700 });
  fs.chmodSync(WRAPPER_BIN_PATH, 0o700);
  if (fs.existsSync(nativeHostPy)) {
    fs.chmodSync(nativeHostPy, 0o700);
  }

  const manifest = {
    name: HOST_NAME,
    description: 'Mark Zen Companion Bridge (Anvaya.sh)',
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

function drainPendingRequests(errorMessage: string): void {
  if (pendingRequests.size === 0) return;
  const waiters = [...pendingRequests.values()];
  pendingRequests.clear();
  for (const waiter of waiters) {
    clearTimeout(waiter.timer);
    waiter.resolve({ ok: false, connected: false, error: errorMessage });
  }
}

function handleActiveClientGone(socket: net.Socket): void {
  if (activeClient !== socket) return;
  activeClient = null;
  activeTabs = [];
  // An 'error' event can arrive without 'close'; make sure the handle
  // itself is released instead of leaking a half-open socket.
  if (!socket.destroyed) {
    try { socket.destroy(); } catch { /* already gone */ }
  }
  drainPendingRequests(
    'Zen Bridge disconnected before the command completed; the command may not have run and was not retried.',
  );
  sseBroker.broadcastUserEvent('zen_bridge_updated', { connected: false });
}

/**
 * Attach one native-host socket as the active client. A reconnect
 * supersedes any previous (possibly half-open) client: its pending
 * commands are failed honestly instead of hanging, the stale socket is
 * destroyed, and any late frames from it are ignored. Frame carry and
 * UTF-8 decoding are per-connection so a partial frame from a dead
 * client can never prefix (corrupt or duplicate) the next client's.
 */
export function attachZenBridgeClient(socket: net.Socket): void {
  const previous = activeClient;
  activeClient = socket;
  lastSeenAt = Date.now();
  let carry = '';
  // Byte length of the carry buffer, maintained incrementally:
  // measuring the whole carry on every chunk is O(n^2) for
  // multi-megabyte frames arriving in small socket chunks.
  let carryBytes = 0;
  const decoder = new StringDecoder('utf8');
  try {
    socket.setKeepAlive?.(true, 10_000);
  } catch {
    // AF_UNIX sockets may not support keepalive; write/timeout paths cover it.
  }
  if (previous && previous !== socket) {
    drainPendingRequests(
      'Zen Bridge reconnected before the command completed; the command may not have run and was not retried.',
    );
    try {
      previous.destroy();
    } catch {
      // Already gone.
    }
  }

  socket.on('data', (chunk: Buffer) => {
    if (activeClient !== socket) return;
    lastSeenAt = Date.now();
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    carry += text;
    carryBytes += Buffer.byteLength(text, 'utf8');
    if (carryBytes > ZEN_BRIDGE_MAX_FRAME_BYTES) {
      carry = '';
      carryBytes = 0;
      try {
        socket.destroy();
      } catch {
        // Fall through to the gone handler below.
      }
      handleActiveClientGone(socket);
      return;
    }
    let idx = carry.indexOf('\n');
    while (idx !== -1) {
      const rawLine = carry.slice(0, idx);
      carryBytes -= Buffer.byteLength(rawLine, 'utf8') + 1;
      const line = rawLine.trim();
      carry = carry.slice(idx + 1);
      idx = carry.indexOf('\n');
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

  const gone = () => handleActiveClientGone(socket);
  socket.on('close', gone);
  socket.on('error', gone);
}

export function startZenBridgeSocketServer(): void {
  if (bridgeServer || process.env.VITEST || process.env.MARK_DB_PATH === ':memory:') return;
  try {
    fs.mkdirSync(MARK_HOME_DIR, { recursive: true, mode: 0o700 });
    if (fs.existsSync(SOCK_PATH)) {
      fs.unlinkSync(SOCK_PATH);
    }
    bridgeServer = net.createServer((socket) => attachZenBridgeClient(socket));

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

function sanitizeSyncedCookie(raw: unknown): SyncedCookie | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.value !== 'string') return null;
  const name = typeof c.name === 'string' ? c.name : '';
  const value = c.value;
  const domain = typeof c.domain === 'string' ? c.domain : '';
  if (!name || name.length > 256 || !domain || domain.length > 253 || value.length > 8192) {
    return null;
  }
  return {
    name,
    value,
    domain,
    path: typeof c.path === 'string' && c.path.length <= 512 ? c.path : '/',
    ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
    ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
    ...(c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None'
      ? { sameSite: c.sameSite }
      : {}),
    ...(typeof c.expires === 'number' && Number.isFinite(c.expires) ? { expires: c.expires } : {}),
  };
}

export function ingestZenSessionCookies(cookies: SyncedCookie[], tabs?: BrowserTabInfo[]): void {
  // Defensive copies of only well-formed fields: callers (and a replayed
  // sync response) must not be able to mutate the stored jar afterwards.
  syncedCookies = (Array.isArray(cookies) ? cookies : [])
    .map((c) => sanitizeSyncedCookie(c))
    .filter((c): c is SyncedCookie => c !== null)
    .slice(0, 500);
  for (const c of syncedCookies) {
    // Register high-entropy session cookie tokens with DLP scrubber
    if (c.value && c.value.length >= 16) registerRedactedSecret(c.value);
  }
  if (Array.isArray(tabs)) activeTabs = tabs;
  lastSyncAt = Date.now();
}

export function getSyncedCookiesForPlaywright(): SyncedCookie[] {
  return syncedCookies.map((c) => ({ ...c }));
}

export function handleExtensionResponse(reqId: string, result: Record<string, unknown>): void {
  const safeResult: Record<string, unknown> =
    result && typeof result === 'object' ? result : {};
  const waiter = pendingRequests.get(reqId);
  // Late/duplicate responses (after timeout, drain, or a first delivery)
  // have no waiter and are dropped. The only unsolicited ingest allowed is
  // the extension popup's own sync_now, whose fixed id is part of its
  // protocol; anything else must answer a live request we actually sent.
  if (!waiter && reqId !== POPUP_SYNC_REQ_ID) return;
  if (safeResult.action === 'sync_from_zen' && Array.isArray(safeResult.cookies)) {
    try {
      ingestZenSessionCookies(
        safeResult.cookies as SyncedCookie[],
        Array.isArray(safeResult.tabs) ? (safeResult.tabs as BrowserTabInfo[]) : undefined,
      );
    } catch {
      // A failed ingest must not strand the waiter until its timeout.
    }
  }
  if (!waiter) return;
  clearTimeout(waiter.timer);
  pendingRequests.delete(reqId);
  waiter.resolve(safeResult);
}

export async function sendZenCommand(
  payload: Record<string, unknown>,
  timeoutMs = ZEN_BRIDGE_DEFAULT_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const effectiveTimeoutMs = normalizeZenBridgeTimeoutMs(timeoutMs);
  const client = activeClient;
  if (!client || client.destroyed || client.writable === false) {
    return {
      ok: false,
      connected: false,
      error:
        'Zen Companion Bridge is not connected yet. Install/enable extensions/mark-zen-bridge in Zen Browser (about:debugging) or use Mark Managed Chromium/Firefox.',
    };
  }

  const reqId = nextZenBridgeRequestId();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(reqId);
      resolve({ ok: false, error: `Zen Bridge timed out after ${effectiveTimeoutMs}ms` });
    }, effectiveTimeoutMs);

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
            ...(typeof rawResult.error === 'string' ? { error: scrubUnknown(rawResult.error) } : {}),
            ...(rawResult.connected === false ? { connected: false } : {}),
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
        // Scrub any sensitive page strings. The blind_fill verdict's
        // boolean/count fields pass through verbatim, but its summary/
        // error strings are still scrubbed before they can reach logs.
        const clean =
          action === 'blind_fill'
            ? {
                ...rawResult,
                ...(typeof rawResult.summary === 'string' ? { summary: scrubUnknown(rawResult.summary) } : {}),
                ...(typeof rawResult.error === 'string' ? { error: scrubUnknown(rawResult.error) } : {}),
              }
            : scrubUnknown(rawResult);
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

    // Never embed the payload in errors: blind_fill payloads carry
    // credentials. A failed write fails fast instead of hanging to timeout.
    const failWrite = () => {
      const waiter = pendingRequests.get(reqId);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      pendingRequests.delete(reqId);
      resolve({
        ok: false,
        connected: false,
        error: 'Zen Bridge write failed before the command was delivered; it was not retried.',
      });
    };
    try {
      client.write(JSON.stringify({ type: 'command', reqId, payload }) + '\n', (err) => {
        if (err) failWrite();
      });
    } catch {
      failWrite();
    }
  });
}

export function getZenBridgeStatus(): ZenBridgeStatus {
  const manifestReady = fs.existsSync(ZEN_MANIFEST_PATH);
  const zenInstalled =
    fs.existsSync('/usr/bin/zen-browser') || fs.existsSync('/opt/zen-browser-bin/zen-bin');
  return {
    connected: Boolean(activeClient && !activeClient.destroyed && activeClient.writable !== false),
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
