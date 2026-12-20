import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { cloudSession } from './sync/session.ts';

async function signedIn(t:TestContext) {
  const device=randomUUID();
  const user={id:randomUUID(),email:'reader@example.org'};
  const env={PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test'};
  const responses:Response[]=[];
  const calls:{path:string;body:unknown}[]=[];
  const session=cloudSession(env,device,async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if (path==='/auth/v1/verify') return Response.json({user,access_token:'test',refresh_token:'refresh',expires_in:3600});
    if (path==='/auth/v1/logout') return new Response(null,{status:204});
    assert.equal(init?.method,'POST');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer test');
    assert.equal(init.redirect,'error');
    calls.push({path,body:JSON.parse(String(init.body))});
    return responses.shift() ?? assert.fail('unexpected RPC');
  });
  t.after(()=>session.close());
  await session.verify(user.email,'123456');
  return {session,device,calls,responses};
}

test('batch reads and the text meter use dedicated device-scoped RPCs',async t=>{
  const {session,device,calls,responses}=await signedIn(t);
  const keys=[randomUUID(),randomUUID()];
  const rows=keys.map(key=>({key,body:{},rev:1}));
  const usage={used:3,limit:10};
  responses.push(Response.json(rows),Response.json(usage));
  assert.deepEqual(await session.rpc('read_many',{keys}),rows);
  assert.deepEqual(await session.rpc('text_usage'),usage);
  assert.deepEqual(calls,[
    {path:'/rest/v1/rpc/pellucid_read_many',body:{device_id:device,keys}},
    {path:'/rest/v1/rpc/pellucid_text_usage',body:{device_id:device}},
  ]);
  const missing=()=>Response.json({code:'PGRST202'},{status:404});
  responses.push(missing(),missing());
  assert.equal(await session.rpc('text_usage'),null);
  await assert.rejects(session.rpc('changes'),{status:502});
});

test('document errors are isolated from text storage and daily transfer quotas',async t=>{
  const {session,responses}=await signedIn(t);
  for (const [status,message,expected] of [[413,'',413],[400,'document too large',413],
    [400,'invalid document parts',422],[507,'pellucid_text_quota',507]] as const) {
    responses.push(Response.json({message},{status}));
    await assert.rejects(session.rpc('push'),{status:expected});
    assert.equal(session.syncRetryAt,undefined);
  }
  responses.push(Response.json({message:'pellucid_transfer_quota'},{status:429}));
  const reset=new Date().setUTCHours(24,0,0,0);
  await assert.rejects(session.rpc('changes'),{status:429});
  assert.equal(session.syncRetryAt,reset);
  await session.logout();
  assert.equal(session.syncRetryAt,undefined);
});

test('ordinary RPC throttling respects Retry-After without blocking email sign-in',async t=>{
  const {session,responses}=await signedIn(t);
  const before=Date.now();
  responses.push(Response.json({},{status:429,headers:{'Retry-After':'90'}}));
  await assert.rejects(session.rpc('changes'),{status:429});
  assert.ok(session.syncRetryAt && session.syncRetryAt>=before+90000 && session.syncRetryAt<=Date.now()+90000);
  assert.equal(session.retryAt.password,undefined);
});
