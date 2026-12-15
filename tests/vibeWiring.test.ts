import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createConversation, saveMemory, saveMessage } from '../server/db.ts';
import { getAutonomySettings, updateAutonomySettings } from '../server/autonomyStores.ts';
import { getAgentSystemPromptHook } from '../server/agent.ts';
import {
  __resetVibeHookCacheForTests,
  buildVibePromptFragment,
  registerVibeHook,
} from '../server/vibeHook.ts';

const CTX = { conversationId: 'conv-main', userText: 'hi', isTaskRun: false, hasProjectWorkspace: false };

function seedTerseChats(): void {
  createConversation({ id: 'vibe-wiring-conv', title: 'Vibe Wiring' });
  const lines = [
    'deploy it now',
    'no. shorter',
    'just fix it',
    'ship it today',
    'stop explaining, do it',
    'answer first, details later if needed',
    'too long. cut it.',
    'yes. fixed?',
    'do it',
    'no filler please',
  ];
  lines.forEach((content, i) => {
    saveMessage({
      id: `vibe-wiring-u-${i}`,
      conversationId: 'vibe-wiring-conv',
      role: 'user',
      content,
      createdAt: new Date(Date.now() - (lines.length - i) * 1000).toISOString(),
    });
  });
}

describe('vibe wiring (central integration)', () => {
  beforeEach(() => {
    __resetVibeHookCacheForTests();
  });

  afterAll(() => {
    updateAutonomySettings({ vibeEnabled: true });
    __resetVibeHookCacheForTests();
  });

  it('returns an empty fragment when there is nothing to infer from', () => {
    expect(buildVibePromptFragment()).toBe('');
  });

  it('infers brief/direct style from terse seeded chats', () => {
    seedTerseChats();
    __resetVibeHookCacheForTests();
    const fragment = buildVibePromptFragment();
    expect(fragment).toContain('## User vibe');
    expect(fragment.toLowerCase()).toContain('brief');
    expect(fragment.toLowerCase()).toContain('direct');
    expect(fragment.length).toBeLessThanOrEqual(1600);
  });

  it('never lets secret-shaped memory content into the fragment', () => {
    saveMemory({
      id: 'vibe-wiring-secret',
      content: 'My password is hunter2secret and the deploy key is AKIAIOSFODNN7EXAMPLE — never share these',
      scope: 'personal',
      status: 'accepted',
      source: 'vibe wiring test',
      createdAt: new Date().toISOString(),
    } as never);
    __resetVibeHookCacheForTests();
    const fragment = buildVibePromptFragment();
    expect(fragment).not.toContain('hunter2secret');
    expect(fragment).not.toContain('AKIA');
  });

  it('returns empty when vibe matching is opted out', () => {
    updateAutonomySettings({ vibeEnabled: false });
    expect(getAutonomySettings().vibeEnabled).toBe(false);
    __resetVibeHookCacheForTests();
    expect(buildVibePromptFragment()).toBe('');
    updateAutonomySettings({ vibeEnabled: true });
  });

  it('registers the agent system-prompt hook exactly once in index boot', async () => {
    const indexSource = fs.readFileSync(path.join(process.cwd(), 'server/index.ts'), 'utf8');
    expect(indexSource.split('registerVibeHook();')).toHaveLength(2);
    registerVibeHook();
    const hook = getAgentSystemPromptHook();
    expect(typeof hook).toBe('function');
    const out = await hook?.(CTX);
    expect(typeof out).toBe('string');
  });
});