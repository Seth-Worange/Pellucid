// Query-local BM25 over the candidates supplied by the active source. Lengths
// use UTF-16 units, matching the Hub's excerpt budget, not model tokens.
// Inside a single article, definitions are often longer than headings and
// repeat the subject. Give repetition more weight and penalize length less.
const profiles = { corpus: {k1: 1.2, b: 0.75}, document: {k1: 2.2, b: 0.6} };
const modifiers = new Set([
  'their','there','they','any','than','if','all','more','many','them','been','out','into','used','use',
  'other','each','during','also','its','between','about','some','these','much','through','using','only',
  'most','over','under','such','within','being','those','both','then','well','who','whose','our','you',
  'based','according','via','itself','among',
  '他们','这些','那些','其中','本文','文中','使用','采用','分别','关于','主要','通过','以及','进行',
]);

export function isModifier(term: string) {
  return modifiers.has(term);
}

export function isShortWord(term: string) {
  return term.length <= 2 && /^[a-z0-9]+$/.test(term);
}

// Widen candidate generation only. A stem must be a separate word when
// scoring, so a query for "atlas" cannot match "Atlantic".
export function candidateTerm(term:string) {
  if (!/^[a-z]{4,}s$/.test(term) || /(?:ss|us|is)$/.test(term)) return term;
  return term.endsWith('ies') ? term.slice(0,-3)+'y' : term.slice(0,-1);
}

function occurrences(text: string, term: string, singular:string, short:boolean) {
  const first = text.indexOf(term);
  if (first < 0 && term !== singular) {
    const index = text.indexOf(singular);
    for (let i = index; i !== -1; i = text.indexOf(singular,i+1)) {
      if (!/[a-z0-9]/.test((text[i-1] ?? '') + (text[i+singular.length] ?? ''))) return 1;
    }
  }
  if (first < 0) return 0;
  // An acronym such as "AI" should not match "training". Keep substring
  // matching for CJK and longer terms, including compounds and inflections.
  let count = 0;
  for (let i = first; i !== -1; i = text.indexOf(term, i + term.length)) {
    if (short && (/[a-z0-9]/.test(text[i - 1] ?? '') || /[a-z0-9]/.test(text[i + term.length] ?? ''))) continue;
    count++;
  }
  return count;
}

// Scores stay aligned to the caller's array. Equal excerpts on different
// pages must not be collapsed into one location by a text-keyed map.
export function createPassageIndex(candidates: readonly string[], profile: keyof typeof profiles, reuse = false) {
  const { k1, b } = profiles[profile];
  const n = candidates.length;
  const docs = candidates.map(c => c.replace(/^## 第 \d+ 页\n\n/, '').toLowerCase());
  const mean = docs.reduce((sum, text) => sum + text.length, 0) / n || 1;
  const norms = docs.map(text => k1 * (1 - b + b * text.length / mean));
  // Only per-question snapshots can reuse postings. Bound their storage to
  // 48 terms x 512 passages x 4 bytes. Never cache query-dependent weights.
  const cache = reuse && n <= 512 ? new Map<string, {frequency: Uint32Array; idf: number}>() : undefined;
  const scratch = cache ? undefined : new Uint32Array(n);
  function statistics(term: string) {
    const saved = cache?.get(term);
    if (saved) return saved;
    const frequency = scratch ?? new Uint32Array(n);
    const singular = candidateTerm(term), short = isShortWord(term);
    let df = 0;
    for (let i = 0; i < n; i++) {
      const tf = occurrences(docs[i]!, term, singular, short);
      frequency[i] = tf;
      if (tf) df++;
    }
    const stats = {frequency, idf: df ? Math.log1p((n - df + 0.5) / (df + 0.5)) : 0};
    if (cache && term.length <= 128) {
      if (cache.size >= 48) cache.delete(cache.keys().next().value!);
      cache.set(term, stats);
    }
    return stats;
  }
  return (queryTerms: string[], rawQuery = '') => {
    const terms = [...new Set(queryTerms.map(t => t.trim().toLowerCase()).filter(Boolean))];
    const scores = new Float64Array(n);
    if (!n || !terms.length) return scores;
    const hits = new Uint32Array(n);
    const soften = profile === 'document' && terms.length > 1 && terms.some(t => !modifiers.has(t));
    for (const term of terms) {
      const {frequency, idf} = statistics(term);
      if (!idf) continue;
      const weight = terms.length > 1 && /^\p{Script=Han}$/u.test(term) ? 0.25
        : soften && modifiers.has(term) ? 0.35 : 1;
      const scale = idf * weight * (k1 + 1);
      for (let i = 0; i < n; i++) {
        const tf = frequency[i]!;
        if (!tf) continue;
        hits[i] = hits[i]! + 1;
        scores[i] = scores[i]! + scale * tf / (tf + norms[i]!);
      }
    }

    // Only check compact phrases on plausible hits, not every page of a book.
    const phrase = rawQuery.length <= 256 ? rawQuery.trim().toLowerCase().replace(/\s+/g, '') : '';
    for (let i = 0; i < n; i++) {
      if (!hits[i]) continue;
      let score = scores[i]! * (1 + 0.25 * hits[i]! / terms.length);
      if (terms.length > 1 && hits[i] === terms.length && phrase.length >= 2 &&
          docs[i]!.replace(/\s+/g, '').includes(phrase)) score *= 1.5;
      scores[i] = score;
    }
    return scores;
  };
}

export function lexicalScores(candidates: readonly string[], queryTerms: string[], rawQuery = '') {
  return createPassageIndex(candidates, 'corpus')(queryTerms, rawQuery);
}

// Bounded insertion keeps original order for equal scores.
export function topIndices(scores: ArrayLike<number>, limit: number, floor = 0): number[] {
  const best: number[] = [];
  if (limit <= 0) return best;
  for (let i = 0; i < scores.length; i++) {
    const score = scores[i]!;
    if (!(score > floor) || (best.length >= limit && scores[best[best.length - 1]!]! >= score)) continue;
    let j = best.length;
    while (j && scores[best[j - 1]!]! < score) j--;
    best.splice(j, 0, i);
    if (best.length > limit) best.pop();
  }
  return best;
}

export function rankPassagesByRelevance(candidates: string[], terms: string[], query = '', limit = 6): string[] {
  return topIndices(lexicalScores(candidates, terms, query), limit).map(i => candidates[i]!);
}
