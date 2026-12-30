import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Binary relevance. A single hit is not sufficient for multi-evidence questions.
export function evaluate(data, search, k) {
  assert.ok(Number.isSafeInteger(k) && k > 0, 'Expected a positive cutoff');
  assert.ok(data.queries.some(q => q.relevant.length), 'No answerable queries');
  const fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const ids = new Set(data.passages.map(row => row.id));
  assert.equal(ids.size, data.passages.length);
  assert.equal(new Set(data.queries.map(row => row.id)).size, data.queries.length);
  const byGroup = new Map();
  const dcg = hits => hits.reduce((sum, hit, i) => sum + Number(hit) / Math.log2(i + 2), 0);
  const rows = data.queries.map(({id, group, text, relevant}, index) => {
    assert.ok(text.trim() && relevant.every(item => ids.has(item)), id);
    assert.equal(relevant.length, new Set(relevant).size);
    const start = performance.now();
    const result = [...new Set(search(text, index))].slice(0, k);
    const ms = performance.now() - start;
    assert.ok(result.every(item => ids.has(item)), id);
    if (!relevant.length) return { id, group, result, ms, empty: !result.length };
    const hits = result.map(item => relevant.includes(item));
    const count = hits.filter(Boolean).length;
    const row = { id, group, result, ms, hit: Number(count > 0), complete: Number(count === relevant.length),
      recall: count / relevant.length, rr: count ? 1 / (1 + hits.indexOf(true)) : 0,
      ndcg: dcg(hits) / dcg(relevant.slice(0, k).map(() => true)) };
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(row);
    return row;
  });
  const summarize = subset => Object.fromEntries([['n',subset.length], ...['hit','complete','recall','rr','ndcg'].map(
    key => [key, Number((subset.reduce((sum,row) => sum + row[key],0) / subset.length).toFixed(5))])]);
  const negative = rows.filter(row => 'empty' in row);
  const times = rows.map(row => row.ms).sort((a,b) => a-b);
  const percentile = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(3));
  return { k, fingerprint, passages: ids.size, questions: rows.length, latencyMs: {p50:percentile(.50),p95:percentile(.95)},
    positive: summarize(rows.filter(row => 'hit' in row)),
    groups: Object.fromEntries([...byGroup].map(([key,subset]) => [key,summarize(subset)])),
    negative: {n:negative.length, empty:negative.filter(row => row.empty).length}, rows };
}
