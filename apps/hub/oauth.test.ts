import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HUB_URL } from '../../shared/protocol.ts';
import { createHub } from './server.ts';
import { cloudSession } from './sync/session.ts';
import type { OpenOAuth } from './sync/oauth.ts';

const env={
  PELLUCID_SUPABASE_URL:'https://project.supabase.co',PELLUCID_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
  PELLUCID_OAUTH_PROVIDERS:'google, github,google,unsupported',
};
const user={id:randomUUID(),email:'reader@example.org',email_confirmed_at:new Date().toISOString()};
const tokens={user,access_token:'access-secret',refresh_token:'refresh-secret',provider_token:'provider-secret',expires_in:3600};
const headers={host:new URL(HUB_URL).host,authorization:'Bearer pair','x-pellucid-settings-token':'desktop'};
const action={op:'oauth',provider:'google'};

function desktop(t:TestContext,cloudFetch:typeof fetch,providers=env.PELLUCID_OAUTH_PROVIDERS) {
  const dataDir=mkdtempSync(join(tmpdir(),'pellucid-oauth-'));
  const opened=Promise.withResolvers<Parameters<OpenOAuth>[0]>();
  const hub=createHub({dataDir,token:'pair',settingsToken:'desktop',env:{...env,PELLUCID_OAUTH_PROVIDERS:providers},
    cloudFetch,openOAuth:async request=>{opened.resolve(request);return true;}});
  const call=async (payload:object,desktop=true)=>await hub.inject({method:'POST',url:'/v1/cloud/action',payload,
    headers:{...headers,'x-pellucid-settings-token':desktop?'desktop':''}});
  t.after(async()=>{
    await call({op:'cancelOAuth'});
    await hub.close();
    rmSync(dataDir,{recursive:true,force:true});
  });
  return {call,opened:opened.promise,status:async()=>(await hub.inject({method:'GET',url:'/v1/cloud/status',headers})).json()};
}

test('OAuth uses a one-use loopback callback, Hub-only PKCE verifier and the existing device registration',async t=>{
  const code=randomUUID();
  const calls:string[]=[];
  let verifier='';
  const {call,opened,status}=desktop(t,async (url,init)=>{
    calls.push(String(url));
    assert.equal(init?.method,'POST');
    assert.equal(init.redirect,'error');
    assert.equal(init.cache,'no-store');
    const body=JSON.parse(String(init.body));
    if (calls.length===1) {
      verifier=body.code_verifier;
      assert.deepEqual(body,{auth_code:code,code_verifier:verifier});
      return Response.json(tokens);
    }
    assert.equal(body.op,'register');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+tokens.access_token);
    return Response.json([]);
  });
  assert.deepEqual((await status()).oauthProviders,['google','github']);
  assert.equal((await call(action,false)).statusCode,403);
  assert.equal((await call({...action,provider:'discord'})).statusCode,400);
  assert.equal((await call({...action,redirectTo:'https://elsewhere.invalid'})).statusCode,400);
  const result=call(action);
  const {provider,redirectTo,challenge}=await opened;
  assert.equal(provider,'google');
  assert.match(redirectTo,/^http:\/\/127\.0\.0\.1:\d+\/pellucid\/oauth\/[a-f0-9]{48}$/);
  const pending=await status();
  assert.equal(pending.oauthPending,'google');
  assert.ok(!JSON.stringify(pending).includes(redirectTo));
  assert.equal((await call(action)).statusCode,409);
  const callback=redirectTo+'?code='+code;
  assert.equal((await fetch(redirectTo+'0?code='+code)).status,404);
  assert.equal((await fetch(callback,{method:'POST'})).status,404);
  const wrongHost=await new Promise<number|undefined>((resolve,reject)=>{
    get(callback,{headers:{Host:'example.org'}},response=>{response.resume();resolve(response.statusCode);}).on('error',reject);
  });
  assert.equal(wrongHost,404);
  assert.equal((await fetch(callback+'&code='+code)).status,400);
  assert.equal((await fetch(callback+'&error=access_denied')).status,400);
  assert.deepEqual(calls,[]);
  const response=await fetch(callback);
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(response.headers.get('referrer-policy'),'no-referrer');
  assert.match(response.headers.get('content-type')!,/^text\/html/);
  const page=await response.text();
  assert.match(page,/<html lang="zh-CN">/);
  assert.match(page,/<h1>已登录 Pellucid<\/h1>/);
  assert.match(page,/history\.replaceState/);
  assert.match(page,/data:image\/svg\+xml;base64,/);
  const policy=response.headers.get('content-security-policy')!;
  assert.match(policy,/default-src 'none'/);
  assert.match(policy,/frame-ancestors 'none'/);
  for (const [,nonce] of page.matchAll(/<(?:script|style) nonce="([^"]+)"/g)) assert.ok(policy.includes("'nonce-"+nonce+"'"));
  for (const secret of [code,verifier,user.email,tokens.access_token,tokens.refresh_token,tokens.provider_token]) {
    assert.ok(!page.includes(secret));
  }
  const login=await result;
  assert.equal(login.statusCode,200);
  assert.equal(login.json().email,user.email);
  assert.equal(login.json().oauthPending,undefined);
  assert.equal(login.json().enabled,false);
  assert.match(verifier,/^[A-Za-z0-9_-]{43}$/);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'),challenge);
  for (const secret of [code,challenge,verifier,redirectTo,tokens.access_token,tokens.refresh_token,tokens.provider_token]) {
    assert.ok(!login.body.includes(secret));
  }
  await assert.rejects(fetch(callback));
  assert.deepEqual(calls,[env.PELLUCID_SUPABASE_URL+'/auth/v1/token?grant_type=pkce',
    env.PELLUCID_SUPABASE_URL+'/rest/v1/rpc/pellucid_sync']);
});

