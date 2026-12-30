import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Source } from '../../shared/protocol.ts';
import { searchDocumentPassages } from './ai.ts';
import { prepareResearch, researchRequest } from './collection-research.ts';
import type { Store } from './store.ts';

function item(title: string, kind: Source['kind'] = 'web'): Source {
  return { id: randomUUID(), versionId: randomUUID(), title, kind, url: 'https://example.org', collection: 'Review' };
}

function collection(items: Source[], readers: Partial<Store>) {
  const collectionId = 'a'.repeat(32);
  const store = {
    library: { nodes: () => [{ id: collectionId, path: 'Review' }], revision: () => 1, isZotero: () => false },
    source: (id: string) => items.find(s => s.id === id)!,
    ...readers,
  } as Store;
  return (question: string, history: { question: string; answer: string }[] = [], budget = 12_000) =>
    prepareResearch(store, researchRequest.parse({
      collectionId, ids: items.map(s => s.id), mode: 'ask', question, history,
    }), budget, new AbortController().signal);
}

test('collection follow-ups never rebind previous prose citations to newly ranked excerpts', async () => {
  const body = 'Alpha ' + 'a'.repeat(320) + '\n\nBeta ' + 'b'.repeat(320);
  const ask = collection([item('Report')], { archive: () => body });
  const first = await ask('Alpha');
  assert.equal(first.context.citations[0]?.id, 'E1');
  assert.match(first.context.citations[0]!.text, /^Alpha/);
  const literals = [
    '`[E1]` and ``literal ` [E1]``', '[E1](https://example.org)', '\\[E2]', '[W1][link]',
    '~~~ts', 'const src = [E1]', '~~~', '```', '[W2]', '```',
  ].join('\n');
  const question = 'Explain [E1]';
  const history = [
    { question, answer: 'Alpha [E1][E2] and details [E1, W2].\n' + literals },
    { question: 'Empty', answer: '[E3]' },
  ];
  const second = await ask('Beta', history);
  assert.equal(second.context.citations[0]?.id, 'E1');
  assert.match(second.context.citations[0]!.text, /^Beta/);
  assert.deepEqual(second.context.history, [{ question, answer: 'Alpha and details.\n' + literals }]);
  assert.equal(second.input.question, 'Beta');
  assert.match(history[0]!.answer, /^Alpha \[E1\]/);
  const tight = await ask('Beta', [{ question: 'A', answer: 'B [E1]' }], 222);
  assert.deepEqual(tight.context.history, [{ question: 'A', answer: 'B' }]);
});

test('same-title sources stay distinguishable to the model while saved evidence keeps original titles', async () => {
  const web = item('Study');
  const note = { ...item('Original', 'markdown'), url: 'local://note/example', noteTitleOverride: 'Study' };
  let archiveReads = 0, noteReads = 0;
  const ask = collection([web, note], {
    archive(id) {
      assert.equal(id, web.id);
      archiveReads++;
      return 'Alpha ' + 'x'.repeat(350) + '\n\nConclusion';
    },
    noteVersion() { noteReads++; return { body: 'Different subject', revision: 1 }; },
  });
  const { context, evidence } = await ask('Summarize Alpha');
  assert.equal(archiveReads, 1);
  assert.equal(noteReads, 1);
  assert.ok(context.citations.filter(c => c.sourceId === web.id).length >= 2);
  assert.ok(context.citations.some(c => c.sourceId === note.id && c.anchor?.note));
  assert.deepEqual(new Set(context.citations.map(c => c.title)), new Set(['1 · Study', '2 · Study']));
  assert.deepEqual(context.citations.map(c => ({ ...c, title: 'Study' })), evidence.citations);
  assert.deepEqual(evidence.skipped, []);
});

test('a cross-language miss still samples the source once and the next question gets a fresh snapshot', async () => {
  let reads = 0;
  const ask = collection([item('Study')], { archive: () => 'Source version ' + ++reads });
  for (let i = 1; i <= 2; i++) {
    const { context } = await ask('研究结论是什么');
    assert.equal(reads, i);
    assert.equal(context.citations[0]?.title, 'Study');
    assert.equal(context.citations[0]?.text, 'Source version ' + i);
  }
});

test('indexed PDF search and sampling reuse index metadata and stay off the full archive', async () => {
  const pdf = item('PDF', 'pdf');
  let indexes = 0;
  const page = (page: number) => ({ page, text: page === 3 ? 'Alpha' : 'Page ' + page });
  const ask = collection([pdf], {
    pdfIndex(versionId) {
      indexes++;
      return { versionId, digest: 'x', indexedPages: 6, textPages: 6, totalPages: 6, textChars: 36, headings: [] };
    },
    findPdfPages: () => [page(3)],
    pdfPages: (_, start, end) => Array.from({length:end - start + 1}, (_,i) => page(start + i)),
    archive: () => assert.fail('The index is sufficient'),
  });
  const { context } = await ask('Summarize Alpha');
  assert.equal(indexes, 1);
  assert.equal(context.citations[0]?.anchor?.page, 3);
  assert.ok(context.citations.some(c => c.anchor?.page === 6));
});

test('a complete PDF index with blank pages can still find text in the parsed archive', () => {
  const pdf: Source = { ...item('PDF', 'pdf'), parseStatus: 'parsed' };
  const store = {
    pdfIndex: () => ({ indexedPages: 2, totalPages: 2, textPages: 1, textChars: 5 }),
    pdfPages: () => [{ page: 1, text: 'Alpha' }, { page: 2, text: '' }],
    archive: () => '## 第 2 页\n\nArchivedNeedle',
  } as unknown as Store;
  const hits = searchDocumentPassages(store, pdf, undefined, undefined, 'ArchivedNeedle');
  assert.equal(hits[0]?.anchor?.page, 2);
});

test('blank index pages reuse a single parsed PDF fallback without losing page anchors', async () => {
  const pdf: Source = { ...item('PDF', 'pdf'), parseStatus: 'parsed' };
  let archives = 0;
  const ask = collection([pdf], {
    pdfIndex: versionId => ({
      versionId, digest: 'x', indexedPages: 3, textPages: 1, totalPages: 3, textChars: 5, headings: [],
    }),
    findPdfPages: () => [{ page: 3, text: 'Alpha' }],
    pdfPages: (_, start, end) => Array.from({length:end - start + 1}, (_,i) =>
      ({ page:start+i, text:start+i === 3 ? 'Alpha' : '' })),
    archive() {
      archives++;
      return '## 第 1 页\n\nFirst\n\n## 第 2 页\n\nSecond';
    },
  });
  const { context } = await ask('Summarize Alpha');
  assert.deepEqual(context.citations.map(c => c.anchor?.page), [3, 1, 2]);
  assert.equal(archives, 1);
});
