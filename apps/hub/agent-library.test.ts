import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { WEB_LIVE_ARCHIVE } from '../../shared/protocol.ts';
import { agentLibrary } from './agent-library.ts';
import { prepareContext } from './ai.ts';
import { openStore } from './store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-agent-library-'));
  const store = openStore(dir.path);
  t.after(() => { store.db.close(); dir.remove(); });
  const add = (title: string, markdown: string, url = 'https://example.org/' + randomUUID()) =>
    store.capture({ title, markdown, url });
  const active = add('Current', 'Current text');
  const scope = { library: true, document: true, notes: false, web: false };
  const tools = agentLibrary(store, active.id, scope);
  return { store, add, active, scope, tools };
}

test('agent recall includes title and separated keywords without weakening literal catalog search', async t => {
  const { store, add, active, tools } = fixture(t);
  const first = add('Study', 'Baseline ablation with dropout.');
  const same = add('Study', 'Baseline ablation with dropout.');
  const named = add('Dropout for baseline calibration', 'Methods');
  add('Partial', 'Baseline only');
  add('Unrelated', 'Other', 'https://example.org/baseline-and-dropout');
  add('Current', 'Baseline with dropout', active.url);
  store.trashSource(add('Trashed', 'Baseline with dropout').id);
  assert.deepEqual(store.searchAll('baseline dropout'), []);
  const hits = await tools.searchLibrary('baseline dropout');
  assert.deepEqual(new Set(hits.map(hit => hit.sourceId)), new Set([first.id, same.id, named.id]));
  assert.equal(hits.find(hit => hit.sourceId === named.id)?.hitKind, 'title');
  assert.equal(hits.find(hit => hit.sourceId === first.id)?.hitKind, 'document');
  assert.doesNotMatch(JSON.stringify(hits), /https:|versionId|digest|noteRevision/);
  const opened = await tools.readLibrarySource!(named.id);
  assert.equal(opened.passages[0]?.text, 'Methods');
  assert.equal(opened.versionId, named.versionId);
  assert.deepEqual(await tools.searchLibrary('   '), []);
  assert.deepEqual(await tools.searchLibrary('x'.repeat(301)), []);
});

test('short library keywords have word boundaries before limiting the source list', async t => {
  const {add,tools} = fixture(t);
  const target = add('Methods', 'AI systems');
  for (let i=0;i<15;i++) add('Results '+i,'Training details '+i);
  assert.deepEqual((await tools.searchLibrary('AI')).map(hit=>hit.sourceId), [target.id]);
});

test('one annotation-heavy item or long document cannot monopolize the six source slots', async t => {
  const { store, add, active, scope } = fixture(t);
  const annotated = add('Annotated', 'Other');
  const anchor = { exact: 'Recall test', prefix: '', suffix: '', pageHash: '0123456789abcdef', start: 0 };
  for (let i = 0; i < 15; i++) store.addAnnotation(annotated.id, { id: randomUUID(), anchor });
  add('Long', Array.from({ length: 40 }, (_, i) => 'Recall test ' + i + 'x'.repeat(320)).join('\n\n'));
  for (let i = 0; i < 6; i++) add('Other ' + i, 'Recall evidence ' + i + 'y'.repeat(300));
  const search = agentLibrary(store, active.id, { ...scope, notes: true });
  const hits = await search.searchLibrary('Recall');
  assert.equal(hits.length, 6);
  assert.equal(new Set(hits.map(hit => hit.sourceId)).size, 6);
  assert.ok(hits.some(hit => hit.hitKind === 'annotation'));
  assert.ok(hits.some(hit => hit.hitKind === 'document'));
  assert.ok(hits.every(hit => hit.excerpt.length <= 240));
});

test('exact titles survive candidate limits and link placeholders never become evidence', async t => {
  const { tools, add, scope } = fixture(t);
  const original = add('Seed', 'Older paper');
  for (let i = 0; i < 15; i++) add('Seed ' + i, 'Recent paper');
  assert.equal((await tools.searchLibrary('Seed'))[0]?.sourceId, original.id);
  const link = add('Bookmarks', WEB_LIVE_ARCHIVE);
  assert.deepEqual(await tools.searchLibrary('仅收录链接'), []);
  assert.equal((await tools.searchLibrary('bookmarks'))[0]?.sourceId, link.id);
  assert.deepEqual((await tools.readLibrarySource!(link.id)).passages, []);
  scope.library = false;
  assert.deepEqual(await tools.searchLibrary('Seed'), []);
  await assert.rejects(tools.readLibrarySource!(original.id), { status: 403 });
});