test('the English browser page waits for device registration and never claims success if it fails',async t=>{
  const ready=Promise.withResolvers<void>();
  const finish=Promise.withResolvers<Response>();
  const {call,opened,status}=desktop(t,async url=>{
    if (String(url).includes('/token?')) return Response.json(tokens);
    if (String(url).includes('/logout?')) return new Response(null,{status:204});
    ready.resolve();
    return finish.promise;
  });
  const login=call({...action,provider:'github',locale:'en'});
  const {redirectTo}=await opened;
  const response=await fetch(redirectTo+'?code='+randomUUID());
  const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let page='';
  while (!page.includes('Signing in to Pellucid')) {
    const part=await reader.read();
    assert.equal(part.done,false);
    page+=part.value;
  }
  await ready.promise;
  assert.match(page,/<html lang="en">/);
  assert.doesNotMatch(page,/Signed in to Pellucid/);
  finish.resolve(Response.json({message:'private server error'},{status:500}));
  for (;;) {
    const part=await reader.read();
    if (part.done) break;
    page+=part.value;
  }
  assert.match(page,/<h1>Sign-in incomplete<\/h1>/);
  assert.doesNotMatch(page,/Signed in to Pellucid|private server error|已登录/);
  assert.notEqual((await login).statusCode,200);
  assert.equal((await status()).email,undefined);
});

test('denied consent uses the cancellation page without reflecting query values',async t=>{
  const {call,opened}=desktop(t,async()=>assert.fail('no exchange for a refusal'));
  const login=call({...action,locale:'en'});
  const {redirectTo}=await opened;
  const response=await fetch(redirectTo+'?error=access_denied&error_description='+encodeURIComponent('<svg onload="private-data">'));
  const page=await response.text();
  assert.match(page,/<h1>Sign-in canceled<\/h1>/);
  assert.doesNotMatch(page,/private-data|Signed in to Pellucid/);
  assert.equal((await login).json().signInError,'oauthCancelled');
});

