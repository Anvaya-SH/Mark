import { afterEach, describe, expect, it } from 'vitest';
import {
  VIBE_MIN_CONFIDENCE,
  dedupeVibeSignals,
  extractVibeSignals,
  vibeSignalsPromptSnippet,
  type VibeSignal,
  type VibeSourceMemory,
} from '../server/memoryVibe.ts';
import { clearRegisteredRedactions, registerRedactedSecret } from '../server/dlp.ts';

function mem(id: string, content: string, extra: Partial<VibeSourceMemory> = {}): VibeSourceMemory {
  return { id, content, status: 'accepted', ...extra };
}

function byKey(signals: VibeSignal[], kind: string, key: string): VibeSignal | undefined {
  return signals.find((s) => s.kind === kind && s.key === key);
}

afterEach(() => {
  clearRegisteredRedactions();
});

describe('extractVibeSignals: pet peeves', () => {
  it('extracts robotic and "sir" pet peeves with evidence citing the source memory id', () => {
    const signals = extractVibeSignals([
      mem('m1', 'User said: don\'t be robotic and don\'t call me sir.'),
    ]);
    const robotic = byKey(signals, 'pet-peeve', 'no-robotic');
    const noSir = byKey(signals, 'pet-peeve', 'addressing:no-sir');
    expect(robotic?.confidence).toBeGreaterThanOrEqual(0.85);
    expect(noSir?.confidence).toBeGreaterThanOrEqual(0.88);
    expect(robotic?.sourceIds).toEqual(['m1']);
    expect(robotic?.evidence[0].sourceId).toBe('m1');
    expect(robotic?.evidence[0].excerpt.toLowerCase()).toContain('robotic');
    expect(noSir?.evidence[0].excerpt.toLowerCase()).toContain('sir');
    // Negative sir instruction must not also produce the positive honorific signal.
    expect(byKey(signals, 'communication', 'addressing:sir')).toBeUndefined();
  });

  it('reads the robotic "sir" phrasing formulation', () => {
    const signals = extractVibeSignals([
      mem('m9', 'No robotic "sir" phrasing. Keep chat bubbles to 1-3 crisp sentences.'),
    ]);
    expect(byKey(signals, 'pet-peeve', 'no-robotic')).toBeDefined();
    expect(byKey(signals, 'pet-peeve', 'addressing:no-sir')).toBeDefined();
    expect(byKey(signals, 'response-length', 'concise')).toBeDefined();
  });

  it('keeps a positive sir preference distinct from the pet peeve', () => {
    const signals = extractVibeSignals([mem('m2', 'Call me sir when you reply.')]);
    expect(byKey(signals, 'communication', 'addressing:sir')?.sourceIds).toEqual(['m2']);
    expect(byKey(signals, 'pet-peeve', 'addressing:no-sir')).toBeUndefined();
  });
});

describe('extractVibeSignals: response length, language, planning', () => {
  it('extracts concise and detailed as distinct signals', () => {
    const signals = extractVibeSignals([
      mem('short1', 'User prefers brief, crisp replies. Keep it short.'),
      mem('deep1', 'User wants detailed, thorough answers.'),
    ]);
    expect(byKey(signals, 'response-length', 'concise')?.sourceIds).toEqual(['short1']);
    expect(byKey(signals, 'response-length', 'detailed')?.sourceIds).toEqual(['deep1']);
  });

  it('extracts Hinglish as a language preference', () => {
    const signals = extractVibeSignals([
      mem('lang1', 'User prefers Hinglish replies (Hindi-English mix).'),
    ]);
    const hinglish = byKey(signals, 'language', 'hinglish');
    expect(hinglish).toBeDefined();
    expect(hinglish?.confidence).toBeGreaterThanOrEqual(0.8);
    expect(hinglish?.evidence[0].sourceId).toBe('lang1');
  });

  it('does not turn a no-Hinglish instruction into a Hinglish preference', () => {
    const signals = extractVibeSignals([mem('lang2', 'Don\'t use Hinglish, English only please.')]);
    expect(byKey(signals, 'language', 'hinglish')?.statement).toBeUndefined();
    expect(signals.some((s) => s.key === 'hinglish')).toBe(false);
    expect(byKey(signals, 'language', 'english-only')).toBeDefined();
  });

  it('extracts plan-first and act-first planning styles', () => {
    const signals = extractVibeSignals([
      mem('plan1', 'Show me the plan first before you start building.'),
      mem('plan2', 'Just do it, no need to ask me first.'),
    ]);
    expect(byKey(signals, 'planning', 'plan-first')?.sourceIds).toEqual(['plan1']);
    expect(byKey(signals, 'planning', 'act-first')?.sourceIds).toEqual(['plan2']);
  });

  it('extracts conversation precis objects, citing the conversation id', () => {
    const signals = extractVibeSignals([
      {
        conversationId: 'conv-9',
        title: 'Trip planning',
        summary: 'User wants a step-by-step plan first.',
        bullets: ['Don\'t call me sir; keep replies brief.', 'Prefers Hinglish.'],
        topics: [],
        entities: [],
        openThreads: [],
        messageCount: 12,
        updatedAt: '2026-12-01',
      } as VibeSourceMemory,
    ]);
    expect(byKey(signals, 'planning', 'plan-first')?.sourceIds).toEqual(['conv-9']);
    expect(byKey(signals, 'pet-peeve', 'addressing:no-sir')?.sourceIds).toEqual(['conv-9']);
    expect(byKey(signals, 'response-length', 'concise')?.sourceIds).toEqual(['conv-9']);
    expect(byKey(signals, 'language', 'hinglish')?.sourceIds).toEqual(['conv-9']);
  });

  it('falls back to a generic tone signal for novel phrasing, without duplicating specific tone rules', () => {
    const signals = extractVibeSignals([
      mem('t1', 'User prefers a sardonic tone.'),
      mem('t2', 'User prefers a casual tone.'),
    ]);
    expect(byKey(signals, 'communication', 'tone:sardonic')?.confidence).toBeGreaterThanOrEqual(0.7);
    expect(byKey(signals, 'communication', 'tone:casual-warm')).toBeDefined();
    expect(byKey(signals, 'communication', 'tone:casual')).toBeUndefined();
  });
});

