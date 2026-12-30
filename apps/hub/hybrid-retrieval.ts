import { createHash } from 'node:crypto';
import { topIndices } from './passage-ranking.ts';
import type { Embed } from './local-embeddings.ts';

// The encoder returns unit vectors. Keep vector IDs local to the ordered
// candidate batch so permissions, page numbers and anchors stay with the caller.
export function cosineScores(documents: readonly Float32Array[], query: Float32Array) {
  const scores = new Float64Array(documents.length);
  for (let i = 0; i < documents.length; i++) {
    const doc = documents[i]!;
    if (!query.length || doc.length !== query.length) throw Error('Inconsistent embedding dimensions');
    let sum = 0;
    for (let j = 0; j < query.length; j++) sum += query[j]! * doc[j]!;
    if (!Number.isFinite(sum)) throw Error('Invalid embedding');
    scores[i] = sum;
  }
  return scores;
}

// Lexical and dense scores have different origins. Use a local background
// for cosine (rank 32, or the weakest candidate in a small batch). Zero
// spread carries no evidence. Ignore a noisy tail and preserve stable ties.
export function fuseScores(lexical: Float64Array, semantic: Float64Array) {
  if (semantic.length !== lexical.length) throw Error('Misaligned scores');
  const dense = topIndices(semantic, 32, -Infinity);
  if (!dense.length) return lexical;
  const floor = semantic[dense.at(-1)!]!;
  const range = semantic[dense[0]!]! - floor;
  if (range < 1e-6) return lexical;
  const [best] = topIndices(lexical, 1);
  const peak = best === undefined ? 1 : lexical[best]!;
  const combined = Float64Array.from(lexical, s => s / peak);
  for (const i of dense) combined[i] = combined[i]! + (semantic[i]! - floor) / range;
  return combined;
}

export const passageInput = (text: string) => 'passage: ' + text;
export const queryInput = (text: string) => 'query: ' + text.trim();

// One active PDF per Hub. Only hashes and validated passage vectors survive
// a turn. A new scope gets a new Map, so late results cannot populate it.
type PdfVectors = Map<string, Float32Array>;
export class PdfVectorCache {
  private current?: { version: string; digest: string; vectors: PdfVectors };
  private expiry?: NodeJS.Timeout;

  forPdf(version: string, digest: string) {
    if (!version || !digest) return;
    if (this.current?.version !== version || this.current.digest !== digest)
      this.current = { version, digest, vectors: new Map() };
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.clear(), 5 * 60_000).unref();
    return this.current.vectors;
  }

  clear() {
    clearTimeout(this.expiry);
    this.current = undefined;
  }
}

// Pending work and query vectors are always scoped to one authorized turn.
export function createHybridScorer(embed: Embed, signal: AbortSignal, shared?: PdfVectors) {
  const cache = new Map<string, Promise<Float32Array>>();
  let disabled = false;
  let queries = 0;
  return async (texts: string[], scores: Float64Array, query: string) => {
    signal.throwIfAborted();
    if (disabled || queries >= 4 || texts.length < 2 || !query.trim() || query.length > 1500) return scores;
    // Keep the full pool on short papers. Long books already went through
    // lexical preselection and receive a bounded second-stage rerank.
    const ids = texts.length <= 128 ? texts.map((_,i) => i) : topIndices(scores, 48);
    if (ids.length < 2) return scores;
    const inputs = [queryInput(query), ...ids.map(i => passageInput(texts[i]!))];
    const fresh = [...new Set(inputs.filter(t => !cache.has(t)))];
    if (cache.size + fresh.length > 160 || fresh.some(t => t.length > 1800)) return scores;
    queries++;
    const stop = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    try {
      const keys = new Map<string, string>();
      if (shared) for (const text of fresh) {
        if (text === inputs[0]) continue;
        const key = createHash('sha256').update(text, 'utf16le').digest('hex');
        const cached = shared.get(key);
        if (cached) cache.set(text, Promise.resolve(cached));
        else keys.set(text, key);
      }
      const missing = fresh.filter(t => !cache.has(t));
      // Register every pending vector before yielding. Concurrent searches
      // share work, including batches that have not been dispatched yet.
      let previous = Promise.resolve();
      for (let i = 0; i < missing.length; i += 32) {
        const batch = missing.slice(i, i + 32);
        const vectors = previous.then(() => {
          if (disabled) throw Error('Local encoder unavailable');
          stop.throwIfAborted();
          return embed(batch, stop);
        });
        previous = vectors.then(() => {}, () => { disabled = true; });
        batch.forEach((key, j) => cache.set(key, vectors.then(rows => rows[j]!)));
      }
      const [question, ...docs] = await Promise.all(inputs.map(t => cache.get(t)!));
      stop.throwIfAborted();
      const fused = fuseScores(Float64Array.from(ids, i => scores[i]!), cosineScores(docs, question!));
      if (shared) for (let i = 0; i < docs.length; i++) {
        const key = keys.get(inputs[i + 1]!);
        if (!key) continue;
        shared.set(key, docs[i]!);
        // 768 KiB of vector bytes for E5-small, 8 MiB at the client dimension cap.
        if (shared.size > 512) shared.delete(shared.keys().next().value!);
      }
      if (ids.length === texts.length) return fused;
      // Keep positions in the caller's document, even for a sparse shortlist.
      const aligned = new Float64Array(texts.length);
      ids.forEach((id, i) => { aligned[id] = fused[i]!; });
      return aligned;
    } catch {
      disabled = true;
      signal.throwIfAborted();
      shared?.clear();
      return scores;
    }
  };
}
