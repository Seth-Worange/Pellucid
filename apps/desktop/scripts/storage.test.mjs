import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyLibrary, describeStorage, readLocation } from '../electron/storage.mjs';
import { openStore } from '../../hub/store.ts';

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
