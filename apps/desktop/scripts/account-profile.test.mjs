import assert from 'node:assert/strict';
import { test } from 'node:test';
import { avatarSize } from '../../../shared/account.ts';
import { initial, readAccount, subscribeAccount, titleAccount, updateTitleAccount, updateTitlePortrait } from '../src/account-profile.ts';

const session = id => ({authSession:id, profileSession:id, email:'reader@example.org'});
const avatar = Buffer.alloc(avatarSize * avatarSize * 4, 128).toString('base64');
const profile = {revision:1, displayName:'林', avatar, bio:''};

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
