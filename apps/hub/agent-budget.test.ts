import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Reading } from '../../shared/protocol.ts';
import { prepareContext } from './ai.ts';
import { citationChars } from './context-budget.ts';
import { finishToolLoop, streamTextTools, toolKey } from './agent-loop.ts';
import { AgentSession, type AgentTools } from './agent-session.ts';
import { conversationPage, queryTerms, trimToSentenceEnd } from './evidence-text.ts';
import type { Store } from './store.ts';

const context = {
  versionId: 'v', title: 'Document', citations: [], history: [], hash: 'test', imageAssets: [],
  toolScope: { document: true, notes: true, library: false, web: false },
};
const input = { id: 'q', question: 'What do my annotations say?' };
const tools: AgentTools = {
  searchDocument: async () => [], readPageRange: async () => [], searchLibrary: async () => [],
  searchWeb: async () => [], fetchWebpage: async () => null,
  getNotesAndAnnotations: async () => ({ annotations: [], note: '', insightCount: 0 }),
};

test('bounded terms preserve compound words and the first 20 distinct words', () => {
  assert.ok(queryTerms('试一下 RF-Genesis_v2 RF-GENESIS_v2').includes('rf-genesis_v2'));
  assert.deepEqual(queryTerms('a 🧠 中文', false), ['中文']);
  const terms = Array.from({ length: 30 }, (_, i) => 'word' + i);
  assert.deepEqual(queryTerms('word0 WORD0 ' + terms.join(' ')), terms.slice(0, 20));
  assert.equal(trimToSentenceEnd('abc😌reply', 4), 'abc');
});

test('web snippets, titles and URLs share the remaining evidence budget', () => {
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'web', title: 'A' },
    annotations: [], turns: [], insights: [], note: null, noteRevision: 0,
  };
  const result = { title: 'Research', url: 'https://example.org/page', snippet: 'x'.repeat(600) };
  const { citations } = prepareContext({} as Store, reading, { ...input, includeDocument: false }, 200, [
    { ...result, url: result.url + 'a'.repeat(201) }, result, { ...result, title: 'Next' },
  ]);
  assert.deepEqual(citations.map(c => [c.id, c.url]), [['W1', result.url]]);
  assert.ok(citations[0]!.text.includes('xxx'));
  assert.ok(citations.reduce((n, c) => n + citationChars(c), 0) <= 200);
});

test('annotation ranking preserves relevance and newest-first ties', () => {
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'web', title: 'A' },
    turns: [], insights: [], note: null, noteRevision: 0,
    annotations: Array.from({ length: 10 }, (_, i) => ({
      id: String(i), versionId: 'v', color: 'amber', comment: '',
      anchor: { start: i, prefix: '', suffix: '', pageHash: 'hash', exact: (i === 0 ? 'term value ' : i === 2 ? 'term ' : '') + i },
    })),
  };
  const ask = (includeNotes?:boolean) => prepareContext({ archive: () => '' } as unknown as Store, reading,
    { id: 'q', question: 'term value', includeNotes }).citations.map(c => c.text);
  assert.deepEqual(ask(), ['term value 0', 'term 2']);
  assert.deepEqual(ask(true), ['term value 0', 'term 2', '9', '8', '7', '6']);
  assert.deepEqual(ask(false), []);
});

test('legacy replies cannot pass an unrelated selection on to another turn', () => {
  const code = { start: 0, prefix: '', suffix: '', pageHash: 'hash', exact: 'x.transpose(1, 0)' };
  const old = { ...code, exact: '剪枝图', imageAsset: 'old.png' };
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'web', title: 'A' },
    annotations: [], insights: [], note: null, noteRevision: 0,
    turns: [{ id: 'wrong', question: '讲解一下', selection: code, answer: '旧回答 [E3]',
      citations: [{ id: 'E3', kind: 'selection', versionId: 'v', anchor: old, text: old.exact }] }],
  };
  const store = { archive: () => '', hasAsset: () => true } as unknown as Store;
  for (const extra of [{}, { includeHistory: true, selection: { ...code, exact: '逐元素操作' } }]) {
    const next = prepareContext(store, reading, { id: 'next', question: '为什么？', ...extra });
    assert.deepEqual(next.imageAssets, []);
    assert.equal(next.history[0]?.answer.trim(), '旧回答');
    assert.ok(!next.citations.some(c => c.anchor?.imageAsset));
  }
});

test('repeated follow-ups share one selection without crowding out the original document', () => {
  const anchor = { start: 0, prefix: '', suffix: '', pageHash: 'hash', exact: 'x'.repeat(3000) };
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'web', title: 'A' },
    annotations: [], insights: [], note: null, noteRevision: 0,
    turns: Array.from({ length: 6 }, (_, i) => ({
      id: String(i), question: 'Explain', selection: i ? null : anchor, answer: 'answer [E' + (i + 1) + ']',
      citations: [{ id: 'E' + (i + 1), kind: 'selection', versionId: 'v', anchor, text: anchor.exact }],
    })),
  };
  const store = { archive: () => 'Surrounding passage' } as unknown as Store;
  const result = prepareContext(store, reading, { id: 'next', question: 'Why?' });
  assert.deepEqual(result.citations.map(c => c.text), [anchor.exact, 'Surrounding passage']);
  assert.equal(result.history.length, 6);
  assert.ok(result.history.every(turn => turn.answer === 'answer [E1]'));
});

