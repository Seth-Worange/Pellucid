import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapNoteLinks, noteSourceIds, noteSourceLink, sourceLinkId } from '../../shared/note-links.ts';
import { appendNoteText, createNoteEditor, insertNoteAnnotation } from '../../shared/note-editor.ts';
import { MAX_NOTE_CHARS, type NoteSaveResult } from '../../shared/protocol.ts';
import { diagramBlock, diagramSource } from '../../shared/note-diagram.ts';
import { hasNoteSelection, noteSections } from '../../shared/note-sections.ts';

test('title-only proposals are selectable but cannot override omitted body changes', () => {
  const title = { heading: 'Title', before: 'old', after: 'new', isTitle: true };
  const body = { heading: 'Intro', before: '', after: 'text' };
  assert.ok(hasNoteSelection([title], new Set()));
  assert.ok(hasNoteSelection([title, body], new Set()));
  assert.equal(hasNoteSelection([title, body], new Set(['Intro'])), false);
  assert.deepEqual(noteSections(['## A', '```inline```', '## B', '~~~', '## code', '~~~'].join('\n')).map(s=>s.heading), ['A','B']);
});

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

const before = { body: 'Original', revision: 1 };
const reviewed = { body: '# CS336 Learning\n\nChapter 2', revision: 2 };
const rename = { from: 'Original', to: 'CS336 Learning' };

test('reviewed edits send only the checked version, including title-only changes and an active client', async () => {
  const storage = memoryStorage();
  const pending = Promise.withResolvers<NoteSaveResult>();
  const requests: unknown[] = [];
  const editor = createNoteEditor('paper', storage, async draft => {
    requests.push(draft);
    return requests.length === 1 ? pending.promise : { saved: true, note: reviewed };
  });
  await assert.rejects(editor.applyReviewed(before, reviewed.body));
  editor.load(before);
  await assert.rejects(editor.applyReviewed({ ...before, revision: 0 }, reviewed.body));
  await assert.rejects(editor.applyReviewed({ ...before, body: 'Other' }, reviewed.body));
  await assert.rejects(editor.applyReviewed(before, 'x'.repeat(MAX_NOTE_CHARS + 1)));
  editor.edit('Unsaved');
  await assert.rejects(editor.applyReviewed(before, reviewed.body));
  editor.edit(before.body);
  assert.deepEqual(requests, []);
  const result = editor.applyReviewed(before, reviewed.body, rename);
  assert.deepEqual(editor.getSnapshot(), { body: before.body, status: 'saving' });
  assert.equal(storage.length, 0);
  await assert.rejects(editor.applyReviewed(before, 'Second draft'));
  const saving = editor.save();
  pending.resolve({ saved: true, note: reviewed });
  assert.deepEqual(await result, reviewed);
  assert.deepEqual(await saving, reviewed);
  assert.deepEqual(editor.getSnapshot(), { body: reviewed.body, status: 'saved' });
  editor.setEditClient('client');
  const next = { from: rename.to, to: 'New title' };
  await editor.applyReviewed(reviewed, reviewed.body, next);
  assert.deepEqual(requests, [
    { body: reviewed.body, baseRevision: 1, rename },
    { body: reviewed.body, baseRevision: 2, rename: next, client: 'client' },
  ]);
  assert.equal(storage.length, 0);
});

test('a title or body conflict rejects even when the Hub already has the requested body', async () => {
  for (const remote of [before, reviewed, { body: 'Another window', revision: 3 }]) {
    const storage = memoryStorage();
    const editor = createNoteEditor('paper', storage, async () => ({ saved: false, note: remote }));
    editor.load(before);
    await assert.rejects(editor.applyReviewed(before, remote === before ? before.body : reviewed.body, rename), /已更新/);
    assert.deepEqual(editor.getSnapshot(), { body: remote.body, status: 'saved' });
    assert.equal(editor.revision(), remote.revision);
    assert.equal(storage.length, 0);
  }
});

