import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  MicroVmExecResult,
  MicroVmScreenshot,
  MicroVmStatus,
} from '../shared/types.ts';

const execFileAsync = promisify(execFile);

export const MICROVM_CONTAINER_NAME = 'lark-microvm' as const;
export const MICROVM_IMAGE = 'lark-microvm:latest' as const;
export const MICROVM_CDP_PORT = 19222;
export const MICROVM_NOVNC_PORT = 16080;
export const MICROVM_VNC_PORT = 15900;
export const MICROVM_SCREEN_WIDTH = 1366;
export const MICROVM_SCREEN_HEIGHT = 820;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DOCKERFILE_PATH = path.join(REPO_ROOT, 'docker', 'lark-microvm.Dockerfile');

export type { MicroVmExecResult, MicroVmScreenshot, MicroVmStatus };

export interface MicroVmDetailedStatus extends MicroVmStatus {
  dockerAvailable: boolean;
}

export interface MicroVmStartOptions {
  workspacePath?: string;
  browserProfilePath?: string;
}

export interface MicroVmInputPayload {
  type: 'click' | 'double_click' | 'move' | 'scroll' | 'type' | 'key';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
}

let cachedLastScreenshotBase64: string | undefined;

async function runDocker(
  args: string[],
  timeoutMs = 15000,
  maxBuffer = 4 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('docker', args, {
    timeout: timeoutMs,
    maxBuffer,
    encoding: 'utf8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function getDefaultBrowserProfilePath(): string {
  return path.join(os.homedir(), '.lark', 'microvm-profile');
}

async function fetchActiveCdpUrl(): Promise<string | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${MICROVM_CDP_PORT}/json/list`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) return undefined;
    const targets = (await res.json()) as Array<{ type?: string; url?: string }>;
    const page = targets.find((t) => t.type === 'page' && typeof t.url === 'string');
    return page?.url ?? targets[0]?.url ?? undefined;
  } catch {
    return undefined;
  }
}

export async function getMicroVmStatus(): Promise<MicroVmDetailedStatus> {
  const base: MicroVmDetailedStatus = {
    dockerAvailable: false,
    imageReady: false,
    running: false,
    containerName: MICROVM_CONTAINER_NAME,
    vncPort: MICROVM_VNC_PORT,
    noVncUrl: `http://127.0.0.1:${MICROVM_NOVNC_PORT}/vnc.html?autoconnect=1&resize=scale`,
    cdpPort: MICROVM_CDP_PORT,
    cdpUrl: `http://127.0.0.1:${MICROVM_CDP_PORT}`,
    ...(cachedLastScreenshotBase64 ? { lastScreenshotBase64: cachedLastScreenshotBase64 } : {}),
  };

  try {
    await runDocker(['version', '--format', '{{.Server.Version}}'], 3000);
    base.dockerAvailable = true;
  } catch (err) {
    base.error = err instanceof Error ? err.message : 'Docker daemon unavailable';
    return base;
  }

  try {
    await runDocker(['image', 'inspect', MICROVM_IMAGE], 5000);
    base.imageReady = true;
  } catch {
    base.imageReady = false;
  }

  try {
    const { stdout } = await runDocker(
      ['inspect', '--format', '{{.Id}}\t{{.State.Running}}\t{{.State.StartedAt}}', MICROVM_CONTAINER_NAME],
      5000,
    );
    const line = stdout.trim();
    if (line) {
      const [id, runningStr, startedAt] = line.split('\t');
      base.containerId = id ? id.slice(0, 12) : undefined;
      base.running = runningStr === 'true';
      if (base.running && startedAt) {
        const startedMs = Date.parse(startedAt);
        if (!Number.isNaN(startedMs)) {
          base.uptime = Math.max(0, Math.floor((Date.now() - startedMs) / 1000));
        }
        base.browserUrl = await fetchActiveCdpUrl();
      }
    }
  } catch {
    // Container does not exist yet
  }

  return base;
}