test('only enabled desktop providers can start, and cancelling closes the loopback even while busy',async t=>{
  const {call,opened,status}=desktop(t,async()=>assert.fail('unexpected token exchange'),'github');
  assert.deepEqual((await status()).oauthProviders,['github']);
  assert.equal((await call(action)).statusCode,403);
  const result=call({...action,provider:'github'});
  const {provider,redirectTo}=await opened;
  assert.equal(provider,'github');
  assert.equal((await call({op:'cancelOAuth'},false)).statusCode,403);
  assert.equal((await status()).oauthPending,'github');
  assert.equal((await call({op:'cancelOAuth'})).statusCode,200);
  assert.equal((await result).json().signInError,'oauthCancelled');
  await assert.rejects(fetch(redirectTo+'?code='+randomUUID()));
  assert.equal((await status()).email,undefined);
  assert.deepEqual(cloudSession({...env,PELLUCID_OAUTH_PROVIDERS:''},'test',fetch,undefined,async()=>true).oauthProviders,[]);
});

test('invite refusals from OAuth and email reach the same sign-in error without echoing upstream details',async t=>{
  const {call,opened}=desktop(t,async()=>Response.json({msg:'beta_invite_required',debug:'private'},{status:403}));
  const result=call(action);
  const {redirectTo}=await opened;
  const page=await (await fetch(redirectTo+'?error=access_denied&error_description=beta_invite_required')).text();
  assert.match(page,/<h1>需要内测邀请<\/h1>/);
  assert.doesNotMatch(page,/beta_invite_required|已登录 Pellucid/);
  for (const response of [await result,await call({op:'signup',email:user.email,password:'private-abc123'}),await call({op:'send',email:user.email})]) {
    assert.equal(response.statusCode,403);
    assert.equal(response.json().signInError,'invite');
    assert.ok(!response.body.includes('private'));
  }
});

test('launch failure and cancelled exchanges never save a late refresh token',async()=>{
  const started=Promise.withResolvers<void>();
  const response=Promise.withResolvers<Response>();
  const saved:string[]=[];
  let launches=0;
  const session=cloudSession(env,'test',async()=>{started.resolve();return response.promise;},
    async (_,token)=>{if (token) saved.push(token);return null;},async ({redirectTo})=>{
      if (!launches++) return false;
      await fetch(redirectTo+'?code='+randomUUID());
      return true;
    });
  await assert.rejects(session.oauth('github'),{reason:'oauthFailed'});
  const pending=session.oauth('github');
  await Promise.race([started.promise,pending]);
  session.cancelOAuth();
  response.resolve(Response.json(tokens));
  await assert.rejects(pending,{reason:'oauthCancelled'});
  assert.deepEqual(saved,[]);
  assert.equal(session.email,undefined);
  session.close();
});

test('a provider must return a confirmed email and only a Supabase refresh token is persisted',async()=>{
  const saved:string[]=[];
  const redirects=new Set<string>();
  let exchanges=0,revocations=0;
  const session=cloudSession(env,'test',async(url,init)=>{
    if (String(url).endsWith('/logout?scope=local')) {
      assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+tokens.access_token);
      revocations++;
      return new Response(null,{status:204});
    }
    return Response.json(exchanges++===0 ? {...tokens,user:{...user,email_confirmed_at:null}} : tokens);
  },async(_,token)=>{if (token) saved.push(token);return null;},async({redirectTo})=>{
    redirects.add(new URL(redirectTo).pathname);
    await fetch(redirectTo+'?code='+randomUUID());
    return true;
  });
  await assert.rejects(session.oauth('google'),{reason:'oauthFailed'});
  assert.equal(revocations,1);
  assert.equal(session.email,undefined);
  assert.deepEqual(saved,[]);
  await session.oauth('github');
  assert.equal(session.email,user.email);
  assert.deepEqual(saved,[tokens.refresh_token]);
  assert.equal(redirects.size,2);
  session.close();
});

test('timeout and Hub shutdown discard pending sign-ins',async t=>{
  const timeout=AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',(ms:number)=>timeout(ms===180000?30:ms));
  const session=cloudSession(env,'test',async()=>assert.fail('unexpected token exchange'),undefined,async()=>true);
  await assert.rejects(session.oauth('google'),{reason:'oauthTimeout'});
  const second=session.oauth('github');
  session.close();
  await assert.rejects(second,{reason:'oauthCancelled'});
  assert.equal(session.oauthPending,undefined);
});

