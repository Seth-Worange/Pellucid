import assert from 'node:assert/strict';
import { test } from 'node:test';
import { oauthURL } from '../electron/oauth.mjs';

test('linking opens only a matching identity provider with basic scopes and the project callback',()=>{
  const project='https://project.supabase.co';
  const redirectTo='http://127.0.0.1:53145/pellucid/oauth/'+'b'.repeat(48);
  for (const [provider,endpoint,scope] of [
    ['google','https://accounts.google.com/o/oauth2/v2/auth','openid email profile'],
    ['github','https://github.com/login/oauth/authorize','user:email'],
  ]) {
    const params=new URLSearchParams({client_id:'client',redirect_uri:project+'/auth/v1/callback',state:'state',
      scope,response_type:'code',redirect_to:redirectTo,skip_http_redirect:'true'});
    const linkURL=endpoint+'?'+params;
    const request={provider,challenge:'A'.repeat(43),redirectTo,flow:'link',linkURL};
    const target=new URL(oauthURL(project,request));
    assert.equal(target.origin+target.pathname,endpoint);
    assert.deepEqual(Object.fromEntries(target.searchParams),{client_id:'client',state:'state',redirect_uri:project+'/auth/v1/callback',
      response_type:'code',scope,prompt:'select_account'});
    for (const invalid of [undefined,linkURL+'#secret',linkURL+'&scope=repo',linkURL+'&state=other',
      linkURL.replace('https://','https://user@'),linkURL.replace('https://','http://'),
      linkURL.replace('project.supabase.co','other.supabase.co'),linkURL.replace(endpoint,'https://untrusted.example'),
      linkURL.replace(endpoint,endpoint+'/other'),linkURL.replace(/scope=[^&]+/,'scope=repo')]) {
      assert.equal(oauthURL(project,{...request,linkURL:invalid}),undefined);
    }
    assert.equal(oauthURL(project,{...request,flow:'login'}),undefined);
    assert.equal(oauthURL(project,{...request,provider:provider==='google'?'github':'google'}),undefined);
  }
});

test('OAuth IPC only opens the configured HTTPS project with a loopback redirect and S256 challenge',()=>{
  const project='https://project.supabase.co';
  const redirectTo='http://127.0.0.1:53145/pellucid/oauth/'+'b'.repeat(48);
  const request={provider:'github',challenge:'A'.repeat(43),redirectTo};
  const destination=new URL(oauthURL(project,request));
  assert.equal(destination.origin,project);
  assert.equal(destination.pathname,'/auth/v1/authorize');
  assert.deepEqual(Object.fromEntries(destination.searchParams),{
    provider:'github',redirect_to:redirectTo,code_challenge:request.challenge,code_challenge_method:'s256',prompt:'select_account',
  });
  for (const invalid of [undefined,'file:///x','http://local','https://user@project.co/',project+'/other',project+'?redirect_to=bad']) {
    assert.equal(oauthURL(invalid,request),undefined);
  }
  for (const invalid of [{provider:'google&redirect_to=bad'},{challenge:'a'},{redirectTo:redirectTo+'?code=bad'},
    {redirectTo:redirectTo.replace('127.0.0.1','example.org')},{redirectTo:redirectTo.replace('53145','53145@evil.example')}]) {
    assert.equal(oauthURL(project,{...request,...invalid}),undefined);
  }
});
