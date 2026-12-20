import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_NOTE_CHARS } from '../../shared/protocol.ts';
import { openStore } from './store.ts';
import { applyRemote, snapshot, validateParts } from './sync/document.ts';
import { syncFiles } from './sync/files.ts';

test('sync document validation preserves the local note when a remote part is invalid', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-sync-input-'));
  const store = openStore(dir);
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { id } = store.createNote('Reading');
  store.saveNote(id, 'Original', 0);
  const original = snapshot(store, id);
  validateParts(id, original);
  const turnId = randomUUID();
  const invalid = [
    { ...original, note: 'x'.repeat(MAX_NOTE_CHARS + 1) },
    { ...original, settings: '{}' },
    { ...original, meta: JSON.stringify({ ...JSON.parse(original.meta), url: 'file:///example.md' }) },
    { ...original, ['turns:' + turnId]: JSON.stringify({ id: turnId, question: 'Why?', answer: 'Because', thinking: null,
      citations: '[{}]', selection: null, revisions: null, active_revision: null, created_at: '2025-01-01', session_id: null }) },
  ];
  for (const parts of invalid) {
    assert.throws(() => applyRemote(store, id, parts, () => assert.fail('invalid document applied')));
    assert.equal(store.noteVersion(id).body, 'Original');
  }
  assert.throws(() => validateParts('collections', { 'collection:Reading': '0' }));
  assert.throws(() => validateParts('page:' + id, { position: JSON.stringify({ page: 1, digest: 'a'.repeat(64), changed: 1 }), extra: '1' }));
  assert.deepEqual(snapshot(store, id), original);
});

test('file opt-in uploads local attachments but skips references introduced by cloud content', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-sync-assets-'));
  let store = openStore(dir);
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const localAsset = store.saveAsset('data:image/png;base64,YWJj');
  const remoteAsset = store.saveAsset('data:image/png;base64,ZGVm');
  const local = store.createNote('Local');
  const remote = store.createNote('Remote');
  store.saveNote(local.id, `![](assets/${localAsset})`, 0);
  const before = snapshot(store, remote.id);
  applyRemote(store, remote.id, { ...before, note: `![](assets/${remoteAsset})` }, () => {});
  applyRemote(store, remote.id, { ...before, note: '' }, () => {});
  applyRemote(store, remote.id, { ...before, note: `![](assets/${remoteAsset})` }, () => {});

  store.db.close();
  store = openStore(dir);
  const uploaded: string[] = [];
  const files = syncFiles(store, dir, async (key, method) => {
    if (method === 'PUT') uploaded.push(key);
    return new Response(null, { status: method === 'HEAD' ? 404 : 200 });
  });
  const existingLocal = snapshot(store, local.id);
  applyRemote(store, local.id, { ...existingLocal, pinned: '1' }, () => {});
  await files.prepare(local.id, snapshot(store, local.id));
  await files.prepare(remote.id, snapshot(store, remote.id));
  assert.deepEqual(uploaded, [localAsset.slice(0, 64)]);
  assert.equal(store.hasAsset(remoteAsset), true);
});
