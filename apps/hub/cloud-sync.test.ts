import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createHub } from './server.ts';
import { hash,HttpError,openStore } from './store.ts';
import { replica,type Rpc } from './sync/replica.ts';
import { noteLeases } from './sync/note-leases.ts';
import { syncSchedule } from './sync/schedule.ts';
import { fileBudget, fileLimits, syncFiles } from './sync/files.ts';
import { cloudSession, CloudOffline } from './sync/session.ts';
import { adminConsoleUrl, fileWorkerOrigin, validNewPassword } from '../../shared/cloud-sync.ts';
import { HUB_URL,MAX_NOTE_CHARS,WEB_LIVE_ARCHIVE } from '../../shared/protocol.ts';
import type { Parts } from './sync/document.ts';

function directory() {
  return mkdtempSync(join(tmpdir(),'pellucid-sync-test-'));
}
function library(t: TestContext) {
  const dir = directory();
  const store = openStore(dir);
  t.after(() => {store.db.close();rmSync(dir,{recursive:true,force:true});});
  const sync = replica(store);
  return { dir,store,sync };
}

function service() {
  const rows = new Map<string,{rev:number;body:Parts}>();
  let clock=0;
  const rpc:Rpc = async (op,args) => {
    const key = String(args.key);
    const current = rows.get(key);
    if (op === 'changes') return [...rows].map(([key,{rev}])=>({key,rev})).filter(r=>r.rev>Number(args.cursor)).sort((a,b)=>a.rev-b.rev).slice(0,64);
    if (op === 'read_many') return (args.keys as string[]).map(key=>({key,...rows.get(key)}));
    if (op === 'read') return current;
    assert.equal(op,'push');
    if ((current?.rev ?? 0)!==args.base) return {...current,conflict:true};
    const body = {...current?.body,...args.patch as Parts};
    for (const field of args.remove as string[]) delete body[field];
    const rev = ++clock;
    rows.set(key,{body,rev});
    return {rev};
  };
  return {rpc,rows};
}

test('a locked note waits without blocking unrelated work or advancing the pull cursor on hand-off',async t=>{
  const {store,sync}=library(t), {rows,rpc}=service();
  const locked=store.createNote('Busy').id;
  const other=store.createNote('Ready').id;
  sync.enable('one',false);
  let attempts=0;
  const guarded:Rpc=async (op,args)=>{
    if (op==='push' && args.key===locked) { attempts++; return {locked:true}; }
    return rpc(op,args);
  };
  await sync.sync(guarded);
  assert.ok(rows.has(other));
  assert.equal(sync.pending(),1);
  assert.equal(sync.due(),false);
  await sync.sync(guarded);
  assert.equal(attempts,1);
  const {cursor}=sync.state();
  await sync.sync(rpc,undefined,{key:locked});
  assert.ok(rows.has(locked));
  assert.equal(sync.pending(),0);
  assert.equal(sync.state().cursor,cursor);
});

test('a reading note rename and body change roll back or sync together', async t => {
  const a = library(t), b = library(t), { rpc } = service();
  const { id } = a.store.capture({ url: 'https://example.org/course', title: 'Course', markdown: 'Course text' });
  const old = '# Old title\n\nOriginal';
  a.store.saveNote(id, old, 0);
  for (const side of [a, b]) {
    side.sync.enable('one', false);
    await side.sync.sync(rpc);
  }
  const body = '# CS336 Learning\n\n## Chapter 2\n\n## Chapter 3';
  const save = () => a.store.saveNote(id, body, 1, { from: 'Old title', to: 'CS336 Learning' });
  a.store.db.exec(`CREATE TEMP TRIGGER block_rename AFTER UPDATE OF note_title_override ON sources
    BEGIN SELECT RAISE(ABORT, 'rename failed'); END`);
  assert.throws(save, /rename failed/);
  assert.deepEqual(a.store.noteVersion(id), { body: old, revision: 1 });
  assert.equal(a.store.source(id).noteTitleOverride, null);
  assert.equal(a.sync.pending(), 0);
  a.store.db.exec('DROP TRIGGER block_rename');
  assert.equal(save().saved, true);
  assert.equal(a.sync.pending(), 1);
  await a.sync.sync(rpc);
  await b.sync.sync(rpc);
  assert.equal(b.store.noteVersion(id).body, body);
  assert.equal(b.store.source(id).title, 'Course');
  assert.equal(b.store.source(id).noteTitleOverride, 'CS336 Learning');
  assert.equal(b.store.listSources()[0]?.noteTitle, 'CS336 Learning');
});

test('opening a synced note reuses text and leaves pending uploads for hand-off', async t => {
  const a=library(t), b=library(t), {rpc,rows}=service();
  const key=a.store.createNote('Hand-off').id, note='paragraph '.repeat(4000);
  a.store.saveNote(key,note,0);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  b.store.updateSource(key,{pinned:true});
  a.store.updateSource(key,{title:'Remote title'});
  await a.sync.sync(rpc);
  const {rev,body}=rows.get(key)!;
  const cursor=b.sync.state().cursor;
  const acquire:Rpc=async()=>assert.fail('unexpected full read or push');
  acquire.readDelta=async ([request])=>{
    assert.equal(request.key,key);
    assert.match(request.have.note,/^[a-f0-9]{64}$/);
    const patch={...body};
    delete patch.note;
    return [{key,rev,body:patch,same:['note'],hidden:[],total:Object.keys(body).length}];
  };
  await b.sync.sync(acquire,{receive:async()=>{},prepare:async()=>assert.fail('upload during acquisition')},{key,rev});
  assert.equal(b.store.source(key).title,'Remote title');
  assert.equal(b.store.noteVersion(key).body,note);
  assert.equal(b.sync.state().cursor,cursor);
  assert.equal(b.sync.pending(),1);
  await b.sync.sync(rpc,undefined,{key});
  assert.equal(rows.get(key)?.body.pinned,'1');
  assert.equal(b.sync.pending(),0);
});

test('a stale synced note cannot enter editing over a conflicting local draft',async t=>{
  const a=library(t), b=library(t), {rpc,rows}=service();
  const key=a.store.createNote('Conflict').id;
  a.store.saveNote(key,'original',0);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  a.store.saveNote(key,'cloud',1);
  b.store.saveNote(key,'local',1);
  await a.sync.sync(rpc);
  let released=false;
  const leases=noteLeases(b.store,{
    managed:()=>true,session:()=>'one',
    rpc:async (_op,args)=>{
      if (args.action==='finish') released=true;
      return {state:'editing',rev:rows.get(key)!.rev};
    },
    transfer:async (key,_auth,rev)=>{await b.sync.sync(rpc,undefined,{key,rev});},
  });
  const result=await leases.command(key,{action:'start',client:randomUUID()});
  assert.equal(result.state,'conflict');
  assert.ok(released);
  assert.equal(leases.editing(key),false);
  assert.equal(b.store.noteVersion(key).body,'local');
  assert.equal(rows.get(key)?.body.note,'cloud');
});

test('a fresh draft queues its first autosave behind session restore and the editing lease',async t=>{
  const {store}=library(t),login=Promise.withResolvers<void>(),grant=Promise.withResolvers<void>();
  let auth:string|undefined;
  const key=store.createNote('First').id,client=randomUUID();
  const leases=noteLeases(store,{managed:()=>true,session:()=>auth,loginReady:login.promise,
    transfer:async()=>{},rpc:async()=>{await grant.promise;return {state:'editing',rev:0};}});
  const start=leases.command(key,{action:'start',client});
  const save=leases.change(key,()=>store.saveNote(key,'first keystrokes',0),client);
  await Promise.resolve();
  assert.equal(store.noteVersion(key).revision,0);
  auth=randomUUID();
  login.resolve();
  await Promise.resolve();
  assert.equal(store.noteVersion(key).revision,0);
  grant.resolve();
  assert.equal((await start).state,'editing');
  assert.equal((await save).saved,true);
  assert.equal(store.noteVersion(key).body,'first keystrokes');
  await assert.rejects(leases.change(key,()=>assert.fail('another client'),randomUUID()),{status:423});
});

test('an expired or replaced editor cannot write and server failures never authorize offline editing',async t=>{
  const {store}=library(t);
  const key=store.createNote('First').id;
  const client=randomUUID();
  let time=1000, auth=randomUUID(), failure:Error|undefined;
  const leases=noteLeases(store,{managed:()=>true,session:()=>auth,now:()=>time,
    transfer:async()=>{},rpc:async()=>{
      if (failure) throw failure;
      return {state:'editing',rev:0};
    }});
  const start=()=>leases.command(key,{action:'start',client});
  const rejected=()=>assert.rejects(leases.change(key,()=>assert.fail('stale write'),client),{status:423});
  assert.equal((await start()).state,'editing');
  assert.equal((await leases.command(key,{action:'start',client:randomUUID()})).state,'busy');
  time+=81_000;
  await rejected();
  assert.equal((await leases.command(key,{action:'renew',client})).state,'lost');
  assert.equal((await start()).state,'editing');
  auth=randomUUID();
  await rejected();
  for (failure of [new HttpError(401,'expired'),new HttpError(423,'paused'),new HttpError(429,'limit'),new TypeError('invalid reply')]) {
    assert.equal((await start()).state,'unavailable');
    await rejected();
  }
});

test('idle sync backs off, edits bypass idle time, wake is debounced and failures respect server time',()=>{
  const plan=syncSchedule(()=>0);
  const time=1_000_000;
  plan.success(time,false);
  assert.equal(plan.due(time+59_999,()=>false),false);
  assert.equal(plan.due(time+60_000,()=>false),true);
  for (let i=0;i<10;i++) plan.success(time,false);
  assert.equal(plan.due(time+599_999,()=>false),false);
  assert.equal(plan.due(time+600_000,()=>false),true);
  assert.equal(plan.due(time+5_000,()=>true),true);
  assert.equal(plan.due(time+5_000,progress=>progress),false);
  assert.equal(plan.due(time+30_000,progress=>progress),true);
  assert.equal(plan.wake(time+29_999),false);
  assert.equal(plan.wake(time+30_000),true);
  plan.success(time,true);
  assert.equal(plan.due(time+5_000,()=>true),false);
  assert.equal(plan.due(time+10_000,()=>true),true);
  plan.fail(time,time+750_000);
  assert.equal(plan.wake(time+300_000),false);
  assert.equal(plan.due(time+749_999,()=>true),false);
  assert.equal(plan.due(time+750_000,()=>false),true);
  plan.reset();
  assert.equal(plan.due(time,()=>false),true);
});

test('upgrading a bound library preserves existing scopes, pause, cursor and device identity',t=>{
  const dir=directory();
  const old=new DatabaseSync(join(dir,'pellucid.sqlite'));
  old.exec(`CREATE TABLE sync_state(singleton INTEGER PRIMARY KEY,device TEXT,account TEXT,enabled INTEGER,
    cursor INTEGER,files INTEGER,last_sync INTEGER);
    INSERT INTO sync_state VALUES(1,'existing','first',0,123,0,NULL);
    CREATE TABLE sync_conflicts(key TEXT PRIMARY KEY,rev INTEGER NOT NULL,remote TEXT NOT NULL);
    INSERT INTO sync_conflicts VALUES('collections',1,'{}');`);
  old.close();
  const store=openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const state=replica(store).state();
  assert.deepEqual([state.device,state.account,state.enabled,state.cursor,state.files,state.include_web,state.include_chats],
    ['existing','first',0,123,0,1,1]);
  assert.equal(store.db.prepare('SELECT omitted FROM sync_conflicts').get()?.omitted,null);
});

test('note conflicts keep disabled content out of local storage and protect it during resolution',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const {id,versionId}=a.store.capture({url:'https://example.org/conflict',title:'Example',markdown:'Hidden archive'});
  a.store.saveTurn(id,{id:randomUUID(),question:'Hidden question',answer:'Hidden answer',citations:[]});
  a.store.saveNote(id,'original',0);
  a.sync.enable('one',false,true,true);
  b.sync.enable('one',false);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  a.store.saveNote(id,'cloud edit',1);
  b.store.saveNote(id,'local edit',1);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  const conflict=b.store.db.prepare('SELECT c.*,o.generation FROM sync_conflicts c JOIN sync_outbox o USING(key) WHERE key=?').get(id)!;
  assert.doesNotMatch(JSON.stringify(conflict),/Hidden/);
  assert.match(String(conflict.remote),/cloud edit/);
  b.sync.resolve(id,Number(conflict.rev),Number(conflict.generation),'local');
  await b.sync.sync(rpc);
  assert.equal(rows.get(id)?.body.note,'local edit');
  assert.equal(rows.get(id)?.body['version:'+versionId],'Hidden archive');
  assert.match(JSON.stringify(rows.get(id)),/Hidden question/);
  b.sync.enable('one',false,true,false);
  await b.sync.sync(rpc);
  assert.ok(b.store.db.prepare('SELECT key FROM sync_omitted WHERE key=?').get(id));
  b.sync.enable('one',false,true,true);
  await b.sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT key FROM sync_omitted WHERE key=?').get(id),undefined);
  assert.equal(b.store.archive(id,versionId),'Hidden archive');
});

test('new libraries exclude conversations in both directions without deleting existing copies on a mode change',async t=>{
  const a=library(t), b=library(t), {rpc,rows}=service();
  const {id}=a.store.createNote('Shared');
  const add=(device:typeof a,secret:string)=>{
    const sessionId=device.store.createChatSession(id);
    const turnId=randomUUID();
    device.store.saveTurn(id,{id:turnId,sessionId,question:secret,answer:secret,citations:[]});
    device.store.insight(id,turnId,secret);
    device.store.saveKnowledgeCard(id,secret,{turnIds:[turnId],citations:[]});
  };
  add(a,'private-A');
  a.sync.enable('one',false);
  b.sync.enable('one',false,true);
  await a.sync.sync(rpc);
  assert.equal(JSON.stringify(rows.get(id)).includes('private-A'),false);
  await b.sync.sync(rpc);
  add(b,'private-B');
  await b.sync.sync(rpc);
  await a.sync.sync(rpc);
  const questions=(device:typeof a)=>device.store.db.prepare('SELECT question FROM turns ORDER BY question').all().map(row=>row.question);
  assert.deepEqual(questions(a),['private-A']);
  a.store.saveNote(id,'updated',0);
  await a.sync.sync(rpc);
  assert.equal(rows.get(id)?.body.note,'updated');
  assert.equal(JSON.stringify(rows.get(id)).includes('private-B'),true);
  a.sync.enable('one',false,true);
  await a.sync.sync(rpc);
  assert.deepEqual(questions(a),['private-A','private-B']);
  await b.sync.sync(rpc);
  assert.deepEqual(questions(b),questions(a));
  a.sync.enable('one',false,false);
  add(a,'private-C');
  await a.sync.sync(rpc);
  assert.equal(JSON.stringify(rows.get(id)).includes('private-C'),false);
  assert.equal(JSON.stringify(rows.get(id)).includes('private-A'),true);
  assert.equal(questions(a).length,3);
  assert.equal(a.sync.pending(),0);
  assert.equal(a.store.db.prepare('SELECT 1 FROM sync_conflicts').get(),undefined);
});

