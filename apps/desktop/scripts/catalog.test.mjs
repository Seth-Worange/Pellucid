import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalogCounts, matchesView, filterTitles, sourceOrder } from '../src/catalog.ts';

const rows=[
  {id:'a',title:'Alpha', url:'https://example.org/path', noteTitleOverride:'重点_50%',noteTitle:'Zulu', collection:'Study',annotationCount:1,turnCount:0,insightCount:0,updatedAt:'2026-01-02'},
  {id:'b',title:'Beta',url:'https://example.org/abc',collection:' ',annotationCount:0,turnCount:2,insightCount:0,updatedAt:'2026-01-01'},
  {id:'c',title:'Charlie',url:'local://note/c',pinned:true,annotationCount:0,insightCount:0,updatedAt:'2025-09-07'},
];
const ids=items=>items.map(item=>item.id);

test('title filtering accepts literal punctuation, URL and manual note titles',()=>{
  assert.equal(filterTitles(rows,'  '),rows);
  assert.deepEqual(ids(filterTitles(rows,'  alPhA ')),['a']);
  assert.deepEqual(ids(filterTitles(rows,'/ABC')),['b']);
  assert.deepEqual(ids(filterTitles(rows,'重点_50%')),['a']);
  assert.deepEqual(ids(filterTitles(rows,'%',true)),[]);
  assert.deepEqual(ids(filterTitles(rows,'_X')),[]);
});

test('library filters agree with home counts and keep notes, activity and pin ordering distinct',()=>{
  const counts=catalogCounts(rows);
  assert.deepEqual(counts,{all:3,pinned:1,unfiled:2,active:2});
  for (const [view,n] of Object.entries(counts)) assert.equal(rows.filter(row=>matchesView(row,view)).length,n);
  assert.deepEqual(ids(rows.filter(row=>matchesView(row,'notes'))),['a','c']);
  assert.deepEqual(ids(rows.toSorted(sourceOrder('recent','en'))),['c','a','b']);
  assert.deepEqual(ids(rows.toSorted(sourceOrder('activity','en'))),['c','b','a']);
  assert.deepEqual(ids(rows.toSorted(sourceOrder('title','en'))),['c','a','b']);
  assert.deepEqual(ids(rows.toSorted(sourceOrder('title','en',true))),['c','b','a']);
});