describe('extractVibeSignals: dedupe', () => {
  it('collapses paraphrased duplicates from distinct sources into one corroborated signal', () => {
    const signals = extractVibeSignals([
      mem('d1', 'Prefers brief replies.'),
      mem('d2', 'User likes concise answers, keep them short.'),
      mem('d3', 'Asked for short, crisp answers with no rambling.'),
    ]);
    const concise = byKey(signals, 'response-length', 'concise');
    expect(signals.filter((s) => s.key === 'concise')).toHaveLength(1);
    expect(concise?.occurrences).toBe(3);
    expect(concise?.sourceIds).toEqual(expect.arrayContaining(['d1', 'd2', 'd3']));
    expect(concise?.evidence).toHaveLength(3);
    // Corroboration boost: 0.03 per extra distinct source over the max emission.
    expect(concise?.confidence).toBeGreaterThan(0.88);
    expect(concise?.confidence).toBeLessThanOrEqual(0.97);
  });

  it('dedupeVibeSignals merges evidence, is sorted deterministically, and is idempotent', () => {
    const a: VibeSignal = {
      kind: 'response-length', key: 'concise', statement: 'Keep replies brief and crisp.',
      confidence: 0.8, evidence: [{ sourceId: 'x1', excerpt: 'prefers brief replies', confidence: 0.8 }],
      sourceIds: ['x1'], occurrences: 1,
    };
    const b: VibeSignal = {
      ...a, confidence: 0.9,
      evidence: [{ sourceId: 'x2', excerpt: 'likes concise answers', confidence: 0.9 }],
      sourceIds: ['x2'],
    };
    const once = dedupeVibeSignals([a, b, a]);
    expect(once).toHaveLength(1);
    expect(once[0].confidence).toBe(0.9);
    expect(once[0].sourceIds).toEqual(expect.arrayContaining(['x1', 'x2']));
    expect(once[0].occurrences).toBe(2);
    expect(dedupeVibeSignals(once)).toEqual(once);
  });

  it('dedupeVibeSignals folds near-identical paraphrase statements in the same kind', () => {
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
    expect(signals[0].sourceIds).toEqual(expect.arrayContaining(['p1', 'p2']));
  });
});

describe('extractVibeSignals: confidence and status filtering', () => {
  it('filters out signals backed only by a low-confidence memory', () => {
    const signals = extractVibeSignals([
      mem('low1', 'User prefers brief replies.', { confidence: 0.3 }),
    ]);
    expect(signals).toEqual([]);
    expect(VIBE_MIN_CONFIDENCE).toBe(0.6);
  });

  it('filters hedged, non-committal mentions', () => {
    const signals = extractVibeSignals([
      mem('hedge1', 'Maybe the user might like Hinglish someday.'),
    ]);
    expect(signals).toEqual([]);
  });

  it('ignores rejected and pending memories unless pending is explicitly included', () => {
    const rejected = mem('r1', 'Prefers brief replies.', { status: 'rejected' });
    const pending = mem('p1', 'Prefers brief replies.', { status: 'pending' });
    expect(extractVibeSignals([rejected, pending])).toEqual([]);
    const withPending = extractVibeSignals([pending], { includePending: true });
    expect(byKey(withPending, 'response-length', 'concise')?.sourceIds).toEqual(['p1']);
  });

  it('returns no signals for empty input', () => {
    expect(extractVibeSignals([])).toEqual([]);
    expect(extractVibeSignals([mem('e1', '   '), mem('e2', 'Ate lunch today.')])).toEqual([]);
  });
});

