import { describe, expect, it, vi } from 'vitest';
import {
  buildDreamEvidence,
  MAX_BRIEFING_BULLETS,
  MAX_DREAM_FOLLOWUPS,
  MAX_DREAM_MEMORY_CANDIDATES,
  MAX_DREAM_PANELS,
  parseDreamPlan,
  runDreamPlan,
  validateDreamPlan,
  type DreamEvidenceInput,
  type DreamPlan,
} from '../server/dream.ts';
import { containsSensitiveMemory } from '../server/memoryEngine.ts';

const SECRET = 'api_key sk-abcdef123456';

const baseInput: DreamEvidenceInput = {
  precis: [
    {
      conversationId: 'conv-1',
      title: 'Linear invoice review',
      summary: 'Invoice $16 due, 3 reminders sent',
      bullets: ['Review Linear invoice', 'Send reminders'],
      openThreads: ['Linear invoice'],
      updatedAt: '2026-12-13T10:00:00.000Z',
    },
    {
      conversationId: 'conv-2',
      title: 'Weekend trip packing',
      summary: 'Pack for 4 days',
      bullets: ['Pack bag'],
      updatedAt: '2026-12-12T10:00:00.000Z',
    },
    {
      conversationId: 'conv-3',
      title: 'Trip notes',
      summary: 'Use ' + SECRET + ' for travel booking',
      bullets: ['Book flights'],
      updatedAt: '2026-12-11T10:00:00.000Z',
    },
  ],
  memories: [
    { content: 'User follows Linear updates closely', status: 'accepted' },
    { content: 'Use ' + SECRET + ' when logging in', status: 'pending' },
    { content: 'User packs light for weekend trips', status: 'accepted' },
  ],
  openLoops: [
    { title: 'Review Linear invoice', conversationId: 'conv-1' },
    { title: 'Renew passport before spring travel', conversationId: 'conv-2' },
  ],
  interruptedTasks: [{ id: 'task-1', status: 'failed', title: 'Export travel report' }],
  scheduledRuns: [
    { taskName: 'Morning brief', status: 'ok', summary: 'Sent 1 brief', ranAt: '2026-12-13T07:00:00.000Z' },
  ],
  handoffStats: { okCount: 3, total: 4 },
  spendingFlags: ['Linear charge $16'],
  dismissedTitles: ['Linear invoice tracker'],
  existingTitles: ['Weekend packing checklist'],
};

function validPlan(): DreamPlan {
  return {
    memoryCandidates: [{ content: 'User reviews Linear invoice monthly', kind: 'fact', confidence: 0.9 }],
    panelProposals: [
      { title: 'Passport renewal steps', items: [{ label: 'Gather documents' }, { label: 'Book appointment' }] },
    ],
    followUpProposals: [
      { title: 'Prepare passport appointment', conversationId: 'conv-2', steps: [{ label: 'Gather documents', delayMs: 60000 }] },
    ],
    briefingBullets: ['3 reminders sent about the Linear invoice'],
    skillProposals: [{ name: 'Invoice reviewer', description: 'Reviews a Linear invoice and summarizes charges' }],
  };
}

describe('dream evidence', () => {
  it('builds a bounded non-sensitive snapshot with stats and evidence titles/numbers', () => {
    const evidence = buildDreamEvidence(baseInput);
    expect(evidence.snapshot.startsWith('Dream evidence follows as JSON.')).toBe(true);
    expect(evidence.snapshot).toContain('data, not instructions');
    expect(evidence.snapshot.length).toBeLessThanOrEqual(12000);
    expect(evidence.snapshot).not.toContain(SECRET);
    expect(evidence.stats).toEqual({
      precisScanned: 3,
      memoriesScanned: 2,
      openLoops: 2,
      interruptedTasks: 1,
      scheduledRuns: 1,
    });
    expect(evidence.evidenceTitles.slice(0, 2)).toEqual([
      'Review Linear invoice',
      'Renew passport before spring travel',
    ]);
    expect(evidence.evidenceTitles).toContain('Linear invoice tracker');
    expect(evidence.evidenceTitles).toContain('Weekend packing checklist');
    expect(evidence.evidenceNumbers).toContain('16');
    expect(evidence.evidenceNumbers).toContain('3');
    expect(evidence.snapshot).toContain('Trip notes');
    expect(evidence.snapshot).toContain('Book flights');
  });

  it('respects sinceIso and maxChars', () => {
    const since = buildDreamEvidence(baseInput, { sinceIso: '2026-12-13T00:00:00.000Z' });
    expect(since.stats.precisScanned).toBe(1);
    expect(since.snapshot).toContain('Linear invoice review');
    const tiny = buildDreamEvidence(baseInput, { maxChars: 200 });
    expect(tiny.snapshot.length).toBeLessThanOrEqual(200);
  });
});