test('new mail replaces only the previous attempt and expiry closes the listener',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const lifetime=new AbortController();
  const timeout=AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',(ms:number)=>ms===45*60_000?lifetime.signal:timeout(ms));
  const redirects:string[]=[];
  const session=cloudSession(env,randomUUID(),async url=>{
    redirects.push(new URL(String(url)).searchParams.get('redirect_to')!);
    return Response.json({});
  },undefined,async()=>true);
  t.after(()=>session.close());
  await session.send(user.email,'en');
  const first=session.mail!.attempt;
  t.mock.timers.tick(61_000);
  await session.send(user.email,'zh');
  const next=session.mail!.attempt;
  assert.notEqual(first,next);
  session.stopMail(first);
  assert.deepEqual(session.mail,{attempt:next,state:'waiting'});
  await assert.rejects(fetch(redirects[0]+'?code='+randomUUID()));
  lifetime.abort();
  assert.equal(session.mail?.state,'expired');
  await assert.rejects(fetch(redirects[1]+'?code='+randomUUID()));
  await assert.rejects(session.finishEmail(next,async()=>assert.fail()),{reason:'mailCallback'});
  assert.equal(redirects.length,2);
});

const member={...user,identities:[{provider:'github',user_id:user.id}],app_metadata:{pellucid_plan:'pro',pellucid_admin:true}};
const google={provider:'google',user_id:user.id,identity_data:{email:'different@example.net'}};
const linked={...member,identities:[...member.identities,google]};
const login={op:'verify',email:user.email,code:'123456'};
const link={op:'linkOAuth',provider:'google',locale:'en'};

test('after linking, direct Google and GitHub logins resolve to the original library and admin membership',async t=>{
  const saved:string[]=[];
  const opened:string[]=[];
  const session=cloudSession({...env,PELLUCID_R2_WORKER_URL:'https://files.example.org'},randomUUID(),async url=>{
    const endpoint=new URL(String(url));
    if (endpoint.pathname==='/auth/v1/logout') return new Response(null,{status:204});
    if (endpoint.pathname==='/auth/v1/verify') return Response.json({...tokens,user:member});
    assert.equal(endpoint.search,'?grant_type=pkce');
    return Response.json({...tokens,user:linked});
  },async(_,token)=>{if (token) saved.push(token);return null;},async request=>{
    assert.equal(request.flow,undefined);
    opened.push(request.provider);
    await fetch(request.redirectTo+'?code='+randomUUID());
    return true;
  });
  t.after(()=>session.close());
  await session.verify(user.email,'123456');
  const account=session.account;
  for (const provider of ['google','github'] as const) {
    await session.logout();
    await session.oauth(provider);
    assert.equal(session.account,account);
    assert.equal(session.email,user.email);
    assert.equal(session.plan,'pro');
    assert.equal(session.admin,true);
    assert.deepEqual(session.linkedProviders,['google','github']);
  }
  assert.deepEqual(opened,['google','github']);
  assert.deepEqual(saved,Array(3).fill(tokens.refresh_token));
});

function linkProject(after:typeof member, options:{disabled?:boolean;revoked?:boolean}={}) {
  const calls:string[]=[];
  let authorization:URLSearchParams|undefined;
  const request:typeof fetch=async (url,init)=>{
    const {pathname,searchParams}=new URL(String(url));
    calls.push(pathname);
    if (pathname==='/auth/v1/verify') return Response.json({...tokens,user:member});
    assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+tokens.access_token);
    assert.equal(init?.redirect,'error');
    assert.equal(init.cache,'no-store');
    if (pathname==='/rest/v1/rpc/pellucid_sync') {
      const {op}=JSON.parse(String(init.body));
      if (op==='register') return Response.json([]);
      assert.equal(op,'access');
      return Response.json({id:options.revoked?randomUUID():member.id});
    }
    assert.equal(init.method,'GET');
    assert.equal(init.body,undefined);
    if (pathname==='/auth/v1/user') return Response.json(authorization ? after : member);
    assert.equal(pathname,'/auth/v1/user/identities/authorize');
    authorization=searchParams;
    if (options.disabled) return Response.json({error_code:'manual_linking_disabled'},{status:403});
    return Response.json({url:'https://accounts.google.com/o/oauth2/v2/auth?state=test-state'});
  };
  return {request,calls,params:()=>authorization};
}