test('different AI titles do not strand concurrent conversations or override manual edits',async t=>{
  const a=library(t), b=library(t), {rpc,rows}=service();
  const {id}=a.store.createNote('Shared');
  const session=a.store.createChatSession(id);
  const other=a.store.createChatSession(id);
  a.store.saveTurn(id,{id:randomUUID(),sessionId:other,question:'Existing question',answer:'Reply',citations:[]});
  for (const side of [a,b]) {
    side.sync.enable('one',false,true);
    await side.sync.sync(rpc);
  }
  for (const [side,label] of [[a,'A'],[b,'B']] as const) {
    side.store.saveAutomaticProjectTitle(id,'Project '+label);
    side.store.saveAutomaticChatTitle(id,other,'Same summary');
    for (const sessionId of [undefined,session]) {
      const turn={id:randomUUID(),sessionId,question:label,answer:'Answer '+label,citations:[],
        model:'device-model-'+label,apiKey:'device-key-'+label,createdAt:'2026-10-01T00:00:0'+(side===a?'1':'2')+'.000Z'};
      side.store.saveTurn(id,turn);
      side.store.saveAutomaticChatTitle(id,sessionId,'Summary '+label);
    }
  }
  b.store.renameChatSession(id,session,'My title');
  b.store.renameChatSession(id,other,'Other title');
  await a.sync.sync(rpc); await b.sync.sync(rpc); await a.sync.sync(rpc);
  assert.doesNotMatch(JSON.stringify(rows.get(id)),/device-model-|device-key-/);
  for (const side of [a,b]) {
    assert.equal(side.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
    assert.equal(side.store.reading(id).turns.length,5);
    const [project]=side.store.listChatProjects(id);
    assert.equal(project.title,'Project A');
    assert.equal(project.conversations.find(c=>c.id===session)?.title,'My title');
    assert.equal(project.conversations.find(c=>c.id===other)?.title,'Other title');
    assert.equal(project.conversations.find(c=>!c.id)?.title,'Summary A');
  }
  a.store.renameChatSession(id,session,'User A');
  b.store.renameChatSession(id,session,'User B');
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT key FROM sync_conflicts').get()?.key,id);
  assert.equal(b.store.listChatProjects(id)[0].conversations.find(c=>c.id===session)?.title,'User B');
});

test('independent captures backfill conversations even with different automatic titles on the same URL',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/paper',title:'Shared',markdown:'Document'};
  for (const [side,label] of [[a,'A'],[b,'B']] as const) {
    const {id,versionId}=side.store.capture(item);
    side.store.saveTurn(id,{id:randomUUID(),question:label,answer:'Answer [E12]',
      citations:[{id:'E12',kind:'document',text:'Document',versionId}]});
    side.store.saveAutomaticChatTitle(id,undefined,'Summary '+label);
    side.store.saveAutomaticProjectTitle(id,'Project '+label);
    side.sync.enable('one',false,true);
    await side.sync.sync(rpc);
  }
  await a.sync.sync(rpc);
  assert.equal([...rows.values()].filter(r=>r.body.meta).length,1);
  for (const side of [a,b]) {
    assert.equal(side.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
    const [project]=side.store.listChatProjects();
    const reading=side.store.reading(project.sourceId);
    assert.deepEqual(reading.turns.map(row=>row.question).sort(),['A','B']);
    for (const turn of reading.turns) assert.equal(turn.citations[0].versionId,reading.source.versionId);
  }
});

test('an upgrade retries a rejected conversation past the cursor without losing later local edits',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const {id,versionId}=a.store.capture({url:'https://example.org/chat',title:'Shared',markdown:'Private archive'});
  for (const side of [a,b]) {
    side.sync.enable('one',true,true,side===a);
    await side.sync.sync(rpc);
  }
  const anchor={exact:'Text',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16)};
  const turnId=randomUUID();
  a.store.saveTurn(id,{id:turnId,question:'Question',answer:'Answer [E12]',durationMs:600,
    selection:{...anchor,additional:[anchor]},citations:[{id:'E12',kind:'document',text:'Text',versionId}]});
  a.store.reviseTurn(id,turnId,{question:'Follow-up',answer:'Answer [E21] [E23]',durationMs:320,
    citations:['E21','E23'].map(id=>({id,kind:'document',text:'Text',versionId}))});
  await a.sync.sync(rpc);
  const {rev}=rows.get(id)!;
  // A client that did not recognize multiple attachments kept no unprojected content.
  b.store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote) VALUES(?,?,?)').run(id,rev,JSON.stringify({invalid:''}));
  b.store.db.prepare('UPDATE sync_state SET cursor=?').run(rev);
  b.store.saveNote(id,'My offline edit',0);
  const upgraded=replica(b.store);
  let reads=0;
  rpc.readDelta=async ([request],chats,web)=>{
    assert.equal(request.key,id);
    assert.equal(chats,true);
    assert.equal(web,false);
    reads++;
    const body={...rows.get(id)!.body};
    const version='version:'+versionId;
    delete body[version];
    return [{key:id,rev,body,same:[],hidden:[version],total:Object.keys(body).length+1}];
  };
  await upgraded.sync(rpc);
  await upgraded.sync(rpc);
  assert.equal(reads,1);
  assert.equal(b.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
  assert.deepEqual(b.store.reading(id).turns,a.store.reading(id).turns);
  assert.equal(b.store.archive(id,versionId),WEB_LIVE_ARCHIVE);
  assert.equal(rows.get(id)?.body['version:'+versionId],'Private archive');
  assert.equal(rows.get(id)?.body.note,'My offline edit');
  assert.equal(upgraded.pending(),0);
});

test('a legacy read failure catches up a partially synced conversation without rewriting its cloud copy',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const {id}=a.store.capture({url:'https://example.org/article',title:'Article',markdown:'Archive'});
  const append=(start:number,end:number)=>{
    for (let i=start;i<end;i++) a.store.saveTurn(id,{id:randomUUID(),question:'Question '+i,
      answer:'Answer '+i,citations:[],...(i>=11 ? {durationMs:100+i} : {})});
  };
  append(0,8);
  for (const side of [a,b]) {
    side.sync.enable('one',false,true,false);
    await side.sync.sync(rpc);
  }
  assert.equal(b.store.reading(id).turns.length,8);
  append(8,27);
  a.store.saveNote(id,'New cloud note',0);
  await a.sync.sync(rpc);
  const {rev,body}=rows.get(id)!;
  b.store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote) VALUES(?,?,?)').run(id,rev,'{"invalid":""}');
  b.store.db.prepare('UPDATE sync_state SET cursor=?').run(rev);
  const upgraded=replica(b.store);
  const reads:Rpc=async(op,args)=>{
    assert.notEqual(op,'push');
    return rpc(op,args);
  };
  await upgraded.sync(reads);
  assert.equal(b.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
  const turns=b.store.reading(id).turns;
  assert.equal(turns.length,27);
  assert.equal(turns.filter(t=>t.durationMs!==undefined).length,16);
  assert.deepEqual(new Set(turns.map(t=>t.id)),new Set(a.store.reading(id).turns.map(t=>t.id)));
  assert.equal(b.store.noteVersion(id).body,body.note);
  assert.equal(upgraded.pending(),0);
});

test('recovering a rejected conversation follows the shared URL while keeping local citation targets',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/mapped',title:'Article',markdown:'Text'};
  const left=a.store.capture(item),right=b.store.capture(item);
  for (const side of [a,b]) {
    side.sync.enable('one',false,true);
    await side.sync.sync(rpc);
  }
  a.store.saveTurn(left.id,{id:randomUUID(),question:'Question',answer:'Reply [E1]',
    citations:[{id:'E1',kind:'document',text:'Text',sourceId:left.id,versionId:left.versionId}]});
  await a.sync.sync(rpc);
  const {rev}=rows.get(left.id)!;
  b.store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote) VALUES(?,?,?)').run(right.id,rev,JSON.stringify({invalid:''}));
  b.store.db.prepare('UPDATE sync_state SET cursor=?').run(rev);
  await replica(b.store).sync(rpc);
  assert.equal(b.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
  assert.equal(rows.has(right.id),false);
  const [citation]=b.store.reading(right.id).turns[0].citations;
  assert.equal(citation.sourceId,right.id);
  assert.equal(citation.versionId,right.versionId);
});

test('invalid cloud turns cannot be applied or overwritten and are retried only on request',async t=>{
  for (const web of [false,true]) {
    const a=library(t),b=library(t),{rpc,rows}=service();
    const {id}=a.store.createNote('Shared');
    for (const side of [a,b]) {
      side.sync.enable('one',false,true,web);
      await side.sync.sync(rpc);
    }
    const turn=randomUUID();
    a.store.saveTurn(id,{id:turn,question:'Question',answer:'Reply',citations:[]});
    await a.sync.sync(rpc);
    const {body,rev}=rows.get(id)!;
    const key='turns:'+turn, valid=body[key];
    body[key]=JSON.stringify({...JSON.parse(valid),unknownProviderConfig:'untrusted field'});
    let reads=0;
    const observe:Rpc=async(op,args)=>{
      if (op==='read') reads++;
      return rpc(op,args);
    };
    await b.sync.sync(observe,undefined,undefined,true);
    b.store.saveNote(id,'My note',0);
    await b.sync.sync(observe);
    assert.equal(reads,1);
    assert.deepEqual(b.store.reading(id).turns,[]);
    assert.equal(b.store.db.prepare('SELECT remote FROM sync_conflicts WHERE key=?').get(id)?.remote,'{"unsupported":""}');
    assert.equal(rows.get(id)?.body.note,undefined);
    const generation=Number(b.store.db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(id)?.generation);
    for (const choice of ['local','cloud'] as const) {
      assert.throws(()=>b.sync.resolve(id,rev,generation,choice),/云端数据格式异常/);
    }
    // The same revision can become readable after a protocol upgrade.
    body[key]=valid;
    await b.sync.sync(observe,undefined,undefined,true);
    assert.equal(reads,2);
    assert.deepEqual(b.store.reading(id).turns,a.store.reading(id).turns);
    assert.equal(rows.get(id)?.body.note,'My note');
    assert.equal(b.store.db.prepare('SELECT key FROM sync_conflicts').get(),undefined);
  }
});

test('a reading-only device preserves shared images and hidden annotation versions, and purges the whole document',async t=>{
  const a=library(t), b=library(t), c=library(t), {rpc,rows}=service();
  const image='d'.repeat(64)+'.png';
  const url='https://example.org/paper';
  const {id,versionId}=a.store.capture({url,title:'Title',markdown:'Before'});
  const turnId=randomUUID();
  a.store.saveTurn(id,{id:turnId,question:'Why?',answer:image,citations:[]});
  a.store.db.prepare("INSERT INTO sync_files VALUES(?,'uploaded')").run(image.slice(0,64));
  const annotationId=randomUUID();
  a.store.addAnnotation(id,{id:annotationId,anchor:{exact:'Why?',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16),
    chat:{part:'question',turnId,version:'abcd-4'}}});
  a.store.capture({url,title:'Title',markdown:'After'});
  a.store.saveNote(id,image,0);
  a.sync.enable('one',false,true,true);
  b.sync.enable('one',false,false);
  await a.sync.sync(rpc);
  await b.sync.sync(rpc);
  assert.equal(b.store.annotations(id).length,0);
  b.store.saveNote(id,'no image',1);
  await b.sync.sync(rpc);
  assert.equal(rows.get(id)?.body['image:'+image],'1');
  assert.equal(rows.get(id)?.body['version:'+versionId],'Before');
  c.sync.enable('one',false,true);
  await c.sync.sync(rpc);
  assert.equal(c.store.annotations(id).length,1);
  c.sync.enable('one',false,false);
  await c.sync.sync(rpc);
  a.store.deleteAnnotation(id,annotationId);
  await a.sync.sync(rpc);
  await c.sync.sync(rpc);
  assert.equal(c.store.annotations(id).length,1);
  c.sync.enable('one',false,true);
  await c.sync.sync(rpc);
  assert.equal(c.store.annotations(id).length,0);
  await b.sync.sync(rpc);
  b.store.trashSource(id);
  b.store.purgeSource(id);
  await b.sync.sync(rpc);
  assert.deepEqual(rows.get(id)?.body,{});
  await a.sync.sync(rpc);
  a.sync.enable('one',false,false);
  await a.sync.sync(rpc);
  a.sync.enable('one',false,true);
  await a.sync.sync(rpc);
  assert.deepEqual(rows.get(id)?.body,{});
  assert.equal(a.store.listTrash().length,0);
  assert.equal(a.store.db.prepare('SELECT 1 FROM sources WHERE id=?').get(id),undefined);
});

test('web links retain anchors, hydrate on opt-in and never downgrade a real archive',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const url='https://example.org/read';
  const {id,versionId:first}=a.store.capture({url,title:'Example',markdown:'Private before'});
  a.store.addAnnotation(id,{id:randomUUID(),anchor:{exact:'before',prefix:'',suffix:'',start:8,pageHash:'0'.repeat(16)}});
  const {versionId:second}=a.store.capture({url,title:'Example',markdown:'Private after'});
  a.sync.enable('one',false); b.sync.enable('one',false);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(JSON.stringify(rows.get(id)).includes('Private'),false);
  assert.equal(b.store.archive(id,first),WEB_LIVE_ARCHIVE);
  assert.equal(b.store.archive(id,second),WEB_LIVE_ARCHIVE);
  assert.equal(b.store.annotations(id).length,1);
  a.sync.enable('one',false,false,true);
  await a.sync.sync(rpc);
  assert.equal(rows.get(id)?.body['version:'+first],'Private before');
  assert.equal(rows.get(id)?.body['version:'+second],'Private after');
  await b.sync.sync(rpc);
  assert.equal(b.store.archive(id,first),WEB_LIVE_ARCHIVE);
  b.sync.enable('one',false,false,true);
  await b.sync.sync(rpc);
  assert.equal(b.store.archive(id,first),'Private before');
  assert.equal(b.store.archive(id,second),'Private after');
  a.sync.enable('one',false,false,false);
  await a.sync.sync(rpc);
  a.store.updateSource(id,{pinned:true});
  await a.sync.sync(rpc);
  assert.equal(a.store.archive(id,second),'Private after');
  assert.equal(rows.get(id)?.body['version:'+second],'Private after');
  assert.equal(rows.get(id)?.body.pinned,'1');
  for (const device of [a,b]) assert.equal(device.store.db.prepare('SELECT 1 FROM sync_conflicts').get(),undefined);
});

test('opt-in journal coalesces edits, survives restart, rolls back and never exports paths', async t => {
  const dir = directory();
  const file=join(dir,'private.md');
  writeFileSync(file,'# Source');
  let store = openStore(dir);
  const {id}=store.importMarkdown({path:file});
  const count=()=>store.db.prepare('SELECT count(*) AS n FROM sync_outbox').get()!.n;
  assert.equal(count(),0);
  store.library.addCollections(['Empty']);
  const remote=service();
  const local=replica(store);
  local.enable('one',false);
  assert.throws(()=>local.enable('two',false));
  await local.sync(remote.rpc);
  assert.equal(count(),0);
  assert.ok(!JSON.stringify(remote.rows.get(id)).includes('private.md'));
  assert.ok(!JSON.stringify(remote.rows.get(id)).includes('file:'));
  assert.throws(()=>store.moveToCollection([id,randomUUID()],'Failed'));
  assert.equal(count(),0);
  store.saveNote(id,'first',0);
  store.saveNote(id,'second',1);
  assert.equal(count(),1);
  store.db.close();
  store = openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  assert.deepEqual(store.library.collections(),['Empty']);
  const restarted=replica(store);
  await restarted.sync(async (op,args)=>{
    if (op==='push') {
      assert.deepEqual(args.patch,{note:'second'});
      store.saveNote(id,'third',2);
    }
    return remote.rpc(op,args);
  });
  assert.equal(count(),1);
  await restarted.sync(remote.rpc);
  assert.equal(remote.rows.get(id)?.body.note,'third');
  assert.equal(count(),0);
});

test('two devices merge independent highlights, sessions and cards, isolate concurrent notes, and sync trash',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const {id}=a.store.capture({url:'https://example.org/paper',title:'Paper',markdown:'Text'});
  a.store.saveNote(id,'one',0);
  const sessionId=a.store.createChatSession(id);
  const turnId=randomUUID();
  a.store.saveTurn(id,{id:turnId,sessionId,question:'Why?',answer:'Because',citations:[]});
  a.store.insight(id,turnId,'Because');
  a.store.saveKnowledgeCard(id,'Saved',{turnIds:[turnId],citations:[]});
  a.sync.enable('one',false,true,true);b.sync.enable('one',false,true,true);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.deepEqual(b.store.reading(id),a.store.reading(id));
  const add=(comment:string)=>({id:randomUUID(),comment,anchor:{exact:'Text',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16)}});
  a.store.addAnnotation(id,add('left'));
  b.store.addAnnotation(id,add('right'));
  await a.sync.sync(rpc);await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.annotations(id).length,2);
  assert.equal(b.store.annotations(id).length,2);
  a.store.saveNote(id,'alpha',1);
  b.store.saveNote(id,'beta',1);
  b.store.addAnnotation(id,add('independent'));
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.equal(b.store.noteVersion(id).body,'beta');
  const conflict = b.store.db.prepare('SELECT * FROM sync_conflicts').get()!;
  assert.equal(JSON.parse(String(conflict.remote)).note,'alpha');
  b.store.saveNote(id,'new beta',2);
  assert.throws(()=>b.sync.resolve(id,Number(conflict.rev),1,'cloud'));
  b.sync.resolve(id,Number(conflict.rev),3,'cloud');
  assert.equal(b.store.noteVersion(id).body,'alpha');
  assert.equal(b.store.annotations(id).length,3);
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.annotations(id).length,3);
  assert.equal(b.store.saveNote(id,'stale',3).saved,false);
  a.store.trashSource(id);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.equal(b.store.listTrash()[0]?.id,id);
  b.store.restoreSource(id);
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.source(id).title,'Paper');
  a.store.purgeSource(id);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.equal(b.store.listTrash().length,0);
  assert.equal(b.store.db.prepare('SELECT 1 FROM sources WHERE id=?').get(id),undefined);
  assert.equal(b.store.noteVersion(id).body,'');
  assert.equal(b.sync.pending(),0);
});

