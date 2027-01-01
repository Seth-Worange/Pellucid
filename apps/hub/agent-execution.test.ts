import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Citation } from '../../shared/protocol.ts';
import { toolProgress } from './agent-loop.ts';
import { AgentSession, type AgentTools } from './agent-session.ts';

const options = { toolCallId: 'test', messages: [], context: {} };
const url = 'https://example.org/study';
const sourceId = '35d09bd3-f3e7-46b4-8642-37fb0624430f';

function setup(overrides: Partial<AgentTools>, signal = new AbortController().signal) {
  const agent = new AgentSession({
    versionId: 'v', title: 'Document', history: [], citations: [], imageAssets: [], hash: 'test',
    toolScope: { web: true, notes: true, library: true, document: true },
  }, {
    searchDocument: async () => [], readPageRange: async () => [], searchLibrary: async () => [],
    searchWeb: async () => [], fetchWebpage: async () => null,
    getNotesAndAnnotations: async () => ({ annotations: [], note: '', insightCount: 0 }),
    ...overrides,
  }, { id: 'q', question: 'Explain ' + url });
  const pending: Citation[] = [];
  return { agent, pending, tools: agent.buildSdkTools(pending, signal) };
}

test('a canceled caller cannot stage notes, use cached results or consume the read budget', async () => {
  let reads = 0, writes = 0;
  const { tools } = setup({
    stageNote: () => { writes++; },
    searchDocument: async () => { reads++; return []; },
  });
  const reason = new DOMException('deadline', 'TimeoutError');
  const canceled = { ...options, abortSignal: AbortSignal.abort(reason) };
  const read = async (i: number, opts = options) => tools.search_document!.execute!({ query: String(i) }, opts);
  await read(0);
  await assert.rejects(async () => tools.append_reading_note!.execute!({ markdown: 'text' }, canceled), err => err === reason);
  for (let i = 0; i < 17; i++) await assert.rejects(read(i, canceled), err => err === reason);
  assert.equal(writes, 0);
  assert.equal(reads, 1);
  for (let i = 1; i < 16; i++) assert.deepEqual(await read(i), { passages: [] });
  assert.equal(reads, 16);
  assert.ok('error' in await read(16));
});

test('turn cancellation interrupts a pending host read even with a separate SDK signal', async () => {
  const turn = new AbortController();
  const dispatch = Promise.withResolvers<AbortSignal>();
  const response = Promise.withResolvers<{ title: string; url: string; excerpt: string }>();
  const { tools, pending } = setup({ fetchWebpage: async (_, signal) => {
    dispatch.resolve(signal);
    return response.promise;
  } }, turn.signal);
  const execute = async () => tools.fetch_webpage!.execute!({ url }, { ...options, abortSignal: new AbortController().signal });
  let error: unknown;
  const result = execute().catch(err => { error = err; });
  const hostSignal = await dispatch.promise;
  turn.abort(new Error('stop'));
  await setImmediate();
  const interrupted = error === turn.signal.reason;
  response.resolve({ title: 'Study', url, excerpt: 'late result' });
  await result;
  assert.ok(interrupted);
  assert.ok(hostSignal.aborted);
  assert.deepEqual(pending, []);
});

test('a canceled queued search releases its slot immediately and an actual dispatch still counts', async () => {
  const queries: string[] = [];
  const { tools } = setup({ searchWeb: async query => { queries.push(query); return []; } });
  const read = async (query: string, abortSignal?: AbortSignal) =>
    tools.web_search!.execute!({ query }, { ...options, abortSignal });
  const sdk = new AbortController();
  const first = read('first');
  const canceled = read('skipped', sdk.signal);
  sdk.abort(new DOMException('deadline', 'TimeoutError'));
  const replacement = read('second');
  await Promise.all([first, assert.rejects(canceled, err => err === sdk.signal.reason), replacement]);
  assert.ok('error' in await read('third'));
  assert.deepEqual(queries, ['first', 'second']);
});

test('empty web results suggest a new query only while a dispatch is available', async () => {
  const { tools } = setup({});
  const read = async (query: string) => tools.web_search!.execute!({ query }, options);
  const first = await read('one');
  const second = await read('two');
  const replay = await read('one');
  assert.ok('hint' in first && first.hint?.includes('关键词'));
  for (const result of [second, replay]) {
    assert.ok('hint' in result && result.hint);
    assert.match(result.hint, /已有证据/);
    assert.doesNotMatch(result.hint, /重试/);
  }
});

