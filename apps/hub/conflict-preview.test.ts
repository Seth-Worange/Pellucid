import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openStore } from './store.ts';
import { fingerprints, snapshot } from './sync/document.ts';
import { conflictPreview, previewChanges } from './sync/conflict-preview.ts';

test('preview isolates the edited note from auto-merged answers and unchanged text', () => {
  const original = { meta:'{}', title:'{"title":"Document"}', note:'base' };
  const long = 'paragraph\n'.repeat(600);
  const local = {...original,note:long+'mine'};
  const cloud = {...original,note:long+'theirs','turns:id':'{"question":"additional","answer":"only on B"}'};
  const preview = previewChanges(randomUUID(),local,cloud,fingerprints(original));
  assert.deepEqual(preview,{total:1,changes:[{field:'note',local:local.note,cloud:cloud.note}]});
});

test('preview shows conflicting answers past character 500, but not private reasoning',()=>{
  const common = 'a'.repeat(900);
  const turn = (text:string) => JSON.stringify({question:'Why?',answer:common+text,thinking:'hidden'});
  const a = {meta:'{}','turns:k':turn('local')}, b = {meta:'{}','turns:k':turn('cloud')};
  const preview = previewChanges(randomUUID(),a,b,{});
  assert.deepEqual(preview.changes,[{field:'turns',local:'Why?\n'+common+'local',cloud:'Why?\n'+common+'cloud'}]);
});

test('invalid markers never masquerade as a text conflict or a deletion', t=>{
  const dir=mkdtempSync(join(tmpdir(),'pellucid-compare-'));
  const store=openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const key=store.createNote('Test').id;
  store.saveNote(key,'private note',0);
  const put=store.db.prepare('INSERT OR REPLACE INTO sync_conflicts(key,rev,remote) VALUES(?,1,?)');
  for (const [body,issue] of [[{invalid:''},'incomplete'],[{unsupported:''},'unsupported'],[{meta:'untrusted'},'unsupported']] as const) {
    put.run(key,JSON.stringify(body));
    const preview=conflictPreview(store,key,true,false);
    assert.equal(preview.issue,issue);
    assert.equal(preview.cloud.invalid,true);
    assert.equal(preview.local.text,'');
    assert.equal(preview.local.purged,false);
    assert.equal(preview.changes,undefined);
  }
  put.run(key,'{}');
  assert.equal(conflictPreview(store,key,true,false).cloud.purged,true);
  assert.equal(snapshot(store,key).note,'private note');
});

test('a document with many fields has a bounded, counted preview',()=>{
  const entries=Object.fromEntries(Array.from({length:70},(_,i)=>['turns:'+i,JSON.stringify({question:'Q',answer:'A'})]));
  const preview=previewChanges(randomUUID(),entries,{}, {});
  assert.equal(preview.changes.length,24);
  assert.equal(preview.total,70);
});

test('duplicate URLs compare the two archives as one change and omit independent additions',()=>{
  const capture=(text:string)=>{
    const versionId=randomUUID();
    return {meta:JSON.stringify({kind:'web',url:'https://example.org/',versionId}),['version:'+versionId]:text};
  };
  const local={...capture('offline A'),note:'new on A'};
  const remote={...capture('offline B'),'turns:x':JSON.stringify({question:'Q',answer:'A'})};
  const {changes}=previewChanges(randomUUID(),local,remote,{},randomUUID());
  assert.deepEqual(changes,[{field:'version',local:'offline A',cloud:'offline B'}]);
});
