import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, existsSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { HUB_URL } from '../../shared/protocol.ts';
import { createHub } from './server.ts';
import { openStore } from './store.ts';

const day=86_400_000;
const image=(text:string)=>'data:image/png;base64,'+Buffer.from(text).toString('base64');
const inspect={action:'inspect',protected:[]} as const;
function fixture(t:TestContext) {
  const dir=mkdtempSync(join(tmpdir(),'pellucid-attachments-'));
  let store=openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const now=Date.now()+600_000;
  const source=store.capture({title:'Test',url:'https://example.org/test',markdown:'test'});
  return {dir,store,now,id:source.id,
    reopen(){store.db.close();store=openStore(dir);return store;},
    check(time=now,protectedNames:string[]=[]){return store.sweepAttachments({...inspect,protected:protectedNames},time);},
    maintain(time:number){return store.sweepAttachments({action:'maintain',protected:[]},time);},
    clean(stamp:string){return store.sweepAttachments({action:'clean',protected:[],stamp},now);},
  };
}

test('shared annotation and chat captures survive until seven days after their last reference disappears',t=>{
  const {store,id,check,maintain,reopen,now}=fixture(t);
  const name=store.saveAsset(image('shared'));
  const anchor={exact:'test',start:0,prefix:'',suffix:'',pageHash:'0'.repeat(16),imageAsset:name};
  const annotation=randomUUID(), turn=randomUUID();
  store.addAnnotation(id,{id:annotation,anchor});
  store.saveTurn(id,{id:turn,question:'Q',answer:'A',citations:[],selection:anchor});
  store.deleteAnnotation(id,annotation);
  assert.equal(check().count,0);
  store.deleteTurn(id,turn);
  assert.equal(check().bytes,6);
  assert.equal(maintain(now+7*day-1).removed,0);
  const restarted=reopen();
  assert.equal(maintain(now+7*day).removed,1);
  assert.equal(restarted.hasAsset(name),false);
  assert.equal(check(now+8*day).count,0);
});

test('reuse between scans resets retention, including notes, cleared chats and restored draft images',t=>{
  const {store,id,check,maintain,now}=fixture(t);
  const name=store.saveAsset(image('reuse'));
  assert.equal(check(Date.now()).count,0);
  assert.equal(check().count,1);
  store.saveNote(id,'![](assets/'+name+')',0);
  store.saveNote(id,'plain',1);
  assert.equal(maintain(now+8*day).removed,0);
  store.saveTurn(id,{id:randomUUID(),question:'Q',answer:name,citations:[]});
  store.clearTurns(id);
  assert.equal(maintain(now+16*day).removed,0);
  assert.equal(check(now+19*day,[name]).count,0);
  assert.equal(maintain(now+24*day).removed,0);
  assert.equal(maintain(now+31*day).removed,1);
});

test('cleaning rejects stale lists and preserves trash, historical archives and unresolved sync references',t=>{
  const {store,id,check,clean,now,maintain}=fixture(t);
  const [trash,archive,conflict,pending,unused]=['trash','archive','conflict','pending','unused'].map(key=>store.saveAsset(image(key))) as [string,string,string,string,string];
  const old=check();
  assert.equal(old.count,5);
  store.saveNote(id,'![](assets/'+trash+')',0);
  store.trashSource(id);
  const url='https://example.org/archive';
  store.capture({url,title:'Archive',markdown:'![](assets/'+archive+')'});
  store.capture({url,title:'Archive',markdown:'New version'});
  store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote) VALUES(?,1,?)').run('x',JSON.stringify({note:conflict}));
  store.db.prepare('INSERT INTO sync_base(key,rev,hashes) VALUES(?,1,?)').run('y',JSON.stringify({['image:'+pending]:'1'}));
  assert.equal(clean(old.stamp).changed,true);
  assert.equal(store.hasAsset(unused),true);
  const fresh=check();
  assert.equal(fresh.count,1);
  assert.equal(clean(fresh.stamp).removed,1);
  assert.equal(store.hasAsset(unused),false);
  assert.equal(maintain(now+8*day).count,0);
  for (const name of [trash,archive,conflict,pending]) assert.ok(store.hasAsset(name));
});