test('typing during a title-only change saves separately and never replays the rename', async () => {
  const pending = Promise.withResolvers<NoteSaveResult>();
  const requests: unknown[] = [];
  const editor = createNoteEditor('paper', memoryStorage(), async draft => {
    requests.push(draft);
    return requests.length === 1 ? pending.promise : { saved: true, note: { body: draft.body, revision: 2 } };
  });
  editor.load(before);
  editor.setEditClient('client');
  const changing = editor.applyReviewed(before, before.body, rename);
  editor.edit('Typed while renaming');
  pending.resolve({ saved: true, note: before });
  await changing;
  assert.deepEqual(editor.getSnapshot(), { body: 'Typed while renaming', status: 'editing' });
  await editor.save();
  assert.deepEqual(requests, [
    { body: before.body, baseRevision: 1, client: 'client', rename },
    { body: 'Typed while renaming', baseRevision: 1, client: 'client' },
  ]);
});

test('typing while a proposal is in flight survives confirmation or a conflict without an automatic overwrite', async () => {
  for (const accepted of [true, false]) {
    const storage = memoryStorage();
    const pending = Promise.withResolvers<NoteSaveResult>();
    const requests: unknown[] = [];
    const editor = createNoteEditor('paper', storage, async draft => {
      requests.push(draft);
      return pending.promise;
    });
    editor.load(before);
    const deactivate = editor.activate();
    const writing = editor.applyReviewed(before, reviewed.body, rename);
    editor.edit('Fresh typing');
    const saving = editor.save();
    pending.resolve({ saved: accepted, note: reviewed });
    await Promise.all([accepted ? writing : assert.rejects(writing, /已更新/), assert.rejects(saving)]);
    deactivate();
    assert.deepEqual(editor.getSnapshot(), { body: 'Fresh typing', status: 'conflict', conflict: reviewed });
    await assert.rejects(editor.save(), /合并/);
    const reopened = createNoteEditor('paper', storage, async () => assert.fail('unexpected save'));
    reopened.load(reviewed);
    assert.deepEqual(reopened.getSnapshot(), editor.getSnapshot());
    assert.deepEqual(requests, [{ body: reviewed.body, baseRevision: 1, rename }]);
  }
});

test('failed reviewed writes never stage the AI text for recovery or retry', async () => {
  for (const typing of [false, true]) {
    const storage = memoryStorage();
    const pending = Promise.withResolvers<NoteSaveResult>();
    let requests = 0;
    const editor = createNoteEditor('paper', storage, async () => { requests++; return pending.promise; });
    editor.load(before);
    const deactivate = editor.activate();
    const writing = editor.applyReviewed(before, reviewed.body, rename);
    if (typing) editor.edit('Fresh typing');
    const saving = editor.save();
    pending.reject(new Error('offline'));
    await Promise.all([assert.rejects(writing, /offline/), assert.rejects(saving, /offline/)]);
    deactivate();
    assert.equal(requests, 1);
    if (typing) {
      assert.equal(editor.getSnapshot().status, 'failed');
      const reopened = createNoteEditor('paper', storage, async () => assert.fail('unexpected save'));
      reopened.load(reviewed);
      assert.deepEqual(reopened.getSnapshot(), { body: 'Fresh typing', status: 'conflict', conflict: reviewed });
    } else {
      assert.deepEqual(editor.getSnapshot(), { body: before.body, status: 'saved' });
      assert.equal(storage.length, 0);
      assert.deepEqual(await editor.save(), before);
    }
  }
});

test('a fresher remote load supersedes the reviewed response and preserves an intentional revert', async () => {
  for (const revert of [false, true]) {
    const pending = Promise.withResolvers<NoteSaveResult>();
    const editor = createNoteEditor('paper', memoryStorage(), () => pending.promise);
    editor.load(before);
    const writing = editor.applyReviewed(before, reviewed.body);
    if (revert) {
      editor.edit('Typed');
      editor.edit(before.body);
    }
    const latest = { body: 'Even newer', revision: 3 };
    editor.load(latest);
    pending.resolve({ saved: true, note: reviewed });
    assert.deepEqual(await writing, reviewed);
    assert.deepEqual(editor.getSnapshot(), revert
      ? { body: before.body, status: 'conflict', conflict: latest }
      : { body: latest.body, status: 'saved' });
  }
});

