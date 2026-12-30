import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Citation } from '../../shared/protocol.ts';
import { modelFromConfig } from './ai.ts';
import { finishToolLoop, streamTextTools } from './agent-loop.ts';
import { AgentSession, type AgentTools } from './agent-session.ts';
import { HttpError, openStore, type Store } from './store.ts';
import { prepareDocumentSearch, type SourceSnapshot } from './document-search.ts';

const context = {
  sourceId: 's', versionId: 'v', title: 'Document', history: [], citations: [], imageAssets: [], hash: 'test',
  toolScope: { web: false, notes: false, library: false, document: true },
};
const input = { id: 'q', question: 'Compare the six pages.' };
const tools: AgentTools = {
  searchDocument: async () => [], readPageRange: async () => [], searchLibrary: async () => [],
  searchWeb: async () => [], fetchWebpage: async () => null,
  getNotesAndAnnotations: async () => ({ annotations: [], note: '', insightCount: 0 }),
};
const options = { toolCallId: 'test', messages: [], context: {} };

test('parallel equivalent searches share dispatches but different ranges preserve their evidence', async () => {
  const calls: unknown[] = [];
  const agent = new AgentSession(context, {...tools, searchDocument: async (q,page,end) => {
    calls.push([q,page,end]);
    return [{text:'Passage ' + page,page}];
  }},input);
  const pending:Citation[] = [];
  const tool = agent.buildSdkTools(pending,AbortSignal.timeout(3000)).search_document!;
  const run = (page?:number,endPage?:number) => tool.execute!({query:' q ',page,endPage},options);
  await Promise.all([run(2), run(2,2), run(undefined,2), run(1,2), run()]);
  assert.deepEqual(calls,[['q',2,2],['q',1,2],['q',undefined,undefined]]);
  assert.equal(pending.length,3);
});

test('a fresh search reuses PDF units, fills unused slots once and replays the original IDs', async () => {
  const source = {id:'s', kind:'pdf' as const, versionId:'v', url:'file:///book', title:'Book'};
  const snapshot: SourceSnapshot = {
    archive: () => assert.fail('unexpected PDF archive read'),
    index: {versionId:'v', totalPages:12, indexedPages:12, textPages:12, textChars:120, headings:[], digest:'x'},
  };
  let reads = 0, searches = 0;
  const store = {pdfPages: (_:string, start:number, end:number) => {
    reads++;
    return Array.from({length:end-start+1}, (_,i) => ({page:start+i, text:'shared term'}));
  }} as unknown as Store;
  const search = (q:string, p?:number, end?:number) =>
    prepareDocumentSearch(store, source, undefined, undefined, q, p, end, snapshot.archive, snapshot);
  const citations = search('term').results().map((hit,i): Citation => ({
    id:'E'+(i+1), versionId:'v', kind:'document', text:hit.text, anchor:hit.anchor,
  }));
  const session = new AgentSession({...context, citations}, {...tools, searchDocument: async (q,p,end,seen) => {
    searches++;
    return search(q,p,end).results(undefined,seen);
  }}, input);
  const pending: Citation[] = [];
  const tool = session.buildSdkTools(pending, AbortSignal.timeout(3000)).search_document!;
  const run = () => tool.execute!({query:'term'}, options);
  const first = await run();
  assert.deepEqual(pending.map(c => c.anchor?.page), [6,7,8,9,10]);
  assert.deepEqual(pending.map(c => c.id), ['E6','E7','E8','E9','E10']);
  assert.ok(first && 'passages' in first);
  assert.equal(first.passages?.length, 10);
  const again = await run();
  assert.ok(again && 'passages' in again);
  assert.ok(again.passages?.every(p => p.alreadyProvided && !('text' in p)));
  assert.equal(searches, 1);
  assert.equal(reads, 1);
  assert.equal(pending.length, 5);
  assert.deepEqual(search('term', 11, 12).results().map(p => p.page), [11,12]);
  assert.equal(reads, 2);
  assert.equal(search('term').texts.length, 12);
  assert.equal(reads, 2);
});

type Transport = 'native' | 'stateless' | 'retained';
type Call = { name: string; input: object };