describe('extractVibeSignals: sensitive data never leaks', () => {
  it('blocks password/api-key/token lines while keeping safe neighbouring vibe text', () => {
    const signals = extractVibeSignals([
      mem('s1', 'Don\'t be robotic. My password is swordfish-99 and api_key sk-leakedvalue123456.'),
    ]);
    const serialized = JSON.stringify(signals);
    expect(serialized).not.toContain('swordfish');
    expect(serialized).not.toContain('sk-leakedvalue');
    expect(serialized).not.toContain('password');
    expect(byKey(signals, 'pet-peeve', 'no-robotic')).toBeDefined();
  });

  it('blocks known tokens, registered vault secrets, and private-key material', () => {
    const ghToken = 'ghp_' + 'A'.repeat(30);
    const vaultSecret = 'vault-credential-value-unique';
    registerRedactedSecret(vaultSecret);
    const signals = extractVibeSignals([
      mem('s2', 'User prefers brief replies. Token: ' + ghToken),
      mem('s3', 'User prefers brief replies, ' + vaultSecret),
      mem('s4', '-----BEGIN PRIVATE KEY-----\nkey-material-here\n-----END PRIVATE KEY-----\nDon\'t be robotic.'),
    ]);
    const serialized = JSON.stringify(signals);
    expect(serialized).not.toContain(ghToken);
    expect(serialized).not.toContain(vaultSecret);
    expect(serialized).not.toContain('key-material-here');
    expect(serialized).not.toContain('PRIVATE KEY');
    const snippet = vibeSignalsPromptSnippet(signals);
    expect(snippet).not.toContain(ghToken);
    expect(snippet).not.toContain(vaultSecret);
    expect(snippet).not.toContain('key-material-here');
  });

  it('redacts email addresses and phone numbers from evidence excerpts', () => {
    const signals = extractVibeSignals([
      mem('s5', 'Prefers brief replies, email me at user@example.com or call 98765 43210.'),
    ]);
    const serialized = JSON.stringify(signals);
    expect(serialized).not.toContain('user@example.com');
    expect(serialized).not.toContain('98765');
    expect(byKey(signals, 'response-length', 'concise')).toBeDefined();
  });

  it('drops hand-built signals whose statement or excerpt carries sensitive text', () => {
    const dirty: VibeSignal = {
      kind: 'communication', key: 'tone:casual-warm', statement: 'password: swordfish-99 style',
      confidence: 0.95, evidence: [{ sourceId: 'evil', excerpt: 'prefers casual tone password swordfish-99', confidence: 0.95 }],
      sourceIds: ['evil'], occurrences: 1,
    };
    expect(dedupeVibeSignals([dirty])).toEqual([]);
    expect(vibeSignalsPromptSnippet([dirty])).toBe('');
  });
});

describe('vibeSignalsPromptSnippet', () => {
  it('renders a bounded, grouped prompt block and is empty for no signals', () => {
    expect(vibeSignalsPromptSnippet([])).toBe('');
    const signals = extractVibeSignals([
      mem('v1', 'Don\'t be robotic and don\'t call me sir. Prefers brief replies and Hinglish. Show the plan first.'),
    ]);
    const snippet = vibeSignalsPromptSnippet(signals);
    expect(snippet).toContain('## User vibe');
    expect(snippet).toContain('Pet peeve: Avoid robotic');
    expect(snippet).toContain('Response length: Keep replies brief');
    expect(snippet).toContain('Language: Hinglish');
    expect(snippet).toContain('Planning: Show the plan');
    // Pet peeves lead the block.
    expect(snippet.indexOf('Pet peeve')).toBeLessThan(snippet.indexOf('Planning'));
    expect(snippet.length).toBeLessThanOrEqual(1200);
  });

  it('optionally cites source memory ids and respects maxChars / maxSignals', () => {
    const signals = extractVibeSignals([
      mem('v2', 'Don\'t be robotic. Prefers brief replies. Prefers Hinglish. Show the plan first.'),
    ]);
    const cited = vibeSignalsPromptSnippet(signals, { includeEvidenceIds: true });
    expect(cited).toContain('[mem: v2]');
    const tiny = vibeSignalsPromptSnippet(signals, { maxChars: 140 });
    expect(tiny.length).toBeLessThanOrEqual(140);
    const one = vibeSignalsPromptSnippet(signals, { maxSignals: 1 });
    expect(one.split('\n')).toHaveLength(2);
  });

  it('filters below-threshold signals handed directly to the snippet', () => {
    const weak: VibeSignal = {
      kind: 'planning', key: 'plan-first', statement: 'Show the plan or outline before acting.',
      confidence: 0.4, evidence: [{ sourceId: 'w1', excerpt: 'plan first maybe', confidence: 0.4 }],
      sourceIds: ['w1'], occurrences: 1,
    };
    expect(vibeSignalsPromptSnippet([weak])).toBe('');
    expect(vibeSignalsPromptSnippet([weak], { minConfidence: 0.3 })).toContain('Show the plan');
  });
});