test('resolving a trash conflict preserves an independently created note on both replicas',async t=>{
  for (const choice of ['local','cloud'] as const) {
    const a=library(t), b=library(t), {rpc}=service();
    const {id}=a.store.capture({url:'https://example.org/'+choice,title:'Paper',markdown:'hello'});
    a.sync.enable('one',false,true,true); b.sync.enable('one',false,true,true);
    await a.sync.sync(rpc); await b.sync.sync(rpc);
    a.store.trashSource(id);
    b.store.saveNote(id,'keep this note',0);
    await a.sync.sync(rpc); await b.sync.sync(rpc);
    const conflict=b.store.db.prepare('SELECT rev FROM sync_conflicts WHERE key=?').get(id)!;
    b.sync.resolve(id,Number(conflict.rev),1,choice);
    await b.sync.sync(rpc); await a.sync.sync(rpc);
    for (const {store} of [a,b]) {
      assert.equal(store.noteVersion(id).body,'keep this note');
      assert.equal(store.listTrash().some(s=>s.id===id),choice==='cloud');
      assert.equal(store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
    }
  }
});

test('an offline editing session cannot survive account replacement or a rejected reconnect',async t=>{
  const {store}=library(t),client=randomUUID(),key=store.createNote('Draft').id;
  let auth:string|undefined='first', restores=true, attempts=0;
  const leases=noteLeases(store,{managed:()=>true,session:()=>auth,restoringOffline:()=>restores,
    rpc:async()=>{if (++attempts===1) throw new CloudOffline(); return {state:'busy'};},transfer:async()=>{}});
  const start=()=>leases.command(key,{action:'start',client});
  const write=()=>leases.change(key,()=>1,client);
  assert.equal((await start()).state,'offline');
  assert.equal(await write(),1);
  assert.equal(attempts,1);
  auth='other';
  await assert.rejects(write(),{status:423});
  auth=undefined;
  assert.equal((await start()).state,'offline');
  restores=false;
  await assert.rejects(write(),{status:423});
  restores=true;
  assert.equal((await start()).state,'offline');
  auth='first';
  await assert.rejects(write(),{status:423});
  assert.equal(leases.editing(key),false);
});

test('offline restore keeps one editor and reacquires a lease before an online write',async t=>{
  const {store}=library(t),client=randomUUID(),key=store.createNote('Draft').id;
  let auth:string|undefined;
  const calls:string[]=[];
  const leases=noteLeases(store,{managed:()=>true,session:()=>auth,restoringOffline:()=>!auth,
    rpc:async(_,args)=>{calls.push(String(args.action));return {state:'editing',rev:0};},transfer:async()=>{}});
  assert.equal((await leases.command(key,{action:'start',client})).state,'offline');
  assert.equal(leases.editing(key),true);
  assert.equal((await leases.command(key,{action:'start',client:randomUUID()})).state,'busy');
  await leases.change(key,()=>1,client);
  auth='one';
  await leases.change(key,()=>assert.deepEqual(calls,['start']),client);
  await leases.releaseAll();
  assert.deepEqual(calls,['start','finish']);
});

test('remote purge waits for offline edits and explicit review, even with private chat sync disabled',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const edited=a.store.createNote('Offline').id,hidden=a.store.createNote('Private').id;
  a.sync.enable('one',false);
  b.sync.enable('one',false);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  b.store.saveNote(edited,'changed offline',0);
  b.store.saveTurn(hidden,{id:randomUUID(),question:'private',answer:'still local',citations:[]});
  for (const id of [edited,hidden]) a.store.trashSource(id);
  a.store.emptyTrash();
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  const conflicts=b.store.db.prepare('SELECT key,rev FROM sync_conflicts').all();
  assert.equal(conflicts.length,2);
  assert.equal(b.store.noteVersion(edited).body,'changed offline');
  assert.ok(b.store.source(hidden));
  for (const row of conflicts) {
    const gen=Number(b.store.db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(row.key)?.generation ?? 0);
    b.sync.resolve(String(row.key),Number(row.rev),gen,row.key===edited?'local':'cloud');
  }
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.noteVersion(edited).body,'changed offline');
  assert.throws(()=>b.store.source(hidden));
  assert.deepEqual(rows.get(hidden)?.body,{});
});

test('a local purge cannot erase new cloud conversations excluded on this device',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const id=a.store.createNote('Local').id;
  a.sync.enable('one',false,true); b.sync.enable('one',false,false);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  b.store.purgeSource(id);
  a.store.saveTurn(id,{id:randomUUID(),question:'private question',answer:'changed online',citations:[]});
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  const conflict=b.store.db.prepare('SELECT remote FROM sync_conflicts WHERE key=?').get(id);
  assert.ok(conflict);
  assert.ok(!String(conflict.remote).includes('changed online'));
  assert.ok(JSON.stringify(rows.get(id)?.body).includes('changed online'));
});

test('purge does not reimport a lost first acknowledgement or delete a restored item',async t=>{
  const {store,sync}=library(t),{rpc,rows}=service();
  const {id}=store.createNote('First');
  sync.enable('one',false);
  await assert.rejects(sync.sync(async(op,args)=>{
    const result=await rpc(op,args);
    if (op==='push' && args.key===id) throw Error('lost');
    return result;
  }),/lost/);
  store.trashSource(id);
  const stamp=store.trashSummary().stamp;
  store.restoreSource(id);
  assert.throws(()=>store.purgeSource(id,true),{status:409});
  assert.throws(()=>store.emptyTrash(stamp),{status:409});
  store.purgeSource(id);
  await sync.sync(rpc);
  assert.throws(()=>store.source(id));
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sync_conflicts').get()?.n,1);
  assert.ok(rows.get(id)?.body.meta);
  const gen=Number(store.db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(id)?.generation);
  sync.resolve(id,rows.get(id)!.rev,gen,'cloud');
  assert.equal(store.source(id).title,'First');
});

test('lost ACK, optimistic push race and paginated catch-up do not drop edits',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const {id}=a.store.createNote('A');
  a.store.saveNote(id,'baseline',0);
  for(let i=0;i<65;i++) a.store.createNote('N'+i);
  a.sync.enable('one',false);b.sync.enable('one',false);
  await assert.rejects(a.sync.sync(async(op,args)=>{
    const result=await rpc(op,args);
    if(op==='push') throw Error('dropped ACK');
    return result;
  }));
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.listSources().length,66);
  b.store.saveNote(id,'beta',1);
  await b.sync.sync(async(op,args)=>{
    if(op==='push' && rows.get(id)?.body.pinned==='0') {
      a.store.updateSource(id,{pinned:true});
      await a.sync.sync(rpc);
    }
    return rpc(op,args);
  });
  assert.equal(b.store.source(id).pinned,true);
  assert.equal(rows.get(id)?.body.note,'beta');
});

test('catch-up fetches only missing bodies in bounded pages',async t=>{
  const {store,sync}=library(t),{rpc,rows}=service();
  sync.enable('one',false);
  const keys=Array.from({length:130},()=>randomUUID());
  keys.forEach((key,i)=>rows.set(key,{rev:i+1,body:{}}));
  store.db.prepare("INSERT INTO sync_base VALUES(?,1,'{}')").run(keys[0]);
  const requests:string[][]=[];
  await sync.sync(async(op,args)=>{
    if (op==='read_many') requests.push(args.keys as string[]);
    else assert.equal(op,'changes');
    return rpc(op,args);
  });
  assert.deepEqual(requests,[keys.slice(1,64),keys.slice(64,128),keys.slice(128)]);
  assert.equal(sync.state().cursor,130);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sync_base').get()?.n,130);
});

test('partial batches, a large document and an interrupted pull never skip intervening changes',async t=>{
  const {sync,store}=library(t),{rpc,rows}=service();
  sync.enable('one',false);
  const keys=Array.from({length:4},()=>randomUUID());
  keys.forEach((key,i)=>rows.set(key,{rev:i+1,body:{}}));
  let batches=0;
  await assert.rejects(sync.sync(async(op,args)=>{
    if (op==='read_many') {
      assert.deepEqual(args.keys,keys.slice(batches++));
      if (batches===1) {
        // The first body changed after the feed page was read.
        rows.set(keys[0],{rev:6,body:{}});
        return [{key:keys[0],...rows.get(keys[0])}];
      }
      if (batches===2) return []; // The next body requires a single read.
      throw Error('interrupted');
    }
    if (op==='read') assert.equal(args.key,keys[1]);
    return rpc(op,args);
  }),/interrupted/);
  assert.equal(sync.state().cursor,2);
  const intervening=randomUUID();
  rows.set(intervening,{rev:5,body:{}});
  await sync.sync(async(op,args)=>{
    if (op==='read_many') assert.deepEqual(args.keys,[keys[2],keys[3],intervening]);
    return rpc(op,args);
  });
  assert.equal(sync.state().cursor,6);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sync_base').get()?.n,5);
});

test('unexpected batch order, stale revisions and excessive response bytes do not advance the cursor',async t=>{
  const {sync}=library(t),{rpc,rows}=service();
  const first=randomUUID(),second=randomUUID();
  sync.enable('one',false);
  rows.set(first,{rev:2,body:{}});
  rows.set(second,{rev:3,body:{}});
  for (const doc of [
    {key:second,rev:3,body:{}},
    {key:first,rev:1,body:{}},
    {key:first,rev:2,body:{note:'文'.repeat(700_000)}},
  ]) {
    await assert.rejects(sync.sync((op,args)=> op==='read_many'?Promise.resolve([doc]):rpc(op,args)),/invalid/);
    assert.equal(sync.state().cursor,0);
  }
});

test('a delta uses the advertised snapshot, appends turns once and preserves edits during flight',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const id=a.store.createNote('Delta').id;
  const note='evidence'.repeat(5000);
  a.store.saveNote(id,note,0);
  const turn=randomUUID();
  a.store.saveTurn(id,{id:turn,question:'first',answer:'first answer',citations:[]});
  for (const side of [a,b]) side.sync.enable('one',false,true,true);
  await a.sync.sync(rpc);
  await b.sync.sync(rpc);
  b.store.db.exec("CREATE TEMP TRIGGER prevent_rebuild BEFORE DELETE ON turns BEGIN SELECT RAISE(ABORT,'old turn deleted'); END");
  const next=randomUUID();
  a.store.saveTurn(id,{id:next,question:'second',answer:'second answer',durationMs:4321,citations:[]});
  a.store.db.prepare("UPDATE turns SET created_at='2099-01-01T00:00:00.000Z' WHERE id=?").run(next);
  await a.sync.sync(rpc);
  const cursor=b.sync.state().cursor;
  const doc=rows.get(id)!;
  rpc.readDelta=async()=>[{key:id,rev:doc.rev,body:{},same:[],hidden:[],total:1}];
  await assert.rejects(b.sync.sync(rpc),/incomplete field inventory/);
  rpc.readDelta=async()=>[{key:id,rev:doc.rev,body:{},same:['unknown'],hidden:[],total:1}];
  await assert.rejects(b.sync.sync(rpc),/invalid reused/);
  assert.equal(b.sync.state().cursor,cursor);
  rpc.readDelta=async requests=>{
    assert.equal(requests[0].key,id);
    assert.match(requests[0].have.note,/^[a-f0-9]{64}$/);
    b.store.saveNote(id,'edited while loading',1);
    const body={...doc.body};
    delete body.note;
    return [{key:id,rev:doc.rev,body,same:['note'],hidden:[],total:Object.keys(doc.body).length}];
  };
  await b.sync.sync(rpc);
  assert.equal(rows.get(id)?.body.note,'edited while loading');
  assert.deepEqual(b.store.reading(id).turns.map(t=>t.id),[turn,next]);
  assert.deepEqual(b.store.reading(id).turns.map(t=>t.durationMs),[undefined,4321]);
  assert.equal(b.store.db.prepare('SELECT count(*) n FROM sync_conflicts').get()?.n,0);
});

test('only a missing batch RPC enables cached fallback to individual reads',async t=>{
  const {sync}=library(t),{rpc,rows}=service();
  const user={id:randomUUID(),email:'batch@example.invalid'},device=randomUUID();
  sync.enable(user.id,false);
  let probes=0,reads=0,deltaProbes=0;
  const session=cloudSession(authEnv,device,async(url,init)=>{
    const body=JSON.parse(String(init?.body));
    if (String(url).endsWith('/verify')) return Response.json({user,access_token:'test',refresh_token:'test',expires_in:3600});
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer test');
    assert.equal(body.device_id,device);
    if (String(url).endsWith('/pellucid_read_delta')) {
      deltaProbes++;
      return Response.json({code:'PGRST202'},{status:404});
    }
    if (String(url).endsWith('/pellucid_read_many')) {
      assert.deepEqual(body.keys,[...rows.keys()]);
      if (++probes===1) return Response.json({message:'sync paused'},{status:423});
      return Response.json({code:'PGRST202'},{status:404});
    }
    if (body.op==='read') reads++;
    return Response.json(await rpc(body.op,body.args));
  });
  t.after(()=>session.close());
  await session.verify(user.email,'123456');
  for (let rev=1;rev<=3;rev++) rows.set(randomUUID(),{rev,body:{}});
  await assert.rejects(sync.sync(session.rpc),{status:423});
  assert.equal(reads,0);
  await sync.sync(session.rpc);
  for (let rev=4;rev<=5;rev++) rows.set(randomUUID(),{rev,body:{}});
  await sync.sync(session.rpc);
  assert.equal(deltaProbes,1);
  assert.equal(probes,2);
  assert.equal(reads,5);
  assert.equal(sync.state().cursor,5);
});

test('NULs in extracted text keep offsets, do not change the original and do not conflict on round-trip',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const path=join(a.dir,'paper.pdf');
  writeFileSync(path,'%PDF-1.4 test');
  const {id}=a.store.importPdf({path});
  const raw='α\0β 📄 \\u0000 \0end';
  const {versionId}=a.store.updateArchive(id,raw);
  const next=a.store.createNote('Next');
  a.sync.enable('one',false);
  b.sync.enable('one',false);
  await a.sync.sync(rpc);
  const text=rows.get(id)!.body['version:'+versionId];
  assert.equal(text,'α\uFFFDβ 📄 \\u0000 \uFFFDend');
  assert.equal(text.length,raw.length);
  assert.equal(rows.has(next.id),true);
  await b.sync.sync(rpc);
  assert.equal(b.store.archive(id,versionId),text);
  b.store.saveNote(id,'from second device',0);
  await b.sync.sync(rpc);
  await a.sync.sync(rpc);
  assert.equal(a.store.noteVersion(id).body,'from second device');
  assert.equal(a.store.archive(id,versionId),raw);
  assert.equal(a.store.db.prepare('SELECT count(*) n FROM sync_conflicts').get()?.n,0);
  a.store.updateSource(id,{pinned:true});
  await a.sync.sync(async(op,args)=>{
    if (op==='push' && args.key===id) assert.deepEqual(Object.keys(args.patch as Parts),['pinned']);
    return rpc(op,args);
  });
  assert.equal(a.sync.pending(),0);
});

test('Postgres encoding errors isolate a push, but not reads or unrelated errors',async t=>{
  const {store,sync}=library(t),{rpc,rows}=service();
  const user={id:randomUUID(),email:'sync@example.invalid'};
  const bad=store.createNote('Rejected').id,good=store.createNote('Next').id;
  let failRead=false,code='22P05';
  const session=cloudSession(authEnv,randomUUID(),async(url,init)=>{
    if (String(url).endsWith('/verify')) return Response.json({user,access_token:'test',refresh_token:'test',expires_in:3600});
    const {op,args}=JSON.parse(String(init?.body));
    if (op==='push' && args.key===bad || op==='changes' && failRead) return Response.json({code},{status:400});
    return Response.json(await rpc(op,args));
  });
  t.after(()=>session.close());
  await session.verify(user.email,'123456');
  sync.enable(user.id,false);
  await sync.sync(session.rpc);
  assert.deepEqual(sync.blockedTitles(),['Rejected']);
  assert.equal(rows.has(good),true);
  assert.equal(sync.pending(),0);
  failRead=true;
  await assert.rejects(sync.sync(session.rpc),{status:502});
  assert.equal(sync.state().cursor,0);
  failRead=false;
  store.updateSource(bad,{title:'Updated'});
  code='PGRST202';
  await assert.rejects(sync.sync(session.rpc),{status:502});
  assert.equal(sync.pending(),1);
  assert.deepEqual(sync.blockedTitles(),[]);
  await sync.sync(rpc);
  assert.equal(rows.has(bad),true);
});

test('rejected documents stay local across restarts and only the failing generation is isolated',async t=>{
  const dir=directory(),{rpc,rows}=service();
  let store=openStore(dir),sync=replica(store);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  sync.enable('one',false);
  const tooLarge=store.createNote('Large').id,invalid=store.createNote('Invalid').id;
  const racing=store.createNote('Changed').id,good=store.createNote('Good').id;
  const malformed=store.createNote('Malformed').id;
  store.db.prepare('UPDATE sources SET title=? WHERE id=?').run('x'.repeat(401),malformed);
  await sync.sync(async(op,args)=>{
    if (op==='push') {
      assert.notEqual(args.key,malformed);
      if (args.key===racing) store.saveNote(racing,'during push',0);
      if (args.key===tooLarge || args.key===racing) throw new HttpError(413,'too large');
      if (args.key===invalid) throw new HttpError(422,'invalid');
    }
    return rpc(op,args);
  });
  assert.deepEqual([...rows.keys()],[good]);
  assert.equal(sync.blocked(),3);
  assert.equal(sync.pending(),1);
  store.db.close();
  store=openStore(dir);
  sync=replica(store);
  await sync.sync(rpc);
  await sync.sync(rpc);
  assert.equal(rows.get(racing)?.body.note,'during push');
  assert.equal(rows.size,2);
  assert.equal(sync.blocked(),3);
  assert.equal(sync.pending(),0);
  for (const id of [tooLarge,invalid,malformed]) store.updateSource(id,{title:'Repaired'});
  assert.equal(sync.blocked(),0);
  assert.equal(sync.pending(),3);
  await sync.sync(rpc);
  assert.equal(rows.size,5);
  assert.equal(sync.pending(),0);
});

test('a locally oversized note is blocked before file transfers and becomes eligible after editing',async t=>{
  const {store,sync}=library(t),{rpc,rows}=service();
  sync.enable('one',true);
  const bad=store.createNote('Oversized').id,good=store.createNote('Good').id;
  store.saveNote(bad,'initial',0);
  // Simulate an older catalog containing a note beyond the current wire limit.
  store.db.prepare('UPDATE notes SET body=? WHERE source_id=?').run('文'.repeat(MAX_NOTE_CHARS+1),bad);
  const prepared:string[]=[];
  const files={async prepare(key:string) { prepared.push(key); },async receive() {}};
  await sync.sync(rpc,files);
  assert.equal(sync.blocked(),1);
  assert.equal(sync.pending(),0);
  assert.equal(prepared.includes(bad),false);
  assert.deepEqual([...rows.keys()],[good]);
  assert.equal(store.noteVersion(bad).body.length,MAX_NOTE_CHARS+1);
  store.saveNote(bad,'smaller',1);
  await sync.sync(rpc,files);
  assert.equal(sync.blocked(),0);
  assert.equal(rows.get(bad)?.body.note,'smaller');
});