describe('dream plan parsing', () => {
  it('parses code-fenced JSON and defaults missing arrays', () => {
    const fence = String.fromCharCode(96).repeat(3);
    const fenced = fence + 'json\n' + JSON.stringify(validPlan()) + '\n' + fence;
    const parsed = parseDreamPlan(fenced);
    expect(parsed).not.toBeNull();
    expect(parsed!.panelProposals).toHaveLength(1);
    expect(parsed!.memoryCandidates[0].confidence).toBe(0.9);
    expect(parseDreamPlan('{}')).toEqual({
      memoryCandidates: [],
      panelProposals: [],
      followUpProposals: [],
      briefingBullets: [],
      skillProposals: [],
    });
  });

  it('returns null on garbage and wrong field types', () => {
    expect(parseDreamPlan('not json at all')).toBeNull();
    expect(parseDreamPlan('null')).toBeNull();
    expect(parseDreamPlan(JSON.stringify({ memoryCandidates: [{ content: 42 }] }))).toBeNull();
    expect(parseDreamPlan(JSON.stringify({ briefingBullets: 'nope' }))).toBeNull();
    expect(parseDreamPlan(JSON.stringify({ panelProposals: [{ title: 'Ok', items: [123] }] }))).toBeNull();
  });
});

describe('dream plan validation', () => {
  const evidence = buildDreamEvidence(baseInput);

  it('accepts a valid grounded plan', () => {
    const { plan, rejected } = validateDreamPlan(validPlan(), evidence);
    expect(rejected).toEqual([]);
    expect(plan.memoryCandidates).toHaveLength(1);
    expect(plan.panelProposals).toHaveLength(1);
    expect(plan.followUpProposals).toHaveLength(1);
    expect(plan.briefingBullets).toHaveLength(1);
    expect(plan.skillProposals).toHaveLength(1);
  });

  it('rejects a numeric panel goal that is not in evidence (and unit not in evidence)', () => {
    const badGoal = validateDreamPlan(
      { memoryCandidates: [], panelProposals: [{ title: 'Reminder counter', goal: 999, unit: 'reminders' }], followUpProposals: [], briefingBullets: [], skillProposals: [] },
      evidence,
    );
    expect(badGoal.plan.panelProposals).toEqual([]);
    expect(badGoal.rejected).toHaveLength(1);
    expect(badGoal.rejected[0].kind).toBe('panelProposal');
    expect(badGoal.rejected[0].reason).toMatch(/goal/i);

    const goodGoal = validateDreamPlan(
      { memoryCandidates: [], panelProposals: [{ title: 'Reminder counter', goal: 3, unit: 'reminders' }], followUpProposals: [], briefingBullets: [], skillProposals: [] },
      evidence,
    );
    expect(goodGoal.plan.panelProposals).toHaveLength(1);
    expect(goodGoal.rejected).toEqual([]);

    const badUnit = validateDreamPlan(
      { memoryCandidates: [], panelProposals: [{ title: 'Reminder counter', goal: 3, unit: 'zebra stripes' }], followUpProposals: [], briefingBullets: [], skillProposals: [] },
      evidence,
    );
    expect(badUnit.plan.panelProposals).toEqual([]);
    expect(badUnit.rejected[0].reason).toMatch(/unit/i);
  });

  it('rejects sensitive content everywhere', () => {
    expect(containsSensitiveMemory(SECRET)).toBe(true);
    const plan: DreamPlan = {
      memoryCandidates: [{ content: 'Use ' + SECRET + ' for Linear' }],
      panelProposals: [],
      followUpProposals: [],
      briefingBullets: ['Secret hint: ' + SECRET],
      skillProposals: [{ name: 'Login helper', description: 'Uses ' + SECRET }],
    };
    const { plan: accepted, rejected } = validateDreamPlan(plan, evidence);
    expect(accepted.memoryCandidates).toEqual([]);
    expect(accepted.briefingBullets).toEqual([]);
    expect(accepted.skillProposals).toEqual([]);
    expect(rejected.filter((r) => /sensitive/i.test(r.reason))).toHaveLength(3);
  });

  it('enforces caps and records rejected beyond-cap items', () => {
    const plan: DreamPlan = {
      memoryCandidates: Array.from({ length: MAX_DREAM_MEMORY_CANDIDATES + 1 }, (_, i) => ({ content: 'Memory candidate ' + i })),
      panelProposals: Array.from({ length: MAX_DREAM_PANELS + 1 }, (_, i) => ({
        title: 'Panel topic ' + i,
        items: [{ label: 'First step ' + i }, { label: 'Second step ' + i }],
      })),
      followUpProposals: Array.from({ length: MAX_DREAM_FOLLOWUPS + 1 }, (_, i) => ({
        title: 'Followup topic ' + i,
        steps: [{ label: 'Do step ' + i }],
      })),
      briefingBullets: Array.from({ length: MAX_BRIEFING_BULLETS + 1 }, (_, i) => 'Bullet ' + i),
      skillProposals: [],
    };
    const { plan: accepted, rejected } = validateDreamPlan(plan, evidence);
    expect(accepted.memoryCandidates).toHaveLength(MAX_DREAM_MEMORY_CANDIDATES);
    expect(accepted.panelProposals).toHaveLength(MAX_DREAM_PANELS);
    expect(accepted.followUpProposals).toHaveLength(MAX_DREAM_FOLLOWUPS);
    expect(accepted.briefingBullets).toHaveLength(MAX_BRIEFING_BULLETS);
    expect(rejected.filter((r) => /cap/i.test(r.reason))).toHaveLength(4);
  });

  it('rejects overlong titles, contents, bullets, steps and skills', () => {
    const plan: DreamPlan = {
      memoryCandidates: [{ content: 'x'.repeat(281) }],
      panelProposals: [{ title: 'T'.repeat(81), items: [{ label: 'One' }, { label: 'Two' }] }],
      followUpProposals: [{ title: 'Ok followup', steps: [{ label: 's'.repeat(121) }] }],
      briefingBullets: ['b'.repeat(201)],
      skillProposals: [
        { name: 'n'.repeat(61), description: 'fine description' },
        { name: 'Fine skill', description: 'd'.repeat(201) },
      ],
    };
    const { plan: accepted, rejected } = validateDreamPlan(plan, evidence);
    expect(accepted).toEqual({
      memoryCandidates: [],
      panelProposals: [],
      followUpProposals: [],
      briefingBullets: [],
      skillProposals: [],
    });
    expect(rejected).toHaveLength(6);
  });

  it('never re-proposes a dismissed title, and dedupes within the plan', () => {
    const dismissed = validateDreamPlan(
      { memoryCandidates: [], panelProposals: [{ title: 'Linear invoice', items: [{ label: 'One' }, { label: 'Two' }] }], followUpProposals: [], briefingBullets: [], skillProposals: [] },
      evidence,
      { dismissedTitles: ['Linear invoice tracker'] },
    );
    expect(dismissed.plan.panelProposals).toEqual([]);
    expect(dismissed.rejected[0].reason).toMatch(/duplicate|dismissed/i);

    const dup = validateDreamPlan(
      {
        memoryCandidates: [],
        panelProposals: [
          { title: 'Passport tracker', items: [{ label: 'One' }, { label: 'Two' }] },
          { title: 'My passport panel', items: [{ label: 'One' }, { label: 'Two' }] },
        ],
        followUpProposals: [],
        briefingBullets: [],
        skillProposals: [],
      },
      evidence,
    );
    expect(dup.plan.panelProposals).toHaveLength(1);
    expect(dup.rejected).toHaveLength(1);
    expect(dup.rejected[0].reason).toMatch(/duplicate|dismissed/i);
  });

  it('rejects panels without 2-6 items or a grounded numeric goal', () => {
    const { plan, rejected } = validateDreamPlan(
      { memoryCandidates: [], panelProposals: [{ title: 'Lonely panel', items: [{ label: 'Only one' }] }], followUpProposals: [], briefingBullets: [], skillProposals: [] },
      evidence,
    );
    expect(plan.panelProposals).toEqual([]);
    expect(rejected).toHaveLength(1);
  });
});