test('an interrupted dispatch is not replayed but still counts against the web budget', async () => {
  const sdk = new AbortController();
  const response = Promise.withResolvers<{ title: string; url: string; snippet: string }[]>();
  let calls = 0;
  const { tools, pending } = setup({
    searchWeb: async () => ++calls === 1 ? response.promise : [{ title: 'Study', url, snippet: 'fresh' }],
  });
  const read = async (query: string, abortSignal?: AbortSignal) =>
    tools.web_search!.execute!({ query }, { ...options, abortSignal });
  const first = read('study', sdk.signal);
  await setImmediate();
  sdk.abort(new DOMException('deadline', 'TimeoutError'));
  await assert.rejects(first, err => err === sdk.signal.reason);
  await read('study');
  response.resolve([{ title: 'Study', url, snippet: 'late' }]);
  await setImmediate();
  assert.ok('error' in await read('another'));
  assert.equal(calls, 2);
  assert.equal(pending.length, 1);
  assert.match(pending[0].text, /fresh/);
});

test('canceling one reader does not cancel a shared dispatch or register evidence for that reader', async () => {
  const sdk = new AbortController();
  const hits = Promise.withResolvers<{ text: string }[]>();
  let reads = 0;
  const { tools, pending } = setup({ searchDocument: async () => { reads++; return hits.promise; } });
  const read = async (abortSignal?: AbortSignal) => tools.search_document!.execute!({ query: 'topic' }, { ...options, abortSignal });
  const first = read(sdk.signal);
  const second = read();
  await setImmediate();
  sdk.abort();
  const canceled = assert.rejects(first, err => err === sdk.signal.reason);
  hits.resolve([{ text: 'evidence' }]);
  await canceled;
  assert.deepEqual(await second, { passages: [{ id: 'E1', text: 'evidence', page: undefined }] });
  assert.equal(reads, 1);
  assert.equal(pending.length, 1);
});

test('library dispatch and loop termination agree on keyword searches and page reads', async () => {
  const reads: unknown[] = [];
  const { tools } = setup({
    searchLibrary: async () => [{ sourceId, title: 'Book', kind: 'pdf', hitKind: 'text', excerpt: 'hit' }],
    readLibrarySource: async (_, query, page) => {
      reads.push([query, page]);
      return { sourceId, title: 'Book', versionId: 'v2', kind: 'pdf', passages: [] };
    },
  });
  await tools.search_library!.execute!({ query: 'Book' }, options);
  const inputs = [{ sourceId, query: ' topic ', startPage: 3 }, { sourceId, query: 'topic' },
    { sourceId }, { sourceId, query: ' ', startPage: 1 }, { sourceId, startPage: 2 }];
  await Promise.all(inputs.map(input => tools.read_library_source!.execute!(input, options)));
  assert.deepEqual(reads, [['topic', undefined], [undefined, 1], [undefined, 2]]);
  const steps = inputs.map(input => ({ toolCalls: [{ toolName: 'read_library_source', input }] }));
  assert.equal(toolProgress([steps[0], steps[1]]), 'finish');
  assert.equal(toolProgress([steps[2], steps[3]]), 'finish');
  assert.equal(toolProgress([steps[3], steps[4]]), 'continue');
  assert.equal(toolProgress([steps[0], steps[2]]), 'continue');
});

test('web references skip repeated text but deliver the full body after a clipped direct lookup', async () => {
  const title = 'Study', snippet = 'summary'.repeat(50), excerpt = 'details '.repeat(300);
  const { agent, tools, pending } = setup({
    searchWeb: async () => [{ title, url, snippet }],
    fetchWebpage: async () => ({ title, url, excerpt }),
  });
  const search = async (query: string) => tools.web_search!.execute!({ query }, options);
  assert.deepEqual(await search('study'), { results: [{ id: 'W1', title, url, snippet }] });
  assert.deepEqual(await search('topic'), { results: [{ id: 'W1', title, url, alreadyProvided: true }] });
  const [direct] = await agent.lookup({ url }, new AbortController().signal);
  assert.equal(direct.id, 'W2');
  assert.ok(direct.text.length < excerpt.length);
  const fetch = async () => tools.fetch_webpage!.execute!({ url }, options);
  assert.deepEqual(await fetch(), { id: 'W2', title, url, excerpt });
  assert.deepEqual(await fetch(), { id: 'W2', title, url, alreadyProvided: true });
  assert.deepEqual(pending.map(citation => citation.id), ['W1']);
});
