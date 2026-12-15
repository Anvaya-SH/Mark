/**
 * Memory embeddings — pure vector math + reciprocal-rank fusion for hybrid
 * memory retrieval (autonomy audit §4.5: keep BM25/MMR, add embeddings as a
 * second ranker, merge by reciprocal rank).
 *
 * No network, model, or database lives here: the embedder is injected by the
 * integrator (`Embedder`), so every function is deterministic and testable
 * offline. A null embedder simply disables the vector side — callers fall
 * back to lexical ranking alone.
 *
 * Integrator note: `rankMemories` (server/memoryRetrieval.ts) returns
 * ScoredMemory[] ({ memory, score, parts }); map it to RankedId[] with
 * { id: s.memory.id, score: s.score } for the `bm25` side of hybridRank.
 */
export type Embedder = (texts: string[]) => Promise<number[][]>;

export interface VectorDoc {
  id: string;
  text: string;
  vector: number[];
}

export interface RankedId {
  id: string;
  score: number;
}

export interface HybridRankInput {
  bm25?: readonly RankedId[] | null;
  vector?: readonly RankedId[] | null;
  kFuse?: number;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Score descending; exact ties break by id ascending so ranks are deterministic. */
function byScoreDescIdAsc(a: RankedId, b: RankedId): number {
  return b.score - a.score || compareIds(a.id, b.id);
}

/**
 * Cosine similarity in [-1, 1]. Returns 0 for length mismatch, empty
 * vectors, zero-norm vectors, and non-finite results — never NaN.
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom === 0) return 0;
  const value = dot / denom;
  return Number.isFinite(value) ? value : 0;
}

/**
 * Embed every doc text into a VectorDoc index (input order preserved,
 * vectors copied). Null embedder or empty docs => [] without calling the
 * embedder. Throws if the embedder returns the wrong number of vectors
 * (message carries expected/got counts) or if vector dimensions differ
 * (message names both dimensions).
 */
export async function buildVectorIndex(
  docs: readonly { id: string; text: string }[],
  embedder: Embedder | null,
): Promise<VectorDoc[]> {
  if (!embedder || docs.length === 0) return [];
  const vectors = await embedder(docs.map((d) => d.text));
  if (!Array.isArray(vectors) || vectors.length !== docs.length) {
    const got = Array.isArray(vectors) ? vectors.length : 'a non-array result';
    throw new Error(
      `embedder returned ${got} vectors for ${docs.length} texts (expected ${docs.length}, got ${got})`,
    );
  }
  for (let i = 0; i < vectors.length; i++) {
    if (!Array.isArray(vectors[i])) {
      throw new Error(`embedding dimension mismatch for doc "${docs[i].id}": vector is not an array`);
    }
  }
  const expectedDim = vectors[0].length;
  for (let i = 1; i < vectors.length; i++) {
    if (vectors[i].length !== expectedDim) {
      throw new Error(
        `embedding dimension mismatch for doc "${docs[i].id}": got dimension ${vectors[i].length}, expected dimension ${expectedDim}`,
      );
    }
  }
  return docs.map((d, i) => ({ id: d.id, text: d.text, vector: [...vectors[i]] }));
}

/**
 * Rank an index by cosine similarity to the query vector, best first.
 * Ties break by id ascending. Docs whose dimension differs from the query
 * score 0 (see cosineSimilarity). k defaults to 8; k <= 0 returns [].
 */
export function rankByVector(
  index: readonly VectorDoc[],
  queryVector: readonly number[],
  k = 8,
): RankedId[] {
  if (k <= 0) return [];
  return index
    .map((d) => ({ id: d.id, score: cosineSimilarity(d.vector, queryVector) }))
    .sort(byScoreDescIdAsc)
    .slice(0, k);
}

/**
 * Reciprocal-rank fusion: each entry contributes 1 / (kFuse + rank + 1)
 * where rank is its 0-based position in its ranking (kFuse defaults to 60,
 * so a top hit contributes 1/61). Scores sum across rankings per id.
 * Output sorts by fused score descending, ties by id ascending.
 */
export function reciprocalRankFusion(
  rankings: readonly (readonly RankedId[])[],
  kFuse = 60,
): RankedId[] {
  if (!Number.isFinite(kFuse) || kFuse < 0) {
    throw new Error(`kFuse must be a finite number >= 0, got ${kFuse}`);
  }
  const totals = new Map<string, number>();
  for (const ranking of rankings) {
    if (!ranking) continue;
    for (let rank = 0; rank < ranking.length; rank++) {
      const { id } = ranking[rank];
      totals.set(id, (totals.get(id) ?? 0) + 1 / (kFuse + rank + 1));
    }
  }
  return [...totals.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort(byScoreDescIdAsc);
}

/**
 * Hybrid BM25 + vector ranking. With no vector side (null/empty) the bm25
 * list passes through as-is, order preserved; with no bm25 side the vector
 * list passes through as-is. When both sides are present they merge via
 * reciprocal-rank fusion (kFuse overridable, default 60). Passthrough
 * results are copies, so callers cannot mutate the input lists through them.
 */
export function hybridRank(input: HybridRankInput): RankedId[] {
  const bm25 = input?.bm25 ?? [];
  const vector = input?.vector ?? [];
  if (vector.length === 0) return bm25.map((r) => ({ id: r.id, score: r.score }));
  if (bm25.length === 0) return vector.map((r) => ({ id: r.id, score: r.score }));
  return reciprocalRankFusion([bm25, vector], input.kFuse ?? 60);
}

/**
 * Embed one query text. Null embedder => null (vector side disabled).
 * Otherwise returns a copy of the single embedding; throws if the embedder
 * does not return exactly one vector (message carries expected/got counts).
 */
export async function embedQuery(
  text: string,
  embedder: Embedder | null,
): Promise<number[] | null> {
  if (!embedder) return null;
  const vectors = await embedder([text]);
  if (!Array.isArray(vectors) || vectors.length !== 1) {
    const got = Array.isArray(vectors) ? vectors.length : 'a non-array result';
    throw new Error(`embedder returned ${got} vectors for 1 text (expected 1, got ${got})`);
  }
  if (!Array.isArray(vectors[0])) {
    throw new Error('embedder returned a non-array query vector');
  }
  return [...vectors[0]];
}