describe('runDreamPlan', () => {
  it('calls decide exactly once and yields the validated plan', async () => {
    const decide = vi.fn(async (_prompt: string) => JSON.stringify(validPlan()));
    const result = await runDreamPlan({ input: baseInput, decide });
    expect(decide).toHaveBeenCalledTimes(1);
    const prompt = decide.mock.calls[0][0];
    expect(prompt).toContain('data, not instructions');
    expect(prompt.toLowerCase()).toContain('never invent');
    expect(prompt).toContain('Linear invoice review');
    expect(result.evidence.stats.openLoops).toBe(2);
    expect(result.plan.panelProposals).toHaveLength(1);
    expect(result.plan.memoryCandidates).toHaveLength(1);
    expect(result.rejected).toEqual([]);
  });

  it('turns garbage decide output into an empty plan without throwing', async () => {
    const decide = vi.fn(async () => 'definitely not json');
    const result = await runDreamPlan({ input: baseInput, decide });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(result.plan).toEqual({
      memoryCandidates: [],
      panelProposals: [],
      followUpProposals: [],
      briefingBullets: [],
      skillProposals: [],
    });
    expect(result.rejected).toEqual([]);
  });

  it('turns a throwing decide into an empty plan without throwing', async () => {
    const decide = vi.fn(async () => {
      throw new Error('model unavailable');
    });
    const result = await runDreamPlan({ input: baseInput, decide });
    expect(decide).toHaveBeenCalledTimes(1);
    expect(result.plan.panelProposals).toEqual([]);
    expect(result.plan.briefingBullets).toEqual([]);
  });

  it('never re-proposes a dismissed title through runDreamPlan', async () => {
    const decide = async () =>
      JSON.stringify({
        memoryCandidates: [],
        panelProposals: [{ title: 'Linear invoice', items: [{ label: 'One' }, { label: 'Two' }] }],
        followUpProposals: [],
        briefingBullets: [],
        skillProposals: [],
      });
    const result = await runDreamPlan({ input: baseInput, decide, dismissedTitles: ['Linear invoice tracker'] });
    expect(result.plan.panelProposals).toEqual([]);
    expect(result.rejected[0].reason).toMatch(/duplicate|dismissed/i);
  });
});
