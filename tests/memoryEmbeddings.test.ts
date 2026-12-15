import { describe, expect, it, vi } from 'vitest';
import {
  buildVectorIndex,
  cosineSimilarity,
  embedQuery,
  hybridRank,
  rankByVector,
  reciprocalRankFusion,
  type Embedder,
  type RankedId,
  type VectorDoc,
} from '../server/memoryEmbeddings.ts';

/**
 * Fake embedder: concept axes instead of a model. Car/photo vocabulary
 * (car, auto, picture, ...) maps to [1, 0]; bicycle vocabulary to [0, 1].
 * Paraphrases sharing a concept therefore embed identically even when they
 * share no tokens with the stored text — the behaviour a real embedder
 * gives the synonym test below.
 */
const CAR_CONCEPT = new Set(['car', 'auto', 'automobile', 'photo', 'picture', 'pic', 'image']);
const BIKE_CONCEPT = new Set(['bicycle', 'bike', 'cycling']);
const fakeEmbedder: Embedder = async (texts) =>
  texts.map((t) => {
    const toks = t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    return [toks.some((w) => CAR_CONCEPT.has(w)) ? 1 : 0, toks.some((w) => BIKE_CONCEPT.has(w)) ? 1 : 0];
  });

describe('cosineSimilarity', () => {
  it('is 1 for parallel vectors, whatever their scale', () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 12);
    expect(cosineSimilarity([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 12);
  });

  it('is 0 for orthogonal vectors', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 1], [1, -1])).toBe(0);
  });

  it('is -1 for opposite vectors', () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1, 12);
    expect(cosineSimilarity([1, 1], [-2, -2])).toBeCloseTo(-1, 12);
  });

  it('is 0 for zero-norm or empty vectors', () => {
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
    expect(cosineSimilarity([1, 1], [0, 0])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
  });

  it('is 0 on dimension mismatch', () => {
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0);
  });

  it('gives 1/sqrt(2) for a unit axis against the diagonal', () => {
    expect(cosineSimilarity([1, 1], [1, 0])).toBeCloseTo(1 / Math.SQRT2, 12);
  });
});

describe('buildVectorIndex', () => {
  it('returns [] for a null embedder and for empty docs (embedder not called)', async () => {
    const docs = [
      { id: 'a', text: 'red car photo' },
      { id: 'b', text: 'bicycle repair' },
    ];
    expect(await buildVectorIndex(docs, null)).toEqual([]);
    const embedder = vi.fn(fakeEmbedder);
    expect(await buildVectorIndex([], embedder)).toEqual([]);
    expect(embedder).not.toHaveBeenCalled();
  });

  it('embeds docs in order, preserving id and text', async () => {
    const index = await buildVectorIndex(
      [
        { id: 'car-photo', text: 'red car photo' },
        { id: 'bike', text: 'bicycle repair' },
      ],
      fakeEmbedder,
    );
    expect(index).toEqual([
      { id: 'car-photo', text: 'red car photo', vector: [1, 0] },
      { id: 'bike', text: 'bicycle repair', vector: [0, 1] },
    ]);
  });

  it('throws with expected/got counts when the embedder returns the wrong number of vectors', async () => {
    const docs = [
      { id: 'a', text: 'one' },
      { id: 'b', text: 'two' },
    ];
    const tooFew: Embedder = async () => [[1, 0]];
    await expect(buildVectorIndex(docs, tooFew)).rejects.toThrow(/expected 2, got 1/);
    const tooMany: Embedder = async () => [
      [1, 0],
      [0, 1],
      [1, 1],
    ];
    await expect(buildVectorIndex(docs, tooMany)).rejects.toThrow(/expected 2, got 3/);
  });

  it('throws naming both dimensions on a dimension mismatch', async () => {
    const docs = [
      { id: 'car', text: 'red car photo' },
      { id: 'bike', text: 'bicycle repair' },
    ];
    const ragged: Embedder = async () => [
      [1, 0],
      [1, 0, 0],
    ];
    await expect(buildVectorIndex(docs, ragged)).rejects.toThrow(
      /embedding dimension mismatch for doc "bike": got dimension 3, expected dimension 2/,
    );
  });

  it('copies vectors so later mutation of the embedder output cannot corrupt the index', async () => {
    const shared: number[][] = [
      [1, 0],
      [0, 1],
    ];
    const embedder: Embedder = async () => shared;
    const index = await buildVectorIndex(
      [
        { id: 'a', text: 'x' },
        { id: 'b', text: 'y' },
      ],
      embedder,
    );
    shared[0][0] = 99;
    shared[0].push(7);
    expect(index[0].vector).toEqual([1, 0]);
    expect(index[1].vector).toEqual([0, 1]);
  });
});

