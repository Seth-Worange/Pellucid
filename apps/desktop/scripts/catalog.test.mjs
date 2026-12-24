import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectionLabels, sourceOrder } from '../src/catalog.ts';
import { libraryRows, searchParams } from '../../../shared/library-view.ts';

const rows=[
  {id:'a',title:'Alpha', url:'https://example.org/path', noteTitleOverride:'重点_50%',noteTitle:'Zulu', collection:'Study',annotationCount:1,turnCount:0,insightCount:0,updatedAt:'2026-01-02'},
  {id:'b',title:'Beta',url:'https://example.org/abc',collection:' ',annotationCount:0,turnCount:2,insightCount:0,updatedAt:'2026-01-01'},
  {id:'c',title:'Charlie',url:'local://note/c',pinned:true,annotationCount:0,insightCount:0,updatedAt:'2025-09-07'},
];
const filter={type:'all',scope:'all',collection:'all'};
const find=(query='',opts={},hits=[])=>libraryRows(rows,{...filter,...opts},query,hits);
const ids=items=>items.map(row=>row.item.id);

test('titles accept literal punctuation, URLs and note names without leaking internal URLs',()=>{
  assert.deepEqual(ids(find('  alPhA ')),['a']);
  assert.deepEqual(ids(find('/ABC')),['b']);
  assert.deepEqual(ids(find('重点_50%')),['a']);
  assert.deepEqual(ids(find('重点_50%',{type:'sources'})),[]);
  assert.deepEqual(ids(find('local://note')),[]);
  assert.deepEqual(ids(find('_X')),[]);
  assert.deepEqual(ids(find('alpha',{type:'notes'})),[]);
  assert.equal(find('zulu')[0].linked,true);
});

test('location and type intersect and each source has a single row',()=>{
  assert.deepEqual(ids(find()),['a','b','c']);
  assert.deepEqual(ids(find('',{type:'sources'})),['a','b']);
  assert.deepEqual(ids(find('',{type:'notes'})),['a','c']);
  assert.deepEqual(ids(find('',{type:'notes',collection:'Study'})),['a']);
  assert.deepEqual(ids(find('',{type:'notes',scope:'unfiled'})),['c']);
  assert.deepEqual(ids(find('',{type:'sources',scope:'pinned'})),[]);
  assert.deepEqual(find('',{type:'notes'}).map(r=>[r.label,r.note,r.linked]),[['Zulu',true,true],['Charlie',true,false]]);
  assert.deepEqual(ids(find('',{scope:'trash'})),[]);
});

test('note annotations open notes and never duplicate the source in combined search',()=>{
  const hits=[{sourceId:'a',hitKind:'annotation',anchor:{note:true}},{sourceId:'a',hitKind:'note'}];
  assert.deepEqual(ids(find('snippet',{},hits)),['a']);
  assert.equal(find('snippet',{},hits)[0].linked,true);
  assert.equal(find('snippet',{type:'notes'},hits)[0].hits.length,2);
  assert.equal(find('snippet',{type:'sources'},hits).length,0);
  assert.equal(find('snippet',{scope:'unfiled'},hits).length,0);
  assert.equal(searchParams(' ',{...filter,type:'notes'}),'');
  assert.equal(searchParams('needle',{...filter,scope:'trash'}),'');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(searchParams(' needle ',{...filter,type:'notes',collection:'A › B & C'}))),
    {q:'needle',type:'notes',collection:'A › B & C'});
});

test('sorting uses visible titles, pin priority, activity and recency',()=>{
  assert.deepEqual(ids(find().sort(sourceOrder('recent','en'))),['c','a','b']);
  assert.deepEqual(ids(find().sort(sourceOrder('activity','en'))),['c','b','a']);
  assert.deepEqual(ids(find().sort(sourceOrder('title','en'))),['c','a','b']);
  const mixed=find('snippet',{},[{sourceId:'a',hitKind:'note'},{sourceId:'b',hitKind:'document'}]);
  assert.deepEqual(ids(mixed.sort(sourceOrder('title','en'))),['b','a']);
});

test('compact labels distinguish names in sibling and nested collections',()=>{
  const paths=['AI','AI › AI','AI › Models','Reading › Models','AI › Experiments › Results'];
  assert.deepEqual([...collectionLabels(paths).values()],['AI','AI › AI','AI › Models','Reading › Models','Results']);
});

test('an item and its reading note appear once in each membership and common parent',()=>{
  const items=[{...rows[0],collection:'Study › A',extraCollections:['Study › B','Projects › C']}];
  for (const collection of ['Study','Study › A','Study › B','Projects','Projects › C']) {
    const result=libraryRows(items,{...filter,collection,type:'notes'},'');
    assert.deepEqual(ids(result),['a']);
    assert.ok(result[0].linked);
  }
  assert.deepEqual(libraryRows(items,{...filter,scope:'unfiled'},''),[]);
});
