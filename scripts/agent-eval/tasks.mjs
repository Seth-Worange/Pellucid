import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { modelFromConfig, prepareContext } from '../../apps/hub/ai.ts';
import { prepareDocumentSearch, readDocumentPageRange } from '../../apps/hub/document-search.ts';
import { openStore } from '../../apps/hub/store.ts';
import { withPdf } from './fixture.mjs';

const {values} = parseArgs({options: {endpoint: {type: 'string'}, model: {type: 'string'}, repeat: {type: 'string'},
  bridges: {type:'boolean'}, codex: {type:'boolean'}}});
const repeat = Number(values.repeat ?? 1);
const offline = !values.codex && values.endpoint === undefined && values.model === undefined;
const endpoint = URL.parse(values.endpoint ?? '');
if (!Number.isSafeInteger(repeat) || repeat < 1 || (offline && repeat !== 1)) throw Error('Invalid --repeat');
if (values.codex && (!values.model?.trim() || values.endpoint || !values.bridges || repeat !== 1))
  throw Error('Use --codex --model NAME --bridges for one small synthetic suite');
if (!offline && !values.codex && (!values.model?.trim() || !endpoint || !['http:', 'https:'].includes(endpoint.protocol)
  || !['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname)
  || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)) {
  throw Error('Supply both --endpoint http://127.0.0.1:1234/v1 and --model NAME, or neither for offline checks');
}
if (endpoint?.hostname === 'localhost') endpoint.hostname = '127.0.0.1';

// Examples exercise the scorer offline. Never send them or the relevant pages to the model.
const cases = values.bridges ? [
  ['b1','31天',/^(?:31|三十一)天$/],
  ['b2','18 months',/^(?:18|eighteen)months?$/i],
  ['b3','未说明'],
] : [
  ['q004', '六小时', /^(?:六|6)个?小时$/],
  ['q010', 'side', /^side(?:字段)?$/i],
  ['q013', '六角括号，校勘包中的 XML 文件', /^六角括号,?(?:校勘包(?:中?的)?)?xml(?:文件)?$/i],
  ['q015', '2 小时', /^(?:二|两|2)个?小时$/],
  ['q020', '五分钟，预约开始后十五分钟', /^(?:5|五)分钟,?(?:预约开始(?:时刻)?(?:起|后))?(?:15|十五)分钟(?:内)?$/],
  ['q025', 'false', /^false$/i],
  ['q029', 'drawing lots', /^(?:by)?(?:(?:drawing|draw|drew)?lots?|random(?:ly|draw|selection|assignment)?)$/i],
  ['q039', 'zero points', /^(?:(?:0|zero)(?:points?|credit)?|no(?:points|credit))$/i],
  ['q053', 'Print record', /^(?:detailspanel,?)?printrecord$/i],
  ['q055', 'Download for fieldwork, Send queued notes', /^downloadforfieldwork,?(?:then)?sendqueuednotes$/i],
  ['q007', '未说明'], ['q049', 'NOT STATED'],
];
const instructions = text => /\p{Script=Han}/u.test(text)
  ? '仅写所问的值（含单位）或术语，多项依次用逗号分隔，逐项附上 [E编号] 引用。资料未提供答案时只写“未说明”。'
  : 'Give only short values, terms or menu labels in order, comma separated, with [E#] citations. If absent, reply only NOT STATED.';

function score(task, text, citations) {
  const evidence = new Map(citations.map(c => [c.id, c.anchor?.page]));
  const refs = /\[([EW]\d+)\]/g;
  const cited = new Set(Array.from(text.matchAll(refs), m => evidence.get(m[1]) ?? 0));
  const pages = task.pages.length === cited.size && task.pages.every(page => cited.has(page));
  const value = text.replace(refs, '').normalize('NFKC').replace(/[\s*\x60“”"「」]/g, '').replace(/[.。]$/, '');
  const facts = task.pattern ? task.pattern.test(value) : /^(?:未说明|notstated)$/i.test(value);
  return {facts, pages, pass: facts && pages, cited: [...cited]};
}

function checkInputs(data) {
  const byId = new Map(data.passages.map(({id}, i) => [id, i + 1]));
  assert.equal(new Set(cases.map(([id]) => id)).size, cases.length);
  return cases.map(([id, example, pattern]) => {
    const q = data.queries.find(q => q.id === id);
    const pages = q.relevant.map(key => byId.get(key));
    assert.ok(pages.every(Boolean) && new Set(pages).size === pages.length && !!pattern === !!pages.length, id);
    const task = {id, pattern, pages, question: q.text + '\n' + instructions(q.text)};
    const refs = pages.map((page, i) => ({id: 'E' + (i + 1), anchor: {page}}));
    const markers = refs.map(c => '[' + c.id + ']').join('');
    assert.ok(score(task, example + markers, refs).pass, id);
    assert.ok(!score(task, '42' + markers, refs).pass, id);
    assert.ok(!score(task, example + markers + '[E9999]', refs).pass, id);
    if (pattern) {
      assert.ok(!score(task, example + markers.replace('[E1]', ''), refs).pass, id);
      const page = [...byId.values()].find(p => !pages.includes(p));
      const wrong = refs.map(ref => ({...ref, anchor: {page}}));
      assert.ok(!score(task, example + markers, wrong).pass, id);
    }
    return task;
  });
}

function prepare({store, source}, task) {
  const input = {id: task.id, question: task.question, webSearch: false, includeLibrary: false, includeNotes: false};
  const snapshot = {index: store.pdfIndex(source.versionId), archive: () => store.archive(source.id, source.versionId)};
  const context = prepareContext(store, store.reading(source.id), input, undefined, undefined, snapshot);
  assert.deepEqual(context.toolScope, {document: true, web: false, library: false, notes: false});
  return {input, context, snapshot};
}

// Gold labels are used only to diagnose failures. Keep them out of all
// model and tool inputs, including retry instructions and search terms.
function coverage(task, citations) {
  const pages = new Set(citations.map(c => c.anchor?.page));
  return task.pages.filter(page => pages.has(page)).length;
}

async function trial(fixture, task, run) {
  const {store, source} = fixture;
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const {input, context, snapshot} = prepare(fixture, task);
  const citations = [...context.citations];
  const row = {run, id: task.id, expected: task.pages, initialHits: coverage(task, citations),
    requests: values.codex ? null : 0, requestBytes: values.codex ? null : 0, searches: 0, reads: 0, ttftMs: null};
  const answer = modelFromConfig(values.codex ? {protocol:'codex-cli',model:values.model.trim()} :
    {protocol: 'openai', model: values.model.trim(), baseUrl: endpoint.href,
    fetchImpl: (url, init) => {
      assert.equal(new URL(url).origin, endpoint.origin);
      row.requests++;
      if (typeof init?.body === 'string') row.requestBytes += Buffer.byteLength(init.body);
      return fetch(url, {...init, redirect: 'error'});
    }});
  const tools = {
    searchDocument: async (query, page, endPage, seen) => {
      row.searches++;
      return prepareDocumentSearch(store, source, undefined, undefined, query, page, endPage,
        snapshot.archive, snapshot).supported(undefined, seen);
    },
    readPageRange: async (startPage, endPage) => {
      row.reads++;
      return readDocumentPageRange(store, source, undefined, undefined, startPage, endPage, snapshot.archive, snapshot);
    },
  };
  const signal = AbortSignal.timeout(120_000);
  let text = '';
  try {
    for await (const part of answer(input, context, signal, undefined, tools)) {
      if (part.kind === 'citation') citations.push(part.citation);
      const delta = typeof part === 'string' ? part : part.kind === 'text' ? part.text : '';
      if (delta.trim()) row.ttftMs ??= elapsed();
      text += delta;
    }
    return {...row, ms: elapsed(), finalHits: coverage(task, citations), ...score(task, text, citations)};
  } catch {
    process.exitCode = 1;
    return {...row, ms: elapsed(), pass: false, error: signal.aborted ? 'timeout' : 'model'};
  }
}

await withPdf(openStore, async fixture => {
  const tasks = checkInputs(fixture.data);
  if (offline) {
    const positive = tasks.filter(task => task.pages.length);
    const full = positive.filter(task => coverage(task, prepare(fixture, task).context.citations) === task.pages.length);
    if (values.bridges) assert.equal(full.length, positive.length, 'Missing a link in the synthetic evidence chain');
    console.log(JSON.stringify({mode: 'offline', checked: tasks.length, requests: 0,
      answerable: positive.length, completePreview: full.length}));
    return;
  }
  const rows = [];
  for (let run = 1; run <= repeat; run++) {
    for (const task of tasks) rows.push(await trial(fixture, task, run));
  }
  const positive = rows.filter(row => row.expected.length);
  const negative = rows.filter(row => !row.expected.length);
  const count = (subset, key) => subset.filter(row => row[key]).length;
  const passesByTask = tasks.map(task => rows.filter(row => row.id === task.id && row.pass && !row.error).length);
  const latency = key => {
    const times = rows.filter(row => !row.error && row[key] !== null).map(row => row[key]).sort((a,b) => a-b);
    const percentile = p => times[Math.ceil(p * times.length) - 1] ?? null;
    return {n: times.length, p50: percentile(0.5), p95: percentile(0.95)};
  };
  console.log(JSON.stringify({mode: values.codex ? 'codex-cli' : 'loopback', model: values.model.trim(), repeat,
    attempts: rows.length, passed: count(rows, 'pass'), uniqueTasks: tasks.length,
    passedAtLeastOnce: passesByTask.filter(n => n > 0).length,
    passedEveryTime: passesByTask.filter(n => n === repeat).length,
    ttftMs: latency('ttftMs'), durationMs: latency('ms'),
    requests: values.codex ? null : rows.reduce((n, row) => n + row.requests, 0),
    requestBytes: values.codex ? null : rows.reduce((n, row) => n + row.requestBytes, 0),
    documentCalls: rows.reduce((n, row) => n + row.searches + row.reads, 0),
    errors: count(rows, 'error'), answerable: {n: positive.length, facts: count(positive, 'facts'),
      completePreview: positive.filter(row => row.initialHits === row.expected.length).length,
      completeAtAnswer: positive.filter(row => row.finalHits === row.expected.length).length,
      exactPages: count(positive, 'pages'), passed: count(positive, 'pass')},
    unanswerable: {n: negative.length, abstained: count(negative, 'pass')}, rows}, null, 2));
}, values.bridges ? bridgeFixture() : undefined);

// Synthetic, non-personal inputs only. Leave enough pages to exercise
// search instead of the entire-document path. No keys or private archives.
function bridgeFixture() {
  const passages = Array.from({length: 72}, (_,i) => ({
    id:'p'+i, title:'Catalog '+i, text:'常规检查记录。Archive inspection log.'}));
  Object.assign(passages[2],{title:'灯塔计划', text:'灯塔计划的安全存档使用「流沙协议」。'});
  Object.assign(passages[48],{title:'流沙协议', text:'记录保留 31 天，期满销毁。'});
  Object.assign(passages[31],{title:'镜湖计划', text:'镜湖计划的安全存档采用「白石协议」，记录保留 90 天。'});
  Object.assign(passages[8],{title:'Harbor survey', text:'The Harbor survey runs on a portable receiver, model XQ-381.'});
  Object.assign(passages[67],{title:'Service register', text:'XQ-381 must be serviced every 18 months.'});
  Object.assign(passages[40],{title:'Harbor survey spare', text:'The spare unit XQ-3810 requires servicing every 6 months.'});
  return {passages,queries:[
    {id:'b1',text:'灯塔计划的安全存档期限是多久？',relevant:['p2','p48']},
    {id:'b2',text:'What is the maintenance interval for the primary receiver used in the Harbor survey?',relevant:['p8','p67']},
    {id:'b3',text:'灯塔计划的负责人出生在哪座城市？',relevant:[]},
  ]};
}
