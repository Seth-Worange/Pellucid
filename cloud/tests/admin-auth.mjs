// Use node --experimental-transform-types --test cloud/tests/admin-auth.mjs.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {signIn,sendLink,verification} from '../../apps/admin/src/client.ts';

const project='https://demo.supabase.co';
const email='member@example.org';
const hash='v'.repeat(64);
const validLink=project+'/auth/v1/verify?type=magiclink&token='+hash;

test('login accepts codes or one unambiguous link from the configured project',()=>{
  assert.deepEqual(verification(project,email,'012345'),{type:'email',email,token:'012345'});
  assert.deepEqual(verification(project,email,validLink),{type:'email',token_hash:hash});
  for(const value of [validLink+'&token='+hash,validLink+'#extra',validLink.replace('demo','external'),
     validLink.replace('magiclink','recovery'),validLink.replace('https:','http:'),'12345']){
    assert.throws(()=>verification(project,email,value),{status:422});
  }
});

test('email sign-in never signs up, does not carry desktop identity and signs out this session only',async t=>{
  const id=randomUUID();
  const key='sb_publishable_unit';
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    assert.equal(init.credentials,'omit');
    assert.equal(init.redirect,'error');
    const body=init.body?JSON.parse(init.body):null;
    calls.push(url);
    if(url==='/console/config')return Response.json({project,key});
    if(url==='/admin'){
      assert.equal(init.headers.Authorization,'Bearer fixture');
      assert.deepEqual(body,{action:'open'});
      assert.ok(init.headers['X-Pellucid-Device']);
      return Response.json({id});
    }
    assert.equal(init.headers.apikey,key);
    if(url===project+'/auth/v1/otp'){
      assert.deepEqual(body,{email,create_user:false});
      return Response.json({});
    }
    if(url===project+'/auth/v1/verify'){
      assert.deepEqual(body,{token_hash:hash,type:'email'});
      return Response.json({user:{email,id},access_token:'fixture',expires_in:3600,refresh_token:'unused'});
    }
    assert.equal(url,project+'/auth/v1/logout?scope=local');
    assert.equal(init.headers.Authorization,'Bearer fixture');
    return new Response(null,{status:204});
  });
  await sendLink(email);
  const session=await signIn(email,validLink,false);
  assert.deepEqual(Object.keys(session).sort(),['close','email','expires','request','setPassword']);
  await Promise.all([session.close(),session.close()]);
  await assert.rejects(session.request({action:'overview'}),{status:401});
  assert.equal(calls.filter(url=>url.includes('logout')).length,1);
  assert.equal(calls.filter(url=>url==='/admin').length,1);
});

test('password sign-in and changes use Auth only, revalidate the console and reject stale sessions',async t=>{
  const id=randomUUID();
  let active=true,checks=0,writes=0;
  const initial='fixture secret only';
  const password='updated fixture only';
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    assert.equal(init.credentials,'omit');
    assert.equal(init.redirect,'error');
    assert.equal(init.cache,'no-store');
    if(url==='/console/config')return Response.json({project,key:'sb_publishable_unit'});
    const body=JSON.parse(init.body);
    if(url===project+'/auth/v1/token?grant_type=password'){
      assert.deepEqual(body,{email,password:initial});
      return Response.json({user:{id,email},access_token:'fixture',expires_in:3600});
    }
    assert.equal(init.headers.Authorization,'Bearer fixture');
    if(url==='/admin'){
      assert.deepEqual(body,{action:'open'});
      checks++;
      return active?Response.json({id}):new Response(null,{status:403});
    }
    if(url===project+'/auth/v1/logout?scope=local')return new Response(null,{status:204});
    assert.equal(url,project+'/auth/v1/user');
    assert.equal(init.method,'PUT');
    assert.equal(checks,++writes+1);
    if(writes===1){
      assert.deepEqual(body,{password});
      return Response.json({error_code:'current_password_required'},{status:422});
    }
    assert.deepEqual(body,{password,current_password:initial});
    return Response.json({id,email});
  });
  const session=await signIn(email,initial,true);
  await assert.rejects(session.setPassword('short'),{reason:'weak_password'});
  await assert.rejects(session.setPassword(password),{reason:'current_password_required'});
  await session.setPassword(password,initial);
  active=false;
  await assert.rejects(session.setPassword(password),{status:403});
  await session.close();
  await assert.rejects(session.setPassword(password),{status:401});
  assert.equal(checks,4);
  assert.equal(writes,2);
});

test('a different email or rejected role cannot enter the console',async t=>{
  const id=randomUUID();
  let requests=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(url==='/console/config')return Response.json({project,key:'sb_publishable_unit'});
    if(url===project+'/auth/v1/verify')return Response.json({user:{id,email},access_token:'fixture',expires_in:3600});
    if(url===project+'/auth/v1/logout?scope=local')return new Response(null,{status:204});
    assert.equal(url,'/admin');
    requests++;
    return new Response(null,{status:403});
  });
  await assert.rejects(signIn('other@example.org',validLink,false),{status:422});
  assert.equal(requests,0);
  await assert.rejects(signIn(email,validLink,false),{status:403});
  assert.equal(requests,1);
});
