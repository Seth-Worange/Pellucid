import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAnnotationEdits } from '../../shared/annotation-edits.ts';
import { defaultOmissions, mergeNoteChanges } from '../../shared/note-sections.ts';
import { imageAttachmentAnchor, type Question } from '../../shared/protocol.ts';
import { citationChars } from './context-budget.ts';
import { addReadingMaterial, readingNoteContext, saveNoteUpdate } from './organizer.ts';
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

test('reading notes link a figure to its caption and use the caption to retrieve the surrounding source', async t => {
  const { store } = await fixture(t);
  const source = store.capture({ title: '测量', url: 'https://example.org/figure',
    markdown: '前言。'.repeat(1800) + '\n\nCalibrationProbe: the adjusted reading was 873 K.' });
  const asset = store.saveAsset('data:image/png;base64,iVBORw0KGgo=');
  const anchor = imageAttachmentAnchor(asset, '截图');
  const versionId = source.versionId;
  store.saveTurn(source.id, { id: 'turn', question: '这个图呢，讲解一下', answer: '此图是校准数据。[E5] [E7]', selection: anchor,
    citations: [
      { id: 'E5', kind: 'document', text: 'CalibrationProbe', versionId },
      { id: 'E7', kind: 'selection', text: anchor.exact, versionId, anchor },
    ] });
  const input: Question = { id: 'draft', mode: 'synthesize', question: '整理',
    organizer: { readingNote: true, materialIds: [], baseRevision: 0 } };
  const reading = store.reading(source.id);
  const context = readingNoteContext(store, reading, input, 1800);
  assert.deepEqual(context.imageAssets, [asset]);
  const textOnly = readingNoteContext(store, reading, input, 1800, false);
  assert.deepEqual(textOnly.imageAssets, []);
  assert.ok(textOnly.citations.some(c => c.text.includes('CalibrationProbe')));
  assert.deepEqual(readingNoteContext(store, reading, {...input, includeImages:false}, 1800).imageAssets, []);
  const image = context.citations.find(c => c.anchor?.imageAsset === asset)!;
  const caption = context.citations.find(c => c.text === 'CalibrationProbe')!;
  const clue = context.citations.find(c => c.kind === 'insight')!;
  assert.ok(clue.text.includes(image.id) && clue.text.includes(caption.id));
  assert.match(clue.text, /这个图呢，讲解一下/);
  assert.ok(context.citations.some(c => c.kind === 'document' && c.text.includes('873 K')));
  for (const limit of [120, 240, 640, 1800]) {
    const preview = readingNoteContext(store, reading, input, limit);
    assert.ok(preview.citations.reduce((sum, c) => sum + citationChars(c), preview.previousNote.length) <= limit);
  }
  const proposal = saveNoteUpdate(store, reading, input, context,
    '# 测量\n\n## 校准\n\n校准结果如下。\n\n{{image:' + image.id + '}}\n\n## 示例\n\n~~~\n{{image:' + image.id + '}}\n~~~');
  assert.ok(proposal.body.includes('![阅读配图](assets/' + asset + ')'));
  assert.deepEqual(proposal.changes.find(c => c.heading === '校准')?.evidenceIds, [image.id]);
  assert.deepEqual(proposal.changes.find(c => c.heading === '示例')?.evidenceIds, []);
  assert.ok(proposal.body.includes('~~~\n{{image:' + image.id + '}}\n~~~'));
});

test('note context limits images to the latest four available figures and drops a missing screenshot', async t => {
  const { store, capture } = await fixture(t);
  const source = capture('资料');
  const assets = Array.from({ length: 5 }, (_, i) =>
    store.saveAsset('data:image/png;base64,' + Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, i]).toString('base64')));
  const input: Question = { id: 'draft', mode: 'synthesize', question: '整理',
    organizer: { readingNote: true, materialIds: [], baseRevision: 0 } };
  for (const [index, asset] of [...assets, 'a'.repeat(64) + '.png'].entries()) {
    const anchor = imageAttachmentAnchor(asset, '截图');
    store.saveTurn(source.id, { id: String(index), question: '这个图呢，讲解一下', answer: '图表' + index + ' [E1]', selection: anchor,
      citations: [{ id: 'E1', kind: 'selection', text: anchor.exact, anchor, versionId: source.versionId }] });
    if (index >= 4) {
      const context = readingNoteContext(store, store.reading(source.id), input, 6000);
      assert.deepEqual(context.imageAssets, assets.slice(-4));
      assert.ok(!context.citations.some(c => /图表[05]/.test(c.text)));
    }
  }
});

test('a partial note context can revise complete sections but never overwrite an omitted section', async t => {
  const { store, capture } = await fixture(t);
  const source = capture('缓存');
  const first = '# 缓存\n\n## 原理\n\n提前读取。';
  const longSection = '## 细节\n\n' + '关键条件。'.repeat(100);
  const original = [first, longSection, '## 结论\n\n保留原结论。'].join('\n\n');
  function draft(id: string, text: string) {
    const reading = store.reading(source.id);
    const input: Question = { id, mode: 'synthesize', question: '整理',
      organizer: { readingNote: true, materialIds: [], baseRevision: reading.noteRevision } };
    const context = readingNoteContext(store, reading, input, 800);
    const proposal = saveNoteUpdate(store, reading, input, context, text);
    return { context, proposal, saved: store.applyReadingProposal(source.id, id) };
  }
  assert.equal(draft('one', original).saved.body, original);
  const second = draft('two', '# 缓存\n\n## 原理\n\n提前计算。\n\n## 细节\n\n只保留开头。\n\n## 结论\n\n改写结论。\n\n## 实验\n\n新发现。');
  assert.equal(second.context.previousNote, first);
  assert.deepEqual(second.proposal.changes.map(change => change.heading), ['原理', '实验']);
  assert.equal(second.saved.body, original.replace('提前读取', '提前计算') + '\n\n## 实验\n\n新发现。');
  assert.equal(second.proposal.body, second.saved.body);
});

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