test('a full text quota defers bulk imports but permits shrinking an existing document',async t=>{
  const {store,sync}=library(t),{rpc,rows}=service();
  sync.enable('one',false);
  const existing=store.createNote('Existing').id;
  store.saveNote(existing,'longer text',0);
  await sync.sync(rpc);
  const first=store.createNote('New').id,second=store.createNote('More').id;
  const smaller=store.createNote('S').id;
  store.saveNote(first,'example',0);
  store.saveNote(second,'larger example',0);
  store.saveNote(existing,'short',1);
  const result=await sync.sync(async(op,args)=>{
    if (op==='push' && args.key===first) throw new HttpError(507,'quota');
    return rpc(op,args);
  });
  assert.equal(result.quotaFailure,true);
  assert.equal(rows.get(existing)?.body.note,'short');
  assert.equal(rows.has(second),false);
  assert.equal(rows.has(smaller),true);
  assert.equal(sync.blocked(),0);
  assert.equal(sync.pending(),2);
  assert.equal((await sync.sync(rpc)).quotaFailure,false);
  assert.equal(sync.pending(),0);
});

test('Zotero opens, edits and progress stay local even with file sync, ordinary PDFs still upload',async t=>{
  const {store,sync,dir}=library(t),{rpc,rows}=service();
  const create=(...parts:string[])=>{
    const folder=join(dir,...parts);
    mkdirSync(folder,{recursive:true});
    const path=join(folder,'paper #1.pdf');
    writeFileSync(path,'%PDF-1.4 '+folder);
    return path;
  };
  const standard=store.importPdf({path:create('Zotero','storage','ABCD1234')});
  store.library.saveProgress(standard.id,3,hash('paper'));
  const custom=store.importPdf({path:create('Research','storage','KEY23456')});
  const ordinary=store.importPdf({path:create('Research','storage-copy')});
  sync.enable('one',false);
  store.configureZotero(join(dir,'Research'));
  const linkedPath=create('external');
  const linked=store.importPdf({path:linkedPath,origin:'zotero'});
  store.configureZotero();
  assert.equal(store.importPdf({path:linkedPath}).id,linked.id);
  for (const {id} of [standard,custom,linked]) {
    store.saveNote(id,'private',0);
    store.addAnnotation(id,{id:randomUUID(),anchor:{exact:'private',prefix:'',suffix:'',start:0,page:1,pageHash:''}});
    store.saveTurn(id,{id:randomUUID(),question:'private',answer:'private',citations:[]});
    store.library.saveProgress(id,7,hash('paper'));
    assert.equal(store.db.prepare("SELECT key FROM sync_outbox WHERE key IN (?,'page:' || ?)").get(id,id),undefined);
  }
  await sync.sync(rpc);
  sync.enable('one',true);
  const sent:string[]=[];
  const files=syncFiles(store,dir,async(key,method)=>{
    if(method==='PUT') sent.push(key);
    return new Response(null,{status:method==='HEAD'?404:200});
  });
  await sync.sync(rpc,files);
  assert.deepEqual(sent,[hash(store.readPdfBinary(ordinary.id))]);
  assert.deepEqual([...rows.keys()],[ordinary.id]);
  assert.equal(store.noteVersion(standard.id).body,'private');
  assert.equal(store.library.progress(standard.id,hash('paper')),7);
  store.purgeSource(standard.id);
  assert.equal(store.db.prepare('SELECT key FROM sync_outbox').get(),undefined);
});

test('legacy Zotero paths are recognised before the first sync and old remote edits cannot replace them',async t=>{
  const dir=directory();
  const folder=join(dir,'Research','storage','ABCD1234');
  mkdirSync(folder,{recursive:true});
  const path=join(folder,'论文.pdf');
  writeFileSync(path,'%PDF-1.4 test');
  let store=openStore(dir);
  const {id}=store.importPdf({path});
  replica(store).enable('one',true);
  store.db.close();
  store=openStore(dir,undefined,join(dir,'Research','storage'));
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const {rpc,rows}=service();
  rows.set(id,{rev:1,body:{}});
  const sync=replica(store);
  await sync.sync((op,args)=>{
    assert.equal(op,'changes');
    return rpc(op,args);
  });
  assert.equal(sync.state().cursor,1);
  assert.equal(store.source(id).title,'论文');
  assert.equal(store.db.prepare('SELECT key FROM sync_outbox').get(),undefined);
});

test('opening the catalog recognizes older external Zotero links and removes their queued edits',async t=>{
  const {store,sync,dir}=library(t),{rpc,rows}=service();
  const path=join(dir,'external.pdf');
  writeFileSync(path,'%PDF-1.4 test');
  const {id}=store.importPdf({path});
  store.configureZotero(join(dir,'Research'));
  store.library.saveProgress(id,4,hash('paper'));
  const note=store.createNote('Other');
  sync.enable('one',false);
  store.matchZoteroCatalog({collections:[],items:[{id:1,title:'External',collections:[],files:[{name:'external.pdf',path}]}]});
  await sync.sync(rpc);
  assert.equal(store.library.isZotero(id),true);
  assert.equal(store.db.prepare('SELECT key FROM sync_outbox').get(),undefined);
  assert.deepEqual([...rows.keys()],[note.id]);
});

test('file safety limits reserve before I/O and survive errors, concurrent uploads and restart',async t=>{
  const dir=directory();
  let store=openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const sync=replica(store);
  sync.enable('test',true);
  let calls=0;
  const request=async()=>{calls++; throw Error('lost response');};
  const budget=fileBudget(store,request);
  store.db.prepare('UPDATE sync_file_budget SET uploaded=?').run(fileLimits.uploaded-4);
  const bytes=Buffer.from('test');
  const results=await Promise.allSettled([budget.request(hash(bytes),'PUT',bytes),budget.request(hash(bytes),'PUT',bytes)]);
  assert.ok(results.every(r=>r.status==='rejected'));
  assert.equal(calls,1);
  assert.equal(sync.state().files,0);
  assert.equal(sync.state().enabled,1);
  store.db.close();
  store=openStore(dir);
  const restored=fileBudget(store,request);
  assert.equal(restored.blocked(),1);
  await assert.rejects(restored.request(hash(bytes),'HEAD'),/暂停/);
  assert.equal(calls,1);
  assert.equal(store.db.prepare('SELECT uploaded FROM sync_file_budget').get()?.uploaded,fileLimits.uploaded);
});

test('a read or write beyond the request ceiling is rejected locally',async t=>{
  for (const method of ['GET','HEAD','PUT']) {
    const {store}=library(t);
    store.db.prepare('UPDATE sync_file_budget SET reads=?, writes=?').run(fileLimits.reads,fileLimits.writes);
    const guard=fileBudget(store,async()=>assert.fail('file service should not be called'));
    await assert.rejects(guard.request('test',method,method==='PUT'?Buffer.from('test'):undefined),/暂停/);
    assert.equal(guard.blocked(),1);
  }
});

for (const code of [402,429,503,507]) test(`file service ${code} stops the batch without blocking notes or automatically resuming`,async t=>{
  const {dir,store}=library(t);
  const {createCloud}=await import('./sync/cloud.ts');
  const {rpc,rows}=service();
  const email='reader@example.org';
  let fileCalls=0;
  const cloud=createCloud(store,{dataDir:dir,env:{PELLUCID_SUPABASE_URL:'https://project.supabase.co',
    PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',PELLUCID_R2_WORKER_URL:'https://files.example.org'},
    cloudFetch:async(url,init)=>{
      if (String(url).startsWith('https://files.example.org/')) {
        fileCalls++;
        return new Response(null,{status:code});
      }
      if (String(url).endsWith('/verify')) return Response.json({user:{id:randomUUID(),email},access_token:'token',refresh_token:'refresh',expires_in:3600});
      const body=JSON.parse(String(init?.body));
      return Response.json(body.op==='register'?[]:await rpc(body.op,body.args));
    }});
  t.after(()=>cloud.close());
  const note=store.createNote('First');
  const other=store.createNote('Second');
  const image=store.saveAsset('data:image/png;base64,YWJj');
  for (const {id} of [note,other]) store.saveNote(id,'![](assets/'+image+')',0);
  await cloud.act({op:'verify',email,code:'123456'});
  const limited=await cloud.act({op:'enable',merge:true,files:true});
  assert.equal(limited.fileLimit,code!==503);
  assert.equal(limited.fileUnavailable,code===503);
  assert.equal(limited.files,false);
  assert.equal(limited.enabled,true);
  store.saveNote(note.id,'still syncing',1);
  const next=await cloud.act({op:'sync'});
  assert.equal(rows.get(note.id)?.body.note,'still syncing');
  assert.equal(next.pending,0);
  assert.equal(fileCalls,1);
  await cloud.act({op:'pause'});
  await cloud.act({op:'enable',merge:true,files:true});
  assert.equal(fileCalls,2);
});

test('attachments are hashed and deduplicated, PDF is downloaded on demand, position is digest-bound',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const data=Buffer.concat([Buffer.from('%PDF-1.6'),Buffer.alloc(4*1024*1024,4)]);
  const pdf=a.store.importPdf({base64:data.toString('base64')});
  const image=a.store.saveAsset('data:image/png;base64,YWJj');
  a.store.saveNote(pdf.id,'![](assets/'+image+')',0);
  a.store.library.saveProgress(pdf.id,14,hash(data));
  const shared=new Map<string,Buffer>();
  let tamper=false;
  const req=async (key:string,method:string,bytes?:Buffer)=>{
    if(method==='POST') return new Response(null,{status:405}); // old Worker
    if(method==='PUT') { assert.equal(hash(bytes!),key);shared.set(key,bytes!); }
    const body=shared.get(key);
    return new Response(method==='GET' && body ? new Uint8Array(tamper ? Buffer.from('bad') : body) : null,{status:body ? 200:404});
  };
  const fa=syncFiles(a.store,a.dir,req),fb=syncFiles(b.store,b.dir,req);
  a.sync.enable('one',true);b.sync.enable('one',true);
  await a.sync.sync(rpc,fa);await b.sync.sync(rpc,fb);
  assert.equal(b.store.library.progress(pdf.id,hash(data)),14);
  assert.equal(b.store.library.progress(pdf.id,'f'.repeat(64)),0);
  assert.equal(b.store.readAsset(image).buffer.toString(),'abc');
  assert.equal(shared.size,3);
  assert.ok(!JSON.stringify(rows.get(pdf.id)).includes('base64'));
  assert.throws(()=>b.store.readPdfBinary(pdf.id));
  tamper=true;
  await assert.rejects(fb.ensurePdf(pdf.id));
  assert.throws(()=>b.store.readPdfBinary(pdf.id));
  tamper=false;
  await fb.ensurePdf(pdf.id);
  assert.deepEqual(b.store.readPdfBinary(pdf.id),data);
  const cached=join(b.dir,'pdfs',hash(data)+'.pdf');
  const other=a.store.createNote('Keep my image').id;
  a.store.saveNote(other,'![](assets/'+image+')',0);
  a.store.trashSource(pdf.id);
  await a.sync.sync(rpc,fa);await b.sync.sync(rpc,fb);
  assert.ok(existsSync(cached));
  a.store.purgeSource(pdf.id,true);
  await a.sync.sync(rpc,fa);await b.sync.sync(rpc,fb);
  assert.equal(existsSync(cached),false);
  assert.ok(b.store.hasAsset(image));
  assert.equal(b.store.db.prepare('SELECT 1 FROM reading_progress WHERE source_id=?').get(pdf.id),undefined);
  a.store.purgeSource(other);
  await a.sync.sync(rpc,fa);await b.sync.sync(rpc,fb);
  assert.equal(b.store.hasAsset(image),false);
});

test('keeping a local copy after a remote purge rechecks collected attachments without re-uploading shared bytes',async t=>{
  const a=library(t),b=library(t),{rows,rpc}=service();
  const data=Buffer.from('%PDF-1.4 original'),pdf=a.store.importPdf({base64:data.toString('base64')});
  const image=a.store.saveAsset('data:image/png;base64,YWJj');
  a.store.saveNote(pdf.id,'![A](assets/'+image+')',0);
  const bucket=new Map<string,Buffer>();
  const writes:string[]=[];
  const req=async(key:string,method:string,bytes?:Buffer)=>{
    if (bytes) {writes.push(key);bucket.set(key,bytes);}
    const value=bucket.get(key);
    return new Response(method==='GET' && value ? new Uint8Array(value) : null,{status:value?200:404});
  };
  const fa=syncFiles(a.store,a.dir,req),fb=syncFiles(b.store,b.dir,req);
  a.sync.enable('one',true); b.sync.enable('one',true);
  await a.sync.sync(rpc,fa); await b.sync.sync(rpc,fb);
  await fb.ensurePdf(pdf.id);
  b.store.saveNote(pdf.id,'edited ![A](assets/'+image+')',1);
  a.store.purgeSource(pdf.id);
  await a.sync.sync(rpc,fa);
  bucket.delete(hash(data));
  await b.sync.sync(rpc,fb);
  const gen=Number(b.store.db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(pdf.id)?.generation);
  b.sync.resolve(pdf.id,rows.get(pdf.id)!.rev,gen,'local');
  writes.length=0;
  const result=await b.sync.sync(async(op,args)=>{
    if (op==='push' && args.key===pdf.id && !bucket.has(hash(data))) throw new HttpError(424,'recheck');
    return rpc(op,args);
  },fb);
  assert.deepEqual(writes,[hash(data)]);
  assert.equal(result.fileFailure,false);
  assert.equal(b.sync.pending(),0);
  assert.ok(rows.get(pdf.id)?.body.pdf);
  assert.ok(rows.get(pdf.id)?.body['image:'+image]);
});

test('PDF windows deduplicate, bound writes and resume after a failed chunk without publishing a partial descriptor',async t=>{
  const {store,dir}=library(t);
  const path=join(dir,'large.pdf');
  const first=Buffer.alloc(4*1024*1024,1),last=Buffer.from('last');
  first.write('%PDF-1.7');
  writeFileSync(path,Buffer.concat([first,first,last]));
  const {id}=store.importPdf({path});
  const calls:string[]=[];
  let fail=true;
  const budget=fileBudget(store,async(key,method,bytes)=>{
    calls.push(method);
    if (method==='POST') {
      assert.deepEqual(JSON.parse(bytes!.toString()),[hash(first),hash(last)]);
      return Response.json([false,false]);
    }
    if (method==='HEAD') return new Response(null,{status:404});
    if (key===hash(last) && fail) throw Error('interrupted');
    await new Promise(resolve=>setTimeout(resolve,5));
    return new Response(null,{status:204});
  });
  const files=syncFiles(store,dir,budget.request);
  const parts:Parts={};
  await assert.rejects(files.prepare(id,parts),/interrupted/);
  assert.equal(parts.pdf,undefined);
  assert.deepEqual(calls,['POST','PUT','PUT']);
  assert.equal(store.db.prepare('SELECT reads FROM sync_file_budget').get()?.reads,2);
  fail=false;
  await files.prepare(id,parts);
  assert.deepEqual(calls,['POST','PUT','PUT','HEAD','PUT']);
  assert.deepEqual(JSON.parse(String(parts.pdf)).chunks,[hash(first),hash(first),hash(last)]);
});

test('late attachment opt-in, out-of-order position and missing linked file do not block text sync',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const file=join(a.dir,'linked.pdf');
  writeFileSync(file,'%PDF-1.4 fake');
  const {id}=a.store.importPdf({path:file});
  const image=a.store.saveAsset('data:image/png;base64,YWJj');
  a.store.saveNote(id,'![Figure](assets/'+image+')',0);
  a.store.library.saveProgress(id,26,'e'.repeat(64));
  const shared=new Map<string,Buffer>();
  const req=async(key:string,method:string,bytes?:Buffer)=>{
    if(bytes)shared.set(key,bytes);
    const data=shared.get(key);
    return new Response(method==='GET' && data?new Uint8Array(data):null,{status:data?200:404});
  };
  const fa=syncFiles(a.store,a.dir,req),fb=syncFiles(b.store,b.dir,req);
  a.sync.enable('one',false);
  await a.sync.sync(rpc);
  a.store.updateSource(id,{title:'Renamed'});
  await a.sync.sync(rpc);
  b.sync.enable('one',true);
  assert.equal((await b.sync.sync(rpc,fb)).fileFailure,false);
  assert.equal(b.store.library.progress(id,'e'.repeat(64)),26);
  assert.equal(b.store.hasAsset(image),false);
  a.sync.enable('one',true);
  await a.sync.sync(rpc,fa);
  await b.sync.sync(rpc,fb);
  assert.equal(b.store.hasAsset(image),true);
  rmSync(file);
  a.store.saveNote(id,'my edit',1);
  const other=a.store.createNote('Other');
  a.store.saveNote(other.id,'independent',0);
  assert.equal((await a.sync.sync(rpc,fa)).fileFailure,true);
  await b.sync.sync(rpc,fb);
  assert.equal(b.store.noteVersion(id).body,'my edit');
  assert.equal(b.store.noteVersion(other.id).body,'independent');
  assert.equal(a.store.db.prepare('SELECT count(*) AS n FROM sync_outbox').get()?.n,1);
});

