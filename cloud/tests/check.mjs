// Offline integration harness. HTTP requests are intercepted inside this process.
// Real SQL and Worker code run against PGlite and an in-memory bucket.
import {createHub} from '../../apps/hub/server.ts'
import {roundtrip} from './roundtrip.ts'
import {HUB_URL} from '../../shared/protocol.ts'
import worker, {FileBudget} from '../r2-worker.mjs'
import {limits} from '../r2-budget.mjs'
import {avatarSize,profileBodyLimit} from '../../shared/account.ts'
import {adminResponse} from '../../apps/admin/src/protocol.ts'
import {mkdtempSync,rmSync} from 'node:fs'
import {randomUUID,createHash} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite';
import {readFileSync} from 'node:fs';

async function database(){
 const db=new PGlite();
 await db.exec(`
   create role anon;
   create role authenticated;
   create role supabase_auth_admin;
   create schema auth;
   create table auth.users(id uuid primary key,email text,raw_app_meta_data jsonb default '{}',
     created_at timestamptz default now(),last_sign_in_at timestamptz,email_confirmed_at timestamptz default now(),
     banned_until timestamptz,deleted_at timestamptz);
   create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
   create function auth.uid() returns uuid language sql as $$ select current_setting('app.uid')::uuid $$;
   create function auth.jwt() returns jsonb language sql as $$ select jsonb_build_object('session_id',current_setting('app.sid')) $$;
 `);
 const sql=readFileSync(new URL('../../supabase/migrations/001_sync.sql',import.meta.url),'utf8');
 await db.exec(sql);await db.exec(sql);
 const management=readFileSync(new URL('../../supabase/migrations/002_admin.sql',import.meta.url),'utf8');
 await db.exec(management);await db.exec(management);
 const access=readFileSync(new URL('../../supabase/migrations/003_session_access.sql',import.meta.url),'utf8');
 await db.exec(access);await db.exec(access);
 const insights=readFileSync(new URL('../../supabase/migrations/004_admin_insights.sql',import.meta.url),'utf8');
 await db.exec(insights);await db.exec(insights);
 for(const role of ['anon','authenticated']){
   const access=(await db.query(`select p.proname from pg_proc p join pg_namespace n on p.pronamespace=n.oid
     where n.nspname='pellucid_private' and has_function_privilege($1,p.oid,'execute')`,[role])).rows;
   assert.deepEqual(access,[]);
 }
 async function call(uid,sid,data,kind='sync'){
 return db.transaction(async tx=>{
 await tx.query('insert into auth.users(id) select $1 where not exists(select 1 from auth.users where id=$1)',[uid]);
 await tx.query("select set_config('app.uid',$1,true),set_config('app.sid',$2,true)",[uid,sid]);
 await tx.exec('set local role authenticated');
 if(kind==='open')return (await tx.query('select public.pellucid_admin_console($1) as reply',[data.device_id])).rows[0].reply;
 if(kind==='lease')return (await tx.query('select public.pellucid_note_lease($1,$2) as reply',[data.device_id,JSON.stringify(data.args)])).rows[0].reply;
 if(kind==='admin')return (await tx.query('select public.pellucid_admin($1,$2) as reply',[data.device_id,JSON.stringify(data.args)])).rows[0].reply;
 return (await tx.query('select public.pellucid_sync($1,$2,$3) as reply',[data.op,data.device_id,JSON.stringify(data.args)])).rows[0].reply;
 });
 }
 return {db,call};
}

