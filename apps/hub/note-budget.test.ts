import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ContextPreview, Question } from '../../shared/protocol.ts';
import type { Answer } from './ai.ts';
import { prepareResearch, researchRequest } from './collection-research.ts';
import { addReadingMaterial, organizerContext, readingNoteContext } from './organizer.ts';
import { pdfNoteBudget, writeWholePdfNote } from './pdf-note.ts';
import { hash, openStore } from './store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-budget-'));
  const store = openStore(dir.path);
  t.after(() => { store.db.close(); dir.remove(); });
  return store;
}

function chars(context: ContextPreview) {
  return context.citations.reduce((n, c) => n + c.text.length + (c.title?.length ?? 0) + (c.url?.length ?? 0),
    context.previousNote?.length ?? 0);
}

test('whole PDF notes bound each pass, resume from cache and stop when summaries fail to shrink', async t => {
  const store = fixture(t);
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  const { id, versionId, title } = store.importPdf({ base64: bytes.toString('base64') });
  const index = store.savePdfPages(id, {
    versionId, digest: hash(bytes), previousDigest: null, totalPages: 3, startPage: 1,
    pages: ['x'.repeat(3919) + '🍊' + 'y'.repeat(100), 'Second', 'Third'],
    headings: [1, 2, 3].map(page => ({ page, level: 1, title: page === 1 ? 'A'.repeat(300) : String(page) })),
  });
  const input: Question = { id: randomUUID(), mode: 'synthesize', question: 'Compare',
    organizer: { wholePdf: true, readingNote: true, materialIds: [], baseRevision: 1, locale: 'en' } };
  const context: Parameters<Answer>[1] = {
    sourceId: id, versionId, title, history: [], imageAssets: [], hash: '', previousNote: 'n'.repeat(1000),
    citations: [{ id: 'E1', versionId, kind: 'document', title: 'Evidence', text: 's'.repeat(2990) }],
  };
  let sections = 0, merges = 0, drafts = 0;
  const answer: Answer = async function* (request, pass) {
    assert.ok(chars(pass) <= 4000);
    if (request.mode !== 'qa') {
      drafts++;
      assert.equal(pass.previousNote, context.previousNote);
      yield 'Draft';
    } else if (pass.citations[0].title === 'Section notes') {
      merges++;
      yield 'Merged';
    } else {
      sections++;
      assert.ok(pass.citations[0].text.isWellFormed());
      yield 'S'.repeat(750);
    }
  };
  const run = async (limit: number) => {
    let result = '';
    for await (const chunk of writeWholePdfNote(store, input, context, index, limit, 'test', undefined,
      answer, new AbortController().signal)) {
      if (typeof chunk === 'string') result += chunk;
    }
    return result;
  };
  assert.equal(pdfNoteBudget(120_000), 24_000);
  await assert.rejects(run(3999), { status: 400, message: /larger context/ });
  assert.equal(sections, 0);
  assert.equal(await run(4000), 'Draft');
  assert.equal(await run(4000), 'Draft');
  assert.deepEqual([sections, merges, drafts], [4, 1, 2]);
  // Simulate an older cached merge that is longer than its input.
  store.db.prepare("UPDATE pdf_note_summaries SET summary=? WHERE summary='Merged'").run('x'.repeat(3900));
  await assert.rejects(run(4000), { status: 502, message: /shortened/ });
  assert.deepEqual([sections, merges, drafts], [4, 1, 2]);
});

test('manual selections are kept intact and duplicate references cost the reading note only once', t => {
  const store = fixture(t);
  const { id, versionId } = store.capture({ title: 'Long source title', url: 'https://example.org', markdown: 'Source' });
  const selection = { exact: 'Excerpt', start: 0, pageHash: '0'.repeat(16), prefix: '', suffix: '' };
  const reading = store.reading(id);
  const saved = addReadingMaterial(store, reading, { kind: 'selection', anchor: selection });
  const input: Question = { id: randomUUID(), mode: 'synthesize', question: 'Explain', includeDocument: false,
    organizer: { materialIds: [saved.materials[0].id], baseRevision: 0, locale: 'en' } };
  const preview = organizerContext(store, reading, input, 4000);
  assert.deepEqual(organizerContext(store, reading, input, chars(preview.context)), preview);
  assert.throws(() => organizerContext(store, reading, input, chars(preview.context) - 1),
    { status: 400, message: /fewer materials/ });
  const ref = { id: 'E1', kind: 'document' as const, versionId, text: 'x'.repeat(250), title: 'Ref' };
  const turn = store.saveTurn(id, { id: randomUUID(), question: 'Q', answer: 'A',
    citations: [ref, { ...ref, id: 'E2' }, { ...ref, id: 'E3', text: 'Unique evidence' }] });
  const current = store.reading(id);
  addReadingMaterial(store, current, { kind: 'answer', turnId: turn.id });
  const auto = readingNoteContext(store, current, { ...input, organizer: { ...input.organizer!, readingNote: true } }, 1000);
  assert.ok(chars(auto) <= 1000);
  assert.equal(auto.citations.filter(c => c.text === ref.text).length, 1);
  assert.ok(auto.citations.some(c => c.text === 'Unique evidence'));
});

test('collection history leaves the minimum evidence share for every source', async t => {
  const store = fixture(t);
  const ids = ['A', 'B'].map(title => store.createNote(title, 'Papers', 'needle '.repeat(100)).id);
  const history = [{ question: 'Earlier', answer: 'Discard' }, { question: 'Q', answer: 'A'.repeat(99) }];
  const request = researchRequest.parse({ collectionId: store.library.nodes()[0].id, ids,
    mode: 'ask', question: 'needle', english: true, history });
  const run = (limit: number) => prepareResearch(store, request, limit, new AbortController().signal);
  await assert.rejects(run(439), { status: 400, message: /fewer items/ });
  const { context } = await run(540);
  assert.deepEqual(context.history, history.slice(-1));
  assert.deepEqual(context.citations.map(c => c.sourceId), ids);
  assert.ok(chars(context) + 24 * context.citations.length + 100 <= 540);
  assert.deepEqual((await run(539)).context.history, []);
  assert.deepEqual((await run(600)).context.history, history);
});
