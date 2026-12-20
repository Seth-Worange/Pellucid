// Offline coverage for the optional RPC. All accounts, sessions and documents
// live only in this PGlite process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setupSyncDb } from './sync-db.mjs';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
try {
  const {one,two,migrate,sync,batch}=await setupSyncDb(db);
  await migrate('006_batch_read');
  const push = (who,key,value) => sync(who,'push',{key,base:0,patch:{note:value},remove:[]});
  const key = randomUUID(), page = 'page:'+randomUUID();
  await sync(one,'register');
  await sync(two,'register');
  await push(one,key,'mine');
  await push(one,page,'position');
  await push(one,'collections','folders');
  await push(two,key,'theirs');

  assert.deepEqual(await batch(one,[page,key,'collections']),[
    {key:page,rev:2,body:{note:'position'}},
    {key,rev:1,body:{note:'mine'}},
    {key:'collections',rev:3,body:{note:'folders'}},
  ]);
  assert.deepEqual(await batch(two,[key]),[{key,rev:1,body:{note:'theirs'}}]);
  await assert.rejects(batch(two,[page]),/missing document/);
  await assert.rejects(batch(one,[key],'anon'),/permission denied/);
  await assert.rejects(batch({...one,device:two.device},[key]),/device revoked/);
  await assert.rejects(batch({...one,sid:two.sid},[key]),/session expired/);
  for (const keys of [null,key,{},[],[key,key],[null],[1],['other'],[page,'page:x'],['x'.repeat(5000)]]) {
    await assert.rejects(batch(one,keys),/invalid keys/);
  }
  const keys = Array.from({length:64},()=>randomUUID());
  await db.query(`insert into pellucid_private.documents(owner,key,revision,body)
    select $1,k,n+100,'{}'::jsonb from jsonb_array_elements_text($2) with ordinality t(k,n)`,
    [one.uid,JSON.stringify(keys)]);
  assert.deepEqual((await batch(one,keys)).map(doc=>doc.key),keys);
  await assert.rejects(batch(one,[...keys,key]),/invalid keys/);

  // Two 1.2 MB documents cannot share a reply. The first one above 2 MiB
  // uses the legacy single read without stalling the following keys.
  const a = randomUUID(), b = randomUUID(), large = randomUUID();
  await push(one,a,'文'.repeat(400_000));
  await push(one,b,'档'.repeat(400_000));
  await push(one,large,'页'.repeat(700_000));
  const prefix = await batch(one,[a,b,key]);
  assert.deepEqual(prefix.map(doc=>doc.key),[a]);
  assert.ok(Buffer.byteLength(JSON.stringify(prefix))<=2*1024*1024);
  assert.deepEqual((await batch(one,[b,key])).map(doc=>doc.key),[b,key]);
  assert.deepEqual(await batch(one,[large,key]),[]);
  assert.equal((await sync(one,'read',{key:large})).body.note.length,700_000);

  await db.query(`update auth.users set raw_app_meta_data='{"pellucid_paused":true}' where id=$1`,[one.uid]);
  await assert.rejects(batch(one,[key]),/sync paused/);
  await db.query('update pellucid_private.devices set revoked=true where owner=$1',[two.uid]);
  await assert.rejects(batch(two,[key]),/device revoked/);
  console.log('Batch read access, ordering and byte limits passed.');
} finally {
  await db.close();
}