test('a multi-page PDF question reads the index once and preserves both requested pages', () => {
  let reads = 0;
  const store = {
    pdfIndex() { reads++; return { totalPages: 3, indexedPages: 3, textPages: 3, textChars: 200, headings: [] }; },
    pdfPages: (_id: string, page: number) => [{ page, text: 'The page contains evidence number ' + page }],
  } as unknown as Store;
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'pdf', title: 'PDF' }, annotations: [],
    turns: [], insights: [], note: null, noteRevision: 0,
  };
  const result = prepareContext(store, reading, { id: 'q', question: '比较第 1 页和第 2 页' });
  assert.equal(reads, 1);
  assert.deepEqual(result.citations.map(c => c.anchor?.page), [1, 2]);
});

test('equivalent tool calls stop the loop without suppressing a new page', () => {
  const call = (startPage: number, endPage: number) => ({
    toolName: 'read_document_page', input: { startPage, endPage },
  });
  assert.equal(toolKey('search_document', { query: ' x ', page: 2 }), toolKey('search_document', { page: 2, query: 'x' }));
  assert.equal(toolKey('search_document', {query:'x',page:2}), toolKey('search_document',{query:'x',page:2,endPage:2}));
  assert.equal(toolKey('search_document', {query:'x',endPage:2}), toolKey('search_document',{query:'x',page:1,endPage:2}));
  assert.notEqual(toolKey('search_document',{query:'x'}), toolKey('search_document',{query:'x',page:1}));
  assert.equal(toolKey('get_document_outline', {}), toolKey('get_document_outline', { offset: 0 }));
  const first = { toolCalls: [call(3, 60)] };
  assert.ok(finishToolLoop([first, { toolCalls: [call(3, 5)] }]));
  assert.ok(!finishToolLoop([first, { toolCalls: [call(3, 5), call(6, 8)] }]));
});

