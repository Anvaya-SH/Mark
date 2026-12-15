
import { describe, expect, it } from 'vitest';
import {
  EMPTY_VIBE_PROFILE,
  createEmptyVibeProfile,
  inferVibeProfile,
  mergeVibeProfiles,
  vibePromptSnippet,
  type VibeProfile,
} from '../server/vibeProfile.ts';

// Measured against the v2 implementation (see server/vibeProfile.ts). Scores
// are deterministic heuristics; these tests pin the bands and snippet phrases.

const HINGLISH = [
  'mujhe ye bug fix kar do please, ye API crash ho raha hai baar baar',
  'mai kal deployment kar raha hu, tum mujhe batao kya hua tha',
  'acha suno, mujhe ye feature chahiye lekin pehle ye bug fix karo please',
  'tumhara code theek hai bhai, bas mujhe ye change kar do abhi',
];
const ENGINEER = [
  'Fix the auth bug. Ship it.',
  "Don't refactor. Just patch the null check in session.ts.",
  'Run tests. Commit.',
  'The API returns 500 on /login. Check the logs.',
  'Remove the feature flag. Deploy.',
];
const QUESTION_HEAVY = [
  'What do you think about this plan? Could you explain why it works?',
  'Should we choose the first option or the second? Which is better?',
  'How does this affect the timeline? What are the risks here?',
  'Can you clarify what happens next? Why did we decide that?',
];
const COMMAND_HEAVY = [
  'Fix the bug. Ship it now.',
  'Add the feature. Send the update.',
  'Check the logs. Commit the patch.',
  'Deploy it. Run the tests.',
];
const DECLARATIVE = [
  'The meeting moved to Tuesday because the room was unavailable for the whole afternoon.',
  'The report covers last quarter and the numbers changed after the audit finished.',
  'Our plans for the garden depend on the weather during the next few weeks.',
  'The journey took longer than expected since the roadworks slowed every vehicle down.',
];
const TECH_SHORT_REFLECTIVE_LONG = [
  'Fix the API bug. Deploy the patch.',
  'Run the tests. Commit the fix.',
  'Check the server logs. Ship it.',
  'On the other hand, let me think carefully about what this meant for my career and the people who trusted me through those years.',
  'However, considering the long run and all the trade-offs, I need to reflect step by step on why this mattered so much to me and my family.',
  'Meanwhile, let me think about the alternatives, depending on how things felt at the time, and consider carefully what I learned from that period of my life.',
];
const TECH_LONG_REFLECTIVE_SHORT = [
  'Please deploy the API database migration to the production server because the authentication token endpoint latency regression affects every client session in the region.',
  'Please deploy the API database migration to the production server because the authentication token endpoint latency regression affects every client session in the region.',
  'Please deploy the API database migration to the production server because the authentication token endpoint latency regression affects every client session in the region.',
  'On the other hand, let me think carefully.',
  'On the other hand, let me think carefully.',
  'On the other hand, let me think carefully.',
];
const DEVANAGARI_MIX = [
  'मुझे यह रिपोर्ट कल चाहिए, please send it by tomorrow morning.',
  'यह वाला bug fix kar do, I will check it after lunch.',
  'धन्यवाद, this looks good and bahut helpful hai.',
  'मुझे थोड़ा time दो, I am thinking about the options.',
];
const CAPS_NONTECH = 'THANK YOU SO MUCH THIS IS WONDERFUL PLEASE HELP ME NOW';
const MIXEDCASE_NONTECH = 'Thank you so much this is wonderful please help me now';

function words(s: string): number {
  return s.trim() ? s.trim().split(/\s+/).length : 0;
}

