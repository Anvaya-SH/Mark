import { describe, expect, it } from 'vitest';
import type { HandoffAction, SpecialtyItem } from '../shared/types.ts';
import {
  actionSignature,
  compressActions,
  considerSpecialtyCapture,
  expandActions,
  findRepeatedPatterns,
  isCompositeAction,
  signatureOfBatch,
} from '../server/specialtyLearn.ts';
import type { CompressedAction } from '../server/specialtyLearn.ts';

const navigate = (url: string): HandoffAction => ({ type: 'navigate', url });
const fill = (selector: string, value: string): HandoffAction => ({ type: 'fill', selector, value });
const click = (selector: string): HandoffAction => ({ type: 'click', selector });

const pattern: HandoffAction[] = [
  navigate('https://example.com/flights'),
  fill('#from', 'SFO'),
  click('#search'),
];
const batch: HandoffAction[] = [
  ...pattern,
  { type: 'wait', ms: 250 },
  ...pattern,
  { type: 'extract' },
];

function specialty(name: string, actions: readonly HandoffAction[]): SpecialtyItem {
  return {
    id: `spec-${name}`,
    name,
    description: '',
    steps: actions.map((a) => JSON.stringify(a)),
    createdAt: 0,
  };
}

describe('actionSignature', () => {
  it('ignores fill values, secretIds and labels', () => {
    expect(actionSignature(fill('#name', 'alice'))).toBe(actionSignature(fill('#name', 'bob')));
    expect(
      actionSignature({ type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-1' }),
    ).toBe(actionSignature({ type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-2' }));
    expect(actionSignature({ ...fill('#name', 'alice'), label: 'Your name' })).toBe(
      actionSignature(fill('#name', 'alice')),
    );
  });

  it('distinguishes locator fields', () => {
    expect(actionSignature(fill('#a', 'x'))).not.toBe(actionSignature(fill('#b', 'x')));
    expect(actionSignature({ type: 'press', key: 'Enter' })).not.toBe(
      actionSignature({ type: 'press', key: 'Escape' }),
    );
    expect(actionSignature(navigate('https://a.example'))).not.toBe(
      actionSignature(navigate('https://b.example')),
    );
    expect(actionSignature(click('#go'))).not.toBe(actionSignature(fill('#go', 'x')));
  });
});

describe('compressActions / expandActions', () => {
  it('round-trips a batch with a repeated 3-step pattern', () => {
    const before = JSON.stringify(batch);
    const compressed = compressActions(batch);
    const composites = compressed.filter(isCompositeAction);
    expect(composites).toHaveLength(2);
    for (const c of composites) {
      expect(c.composite.steps).toEqual(pattern);
      expect(c.composite.signature).toBe(signatureOfBatch(pattern));
    }
    expect(expandActions(compressed)).toEqual(batch);
    expect(JSON.stringify(batch)).toBe(before);
  });

  it('leaves a batch with no repeated pattern unchanged', () => {
    const actions: HandoffAction[] = [
      navigate('https://example.com'),
      fill('#q', 'hello'),
      click('#go'),
      { type: 'extract' },
    ];
    const compressed = compressActions(actions);
    expect(compressed).toEqual(actions);
    expect(compressed.some(isCompositeAction)).toBe(false);
    expect(compressActions([])).toEqual([]);
    expect(compressActions([click('#only')])).toEqual([click('#only')]);
  });

  it('never compresses across fill_vault_secret or pause_for_approval boundaries', () => {
    const acrossSecret: HandoffAction[] = [
      click('#a'),
      { type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-1' },
      click('#b'),
      click('#a'),
      { type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-1' },
      click('#b'),
    ];
    expect(compressActions(acrossSecret)).toEqual(acrossSecret);

    const acrossApproval: HandoffAction[] = [
      click('#a'),
      { type: 'pause_for_approval', approvalKind: 'payment_challenge' },
      click('#b'),
      click('#a'),
      { type: 'pause_for_approval', approvalKind: 'payment_challenge' },
      click('#b'),
    ];
    expect(compressActions(acrossApproval)).toEqual(acrossApproval);
    expect(findRepeatedPatterns(acrossSecret)).toEqual([]);
  });

  it('still compresses patterns on either side of a boundary, boundary verbatim', () => {
    const secret: HandoffAction = { type: 'fill_vault_secret', selector: '#pw', secretId: 'vault-9' };
    const actions: HandoffAction[] = [...pattern, secret, ...pattern];
    const compressed: CompressedAction[] = compressActions(actions);
    expect(compressed).toHaveLength(3);
    expect(compressed[1]).toEqual(secret);
    expect(compressed.filter(isCompositeAction)).toHaveLength(2);
    expect(expandActions(compressed)).toEqual(actions);
  });

  it('uses non-overlapping occurrences greedily', () => {
    const actions: HandoffAction[] = [click('#x'), click('#x'), click('#x'), click('#x')];
    const compressed = compressActions(actions);
    expect(compressed).toHaveLength(2);
    expect(compressed.every(isCompositeAction)).toBe(true);
    expect(expandActions(compressed)).toEqual(actions);
  });

  it('does not merge signature-equal occurrences with different fill values (lossless)', () => {
    const actions: HandoffAction[] = [
      fill('#q', 'one'),
      click('#go'),
      fill('#q', 'two'),
      click('#go'),
    ];
    expect(compressActions(actions)).toEqual(actions);
    // ...even though signature-level pattern finding does see the repeat.
    const found = findRepeatedPatterns(actions);
    expect(found).toHaveLength(1);
    expect(found[0].count).toBe(2);
    expect(found[0].firstIndex).toBe(0);
  });
});

describe('findRepeatedPatterns / signatureOfBatch', () => {
  it('reports signature, steps, count and firstIndex', () => {
    expect(findRepeatedPatterns(batch)).toEqual([
      { signature: signatureOfBatch(pattern), steps: pattern, count: 2, firstIndex: 0 },
    ]);
    expect(findRepeatedPatterns([click('#a'), click('#b')])).toEqual([]);
  });

  it('is stable and ignores fill values', () => {
    const a: HandoffAction[] = [fill('#q', 'one'), click('#go')];
    const b: HandoffAction[] = [fill('#q', 'two'), click('#go')];
    expect(signatureOfBatch(a)).toBe(signatureOfBatch(a));
    expect(signatureOfBatch(a)).toBe(signatureOfBatch(b));
    expect(signatureOfBatch(a)).not.toBe(signatureOfBatch([click('#go'), fill('#q', 'one')]));
  });
});

describe('considerSpecialtyCapture', () => {
  it('rejects a failed run', () => {
    expect(
      considerSpecialtyCapture({ actions: batch, ok: false, explicitName: 'Flights' }),
    ).toEqual({ draft: null, reason: 'run failed' });
  });

  it('rejects batches with fewer than 3 steps', () => {
    expect(
      considerSpecialtyCapture({
        actions: [navigate('https://example.com'), click('#go')],
        ok: true,
        explicitName: 'Too short',
      }),
    ).toEqual({ draft: null, reason: 'too few steps' });
  });

  it('captures with an explicit name', () => {
    const actions: HandoffAction[] = [
      navigate('https://example.com/trips'),
      fill('#dest', 'Lisbon'),
      click('#book'),
    ];
    const result = considerSpecialtyCapture({ actions, ok: true, explicitName: 'Book a trip' });
    expect(result.draft).not.toBeNull();
    if (!result.draft) throw new Error('expected a draft');
    expect(result.draft.name).toBe('Book a trip');
    expect(result.draft.description).toBe('Captured 3-step Handoff² workflow');
    expect(result.draft.steps).toHaveLength(3);
    expect(JSON.parse(result.draft.steps[0])).toEqual(actions[0]);
    expect(JSON.parse(result.draft.steps[1])).toEqual(actions[1]);
  });

  it('rejects a whole-batch duplicate of an existing specialty', () => {
    const actions: HandoffAction[] = [
      navigate('https://example.com/trips'),
      fill('#dest', 'Lisbon'),
      click('#book'),
    ];
    expect(
      considerSpecialtyCapture({
        actions,
        ok: true,
        explicitName: 'Book a trip again',
        existingSpecialties: [specialty('Book a trip', actions)],
      }),
    ).toEqual({ draft: null, reason: 'duplicate of existing' });
  });

  it('auto-captures a repeated pattern named from the goal', () => {
    const result = considerSpecialtyCapture({ actions: batch, ok: true, goal: 'Book flights weekly' });
    expect(result.draft).not.toBeNull();
    if (!result.draft) throw new Error('expected a draft');
    expect(result.draft.name).toBe('Book flights weekly');
    expect(result.draft.steps).toHaveLength(batch.length);
  });

  it('auto-captures a >=5-step batch reusing a known specialty signature, named from a label', () => {
    const labelled: HandoffAction[] = [
      { ...navigate('https://example.com/flights'), label: 'Search flights' },
      fill('#from', 'SFO'),
      click('#search'),
      click('#continue'),
      { type: 'extract' },
    ];
    const result = considerSpecialtyCapture({
      actions: labelled,
      ok: true,
      existingSpecialties: [specialty('Search flights', labelled.slice(0, 3))],
    });
    expect(result.draft).not.toBeNull();
    if (!result.draft) throw new Error('expected a draft');
    expect(result.draft.name).toBe('Search flights');
  });

  it('returns no name when there is a pattern but no name source', () => {
    expect(considerSpecialtyCapture({ actions: batch, ok: true })).toEqual({
      draft: null,
      reason: 'no name',
    });
  });

  it('returns no repeated pattern when nothing repeats and no name was given', () => {
    const actions: HandoffAction[] = [
      navigate('https://example.com'),
      fill('#q', 'hello'),
      click('#go'),
    ];
    expect(considerSpecialtyCapture({ actions, ok: true, goal: 'Search once' })).toEqual({
      draft: null,
      reason: 'no repeated pattern',
    });
  });
});