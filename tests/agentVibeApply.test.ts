import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createConversation,
  saveMessage,
  updateBilling,
  updatePreferences,
} from '../server/db';
import {
  AGENT_SYSTEM_PROMPT_HOOK_MAX_CHARS,
  getAgentSystemPromptHook,
  runAgentTurn,
  setAgentSystemPromptHook,
} from '../server/agent';
import * as core from '../server/markCoreClient';

/**
 * Agent vibe application + honesty audit (B03):
 * - the setAgentSystemPromptHook fragment (applied at the effectiveSoulPrompt
 *   decoration in generateReply) must reach every user-facing generation
 *   path: external provider, Core stream, Antigravity fallback, custom
 *   fallback;
 * - tool-free internal analysis (analyzeToolFree/decideToolFree) must
 *   deliberately EXCLUDE it, so strict-JSON parsing is never polluted;
 * - with no hook registered the prompt is byte-identical to the base;
 * - step durations are measured elapsed (Date.now() - start), never a
 *   constant or a default.
 *
 * applyAgentSystemPromptHook is internal, so behaviour is exercised through
 * the exported seam (set/getAgentSystemPromptHook + runAgentTurn); paths
 * whose transport is a same-module call or a CLI subprocess
 * (Antigravity) are pinned by source assertions on server/agent.ts.
 *
 * NOTE: the first test asserts the fresh-import default (hook === null).
 * Do not register a hook (or reset one) before it: beforeEach here
 * intentionally does not touch the hook, and afterEach restores null.
 */
