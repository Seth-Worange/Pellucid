// Offline integration test. Run with node cloud/tests/beta-access.mjs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { adminResponse, command } from '../../apps/admin/src/protocol.ts';
import worker from '../r2-worker.mjs';

const db = new PGlite();
const originalFetch = globalThis.fetch;
const migration = name => db.exec(readFileSync(new URL('../../supabase/migrations/'+name+'.sql',import.meta.url),'utf8'));
const user = async (email,verified=true,meta={}) => {
  const id = randomUUID();
  await db.query(`insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data)
    values($1,$2,case when $3 then now() end,$4)`,[id,email,verified,JSON.stringify(meta)]);
  return id;
};
const confirm = id => db.query('update auth.users set email_confirmed_at=now() where id=$1',[id]);
const session = async uid => {
  const sid = randomUUID();
  await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[sid,uid]);
  return {uid,sid,device:randomUUID()};
};
const call = (who,sql,params) => db.transaction(async tx=>{
  await tx.query("select set_config('app.uid',$1,true),set_config('app.sid',$2,true)",[who.uid,who.sid]);
  await tx.exec('set local role authenticated');
  return (await tx.query(sql,params)).rows[0].reply;
});
const open = who => call(who,'select public.pellucid_admin_console($1) as reply',[who.device]);
const admin = (who,args) => call(who,'select public.pellucid_admin($1,$2) as reply',[who.device,JSON.stringify(args)]);
const register = who => call(who,"select public.pellucid_sync('register',$1,'{}') as reply",[who.device]);
const preflight = (email,provider='email') => db.transaction(async tx=>{
  await tx.exec('set local role supabase_auth_admin');
  const payload={user:{email,app_metadata:{provider},user_metadata:{email:'invited@example.org',pellucid_admin:true}}};
  return (await tx.query('select public.pellucid_before_user_created($1) as reply',[JSON.stringify(payload)])).rows[0].reply;
});
const denied = {error:{http_code:403,message:'beta_invite_required'}};
const list = {action:'invites'};
const invite = (email,revision) => ({action:'invite',email,revision});
const revoke = (email,revision) => ({action:'revokeInvite',email,revision});
try {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role supabase_auth_admin;
    create schema auth;
    create table auth.users(id uuid primary key,email text,raw_app_meta_data jsonb default '{}',
      created_at timestamptz default now(),last_sign_in_at timestamptz,email_confirmed_at timestamptz,
      banned_until timestamptz,deleted_at timestamptz);
    create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
    create function auth.uid() returns uuid language sql as $$ select current_setting('app.uid')::uuid $$;
    create function auth.jwt() returns jsonb language sql as $$ select jsonb_build_object('session_id',current_setting('app.sid')) $$;
  `);
  for(const name of ['001_sync','002_admin','003_session_access','004_admin_insights'])await migration(name);
  const manager = await session(await user('admin@example.org',true,{pellucid_admin:true}));
  const reader = await session(await user('reader@example.org'));
  const legacy = await user('legacy@example.org',false);
  const deleted = await user('deleted@example.org');
  await db.query('update auth.users set deleted_at=now() where id=$1',[deleted]);
  await open(manager);
  await register(reader);
  await migration('005_beta_access');
  await register(reader);
  await confirm(reader.uid);
  assert.equal((await admin(manager,{action:'overview'})).total,2);
  await assert.rejects(confirm(legacy),/beta_invite_required/);
  await assert.rejects(db.query('update auth.users set deleted_at=null where id=$1',[deleted]),/beta_invite_required/);
  await assert.rejects(register(await session(legacy)),/session expired/);
  for(const role of ['anon','authenticated']){
    for(const sql of ["select public.pellucid_before_user_created('{}')","select * from pellucid_private.beta_invites",
      "insert into pellucid_private.beta_invites(email) values('a@example.org')"]){
      await assert.rejects(db.transaction(tx=>tx.exec('set local role '+role+';'+sql)),/permission denied/);
    }
  }
  for(const args of [list,invite('a@example.org',0),revoke('a@example.org',0)]){
    await assert.rejects(admin(reader,args),/admin required/);
    await assert.rejects(admin({...manager,device:randomUUID()},args),/admin required/);
  }
  for(const email of [null,'','bad',' *@example.org','a@example.org,foo@example.org','x..y@example.org',
    'x@example.org\n','a'.repeat(65)+'@example.org']){
    await assert.rejects(admin(manager,invite(email,0)),/invalid email/);
  }
  await assert.rejects(admin(manager,{...invite('a@example.org',0),capacity:100}),/invalid email/);
  await assert.rejects(admin(manager,{...list,page:1}),/invalid request/);
  await assert.rejects(admin(manager,invite('READER@example.org',0)),/already enrolled/);
  for(const cap of [19,51])await assert.rejects(db.query('update pellucid_private.policy set beta_limit=$1',[cap]),/check constraint/);
  console.log('PASS: existing accounts, protected legacy confirmations, Auth-only hook, live administrator checks and hard caps');

  // Exercise the real Worker and both sides of the browser contract.
  const env = {SUPABASE_URL:'https://example.invalid',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_fixture'};
  globalThis.fetch=async(url,init)=>{
    assert.equal(url,env.SUPABASE_URL+'/rest/v1/rpc/pellucid_admin');
    assert.equal(init.headers.Authorization,'Bearer fixture');
    assert.equal(init.headers.apikey,env.SUPABASE_PUBLISHABLE_KEY);
    assert.equal(init.redirect,'manual');
    const {device_id:device,args}=JSON.parse(init.body);
    try{return Response.json(await admin({...manager,device},args))}
    catch(e){
      if(!/^PT4\d\d$/.test(e.code))throw e;
      return Response.json({message:e.message},{status:Number(e.code.slice(2))});
    }
  };
  const consoleRequest = async (input,status=200) => {
    const body=JSON.stringify(command.parse(input));
    const res=await worker.fetch(new Request('https://worker.invalid/admin',{method:'POST',body,headers:{
      'Content-Type':'application/json','Content-Length':String(Buffer.byteLength(body)),
      'X-Pellucid-Device':manager.device,Authorization:'Bearer fixture'
    }}),env);
    assert.equal(res.status,status);
    assert.equal(res.headers.get('cache-control'),'no-store');
    if(res.ok)return adminResponse[input.action].parse(await res.json());
    assert.equal(await res.text(),'');
  };
  assert.deepEqual(await consoleRequest(list),{members:2,capacity:30,revision:0,pending:[]});
  const invited='invited@example.org';
  assert.deepEqual(await consoleRequest(invite(' INVITED@example.org ',0)),{revision:1});
  await consoleRequest(invite(invited,1),422);
  await consoleRequest(revoke(invited,0),409);
  await migration('005_beta_access');
  const pending=await consoleRequest(list);
  assert.deepEqual(pending.pending.map(i=>i.email),[invited]);
  assert.ok(Math.abs(Date.parse(pending.pending[0].expires)-Date.now()-7*86400000)<60000);
  for(const provider of ['email','google','github']){
    assert.deepEqual(await preflight(invited.toUpperCase(),provider),{});
    for(const email of [null,'', 'other@example.org','invited+alt@example.org']){
      assert.deepEqual(await preflight(email,provider),denied);
      await assert.rejects(user(email,provider!=='email',{provider}),/beta_invite_required/);
    }
  }
  const pendingUser = await user(invited,false);
  assert.deepEqual(await consoleRequest(list),pending);
  assert.deepEqual(await consoleRequest(revoke(invited,1)),{revision:2});
  assert.deepEqual(await preflight(invited),denied);
  await assert.rejects(confirm(pendingUser),/beta_invite_required/);
  await assert.rejects(user(invited),/beta_invite_required/);
  const log=await consoleRequest({action:'audit',includeDevices:true});
  assert.deepEqual(log.entries.map(e=>[e.actor,e.after.invitation,!!e.before.expires,!!e.after.expires]),
    [['admin@example.org',invited,true,false],['admin@example.org',invited,false,true]]);
  console.log('PASS: Worker, console schemas, normalized invitations, audit, OAuth, OTP and revocation between signup and verification');

  await admin(manager,invite(invited,2));
  await db.exec("update pellucid_private.beta_invites set expires_at=now()-interval '1 second'");
  assert.deepEqual(await preflight(invited),denied);
  assert.deepEqual((await admin(manager,list)).pending,[]);
  await assert.rejects(confirm(pendingUser),/beta_invite_required/);
  await assert.rejects(user(invited,false),/beta_invite_required/);
  await admin(manager,invite(invited,3));
  await confirm(pendingUser);
  await register(await session(pendingUser));
  await assert.rejects(user(invited),/beta_invite_required/);
  await consoleRequest(revoke(invited,4),409);
  await admin(manager,invite('legacy@example.org',4));
  await confirm(legacy);
  await admin(manager,invite('oauth@example.org',5));
  await db.query(`insert into auth.users(id,email,email_confirmed_at)
    values($1,'oauth@example.org',now()) on conflict do nothing`,[reader.uid]);
  assert.deepEqual(await preflight('oauth@example.org'),{});
  await assert.rejects(db.transaction(async tx=>{
    await tx.query("insert into auth.users(id,email,email_confirmed_at) values($1,'oauth@example.org',now())",[randomUUID()]);
    throw Error('rollback');
  }),/rollback/);
  assert.deepEqual(await preflight('oauth@example.org'),{});
  await user('OAUTH@example.org',true,{provider:'google'});
  assert.deepEqual(await consoleRequest(list),{members:5,capacity:30,revision:6,pending:[]});
  console.log('PASS: expiry, reissue, rollback, confirmed OAuth insert and single-use seats');

  await db.exec('update pellucid_private.policy set beta_limit=20');
  for(let i=0;i<14;i++)await admin(manager,invite('test'+i+'@example.org',6+i));
  // PGlite serializes transactions. Simulate two administrators viewing the
  // same last seat and verify that only one revision can be committed.
  const manager2 = await session(manager.uid);
  await open(manager2);
  const competing = await Promise.allSettled([manager,manager2].map((m,i)=>admin(m,invite('last'+i+'@example.org',20))));
  assert.equal(competing.filter(r=>r.status==='fulfilled').length,1);
  assert.match(competing.find(r=>r.status==='rejected').reason.message,/stale revision/);
  await assert.rejects(admin(manager,invite('extra@example.org',21)),/no beta seats/);
  await admin(manager,revoke('test0@example.org',21));
  await admin(manager,invite('extra@example.org',22));
  for(const i of (await admin(manager,list)).pending)await user(i.email);
  assert.deepEqual(await consoleRequest(list),{members:20,capacity:20,revision:23,pending:[]});
  // Even an operator-created reservation cannot override the activation cap.
  await db.exec("insert into pellucid_private.beta_invites(email) values('manual@example.org')");
  await assert.rejects(user('manual@example.org'),/beta_invite_required/);
  assert.deepEqual(await preflight('manual@example.org'),{});
  await register(reader);
  await migration('006_batch_read');
  await migration('007_text_budget');
  for(const older of ['004_admin_insights','005_beta_access']){
    await assert.rejects(migration(older),/Do not reapply/);
    await db.exec('rollback');
  }
  assert.equal((await admin(manager,{action:'overview'})).textBudget.used,0);
  assert.equal((await admin(manager,list)).members,20);
  await db.exec('alter table auth.users add column encrypted_password text; update pellucid_private.policy set beta_limit=23;');
  await migration('20261221070946_pellucid_010_invite_codes');
  const claim = (code,email) => db.transaction(async tx=>{
    await tx.exec('set local role anon');
    return (await tx.query('select public.pellucid_claim_invite($1,$2) as ok',[code,email])).rows[0].ok;
  });
  const info = () => call(reader,'select public.pellucid_account_info($1) as reply',[reader.device]);
  assert.deepEqual(await info(),{textUsage:{used:0,limit:6000000},passwordSet:false});
  await db.query("update auth.users set encrypted_password='fixture' where id=$1",[reader.uid]);
  assert.equal((await info()).passwordSet,true);
  await assert.rejects(admin(reader,{action:'createCode',revision:23}),/admin required/);
  const issued=await consoleRequest({action:'createCode',revision:23});
  const codes=await consoleRequest({...list,codes:true});
  assert.deepEqual(codes.codes,[{id:issued.id,expires:issued.expires}]);
  assert.equal(JSON.stringify(codes).includes(issued.code),false);
  assert.equal(JSON.stringify(await admin(manager,{action:'audit',includeDevices:true})).includes(issued.code),false);
  const last=await consoleRequest({action:'createCode',revision:24});
  await assert.rejects(admin(manager,invite('full@example.org',25)),/no beta seats/);
  await assert.rejects(admin(manager,{action:'createCode',revision:25}),/no beta seats/);
  assert.equal(await claim(issued.code,'admin@example.org'),false);
  assert.equal(await claim(issued.code,'not-an-email'),false);
  assert.equal(await claim(issued.code,' First@example.org '),true);
  assert.equal(await claim(issued.code,'first@example.org'),true);
  assert.equal(await claim(issued.code,'other@example.org'),false);
  assert.deepEqual(await preflight('first@example.org','google'),{});
  await user('first@example.org');
  assert.equal(await claim(issued.code,'other@example.org'),false);
  await consoleRequest({action:'revokeCode',id:last.id,revision:26});
  assert.equal(await claim(last.code,'other@example.org'),false);
  const past=await consoleRequest({action:'createCode',revision:27});
  await db.exec("update pellucid_private.beta_codes set expires_at=now()-interval '1 day'");
  assert.equal(await claim(past.code,'expired@example.org'),false);
  await admin(manager,invite('fresh@example.org',28));
  console.log('PASS: single-use codes, email retries, shared seats, expiry, revocation, private quota and password status');
  await migration('20261221071359_pellucid_011_owner_seat');
  assert.equal((await admin(manager,list)).members,20);
  await db.query("update auth.users set raw_app_meta_data=$2 where id=$1",[reader.uid,JSON.stringify({pellucid_admin:true})]);
  assert.equal((await admin(manager,list)).members,20);
  await admin(manager,revoke('manual@example.org',30));
  const ownerSeat=await consoleRequest({action:'createCode',revision:31});
  await admin(manager,invite('final@example.org',32));
  await assert.rejects(admin(manager,{action:'createCode',revision:33}),/no beta seats/);
  assert.equal(await claim(ownerSeat.code,'reserved@example.org'),true);
  for(const i of (await admin(manager,list)).pending)await user(i.email);
  assert.deepEqual(await consoleRequest({...list,codes:true}),{members:23,capacity:23,revision:34,pending:[],codes:[]});
  await db.exec("insert into pellucid_private.beta_invites(email) values('beyond@example.org')");
  await assert.rejects(user('beyond@example.org'),/beta_invite_required/);
  console.log('PASS: only the original owner is exempt and all beta seats can be used');
  await db.query("update auth.users set raw_app_meta_data='{}' where id=$1",[manager.uid]);
  await assert.rejects(admin(manager,list),/admin required/);
  console.log('PASS: stale administrator writes, final seat, full capacity, migration ordering and revoked administrator');
} finally {
  globalThis.fetch=originalFetch;
  await db.close();
}