test('link a different Google email while keeping the original user, device, plan and session',async t=>{
  const project=linkProject(linked);
  const {call,status,opened}=desktop(t,project.request);
  assert.equal((await call({...link,session:randomUUID()})).statusCode,401);
  const before=(await call(login)).json();
  assert.deepEqual(before.linkedProviders,['github']);
  const command={...link,session:before.authSession};
  assert.equal((await call(command,false)).statusCode,403);
  assert.equal((await call({...command,session:randomUUID()})).statusCode,409);
  assert.equal((await call({...command,linkURL:'https://example.org'})).statusCode,400);
  assert.equal((await call(action)).statusCode,409);
  const pending=call(command);
  const request=await opened;
  assert.equal(request.flow,'link');
  assert.match(request.linkURL,/^https:\/\/accounts.google.com\//);
  assert.deepEqual(Object.fromEntries(project.params()!),{
    provider:'google',code_challenge:request.challenge,code_challenge_method:'s256',
    redirect_to:request.redirectTo,skip_http_redirect:'true',prompt:'select_account',
  });
  assert.equal((await status()).oauthPending,'google');
  assert.equal((await call(command)).statusCode,409);
  const code=randomUUID();
  const page=await (await fetch(request.redirectTo+'?code='+code)).text();
  assert.match(page,/<h1>Linked to Pellucid<\/h1>/);
  const result=await pending;
  assert.equal(result.statusCode,200);
  const next=result.json();
  assert.deepEqual(next,{...before,linkedProviders:['google','github'],identities:next.identities});
  assert.deepEqual(next.identities.map((i:{provider:string})=>i.provider),['github','google']);
  assert.equal(next.identities[1].emailHint,'di…nt@example.net');
  assert.equal(next.identities[1].removable,false);
  assert.equal(next.plan,'pro');
  for (const secret of [code,request.challenge,request.linkURL,google.identity_data.email,tokens.access_token,tokens.refresh_token]) {
    assert.ok(!page.includes(secret) && !result.body.includes(secret));
  }
  assert.equal((await call(command)).statusCode,200);
  assert.equal(project.calls.filter(path=>path.endsWith('/authorize')).length,1);
  assert.ok(!project.calls.some(path=>path.includes('/token') || path.includes('/logout')));
});

test('disabled linking, revoked devices, missing identities and wrong users cannot change the session',async t=>{
  for (const [mode,after,expected] of [
    ['disabled',member,'linkingDisabled'],['revoked',member,'session'],['missing',member,'linkFailed'],
    ['wrong user',{...linked,id:randomUUID()},'linkFailed'],
    ['foreign identity',{...linked,identities:[{...google,user_id:randomUUID()}]},'linkFailed'],
  ] satisfies [string,typeof member,string][]) await t.test(mode,async t=>{
    const project=linkProject(after,{disabled:mode==='disabled',revoked:mode==='revoked'});
    const {call,status,opened}=desktop(t,project.request);
    const before=(await call(login)).json();
    const pending=call({...link,session:before.authSession});
    if (expected==='linkFailed') {
      const {redirectTo}=await opened;
      const page=await (await fetch(redirectTo+'?code='+randomUUID())).text();
      assert.match(page,/Link not confirmed/);
      assert.doesNotMatch(page,/Linked to Pellucid/);
    }
    assert.equal((await pending).json().signInError,expected);
    assert.deepEqual(await status(),before);
    if (mode==='revoked') assert.equal(project.params(),undefined);
  });
});

test('restoring or refreshing an old session does not authorize sign-in method changes',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let reads=0;
  const request:typeof fetch=async url=>{
    reads++;
    assert.equal(new URL(String(url)).pathname,'/auth/v1/token');
    return Response.json(tokens);
  };
  for (const restored of [true,false]) {
    const session=cloudSession(env,randomUUID(),request,async()=>tokens.refresh_token,async()=>false);
    t.after(()=>session.close());
    if (restored) await session.restore();
    else {
      await session.password(user.email,'test-example-357');
      assert.equal(session.recentLogin,true);
      t.mock.timers.tick(16*60_000);
    }
    assert.equal(session.recentLogin,false);
    const id=session.authSession!;
    const recent={reason:'recentLogin'};
    await assert.rejects(session.linkOAuth(id,'google'),recent);
    await assert.rejects(session.unlinkOAuth(id,'github','key'),recent);
    await assert.rejects(session.setPassword(id,'test-example-456'),recent);
    await assert.rejects(session.reauthenticate(id),recent);
    assert.equal(session.email,user.email);
  }
  assert.equal(reads,2);
});

