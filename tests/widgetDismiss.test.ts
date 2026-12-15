import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'node:http';
import type { HomeCard } from '../shared/types';
import { saveHomeCard } from '../server/db';
import { app } from '../server/index';

function widgetCard(id: string, dismissible = true): HomeCard {
  const now = new Date().toISOString();
  return {
    id,
    kind: 'widget',
    placement: { order: 99, group: 'panels', dismissible },
    presentation: {
      requiredRuntimeVersion: '3.1.0',
      app: true,
      openAtStart: true,
      body: '(() => <View><Text>panel</Text></View>)()',
      header: { title: 'Dismiss Test Panel' },
      actions: [{ id: 'ask', label: 'Ask in Chat', placement: 'footer', prompt: 'Update my panel' }],
      fallback: { title: 'Dismiss Test Panel', text: 'panel' },
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe('Home widget panel dismiss (×) button', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('renders a dismiss × in WidgetCard wired to onDismiss, gated by dismissible', () => {
    const widget = fs.readFileSync(path.join(process.cwd(), 'src/components/WidgetRuntime.tsx'), 'utf8');
    // Regression: onDismiss was declared/passed but never destructured or rendered.
    expect(widget).toContain('onDismiss,');
    expect(widget).toContain('dismissible = true');
    expect(widget).toContain('onDismiss && dismissible');
    expect(widget).toContain('onClick={() => onDismiss(id)}');
    expect(widget).toContain('aria-label="Dismiss panel"');
    expect(widget).toContain('widget-dismiss-');

    const rail = fs.readFileSync(path.join(process.cwd(), 'src/components/HomeRail.tsx'), 'utf8');
    expect(rail).toContain('onDismiss={onDismissCard}');
    expect(rail).toContain('dismissible={card.placement?.dismissible ?? true}');
  });

  it('dismiss endpoint removes a newly created widget panel', async () => {
    saveHomeCard(widgetCard('hc-widget-dismiss-test'));
    const before = await fetch(`${baseUrl}/api/home/cards`).then((r) => r.json());
    expect((before.cards || []).some((c: HomeCard) => c.id === 'hc-widget-dismiss-test')).toBe(true);

    const res = await fetch(`${baseUrl}/api/home/cards/hc-widget-dismiss-test`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);

    const after = await fetch(`${baseUrl}/api/home/cards`).then((r) => r.json());
    expect((after.cards || []).some((c: HomeCard) => c.id === 'hc-widget-dismiss-test')).toBe(false);
  }, 15000);
});