describe('v2 code-switching: roman Hindi (Hinglish)', () => {
  it('detects Hinglish in pure Latin script, where script detection cannot', () => {
    const p = inferVibeProfile(HINGLISH);
    expect(p.scripts).toEqual(['Latin']);
    expect(p.stats.romanHindiTokenCount).toBe(36);
    expect(p.stats.romanHindiRatio).toBeGreaterThanOrEqual(0.5);
    expect(p.romanHindiRatio).toBe(p.stats.romanHindiRatio);
    expect(p.stats.hinglishSampleCount).toBe(4);
    expect(p.codeSwitchingRatio).toBe(1);
    expect(p.codeSwitching).toBe(true);
  });

  it('feeds snippet guidance: Roman Hindi mix, without the generic scripts line', () => {
    const s = vibePromptSnippet(inferVibeProfile(HINGLISH));
    expect(s).toContain('mixes Roman Hindi with English');
    expect(s).toContain('mirror that mix naturally');
    expect(s).not.toContain('mixing languages/scripts');
    expect(words(s)).toBeLessThanOrEqual(120);
  });

  it('does not false-positive on plain English', () => {
    const p = inferVibeProfile(ENGINEER);
    expect(p.stats.romanHindiTokenCount).toBe(0);
    expect(p.stats.romanHindiRatio).toBe(0);
    expect(p.stats.hinglishSampleCount).toBe(0);
    expect(p.codeSwitching).toBe(false);
    expect(vibePromptSnippet(p)).not.toContain('Roman Hindi');
  });

  it('a single Hinglish sample is measured but never steers the snippet', () => {
    const p = inferVibeProfile(['mujhe ye bug fix kar do please '.repeat(10)]);
    expect(p.stats.hinglishSampleCount).toBe(1);
    expect(p.stats.romanHindiRatio).toBeGreaterThan(0.3);
    expect(p.confidence).toBeGreaterThanOrEqual(0.12);
    expect(p.codeSwitching).toBe(false);
    expect(vibePromptSnippet(p)).toBe('');
  });

  it('Devanagari+English still uses the generic mixing guidance', () => {
    const p = inferVibeProfile(DEVANAGARI_MIX);
    expect(p.scripts).toContain('Devanagari');
    expect(p.scripts).toContain('Latin');
    expect(p.codeSwitching).toBe(true);
    expect(p.emojiTolerance).toBeGreaterThanOrEqual(0);
    const s = vibePromptSnippet(p);
    expect(s).toContain('mixing languages/scripts as they do');
    expect(s).not.toContain('Roman Hindi');
  });
});

describe('v2 question-vs-command style', () => {
  it('question-heavy: 2 questions per sample, no imperatives', () => {
    const p = inferVibeProfile(QUESTION_HEAVY);
    expect(p.stats.questionCount).toBe(8);
    expect(p.questionsPerSample).toBe(2);
    expect(p.stats.questionsPerSample).toBe(2);
    expect(p.imperativePerSample).toBe(0);
    expect(p.questionStyle).toBe('question-heavy');
    expect(p.decisionStyle).toBe('exploratory');
    const s = vibePromptSnippet(p);
    expect(s).toContain('question-led: answer the question asked first');
    expect(s).not.toContain('command-led');
  });

  it('command-heavy: 2 imperatives per sample, no questions', () => {
    const p = inferVibeProfile(COMMAND_HEAVY);
    expect(p.questionsPerSample).toBe(0);
    expect(p.imperativePerSample).toBe(2);
    expect(p.stats.imperativePerSample).toBe(2);
    expect(p.questionStyle).toBe('command-heavy');
    expect(p.decisionStyle).toBe('directive');
    const s = vibePromptSnippet(p);
    expect(s).toContain('command-led: act first, confirm briefly');
    expect(s).not.toContain('question-led');
  });

  it('engineer imperatives clear the command-heavy bar (1.8/sample)', () => {
    const p = inferVibeProfile(ENGINEER);
    expect(p.imperativePerSample).toBe(1.8);
    expect(p.questionStyle).toBe('command-heavy');
  });

  it('plain declarative samples stay balanced with no extra snippet phrase', () => {
    const p = inferVibeProfile(DECLARATIVE);
    expect(p.questionsPerSample).toBe(0);
    expect(p.imperativePerSample).toBe(0);
    expect(p.questionStyle).toBe('balanced');
    const s = vibePromptSnippet(p);
    expect(s).toContain("Mirror the user's:");
    expect(s).not.toContain('question-led');
    expect(s).not.toContain('command-led');
  });
});

