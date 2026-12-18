import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAnnotationEdits } from '../../shared/annotation-edits.ts';
import { defaultOmissions, mergeNoteChanges } from '../../shared/note-sections.ts';
import { addReadingMaterial } from './organizer.ts';
import { openStore } from './store.ts';

test('Electron entry points parse without a TypeScript transpiler', () => {
  for (const entry of ['main.mjs', 'preload.cjs', 'webview-preload.cjs']) {
    execFileSync(process.execPath, ['--check', join(import.meta.dirname, '../desktop/electron', entry)]);
  }
});

test('source titles follow metadata or manual preferences without overwriting renamed sources', async t => {
  let automatic = true;
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-titles-'));
  const store = openStore(dir, () => automatic);
  t.after(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });
  const path = join(dir, 'file.md');
  await writeFile(path, '---\ntitle: "Front matter"\n---\n# Body');
  const md = store.importMarkdown({ path });
  assert.equal(md.title, 'Front matter');
  store.updateSource(md.id, { title: 'My book' });
  assert.equal(store.importMarkdown({ path }).title, 'My book');
  const web = { url:'https://example.org/', title:'https://example.org/', markdown:'# Article' };
  const captured = store.capture(web);
  assert.equal(captured.title, 'Article');
  store.updateSource(captured.id, { title: 'Personal title' });
  assert.equal(store.capture({ ...web, title: 'Fetched again' }).title, 'Personal title');
  assert.equal(store.importMarkdown({ title: 'Text', plainText:true, markdown:'First line\nContent' }).title, 'First line');
  const upload = { title:'File', markdown:'~~~\n# Code\n~~~\nActual heading\n===' };
  const source = store.importMarkdown(upload);
  assert.equal(source.title, 'Actual heading');
  automatic = false;
  const manual = store.importMarkdown(upload);
  assert.equal(manual.id, source.id);
  assert.equal(manual.title, 'File');
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-reading-'));
  const store = openStore(dir);
  t.after(async () => {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const capture = (title: string) => store.capture({ title, url: 'https://example.org/' + title, markdown: title });
  return { store, capture };
}

test('purging shared assets retains the sole copy referenced by a pending note undo', async t => {
  const { store, capture } = await fixture(t);
  const a = capture('a'), b = capture('b');
  const asset = store.saveAsset('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
  const before = '## Intro\n\n![diagram](assets/' + asset + ')';
  for (const source of [a, b]) store.saveNote(source.id, before, 0);
  const changes = [{ heading: 'Intro', before, after: '## Intro\n\nNew text', protected: true }];
  store.db.prepare('INSERT INTO reading_organizers(source_id,proposal) VALUES (?,?)')
    .run(b.id, JSON.stringify({ id: 'proposal', changes, baseRevision: 1 }));
  const next = store.applyReadingProposal(b.id, 'proposal', ['Intro']);
  assert.doesNotMatch(next.body, /assets\//);
  store.trashSource(a.id);
  store.emptyTrash();
  assert.equal(store.undoReadingUpdate(b.id, next.revision).body, before);
  assert.equal(store.hasAsset(asset), true);
  store.trashSource(b.id);
  store.purgeSource(b.id);
  assert.equal(store.hasAsset(asset), false);
});

test('excerpt matching preserves negation, order, numbers and math operators', async t => {
  const { store, capture } = await fixture(t);
  const source = capture('answer');
  const answer = 'The **data** does not support the claim. The result is $x \\ne 42$. Product $a*b*c$. Code `x*y*z`.';
  const reading = { ...store.reading(source.id), turns: [{ id: 'a', question: 'Why?', answer, citations: [] }] };
  const add = (excerpt: string) => addReadingMaterial(store, reading, { kind: 'answer', turnId: 'a', excerpt });
  assert.equal(add('The data does not support the claim.').materials.length, 1);
  assert.equal(add('Product a*b*c. Code x*y*z.').materials.length, 2);
  for (const text of ['Product abc.', 'Code xyz.', 'The data does support the claim.', 'The claim does not support the data.',
    'The result is x 42.', 'The result is x \\ne 52.', 'The result is x \\le 42.']) {
    assert.throws(() => add(text), /不在当前回答/);
  }
});

test('bulk note acceptance excludes personal edits and deletions', () => {
  const mine = '## Mine\n\nMy own idea', old = '## Old\n\nPrior';
  const changes = [
    { heading: 'Mine', before: mine, after: '## Mine\n\nReplacement', protected: true },
    { heading: 'Old', before: old, after: '' },
    { heading: 'New', before: '', after: '## New\n\nNew text' },
  ];
  const omitted = defaultOmissions(changes);
  const selected = changes.filter(c => !omitted.has(c.heading));
  assert.deepEqual(selected.map(c => c.heading), ['New']);
  const result = mergeNoteChanges(mine + '\n\n' + old, selected, [old], ['New']);
  assert.equal(result.body, mine + '\n\n' + old + '\n\n## New\n\nNew text');
});

test('annotation writes serialize, deduplicate blur and preserve typing after submit', async () => {
  const edits = createAnnotationEdits();
  const gate = Promise.withResolvers<void>();
  const writes: string[] = [];
  const save = (text: string) => edits.save('a', { comment: text }, async () => {
    writes.push(text);
    if (writes.length === 1) await gate.promise;
  });
  edits.edit('a', 'v1');
  const first = save('v1');
  await save('v1');
  edits.edit('a', 'v2');
  const second = save('v2');
  await Promise.resolve();
  assert.deepEqual(writes, ['v1']);
  edits.edit('a', 'v3');
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(writes, ['v1', 'v2']);
  assert.equal(edits.draft('a'), 'v3');
  await assert.rejects(edits.save('a', { comment: 'v3' }, async () => { throw Error('offline'); }));
  assert.equal(edits.draft('a'), 'v3');
  await save('v3');
  assert.equal(edits.draft('a'), undefined);
});
