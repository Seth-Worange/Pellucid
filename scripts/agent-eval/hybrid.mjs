// Offline ablation on the very same ordered candidates for every method.
// Vectors are precomputed, so we deliberately do not report end-to-end latency.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { vectorDataset } from './vectors.mjs';
import { scoreQasper, paperScores } from './qasper.mjs';
import { evaluate } from './metrics.mjs';
import { cosineScores, fuseScores } from '../../apps/hub/hybrid-retrieval.ts';
import { lexicalScores, topIndices } from '../../apps/hub/passage-ranking.ts';
import { queryTerms } from '../../apps/hub/evidence-text.ts';

const dir = 'out/agent-eval';
const methods = ['lexical', 'dense', 'rrf', 'fusion'];
function rank(batch, i, k) {
  const {docs, documents, questions, queries} = batch;
  const query = queries[i].text;
  const lexical = lexicalScores(docs, queryTerms(query), query);
  const dense = cosineScores(documents, questions[i]);
  const lists = [topIndices(lexical, 32), topIndices(dense, 32, -Infinity)];
  const rrf = new Float64Array(docs.length);
  for (const list of lists) list.forEach((id, rank) => {rrf[id] += 1 / (60 + rank + 1);});
  return {lexical: lists[0].slice(0,k), dense: lists[1].slice(0,k),
    rrf: topIndices(rrf, k), fusion: topIndices(fuseScores(lexical,dense), k)};
}

function evaluatePapers(data, results, method) {
  const rows = data.papers.flatMap((paper, p) => paper.queries.map(({id, group, relevant}, i) => {
    const result = results[p][i][method].map(j => j + 1);
    return {id, paper:paper.id, group, result, ...scoreQasper(result,relevant)};
  }));
  return {fingerprint:data.fingerprint, k:5, passages:data.papers.reduce((n,p) => n + p.pages.length,0),
    questions:rows.length, ...paperScores(rows), rows};
}

for (const name of process.argv.slice(2)) {
  if (name.startsWith('pdf-')) throw Error('Use qasper-hybrid.mjs for indexed PDF scoring');
  const {data, load} = vectorDataset(name, dir);
  const {report, batches} = load();
  const qa = name.startsWith('qasper');
  const k = qa || name === 'fixture' ? 5 : 10;
  const results = batches.map(b => b.queries.map((_, i) => rank(b, i, k)));
  const dataset = qa ? 'qasper-' + (name === 'qasper' ? 'dev' : 'test') + '-v0.3.json'
    : name.startsWith('zh-') ? 't2retrieval-pooled-' + name.slice(3) : name === 'fixture' ? 'fixture-flat' : 'scifact-test';
  for (const method of methods) {
    const summary = qa ? evaluatePapers(data, results, method) : evaluate(data,
      (_,i) => results[0][i][method].map(j => data.passages[j].id), k);
    delete summary.latencyMs;
    for (const row of summary.rows) delete row.ms;
    const output = {node:process.version, dataset, method, encoder: report, ...summary};
    writeFileSync(join(dir, name + '-' + method + '.json'), JSON.stringify(output));
    console.log(name, method, JSON.stringify(summary.positive));
  }
}
