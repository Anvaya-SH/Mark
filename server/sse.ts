import type { Response } from 'express';

export interface SseClient {
  id: string;
  res: Response;
  channel: string;
}

class SseBroker {
  private clients = new Map<string, Set<SseClient>>();

  subscribe(channel: string, res: Response, initialEvent?: { event: string; data: unknown }): string {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const id = `sse_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const client: SseClient = { id, res, channel };

    if (!this.clients.has(channel)) {
      this.clients.set(channel, new Set());
    }
    this.clients.get(channel)!.add(client);

    if (initialEvent) {
      this.sendToClient(client, initialEvent.event, initialEvent.data);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(`event: beat\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);

    res.on('close', () => {
      clearInterval(heartbeat);
      this.clients.get(channel)?.delete(client);
    });

    return id;
  }

  emit(channel: string, event: string, data: unknown) {
    const set = this.clients.get(channel);
    if (!set || set.size === 0) return;
    for (const client of set) {
      this.sendToClient(client, event, data);
    }
  }

  broadcastUserEvent(type: string, payload: unknown = {}) {
    this.emit('user:events', 'user_event', {
      type,
      payload,
      ts: new Date().toISOString(),
    });
  }

  private sendToClient(client: SseClient, event: string, data: unknown) {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      this.clients.get(client.channel)?.delete(client);
    }
  }
}

export const sseBroker = new SseBroker();