// Follow a fixed tool script until the host asks for a final answer. Measure
// UTF-8 tool message content as delivered, including any history replays.
async function replay(transport: Transport, available: AgentTools, calls: Call[], scope = context.toolScope) {
  const signal = AbortSignal.timeout(5000);
  const active = { ...context, toolScope: scope };
  const batches: { id: string; page: number; text?: string }[][] = [];
  const redirects: number[] = [];
  let requests = 0, bytes = 0;
  function next(guide: string, final: boolean) {
    requests++;
    if (guide.includes('检索只命中了已有证据')) redirects.push(requests);
    return final ? undefined : calls[requests - 1];
  }
  const native = modelFromConfig({ baseUrl: 'http://localhost:9000/v1', model: 'glm-5.3', fetchImpl: async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    const messages: { role: string; content: string }[] = payload.messages;
    const results = messages.filter(m => m.role === 'tool');
    assert.equal(results.length, requests);
    for (const result of results) bytes += Buffer.byteLength(result.content);
    if (results.length) batches.push(JSON.parse(results.at(-1)!.content).passages ?? []);
    const call = next(messages[0].content, payload.tool_choice === 'none');
    const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: 'call' + requests,
      function: { name: call.name, arguments: JSON.stringify(call.input) } }] } : { content: 'Done.' };
    const data = JSON.stringify({ choices: [{ delta, finish_reason: call ? 'tool_calls' : 'stop' }] });
    return new Response('data: ' + data + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const run = async function* (guide: string, results: string) {
    bytes += Buffer.byteLength(results);
    const current = results.split('\n').at(-1)!;
    if (current.startsWith('{')) batches.push(JSON.parse(current).result.passages ?? []);
    const call = next(guide, guide.includes('工具已结束'));
    yield call ? guide.match(/<pellucid-call-[^>]+>/)![0] + JSON.stringify(call) : 'Done.';
  };
  const output = transport === 'native' ? native(input, active, signal, undefined, available)
    : streamTextTools({ question: input.question, agent: new AgentSession(active, available, input) }, signal, run, transport === 'retained');
  const citations: Citation[] = [];
  let answer = '';
  for await (const chunk of output) {
    if (typeof chunk === 'string') answer += chunk;
    else if (chunk.kind === 'text') answer += chunk.text;
    else if (chunk.kind === 'citation') citations.push(chunk.citation);
  }
  assert.equal(answer, 'Done.');
  return { requests, bytes, batches, redirects, citations };
}

