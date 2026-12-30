import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allowEvidenceSupport, prepareContext, readLibrarySourcePassages, searchDocumentPassages } from './ai.ts';
import { supportingPassages } from './evidence-support.ts';
import { queryTerms, splitIntoCiteChunks } from './evidence-text.ts';
import { rankPassagesByRelevance } from './passage-ranking.ts';
import { openStore } from './store.ts';
import { indexNote, prepareDocumentSearch, readDocumentPageRange, sourceChunks, type SourceSnapshot } from './document-search.ts';

function fixture(t: {after(fn:()=>void):void}) {
  const dir = mkdtempSync(join(tmpdir(),'pellucid-search-'));
  const store = openStore(dir);
  t.after(() => { store.db.close(); rmSync(dir, {recursive:true,force:true}); });
  return store;
}

test('a long PDF follows one scoped identifier, with one extra FTS read and real page anchors', t => {
  const store = fixture(t);
  const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const pages = Array.from({length: 75}, () => 'filler '.repeat(240));
  pages[5] = 'The crater survey uses device PR-941.';
  pages[45] = 'PR-9410 is painted red.';
  pages[50] = 'PR-941 requires a permit from YZ-342.';
  pages[51] = 'YZ-342 headquarters are in Oakland.';
  store.savePdfPages(source.id, {versionId:source.versionId, digest:'a'.repeat(64),
    previousDigest:null, totalPages:pages.length, startPage:1, pages});
  const lookup = t.mock.method(store,'findPdfPages');
  const search = prepareDocumentSearch(store,source,undefined,undefined,'crater survey');
  assert.deepEqual(search.results().map(h=>h.page),[6]);
  assert.equal(lookup.mock.callCount(),1);
  const hits = search.supported();
  assert.equal(lookup.mock.callCount(),2);
  assert.deepEqual(hits.map(h=>h.anchor?.page),[6,51]);
  assert.equal(hits[1]!.anchor?.exact,pages[50]);
  const limited = prepareDocumentSearch(store,source,undefined,undefined,'crater survey',1,50);
  assert.deepEqual(limited.supported().map(h=>h.page),[6]);
  const input = {id:'qa',question:'crater survey'};
  const reading = store.reading(source.id);
  assert.deepEqual(prepareContext(store,reading,input,3000).citations.map(h=>h.anchor?.page),[6,51]);
  assert.deepEqual(prepareContext(store,reading,{...input,includeDocument:false},3000).citations,[]);
  assert.equal(allowEvidenceSupport({...input,excludeCitationIds:['E2']}),false);
});

test('note support respects virtual boundaries, offsets and existing evidence', () => {
  const body = ['灯塔计划改用「流沙协议」。','旧版规范','附录','清单','流沙协议规定每月审核一次。']
    .map(s=>s.padEnd(720,' ')).join('');
  const note = indexNote(body);
  const query = '灯塔计划';
  const starts = (options:Parameters<typeof note.search>[1])=>note.search(query,options).map(h=>h.anchor.start);
  assert.deepEqual(starts({}),[0]);
  assert.deepEqual(starts({support:true}),[0,2880]);
  assert.deepEqual(starts({support:true,page:1}),[0]);
  assert.deepEqual(starts({support:true,seen:h=>h.anchor?.start===2880}),[0]);
  assert.deepEqual(starts({support:true,page:2}),[]);
});

test('continuation requires an isolated heading and a contiguous, ordered body',()=>{
  const supporting = (title:string,page:number,ordered=true) => supportingPassages([
    {text:title,page:2},{text:'The safety checks are mandatory for every installation.',page}
  ],[0],new Float64Array([1,0]),['preparation'],'preparation',ordered);
  assert.deepEqual(supporting('## Preparation',3),[{index:1,reason:'continuation'}]);
  assert.deepEqual(supporting('Preparation\nWe already have instructions.',3),[]);
  assert.deepEqual(supporting('Preparation',4),[]);
  assert.deepEqual(supporting('Preparation',3,false),[]);
});

test('coverage needs a shared subject and cannot spend both slots on the same missing term',()=>{
  const chunks = ['harbor sonar calibration','sonar outage','harbor sonar outage','harbor sonar outage repeated'];
  const results = supportingPassages(chunks.map(text=>({text})),[0],new Float64Array([9,8,7,6]),
    ['harbor','sonar','outage'],'harbor sonar outage',true);
  assert.deepEqual(results,[{index:2,reason:'coverage'}]);
});

test('long PDF shortlists respect whole acronyms and allow single-character queries', t => {
  const store = fixture(t);
  const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const pages = Array.from({length: 60}, () => 'training '.repeat(200));
  pages[53] = '关于 AI 的信息熵';
  store.savePdfPages(source.id, {versionId:source.versionId, digest:'a'.repeat(64),
    previousDigest:null, totalPages:pages.length, startPage:1, pages});
  assert.ok(store.pdfIndex(source.versionId).textChars > 96_000);
  for (const term of ['熵', 'AI']) {
    const search = (end?:number) => searchDocumentPassages(store,source,undefined,undefined,term,undefined,end);
    assert.deepEqual(search().map(hit=>hit.page), [54], term);
    assert.deepEqual(search(53), []);
  }
});

