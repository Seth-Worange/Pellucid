import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PGlite} from '@electric-sql/pglite';
import {setupSyncDb} from './sync-db.mjs';

const db=new PGlite();
try {
  const {one,two,manager,migrate,call,sync}=await setupSyncDb(db);
  await migrate('007_text_budget');
  await migrate('008_note_leases');
  for (let i=0;i<2;i++) await migrate('20261221040044_pellucid_009_account_controls');
  const another=async(device=randomUUID())=>{
    const sid=randomUUID();
    await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[sid,one.uid]);
    const user={...one,sid,device};
    await sync(user,'register');
    return user;
  };
  const devices=user=>sync(user,'devices');
  const end=(user,row,all=false,role)=>call(user,'select public.pellucid_sign_out($1,$2,$3,$4) as reply',
    [user.device,row?.id??null,row?.ref??null,all],role);
  const erase=(user,ticket,confirmation='DELETE '+user.uid+'@example.invalid',role)=>call(user,
    'select public.pellucid_delete_account($1,$2,$3) as reply',[user.device,confirmation,ticket],role);
  const receipt=(owner,ticket)=>call(one,'select public.pellucid_deletion_committed($1,$2) as reply',[owner,ticket],'anon');
  for (const role of ['anon','authenticated']) {
    assert.equal(await call(one,"select has_schema_privilege('pellucid_private','usage') as reply",[],role),false);
    await assert.rejects(call(one,'select pellucid_private.delete_account($1,$2,$3) as reply',
      [one.device,'invalid',randomUUID()],role),/permission denied/);
  }
  await assert.rejects(call(one,'select public.pellucid_deletion_committed($1,$2) as reply',
    [one.uid,randomUUID()]),/permission denied/);
  for(const u of [one,two,manager]) await sync(u,'register');
  const other=await another();
  const row=async user=>(await devices(user)).find(d=>d.id===user.device);
  const old=await row(other);
  await db.query("update pellucid_private.devices set seen=now()-interval '1 hour' where owner=$1",[one.uid]);
  const seen=await devices(one);
  assert.ok(Date.parse(seen.find(d=>d.id===one.device).seen)>Date.parse(seen.find(d=>d.id===other.device).seen));
  assert.equal((await row(one)).seen,seen.find(d=>d.id===one.device).seen);
  await assert.rejects(end(one,old,false,'anon'),/permission denied/);
  await assert.rejects(end(one,await row(one)),/invalid sign out/);
  await assert.rejects(end(two,old),/session changed/);
  const next=await another(other.device);
  await assert.rejects(end(one,old),/session changed/);
  const extra=await another();
  assert.equal((await end(one,await row(next))).length,2);
  await assert.rejects(devices(next),/session expired/);
  assert.deepEqual((await end(one,null,true)).map(d=>d.id),[one.device]);
  await assert.rejects(devices(extra),/session expired/);
  assert.equal((await devices(two)).length,1);
  const ticket=randomUUID();
  await assert.rejects(erase(one,ticket,undefined,'anon'),/permission denied/);
  await assert.rejects(erase(manager,ticket),/last administrator/);
  await assert.rejects(erase(one,ticket,'DELETE '+two.uid+'@example.invalid'),/confirmation mismatch/);
  await assert.rejects(erase({...one,device:extra.device},ticket),/device revoked/);
  await db.query("update auth.sessions set created_at=now()-interval '16 minutes' where id=$1",[one.sid]);
  await assert.rejects(erase(one,ticket),/recent sign in/);
  assert.equal(await receipt(one.uid,ticket),false);
  const last=await another();
  await sync(last,'push',{base:0,key:randomUUID(),patch:{note:'keep local'},remove:[]});
  assert.deepEqual(await erase(last,ticket),{deleted:one.uid});
  assert.equal(await receipt(one.uid,ticket),true);
  assert.equal(await receipt(two.uid,ticket),false);
  assert.equal(await receipt(one.uid,randomUUID()),false);
  await assert.rejects(devices(one),/session expired/);
  assert.equal((await devices(two)).length,1);
  assert.equal(Number((await db.query('select used from pellucid_private.text_budget')).rows[0].used),0);
  for(const table of ['auth.users where id','auth.sessions where user_id','pellucid_private.devices where owner',
    'pellucid_private.documents where owner']) assert.deepEqual((await db.query('select 1 from '+table+'=$1',[one.uid])).rows,[]);
  console.log('PASS: individual and bulk sign-out, stale rows, self-deletion, receipt, admin protection and account isolation');
} finally {await db.close();}
