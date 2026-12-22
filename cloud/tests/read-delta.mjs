import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {setupSyncDb} from './sync-db.mjs';
import {openStore} from '../../apps/hub/store.ts';
import {replica} from '../../apps/hub/sync/replica.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const db=new PGlite();
try {
  const {one,two,call,migrate,sync}=await setupSyncDb(db);
  for (const file of ['007_text_budget','008_note_leases','20261221040044_pellucid_009_account_controls',
    '20261221070946_pellucid_010_invite_codes','20261221071359_pellucid_011_owner_seat',
    '20261222083124_pellucid_012_file_gc']) await migrate(file);
  await migrate('20261222083150_pellucid_013_read_delta');
  for (const user of [one,two]) await sync(user,'register');
  const key=randomUUID(), note='长文\n"test"'.repeat(30000), turn='turns:'+randomUUID(),archive='version:'+randomUUID();
  const patch={meta:'{"kind":"web"}',note,[turn]:'answer',[archive]:'web','title':'new'};
  const {rev}=await sync(one,'push',{key,base:0,patch,remove:[]});
  const read=(user,requests,chats=false,web=false,role='authenticated')=>call(user,
    'select public.pellucid_read_delta($1,$2,$3,$4) as reply',[user.device,JSON.stringify(requests),chats,web],role);
  const req={key,have:{note:createHash('sha256').update(note).digest('hex'),title:'stale'}};
  const usage=async()=> (await db.query('select daily from pellucid_private.text_budget where id')).rows[0].daily;
  const before=await usage();
  const [delta]=await read(one,[req]);
  assert.deepEqual(delta.body,{meta:patch.meta,title:'new'});
  assert.equal(delta.rev,rev);
  assert.equal(delta.total,Object.keys(patch).length);
  assert.deepEqual(delta.same,['note']);
  assert.deepEqual(delta.hidden.sort(),[turn,archive].sort());
  assert.ok((await usage())>before && (await usage())-before<2048);
  assert.deepEqual((await read(one,[{key,have:{}}],true,true))[0].body,patch);
  await assert.rejects(read(two,[req]),/missing document/);
  await assert.rejects(read(one,[req,req]),/invalid requests/);
  await assert.rejects(read(one,[req],true,true,'anon'),/permission denied/);
  await sync(one,'push',{key,base:rev,patch:{['image:'+'a'.repeat(64)+'.png']:'1'},remove:['note']});
  const [full]=await read(one,[req]);
  assert.deepEqual(full.hidden,[]);
  assert.deepEqual(full.same,[]);
  assert.equal(full.body[turn],'answer');
  const dir=mkdtempSync(join(tmpdir(),'pellucid-delta-'));
  const a=openStore(join(dir,'left')), b=openStore(join(dir,'right'));
  try {
    const source=a.capture({url:'https://example.org/delta',title:'Delta',markdown:'private web text'});
    const id=source.id;
    a.saveNote(id,'a'.repeat(48000),0);
    a.saveTurn(id,{id:randomUUID(),question:'private question',answer:'answer',citations:[]});
    const left=replica(a),right=replica(b);
    left.enable(two.uid,false,true,true);
    right.enable(two.uid,false,false,false);
    const rpc=(op,args)=>sync(two,op,args);
    let response;
    rpc.readDelta=async(requests,chats,web)=>response=await read(two,requests,chats,web);
    await left.sync(rpc);
    await right.sync(rpc);
    assert.doesNotMatch(JSON.stringify(response),/private web text|private question/);
    assert.equal(b.reading(id).turns.length,0);
    const latest=await sync(two,'read',{key:id});
    await sync(two,'push',{key:id,base:latest.rev,patch:{pinned:'1'},remove:[]});
    await right.sync(rpc);
    assert.ok(response[0].same.includes('note'));
    assert.equal(b.noteVersion(id).body,'a'.repeat(48000));
    const bytes=data=>Buffer.byteLength(JSON.stringify(data));
    console.log('Pin change, full vs projected delta bytes:',bytes(latest),bytes(response));
    assert.ok(bytes(response)<1024);
    b.saveNote(id,'edited locally',1);
    await right.sync(rpc);
    const preserved=await sync(two,'read',{key:id});
    assert.equal(preserved.body.note,'edited locally');
    assert.match(JSON.stringify(preserved),/private question/);
    right.enable(two.uid,false,true,true);
    await right.sync(rpc);
    assert.equal(b.reading(id).turns[0].question,'private question');
    assert.equal(b.archive(id,source.versionId),'private web text');
  } finally {
    a.db.close(); b.db.close();
    rmSync(dir,{recursive:true,force:true});
  }
  await db.query('update pellucid_private.devices set revoked=true where owner=$1',[one.uid]);
  await assert.rejects(read(one,[req]),/device revoked/);
  console.log('Delta reads, projection, metering, access and removal passed.');
} finally { await db.close(); }
