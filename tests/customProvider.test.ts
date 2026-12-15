import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { TOKENHARBOR_PROVIDER_PRESET } from '../shared/types';
import { callCustomProviderChat, resolveCustomProvider } from '../server/customProvider';
import { app } from '../server/index';
import { createConversation, getMessages, updatePreferences } from '../server/db';
import { runAgentTurn } from '../server/agent';
import { sseBroker } from '../server/sse';

const KEY_ENV = TOKENHARBOR_PROVIDER_PRESET.keyEnv;

describe('Custom provider (TokenHarbor preset from Mark agent config)', () => {
  let server: Server;
  let baseUrl = '';
  const prevKey = process.env[KEY_ENV];

  beforeAll(async () => {
    process.env[KEY_ENV] = 'test-tokenharbor-secret';
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as { port: number };
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (prevKey === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = prevKey;
    vi.unstubAllGlobals();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('defines the TokenHarbor preset with the free DeepSeek V4.1 Flash model', () => {
    expect(TOKENHARBOR_PROVIDER_PRESET).toEqual({
      name: 'TokenHarbor',
      slug: 'tokenharbor',
      baseUrl: 'https://tokenharbor.ai/v1',
      keyEnv: 'MARK_CUSTOM_TOKENHARBOR_AI_A6EC2F6B_API_KEY',
      model: 'deepseek-v4.1-flash:free',
    });
  });

  it('resolves the API key from the Mark env var name (process env / ~/.mark/.env), never from the preset', () => {
    const resolved = resolveCustomProvider({
      customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
      apiKeys: {},
      activeModel: TOKENHARBOR_PROVIDER_PRESET.model,
    });
    expect(resolved.baseUrl).toBe('https://tokenharbor.ai/v1');
    expect(resolved.model).toBe('deepseek-v4.1-flash:free');
    expect(resolved.keyEnv).toBe(KEY_ENV);
    expect(resolved.apiKey).toBe('test-tokenharbor-secret');
    expect(resolved.keySource).toBe('process-env');
  });

  it('calls the OpenAI-compatible chat endpoint with bearer auth and parses the reply', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenModel = '';
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      seenUrl = String(url);
      seenAuth = String(init?.headers?.Authorization || '');
      seenModel = String(JSON.parse(String(init?.body || '{}')).model || '');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ model: 'deepseek-v4.1-flash:free', choices: [{ message: { content: 'Mark custom provider OK' } }] }),
      } as Response;
    });
    const resolved = resolveCustomProvider({
      customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
      apiKeys: {},
      activeModel: TOKENHARBOR_PROVIDER_PRESET.model,
    });
    const reply = await callCustomProviderChat({ resolved, messages: [{ role: 'user', content: 'ping' }] });
    expect(reply.content).toBe('Mark custom provider OK');
    expect(seenUrl).toBe('https://tokenharbor.ai/v1/chat/completions');
    expect(seenAuth).toBe('Bearer test-tokenharbor-secret');
    expect(seenModel).toBe('deepseek-v4.1-flash:free');
    vi.unstubAllGlobals();
  });

  it('exposes a custom runtime option in Settings UI wired to the TokenHarbor preset', () => {
    const settings = fs.readFileSync(path.join(process.cwd(), 'src/components/SettingsView.tsx'), 'utf8');
    expect(settings).toContain("value: 'custom'");
    expect(settings).toContain('add-tokenharbor-provider');
    expect(settings).toContain('Add TokenHarbor');
    expect(settings).toContain('deepseek-v4.1-flash:free');
    const agent = fs.readFileSync(path.join(process.cwd(), 'server/agent.ts'), 'utf8');
    expect(agent).toContain('resolveCustomProvider');
    expect(agent).toContain(`custom:`);
    const markApi = fs.readFileSync(path.join(process.cwd(), 'backend/mark_api.py'), 'utf8');
    expect(markApi).toContain('TOKENHARBOR_DEFAULT_MODEL = "deepseek-v4.1-flash:free"');
    expect(markApi).toContain('_is_custom_provider_request');
  });

  it('persists custom provider preferences and reports status without leaking the key', async () => {
    const patched = await fetch(`${baseUrl}/api/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activeProvider: 'custom',
        activeModel: 'deepseek-v4.1-flash:free',
        customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
      }),
    }).then((r) => r.json());
    expect(patched.activeProvider).toBe('custom');
    expect(patched.activeModel).toBe('deepseek-v4.1-flash:free');
    expect(patched.customProvider.baseUrl).toBe('https://tokenharbor.ai/v1');
    expect(patched.customProvider.keyEnv).toBe(KEY_ENV);

    const statusRes = await fetch(`${baseUrl}/api/custom-provider/status`);
    const statusText = await statusRes.text();
    const status = JSON.parse(statusText);
    expect(status.slug).toBe('tokenharbor');
    expect(status.baseUrl).toBe('https://tokenharbor.ai/v1');
    expect(status.model).toBe('deepseek-v4.1-flash:free');
    expect(status.keyEnv).toBe(KEY_ENV);
    expect(status.keyConfigured).toBe(true);
    expect(statusText).not.toContain('test-tokenharbor-secret');
  }, 15000);

  it('runs TokenHarbor DeepSeek Free foreground turns on Core alone (no direct serial fallback)', async () => {
    updatePreferences({
      activeProvider: 'custom',
      activeModel: 'deepseek-v4.1-flash:free',
      customProvider: { ...TOKENHARBOR_PROVIDER_PRESET },
      dailyMemoryAutoExtract: false,
    });
    const id = 'conv-tokenharbor-core-alone';
    createConversation({ id });
    const emit = vi.spyOn(sseBroker, 'emit');
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('tokenharbor.ai')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ model: 'deepseek-v4.1-flash:free', choices: [{ message: { content: 'direct fallback reply' } }] }),
        } as Response;
      }
      return new Response('core unavailable', { status: 500 });
    });
    try {
      await expect(runAgentTurn({ conversationId: id, userText: 'Hello core', userMessageId: 'user-tokenharbor-1' })).rejects.toThrow();
      expect(urls.some((u) => u.includes('/v1/chat/stream'))).toBe(true);
      expect(urls.filter((u) => u.includes('tokenharbor.ai'))).toEqual([]);
      expect(emit).toHaveBeenCalledWith(`conv:${id}`, 'run_error', expect.anything());
      expect(getMessages(id).filter((m) => m.role === 'assistant')).toEqual([]);
    } finally {
      emit.mockRestore();
      vi.unstubAllGlobals();
      updatePreferences({ activeProvider: 'mark-core', dailyMemoryAutoExtract: false });
    }
  });

  it('preserves the direct fallback for other explicitly chosen custom providers', async () => {
    updatePreferences({
      activeProvider: 'custom',
      activeModel: 'other-model',
      customProvider: { name: 'Other Provider', slug: 'other-provider', baseUrl: 'https://other.example/v1', keyEnv: 'OTHER_EXAMPLE_KEY', model: 'other-model' },
      apiKeys: { custom: 'test-other-secret' },
      dailyMemoryAutoExtract: false,
    });
    const id = 'conv-other-custom-fallback';
    createConversation({ id });
    const urls: string[] = [];
    let seenAuth = '';
    vi.stubGlobal('fetch', async (url: string, init: any) => {
      const u = String(url);
      urls.push(u);
      if (u.includes('other.example')) {
        seenAuth = String(init?.headers?.Authorization || '');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ model: 'other-model', choices: [{ message: { content: 'direct fallback reply' } }] }),
        } as Response;
      }
      return new Response('core unavailable', { status: 500 });
    });
    try {
      const msg = await runAgentTurn({ conversationId: id, userText: 'Hello direct', userMessageId: 'user-other-1' });
      expect(msg.content).toBe('direct fallback reply');
      expect(seenAuth).toBe('Bearer test-other-secret');
      expect(urls.filter((u) => u.includes('other.example/v1/chat/completions'))).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
      updatePreferences({ activeProvider: 'mark-core', apiKeys: { custom: '' }, dailyMemoryAutoExtract: false });
    }
  });
});