describe('v2 per-topic brevity buckets', () => {
  it('short on technical asks, long reflective: variance and snippet guidance', () => {
    const p = inferVibeProfile(TECH_SHORT_REFLECTIVE_LONG);
    const tech = p.topicBrevity?.find((b) => b.topic === 'technical');
    const refl = p.topicBrevity?.find((b) => b.topic === 'reflective');
    expect(tech?.sampleCount).toBe(3);
    expect(tech?.avgWordsPerMessage).toBe(6.33);
    expect(refl?.sampleCount).toBe(3);
    expect(refl?.avgWordsPerMessage).toBe(26.33);
    expect(p.brevityVariance).toBeGreaterThanOrEqual(0.35);
    expect(p.brevityVariance).toBeLessThanOrEqual(1);
    expect(vibePromptSnippet(p)).toContain('brief on technical asks, fuller on reflective topics');
  });

  it('inverse pattern: fuller on technical asks, briefer reflective', () => {
    const p = inferVibeProfile(TECH_LONG_REFLECTIVE_SHORT);
    const tech = p.topicBrevity?.find((b) => b.topic === 'technical');
    const refl = p.topicBrevity?.find((b) => b.topic === 'reflective');
    expect(tech?.avgWordsPerMessage).toBe(24);
    expect(refl?.avgWordsPerMessage).toBe(8);
    expect(p.brevityVariance).toBeGreaterThanOrEqual(0.35);
    expect(vibePromptSnippet(p)).toContain('fuller on technical asks, briefer on reflective topics');
  });

  it('one sample per bucket is not enough: variance 0 and no topic phrase', () => {
    const p = inferVibeProfile([TECH_SHORT_REFLECTIVE_LONG[0], TECH_SHORT_REFLECTIVE_LONG[3]]);
    expect(p.topicBrevity?.find((b) => b.topic === 'technical')?.sampleCount).toBe(1);
    expect(p.topicBrevity?.find((b) => b.topic === 'reflective')?.sampleCount).toBe(1);
    expect(p.brevityVariance).toBe(0);
    const s = vibePromptSnippet(p);
    expect(s).toContain("Mirror the user's:");
    expect(s).not.toContain('brief on technical');
    expect(s).not.toContain('fuller on technical');
  });

  it('single-topic samples expose one bucket and zero variance', () => {
    const p = inferVibeProfile(ENGINEER);
    expect(p.topicBrevity).toEqual([{ topic: 'technical', sampleCount: 5, avgWordsPerMessage: 6.6 }]);
    expect(p.brevityVariance).toBe(0);
    const s = vibePromptSnippet(p);
    expect(s).not.toContain('brief on technical');
    expect(s).not.toContain('fuller on technical');
  });
});