for (const op of ['send','signup']) test(op+' returns only a local attempt id and completes in the originating desktop form',async t=>{
  const code=randomUUID();
  let redirect='',challenge='',verifier='';
  const calls:string[]=[];
  const {call,status}=desktop(t,async (url,init)=>{
    const path=new URL(String(url));
    calls.push(path.pathname);
    const body=JSON.parse(String(init?.body));
    if (path.pathname==='/auth/v1/'+(op==='send'?'otp':'signup')) {
      redirect=path.searchParams.get('redirect_to')!;
      challenge=body.code_challenge;
      assert.match(redirect,/^http:\/\/127\.0\.0\.1:\d+\/pellucid\/oauth\/[a-f0-9]{48}$/);
      assert.equal(body.code_challenge_method,'s256');
      assert.equal(body.email,user.email);
      if (op==='send') assert.equal(body.create_user,false);
      else assert.equal(body.password,'test-example-357');
      return Response.json(op==='send'?{}:user);
    }
    if (path.pathname==='/auth/v1/token') {
      assert.equal(path.search,'?grant_type=pkce');
      verifier=body.code_verifier;
      assert.equal(body.auth_code,code);
      assert.equal(createHash('sha256').update(verifier).digest('base64url'),challenge);
      return Response.json(tokens);
    }
    assert.equal(body.op,'register');
    return Response.json([]);
  });
  const payload={op,email:user.email,callbackLocale:'en',...(op==='signup' && {password:'test-example-357'})};
  assert.equal((await call({...payload,redirect_to:'https://invalid.example'})).statusCode,400);
  assert.equal((await call(payload,false)).statusCode,403);
  assert.equal((await call({op:'send',email:user.email,existingOnly:false})).statusCode,400);
  const request=await call(payload);
  assert.equal(request.statusCode,200);
  assert.equal(request.headers['cache-control'],'no-store');
  const {attempt}=request.json().mail;
  assert.deepEqual(request.json().mail,{attempt,state:'waiting'});
  assert.equal((await call(payload)).statusCode,429);
  assert.equal((await call({op:'finishEmail',attempt})).statusCode,409);
  await call({op:'cancelEmail',attempt:randomUUID()});
  assert.equal((await fetch(redirect+'?code='+code+'&code='+code)).status,400);
  const browser=await fetch(redirect+'?code='+code,{signal:AbortSignal.timeout(5000)});
  const pending=await status();
  assert.deepEqual(pending.mail,{attempt,state:'ready'});
  assert.equal(pending.email,undefined);
  assert.equal((await call({op:'finishEmail',attempt:randomUUID()})).statusCode,409);
  assert.equal((await call({op:'finishEmail',attempt},false)).statusCode,403);
  assert.equal(calls.length,1);
  const success=await call({op:'finishEmail',attempt});
  assert.equal(success.statusCode,200);
  assert.equal(success.json().email,user.email);
  assert.equal(success.json().mail,undefined);
  assert.equal(success.json().enabled,false);
  const page=await browser.text();
  assert.match(page,/<h1>Signed in to Pellucid<\/h1>/);
  assert.ok(!page.includes(user.email) && !request.body.includes(user.email));
  for (const secret of [redirect,challenge,verifier,code,tokens.access_token,tokens.refresh_token,'test-example-357']) {
    assert.ok(!(request.body+JSON.stringify(pending)+success.body+page).includes(secret));
  }
  assert.equal((await call({op:'finishEmail',attempt})).statusCode,409);
  await assert.rejects(fetch(redirect+'?code='+code));
  assert.equal(calls.length,3);
});