test('permanent deletion respects a re-staged screenshot and sync references',t=>{
  const {store,id}=fixture(t);
  const staged=store.saveAsset(image('staged'));
  const synced=store.saveAsset(image('synced'));
  store.saveNote(id,'![](assets/'+staged+')\n![](assets/'+synced+')',0);
  store.saveAsset(image('staged'));
  store.db.prepare('INSERT INTO sync_base(key,rev,hashes) VALUES(?,1,?)').run('other',JSON.stringify({['image:'+synced]:'1'}));
  store.trashSource(id);
  store.purgeSource(id);
  assert.ok(store.hasAsset(staged));
  assert.ok(store.hasAsset(synced));
});

test('unreadable archives stop collection, and unrelated, linked or modified files cannot be removed',t=>{
  const {store,dir,check,maintain,now}=fixture(t);
  const name=store.saveAsset(image('image'));
  const path=join(dir,'assets',name);
  const other=join(dir,'assets','other.png');
  writeFileSync(other,'other');
  linkSync(path,join(dir,'linked.png'));
  assert.equal(check().count,0);
  rmSync(join(dir,'linked.png'));
  assert.equal(check().count,1);
  writeFileSync(path,'changed');
  assert.equal(maintain(now+8*day).removed,0);
  assert.equal(maintain(now+16*day).failed,1);
  const digest=store.db.prepare('SELECT hash FROM versions').get()!.hash;
  writeFileSync(join(dir,'archive',digest+'.md'),'modified');
  assert.throws(()=>maintain(now+17*day),/Incomplete/);
  assert.ok(existsSync(path) && existsSync(other));
});

test('the attachment API requires desktop credentials and a matching manual preview',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pellucid-attachments-api-'));
  const store=openStore(dir);
  const name=store.saveAsset(image('manual'));
  store.sweepAttachments({action:'inspect',protected:[]},Date.now()+600_000);
  store.db.close();
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private'});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const call=(payload:object,settings='private')=>hub.inject({method:'POST',url:'/v1/storage/attachments',payload,
    headers:{host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':settings}});
  assert.equal((await call(inspect,'')).statusCode,403);
  assert.equal((await call({action:'clean',protected:[]})).statusCode,400);
  assert.equal((await call({...inspect,protected:['../other.png']})).statusCode,400);
  const result=(await call(inspect)).json();
  assert.equal(result.count,1);
  assert.equal((await call({action:'clean',protected:[name],stamp:result.stamp})).json().changed,true);
  assert.ok(existsSync(join(dir,'assets',name)));
  const fresh=(await call(inspect)).json();
  assert.equal((await call({action:'clean',protected:[],stamp:fresh.stamp})).json().removed,1);
  assert.equal(existsSync(join(dir,'assets',name)),false);
});

test('preview reports incomplete archives and resumes after repair without deleting images',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pellucid-attachment-repair-'));
  const store=openStore(dir);
  const name=store.saveAsset(image('capture'));
  const markdown='![](assets/'+name+')';
  store.capture({title:'Article',url:'https://example.org/example',markdown});
  const hash=String(store.db.prepare('SELECT hash FROM versions').get()!.hash);
  const file=join(dir,'archive',hash+'.md');
  const hubToken='private';
  store.db.close();
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:hubToken});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const call=()=>hub.inject({method:'POST',url:'/v1/storage/attachments',payload:inspect,
    headers:{host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':hubToken}});
  writeFileSync(file,'damaged');
  assert.equal((await call()).json().attachmentIncomplete,true);
  writeFileSync(file,markdown);
  assert.equal((await call()).json().count,0);
  assert.ok(existsSync(join(dir,'assets',name)));
});