describe('v2 confidence calibration edge cases', () => {
  it('one short sample: low confidence and no snippet (scores stay raw measurements)', () => {
    const p = inferVibeProfile(['hi']);
    expect(p.confidence).toBeLessThan(0.12);
    expect(vibePromptSnippet(p)).toBe('');
    expect(p.brevity).toBe(0.97);
    expect(p.labels.brevity).toBe('very high');
    expect(p.formality).toBe(0);
  });

  it('one emoji-only sample: low confidence, no snippet, no crash', () => {
    const p = inferVibeProfile(['😂😂😂']);
    expect(p.confidence).toBeLessThan(0.12);
    expect(vibePromptSnippet(p)).toBe('');
    expect(p.emojiTolerance).toBe(1);
    expect(p.brevity).toBeGreaterThanOrEqual(0.9);
  });

  it('tiny emoji-only evidence stays below the snippet threshold (scores preserved)', () => {
    const p = inferVibeProfile(['😂😂😂', '🎉🎉']);
    expect(p.stats.emojiCount).toBe(5);
    expect(p.confidence).toBeLessThan(0.12);
    expect(vibePromptSnippet(p)).toBe('');
    expect(p.emojiTolerance).toBe(1);
    expect(p.brevity).toBeGreaterThanOrEqual(0.9);
    expect(p.humor).toBeGreaterThanOrEqual(0.6);
  });

  it('repeated emoji-only samples earn a snippet again', () => {
    const p = inferVibeProfile(Array(6).fill('😂😂😂😂'));
    expect(p.confidence).toBeGreaterThanOrEqual(0.12);
    expect(vibePromptSnippet(p)).toContain('emoji welcome');
  });

  it('all-caps shouting is not technical depth and not formal', () => {
    const caps = inferVibeProfile(Array(4).fill(CAPS_NONTECH));
    const mixed = inferVibeProfile(Array(4).fill(MIXEDCASE_NONTECH));
    expect(caps.stats.uppercaseRatio).toBeGreaterThanOrEqual(0.8);
    expect(mixed.stats.uppercaseRatio).toBe(0);
    expect(caps.technicalDepth).toBe(0);
    expect(caps.formality).toBeLessThanOrEqual(0.8);
    expect(caps.formality).toBeLessThan(mixed.formality - 0.15);
    expect(vibePromptSnippet(caps)).not.toContain('technical depth');
  });

  it('genuinely technical all-caps still scores technical via the lexicon', () => {
    const p = inferVibeProfile(Array(4).fill('FIX THE API BUG AND DEPLOY THE PATCH NOW'));
    expect(p.stats.uppercaseRatio).toBe(1);
    expect(p.technicalDepth).toBeGreaterThanOrEqual(0.8);
  });

  it('one very long sample: truncated safely, confidence kept, snippet withheld', () => {
    const p = inferVibeProfile(['word '.repeat(50000)]);
    expect(p.stats.truncatedSampleCount).toBe(1);
    expect(p.stats.wordCount).toBe(4000);
    expect(p.confidence).toBeGreaterThan(0.5);
    expect(vibePromptSnippet(p)).toBe('');
    expect(p.brevity).toBe(0.05);
  });

  it('very long Hinglish sample under a small char cap stays bounded', () => {
    const p = inferVibeProfile(['mujhe ye bug fix kar do please '.repeat(5000)], { maxSampleChars: 1000 });
    expect(p.stats.truncatedSampleCount).toBe(1);
    expect(p.stats.wordCount).toBe(226);
    expect(p.stats.wordCount).toBeGreaterThan(0);
    expect(vibePromptSnippet(p)).toBe('');
  });

  it('unicode/CJK and mixed-language thin evidence never crash', () => {
    const cjk = inferVibeProfile([
      'こんにちは、ありがとう！これはテストです。',
      '你好，这是一个中文测试消息。谢谢！',
    ]);
    expect(cjk.codeSwitching).toBe(true);
    expect(cjk.scripts).toContain('Han');
    expect(cjk.scripts).toContain('Hiragana');
    expect(cjk.stats.wordCount).toBe(32);
    expect(cjk.confidence).toBeGreaterThan(0.1);
    expect(vibePromptSnippet(cjk)).toContain('mixing languages/scripts');

    const thin = inferVibeProfile([DEVANAGARI_MIX[0]]);
    expect(thin.confidence).toBeLessThan(0.12);
    expect(vibePromptSnippet(thin)).toBe('');
  });
});