export async function ensureMicroVmImage(): Promise<{
  ok: boolean;
  built: boolean;
  image: string;
  error?: string;
}> {
  try {
    await runDocker(['image', 'inspect', MICROVM_IMAGE], 5000);
    return { ok: true, built: false, image: MICROVM_IMAGE };
  } catch {
    // Image missing; build it from docker/lark-microvm.Dockerfile
  }

  if (!existsSync(DOCKERFILE_PATH)) {
    return {
      ok: false,
      built: false,
      image: MICROVM_IMAGE,
      error: `Dockerfile not found at ${DOCKERFILE_PATH}`,
    };
  }

  try {
    await runDocker(
      ['build', '-t', MICROVM_IMAGE, '-f', DOCKERFILE_PATH, REPO_ROOT],
      10 * 60 * 1000,
      16 * 1024 * 1024,
    );
    return { ok: true, built: true, image: MICROVM_IMAGE };
  } catch (err) {
    return {
      ok: false,
      built: false,
      image: MICROVM_IMAGE,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function waitForMicroVmReady(timeoutMs = 12000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${MICROVM_CDP_PORT}/json/version`, {
        signal: AbortSignal.timeout(800),
      });
      if (res.ok) {
        return;
      }
    } catch {
      // Not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function startMicroVm(options: MicroVmStartOptions = {}): Promise<MicroVmDetailedStatus> {
  const imageResult = await ensureMicroVmImage();
  if (!imageResult.ok) {
    throw new Error(imageResult.error || `Failed to prepare Docker image ${MICROVM_IMAGE}`);
  }

  const current = await getMicroVmStatus();
  if (current.running) {
    return current;
  }

  if (current.containerId) {
    await runDocker(['rm', '-f', MICROVM_CONTAINER_NAME], 10000).catch(() => undefined);
  }

  const profilePath = path.resolve(options.browserProfilePath || getDefaultBrowserProfilePath());
  mkdirSync(profilePath, { recursive: true });

  const args = [
    'run',
    '-d',
    '--name',
    MICROVM_CONTAINER_NAME,
    '--shm-size=1g',
    '-p',
    `127.0.0.1:${MICROVM_CDP_PORT}:9222`,
    '-p',
    `127.0.0.1:${MICROVM_NOVNC_PORT}:6080`,
    '-p',
    `127.0.0.1:${MICROVM_VNC_PORT}:5900`,
    '-v',
    `${profilePath}:/data/browser-profile`,
  ];

  if (options.workspacePath) {
    const resolvedWorkspace = path.resolve(options.workspacePath);
    if (existsSync(resolvedWorkspace)) {
      args.push('-v', `${resolvedWorkspace}:/workspace`);
    }
  }

  args.push(MICROVM_IMAGE);

  await runDocker(args, 20000);
  await waitForMicroVmReady(12000);
  return getMicroVmStatus();
}

export async function stopMicroVm(): Promise<MicroVmDetailedStatus> {
  cachedLastScreenshotBase64 = undefined;
  try {
    await runDocker(['rm', '-f', MICROVM_CONTAINER_NAME], 15000);
  } catch {
    // Ignore if container does not exist
  }
  return getMicroVmStatus();
}

export async function execInMicroVm(command: string, timeoutMs = 30000): Promise<MicroVmExecResult> {
  try {
    const { stdout, stderr } = await runDocker(
      ['exec', MICROVM_CONTAINER_NAME, 'bash', '-lc', command],
      timeoutMs,
      8 * 1024 * 1024,
    );
    return { ok: true, exitCode: 0, stdout, stderr };
  } catch (err: unknown) {
    const execErr = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    return {
      ok: false,
      exitCode,
      stdout: execErr.stdout ?? '',
      stderr: execErr.stderr ?? execErr.message ?? 'Docker exec failed',
    };
  }
}

function parsePngDimensions(pngBuffer: Buffer): { width: number; height: number } {
  // PNG header (8 bytes) + IHDR length (4 bytes) + "IHDR" (4 bytes) -> width @ 16, height @ 20
  if (pngBuffer.length >= 24 && pngBuffer.toString('ascii', 12, 16) === 'IHDR') {
    return {
      width: pngBuffer.readUInt32BE(16),
      height: pngBuffer.readUInt32BE(20),
    };
  }
  return { width: MICROVM_SCREEN_WIDTH, height: MICROVM_SCREEN_HEIGHT };
}

export async function captureMicroVmScreenshot(): Promise<MicroVmScreenshot> {
  const { stdout } = await runDocker(
    [
      'exec',
      MICROVM_CONTAINER_NAME,
      'bash',
      '-c',
      `rm -f /tmp/lark-shot.png && ((command -v scrot >/dev/null && DISPLAY=:99 scrot /tmp/lark-shot.png) || ffmpeg -y -loglevel error -f x11grab -video_size ${MICROVM_SCREEN_WIDTH}x${MICROVM_SCREEN_HEIGHT} -i :99 -vframes 1 /tmp/lark-shot.png) && base64 -w0 /tmp/lark-shot.png`,
    ],
    15000,
    16 * 1024 * 1024,
  );

  const base64Png = stdout.trim();
  if (!base64Png) {
    throw new Error('Failed to capture Micro-VM screenshot: empty output');
  }

  cachedLastScreenshotBase64 = base64Png;
  const { width, height } = parsePngDimensions(Buffer.from(base64Png, 'base64'));
  return { base64Png, width, height };
}

function mapXdotoolKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const aliasMap: Record<string, string> = {
    enter: 'Return',
    return: 'Return',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    backspace: 'BackSpace',
    delete: 'Delete',
    space: 'space',
    up: 'Up',
    arrowup: 'Up',
    down: 'Down',
    arrowdown: 'Down',
    left: 'Left',
    arrowleft: 'Left',
    right: 'Right',
    arrowright: 'Right',
    home: 'Home',
    end: 'End',
    pageup: 'Prior',
    pagedown: 'Next',
  };

  if (trimmed.includes('+')) {
    return trimmed
      .split('+')
      .map((part) => {
        const lower = part.trim().toLowerCase();
        if (lower === 'ctrl' || lower === 'control') return 'ctrl';
        if (lower === 'alt') return 'alt';
        if (lower === 'shift') return 'shift';
        if (lower === 'meta' || lower === 'cmd' || lower === 'super') return 'super';
        return aliasMap[lower] ?? part.trim();
      })
      .join('+');
  }

  return aliasMap[trimmed.toLowerCase()] ?? trimmed;
}

function runDockerWithStdin(args: string[], stdinText: string, timeoutMs = 10000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Docker command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || `xdotool exited with code ${code}`));
      }
    });

    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

function clampCoord(val: number | undefined, max: number): number {
  const n = Number.isFinite(val) ? Math.round(val as number) : 0;
  return Math.max(0, Math.min(max, n));
}

export async function sendMicroVmInput(
  input: MicroVmInputPayload,
): Promise<{ ok: boolean; action: string; detail?: string }> {
  const execBase = ['exec', MICROVM_CONTAINER_NAME, 'env', 'DISPLAY=:99', 'xdotool'];

  switch (input.type) {
    case 'move': {
      const x = clampCoord(input.x, MICROVM_SCREEN_WIDTH);
      const y = clampCoord(input.y, MICROVM_SCREEN_HEIGHT);
      await runDocker([...execBase, 'mousemove', '--sync', String(x), String(y)], 8000);
      return { ok: true, action: 'move', detail: `${x},${y}` };
    }

    case 'click': {
      const args = [...execBase];
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        const x = clampCoord(input.x, MICROVM_SCREEN_WIDTH);
        const y = clampCoord(input.y, MICROVM_SCREEN_HEIGHT);
        args.push('mousemove', '--sync', String(x), String(y), 'click', '1');
        await runDocker(args, 8000);
        return { ok: true, action: 'click', detail: `${x},${y}` };
      }
      args.push('click', '1');
      await runDocker(args, 8000);
      return { ok: true, action: 'click' };
    }

    case 'double_click': {
      const args = [...execBase];
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        const x = clampCoord(input.x, MICROVM_SCREEN_WIDTH);
        const y = clampCoord(input.y, MICROVM_SCREEN_HEIGHT);
        args.push('mousemove', '--sync', String(x), String(y));
      }
      args.push('click', '--repeat', '2', '--delay', '80', '1');
      await runDocker(args, 8000);
      return { ok: true, action: 'double_click' };
    }

    case 'scroll': {
      const deltaY = typeof input.deltaY === 'number' ? input.deltaY : 300;
      const button = deltaY >= 0 ? '5' : '4';
      const ticks = Math.max(1, Math.min(20, Math.round(Math.abs(deltaY) / 100)));
      const args = [...execBase];
      if (typeof input.x === 'number' && typeof input.y === 'number') {
        const x = clampCoord(input.x, MICROVM_SCREEN_WIDTH);
        const y = clampCoord(input.y, MICROVM_SCREEN_HEIGHT);
        args.push('mousemove', '--sync', String(x), String(y));
      }
      args.push('click', '--repeat', String(ticks), button);
      await runDocker(args, 8000);
      return { ok: true, action: 'scroll', detail: `deltaY=${deltaY}` };
    }

    case 'type': {
      const text = input.text ?? '';
      if (!text) {
        return { ok: true, action: 'type', detail: 'empty' };
      }
      await runDockerWithStdin(
        ['exec', '-i', MICROVM_CONTAINER_NAME, 'env', 'DISPLAY=:99', 'xdotool', 'type', '--clearmodifiers', '--delay', '12', '--file', '-'],
        text,
        15000,
      );
      return { ok: true, action: 'type', detail: `${text.length} chars` };
    }

    case 'key': {
      const key = mapXdotoolKey(input.key || 'Return');
      await runDocker([...execBase, 'key', '--clearmodifiers', key], 8000);
      return { ok: true, action: 'key', detail: key };
    }

    default: {
      throw new Error(`Unsupported Micro-VM input type: ${String((input as { type?: unknown }).type)}`);
    }
  }
}
