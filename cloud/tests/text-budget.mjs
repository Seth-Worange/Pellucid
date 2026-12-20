// Exercises the public RPCs and triggers against a local PostgreSQL instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { setupSyncDb } from './sync-db.mjs';

const db=new PGlite();
try {
  const {one,two,manager,migrate,call,sync,batch}=await setupSyncDb(db);
  const usage=(who,role)=>call(who,'select public.pellucid_text_usage($1) as reply',[who.device],role);
  const overview=who=>call(who,`select public.pellucid_admin($1,'{"action":"overview"}') as reply`,[who.device]);
  const push=(who,key,base,note)=>sync(who,'push',{key,base,patch:{note},remove:note===undefined?['note']:[]});
  const read=(who,key)=>sync(who,'read',{key});
  const bytes=note=>768+Buffer.byteLength(note===undefined?'{}':'{"note": '+JSON.stringify(note)+'}');
  const budget=async()=> (await db.query(`select used,storage_limit,owner_limit,daily,daily_limit,day::text
    from pellucid_private.text_budget where id`)).rows[0];
  const clock=async who=> (await db.query('select revision from pellucid_private.clocks where owner=$1',[who.uid])).rows[0].revision;
  async function metered(request) {
    const before=(await budget()).daily;
    const result=await request();
    const {charge}=(await db.query('select 1024+octet_length($1::jsonb::text) as charge',[JSON.stringify(result)])).rows[0];
    assert.equal((await budget()).daily,before+charge);
    return result;
  }
  async function deniedWrite(who,request,code='PT507') {
    const before=await budget(), rev=await clock(who);
    const messages={PT413:'document too large',PT507:'pellucid_text_quota',PT429:'pellucid_transfer_quota'};
    await assert.rejects(request(),{code,message:messages[code]});
    assert.equal(await clock(who),rev);
    assert.deepEqual(await budget(),before);
  }

  // Historical data, including escaped UTF-8, must already count on upgrade.
  const key=randomUUID(), extra=randomUUID(), legacy='中文\n"old"';
  await sync(one,'register');
  await sync(two,'register');
  await call(manager,'select public.pellucid_admin_console($1) as reply',[manager.device]);
  await push(one,key,0,legacy);
  await migrate('007_text_budget');
  assert.equal((await budget()).used,bytes(legacy));
  assert.deepEqual(await metered(()=>usage(one)),{used:bytes(legacy),limit:6_000_000});
  assert.deepEqual(await metered(()=>usage(two)),{used:0,limit:6_000_000});
  assert.deepEqual(await metered(()=>read(one,key)),{rev:1,body:{note:legacy}});
  assert.deepEqual(await metered(()=>batch(one,[key])),[{key,rev:1,body:{note:legacy}}]);
  assert.deepEqual(await metered(()=>sync(one,'changes',{cursor:0})),[{key,rev:1}]);
  assert.deepEqual(await metered(()=>push(one,key,0,'racing')),{conflict:true,rev:1,body:{note:legacy}});
  assert.equal((await budget()).used,bytes(legacy));
  // One byte over the permanent ceiling can never fit, even on a fresh
  // account. It needs a different status from temporary storage exhaustion.
  await deniedWrite(two,()=>push(two,extra,0,'x'.repeat(6_000_001-bytes(''))),'PT413');
  assert.deepEqual((await overview(manager)).textBudget,{
    used:bytes(legacy),limit:180_000_000,ownerLimit:6_000_000,daily:(await budget()).daily,dailyLimit:90_000_000,
  });

  // Wrapping the old procedures must keep every access check in effect.
  await assert.rejects(overview(one),/admin required/);
  await assert.rejects(usage(manager),/console session/);
  await assert.rejects(usage(one,'anon'),/permission denied/);
  await assert.rejects(batch(one,[key],'anon'),/permission denied/);
  await assert.rejects(usage({...one,sid:two.sid}),/session expired/);
  await assert.rejects(usage({...one,device:two.device}),/device revoked/);
  await assert.rejects(batch({...one,device:two.device},[key]),/device revoked/);
  await db.query(`update auth.users set raw_app_meta_data='{"pellucid_paused":true}' where id=$1`,[one.uid]);
  await assert.rejects(usage(one),/sync paused/);
  await assert.rejects(batch(one,[key]),/sync paused/);
  await db.query(`update auth.users set raw_app_meta_data='{}' where id=$1`,[one.uid]);
  for (const role of ['anon','authenticated']) {
    // Check grants separately from schema visibility. A missing schema grant
    // alone could otherwise hide a callable copy of the old unmetered RPC.
    const leaks=await db.query(`select proname from pg_proc
      where pronamespace='pellucid_private'::regnamespace and proname in
        ('sync_unmetered','pellucid_read_many','admin_unmetered','meter_sync','charge_document','account_sync')
        and has_function_privilege($1,oid,'EXECUTE')`,[role]);
    assert.deepEqual(leaks.rows,[]);
    for (const sql of [
      'select * from pellucid_private.text_owners',
      'update pellucid_private.text_budget set daily=0',
      "select pellucid_private.sync_unmetered('read',null,'{}')",
      "select pellucid_private.pellucid_read_many(null,'[]')",
      "select pellucid_private.meter_sync('{}')",
    ]) await assert.rejects(call(one,sql,[],role),/permission denied/);
  }

  // An upsert is charged once. The exact owner limit fits, one byte more
  // rolls back the write, and the second account retains its full allowance.
  await db.query('update pellucid_private.text_budget set owner_limit=$1',[bytes(legacy)]);
  await deniedWrite(one,()=>push(one,key,1,legacy+'!'));
  assert.equal((await read(one,key)).body.note,legacy);
  assert.deepEqual(await metered(()=>push(two,key,0,legacy)),{rev:1});
  assert.equal((await budget()).used,2*bytes(legacy));
  await deniedWrite(two,()=>push(two,extra,0,'new'));
  await push(two,key,1,'x');
  assert.equal((await budget()).used,bytes(legacy)+bytes('x'));
  assert.equal((await usage(one)).used,bytes(legacy));
  assert.equal((await usage(two)).used,bytes('x'));
  assert.deepEqual(await batch(two,[key]),[{key,rev:2,body:{note:'x'}}]);

  // A second application rebuilds storage from rows without resetting counters
  // or deleting records that now exceed a lowered quota.
  await db.exec('update pellucid_private.text_budget set owner_limit=1,storage_limit=1');
  const before=await budget();
  await migrate('007_text_budget');
  assert.deepEqual(await budget(),before);
  assert.equal((await usage(one)).used,bytes(legacy));
  await metered(()=>batch(one,[key]));
  await deniedWrite(one,()=>push(one,extra,0,''));
  await push(one,key,1,'a');
  await push(two,key,2,undefined);
  assert.equal((await budget()).used,bytes('a')+bytes(undefined));
  assert.deepEqual(await read(two,key),{rev:3,body:{}});

  // Global and physical limits apply independently of the per-owner limit.
  const total=bytes('a')+bytes(undefined)+bytes('abc');
  await db.query('update pellucid_private.text_budget set owner_limit=6000000,storage_limit=$1',[total]);
  await deniedWrite(one,()=>push(one,extra,0,'abcd'));
  await push(one,extra,0,'abc');
  assert.equal((await budget()).used,total);
  await deniedWrite(two,()=>push(two,key,3,'more'));
  await db.exec(`update pellucid_private.text_budget set storage_limit=180000000,
    sampled_at=clock_timestamp(),physical=379999999`);
  await push(one,extra,3,'abcd');
  await deniedWrite(one,()=>push(one,extra,4,'abcde'));
  await push(one,extra,4,'b');
  await db.exec('update pellucid_private.text_budget set sampled_at=null');
  await db.query('delete from pellucid_private.documents where owner=$1 and key=$2',[one.uid,extra]);
  assert.equal((await usage(one)).used,bytes('a'));
  await db.query('delete from auth.users where id=$1',[two.uid]);
  assert.equal((await budget()).used,bytes('a'));
  assert.equal((await db.query('select count(*) as n from pellucid_private.text_owners')).rows[0].n,1);

  // Exactly one [] response fits after midnight UTC. Reads, conflicts, batch
  // reads, usage and writes share the same meter, including rollback on 429.
  await db.exec(`update pellucid_private.text_budget set day=(now() at time zone 'UTC')::date-1,
    daily=4000,daily_limit=1026`);
  assert.equal((await overview(manager)).textBudget.daily,0);
  assert.deepEqual(await sync(one,'changes',{cursor:100}),[]);
  assert.equal((await budget()).daily,1026);
  for (const request of [()=>read(one,key),()=>batch(one,[key]),()=>usage(one),()=>push(one,key,0,'conflict')]) {
    await assert.rejects(request(),{code:'PT429',message:'pellucid_transfer_quota'});
  }
  await deniedWrite(one,()=>push(one,key,2,'rollback'),'PT429');
  assert.equal((await budget()).used,bytes('a'));
  assert.equal(await sync(one,'identity'),one.uid);
  await db.exec(`update pellucid_private.text_budget set day=day+1,daily_limit=90000000`);
  await assert.rejects(usage(one),{code:'PT429'});
  await db.exec(`update pellucid_private.text_budget set day=day-1`);
  assert.deepEqual(await metered(()=>read(one,key)),{rev:2,body:{note:'a'}});
  await assert.rejects(migrate('006_batch_read'),/already metered/);
  await db.exec('rollback');
  await metered(()=>batch(one,[key]));
  console.log('Text budget migration, access, accounting, capacity and UTC rollover passed.');
} finally {
  await db.close();
}
