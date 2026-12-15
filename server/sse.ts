import type { Response } from 'express';

export interface SseClient {
  id: string;
  res: Response;
  channel: string;
}

interface InternalClient extends SseClient {
  queue: string[];
  queuedBytes: number;
  waitingDrain: boolean;
  closed: boolean;
  cleanup: () => void;
  onDrain: () => void;
}

interface ReplayFrame {
  seq: number;
  frame: string;
  bytes: number;
}

/** Measured SSE bounds: slow/dead clients are dropped (EventSource reconnects
 * and resyncs from the snapshot/poll endpoints) instead of buffering forever. */
export const SSE_HEARTBEAT_MS = 15000;
export const SSE_RETRY_MS = 3000;
export const SSE_MAX_CLIENTS_PER_CHANNEL = 50;
export const SSE_MAX_QUEUED_EVENTS_PER_CLIENT = 100;
export const SSE_MAX_QUEUED_BYTES_PER_CLIENT = 1024 * 1024;
export const SSE_REPLAY_FRAMES_PER_CHANNEL = 100;
export const SSE_REPLAY_BYTES_PER_CHANNEL = 2 * 1024 * 1024;

/** UTF-8 byte length (string .length undercounts multi-byte payloads). */
function frameBytes(frame: string): number {
  return Buffer.byteLength(frame, 'utf8');
}

export class SseBroker {
  private clients = new Map<string, Set<InternalClient>>();
  private replay = new Map<string, ReplayFrame[]>();
  private seq = 0;

