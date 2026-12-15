import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VIBE_PROFILE,
  EMPTY_VIBE_PROFILE,
  MAX_VIBE_SNIPPET_WORDS,
  createEmptyVibeProfile,
  inferVibeProfile,
  mergeVibeProfiles,
  vibeLevelForScore,
  vibePromptSnippet,
  type VibeProfile,
} from '../server/vibeProfile.ts';

const ENGINEER = [
  'Fix the auth bug. Ship it.',
  "Don't refactor. Just patch the null check in session.ts.",
  'Run tests. Commit.',
  'The API returns 500 on /login. Check the logs.',
  'Remove the feature flag. Deploy.',
];
const PLAYFUL = [
  'heyy omg lol 😂😂 that is so funny!!',
  'yesss bestie hii there 💖✨',
  'haha wait what 😭 tell me everythingg!!!',
  'okayyyy love this for us fr fr 🎉🙌',
];
const FORMAL = [
  'Good morning. I would like to request that we review the quarterly plan. Please let me know your thoughts by Friday. Thank you for your attention.',
  'Dear team, could you kindly provide an update on the proposed timeline? I appreciate your assistance, and I would be grateful for a detailed summary. Regards, Alex',
  'Good afternoon. Furthermore, therefore, I would like a careful consideration of the alternatives before we decide. Please find the details attached. Kind regards, Alex',
];
const MIXED = [...ENGINEER, ...PLAYFUL];
const DEFERENTIAL = [
  'You decide, your call honestly.',
  'Up to you — whatever you think is best.',
  'Your choice, I trust your judgment.',
];

function words(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

describe('empty/default profile', () => {
  it('EMPTY_VIBE_PROFILE is neutral with zero confidence and no evidence', () => {
    expect(EMPTY_VIBE_PROFILE.formality).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.brevity).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.humor).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.humour).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.directness).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.emojiTolerance).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.technicalDepth).toBe(0.5);
    expect(EMPTY_VIBE_PROFILE.confidence).toBe(0);
    expect(EMPTY_VIBE_PROFILE.sampleCount).toBe(0);
    expect(EMPTY_VIBE_PROFILE.decisionStyle).toBe('balanced');
    expect(EMPTY_VIBE_PROFILE.greetingHabit).toBe('none');
    expect(EMPTY_VIBE_PROFILE.signoffHabit).toBe('none');
    expect(EMPTY_VIBE_PROFILE.scripts).toEqual([]);
    expect(EMPTY_VIBE_PROFILE.codeSwitching).toBe(false);
    expect(EMPTY_VIBE_PROFILE.labels.formality).toBe('moderate');
    expect(DEFAULT_VIBE_PROFILE).toBe(EMPTY_VIBE_PROFILE);
  });

  it('createEmptyVibeProfile returns a fresh, independent copy each time', () => {
    const a = createEmptyVibeProfile();
    const b = createEmptyVibeProfile();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
    a.stats.wordCount = 999;
    a.labels.formality = 'very high';
    expect(createEmptyVibeProfile().stats.wordCount).toBe(0);
    expect(EMPTY_VIBE_PROFILE.stats.wordCount).toBe(0);
  });

  it('inferVibeProfile of no usable input returns the empty profile', () => {
    for (const input of [[], null, undefined, ['', '   '], ['\n\t']]) {
      const p = inferVibeProfile(input as never);
      // Identical to the empty profile apart from the ignored-sample diagnostic.
      expect({ ...p, stats: { ...p.stats, ignoredSampleCount: 0 } }).toEqual(createEmptyVibeProfile());
      expect(vibePromptSnippet(p)).toBe('');
    }
  });

  it('ignores non-string junk without throwing', () => {
    const p = inferVibeProfile([null, undefined, 42, {}, { text: 5 }, [], ['nested']]);
    expect(p.sampleCount).toBe(0);
    expect(p.confidence).toBe(0);
    expect(p.stats.ignoredSampleCount).toBeGreaterThan(0);
    expect(vibePromptSnippet(p)).toBe('');
  });
});

describe('vibeLevelForScore', () => {
  it('maps score bands to exact labels at the boundaries', () => {
    expect(vibeLevelForScore(0)).toBe('very low');
    expect(vibeLevelForScore(0.19)).toBe('very low');
    expect(vibeLevelForScore(0.2)).toBe('low');
    expect(vibeLevelForScore(0.39)).toBe('low');
    expect(vibeLevelForScore(0.4)).toBe('moderate');
    expect(vibeLevelForScore(0.59)).toBe('moderate');
    expect(vibeLevelForScore(0.6)).toBe('high');
    expect(vibeLevelForScore(0.79)).toBe('high');
    expect(vibeLevelForScore(0.8)).toBe('very high');
    expect(vibeLevelForScore(1)).toBe('very high');
    expect(vibeLevelForScore(Number.NaN)).toBe('moderate');
    expect(vibeLevelForScore(2)).toBe('very high');
    expect(vibeLevelForScore(-1)).toBe('very low');
  });
});