const {db,call}=await database()
const root=mkdtempSync(join(tmpdir(),'pellucid-cloud-test-'))
const users = new Map(), sessions = new Map(), storage = new Map(), hubs=[],credentials=new Map();
const env={PELLUCID_SUPABASE_URL:'https://test.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',PELLUCID_R2_WORKER_URL:'https://test-worker.workers.dev'};
const ledger=new Map();
const ctx={storage:{
  kv:{get:k=>structuredClone(ledger.get(k)),put:(k,v)=>ledger.set(k,structuredClone(v))},
  transactionSync:fn=>fn()
}};
const operator=randomUUID().replaceAll('-','').repeat(2);
const bind={SUPABASE_URL:env.PELLUCID_SUPABASE_URL,SUPABASE_PUBLISHABLE_KEY:env.PELLUCID_SUPABASE_PUBLISHABLE_KEY,
  OPERATOR_HASH:createHash('sha256').update(operator).digest('hex'),
  ASSETS:{fetch:request=>new URL(request.url).pathname==='/console/'
    ? new Response('<html><body>Console</body></html>',{headers:{'Content-Type':'text/html'}}) : new Response(null,{status:404})},
  BUDGET:{getByName(name){assert.equal(name,'pellucid-files-v1');return {
    fetch:(url,init)=>new FileBudget(ctx).fetch(new Request(url,init))
  }}},
  FILES:{
  async put(path,bytes,{sha256,storageClass}) {
    assert.equal(storageClass,'Standard')
    const data=Buffer.from(await new Response(bytes).arrayBuffer())
    assert.equal(createHash('sha256').update(data).digest('hex'),typeof sha256==='string'?sha256:Buffer.from(sha256).toString('hex'))
    storage.set(path,data)
  },
  async get(path){return storage.has(path)?new Response(storage.get(path)):null;},
  async head(path){return storage.has(path)}
}};
const manage=(op,secret=operator)=>worker.fetch(new Request('https://test-worker.workers.dev/_'+op,{
  method:op==='usage'?'GET':'POST',headers:{Authorization:'Bearer '+secret}
}),bind);
const offlineDevices=new Set();
let leaseServer=false;
const cloudFetch=globalThis.fetch=async(url,init)=>{
  const path=new URL(url).pathname;
  if(String(url).startsWith('https://test-worker.')){
    if(init.body)init.headers['content-length']=String(Buffer.byteLength(init.body));
    return worker.fetch(new Request(url,init),bind);
  }
  const data=JSON.parse(init.body);
  if(offlineDevices.has(data.device_id))throw new TypeError('offline');
  if(path==='/rest/v1/rpc/pellucid_note_lease'){
    if(!leaseServer)return Response.json({code:'PGRST202'},{status:404});
    const {uid,sid}=sessions.get(init.headers.Authorization.slice(7));
    return Response.json(await call(uid,sid,data,'lease'));
  }
  if(path==='/auth/v1/verify'||path==='/auth/v1/token'){
    const email=data.email??sessions.get(data.refresh_token).email;
    if(!users.has(email))users.set(email,randomUUID())
    const uid=users.get(email),sid=data.email?randomUUID():sessions.get(data.refresh_token).sid;
    const token=randomUUID();sessions.set(token,{uid,sid,email})
    if(data.email)await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[sid,uid])
    const metadata=email==='manager@example.org'?{pellucid_admin:true,pellucid_plan:'pro'}:email==='test@example.org'?{pellucid_plan:'plus'}:{provider:'email'};
    return Response.json({user:{id:uid,email,user_metadata:{pellucid_plan:'pro',pellucid_admin:true},app_metadata:metadata},access_token:token,refresh_token:token,expires_in:3600});
  }
  // This fixture intentionally uses a pre-006 server.
  if(['/rest/v1/rpc/pellucid_read_many','/rest/v1/rpc/pellucid_read_delta','/rest/v1/rpc/pellucid_text_usage'].includes(path))
    return Response.json({code:'PGRST202'},{status:404})
  if(['/rest/v1/rpc/pellucid_sync','/rest/v1/rpc/pellucid_admin','/rest/v1/rpc/pellucid_admin_console'].includes(path)){
    const kind=path.endsWith('admin_console')?'open':path.endsWith('admin')?'admin':'sync';
    if(data.op==='access'||kind!=='sync'){
      assert.equal(init.redirect,'manual')
      if(init.headers.Authorization==='Bearer redirect')return Response.redirect('https://other.invalid/')
      if(init.headers.Authorization==='Bearer offline')throw Error('connection failed')
      if(!sessions.has(init.headers.Authorization.slice(7)))return new Response(null,{status:401})
    }
    const {uid,sid}=sessions.get(init.headers.Authorization.slice(7));
    if(kind==='open')assert.deepEqual(Object.keys(data),['device_id']);
    try{return Response.json(await call(uid,sid,data,kind))}catch(e){return Response.json({message:e.message},{status:({'42501':403,PT401:401,PT409:409,PT423:423})[e.code]??400})}
  }
  assert.ok(path==='/auth/v1/logout'||path==='/auth/v1/otp')
  return Response.json({})
}
async function device(name){
 const hub=createHub({token:'pair',settingsToken:'secret',env,dataDir:join(root,name),cloudFetch,
   credentials:async(k,v)=> {if(v===null)credentials.delete(k);else if(v)credentials.set(k,v);else return credentials.get(k)??null;}});
 hubs.push(hub);
 const req=async(path,payload,method=payload?'POST':'GET',expected=200)=>{
   const res=await hub.inject({method,url:'/v1/'+path,headers:{host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'secret'},payload})
   if(res.statusCode!==expected)throw Error(path+' failed '+res.body.slice(0,190));
   if(expected!==200)return true;
   return path.endsWith('/pdf') && method==='GET'?res.rawPayload:res.json()
 }
 const act=(op,args={},code)=>req('cloud/action',{op,...args},'POST',code);
 const status=()=>req('cloud/status');
 for(let i=0;i<50 && (await status()).syncing;i++)await new Promise(r=>setTimeout(r,10));
 return {req,act,status,login:(email='test@example.org')=>act('verify',{email,code:'123456'}),enable:()=>act('enable',{merge:true,files:true}),sync:()=>act('sync'),close:()=>hub.close()}
}
try{
 const consoleGet=(path,bindings=bind)=>worker.fetch(new Request(env.PELLUCID_R2_WORKER_URL+path),bindings);
 const config=await consoleGet('/console/config');
 assert.equal(config.status,200);
 assert.deepEqual(await config.json(),{project:env.PELLUCID_SUPABASE_URL,key:env.PELLUCID_SUPABASE_PUBLISHABLE_KEY});
 assert.equal(config.headers.get('cache-control'),'no-store');
 assert.equal(config.headers.get('x-content-type-options'),'nosniff');
 assert.equal(config.headers.get('cross-origin-resource-policy'),'same-origin');
 for(const key of ['sb_secret_test','eyJ.invalid.jwt','']){
   const res=await consoleGet('/console/config',{...bind,SUPABASE_PUBLISHABLE_KEY:key});
   assert.equal(res.status,503);
   assert.equal(await res.text(),'');
 }
 assert.equal((await consoleGet('/console/config',{...bind,SUPABASE_URL:'https://other.example.org'})).status,503);
 const page=await consoleGet('/console/');
 assert.equal(page.status,200);
 assert.match(await page.text(),/Console/);
 assert.equal(page.headers.get('cache-control'),'no-store');
 assert.equal(page.headers.get('referrer-policy'),'no-referrer');
 assert.equal(page.headers.get('x-content-type-options'),'nosniff');
 assert.equal(page.headers.get('x-frame-options'),'DENY');
 assert.equal(page.headers.get('cross-origin-opener-policy'),'same-origin');
 assert.equal(page.headers.get('cross-origin-resource-policy'),'same-origin');
 assert.match(page.headers.get('permissions-policy'),/camera=\(\)/);
 const csp=page.headers.get('content-security-policy');
 assert.match(csp,/default-src 'none'/);
 assert.match(csp,/frame-ancestors 'none'/);
 assert.match(csp,/connect-src 'self' https:\/\/test\.supabase\.co/);
 assert.doesNotMatch(csp,/unsafe-inline|unsafe-eval/);
 assert.equal((await consoleGet('/console/',{...bind,SUPABASE_URL:'https://other.example.org'})).status,503);
 assert.equal((await consoleGet('/console/')).headers.get('cache-control'),'no-store');
 console.log('PASS: console configuration / publishable key / browser security headers');
 assert.equal((await manage('usage')).status,503)
 assert.equal((await manage('probe')).status,503)
 assert.equal((await manage('probe','b'.repeat(64))).status,403)
 assert.equal(storage.size,0)
 assert.equal((await manage('initialize','a'.repeat(64))).status,403)
 assert.equal((await manage('initialize')).status,200)
 assert.equal((await manage('initialize')).status,409)
 for(const [token,status] of [['redirect',503],['offline',503],['invalid',403]]){
   const request=new Request('https://test-worker.workers.dev/'+'a'.repeat(64),{
     method:'HEAD',headers:{Authorization:'Bearer '+token,'X-Pellucid-Device':randomUUID()}
   })
   assert.equal((await worker.fetch(request,bind)).status,status)
 }
 assert.equal((await (await manage('usage')).json()).reads,0)
 const uid=randomUUID(),sid=randomUUID(),device_id=randomUUID();
 const rpc=(op,args)=>call(uid,sid,{op,args,device_id});
 await assert.rejects(rpc('register',{label:'Test'}),/session expired/)
 await db.query('insert into auth.sessions(id,user_id) values($1,$2)',[sid,uid])
 await rpc('register',{label:'Test'});
 await assert.rejects(call(uid,sid,{op:'register',args:{label:'Test'},device_id:randomUUID()}),/device changed/)
 await assert.rejects(rpc('register',{label:'Bad\nlabel'}),/invalid device name/)
 await assert.rejects(rpc('push',{key:'collections',base:0,patch:{value:{}},remove:[]}),/invalid document parts/)
 await db.query("update auth.sessions set not_after=now()-interval '1 day' where id=$1",[sid])
 for(const op of ['changes','register','read','push','access','devices'])await assert.rejects(rpc(op,{}),/session expired/)
 await db.query('update auth.sessions set not_after=null where id=$1',[sid])
 await db.query("update auth.users set banned_until=now()+interval '1 hour' where id=$1",[uid])
 await assert.rejects(rpc('access',{}),/session expired/)
 await db.query('update auth.users set banned_until=null where id=$1',[uid])
 const stages=[];
 await roundtrip(rpc,stage=>stages.push(stage));
 assert.deepEqual(stages,['forward','reverse','conflict','resolve','cleared']);
 const a=await device('a'),b=await device('b'),c=await device('c')
 const aa=await a.login(),bb=await b.login();await c.login('other@example.org')
 assert.equal(bb.devices.length,2)
 assert.equal(aa.plan,'plus')
 assert.equal((await c.status()).plan,'free')
 assert.ok(aa.profileSession && aa.profileSession!==bb.profileSession)
 const profile=(client,session,profile,code)=>client.req('cloud/profile',{session,profile},'POST',code)
 const blank=(await profile(a,aa.profileSession)).profile
 assert.deepEqual(blank,{revision:0,avatar:null,displayName:'',bio:''})
 await profile(a,bb.profileSession,blank,401)
 const mine={...blank,displayName:'Reader',bio:'测试资料',avatar:Buffer.alloc(avatarSize**2*4,177).toString('base64')}
 for(const invalid of [{plan:'pro'},{owner:randomUUID()},{limit:1},{avatar:'https://example.org'},{avatar:'data:image/svg+xml,<svg/>'},
   {avatar:'='.repeat(mine.avatar.length)},{bio:'multi\nline'},{displayName:'fake\u202e'},{revision:-1}]){
   await profile(a,aa.profileSession,{...mine,...invalid},400)
 }
 const saved=(await profile(a,aa.profileSession,mine)).profile
 assert.equal(saved.revision,1)
 assert.deepEqual((await profile(b,bb.profileSession)).profile,saved)
 assert.deepEqual((await profile(c,(await c.status()).profileSession)).profile,blank)
 await profile(b,bb.profileSession,mine,409)
 assert.equal((await profile(b,bb.profileSession,{...saved,avatar:null})).profile.avatar,null)
 assert.equal((await profile(a,aa.profileSession)).profile.avatar,null)
 assert.ok(!JSON.stringify(await a.status()).includes(mine.bio))
 assert.equal((await a.act('renameDevice',{label:'My laptop'})).devices.find(d=>d.id===aa.device).label,'My laptop')
 await a.act('renameDevice',{target:bb.device,label:'Wrong device'},400)
 assert.equal(storage.size,0)
 assert.equal((await a.status()).enabled,false)
 const {source:s}=await a.req('notes',{title:'hello'});
 const {asset}=await a.req('assets',{dataUrl:'data:image/png;base64,YWJj'});
 const data=Buffer.from('%PDF-1.4 mock pdf')
 const {source:pdf}=await a.req('local/pdf',{title:'pdf',base64:data.toString('base64')});
 const path='sources/'+s.id;
 await a.req(path+'/note',{baseRevision:0,body:'first ![abc](assets/'+asset+')'},'PUT')
 const first=await a.enable();assert.equal(first.error,undefined);assert.equal(storage.size,2)
 const syncB=await b.enable();assert.equal(syncB.error,undefined)
 assert.ok((await b.req(path)).reading.note.includes('first'))
 assert.deepEqual(await b.req('sources/'+pdf.id+'/pdf'),data)
 await c.enable();assert.equal((await c.req('sources?full=1')).sources.length,0);
 const tries=[...storage.keys()][0].split('/')[1]
 const other=[...sessions].find(([k,s])=>s.email==='other@example.org')[0]
 assert.equal((await worker.fetch(new Request('https://test-worker.workers.dev/'+tries,{headers:{Authorization:'Bearer '+other,'X-Pellucid-Device':(await c.status()).device}}),bind)).status,404)
 const report=async()=> (await manage('usage')).json()
 const current=await report()
 assert.equal(current.bytes,data.length+3)
 assert.equal(current.writes,2)
 assert.ok(current.reads>=5)
 const token=[...sessions].find(([k,s])=>s.email==='test@example.org')[0]
 const profilePut=async(body)=>worker.fetch(new Request('https://test-worker.workers.dev/account',{
   method:'PUT',headers:{Authorization:'Bearer '+token,'X-Pellucid-Device':aa.device,'Content-Type':'application/json',
   'Content-Length':String(Buffer.byteLength(body))},body
 }),bind)
 for(const invalid of [{op:'resume'},{owner:randomUUID()},{plan:'pro'},{avatar:'https://example.org'}])
   assert.equal((await profilePut(JSON.stringify({...mine,...invalid}))).status,400)
 assert.equal((await profilePut('a'.repeat(profileBodyLimit+1))).status,413)
 assert.deepEqual((await profile(b,bb.profileSession)).quota,{reserved:current.bytes,stored:current.bytes,limit:limits.ownerBytes})
 assert.equal((await profile(c,(await c.status()).profileSession)).quota.stored,0)
 const put=(auth,device,payload,declared=payload.length,bindings=bind)=>worker.fetch(new Request('https://test-worker.workers.dev/'+createHash('sha256').update(payload).digest('hex'),{
   method:'PUT',body:payload,headers:{Authorization:'Bearer '+auth,'X-Pellucid-Device':device,'Content-Length':String(declared)}
 }),bindings)
 const byte=Buffer.from('1')
 assert.equal((await manage('pause')).status,200)
 assert.equal((await manage('probe')).status,507)
 assert.equal((await put(token,aa.device,byte)).status,507)
 assert.equal((await manage('resume')).status,200)
 assert.equal((await put(token,aa.device,byte,1,{...bind,BUDGET:undefined})).status,503)
 assert.equal((await put(token,aa.device,byte,1,{...bind,BUDGET:{getByName(){throw Error('unavailable')}}})).status,503)
 assert.equal((await put(token,aa.device,byte,2)).status,413)
 assert.equal(storage.size,2)
 assert.equal((await report()).bytes,current.bytes+2)
 assert.equal((await put(token,aa.device,data)).status,204)
 assert.deepEqual((await profile(a,aa.profileSession)).quota,{reserved:current.bytes+2+data.length,stored:current.bytes,limit:limits.ownerBytes})
 console.log('PASS: profile edits / roles / device labels / avatar removal / conflict / owner isolation / reserved vs stored bytes')
 const before=structuredClone(ledger)
 const totals=ledger.get('totals')
 totals.bytes=limits.bytes-1
 const race=await Promise.all([put(token,aa.device,byte),put(other,(await c.status()).device,byte)])
 assert.deepEqual(race.map(r=>r.status).sort(),[204,507])
 assert.equal((await report()).bytes,limits.bytes)
 assert.equal(storage.size,3)
 assert.equal((await manage('initialize')).status,409)
 const ownerKey='owner:'+sessions.get(token).uid
 ledger.set(ownerKey,limits.ownerBytes)
 Object.assign(ledger.get('totals'),{bytes:limits.ownerBytes,day:'2020-01-01',writes:limits.writes,reads:limits.reads})
 assert.equal((await put(token,aa.device,byte)).status,507)
 assert.equal((await report()).bytes,limits.ownerBytes)
 assert.equal((await report()).writes,0)
 assert.equal((await put(other,(await c.status()).device,byte)).status,204)
 ledger.get('totals').writes=limits.writes
 ledger.get('totals').reads=limits.reads
 assert.equal((await put(other,(await c.status()).device,byte)).status,429)
 for(const method of ['HEAD','GET'])assert.equal((await worker.fetch(new Request('https://test-worker.workers.dev/'+tries,{method,headers:{Authorization:'Bearer '+token,'X-Pellucid-Device':aa.device}}),bind)).status,429)
 ledger.clear()
 for(const [k,v] of before)ledger.set(k,v)
 console.log('PASS: operator authorization / pause / fail closed / byte accounting / concurrent users / daily and per-owner limits')
 const manager=await device('manager'),login=await manager.login('manager@example.org')
 assert.equal(login.admin,true);assert.equal(aa.admin,false)
 assert.equal(login.adminUrl,env.PELLUCID_R2_WORKER_URL+'/console/');
 assert.equal(aa.adminUrl,undefined);
 const list={action:'list',filter:'all',search:'',page:0}
 const gone=await hubs.at(-1).inject({method:'POST',url:'/v1/cloud/admin',headers:{host:new URL(HUB_URL).host,authorization:'Bearer pair'},payload:{session:login.profileSession,command:list}})
 assert.equal(gone.statusCode,404)
 await manager.req('cloud/admin',{session:login.profileSession,command:list},'POST',404)
 const desktopToken=[...sessions].find(([k,s])=>s.email==='manager@example.org')[0];
 const desktopOwner=sessions.get(desktopToken);
 const browserLogin=await cloudFetch(env.PELLUCID_SUPABASE_URL+'/auth/v1/verify',{method:'POST',body:JSON.stringify({email:'manager@example.org',token:'123456',type:'email'})});
 const browserToken=(await browserLogin.json()).access_token;
 const user=sessions.get(other),owner=sessions.get(browserToken),consoleDevice=randomUUID();
 assert.equal(owner.uid,desktopOwner.uid);
 assert.notEqual(owner.sid,desktopOwner.sid);
 assert.notEqual(browserToken,desktopToken);
 const open={action:'open'};
 const admin=async(command,code=200,auth=browserToken,dev=consoleDevice)=>{
   const body=JSON.stringify(command);
   const res=await worker.fetch(new Request(env.PELLUCID_R2_WORKER_URL+'/admin',{
     method:'POST',headers:{Authorization:'Bearer '+auth,'X-Pellucid-Device':dev,'Content-Type':'application/json',
       'Content-Length':String(Buffer.byteLength(body))},body
   }),bind);
   assert.equal(res.status,code,`${command.action} status`);
   assert.equal(res.headers.get('cache-control'),'no-store');
   if(code===200)return adminResponse[command.action].parse(await res.json());
 };
 const direct=(args,who=owner,dev=consoleDevice)=>call(who.uid,who.sid,{device_id:dev,args},'admin')
 const cs=await c.status()
 for(const [email,id] of users)await db.query('update auth.users set email=$2 where id=$1',[id,email])
 for(const who of [owner,user]){
   await db.query(`update auth.users set raw_app_meta_data='{"pellucid_plan":"pro","provider":"email"}' where id=$1`,[who.uid])
 }
 await assert.rejects(direct(list),/admin required/)
 await admin(open,403);
 await db.query(`update auth.users set raw_app_meta_data=raw_app_meta_data||'{"pellucid_admin":true}' where id=$1`,[owner.uid])
 await assert.rejects(direct(list,user,cs.device),/admin required/)
 await assert.rejects(direct(list,owner,cs.device),/admin required/)
 await admin(open,403,other,cs.device);
 await admin(list,403,token,aa.device);
 await admin(open,401,desktopToken,login.device);
 await admin(list,403);
 assert.deepEqual(await admin(open),{id:owner.uid});
 assert.deepEqual(await admin(open),{id:owner.uid});
 await admin(open,401,browserToken,randomUUID());
 await admin(list,403,browserToken,login.device);
 await assert.rejects(call(owner.uid,owner.sid,{op:'register',device_id:consoleDevice,args:{label:'Console'}}),/console session/);
 await assert.rejects(call(owner.uid,owner.sid,{op:'access',device_id:consoleDevice,args:{}}),/console session/);
 const overview=await admin({action:'overview'});
 const members=await admin(list);
 assert.equal(overview.revision,0);
 assert.equal(overview.total,members.total);
 assert.equal(overview.plans.free+overview.plans.plus+overview.plans.pro,overview.total);
 assert.equal(overview.devices,members.users.reduce((count,u)=>count+u.devices,0));
 assert.equal(overview.days.length,14);
 assert.ok(overview.ownersWithData>0);
 assert.equal(overview.metrics.usage.bytes,(await report()).bytes);
 assert.equal(overview.metrics.days.at(-1).day,overview.metrics.usage.day);
 assert.equal(overview.metrics.rejections.cap,100);
 assert.ok(overview.metrics.rejections.paused>0);
 assert.equal(members.users.find(u=>u.email===aa.email).stored,current.bytes)
 assert.equal(members.usage.bytes,(await report()).bytes)
 const managerDevices=await admin({action:'devices',id:owner.uid});
 assert.deepEqual(managerDevices.devices.map(d=>d.id),[login.device]);
 const devices=await admin({action:'devices',id:user.uid});
 assert.deepEqual(devices.devices.map(d=>d.id),[cs.device]);
 assert.equal((await admin({...list,search:'OTHER@',filter:'pro'})).matched,1)
 assert.equal((await admin({...list,search:'%'})).matched,0)
 assert.equal((await admin({...list,page:1})).users.length,0)
 assert.doesNotMatch(JSON.stringify([overview,members,managerDevices,devices]),/avatar|bio|provider|document|token|session_id/)
 const change={action:'member',id:user.uid,revision:0,value:{paused:true,plan:'plus',until:'2099-10-01'}}
 await admin({...change,id:owner.uid},403)
 await admin({...change,value:{...change.value,pellucid_admin:true}},400)
 await assert.rejects(direct({...change,value:{...change.value,pellucid_admin:true}}),/invalid account/)
 await assert.rejects(direct({...change,value:{...change.value,until:'2011-01-01'}}),/invalid account/)
 assert.deepEqual(await admin(change),{revision:1})
 await admin(change,409)
 assert.equal((await admin({...list,filter:'paused'})).matched,1)
 assert.equal((await c.sync()).error,'paused')
 assert.equal((await c.status()).enabled,false)
 assert.equal((await put(other,cs.device,byte)).status,507)
 await admin({...change,revision:1,value:{...change.value,paused:false}})
 assert.equal((await c.enable()).enabled,true)
 const policy={action:'policy',revision:2,value:{free:1,plus:2,pro:4,files:false}}
 for(const bad of [{free:3},{pro:801},{free:0},{files:1},{admin:true}])
   await assert.rejects(direct({...policy,value:{...policy.value,...bad}}),/invalid limits/)
 await admin(policy)
 assert.equal((await put(token,aa.device,byte)).status,507)
 assert.equal((await profile(c,cs.profileSession)).quota.limit,2000000)
 await db.query(`update auth.users set raw_app_meta_data=raw_app_meta_data||'{"pellucid_until":"2020-06-01"}' where id=$1`,[user.uid])
 assert.equal((await profile(c,cs.profileSession)).quota.limit,1000000)
 await manage('pause')
 await admin({...policy,revision:3,value:{...policy.value,files:true}})
 assert.equal((await admin(list)).usage.enabled,false)
 assert.equal((await put(token,aa.device,byte)).status,507)
 await manage('resume')
 assert.equal((await put(other,cs.device,Buffer.alloc(1000001))).status,507)
 const revoke={action:'revoke',id:user.uid,device:cs.device,revision:4};
 await admin({...revoke,id:owner.uid,device:login.device},403);
 await admin({...revoke,revision:3},409);
 assert.deepEqual(await admin(revoke),{revision:5});
 await admin({...revoke,revision:5},409);
 assert.deepEqual((await admin({action:'devices',id:user.uid})).devices,[]);
 assert.equal((await put(other,cs.device,byte)).status,403);
 const history=await admin({action:'audit',includeDevices:true})
 assert.deepEqual(history.entries.map(e=>e.revision),[5,4,3,2,1])
 assert.equal(history.entries[4].target,user.email)
 assert.equal(history.entries[0].actor,owner.email)
 assert.deepEqual(history.entries[0].before,{device:cs.device,revoked:false});
 assert.deepEqual(history.entries[0].after,{device:cs.device,revoked:true});
 assert.deepEqual((await admin({action:'audit',includeDevices:true,beforeRevision:5})).entries.map(e=>e.revision),[4,3,2,1]);
 assert.deepEqual((await direct({action:'audit'})).entries.map(e=>e.revision),[4,3,2,1]);
 await db.query('update auth.users set raw_app_meta_data=raw_app_meta_data-\'pellucid_admin\' where id=$1',[owner.uid]);
 await assert.rejects(direct(list),/admin required/)
 await admin(list,403);
 await db.query(`update auth.users set raw_app_meta_data=raw_app_meta_data||'{"pellucid_admin":true}' where id=$1`,[owner.uid]);
 await db.query('delete from auth.sessions where id=$1',[owner.sid])
 await admin(list,401)
 assert.equal((await manager.status()).admin,true)
 assert.ok(await profile(manager,login.profileSession));
 await db.query('delete from auth.sessions where id=$1',[desktopOwner.sid]);
 await profile(manager,login.profileSession,undefined,401)
 await assert.rejects(call(owner.uid,owner.sid,{op:'changes',device_id:login.device,args:{cursor:0}}),/session expired/)
 await assert.rejects(db.transaction(async tx=>{await tx.exec('set local role anon');await tx.query("select public.pellucid_admin($1,'{}')",[randomUUID()])}),/permission denied/)
 await assert.rejects(db.transaction(async tx=>{await tx.exec('set local role anon');await tx.query('select public.pellucid_admin_console($1)',[randomUUID()])}),/permission denied/)
 console.log('PASS: independent admin session / overview / metrics / roles / device revoke / filtering / member suspension / plan expiry / ceilings / stale changes / audit')
 const writer=randomUUID(),reader=randomUUID();
 const edit=(hub,client,action='start')=>hub.req(path+'/note/edit',{client,action});
 assert.equal((await edit(a,writer)).state,'unavailable');
 for(const migration of ['005_beta_access','006_batch_read','007_text_budget','008_note_leases'])
   await db.exec(readFileSync(new URL('../../supabase/migrations/'+migration+'.sql',import.meta.url),'utf8'));
 leaseServer=true;
 assert.equal((await edit(a,writer,'status')).state,'ready');
 assert.equal((await edit(a,writer)).state,'editing');
 assert.equal((await edit(b,reader)).state,'busy');
 await b.req(path+'/note',{baseRevision:1,body:'blocked'},'PUT',423);
 await b.req(path,{noteTitle:'blocked'},'PUT',423);
 assert.equal((await b.req(path)).reading.noteRevision,1);
 await a.req(path+'/note',{client:writer,baseRevision:1,body:'hand-off'},'PUT');
 assert.equal((await edit(a,writer,'renew')).state,'editing');
 assert.equal((await edit(a,writer,'finish')).state,'ready');
 const next=await edit(b,reader);
 assert.equal(next.state,'editing');
 assert.equal(next.note.body,'hand-off');
 await a.req(path+'/note',{client:writer,baseRevision:2,body:'stale'},'PUT',423);
 await edit(b,reader,'finish');
 offlineDevices.add(bb.device);
 assert.equal((await edit(b,reader)).state,'offline');
 await b.req(path+'/note',{client:reader,baseRevision:next.note.revision,body:'B'},'PUT');
 assert.equal((await b.req(path)).reading.note,'B');
 assert.equal((await edit(a,writer)).state,'editing');
 await a.req(path+'/note',{client:writer,baseRevision:2,body:'A'},'PUT');
 offlineDevices.clear();
 assert.equal((await edit(b,reader)).state,'busy');
 await edit(a,writer,'finish');
 await a.sync()
 const conflict=(await b.sync()).conflicts[0];assert.ok(conflict);
 assert.equal((await b.req(path)).reading.note,'B');
 assert.equal((await edit(b,reader,'status')).state,'conflict');
 assert.equal((await edit(b,reader)).state,'conflict');
 await b.act('resolve',{...conflict,use:'cloud'})
 assert.equal((await edit(b,reader,'status')).state,'ready');
 assert.equal((await b.req(path)).reading.note,'A');
 const solo=await edit(a,writer);
 assert.equal(solo.state,'editing');
 offlineDevices.add(aa.device);
 assert.equal((await edit(a,writer,'renew')).state,'offline');
 await a.req(path+'/note',{client:writer,baseRevision:solo.note.revision,body:'offline-only'},'PUT');
 offlineDevices.clear();
 assert.equal((await edit(a,writer)).state,'editing');
 assert.equal((await edit(a,writer,'finish')).state,'ready');
 const handoff=await edit(b,reader);
 assert.equal(handoff.state,'editing');
 assert.equal(handoff.note.body,'offline-only');
 await edit(b,reader,'finish');
 console.log('PASS: two Hubs / exclusive editor / fresh hand-off / offline writing / conflicting versions preserved');
 await a.close()
 const a2=await device('a')
 assert.equal((await a2.status()).email,'test@example.org');
 await a2.act('revoke',{target:bb.device})
 await profile(b,bb.profileSession,undefined,401)
 await profile(b,bb.profileSession,{...mine,revision:2},401)
 assert.equal((await b.sync()).error,'login');
 await b.login('other@example.org');
 await profile(b,bb.profileSession,undefined,401)
 assert.equal((await b.status()).error,'binding')
 assert.equal(await b.act('enable',{files:false,merge:true},409),true)
 const start=await report()
 assert.deepEqual(await (await manage('probe')).json(),{ok:true})
 const end=await report()
 assert.deepEqual([end.bytes-start.bytes,end.writes-start.writes,end.reads-start.reads],[16,1,1])
 assert.equal(storage.get('_health/v1').toString(),'Pellucid R2 test')
 await assert.rejects(db.transaction(async tx=>{await tx.exec('set local role anon');await tx.query("select public.pellucid_sync('devices',$1,'{}')",[randomUUID()])}),/permission denied/)
 console.log('PASS: 3 Hubs / 2 owners / isolated Postgres / object worker / restore / revoke / conflict / anon')
}finally{
 await Promise.all(hubs.map(h=>h.close()))
 await db.close();
 rmSync(root,{recursive:true,force:true});
}
