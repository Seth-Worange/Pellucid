import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { setupSyncDb } from './sync-db.mjs';

const db=new PGlite();
try {
  const {one,two,migrate,call,sync}=await setupSyncDb(db);
  await migrate('007_text_budget');
  await migrate('008_note_leases');
  await migrate('008_note_leases');
  const second={uid:one.uid,sid:randomUUID(),device:randomUUID()};
  await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[second.sid,second.uid]);
  for(const user of [one,second,two]) await sync(user,'register');
  const key=randomUUID(), a=randomUUID(), b=randomUUID();
  const lease=(who,token,action='start',doc=key,role)=>call(who,
    'select public.pellucid_note_lease($1,$2) as reply',
    [who.device,JSON.stringify({action,key:doc,lease:token})],role);
  const push=(user,base,patch,remove=[])=>sync(user,'push',{key,base,patch,remove});
  await assert.rejects(lease(one,a,'start',key,'anon'),/permission denied/);
  await assert.rejects(lease({...one,device:second.device},a),/device revoked/);
  await assert.rejects(lease(one,a,'start','collections'),/invalid note lease/);
  assert.deepEqual(await lease(one,a),{state:'editing',rev:0});
  assert.deepEqual(await lease(second,a),{state:'busy'});
  assert.deepEqual(await lease(two,b),{state:'editing',rev:0});
  assert.deepEqual(await lease(second,b,'start',randomUUID()),{state:'editing',rev:0});
  assert.deepEqual(await push(one,0,{note:'A'}),{rev:1});
  assert.deepEqual(await lease(one,a,'renew'),{state:'editing',rev:1});
  await lease(second,a,'finish');
  for(const patch of [{note:'B'},{title:'renamed'},{trash:'later'}])
    assert.deepEqual(await push(second,1,patch),{locked:true});
  assert.deepEqual(await push(second,1,{},['note']),{locked:true});
  assert.deepEqual(await push(second,1,{pinned:'1'}),{rev:2});
  assert.equal((await sync(second,'read',{key})).body.note,'A');
  await lease(one,a,'finish');
  assert.deepEqual(await lease(second,b),{state:'editing',rev:2});
  await lease(one,a,'finish');
  assert.equal((await lease(one,a,'renew')).state,'busy');
  await db.query('update pellucid_private.note_leases set expires=now() where owner=$1',[one.uid]);
  assert.equal((await lease(second,b,'renew')).state,'lost');
  assert.equal((await lease(one,a)).state,'editing');
  await sync(second,'revoke',{target:one.device});
  await assert.rejects(lease(one,a,'renew'),/device revoked/);
  assert.equal((await lease(second,b)).state,'editing');
  await db.query(`update auth.users set raw_app_meta_data='{"pellucid_paused":true}' where id=$1`,[one.uid]);
  await assert.rejects(lease(second,b,'renew'),/sync paused/);
  console.log('PASS: per-note editing, owner isolation, write guards, stale releases, expiry and device revocation');
} finally { await db.close(); }