describe('terse engineer persona', () => {
  const p = inferVibeProfile(ENGINEER);

  it('is brief, direct, technical, directive and emoji-free', () => {
    expect(p.brevity).toBeGreaterThanOrEqual(0.7);
    expect(p.directness).toBeGreaterThanOrEqual(0.65);
    expect(p.technicalDepth).toBeGreaterThanOrEqual(0.6);
    expect(p.emojiTolerance).toBe(0);
    expect(p.humor).toBe(0);
    expect(p.humour).toBe(p.humor);
    expect(p.decisionStyle).toBe('directive');
    expect(p.decisionStyleScores.directive).toBeGreaterThanOrEqual(0.7);
    expect(p.greetingHabit).toBe('none');
    expect(p.signoffHabit).toBe('none');
  });

  it('has the measured stats for these samples', () => {
    expect(p.sampleCount).toBe(5);
    expect(p.stats.wordCount).toBe(33);
    expect(p.stats.avgWordsPerMessage).toBe(6.6);
    expect(p.stats.imperativeRatio).toBeGreaterThanOrEqual(0.7);
    expect(p.stats.contractionCount).toBeGreaterThanOrEqual(1);
    expect(p.stats.emojiCount).toBe(0);
    expect(p.confidence).toBeGreaterThan(0.25);
    expect(p.confidence).toBeLessThan(0.5);
  });

  it('labels the extremes very high and formality moderate', () => {
    expect(p.labels.brevity).toBe('very high');
    expect(p.labels.technicalDepth).toBe('very high');
    expect(p.labels.formality).toBe('moderate');
  });
});

describe('playful texter persona', () => {
  const p = inferVibeProfile(PLAYFUL);

  it('is very informal, humorous and emoji-dense with a playful greeting', () => {
    expect(p.formality).toBeLessThanOrEqual(0.2);
    expect(p.humor).toBeGreaterThanOrEqual(0.7);
    expect(p.humour).toBe(p.humor);
    expect(p.emojiTolerance).toBeGreaterThanOrEqual(0.8);
    expect(p.technicalDepth).toBe(0);
    expect(p.greetingHabit).toBe('playful');
    expect(p.signoffHabit).toBe('none');
    expect(p.labels.humor).toBe('very high');
    expect(p.labels.formality).toBe('very low');
    expect(p.stats.emojiCount).toBeGreaterThanOrEqual(5);
    expect(p.stats.humorHitsPer100Words).toBeGreaterThan(10);
  });
});

describe('formal planner persona', () => {
  const p = inferVibeProfile(FORMAL);
  const eng = inferVibeProfile(ENGINEER);

  it('is formal, detailed, diplomatic, emoji-free with formal greeting/signoff', () => {
    expect(p.formality).toBeGreaterThanOrEqual(0.8);
    expect(p.brevity).toBeLessThanOrEqual(0.5);
    expect(p.brevity).toBeLessThan(eng.brevity - 0.25);
    expect(p.formality).toBeGreaterThan(eng.formality + 0.3);
    expect(p.directness).toBeLessThanOrEqual(0.5);
    expect(p.emojiTolerance).toBe(0);
    expect(p.greetingHabit).toBe('formal');
    expect(p.signoffHabit).toBe('formal');
    expect(['exploratory', 'deliberative']).toContain(p.decisionStyle);
    expect(p.decisionStyleScores.exploratory).toBeGreaterThan(p.decisionStyleScores.directive);
    expect(p.stats.wordCount).toBe(77);
    expect(p.stats.avgWordsPerMessage).toBeGreaterThan(20);
  });
});