test('earlier answers have bounded pages with offsets into the original answer', () => {
  const url = 'https://example.com/' + 'a'.repeat(800);
  const answer = 'x'.repeat(4999) + '🎉' + '[W1]'.repeat(15) + 'done';
  const turn = { answer, question: 'q', citations: [{ id: 'W1', text: 'x', kind: 'web' as const, url, versionId: 'v' }] };
  let visible = '';
  for (let offset = 0; ; ) {
    const page = conversationPage(turn, offset);
    assert.ok(page.text.length <= 5000);
    assert.ok(!/[\uD800-\uDFFF]/u.test(page.text));
    visible += page.text;
    if (!page.more) break;
    assert.ok(page.nextOffset && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(visible, answer.replaceAll('[W1]', ' (' + url + ')'));
});

test('conversation tools preserve literal markers and expand grouped links across a page boundary', () => {
  const answer = 'x'.repeat(4998) + '[W1，W2]\n~~~ts\nconst a = [W1]\n~~~';
  const citations = ['W1','W2'].map(id => ({id, url: 'https://example.org/' + id, kind: 'web' as const, text:'ok',versionId:'v'}));
  const turn = { answer, citations, question: 'Explain' };
  const first = conversationPage(turn, 0);
  assert.equal(first.nextOffset, 4998);
  const last = conversationPage(turn, first.nextOffset!);
  assert.equal(last.text, ' (https://example.org/W1) (https://example.org/W2)\n~~~ts\nconst a = [W1]\n~~~');
  assert.equal(last.more, false);
});

for (const retained of [false, true]) {
  test('text tools preserve complete rows and reuse only retained context, retained=' + retained, async () => {
    const rows = ['first 🎉'.repeat(900), 'second'].map(comment => ({ color: 'red', exact: 'quote', comment }));
    let reads = 0;
    const agent = new AgentSession(context, { ...tools, getNotesAndAnnotations: async () => {
      reads++;
      return { note: 'draft', insightCount: 0, annotations: rows };
    } }, input);
    let step = 0;
    let tag = '';
    const run = async function* (guide: string, results: string) {
      if (!step) {
        assert.equal(results, '');
        tag = guide.match(/<pellucid-call-[^>]+>/)![0];
      } else {
        assert.ok(guide.includes(tag));
        assert.equal(guide.includes('search_document('), !retained);
        const frames = results.split('\n').map(line => JSON.parse(line));
        assert.equal(frames.length, retained ? 1 : step);
        const { result } = frames.at(-1);
        assert.deepEqual(result.annotations, [rows[step - 1]]);
        assert.equal(result.note, step === 1 ? 'draft' : '');
        assert.equal(result.nextOffset, step === 1 ? 1 : undefined);
      }
      if (step++ === 2) yield 'answer';
      else yield tag + JSON.stringify({ name: 'get_annotations_and_notes', input: step === 1 ? {} : { offset: 1 } });
    };
    const output = [];
    for await (const chunk of streamTextTools({ agent, question: input.question }, AbortSignal.timeout(3000), run, retained)) output.push(chunk);
    assert.equal(step, 3);
    assert.equal(reads, 1);
    assert.deepEqual(output.at(-1), { kind: 'text', text: 'answer' });
  });
}

test('outline pages keep all headings, then page previews, from one snapshot', async () => {
  const headings = Array.from({ length: 300 }, (_, page) => ({ page, level: 1, text: 'Section ' + page }));
  const pages = [{ page: 30, preview: 'reading' }];
  let reads = 0;
  const agent = new AgentSession(context, { ...tools, getOutline: async () => {
    reads++;
    return { headings, pages, totalPages: 300 };
  } }, input);
  const signal = AbortSignal.timeout(3000);
  const tool = agent.buildSdkTools([], signal).get_document_outline!;
  const sections = [], previews = [];
  for (let offset = 0; ; ) {
    const result = await tool.execute!({ offset }, { toolCallId: 'o', messages: [], abortSignal: signal, context: {} });
    assert.ok('headings' in result);
    assert.ok(JSON.stringify(result).length < 6000);
    sections.push(...result.headings);
    previews.push(...result.pages);
    if (!result.nextOffset) break;
    assert.ok(result.nextOffset > offset);
    offset = result.nextOffset;
  }
  assert.deepEqual(sections, headings);
  assert.deepEqual(previews, pages);
  assert.equal(reads, 1);
});

test('an oversized response never leaks partial JSON or an unseen citation into follow-ups', async () => {
  const agent = new AgentSession(context, { ...tools, searchDocument: async () =>
    Array.from({ length: 32 }, (_, page) => ({ text: page + 'a'.repeat(1000), page })),
  }, input);
  const run = async function* (guide: string, results: string) {
    if (!results) {
      yield guide.match(/<pellucid-call-[^>]+>/)![0] + JSON.stringify({ name: 'search_document', input: { query: 'term' } });
      return;
    }
    assert.match(JSON.parse(results).result.error, /过长/);
    yield 'answer';
  };
  const output = [];
  for await (const chunk of streamTextTools({ agent, question: input.question }, AbortSignal.timeout(3000), run)) output.push(chunk);
  assert.ok(output.every(chunk => typeof chunk === 'string' || chunk.kind !== 'citation'));
  assert.deepEqual(output.at(-1), { kind: 'text', text: 'answer' });
});

test('a narrower retry after an oversized result emits every citation shown to the model', async () => {
  // JSON escaping makes the three-page result too large. Page one alone fits.
  const hits = Array.from({ length: 12 }, (_, i) => ({ page: 1 + Math.floor(i / 4), text: i + '"'.repeat(1050) }));
  const agent = new AgentSession(context, { ...tools, readPageRange: async (start, end = start) =>
    hits.filter(hit => hit.page >= start && hit.page <= end),
  }, input);
  const emitted: string[] = [];
  const run = async function* (guide: string, results: string) {
    const frames = results ? results.split('\n').map(line => JSON.parse(line).result) : [];
    if (frames.length < 2) {
      if (frames.length) {
        assert.match(frames[0].error, /过长/);
        assert.deepEqual(emitted, []);
      }
      yield guide.match(/<pellucid-call-[^>]+>/)![0] + JSON.stringify({
        name: 'read_document_page', input: { startPage: 1, endPage: frames.length ? 1 : 3 },
      });
      return;
    }
    const passages = frames[1].passages as { id: string; text: string }[];
    assert.deepEqual(passages.map(p => p.text), hits.slice(0, 4).map(hit => hit.text));
    assert.deepEqual(emitted, passages.map(p => p.id));
    yield 'answer';
  };
  for await (const chunk of streamTextTools({ agent, question: input.question }, AbortSignal.timeout(3000), run)) {
    if (typeof chunk !== 'string' && chunk.kind === 'citation') emitted.push(chunk.citation.id);
  }
  assert.equal(new Set(emitted).size, 4);
});

test('discarding a web result keeps published citations and reuses the cached search on retry', async () => {
  const first = { title: 'Published', url: 'https://example.org/a', snippet: 'A' };
  const second = { title: 'Pending', url: 'https://example.org/b#section', snippet: 'B' };
  let searches = 0;
  const agent = new AgentSession({ ...context, toolScope: { ...context.toolScope, web: true } },
    { ...tools, searchWeb: async query => { searches++; return query === 'initial' ? [first] : [first, second]; } },
    { ...input, webSearch: true });
  const signal = AbortSignal.timeout(3000);
  const published = await agent.lookup({ query: 'initial' }, signal);
  const pending = await agent.lookup({ query: 'expanded' }, signal);
  assert.equal(published[0].id, 'W1');
  assert.equal(pending[0].id, 'W2');
  agent.discardUnsentCitations(pending);
  const retry = await agent.lookup({ query: 'expanded' }, signal);
  assert.deepEqual(retry.map(c => [c.id, c.url]), [['W2', second.url]]);
  assert.equal(searches, 2);
});
