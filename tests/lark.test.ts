import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import { generateSquirclePath, generateSquircleRingPath } from '../src/lib/squircle';
import { validateWidgetTsx } from '../server/tools';
import { app } from '../server/index';

describe('Lark UI & Geometry', () => {
  it('generates valid Apple continuous squircle SVG path & ring path', () => {
    const p = generateSquirclePath(0, 0, 320, 120, 22);
    expect(p).toContain('M ');
    expect(p).toContain(' A ');
    expect(p).toContain(' C ');
    expect(p.endsWith('Z')).toBe(true);

    const ring = generateSquircleRingPath(320, 120, 22, 1);
    expect(ring.split('M ').length).toBe(3);
  });

  it('compiles valid Generative UI widget TSX via Sucrase and rejects invalid/empty TSX', () => {
    const ok = validateWidgetTsx(`(() => <View style={widgetStyle('body')}><Text>Ok</Text></View>)()`);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.compiled).toContain('React.createElement');
      expect(ok.compiled).toContain('LarkRemoteWidget');
    }

    const empty = validateWidgetTsx('   ');
    expect(empty.ok).toBe(false);

    const bad = validateWidgetTsx('<View><Unclosed></View>');
    expect(bad.ok).toBe(false);
  });
});

describe('Lark Backend API & Agent Synthesis', () => {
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

  it('serves health, widget-styles (346 keys), and bootstrap data', async () => {
    const h = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    expect(h.ok).toBe(true);

    const styles = await fetch(`${baseUrl}/api/widget-styles`).then((r) => r.json());
    expect(Object.keys(styles.styles.dark).length).toBeGreaterThanOrEqual(340);
    expect(Object.keys(styles.styles.light).length).toBeGreaterThanOrEqual(340);

    const boot = await fetch(`${baseUrl}/api/bootstrap`).then((r) => r.json());
    expect(boot.billing.planLabel).toBeTruthy();
    expect(boot.projects.length).toBeGreaterThanOrEqual(1);
    expect(boot.connectors.length).toBeGreaterThanOrEqual(20);
    expect(boot.preferences.grainOverlay).toBe(true);
    expect(boot.preferences.activeProvider).toBe('antigravity');

    const agy = await fetch(`${baseUrl}/api/antigravity/status`).then((r) => r.json());
    expect(typeof agy.authenticated).toBe('boolean');
  }, 15000);

  it('searches seeded watches & projects cleanly', async () => {
    const res = await fetch(`${baseUrl}/api/search?q=blackout`).then((r) => r.json());
    expect(res.topHit).not.toBeNull();
    expect(res.links.length).toBeGreaterThan(0);
    expect(res.messages.length).toBeGreaterThan(0);
  });

  it('runs autonomous agent to generate flight_list, calendar, and Home panel TSX widget', async () => {
    // Flights
    await fetch(`${baseUrl}/api/conversations/conv-test/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Flights Mumbai BOM to Bengaluru BLR tomorrow' }),
    });
    await new Promise((r) => setTimeout(r, 1100));
    const msgsRes = await fetch(`${baseUrl}/api/conversations/conv-test/messages`).then((r) => r.json());
    const flightMsg = msgsRes.messages.find((m: { presentation?: { kind: string } }) => m.presentation?.kind === 'flight_list');
    expect(flightMsg).toBeDefined();
    expect(flightMsg.presentation.flights.length).toBeGreaterThan(0);

    // Order Summary intent (before product comparison)
    await fetch(`${baseUrl}/api/conversations/conv-test/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Order coffee and croissant delivery' }),
    });
    await new Promise((r) => setTimeout(r, 900));
    const orderMsgs = await fetch(`${baseUrl}/api/conversations/conv-test/messages`).then((r) => r.json());
    const orderMsg = orderMsgs.messages.find((m: { presentation?: { kind: string } }) => m.presentation?.kind === 'order_summary');
    expect(orderMsg).toBeDefined();
    expect(orderMsg.presentation.order.merchant).toContain('Blue Bottle');

    // Home panel creation (verify clean title without leading colon)
    const panelRes = await fetch(`${baseUrl}/api/home/create-panel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Track daily reading habit streak' }),
    }).then((r) => r.json());
    expect(panelRes.ok).toBe(true);
    const createdWidget = panelRes.cards.find(
      (c: { kind: string; presentation?: { body?: string; header?: { title?: string } } }) =>
        c.kind === 'widget' && c.presentation?.body?.includes('Morning check-in')
    );
    expect(createdWidget).toBeDefined();
    expect(createdWidget.presentation.header.title).not.toMatch(/^:/);
  });

  it('reports forked Lark Core (Anvaya.sh) status with GUI/TUI stripped', async () => {
    const status = await fetch(`${baseUrl}/api/lark-core/status`).then((r) => r.json());
    expect(status.agent).toBe('Lark');
    expect(status.institute).toBe('Anvaya.sh');
    expect(status.vendor).toBe('Anvaya.sh');
    expect(status.engine).toBe('lark-core');
    expect(status.guiRemoved).toBe(true);
    expect(status.tuiRemoved).toBe(true);
    expect(status.headless).toBe(true);
  });

  it('lists/creates safe project directories and persists project rootPath', async () => {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-fs-test-'));
    try {
      const listBefore = await fetch(
        `${baseUrl}/api/fs/list?path=${encodeURIComponent(tmpBase)}`
      ).then((r) => r.json());
      expect(listBefore.path).toBe(tmpBase);
      expect(Array.isArray(listBefore.dirs)).toBe(true);

      const mkdirRes = await fetch(`${baseUrl}/api/fs/mkdir`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ parentPath: tmpBase, name: 'my-lark-workspace' }),
      });
      expect(mkdirRes.status).toBe(201);
      const mkdirJson = await mkdirRes.json();
      expect(mkdirJson.ok).toBe(true);
      expect(mkdirJson.dir.path).toBe(path.join(tmpBase, 'my-lark-workspace'));

      // Reject escaping system paths
      const badRes = await fetch(`${baseUrl}/api/fs/list?path=${encodeURIComponent('/etc')}`);
      expect(badRes.status).toBe(403);

      // Persist rootPath on project creation
      const created = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Workspace Scoped Project',
          rootPath: mkdirJson.dir.path,
        }),
      }).then((r) => r.json());
      expect(created.project.rootPath).toBe(mkdirJson.dir.path);

      const fetched = await fetch(`${baseUrl}/api/projects/${created.project.id}`).then((r) => r.json());
      expect(fetched.project.rootPath).toBe(mkdirJson.dir.path);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  });

  it('extracts daily memories cleanly via /api/memory/extract-daily', async () => {
    const res = await fetch(`${baseUrl}/api/memory/extract-daily`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.ok).toBe(true);
    expect(typeof data.date).toBe('string');
    expect(Array.isArray(data.memories)).toBe(true);

    const prefs = await fetch(`${baseUrl}/api/preferences`).then((r) => r.json());
    expect(typeof prefs.lastDailyMemoryAt).toBe('number');
  });

  it('enforces 403 permission gate for host computer-use when hostControlAllowed is false', async () => {
    const prefs = await fetch(`${baseUrl}/api/preferences`).then((r) => r.json());
    expect(prefs.hostControlAllowed).toBe(false);

    const res = await fetch(`${baseUrl}/api/computer-use/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'host', action: 'screenshot' }),
    });
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.ok).toBe(false);
    expect(data.allowed).toBe(false);
    expect(String(data.error || '').toLowerCase()).toContain('disabled');
  });

  it('seeds all 36 Hark connectors and supports toggling', async () => {
    const res = await fetch(`${baseUrl}/api/connectors`).then((r) => r.json());
    expect(Array.isArray(res.connectors)).toBe(true);
    expect(res.connectors.length).toBeGreaterThanOrEqual(36);
    const ids = new Set(res.connectors.map((c: { id: string }) => c.id));
    for (const expectedId of ['google', 'github', 'doordash', 'airbnb', 'netflix', 'venmo']) {
      expect(ids.has(expectedId)).toBe(true);
    }

    const toggled = await fetch(`${baseUrl}/api/connectors/github/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connected: true }),
    }).then((r) => r.json());
    expect(toggled.connector.connected).toBe(true);
  });

  it('enforces Groq API key needsKey contract on /api/transcribe', async () => {
    const form = new FormData();
    form.append('audio', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm' }), 'sample.webm');
    const res = await fetch(`${baseUrl}/api/transcribe`, {
      method: 'POST',
      body: form,
    });
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.ok).toBe(false);
    expect(data.needsKey).toBe(true);
  });

  it('serves /api/live/config with gemini-4-live and antigravitySupportsLiveAudio: false', async () => {
    const cfg = await fetch(`${baseUrl}/api/live/config`).then((r) => r.json());
    expect(cfg.liveModel).toBe('gemini-4-live');
    expect(cfg.antigravitySupportsLiveAudio).toBe(false);
    expect(typeof cfg.hasGeminiKey).toBe('boolean');
    expect(cfg.wsEndpoint).toContain('BidiGenerateContent');
  });

  it('enforces google-antigravity as sole OAuth provider in lark-backend', () => {
    const pyBin = '/home/anvaya/.hermes/hermes-agent/venv/bin/python';
    const backendDir = path.resolve(process.cwd(), 'lark-backend');
    const out = execFileSync(
      pyBin,
      [
        '-c',
        `import sys, json; sys.path.insert(0, ${JSON.stringify(backendDir)}); from hermes_cli.auth import get_oauth_providers; from acp_adapter.auth import TERMINAL_SETUP_AUTH_METHOD_ID; print(json.dumps({"providers": get_oauth_providers(), "method": TERMINAL_SETUP_AUTH_METHOD_ID}))`,
      ],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(out.trim());
    expect(parsed.providers).toEqual(['google-antigravity']);
    expect(parsed.method).toBe('lark-antigravity-oauth');
  });
  it('serves the full Hark contract on GET /api/hark/contract', async () => {
    const res = await fetch(`${baseUrl}/api/hark/contract`);
    expect(res.status).toBe(200);
    const contract = await res.json();
    expect(Array.isArray(contract.routes)).toBe(true);
    expect(contract.routes).toContain('/chat');
    expect(contract.routes).toContain('/settings/billing');
    expect(Array.isArray(contract.toolRegistry)).toBe(true);
    expect(contract.toolRegistry).toContainEqual({ name: 'browser', category: 'computer' });
    expect(contract.presentationKinds).toHaveLength(15);
    expect(Array.isArray(contract.homeCardKinds)).toBe(true);
    expect(contract.homeCardKinds).toContain('widget');
    expect(contract.handoffTimings.glassFadeSeconds).toBe(0.2);
    expect(contract.handoffTimings.handoffSeconds).toBe(0.12);
    expect(contract.approvalKinds.secretFormKinds).toContain('login');
    expect(contract.featureFlags.PANELS_ENABLED).toBe('widgets_enabled');
    expect(contract.meterSubsystems).toContain('message');
    expect(contract.syncPatchOps).toContain('entry_add');
    expect(contract.trpcProcedures).toHaveLength(23);
    expect(contract.trpcProcedures).toContain('billing.checkout');
    expect(Array.isArray(contract.plans)).toBe(true);
    expect(contract.plans.length).toBeGreaterThanOrEqual(3);
    expect(contract.plans[0].priceMonthly).toBe(0);
    expect(Array.isArray(contract.settingsSections)).toBe(true);
    expect(contract.settingsSections).toContain('Usage and plan');
  });

  it('serves Hark slices on routes/tools/cards/plans endpoints', async () => {
    const routesRes = await fetch(`${baseUrl}/api/hark/routes`);
    expect(routesRes.status).toBe(200);
    const routesJson = await routesRes.json();
    expect(Array.isArray(routesJson.routes)).toBe(true);
    expect(routesJson.routes).toContain('/plans');

    const toolsRes = await fetch(`${baseUrl}/api/hark/tools`);
    expect(toolsRes.status).toBe(200);
    const toolsJson = await toolsRes.json();
    expect(Array.isArray(toolsJson.tools)).toBe(true);
    expect(toolsJson.tools.length).toBeGreaterThan(0);
    expect(toolsJson.tools[0]).toHaveProperty('name');
    expect(toolsJson.tools[0]).toHaveProperty('category');

    const cardsRes = await fetch(`${baseUrl}/api/hark/cards`);
    expect(cardsRes.status).toBe(200);
    const cardsJson = await cardsRes.json();
    expect(cardsJson.presentationKinds).toHaveLength(15);
    expect(Array.isArray(cardsJson.homeCardKinds)).toBe(true);

    const plansRes = await fetch(`${baseUrl}/api/hark/plans`);
    expect(plansRes.status).toBe(200);
    const plansJson = await plansRes.json();
    expect(Array.isArray(plansJson.plans)).toBe(true);
    expect(plansJson.plans.map((pl: { priceMonthly: number }) => pl.priceMonthly)).toEqual([0, 20, 100]);
  });

  it('persists Hark flag toggles via POST /api/hark/flags', async () => {
    const getRes = await fetch(`${baseUrl}/api/hark/flags`);
    expect(getRes.status).toBe(200);
    const before = await getRes.json();
    expect(before.flags).toBeTypeOf('object');

    const postRes = await fetch(`${baseUrl}/api/hark/flags`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'rooms', enabled: true }),
    });
    expect(postRes.status).toBe(200);
    const posted = await postRes.json();
    expect(posted.flags.rooms).toBe(true);

    const after = await fetch(`${baseUrl}/api/hark/flags`).then((r) => r.json());
    expect(after.flags).toEqual(posted.flags);
    expect(after.flags.rooms).toBe(true);
  });

  it('seeds the Hark launch-video proactivity card and POSTing its action emits a links message', async () => {
    const cardsRes = await fetch(`${baseUrl}/api/home/cards`);
    expect(cardsRes.status).toBe(200);
    const cardsJson = await cardsRes.json();
    const card = cardsJson.cards.find(
      (c: { id: string; kind: string; payload?: { buttons?: Array<{ label: string; prompt?: string }> } }) =>
        c.id === 'hc-hark-launch-video' ||
        c.payload?.buttons?.some(
          (b) => b.prompt === 'Show me the Hark launch video in chat to learn how it works'
        )
    );
    expect(card).toBeDefined();
    const launchCard = card!;
    expect(launchCard.kind).toBe('proactivity_card');
    expect(launchCard.payload?.buttons?.[0]?.label).toBe('Show');
    expect(launchCard.payload?.buttons?.[0]?.prompt).toBe(
      'Show me the Hark launch video in chat to learn how it works'
    );

    const actionRes = await fetch(`${baseUrl}/api/home/cards/${launchCard.id}/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: launchCard.payload?.buttons?.[0]?.prompt }),
    });
    expect(actionRes.status).toBe(200);
    const actionJson = await actionRes.json();
    expect(actionJson.card.taskState).toBe('done');
    expect(actionJson.card.payload.sentence).toBe('Sent the Hark launch event in your chat');
    expect(Array.isArray(actionJson.messageIds)).toBe(true);
    expect(actionJson.messageIds.length).toBeGreaterThanOrEqual(2);

    const conversationId = actionJson.conversationId || launchCard.conversationId || 'conv-main';
    const msgsRes = await fetch(`${baseUrl}/api/conversations/${conversationId}/messages`).then((r) =>
      r.json()
    );
    const quoteMsg = msgsRes.messages.find(
      (m: { id?: string; content?: string; presentation?: { triggeredChip?: { verb: string } } }) =>
        m.id === actionJson.userMessage?.id ||
        (m.content === 'Show me the Hark launch video' && m.presentation?.triggeredChip?.verb === 'Show')
    );
    expect(quoteMsg).toBeDefined();
    expect(quoteMsg.presentation.triggeredChip).toMatchObject({ verb: 'Show' });

    const linksMsg = msgsRes.messages.find(
      (m: { presentation?: { kind: string; links?: Array<{ url: string }> } }) =>
        m.presentation?.kind === 'links' &&
        m.presentation.links?.some((l) => l.url === 'https://www.youtube.com/watch?v=0PSV7e1KawA')
    );
    expect(linksMsg).toBeDefined();
    expect(linksMsg.presentation.links[0]).toMatchObject({
      url: 'https://www.youtube.com/watch?v=0PSV7e1KawA',
      title: 'Watch — Hark launch video',
      siteName: 'youtube.com',
      description: 'See what Hark can do',
      favicon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=64',
    });
  }, 20000);

  it('supports Water Home panel creation, widget-action (+250ml), and Chat self-update (+500ml -> 750ml)', async () => {
    const panelRes = await fetch(`${baseUrl}/api/home/create-panel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'Track daily water intake' }),
    }).then((r) => r.json());
    expect(panelRes.ok).toBe(true);
    const waterCard = panelRes.cards.find(
      (c: { kind: string; presentation?: { header?: { title?: string } } }) =>
        c.kind === 'widget' && c.presentation?.header?.title === 'Water'
    );
    expect(waterCard).toBeDefined();

    // Simulate +250 ml click from Home widget
    const widgetActionRes = await fetch(`${baseUrl}/api/home/cards/${waterCard.id}/widget-action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'widget_state',
        payload: {
          state: { totalMl: 250, goalMl: 2500, entries: [{ id: 'w1', ml: 250, at: '9:00 AM' }] },
        },
      }),
    }).then((r) => r.json());
    expect(widgetActionRes.ok).toBe(true);
    expect(widgetActionRes.card.presentation.widgetState.totalMl).toBe(250);

    // Chat self-update: "Add 500ml water to my tracker panel" -> 750 ml
    await fetch(`${baseUrl}/api/conversations/conv-water-test/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Add 500ml water to my tracker panel and summarize' }),
    });
    await new Promise((r) => setTimeout(r, 700));

    const homeRes = await fetch(`${baseUrl}/api/home/cards`).then((r) => r.json());
    const updatedWater = homeRes.cards.find((c: { id: string }) => c.id === waterCard.id);
    expect(updatedWater.presentation.widgetState.totalMl).toBe(750);
  });

  it('validates Handoff² batch endpoint, Vault secret masking, and Specialties CRUD', async () => {
    const batchRes = await fetch(`${baseUrl}/api/handoff/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'browser-cdp',
        goal: 'Inspect example page',
        actions: [{ type: 'screenshot' }],
      }),
    }).then((r) => r.json());
    expect(typeof batchRes.id).toBe('string');
    expect(Array.isArray(batchRes.steps)).toBe(true);

    const runsRes = await fetch(`${baseUrl}/api/handoff/runs`).then((r) => r.json());
    expect(Array.isArray(runsRes.runs)).toBe(true);
    expect(runsRes.runs.length).toBeGreaterThan(0);

    const rawSecret = 'sk-super-secret-value-987654321';
    const createdSecret = await fetch(`${baseUrl}/api/vault/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Test API Key', kind: 'api_key', value: rawSecret }),
    });
    expect(createdSecret.status).toBe(201);
    const createdJson = await createdSecret.json();
    expect(JSON.stringify(createdJson)).not.toContain(rawSecret);

    const listedSecrets = await fetch(`${baseUrl}/api/vault/secrets`).then((r) => r.json());
    expect(JSON.stringify(listedSecrets)).not.toContain(rawSecret);
    expect(listedSecrets.secrets.some((s: { id: string }) => s.id === createdJson.secret.id)).toBe(true);

    await fetch(`${baseUrl}/api/vault/secrets/${createdJson.secret.id}`, { method: 'DELETE' });

    const specRes = await fetch(`${baseUrl}/api/specialties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Morning Standup Brief',
        description: 'Check GitHub PRs and summarize blockers',
        steps: ['list_prs', 'summarize'],
      }),
    });
    expect(specRes.status).toBe(201);
    const specsList = await fetch(`${baseUrl}/api/specialties`).then((r) => r.json());
    expect(specsList.specialties.some((s: { name: string }) => s.name === 'Morning Standup Brief')).toBe(true);
  });

  it('encrypts Vault secrets with AES-256-GCM, enforces domain scope & Hark approvals, and pauses Handoff²', async () => {
    const rawPass = 'vlt_encrypted_passphrase_884422';
    const secRes = await fetch(`${baseUrl}/api/vault/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'GitHub Account',
        domain: 'github.com',
        kind: 'login',
        value: rawPass,
        approved: false,
      }),
    });
    expect(secRes.status).toBe(201);
    const { secret } = await secRes.json();

    // Verify encrypted at rest in SQLite
    const { db, getVaultSecretCipherRow } = await import('../server/db');
    const row = getVaultSecretCipherRow(secret.id);
    expect(row).not.toBeNull();
    expect(row!.secretValueCipher.startsWith('enc:v1:')).toBe(true);
    expect(row!.secretValueCipher).not.toContain(rawPass);
    expect(db).toBeDefined();

    // Trigger Handoff² fill_vault_secret without prior approval -> must pause with secret_fill_approval
    const pausedRes = await fetch(`${baseUrl}/api/handoff/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target: 'browser-cdp',
        goal: 'Fill GitHub login',
        actions: [
          { type: 'navigate', url: 'https://github.com/login' },
          { type: 'fill_vault_secret', secretId: secret.id, selector: '#password' },
        ],
      }),
    }).then((r) => r.json());
    expect(pausedRes.ok).toBe(false);
    expect(pausedRes.needsApproval).toBe(true);
    expect(typeof pausedRes.approvalId).toBe('string');

    // Domain scoping prevents filling on wrong host even after approval
    await fetch(`${baseUrl}/api/approvals/${pausedRes.approvalId}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approved: true }),
    });
    const { detokenizeVaultSecretForHandoff } = await import('../server/vault');
    const wrongDomain = detokenizeVaultSecretForHandoff({
      secretId: secret.id,
      targetUrl: 'https://evil.example.com/login',
      approvalId: pausedRes.approvalId,
    });
    expect(wrongDomain.ok).toBe(false);

    const rightDomain = detokenizeVaultSecretForHandoff({
      secretId: secret.id,
      targetUrl: 'https://github.com/login',
      approvalId: pausedRes.approvalId,
    });
    expect(rightDomain.ok).toBe(true);
    if (rightDomain.ok) {
      expect(rightDomain.plaintextValue).toBe(rawPass);
    }

    // Verify 991s TTL default on device_permission approvals
    const devRes = await fetch(`${baseUrl}/api/approvals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'device_permission',
        title: 'Microphone access for Live Voice',
        description: 'Allow audio capture in Sandbox',
      }),
    }).then((r) => r.json());
    expect(devRes.approval.kind).toBe('device_permission');
    expect(devRes.approval.expiresAt - devRes.approval.createdAt).toBe(991000);
  });

  it('runs Wide Research, Memory Dream consolidation, Parallel Handoff, Calls, Mail, and silent <NO_MSG> schedules', async () => {
    // 1. Wide Research parallel comparison table
    const wrRes = await fetch(`${baseUrl}/api/research/wide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'Compare agent harnesses',
        topics: ['TypeScript', 'SQLite', 'Playwright'],
      }),
    }).then((r) => r.json());
    expect(wrRes.topics).toEqual(['TypeScript', 'SQLite', 'Playwright']);
    expect(wrRes.results).toHaveLength(3);
    expect(wrRes.presentation.kind).toBe('table');
    expect(wrRes.presentation.table.rows).toHaveLength(3);

    // 2. Memory Dream consolidates duplicates & creates Home Proactivity card
    await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Duplicate memory entry for dream test', scope: 'personal' }),
    });
    await fetch(`${baseUrl}/api/memory`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Duplicate memory entry for dream test', scope: 'personal' }),
    });
    const dreamRes = await fetch(`${baseUrl}/api/memory/dream`, { method: 'POST' }).then((r) => r.json());
    expect(dreamRes.consolidatedCount).toBeGreaterThanOrEqual(1);
    expect(dreamRes.proactivityCardId).toBe('hc-memory-dream');

    // 3. Parallel Handoff & Specialty Replay
    const spRes = await fetch(`${baseUrl}/api/specialties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Quick Pause Gate Specialty',
        description: 'Pause for approval checkpoint',
        steps: [{ type: 'pause_for_approval', approvalKind: 'security_key', label: 'Hardware key tap' }],
      }),
    }).then((r) => r.json());
    const replayRes = await fetch(`${baseUrl}/api/specialties/${spRes.specialty.id}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    expect(replayRes.result.needsApproval).toBe(true);

    const parallelRes = await fetch(`${baseUrl}/api/handoff/parallel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targets: [
          { name: 'Tab A', actions: [{ type: 'pause_for_approval', label: 'Gate A' }] },
          { name: 'Tab B', actions: [{ type: 'pause_for_approval', label: 'Gate B' }] },
        ],
      }),
    }).then((r) => r.json());
    expect(parallelRes.concurrency).toBe(2);
    expect(parallelRes.results).toHaveLength(2);

    // 4. Silent Scheduled Execution (^)!<NO_MSG>)
    const beforeMsgs = await fetch(`${baseUrl}/api/conversations/conv-main/messages`).then((r) => r.json());
    const schedCreate = await fetch(`${baseUrl}/api/scheduled-tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Quiet Health Watch',
        prompt: 'No alert and nothing to report; respond ^)!<NO_MSG>',
        scheduleDescribe: 'Every 15 minutes',
      }),
    }).then((r) => r.json());
    const runOut = await fetch(`${baseUrl}/api/scheduled-tasks/${schedCreate.task.id}/run`, {
      method: 'POST',
    }).then((r) => r.json());
    expect(runOut.suppressed).toBe(true);
    const afterMsgs = await fetch(`${baseUrl}/api/conversations/conv-main/messages`).then((r) => r.json());
    expect(afterMsgs.messages.length).toBe(beforeMsgs.messages.length);

    // 5. Phone Calls & Mail Draft -> Send
    const callCreate = await fetch(`${baseUrl}/api/calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetName: 'Blue Bottle', purpose: 'Confirm order pickup', requireApproval: true }),
    });
    expect(callCreate.status).toBe(201);
    const { call } = await callCreate.json();
    expect(call.approvalId).toBeTruthy();
    const callEnd = await fetch(`${baseUrl}/api/calls/${call.id}/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Confirmed' }),
    }).then((r) => r.json());
    expect(callEnd.call.status).toBe('ended');

    const draftCreate = await fetch(`${baseUrl}/api/mail/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: ['team@anvaya.sh'],
        subject: 'Lark Backend Launch',
        body: 'Hark parity runtime is online.',
      }),
    });
    expect(draftCreate.status).toBe(201);
    const { mail } = await draftCreate.json();
    const sentMail = await fetch(`${baseUrl}/api/mail/${mail.id}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    expect(sentMail.mail.status).toBe('dispatched');
  }, 20000);

  it('enforces Gen Z + Hark-serious Lark identity, strips GUI/TUI files, and exposes OmniRoute Antigravity OAuth', async () => {
    const boot = await fetch(`${baseUrl}/api/bootstrap`).then((r) => r.json());
    expect(boot.preferences.soulPrompt).toContain('Anvaya.sh');
    expect(boot.preferences.soulPrompt.toLowerCase()).toContain('gen z');

    const soulMd = fs.readFileSync(path.join(process.cwd(), 'lark-backend', 'SOUL.md'), 'utf8');
    expect(soulMd).toContain('Gen Z');
    expect(soulMd).toContain('Anvaya.sh');
    expect(soulMd).toContain('Hark');

    // Confirm GUI & TUI modules were removed from forked lark-backend
    expect(fs.existsSync(path.join(process.cwd(), 'lark-backend', 'tools', 'desktop_ui.py'))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), 'lark-backend', 'gateway', 'local_desktop_ui.py'))).toBe(false);
    expect(fs.existsSync(path.join(process.cwd(), 'lark-backend', 'gateway', 'session_tui_config.py'))).toBe(false);

    // Check OmniRoute Antigravity OAuth module cleanly generates Google consent URL (without openid)
    const pyOut = execFileSync(
      '/home/anvaya/.hermes/hermes-agent/venv/bin/python',
      [
        '-c',
        "import sys, json; sys.path.insert(0, 'lark-backend'); import antigravity_oauth as ao; res = ao.start_oauth_flow('http://127.0.0.1:3100/api/auth/antigravity/callback'); print(json.dumps(res))",
      ],
      { encoding: 'utf8' }
    );
    const oauthStart = JSON.parse(pyOut);
    expect(oauthStart.ok).toBe(true);
    expect(oauthStart.method).toBe('omniroute-antigravity-oauth');
    expect(oauthStart.authUrl).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    expect(oauthStart.authUrl).toContain('cloud-platform');
    expect(oauthStart.authUrl).not.toContain('openid');
  });

  it('exposes full Hark Generative UI & web toolset and builds structured table presentations', async () => {
    const pyCheck = execFileSync(
      '/home/anvaya/.hermes/hermes-agent/venv/bin/python',
      [
        '-c',
        [
          "import os, sys, json",
          "sys.path.insert(0, 'lark-backend')",
          "os.environ.setdefault('HERMES_INTERACTIVE', '1')",
          "import antigravity_harness; antigravity_harness.install_openai_shim_if_missing()",
          "import model_tools",
          "from tools.registry import registry",
          "import tools.hark_tools as ht",
          "defs = registry.get_definitions(set(registry.get_all_tool_names()))",
          "names = sorted(d['function']['name'] for d in defs)",
          "ht.clear_thread_card()",
          "tbl = json.loads(registry.dispatch('hark_render_table', {'title': 'DB Comparison', 'columns': [{'key': 'db', 'label': 'Database'}, {'key': 'concurrency', 'label': 'Concurrency'}], 'rows': [{'db': 'SQLite', 'concurrency': 'Single writer WAL'}, {'db': 'Postgres', 'concurrency': 'Multi-writer MVCC'}], 'commentary': 'Keep SQLite on one box.'}))",
          "captured = ht.pop_thread_card()",
          "prompt = antigravity_harness.build_agy_prompt([{'role': 'user', 'content': 'compare'}], tools=defs)",
          "print(json.dumps({'count': len(names), 'names': names, 'tbl': tbl, 'captured': captured, 'hasTerminal': 'terminal(' in prompt, 'hasRenderTable': 'hark_render_table(' in prompt}))",
        ].join('; '),
      ],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(pyCheck);
    expect(parsed.count).toBeGreaterThanOrEqual(30);
    expect(parsed.names).toContain('hark_render_table');
    expect(parsed.names).toContain('hark_render_summary');
    expect(parsed.names).toContain('hark_render_card');
    expect(parsed.names).toContain('hark_create_home_panel');
    expect(parsed.names).toContain('hark_computer_action');
    expect(parsed.names).toContain('web_search');
    expect(parsed.names).toContain('web_extract');
    expect(parsed.names).toContain('cronjob_manage');
    expect(parsed.names).toContain('terminal');
    expect(parsed.hasTerminal).toBe(true);
    expect(parsed.hasRenderTable).toBe(true);
    expect(parsed.tbl.ok).toBe(true);
    expect(parsed.captured.presentation.kind).toBe('table');
    expect(parsed.captured.presentation.table.columns).toHaveLength(2);
    expect(parsed.captured.presentation.table.rows).toHaveLength(2);
  });

  it('enforces model-blind Security Vault (hiding loginId, password & TOTP), RFC 6238 TOTP & DLP scrubbing', async () => {
    const createRes = await fetch(`${baseUrl}/api/vault/secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'GitHub',
        domain: 'github.com',
        kind: 'login',
        loginId: 'vishu@anvaya.sh',
        value: 'UltraSecretPass!99',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        approved: false,
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = await createRes.json();
    const sec = createBody.secret;
    expect(sec.handle).toBe('vault://github.com');
    expect(sec.hasLoginId).toBe(true);
    expect(sec.hasTotp).toBe(true);
    expect(JSON.stringify(createBody)).not.toContain('vishu@anvaya.sh');
    expect(JSON.stringify(createBody)).not.toContain('UltraSecretPass!99');
    expect(JSON.stringify(createBody)).not.toContain('JBSWY3DPEHPK3PXP');

    // Model-facing handles endpoint exposes zero secrets AND zero masked previews
    const handlesRes = await fetch(`${baseUrl}/api/vault/handles`);
    expect(handlesRes.status).toBe(200);
    const handlesBody = await handlesRes.json();
    const handlesDump = JSON.stringify(handlesBody);
    expect(handlesDump).toContain('vault://github.com');
    expect(handlesDump).not.toContain('vishu@anvaya.sh');
    expect(handlesDump).not.toContain('UltraSecretPass!99');
    expect(handlesDump).not.toContain('JBSWY3DPEHPK3PXP');
    const ghHandle = handlesBody.handles.find((h: { id: string }) => h.id === sec.id);
    expect(ghHandle.availableFields).toEqual(expect.arrayContaining(['login_id', 'password', 'totp']));

    const { detokenizeVaultBundleForSystem } = await import('../server/vault.ts');
    const { scrubSensitiveText } = await import('../server/dlp.ts');

    // Origin mismatch fails before detokenization
    const wrongOrigin = detokenizeVaultBundleForSystem({
      secretId: sec.id,
      targetUrl: 'https://evil-phish.example/login',
    });
    expect(wrongOrigin.ok).toBe(false);

    // Unapproved secret requires HITL approval gate
    const needsApr = detokenizeVaultBundleForSystem({
      secretId: sec.id,
      targetUrl: 'https://github.com/login',
    });
    expect(needsApr.ok).toBe(false);
    if (!needsApr.ok) {
      expect(needsApr.needsApproval).toBe(true);
      expect(needsApr.approval?.id).toBeTruthy();
      await fetch(`${baseUrl}/api/approvals/${needsApr.approval!.id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approved: true }),
      });
      const resolved = detokenizeVaultBundleForSystem({
        secretId: sec.id,
        targetUrl: 'https://github.com/login',
        approvalId: needsApr.approval!.id,
        fields: ['login_id', 'password', 'totp'],
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.loginId).toBe('vishu@anvaya.sh');
        expect(resolved.password).toBe('UltraSecretPass!99');
        expect(resolved.totpCode).toMatch(/^\d{6}$/);
        // DLP scrubber automatically redacts detokenized loginId & password from outputs
        const scrubbed = scrubSensitiveText('leaked vishu@anvaya.sh and UltraSecretPass!99 here');
        expect(scrubbed).not.toContain('vishu@anvaya.sh');
        expect(scrubbed).not.toContain('UltraSecretPass!99');
      }
    }
    await fetch(`${baseUrl}/api/vault/secrets/${sec.id}`, { method: 'DELETE' });
  });

  it('runs persistent Bubblewrap/Host POSIX PTY sessions with guardrails and exposes Niri + Zen + Sovereign Python tools', async () => {
    const blockedRes = await fetch(`${baseUrl}/api/terminal/sessions/test-guard/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'rm -rf /', sandbox: 'bwrap' }),
    });
    expect(blockedRes.status).toBe(403);
    const blockedBody = await blockedRes.json();
    expect(blockedBody.blocked).toBe(true);

    const askRes = await fetch(`${baseUrl}/api/terminal/sessions/test-guard/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'sudo whoami', sandbox: 'bwrap' }),
    });
    expect(askRes.status).toBe(409);
    const askBody = await askRes.json();
    expect(askBody.needsApproval).toBe(true);

    const exec1Res = await fetch(`${baseUrl}/api/terminal/sessions/test-pty-bwrap/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'export LARK_TEST_PTY=42 && pwd', cwd: process.cwd(), sandbox: 'bwrap' }),
    });
    expect(exec1Res.status).toBe(200);
    const exec1Body = await exec1Res.json();
    expect(exec1Body.ok).toBe(true);
    expect(exec1Body.output).toContain('Lark');

    const exec2Res = await fetch(`${baseUrl}/api/terminal/sessions/test-pty-bwrap/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'echo $LARK_TEST_PTY', sandbox: 'bwrap' }),
    });
    expect(exec2Res.status).toBe(200);
    const exec2Body = await exec2Res.json();
    expect(exec2Body.output).toContain('42');

    await fetch(`${baseUrl}/api/terminal/sessions/test-pty-bwrap`, { method: 'DELETE' });

    const cuRes = await fetch(`${baseUrl}/api/computer-use/status`);
    expect(cuRes.status).toBe(200);
    const cuBody = await cuRes.json();
    expect(cuBody.hostToolsAvailable.niri).toBe(true);
    expect(cuBody.hostToolsAvailable.bwrap).toBe(true);
    expect(cuBody.zenBridge).toBeTruthy();

    const pyTools = execFileSync(
      '/home/anvaya/.hermes/hermes-agent/venv/bin/python',
      [
        '-c',
        [
          "import os, sys, json",
          "sys.path.insert(0, 'lark-backend')",
          "os.environ.setdefault('HERMES_INTERACTIVE', '1')",
          "import antigravity_harness; antigravity_harness.install_openai_shim_if_missing()",
          "import model_tools",
          "from tools.registry import registry",
          "defs = registry.get_definitions(set(registry.get_all_tool_names()))",
          "names = sorted(d['function']['name'] for d in defs)",
          "prompt = antigravity_harness.build_agy_prompt([{'role': 'user', 'content': 'check'}], tools=defs)",
          "print(json.dumps({'count': len(names), 'names': names, 'hasVaultTool': 'hark_vault_autofill(' in prompt, 'hasZenTool': 'hark_browser_control(' in prompt}))",
        ].join('; '),
      ],
      { encoding: 'utf8' }
    );
    const parsedPy = JSON.parse(pyTools);
    expect(parsedPy.names).toContain('hark_terminal_exec');
    expect(parsedPy.names).toContain('hark_host_desktop');
    expect(parsedPy.names).toContain('hark_browser_control');
    expect(parsedPy.names).toContain('hark_vault_autofill');
    expect(parsedPy.hasVaultTool).toBe(true);
    expect(parsedPy.hasZenTool).toBe(true);
  });

  it('controls Home panels from chat (add, edit, remove) without touching sibling panels or leaking robotic sir phrasing', async () => {
    const fetchLastReply = async () => {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const res = await fetch(`${baseUrl}/api/conversations/conv-panel-crud/messages`).then((r) => r.json());
        const msgs = (res.messages || []) as Array<{ role: string; content: string }>;
        const last = [...msgs].reverse().find((m) => m.role === 'assistant');
        if (last) return { last, count: msgs.filter((m) => m.role === 'assistant').length };
      }
      return { last: undefined, count: 0 };
    };

    // 1. Add Test Hydration panel with 2000 ml goal via chat while Water stays separate
    await fetch(`${baseUrl}/api/conversations/conv-panel-crud/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Add a simple Test Hydration tracker panel to my Home sidebar with a 2000ml daily goal',
      }),
    });
    const addTurn = await fetchLastReply();
    expect(addTurn.last).toBeDefined();
    expect(addTurn.last!.content.toLowerCase()).not.toContain('sir');

    let panelsRes = await fetch(`${baseUrl}/api/home/panels`).then((r) => r.json());
    const added = panelsRes.panels.find((p: { title: string }) => p.title === 'Test Hydration');
    expect(added).toBeDefined();
    expect(added.widgetState.goalMl).toBe(2000);
    expect(panelsRes.panels.some((p: { title: string }) => p.title === 'Water')).toBe(true);

    // 2. Edit Test Hydration panel via chat (+250ml button & 3000ml goal)
    await fetch(`${baseUrl}/api/conversations/conv-panel-crud/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Update the Test Hydration panel on Home to include a Quick +250ml button and change the goal to 3000ml',
      }),
    });
    await new Promise((r) => setTimeout(r, 450));
    const editTurn = await fetchLastReply();
    expect(editTurn.count).toBeGreaterThanOrEqual(2);
    expect(editTurn.last!.content.toLowerCase()).not.toContain('sir');
    expect(editTurn.last!.content).toContain('3,000');

    panelsRes = await fetch(`${baseUrl}/api/home/panels`).then((r) => r.json());
    const updated = panelsRes.panels.find((p: { id: string }) => p.id === added.id);
    expect(updated).toBeDefined();
    expect(updated.widgetState.goalMl).toBe(3000);
    expect(updated.widgetState.quickButtons).toContain(250);

    // 3. Remove Test Hydration panel via chat while preserving Water
    await fetch(`${baseUrl}/api/conversations/conv-panel-crud/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Remove the Test Hydration panel from my Home sidebar',
      }),
    });
    await new Promise((r) => setTimeout(r, 450));
    const rmTurn = await fetchLastReply();
    expect(rmTurn.count).toBeGreaterThanOrEqual(3);
    expect(rmTurn.last!.content.toLowerCase()).not.toContain('sir');

    panelsRes = await fetch(`${baseUrl}/api/home/panels`).then((r) => r.json());
    expect(panelsRes.panels.some((p: { id: string }) => p.id === added.id)).toBe(false);
    expect(panelsRes.panels.some((p: { title: string }) => p.title === 'Water')).toBe(true);
  });

  it('registers Home CRUD tools and new metrics/timeline/chart UI card types in lark-backend', async () => {
    const pyCheck = execFileSync(
      '/home/anvaya/.hermes/hermes-agent/venv/bin/python',
      [
        '-c',
        [
          "import os, sys, json",
          "sys.path.insert(0, 'lark-backend')",
          "os.environ.setdefault('HERMES_INTERACTIVE', '1')",
          "import antigravity_harness; antigravity_harness.install_openai_shim_if_missing()",
          "import model_tools",
          "from tools.registry import registry",
          "import tools.hark_tools as ht",
          "defs = registry.get_definitions(set(registry.get_all_tool_names()))",
          "names = sorted(d['function']['name'] for d in defs)",
          "ht.clear_thread_card()",
          "m_res = json.loads(registry.dispatch('hark_render_card', {'kind': 'metrics', 'title': 'System Health', 'data': {'metrics': [{'label': 'Latency', 'value': '42ms', 'delta': '-18%', 'trend': 'up'}]}}))",
          "m_card = ht.pop_thread_card()",
          "ht.clear_thread_card()",
          "s_res = json.loads(registry.dispatch('hark_render_summary', {'title': 'Lotus Brief', 'doc_type': 'brief', 'markdown': '# Lotus\\n\\nClean launch.', 'commentary': 'Next: ship prod build.'}))",
          "s_card = ht.pop_thread_card()",
          "print(json.dumps({'names': names, 'mOk': m_res.get('ok'), 'mKind': (m_card or {}).get('presentation', {}).get('kind'), 'sDocType': (s_card or {}).get('presentation', {}).get('docType')}))",
        ].join('; '),
      ],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(pyCheck);
    expect(parsed.names).toContain('hark_list_home_panels');
    expect(parsed.names).toContain('hark_update_home_panel');
    expect(parsed.names).toContain('hark_remove_home_panel');
    expect(parsed.mOk).toBe(true);
    expect(parsed.mKind).toBe('metrics');
    expect(parsed.sDocType).toBe('brief');

    const { parseMaybeCardResponse } = await import('../server/agent.ts');
    const weirdCard = parseMaybeCardResponse(
      [
        '```lark-card',
        JSON.stringify({
          content:
            '| Keyboard | Layout | Price |\n| :--- | :--- | ---: |\n| Keychron K2 Max | 75% | $100 |\n| AULA F75 | 75% | $75 |',
          presentation: { type: 'comparison', title: '75% Mechanical Keyboard Showdown' },
        }),
        '```',
        '',
        'Grab the AULA F75 for acoustics or Keychron K2 Max for QMK/VIA.',
      ].join('\n')
    );
    expect(weirdCard.presentation?.kind).toBe('table');
    expect(weirdCard.presentation?.table?.title).toBe('75% Mechanical Keyboard Showdown');
    expect((weirdCard.presentation?.table as { rows: unknown[] })?.rows).toHaveLength(2);
    expect(weirdCard.content).toContain('Grab the AULA F75');
  });
});