describe('mixed persona and confidence', () => {
  it('blends the signals and gains confidence from more samples', () => {
    const eng = inferVibeProfile(ENGINEER);
    const mixed = inferVibeProfile(MIXED);
    expect(mixed.sampleCount).toBe(9);
    expect(mixed.confidence).toBeGreaterThan(eng.confidence);
    expect(mixed.humor).toBeGreaterThanOrEqual(0.5);
    expect(mixed.emojiTolerance).toBeGreaterThanOrEqual(0.7);
    expect(mixed.technicalDepth).toBeGreaterThanOrEqual(0.5);
    expect(mixed.formality).toBeLessThan(eng.formality);
    expect(mixed.codeSwitching).toBe(false);
    expect(mixed.scripts).toEqual(['Latin']);
  });

  it('a single short message yields low confidence and no snippet', () => {
    const p = inferVibeProfile(['hi']);
    expect(p.sampleCount).toBe(1);
    expect(p.confidence).toBeGreaterThan(0);
    expect(p.confidence).toBeLessThan(0.12);
    expect(vibePromptSnippet(p)).toBe('');
  });

  it('confidence is monotone in evidence: empty < one short < many samples', () => {
    const c0 = inferVibeProfile([]).confidence;
    const c1 = inferVibeProfile(['hi']).confidence;
    const c2 = inferVibeProfile(ENGINEER).confidence;
    const c3 = inferVibeProfile([...ENGINEER, ...FORMAL]).confidence;
    expect(c0).toBe(0);
    expect(c0).toBeLessThan(c1);
    expect(c1).toBeLessThan(c2);
    expect(c2).toBeLessThan(c3);
    expect(c3).toBeLessThanOrEqual(1);
  });

  it('is deterministic: same input, identical profile', () => {
    expect(inferVibeProfile(MIXED)).toEqual(inferVibeProfile(MIXED));
  });

  it('keeps every score within [0, 1] for all personas', () => {
    for (const samples of [ENGINEER, PLAYFUL, FORMAL, MIXED, DEFERENTIAL, ['😂😂😂']]) {
      const p = inferVibeProfile(samples);
      for (const v of [p.formality, p.brevity, p.humor, p.directness, p.emojiTolerance, p.technicalDepth, p.confidence]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe('decision style', () => {
  it('classifies deferential language as deferential', () => {
    const p = inferVibeProfile(DEFERENTIAL);
    expect(p.decisionStyle).toBe('deferential');
    expect(p.decisionStyleScores.deferential).toBeGreaterThanOrEqual(0.8);
  });

  it('classifies an options-seeking persona as exploratory', () => {
    const p = inferVibeProfile([
      'What if we compare the options? What do you think are the trade-offs?',
      'Should we pick the first alternative or the second one? Which is better?',
      'Can you list the pros and cons so I can decide between them?',
      'What are my options here, and what do you recommend?',
    ]);
    expect(p.decisionStyle).toBe('exploratory');
    expect(p.decisionStyleScores.exploratory).toBeGreaterThan(p.decisionStyleScores.directive);
    expect(p.stats.questionCount).toBeGreaterThanOrEqual(3);
  });
});

describe('greeting and signoff habits', () => {
  it('detects warm greetings', () => {
    const p = inferVibeProfile([
      'Hi there, could you look at the calendar for tomorrow please?',
      'Hi there, thanks for sending that yesterday, very helpful indeed.',
      'Hello there, I was wondering if we could move the meeting.',
    ]);
    expect(p.greetingHabit).toBe('warm');
    expect(p.stats.greetingCount).toBeGreaterThanOrEqual(2);
  });

  it('detects warm signoffs only near the end of a message', () => {
    const p = inferVibeProfile([
      'That report was really clear and helpful. Thank you so much!',
      'Appreciate the quick reply on this one. Thanks a lot!',
      'Got it, that makes sense now. Thank you!',
    ]);
    expect(p.signoffHabit).toBe('warm');
    expect(p.stats.signoffCount).toBeGreaterThanOrEqual(2);
  });

  it('does not treat a mid-message "love" as a signoff', () => {
    const p = inferVibeProfile(PLAYFUL);
    expect(p.signoffHabit).toBe('none');
  });
});

describe('vibePromptSnippet', () => {
  it('mirrors the engineer: brief, technical, no emoji, with a Never list', () => {
    const s = vibePromptSnippet(inferVibeProfile(ENGINEER));
    expect(s.startsWith("Mirror the user's:")).toBe(true);
    expect(s).toContain('Never:');
    expect(s).toContain('brief');
    expect(s).toContain('no emoji');
    expect(s).toContain('pad or ramble');
    expect(words(s)).toBeLessThanOrEqual(MAX_VIBE_SNIPPET_WORDS);
  });

  it('mirrors the playful texter: casual, humour and emoji welcome', () => {
    const s = vibePromptSnippet(inferVibeProfile(PLAYFUL));
    expect(s).toContain('casual');
    expect(s).toContain('light humour');
    expect(s).toContain('emoji welcome');
    expect(s).toContain('Never:');
    expect(words(s)).toBeLessThanOrEqual(MAX_VIBE_SNIPPET_WORDS);
  });

  it('mirrors the formal planner: formal, never slang or emoji', () => {
    const s = vibePromptSnippet(inferVibeProfile(FORMAL));
    expect(s).toContain('formal');
    expect(s).toContain('Never:');
    expect(s).toContain('add emoji');
    expect(s).toContain('use slang');
    expect(words(s)).toBeLessThanOrEqual(MAX_VIBE_SNIPPET_WORDS);
  });

  it('is empty for empty, null and thin-evidence profiles', () => {
    expect(vibePromptSnippet(null)).toBe('');
    expect(vibePromptSnippet(undefined)).toBe('');
    expect(vibePromptSnippet(EMPTY_VIBE_PROFILE)).toBe('');
    expect(vibePromptSnippet(inferVibeProfile(['ok']))).toBe('');
  });

  it('never exceeds 120 words, even for a maximal hand-built profile', () => {
    const maximal: VibeProfile = {
      ...createEmptyVibeProfile(),
      formality: 0.95, brevity: 0.95, humor: 0.05, directness: 0.95,
      emojiTolerance: 0.05, technicalDepth: 0.95,
      decisionStyle: 'directive',
      greetingHabit: 'formal', signoffHabit: 'formal',
      confidence: 1, sampleCount: 99, effectiveSampleWeight: 99,
      scripts: ['Latin', 'Han'], codeSwitching: true,
    };
    const s = vibePromptSnippet(maximal);
    expect(words(s)).toBeLessThanOrEqual(120);
    expect(s.startsWith("Mirror the user's:")).toBe(true);
    expect(s).toContain('Never:');
  });

  it('tolerates a minimal hand-built profile with missing detail fields', () => {
    const minimal = {
      formality: 0.9, brevity: 0.9, humor: 0.1, directness: 0.9,
      emojiTolerance: 0.1, technicalDepth: 0.9,
      confidence: 0.9, sampleCount: 5,
    } as unknown as VibeProfile;
    const s = vibePromptSnippet(minimal);
    expect(s).toContain("Mirror the user's:");
    expect(words(s)).toBeLessThanOrEqual(120);
  });
});

describe('mergeVibeProfiles', () => {
  it('averages scores weighted by evidence and sums counts', () => {
    const eng = inferVibeProfile(ENGINEER);
    const formal = inferVibeProfile(FORMAL);
    const m = mergeVibeProfiles(eng, formal);
    expect(m.sampleCount).toBe(8);
    expect(m.stats.wordCount).toBe(eng.stats.wordCount + formal.stats.wordCount);
    expect(m.formality).toBeGreaterThan(eng.formality);
    expect(m.formality).toBeLessThan(formal.formality);
    expect(m.brevity).toBeGreaterThan(formal.brevity);
    expect(m.brevity).toBeLessThan(eng.brevity);
    expect(m.confidence).toBeGreaterThanOrEqual(Math.max(eng.confidence, formal.confidence));
    expect(m.humour).toBe(m.humor);
  });

  it('merging with the empty profile returns the other profile unchanged in substance', () => {
    const eng = inferVibeProfile(ENGINEER);
    const m1 = mergeVibeProfiles(createEmptyVibeProfile(), eng);
    const m2 = mergeVibeProfiles(eng, null);
    const m3 = mergeVibeProfiles(null, eng);
    for (const m of [m1, m2, m3]) {
      expect(m.formality).toBe(eng.formality);
      expect(m.brevity).toBe(eng.brevity);
      expect(m.sampleCount).toBe(eng.sampleCount);
      expect(m.confidence).toBe(eng.confidence);
    }
  });

  it('merging two empties (or nulls) yields the empty profile', () => {
    expect(mergeVibeProfiles(null, null)).toEqual(createEmptyVibeProfile());
    expect(mergeVibeProfiles(EMPTY_VIBE_PROFILE, createEmptyVibeProfile())).toEqual(createEmptyVibeProfile());
  });

  it('disagreeing habits merge to mixed; a none habit yields to the other', () => {
    const playful = inferVibeProfile(PLAYFUL);
    const formal = inferVibeProfile(FORMAL);
    expect(mergeVibeProfiles(playful, formal).greetingHabit).toBe('mixed');
    expect(mergeVibeProfiles(playful, formal).signoffHabit).toBe('formal');
    expect(mergeVibeProfiles(inferVibeProfile(ENGINEER), formal).greetingHabit).toBe('formal');
  });

  it('does not mutate its inputs', () => {
    const eng = inferVibeProfile(ENGINEER);
    const formal = inferVibeProfile(FORMAL);
    const before = JSON.stringify([eng, formal]);
    mergeVibeProfiles(eng, formal);
    expect(JSON.stringify([eng, formal])).toBe(before);
  });
});

describe('input handling: roles, weights, unicode, length', () => {
  it('excludes assistant/system samples but keeps user and memory samples', () => {
    const p = inferVibeProfile([
      { text: 'Fix the bug. Ship it now please.', role: 'user' },
      { text: 'Certainly! Here is a long formal answer with many details and explanations for you.', role: 'assistant' },
      { text: 'Kind regards and thank you for your attention.', role: 'memory' },
    ]);
    expect(p.sampleCount).toBe(2);
    expect(p.stats.ignoredSampleCount).toBe(1);
    expect(p.technicalDepth).toBeGreaterThanOrEqual(0.3);
  });

  it('weights shift the profile toward the heavily weighted sample', () => {
    const terse = 'Fix it.';
    const longFormal = 'Please would you kindly consider providing a very detailed explanation of every aspect of this matter in your considered reply. Thank you for your attention to this request.';
    const weighted = inferVibeProfile([
      { text: terse, weight: 4 },
      { text: longFormal, weight: 0.25 },
    ]);
    const plain = inferVibeProfile([terse, longFormal]);
    expect(weighted.brevity).toBeGreaterThan(plain.brevity);
    expect(weighted.stats.avgWordsPerMessage).toBeLessThan(plain.stats.avgWordsPerMessage);
  });

  it('clamps sample weights to [0.25, 4]', () => {
    const p = inferVibeProfile([{ text: 'Fix it now.', weight: 999 }]);
    expect(p.effectiveSampleWeight).toBe(4);
    const q = inferVibeProfile([{ text: 'Fix it now.', weight: 0 }]);
    expect(q.effectiveSampleWeight).toBe(0.25);
  });

  it('handles unicode/CJK: per-character words, script detection, code-switching', () => {
    const p = inferVibeProfile([
      'こんにちは、ありがとう！これはテストです。',
      '你好，这是一个中文测试消息。谢谢！',
    ]);
    expect(p.codeSwitching).toBe(true);
    expect(p.scripts).toContain('Han');
    expect(p.scripts).toContain('Hiragana');
    expect(p.stats.wordCount).toBe(32);
    expect(p.stats.wordCount).toBeGreaterThan(p.sampleCount * 4);
    expect(p.confidence).toBeGreaterThan(0.1);
  });

  it('handles emoji-only samples', () => {
    const p = inferVibeProfile(['😂😂😂', '🎉🎉']);
    expect(p.stats.wordCount).toBe(0);
    expect(p.stats.emojiCount).toBe(5);
    expect(p.emojiTolerance).toBe(1);
    expect(p.humor).toBeGreaterThanOrEqual(0.6);
    expect(p.brevity).toBeGreaterThanOrEqual(0.9);
  });

  it('caps very long samples deterministically and records truncation', () => {
    const p = inferVibeProfile(['word '.repeat(50000)]);
    expect(p.stats.truncatedSampleCount).toBe(1);
    expect(p.stats.wordCount).toBe(4000);
    expect(p.confidence).toBeGreaterThan(0.5);
    expect(words(vibePromptSnippet(p))).toBeLessThanOrEqual(120);
  });

  it(' honours a smaller maxSampleChars option', () => {
    const p = inferVibeProfile(['hello world '.repeat(100)], { maxSampleChars: 100 });
    expect(p.stats.truncatedSampleCount).toBe(1);
    expect(p.stats.wordCount).toBeLessThan(20);
    expect(p.stats.wordCount).toBeGreaterThan(0);
  });

  it('caps the number of samples at 500 by default, keeping the most recent', () => {
    const many = Array.from({ length: 600 }, () => 'Fix it now.');
    const p = inferVibeProfile(many);
    expect(p.sampleCount).toBe(500);
    expect(p.stats.ignoredSampleCount).toBeGreaterThanOrEqual(100);
  });

  it('counts code spans and list structure as technical/detail signals', () => {
    const code = inferVibeProfile([
      'Run `npm test` and check `auth.ts` after you deploy the API fix please now.',
      'The `session.ts` endpoint returns 500; inspect the logs and commit the patch.',
      'Deploy the backend build, then run the test suite and check the endpoints.',
    ]);
    expect(code.stats.codeSpanCount).toBeGreaterThanOrEqual(2);
    expect(code.technicalDepth).toBeGreaterThanOrEqual(0.5);

    const structured = inferVibeProfile([
      'Please add these steps:\n1. Back up the database\n2. Run the migration\n3. Check the logs\n4. Deploy to production',
    ]);
    expect(structured.stats.listLineRatio).toBeGreaterThanOrEqual(0.7);
    expect(structured.technicalDepth).toBeGreaterThanOrEqual(0.7);
  });
});