test('annotation shortcuts append quoted text or a local image with the current comment', async () => {
  const editor = createNoteEditor('paper', memoryStorage(), async draft => ({
    saved: true, note: { revision: draft.baseRevision + 1, body: draft.body },
  }));
  editor.load({body:'intro',revision:1});
  await insertNoteAnnotation(editor, {page:2,exact:'one\r\ntwo'}, 'draft');
  assert.equal(editor.getSnapshot().body, 'intro\n\n> p.2 · one\n> two\n\ndraft');
  await insertNoteAnnotation(editor, {page:3,imageAsset:'fig.png',exact:'caption'}, 'notes', true);
  assert.ok(editor.getSnapshot().body.endsWith('![Page 3 snapshot](assets/fig.png)\n\nnotes'));
  await insertNoteAnnotation(editor, {exact:'![img](https://example.org)'}, '');
  assert.ok(!editor.getSnapshot().body.includes('![img]'));
  await assert.rejects(insertNoteAnnotation(editor,{exact:'  '},''),/没有可插入/);
});

test('shortcuts serialize and do not overwrite typing or pollute an unsaved recovery draft', async () => {
  const storage=memoryStorage();
  const requests:number[]=[];
  const editor=createNoteEditor('paper',storage,async draft=>{
    requests.push(draft.baseRevision);
    return {saved:true,note:{body:draft.body,revision:draft.baseRevision+1}};
  });
  editor.load({body:'a',revision:1});
  await Promise.all([editor.append('b'),editor.append('c')]);
  assert.deepEqual(requests,[1,2]);
  assert.equal(editor.getSnapshot().body,'a\n\nb\n\nc');
  const adding=editor.append('d');
  editor.edit('modified');
  await adding;
  assert.equal(editor.getSnapshot().body,'modified\n\nd');
  await assert.rejects(editor.append('rejected'),/保存/);
  assert.equal(editor.getSnapshot().body,'modified\n\nd');
  await editor.save();
  assert.deepEqual(requests,[1,2,3,4]);
});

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

test('diagram sizing preserves Mermaid source, ordinary comments and the original fence',()=>{
  const code='%% Original comment\nflowchart LR\n  A([Start]) --> B[处理]';
  const original='~~~~Mermaid\n'+code+'\n~~~~';
  assert.deepEqual(diagramSource(original),{code,width:undefined});
  const resized=diagramBlock(code,65,original);
  assert.deepEqual(diagramSource(resized),{code,width:65});
  assert.equal(diagramBlock(diagramSource(resized).code,undefined,resized),original);
  assert.equal(diagramBlock(code,140),diagramBlock(code));
  const invalid='%% pellucid:width=350%\n'+code;
  assert.deepEqual(diagramSource(diagramBlock(invalid)),{code:invalid,width:undefined});
});

test('internal citations escape hostile titles and ignore code samples, images and external URLs',()=>{
  const id='05af47a9-3ce3-4aa8-992a-b8474904d363';
  const key='#pellucid-source-'+id;
  const link=noteSourceLink(id,'abc](hostile)\n[def');
  assert.equal(link,'[abc\\](hostile) \\[def]('+key+')');
  assert.ok(!link.includes('\n'));
  assert.deepEqual([...noteSourceIds(link+'\n\n'+link)],[id]);
  assert.equal(sourceLinkId(key),id);
  const replacement='ba7713ba-ad61-42f5-8a3c-3242fbf85b4c';
  const untouched=id+'\n~~~\n'+link+'\n~~~\n`'+link+'`\n';
  assert.equal(mapNoteLinks(untouched+link,()=>replacement),untouched+link.replace(id,replacement));
  assert.equal(sourceLinkId(key+'?token=abc'),undefined);
  assert.equal(sourceLinkId('https://example.org/'+key),undefined);
  assert.throws(()=>noteSourceLink('file:///secret','Paper'));
  for (const body of ['!'+link,'`'+link+'`','~~~\n'+link+'\n~~~','\\'+link]) assert.equal(noteSourceIds(body).size,0);
});
