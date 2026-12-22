import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cacheManager, copyLibrary, describeStorage, insideApplication, migrationTarget, previousLibrary, readLocation, reconnectLibrary } from '../electron/storage.mjs';
import { openStore } from '../../hub/store.ts';

test('HTTP cache limit persists, trims the largest session first and never touches site data',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pellucid-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const config=join(root,'limit');
  const calls=[];
  const sessions=[10,90].map((n,index)=>{
    let bytes=n*1_000_000;
    return {getCacheSize:async()=>bytes,clearCache:async()=>{calls.push(index);bytes=0;},
      clearStorageData:()=>assert.fail('must preserve website data')};
  });
  const cache=cacheManager(config,sessions);
  assert.equal((await cache('check')).used,100_000_000);
  assert.deepEqual(calls,[]);
  await assert.rejects(cache('limit',-1));
  await assert.rejects(cache('limit','64'));
  const [after,recheck]=await Promise.all([cache('limit',64),cache('status')]);
  assert.deepEqual(after,recheck);
  assert.equal(after.used,10_000_000);
  assert.deepEqual(calls,[1]);
  const restarted=cacheManager(config,sessions);
  assert.equal((await restarted('status')).limit,64);
  assert.equal((await restarted('clear')).used,0);
  assert.deepEqual(calls,[1,0,1]);
  await writeFile(config,'invalid');
  assert.equal((await cacheManager(config,sessions)('status')).limit,256);
});

test('storage separates SQLite recovery files from documents and never treats them as browser cache',async t=>{
  const root=await mkdtemp(join(tmpdir(),'pellucid-measure-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for(const name of ['pellucid.sqlite','pellucid.sqlite-wal','pellucid.sqlite-shm']) await writeFile(join(root,name),'data');
  const {bytes,total}=await describeStorage(root);
  assert.equal(total,12);
  assert.equal(bytes.database,4);
  assert.equal(bytes.journal,8);
});

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pellucid-path-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'profile', 'data'), config = join(root, 'profile', 'storage.json');
  const app = join(root, 'Pellucid'), custom = join(app, 'data');
  await mkdir(custom, { recursive: true });
  const store = openStore(source);
  store.createNote('笔记');
  store.db.close();
  for (const name of ['pairing-token', 'settings-token']) await writeFile(join(source, name), 'a'.repeat(48));
  return { root, source, config, app, custom };
}

test('opt-in cleanup only removes verified library files and keeps unrelated content', async t => {
  const { source, root, app, config } = await fixture(t);
  const asset = join('assets', 'a'.repeat(64) + '.png');
  await writeFile(join(source, asset), 'image');
  await writeFile(join(source, 'assets', 'mine.png'), 'user');
  let incomplete = false;
  const target = await copyLibrary(source, root, config, app, { removeOriginal: true, onIncomplete: () => { incomplete = true; } });
  assert.equal(incomplete, false);
  assert.equal(await readLocation(config, source), target);
  assert.equal(await readFile(join(target, asset), 'utf8'), 'image');
  assert.equal(await readFile(join(source, 'assets', 'mine.png'), 'utf8'), 'user');
  for (const file of ['pellucid.sqlite', 'pairing-token', asset]) await assert.rejects(readFile(join(source, file)), { code: 'ENOENT' });
});

test('failed validation keeps the original library and pointer', async t => {
  const { source, root, app, config } = await fixture(t);
  await writeFile(join(source, 'pairing-token'), 'invalid');
  await assert.rejects(copyLibrary(source, root, config, app, { removeOriginal: true }));
  assert.equal(await readLocation(config, source), source);
  assert.equal(await readFile(join(source, 'pairing-token'), 'utf8'), 'invalid');
});

test('the chooser and copy both reject the install tree, including junctions, but allow siblings', async t => {
  const { root, source, config, app, custom } = await fixture(t);
  const alias = join(root, 'alias');
  await symlink(custom, alias, 'junction');
  for (const path of [app, custom, alias]) {
    assert.equal(await insideApplication(path, app), true);
    await assert.rejects(migrationTarget(path, app), /安装目录/);
    await assert.rejects(copyLibrary(source, path, config, app), /安装目录/);
  }
  assert.deepEqual(await readdir(custom), []);
  assert.equal(await readLocation(config, source), source);
  const sibling = join(root, 'Pellucid Library');
  await mkdir(sibling);
  assert.equal(await insideApplication(sibling, app), false);
  assert.equal(await copyLibrary(source, sibling, config, app), join(sibling, 'Pellucid Data'));
});

