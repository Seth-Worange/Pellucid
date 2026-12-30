// Isolate document scoring from candidate generation and neighbour support.
// The two profiles see identical SQLite candidates, cutoffs and citations.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { benchmarkQasper, paperScores, scoreQasper } from './qasper.mjs';
import { prepareDocumentSearch } from '../../apps/hub/document-search.ts';
import { lexicalScores, topIndices } from '../../apps/hub/passage-ranking.ts';
import { queryTerms } from '../../apps/hub/evidence-text.ts';

const [path, output] = process.argv.slice(2);
assert.ok(path && output, 'Pass a QASPER JSON file and an output filename prefix');
const baseline = [];
const current = await benchmarkQasper(path, '.', true, (store, source, text, row) => {
  const search = prepareDocumentSearch(store, source, undefined, undefined, text);
  assert.deepEqual(search.results().map(hit => hit.page), row.result);
  const scores = lexicalScores(search.texts, queryTerms(text), text);
  const hits = topIndices(search.contextual(scores),5).map(search.hit);
  const result = hits.map(hit => hit.page);
  const chars = hits.reduce((sum, hit) => sum + hit.text.length, 0);
  const {id, paper, group, relevant} = row;
  baseline.push({id, paper, group, relevant, result, chars, ...scoreQasper(result, relevant)});
});
const {node, dataset, fingerprint, k, coverage, passages, questions} = current;
for (const [profile, rows] of [['corpus', baseline], ['document', current.rows]]) {
  const meanReturnedChars = Math.round(rows.reduce((sum, row) => sum + row.chars, 0) / rows.length);
  const report = {node, dataset, fingerprint, k, coverage, passages, questions, profile,
    meanReturnedChars, ...paperScores(rows), rows};
  writeFileSync(output + '-' + profile + '.json', JSON.stringify(report));
  console.log(profile, report.positive, report.groups.multi.complete, meanReturnedChars);
}