  subscribe(
    channel: string,
    res: Response,
    initialEvent?: { event: string; data: unknown },
    lastEventId?: string,
  ): string {
    const existing = this.clients.get(channel);
    if (existing && existing.size >= SSE_MAX_CLIENTS_PER_CHANNEL) {
      try {
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
      } catch { /* client already gone */ }
      try {
        res.write('event: error\ndata: {"error":"Too many connections for this stream."}\n\n');
      } catch { /* client already gone */ }
      try { res.end?.(); } catch { /* client already gone */ }
      return '';
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const id = `sse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const client: InternalClient = {
      id,
      res,
      channel,
      queue: [],
      queuedBytes: 0,
      waitingDrain: false,
      closed: false,
      cleanup: () => undefined,
      onDrain: () => undefined,
    };

    if (!this.clients.has(channel)) this.clients.set(channel, new Set());
    this.clients.get(channel)!.add(client);

    const heartbeat = setInterval(
      () => this.enqueueFrame(client, `event: beat\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`),
      SSE_HEARTBEAT_MS,
    );
    (heartbeat as { unref?: () => void }).unref?.();

    const cleanup = () => {
      if (client.closed) return;
      client.closed = true;
      clearInterval(heartbeat);
      try {
        (res as unknown as { off?: (event: string, fn: () => void) => void }).off?.('drain', client.onDrain);
      } catch { /* client already gone */ }
      client.queue = [];
      client.queuedBytes = 0;
      client.waitingDrain = false;
      const clients = this.clients.get(channel);
      clients?.delete(client);
      if (clients && !clients.size) this.clients.delete(channel);
    };
    client.cleanup = cleanup;
    client.onDrain = () => this.flushQueue(client);
    res.once('close', cleanup);
    res.once('error', cleanup);

    // Reconnecting EventSource sends Last-Event-ID: replay only the gap we
    // still hold, then the caller's fresh snapshot resyncs authoritatively.
    this.writeRaw(client, `retry: ${SSE_RETRY_MS}\n\n`);
    const missed = this.missedFrames(channel, lastEventId);
    for (const frame of missed) this.enqueueFrame(client, frame);
    if (initialEvent) {
      const frame = this.frame(null, initialEvent.event, initialEvent.data);
      if (frame) this.enqueueFrame(client, frame);
    }

    return id;
  }

  emit(channel: string, event: string, data: unknown) {
    const set = this.clients.get(channel);
    const seq = ++this.seq;
    const frame = this.frame(seq, event, data);
    if (!frame) return;
    this.rememberFrame(channel, { seq, frame, bytes: frameBytes(frame) });
    if (!set || set.size === 0) return;
    // Snapshot the client list: a slow client dropped mid-loop mutates the set.
    for (const client of [...set]) this.enqueueFrame(client, frame);
  }

  broadcastUserEvent(type: string, payload: unknown = {}) {
    this.emit('user:events', 'user_event', {
      type,
      payload,
      ts: new Date().toISOString(),
    });
  }

  clientCount(channel?: string): number {
    if (channel !== undefined) return this.clients.get(channel)?.size ?? 0;
    let total = 0;
    for (const set of this.clients.values()) total += set.size;
    return total;
  }

  queuedEvents(clientId: string): number {
    for (const set of this.clients.values()) {
      for (const client of set) if (client.id === clientId) return client.queue.length;
    }
    return 0;
  }

  private missedFrames(channel: string, lastEventId?: string): string[] {
    if (!lastEventId) return [];
    const last = Number(lastEventId);
    if (!Number.isInteger(last) || last < 0) return [];
    const frames = this.replay.get(channel) ?? [];
    if (!frames.length || frames[0].seq > last + 1) return []; // gap evicted: snapshot resyncs
    return frames.filter((f) => f.seq > last).map((f) => f.frame);
  }

  private rememberFrame(channel: string, entry: ReplayFrame) {
    let frames = this.replay.get(channel);
    if (!frames) {
      frames = [];
      this.replay.set(channel, frames);
    }
    frames.push(entry);
    let bytes = frames.reduce((sum, f) => sum + f.bytes, 0);
    while (frames.length > SSE_REPLAY_FRAMES_PER_CHANNEL || (bytes > SSE_REPLAY_BYTES_PER_CHANNEL && frames.length > 1)) {
      const dropped = frames.shift()!;
      bytes -= dropped.bytes;
    }
  }

  private frame(seq: number | null, event: string, data: unknown): string | null {
    let payload: string;
    try {
      payload = JSON.stringify(data);
    } catch {
      return null;
    }
    if (payload === undefined) payload = 'null';
    return `${seq === null ? '' : `id: ${seq}\n`}event: ${event}\ndata: ${payload}\n\n`;
  }

  /** Returns false when the socket is backpressured (frame queued, not lost). */
  private writeRaw(client: InternalClient, frame: string): boolean {
    if (client.closed) return false;
    const res = client.res as Response & { writableEnded?: boolean; destroyed?: boolean };
    if (res.writableEnded || res.destroyed) {
      client.cleanup();
      return false;
    }
    try {
      const accepted = client.res.write(frame);
      if (accepted === false) {
        client.waitingDrain = true;
        client.res.once('drain', client.onDrain);
        return false;
      }
      return true;
    } catch {
      this.dropClient(client);
      return false;
    }
  }

  private enqueueFrame(client: InternalClient, frame: string) {
    if (client.closed) return;
    if (client.queue.length > 0 || client.waitingDrain) {
      if (
        client.queue.length >= SSE_MAX_QUEUED_EVENTS_PER_CLIENT ||
        client.queuedBytes + frameBytes(frame) > SSE_MAX_QUEUED_BYTES_PER_CLIENT
      ) {
        this.dropClient(client);
        return;
      }
      client.queue.push(frame);
      client.queuedBytes += frameBytes(frame);
      return;
    }
    this.writeRaw(client, frame);
  }

  private flushQueue(client: InternalClient) {
    client.waitingDrain = false;
    while (!client.closed && client.queue.length > 0) {
      const frame = client.queue.shift()!;
      client.queuedBytes -= frameBytes(frame);
      if (!this.writeRaw(client, frame)) return; // drain re-armed inside writeRaw
    }
  }

  private dropClient(client: InternalClient) {
    client.cleanup();
    try {
      const res = client.res as Response & { destroy?: () => void };
      if (typeof res.destroy === 'function') res.destroy();
      else res.end?.();
    } catch { /* client already gone */ }
  }

}

export const sseBroker = new SseBroker();
