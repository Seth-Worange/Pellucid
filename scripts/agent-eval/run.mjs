import { readSciFact } from './scifact.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { evaluate } from './metrics.mjs';
import { render, withPdf } from './fixture.mjs';

const {values} = parseArgs({options: {scifact:{type:'string'}, root:{type:'string'},
  'terms-root':{type:'string'}, details:{type:'boolean'}}});
if (values['terms-root'] && !values.scifact) throw Error('--terms-root only applies to standalone SciFact ranking');
const hub = (name, root = values.root ?? '.') => import(pathToFileURL(resolve(root, 'apps/hub', name + '.ts')).href);
const {openStore,rankPassagesByRelevance} = await hub('store');
// Isolate tokenization from ranking without changing any production defaults.
const {queryTerms} = await hub('evidence-text', values['terms-root']);

function benchmarkSciFact(folder) {
  const {passages,queries} = readSciFact(folder);
  // Use every abstract, no gold-based shortlisting. Keep IDs outside the ranking text.
  const pool = passages.map(render);
  const ids = new Map(pool.map((text,i) => [text,passages[i].id]));
  if (ids.size !== pool.length) throw Error('Ambiguous passage identity');
  return evaluate({passages,queries}, q => rankPassagesByRelevance(pool,queryTerms(q),q,10).map(p => ids.get(p)), 10);
}

async function benchmarkPdf() {
  const {searchDocumentPassages} = await hub('ai');
  return withPdf(openStore, ({store,source,data}) => {
    return evaluate(data, q => searchDocumentPassages(store,source,undefined,undefined,q).map(hit => {
      if (!hit.anchor?.exact || hit.anchor.page !== hit.page) throw Error('Missing page anchor');
      return data.passages[hit.page-1].id;
    }), 5);
  });
}

const { rows, ...result } = values.scifact ? benchmarkSciFact(values.scifact) : await benchmarkPdf();
console.log(JSON.stringify({node:process.version, dataset:values.scifact?'scifact-test':'pdf-pages', ...result,
  ...(values['terms-root'] ? {ablation:'separate-query-terms'} : {}),
  ...(values.details ? {rows} : {})}, null, 2));