test('library scope alone never opens notes or annotations, and only this request’s visible matches can be read', async t => {
  const { store, add, active, tools } = fixture(t);
  const note = store.createNote('Private', '', 'Secret example');
  store.updateSource(note.id, { noteTitle: 'Secret caption' });
  const annotated = add('Reading', 'Public text');
  store.addAnnotation(annotated.id, { id: randomUUID(), comment: 'Secret comment',
    anchor: { exact: 'Public', prefix: '', suffix: '', pageHash: '0123456789abcdef', start: 0 } });
  const linked = add('Attached', 'Source');
  store.saveNote(linked.id, 'Secret reading note', 0);
  assert.deepEqual(await tools.searchLibrary('Secret'), []);
  const disabled = agentLibrary(store, active.id, undefined);
  assert.deepEqual(await disabled.searchLibrary('Public'), []);
  assert.equal(disabled.readLibrarySource, undefined);
  const { toolScope } = prepareContext(store, store.reading(active.id), { id: randomUUID(), question: '查找资料库的笔记和批注' });
  const permitted = agentLibrary(store, active.id, toolScope);
  const hits = await permitted.searchLibrary('Secret');
  assert.equal(hits.find(h => h.sourceId === note.id)?.title, 'Secret caption');
  assert.equal(hits.find(h => h.sourceId === annotated.id)?.hitKind, 'annotation');
  assert.equal(hits.find(h => h.sourceId === linked.id)?.hitKind, 'note');
  assert.ok((await permitted.readLibrarySource!(note.id, 'Secret')).passages[0]?.anchor?.note);
  await assert.rejects(tools.readLibrarySource!(note.id), { status: 403 });
  await assert.rejects(permitted.readLibrarySource!(active.id), { status: 403 });
  store.saveNote(note.id, 'Different body', 1);
  await assert.rejects(permitted.readLibrarySource!(note.id), { status: 409 });
});

test('indexed PDF recall handles short and mixed keywords, then checks the digest before reading', async t => {
  const { store, tools } = fixture(t);
  const pdf = store.importPdf({ title: 'PDF', base64: Buffer.from('%PDF-1.7').toString('base64') });
  const pages = { versionId: pdf.versionId, totalPages: 2, startPage: 1, pages: ['记忆', '记忆 研究 蒸馏 dropout'] };
  store.savePdfPages(pdf.id, { ...pages, previousDigest: null, digest: 'one' });
  for (const query of ['记忆 蒸馏', 'dropout 记忆']) {
    const hits = await tools.searchLibrary(query);
    assert.deepEqual(hits.map(hit => hit.sourceId), [pdf.id]);
    assert.match(hits[0]!.excerpt, /蒸馏/);
  }
  assert.equal((await tools.readLibrarySource!(pdf.id, 'dropout')).passages[0]?.anchor?.page, 2);
  store.savePdfPages(pdf.id, { ...pages, previousDigest: 'one', digest: 'two' });
  await assert.rejects(tools.readLibrarySource!(pdf.id), { status: 409 });
});

test('a library lookup cannot authorize a newer version, a deleted item or a previous archive match', async t => {
  const { store, tools, add } = fixture(t);
  const target = add('Study', 'Preliminary evidence');
  assert.equal((await tools.searchLibrary('preliminary'))[0]?.sourceId, target.id);
  add('Study', 'Updated results', target.url);
  await assert.rejects(tools.readLibrarySource!(target.id), { status: 409 });
  assert.deepEqual(await tools.searchLibrary('preliminary'), []);
  assert.equal((await tools.searchLibrary('updated'))[0]?.sourceId, target.id);
  store.trashSource(target.id);
  await assert.rejects(tools.readLibrarySource!(target.id), { status: 404 });
});