test('a duplicate web address joins independent edits, uses one remote key and keeps both local IDs', async t => {
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/duplicate',title:'Paper',markdown:'Text'};
  const source=a.store.capture(item);
  const other=b.store.capture({...item,url:item.url+'#heading'});
  const mark=(comment:string)=>({id:randomUUID(),comment,anchor:{exact:'Text',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16)}});
  a.store.addAnnotation(source.id,mark('A'));
  b.store.addAnnotation(other.id,mark('B'));
  b.store.saveNote(other.id,'Local note',0);
  const turn=randomUUID();
  a.store.saveTurn(source.id,{id:turn,question:'Q',answer:source.id,citations:[
    {kind:'document',text:'Text',id:'1',sourceId:source.id,versionId:source.versionId},
  ]});
  a.sync.enable('one',false,true,true);
  b.sync.enable('one',false,true,true);
  await a.sync.sync(rpc);
  await b.sync.sync(rpc);
  await a.sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
  assert.throws(()=>b.sync.resolve(source.id,1,0,'local'));
  assert.ok(rows.get(source.id)?.body.meta);
  assert.equal(rows.has(other.id),false);
  assert.equal(b.sync.remoteKey(other.id),source.id);
  assert.equal(a.store.annotations(source.id).length,2);
  assert.equal(b.store.annotations(other.id).length,2);
  assert.equal(b.store.db.prepare('SELECT source_id FROM turns WHERE id=?').get(turn)?.source_id,other.id);
  const answer=b.store.db.prepare('SELECT citations,answer FROM turns WHERE id=?').get(turn)!;
  assert.equal(JSON.parse(String(answer.citations))[0].versionId,other.versionId);
  assert.equal(JSON.parse(String(answer.citations))[0].sourceId,other.id);
  assert.equal(answer.answer,source.id);
  assert.equal(a.store.noteVersion(source.id).body,'Local note');
  a.store.saveNote(source.id,'Second edit',1);
  await a.sync.sync(rpc);
  await replica(b.store).sync(rpc);
  assert.equal(b.store.noteVersion(other.id).body,'Second edit');
  b.store.trashSource(other.id);
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.listTrash().length,1);
  b.store.purgeSource(other.id);
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.deepEqual(rows.get(source.id)?.body,{});
  assert.equal(a.store.listTrash().length,0);
});

test('turning on offline web text after matching two links asks before replacing different archives',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/hidden',title:'Same'};
  const left=a.store.capture({...item,markdown:'older capture'});
  const right=b.store.capture({...item,markdown:'other capture'});
  a.sync.enable('one',false,false,true);
  b.sync.enable('one',false,false,false);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
  b.store.saveNote(right.id,'new note',0);
  await b.sync.sync(rpc);
  assert.equal(rows.get(left.id)!.body['version:'+left.versionId],'older capture');
  b.sync.enable('one',false,false,true);
  await b.sync.sync(rpc);
  const row=b.store.db.prepare('SELECT * FROM sync_conflicts').get()!;
  assert.equal(row.related,right.id);
  assert.equal(b.store.archive(right.id,right.versionId),'other capture');
  assert.equal(rows.get(left.id)!.body['version:'+left.versionId],'older capture');
  b.sync.resolve(String(row.key),Number(row.rev),1,'cloud');
  await b.sync.sync(rpc);
  assert.equal(b.store.archive(right.id,right.versionId),'other capture');
  assert.equal(b.store.archive(right.id,b.store.source(right.id).versionId),'older capture');
  assert.equal(b.store.noteVersion(right.id).body,'new note');
  assert.equal(b.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
});

test('a cloud tombstone while a same-URL decision is pending cannot remove the independent local copy',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/race',title:'Same',markdown:'Text'};
  const left=a.store.capture(item).id,right=b.store.capture(item).id;
  a.store.saveNote(left,'cloud',0); b.store.saveNote(right,'unsent',0);
  a.sync.enable('one',false); b.sync.enable('one',false);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT related FROM sync_conflicts').get()?.related,right);
  a.store.purgeSource(left);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  assert.equal(b.store.noteVersion(right).body,'unsent');
  assert.equal(b.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
  assert.equal(rows.get(right)?.body.note,'unsent');
  assert.deepEqual(rows.get(left)?.body,{});
});

test('a busy reader defers matching without publishing a duplicate or overwriting edits',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/in-use',title:'Same',markdown:'Text'};
  const left=a.store.capture(item).id,right=b.store.capture(item).id;
  let active=true;
  const sync=replica(b.store,key=>active && key===right);
  a.sync.enable('one',false);sync.enable('one',false);
  await a.sync.sync(rpc);await sync.sync(rpc);
  assert.equal(rows.has(right),false);
  b.store.saveNote(right,'still typing',0);
  active=false;
  await sync.sync(rpc);
  assert.equal(b.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
  assert.equal(rows.get(left)?.body.note,'still typing');
  assert.equal(rows.has(right),false);
});

test('review reports an unimported document, never a purge, and restores a web capture deleted during review',async t=>{
  const {createCloud}=await import('./sync/cloud.ts');
  const a=library(t),b=library(t),{rpc,rows}=service();
  const email='reader@example.org';
  const cloud=createCloud(b.store,{dataDir:b.dir,env:{
    PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
  },cloudFetch:async(url,init)=>{
    if (String(url).endsWith('/verify')) return Response.json({user:{id:randomUUID(),email},access_token:'token',refresh_token:'refresh',expires_in:3600});
    if (String(url).endsWith('/pellucid_read_delta')) return Response.json({code:'PGRST202'},{status:404});
    const {op,args}=JSON.parse(String(init?.body));
    if (op==='register') return Response.json([]);
    if (op==='text_usage') return Response.json({used:1,limit:100});
    return Response.json(await rpc(op,args));
  }});
  t.after(()=>cloud.close());
  const item={url:'https://example.org/late',title:'Shared URL',markdown:'Body'};
  const left=a.store.capture(item).id,right=b.store.capture(item).id;
  a.store.saveNote(left,'online',0);b.store.saveNote(right,'offline',0);
  a.sync.enable('one',false);await a.sync.sync(rpc);
  await cloud.act({op:'verify',email,code:'123456'});
  const initial=await cloud.act({op:'enable',merge:true,files:false});
  const row=initial.conflicts[0];
  assert.equal(row.title,'Shared URL');
  assert.match(cloud.compare(row.key).local.text,/offline/);
  assert.equal(cloud.compare(row.key).local.purged,false);
  b.store.purgeSource(right);
  const review=cloud.status().conflicts[0];
  assert.equal(cloud.compare(review.key).local.missing,true);
  assert.equal(cloud.compare(review.key).local.purged,false);
  await assert.rejects(cloud.act({op:'resolve',...row,use:'cloud'}));
  await assert.rejects(cloud.act({op:'resolve',...review,use:'local'}));
  const resolved=await cloud.act({op:'resolve',...review,use:'cloud'});
  assert.equal(resolved.conflicts.length,0);
  assert.equal(b.store.noteVersion(right).body,'online');
  assert.equal(rows.get(left)?.body.note,'online');
  assert.equal(rows.has(right),false);
  for (const entry of [a.store.createNote('New'),a.store.importMarkdown({markdown:'Some text'}),
    a.store.importPdf({base64:Buffer.from('%PDF-1.4 test').toString('base64')})]) {
    await a.sync.sync(rpc);
    const incoming=rows.get(entry.id)!;
    b.store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote) VALUES(?,?,?)').run(entry.id,incoming.rev,JSON.stringify(incoming.body));
    assert.equal(cloud.compare(entry.id).local.missing,true);
    assert.equal(cloud.compare(entry.id).local.purged,false);
    assert.throws(()=>b.sync.resolve(entry.id,incoming.rev,0,'local'));
    assert.ok(rows.get(entry.id)?.body.meta);
  }
});

test('legacy duplicate after the cursor is reconciled without deleting either cloud record',async t=>{
  const a=library(t),{rpc,rows}=service();
  const {id}=a.store.capture({url:'https://example.org/legacy',title:'Diy-LLM',markdown:'offline text'});
  a.sync.enable('one',false,true,false);
  await a.sync.sync(rpc);
  const key=randomUUID(),versionId=randomUUID();
  const body={...rows.get(id)!.body};
  delete body['version:'+JSON.parse(body.meta).versionId];
  body.meta=JSON.stringify({...JSON.parse(body.meta),versionId});
  body['version:'+versionId]=WEB_LIVE_ARCHIVE;
  await rpc('push',{key,base:0,patch:body,remove:[]});
  const rev=rows.get(key)!.rev;
  a.store.db.prepare('INSERT INTO sync_conflicts(key,rev,remote,omitted) VALUES(?,?,?,?)').run(key,rev,JSON.stringify(body),'[]');
  a.store.db.prepare('UPDATE sync_state SET cursor=?').run(rev);
  a.store.db.prepare("UPDATE sources SET updated_at='2024-01-01' WHERE id=?").run(id);
  assert.throws(()=>a.sync.resolve(key,rev,0,'local'));
  await a.sync.sync(rpc);
  assert.equal(a.store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
  assert.equal(a.store.db.prepare('SELECT count(*) n FROM sources').get()!.n,1);
  assert.equal(a.store.db.prepare('SELECT updated_at FROM sources WHERE id=?').get(id)!.updated_at,'2024-01-01');
  assert.equal(a.store.archive(id,a.store.source(id).versionId),'offline text');
  assert.ok(rows.get(id)!.body.meta && rows.get(key)!.body.meta);
  const secondary=[key,id].sort()[1];
  await rpc('push',{key:secondary,base:rows.get(secondary)!.rev,patch:{note:'later edit'},remove:[]});
  await a.sync.sync(rpc);
  assert.equal(a.store.noteVersion(id).body,'later edit');
  await rpc('push',{key:secondary,base:rows.get(secondary)!.rev,patch:{},remove:Object.keys(rows.get(secondary)!.body)});
  await a.sync.sync(rpc);
  assert.equal(a.store.noteVersion(id).body,'later edit');
});

test('conflicting notes on one URL require review and reject decisions after another edit',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const item={url:'https://example.org/review',title:'Same',markdown:'Text'};
  const left=a.store.capture(item).id,right=b.store.capture(item).id;
  a.store.saveNote(left,'cloud',0); b.store.saveNote(right,'local',0);
  a.sync.enable('one',false);b.sync.enable('one',false);
  await a.sync.sync(rpc);await b.sync.sync(rpc);
  const row=b.store.db.prepare('SELECT * FROM sync_conflicts').get()!;
  assert.equal(row.related,right);
  assert.equal(rows.has(right),false);
  assert.equal(rows.get(left)?.body.note,'cloud');
  b.store.saveNote(right,'new local',1);
  assert.throws(()=>b.sync.resolve(String(row.key),Number(row.rev),1,'cloud'));
  b.sync.resolve(String(row.key),Number(row.rev),2,'local');
  await b.sync.sync(rpc);await a.sync.sync(rpc);
  assert.equal(a.store.noteVersion(left).body,'new local');
  assert.equal(rows.has(right),false);
});

test('independent notes, Markdown and PDF imports with matching content are never joined by title or hash',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const sources=[a,b].map(({store,sync},i)=>{
    const ids=[store.createNote('Same'),store.importMarkdown({markdown:'# Same'}),
      store.importPdf({base64:Buffer.from('%PDF-1.4 matching').toString('base64')})].map(r=>r.id);
    for (const key of ids) store.saveNote(key,'device '+i,0);
    sync.enable('one',false);
    return ids;
  });
  await a.sync.sync(rpc);await b.sync.sync(rpc);await a.sync.sync(rpc);
  for (const {store} of [a,b]) {
    assert.equal(store.db.prepare('SELECT count(*) n FROM sources').get()!.n,6);
    assert.equal(store.db.prepare('SELECT * FROM sync_conflicts').get(),undefined);
    for (const [i,ids] of sources.entries()) for (const key of ids) assert.equal(store.noteVersion(key).body,'device '+i);
  }
});

test('Supabase default email links are scoped to the configured project, purpose and email',async t=>{
  const project='https://project.supabase.co', email='reader@example.org';
  const token='a'.repeat(56);
  const link=project+'/auth/v1/verify?token='+token+'&type=magiclink&redirect_to=https%3A%2F%2Fexample.org';
  let calls=0, saved=0;
  let expired=false;
  const session=cloudSession({PELLUCID_SUPABASE_URL:project,PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'},
    randomUUID(),async(url,init)=>{
      calls++;
      if (url===project+'/auth/v1/logout?scope=local') return new Response(null,{status:204});
      assert.equal(url,project+'/auth/v1/verify');
      assert.equal(init?.redirect,'error');
      assert.deepEqual(JSON.parse(String(init?.body)),{token_hash:token,type:'email'});
      if (expired) return Response.json({error_code:'otp_expired'},{status:403});
      return Response.json({user:{id:randomUUID(),email},access_token:'access',refresh_token:'refresh',expires_in:3600});
    },async()=>{ saved++; return null; });
  t.after(()=>session.close());
  for (const invalid of ['1234',token,link.replace('https:','http:'),link.replace('project.','another.'),
    link.replace('magiclink','recovery'),link.replace('/verify','/callback'),link+'&token='+token,link+'&type=signup']) {
    await assert.rejects(session.verify(email,invalid),/完整链接/);
  }
  assert.equal(calls,0);
  expired=true;
  await assert.rejects(session.verify(email,link),/过期/);
  expired=false;
  await assert.rejects(session.verify('different@example.org',link),/邮箱不匹配/);
  assert.equal(calls,3);
  assert.equal(saved,0);
  assert.equal(session.email,undefined);
  await session.verify(email.toUpperCase(),link);
  assert.equal(saved,1);
  assert.equal(session.email,email);
});

test('mail quota does not lock verification and independent verification throttles respect Retry-After',async t=>{
  const dir=directory();
  const email='test@example.org';
  const code='https://project.supabase.co/auth/v1/verify?token='+'b'.repeat(56)+'&type=signup';
  const ops:string[]=[];
  const cloudFetch:typeof fetch=async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    ops.push(body.op ?? new URL(String(url)).pathname);
    if(String(url).endsWith('/otp')) return Response.json({error_code:'over_email_send_rate_limit'},{status:429,headers:{'Retry-After':'180'}});
    if(String(url).endsWith('/verify')) return Response.json({error_code:'over_request_rate_limit'},{status:429,headers:{'Retry-After':'22'}});
    if(String(url).endsWith('grant_type=password')) {
      assert.deepEqual(body,{email,password:' test-only '});
      return Response.json({user:{id:randomUUID(),email},access_token:'access',refresh_token:'refresh',expires_in:3600});
    }
    assert.equal(body.op,'register');
    return Response.json([]);
  };
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',cloudFetch,
    env:{PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'}});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const call=(payload:object)=>hub.inject({method:'POST',url:'/v1/cloud/action',headers,payload});
  const before=Date.now();
  for (const [op,reason] of [['send','quota'],['verify','verify']]) {
    for (let i=0; i<2; i++) {
      const result=await call(op==='send'?{op,email}:{op,email,code});
      assert.equal(result.statusCode,429);
      assert.equal(result.json().signInError,reason);
    }
  }
  const status=(await hub.inject({method:'GET',url:'/v1/cloud/status',headers})).json();
  assert.ok(status.retryAt.send>=before+180000 && status.retryAt.send<=Date.now()+180000);
  assert.ok(status.retryAt.verify>=before+22000 && status.retryAt.verify<=Date.now()+22000);
  assert.equal(status.retryAt.password,undefined);
  const login=await call({op:'password',email,password:' test-only '});
  assert.equal(login.statusCode,200);
  assert.equal(login.json().enabled,false);
  assert.equal(login.json().email,email);
  assert.ok(!login.body.includes('test-only'));
  assert.deepEqual(ops,['/auth/v1/otp','/auth/v1/verify','/auth/v1/token','register']);
});

const authEnv={PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'};
function authHub(t:TestContext,cloudFetch:typeof fetch) {
  const dir=directory();
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',env:authEnv,cloudFetch});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  return {
    call:(payload:object,desktop=true)=>hub.inject({method:'POST',url:'/v1/cloud/action',payload,
      headers:{...headers,'x-pellucid-settings-token':desktop?'private':''}}),
    status:async()=>(await hub.inject({method:'GET',url:'/v1/cloud/status',headers})).json(),
  };
}

test('proxy interruptions retry only account reads, keep the session, and distinguish a real revocation',async t=>{
  const dir=directory();
  const email='reader@example.org';
  const profile={revision:0,avatar:null,displayName:'Reader',bio:''};
  const quota={stored:1,reserved:1,limit:100};
  let mode:'recover'|'offline'|'gateway'|'revoked'|'healthy'='recover';
  const calls:Record<string,number>={};
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',
    env:{...authEnv,PELLUCID_R2_WORKER_URL:'https://files.example.org'},
    cloudFetch:async(url,init)=>{
      const path=new URL(String(url)).pathname;
      if (path==='/auth/v1/verify') return Response.json({
        user:{email,id:randomUUID()},access_token:'test',refresh_token:'refresh',expires_in:3600,
      });
      const body=init?.body ? JSON.parse(String(init.body)) : {};
      const op=path==='/account' ? init!.method! : body.op;
      calls[op]=(calls[op]??0)+1;
      if (op==='register') return Response.json([]);
      if (mode==='gateway') return new Response('<html>blocked</html>',{status:403,headers:{'Content-Type':'text/html'}});
      if (mode==='revoked') return Response.json({message:'device revoked'},{status:400});
      if (mode==='offline' || (mode==='recover' && calls[op]===1))
        throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}});
      return Response.json(op==='devices' ? [] : {profile,quota});
    }});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const call=(payload:object)=>hub.inject({method:'POST',url:'/v1/cloud/action',headers,payload});
  const {authSession:session}= (await call({op:'verify',email,code:'123456'})).json();
  assert.ok(session);
  const devices=()=>call({op:'devices',session});
  const account=(edit=false)=>hub.inject({method:'POST',url:'/v1/cloud/profile',headers,payload:{session,...(edit&&{profile})}});
  assert.equal((await devices()).statusCode,200);
  assert.deepEqual((await account()).json(),{profile,quota});
  assert.equal(calls.devices,2);
  assert.equal(calls.GET,2);
  mode='offline';
  assert.equal((await devices()).json().signInError,'deviceConnection');
  assert.equal((await account()).json().profileError,503);
  assert.equal((await account(true)).json().profileError,503);
  assert.equal(calls.PUT,1);
  assert.equal(calls.devices,4);
  assert.equal(calls.GET,4);
  mode='gateway';
  assert.equal((await devices()).json().signInError,'deviceConnection');
  assert.equal((await account()).json().profileError,503);
  assert.equal(calls.devices,5);
  assert.equal(calls.GET,5);
  mode='healthy';
  assert.equal((await devices()).json().authSession,session);
  mode='revoked';
  assert.equal((await devices()).statusCode,401);
  assert.equal((await hub.inject({url:'/v1/cloud/status',headers})).json().authSession,undefined);
});

