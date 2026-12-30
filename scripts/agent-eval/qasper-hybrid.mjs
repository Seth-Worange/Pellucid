// One SQLite candidate set per question. Compare single-search ranking and
// a controlled repeat of the same query after the lexical preview was shown.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { benchmarkQasper, paperScores, scoreQasper } from './qasper.mjs';
import { vectorDataset } from './vectors.mjs';
import { prepareDocumentSearch } from '../../apps/hub/document-search.ts';
import { topIndices } from '../../apps/hub/passage-ranking.ts';
import { createHybridScorer, queryInput, passageInput } from '../../apps/hub/hybrid-retrieval.ts';

const split = process.argv[2];
assert.ok(['dev','train','test'].includes(split), 'Choose dev, train or test');
const dir = 'out/agent-eval/qasper/';
const {data, load} = vectorDataset('pdf-' + split);
const {batches, report} = load();
const vectors = new Map();
for (const [i, {docs, queries, documents, questions}] of batches.entries()) {
  const table = new Map(docs.map((text, j) => [passageInput(text), documents[j]]));
  queries.forEach((q, j) => table.set(queryInput(q.text), questions[j]));
  vectors.set(data.papers[i].id, table);
}

const experiments = new Map();
let withEncoder = 0, missing = 0;
const lexical = await benchmarkQasper(dir + 'qasper-' + split + '-v0.3.json', '.', true,
  async (store, source, text, {id, paper, group, relevant, result: preview}) => {
    const search = prepareDocumentSearch(store, source, undefined, undefined, text);
    let used = false;
    const score = createHybridScorer(async inputs => {
      used = true;
      return inputs.map(input => {
        const vector = vectors.get(paper).get(input);
        if (!vector) missing++;
        return vector;
      });
    }, new AbortController().signal);
    const fused = await score(search.texts, search.scores, text);
    if (used) withEncoder++;
    const fixed = (scores, k) => topIndices(scores, k).map(search.hit);
    const first = search.results();
    assert.deepEqual(first.map(h => h.page), preview);
    const key = h => JSON.stringify([h.page, h.anchor, h.text]);
    const seen = new Set(first.map(key));
    const known = h => seen.has(key(h));
    function record(label, k, hits) {
      assert.ok(hits.length <= k);
      const result = hits.map(({page, anchor}) => {
        assert.ok(page && anchor?.exact && anchor.page === page, id);
        return page;
      });
      if (!experiments.has(label)) experiments.set(label, {k, rows:[]});
      const chars = hits.reduce((sum, h) => sum + h.text.length, 0);
      experiments.get(label).rows.push({id, paper, group, result, chars, ...scoreQasper(result, relevant, k)});
    }
    for (const [name, scores] of [['lexical', search.scores], ['hybrid', fused]]) {
      record(name + '-base', 5, fixed(scores, 5));
      record(name, 5, search.results(scores));
      record(name + '-fixed10', 10, fixed(search.rank(scores), 10));
      // Both paths get the same preview. Measure unique passage bodies delivered,
      // not a second LLM request, serialized token count, or answer accuracy.
      for (const adaptive of [false, true]) {
        const hits = search.results(scores, adaptive ? known : undefined);
        const fresh = hits.filter(h => !known(h));
        assert.ok(fresh.length <= 5);
        const combined = first.concat(fresh);
        record(name + (adaptive ? '-fill' : '-repeat'), 10, combined);
        if (adaptive) record(name + '-matched', 10, fixed(search.rank(scores), combined.length));
      }
    }
  });
assert.equal(missing, 0, 'Regenerate vectors for current PDF chunks');
assert.equal(data.fingerprint, lexical.fingerprint);
const {node, dataset, fingerprint, passages, questions, coverage} = lexical;
for (const [method, {rows,k}] of experiments) {
  const encoder = method.startsWith('hybrid') ? {encoder:report, withEncoder} : {};
  const mean = get => Number((rows.reduce((n, r) => n + get(r), 0) / rows.length).toFixed(2));
  const result = {node, dataset, fingerprint, passages, questions, coverage, k, method, ...encoder,
    meanChars:mean(r => r.chars), meanPassages:mean(r => r.result.length), ...paperScores(rows), rows};
  writeFileSync(dir + split + '-' + method + '.json', JSON.stringify(result));
  console.log(method, result.positive.ndcg, result.positive.recall, result.positive.complete,
    result.groups.multi.complete, result.meanChars, result.meanPassages);
}
