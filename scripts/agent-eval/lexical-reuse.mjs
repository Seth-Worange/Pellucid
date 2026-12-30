// Measure only scoring over already parsed passages, without model or SQLite.
// Replaying the preview is a cache hit. A different query can share some or
// none of its terms. Both must exactly match independent scoring.
import assert from 'node:assert/strict';
import { createPassageIndex } from '../../apps/hub/passage-ranking.ts';
import { pdfSearchUnits } from '../../apps/hub/document-search.ts';
import { queryTerms } from '../../apps/hub/evidence-text.ts';
import { readQasper } from './qasper.mjs';

const path = process.argv[2];
assert.ok(path, 'Pass a QASPER JSON file');
const {papers, fingerprint} = readQasper(path);
const samples = {repeat: {fresh:[], reused:[]}, different: {fresh:[], reused:[]}};
let count = 0;
for (const {pages, queries} of papers) {
  if (pages.length > 256 || pages.join('').length > 96_000 || queries.length < 2) continue;
  const first = queries[0].text;
  const other = queries.find(q => q.text !== first)?.text;
  if (!other) continue;
  const texts = pdfSearchUnits(pages.map((text,i) => ({page:i+1,text}))).map(h => h.text);
  const reused = createPassageIndex(texts,'document',true);
  reused(queryTerms(first),first);
  for (const [query, sample] of [[first,samples.repeat],[other,samples.different]]) {
    const terms = queryTerms(query);
    const results = {};
    for (const phase of count % 2 ? ['fresh','reused'] : ['reused','fresh']) {
      const start = performance.now();
      const score = phase === 'fresh' ? createPassageIndex(texts,'document') : reused;
      results[phase] = score(terms,query);
      sample[phase].push(performance.now() - start);
    }
    assert.deepEqual(results.reused, results.fresh);
  }
  count++;
}
assert.ok(count > 0, 'No compact papers with two questions');
function times(values) {
  const sorted = values.toSorted((a,b) => a-b);
  const ms = p => Number(sorted[Math.ceil(p * count)-1].toFixed(4));
  return {p50:ms(.5),p95:ms(.95)};
}
console.log({node:process.version, fingerprint, count});
for (const [name,sample] of Object.entries(samples))
  console.log(name,{freshMs:times(sample.fresh), reusedMs:times(sample.reused)});