test('startup can paint a protected thumbnail before login, never giving it session authority',async t=>{
  const dir=directory(),id=randomUUID(),pixels=Buffer.alloc(96*96*4,128).toString('base64');
  const portrait={owner:hash(authEnv.PELLUCID_SUPABASE_URL+':'+id),plan:'pro',pixels};
  const login=Promise.withResolvers<void>(),devices=Promise.withResolvers<void>();
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',
    env:{...authEnv,PELLUCID_R2_WORKER_URL:'https://files.example.org'},
    credentials:async (_key,value)=>value===undefined ? {token:'stored',portrait} : null,
    cloudFetch:async url=>{
      if (String(url).endsWith('grant_type=refresh_token')) {
        await login.promise;
        return Response.json({user:{id,email:'reader@example.org'},access_token:'test',refresh_token:'renewed',expires_in:3600});
      }
      await devices.promise;
      return Response.json([]);
    }});
  t.after(async()=>{login.resolve();devices.resolve();await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const status=async (q='')=>(await hub.inject({url:'/v1/cloud/status'+q,headers})).json();
  const preview=await status('?startup=local');
  assert.equal(preview.restoring,true);
  assert.equal(preview.authSession,undefined);
  assert.equal(preview.portrait.pixels,pixels);
  assert.equal(preview.portrait.owner,undefined);
  assert.equal((await status()).portrait,undefined);
  login.resolve();
  const restored=await status('?startup=login');
  assert.ok(restored.authSession);
  assert.equal(restored.plan,'free');
  assert.equal(restored.portrait.pixels,pixels);
  assert.equal(restored.restoring,false);
  devices.resolve();
});

test('a device refresh clears a startup outage without enabling sync or discarding saved credentials',async t=>{
  const dir=directory();
  const user={id:randomUUID(),email:'reader@example.org'};
  const vaultWrites:unknown[]=[];
  let online=false;
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',env:authEnv,
    credentials:async (_key,value)=>{
      if (value===undefined) return 'saved';
      vaultWrites.push(value);
      return null;
    },
    cloudFetch:async(url,init)=>{
      if (String(url).endsWith('grant_type=refresh_token'))
        return Response.json({user,access_token:'test',refresh_token:'renewed',expires_in:3600});
      assert.equal(JSON.parse(String(init?.body)).op,'devices');
      if (!online) throw new TypeError('connection unavailable');
      return Response.json([]);
    }});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const status=(await hub.inject({url:'/v1/cloud/status',headers})).json();
  assert.equal(status.email,user.email);
  assert.equal(status.error,'network');
  online=true;
  const result=await hub.inject({method:'POST',url:'/v1/cloud/action',headers,payload:{op:'devices',session:status.authSession}});
  assert.equal(result.statusCode,200);
  assert.equal(result.json().error,undefined);
  assert.equal(result.json().enabled,false);
  assert.equal(result.json().authSession,status.authSession);
  assert.deepEqual(vaultWrites,['renewed']);
});

test('invitation codes reserve an address without starting a session or sharing credentials',async t=>{
  const email='reader@example.org',code=randomUUID().replaceAll('-','');
  const action={op:'claimInvite',email,code};
  for (const accepted of [true,false]) {
    let requests=0;
    const {call}=authHub(t,async (url,init)=>{
      requests++;
      assert.equal(String(url),authEnv.PELLUCID_SUPABASE_URL+'/rest/v1/rpc/pellucid_claim_invite');
      assert.equal(init?.redirect,'error');
      assert.equal(new Headers(init?.headers).get('Authorization'),null);
      assert.deepEqual(JSON.parse(String(init?.body)),{code,email_address:email});
      return Response.json(accepted);
    });
    assert.equal((await call(action,false)).statusCode,403);
    assert.equal((await call({...action,code:'invalid'})).statusCode,400);
    assert.equal((await call({...action,plan:'pro'})).statusCode,400);
    const result=await call(action);
    if (accepted) assert.equal(result.statusCode,200);
    else assert.equal(result.json().signInError,'inviteCode');
    assert.equal(result.json().authSession,undefined);
    assert.ok(!result.body.includes(code) && !result.body.includes(email));
    assert.equal((await call(action)).json().signInError,'inviteCode');
    assert.equal(requests,1);
  }
});

test('password sign-up waits for verification, conceals existing users and shares the email cooldown',async t=>{
  const email='reader@example.org', password=' test-only ';
  const user={email,id:randomUUID()};
  for (const signup of [Response.json(user),Response.json({...user,identities:[]}),
    Response.json({error_code:'user_already_exists',msg:password},{status:422})]) {
    const calls:string[]=[];
    const {call}=authHub(t,async (url,init)=>{
      const body=JSON.parse(String(init?.body));
      calls.push(body.op ?? new URL(String(url)).pathname);
      if (String(url).endsWith('/signup')) {
        assert.equal(init?.method,'POST');
        assert.equal(init?.redirect,'error');
        assert.equal(new Headers(init?.headers).get('Authorization'),null);
        assert.deepEqual(body,{email,password});
        return signup;
      }
      if (String(url).endsWith('/verify')) return Response.json({user,access_token:'access',refresh_token:'refresh',expires_in:3600});
      assert.equal(body.op,'register');
      return Response.json([]);
    });
    const action={op:'signup',email,password};
    assert.equal((await call(action,false)).statusCode,403);
    assert.equal((await call({...action,app_metadata:{pellucid_admin:true}})).statusCode,400);
    for (const invalid of ['short','         ','🙂'.repeat(7),'码'.repeat(25)]) {
      assert.equal((await call({...action,password:invalid})).json().signInError,'newPassword');
    }
    assert.deepEqual(calls,[]);
    const before=Date.now();
    const result=await call(action);
    assert.equal(result.statusCode,200);
    assert.equal(result.json().email,undefined);
    assert.equal(result.json().authSession,undefined);
    assert.ok(result.json().retryAt.send>=before+60000);
    for (const secret of [password,email,user.id,'identities','user_already_exists']) assert.ok(!result.body.includes(secret));
    assert.equal((await call({op:'send',email})).statusCode,429);
    assert.equal((await call(action)).statusCode,429);
    const login=await call({op:'verify',email,code:'123456'});
    assert.equal(login.json().email,email);
    assert.equal(login.json().enabled,false);
    assert.equal((await call(action)).statusCode,409);
    assert.deepEqual(calls,['/auth/v1/signup','/auth/v1/verify','register']);
  }
  assert.ok(validNewPassword('码'.repeat(24)));
});

test('an immediate sign-up session must belong to the confirmed email and register the device',async t=>{
  const email='reader@example.org', user={email,id:randomUUID(),email_confirmed_at:new Date().toISOString()};
  let returned:unknown={email};
  const ops:string[]=[];
  const {call,status}=authHub(t,async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    ops.push(body.op ?? new URL(String(url)).pathname);
    if (String(url).endsWith('/signup')) return Response.json(returned);
    if (String(url).includes('/logout')) return new Response(null,{status:204});
    assert.equal(body.op,'register');
    return Response.json([]);
  });
  const signup=()=>call({op:'signup',email,password:' secret-test '});
  assert.equal((await signup()).statusCode,502);
  const complete={user,access_token:'access-secret',refresh_token:'refresh-secret',expires_in:3600};
  returned={...complete,user:{...user,email:'other@example.org'}};
  assert.equal((await signup()).json().signInError,'mismatch');
  returned={...complete,user:{...user,email_confirmed_at:null}};
  assert.equal((await signup()).json().signInError,'unconfirmed');
  assert.equal((await status()).email,undefined);
  returned=complete;
  const result=await signup();
  assert.equal(result.json().email,email);
  assert.equal(result.json().enabled,false);
  assert.ok(!result.body.includes('secret'));
  assert.deepEqual(ops,['/auth/v1/signup','/auth/v1/signup','/auth/v1/logout','/auth/v1/signup','/auth/v1/logout','/auth/v1/signup','register']);
});

test('sign-up handles provider errors without disclosing response details or throttling password sign-in',async t=>{
  const email='reader@example.org', password='secret-123';
  let code='weak_password';
  const {call,status}=authHub(t,async url=>{
    if (String(url).endsWith('grant_type=password')) return Response.json({error_code:'email_not_confirmed'},{status:400});
    assert.ok(String(url).endsWith('/signup'));
    return Response.json({error_code:code,msg:password},{status:code==='over_email_send_rate_limit'?429:422,
      headers:{'Retry-After':'120'}});
  });
  const before=Date.now();
  for (const [error,reason] of [['weak_password','weakPassword'],['signup_disabled','signupDisabled'],
      ['email_address_not_authorized','team'],['over_email_send_rate_limit','quota']]) {
    code=error;
    const result=await call({op:'signup',email,password});
    assert.equal(result.json().signInError,reason);
    assert.ok(!result.body.includes(password));
  }
  assert.ok((await status()).retryAt.send>=before+120000);
  assert.equal((await call({op:'send',email})).json().signInError,'quota');
  assert.equal((await call({op:'password',email,password})).json().signInError,'unconfirmed');
});

test('an email user can set a password without a file service and sign back in without sending mail',async t=>{
  const user={id:randomUUID(),email:'reader@example.org'};
  const password=' secret-test ';
  const calls:string[]=[];
  let revoked=false;
  const {call,status}=authHub(t,async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    const target=new URL(String(url));
    calls.push(body.op ?? target.pathname);
    assert.equal(target.origin,authEnv.PELLUCID_SUPABASE_URL);
    assert.equal(init?.redirect,'error');
    if (target.pathname==='/auth/v1/verify' || target.search==='?grant_type=password') {
      if (target.search) assert.deepEqual(body,{email:user.email,password});
      return Response.json({user,access_token:'access-secret',refresh_token:'refresh-secret',expires_in:3600});
    }
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer access-secret');
    if (target.pathname==='/auth/v1/user') {
      assert.equal(init?.method,'PUT');
      assert.deepEqual(body,{password});
      return Response.json({...user,app_metadata:{pellucid_admin:true},user_metadata:{password}});
    }
    assert.ok(!String(init?.body).includes(password));
    if (target.pathname==='/auth/v1/logout') return new Response(null,{status:204});
    if (body.op==='register') return Response.json([]);
    assert.equal(body.op,'access');
    return revoked?Response.json({message:'device revoked'},{status:400}):Response.json({id:user.id});
  });
  const login=(await call({op:'verify',email:user.email,code:'123456'})).json();
  assert.ok(login.authSession);
  assert.equal(login.profileSession,undefined);
  assert.equal(login.resetAllowed,true);
  const action={op:'setPassword',session:login.authSession,password};
  assert.equal((await call({...action,currentPassword:password})).json().signInError,'samePassword');
  assert.equal((await call(action,false)).statusCode,403);
  assert.equal((await call({...action,email:'other@example.org'})).statusCode,400);
  assert.equal((await call({...action,password:'short'})).json().signInError,'newPassword');
  const update=await call(action);
  assert.equal(update.statusCode,200);
  assert.ok(!update.body.includes('secret'));
  assert.equal(update.json().enabled,false);
  assert.equal(update.json().admin,false);
  assert.equal(update.json().authSession,login.authSession);
  assert.equal(update.json().resetAllowed,false);
  await call({op:'logout'});
  assert.equal((await call(action)).statusCode,401);
  const next=(await call({op:'password',email:user.email,password})).json();
  assert.ok(next.authSession && next.authSession!==login.authSession);
  assert.equal((await call(action)).statusCode,409);
  assert.equal((await call({op:'reauthenticate',session:login.authSession})).statusCode,409);
  assert.equal((await status()).authSession,next.authSession);
  revoked=true;
  assert.equal((await call({...action,session:next.authSession})).statusCode,401);
  assert.equal((await status()).authSession,undefined);
  assert.deepEqual(calls,['/auth/v1/verify','register','access','/auth/v1/user','/auth/v1/logout',
    '/auth/v1/token','register','access','/auth/v1/logout']);
});

test('password updates respect reauthentication, current password and independent rate limits',async t=>{
  const user={id:randomUUID(),email:'reader@example.org'};
  const password=' secret-test ', currentPassword='old-secret',nonce='00123456';
  let sends=0,updates=0;
  let restricted=true;
  const {call,status}=authHub(t,async (url,init)=>{
    const path=new URL(String(url)).pathname;
    if (path==='/auth/v1/verify') return Response.json({user,access_token:'access',refresh_token:'refresh',expires_in:3600});
    assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer access');
    if (path==='/auth/v1/reauthenticate') {
      sends++;
      assert.equal(init?.method,'GET');
      assert.equal(init?.body,undefined);
      return Response.json({});
    }
    const body=JSON.parse(String(init?.body));
    if (body.op==='register') return Response.json([]);
    if (body.op==='access') return Response.json({id:user.id});
    assert.equal(path,'/auth/v1/user');
    if (restricted) return Response.json({error_code:'insufficient_aal'},{status:401});
    updates++;
    const fail=(error_code:string)=>Response.json({error_code,msg:password},{status:400});
    if (!body.nonce) return fail('reauthentication_needed');
    if (body.nonce!==nonce) return fail('reauthentication_not_valid');
    if (!body.current_password) return fail('current_password_required');
    if (body.current_password!==currentPassword) return fail('current_password_invalid');
    assert.deepEqual(body,{password,current_password:currentPassword,nonce});
    if (updates===5) return Response.json(user);
    return Response.json({msg:password},{status:429,headers:{'Retry-After':'90'}});
  });
  const session=(await call({op:'verify',email:user.email,code:'123456'})).json().authSession;
  const update={op:'setPassword',session,password},request={op:'reauthenticate',session};
  assert.equal((await call(update)).json().signInError,'mfa');
  assert.equal((await status()).authSession,session);
  restricted=false;
  assert.equal((await call(update)).json().signInError,'reauthentication');
  const before=Date.now();
  assert.ok((await call(request)).json().retryAt.reauthenticate>=before+60000);
  assert.equal((await call(request)).statusCode,429);
  assert.equal(sends,1);
  assert.equal((await call({...update,nonce:'invalid'})).statusCode,400);
  assert.equal((await call({...update,nonce:'123456'})).json().signInError,'invalidNonce');
  assert.equal((await call({...update,nonce})).json().signInError,'currentPassword');
  assert.equal((await call({...update,nonce,currentPassword:'wrong'})).json().signInError,'currentPassword');
  const complete={...update,nonce,currentPassword};
  const result=await call(complete);
  assert.equal(result.statusCode,200);
  assert.ok(!result.body.includes('secret')&&!result.body.includes(nonce));
  assert.equal((await call(complete)).json().signInError,'setPassword');
  assert.equal((await call(complete)).statusCode,429);
  assert.ok((await status()).retryAt.setPassword>=before+90000);
  assert.equal(updates,6);
});

test('a late device check cannot apply the previous password form to a different login',async t=>{
  const first={id:randomUUID(),email:'reader@example.org'},second={id:randomUUID(),email:'other@example.org'};
  const started=Promise.withResolvers<void>(),pending=Promise.withResolvers<Response>();
  let writes=0;
  const saved:(string|null)[]=[];
  const session=cloudSession(authEnv,randomUUID(),async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    if (String(url).endsWith('/verify')) return Response.json({user:body.email===first.email?first:second,
      access_token:'access',refresh_token:'refresh',expires_in:3600});
    if (String(url).includes('/logout')) return new Response(null,{status:204});
    if (body.op==='access') {started.resolve();return pending.promise;}
    writes++;
    return Response.json(second);
  },async (_key,value)=>{if (value!==undefined) saved.push(value);return null;});
  t.after(()=>session.close());
  await session.verify(first.email,'123456');
  const stale=session.setPassword(session.authSession!,' secret-test ');
  await started.promise;
  await session.logout();
  await session.verify(second.email,'123456');
  pending.resolve(Response.json({id:first.id}));
  await assert.rejects(stale,/登录状态已更改/);
  assert.equal(writes,0);
  assert.equal(session.email,second.email);
  assert.deepEqual(saved,['refresh',null,'refresh']);
});

test('only trusted membership metadata controls badges and logout invalidates profile access',async ()=>{
  for(const [claim,plan] of [['pro','pro'],['plus','plus'],['free','free'],[undefined,'free'],['admin','free']]) {
    const email='badge@example.org';
    let profileCalls=0;
    const session=cloudSession({
      PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
      PELLUCID_R2_WORKER_URL:'https://files.example.org',
    },randomUUID(),async (url,init)=>{
      if(String(url).endsWith('/verify'))return Response.json({
        user:{id:randomUUID(),email,app_metadata:{pellucid_plan:claim},user_metadata:{pellucid_plan:'pro'}},
        access_token:'access',refresh_token:'refresh',expires_in:3600,
      });
      if(String(url).includes('/logout'))return new Response(null,{status:204});
      profileCalls++;
      assert.equal(init?.redirect,'error');
      return Response.json({profile:{revision:0,avatar:null,displayName:'',bio:''},quota:{stored:8,reserved:7,limit:100}});
    });
    await session.verify(email,'123456');
    const first=session.profileSession!;
    assert.equal(session.plan,plan);
    await assert.rejects(session.profile(first),/无法读取个人资料/);
    await session.logout();
    assert.equal(session.plan,undefined);
    assert.equal(session.profileSession,undefined);
    await session.verify(email,'123456');
    assert.notEqual(first,session.profileSession);
    await assert.rejects(session.profile(first),/重新打开/);
    assert.equal(profileCalls,1);
    session.close();
  }
});