for (const transport of ['native', 'stateless', 'retained'] as const) {
  test('overlapping page reads preserve every passage once, ' + transport, async t => {
    const pages = Array.from({ length: 12 }, (_, i) => ({
      page: 1 + Math.floor(i / 2),
      text: 'Section ' + (i + 1) + '. ' + 'The sample includes both groups and reports the mean for each group. '.repeat(8).trim(),
    }));
    const available: AgentTools = { ...tools, readPageRange: async (start, end = start) =>
      pages.filter(row => row.page >= start && row.page <= end) };
    const calls = [1, 2, 3, 4].map(startPage => ({
      name: 'read_document_page', input: { startPage, endPage: startPage + 2 },
    }));
    const { requests, bytes, batches, citations, redirects } = await replay(transport, available, calls);
    const full = batches.flat().filter(row => row.text !== undefined);
    t.diagnostic(JSON.stringify({ transport, requests, bytes, hits: batches.flat().length, fullTexts: full.length, citations: citations.length }));
    assert.equal(requests, 5);
    assert.deepEqual(redirects, []);
    assert.equal(batches.length, calls.length);
    assert.deepEqual(citations.map(c => c.text), pages.map(row => row.text));
    const seen = new Map<string, string>();
    for (const [index, batch] of batches.entries()) {
      assert.deepEqual(batch.map(({ id, page, text }) => {
        if (text !== undefined) seen.set(id, text);
        return { page, text: seen.get(id) };
      }), pages.slice(2 * index, 2 * index + 6));
    }
    assert.deepEqual([...seen], citations.map(c => [c.id, c.text]));
    assert.equal(full.length, pages.length);
  });

  const searches = ['average', 'mean', 'group mean', 'sample average'].map(query => ({
    name: 'search_document', input: { query },
  }));
  test('rephrased searches with no new evidence redirect once and stop, ' + transport, async t => {
    let searchesRun = 0;
    const { requests, redirects, citations } = await replay(transport, { ...tools, searchDocument: async () => {
      searchesRun++;
      return [{ page: 1, text: 'The average was 42.' }];
    } }, searches);
    t.diagnostic(JSON.stringify({ transport, requests, searchesRun, redirects, citations: citations.length }));
    assert.equal(requests, 4);
    assert.equal(searchesRun, 3);
    assert.deepEqual(redirects, [3]);
    assert.deepEqual(citations.map(c => c.text), ['The average was 42.']);
  });

  test('a productive change of strategy keeps the remaining steps, ' + transport, async () => {
    const available: AgentTools = {
      ...tools, searchDocument: async () => [{ text: 'Summary' }],
      readPageRange: async page => [{ page, text: 'Result on page ' + page }],
    };
    const { requests, redirects, citations } = await replay(transport, available, [
      ...searches.slice(0, 2),
      { name: 'read_document_page', input: { startPage: 5 } },
      { name: 'read_document_page', input: { startPage: 6 } },
    ]);
    assert.equal(requests, 5);
    assert.deepEqual(redirects, [3]);
    assert.deepEqual(citations.map(c => c.text), ['Summary', 'Result on page 5', 'Result on page 6']);
  });

  test('recovery replay preserves the next dependent read, ' + transport, async t => {
    const page = (startPage: number) => ({ name: 'read_document_page', input: { startPage } });
    const readPageRange = async (page: number) => [{ page, text: 'page ' + page }];
    const sourceId = '5c368d34-4e36-4311-a821-1b54f264836f';
    const book = { sourceId, title: 'Study', kind: 'web' as const };
    const open = { name: 'read_library_source', input: { sourceId } };
    const search = { name: 'search_library', input: { query: 'Study' } };
    const fetch = { name: 'fetch_webpage', input: { url } };
    let attempts = 0, localReads = 0, webReads = 0;
    const transient = await replay(transport, { ...tools, readPageRange: async page => {
      if (++attempts === 1) throw new HttpError(503, 'busy');
      return readPageRange(page);
    } }, [page(1), page(1), page(2)]);
    const library = await replay(transport, {
      ...tools, readPageRange, searchLibrary: async () => [{ ...book, hitKind: 'title', excerpt: '' }],
      readLibrarySource: async () => {
        localReads++;
        return { ...book, versionId: 'other', passages: [{ text: 'library' }] };
      },
    }, [open, search, open, page(2)], { ...context.toolScope, library: true });
    const web = await replay(transport, {
      ...tools, readPageRange, searchWeb: async () => [{ title: 'Study', url, snippet: 'overview' }],
      fetchWebpage: async () => { webReads++; return { title: 'Study', url, excerpt: 'body' }; },
    }, [fetch, { name: 'web_search', input: { query: 'study' } }, fetch, page(2)], webContext.toolScope);
    const recovered = [
      transient.citations.map(c => c.text).join(',') === 'page 1,page 2',
      library.citations.map(c => c.text).join(',') === 'library,page 2',
      web.citations[1]?.text.includes('body') && web.citations[2]?.text === 'page 2',
    ];
    t.diagnostic(JSON.stringify({ transport, recovered: recovered.filter(Boolean).length, scenarios: 3,
      requests: [transient, library, web].map(run => run.requests), attempts, localReads, webReads }));
    assert.deepEqual(recovered, [true, true, true]);
    assert.deepEqual([attempts, localReads, webReads], [3, 1, 1]);
  });

  test('recovery replay refreshes a changed library version, ' + transport, async t => {
    // Keep the earlier page and budget replays runnable against v0.2.25,
    // which predates the dedicated library adapter.
    const { agentLibrary } = await import('./agent-library.ts');
    const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-agent-refresh-'));
    const store = openStore(dir.path);
    t.after(() => { store.db.close(); dir.remove(); });
    const capture = (markdown: string) => store.capture({ url, title: 'Study', markdown });
    const original = capture('Old results');
    const scope = { ...context.toolScope, library: true };
    const index = agentLibrary(store, context.sourceId, scope);
    const search = { name: 'search_library', input: { query: 'Study' } };
    const open = { name: 'read_library_source', input: { sourceId: original.id } };
    let searches = 0, reads = 0;
    const { citations, requests } = await replay(transport, {
      ...tools,
      searchLibrary: async query => { searches++; return index.searchLibrary(query); },
      readLibrarySource: async id => {
        if (++reads === 1) capture('Updated results');
        return index.readLibrarySource!(id);
      },
    }, [search, open, search, open], scope);
    t.diagnostic(JSON.stringify({ transport, requests, searches, reads, current: citations[0]?.text === 'Updated results' }));
    assert.deepEqual([searches, reads], [2, 2]);
    assert.deepEqual(citations.map(c => [c.sourceId, c.versionId, c.text]),
      [[original.id, store.source(original.id).versionId, 'Updated results']]);
  });
}