describe('embedQuery', () => {
  it('returns null for a null embedder', async () => {
    expect(await embedQuery('auto picture', null)).toBeNull();
  });

  it('returns a copy of the single embedding', async () => {
    const shared = [1, 2, 3];
    const embedder: Embedder = async () => [shared];
    const out = await embedQuery('anything', embedder);
    expect(out).toEqual([1, 2, 3]);
    out![0] = 99;
    expect(shared).toEqual([1, 2, 3]);
  });

  it('throws with counts when the embedder does not return exactly one vector', async () => {
    const empty: Embedder = async () => [];
    await expect(embedQuery('q', empty)).rejects.toThrow(/expected 1, got 0/);
    const two: Embedder = async () => [
      [1, 0],
      [0, 1],
    ];
    await expect(embedQuery('q', two)).rejects.toThrow(/expected 1, got 2/);
  });
});

describe('fake-embedder synonym retrieval (car/auto)', () => {
  it("query 'auto picture' finds 'red car photo' before 'bicycle repair'", async () => {
    const index = await buildVectorIndex(
      [
        { id: 'car-photo', text: 'red car photo' },
        { id: 'bike-repair', text: 'bicycle repair' },
      ],
      fakeEmbedder,
    );
    const queryVector = await embedQuery('auto picture', fakeEmbedder);
    expect(queryVector).toEqual([1, 0]);
    expect(queryVector).toEqual(index[0].vector);
    const ranked = rankByVector(index, queryVector!);
    expect(ranked.map((r) => r.id)).toEqual(['car-photo', 'bike-repair']);
    expect(ranked[0].score).toBeCloseTo(1, 12);
    expect(ranked[1].score).toBe(0);
  });
});

describe('rankByVector', () => {
  const index: VectorDoc[] = [
    { id: 'b-doc', text: 'same direction, inserted first', vector: [1, 0] },
    { id: 'a-doc', text: 'same direction', vector: [2, 0] },
    { id: 'c-doc', text: 'orthogonal', vector: [0, 1] },
  ];

  it('orders by cosine desc and breaks ties by id asc, regardless of input order', () => {
    const ranked = rankByVector(index, [1, 0]);
    expect(ranked.map((r) => r.id)).toEqual(['a-doc', 'b-doc', 'c-doc']);
    expect(ranked[0].score).toBeCloseTo(1, 12);
    expect(ranked[1].score).toBeCloseTo(1, 12);
    expect(ranked[2].score).toBe(0);
    const reversed = rankByVector([...index].reverse(), [1, 0]);
    expect(reversed).toEqual(ranked);
  });

  it('scores dimension-mismatched docs 0 instead of throwing', () => {
    const ragged: VectorDoc[] = [
      { id: 'wide', text: '3d', vector: [1, 0, 0] },
      { id: 'exact', text: '2d', vector: [1, 0] },
    ];
    const ranked = rankByVector(ragged, [1, 0]);
    expect(ranked.map((r) => r.id)).toEqual(['exact', 'wide']);
    expect(ranked[1].score).toBe(0);
  });

  it('honours k, defaults to 8, and returns [] for k <= 0', () => {
    const many: VectorDoc[] = Array.from({ length: 10 }, (_, i) => ({
      id: `doc-${String(i).padStart(2, '0')}`,
      text: `t${i}`,
      vector: [1, 0],
    }));
    const defaulted = rankByVector(many, [1, 0]);
    expect(defaulted.map((r) => r.id)).toEqual(
      Array.from({ length: 8 }, (_, i) => `doc-${String(i).padStart(2, '0')}`),
    );
    expect(rankByVector(many, [1, 0], 3).map((r) => r.id)).toEqual(['doc-00', 'doc-01', 'doc-02']);
    expect(rankByVector(many, [1, 0], 0)).toEqual([]);
    expect(rankByVector([], [1, 0])).toEqual([]);
  });
});