test('account controls bind the session, reject ambiguous confirmations and clear only after a matching receipt',async t=>{
  const dir=directory(),uid=randomUUID(),email='user@example.org';
  let deletes=0,remoteEnds=0,answer='wrong';
  const other=randomUUID(),ref='c'.repeat(64);
  const cloudFetch:typeof fetch=async (url,init)=>{
    const target=new URL(String(url));
    const input=JSON.parse(String(init?.body));
    if (target.pathname.endsWith('/verify')) return Response.json({
      user:{id:uid,email},access_token:'access',refresh_token:'refresh',expires_in:3600,
    });
    if (target.pathname.endsWith('/pellucid_sync')) {
      if (input.op==='devices') return Response.json({message:'session expired'},{status:401});
      assert.equal(input.op,'register');
      return Response.json([{id:input.device_id,label:'Windows',seen:new Date().toISOString()}]);
    }
    if (target.pathname.endsWith('/pellucid_sign_out')) {
      assert.equal(input.all_others,remoteEnds!==0);
      assert.equal(input.target,remoteEnds===0?other:null);
      assert.equal(input.handle,remoteEnds===0?ref:null);
      remoteEnds++;
      return Response.json([{id:input.device_id,label:'Windows',seen:new Date().toISOString(),ref:'b'.repeat(64)}]);
    }
    assert.equal(target.href,'https://files.example.org/account');
    assert.equal(init?.method,'DELETE');
    assert.equal(init?.redirect,'error');
    assert.deepEqual(input,{confirmation:'DELETE '+email});
    deletes++;
    if (answer==='last') return new Response(null,{status:409});
    return Response.json({deleted:answer==='ok'?uid:randomUUID()});
  };
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',cloudFetch,
    env:{PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
      PELLUCID_R2_WORKER_URL:'https://files.example.org'}});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const call=(payload:object)=>hub.inject({method:'POST',url:'/v1/cloud/action',headers,payload});
  const login=async()=> (await call({op:'verify',email,code:'123456'})).json();
  const {authSession:session,device}=await login();
  const action={op:'deleteAccount',session,confirmation:'DELETE '+email};
  assert.equal((await call({...action,session:randomUUID()})).statusCode,409);
  assert.equal((await call({...action,confirmation:'DELETE '+email+' '})).statusCode,400);
  assert.equal((await call({...action,owner:randomUUID()})).statusCode,400);
  assert.equal((await call({op:'signOutDevice',session,target:device,ref:'a'.repeat(64)})).statusCode,409);
  assert.equal((await call({op:'signOutDevice',session,target:other,ref})).statusCode,200);
  assert.equal((await call({op:'signOutOthers',session})).statusCode,200);
  assert.equal(remoteEnds,2);
  assert.equal(deletes,0);
  assert.equal((await call(action)).json().signInError,'deleteUnknown');
  answer='last';
  assert.equal((await call(action)).json().signInError,'lastAdmin');
  answer='ok';
  const done=(await call(action)).json();
  assert.equal(done.email,undefined);
  assert.equal(done.authSession,undefined);
  assert.equal(done.enabled,false);
  assert.equal(deletes,3);
  const fresh=await login();
  await call({op:'devices',session:fresh.authSession});
  assert.equal((await hub.inject({method:'GET',url:'/v1/cloud/status',headers})).json().email,undefined);
});

test('deleting an account keeps local notes, foreign library bindings and traffic budgets',t=>{
  const {store,sync}=library(t);
  const {id}=store.createNote('Local');
  store.saveNote(id,'Local copy',0);
  sync.enable('owner',true,true,true);
  store.db.exec('update sync_file_budget set writes=7');
  sync.forgetDeletedAccount('someone else');
  assert.equal(sync.state().account,'owner');
  sync.forgetDeletedAccount('owner');
  assert.equal(sync.state().account,null);
  assert.equal(sync.pending(),0);
  assert.equal(store.db.prepare('select writes from sync_file_budget').get()?.writes,7);
  assert.equal(store.db.prepare('select title from sources where id=?').get(id)?.title,'Local');
  sync.enable('new account',false);
  assert.ok(sync.pending()>0);
});

test('admin status exposes only a trusted console URL and has no local admin proxy',async t=>{
  const dir=directory();
  const email='operator@example.org';
  const ops:string[]=[];
  let role:boolean|string='true';
  const cloudFetch:typeof fetch=async (url,init)=>{
    const target=new URL(String(url));
    assert.equal(target.origin,'https://project.supabase.co');
    ops.push(target.pathname);
    if (target.pathname.endsWith('/verify')) return Response.json({
      user:{id:randomUUID(),email,app_metadata:{pellucid_plan:'pro',pellucid_until:'2001-01-01',pellucid_admin:role},
        user_metadata:{pellucid_admin:true}},
      access_token:'access-secret',refresh_token:'refresh-secret',expires_in:3600,
    });
    if (target.pathname.endsWith('/logout')) return new Response(null,{status:204});
    assert.equal(JSON.parse(String(init?.body)).op,'register');
    return Response.json([]);
  };
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',cloudFetch,
    env:{PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
      PELLUCID_R2_WORKER_URL:'https://files.example.org'}});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'private'};
  const call=(payload:object)=>hub.inject({method:'POST',url:'/v1/cloud/action',headers,payload});
  const status=()=>hub.inject({method:'GET',url:'/v1/cloud/status',headers});
  const login=()=>call({op:'verify',email,code:'123456'});
  assert.equal((await status()).json().admin,false);
  assert.equal((await login()).statusCode,200);
  const regular=(await status()).json();
  assert.equal(regular.plan,'free');
  assert.equal(regular.admin,false);
  assert.equal(regular.adminUrl,undefined);
  assert.equal((await call({op:'logout'})).statusCode,200);
  role=true;
  assert.equal((await login()).statusCode,200);
  const admin=await status();
  assert.equal(admin.json().admin,true);
  assert.equal(admin.json().adminUrl,'https://files.example.org/console/');
  assert.ok(!admin.body.includes('secret'));
  const before=ops.length;
  const removed=await hub.inject({method:'POST',url:'/v1/cloud/admin',headers,payload:{session:admin.json().profileSession,command:{action:'audit'}}});
  assert.equal(removed.statusCode,404);
  assert.equal(ops.length,before);
  assert.equal((await call({op:'logout'})).statusCode,200);
  const signedOut=(await status()).json();
  assert.equal(signedOut.admin,false);
  assert.equal(signedOut.adminUrl,undefined);
});

test('console URL accepts only HTTPS or loopback and the exact console path without credentials',()=>{
  for (const origin of ['https://files.example.org','http://localhost:8787','http://127.0.0.1:8787','http://[::1]:8787']) {
    assert.equal(fileWorkerOrigin(origin),origin);
    assert.equal(adminConsoleUrl(origin+'/console/'),origin+'/console/');
  }
  for (const origin of ['http://files.example.org','https://user:password@files.example.org','https://files.example.org/path','https://files.example.org/?token=value','https://files.example.org/#token']) {
    assert.equal(fileWorkerOrigin(origin),undefined);
  }
  for (const url of ['http://files.example.org/console/','http://localhost.example.org/console/','https://user:password@files.example.org/console/',
    'https://files.example.org/console','https://files.example.org/other/','https://files.example.org/console/?token=value','https://files.example.org/console/#token']) {
    assert.equal(adminConsoleUrl(url),undefined);
  }
});

test('sign-out clears identity even when saving credentials or restoring is still in progress',async t=>{
  const email='signout@example.org';
  const read=Promise.withResolvers<string|null>();
  const calls:string[]=[];
  const session=cloudSession({
    PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
    PELLUCID_R2_WORKER_URL:'https://files.example.org',
  },randomUUID(),async url=>{
    calls.push(new URL(String(url)).pathname);
    if (String(url).includes('/logout')) return new Response(null,{status:204});
    return Response.json({user:{id:randomUUID(),email,app_metadata:{pellucid_admin:true}},
      access_token:'test',refresh_token:'refresh',expires_in:3600});
  },async (_key,value)=>{
    if (value===undefined) return read.promise;
    if (value===null) throw Error('cannot clear');
    return null;
  });
  t.after(()=>session.close());
  const restoring=session.restore();
  await session.verify(email,'123456');
  assert.equal(session.admin,true);
  await assert.rejects(session.logout(),/cannot clear/);
  read.resolve('old');
  await restoring;
  assert.deepEqual(calls,['/auth/v1/verify','/auth/v1/logout']);
  assert.equal(session.email,undefined);
  assert.equal(session.admin,false);
  assert.equal(session.adminUrl,undefined);
});

test('malformed remote progress is isolated without replacing local data or stalling valid changes',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const id=a.store.createNote('Note after invalid record').id;
  const key='page:'+randomUUID();
  await rpc('push',{key,base:0,patch:{position:'invalid'},remove:[]});
  a.sync.enable('one',false);
  b.sync.enable('one',false);
  await a.sync.sync(rpc);
  assert.ok(rows.has(id));
  await b.sync.sync(rpc);
  assert.ok(b.store.db.prepare('SELECT 1 FROM sources WHERE id=?').get(id));
  const conflict=b.store.db.prepare('SELECT rev FROM sync_conflicts WHERE key=?').get(key);
  assert.ok(conflict);
  assert.throws(()=>b.sync.resolve(key,Number(conflict.rev),0,'cloud'),/云端数据格式异常/);
});

test('manual plan refresh trusts only the current Auth user and cannot cross sessions',async t=>{
  const user={id:randomUUID(),email:'plan@example.org'};
  const profile={revision:0,avatar:null,displayName:'',bio:''};
  const quota={stored:2,reserved:3,limit:4};
  let authCalls=0;
  let lookup=async()=>Response.json({...user,app_metadata:{pellucid_plan:'pro'}});
  const session=cloudSession({
    PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
    PELLUCID_R2_WORKER_URL:'https://files.example.org',
  },randomUUID(),async (url,init)=>{
    if (String(url).endsWith('/verify')) return Response.json({
      user,access_token:'access',refresh_token:'refresh',expires_in:3600,
    });
    if (String(url).includes('/logout')) return new Response(null,{status:204});
    if (String(url)==='https://project.supabase.co/auth/v1/user') {
      assert.equal(init?.redirect,'error');
      assert.equal(init?.method,'GET');
      assert.equal(new Headers(init?.headers).get('Authorization'),'Bearer access');
      authCalls++;
      return lookup();
    }
    assert.equal(String(url),'https://files.example.org/account');
    return Response.json({profile,quota});
  });
  t.after(()=>session.close());
  await session.verify(user.email,'123456');
  const first=session.profileSession!;
  const refresh=()=>session.profile(first,undefined,true);
  await session.profile(first);
  await session.profile(first,profile,true);
  assert.equal(authCalls,0);
  assert.equal(session.plan,'free');
  assert.deepEqual(await refresh(),{profile,quota,plan:'pro'});
  lookup=async()=>Response.json({...user,id:randomUUID(),app_metadata:{pellucid_plan:'plus'}});
  assert.equal((await refresh()).plan,undefined);
  assert.equal(session.plan,'pro');
  lookup=async()=>new Response(null,{status:503});
  assert.equal((await refresh()).plan,undefined);
  assert.equal(session.plan,'pro');
  lookup=async()=>Response.json({...user,user_metadata:{pellucid_plan:'pro'}});
  assert.equal((await refresh()).plan,'free');
  const started=Promise.withResolvers<void>();
  const pending=Promise.withResolvers<Response>();
  lookup=()=>{started.resolve();return pending.promise;};
  const stale=refresh();
  await started.promise;
  await session.logout();
  await session.verify(user.email,'123456');
  pending.resolve(Response.json({...user,app_metadata:{pellucid_plan:'pro'}}));
  await assert.rejects(stale,/登录已更改/);
  assert.equal(session.plan,'free');
  assert.equal(authCalls,5);
});

test('cloud endpoints need desktop credentials and cannot send data before consent',async t=>{
  const dir=directory();
  const ops:string[]=[];
  const account=randomUUID();
  const cloudFetch:typeof fetch=async (url,init)=>{
    const body=JSON.parse(String(init?.body));
    ops.push(body.op ?? new URL(String(url)).pathname);
    if(body.op==='register') return Response.json([]);
    if(body.op==='changes') return Response.json([]);
    if(body.op==='push') return Response.json({rev:1});
    if(String(url).endsWith('/verify')) return Response.json({user:{id:account,email:'test@example.org'},access_token:'access-secret',refresh_token:'refresh-secret',expires_in:3600});
    return Response.json({});
  };
  const hub=createHub({dataDir:dir,token:'pair',settingsToken:'private',cloudFetch,
    env:{PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'}});
  t.after(async()=>{await hub.close();rmSync(dir,{recursive:true,force:true});});
  const call=(payload:object,desktop=true)=>hub.inject({method:'POST',url:'/v1/cloud/action',headers:{host:new URL(HUB_URL).host,
    authorization:'Bearer pair',...(desktop?{'x-pellucid-settings-token':'private'}:{})},payload});
  assert.equal((await call({op:'send',email:'test@example.org'},false)).statusCode,403);
  assert.equal((await hub.inject({method:'POST',url:'/v1/cloud/profile',headers:{
    host:new URL(HUB_URL).host,authorization:'Bearer pair',
  },payload:{session:randomUUID()}})).statusCode,403);
  assert.deepEqual(ops,[]);
  await call({op:'send',email:'test@example.org'});
  assert.equal((await call({op:'send',email:'test@example.org'})).statusCode,429);
  const login=await call({op:'verify',email:'test@example.org',code:'123456'});
  assert.equal(login.statusCode,200);
  assert.ok(!login.body.includes('secret'));
  assert.deepEqual(ops,['/auth/v1/otp','/auth/v1/verify','register']);
  assert.equal((await call({op:'enable',files:false})).statusCode,400);
  assert.equal(login.json().syncBound,false);
  assert.equal((await call({op:'enable',merge:true,files:false})).json().enabled,true);
  const paused=(await call({op:'pause'})).json();
  assert.equal(paused.enabled,false);
  assert.equal(paused.syncBound,true);
  assert.equal((await call({op:'enable',merge:true,files:false})).json().enabled,true);
  assert.equal((await call({op:'sync'})).json().enabled,true);
  assert.equal((await call({op:'logout'})).json().enabled,false);
  const code='https://project.supabase.co/auth/v1/verify?token='+'b'.repeat(56)+'&type=signup';
  const signup=await call({op:'verify',email:'test@example.org',code});
  assert.equal(signup.statusCode,200);
  assert.equal(signup.json().enabled,false);
  assert.equal(signup.json().email,'test@example.org');
  assert.ok(!signup.body.includes('b'.repeat(56)));
  assert.deepEqual(ops.slice(-2),['/auth/v1/verify','register']);
});

test('one note keeps multiple locations across devices, renames, trash and promotion', async t=>{
  const a=library(t), b=library(t), {rpc}=service();
  const {id}=a.store.createNote('Keep','A');
  a.store.saveNote(id,'正文',0);
  a.store.moveToCollection([id],'B › C',true);
  a.store.moveToCollection([id],'B › C',true);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  assert.deepEqual(b.store.source(id).extraCollections,['B › C']);
  assert.equal(b.store.listSources().length,1);
  b.store.trashSource(id);
  b.store.library.changeCollection('B','资料');
  b.store.restoreSource(id);
  await b.sync.sync(rpc); await a.sync.sync(rpc);
  assert.deepEqual(a.store.source(id).extraCollections,['资料 › C']);
  a.store.library.changeCollection('A',null);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.source(id).collection,'资料 › C');
  assert.equal(b.store.source(id).extraCollections,undefined);
  assert.equal(b.store.noteVersion(id).body,'正文');
  assert.equal(a.sync.pending()+b.sync.pending(),0);
});

test('concurrent reassignment and adding a location require review without mixing the choices',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const {id}=a.store.createNote('Test','A');
  for(const s of [a,b]) {
    s.sync.enable('one',false);
    await s.sync.sync(rpc);
  }
  a.store.moveToCollection([id],'B',true);
  b.store.moveToCollection([id],'C');
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.source(id).collection,'C');
  assert.equal(b.store.source(id).extraCollections,undefined);
  const remote=b.store.db.prepare('SELECT remote FROM sync_conflicts WHERE key=?').get(id)?.remote;
  assert.equal(JSON.parse(String(remote)).memberships,'["B"]');
});

test('nested collections round-trip through sync, including Mermaid, empty folders and restored notes',async t=>{
  const a=library(t), b=library(t), {rpc}=service();
  const first='AI/ML', child=first+' › Radar', dest='Research';
  const source=a.store.createNote('Sensor',child);
  const diagram='\x60\x60\x60mermaid\n%% pellucid:width=65%\nflowchart LR\n  A --> B\n\x60\x60\x60';
  a.store.saveNote(source.id,diagram,0);
  const trash=a.store.createNote('Other',child);
  a.store.library.addCollections([first,dest,child+' › Empty']);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  a.store.trashSource(trash.id);
  assert.equal(b.store.noteVersion(source.id).body,diagram);
  assert.equal(b.store.source(source.id).collection,child);
  assert.equal(a.store.library.changeCollection(first,'ML'),undefined);
  assert.equal(a.store.library.changeCollection('ML › Radar',dest+' › Radar'),undefined);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.equal(b.store.source(source.id).collection,'Research › Radar');
  assert.deepEqual(b.store.library.collections(),['ML','Research','Research › Radar','Research › Radar › Empty']);
  b.store.restoreSource(trash.id);
  assert.equal(b.store.source(trash.id).collection,'Research › Radar');
  b.store.library.changeCollection('Research › Radar',null);
  await b.sync.sync(rpc); await a.sync.sync(rpc);
  assert.equal(a.store.source(trash.id).collection,'Research');
  assert.equal(a.store.source(source.id).collection,'Research');
  assert.deepEqual(a.store.library.collections(),['ML','Research','Research › Empty']);
  assert.equal(a.store.noteVersion(source.id).body,diagram);
  assert.equal(a.sync.pending()+b.sync.pending(),0);
});

