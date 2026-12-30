// Usage: node scripts/agent-eval/support.mjs --hotpot FILE.parquet [--output FILE.json]
// Or pass --qasper FILE.json. Only public input text reaches retrieval.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { prepareDocumentSearch } from '../../apps/hub/document-search.ts';
import { topIndices } from '../../apps/hub/passage-ranking.ts';
import { benchmarkQasper, scoreQasper } from './qasper.mjs';

const {values} = parseArgs({options:{hotpot:{type:'string'},qasper:{type:'string'},output:{type:'string'},
  python:{type:'string',default:process.platform==='win32'?'python':'python3'}}});
assert.ok(Boolean(values.qasper) !== Boolean(values.hotpot),'Supply one input dataset');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const rows = [];
function measure(search, id, group, grade) {
  const direct = search.results();
  const start = performance.now();
  const augmented = search.supported();
  const ms = performance.now()-start;
  assert.deepEqual(augmented.slice(0,direct.length),direct);
  assert.ok(augmented.length <= direct.length + 2);
  // Same number of passage slots. Use ordinary BM25 order, then nearest
  // neighbours when there are fewer positive matches than slots.
  const scores = search.rank(search.scores);
  const ids = topIndices(scores,augmented.length);
  const directIds = ids.slice(0,direct.length);
  for (let distance=1; ids.length<augmented.length && distance<scores.length; distance++) {
    for (const i of directIds) for (const next of [i+distance,i-distance]) {
      if (ids.length<augmented.length && next>=0 && next<scores.length && !ids.includes(next)) ids.push(next);
    }
  }
  assert.equal(ids.length,augmented.length);
  const summarize = hits => ({...grade(hits),chars:hits.reduce((n,h)=>n+h.text.length,0)});
  rows.push({id,group,ms,extra:augmented.length-direct.length,direct:summarize(direct),
    matched:summarize(ids.map(search.hit)),augmented:summarize(augmented)});
}

const fingerprint=hash(readFileSync(values.qasper ?? values.hotpot));
if (values.qasper) {
  await benchmarkQasper(values.qasper,'.',false,(store,source,text,row)=>{
    const search=prepareDocumentSearch(store,source,undefined,undefined,text);
    measure(search,row.id,row.group,hits=>{
      const {complete,recall}=scoreQasper(hits.map(h=>h.page),row.relevant,7);
      return {complete,recall};
    });
  });
} else {
  // HotpotQA distractor validation, CC BY-SA 4.0. No ordering by gold labels,
  // question type or answer. Parquet reader drops the answer column entirely.
  const lines = execFileSync(values.python,['-c',String.raw`
import json,sys,pyarrow.parquet as pq
for batch in pq.ParquetFile(sys.argv[1]).iter_batches(columns=['id','type','question','context','supporting_facts']):
    for r in batch.to_pylist(): print(json.dumps(r,ensure_ascii=True))
`,values.hotpot],{encoding:'utf8',maxBuffer:100*1024*1024}).trim().split('\n');
  const compact=s=>s.replace(/\s+/gu,'');
  for (const line of lines) {
    const {id,question,type,context,supporting_facts:gold}=JSON.parse(line);
    const items=context.title.map((title,i)=>({title,sentences:context.sentences[i],key:hash(id+'\n'+title)}));
    items.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);
    const pages=items.map(({title,sentences},i)=>({page:i+1,text:title+'\n'+sentences.join(' ')}));
    const store={pdfIndex:()=>({indexedPages:pages.length,textChars:pages.reduce((n,p)=>n+p.text.length,0)}),
      pdfPages:()=>pages};
    const search=prepareDocumentSearch(store,{kind:'pdf',versionId:id},undefined,undefined,question);
    // Require every gold sentence, from its source title, in returned text.
    // A correct article alone is not a hit if its supporting sentence is absent.
    const refs=gold.title.map((title,i)=>{
      const idx=items.findIndex(item=>item.title===title);
      const sentence=items[idx]?.sentences[gold.sent_id[i]];
      return sentence?.trim() ? {page:idx+1,exact:compact(sentence)} : null;
    });
    const grade=hits=>{
      const snippets=hits.map(h=>({page:h.page,text:compact(h.text)}));
      const found=refs.filter(ref=>ref && snippets.some(h=>h.page===ref.page && h.text.includes(ref.exact))).length;
      return {complete:Number(found===refs.length),recall:found/refs.length};
    };
    assert.ok(refs.length);
    measure(search,id,type,grade);
    rows.at(-1).unmapped=refs.some(r=>!r);
  }
}
function report(items) {
  const mean=f=>Number((items.reduce((sum,r)=>sum+f(r),0)/items.length).toFixed(5));
  const count=f=>items.filter(f).length;
  const groups=Object.fromEntries(['direct','matched','augmented'].map(key=>[key,{
    complete:count(r=>r[key].complete),recall:mean(r=>r[key].recall),chars:Math.round(mean(r=>r[key].chars)),
  }]));
  const times=items.map(r=>r.ms).sort((a,b)=>a-b);
  return {n:items.length,unmapped:count(r=>r.unmapped),expanded:count(r=>r.extra),...groups,
    winsVsMatched:count(r=>r.augmented.complete>r.matched.complete),
    lossesVsMatched:count(r=>r.augmented.complete<r.matched.complete),
    p95RankAndCiteMs:Number(times[Math.ceil(.95*items.length)-1].toFixed(3))};
}
assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
const summary={node:process.version,fingerprint,overall:report(rows),
  groups:Object.fromEntries([...Map.groupBy(rows,r=>r.group)].map(([name,items])=>[name,report(items)]))};
console.log(JSON.stringify(summary,null,2));
if(values.output) writeFileSync(values.output,JSON.stringify({...summary,rows}));