describe('reciprocalRankFusion', () => {
  it('matches hand-computed RRF scores at kFuse=1', () => {
    // rank is 0-based: contribution 1 / (kFuse + rank + 1).
    // a: 1/2            b: 1/3 + 1/2 = 5/6
    // c: 1/4 + 1/3 = 7/12   d: 1/4
    const fused = reciprocalRankFusion(
      [
        [
          { id: 'a', score: 10 },
          { id: 'b', score: 5 },
          { id: 'c', score: 1 },
        ],
        [
          { id: 'b', score: 9 },
          { id: 'c', score: 4 },
          { id: 'd', score: 2 },
        ],
      ],
      1,
    );
    expect(fused.map((r) => r.id)).toEqual(['b', 'c', 'a', 'd']);
    expect(fused[0].score).toBeCloseTo(1 / 3 + 1 / 2, 12);
    expect(fused[1].score).toBeCloseTo(1 / 4 + 1 / 3, 12);
    expect(fused[2].score).toBeCloseTo(1 / 2, 12);
    expect(fused[3].score).toBeCloseTo(1 / 4, 12);
  });

  it('uses kFuse=60 by default: a top hit contributes 1/61', () => {
    const fused = reciprocalRankFusion([[{ id: 'only', score: 42 }]]);
    expect(fused).toHaveLength(1);
    expect(fused[0].score).toBeCloseTo(1 / 61, 12);
  });

  it('breaks exact fused ties by id asc, deterministically under input permutation', () => {
    const forward = reciprocalRankFusion([
      [
        { id: 'z', score: 2 },
        { id: 'a', score: 1 },
      ],
      [
        { id: 'a', score: 2 },
        { id: 'z', score: 1 },
      ],
    ]);
    // Both ids: 1/61 + 1/62.
    expect(forward.map((r) => r.id)).toEqual(['a', 'z']);
    expect(forward[0].score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(forward[0].score).toBeCloseTo(forward[1].score, 15);
    const swapped = reciprocalRankFusion([
      [
        { id: 'a', score: 2 },
        { id: 'z', score: 1 },
      ],
      [
        { id: 'z', score: 2 },
        { id: 'a', score: 1 },
      ],
    ]);
    expect(swapped).toEqual(forward);
  });

  it('returns [] for no rankings', () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });
});

describe('hybridRank', () => {
  // Deliberately NOT score-sorted: passthrough must preserve order as-is,
  // which a re-sort by score would destroy.
  const bm25: RankedId[] = [
    { id: 'x', score: 3 },
    { id: 'y', score: 2 },
    { id: 'a', score: 9 },
  ];
  const vector: RankedId[] = [
    { id: 'm', score: 0.1 },
    { id: 'n', score: 0.9 },
  ];

  it('passes bm25 through deep-equal and in order when vector is null or empty', () => {
    for (const v of [null, []] as const) {
      const out = hybridRank({ bm25, vector: v });
      expect(out).toEqual(bm25);
      expect(out.map((r) => r.id)).toEqual(['x', 'y', 'a']);
      expect(out).not.toBe(bm25);
    }
  });

  it('passes vector through deep-equal and in order when bm25 is empty or null', () => {
    for (const b of [null, []] as const) {
      const out = hybridRank({ bm25: b, vector });
      expect(out).toEqual(vector);
      expect(out.map((r) => r.id)).toEqual(['m', 'n']);
    }
    expect(hybridRank({ bm25: null, vector: null })).toEqual([]);
    expect(hybridRank({})).toEqual([]);
  });

  it('fuses both sides with RRF at the default kFuse=60 (tie broken by id)', () => {
    // a: 1/61 + 1/62   b: 1/62 + 1/61   (tie -> a first)   c: 1/63
    const out = hybridRank({
      bm25: [
        { id: 'a', score: 10 },
        { id: 'b', score: 5 },
      ],
      vector: [
        { id: 'b', score: 0.9 },
        { id: 'a', score: 0.8 },
        { id: 'c', score: 0.1 },
      ],
    });
    expect(out.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(out[0].score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(out[1].score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(out[2].score).toBeCloseTo(1 / 63, 12);
  });

  it('honours an explicit kFuse', () => {
    // b: 1/3 (bm25 rank 1) + 1/2 (vector rank 0) = 5/6; a: 1/2; c: 1/3.
    const out = hybridRank({
      bm25: [
        { id: 'a', score: 10 },
        { id: 'b', score: 1 },
      ],
      vector: [
        { id: 'b', score: 9 },
        { id: 'c', score: 8 },
      ],
      kFuse: 1,
    });
    expect(out.map((r) => r.id)).toEqual(['b', 'a', 'c']);
    expect(out[0].score).toBeCloseTo(5 / 6, 12);
    expect(out[1].score).toBeCloseTo(1 / 2, 12);
    expect(out[2].score).toBeCloseTo(1 / 3, 12);
  });

  it('does not mutate its inputs when fusing', () => {
    const b: RankedId[] = [{ id: 'a', score: 2 }];
    const v: RankedId[] = [{ id: 'b', score: 1 }];
    hybridRank({ bm25: b, vector: v });
    expect(b).toEqual([{ id: 'a', score: 2 }]);
    expect(v).toEqual([{ id: 'b', score: 1 }]);
  });
});