test('collection changes reject collisions, cycles and oversized names atomically',t=>{
  const {store}=library(t);
  const item=store.createNote('Note','A › B');
  store.library.addCollections(['A','B','Ab','AI/ML']);
  const before=store.library.collections();
  assert.equal(store.library.changeCollection('A',null),'duplicate');
  assert.equal(store.library.changeCollection('A','A › B › A'),'invalid');
  assert.equal(store.library.changeCollection('A','x'.repeat(121)),'invalid');
  assert.equal(store.library.changeCollection('A','Ab'),'duplicate');
  assert.equal(store.library.changeCollection('A','Missing › A'),'missing');
  assert.deepEqual(store.library.collections(),before);
  assert.equal(store.source(item.id).collection,'A › B');
  store.library.changeCollection('A','New');
  assert.deepEqual(store.library.collections(),['AI/ML','Ab','B','New','New › B']);
});

test('concurrent moves keep local and remote destinations for review',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const {id}=a.store.createNote('Note','A');
  for(const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  a.store.library.changeCollection('A','Left');
  b.store.library.changeCollection('A','Right');
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  const row=b.store.db.prepare('SELECT remote FROM sync_conflicts WHERE key=?').get(id);
  assert.equal(b.store.source(id).collection,'Right');
  assert.equal(JSON.parse(String(row?.remote)).collection,'Left');
});

test('deleting a parent promotes same-name children without losing sources or empty paths on either device',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const parent='AI › test',child=parent+' › test';
  const direct=a.store.createNote('Direct',parent);
  const nested=a.store.createNote('Nested',child);
  a.store.saveNote(nested.id,'Keep this text',0);
  a.store.library.addCollections(['AI',parent,child,child+' › Empty']);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  assert.equal(a.store.library.changeCollection(parent,null),undefined);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  for (const side of [a,b]) {
    assert.deepEqual(side.store.library.collections(),['AI',parent,parent+' › Empty']);
    assert.equal(side.store.source(direct.id).collection,'AI');
    assert.equal(side.store.source(nested.id).collection,parent);
    assert.equal(side.store.noteVersion(nested.id).body,'Keep this text');
    assert.equal(side.sync.pending(),0);
  }
});

test('promotion reuses paths independently of traversal order and rejects unrelated collisions',t=>{
  const {store}=library(t);
  store.library.addCollections(['A','A › A','A › A › B','A › B','B']);
  assert.equal(store.library.changeCollection('A',null),'duplicate');
  assert.deepEqual(store.library.collections(),['A','A › A','A › A › B','A › B','B']);
  store.library.changeCollection('B',null);
  assert.equal(store.library.changeCollection('A',null),undefined);
  assert.deepEqual(store.library.collections(),['A','A › B','B']);
});

test('saving a reading note separately keeps note annotations, protects remote assets and never trashes on stale revision',async t=>{
  const a=library(t), b=library(t), {rpc}=service();
  const {store}=a;
  const {id}=store.capture({title:'Document',url:'https://example.org/copied',markdown:'Original'});
  store.updateSource(id,{collection:'Study',noteTitle:'My draft'});
  const image='a'.repeat(64)+'.png';
  const body='# Title\n\nQuote\n\n![photo](assets/'+image+')';
  store.saveNote(id,body,0);
  const anchor={exact:'Quote',prefix:'',suffix:'',start:9,pageHash:'0'.repeat(16)};
  const annotation=randomUUID();
  store.addAnnotation(id,{id:annotation,anchor:{...anchor,note:true},comment:'Keep'});
  store.addAnnotation(id,{id:randomUUID(),anchor:{...anchor,exact:'Original'},comment:'Skip'});
  store.db.prepare('INSERT INTO sync_remote_asset_refs VALUES(?,?)').run(id,image);
  a.sync.enable('one',false); b.sync.enable('one',false);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.throws(()=>store.copyReadingNote(id,2,true),/已更新/);
  assert.equal(store.listSources().length,1);
  const copy=store.copyReadingNote(id,1,true);
  assert.equal(copy.collection,'Study');
  assert.equal(copy.title,'My draft');
  assert.notEqual(copy.id,id);
  assert.equal(store.noteVersion(copy.id).body,body);
  assert.ok(store.db.prepare('SELECT 1 FROM sync_remote_asset_refs WHERE source_id=? AND name=?').get(copy.id,image));
  assert.throws(()=>store.source(id));
  const marks=store.annotations(copy.id);
  assert.equal(marks.length,1);
  assert.notEqual(marks[0]!.id,annotation);
  assert.equal(marks[0]!.versionId,copy.versionId);
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  assert.throws(()=>b.store.source(id));
  assert.equal(b.store.noteVersion(copy.id).body,body);
  assert.equal(b.store.annotations(copy.id)[0]?.comment,'Keep');
  store.restoreSource(id);
  store.saveNote(copy.id,'Independent',1);
  assert.equal(store.noteVersion(id).body,body);
  assert.throws(()=>store.copyReadingNote(copy.id,2));
});

test('standalone notes cite multiple sources and resolve a shared web identity in both directions', async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  const item={title:'[Web](danger)\nTopic',url:'https://example.org/references',markdown:'Page'};
  const first=a.store.capture(item);
  const other=b.store.capture(item);
  // A reference made offline still works on A after joining the shared URL.
  const {source:note}=b.store.citeSource(other.id,{revision:0});
  const localText=b.store.noteVersion(note.id);
  a.sync.enable('one',false); b.sync.enable('one',false);
  await a.sync.sync(rpc); await b.sync.sync(rpc); await a.sync.sync(rpc);
  assert.deepEqual(a.store.noteLinks(note.id),[first.id]);
  assert.deepEqual(b.store.noteVersion(note.id),localText);
  const second=b.store.capture({...item,url:item.url+'-2'});
  assert.equal(b.store.citeSource(other.id,{noteId:note.id,revision:1}).note.revision,1);
  b.store.citeSource(second.id,{noteId:note.id,revision:1});
  assert.deepEqual(new Set(b.store.noteLinks(note.id)),new Set([other.id,second.id]));
  assert.deepEqual(b.store.noteLinks(other.id),[note.id]);
  await b.sync.sync(rpc); await a.sync.sync(rpc);
  assert.deepEqual(new Set(a.store.noteLinks(note.id)),new Set([first.id,second.id]));
  assert.deepEqual(a.store.noteLinks(first.id),[note.id]);
  a.store.trashSource(first.id);
  assert.deepEqual(a.store.noteLinks(note.id),[second.id]);
  a.store.restoreSource(first.id);
  const link=a.store.noteVersion(note.id).body;
  a.store.saveNote(note.id,'~~~md\n'+link+'\n~~~',a.store.noteVersion(note.id).revision);
  assert.deepEqual(a.store.noteLinks(first.id),[]);
  assert.deepEqual(a.store.noteLinks(note.id),[]);
});

test('a screenshot can be cited with its comment, but not retargeted or duplicated during a stale save',t=>{
  const {store}=library(t);
  const item={title:'Paper',url:'https://example.org/excerpt',markdown:'Source'};
  const source=store.capture(item);
  const other=store.capture({...item,url:item.url+'-other'});
  const noteId=store.createNote('Review').id;
  const annotationId=randomUUID();
  const imageAsset='f'.repeat(64)+'.png';
  store.db.prepare('INSERT INTO sync_remote_asset_refs VALUES(?,?)').run(source.id,imageAsset);
  store.addAnnotation(source.id,{id:annotationId,anchor:{exact:'Snapshot',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16),imageAsset,page:2}});
  const input={noteId,annotationId,revision:0,comment:'Draft comment',english:true};
  assert.throws(()=>store.citeSource(other.id,input),/批注已删除/);
  const saved=store.citeSource(source.id,input);
  assert.ok(saved.note.body.includes('![Page 2 snapshot](assets/'+imageAsset+')\n\nDraft comment'));
  assert.ok(store.db.prepare('SELECT 1 FROM sync_remote_asset_refs WHERE source_id=? AND name=?').get(noteId,imageAsset));
  assert.throws(()=>store.citeSource(source.id,input),/已更新/);
  assert.deepEqual(store.noteVersion(noteId),saved.note);
  store.db.prepare('UPDATE sources SET is_zotero=1 WHERE id=?').run(other.id);
  assert.throws(()=>store.citeSource(other.id,{noteId,revision:1}),/请选择/);
  store.saveNote(noteId,'~~~js\n',1);
  assert.throws(()=>store.citeSource(source.id,{noteId,revision:2}),/代码块/);
  assert.equal(store.noteVersion(noteId).body,'~~~js\n');
});

test('copy and trash roll back together on an interrupted write', t=>{
  const {store}=library(t);
  const {id}=store.capture({url:'https://example.org/rollback-copy',title:'Source',markdown:'Original'});
  store.saveNote(id,'Notes',0);
  store.db.exec("CREATE TEMP TRIGGER fail_copy BEFORE UPDATE OF deleted_at ON sources WHEN NEW.deleted_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  assert.throws(()=>store.copyReadingNote(id,1,true),/interrupted/);
  assert.deepEqual(store.listSources().map(row=>row.id),[id]);
  assert.equal(store.noteVersion(id).body,'Notes');
});

test('automatic note titles use table headings without leaking delimiters or overwriting custom titles',t=>{
  const {store}=library(t);
  const {id}=store.createNote('未命名笔记');
  store.saveNote(id,'| 实验组 | 监控状态 | 观察目标 |\n|---|---|---|\n| A | B | C |\na',0);
  assert.equal(store.source(id).title,'实验组 · 监控状态 · 观察目标');
  store.updateSource(id,{title:'我的实验'});
  store.saveNote(id,'> 讨论',1);
  assert.equal(store.source(id).title,'我的实验');
  const other=store.createNote('未命名笔记');
  store.saveNote(other.id,'~~~mermaid\nflowchart LR\nA-->B\n~~~',0);
  assert.equal(store.source(other.id).title,'未命名笔记');
});

test('collection migration is deterministic, includes implicit parents, and retains identity across rename and reopen',t=>{
  const dir=directory();
  const old=new DatabaseSync(join(dir,'pellucid.sqlite'));
  old.exec("CREATE TABLE collections(name TEXT PRIMARY KEY); INSERT INTO collections VALUES ('A › B'),('A › Empty');");
  old.close();
  let store=openStore(dir);
  const ids=()=>Object.fromEntries(store.library.nodes().map(n=>[n.path,n.id]));
  const oldIds=ids();
  assert.equal(store.library.nodes().find(n=>n.path==='A › B')?.parentId,oldIds.A);
  const note=store.createNote('Item','A › B');
  const long='Collection'.repeat(10);
  assert.equal(store.library.changeCollection('A',long,oldIds.A),undefined);
  assert.equal(ids()[long+' › B'],oldIds['A › B']);
  store.db.close();
  store=openStore(dir);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  assert.equal(ids()[long],oldIds.A);
  assert.equal(store.source(note.id).collection,long+' › B');
  store.library.addCollections(['A']);
  assert.notEqual(ids().A,oldIds.A);
  assert.equal(store.library.changeCollection('A',null,oldIds.A),'missing');
  assert.ok(ids().A);
});

test('legacy collections upgrade to stable nodes, long nested paths sync and branch moves send one tree field',async t=>{
  const a=library(t),b=library(t),{rows,rpc}=service();
  await rpc('push',{key:'collections',base:0,patch:{'collection:Old':'1','collection:Old › Branch':'1'},remove:[]});
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  const before=a.store.library.nodes();
  assert.deepEqual(before,b.store.library.nodes());
  const parent='长'.repeat(94),path=parent+' › Branch';
  // Pure reads preserve a v1 tree. The first structural edit upgrades it once.
  assert.equal(rows.get('collections')?.rev,1);
  a.store.library.addCollections(['Empty']);
  const note=a.store.createNote('Long','Old › Branch','Retain');
  await a.sync.sync(rpc); await b.sync.sync(rpc);
  a.store.library.changeCollection('Old',parent);
  const changes:Record<string,string>[]=[];
  await a.sync.sync(async(op,args)=>{
    if(op==='push')changes.push(args.patch as Parts);
    return rpc(op,args);
  });
  assert.equal(changes.length,2);
  assert.deepEqual(Object.keys(changes[0]!),['node:'+before[0]!.id]);
  assert.deepEqual(changes[1],{collection:path});
  await b.sync.sync(rpc);
  assert.equal(b.store.source(note.id).collection,path);
  assert.deepEqual(a.store.library.nodes(),b.store.library.nodes());
  assert.equal(rows.get(note.id)?.body.note,'Retain');
  assert.equal(b.sync.pending(),0);
});

test('invalid graphs never replace the local tree or change note content',async t=>{
  for(const kind of ['cycle','orphan','duplicate','depth']) {
    const {store,sync}=library(t),{rpc,rows}=service();
    const item=store.createNote('Secret','Safe','Original');
    sync.enable('one',false);await sync.sync(rpc);
    const row=rows.get('collections')!;
    const key=Object.keys(row.body)[0]!, id=key.slice(5);
    const patch:Parts={};
    if(kind==='cycle') patch[key]=JSON.stringify([id,'Cycle']);
    if(kind==='orphan') patch[key]=JSON.stringify(['0'.repeat(32),'Orphan']);
    if(kind==='duplicate') patch['node:'+'0'.repeat(32)]=row.body[key]!;
    if(kind==='depth') {
      let parent=id;
      for(let i=0;i<33;i++) {
        const child=String(i).padStart(32,'0');
        patch['node:'+child]=JSON.stringify([parent,'Sub']);
        parent=child;
      }
    }
    await rpc('push',{key:'collections',base:row.rev,patch,remove:[]});
    await sync.sync(rpc);
    assert.ok(store.db.prepare("SELECT 1 FROM sync_conflicts WHERE key='collections'").get());
    assert.deepEqual(store.library.collections(),['Safe']);
    assert.equal(store.noteVersion(item.id).body,'Original');
  }
});

test('offline same-name additions converge and unsent notes follow the published parent ID',async t=>{
  const a=library(t),b=library(t),{rpc}=service();
  a.store.library.addCollections(['AI › Paper']);
  const first=b.store.createNote('Offline','AI › Paper','Original');
  b.store.library.addCollections(['AI › Paper › Empty']);
  for (const side of [a,b]) {
    side.sync.enable('one',false);
    await side.sync.sync(rpc);
  }
  await a.sync.sync(rpc);
  assert.deepEqual(a.store.library.nodes(),b.store.library.nodes());
  assert.equal(a.store.source(first.id).collection,'AI › Paper');
  const item=b.store.createNote('Not yet sent','AI › Paper › Empty','Second');
  a.store.library.changeCollection('AI','Study');
  await a.sync.sync(rpc);await b.sync.sync(rpc);await a.sync.sync(rpc);
  for (const side of [a,b]) {
    assert.equal(side.store.source(item.id).collection,'Study › Paper › Empty');
    assert.equal(side.store.noteVersion(item.id).body,'Second');
    assert.equal(side.sync.pending(),0);
    assert.equal(side.store.db.prepare('SELECT 1 FROM sync_conflicts').get(),undefined);
  }
});

test('concurrent parent moves that create a cycle stop for review and either decision can converge',async t=>{
  for (const decision of ['local','cloud'] as const) {
    const a=library(t),b=library(t),{rpc}=service();
    a.store.library.addCollections(['A','B']);
    for (const side of [a,b]) {
      side.sync.enable('one',false);
      await side.sync.sync(rpc);
    }
    a.store.library.changeCollection('A','B › A');
    b.store.library.changeCollection('B','A › B');
    await a.sync.sync(rpc);await b.sync.sync(rpc);
    const conflict=b.store.db.prepare("SELECT rev,generation FROM sync_conflicts JOIN sync_outbox USING(key) WHERE key='collections'").get()!;
    assert.ok(conflict);
    b.sync.resolve('collections',Number(conflict.rev),Number(conflict.generation),decision);
    await b.sync.sync(rpc);await a.sync.sync(rpc);
    assert.deepEqual(a.store.library.nodes(),b.store.library.nodes());
    assert.deepEqual(a.store.library.collections(),decision==='local'?['A','A › B']:['B','B › A']);
  }
});

test('sync preserves every image and excerpt attached to a question even without answer citations',async t=>{
  const a=library(t),b=library(t),{rpc,rows}=service();
  const {id}=a.store.createNote('Attachments');
  const image='c'.repeat(64)+'.png';
  const quote={exact:'quote',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16)};
  const selection={...quote,additional:[{...quote,exact:'photo',imageAsset:image},{...quote,exact:'next'}]};
  a.store.saveTurn(id,{id:randomUUID(),question:'Compare',answer:'Done',selection,citations:[]});
  a.store.db.prepare("INSERT INTO sync_files VALUES(?,'uploaded')").run(image.slice(0,64));
  for (const side of [a,b]) side.sync.enable('one',false,true,true);
  await a.sync.sync(rpc);
  assert.equal(rows.get(id)?.body['image:'+image],'1');
  await b.sync.sync(rpc);
  assert.deepEqual(b.store.reading(id).turns[0]?.selection,selection);
});