test('repeated note passages retain their offsets and do not shift subsequent page boundaries', () => {
  const unit = 'echo '.repeat(144);
  const note = indexNote(unit.repeat(5) + 'last');
  assert.deepEqual(note.read(2).map(hit => hit.anchor.start), [2880,3600]);
  assert.deepEqual(note.search('echo').map(hit => hit.anchor.start), [0,720,1440,2160,2880]);
  assert.deepEqual(note.sample(3).map(hit => hit.anchor.start), [0,2160,3600]);
  assert.deepEqual(note.search('echo',{page:2}).map(hit => hit.anchor.start), [2880]);
  assert.deepEqual(note.search('last',{endPage:1}), []);
  assert.deepEqual(note.read(3), []);
});

test('virtual page range, live revision and query weights are isolated from the reused index', t => {
  const store = fixture(t);
  const url = 'https://example.org/doc';
  const body = Array.from({length:6}, (_,i)=>'their topic section'+i+' '+'x'.repeat(250)).join('\n\n');
  const source = store.capture({url,title:'Guide',markdown:body});
  const snapshot:SourceSnapshot={archive:()=>body,chunks:sourceChunks()};
  const run=(q:string,p?:number,end?:number,live=body) =>
    prepareDocumentSearch(store,source,live,url,q,p,end,undefined,snapshot);
  const initial=run('their topic');
  const index=snapshot.lexical;
  assert.ok(index);
  initial.scores.fill(0);
  assert.deepEqual(run('their').scores,prepareDocumentSearch(store,source,body,url,'their').scores);
  assert.ok(run('their topic').scores.every(s=>s>0));
  assert.equal(run('section4',undefined,1).results().length,0);
  assert.equal(run('section0',2).results().length,0);
  assert.equal(run('section4',2).results()[0]?.text,readDocumentPageRange(store,source,body,url,2)[0]?.text);
  assert.equal(snapshot.lexical,index);
  assert.deepEqual(readLibrarySourcePassages(store,source,undefined,3),[]);
  assert.deepEqual(run('their',undefined,undefined,'new version').results(),[]);
  assert.notEqual(snapshot.lexical,index);
});

test('neighbour support preserves exact hits, never promotes zeroes and respects a sharp tail cutoff', t => {
  const store = fixture(t);
  const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const pages = ['alpha beta', 'alpha', 'alpha '.repeat(32), 'beta '.repeat(40), 'other', 'omega', 'other'];
  store.savePdfPages(source.id, {versionId:source.versionId, digest:'a'.repeat(64),
    previousDigest:null, totalPages:pages.length, startPage:1, pages});
  const search = (q:string) => prepareDocumentSearch(store,source,undefined,undefined,q);
  const ordered = search('alpha beta').rank(Float64Array.of(1,1,1,1,0,0,0));
  assert.ok(ordered[0]! >= 1 && ordered[1]! < 1 && ordered[2]! > 1);
  assert.deepEqual([...ordered.slice(4)], [0,0,0]);
  const single = search('alpha');
  for (const scores of [Float64Array.of(1,1,1,1,1,.55,.51), Float64Array.of(1,.8,.6,.5,.45,.37,.32)])
    assert.equal(single.results(scores, () => true).length, 5);
  assert.equal(single.results(new Float64Array(7).fill(1), () => false).length, 5);
});