test('the 16-retrieval limit counts failed dispatches across parallel batches', async t => {
  let dispatches = 0;
  const agent = new AgentSession(context, { ...tools, searchDocument: async () => {
    dispatches++;
    throw new HttpError(503, 'temporary failure');
  } }, input);
  const search = agent.buildSdkTools([], AbortSignal.timeout(5000)).search_document!;
  for (let step = 0; step < 4; step++) {
    await Promise.all(Array.from({ length: 8 }, (_, i) => search.execute!({ query: 'term' + (step * 8 + i) }, options)));
  }
  t.diagnostic(JSON.stringify({ calls: 32, dispatches }));
  assert.equal(dispatches, 16);
});

test('parallel recovery follows call IDs even if results arrive in reverse order', () => {
  const page = (page: number) => ({ toolName: 'read_document_page', input: { startPage: page }, toolCallId: 'p' + page });
  const batch = {
    toolCalls: [page(1), page(2)],
    toolResults: [
      { toolCallId: 'p2', output: { passages: [{ id: 'E1', text: 'page 2' }] } },
      { toolCallId: 'p1', output: { error: 'busy', recovery: 'retry_once' } },
    ],
  };
  assert.equal(finishToolLoop([batch, { toolCalls: [page(1)] }]), false);
  assert.equal(finishToolLoop([batch, { toolCalls: [page(2)] }]), true);
});

test('only transient read failures allow one retry, with no raw exception text in the prompt', async () => {
  const detail = 'PRIVATE_PATH';
  for (const [error, expected] of [
    [new HttpError(403, detail), 1], [new HttpError(429, detail), 1],
    [new DOMException(detail, 'TimeoutError'), 2], [new HttpError(503, detail), 2],
    [Object.assign(new Error(detail), { code: 'ERR_SQLITE_ERROR', errcode: 5 }), 2],
  ] as const) {
    let dispatches = 0;
    const agent = new AgentSession(context, {
      ...tools, getOutline: async () => { dispatches++; throw error; },
    }, input);
    const outline = agent.buildSdkTools([], AbortSignal.timeout(5000)).get_document_outline!;
    const read = () => outline.execute!({ offset: 0 }, options);
    const first = await Promise.all([read(), read()]);
    assert.equal(dispatches, 1);
    assert.equal('recovery' in first[0] && first[0].recovery === 'retry_once', expected === 2);
    const later = [await read(), await read()];
    assert.equal(dispatches, expected);
    assert.ok(later.every(result => 'error' in result && !('recovery' in result)));
    assert.doesNotMatch(JSON.stringify([first, later]), /PRIVATE_PATH/);
  }
});

test('a refresh that no longer matches cannot restore permission to a stale source', async () => {
  const scope = { ...context.toolScope, library: true };
  const item = { sourceId: '5c368d34-4e36-4311-a821-1b54f264836f', title: 'Study', kind: 'web', hitKind: 'title', excerpt: '' };
  let searches = 0, reads = 0;
  const agent = new AgentSession({ ...context, toolScope: scope }, {
    ...tools,
    searchLibrary: async () => ++searches === 1 ? [item] : [],
    readLibrarySource: async () => { reads++; throw new HttpError(409, 'stale'); },
  }, input);
  const sdk = agent.buildSdkTools([], AbortSignal.timeout(5000));
  const find = () => sdk.search_library!.execute!({ query: 'study' }, options);
  const read = () => sdk.read_library_source!.execute!({ sourceId: item.sourceId }, options);
  await find();
  const stale = await read();
  assert.ok('recovery' in stale && stale.recovery === 'refresh_library');
  await read();
  assert.deepEqual(await find(), { items: [] });
  await read();
  assert.equal(searches, 2);
  assert.equal(reads, 1);
});

test('stopping requires two complete batches of the same old evidence', () => {
  const prior = { passages: [{ id: 'E1', alreadyProvided: true }] };
  const step = (query: string, output: object, page?: number) => ({
    toolCalls: [{ toolName: 'search_document', input: { query, ...(page ? { page } : {}) } }],
    toolResults: [{ output }],
  });
  const first = step('average', prior);
  const again = step('mean', prior);
  assert.ok(finishToolLoop([first, again]));
  for (const other of [
    step('B', { passages: [] }), step('C', { error: 'retry' }),
    step('D', { passages: [{ id: 'E2', alreadyProvided: true }] }), step('E', prior, 2),
    { ...again, toolResults: [] },
    { toolCalls: [...again.toolCalls, ...step('F', prior).toolCalls],
      toolResults: [...again.toolResults, { output: { passages: [{ id: 'E2', text: 'New finding' }] } }] },
    { toolCalls: [...again.toolCalls, { toolName: 'calculate', input: { expression: '3 + 7' } }],
      toolResults: [...again.toolResults, { output: { value: 10 } }] },
  ]) {
    assert.ok(!finishToolLoop([first, other]));
    assert.ok(!finishToolLoop([other, first]));
  }
});