for (const mode of ['cancel','mismatch','unconfirmed','register failed','manual','expired']) {
  test('email callback handles '+mode+' without switching accounts or retaining a stale listener',async t=>{
    let redirect='',exchanges=0,registered=0;
    const token='pkce_'+'a'.repeat(48);
    const {call,status}=desktop(t,async (url,init)=>{
      const path=new URL(String(url));
      if (path.pathname==='/auth/v1/otp') {
        redirect=path.searchParams.get('redirect_to')!;
        return Response.json({});
      }
      if (path.pathname==='/auth/v1/logout') return new Response(null,{status:204});
      if (path.pathname==='/auth/v1/verify') {
        assert.deepEqual(JSON.parse(String(init?.body)),{type:'email',token_hash:token});
        return Response.json(tokens);
      }
      if (path.pathname==='/auth/v1/token') {
        exchanges++;
        if (mode==='expired') return Response.json({error_code:'otp_expired'},{status:400});
        const returned=mode==='mismatch'?{...user,email:'someone@example.org'}:
          mode==='unconfirmed'?{...user,email_confirmed_at:null}:user;
        return Response.json({...tokens,user:returned});
      }
      registered++;
      return mode==='register failed'?Response.json({message:'private'},{status:500}):Response.json([]);
    });
    const {attempt}=(await call({op:'send',email:user.email,callbackLocale:'zh'})).json().mail;
    const callback=redirect+'?code='+randomUUID();
    if (mode==='manual') {
      const code=env.PELLUCID_SUPABASE_URL+'/auth/v1/verify?type=magiclink&token='+token+'&redirect_to=https://ignored.invalid';
      assert.equal((await call({op:'verify',email:user.email,code})).statusCode,200);
    } else {
      const browser=await fetch(callback,{signal:AbortSignal.timeout(5000)});
      if (mode==='cancel') await call({op:'cancelEmail',attempt});
      assert.notEqual((await call({op:'finishEmail',attempt})).statusCode,200);
      assert.doesNotMatch(await browser.text(),/已登录 Pellucid|private|someone@example/);
    }
    assert.equal(exchanges,mode==='cancel'||mode==='manual'?0:1);
    assert.equal(registered,mode==='manual'||mode==='register failed'?1:0);
    const final=await status();
    assert.equal(final.email,mode==='manual'?user.email:undefined);
    assert.equal(final.mail,undefined);
    await assert.rejects(fetch(callback));
  });
}