describe('agent vibe application', () => {
  beforeEach(() => {
    vi.stubEnv('MARK_BACKGROUND_IDLE_MS', '0');
    updatePreferences({ activeProvider: 'mark-core', activeModel: 'test-model', dailyMemoryAutoExtract: false });
    updateBilling({ totalCredits: 1000, usedCredits: 0, usagePercent: 0 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    setAgentSystemPromptHook(null);
  });

  function seedConversation(conv: string, userText: string, userMessageId = 'u1') {
    createConversation({ id: conv, title: 'Vibe Apply' });
    saveMessage({ id: userMessageId, conversationId: conv, role: 'user', content: userText, createdAt: new Date().toISOString() });
    return userMessageId;
  }

  function mockCoreCapture(captured: { systemPrompt: string }) {
    return vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async (req) => {
      captured.systemPrompt = req.systemPrompt || '';
      return { text: 'Vibe reply', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });
  }

  it('hook defaults to null in fresh module state; cap is 2000 chars; non-functions coerce to null', () => {
    // Fresh-import state: nothing in this file has registered a hook yet,
    // and server/index.ts (which calls registerVibeHook) is not imported.
    expect(getAgentSystemPromptHook()).toBeNull();
    expect(AGENT_SYSTEM_PROMPT_HOOK_MAX_CHARS).toBe(2000);

    setAgentSystemPromptHook('not a function' as never);
    expect(getAgentSystemPromptHook()).toBeNull();

    const hook = () => 'fragment';
    setAgentSystemPromptHook(hook);
    expect(getAgentSystemPromptHook()).toBe(hook);

    setAgentSystemPromptHook(null);
    expect(getAgentSystemPromptHook()).toBeNull();
  });

  it('no hook registered: the Core system prompt is byte-identical to base (empty/whitespace/null/non-string fragments are no-ops)', async () => {
    const conv = 'conv-vibe-null';
    const userMessageId = seedConversation(conv, 'Give me the vibe check');
    const captured = { systemPrompt: '' };
    mockCoreCapture(captured);

    const captureWith = async (hook: Parameters<typeof setAgentSystemPromptHook>[0]) => {
      setAgentSystemPromptHook(hook);
      const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
      expect(reply.content).toBe('Vibe reply');
      return captured.systemPrompt;
    };

    // Compare the effectiveSoulPrompt prefix exactly: it ends at the
    // conversation-id marker here (no task/CUA/project/workflow/explicit-
    // memory decoration applies), so it is byte-for-byte the output of
    // applyAgentSystemPromptHook. The memCtx suffix Core appends after it
    // is downstream of the hook and its seeded-précis ordering can drift
    // between runs, so it is excluded from the byte comparison.
    const marker = '[Current conversation ID: conv-vibe-null]';
    const effectivePrefix = (prompt: string) => {
      const idx = prompt.indexOf(marker);
      expect(idx).toBeGreaterThan(-1);
      return prompt.slice(0, idx + marker.length);
    };
    const base = effectivePrefix(await captureWith(null));
    expect(base.endsWith(marker)).toBe(true);
    expect(effectivePrefix(await captureWith(() => ''))).toBe(base);
    expect(effectivePrefix(await captureWith(() => '   \n  '))).toBe(base);
    expect(effectivePrefix(await captureWith(() => null))).toBe(base);
    expect(effectivePrefix(await captureWith(() => undefined))).toBe(base);
    expect(effectivePrefix(await captureWith((() => 42) as never))).toBe(base);
  });

  it('a throwing hook is ignored: the turn completes with the base prompt unchanged', async () => {
    const conv = 'conv-vibe-throw';
    const userMessageId = seedConversation(conv, 'Throwing vibe hook');
    const captured = { systemPrompt: '' };
    mockCoreCapture(captured);

    const marker = '[Current conversation ID: conv-vibe-throw]';
    const effectivePrefix = (prompt: string) => prompt.slice(0, prompt.indexOf(marker) + marker.length);
    setAgentSystemPromptHook(null);
    await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Throwing vibe hook' });
    const base = effectivePrefix(captured.systemPrompt);
    expect(base.endsWith(marker)).toBe(true);

    setAgentSystemPromptHook(() => { throw new Error('hook boom'); });
    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Throwing vibe hook' });
    expect(reply.content).toBe('Vibe reply');
    expect(effectivePrefix(captured.systemPrompt)).toBe(base);
  });

  it('Core stream: fragment is trimmed, capped at 2000 chars, appended after the base decoration, and receives the minimal ctx', async () => {
    const conv = 'conv-vibe-core';
    const userMessageId = seedConversation(conv, 'Give me the vibe check');
    const captured = { systemPrompt: '' };
    let capturedCtx: unknown;
    mockCoreCapture(captured);

    setAgentSystemPromptHook((ctx) => {
      capturedCtx = ctx;
      return '  VIBE-TONE: crisp and warm  ';
    });
    await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
    expect(captured.systemPrompt).toContain('\n\nVIBE-TONE: crisp and warm');
    expect(captured.systemPrompt.indexOf('VIBE-TONE')).toBeGreaterThan(
      captured.systemPrompt.indexOf('[Current conversation ID: conv-vibe-core]'),
    );
    expect(capturedCtx).toEqual({
      conversationId: conv,
      userText: 'Give me the vibe check',
      isTaskRun: false,
      hasProjectWorkspace: false,
    });

    // Oversize fragments are capped at AGENT_SYSTEM_PROMPT_HOOK_MAX_CHARS.
    setAgentSystemPromptHook(() => 'x'.repeat(1999) + 'B' + 'C'.repeat(500));
    await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Give me the vibe check' });
    expect(captured.systemPrompt).toContain('B');
    expect(captured.systemPrompt).not.toContain('CCC');
  });

  it('external provider path: the fragment reaches the provider system prompt', async () => {
    updatePreferences({ activeProvider: 'openai', activeModel: 'gpt-test', apiKeys: { openai: 'sk-vibe-test' } });
    const conv = 'conv-vibe-external';
    const userMessageId = seedConversation(conv, 'Hello via external vibe');
    let seenSystem = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ role: string; content: string }> };
      seenSystem = body.messages?.find((m) => m.role === 'system')?.content || '';
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'External vibe reply' } }] }),
      } as unknown as Response;
    }));

    setAgentSystemPromptHook(() => 'VIBE-TONE: crisp and warm');
    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Hello via external vibe' });
    expect(reply.content).toBe('External vibe reply');
    expect(seenSystem).toContain('VIBE-TONE: crisp and warm');
    expect(seenSystem).toContain('[Current conversation ID: conv-vibe-external]');
  });

  it('custom fallback path: after an empty Core reply, the fragment reaches the direct custom provider system message', async () => {
    vi.stubEnv('MARK_VIBE_TEST_KEY', 'sk-custom-vibe-test');
    updatePreferences({
      activeProvider: 'custom',
      activeModel: 'custom-model-1',
      customProvider: {
        name: 'VibeCustom',
        slug: 'vibecustom',
        baseUrl: 'https://custom.example/v1',
        keyEnv: 'MARK_VIBE_TEST_KEY',
        model: 'custom-model-1',
      },
    });
    const conv = 'conv-vibe-custom';
    const userMessageId = seedConversation(conv, 'Hello via custom vibe');
    // Empty Core reply forces the direct custom fallback (not the
    // TokenHarbor-DeepSeek-Free Core-alone path: slug/name/model differ).
    const coreSpy = vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async () => ({
      text: '', modelUsed: 'test', engine: 'test', toolEvents: [],
    }));
    let seenSystem = '';
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<{ role: string; content: string }> };
      seenSystem = body.messages?.find((m) => m.role === 'system')?.content || '';
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ model: 'custom-model-1', choices: [{ message: { content: 'Custom vibe reply' } }] }),
      } as unknown as Response;
    }));

    setAgentSystemPromptHook(() => 'VIBE-TONE: crisp and warm');
    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Hello via custom vibe' });
    expect(coreSpy).toHaveBeenCalled();
    expect(reply.content).toBe('Custom vibe reply');
    expect(seenSystem).toContain('VIBE-TONE: crisp and warm');
    expect(seenSystem).toContain('[Current conversation ID: conv-vibe-custom]');
    expect(seenSystem).toContain('This fallback has no tools.');
  });

  it('source wiring: hook is applied once before every user-facing transport, and tool-free analysis deliberately excludes it', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'server/agent.ts'), 'utf8');
    const at = (needle: string) => src.indexOf(needle);
    const slice = (from: string, to: string) => src.slice(at(from), at(to));

    // The single decoration point, ahead of all four transports.
    const hookAt = at('applyAgentSystemPromptHook(effectiveSoulPrompt');
    expect(hookAt).toBeGreaterThan(-1);
    expect(src.split('applyAgentSystemPromptHook(effectiveSoulPrompt')).toHaveLength(2);
    for (const transport of ['callExternalProvider({', 'const coreSystemPrompt', 'callAntigravityCli({', 'step-custom-provider']) {
      expect(hookAt).toBeLessThan(at(transport));
    }

    // External: soulPrompt is effectiveSoulPrompt (post-decoration).
    expect(slice('callExternalProvider({', 'externalReply?.content')).toContain('soulPrompt: effectiveSoulPrompt');
    // Core stream: coreSystemPrompt derives from effectiveSoulPrompt and is what is sent.
    expect(src).toContain('const coreSystemPrompt = `${effectiveSoulPrompt}${memCtx.prompt}`;');
    expect(src).toContain('systemPrompt: coreSystemPrompt');
    // Antigravity fallback: same soulPrompt wiring.
    expect(slice("prefs.activeProvider === 'antigravity'", 'Direct (tool-free) fallback')).toContain('soulPrompt: effectiveSoulPrompt');
    // Custom fallback: system message built from effectiveSoulPrompt.
    expect(slice('step-custom-provider', 'if (!content.trim() && !presentation)')).toContain('${effectiveSoulPrompt}${memCtx.prompt}');

    // Tool-free analysis deliberately excludes the fragment: it must return
    // strict JSON, so its system prompt stays the fixed internal instruction.
    expect(src).toContain('Tool-free internal analysis DELIBERATELY excludes the vibe/system-prompt');
    const toolFree = slice('async function analyzeToolFree', 'export async function decideToolFree');
    expect(toolFree).not.toContain('effectiveSoulPrompt');
    expect(toolFree).not.toContain('applyAgentSystemPromptHook');
    expect(toolFree).not.toContain('getAgentSystemPromptHook');
    expect(toolFree).toContain('Follow the internal analysis instructions. Return only the requested JSON.');
    expect(slice('export async function decideToolFree', 'function bumpCredits')).toContain('analyzeToolFree(getPreferences()');
  });

  it('honest step durations: measured elapsed on real paths, no default or constant duration', async () => {
    const conv = 'conv-vibe-duration';
    const userMessageId = seedConversation(conv, 'Measure my steps');
    vi.spyOn(core, 'runMarkCoreTurnStream').mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { text: 'Measured reply', modelUsed: 'test', engine: 'test', toolEvents: [] };
    });

    const reply = await runAgentTurn({ conversationId: conv, userMessageId, userText: 'Measure my steps' });
    const coreStep = reply.toolRuns?.find((s) => s.id === 'step-mark-core');
    const planStep = reply.toolRuns?.find((s) => s.id === 'step-plan');
    expect(typeof coreStep?.durationMs).toBe('number');
    // A constant/default stamp cannot track the artificial 30ms delay; a
    // measured Date.now() - t0 must land at/above roughly the delay.
    expect(coreStep!.durationMs!).toBeGreaterThanOrEqual(10);
    expect(coreStep!.durationMs!).toBeLessThan(5000);
    expect(planStep?.durationMs).toBeTypeOf('number');
    expect(planStep!.durationMs!).toBeGreaterThanOrEqual(1);

    // Source pin: finishStep has no default duration, every call site passes
    // a Date.now() - start elapsed, and pushStep never stamps a duration.
    const src = fs.readFileSync(path.join(process.cwd(), 'server/agent.ts'), 'utf8');
    expect(src).not.toContain('durationMs = 0');
    const callSites = [...src.matchAll(/finishStep\(/g)].map((m) => m.index!);
    expect(callSites.length).toBeGreaterThanOrEqual(10);
    for (const idx of callSites) {
      expect(src.slice(idx, idx + 360)).toContain('Date.now() -');
    }
    expect(src).not.toMatch(/pushStep\(\s*\{[^}]*durationMs/);
  });
});