test('repeated evidence leaves an authorized note addition available', async () => {
  const notes: string[] = [];
  const request = { id: 'q', question: 'Add the finding to my notes.' };
  const agent = new AgentSession({ ...context, toolScope: { ...context.toolScope, notes: true } },
    { ...tools, searchDocument: async () => [{ text: 'The mean was 42.' }], stageNote: text => notes.push(text) }, request);
  let step = 0;
  const run = async function* (guide: string) {
    const query = ['mean', 'average', 'group mean'][step++];
    const call = query ? { name: 'search_document', input: { query } }
      : { name: 'append_reading_note', input: { markdown: 'The mean was 42.' } };
    yield guide.match(/<pellucid-call-[^>]+>/)![0] + JSON.stringify(call);
  };
  for await (const chunk of streamTextTools({ agent, question: request.question }, AbortSignal.timeout(5000), run)) {
    assert.notEqual(typeof chunk, 'string');
  }
  assert.deepEqual(notes, ['The mean was 42.']);
  assert.equal(step, 4);
});

test('a transient failure can be retried and shared cache hits remain available at the limit', async () => {
  let dispatches = 0;
  const agent = new AgentSession(context, { ...tools, searchDocument: async query => {
    if (++dispatches === 1) throw new HttpError(503, 'temporary failure');
    return [{ text: query }];
  } }, input);
  const pending: Citation[] = [];
  const sdk = agent.buildSdkTools(pending, AbortSignal.timeout(5000));
  const read = (query: string) => sdk.search_document!.execute!({ query }, options);
  const failed = await read('term');
  assert.ok('recovery' in failed && failed.recovery === 'retry_once');
  const retry = await Promise.all([read('term'), read(' term ')]);
  assert.equal(dispatches, 2);
  assert.equal(pending.length, 1);
  assert.deepEqual(retry, [
    { passages: [{ id: 'E1', page: undefined, text: 'term' }] },
    { passages: [{ id: 'E1', page: undefined, alreadyProvided: true }] },
  ]);
  await Promise.all(Array.from({ length: 14 }, (_, i) => read('different' + i)));
  const blocked = await read('new');
  assert.ok('error' in blocked && blocked.error?.includes('检索上限'));
  assert.deepEqual(await read('term'), retry[1]);
  assert.equal(dispatches, 16);
});

test('only identical evidence can use a prior reference, including in the initial context', async () => {
  const text = 'if x:\n    print(x)';
  const anchor = { exact: text, prefix: '', suffix: '', start: 0, pageHash: 'hash' };
  const current: Citation = { id: 'E1', kind: 'document', versionId: 'v', text, anchor };
  const previous = [
    current, { ...current, id: 'E2', versionId: 'old', anchor: undefined },
    { ...current, id: 'E3', sourceId: 'other', anchor: undefined },
  ];
  const distinct = [
    { text, anchor: { ...anchor, start: 1 } }, { text, anchor: { ...anchor, pageHash: 'different' } },
    { text }, { text: 'if x:\n  print(x)' }, { text, page: 1 }, { text, page: 2 },
  ];
  const pending: Citation[] = [];
  const agent = new AgentSession({ ...context, citations: previous },
    { ...tools, searchDocument: async () => [{ text, anchor }, ...distinct] }, input);
  const sdk = agent.buildSdkTools(pending, AbortSignal.timeout(5000));
  const result = await sdk.search_document!.execute!({ query: 'print' }, options);
  assert.ok('passages' in result && result.passages);
  assert.deepEqual(result.passages[0], { id: 'E1', page: undefined, alreadyProvided: true });
  assert.deepEqual(result.passages.slice(1).map(p => p.text), distinct.map(row => row.text));
  assert.deepEqual(pending.map(c => c.id), ['E4', 'E5', 'E6', 'E7', 'E8', 'E9']);
});

const webContext = { ...context, toolScope: { ...context.toolScope, web: true } };
const url = 'https://example.org/paper';

