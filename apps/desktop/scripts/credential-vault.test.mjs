import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cloudCredential } from '../electron/credential-vault.mjs';

test('credential vault binds encrypted sessions, accepts legacy tokens and fails closed without an OS keyring',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pellucid-credentials-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const key='a'.repeat(64),other='b'.repeat(64);
  const path=k=>join(dir,'cloud-'+k+'.bin');
  const records=new Map();
  let backend='basic_text';
  const storage={
    isAsyncEncryptionAvailable:async()=>true,getSelectedStorageBackend:()=>backend,
    encryptStringAsync:async data=>{ const id=String(records.size);records.set(id,data);return Buffer.from(id); },
    decryptStringAsync:async bytes=>({result:records.get(bytes.toString())}),
  };
  const vault=(key,value)=>cloudCredential(dir,storage,{key,value},'linux');
  for (backend of ['unknown','basic_text']) await vault(key,'fake-token');
  assert.deepEqual(await readdir(dir),[]);
  backend='gnome_libsecret';
  await writeFile(path(key),await storage.encryptStringAsync('old-token'));
  assert.equal(await vault(key),'old-token');
  await vault(key,'new-token');
  assert.equal(await vault(key),'new-token');
  const portrait={pixels:'encrypted-picture',plan:'plus',owner:'account'};
  await cloudCredential(dir,storage,{key,value:'new-token',portrait},'linux');
  assert.deepEqual(await cloudCredential(dir,storage,{key,withPortrait:true},'linux'),{token:'new-token',portrait});
  assert.equal(await vault(key),'new-token');
  assert.equal((await readFile(path(key),'utf8')).includes(portrait.pixels),false);
  await vault(key,'new-token');
  assert.equal(await cloudCredential(dir,storage,{key,withPortrait:true},'linux'),'new-token');
  assert.equal((await readFile(path(key),'utf8')).includes('new-token'),false);
  await copyFile(path(key),path(other));
  assert.equal(await vault(other),null);
  backend='unknown';
  assert.equal(await vault(key),null);
  assert.equal(await vault(key,null),'cleared');
  assert.equal(await vault(other,null),'cleared');
  assert.deepEqual(await readdir(dir),[]);
});