test('disconnecting a second identity checks device, account, provider and a fresh identity snapshot',async t=>{
  const primary={provider:'email',user_id:user.id,identity_id:randomUUID(),identity_data:{email:user.email,email_verified:true}};
  const other={...google,identity_id:randomUUID(),id:'provider-subject',identity_data:{...google.identity_data,email_verified:true}};
  for (const mode of ['ok','stale','last','unverified','different primary','disabled','revoked','unconfirmed','wrong account','restored']) {
    await t.test(mode,async t=>{
      let deleted=0;
      const owner={...member,identities:[primary,other]};
      const mock:typeof fetch=async (url,init)=>{
        const path=new URL(String(url)).pathname;
        if (path==='/auth/v1/verify' || path==='/auth/v1/token') return Response.json({...tokens,user:owner});
        assert.equal(new Headers(init?.headers).get('authorization'),'Bearer '+tokens.access_token);
        if (path==='/rest/v1/rpc/pellucid_sync') return Response.json({id:mode==='revoked'?randomUUID():user.id});
        if (path==='/auth/v1/user') {
          if (mode==='wrong account') return Response.json({...owner,id:randomUUID()});
          if (mode==='last') return Response.json({...owner,identities:[other]});
          if (mode==='stale') return Response.json({...owner,identities:[primary,{...other,identity_id:randomUUID()}]});
          if (mode==='unverified' || mode==='different primary') return Response.json({...owner,identities:[other,
            {...primary,identity_data:{email:mode==='unverified'?user.email:'other@example.org',email_verified:mode!=='unverified'}}]});
          return Response.json(deleted && mode==='ok' ? {...owner,identities:[primary]} : owner);
        }
        assert.equal(init?.method,'DELETE');
        assert.equal(init?.body,undefined);
        assert.equal(path,'/auth/v1/user/identities/'+other.identity_id);
        deleted++;
        if (mode==='disabled') return Response.json({error_code:'manual_linking_disabled'},{status:403});
        return new Response(null,{status:204});
      };
      const session=cloudSession(env,randomUUID(),mock,async()=>tokens.refresh_token,async()=>true);
      t.after(()=>session.close());
      if(mode==='restored') await session.restore();
      else await session.verify(user.email,'123456');
      const method=session.identities![0];
      const original=session.authSession!;
      assert.equal(method.removable,true);
      assert.ok(!JSON.stringify(method).includes(other.identity_id));
      await assert.rejects(session.unlinkOAuth(randomUUID(),'google',method.key),{reason:'session'});
      const attempt=session.unlinkOAuth(original,'google',method.key);
      if(mode==='ok') {
        await attempt;
        assert.deepEqual(session.identities,[]);
        assert.equal(session.plan,'pro');
      } else await assert.rejects(attempt,{reason:mode==='revoked'?'session':mode==='restored'?'recentLogin':
          mode==='wrong account'?'linkFailed':mode==='disabled'?'linkingDisabled':
          ['last','unverified','different primary'].includes(mode)?'keepLogin':'unlinkFailed'});
      assert.equal(deleted,['ok','disabled','unconfirmed'].includes(mode)?1:0);
      assert.equal(session.authSession,original);
      assert.equal(session.email,user.email);
    });
  }
});

test('existing-account email sign-in disables registration and stale session commands cannot change sync',async t=>{
  const {call,status}=desktop(t,async(url,init)=>{
    const path=new URL(String(url)).pathname;
    if(path==='/auth/v1/otp'){
      assert.deepEqual(JSON.parse(String(init?.body)),{email:user.email,create_user:false});
      return Response.json({});
    }
    if(path==='/auth/v1/verify')return Response.json({...tokens,user:member});
    assert.equal(path,'/rest/v1/rpc/pellucid_sync');
    return Response.json([]);
  });
  assert.equal((await call({op:'send',email:user.email,existingOnly:true})).statusCode,200);
  const before=(await call(login)).json();
  for(const op of ['logout','enable','sync','pause','refreshIdentities']) {
    const result=await call({op,session:randomUUID(),...(op==='enable' && {merge:true,files:false})});
    assert.equal(result.statusCode,409);
  }
  assert.deepEqual(await status(),before);
});

test('link cancellation and identity conflicts retain the original account and never echo provider errors',async t=>{
  for (const mode of ['cancel','denied','taken']) await t.test(mode,async t=>{
    const {call,status,opened}=desktop(t,linkProject(member).request);
    const before=(await call(login)).json();
    const pending=call({...link,session:before.authSession});
    const {redirectTo}=await opened;
    if (mode==='cancel') {
      await call({op:'cancelOAuth'});
      await assert.rejects(fetch(redirectTo+'?code='+randomUUID()));
    } else {
      const error=mode==='taken'?'&error_code=identity_already_exists':'';
      const page=await (await fetch(redirectTo+'?error=access_denied&error_description=private'+error)).text();
      assert.match(page,mode==='taken'?/Already linked/:/Linking canceled/);
      assert.doesNotMatch(page,/private|Linked to Pellucid/);
    }
    assert.equal((await pending).json().signInError,mode==='taken'?'identityTaken':'oauthCancelled');
    assert.deepEqual(await status(),before);
  });
});