test('a fresh search and page body each cite their own evidence even for a historical URL', async () => {
  const history: Citation = { id: 'W1', versionId: 'v', kind: 'web', url, text: 'Previous result' };
  let reads = 0;
  const agent = new AgentSession({ ...webContext, citations: [history] }, {
    ...tools, searchWeb: async () => [{ title: 'Study', url, snippet: 'Short overview' }],
    fetchWebpage: async target => {
      reads++;
      assert.equal(target, url);
      return { title: 'Study', url, excerpt: 'The result was 42.' };
    },
  }, input);
  const signal = AbortSignal.timeout(5000);
  const summary = await agent.lookup({ query: 'study' }, signal);
  assert.equal(summary[0]?.id, 'W2');
  assert.match(summary[0].text, /Short overview/);
  const body = await agent.lookup({ url: url + '#methods' }, signal);
  assert.equal(body[0]?.id, 'W3');
  assert.match(body[0].text, /result was 42/);
  agent.discardUnsentCitations(body);
  const retry = await agent.lookup({ url }, signal);
  assert.equal(retry[0]?.id, 'W3');
  const pending: Citation[] = [];
  const fetchPage = agent.buildSdkTools(pending, signal).fetch_webpage!;
  const repeated = await fetchPage.execute!({ url: url + '#results' }, options);
  assert.ok('id' in repeated && repeated.id === 'W3');
  assert.deepEqual(pending, []);
  assert.equal(reads, 1);
});

test('discarded web evidence cannot authorize a page read', async () => {
  let reads = 0;
  const agent = new AgentSession(webContext, {
    ...tools, searchWeb: async () => [{ title: 'Study', url, snippet: 'Overview' }],
    fetchWebpage: async () => { reads++; return null; },
  }, input);
  const signal = AbortSignal.timeout(5000);
  agent.discardUnsentCitations(await agent.lookup({ query: 'study' }, signal));
  await agent.lookup({ url }, signal);
  assert.equal(reads, 0);
});

test('a required web lookup still repairs a skipped tool frame before showing an answer', async () => {
  const request = { id: 'q', question: 'Check the latest version of Example.' };
  const searches: string[] = [];
  const agent = new AgentSession(webContext, { ...tools, searchWeb: async query => {
    searches.push(query);
    return [{ title: 'Release', url, snippet: 'Version 2' }];
  } }, request);
  assert.equal(agent.firstTool, 'web_search');
  let step = 0;
  const run = async function* (guide: string) {
    if (++step === 1) yield 'Unverified claim';
    else if (step === 2) yield guide.match(/<pellucid-call-[^>]+>/)![0] +
      JSON.stringify({ name: 'web_search', input: { query: 'Example version' } });
    else yield 'Version 2 [W1]';
  };
  let text = '';
  for await (const chunk of streamTextTools({ agent, question: request.question }, AbortSignal.timeout(5000), run, true)) {
    if (typeof chunk === 'string') text += chunk;
    else if (chunk.kind === 'text') text += chunk.text;
  }
  assert.deepEqual(searches, ['Example version']);
  assert.equal(text, 'Version 2 [W1]');
});

test('both tool protocols stop on equivalent web requests while allowing a different target', async () => {
  const search = (query: string) => ({ toolName: 'web_search', input: { query } });
  const fetchPage = (url: string) => ({ toolName: 'fetch_webpage', input: { url } });
  const first = { toolCalls: [search('Sample  Query'), fetchPage(url + '#methods')] };
  const repeat = { toolCalls: [search(' sample query '), fetchPage(url + '#results')] };
  assert.ok(finishToolLoop([first, repeat]));
  assert.ok(!finishToolLoop([first, { toolCalls: [fetchPage(url + '?page=2')] }]));
  assert.ok(!finishToolLoop([{ toolCalls: [search('sample\nquery')] }, { toolCalls: [search('sample query')] }]));
  const agent = new AgentSession(webContext, tools, input);
  let requests = 0;
  const run = async function* (guide: string) {
    requests++;
    if (guide.includes('工具已结束')) { yield 'Done.'; return; }
    yield guide.match(/<pellucid-call-[^>]+>/)![0] + JSON.stringify({
      name: 'web_search', input: { query: 'Sample' + ' '.repeat(requests) + 'Query' },
    });
  };
  const output = [];
  for await (const part of streamTextTools({ agent, question: input.question }, AbortSignal.timeout(5000), run)) output.push(part);
  assert.deepEqual(output.at(-1), { kind: 'text', text: 'Done.' });
  assert.equal(requests, 3);
});
