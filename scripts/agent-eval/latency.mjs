// Only public QASPER samples go to the configured loopback encoder.
// Measure ranker cost, excluding PDF ingestion, lexical scoring and generation.
import assert from 'node:assert/strict';
import { localEmbeddings } from '../../apps/hub/local-embeddings.ts';
import { createHybridScorer, PdfVectorCache } from '../../apps/hub/hybrid-retrieval.ts';
import { pdfSearchUnits } from '../../apps/hub/document-search.ts';
import { lexicalScores, topIndices } from '../../apps/hub/passage-ranking.ts';
import { queryTerms } from '../../apps/hub/evidence-text.ts';
import { readQasper } from './qasper.mjs';

const embed = localEmbeddings(process.env);
assert.ok(embed, 'Specify PELLUCID_E5_MODEL and PELLUCID_E5_PORT for a trusted local service');
const {papers} = readQasper('out/agent-eval/qasper/qasper-test-v0.3.json');
const across = process.argv.includes('--cross-turn');
const shared = new PdfVectorCache();
const rows = [];

async function measure(texts, query, cache, repeat = false) {
  const scores = lexicalScores(texts, queryTerms(query), query);
  let calls = 0, batches = 0, vectors = 0;
  const rank = createHybridScorer(async (inputs, signal) => {
    calls++;
    const result = await embed(inputs, signal);
    batches++;
    vectors += result.length;
    return result;
  }, new AbortController().signal, cache);
  const start = performance.now();
  const ids = topIndices(await rank(texts, scores, query), 5);
  const elapsed = performance.now() - start;
  let cached;
  if (repeat) {
    const before = performance.now();
    const again = topIndices(await rank(texts, scores, query), 5);
    cached = performance.now() - before;
    assert.deepEqual(again, ids);
  }
  return {calls, vectors, failed: calls !== batches, elapsed, cached, ids};
}

try {
  for (const {id, pages, queries} of papers) {
    const [q] = queries;
    if (!q) continue;
    const next = queries.find(item => item.text !== q.text);
    if (across && !next) continue;
    const texts = pdfSearchUnits(pages.map((text,i) => ({text, page:i+1}))).map(c => c.text);
    const cache = across ? shared.forPdf(id, id) : undefined;
    const first = await measure(texts, q.text, cache, true);
    const row = {id, first};
    if (across) {
      // Alternate order to reduce effects of GPU warming. The uncached
      // scorer cannot read or populate the first question's passage cache.
      for (const phase of rows.length % 2 ? ['warm','cold'] : ['cold','warm'])
        row[phase] = await measure(texts, next.text, phase === 'warm' ? cache : undefined);
    }
    rows.push(row);
    if (rows.length === 100) break;
  }
} finally {
  shared.clear();
  await embed.close();
}

function stats(values) {
  values.sort((a,b) => a-b);
  const at = p => Number(values[Math.ceil(p * values.length) - 1].toFixed(3));
  return {p50:at(.5), p95:at(.95), max:at(1)};
}
const phases = across ? ['first','cold','warm'] : ['first'];
const failed = rows.filter(row => phases.some(key => row[key].failed));
const skipped = rows.filter(row => phases.some(key => !row[key].calls));
const valid = rows.filter(row => phases.every(key => row[key].calls && !row[key].failed));
assert.ok(valid.length, 'No successful paired queries');
const report = {count: rows.length, failed: failed.length, skipped: skipped.length, paired: valid.length};
for (const key of phases) {
  report[key] = {
    elapsedMs: stats(valid.map(r => r[key].elapsed)),
    calls: valid.reduce((sum,r) => sum + r[key].calls, 0),
    vectors: valid.reduce((sum,r) => sum + r[key].vectors, 0),
  };
}
report.repeatMs = stats(valid.map(r => r.first.cached));
if (across) report.sameTop5 = valid.filter(r => r.cold.ids.join() === r.warm.ids.join()).length;
console.log(JSON.stringify({...report, rows}, null, 2));