describe('v2 backward compatibility and merging', () => {
  it('empty profile carries neutral v2 defaults and no snippet', () => {
    const e = createEmptyVibeProfile();
    expect(e.romanHindiRatio).toBe(0);
    expect(e.codeSwitchingRatio).toBe(0);
    expect(e.questionsPerSample).toBe(0);
    expect(e.imperativePerSample).toBe(0);
    expect(e.questionStyle).toBe('balanced');
    expect(e.topicBrevity).toEqual([]);
    expect(e.brevityVariance).toBe(0);
    expect(e.stats.romanHindiRatio).toBe(0);
    expect(e.stats.questionsPerSample).toBe(0);
    expect(e.stats.uppercaseRatio).toBe(0);
    expect(vibePromptSnippet(EMPTY_VIBE_PROFILE)).toBe('');
  });

  it('merge carries Hinglish and question style through', () => {
    const m = mergeVibeProfiles(inferVibeProfile(HINGLISH), inferVibeProfile(QUESTION_HEAVY));
    expect(m.stats.hinglishSampleCount).toBe(4);
    expect(m.romanHindiRatio).toBeGreaterThan(0.2);
    expect(m.questionsPerSample).toBeGreaterThanOrEqual(0.75);
    expect(m.questionStyle).toBe('question-heavy');
    expect(m.topicBrevity?.find((b) => b.topic === 'technical')?.sampleCount).toBe(3);
    expect(m.topicBrevity?.find((b) => b.topic === 'other')?.sampleCount).toBe(3);
    expect(vibePromptSnippet(m)).toContain('Roman Hindi');
  });

  it('merging with the empty profile preserves v2 fields', () => {
    const h = inferVibeProfile(HINGLISH);
    const m = mergeVibeProfiles(createEmptyVibeProfile(), h);
    expect(m.romanHindiRatio).toBe(h.romanHindiRatio);
    expect(m.stats.hinglishSampleCount).toBe(4);
    expect(m.topicBrevity).toEqual(h.topicBrevity);
    expect(vibePromptSnippet(m)).toContain('Roman Hindi');
  });

  it('a legacy profile missing every v2 field still snippets sanely', () => {
    const raw = JSON.parse(JSON.stringify(createEmptyVibeProfile())) as {
      [k: string]: unknown;
      stats: { [k: string]: unknown };
    };
    for (const k of ['romanHindiRatio', 'codeSwitchingRatio', 'questionsPerSample', 'imperativePerSample', 'questionStyle', 'topicBrevity', 'brevityVariance']) {
      delete raw[k];
    }
    for (const k of ['questionsPerSample', 'imperativePerSample', 'uppercaseRatio', 'romanHindiTokenCount', 'romanHindiRatio', 'hinglishSampleCount', 'codeSwitchingRatio']) {
      delete raw.stats[k];
    }
    Object.assign(raw, {
      formality: 0.9, brevity: 0.9, humor: 0.1, directness: 0.9,
      emojiTolerance: 0.1, technicalDepth: 0.9, confidence: 0.9, sampleCount: 9,
    });
    const s = vibePromptSnippet(raw as unknown as VibeProfile);
    expect(s.startsWith("Mirror the user's:")).toBe(true);
    expect(words(s)).toBeLessThanOrEqual(120);
    expect(s).not.toContain('Roman Hindi');
    expect(s).not.toContain('question-led');
    expect(s).not.toContain('brief on technical');
  });

  it('is deterministic for the new signals', () => {
    expect(inferVibeProfile(HINGLISH)).toEqual(inferVibeProfile(HINGLISH));
    expect(inferVibeProfile(TECH_SHORT_REFLECTIVE_LONG)).toEqual(inferVibeProfile(TECH_SHORT_REFLECTIVE_LONG));
  });
});

describe('v2 boundedness across all edge datasets', () => {
  it('every score and ratio stays in [0,1]; snippet stays within 120 words', () => {
    const datasets: string[][] = [
      HINGLISH, ENGINEER, QUESTION_HEAVY, COMMAND_HEAVY, DECLARATIVE,
      TECH_SHORT_REFLECTIVE_LONG, TECH_LONG_REFLECTIVE_SHORT, DEVANAGARI_MIX,
      ['hi'], ['😂😂😂'], ['😂😂😂', '🎉🎉'],
      Array(4).fill(CAPS_NONTECH),
      ['word '.repeat(50000)],
      ['こんにちは、ありがとう！これはテストです。', '你好，这是一个中文测试消息。谢谢！'],
      [DEVANAGARI_MIX[0]],
    ];
    for (const samples of datasets) {
      const p = inferVibeProfile(samples);
      for (const v of [p.formality, p.brevity, p.humor, p.humour, p.directness, p.emojiTolerance, p.technicalDepth, p.confidence, p.romanHindiRatio ?? -1, p.codeSwitchingRatio ?? -1, p.brevityVariance ?? -1, p.stats.romanHindiRatio, p.stats.codeSwitchingRatio, p.stats.uppercaseRatio]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      expect(words(vibePromptSnippet(p))).toBeLessThanOrEqual(120);
    }
  });
});
