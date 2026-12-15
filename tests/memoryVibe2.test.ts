import { describe, expect, it } from 'vitest';
import {
  VIBE_SINGLE_SOURCE_MAX_CONFIDENCE,
  dedupeVibeSignals,
  extractVibeSignals,
  vibeSignalsPromptSnippet,
  type VibeSignal,
  type VibeSourceMemory,
} from '../server/memoryVibe.ts';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const RECENT = '2026-12-10T12:00:00.000Z';
const STALE = '2024-06-01T12:00:00.000Z';

function mem(id: string, content: string, extra: Partial<VibeSourceMemory> = {}): VibeSourceMemory {
  return { id, content, status: 'accepted', ...extra };
}

function byKey(signals: VibeSignal[], kind: string, key: string): VibeSignal | undefined {
  return signals.find((s) => s.kind === kind && s.key === key);
}

describe('v2 staleness decay', () => {
  it('recent brief preference outweighs an otherwise identical stale one', () => {
    const recent = extractVibeSignals([mem('r1', 'Prefers brief replies.', { createdAt: RECENT })], { now: NOW });
    const staleLow = extractVibeSignals([mem('o1', 'Prefers brief replies.', { createdAt: STALE })], { now: NOW, minConfidence: 0.1 });
    const recentSig = byKey(recent, 'response-length', 'concise');
    const staleSig = byKey(staleLow, 'response-length', 'concise');
    expect(recentSig).toBeDefined();
    expect(recentSig!.confidence).toBeGreaterThanOrEqual(0.8);
    expect(staleSig).toBeDefined();
    expect(staleSig!.confidence).toBeGreaterThan(0.3);
    expect(staleSig!.confidence).toBeLessThan(recentSig!.confidence - 0.25);
    // Stale single evidence drops out entirely at the default bar.
    expect(extractVibeSignals([mem('o1', 'Prefers brief replies.', { createdAt: STALE })], { now: NOW })).toEqual([]);
  });

  it('absent and invalid timestamps are neutral: no crash, same confidence, kept', () => {
    const absent = byKey(extractVibeSignals([mem('a1', 'Prefers brief replies.')], { now: NOW }), 'response-length', 'concise');
    const invalid = byKey(
      extractVibeSignals([mem('a2', 'Prefers brief replies.', { createdAt: 'not-a-date' })], { now: NOW }),
      'response-length', 'concise',
    );
    expect(absent).toBeDefined();
    expect(invalid).toBeDefined();
    expect(invalid!.confidence).toBe(absent!.confidence);
  });

  it('a recent updatedAt rescues an old createdAt (newest timestamp wins)', () => {
    const signals = extractVibeSignals(
      [mem('u1', 'Prefers brief replies.', { createdAt: '2022-01-01T12:00:00.000Z', updatedAt: RECENT })],
      { now: NOW },
    );
    expect(byKey(signals, 'response-length', 'concise')?.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it('stale corroboration cannot resurrect an old preference; one recent source can', () => {
    const staleOnly = extractVibeSignals([
      mem('o1', 'Prefers brief replies.', { createdAt: STALE }),
      mem('o2', 'Prefers brief replies.', { createdAt: STALE }),
      mem('o3', 'Prefers brief replies.', { createdAt: STALE }),
    ], { now: NOW });
    expect(staleOnly).toEqual([]);

    const mixed = extractVibeSignals([
      mem('o1', 'Prefers brief replies.', { createdAt: STALE }),
      mem('o2', 'Prefers brief replies.', { createdAt: STALE }),
      mem('n1', 'Prefers brief replies.', { createdAt: RECENT }),
    ], { now: NOW });
    const sig = byKey(mixed, 'response-length', 'concise');
    expect(sig?.occurrences).toBe(3);
    expect(sig?.confidence).toBeGreaterThanOrEqual(0.8);
    expect(sig?.latestSeenAt).toBe(RECENT);
  });
});

describe('v2 temporary-context guardrail', () => {
  it('mood-of-the-day disclosure never permanent-ises a brief-reply preference', () => {
    const source = mem('t1', 'Feeling terrible today, keep replies brief.');
    expect(extractVibeSignals([source], { now: NOW })).toEqual([]);
    const low = extractVibeSignals([source], { now: NOW, minConfidence: 0.1 });
    const sig = byKey(low, 'response-length', 'concise');
    expect(sig).toBeDefined();
    expect(sig!.ephemeral).toBe(true);
    expect(sig!.confidence).toBeLessThan(0.5);
    expect(sig!.evidence[0].sourceId).toBe('t1');
    expect(sig!.evidence[0].ephemeral).toBe(true);
    // Excluded from the permanent snippet even at a lowered threshold.
    expect(vibeSignalsPromptSnippet(low, { minConfidence: 0.1 })).toBe('');
  });

  it('one-off venting, health distress and finance distress lines are ephemeral', () => {
    const lines = [
      'Ugh, venting here, I am so frustrated today, keep replies brief.',
      'I have been in hospital and cannot sleep, so keep replies brief.',
      'I lost my job today and cannot afford rent, keep replies brief.',
      'My therapist said today to keep replies brief.',
    ];
    for (const [i, line] of lines.entries()) {
      const signals = extractVibeSignals([mem('tmp' + i, line)], { now: NOW });
      expect(signals, line).toEqual([]);
      const low = extractVibeSignals([mem('tmp' + i, line)], { now: NOW, minConfidence: 0.1 });
      expect(byKey(low, 'response-length', 'concise')?.ephemeral, line).toBe(true);
    }
  });

  it('a durable emission of the same signal clears the temporary flag', () => {
    const signals = extractVibeSignals([
      mem('t1', 'Feeling terrible today, keep replies brief.'),
      mem('d1', 'Prefers brief replies.'),
    ], { now: NOW });
    const sig = byKey(signals, 'response-length', 'concise');
    expect(sig?.occurrences).toBe(2);
    expect(sig?.ephemeral).toBeUndefined();
    expect(vibeSignalsPromptSnippet(signals)).toContain('Keep replies brief');
  });

  it('sources tagged temporary are treated as temporary context', () => {
    const source = mem('tag1', 'Prefers brief replies.', { tags: ['temporary'] });
    expect(extractVibeSignals([source], { now: NOW })).toEqual([]);
    const low = extractVibeSignals([source], { now: NOW, minConfidence: 0.1 });
    expect(byKey(low, 'response-length', 'concise')?.ephemeral).toBe(true);
  });
});

describe('v2 single-source confidence calibration', () => {
  it('one memory alone stays at or below the single-source cap', () => {
    const single = byKey(extractVibeSignals([mem('s1', "Don't call me sir.")], { now: NOW }), 'pet-peeve', 'addressing:no-sir');
    expect(single).toBeDefined();
    expect(single!.confidence).toBeLessThanOrEqual(VIBE_SINGLE_SOURCE_MAX_CONFIDENCE);
    expect(single!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(VIBE_SINGLE_SOURCE_MAX_CONFIDENCE).toBeLessThan(0.97);
  });

  it('corroboration from distinct sources is what raises confidence past the cap', () => {
    const single = byKey(extractVibeSignals([mem('s1', "Don't call me sir.")], { now: NOW }), 'pet-peeve', 'addressing:no-sir');
    const triple = byKey(extractVibeSignals([
      mem('s1', "Don't call me sir."),
      mem('s2', "Don't call me sir."),
      mem('s3', "Don't call me sir."),
    ], { now: NOW }), 'pet-peeve', 'addressing:no-sir');
    expect(triple?.occurrences).toBe(3);
    expect(triple!.confidence).toBeGreaterThan(single!.confidence);
    expect(triple!.confidence).toBeLessThanOrEqual(0.97);
  });

  it('hand-built single-source signals are capped by dedupe', () => {
    const sig: VibeSignal = {
      kind: 'communication', key: 'tone:casual-warm', statement: 'Use a casual, warm, natural tone.',
      confidence: 0.97, evidence: [{ sourceId: 'h1', excerpt: 'prefers casual warm tone', confidence: 0.97 }],
      sourceIds: ['h1'], occurrences: 1,
    };
    const deduped = dedupeVibeSignals([sig]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0].confidence).toBeLessThanOrEqual(VIBE_SINGLE_SOURCE_MAX_CONFIDENCE);
  });
});

describe('v2 negation conflicts (false-merge / false-split hunt)', () => {
  it("'I hate long replies' vs 'I love long replies' map to opposites and contest, not merge", () => {
    const hate = extractVibeSignals([mem('h1', 'I hate long replies.')], { now: NOW });
    const love = extractVibeSignals([mem('l1', 'I love long replies.')], { now: NOW });
    expect(byKey(hate, 'response-length', 'concise')).toBeDefined();
    expect(byKey(hate, 'response-length', 'concise')?.contested).toBeFalsy();
    expect(byKey(love, 'response-length', 'detailed')).toBeDefined();
    expect(vibeSignalsPromptSnippet(hate)).toContain('Keep replies brief');
    expect(vibeSignalsPromptSnippet(love)).toContain('Give detailed');

    const both = extractVibeSignals([
      mem('h1', 'I hate long replies.'),
      mem('l1', 'I love long replies.'),
    ], { now: NOW });
    expect(byKey(both, 'response-length', 'concise')?.contested).toBe(true);
    expect(byKey(both, 'response-length', 'detailed')?.contested).toBe(true);
    // Contested opposites never co-render in the prompt.
    expect(vibeSignalsPromptSnippet(both)).toBe('');
  });

  it("negated brief preference does not emit concise ('don't like brief replies, give detailed')", () => {
    const signals = extractVibeSignals([mem('n1', "I don't like brief replies, give detailed answers.")], { now: NOW });
    expect(byKey(signals, 'response-length', 'concise')).toBeUndefined();
    const detailed = byKey(signals, 'response-length', 'detailed');
    expect(detailed).toBeDefined();
    expect(detailed?.contested).toBeFalsy();
  });

  it('plan-first vs act-first surface as contested and leave the snippet', () => {
    const signals = extractVibeSignals([
      mem('p1', 'Show me the plan first before you start building.'),
      mem('p2', 'Just do it, no need to ask me first.'),
    ], { now: NOW });
    expect(byKey(signals, 'planning', 'plan-first')?.contested).toBe(true);
    expect(byKey(signals, 'planning', 'act-first')?.contested).toBe(true);
    expect(vibeSignalsPromptSnippet(signals)).toBe('');
  });

  it('negated near-paraphrases never fold together in dedupe', () => {
    const signals = dedupeVibeSignals([
      {
        kind: 'communication', key: 'tone:casual-warm', statement: 'Use a casual, warm, natural tone.',
        confidence: 0.9, evidence: [{ sourceId: 'p1', excerpt: 'prefers casual warm tone', confidence: 0.9 }],
        sourceIds: ['p1'], occurrences: 1,
      },
      {
        kind: 'communication', key: 'tone:avoid-casual', statement: 'Do not use a casual warm natural tone.',
        confidence: 0.85, evidence: [{ sourceId: 'p2', excerpt: 'does not want a casual warm tone', confidence: 0.85 }],
        sourceIds: ['p2'], occurrences: 1,
      },
    ]);
    expect(signals).toHaveLength(2);
  });

  it('true paraphrases with different keys still fold into one corroborated signal', () => {
    const signals = dedupeVibeSignals([
      {
        kind: 'communication', key: 'tone:casual-warm', statement: 'Use a casual, warm, natural tone.',
        confidence: 0.9, evidence: [{ sourceId: 'p1', excerpt: 'prefers casual warm tone', confidence: 0.9 }],
        sourceIds: ['p1'], occurrences: 1,
      },
      {
        kind: 'communication', key: 'tone:warm-casual', statement: 'Use a casual warm natural tone.',
        confidence: 0.85, evidence: [{ sourceId: 'p2', excerpt: 'likes a casual, warm tone', confidence: 0.85 }],
        sourceIds: ['p2'], occurrences: 1,
      },
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0].occurrences).toBe(2);
    expect(signals[0].sourceIds).toEqual(expect.arrayContaining(['p1', 'p2']));
  });
});

describe('v2 sensitive content never reaches signals or snippet', () => {
  it('secret-shaped text is stripped while a safe neighbouring preference survives', () => {
    const signals = extractVibeSignals([
      mem('s1', "Don't be robotic. My password is swordfish-99 and api_key sk-leakedvalue123456."),
    ], { now: NOW });
    const serialized = JSON.stringify(signals);
    const snippet = vibeSignalsPromptSnippet(signals);
    expect(serialized).not.toContain('swordfish');
    expect(serialized).not.toContain('sk-leakedvalue');
    expect(serialized).not.toContain('password');
    expect(snippet).not.toContain('swordfish');
    expect(snippet).not.toContain('sk-leakedvalue');
    expect(byKey(signals, 'pet-peeve', 'no-robotic')).toBeDefined();
  });

  it('a secret on a temporary-distress line yields nothing at all', () => {
    const signals = extractVibeSignals([
      mem('s2', 'Feeling awful today, api_key sk-leakedvalue123456, keep replies brief.'),
    ], { now: NOW, minConfidence: 0.05 });
    expect(signals).toEqual([]);
    expect(vibeSignalsPromptSnippet(signals, { minConfidence: 0.05 })).toBe('');
  });
});

describe('v2 paraphrase dedupe with evidence citations', () => {
  it('collapsed paraphrases keep every source id as evidence', () => {
    const signals = extractVibeSignals([
      mem('d1', 'Prefers brief replies.'),
      mem('d2', 'User likes concise answers, keep them short.'),
      mem('d3', 'Asked for short, crisp answers with no rambling.'),
    ], { now: NOW });
    const sig = byKey(signals, 'response-length', 'concise');
    expect(signals.filter((s) => s.key === 'concise')).toHaveLength(1);
    expect(sig?.occurrences).toBe(3);
    expect(sig?.evidence).toHaveLength(3);
    expect(sig?.sourceIds).toEqual(expect.arrayContaining(['d1', 'd2', 'd3']));
    const cited = vibeSignalsPromptSnippet(signals, { includeEvidenceIds: true });
    expect(cited).toContain('[mem: d1, d2, d3]');
  });
});