test('PDF ranking makes room for other pages without hiding strong repeats or altering single-page scores', t => {
  const store=fixture(t);
  const source=store.importPdf({base64:Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const pages=['x'.repeat(3400),'x','x','x','x'];
  store.savePdfPages(source.id,{versionId:source.versionId,digest:'a'.repeat(64),
    previousDigest:null,totalPages:pages.length,startPage:1,pages});
  const search=prepareDocumentSearch(store,source,undefined,undefined,'x');
  const scores=Float64Array.of(1,1,.9,.8,.7,.6,.95,.9,.85,.7);
  assert.equal(search.texts.length,scores.length);
  assert.deepEqual(search.results(scores).map(h=>h.page),[1,2,3,4,5]);
  assert.equal(search.rank(scores)[0],1);
  assert.equal(scores[1],1);
  scores[1]=2;
  scores[0]=1.9;
  assert.deepEqual(search.results(scores).map(h=>h.page),[1,1,2,3,4]);
  const single=prepareDocumentSearch(store,source,undefined,undefined,'x',1);
  const local=scores.slice(0,6);
  assert.deepEqual(single.rank(local),local);
});

test('an end-only page limit also applies when searching the parsed PDF fallback', t => {
  const store = fixture(t);
  const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const archive = () => '## 第 1 页\n\nshared alpha\n\n## 第 2 页\n\nshared beta';
  const hits = searchDocumentPassages(store, source, undefined, undefined, 'shared', undefined, 1, archive);
  assert.deepEqual(hits.map(h => h.page), [1]);
  assert.doesNotMatch(hits[0]!.text, /beta/);
});

test('a late intersection of short Chinese terms survives the page cutoff within the requested version and range', t => {
  const store = fixture(t);
  const source = store.importPdf({base64: Buffer.from('%PDF-1.7\n%%EOF').toString('base64')});
  const pages = Array.from({length:80},(_,i) => i === 69 ? '向量 检索 召回' : '向量 背景 ' + i);
  store.savePdfPages(source.id, {versionId:source.versionId, digest:'a'.repeat(64),
    previousDigest:null, totalPages:pages.length, startPage:1, pages});
  const hits = searchDocumentPassages(store,source,undefined,undefined,'向量 检索 召回');
  assert.equal(hits[0]?.anchor?.page,70);
  assert.ok(hits[0]?.anchor?.exact.includes('召回'));
  assert.ok(!store.findPdfPages(source.versionId,['向量','检索'],1,69).some(row => row.page === 70));
  assert.deepEqual(store.findPdfPages('wrong',['检索','vector'],1,80),[]);
});

test('long unpunctuated paragraphs return the actual matched passage and a usable citation on both tool paths', t => {
  const store = fixture(t);
  const markdown = '甲'.repeat(359) + '🧭' + 'x'.repeat(1600) + ' endneedle v2.1';
  const source = store.capture({url:'https://example.org/evidence',title:'Guide',markdown});
  const chunks = splitIntoCiteChunks(markdown);
  assert.ok(chunks.every(c => c.text.length <= 360 && c.text.isWellFormed()));
  assert.equal(chunks.map(c=>c.text).join(''),markdown);
  for (const hits of [searchDocumentPassages(store,source,undefined,undefined,'endneedle'),
    readLibrarySourcePassages(store,source,'endneedle')]) {
    assert.ok(hits[0]?.text.includes('endneedle'));
    const exact = hits[0]?.anchor?.exact;
    assert.ok(exact && exact.includes('endneedle') && markdown.includes(exact));
  }
  assert.ok(store.retrieve(source.versionId,['endneedle'])[0]?.includes('endneedle'));
});

test('a long live page with no shared terms supplies a bounded overview without fabricating search hits', t => {
  const store = fixture(t);
  const url = 'https://example.org/long';
  const source = store.capture({url, title:'Guide', markdown:'old content'});
  const text = Array.from({length:30}, (_, i) => 'section-' + i + ' ' + '内容'.repeat(120)).join('\n\n');
  const input = { id:'overview', question:'Summarize', livePage:{url,text} };
  const reading = store.reading(source.id);
  const {citations} = prepareContext(store, reading, input, 3000);
  assert.ok(citations.length > 1 && citations.length <= 4);
  assert.ok(citations[0]?.text.includes('section-0 '));
  assert.ok(citations.at(-1)?.text.includes('section-29 '));
  assert.deepEqual(searchDocumentPassages(store,source,text,url,input.question), []);
  assert.deepEqual(prepareContext(store,reading,{...input,includeDocument:false},3000).citations, []);
});

test('irrelevant private comments cannot exhaust the evidence budget of a direct question', t => {
  const store = fixture(t);
  const source = store.capture({url:'https://example.org/item',title:'Test',markdown:'the intended evidence'});
  const reading = store.reading(source.id);
  reading.annotations = Array.from({length:6}, (_,i)=>({
    id:String(i),versionId:source.versionId, color:'amber', comment:'',
    anchor:{start:0,prefix:'',suffix:'',pageHash:'x',exact:'private '.repeat(65)},
  }));
  const context = prepareContext(store,reading,{id:'qa',question:'What is the intended evidence?'},3000);
  assert.deepEqual(context.citations.map(c=>c.text),['the intended evidence']);
});

test('retrieval preserves IDs, discriminates short tokens and avoids matching generated page labels', () => {
  assert.ok(queryTerms('how do I use ABC-123_v2?').includes('abc-123_v2'));
  assert.ok(!queryTerms('how do I use ABC-123_v2?').includes('how'));
  assert.deepEqual(rankPassagesByRelevance(['A model','a modelled object'],['models']), ['A model']);
  assert.deepEqual(rankPassagesByRelevance(['Atlantic'],['atlas']),[]);
  assert.deepEqual(rankPassagesByRelevance(['## 第 27 页\n\nIntro'],['27']),[]);
  assert.deepEqual(rankPassagesByRelevance(['pair','the AI lab','rail'],['ai']),['the AI lab']);
  assert.deepEqual(rankPassagesByRelevance(['common '.repeat(20),'common rare'],['rare','common'])[0],'common rare');
});
