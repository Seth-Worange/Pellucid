import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendNoteText, createNoteEditor } from '../../shared/note-editor.ts';
import type { NoteSaveResult } from '../../shared/protocol.ts';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test('a rejected shortcut leaves neither a phantom excerpt nor a recovery draft', async () => {
  const storage=memoryStorage();
  const editor=createNoteEditor('paper',storage,async draft=>{
    if (!draft.client) throw new Error('busy');
    return {saved:true,note:{revision:2,body:draft.body}};
  });
  editor.load({body:'original',revision:1});
  await assert.rejects(appendNoteText(editor,'excerpt'),/busy/);
  assert.deepEqual(editor.getSnapshot(),{body:'original',status:'saved'});
  assert.equal(storage.length,0);
  editor.setEditClient('writer');
  await appendNoteText(editor,'excerpt');
  assert.deepEqual(editor.getSnapshot(),{body:'original\n\nexcerpt',status:'saved'});
});

test('refreshing a conflict preserves edits back to the original text until resolved', async () => {
  const storage = memoryStorage();
  const create = () => createNoteEditor('paper', storage, async () => assert.fail('unexpected save'));
  const editor = create();
  editor.load({ body: 'original', revision: 1 });
  editor.edit('draft');
  editor.load({ body: 'other', revision: 2 });
  editor.edit('original');
  const latest = { body: 'newer', revision: 3 };
  editor.load(latest);
  assert.deepEqual(editor.getSnapshot(), { body: 'original', status: 'conflict', conflict: latest });
  await assert.rejects(editor.save(), /合并/);
  const reopened = create();
  reopened.load(latest);
  assert.deepEqual(reopened.getSnapshot(), editor.getSnapshot());
  reopened.load({ body: 'original', revision: 4 });
  assert.equal(reopened.getSnapshot().status, 'saved');
  assert.equal(storage.length, 0);
});

test('recovers an unsaved draft and keeps both sides of a version conflict', async () => {
  const storage = memoryStorage();
  const previous = createNoteEditor('paper', storage, async () => { throw new Error('offline'); });
  previous.load({ body: 'original', revision: 1 });
  previous.edit('local changes');
  await assert.rejects(previous.save(), /offline/);

  let baseRevision = 0;
  const restored = createNoteEditor('paper', storage, async draft => {
    baseRevision = draft.baseRevision;
    return { saved: true, note: { body: draft.body, revision: draft.baseRevision + 1 } };
  });
  restored.load({ body: 'other window changes', revision: 2 });
  assert.deepEqual(restored.getSnapshot(), {
    body: 'local changes', status: 'conflict', conflict: { body: 'other window changes', revision: 2 },
  });
  await assert.rejects(restored.publicationRevision(), /请先核对/);
  restored.edit('merged changes');
  const reopened = createNoteEditor('paper', storage, async draft => {
    baseRevision = draft.baseRevision;
    return { saved: true, note: { body: draft.body, revision: draft.baseRevision + 1 } };
  });
  reopened.load({ body: 'other window changes', revision: 2 });
  assert.equal(reopened.getSnapshot().body, 'merged changes');
  assert.equal(reopened.getSnapshot().status, 'conflict');
  const deactivate = reopened.activate();
  await assert.rejects(reopened.save(), /请先核对/);
  deactivate();
  assert.equal(baseRevision, 0);
  assert.deepEqual(await reopened.saveMerged(), { body: 'merged changes', revision: 3 });
  assert.equal(baseRevision, 2);
  assert.equal(storage.length, 0);
});

test('serializes edits during a save and rejects publication of an unreviewed change', async () => {
  const storage = memoryStorage();
  const firstWrite = Promise.withResolvers<NoteSaveResult>();
  const writes: Array<{ body: string; baseRevision: number }> = [];
  const editor = createNoteEditor('paper', storage, async draft => {
    writes.push(draft);
    if (writes.length === 1) return firstWrite.promise;
    return { saved: true, note: { body: draft.body, revision: draft.baseRevision + 1 } };
  });
  editor.load({ body: '', revision: 0 });
  editor.edit('reviewed');
  const publishing = editor.publicationRevision();
  editor.edit('new text while saving');
  firstWrite.resolve({ saved: true, note: { body: 'reviewed', revision: 1 } });

  await assert.rejects(publishing, /笔记已改变/);
  assert.deepEqual(writes, [
    { body: 'reviewed', baseRevision: 0 }, { body: 'new text while saving', baseRevision: 1 },
  ]);
  assert.equal(await editor.publicationRevision(), 2);
});

test('one window saving its note preserves another window’s local changes', async () => {
  const storage = memoryStorage();
  const initial = { body: 'initial', revision: 1 };
  const saved = { body: 'first window', revision: 2 };
  const first = createNoteEditor('paper', storage, async () => ({ saved: true, note: saved }));
  const second = createNoteEditor('paper', storage, async () => ({ saved: false, note: saved }));
  first.load(initial);
  second.load(initial);
  first.edit(saved.body);
  second.edit('second window');
  await first.save();
  await assert.rejects(second.save(), /另一个窗口/);

  const restored = createNoteEditor('paper', storage, async () => ({ saved: false, note: saved }));
  restored.load(saved);
  assert.equal(restored.getSnapshot().body, 'second window');
  assert.deepEqual(restored.getSnapshot().conflict, saved);
});

test('blocks writes when an older running Hub omits the note revision', async () => {
  const editor = createNoteEditor('paper', memoryStorage(), async () => {
    assert.fail('a Hub without revision support must receive no write');
  });
  const oldResponse = { body: 'existing note' } as Parameters<typeof editor.load>[0];
  editor.load(oldResponse);
  editor.edit('edited');
  assert.equal(editor.getSnapshot().status, 'unavailable');
  assert.equal(editor.getSnapshot().body, 'existing note');
  await assert.rejects(editor.publicationRevision(), /尚未加载/);
});

test('keeps a reverted edit until an ambiguous save is reconciled', async () => {
  const storage = memoryStorage();
  let remote = { body: 'original', revision: 1 };
  let interrupted = true;
  const editor = createNoteEditor('paper', storage, async draft => {
    if (draft.baseRevision !== remote.revision) return { saved: false, note: remote };
    remote = { body: draft.body, revision: remote.revision + 1 };
    if (interrupted) {
      interrupted = false;
      throw new Error('save acknowledgement lost');
    }
    return { saved: true, note: remote };
  });
  editor.load(remote);
  editor.edit('intermediate edit');
  await assert.rejects(editor.save(), /acknowledgement/);
  editor.edit('original');
  assert.equal(editor.getSnapshot().status, 'editing');
  assert.equal(storage.length, 1);
  await assert.rejects(editor.save(), /另一个窗口/);
  assert.equal(editor.getSnapshot().conflict?.body, 'intermediate edit');
  editor.edit('intermediate edit');
  await editor.saveMerged();
  assert.equal(editor.getSnapshot().status, 'saved');
  assert.equal(storage.length, 0);
});
