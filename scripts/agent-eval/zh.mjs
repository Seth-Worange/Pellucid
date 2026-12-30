// The test set is a frozen holdout from MTEB T2Retrieval dev, not the
// official full-corpus benchmark. Prepare it once with zh-prepare.mjs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { render } from './fixture.mjs';
import { evaluate } from './metrics.mjs';

const {values} = parseArgs({options:{
  dir:{type:'string',default:'out/agent-eval/zh'}, split:{type:'string',default:'dev'},
  root:{type:'string',default:'.'}, 'terms-root':{type:'string'},
  details:{type:'boolean'}, output:{type:'string'}, help:{type:'boolean'},
}});
if (values.help) {
  console.log('node scripts/agent-eval/zh.mjs [--split dev|test] [--dir out/agent-eval/zh] [--details] [--output FILE]\n' +
    'Use --root PATH to evaluate another checkout, or --terms-root PATH to change only query tokenization.\n' +
    'Run zh-prepare.mjs --download once. Use compare.mjs with two --details reports from the same frozen split.');
  process.exit(0);
}
const hashes = {
  dev:'0bb7787924ee53caaac46dabcef7be9b2e84674ce13c592c1d007d386d8aee37',
  test:'35d159370553d3fa08295968abf80f4810d33694ad674c4a4763ad99236386b0',
};
const split = values.split;
assert.ok(Object.hasOwn(hashes, split), 'Select --split dev or --split test');
const bytes = readFileSync(resolve(values.dir, split + '.json'));
assert.equal(createHash('sha256').update(bytes).digest('hex'), hashes[split], 'Run zh-prepare.mjs to reproduce the frozen split');
const data = JSON.parse(bytes);
const hub = (name, root = values.root) => resolve(root, 'apps/hub', name + '.ts');
const scorer = existsSync(hub('passage-ranking')) ? hub('passage-ranking') : hub('store');
const terms = hub('evidence-text', values['terms-root']);
const {rankPassagesByRelevance} = await import(pathToFileURL(scorer).href);
const {queryTerms} = await import(pathToFileURL(terms).href);
const pool = data.passages.map(render);
const ids = new Map(pool.map((text, i) => [text, data.passages[i].id]));
assert.equal(ids.size, pool.length, 'Ambiguous passage identity');
const {rows, ...summary} = evaluate(data, query =>
  rankPassagesByRelevance(pool, queryTerms(query), query, 10).map(text => ids.get(text)), 10);
const report = JSON.stringify({node:process.version, icu:process.versions.icu,
  dataset:'t2retrieval-pooled-' + split, ...summary, ...(values.details ? {rows} : {})}, null, 2);
if (values.output) writeFileSync(values.output, report + '\n');
else console.log(report);
