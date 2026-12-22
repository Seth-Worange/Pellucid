import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avatarSize } from '../../../shared/account.ts';
import { cachedAccount, cachedStatus, initial, passwordSaved, readAccount, rememberAccount, rememberStatus, subscribeAccount, titleAccount, updateTitleAccount, updateTitlePortrait } from '../src/account-profile.ts';

const session = id => ({authSession:id, profileSession:id, email:'reader@example.org'});
const avatar = Buffer.alloc(avatarSize * avatarSize * 4, 128).toString('base64');
const profile = {revision:1, displayName:'林', avatar, bio:''};

test('a startup thumbnail grants no access, revalidates and never crosses sessions',t=>{
  t.after(()=>rememberStatus('hub'));
  const portrait={pixels:avatar,plan:'pro'};
  rememberStatus('hub',{restoring:true,portrait});
  assert.equal(titleAccount().pixels,avatar);
  assert.equal(titleAccount().session,undefined);
  assert.equal(cachedStatus('hub'),undefined);
  rememberStatus('hub',{...session('one'),portrait,plan:'plus'});
  assert.equal(titleAccount().plan,'plus');
  assert.equal(titleAccount().revision,undefined);
  assert.equal(titleAccount().pixels,avatar);
  updateTitlePortrait('one',{...profile,avatar:null});
  assert.equal(titleAccount().pixels,null);
  rememberStatus('hub',session('two'));
  assert.equal(titleAccount().pixels,undefined);
  rememberStatus('hub',{restoring:true,portrait});
  rememberStatus('hub',{restoring:false});
  assert.equal(titleAccount(),undefined);
});

test('immediate account preview stays within the same Hub and live session',t=>{
  t.after(()=>rememberStatus('hub'));
  const status={...session('one'),devices:[{id:'one'}]};
  rememberStatus('hub',status);
  assert.equal(cachedStatus('hub'),status);
  assert.equal(cachedStatus('other'),undefined);
  rememberStatus('hub',{...status,oauthPending:true});
  assert.equal(cachedStatus('hub'),undefined);
  rememberStatus('hub',status);
  updateTitleAccount(session('two'));
  assert.equal(cachedStatus('hub'),undefined);
  rememberStatus('hub',status);
  rememberStatus('hub');
  assert.equal(cachedStatus('hub'),undefined);
});

test('the title keeps the latest saved portrait across status polls and clears it on account changes', t => {
  let changes = 0;
  const unsubscribe = subscribeAccount(()=>changes++);
  t.after(()=>{ unsubscribe(); updateTitleAccount(); });
  updateTitleAccount(session('one'));
  assert.equal(titleAccount().fallback,'R');
  updateTitlePortrait('one',profile);
  const first=titleAccount();
  assert.equal(first.pixels,avatar);
  updateTitleAccount(session('one'));
  assert.equal(changes,2);
  assert.equal(titleAccount(),first);
  updateTitlePortrait('one',{...profile,revision:2,avatar:null});
  updateTitlePortrait('one',profile);
  assert.equal(titleAccount().pixels,null);
  assert.equal(titleAccount().name,'林');
  updateTitleAccount(session('two'));
  updateTitlePortrait('one',{...profile,revision:3});
  updateTitlePortrait('two',{...profile,avatar:'invalid'});
  assert.equal(titleAccount().pixels,undefined);
  assert.equal(titleAccount().name,undefined);
  updateTitleAccount();
  updateTitlePortrait('two',profile);
  assert.equal(titleAccount(),undefined);
  assert.equal(initial('👩🏽‍💻 Lin'),'👩🏽‍💻');
});

test('settings reuse the latest portrait, keep plan changes and drop data after sign-out',async t=>{
  t.after(()=>updateTitleAccount());
  updateTitleAccount({...session('one'),plan:'plus'});
  let calls=0;
  const api=async (_path,_token,body)=>{
    calls++;
    assert.deepEqual(body,{session:'one',includeInfo:true});
    return {profile,passwordSet:false,quota:{stored:1,limit:500}};
  };
  const first=await readAccount(api,'local','one');
  assert.equal(cachedAccount('one'),first);
  updateTitleAccount({...session('one'),plan:'pro'});
  assert.equal(titleAccount().plan,'pro');
  assert.equal(titleAccount().pixels,avatar);
  assert.equal(await readAccount(api,'local','one'),first);
  assert.equal(calls,1);
  const stale=readAccount(api,'local','one',true);
  rememberAccount('one',{profile:{...profile,avatar:null,revision:2}});
  passwordSaved('one');
  assert.equal((await stale).profile.avatar,null);
  assert.equal(cachedAccount('one').passwordSet,true);
  const late=readAccount(api,'local','one',true);
  updateTitleAccount();
  await late;
  assert.equal(cachedAccount('one'),undefined);
  assert.equal(titleAccount(),undefined);
});

test('a profile read is shared only while pending for the same session and can recover from failure', async () => {
  const requests=[];
  const api = (path,token,{session}) => new Promise((resolve,reject)=>requests.push({session,resolve,reject}));
  const one=readAccount(api,'local','one');
  assert.equal(readAccount(api,'local','one'),one);
  const two=readAccount(api,'local','two');
  assert.deepEqual(requests.map(row=>row.session),['one','two']);
  requests[0].resolve({profile});
  await one;
  assert.equal(readAccount(api,'local','two'),two);
  requests[1].reject(new Error('offline'));
  await assert.rejects(two,/offline/);
  const retry=readAccount(api,'local','two');
  requests[2].resolve({profile});
  assert.deepEqual(await retry,{profile});
});
