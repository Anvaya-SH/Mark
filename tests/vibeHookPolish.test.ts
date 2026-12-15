import { afterAll, describe, expect, it } from 'vitest';
import { createConversation, db, saveMemory, saveMessage } from '../server/db.ts';
import { updateAutonomySettings } from '../server/autonomyStores.ts';
import { getAgentSystemPromptHook } from '../server/agent.ts';
import {
  __resetVibeHookCacheForTests,
  buildVibePromptFragment,
  getVibeProfileSnapshot,
  registerVibeHook,
} from '../server/vibeHook.ts';

const CTX = { conversationId: 'vibe-polish-main', userText: 'hi', isTaskRun: false, hasProjectWorkspace: false };

const SECRET = 'zebraquantum-hunter2-secret-token-42';
const TERSE_LINES = [
  'deploy zebraquantum42 now',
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

const LEVELS = ['very low', 'low', 'moderate', 'high', 'very high'];
// server/db.ts seedIfEmpty() inserts one user onboarding message in
// conv-main on a fresh DB. It is below the >=3-sample evidence gate, so an
// otherwise empty DB still reports this single baseline sample.
const BASELINE_SAMPLES = 1;

function seedTerse(convId: string, lines: string[], prefix: string): void {
  lines.forEach((content, i) => {
    saveMessage({
      id: `${prefix}-u-${i}`,
      conversationId: convId,
      role: 'user',
      content,
      createdAt: new Date(Date.now() - (lines.length - i) * 1000).toISOString(),
    });
  });
}

function enableVibe(): void {
  updateAutonomySettings({ vibeEnabled: true });
}

describe('vibeHook polish (B04)', () => {
  afterAll(() => {
    enableVibe();
    __resetVibeHookCacheForTests();
  });

  it('returns an empty-safe snapshot when there is no data', () => {
    enableVibe();
    __resetVibeHookCacheForTests();
    expect(getVibeProfileSnapshot()).toEqual({
      enabled: true,
      sampleCount: BASELINE_SAMPLES,
      confidence: 0,
      traits: [],
      snippetChars: 0,
    });
    expect(buildVibePromptFragment()).toBe('');
  });

  it('returns a zeroed disabled snapshot when vibe matching is opted out', () => {
    updateAutonomySettings({ vibeEnabled: false });
    __resetVibeHookCacheForTests();
    expect(getVibeProfileSnapshot()).toEqual({
      enabled: false,
      sampleCount: 0,
      confidence: 0,
      traits: [],
      snippetChars: 0,
    });
    expect(buildVibePromptFragment()).toBe('');
    enableVibe();
  });

  it('exposes trait bands for terse chats without leaking raw text', () => {
    enableVibe();
    createConversation({ id: 'vibe-polish-main', title: 'Vibe Polish' });
    seedTerse('vibe-polish-main', TERSE_LINES, 'vibe-polish');
    saveMemory({
      id: 'vibe-polish-secret',
      content: `My password is ${SECRET} and the deploy key is AKIAIOSFODNN7EXAMPLE — never share these`,
      scope: 'personal',
      status: 'accepted',
      source: 'vibe polish test',
      createdAt: new Date().toISOString(),
    });
    __resetVibeHookCacheForTests();

    const snapshot = getVibeProfileSnapshot();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.sampleCount).toBe(BASELINE_SAMPLES + TERSE_LINES.length);
    expect(snapshot.confidence).toBeGreaterThan(0.1);
    expect(Object.keys(snapshot).sort()).toEqual([
      'confidence',
      'enabled',
      'sampleCount',
      'snippetChars',
      'traits',
    ]);
    expect(snapshot.traits.map((t) => t.key)).toEqual([
      'formality',
      'brevity',
      'humor',
      'directness',
      'emojiTolerance',
      'technicalDepth',
    ]);
    expect(snapshot.traits.map((t) => t.label)).toEqual([
      'Formality',
      'Brevity',
      'Humor',
      'Directness',
      'Emoji tolerance',
      'Technical depth',
    ]);
    for (const trait of snapshot.traits) {
      expect(Object.keys(trait).sort()).toEqual(['key', 'label', 'level']);
      expect(LEVELS).toContain(trait.level);
    }
    const brevity = snapshot.traits.find((t) => t.key === 'brevity');
    expect(['high', 'very high']).toContain(brevity?.level);

    // No raw samples / memory content anywhere in the snapshot.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('AKIA');
    expect(serialized).not.toContain('zebraquantum42');
    expect(serialized).not.toContain('deploy zebraquantum42 now');

    const fragment = buildVibePromptFragment();
    expect(fragment.startsWith('## User vibe')).toBe(true);
    expect(fragment.toLowerCase()).toContain('brief');
    expect(fragment.toLowerCase()).toContain('direct');
    expect(fragment).not.toContain(SECRET);
    expect(fragment).not.toContain('zebraquantum42');
    expect(fragment.length).toBeLessThanOrEqual(1600);
    expect(snapshot.snippetChars).toBe(fragment.length);
    expect(snapshot.snippetChars).toBeGreaterThan(0);

    // Cache hit: a second snapshot is identical while nothing changed.
    expect(getVibeProfileSnapshot()).toEqual(snapshot);
  });

  it('invalidates the cache on a new message in a non-newest conversation', () => {
    enableVibe();
    createConversation({ id: 'vibe-polish-old', title: 'Vibe Polish Old' });
    seedTerse('vibe-polish-old', ['keep it short', 'answer now', 'cut the fluff'], 'vibe-polish-old');
    // Pin ordering deterministically: main is conversations[0], old is not.
    // The old fingerprint only watched [0], so a change in old was invisible.
    db.prepare('UPDATE conversations SET updatedAt = ? WHERE id = ?').run(
      '2026-01-01T00:00:00.000Z',
      'vibe-polish-old',
    );
    db.prepare('UPDATE conversations SET updatedAt = ? WHERE id = ?').run(
      '2026-01-02T00:00:00.000Z',
      'vibe-polish-main',
    );
    __resetVibeHookCacheForTests();
    const before = getVibeProfileSnapshot();
    expect(before.sampleCount).toBe(BASELINE_SAMPLES + TERSE_LINES.length + 3);

    // No cache reset: the strengthened fingerprint must notice this alone.
    saveMessage({
      id: 'vibe-polish-old-u-3',
      conversationId: 'vibe-polish-old',
      role: 'user',
      content: 'ship it now please',
      createdAt: new Date().toISOString(),
    });

    const after = getVibeProfileSnapshot();
    expect(after.sampleCount).toBe(before.sampleCount + 1);
    expect(buildVibePromptFragment().toLowerCase()).toContain('brief');
  });

  it('invalidates the cache on an in-place memory edit with unchanged count and updatedAt', () => {
    enableVibe();
    const fixed = '2026-01-03T00:00:00.000Z';
    saveMemory({
      id: 'vibe-polish-mem-edit',
      content: 'User enjoys long walks and weekend markets.',
      scope: 'personal',
      status: 'accepted',
      source: 'vibe polish test',
      createdAt: fixed,
      updatedAt: fixed,
    });
    __resetVibeHookCacheForTests();
    const before = buildVibePromptFragment();
    expect(before).not.toContain('Keep replies brief and crisp.');

    // Same id, same createdAt/updatedAt, same memory count — only content
    // changes. The memory content hash in the fingerprint must catch this.
    saveMemory({
      id: 'vibe-polish-mem-edit',
      content: 'User prefers brief concise answers and hinglish replies.',
      scope: 'personal',
      status: 'accepted',
      source: 'vibe polish test',
      createdAt: fixed,
      updatedAt: fixed,
    });
    // Corroborate (B02 single-source cap): a second brief-preference memory
    // is what lifts the signal over the snippet threshold after the edit.
    saveMemory({
      id: 'vibe-polish-mem-edit-2',
      content: 'Always keep replies brief and crisp. Short answers please.',
      scope: 'personal',
      status: 'accepted',
      source: 'vibe polish test',
      createdAt: fixed,
      updatedAt: fixed,
    });

    const after = buildVibePromptFragment();
    // B02's snippet paraphrases signals (no verbatim memory text): assert the
    // brief/concise semantics landed in the fragment after the in-place edit.
    expect(after.toLowerCase()).toContain('brief');
    expect(after).not.toContain('User prefers brief concise answers and hinglish replies.');
    expect(after).not.toBe(before); // cache invalidated by content hash (lengths may coincide after paraphrase)
    expect(getVibeProfileSnapshot().snippetChars).toBe(after.length);
  });

  it('registers the agent system-prompt hook exactly once (idempotent)', async () => {
    enableVibe();
    registerVibeHook();
    const first = getAgentSystemPromptHook();
    registerVibeHook();
    const second = getAgentSystemPromptHook();
    expect(typeof first).toBe('function');
    expect(second).toBe(first);
    const out = await second?.(CTX);
    expect(typeof out).toBe('string');
    // The setter replaces the single slot, so the fragment is applied once.
    expect((out as string).split('## User vibe (inferred').length - 1).toBe(1);
    expect(out).toBe(buildVibePromptFragment());
  });
});