test('a legacy path removed by an upgrade can be explicitly reconnected without discarding the old pointer', async t => {
  const { source, config, app, custom } = await fixture(t);
  const original = JSON.stringify({ path: join(custom, 'Pellucid Data') });
  await writeFile(config, original);
  await assert.rejects(readLocation(config, source), /不可用/);
  assert.equal(await previousLibrary(config, source, app), source);
  assert.equal(await readFile(config, 'utf8'), original);
  await assert.rejects(reconnectLibrary(config, custom, app), /安装目录/);
  assert.equal(await reconnectLibrary(config, source, app), source);
  assert.equal(await readLocation(config, source), source);
  const [backup] = (await readdir(join(source, '..'))).filter(name => name.startsWith('storage.json.unavailable-'));
  assert.equal(await readFile(join(source, '..', backup), 'utf8'), original);
});

test('temporarily disconnected drives are not replaced on startup, even after two library moves', async t => {
  const { root, source, config, app } = await fixture(t);
  const first = await copyLibrary(source, root, config, app);
  const drive = join(root, '外接盘');
  await mkdir(drive);
  const second = await copyLibrary(first, drive, config, app);
  const offline = join(root, 'offline');
  await rename(drive, offline);
  await assert.rejects(readLocation(config, source), /不可用/);
  assert.equal(await previousLibrary(config, source, app), first);
  await rename(offline, drive);
  assert.equal(await readLocation(config, source), second);
});

test('reconnection rejects empty, partial and corrupted libraries and preserves malformed configuration', async t => {
  const { root, source, config, app } = await fixture(t);
  await writeFile(config, '{');
  await assert.rejects(readLocation(config, source));
  await assert.rejects(reconnectLibrary(config, root, app), /不可用/);
  for (const file of ['pairing-token', 'settings-token', 'pellucid.sqlite']) await writeFile(join(root, file), 'a'.repeat(48));
  await assert.rejects(reconnectLibrary(config, root, app));
  assert.equal(await readFile(config, 'utf8'), '{');
  assert.equal(await previousLibrary(config, root, app), null);
  assert.equal(await reconnectLibrary(config, source, app), source);
});

test('a moved library opens its own editable notes and attachments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-move-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, '资料'), config = join(dir, 'storage.json');
  const store = openStore(source);
  const image = 'data:image/png;base64,aW1hZ2U=';
  const id = store.createNote('随手记').id;
  const asset = store.saveAsset(image);
  const body = '![图](assets/' + asset + ')';
  try {
    assert.ok(store.saveNote(id, body, 0).saved);
    for (const name of ['pairing-token', 'settings-token']) await writeFile(join(source, name), 'x'.repeat(48));
  } finally {
    store.db.close();
  }
  await copyLibrary(source, dir, config);
  const moved = openStore(await readLocation(config, source));
  const original = openStore(source);
  try {
    assert.equal(moved.source(id).title, '随手记');
    assert.equal(moved.noteVersion(id).body, body);
    assert.equal(moved.readAssetDataUrl(asset), image);
    assert.ok(moved.saveNote(id, '新内容', 1).saved);
    assert.equal(original.noteVersion(id).body, body);
  } finally {
    moved.db.close();
    original.db.close();
  }
});

test('copy verifies the library and switches only to a new, complete destination', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pellucid-library-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), config = join(root, 'storage.json');
  await mkdir(join(source, 'assets'), { recursive: true });
  assert.equal(await readLocation(config, source), source);
  await assert.rejects(copyLibrary(source, source, config), /目录之外/);
  await assert.rejects(copyLibrary(source, root, config), /不完整/);
  for (const name of ['pairing-token','settings-token','pellucid.sqlite','assets/image.png']) {
    await writeFile(join(source, name), 'data');
  }
  const { bytes, total } = await describeStorage(source);
  assert.deepEqual(bytes, { pdf: 0, archive: 0, media: 4, database: 4, other: 8 });
  assert.equal(total, 16);
  const target = await copyLibrary(source, root, config);
  assert.equal(await readLocation(config, source), target);
  await assert.rejects(copyLibrary(source, root, config), /已存在/);
  for (const path of [source, target]) assert.equal(await readFile(join(path, 'assets/image.png'), 'utf8'), 'data');
  await rm(join(target, 'pellucid.sqlite'));
  await assert.rejects(readLocation(config, source), /不可用/);
});
