import { cleanGeneratedNote, cleanNoteReferences, mergeNoteChanges, noteChanges, noteDiff, noteSectionHeadings } from '../../shared/note-sections.ts';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CatalogResult, ChatProject } from '../../shared/protocol.ts';
import { normalizeMathDelimiters, PDF_INDEX_BATCH, WEB_LIVE_ARCHIVE, type PdfIndexStatus } from '../../shared/protocol.ts';
import { test, type TestContext } from 'node:test';
import { HUB_URL, PREVIEW_HUB_URL, MAX_ARCHIVE_CHARS, imageAttachmentAnchor, insightMarkdown, type AnswerEvent, type ContextPreview, type NoteSaveResult, type NotionExportTarget, type Reading, type Source, type SourceSummary, type SynthesizeEvent } from '../../shared/protocol.ts';
import { evaluateMathExpression, extractDocumentOutline, modelFromConfig, refineCitationsForAnswer, searchDocumentPassages } from './ai.ts';
import { createHub, type HubOptions } from './server.ts';
import { exportMarkdown } from './export.ts';
import { createRuntimeConfig } from './settings.ts';
import { cardRevisionKey, hash, openStore } from './store.ts';
import { parseChatFlow } from '../../shared/chat-flow.ts';
import { createChatPreview } from '../../shared/chat-preview.ts';
import { parseChatComparison } from '../../shared/chat-comparison.ts';
import { splitAnswerFigures } from '../../shared/answer-figures.ts';
import { parseChatScene } from '../../shared/chat-scene.ts';
import { nearestPdfPage, pdfRasterPlan, pdfRectStyle, rotatePdfPoint, rotatePdfRect, stepZoom } from '../../shared/pdf-geometry.ts';

test('preview and production Hubs reject each other’s host and origin', async t => {
  for (const preview of [true, false]) {
    const dir = await mkdtemp(join(tmpdir(), 'pellucid-preview-'));
    const token = randomBytes(24).toString('hex');
    const hub = createHub({ dataDir: dir, token, preview });
    t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
    const own = new URL(preview ? PREVIEW_HUB_URL : HUB_URL);
    const other = new URL(preview ? HUB_URL : PREVIEW_HUB_URL);
    const get = (host: string, origin: string) => hub.inject({
      url: '/v1/status', headers: { host, origin, authorization: `Bearer ${token}` },
    });
    assert.equal((await get(own.host, own.origin)).statusCode, 200);
    assert.equal((await get(other.host, own.origin)).statusCode, 403);
    assert.equal((await get(own.host, other.origin)).statusCode, 403);
  }
});

test('600-page PDF indexing resumes, migrates a bounded archive and grounds questions in late chapters', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-pdf-index-'));
  const token = 'pdf-index-fixture';
  const settingsToken = randomUUID();
  const hub = createHub({ dataDir: dir, token, settingsToken, answer: async function* (_input, context, _signal, _images, tools) {
    assert.ok(context.citations.some(c => c.anchor?.page === 600 && c.text.includes('TAILPROBE')));
    const outline = await tools?.getOutline?.();
    assert.equal(outline?.totalPages, 600);
    assert.equal(outline?.indexedPages, 600);
    assert.equal(outline?.headings.at(-1)?.page, 570);
    assert.ok((await tools?.searchDocument('TAILPROBE', 570, 600))?.some(hit => hit.page === 600));
    assert.deepEqual(await tools?.searchDocument('TAILPROBE', 1, 299), []);
    assert.ok((await tools?.readPageRange(599, 600))?.some(hit => hit.page === 600 && hit.text.includes('TAILPROBE')));
    const cite = context.citations.find(c => c.anchor?.page === 600 && c.text.includes('TAILPROBE'))!;
    yield `873 kelvin [${cite.id}]`;
  } });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    hub.inject({ method, url, payload, headers: { host: new URL(HUB_URL).host, authorization: `Bearer ${token}`, 'x-pellucid-settings-token':settingsToken } });
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  const uploaded = await call('POST', '/v1/local/pdf', { base64: bytes.toString('base64') });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  let { source } = uploaded.json<{ source: Source }>();
  const path = '/v1/sources/' + source.id;
  const old = await call('PUT', path + '/archive', { markdown: '## 第 1 页\n\nOld partial archive.', baseVersion: source.versionId });
  assert.equal(old.statusCode, 200, old.body);
  source = old.json<{ source: Source }>().source;
  assert.equal((await call('GET', path + '/pdf')).headers['x-pellucid-pdf-hash'], hash(bytes));
  const common = { versionId: source.versionId, digest: hash(bytes), totalPages: 600 };
  const headings = [{ page: 1, title: 'Chapter 2. Setup', level: 1 }, { page: 570, title: 'Chapter 9. Calibration', level: 1 }];
  const first = { ...common, startPage: 1, previousDigest: null, pages: ['HEADPROBE calibration is 289 kelvin.', ''], headings };
  assert.equal((await call('PUT', path + '/pdf-index', { ...first, startPage: 5 })).statusCode, 409);
  assert.equal((await call('PUT', path + '/pdf-index', { ...first, digest: '0'.repeat(64) })).statusCode, 409);
  assert.equal((await call('PUT', path + '/pdf-index', first)).json<PdfIndexStatus>().indexedPages, 2);
  assert.equal((await call('PUT', path + '/pdf-index', first)).json<PdfIndexStatus>().indexedPages, 2);
  const resumed = (await call('GET', path + '/pdf-index')).json<PdfIndexStatus>();
  assert.equal(resumed.indexedPages, 2);
  assert.equal(resumed.textPages, 1);
  for (let startPage = resumed.indexedPages + 1; startPage <= 600; startPage += PDF_INDEX_BATCH) {
    const pages = Array.from({ length: Math.min(PDF_INDEX_BATCH, 601 - startPage) }, (_, offset) => {
      const page = startPage + offset;
      return page === 600 ? 'TAILPROBE calibration is 873 kelvin.' : `Appendix page ${page}. ` + 'Repeated optical exposure and alignment. '.repeat(38);
    });
    const put = await call('PUT', path + '/pdf-index', { ...common, startPage, pages });
    assert.equal(put.statusCode, 200, put.body);
  }
  const indexed = (await call('GET', path + '/pdf-index')).json<PdfIndexStatus>();
  assert.equal(indexed.indexedPages, 600);
  assert.equal(indexed.textPages, 599);
  assert.ok(indexed.textChars > 400_000);
  const preview = await call('POST', path + '/context', {
    id: randomUUID(), question: '比较第 2 章和第 9 章的校准温度 HEADPROBE TAILPROBE',
  });
  assert.equal(preview.statusCode, 200, preview.body);
  for (const page of [1, 600]) assert.ok(preview.json<ContextPreview>().citations.some(c => c.anchor?.page === page));
  const search = await call('GET', '/v1/search?q=TAILPROBE');
  assert.equal(search.json().hits.find((hit: { hitKind: string }) => hit.hitKind === 'document')?.sourceId, source.id);
  const asked = await call('POST', path + '/ask', { id: randomUUID(), question: '第600页的 TAILPROBE 温度是多少？' });
  assert.match(asked.body, /873 kelvin/);
  assert.match(asked.body, /"page":600/);
});

test('whole PDF note resumes after a failed section, and leaves handwritten notes for review', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-pdf-note-'));
  const token = 'pdf-note-fixture';
  let failSecond = true, firstCalls = 0, secondCalls = 0;
  const hub = createHub({ dataDir: dir, token, answer: async function* (input, context) {
    if (input.mode === 'qa') {
      if (context.citations[0]?.text.includes('FIRST-CHAPTER')) {
        firstCalls++;
        yield 'The first method relies on inversion.';
      } else {
        secondCalls++;
        if (failSecond) throw new Error('simulated model interruption');
        yield 'The second method relies on calibration.';
      }
      return;
    }
    assert.ok(context.citations.some(c => c.text.includes('inversion') && c.text.includes('calibration')));
    assert.match(context.previousNote ?? '', /手写内容/);
    yield '# 现有标题\n\n## 方法\n\n合并两节的要点。';
  } });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: object) =>
    hub.inject({ method, url, payload, headers: { host: new URL(HUB_URL).host, authorization: `Bearer ${token}` } });
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  const { source } = (await call('POST', '/v1/local/pdf', { base64: bytes.toString('base64') })).json<{ source: Source }>();
  const path = '/v1/sources/' + source.id;
  const body = '# 现有标题\n\n## 我的观察\n\n这里是手写内容。';
  const saved = await call('PUT', path + '/note', { body, baseRevision: 0 });
  assert.equal(saved.statusCode, 200, saved.body);
  const input = { id: randomUUID(), question: '对比两种方法', mode: 'synthesize',
    organizer: { materialIds: [], baseRevision: 1, readingNote: true, wholePdf: true } };
  assert.equal((await call('POST', path + '/context', input)).statusCode, 409);
  const stored = await call('PUT', path + '/pdf-index', {
    versionId: source.versionId, digest: hash(bytes), previousDigest: null, totalPages: 3, startPage: 1,
    pages: ['FIRST-CHAPTER inversion', '', 'SECOND-CHAPTER calibration'],
    headings: [{ page: 1, title: 'Chapter 1', level: 1 }, { page: 3, title: 'Chapter 2', level: 1 }],
  });
  assert.equal(stored.statusCode, 200, stored.body);
  const ready = await call('POST', path + '/context', input);
  assert.equal(ready.statusCode, 200, ready.body);
  const plan = { ...input, contextHash: ready.json<ContextPreview>().hash };
  assert.match((await call('POST', path + '/synthesize', plan)).body, /"type":"error"/);
  failSecond = false;
  const result = await call('POST', path + '/synthesize', { ...plan, id: randomUUID() });
  assert.match(result.body, /"type":"status"/);
  assert.match(result.body, /"type":"done"/);
  assert.equal(firstCalls, 1);
  assert.equal(secondCalls, 2);
  const read = await call('GET', path);
  assert.equal(read.json<{ reading: Reading }>().reading.note, body);
});

test('PDF zoom moves by twenty percentage points from any percentage within its bounds', () => {
  for (const [current, next] of [[.25, .45], [.8, 1], [1, 1.2], [1.37, 1.57], [8, 8.2], [63.8, 64]] as const) {
    assert.equal(stepZoom(current, 1), next);
    assert.equal(stepZoom(next, -1), current);
  }
  assert.equal(stepZoom(.33, -1), .25);
  assert.equal(stepZoom(63.97, 1), 64);
  assert.equal(stepZoom(.25, -1), .25);
  assert.equal(stepZoom(64, 1), 64);
});

test('PDF page lookup matches a linear scan on mixed sizes and stays logarithmic', () => {
  let top = -1800;
  const pages = Array.from({ length: 600 }, (_, i) => {
    const box = { top, bottom: top + [470, 831, 1320][i % 3]! };
    top = box.bottom + 16;
    return box;
  });
  for (const mode of ['center', 'bounds'] as const) {
    for (const y of [-2000, -1800, -1322, -1120, 0, 550, 8211, 125000, top - 80, top + 30]) {
      let reads = 0;
      const result = nearestPdfPage(pages.length, y, mode, page => { reads++; return pages[page - 1]; });
      const distances = pages.map(box => mode === 'bounds' ? Math.max(box.top - y, y - box.bottom, 0)
        : Math.abs((box.top + box.bottom) / 2 - y));
      assert.equal(result?.page, 1 + distances.indexOf(Math.min(...distances)));
      assert.ok(reads <= 10);
    }
  }
  assert.equal(nearestPdfPage(600, 0, 'center', () => ({ top: 0, bottom: 0 })), undefined);
  assert.equal(nearestPdfPage(0, 0, 'bounds', () => undefined), undefined);
});

test('PDF detail stays in page coordinates and high zoom reuses a bounded preview', () => {
  assert.deepEqual(pdfRectStyle({ x: .125, y: .25, w: .5, h: .125 }),
    { left: '12.5%', top: '25%', width: '50%', height: '12.5%' });
  assert.deepEqual(pdfRasterPlan(800, 1, 1), { tiled: false, previewScale: 2.5 });
  for (const zoom of [8, 10.5, 16, 32, 64]) {
    for (const pixelRatio of [1, 2, 3]) {
      assert.deepEqual(pdfRasterPlan(800, zoom, pixelRatio), { tiled: true, previewScale: 2 });
    }
  }
});

test('chat flow diagrams retain branches and convergence and leave ordinary code alone', () => {
  const diagram = 'RF Sensing Prompt\n   │\n   ├─ Object Diffusion\n   │   生成人体 Mesh\n   │      └─ Path Tracer\n   └─ Environment Diffusion\n       ↓\n两类路径合并\n       ▼\nSignal Generator';
  const flow = parseChatFlow('text', diagram)!;
  assert.deepEqual(flow.map(s => s.label), ['RF Sensing Prompt', '两类路径合并', 'Signal Generator']);
  assert.deepEqual(flow[0]!.children.map(n => n.label), ['Object Diffusion', 'Environment Diffusion']);
  assert.equal(flow[0]!.children[0]!.detail, '生成人体 Mesh');
  assert.equal(flow[0]!.children[0]!.children[0]!.label, 'Path Tracer');
  assert.equal(parseChatFlow('js', diagram), undefined);
  assert.equal(parseChatFlow('', 'src/\n├─ folder/\n└─ index.ts'), undefined);
  assert.equal(parseChatFlow('text', 'Start\n↓'), undefined);
  assert.equal(parseChatFlow('reading-flow', 'A\nB')?.length, 2);
  const archived = '建档案库：基础设施\n↓\n培养能力: base\n↓\n并行调度\nMFlashKV + MAGIC\n↓\nhttps://example.org';
  assert.deepEqual(parseChatFlow('text', archived)?.map(({ label, detail }) => [label, detail]),
    [['建档案库', '基础设施'], ['培养能力', 'base'], ['并行调度', 'MFlashKV + MAGIC'], ['https://example.org', '']]);
});

test('stream previews paint first text immediately and retain buffered text on interruption', async () => {
  const preview = createChatPreview();
  let paints = 0;
  const unsubscribe = preview.subscribe(() => paints++);
  preview.append('thinking', '推理');
  preview.append('delta', '第一');
  assert.equal(preview.getSnapshot().text, '第一');
  for (const token of ['段', '，', '第二段']) preview.append('delta', token);
  assert.equal(paints, 2);
  preview.finish(true);
  assert.deepEqual(preview.getSnapshot(), { text: '第一段，第二段', thinking: '', seconds: 0 });
  preview.finish();
  preview.append('delta', '新');
  preview.append('delta', '会话');
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(preview.getSnapshot().text, '新会话');
  unsubscribe();
  preview.finish();
});

test('interactive scenes render complete states, preserve references, and keep code examples intact', () => {
  const scene = {
    title: '内存调度', nodes: ['显存', '主存', '磁盘'],
    states: [{ label: '读取', active: [1, 2], detail: '先从磁盘读取 [E1]。' },
      { label: '计算', active: [0], detail: '计算时使用显存 [E2]。' }],
  };
  const json = JSON.stringify(scene);
  const fence = '```reading-scene\n' + json + '\n```';
  assert.deepEqual(splitAnswerFigures('选一个阶段。\n' + fence + '\n计算完成。'), [
    { at: 0, kind: 'prose', text: '选一个阶段。' }, { at: 1, kind: 'scene', scene },
    { at: 4, kind: 'prose', text: '计算完成。' },
  ]);
  assert.deepEqual(splitAnswerFigures('选一个阶段。\n' + fence.slice(0, -3), true),
    [{ at: 0, kind: 'prose', text: '选一个阶段。' }]);
  assert.equal(splitAnswerFigures(fence.replaceAll('```', '~~~'), true)[0]?.kind, 'scene');
  const example = '````markdown\n' + fence + '\n````';
  assert.deepEqual(splitAnswerFigures(example), [{ at: 0, kind: 'prose', text: example }]);
  assert.equal(parseChatScene('html', json), undefined);
  const grid = { ...scene, columns: 3, nodes: Array.from({ length: 9 }, (_, i) => String(i + 1)) };
  const gridFence = fence.replace(json, JSON.stringify(grid));
  assert.deepEqual(splitAnswerFigures(gridFence)[0], { at: 0, kind: 'scene', scene: grid });
  for (const columns of [0, 1, 5, '3'])
    assert.equal(parseChatScene('reading-scene', JSON.stringify({ ...grid, columns })), undefined);
  for (const active of [[], [-1], [3], [0, 0], [1.5]]) {
    const bad = JSON.stringify({ ...scene, states: [scene.states[0], { ...scene.states[1], active }] });
    assert.equal(parseChatScene('reading-scene', bad), undefined);
  }
});

test('interactive answers preserve cited steps, measured sample values and ordinary Markdown fallbacks', () => {
  const steps = '1. **采集**：记录回波 [E1]\n\n2. **校准：** -1 表示负偏移 [E2]';
  const table = '| 带宽 (MHz) | 误差 | 时延 |\n|---|---:|---:|\n| 100 | 12% | 1.8 ms [E1] |\n| 20 | 24% | 2.6 ms |';
  const result = splitAnswerFigures('先看方法。\n' + steps + '\n\n' + table + '\n\n再看结论。');
  assert.deepEqual(result.map(b => b.kind), ['prose', 'steps', 'prose', 'metrics', 'prose']);
  const walkthrough = result[1]!, chart = result[3]!;
  assert.ok(walkthrough.kind === 'steps' && chart.kind === 'metrics');
  assert.deepEqual(walkthrough.steps[1], { label: '校准', detail: '-1 表示负偏移 [E2]' });
  assert.deepEqual(chart.table.samples, [{ row: 1, x: 20 }, { row: 0, x: 100 }]);
  assert.deepEqual(chart.table.rows[0], { cells: ['100', '12%', '1.8 ms [E1]'], values: [12, 1.8] });
  const categories = splitAnswerFigures(table.replace('| 100 |', '| A |').replace('| 20 |', '| B |'))[0]!;
  assert.ok(categories.kind === 'metrics' && !categories.table.samples);
  for (const md of [table.replace('2.6 ms', '2.6 s'), table.replace('24%', '24% ± 3%'),
    table.replace(' | 2.6 ms', ''), '```markdown\n' + steps + '\n' + table + '\n```',
    '$$\n' + steps + '\n$$', steps + '\n3. 继续用普通文字']) {
    assert.deepEqual(splitAnswerFigures(md), [{ kind: 'prose', at: 0, text: md }]);
  }
  assert.equal(splitAnswerFigures(table + '\n', true)[0]?.kind, 'prose');
  assert.equal(splitAnswerFigures(table + '\n\n结论', true)[0]?.kind, 'metrics');
  assert.deepEqual(splitAnswerFigures('结论\n```reading-compare\n{"title":', true), [{ kind: 'prose', at: 0, text: '结论' }]);
});

test('PDF anchors project to the same page content at all four rotations', () => {
  const rect = { x: .125, y: .25, w: .25, h: .125 };
  const expected = [
    rect, { x: .625, y: .125, w: .125, h: .25 },
    { x: .625, y: .625, w: .25, h: .125 }, { x: .25, y: .625, w: .125, h: .25 },
  ];
  for (const [index, screen] of expected.entries()) {
    const degrees = index * 90;
    assert.deepEqual(rotatePdfRect(rect, degrees), screen);
    assert.deepEqual(rotatePdfRect(screen, -degrees), rect);
    const point = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    const projected = rotatePdfPoint(point, degrees);
    assert.deepEqual(projected, { x: screen.x + screen.w / 2, y: screen.y + screen.h / 2 });
    assert.deepEqual(rotatePdfPoint(projected, -degrees), point);
  }
});

test('opening a Zotero attachment reads the original and preserves its Pellucid annotations on reopen', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-linked-pdf-'));
  const attachment = join(dir, 'Zotero', 'storage', 'ABCD1234');
  await mkdir(attachment, { recursive: true });
  const path = join(attachment, '阅读 #1.pdf');
  const bytes = Buffer.from('%PDF-1.4\n%%EOF');
  await writeFile(path, bytes);
  const dataDir = join(dir, 'Pellucid');
  const store = openStore(dataDir);
  t.after(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });
  const source = store.importPdf({path, title:'Paper'});
  store.addAnnotation(source.id, {id:randomUUID(), anchor:{exact:'test',prefix:'',suffix:'',start:0,page:1,pageHash:''}});
  assert.equal(store.importPdf({path}).id,source.id);
  assert.deepEqual(store.localPdfActivity().get(source.url), {annotationCount:1,turnCount:0});
  assert.deepEqual(store.readPdfBinary(source.id),bytes);
  assert.deepEqual(fs.readdirSync(join(dataDir,'pdfs')),[]);
  await writeFile(path,Buffer.concat([bytes,Buffer.from('\n')]));
  assert.deepEqual(store.readPdfBinary(source.id),await readFile(path));
});

test('upgrades legacy PDF shapes once, including documents restored from trash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-legacy-shape-'));
  let store = openStore(dir);
  t.after(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });
  const source = store.importPdf({ base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64') });
  const shape = { id: randomUUID(), kind: 'ellipse', color: '#8b5cf6', page: 1, rect: { x: .1, y: .2, w: .3, h: .4 } };
  store.db.prepare('INSERT INTO pdf_drawings (source_id, drawings) VALUES (?, ?)').run(source.id, JSON.stringify([shape]));
  store.trashSource(source.id);
  store.db.close();
  store = openStore(dir);
  store.restoreSource(source.id);
  assert.equal(store.reading(source.id).annotations[0]?.anchor.shape?.stroke, shape.color);
  store.updateAnnotation(source.id, shape.id, { comment: '个人观察' });
  store.db.close();
  store = openStore(dir);
  assert.equal(store.pdfDrawings(source.id).length, 1);
  assert.equal(store.annotations(source.id)[0]?.comment, '个人观察');
});

test('PDF metadata is available in manual mode and never replaces an edited library title', async t => {
  const { call } = await fixture(t);
  const input = { base64: Buffer.from('%PDF-1.4\n%%EOF').toString('base64'), title: 'arxiv-1234' };
  const { source } = (await call('/v1/local/pdf', input)).json<{ source: Source }>();
  const path = '/v1/sources/' + source.id;
  const metadata = async (title: string, automatic: boolean) => {
    const result = await call(path + '/pdf-title', { title, automatic }, 'PUT');
    assert.equal(result.statusCode, 200, result.body);
    return result.json<{ source: Source; changed: boolean }>();
  };
  assert.equal((await metadata('', true)).source.title, input.title);
  const paper = '论文的正式标题';
  const manual = (await metadata(paper, false)).source;
  assert.equal(manual.pdfMetadataTitle, paper);
  assert.equal(manual.title, input.title);
  await call(path, { collection: '阅读' }, 'PUT');
  assert.equal((await metadata(paper, true)).source.title, paper);
  assert.equal((await metadata(paper, true)).changed, false);
  const found = (await call('/v1/sources?q=' + encodeURIComponent(paper))).json().sources;
  assert.equal(found[0].id, source.id);
  await call(path, { title: '我的研究题目' }, 'PUT');
  assert.equal((await metadata('更新的论文标题', true)).source.title, '我的研究题目');
  assert.equal((await call('/v1/local/pdf', input)).json().source.title, '我的研究题目');
});

test('chat excerpt refinement receives only the selected passage and does not edit the existing note', async t => {
  const text = '逐段验证使问题更容易定位。';
  const { call, capture } = await fixture(t, async function* (_input, context) {
    assert.deepEqual(context.citations.map(c => c.text), [text]);
    assert.deepEqual(context.history, []);
    yield '逐段验证有助于定位问题。';
  });
  const source = await capture('其他正文');
  const path = '/v1/sources/' + source.id;
  await call(path + '/note', { body: '我的原话', baseRevision: 0 }, 'PUT');
  const response = await call(path + '/note/excerpt', { text, locale: 'zh' });
  assert.match(response.body, /"type":"done","note":"逐段验证有助于定位问题。"/);
  assert.equal((await call(path)).json().reading.note, '我的原话');
  const chat = { turnId: randomUUID(), part: 'answer', version: 'a1-15' };
  const saved = await call(path + '/annotations', { id: randomUUID(), anchor: { ...selection, chat } });
  assert.deepEqual(saved.json().annotations[0].anchor.chat, chat);
});

test('Markdown transforms leave long, tilde and still-streaming code fences intact', () => {
  const literal = '# Sample\n[E1] \\(x\\)';
  for (const block of ['~~~~py\r\n~~~\r\n' + literal + '\r\n~~~~', '````md\n```\n' + literal + '\n`````', '~~~\n' + literal]) {
    const text = 'Read [E2]\n# Example \\(y\\)\n' + block;
    assert.equal(cleanGeneratedNote(text), text.replace(' [E2]', ''));
    assert.equal(cleanNoteReferences(text), text.replace(' [E2]', ''));
    assert.equal(noteSectionHeadings(text), text.replace('# Example', '## Example'));
    assert.equal(normalizeMathDelimiters(text), text.replace('\\(y\\)', '$y$'));
  }
  assert.equal(cleanGeneratedNote('~~~\n[E1]\n~~~\nRead [E2]'), '~~~\n[E1]\n~~~\nRead');
});

test('generated notes keep evidence out of prose while retaining links, math, images and code', () => {
  const ids: string[] = [];
  assert.equal(cleanGeneratedNote('说明 [E1][E2]。【来源：E3，W4】\n结论（E5） E6。', id => ids.push(id)), '说明。\n结论。');
  assert.deepEqual(ids, ['E1', 'E2', 'E3', 'W4', 'E5', 'E6']);
  const literal = '[E1](https://example.com) `[E2]` $[E3]$ {{image:E4}}\n```js\n[E5]\n```';
  assert.equal(cleanGeneratedNote(literal), literal);
  const terms = '激活专家 E1、E2。权重 W1，变量 E3。';
  assert.equal(cleanGeneratedNote(terms), terms);
});

test('hides evidence markers in notes while preserving authored links, code and unknown legacy labels', () => {
  const before = '观点 [E1]。\n\n`[E1]` [E1](https://example.com) [W2]';
  assert.equal(cleanNoteReferences(before), '观点。\n\n`[E1]` [E1](https://example.com)');
  assert.equal(cleanNoteReferences(before, new Set(['E1'])), '观点。\n\n`[E1]` [E1](https://example.com) [W2]');
});

const article = 'https://example.com/research';
const selection = { exact: '中国茶叶与气候', prefix: '', suffix: '', start: 0, pageHash: '0123456789abcdef' };

async function fixture(t: TestContext, answer?: HubOptions['answer'], options: Pick<HubOptions,'env'|'readQuota'> = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-test-'));
  const token = randomUUID();
  const hub = createHub({ dataDir, token, settingsToken:'desktop-settings', answer, vault: dataDir, ...options });
  t.after(async () => {
    await hub.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const auth = { host: new URL(HUB_URL).host, authorization: `Bearer ${token}` };
  async function call(path: string, payload?: Record<string, unknown>, method = payload ? 'POST' : 'GET') {
    return hub.inject({ method, url: path, payload, headers: { ...auth, 'x-pellucid-settings-token':'desktop-settings' } });
  }
  async function capture(markdown: string, annotation?: Record<string, unknown>) {
    const result = await call('/v1/captures', { url: article + '#section', title: '研究随笔', markdown, annotation });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<{ source: Source }>().source;
  }
  async function reading() {
    const result = await call(`/v1/page?url=${encodeURIComponent(article)}`);
    return result.json<{ reading: Reading }>().reading;
  }
  return { hub, auth, call, capture, reading };
}

test('usage refresh is desktop-only, shares concurrent quota checks and isolates context by request', async t => {
  let calls=0, prompts=0;
  const {hub,auth,call,capture}=await fixture(t,async function* () {
    prompts++;
    yield {kind:'usage',usage:{context:{used:100*prompts,limit:500}}};
    yield 'answer';
  },{env:{PELLUCID_AI_PROTOCOL:'codex-cli'}, readQuota:async () => {
    calls++;
    await new Promise(resolve=>setTimeout(resolve,20));
    return [{remaining:90-calls}];
  }});
  const url='/v1/ai/cli-usage?protocol=codex-cli';
  assert.equal((await hub.inject({method:'GET',url,headers:auth})).statusCode,403);
  assert.equal((await call(url+'&sampleId=bad')).statusCode,400);
  assert.equal((await call('/v1/ai/cli-usage?protocol=claude-cli')).statusCode,409);
  assert.equal(calls,0);
  const initial=await Promise.all([call(url),call(url)]);
  for (const res of initial) assert.deepEqual(res.json(),{windows:[{remaining:89}]});
  assert.equal(calls,1);
  assert.equal(prompts,0);
  const source=await capture('example');
  async function ask() {
    const res=await call('/v1/sources/'+source.id+'/ask',{id:randomUUID(),question:randomUUID(),cliUsage:true});
    assert.equal(res.statusCode,200,res.body);
    const id=/"sampleId":"([^"]+)"/.exec(res.body)?.[1];
    assert.ok(id,res.body);
    return url+'&sampleId='+id;
  }
  const first=await ask(), second=await ask();
  const [a,b]=await Promise.all([call(first),call(second)]);
  assert.equal(a.json().context.used,100);
  assert.equal(b.json().context.used,200);
  assert.equal(a.json().windows[0].remaining,89);
  assert.equal(b.json().windows[0].remaining,89);
  assert.equal((await call(first)).json().windows[0].remaining,89);
  assert.equal(calls,1);
  assert.equal(prompts,2);
});

test('only authorized, non-temporary document searches send a scoped batch to the configured loopback encoder', async t => {
  const batches: string[][] = [];
  const endpoint = createServer(async (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body) as {input: string[]};
    batches.push(input);
    res.end(JSON.stringify({ data: input.map((s, index) => ({
      index, embedding: s.startsWith('query:') || s.includes('bicycle') ? [1,0] : [0,1],
    })) }));
  }).listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  t.after(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const address = endpoint.address();
  assert.ok(address && typeof address === 'object');
  const { call, capture } = await fixture(t, async function* (input, _context, _signal, _images, tools) {
    const hits = await tools!.searchDocument('commute');
    if (input.ephemeral || input.includeDocument === false) assert.deepEqual(hits, []);
    else assert.ok(hits[0]?.text.includes('bicycle'));
    yield 'completed';
  }, {env:{PELLUCID_E5_PORT:String(address.port), PELLUCID_E5_MODEL:'test-e5'}});
  const source = await capture('The wind. '.repeat(27) + '\n\n' + 'A bicycle. '.repeat(24));
  const path = '/v1/sources/' + source.id;
  const question = 'Explain this section.';
  const preview = await call(path + '/context', {id:randomUUID(), question});
  assert.equal(preview.statusCode, 200);
  for (const extra of [{includeDocument:false}, {ephemeral:true}, {}]) {
    assert.equal(batches.length, 0);
    const reply = await call(path + '/ask', {id:randomUUID(), question, ...extra});
    assert.match(reply.body, /completed/);
  }
  assert.equal(batches.length, 1);
  assert.equal(batches[0]![0], 'query: commute');
  assert.equal(batches[0]!.length, 3);

  // Web passages remain per-turn. Only a versioned, indexed PDF can
  // reuse passage vectors, even when the passage contents are identical.
  assert.match((await call(path + '/ask', {id:randomUUID(), question})).body, /completed/);
  assert.deepEqual(batches[1], batches[0]);
  for (const title of ['first', 'second']) {
    const pdf = Buffer.from('%PDF-1.4\n% ' + title + '\n%%EOF');
    const imported = await call('/v1/local/pdf', {title, base64:pdf.toString('base64')});
    const {id,versionId} = imported.json<{source:Source}>().source;
    const prefix = '/v1/sources/' + id;
    const indexed = await call(prefix + '/pdf-index', {versionId, digest:hash(pdf), previousDigest:null,
      totalPages:2, startPage:1, pages:['The wind.', 'A bicycle.']}, 'PUT');
    assert.equal(indexed.statusCode, 200, indexed.body);
    const prior: number = batches.length;
    for (const extra of [{}, {ephemeral:true}, {includeDocument:false}, {}]) {
      const result = await call(prefix + '/ask', {id:randomUUID(), question, ...extra});
      assert.match(result.body, /completed/);
    }
    assert.deepEqual(batches.slice(prior), [
      ['query: commute', 'passage: The wind.', 'passage: A bicycle.'], ['query: commute'],
    ]);
  }
});

test('note questions, previews and retrieval stay in the saved note, even for a linked article',async t=>{
  const body='# Notes\n\n'+('Background.\n'.repeat(1400))+'\n\nUniqueTerm from my own analysis.';
  const {call,capture,reading}=await fixture(t,async function* (_input,context,_signal,_images,tools) {
    assert.equal(tools?.runtimeMeta?.kind,'markdown');
    assert.equal(tools?.runtimeMeta?.charCount,body.length);
    assert.ok(context.citations[0]?.anchor?.note);
    const hits=await tools!.searchDocument('UniqueTerm');
    assert.ok(hits[0]?.anchor?.note);
    assert.equal(body.slice(hits[0].anchor.start,hits[0].anchor.start+hits[0].text.length),hits[0].text);
    assert.deepEqual(await tools!.searchDocument('ARTICLEONLY'),[]);
    assert.ok((await tools!.readPageRange(1,1)).every(h=>h.anchor?.note));
    yield 'Answer [E1]';
  });
  const source=await capture('ARTICLEONLY. Original source material.');
  const path='/v1/sources/'+source.id;
  const input={id:randomUUID(),question:'UniqueTerm',noteContext:true};
  const preview=async (extra={})=>(await call(path+'/context',{...input,...extra})).json<ContextPreview>();
  assert.deepEqual((await preview()).citations,[]);
  assert.equal((await call(path+'/note',{body,baseRevision:0},'PUT')).statusCode,200);
  const context=await preview();
  assert.match(context.citations[0].text,/UniqueTerm/);
  assert.ok(context.citations.every(c=>c.anchor?.note && !c.text.includes('ARTICLEONLY')));
  assert.deepEqual((await preview({includeDocument:false})).citations,[]);
  assert.deepEqual((await preview({includeNotes:false})).citations,[]);
  const reply=await call(path+'/ask',{...input,contextHash:context.hash});
  assert.match(reply.body,/Answer/);
  assert.ok((await reading()).turns.at(-1)?.citations[0]?.anchor?.note);
  const original=await preview({noteContext:false});
  assert.match(original.citations[0].text,/ARTICLEONLY/);
  assert.ok(!original.citations.some(c=>c.anchor?.note));
});

test('note edits are scoped, preview-only and desktop-authorized, including image and quota requests', async t => {
  const { hub, call, capture, reading, auth } = await fixture(t, async function* (input, context, _signal, images, tools, task) {
    assert.equal(task, 'rewrite');
    assert.equal(input.selection?.exact, 'my passage');
    assert.deepEqual(context.citations, []);
    assert.deepEqual(context.history, []);
    assert.equal(images, undefined);
    assert.equal(tools, undefined);
    yield 'new passage';
  });
  const source = await capture('Unselected private material');
  const path = '/v1/sources/' + source.id;
  const payload = { text: 'my passage', instruction: 'shorten' };
  for (const url of ['/note/image', '/note/rewrite', '/ask']) {
    const result = await hub.inject({ method: 'POST', url: path + url, headers: auth,
      payload: url === '/ask' ? {id: randomUUID(), question:'test', cliUsage:true} : payload });
    assert.equal(result.statusCode, 403, result.body);
  }
  const draw={id:randomUUID(),question:'a landscape',generateImage:true};
  const untrusted=await hub.inject({method:'POST',url:path+'/ask',headers:auth,payload:draw});
  assert.equal(untrusted.statusCode,403);
  const before = await reading();
  const res = await call(path + '/note/rewrite', payload);
  assert.equal(res.statusCode, 200, res.body);
  assert.match(res.body, /"note":"new passage"/);
  assert.deepEqual(await reading(), before);
  const ann = await call(path + '/annotations', { id: randomUUID(), anchor: { ...selection, note: true } });
  assert.equal(ann.json().annotations[0].anchor.note, true);
  assert.equal((await reading()).annotations[0].anchor.note, true);
});

test('catalog reuses unchanged summaries and immediately reflects captures, edits and trash', async t => {
  const {call,capture,hub,auth}=await fixture(t);
  const read=async (revision='',q='')=>{
    const response=await call('/v1/catalog?'+new URLSearchParams({revision,q}));
    assert.equal(response.statusCode,200,response.body.slice(0,200));
    assert.equal(response.headers['cache-control'],'no-store');
    return response.json<CatalogResult>();
  };
  assert.equal((await hub.inject({url:'/v1/catalog',headers:{host:auth.host}})).statusCode,401);
  const initial=await read();
  assert.deepEqual(initial.snapshot?.sources,[]);
  const {id}=await capture('match in archived content');
  const added=await read(initial.revision,'match');
  assert.equal(added.snapshot?.sources[0]?.id,id);
  assert.equal(added.hits[0]?.sourceId,id);
  const again=await read(added.revision,'archived');
  assert.equal(again.snapshot,undefined);
  assert.equal(again.hits[0]?.sourceId,id);
  assert.equal((await read(again.revision,'unrelated')).hits.length,0);
  const path='/v1/sources/'+id;
  assert.equal((await call(path,{pinned:true},'PUT')).statusCode,200);
  const pinned=await read(again.revision);
  assert.equal(pinned.snapshot?.sources[0]?.pinned,true);
  assert.equal((await call(path,undefined,'DELETE')).statusCode,200);
  const trashed=await read(pinned.revision,'match');
  assert.deepEqual(trashed.snapshot?.sources,[]);
  assert.deepEqual(trashed.hits,[]);
  assert.equal(trashed.snapshot?.trashSummary.count,1);
  assert.equal(trashed.snapshot?.trash[0]?.id,id);
  assert.equal((await call('/v1/trash/'+id+'/restore',{})).statusCode,200);
  const restored=await read(trashed.revision,'match');
  assert.equal(restored.snapshot?.trashSummary.count,0);
  assert.equal(restored.hits[0]?.sourceId,id);
});

test('catalog scopes full-text, reading notes and annotations before hit limits',async t=>{
  const {call,capture}=await fixture(t);
  const collection='AI_%';
  const {id}=await capture('needle 原文');
  const path='/v1/sources/'+id;
  const query=async (filters:Record<string,string>)=>{
    const result=await call('/v1/catalog?'+new URLSearchParams({q:'needle',...filters}));
    assert.equal(result.statusCode,200,result.body.slice(0,120));
    return result.json<CatalogResult>();
  };
  assert.equal((await call(path,{collection:collection+' › 特征',pinned:true},'PUT')).statusCode,200);
  assert.equal((await call(path+'/note',{body:'# 标题\nneedle 笔记',baseRevision:0},'PUT')).statusCode,200);
  for (const note of [true,false]) {
    const anchor={exact:'needle',prefix:'',suffix:'',start:0,pageHash:'0'.repeat(16),...(note ? {note:true} : {})};
    assert.equal((await call(path+'/annotations',{id:randomUUID(),anchor})).statusCode,200);
  }
  for (let i=0;i<10;i++) {
    const other=(await call('/v1/notes',{title:'Other '+i,collection:'AIXY › 特征'})).json<{source:Source}>().source;
    assert.equal((await call('/v1/sources/'+other.id+'/note',{body:'needle '+i,baseRevision:0},'PUT')).statusCode,200);
  }
  const notes=await query({type:'notes',collection});
  assert.deepEqual(notes.hits.map(h=>[h.sourceId,h.hitKind]),[[id,'annotation'],[id,'note']]);
  assert.equal(notes.hits[0]?.anchor?.note,true);
  assert.equal(notes.snapshot?.sources.find(s=>s.id===id)?.notePreview,'needle 笔记');
  const sources=await query({type:'sources',scope:'pinned',revision:notes.revision});
  assert.equal(sources.snapshot,undefined);
  assert.deepEqual(sources.hits.map(h=>h.hitKind),['annotation','document']);
  assert.equal(sources.hits[0]?.anchor?.note,undefined);
  assert.deepEqual((await query({scope:'unfiled'})).hits,[]);
  assert.deepEqual((await query({q:'原文',collection})).hits.map(h=>h.sourceId),[id]);
  assert.deepEqual((await query({q:'原文',collection:'AI'})).hits,[]);
  assert.equal((await call('/v1/catalog?type=other')).statusCode,400);
});

test('catalog revision follows committed summaries, ignores reading position and resets after restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'pellucid-catalog-'));
  let store=openStore(dir);
  t.after(async()=>{store.db.close();await rm(dir,{recursive:true,force:true});});
  const {db,library}=store;
  db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<205)
    INSERT INTO sources(id,title,url,versionId) SELECT n,'Item','https://example.org/'||n,'v'||n FROM seq`);
  assert.equal(store.listSources().length,200);
  assert.equal(store.sourceCount(),205);
  const before=library.revision();
  db.exec("BEGIN; UPDATE sources SET title='temporary'; ROLLBACK");
  library.saveProgress('1',1,'digest');
  assert.equal(library.revision(),before);
  db.exec("UPDATE journal_mode_flag SET active=0; INSERT INTO notes(source_id,body) VALUES('1','Remote note'); UPDATE journal_mode_flag SET active=1");
  const received=library.revision();
  assert.notEqual(received,before);
  library.addCollections(['testing']);
  const modified=library.revision();
  assert.notEqual(modified,received);
  db.close();
  store=openStore(dir);
  assert.notEqual(store.library.revision(),modified);
});

test('the welcome guide is a real library document, seeded once and never overwritten on replay', async t => {
  const { call } = await fixture(t);
  const guide = async (firstRun: boolean) => (await call('/v1/local/welcome', { english: false, firstRun })).json<{ source: Source | null }>().source;
  const doc = (await guide(true))!;
  assert.equal(doc.title, '欢迎使用 Pellucid');
  assert.equal(doc.kind, 'markdown');
  assert.equal(await guide(true), null);
  const url = '/v1/sources/' + doc.id;
  const renamed = await call(url, { title: '我的第一篇资料' }, 'PUT');
  assert.equal(renamed.statusCode, 200, renamed.body);
  const replay = (await guide(false))!;
  assert.equal(replay.id, doc.id);
  assert.equal(replay.title, '我的第一篇资料');
  assert.equal(replay.versionId, doc.versionId);
  assert.equal((await call(url, undefined, 'DELETE')).statusCode, 200);
  assert.equal(await guide(true), null);
});

test('removing a reading note keeps the article and rejects stale deletes, saves and restores', async t => {
  const { call, capture, reading } = await fixture(t);
  const source = await capture('原文保留。');
  const path = '/v1/sources/' + source.id;
  const body = '# 整理笔记\n\n手写观点';
  await call(path + '/note', { body, baseRevision: 0 }, 'PUT');
  assert.equal((await call(path + '/note', { revision: 2 }, 'DELETE')).statusCode, 409);
  assert.equal((await reading()).note, body);
  const deleted = await call(path + '/note', { revision: 1 }, 'DELETE');
  assert.equal(deleted.statusCode, 200, deleted.body);
  assert.deepEqual(deleted.json().note, {body: '', revision: 2});
  assert.equal((await reading()).source.id, source.id);
  assert.equal((await call(path + '/note', {body, baseRevision: 1}, 'PUT')).statusCode, 409);
  const basis = (await call(path + '/organizer/basis')).json();
  assert.equal(basis.preparedKey, basis.basisKey);
  assert.equal(basis.undoRevision, 2);
  assert.equal((await call(path + '/organizer/undo', {revision: 2})).json().note.body, body);
  assert.equal((await call(path + '/organizer/undo', {revision: 2})).statusCode, 409);
});

test('paper explanations stay active during long reasoning and output, but time out when idle', async t => {
  const reasoning = '思'.repeat(25_000);
  const paragraph = '文'.repeat(33_000);
  const { call, capture, reading } = await fixture(t, async function* (input, _context, signal) {
    t.mock.timers.tick(240_000);
    yield { kind: 'thinking', text: reasoning };
    t.mock.timers.tick(240_000);
    yield paragraph;
    t.mock.timers.tick(input.question === '停顿' ? 300_001 : 240_000);
    signal.throwIfAborted();
    yield '最后一段。';
  });
  const path = '/v1/sources/' + (await capture('论文正文')).id;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const question of ['停顿', '讲解论文']) {
    const input = { id: randomUUID(), question };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    const res = await call(path + '/ask', { ...input, contextHash: context.hash });
    const events = res.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)) as AnswerEvent);
    assert.deepEqual(events[0], { type: 'thinking', text: reasoning });
    assert.deepEqual(events[1], { type: 'delta', text: paragraph });
    if (question === '停顿') {
      assert.equal(events.at(-1)?.type, 'error');
      assert.match(res.body, /连续 5 分钟/);
      assert.equal((await reading()).turns.length, 0);
    } else {
      assert.equal(events.at(-1)?.type, 'done');
      assert.equal((await reading()).turns[0]?.answer, paragraph + '最后一段。');
    }
  }
});

test('scoped translation makes one OpenAI-compatible request without the document or tool catalog', async t => {
  const calls:string[]=[];
  const {call,capture}=await fixture(t, modelFromConfig({
    baseUrl:'http://localhost:9000/v1',model:'gpt-5',
    fetchImpl:async (_url,options)=>{
      calls.push(String(options?.body));
      return new Response('data: {"choices":[{"delta":{"content":"Tea and climate"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    },
  }));
  const source=await capture(selection.exact+' PRIVATE_DOCUMENT_BODY');
  const result=await call('/v1/sources/'+source.id+'/ask',{id:randomUUID(),question:'翻译成英文',selection});
  assert.match(result.body,/"type":"done"/);
  assert.equal(calls.length,1);
  assert.ok(calls[0]!.includes(selection.exact));
  assert.doesNotMatch(calls[0]!,/PRIVATE_DOCUMENT_BODY|search_document|web_search|append_reading_note/);
});

test('OpenAI-compatible replies distinguish a completed stream, upstream length limit and unexpected EOF', async t => {
  let ending = '';
  const part = 'data: {"choices":[{"delta":{"content":"已收到的段落。"}}]}\n\n';
  const { call, capture, reading } = await fixture(t, modelFromConfig({
    baseUrl: 'http://localhost:9000/v1', model: 'glm-5.3',
    fetchImpl: async () => new Response(part + ending, { headers: { 'content-type': 'text/event-stream' } }),
  }));
  const path = '/v1/sources/' + (await capture('论文正文')).id;
  for (const [tail, expected] of [
    ['', '断开'],
    ['data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n', '输出上限'],
    ['data: [DONE]', 'done'],
  ] as const) {
    ending = tail;
    const input = { id: randomUUID(), question: '讲解论文' };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    const res = await call(path + '/ask', { ...input, contextHash: context.hash });
    assert.ok(res.body.includes(expected), res.body);
    assert.equal((await reading()).turns.length, expected === 'done' ? 1 : 0);
  }
});

test('a paper explanation continues after a progress update using the existing tool evidence', async t => {
  const question = '讲解一下这篇论文';
  const progress = '我会先梳理论文的研究问题、核心方法和实验结论。本文结合三维场景生成与射线追踪；我正在核对这三部分的衔接及实验数字。';
  const conclusion = '场景生成负责构造训练样本，射线追踪把场景转换成射频信号。';
  let calls = 0;
  let afterLookup = progress;
  const { call, capture, reading } = await fixture(t, modelFromConfig({
    baseUrl: 'http://localhost:9000/v1', model: 'kimi-k3.1-pro',
    fetchImpl: async (_url, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { role: string; content: unknown }[] };
      calls++;
      if (calls === 3) {
        assert.match(JSON.stringify(messages), new RegExp(question));
        assert.ok(messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('射线追踪')));
        if (afterLookup) assert.ok(messages.some(m => m.role === 'assistant' && m.content === afterLookup));
      }
      const delta = calls === 1 ? { content: '先查看论文结构。', tool_calls: [{ index: 0, id: 'read_paper', type: 'function',
        function: { name: 'get_document_outline', arguments: '{}' } }] } : { content: calls === 2 ? afterLookup : conclusion };
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  }));
  const path = '/v1/sources/' + (await capture('# 射线追踪\n\n' + conclusion)).id;
  for (const lastStep of [progress, '']) {
    calls = 0;
    afterLookup = lastStep;
    const res = await call(path + '/ask', { id: randomUUID(), question, includeHistory: false });
    assert.match(res.body, /"type":"done"/, res.body);
    assert.equal(calls, 3);
  }
  const { turns } = await reading();
  assert.equal(turns.length, 2);
  assert.ok(turns.every(turn => turn.answer.endsWith(conclusion)));
});

test('repeated progress is not saved, and short answers and requested plans complete on the first attempt', async t => {
  const progress = '已确认论文的主要方法。接下来我会重点核对三部分之间的接口，以及各项实验的提升幅度。';
  let reply = progress;
  let calls = 0;
  const { call, capture, reading } = await fixture(t, modelFromConfig({
    baseUrl: 'http://localhost:9000/v1', model: 'kimi-k3.1-pro',
    fetchImpl: async () => {
      calls++;
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  }));
  const path = '/v1/sources/' + (await capture('论文正文')).id;
  const ask = (question: string) => call(path + '/ask', { id: randomUUID(), question });
  assert.match((await ask('讲解一下这篇论文')).body, /"type":"error"/);
  assert.equal(calls, 2);
  assert.equal((await reading()).turns.length, 0);
  assert.match((await ask('列出你讲解这篇论文的计划')).body, /"type":"done"/);
  reply = '射线追踪通过计算信号的传播路径来生成模拟观测。';
  assert.match((await ask('用一句话解释射线追踪')).body, /"type":"done"/);
  assert.equal(calls, 4);
  assert.equal((await reading()).turns.length, 2);
});

test('chat can append a cited screenshot note without overwriting handwriting or repeating a retried action', async t => {
  let fail = false;
  let calls = 0;
  const answer = modelFromConfig({ baseUrl: 'http://localhost:9000/v1', model: 'glm-5.3',
    fetchImpl: async (_url, init) => {
      calls++;
      const request = JSON.parse(String(init?.body));
      const names = request.tools.map((tool: { function: { name: string } }) => tool.function.name);
      assert.ok(names.includes('append_reading_note') && names.includes('web_search') && names.includes('fetch_webpage'));
      const toolDone = request.messages.some((message: { role: string }) => message.role === 'tool');
      const delta = toolDone ? { content: '已整理。' } : { tool_calls: [{ index: 0, id: 'call_note', type: 'function',
        function: { name: 'append_reading_note', arguments: JSON.stringify({ markdown: '方法概括 [E1]\n\n{{image:E1}}' }) } }] };
      return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: toolDone ? (fail ? 'length' : 'stop') : 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const { call, capture, reading } = await fixture(t, answer);
  const source = await capture('论文方法与图例。');
  const path = '/v1/sources/' + source.id;
  const { asset } = (await call('/v1/assets', { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' })).json();
  const anchor = { ...selection, imageAsset: asset };
  await call(path + '/annotations', { id: randomUUID(), anchor });
  const hand = '我的看法。  \n';
  await call(path + '/note', { body: hand, baseRevision: 0 }, 'PUT');
  const input = { id: randomUUID(), question: '请把这部分精炼到笔记中', selection: anchor, webSearch: true };
  fail = true;
  assert.match((await call(path + '/ask', input)).body, /"type":"error"/);
  assert.equal((await reading()).note, hand);
  fail = false;
  const saved = await call(path + '/ask', input);
  assert.match(saved.body, /正在整理到阅读笔记/);
  assert.match(saved.body, /"type":"done"/);
  const draft = await reading();
  assert.equal(draft.note, hand + '\n\n方法概括\n\n![阅读配图](assets/' + asset + ')');
  assert.equal(calls, 4);
  await call(path + '/ask', input);
  assert.equal(calls, 4);
  assert.equal((await reading()).noteRevision, draft.noteRevision);
  const reverted = await call(path + '/organizer/undo', { revision: draft.noteRevision });
  assert.equal(reverted.json().note.body, hand);
});

test('focused translation keeps the selection and a smaller evidence budget than broad reading',async t=>{
  const {call,capture}=await fixture(t,async function*(){ yield 'unused'; });
  const content=Array.from({length:38},(_,i)=>'Section '+i+' '+('abcdefghij '.repeat(19))).join('\n\n');
  const {id}=await capture(content);
  async function context(question:string) {
    const response=await call('/v1/sources/'+id+'/context',{id:randomUUID(),question,selection,
      livePage:{url:article,text:content}});
    assert.equal(response.statusCode,200);
    return response.json<ContextPreview>().citations;
  }
  const focused=await context('翻译选中的内容'), broad=await context('概括全文');
  const length=(items:ContextPreview['citations'])=>items.reduce((sum,item)=>sum+item.text.length,0);
  assert.equal(focused[0].kind,'selection');
  assert.ok(length(focused)<=6000);
  assert.ok(length(broad)>6000);
});

test('chat limits document and note context, requires write intent and keeps temporary history off disk', async t => {
  const { call, capture, reading } = await fixture(t, async function* (input, context, _signal, _images, tools) {
    if (input.ephemeral) assert.deepEqual(context.history, [{ question: '临时问题', answer: '临时回复' }]);
    assert.equal(Boolean(tools?.stageNote), input.question === '请把结论写到我的笔记中');
    tools?.stageNote?.('仅追加本次结论。');
    yield '模型答复。';
  });
  const source = await capture('不能外发的正文。', { id: randomUUID(), anchor: selection, comment: '不能外发的批注。' });
  const path = '/v1/sources/' + source.id;
  const noScope = { id: randomUUID(), question: '我的笔记有哪些？不要写入笔记', selection, includeDocument: false, includeNotes: false };
  const scoped = (await call(path + '/context', { ...noScope, livePage: { url: article, text: '不能外发的实时正文' } })).json<ContextPreview>();
  assert.deepEqual(scoped.toolScope, { document: false, notes: false, library: false, web: false });
  assert.deepEqual(scoped.citations.map(c => c.kind), ['selection']);
  assert.doesNotMatch(JSON.stringify(scoped), /不能外发/);
  assert.equal(scoped.delivery?.livePageKey, undefined);
  const offline = (await call(path + '/context', { id: randomUUID(), question: '总结正文，不要联网，不要查资料库，不要读取我的笔记' })).json<ContextPreview>();
  assert.deepEqual(offline.toolScope, { document: true, notes: false, library: false, web: false });
  assert.ok(offline.citations.every(c => c.kind === 'document'));
  for (const question of ['总结一下我的笔记', '请把结论写到笔记中，但不要写入笔记', '请把结论写到我的笔记中']) {
    assert.match((await call(path + '/ask', { id: randomUUID(), question })).body, /"type":"done"/);
  }
  const before = await reading();
  assert.equal(before.note?.match(/仅追加本次结论/g)?.length, 1);
  const temporary = { id: randomUUID(), question: '接着刚才的问题', ephemeral: true,
    temporaryHistory: [{ question: '临时问题', answer: '临时回复' }] };
  assert.match((await call(path + '/ask', temporary)).body, /"type":"done"/);
  assert.equal((await reading()).turns.length, before.turns.length);
  const persistent = (await call(path + '/context', { ...temporary, ephemeral: false })).json<ContextPreview>();
  assert.doesNotMatch(JSON.stringify(persistent.history), /临时回复/);
});

test('note diff retains both versions and separates changes around an unchanged paragraph', () => {
  const old = '# 标题\n旧观点\n保留这段\n旧结论', next = '# 标题\n新观点\n保留这段\n新结论';
  for (const [before, after] of [[old, next], ['', next], [old, ''], [old, old], ['a\n'.repeat(1000), 'b\n'.repeat(1000)]] as const) {
    const runs = noteDiff(before, after);
    assert.equal(runs.filter(r => r.kind !== 'added').map(r => r.text).join(''), before);
    assert.equal(runs.filter(r => r.kind !== 'removed').map(r => r.text).join(''), after);
  }
  assert.ok(noteDiff(old, next).some(run => run.kind === 'same' && run.text === '保留这段\n'));
});

test('captures, versions, colors, updates, lists, and deletes annotations without duplicating retries', async t => {
  const { hub, auth, call, capture, reading } = await fixture(t);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { host: auth.host } })).statusCode, 401);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { ...auth, origin: 'https://example.com' } })).statusCode, 403);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { ...auth, host: 'example.com' } })).statusCode, 403);
  const annotation = { id: randomUUID(), anchor: selection, color: 'sky' as const };
  const first = await capture(selection.exact, annotation);
  assert.deepEqual(await capture(selection.exact, annotation), first);
  const second = await capture(`${selection.exact}\n\n新的段落`);
  assert.equal(second.id, first.id);
  assert.notEqual(second.versionId, first.versionId);
  assert.equal((await capture(selection.exact, annotation)).versionId, second.versionId);
  assert.deepEqual((await call('/v1/web/import', { url: article, mode: 'link' })).json<{ source: Source }>().source, second);

  const path = `/v1/sources/${first.id}`;
  assert.equal((await hub.inject({ url: path, headers: { host: auth.host } })).statusCode, 401);
  assert.equal((await call(`${path}/archive?version=${first.versionId}`)).json().markdown, selection.exact);
  assert.equal((await call(`${path}/annotations/${annotation.id}`, { comment: '注意海拔', color: 'sage' }, 'PUT')).statusCode, 200);
  const state = await reading();
  assert.deepEqual(state.annotations, [{ id: annotation.id, anchor: selection, color: 'sage', comment: '注意海拔', versionId: first.versionId }]);

  const listed = (await call('/v1/sources?q=随笔')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.annotationCount, 1);
  assert.equal((await call(path)).json<{ reading: Reading }>().reading.source.id, first.id);

  assert.equal((await call(`${path}/annotations/${annotation.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await reading()).annotations.length, 0);
});

test('link-only captures keep the saved title and offline text when annotating or restoring from trash', async t => {
  const { call, capture, reading } = await fixture(t);
  const original = await capture(selection.exact);
  const path = `/v1/sources/${original.id}`;
  const link = { url: article, title: 'example.com', markdown: WEB_LIVE_ARCHIVE };
  const annotation = { id: randomUUID(), anchor: selection };
  const annotated = await call('/v1/captures', { ...link, annotation });
  assert.equal(annotated.statusCode, 200, annotated.body);
  assert.equal((await reading()).annotations[0]?.versionId, original.versionId);
  assert.equal((await call(path, undefined, 'DELETE')).statusCode, 200);
  const restored = await call('/v1/captures', link);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.deepEqual(restored.json<{ source: Source }>().source, original);
  assert.equal((await call(path + '/archive')).json().markdown, selection.exact);
  assert.equal((await reading()).annotations[0]?.id, annotation.id);
});

test('keeps live citations on their own snapshot and rejects deleting a turn under another source', async t => {
  const { call, capture } = await fixture(t, async function* () { yield 'See [E1]'; });
  const source = await capture('原归档正文。');
  const other = (await call('/v1/captures', { url: 'https://example.com/other', title: 'Other', markdown: 'Other' })).json<{ source: Source }>().source;
  const path = `/v1/sources/${source.id}`;
  const livePage = { url: 'https://example.com/chapter', text: '在线章节的内容和原始归档不同。' };
  const input = { id: randomUUID(), question: '引用在线章节', livePage };
  const context = (await call(`${path}/context`, input)).json<ContextPreview>();
  assert.ok(context.delivery?.key);
  assert.ok(context.delivery?.livePageKey);
  const result = await call(`${path}/ask`, { ...input, contextHash: context.hash });
  assert.match(result.body, /"type":"done"/);
  const saved = (await call(path)).json<{ reading: Reading }>().reading;
  assert.equal(saved.source.versionId, source.versionId);
  const cite = saved.turns[0]!.citations[0]!;
  assert.notEqual(cite.versionId, source.versionId);
  assert.equal((await call(`${path}/archive?version=${cite.versionId}`)).json<{ markdown: string }>().markdown, livePage.text);
  assert.equal((await call(`${path}/insights`, { turnId: input.id, text: '收藏片段' })).statusCode, 200);
  assert.equal((await call(`/v1/sources/${other.id}/turns/${input.id}`, undefined, 'DELETE')).statusCode, 404);
  assert.equal((await call(path)).json<{ reading: Reading }>().reading.insights[0]?.text, '收藏片段');
});

test('proves the Hub identity without requiring a pairing token in the request', async t => {
  const { hub, auth } = await fixture(t);
  const nonce = randomBytes(32).toString('hex');
  const response = await hub.inject({ url: `/health?nonce=${nonce}`, headers: { host: auth.host } });
  const expected = createHmac('sha256', auth.authorization.slice('Bearer '.length)).update(`pellucid-hub:${nonce}`).digest('hex');
  assert.equal(response.statusCode, 204);
  assert.equal(response.headers['x-pellucid-proof'], expected);
});

test('previews a bounded context before streaming Q&A and note synthesis, then exports without overwriting manual notes', async t => {
  let calls = 0;
  const { call, capture, reading } = await fixture(t, async function* (input, context) {
    calls++;
    if (input.mode === 'synthesize') {
      assert.ok(context.citations.some(item => item.kind === 'insight'));
      yield '# 核心笔记\n\n- 海拔决定香气 [E1]';
      return;
    }
    assert.ok(context.citations.some(item => item.text.includes('海拔改变茶叶香气')));
    yield '海拔会影响香气';
    yield ' [E1]。';
  });
  const markdown = ['无关背景。'.repeat(3_000), '海拔改变茶叶香气。'].join('\n\n');
  const source = await capture(markdown, { id: randomUUID(), anchor: selection });
  const path = `/v1/sources/${source.id}`;
  const question = { id: randomUUID(), question: '海拔如何改变茶叶香气？', selection };
  const preview = (await call(`${path}/context`, question)).json<ContextPreview>();
  assert.equal(preview.citations[0]?.text, selection.exact);
  assert.ok(preview.citations.reduce((length, { text }) => length + text.length, 0) <= 10_000);
  assert.equal(calls, 0);

  const stale = await call(`${path}/ask`, { ...question, contextHash: '0'.repeat(64) });
  assert.equal(stale.statusCode, 409, stale.body);
  const stream = await call(`${path}/ask`, { ...question, contextHash: preview.hash });
  assert.equal(stream.statusCode, 200, stream.body);
  const events = stream.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)) as AnswerEvent);
  assert.deepEqual(events.map(event => event.type), ['delta', 'delta', 'done']);
  assert.equal((await call(`${path}/ask`, { ...question, contextHash: preview.hash })).statusCode, 200);
  assert.equal(calls, 1);
  assert.equal((await reading()).turns[0]?.citations[0]?.id, 'E1');
  assert.equal((await call(`${path}/insights`, { turnId: question.id, text: '海拔会影响香气 [E1]。' })).statusCode, 200);

  const firstNote = await call(`${path}/note`, { body: '第一版笔记', baseRevision: 0 }, 'PUT');
  assert.equal(firstNote.statusCode, 200, firstNote.body);
  const firstRevision = firstNote.json<NoteSaveResult>().note.revision;
  const synthInput = { id: randomUUID(), question: '整理结构化笔记', mode: 'synthesize' as const };
  const synthPreview = (await call(`${path}/context`, synthInput)).json<ContextPreview>();
  const synthStream = await call(`${path}/synthesize`, { ...synthInput, contextHash: synthPreview.hash });
  assert.equal(synthStream.statusCode, 200, synthStream.body);
  const synthEvents = synthStream.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)) as SynthesizeEvent);
  assert.equal(synthEvents.at(-1)?.type, 'done');
  assert.equal((await reading()).turns.length, 1);
  assert.equal((await reading()).note, '第一版笔记');
  assert.equal((await reading()).noteRevision, firstRevision);

  const output = await call(`${path}/export`, { revision: firstRevision });
  assert.equal(output.statusCode, 200, output.body);
  const file = output.json().path;
  await writeFile(file, (await readFile(file, 'utf8')) + '\n我的手写内容\n');
  const second = await call(`${path}/note`, { body: '第二版笔记', baseRevision: firstRevision }, 'PUT');
  assert.equal(second.statusCode, 200, second.body);
  const secondRevision = second.json<NoteSaveResult>().note.revision;
  const staleEdit = await call(`${path}/note`, { body: '另一窗口的手写笔记', baseRevision: firstRevision }, 'PUT');
  assert.equal(staleEdit.statusCode, 409);
  assert.deepEqual(staleEdit.json<NoteSaveResult>().note, { body: '第二版笔记', revision: secondRevision });
  const retriedSave = await call(`${path}/note`, { body: '第二版笔记', baseRevision: firstRevision }, 'PUT');
  assert.deepEqual(retriedSave.json<NoteSaveResult>(), { saved: true, note: { body: '第二版笔记', revision: secondRevision } });
  assert.equal((await call(`${path}/export`, { revision: firstRevision })).statusCode, 409);
  assert.match(await readFile(file, 'utf8'), /第一版笔记/);
  assert.equal((await call(`${path}/export`, { revision: secondRevision })).json().path, file);
  const updated = await readFile(file, 'utf8');
  assert.match(updated, /第二版笔记[\s\S]*我的手写内容/);
  assert.doesNotMatch(updated, /第一版笔记/);
  const changed = updated.replace('第二版笔记', '手动编辑管理区');
  await writeFile(file, changed);
  const third = await call(`${path}/note`, { body: '第三版笔记', baseRevision: secondRevision }, 'PUT');
  assert.equal(third.statusCode, 200, third.body);
  assert.equal((await call(`${path}/export`, { revision: third.json<NoteSaveResult>().note.revision })).statusCode, 409);
  assert.equal(await readFile(file, 'utf8'), changed);
  assert.equal((await reading()).note, '第三版笔记');
});

test('retries a locked export after recovering a previously interrupted write', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-export-'));
  const store = openStore(dataDir);
  t.after(async () => {
    store.db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const source = store.capture({ url: article, title: 'Export recovery', markdown: 'Article' });
  const first = store.saveNote(source.id, 'first draft', 0).note;
  const { path } = exportMarkdown(store, source, first, dataDir);
  const previous = (await readFile(path, 'utf8')).replace('first draft', 'second draft');
  const managed = previous.match(/<!-- PELLUCID:START -->[\s\S]*<!-- PELLUCID:END -->/)![0];
  await writeFile(path, `${previous}\nmanual notes\n`);
  store.db.prepare('UPDATE exports SET pending_hash = ? WHERE source_id = ?').run(hash(managed), source.id);
  const draft = store.saveNote(source.id, 'third draft', first.revision).note;

  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === path) throw new Error('file temporarily locked');
      rename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => exportMarkdown(store, source, draft, dataDir), /file temporarily locked/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }

  assert.equal(exportMarkdown(store, source, draft, dataDir).path, path);
  assert.equal(store.db.prepare('SELECT note_revision FROM exports WHERE source_id = ?').get(source.id)?.note_revision, draft.revision);
  assert.match(await readFile(path, 'utf8'), /third draft[\s\S]*manual notes/);
});

test('Markdown exports keep the last complete note when a linked image is missing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pellucid-export-images-'));
  const store = openStore(directory);
  t.after(async () => { store.db.close(); await rm(directory, { recursive: true, force: true }); });
  const source = store.capture({ url: article, title: 'Export', markdown: 'Article' });
  const asset = store.saveAsset('data:image/png;base64,iVBORw0KGgo=');
  const missing = 'a'.repeat(64) + '.png';
  const first = store.saveNote(source.id, '![原图](assets/' + asset + ')', 0).note;
  const { path } = exportMarkdown(store, source, first, directory);
  const exported = await readFile(path, 'utf8');
  const copy = join(directory, 'exports', 'assets', asset);
  const originalBytes = await readFile(copy);
  await rm(join(directory, 'assets', asset));
  assert.equal(exportMarkdown(store, source, first, directory).path, path);
  await writeFile(copy, 'incomplete');
  assert.throws(() => exportMarkdown(store, source, first, directory), /副本也已改变/);
  await writeFile(copy, originalBytes);
  const broken = store.saveNote(source.id, first.body + '\n![新图](assets/' + missing + ')', first.revision).note;
  assert.throws(() => exportMarkdown(store, source, broken, directory), /图片缺失/);
  assert.equal(await readFile(path, 'utf8'), exported);
  assert.equal(store.db.prepare('SELECT note_revision FROM exports WHERE source_id = ?').get(source.id)?.note_revision, first.revision);
  const code = store.saveNote(source.id, '~~~md\n![示例](assets/' + missing + ')\n~~~', broken.revision).note;
  assert.equal(exportMarkdown(store, source, code, directory).path, path);
});

test('keeps existing handwritten notes when adding versioned saves', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-note-migration-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const legacy = new DatabaseSync(join(dataDir, 'pellucid.sqlite'));
  const id = randomUUID();
  try {
    legacy.exec('CREATE TABLE notes (source_id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    legacy.prepare('INSERT INTO notes (source_id, body) VALUES (?, ?)').run(id, '保留以前的手写笔记');
  } finally {
    legacy.close();
  }
  const store = openStore(dataDir);
  try {
    assert.deepEqual(store.noteForPublication(id, 1), { body: '保留以前的手写笔记', revision: 1 });
  } finally {
    store.db.close();
  }
});

test('paired clients cannot access disk imports, reloads, archive writes or private settings', async t => {
  const { hub, auth, capture } = await fixture(t);
  const { id } = await capture('article');
  for (const [method,url] of [
    ['GET','/v1/settings'], ['POST','/v1/local/markdown'], ['POST','/v1/local/pdf'],
    ['POST','/v1/sources/'+id+'/reload'], ['PUT','/v1/sources/'+id+'/archive'],
  ] as const) {
    const res = await hub.inject({method,url,headers:auth,...(method!=='GET' && {payload:{path:'example.md'}})});
    assert.equal(res.statusCode, 403, url);
  }
});

test('imports, annotates, edits, reloads, and deletes local markdown files', async t => {
  const { call } = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-md-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mdPath = join(dir, 'paper.md');
  await writeFile(mdPath, '# 深度学习笔记\n\n注意力机制的核心是加权聚合。');

  const imported = (await call('/v1/local/markdown', { path: mdPath })).json<{ source: Source }>().source;
  assert.equal(imported.kind, 'markdown');
  assert.equal(imported.title, '深度学习笔记');

  const annId = randomUUID();
  const added = await call(`/v1/sources/${imported.id}/annotations`, { id: annId, anchor: selection, color: 'rose', comment: '核心句' });
  assert.equal(added.statusCode, 200, added.body);
  assert.equal(added.json().annotations.length, 1);

  const archive = `/v1/sources/${imported.id}/archive`;
  const edited = await call(archive, { markdown: '# 深度学习笔记 v2\n\n更新后的段落。', baseVersion: imported.versionId }, 'PUT');
  assert.equal(edited.statusCode, 200, edited.body);
  assert.match(await readFile(mdPath, 'utf8'), /更新后的段落/);
  assert.equal((await call(archive, { markdown: '来自旧窗口的修改', baseVersion: imported.versionId }, 'PUT')).statusCode, 409);

  const changedOutside = '# 外部修改标题\n\n外部编辑器写入的内容。';
  await writeFile(mdPath, changedOutside);
  const { source: current } = edited.json<{ source: Source }>();
  assert.equal((await call(archive, { markdown: '覆盖尝试', baseVersion: current.versionId }, 'PUT')).statusCode, 409);
  assert.equal(await readFile(mdPath, 'utf8'), changedOutside);
  const reloaded = (await call(`/v1/sources/${imported.id}/reload`, {})).json<{ source: Source }>().source;
  assert.equal(reloaded.title, '外部修改标题');

  const onlyMd = (await call('/v1/sources?kind=markdown')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(onlyMd.length, 1);
  assert.equal((await call(`/v1/sources/${imported.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call('/v1/sources?kind=markdown')).json<{ sources: SourceSummary[] }>().sources.length, 0);
});

test('saving a truncated local Markdown archive preserves the original file', async t => {
  const { call } = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-md-long-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'long.md');
  const original = 'a'.repeat(MAX_ARCHIVE_CHARS) + '\n\n保留尾部';
  await writeFile(path, original);
  const { source } = (await call('/v1/local/markdown', { path })).json<{ source: Source }>();
  const saved = await call(`/v1/sources/${source.id}/archive`, { markdown: '新内容', baseVersion: source.versionId }, 'PUT');
  assert.equal(saved.statusCode, 409);
  assert.equal(await readFile(path, 'utf8'), original);
});

test('local PDF import, binary read, text indexing, area asset, and multimodal Q&A', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-pdf-'));
  let seenImages: string[] = [];
  const hub = createHub({
    settingsToken: 'pdf-settings',
    token: 't'.repeat(48),
    dataDir: dir,
    async *answer(_input, _context, _signal, images) {
      seenImages = images ?? [];
      yield '图中的柱状图显示指标上升 [E1]。';
    },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}`, 'x-pellucid-settings-token':'pdf-settings' }, payload,
  });

  const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'ascii');
  const pdfPath = join(dir, 'paper.pdf');
  await writeFile(pdfPath, fakePdf);

  const imported = (await call('/v1/local/pdf', { path: pdfPath })).json<{ source: Source }>().source;
  assert.equal(imported.kind, 'pdf');
  assert.equal(imported.title, 'paper');

  const drawingsPath = `/v1/sources/${imported.id}/pdf-drawings`;
  const oldDrawing = { id: randomUUID(), page: 1, kind: 'note', color: '#2b88eb', pos: { x: .2, y: .4 }, text: '旧便签' };
  const migration = { id: randomUUID(), upsert: [], remove: [], legacy: [oldDrawing] };
  assert.deepEqual((await call(drawingsPath, migration, 'PUT')).json().drawings, [oldDrawing]);
  const nextDrawing = { ...oldDrawing, id: randomUUID(), text: '新便签' };
  const update = { id: randomUUID(), upsert: [nextDrawing], remove: [oldDrawing.id] };
  assert.deepEqual((await call(drawingsPath, update, 'PUT')).json().drawings, [nextDrawing]);
  assert.deepEqual((await call(drawingsPath, migration, 'PUT')).json().drawings, [nextDrawing]);
  assert.deepEqual((await call(drawingsPath)).json().drawings, [nextDrawing]);

  const moved = { ...nextDrawing, pos: { x: .73, y: .18 }, text: '修改后的便签', fontSize: 24, textColor: '#b63160', framed: false, bold: true, runs: [{ start: 1, end: 3, textColor: '#efffee', bold: false, fontSize: 16 }], rect: { x: .73, y: .18, w: .22, h: .1 } };
  for (const invalid of [{ fontSize: 50 }, { textColor: 'bad' }, { framed: 'false' }]) {
    assert.equal((await call(drawingsPath, { id: randomUUID(), upsert: [{ ...moved, ...invalid }], remove: [] }, 'PUT')).statusCode, 400);
  }
  const move = { id: randomUUID(), upsert: [moved], remove: [] };
  assert.deepEqual((await call(drawingsPath, move, 'PUT')).json().drawings, [moved]);
  assert.deepEqual((await call(drawingsPath, update, 'PUT')).json().drawings, [moved]);
  await call(drawingsPath, { ...move, id: randomUUID(), upsert: [nextDrawing] }, 'PUT');
  assert.deepEqual((await call(drawingsPath)).json().drawings, [nextDrawing]);

  const annotationsPath = `/v1/sources/${imported.id}/annotations`;
  for (const kind of ['rect', 'ellipse']) {
    const shape = { id: randomUUID(), page: 1, kind, color: '#e45c70', strokeWidth: 2.5, rect: { x: .1, y: .2, w: .2, h: .1 } };
    const edit = { id: randomUUID(), upsert: [shape], remove: [] };
    const created = (await call(drawingsPath, edit, 'PUT')).json();
    assert.equal(created.annotations.length, 1);
    assert.equal(created.annotations[0].anchor.shape.kind, kind);
    assert.equal((await call(drawingsPath, edit, 'PUT')).json().annotations.length, 1);
    await call(annotationsPath + '/' + shape.id, { color: 'sage', comment: '保留我的观察' }, 'PUT');
    const saved = (await call(drawingsPath)).json().drawings.find((d: { id: string }) => d.id === shape.id);
    assert.equal(saved.color, '#28a96e');
    assert.equal(saved.comment, '保留我的观察');
    await call(drawingsPath, { id: randomUUID(), upsert: [], remove: [shape.id] }, 'PUT');
    assert.equal((await call(`/v1/sources/${imported.id}`)).json().reading.annotations.length, 0);
    await call(drawingsPath, { id: randomUUID(), upsert: [saved], remove: [] }, 'PUT');
    assert.equal((await call(`/v1/sources/${imported.id}`)).json().reading.annotations[0].comment, saved.comment);
    await call(annotationsPath + '/' + shape.id, undefined, 'DELETE');
    assert.deepEqual((await call(drawingsPath)).json().drawings, [nextDrawing]);
  }

  const bin = await call(`/v1/sources/${imported.id}/pdf`);
  assert.equal(bin.statusCode, 200);
  assert.equal(bin.rawPayload.toString('ascii'), fakePdf.toString('ascii'));

  const indexed = await call(`/v1/sources/${imported.id}/archive`, {
    markdown: '## 第 1 页\n\n实验结果显示准确率提升 12%。', baseVersion: imported.versionId,
  }, 'PUT');
  assert.equal(indexed.statusCode, 200, indexed.body);

  // 1x1 transparent PNG
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const assetRes = (await call('/v1/assets', { dataUrl: pngDataUrl })).json<{ asset: string }>();
  assert.match(assetRes.asset, /^[a-f0-9]{64}\.png$/);

  const fetchedAsset = await call(`/v1/assets/${assetRes.asset}`);
  assert.equal(fetchedAsset.statusCode, 200);
  assert.equal(fetchedAsset.headers['content-type'], 'image/png');

  const areaAnchor = {
    exact: '[PDF 第 1 页区域截图]',
    prefix: '',
    suffix: '',
    start: 1,
    pageHash: '1234567890abcdef',
    page: 1,
    rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.3 }],
    imageAsset: assetRes.asset,
  };
  const annRes = await call(`/v1/sources/${imported.id}/annotations`, { id: randomUUID(), anchor: areaAnchor, color: 'sky', comment: '看图 1' });
  assert.equal(annRes.statusCode, 200, annRes.body);
  assert.equal(annRes.json().annotations[0].anchor.imageAsset, assetRes.asset);

  const qId = randomUUID();
  const preview = (await call(`/v1/sources/${imported.id}/context`, { id: qId, question: '这张图说明了什么？', selection: areaAnchor })).json<ContextPreview>();
  assert.deepEqual(preview.imageAssets, [assetRes.asset]);
  const askRes = await call(`/v1/sources/${imported.id}/ask`, { id: qId, question: '这张图说明了什么？', selection: areaAnchor, contextHash: preview.hash });
  assert.equal(askRes.statusCode, 200, askRes.body);
  assert.equal(seenImages.length, 1);
  assert.ok(seenImages[0]?.startsWith('data:image/png;base64,'));
  const nextPreview = (await call(`/v1/sources/${imported.id}/context`, { id: randomUUID(), question: '结论是什么？' })).json<ContextPreview>();
  assert.deepEqual(nextPreview.imageAssets, [assetRes.asset]);
  assert.equal(nextPreview.history[0]?.question, '这张图说明了什么？');
  const imageOnly = { id: randomUUID(), selection: imageAttachmentAnchor(assetRes.asset, '照片', undefined) };
  const photoContext = (await call(`/v1/sources/${imported.id}/context`, imageOnly)).json<ContextPreview>();
  assert.deepEqual(photoContext.imageAssets, [assetRes.asset]);
  seenImages = [];
  const photoAnswer = await call(`/v1/sources/${imported.id}/ask`, { ...imageOnly, contextHash: photoContext.hash });
  assert.match(photoAnswer.body, /"type":"done"/);
  assert.deepEqual(seenImages, [pngDataUrl]);
  assert.equal((await call(`/v1/sources/${imported.id}/context`, { id: randomUUID(), question: ' ' })).statusCode, 400);
});

test('image retries retain the original attachment and collected excerpts stay with their answer version', async t => {
  const pictures: (string[] | undefined)[] = [];
  const { capture, call, reading } = await fixture(t, async function* (input, _context, _signal, images) {
    pictures.push(images);
    yield input.question.includes('编辑') ? '新版本 [E1]' : '原来的答案'; // The first answer does not cite its attachment.
  });
  const path = '/v1/sources/' + (await capture('正文')).id;
  const original = 'data:image/png;base64,iVBORw0KGgo=';
  const other = 'data:image/png;base64,iVBORw0KGgoAAA==';
  const upload = async (dataUrl: string) => imageAttachmentAnchor((await call('/v1/assets', { dataUrl })).json().asset, '配图');
  const originalAnchor = await upload(original);
  const otherAnchor = await upload(other);
  const id = randomUUID();
  async function askVersion(request: Record<string, unknown>) {
    const context = await call(path + '/context', request);
    assert.equal(context.statusCode, 200, context.body);
    const answer = await call(path + '/ask', { ...request, contextHash: context.json().hash });
    assert.match(answer.body, /"type":"done"/);
    return (await reading()).turns[0]!;
  }
  const first = await askVersion({ id, selection: originalAnchor });
  assert.deepEqual(first.citations, []);
  assert.equal((await call(path + '/insights', { turnId: id, text: first.answer, createdAt: first.createdAt })).statusCode, 200);
  await askVersion({ id: randomUUID(), replaceTurnId: id });
  const changed = await askVersion({ id: randomUUID(), replaceTurnId: id, question: '编辑后的问题', selection: otherAnchor });
  assert.deepEqual(pictures, [[original], [original], [other]]);
  assert.deepEqual(changed.selection, otherAnchor);
  assert.equal(changed.citations[0]?.anchor?.imageAsset, otherAnchor.imageAsset);
  const collected = (await reading()).insights[0]!;
  assert.equal(collected.answerSnapshot?.question, first.question);
  assert.equal(collected.answerSnapshot?.createdAt, first.createdAt);
  assert.deepEqual(collected.answerSnapshot?.citations, []);
  assert.equal(collected.text, first.answer);
  assert.equal((await call(path + '/insights', { turnId: id, text: first.answer, createdAt: first.createdAt })).statusCode, 409);
  assert.equal((await call(path + '/turns/' + id + '/revision', { index: 0 }, 'PUT')).statusCode, 200);
  await askVersion({ id: randomUUID(), replaceTurnId: id, question: '再看一次' });
  assert.deepEqual(pictures.at(-1), [original]);
  const absent = { ...originalAnchor, imageAsset: 'a'.repeat(64) + '.png' };
  assert.equal((await call(path + '/ask', { id: randomUUID(), selection: absent })).statusCode, 409);
});

test('cross-source search, Obsidian asset copy on export, and Notion incremental sync', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-v1-'));
  const vault = join(dir, 'vault');
  const typoraDirectory = join(dir, 'typora');
  await mkdir(vault);
  await mkdir(typoraDirectory);
  const notionCalls: Array<{ method: string; url: string }> = [];
  const parents = new Map([['legacy-page', 'parent-1']]);
  const trashedPages = new Set<string>();
  const refusedPages = new Map<string, number>();
  let nextPageId: string | undefined;
  let notionMarkdown = '';
  let remoteConflict = false;
  let loseCreateResponse = false;
  let failBeforeCreate = false;
  let recoveryChildren: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    notionCalls.push({ method, url });
    if (method === 'POST' && url.endsWith('/pages')) {
      if (failBeforeCreate) { failBeforeCreate = false; throw new Error('offline before creation'); }
      const { children, parent } = JSON.parse(String(init?.body)) as {
        children: Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }>;
        parent: { page_id: string };
      };
      const id = nextPageId ?? (parent.page_id === 'parent-2' ? 'page-5678' : 'page-1234');
      nextPageId = undefined;
      parents.set(id, parent.page_id);
      notionMarkdown = children.map(block => block.paragraph.rich_text[0]!.text.content).join('\n\n');
      if (loseCreateResponse) {
        loseCreateResponse = false;
        recoveryChildren = [id];
        throw new Error('连接中断');
      }
      return Response.json({ id });
    }
    if (method === 'GET' && url.includes('/blocks/parent1/children?')) {
      return Response.json(url.includes('start_cursor=next') ? { results: recoveryChildren.map(id => ({ id, type: 'child_page' })) }
        : { results: [{ id: 'unrelated-block', type: 'paragraph' }], next_cursor: 'next' });
    }
    if (method === 'GET' && url.endsWith('/databases/db-one')) return Response.json({ properties: { Name: { type: 'title' } } });
    if (method === 'POST' && url.endsWith('/databases/dbone/query')) return Response.json({ results: [{ id: 'large-sibling' }] });
    if (method === 'GET' && url.includes('/pages/large-sibling/markdown?')) return Response.json({ truncated: true, markdown: '另一份资料' });
    if (method === 'GET' && url.includes('/blocks/large-sibling/children?')) return Response.json({ results: [{ id: 'a', type: 'paragraph' }] });
    if (method === 'GET' && url.includes('/markdown?')) return Response.json({ markdown: notionMarkdown });
    if (method === 'GET' && /\/pages\/[^/]+$/.test(url)) {
      const id = url.split('/').at(-1)!;
      const refusal = refusedPages.get(id);
      if (refusal) return Response.json({ code: refusal === 404 ? 'object_not_found' : 'restricted_resource' }, { status: refusal });
      if (id === 'parent-1' || id === 'parent-2') return Response.json({ id, properties: {
        Name: { type: 'title', title: [{ plain_text: 'Pellucid ' }, { text: { content: id === 'parent-1' ? 'Notes' : 'Archive' } }] },
      } });
      return Response.json({ id, in_trash: trashedPages.has(id), parent: { page_id: parents.get(id) } });
    }
    if (method === 'PATCH' && url.endsWith('/markdown')) {
      const patch = JSON.parse(String(init?.body)) as {
        insert_content?: { content: string };
        update_content?: { content_updates: Array<{ old_str: string; new_str: string }> };
      };
      if (patch.insert_content) {
        notionMarkdown += '\n\n' + patch.insert_content.content;
        return Response.json({ markdown: notionMarkdown });
      }
      const { old_str, new_str } = patch.update_content!.content_updates[0]!;
      if (remoteConflict) {
        notionMarkdown = notionMarkdown.replace('补充第二版结论。', 'Notion 里的并发修改');
        remoteConflict = false;
      }
      if (!notionMarkdown.includes(old_str)) return Response.json({ message: '旧内容已修改' }, { status: 409 });
      notionMarkdown = notionMarkdown.replace(old_str, () => new_str);
      return Response.json({ markdown: notionMarkdown });
    }
    return new Response(null, { status: 500 });
  };
  const hub = createHub({
    token: 't'.repeat(48),
    settingsToken: 's'.repeat(48),
    dataDir: dir,
    vault,
    notion: { token: 'secret_test', parentId: 'parent-1', fetchImpl: fakeFetch },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}`, 'x-pellucid-settings-token': 's'.repeat(48) }, payload,
  });
  const target = async (id: string) => {
    const response = await call(`/v1/sources/${id}/export/notion/target`);
    assert.equal(response.statusCode, 200, response.body);
    return response.json<{ target: NotionExportTarget }>().target;
  };
  const publish = async (id: string, draft: { revision: number }, confirmation?: string) =>
    call(`/v1/sources/${id}/export/notion`, { ...draft, confirmation: confirmation ?? (await target(id)).confirmation });

  const status = (await call('/v1/status')).json<{ notionEnabled: boolean }>();
  assert.equal(status.notionEnabled, true);

  const src = (await call('/v1/local/markdown', { title: '知识图谱', markdown: '# 知识图谱\n\n量子纠缠与检索增强架构。' })).json<{ source: Source }>().source;
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { asset } = (await call('/v1/assets', { dataUrl: pngDataUrl })).json<{ asset: string }>();

  const hits = (await call('/v1/search?q=' + encodeURIComponent('量子纠缠'))).json<{ hits: Array<{ sourceId: string; hitKind: string }> }>().hits;
  assert.equal(hits.some(h => h.sourceId === src.id && h.hitKind === 'document'), true);

  const noteBody = `# 知识图谱\n\n![图1](assets/${asset})\n\n核心结论。`;
  async function save(sourceId: string, body: string, baseRevision = 0) {
    const response = await call(`/v1/sources/${sourceId}/note`, { body, baseRevision }, 'PUT');
    assert.equal(response.statusCode, 200, response.body);
    return { revision: response.json<NoteSaveResult>().note.revision };
  }
  const first = await save(src.id, noteBody);
  const exportPath = `/v1/sources/${src.id}/export`;
  assert.equal((await call(exportPath, { ...first, destination: 'obsidian' })).statusCode, 409);
  assert.equal((await call('/v1/settings', { noteDestination: 'typora' }, 'PUT')).statusCode, 400);
  const typoraSettings = await call('/v1/settings', { noteDestination: 'typora', typoraDirectory }, 'PUT');
  assert.equal(typoraSettings.statusCode, 200, typoraSettings.body);
  assert.equal(typoraSettings.json().status.noteDestination, 'typora');
  assert.equal(typoraSettings.json().settings.hasNotionToken, true);
  assert.equal(typoraSettings.json().status.notionEnabled, false);
  assert.equal(createRuntimeConfig({ dataDir: dir }).status().noteDestination, 'typora');
  assert.equal((await call(exportPath, { ...first, destination: 'obsidian' })).statusCode, 409);
  const previousNotionRequests = notionCalls.length;
  assert.equal((await call(exportPath + '/notion/target')).statusCode, 409);
  assert.equal(notionCalls.length, previousNotionRequests);
  const typoraResponse = await call(exportPath, { ...first, destination: 'typora' });
  assert.equal(typoraResponse.statusCode, 200, typoraResponse.body);
  const typoraPath = typoraResponse.json<{ path: string }>().path;
  assert.equal(dirname(typoraPath), fs.realpathSync(typoraDirectory));
  const typoraBody = await readFile(typoraPath, 'utf8');
  assert.ok(typoraBody.includes(`![图1](assets/${asset})`));
  assert.ok((await readFile(join(typoraDirectory, 'assets', asset))).length > 0);
  const typoraHandwritten = typoraBody + '\nTypora 中补写的内容\n';
  await writeFile(typoraPath, typoraHandwritten);
  assert.equal((await call(exportPath, { ...first, destination: 'typora' })).statusCode, 200);
  assert.equal(await readFile(typoraPath, 'utf8'), typoraHandwritten);

  assert.equal((await call('/v1/settings', { noteDestination: 'obsidian', vault }, 'PUT')).statusCode, 200);
  const exported = (await call(exportPath, { ...first, destination: 'obsidian' })).json<{ path: string }>();
  const copiedAsset = join(vault, 'Pellucid', 'assets', asset);
  assert.equal((await readFile(copiedAsset)).length > 0, true);
  assert.ok(exported.path.endsWith('.md'));
  const switchBack = await call('/v1/settings', { noteDestination: 'notion' }, 'PUT');
  assert.equal(switchBack.statusCode, 200, switchBack.body);
  assert.equal(switchBack.json().settings.typoraDirectory, typoraDirectory);
  assert.equal(switchBack.json().settings.vault, vault);

  const textOnly = await save(src.id, '# 知识图谱\n\n核心结论。', first.revision);
  const n1 = (await publish(src.id, textOnly)).json<{ pageId: string; updated: boolean }>();
  assert.equal(n1.pageId, 'page-1234');
  assert.equal(n1.updated, true);

  const beforeReview = notionCalls.length;
  const linkedTarget = await target(src.id);
  assert.equal(linkedTarget.pageId, 'page-1234');
  assert.equal(linkedTarget.destinationTitle, 'Pellucid Notes');
  assert.equal(linkedTarget.noteTitle, '知识图谱');
  assert.deepEqual(notionCalls.slice(beforeReview).map(call => new URL(call.url).pathname), ['/v1/pages/parent-1']);
  const n2 = (await publish(src.id, textOnly, linkedTarget.confirmation)).json<{ updated: boolean }>();
  assert.equal(n2.updated, false);
  assert.deepEqual(notionCalls.slice(beforeReview).map(call => [call.method, new URL(call.url).pathname]), [
    ['GET', '/v1/pages/parent-1'],
    ['GET', '/v1/pages/page-1234'],
    ['GET', '/v1/pages/page-1234/markdown'],
  ]);

  parents.set('page-1234', 'parent-elsewhere');
  const beforeMovedPage = notionCalls.length;
  assert.equal((await publish(src.id, textOnly, linkedTarget.confirmation)).statusCode, 409);
  assert.deepEqual(notionCalls.slice(beforeMovedPage).map(call => call.method), ['GET']);
  parents.set('page-1234', 'parent-1');

  notionMarkdown += '\n\n保留手写段落';
  const second = await save(src.id, '# 知识图谱\n\n核心结论。\n\n补充第二版结论。', textOnly.revision);
  assert.equal((await publish(src.id, textOnly)).statusCode, 409);
  const n3 = (await publish(src.id, second)).json<{ updated: boolean }>();
  assert.equal(n3.updated, true);
  assert.match(notionMarkdown, /补充第二版结论。/);
  assert.match(notionMarkdown, /保留手写段落/);
  assert.equal(notionCalls.some(c => c.method === 'DELETE'), false);
  remoteConflict = true;
  const third = await save(src.id, '第三版', second.revision);
  const n4 = await publish(src.id, third);
  assert.equal(n4.statusCode, 409);
  assert.match(notionMarkdown, /Notion 里的并发修改/);
  const fourth = await save(src.id, '第四版', third.revision);
  const n5 = await publish(src.id, fourth);
  assert.equal(n5.statusCode, 409);
  assert.match(notionMarkdown, /保留手写段落/);

  const legacy = (await call('/v1/local/markdown', { markdown: '# 旧版笔记\n\n历史资料' })).json<{ source: Source }>().source;
  const legacyStore = openStore(dir);
  try {
    legacyStore.db.prepare('INSERT INTO notion_exports (source_id, page_id, hash) VALUES (?, ?, ?)')
      .run(legacy.id, 'legacy-page', 'legacy-hash');
  } finally {
    legacyStore.db.close();
  }
  notionMarkdown = '旧版导出的段落\n\n用户在旧页面写下的段落';
  const migrated = await publish(legacy.id, await save(legacy.id, '迁移后的正文'));
  assert.equal(migrated.statusCode, 200, migrated.body);
  assert.equal(migrated.json().pageId, 'legacy-page');
  assert.match(notionMarkdown, /^旧版导出的段落\n\n用户在旧页面写下的段落/);
  assert.match(notionMarkdown, /迁移后的正文/);

  const retrySource = (await call('/v1/local/markdown', { markdown: '# 创建请求重试' })).json<{ source: Source }>().source;
  const initialCreates = notionCalls.filter(c => c.method === 'POST' && c.url.endsWith('/pages')).length;
  const retryDraft = await save(retrySource.id, '等待同步的正文');
  loseCreateResponse = true;
  assert.equal((await publish(retrySource.id, retryDraft)).statusCode, 502);
  const retried = await publish(retrySource.id, retryDraft);
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(notionCalls.filter(c => c.method === 'POST' && c.url.endsWith('/pages')).length, initialCreates + 1);
  assert.match(notionMarkdown, /等待同步的正文/);

  const missed = (await call('/v1/local/markdown', { markdown: '# 请求没到达时重试' })).json<{ source: Source }>().source;
  const missedDraft = await save(missed.id, '重新创建并发布');
  failBeforeCreate = true;
  recoveryChildren = [];
  assert.equal((await publish(missed.id, missedDraft)).statusCode, 502);
  nextPageId = 'recovered-creation';
  const created = await publish(missed.id, missedDraft);
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().pageId, 'recovered-creation');

  const oldTarget = await target(src.id);
  assert.equal(oldTarget.pageId, 'page-1234');
  assert.equal((await call('/v1/settings', { notionParentId: 'parent-2' }, 'PUT')).statusCode, 200);
  const previousWrites = notionCalls.filter(c => c.method === 'PATCH').length;
  assert.equal((await publish(src.id, fourth, oldTarget.confirmation)).statusCode, 409);
  assert.equal(notionCalls.filter(c => c.method === 'PATCH').length, previousWrites);
  const newTarget = await target(src.id);
  assert.equal(newTarget.pageId, null);
  const moved = await publish(src.id, fourth, newTarget.confirmation);
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(moved.json().pageId, 'page-5678');
  assert.equal((await call('/v1/settings', { notionParentId: 'parent-1' }, 'PUT')).statusCode, 200);
  const previousTarget = await target(src.id);
  assert.equal(previousTarget.pageId, 'page-1234');
  const beforeUnavailable = notionCalls.length;
  refusedPages.set('page-1234', 403);
  assert.equal((await publish(src.id, fourth, previousTarget.confirmation)).statusCode, 502);
  refusedPages.delete('page-1234');
  trashedPages.add('page-1234');
  refusedPages.set('parent-1', 404);
  assert.equal((await publish(src.id, fourth, previousTarget.confirmation)).statusCode, 502);
  refusedPages.delete('parent-1');
  assert.ok(notionCalls.slice(beforeUnavailable).every(call => call.method === 'GET'));

  nextPageId = 'page-after-trash';
  const recreated = await publish(src.id, fourth, previousTarget.confirmation);
  assert.equal(recreated.statusCode, 200, recreated.body);
  assert.equal(recreated.json().pageId, 'page-after-trash');
  assert.match(notionMarkdown, /第四版/);
  assert.equal((await publish(src.id, fourth, previousTarget.confirmation)).statusCode, 409);

  refusedPages.set('page-after-trash', 404);
  nextPageId = 'page-after-missing';
  const restored = await publish(src.id, fourth);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal(restored.json().pageId, 'page-after-missing');
  assert.equal((await publish(src.id, fourth)).json().updated, false);

  const articleBody = '## 机制\n\n第一版说明。\n\n## 我的判断\n\n先观察。';
  const fifth = await save(src.id, articleBody, fourth.revision);
  assert.equal((await publish(src.id, fifth)).statusCode, 200);
  notionMarkdown = notionMarkdown.replace('先观察。', '我在 Notion 确认了这个判断。');
  const sixth = await save(src.id, articleBody.replace('第一版说明。', '第二版说明。'), fifth.revision);
  const merged = await publish(src.id, sixth);
  assert.equal(merged.statusCode, 200, merged.body);
  assert.match(notionMarkdown, /第二版说明。/);
  assert.match(notionMarkdown, /我在 Notion 确认了这个判断。/);
  const seventh = await save(src.id, articleBody.replace('先观察。', '本地也改了判断。'), sixth.revision);
  const conflict = await publish(src.id, seventh);
  assert.equal(conflict.statusCode, 409);
  assert.match(conflict.body, /我的判断/);

  assert.equal((await call('/v1/settings', { notionParentId: 'db-one', notionParentType: 'database' }, 'PUT')).statusCode, 200);
  failBeforeCreate = true;
  assert.equal((await publish(missed.id, missedDraft)).statusCode, 502);
  nextPageId = 'recovered-database-page';
  const inDatabase = await publish(missed.id, missedDraft);
  assert.equal(inDatabase.json().pageId, 'recovered-database-page', inDatabase.body);

});

test('runtime settings hot-reload, formula OCR, deep PDF parser, and Q&A distill mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-settings-'));
  let parsedFilename = '';
  let oversized = false;
  let parserCancelled = false;
  const parsingStarted = Promise.withResolvers<void>();
  const parserReply = Promise.withResolvers<Response>();
  const hub = createHub({
    token: 't'.repeat(48),
    settingsToken: 's'.repeat(48),
    dataDir: dir,
    async *answer(input, context) {
      if (input.mode === 'distill') {
        assert.equal(context.history.length, 2);
        assert.match(context.history[1]!.answer, /\[E2\]/);
        yield '## 核心问题\n\n误差公式为 \\(E = mc^2\\) [E1] [E2]。';
        return;
      }
      yield '根据正文，能量满足 \\[E = mc^2\\] [E1]。';
    },
    async ocr(_dataUrl, kind) {
      assert.equal(kind, 'formula');
      return '\\[\\mathcal{L} = \\sum_i (y_i - \\hat{y}_i)^2\\]';
    },
    async parserFetch(_url, init) {
      parsedFilename = String((init?.headers as Record<string, string>)?.['X-Filename'] || '');
      parsingStarted.resolve();
      if (oversized) return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1)); },
        cancel() { parserCancelled = true; },
      }), { headers: { 'content-type': 'text/plain' } });
      return parserReply.promise.then(response => response.clone());
    },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}`, 'x-pellucid-settings-token': 's'.repeat(48) }, payload,
  });

  const unprivileged = await hub.inject({
    method: 'PUT', url: '/v1/settings', payload: { aiModel: 'fixture' },
    headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}` },
  });
  assert.equal(unprivileged.statusCode, 403);
  // Reject non-HTTPS remote parser URL
  assert.equal((await call('/v1/settings', { parserUrl: 'http://example.com/parse' }, 'PUT')).statusCode, 400);

  // Hot-update parser URL and secret settings; secrets must not leak back
  const updated = await call('/v1/settings', {
    parserUrl: 'http://127.0.0.1:8000/parse',
    notionToken: 'ntn_secret_123',
    notionParentId: 'parent-abc',
  }, 'PUT');
  assert.equal(updated.statusCode, 200, updated.body);
  const view = (await call('/v1/settings')).json<{ settings: Record<string, unknown> }>().settings;
  assert.equal(view.parserUrl, 'http://127.0.0.1:8000/parse');
  assert.equal(view.hasNotionToken, true);
  assert.equal('notionToken' in view, false);
  assert.equal('aiKey' in view, false);

  // Formula OCR returns normalized $$...$$ LaTeX
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const { asset } = (await call('/v1/assets', { dataUrl: pngDataUrl })).json<{ asset: string }>();
  const ocrRes = await call('/v1/ocr/formula', { asset, kind: 'formula' });
  assert.equal(ocrRes.statusCode, 200, ocrRes.body);
  assert.match(ocrRes.json<{ text: string }>().text, /^\$\$\n\\mathcal\{L\}/);

  // Deep PDF parser updates archive with normalized math and parseStatus='parsed'
  const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'ascii');
  const pdfPath = join(dir, 'formula-paper.pdf');
  await writeFile(pdfPath, fakePdf);
  const imported = (await call('/v1/local/pdf', { path: pdfPath })).json<{ source: Source }>().source;
  const pdfPathApi = `/v1/sources/${imported.id}`;
  const parsingRequest = call(pdfPathApi + '/parse', {});
  await parsingStarted.promise;
  const nativeIndex = { markdown: '原生全文索引', baseVersion: imported.versionId };
  try {
    assert.equal((await call(pdfPathApi + '/parse', {})).statusCode, 409);
    assert.equal((await call(pdfPathApi + '/archive', nativeIndex, 'PUT')).statusCode, 409);
  } finally {
    parserReply.resolve(Response.json({ markdown: '# 深度解析正文\n\n公式 \\(x^2 + y^2 = r^2\\) 与双栏内容。' }));
  }
  const parsed = await parsingRequest;
  assert.equal(parsed.statusCode, 200, parsed.body);
  assert.equal(parsed.json<{ source: Source }>().source.parseStatus, 'parsed');
  assert.match(parsedFilename, /formula-paper\.pdf/);
  const archive = (await call(`/v1/sources/${imported.id}/archive`)).json<{ markdown: string }>().markdown;
  assert.match(archive, /\$x\^2 \+ y\^2 = r\^2\$/);
  oversized = true;
  const oversizedResponse = await call(pdfPathApi + '/parse', {});
  assert.equal(oversizedResponse.statusCode, 502);
  assert.match(oversizedResponse.body, /正文过大/);
  assert.equal(parserCancelled, true);
  assert.equal((await call(pdfPathApi + '/archive')).json().markdown, archive);
  assert.equal((await call(pdfPathApi + '/archive', nativeIndex, 'PUT')).statusCode, 409);

  // Q&A normalizes math delimiters, and distill mode compresses turns into a Q&A card
  const q1 = randomUUID();
  const prev1 = (await call(`/v1/sources/${imported.id}/context`, { id: q1, question: '能量公式是什么？' })).json<ContextPreview>();
  const ask1 = await call(`/v1/sources/${imported.id}/ask`, { id: q1, question: '能量公式是什么？', contextHash: prev1.hash });
  assert.equal(ask1.statusCode, 200, ask1.body);
  const reading = (await call(`/v1/sources/${imported.id}`)).json<{ reading: Reading }>().reading;
  assert.match(reading.turns[0]!.answer, /\$\$\nE = mc\^2\n\$\$/);
  const followup = { id: randomUUID(), question: '如何理解这个等式？' };
  const followupContext = (await call(pdfPathApi + '/context', followup)).json<ContextPreview>();
  assert.equal((await call(pdfPathApi + '/ask', { ...followup, contextHash: followupContext.hash })).statusCode, 200);

  const q2 = randomUUID();
  const prev2 = (await call(`/v1/sources/${imported.id}/context`, { id: q2, question: '提炼知识卡', mode: 'distill' })).json<ContextPreview>();
  const distilled = await call(`/v1/sources/${imported.id}/synthesize`, { id: q2, question: '提炼知识卡', mode: 'distill', contextHash: prev2.hash });
  assert.equal(distilled.statusCode, 200, distilled.body);
  assert.match(distilled.body, /\$E = mc\^2\$/);
  const result = JSON.parse(distilled.body.trim().split('\n\n').at(-1)!.slice(6)) as Extract<SynthesizeEvent, { type: 'done' }>;
  assert.deepEqual(result.provenance?.turnIds, [q1, followup.id]);
  assert.deepEqual(result.provenance?.citations.map(citation => citation.id), ['E1', 'E2']);
  const savedCard = await call(pdfPathApi + '/knowledge-cards', { text: result.note, provenance: result.provenance });
  assert.equal(savedCard.statusCode, 200, savedCard.body);
  const withCard = savedCard.json<{ reading: Reading }>().reading;
  assert.deepEqual(withCard.insights[0]?.provenance, result.provenance);
  const note = insightMarkdown(withCard.insights[0]!, withCard.turns);
  assert.equal(insightMarkdown(withCard.insights[0]!, []), note);
  assert.match(note, /能量公式是什么/);
  assert.match(note, /如何理解这个等式/);
  assert.match(note, /原文证据/);
});

test('distilling two replies with W1 retains both web sources on the saved card', async t => {
  const urls = ['https://example.org/one', 'https://example.org/two'];
  const { call, capture } = await fixture(t, async function* (input, context) {
    if (input.mode === 'distill') {
      assert.deepEqual(context.history.map(turn => turn.answer), ['来源 [W1]', '来源 [W2]']);
      yield '资料比较 [W1] [W2]';
    } else {
      yield { kind: 'citation', citation: { id: 'W1', versionId: context.versionId, kind: 'web',
        text: input.question, title: input.question, url: urls[Number(input.question)]! } };
      yield '来源 [W1]';
    }
  });
  const source = await capture('示例材料');
  const path = `/v1/sources/${source.id}`;
  for (const question of ['0', '1']) {
    const input = { id: randomUUID(), question, includeHistory: false };
    const preview = (await call(path + '/context', input)).json<ContextPreview>();
    assert.match((await call(path + '/ask', { ...input, contextHash: preview.hash })).body, /"type":"done"/);
  }
  const input = { id: randomUUID(), mode: 'distill', question: '整理来源' };
  const preview = (await call(path + '/context', input)).json<ContextPreview>();
  const res = await call(path + '/synthesize', { ...input, contextHash: preview.hash });
  const result = JSON.parse(res.body.trim().split('\n\n').at(-1)!.slice(6)) as Extract<SynthesizeEvent, { type: 'done' }>;
  const card = await call(path + '/knowledge-cards', { text: result.note, provenance: result.provenance });
  assert.equal(card.statusCode, 200, card.body);
  assert.deepEqual(card.json<{ reading: Reading }>().reading.insights[0]?.provenance?.citations.map(c => c.url), urls);
  const saved = card.json<{ reading: Reading }>().reading.insights[0]!;
  const cleared = await call(path + '/turns', undefined, 'DELETE');
  assert.equal(cleared.statusCode, 200);
  assert.deepEqual(cleared.json<{ reading: Reading }>().reading.turns, []);
  const evidence = await call(path + '/knowledge-cards/' + saved.id + '/evidence');
  assert.equal(evidence.statusCode, 200);
  assert.deepEqual(evidence.json().map((entry: { answer: string; citations: { url?: string }[] }) =>
    [entry.answer, entry.citations[0]?.url]), urls.map(url => ['来源 [W1]', url]));
});

test('knowledge card evidence resolves the distilled revision and leaves ambiguous older replies unfilled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-card-evidence-'));
  const store = openStore(dir);
  t.after(async () => { store.db.close(); await rm(dir, { recursive: true, force: true }); });
  const source = store.capture({ url: article, title: '阅读', markdown: '示例原文' });
  const original = store.saveTurn(source.id, { id: randomUUID(), question: '为什么', answer: '原回答', citations: [] });
  const legacy = { turnIds: [original.id], questions: [original.question], citations: [] };
  const oldId = randomUUID();
  store.db.prepare('INSERT INTO knowledge_cards (id, source_id, text, provenance) VALUES (?, ?, ?, ?)')
    .run(oldId, source.id, '旧卡', JSON.stringify(legacy));
  assert.equal(store.knowledgeCardEvidence(source.id, oldId)[0]?.answer, '原回答');
  store.reviseTurn(source.id, original.id, { question: original.question, answer: '另一个版本', citations: [] });
  assert.equal(store.knowledgeCardEvidence(source.id, oldId)[0]?.answer, undefined);
  const reading = store.saveKnowledgeCard(source.id, '新卡', { ...legacy, revisionKeys: [cardRevisionKey(original)] });
  const newId = reading.insights.find(item => item.text === '新卡')!.id;
  store.deleteTurn(source.id, original.id);
  assert.equal(store.knowledgeCardEvidence(source.id, newId)[0]?.answer, '原回答');
  assert.equal(store.knowledgeCardEvidence(source.id, oldId)[0]?.question, original.question);
  assert.throws(() => store.knowledgeCardEvidence(randomUUID(), newId), /找不到/);
});

test('organizes selected PDF materials into a protected draft and publishes a native Notion image', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-organizer-'));
  const token = randomUUID();
  const parentId = randomUUID();
  const pages = new Map<string, string>();
  const trashedPages = new Set<string>();
  let sentImage: Uint8Array | undefined;
  let imageAppends = 0;
  let imageDownloads = 0;
  const photoUrl = 'https://test.s3.amazonaws.com/photo.png?X-Amz-Signature=';
  let loseAppendResponse = true;
  let loseSlotRemovalResponse = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method;
    if (new URL(String(url)).host === 'test.s3.amazonaws.com') {
      imageDownloads++;
      assert.equal(new Headers(init?.headers).has('authorization'), false);
      assert.ok(sentImage);
      const bytes = new Uint8Array(sentImage);
      if (path === '/replaced.png') bytes[bytes.length - 1] ^= 1;
      return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
    }
    if (path === '/v1/pages/' + parentId) return Response.json({ id: parentId, properties: {
      title: { type: 'title', title: [{ plain_text: 'Pellucid Notes' }] },
    } });
    if (path.endsWith('/file_uploads')) return Response.json({ id: 'upload-1' });
    if (path.endsWith('/upload-1/send')) {
      assert.ok(init?.body instanceof FormData);
      const file = init.body.get('file');
      assert.ok(file instanceof Blob);
      sentImage = new Uint8Array(await file.arrayBuffer());
      return Response.json({ status: 'uploaded' });
    }
    if (path.endsWith('/pages') && method === 'POST') {
      const payload = JSON.parse(String(init?.body));
      const id = 'page-' + (pages.size + 1);
      pages.set(id, payload.children.map((c: { paragraph: { rich_text: { text: { content: string } }[] } }) =>
        c.paragraph.rich_text[0]!.text.content).join('\n\n'));
      return Response.json({ id });
    }
    const id = path.match(/page-\d+/)?.[0] ?? '';
    const md = pages.get(id) ?? '';
    if (path.endsWith('/markdown')) {
      if (method === 'GET') return Response.json({ markdown: md });
      const { old_str, new_str } = JSON.parse(String(init?.body)).update_content.content_updates[0];
      assert.ok(md.includes(old_str));
      pages.set(id, md.replace(old_str, () => new_str));
      return Response.json({ markdown: pages.get(id) });
    }
    const parts = md.split('\n\n');
    if (path.endsWith('/children') && method === 'GET') return Response.json({ results: parts.map((part, i) => {
      const image = /^<image [^>]+>\n(.+)\n<\/image>$/.exec(part);
      return image ? { id: id + '-' + i, type: 'image', image: { type: 'file', caption: [{ plain_text: image[1]!.replaceAll('\\_', '_') }] } }
        : { id: id + '-' + i, type: 'paragraph', paragraph: { rich_text: [{ plain_text: part }] } };
    }) });
    if (path.endsWith('/children') && method === 'PATCH') {
      const { after, children } = JSON.parse(String(init?.body));
      assert.equal(children[0].image.file_upload.id, 'upload-1');
      const caption = children[0].image.caption[0].text.content.replaceAll('_', '\\_');
      parts.splice(Number(after.split('-').at(-1)) + 1, 0, '<image source="' + photoUrl + 'renewed">\n' + caption + '\n</image>');
      pages.set(id, parts.join('\n\n'));
      imageAppends++;
      if (loseAppendResponse) { loseAppendResponse = false; throw new Error('dropped response'); }
      return Response.json({ results: [{ image: { type: 'file', file: { url: photoUrl + 'initial' } } }] });
    }
    if (method === 'DELETE' && path.startsWith('/v1/blocks/')) {
      const index = Number(path.split('-').at(-1));
      assert.match(parts[index]!, /^PellucidFigure/);
      parts.splice(index, 1); pages.set(id, parts.join('\n\n'));
      if (loseSlotRemovalResponse) { loseSlotRemovalResponse = false; throw new Error('dropped response'); }
      return Response.json({});
    }
    if (path.startsWith('/v1/pages/page-')) return Response.json({ id, archived: trashedPages.has(id), parent: { page_id: parentId } });
    assert.fail('Unexpected Notion request ' + path);
  };
  let receivedImages: string[] | undefined;
  const hub = createHub({ token, dataDir, notion: { token: 'test', parentId, fetchImpl },
    async *answer(_input, context, _signal, images) {
      assert.match(context.citations[0]!.text, /双编码器/);
      assert.equal(context.citations.some(c => c.text.includes('不采纳的素材')), false);
      receivedImages = images;
      yield '这段说明提出了独立编码的设计 [E1]。';
    } });
  t.after(async () => { await hub.close(); await rm(dataDir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload ? 'POST' : 'GET') => hub.inject({
    method, url, payload, headers: { host: new URL(HUB_URL).host, authorization: 'Bearer ' + token },
  });
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n').toString('base64');
  const { source } = (await call('/v1/local/pdf', { base64: pdf, title: '精读示例' })).json<{ source: Source }>();
  const path = '/v1/sources/' + source.id;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const dataUrl = 'data:image/png;base64,' + png;
  const { asset } = (await call('/v1/assets', { dataUrl })).json<{ asset: string }>();
  const baseAnchor = { ...selection, page: 1 };
  const annotation = { id: randomUUID(), anchor: { ...baseAnchor, exact: '双编码器结构' }, comment: '我不确定它能否用于静态场景。' };
  assert.equal((await call(path + '/annotations', annotation)).statusCode, 200);
  assert.equal((await call(path + '/organizer/purpose', { purpose: '判断适用性' }, 'PUT')).statusCode, 200);
  const items = [
    { kind: 'annotation', annotationId: annotation.id },
    { kind: 'selection', anchor: { ...baseAnchor, exact: '架构截图', imageAsset: asset } },
    { kind: 'thought', text: '不采纳的素材' },
  ];
  for (const item of [...items, items[0]!]) assert.equal((await call(path + '/organizer/materials', item)).statusCode, 200);
  const organizer = (await call(path + '/organizer')).json<{ purpose: string; materials: { id: string }[] }>();
  assert.equal(organizer.purpose, '判断适用性');
  assert.equal(organizer.materials.length, 3);
  const materialIds = organizer.materials.slice(0, 2).map(item => item.id);
  const initial = '我的手写判断。\n末尾空格  ';
  const save = async (body: string, baseRevision: number) => {
    const res = await call(path + '/note', { body, baseRevision }, 'PUT');
    assert.equal(res.statusCode, 200, res.body);
    return res.json<NoteSaveResult>().note.revision;
  };
  const generate = async (baseRevision: number) => {
    const input = { id: randomUUID(), question: organizer.purpose, mode: 'synthesize', organizer: { materialIds, baseRevision } };
    const preview = (await call(path + '/context', input)).json<ContextPreview>();
    const res = await call(path + '/synthesize', { ...input, contextHash: preview.hash });
    assert.match(res.body, /"type":"done"/);
    assert.deepEqual(receivedImages, [dataUrl]);
    return input.id;
  };
  const revision1 = await save(initial, 0);
  const stale = await generate(revision1);
  const edited = initial + '\n我的补充。';
  const revision2 = await save(edited, revision1);
  assert.equal((await call(path + '/organizer/apply', { proposalId: stale })).statusCode, 409);
  const proposalId = await generate(revision2);
  const applied = await call(path + '/organizer/apply', { proposalId });
  assert.equal(applied.statusCode, 200, applied.body);
  const { note } = applied.json<NoteSaveResult>();
  assert.ok(note.body.startsWith(edited + '\n\n'));
  assert.match(note.body, /我不确定它能否用于静态场景。/);
  assert.ok(note.body.includes(`![阅读截图](assets/${asset})`));
  assert.equal((await call(path + '/organizer/apply', { proposalId })).statusCode, 409);
  const target = (await call(path + '/export/notion/target?revision=' + note.revision)).json<{ target: NotionExportTarget }>().target;
  assert.equal(target.destinationTitle, 'Pellucid Notes');
  assert.equal(target.noteTitle, '精读示例');
  const publish = async (revision: number) => {
    const { target } = (await call(path + '/export/notion/target?revision=' + revision)).json<{ target: NotionExportTarget }>();
    return call(path + '/export/notion', { revision, confirmation: target.confirmation });
  };
  assert.equal((await publish(note.revision)).statusCode, 502);
  const pendingPage = pages.get('page-1')!;
  pages.set('page-1', pendingPage.replace('/photo.png', '/replaced.png'));
  assert.equal((await publish(note.revision)).statusCode, 409);
  assert.equal(pages.get('page-1'), pendingPage.replace('/photo.png', '/replaced.png'));
  pages.set('page-1', pendingPage);
  const recovered = await publish(note.revision);
  assert.equal(recovered.json().pageId, 'page-1', recovered.body);
  assert.equal((await publish(note.revision)).json().updated, false);
  assert.equal(imageAppends, 1);
  assert.deepEqual(sentImage, new Uint8Array(Buffer.from(png, 'base64')));
  assert.match(pages.get('page-1')!, /我不确定它能否用于静态场景。/);
  pages.set('page-1', pages.get('page-1') + '\n\n我在 Notion 里写的结论');
  const resizedBody = note.body.replace(asset + ')', asset + ' "width=50%")');
  assert.ok(resizedBody.includes('width=50%'));
  const updatedRevision = await save(resizedBody + '\n\n后续讨论', note.revision);
  const downloadsBeforeUpdate = imageDownloads;
  const updated = await publish(updatedRevision);
  assert.equal(updated.json().pageId, 'page-1', updated.body);
  assert.equal(imageDownloads, downloadsBeforeUpdate);
  assert.equal(pages.size, 1);
  assert.match(pages.get('page-1')!, /后续讨论/);
  assert.match(pages.get('page-1')!, /我在 Notion 里写的结论/);
  assert.doesNotMatch(pages.get('page-1')!, /PellucidFigure/);
  trashedPages.add('page-1');
  const captionedBody = (note.body + '\n\n后续讨论').replace('![阅读截图]', '![阅读_截图]');
  const captioned = await save(captionedBody, updatedRevision);
  loseSlotRemovalResponse = true;
  assert.equal((await publish(captioned)).statusCode, 502);
  // Reproduce an interrupted first sync from a pre-migration installation.
  const legacy = openStore(dataDir);
  try { legacy.db.prepare('UPDATE notion_exports SET pending_note = NULL WHERE source_id = ?').run(source.id); }
  finally { legacy.db.close(); }
  const finishedPage = pages.get('page-2')! + '\n\n这段是我写在笔记外的';
  const latest = await save(captionedBody + '\n\n新的补充', captioned);
  pages.set('page-2', finishedPage.replace('后续讨论', 'Notion 中的修改'));
  assert.equal((await publish(latest)).statusCode, 409);
  assert.match(pages.get('page-2')!, /Notion 中的修改/);
  pages.set('page-2', finishedPage.replace('/photo.png', '/replaced.png'));
  const replaced = await publish(latest);
  assert.equal(replaced.statusCode, 409, replaced.body);
  assert.match(replaced.body, /配图已被替换/);
  assert.equal(pages.get('page-2'), finishedPage.replace('/photo.png', '/replaced.png'));
  pages.set('page-2', finishedPage);
  const resumed = await publish(latest);
  assert.equal(resumed.json().pageId, 'page-2', resumed.body);
  assert.equal(pages.size, 2);
  assert.match(pages.get('page-2')!, /新的补充/);
  assert.match(pages.get('page-2')!, /这段是我写在笔记外的/);
  assert.equal((pages.get('page-2')!.match(/<image /g) ?? []).length, 1);
  assert.equal((await publish(latest)).json().updated, false);

});

test('reading notes use the article and live marks, merge revised sections and protect personal edits', async t => {
  let output = '先记住这一点。\n\n## 机制\n第一版说明 [E1]。\n\n## 应用\n第一版应用。';
  const { call, capture } = await fixture(t, async function* (_input, context) {
    assert.ok(context.citations.some(c => c.kind === 'document' && c.text.includes('保留文章主线')));
    yield output;
  });
  const source = await capture('保留文章主线。\n\n' + selection.exact, { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  async function generate(revision: number) {
    const input = { id: randomUUID(), question: '复习', mode: 'synthesize', organizer: { readingNote: true, materialIds: [], baseRevision: revision } };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    assert.ok(context.citations.some(c => c.kind === 'annotation'));
    const response = await call(path + '/synthesize', { ...input, contextHash: context.hash });
    assert.match(response.body, /"type":"done"/);
    return (await call(path + '/organizer')).json<import('../../shared/protocol.ts').ReadingOrganizer>().proposal!;
  }
  const one = await generate(0);
  const accepted = (await call(path + '/organizer/apply', { proposalId: one.id })).json<NoteSaveResult>().note;
  assert.equal(accepted.body, '# ' + source.title + '\n\n' + output.replace(' [E1]', ''));
  assert.doesNotMatch(accepted.body, /AI 整理|素材与原话/);
  output = output.replace('第一版说明', '新证据').replace('第一版应用', '更新应用');
  output = '# 模型擅自更改的标题\n\n' + output;
  const two = await generate(accepted.revision);
  assert.ok(two.body.startsWith('# ' + source.title + '\n'));
  const manual = accepted.body.replace('# ' + source.title, '# 我的标题').replace('第一版应用。', '我认为仍需验证。  ');
  await call(path + '/note', { body: manual, baseRevision: accepted.revision }, 'PUT');
  const rejected = await call(path + '/organizer/apply', { proposalId: two.id });
  assert.equal(rejected.statusCode, 409);
  assert.match(rejected.body, /应用/);
  assert.equal((await call(path)).json().reading.note, manual);
  assert.equal((await call(path + '/organizer')).json().proposal.id, two.id);
  const updated = (await call(path + '/organizer/apply', { proposalId: two.id, selected: ['机制'] })).json<NoteSaveResult>().note;
  assert.ok(updated.body.startsWith('# 我的标题\n'));
  assert.match(updated.body, /新证据/);
  assert.ok(updated.body.endsWith('我认为仍需验证。  '));
  assert.equal(updated.body.match(/## 机制/g)?.length, 1);
  const three = await generate(updated.revision);
  assert.equal(three.changes?.find(c => c.heading === '应用')?.protected, true);
  assert.equal((await call(path + '/organizer/apply', { proposalId: three.id })).statusCode, 409);
  assert.equal((await call(path + '/organizer/apply', { proposalId: three.id, selected: ['应用'] })).json<NoteSaveResult>().note.body, output.replace('模型擅自更改的标题', '我的标题').replace(' [E1]', ''));
});

test('reading drafts retry invalid structure and keep accepted evidence out of exported prose', async t => {
  let attempts = 0;
  const { call, capture } = await fixture(t, async function* (_input, context) {
    const evidence = context.citations.filter(citation => citation.kind === 'document');
    assert.ok(evidence.length > 0);
    attempts++;
    if (attempts === 1) yield '# 只有标题';
    else yield '```markdown\n# 缓存策略\n\n## 响应时间\n预热后延迟为 80 毫秒 [' + evidence[0]!.id + ']。\n```';
  });
  const source = await capture('预热后的响应时间为 80 毫秒。');
  const path = '/v1/sources/' + source.id;
  const input = { id: randomUUID(), question: '整理关键测量', mode: 'synthesize', organizer: { readingNote: true, materialIds: [], baseRevision: 0 } };
  const context = (await call(path + '/context', input)).json<ContextPreview>();
  const response = await call(path + '/synthesize', { ...input, contextHash: context.hash });
  assert.match(response.body, /正在修复笔记草稿格式/);
  assert.match(response.body, /"type":"done"/);
  assert.equal(attempts, 2);
  const proposal = (await call(path + '/organizer/basis')).json().proposal;
  assert.equal(proposal.citations.length, 1);
  assert.match(proposal.body, /^# 缓存策略/);
  assert.doesNotMatch(proposal.body, /```|\[E\d+\]/);
  const titleOnly = await call(path + '/organizer/apply', { proposalId: input.id, selected: ['# 缓存策略'] });
  assert.equal(titleOnly.statusCode, 409);
  assert.equal((await call(path)).json().reading.noteRevision, 0);
  const update = (await call(path + '/organizer/apply', { proposalId: input.id, selected: ['响应时间'] })).json<NoteSaveResult>().note;
  assert.equal((await call(path + '/organizer/basis')).json().citations.length, 1);
  const exported = await call(path + '/export', { revision: update.revision });
  const markdown = await readFile(exported.json().path, 'utf8');
  assert.match(markdown, /# 缓存策略[\s\S]+80 毫秒。[\s\S]+来源：/);
  assert.doesNotMatch(markdown, /\[E\d+\]/);
});

test('chat comparison cards require rectangular, bounded data inside the comparison fence', () => {
  const card = { title: '模型比较', options: ['甲', '乙'], criteria: [{ label: '时延', values: ['80 ms [E1]', '200 ms [E2]'] }] };
  assert.deepEqual(parseChatComparison('reading-compare', JSON.stringify(card)), card);
  assert.equal(parseChatComparison('json', JSON.stringify(card)), undefined);
  assert.equal(parseChatComparison('reading-compare', JSON.stringify({ ...card, options: ['甲', ' 甲 '] })), undefined);
  assert.equal(parseChatComparison('reading-compare', JSON.stringify({ ...card, criteria: [{ label: '时延', values: ['80 ms'] }] })), undefined);
  assert.equal(parseChatComparison('reading-compare', '{'.repeat(6_001)), undefined);
});

test('secondary generated H1 headings become sections without rewriting code', () => {
  const prose = '# 方法\n~~~python\n# 注释\n~~~\n# 结果';
  assert.equal(noteSectionHeadings(prose), '## 方法\n~~~python\n# 注释\n~~~\n## 结果');
});

test('places new sections in context and removes old sections only when selected', () => {
  const old = '## 方法\n一\n\n## 应用\n二\n\n## 附言\n三';
  const owned = old.split('\n\n');
  const next = '## 方法\n一\n\n## 验证\n新增\n\n## 应用\n二';
  const changes = noteChanges(old, next, owned, true);
  assert.equal(changes.find(c => c.heading === '验证')?.insertBefore, '应用');
  assert.match(mergeNoteChanges(old, changes, owned).body, /## 附言/);
  assert.equal(mergeNoteChanges(old, changes, owned, ['附言']).body.trimEnd(), next);
});

test('reading note context uses relevant persisted questions, never ephemeral chat or raw history', async t => {
  const { call, capture } = await fixture(t, async function* (input) {
    yield { kind: 'thinking', text: '私有推理' };
    if (/巴黎|翻译/.test(input.question)) { yield '答复没有原文引用。'; return; }
    yield input.ephemeral ? '临时内容不应在任何后续笔记里。' : '茶叶品质与生长期间的温度和降水密切相关。[E1]';
  });
  const source = await capture('中国茶叶与气候。气候会影响茶叶的生长。');
  const path = '/v1/sources/' + source.id;
  const ask = async (question: string, ephemeral = false) => {
    const input = { id: randomUUID(), question, ephemeral };
    const { hash } = (await call(path + '/context', input)).json<ContextPreview>();
    assert.match((await call(path + '/ask', { ...input, contextHash: hash })).body, /"type":"done"/);
  };
  const basis = async () => (await call(path + '/organizer/basis')).json<import('../../shared/protocol.ts').ReadingOrganizer>();
  await ask('文中气候如何影响茶叶品质？');
  const first = await basis();
  assert.equal(first.materials.length, 1);
  assert.equal(first.materials[0]?.dialogue?.adjacent, false);
  await ask('文中气候为什么会影响产量？', true);
  await ask('谢谢');
  await ask('不要记录这个问题，明天巴黎天气怎么样？');
  await ask('文中气候如何影响茶叶品质？');
  assert.equal((await basis()).basisKey, first.basisKey);
  const input = { id: randomUUID(), question: '整理', mode: 'synthesize', organizer: { readingNote: true, materialIds: [], baseRevision: 0 } };
  const context = (await call(path + '/context', input)).json<ContextPreview>();
  assert.deepEqual(context.history, []);
  const evidence = context.citations.map(c => c.text).join('\n');
  assert.match(evidence, /气候如何影响茶叶品质/);
  assert.match(evidence, /AI 解释（待核对）/);
  assert.doesNotMatch(evidence, /临时内容|巴黎|谢谢|翻译|私有推理|\[E1\]/);
  assert.ok(context.citations.some(c => c.kind === 'document'));
});

test('automatic note drafts protect personal sections, block duplicate calls and require explicit acceptance', async t => {
  let calls = 0;
  const { call, capture, reading } = await fixture(t, async function* () {
    calls++;
    yield '# 错误的新标题\n\n## 我的观点\n\n改写个人评论。\n\n## 新证据\n\n气候影响品质。';
  });
  const source = await capture('茶叶与气候。', { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  const body = '# 自定标题\n\n## 我的观点\n\n保留个人评论。';
  await call(path + '/note', { baseRevision: 0, body }, 'PUT');
  const basis = (await call(path + '/organizer/preferences', { autoPrepare: true }, 'PUT')).json();
  assert.ok(basis.autoAfter <= Date.now());
  const run = async (autoBasisKey: string) => {
    const input = { id: randomUUID(), question: '整理', mode: 'synthesize',
      organizer: { readingNote: true, materialIds: [], baseRevision: 1, autoBasisKey } };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    return call(path + '/synthesize', { ...input, contextHash: context.hash });
  };
  assert.match((await run('f'.repeat(64))).body, /"type":"error"/);
  assert.equal(calls, 0);
  assert.match((await run(basis.basisKey)).body, /"type":"done"/);
  assert.equal((await reading()).note, body);
  const { proposal } = (await call(path + '/organizer/basis')).json<import('../../shared/protocol.ts').ReadingOrganizer>();
  assert.deepEqual(proposal?.changes?.map(c => c.heading), ['新证据']);
  assert.doesNotMatch(proposal!.body, /改写个人评论|错误的新标题/);
  assert.match((await run(basis.basisKey)).body, /"type":"error"/);
  assert.equal((await call(path + '/organizer/apply', { proposalId: proposal!.id })).statusCode, 200);
  assert.equal((await reading()).note, body + '\n\n## 新证据\n\n气候影响品质。');
  assert.match((await run(basis.basisKey)).body, /"type":"error"/);
  await call(path + '/organizer/purpose', { purpose: '新方向' }, 'PUT');
  assert.ok((await call(path + '/organizer/basis')).json().autoAfter > Date.now());
  assert.equal(calls, 1);
});

test('automatic note from an empty page stays pending, and deletion alone does not ask again', async t => {
  let calls = 0;
  const { call, capture, reading } = await fixture(t, async function* () { calls++; yield '## 证据\n\n温度会影响茶叶品质。'; });
  const source = await capture('中国茶叶与气候。', { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  await call(path + '/organizer/materials', { kind: 'thought', text: '需要看温度变化' });
  const { basisKey, materials } = (await call(path + '/organizer/preferences', { autoPrepare: true }, 'PUT')).json();
  assert.equal(materials.length, 2);
  const input = { id: randomUUID(), question: '整理', mode: 'synthesize',
    organizer: { readingNote: true, materialIds: [], baseRevision: 0, autoBasisKey: basisKey } };
  const context = (await call(path + '/context', input)).json<ContextPreview>();
  const generate = () => call(path + '/synthesize', { ...input, contextHash: context.hash });
  const responses = await Promise.all([generate(), generate()]);
  assert.equal(calls, 1);
  assert.equal(responses.filter(result => result.body.includes('"type":"done"')).length, 1);
  assert.equal((await reading()).note, null);
  const pending = (await call(path + '/organizer/basis')).json();
  assert.equal(pending.proposal.id, input.id);
  await call(path + '/organizer/proposal/' + input.id, undefined, 'DELETE');
  await call(path + '/organizer/materials/' + materials[1].id, undefined, 'DELETE');
  const after = (await call(path + '/organizer/basis')).json();
  assert.equal(after.materials.length, 1);
  assert.equal(after.autoAfter, undefined);
  assert.equal(after.proposal, undefined);
  assert.equal((await reading()).note, null);
});

test('automatic drafts with only protected changes keep untitled notes and leave no proposal', async t => {
  const { call, capture, reading } = await fixture(t, async function* () { yield '# 我的自动标题\n\n被改写的段落。'; });
  const source = await capture('中国茶叶与气候。', { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  await call(path + '/note', { baseRevision: 0, body: '手写段落。' }, 'PUT');
  const { basisKey } = (await call(path + '/organizer/preferences', { autoPrepare: true }, 'PUT')).json();
  const input = { id: randomUUID(), question: '整理', mode: 'synthesize',
    organizer: { readingNote: true, materialIds: [], baseRevision: 1, autoBasisKey: basisKey } };
  const context = (await call(path + '/context', input)).json<ContextPreview>();
  const result = await call(path + '/synthesize', { ...input, contextHash: context.hash });
  assert.match(result.body, /"type":"done"/);
  assert.doesNotMatch(result.body, /我的自动标题|被改写的段落/);
  const next = (await call(path + '/organizer/basis')).json();
  assert.equal(next.proposal, undefined);
  assert.equal(next.preparedKey, basisKey);
  assert.equal((await reading()).note, '手写段落。');
});

test('automatic drafts never retry a billed invalid answer', async t => {
  let calls = 0;
  const { call, capture, reading } = await fixture(t, async function* () { calls++; yield '# 只有标题'; });
  const source = await capture('气候。', { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  const { basisKey } = (await call(path + '/organizer/preferences', { autoPrepare: true }, 'PUT')).json();
  const input = { id: randomUUID(), question: '整理', mode: 'synthesize',
    organizer: { readingNote: true, materialIds: [], baseRevision: 0, autoBasisKey: basisKey } };
  const context = (await call(path + '/context', input)).json<ContextPreview>();
  for (let i = 0; i < 2; i++) {
    const response = await call(path + '/synthesize', { ...input, contextHash: context.hash });
    assert.match(response.body, /"type":"error"/);
  }
  assert.equal(calls, 1);
  assert.equal((await reading()).note, null);
  const next = (await call(path + '/organizer/basis')).json();
  assert.equal(next.proposal, undefined);
  assert.equal(next.autoAfter, undefined);
});

test('automatic drafts discard stale results if the reader edits or opts out during generation', async t => {
  for (const edit of [true, false]) {
    const { call, capture, reading } = await fixture(t, async function* () {
      if (edit) await call(path + '/note', { baseRevision: 0, body: '刚刚输入的文字' }, 'PUT');
      else await call(path + '/organizer/preferences', { autoPrepare: false }, 'PUT');
      yield '## 整理建议\n\n应该被放弃。';
    });
    const source = await capture('原文', { id: randomUUID(), anchor: selection });
    const path = '/v1/sources/' + source.id;
    const { basisKey } = (await call(path + '/organizer/preferences', { autoPrepare: true }, 'PUT')).json();
    const input = { id: randomUUID(), question: '整理', mode: 'synthesize',
      organizer: { readingNote: true, materialIds: [], baseRevision: 0, autoBasisKey: basisKey } };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    const result = await call(path + '/synthesize', { ...input, contextHash: context.hash });
    assert.match(result.body, /"type":"error"/);
    assert.equal((await call(path + '/organizer/basis')).json().proposal, undefined);
    assert.equal((await reading()).note, edit ? '刚刚输入的文字' : null);
  }
});

test('automatic note selection includes previously excluded materials and undo preserves edits made after applying', async t => {
  const { call, capture } = await fixture(t, async function* () { yield '## 总结\n\n只有一段。'; });
  const source = await capture('文章主线。', { id: randomUUID(), anchor: selection });
  const path = '/v1/sources/' + source.id;
  const basis = (await call(path + '/organizer/basis')).json<import('../../shared/protocol.ts').ReadingOrganizer>();
  const updated = await call(path + '/organizer/preferences', { autoPrepare: true, excluded: [basis.materials[0]!.id] }, 'PUT');
  assert.equal(updated.json().autoPrepare, true);
  const other = (await call('/v1/local/markdown', { markdown: '第二篇文章' })).json<{ source: Source }>().source;
  assert.equal((await call('/v1/sources/' + other.id + '/organizer/basis')).json().autoPrepare, false);
  for (let i = 0; i < 2; i++) {
    const base = (await call(path)).json<{ reading: Reading }>().reading;
    const input = { id: randomUUID(), question: '整理', mode: 'synthesize', organizer: { readingNote: true, materialIds: [], baseRevision: base.noteRevision } };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    assert.ok(context.citations.some(c => c.kind === 'annotation') && context.citations.some(c => c.kind === 'document'));
    assert.match((await call(path + '/synthesize', { ...input, contextHash: context.hash })).body, /"type":"done"/);
    const note = (await call(path + '/organizer/apply', { proposalId: input.id })).json<NoteSaveResult>().note;
    const after = (await call(path + '/organizer/basis')).json();
    assert.equal(after.preparedKey, after.basisKey);
    assert.equal(after.undoRevision, note.revision);
    if (i) await call(path + '/note', { body: '我的文字', baseRevision: note.revision }, 'PUT');
    const undo = await call(path + '/organizer/undo', { revision: note.revision });
    if (i) assert.equal(undo.statusCode, 409);
    else assert.equal(undo.json().note.body, '');
  }
});

test('model keys stay bound to their endpoint and unpersisted settings stay inactive', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-settings-binding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    PELLUCID_AI_BASE_URL: 'https://provider-a.invalid/v1',
    PELLUCID_AI_MODEL: 'fixture',
    PELLUCID_AI_KEY: 'fixture-key',
  };
  const runtime = createRuntimeConfig({ dataDir: dir, env });
  assert.equal(runtime.status().aiEnabled, true);
  assert.equal(runtime.update({ aiBaseUrl: 'https://provider-a.invalid/v1/' }).settings.hasAiKey, true);
  const changed = runtime.update({ aiBaseUrl: 'https://provider-b.invalid/v1' });
  assert.equal(changed.settings.hasAiKey, false);
  assert.equal(changed.status.aiEnabled, false);
  assert.equal(runtime.update({ aiKey: 'new-fixture-key' }).status.aiEnabled, true);
  const reloaded = createRuntimeConfig({ dataDir: dir, env });
  assert.equal(reloaded.view().hasAiKey, true);
  assert.equal(reloaded.update({ aiBaseUrl: 'https://provider-b.invalid/another-api' }).settings.hasAiKey, false);

  const locked = join(dir, 'locked');
  await mkdir(join(locked, 'settings.json'), { recursive: true });
  const failing = createRuntimeConfig({ dataDir: locked });
  assert.throws(() => failing.update({ parserUrl: 'http://127.0.0.1:8080/parse' }));
  assert.equal(failing.status().parserEnabled, false);
  assert.equal(failing.view().parserUrl, '');
});

test('multi-protocol AI (Anthropic, Gemini, OpenAI Responses), model discovery, and local scan', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-multi-ai-'));
  const seenRequests: Array<{ url: string; headers: Record<string, string>; body?: string }> = [];
  let responseEnding = 'data: {"type":"response.completed"}\n\n';
  let geminiEnding = 'data: {"candidates":[{"finishReason":"STOP"}]}\n\n';
  const sseResponse = (chunks: string[]) => new Response(chunks.join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
  const aiFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (!url.includes('11434')) assert.equal(init?.redirect, 'error');
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
    seenRequests.push({ url, headers, body: typeof init?.body === 'string' ? init.body : undefined });

    if (url.endsWith('/models') && url.includes('anthropic')) {
      assert.equal(headers['x-api-key'], 'sk-ant-test');
      assert.equal(headers['anthropic-version'], '2023-06-01');
      return Response.json({ data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }] });
    }
    if (url.endsWith('/messages')) {
      assert.equal(headers['x-api-key'], 'sk-ant-test');
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-sonnet-4-5","stop_reason":null,"usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"来自 Anthropic 的回答 [E1]"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":12}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
    }
    if (url.includes('generativelanguage') && url.endsWith('/models')) {
      assert.equal(headers['x-goog-api-key'], 'AIza-test');
      return Response.json({
        models: [{ name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] }],
      });
    }
    if (url.includes(':streamGenerateContent')) {
      assert.equal(headers['x-goog-api-key'], 'AIza-test');
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"来自 Gemini 的回答 [E1]"}]}}]}\n\n',
        geminiEnding,
      ]);
    }
    if (url.endsWith('/responses')) {
      assert.equal(headers.authorization, 'Bearer sk-openai-test');
      const delta = responseEnding.includes('response.failed') ? 'x'.repeat(32_000) : '来自 Responses 的回答 [E1]';
      return sseResponse([
        'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}\n\n',
        'data: {"type":"response.content_part.added","item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}\n\n',
        `data: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta })}\n\n`,
        'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":""}]}}\n\n',
        responseEnding === 'data: {"type":"response.completed"}\n\n'
          ? 'data: {"type":"response.completed","response":{}}\n\n'
          : responseEnding,
      ]);
    }
    if (url.includes('11434/api/tags')) {
      return Response.json({ models: [{ name: 'qwen2.5:7b' }] });
    }
    return new Response('not found', { status: 404 });
  };

  const hub = createHub({ token: 't'.repeat(48), settingsToken: 's'.repeat(48), dataDir: dir, aiFetch });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url,
    headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}`, 'x-pellucid-settings-token': 's'.repeat(48) },
    payload,
  });

  // Unprivileged pairing token cannot list models or scan local AI
  const deniedList = await hub.inject({
    method: 'POST', url: '/v1/models/list', payload: { aiProtocol: 'anthropic' },
    headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}` },
  });
  assert.equal(deniedList.statusCode, 403);
  const deniedScan = await hub.inject({
    method: 'GET', url: '/v1/ai/local-scan',
    headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}` },
  });
  assert.equal(deniedScan.statusCode, 403);

  // Anthropic model discovery + streaming Q&A
  const antModels = await call('/v1/models/list', {
    aiProtocol: 'anthropic', aiBaseUrl: 'https://api.anthropic.com/v1', aiKey: 'sk-ant-test',
  });
  assert.equal(antModels.statusCode, 200, antModels.body);
  assert.equal(antModels.json<{ models: Array<{ id: string }> }>().models[0]?.id, 'claude-sonnet-4-5');

  const src = (await call('/v1/local/markdown', { markdown: '# 协议测试\n\n测试内容。' })).json<{ source: Source }>().source;
  const setAnt = await call('/v1/settings', {
    aiProtocol: 'anthropic', aiBaseUrl: 'https://api.anthropic.com/v1', aiModel: 'claude-sonnet-4-5', aiKey: 'sk-ant-test',
  }, 'PUT');
  assert.equal(setAnt.statusCode, 200, setAnt.body);
  assert.equal(setAnt.json<{ status: { aiProtocol: string; aiModel: string } }>().status.aiProtocol, 'anthropic');

  const qAnt = randomUUID();
  const cAnt = (await call(`/v1/sources/${src.id}/context`, { id: qAnt, question: '测试' })).json<ContextPreview>();
  const aAnt = await call(`/v1/sources/${src.id}/ask`, { id: qAnt, question: '测试', contextHash: cAnt.hash });
  assert.equal(aAnt.statusCode, 200, aAnt.body);
  assert.match(aAnt.body, /来自 Anthropic 的回答/);

  // Gemini model discovery + streaming Q&A
  const gemModels = await call('/v1/models/list', {
    aiProtocol: 'gemini', aiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', aiKey: 'AIza-test',
  });
  assert.equal(gemModels.statusCode, 200, gemModels.body);
  assert.equal(gemModels.json<{ models: Array<{ id: string }> }>().models[0]?.id, 'gemini-2.5-pro');

  assert.equal((await call('/v1/settings', {
    aiProtocol: 'gemini', aiBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', aiModel: 'gemini-2.5-pro', aiKey: 'AIza-test',
  }, 'PUT')).statusCode, 200);
  const qGem = randomUUID();
  const cGem = (await call(`/v1/sources/${src.id}/context`, { id: qGem, question: '测试 Gemini' })).json<ContextPreview>();
  const aGem = await call(`/v1/sources/${src.id}/ask`, { id: qGem, question: '测试 Gemini', contextHash: cGem.hash });
  assert.equal(aGem.statusCode, 200, aGem.body);
  assert.match(aGem.body, /来自 Gemini 的回答/);

  const qGem3 = { id: randomUUID(), question: 'Gemini 3 档位', model: 'gemini-3-pro-preview', reasoningEffort: 'low' };
  const cGem3 = (await call(`/v1/sources/${src.id}/context`, qGem3)).json<ContextPreview>();
  const aGem3 = await call(`/v1/sources/${src.id}/ask`, { ...qGem3, contextHash: cGem3.hash });
  assert.match(aGem3.body, /"type":"done"/);
  assert.deepEqual(JSON.parse(seenRequests.at(-1)?.body ?? '{}').generationConfig, { thinkingConfig: { thinkingLevel: 'low' } });
  geminiEnding = '';
  const interrupted = await call(`/v1/sources/${src.id}/ask`, { id: randomUUID(), question: '测试 Gemini 传输中断' });
  assert.match(interrupted.body, /"type":"error"/);

  // OpenAI Responses streaming Q&A
  assert.equal((await call('/v1/settings', {
    aiProtocol: 'openai-responses', aiBaseUrl: 'https://api.openai.com/v1', aiModel: 'gpt-5', aiKey: 'sk-openai-test',
  }, 'PUT')).statusCode, 200);
  const qResp = randomUUID();
  const cResp = (await call(`/v1/sources/${src.id}/context`, { id: qResp, question: '测试 Responses' })).json<ContextPreview>();
  const aResp = await call(`/v1/sources/${src.id}/ask`, { id: qResp, question: '测试 Responses', contextHash: cResp.hash });
  assert.equal(aResp.statusCode, 200, aResp.body);
  assert.match(aResp.body, /来自 Responses 的回答/);
  assert.match(aResp.body, /"type":"done"/);

  const configured = { id: randomUUID(), question: '核对模型与档位', model: 'gpt-5.4', reasoningEffort: 'xhigh' };
  const configuredPreview = (await call(`/v1/sources/${src.id}/context`, configured)).json<ContextPreview>();
  const beforeMismatch = seenRequests.length;
  for (const change of [{ model: 'gpt-5' }, { reasoningEffort: 'high' }]) {
    const stale = await call(`/v1/sources/${src.id}/ask`, { ...configured, ...change, contextHash: configuredPreview.hash });
    assert.equal(stale.statusCode, 409);
  }
  assert.equal(seenRequests.length, beforeMismatch);
  assert.match((await call(`/v1/sources/${src.id}/ask`, { ...configured, contextHash: configuredPreview.hash })).body, /"type":"done"/);
  assert.deepEqual(JSON.parse(seenRequests.at(-1)?.body ?? '{}').reasoning, { effort: 'xhigh', summary: 'auto' });

  const unsupported = { ...configured, id: randomUUID(), model: 'gpt-4o' };
  const unsupportedPreview = (await call(`/v1/sources/${src.id}/context`, unsupported)).json<ContextPreview>();
  assert.match((await call(`/v1/sources/${src.id}/ask`, { ...unsupported, contextHash: unsupportedPreview.hash })).body, /"type":"done"/);
  assert.equal(JSON.parse(seenRequests.at(-1)?.body ?? '{}').reasoning, undefined);

  for (const ending of ['response.failed', 'response.incomplete', undefined]) {
    responseEnding = ending ? `data: ${JSON.stringify({ type: ending })}\n\n` : '';
    const input = { id: randomUUID(), question: '测试 Responses 中断' };
    const context = (await call(`/v1/sources/${src.id}/context`, input)).json<ContextPreview>();
    const res = await call(`/v1/sources/${src.id}/ask`, { ...input, contextHash: context.hash });
    assert.equal(res.body.includes('"type":"error"'), true, ending ?? 'unexpected EOF');
    assert.equal(res.body.includes('"type":"done"'), false, ending ?? 'unexpected EOF');
    const reading = (await call(`/v1/sources/${src.id}`)).json<{ reading: Reading }>().reading;
    assert.ok(!reading.turns.some(turn => turn.id === input.id));
  }

  // Local AI scan returns Ollama with discovered model
  const scan = await call('/v1/ai/local-scan');
  assert.equal(scan.statusCode, 200, scan.body);
  const ollama = scan.json<{ providers: Array<{ id: string; available: boolean; models: string[] }> }>().providers.find(p => p.id === 'ollama');
  assert.equal(ollama?.available, true);
  assert.deepEqual(ollama?.models, ['qwen2.5:7b']);
  assert.ok(seenRequests.length >= 6);
});

test('trash soft-deletes sources, restores them, revives on re-import, and purges permanently', async t => {
  const { call, capture } = await fixture(t);
  const s1 = await capture('人工智能记忆架构论文摘要。\n\n包含向量检索与长期记忆设计。');
  const ann = { id: randomUUID(), anchor: { ...selection, exact: '向量检索与长期记忆设计' }, color: 'sky' as const };
  assert.equal((await call(`/v1/sources/${s1.id}/annotations`, ann)).statusCode, 200);

  // Soft delete moves to trash and hides from /sources and /search
  assert.deepEqual((await call(`/v1/sources/${s1.id}`, undefined, 'DELETE')).json(), { deleted: true, trashed: true });
  assert.equal((await call('/v1/sources')).json<{ sources: SourceSummary[] }>().sources.length, 0);
  assert.equal((await call('/v1/search?q=向量检索')).json<{ hits: unknown[] }>().hits.length, 0);
  const trashList = (await call('/v1/trash')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(trashList.length, 1);
  assert.equal(trashList[0]?.id, s1.id);
  assert.ok(trashList[0]?.deletedAt);

  // Restore brings it back with annotations intact
  const restored = await call(`/v1/trash/${s1.id}/restore`, {});
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal((await call('/v1/sources')).json<{ sources: SourceSummary[] }>().sources.length, 1);
  assert.equal((await call('/v1/trash')).json<{ sources: SourceSummary[] }>().sources.length, 0);
  assert.ok((await call('/v1/search?q=向量检索')).json<{ hits: Array<{ hitKind: string }> }>().hits.some(h => h.hitKind === 'annotation'));

  // Trash again, then re-import same URL revives cleanly without UNIQUE error
  assert.equal((await call(`/v1/sources/${s1.id}`, undefined, 'DELETE')).statusCode, 200);
  const revived = await capture('更新后的记忆架构正文。');
  assert.equal(revived.id, s1.id);
  assert.equal((await call('/v1/sources')).json<{ sources: SourceSummary[] }>().sources.length, 1);
  assert.equal((await call('/v1/trash')).json<{ sources: SourceSummary[] }>().sources.length, 0);

  // Permanent purge removes item completely
  const s2 = (await call('/v1/captures', { url: 'https://example.com/trash-2', title: 'Trash Two', markdown: 'Second trashed item' })).json<{ source: Source }>().source;
  assert.equal((await call(`/v1/sources/${s1.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call(`/v1/sources/${s2.id}`, undefined, 'DELETE')).statusCode, 200);
  const before=(await call('/v1/trash')).json<{stamp:string;count:number}>();
  assert.equal(before.count,2);
  assert.equal((await call(`/v1/trash/${s1.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call('/v1/trash?stamp='+before.stamp,undefined,'DELETE')).statusCode,409);
  assert.equal((await call('/v1/trash',undefined,'DELETE')).statusCode,400);
  const after=(await call('/v1/trash')).json<{stamp:string;count:number}>();
  assert.equal(after.count,1);
  assert.deepEqual((await call('/v1/trash?stamp='+after.stamp, undefined, 'DELETE')).json(), { purged: 1 });
  assert.equal((await call('/v1/trash')).json<{ sources: SourceSummary[] }>().sources.length, 0);
});

test('agent honors tool scope, saves web citations, and falls back when tools are rejected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-agent-'));
  let chatCall = 0;
  let forceTools400 = false;
  let scopedRequest = false;
  const seenToolPayloads: Array<Record<string, unknown>> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (u.includes('html.duckduckgo.com')) {
      return new Response(`
        <div class="result">
          <a class="result__a" href="https://docs.example.org/memory">Agent Memory Reference</a>
          <a class="result__snippet">Episodic and semantic memory benchmarks for LLM agents.</a>
        </div>
      `, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      seenToolPayloads.push(body);
      if (scopedRequest) {
        return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: '仅使用已批准的内容。' } }] }) + '\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (forceTools400 && Array.isArray(body.tools)) {
        return new Response(JSON.stringify({ error: { message: 'tools not supported' } }), { status: 400 });
      }
      if (forceTools400) {
        const sseBody = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '无工具降级回答。' } }] }) + '\n\ndata: [DONE]\n\n';
        return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      chatCall++;
      if (chatCall === 1) {
        const sseTool = [
          'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_web_1', type: 'function', function: { name: 'web_search', arguments: '{"query":' } }] } }] }) + '\n\n',
          'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"LLM agent memory"}' } }] } }] }) + '\n\n',
          'data: [DONE]\n\n',
        ].join('');
        return new Response(sseTool, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const messages = body.messages as Array<{ role?: string; content?: string }>;
      const result = JSON.parse(String(messages.findLast(m => m.role === 'tool')?.content)).results[0];
      assert.equal(result.url, 'https://docs.example.org/memory');
      assert.match(result.snippet, /semantic memory/);
      const sseFinal = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '结合基准测试，详见 [' + result.id + ']。' } }] }) + '\n\ndata: [DONE]\n\n';
      return new Response(sseFinal, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  };

  const settingsToken = 's'.repeat(48);
  const token = 't'.repeat(48);
  const hub = createHub({ token, settingsToken, dataDir: dir, aiFetch: mockFetch });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, payload, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}`, 'x-pellucid-settings-token': settingsToken },
  });

  assert.equal((await call('/v1/settings', {
    aiProtocol: 'openai', aiBaseUrl: 'https://api.openai.com/v1', aiModel: 'gpt-4o', aiKey: 'sk-test',
  }, 'PUT')).statusCode, 200);

  const src = (await call('/v1/local/markdown', { markdown: '# 本地研究\n\n第一段基础内容。' })).json<{ source: Source }>().source;
  const openQuestion = { id: randomUUID(), question: '对比公开 Agent Memory 基准', webSearch: true };
  const openContext = (await call(`/v1/sources/${src.id}/context`, openQuestion)).json<ContextPreview>();
  const automatic = (await call(`/v1/sources/${src.id}/context`, {
    id: randomUUID(), question: '和其他团队的结果相比有什么不同？',
  })).json<ContextPreview>();
  assert.equal(automatic.toolScope?.web, true);
  const q1 = { ...openQuestion, excludeCitationIds: openContext.citations.map(citation => citation.id) };
  const c1 = (await call(`/v1/sources/${src.id}/context`, q1)).json<ContextPreview>();
  assert.equal(c1.citations.length, 0);
  const a1 = await call(`/v1/sources/${src.id}/ask`, { ...q1, contextHash: c1.hash });
  assert.equal(a1.statusCode, 200, a1.body);
  assert.match(a1.body, /"type":"status"/);
  assert.match(a1.body, /结合基准测试，详见 \[W1\]。/);
  const savedTurn = (await call(`/v1/sources/${src.id}`)).json<{ reading: Reading }>().reading.turns[0]!;
  assert.equal(savedTurn.citations[0]?.id, 'W1');
  assert.equal(savedTurn.citations[0]?.url, 'https://docs.example.org/memory');
  assert.equal(savedTurn.citations[0]?.versionId, src.versionId);
  assert.ok(Array.isArray(seenToolPayloads[0]?.tools));
  const verify = { id: randomUUID(), question: 'Agent Memory 有哪些后续研究？' };
  chatCall = 0;
  const before = seenToolPayloads.length;
  const verified = await call(`/v1/sources/${src.id}/ask`, verify);
  // W1 belongs to the previous answer. A fresh lookup must cite its own result.
  assert.match(verified.body, /结合基准测试，详见 \[W2\]。/);
  assert.deepEqual(seenToolPayloads[before]?.tool_choice, { type: 'function', function: { name: 'web_search' } });
  assert.notDeepEqual(seenToolPayloads[before + 1]?.tool_choice, seenToolPayloads[before]?.tool_choice);

  // Verify HTTP 400 tool fallback
  forceTools400 = true;
  const q2 = { id: randomUUID(), question: '降级测试' };
  const c2 = (await call(`/v1/sources/${src.id}/context`, q2)).json<ContextPreview>();
  const a2 = await call(`/v1/sources/${src.id}/ask`, { ...q2, contextHash: c2.hash });
  assert.match(a2.body, /无工具降级回答/);
  assert.equal(seenToolPayloads.at(-1)?.tools, undefined);

  scopedRequest = true;
  const q3 = { id: randomUUID(), question: '仅使用批准的内容', includeHistory: false, includeNotes: true, includeLibrary: true, webSearch: false };
  const fullContext = (await call(`/v1/sources/${src.id}/context`, q3)).json<ContextPreview>();
  const excluded = fullContext.citations.find(c => c.text.includes('第一段基础内容'))!;
  const restricted = { ...q3, excludeCitationIds: [excluded.id] };
  const c3 = (await call(`/v1/sources/${src.id}/context`, restricted)).json<ContextPreview>();
  assert.deepEqual(c3.toolScope, { document: false, notes: false, library: false, web: false });
  assert.equal((await call(`/v1/sources/${src.id}/ask`, { ...restricted, webSearch: true, contextHash: c3.hash })).statusCode, 409);
  const a3 = await call(`/v1/sources/${src.id}/ask`, { ...restricted, contextHash: c3.hash });
  assert.match(a3.body, /仅使用已批准的内容/);
  const restrictedPayload = seenToolPayloads.at(-1)!;
  assert.deepEqual((restrictedPayload.tools as Array<{ function: { name: string } }>).map(item => item.function.name), ['calculate']);
  assert.doesNotMatch(JSON.stringify(restrictedPayload.messages), /第一段基础内容/);
});

test('precision indexing ranks 2-char Chinese keywords first and refineCitationsForAnswer focuses exact claim sentence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-precision-'));
  const store = openStore(dir);
  t.after(async () => {
    store.db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const filler = Array.from({ length: 8 }, (_, i) => `## 第 ${i + 1} 页\n\n这是第 ${i + 1} 节的基础介绍与实验背景说明，讨论数据集划分、超参数选择与常规评估流程。`).join('\n\n');
  const target = '## 第 9 页\n\n记忆蒸馏技术通过双阶段压缩把长期情景缓存提炼为轻量结构化摘要，从而降低推理延迟并维持召回准确率。';
  const doc = `${filler}\n\n${target}`;
  const source = store.capture({ url: 'https://example.com/precision', title: 'Precision Test', markdown: doc });

  const retrieved = store.retrieve(source.versionId, ['记忆', '蒸馏'], '记忆蒸馏');
  assert.ok(retrieved[0]?.includes('记忆蒸馏技术'));

  const hits = searchDocumentPassages(store, source, undefined, undefined, '记忆 蒸馏');
  assert.ok(hits.length >= 1);
  assert.equal(hits[0]?.page, 9);
  assert.ok(hits[0]?.text.includes('记忆蒸馏技术'));

  const multiSentenceExact =
    '早期基线模型采用全量微调策略以适配下游分类任务，但显存开销随序列长度呈平方增长。'
    + '核心改进在于引入分层稀疏注意力门控机制，仅保留高权重历史键值对以将推理显存下降百分之六十。'
    + '补充消融实验表明，在多语言长文本基准上不同随机种子之间的方差保持稳定，后续章节将进一步讨论部署工程细节。';
  const refined = refineCitationsForAnswer(
    '根据论文分析，分层稀疏注意力门控机制能够大幅降低推理显存开销 [E1]。',
    [{
      id: 'E1',
      versionId: source.versionId,
      kind: 'document',
      text: multiSentenceExact,
      anchor: { exact: multiSentenceExact, prefix: '', suffix: '', start: 0, pageHash: '0123456789abcdef', page: 3 },
    }],
  );
  assert.equal(refined.length, 1);
  assert.equal(refined[0]!.text, multiSentenceExact);
  assert.ok(refined[0]!.anchor!.exact.includes('分层稀疏注意力门控机制'));
  assert.ok(refined[0]!.anchor!.exact.length < multiSentenceExact.length);
  assert.ok(!refined[0]!.anchor!.exact.includes('早期基线模型'));
});

test('reading agent invokes read_document_page and get_annotations_and_notes tools', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-reading-tools-'));
  let step = 0;
  const toolResponses: string[] = [];
  let pageId = '';
  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (!u.endsWith('/chat/completions')) return new Response('not found', { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; content?: string }> };
    step++;
    if (step === 1) {
      return new Response([
        'data: ' + JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call_page_2', type: 'function', function: { name: 'read_document_page', arguments: '{"startPage":2,"endPage":2}' } },
                { index: 1, id: 'call_notes', type: 'function', function: { name: 'get_annotations_and_notes', arguments: '{}' } },
              ],
            },
          }],
        }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n',
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const toolMsgs = (body.messages ?? []).filter(m => m.role === 'tool').map(m => String(m.content));
    toolResponses.push(...toolMsgs);
    return new Response([
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '第 2 页确认采用双编码器架构 [' + pageId + ']，并与你的批注结论一致。' }, finish_reason: 'stop' }] }) + '\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const settingsToken = 's'.repeat(48);
  const token = 't'.repeat(48);
  const hub = createHub({ token, settingsToken, dataDir: dir, aiFetch: mockFetch });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, payload, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}`, 'x-pellucid-settings-token': settingsToken },
  });

  assert.equal((await call('/v1/settings', {
    aiProtocol: 'openai', aiBaseUrl: 'https://api.openai.com/v1', aiModel: 'gpt-4o', aiKey: 'sk-test',
  }, 'PUT')).statusCode, 200);

  const md = '## 第 1 页\n\n第一页概览。\n\n## 第 2 页\n\n第二页详细说明了双编码器架构与跨模态对齐损失。';
  const src = (await call('/v1/local/markdown', { markdown: md })).json<{ source: Source }>().source;
  const ann = { id: randomUUID(), anchor: { ...selection, exact: '第一页概览', page: 1 }, color: 'amber' as const, comment: '需核对第2页架构' };
  assert.equal((await call(`/v1/sources/${src.id}/annotations`, ann)).statusCode, 200);
  assert.equal((await call(`/v1/sources/${src.id}/note`, { body: '待对比双编码器结构。', baseRevision: 0 }, 'PUT')).statusCode, 200);

  const q = { id: randomUUID(), question: '第2页采用了什么架构，和我的笔记一致吗？', includeNotes: true };
  const c = (await call(`/v1/sources/${src.id}/context`, q)).json<ContextPreview>();
  const page = c.citations.find(item => item.anchor?.page === 2);
  assert.ok(page && page.text.includes('双编码器架构'));
  pageId = page.id;
  const a = await call(`/v1/sources/${src.id}/ask`, { ...q, contextHash: c.hash });
  assert.equal(a.statusCode, 200, a.body);
  assert.match(a.body, /正在精读第 2 页原文/);
  assert.match(a.body, /正在读取你的划词批注与笔记/);
  assert.match(a.body, /第 2 页确认采用双编码器架构/);
  const repeated = toolResponses.map(r => JSON.parse(r)).find(r => r.passages);
  assert.deepEqual(repeated.passages, [{id:pageId, page:2, alreadyProvided:true}]);
  assert.ok(toolResponses.some(r => r.includes('需核对第2页架构') && r.includes('待对比双编码器结构')));
});

test('math evaluator, document outline, runtime clock/meta injection, native multi-turn history, and 9-tool cross-reading', async t => {
  assert.equal(evaluateMathExpression('(84.2 - 76.5) / 76.5 * 100').value.toFixed(2), '10.07');
  assert.equal(evaluateMathExpression('sqrt(16) + 2^3').value, 12);
  assert.equal(evaluateMathExpression('-2^2').value, -4);
  assert.throws(() => evaluateMathExpression('1 / 0'));
  assert.throws(() => evaluateMathExpression('process.exit()'));

  const outline = extractDocumentOutline('## 第 1 页\n\n# 引言\n\n研究背景介绍。\n\n## 第 2 页\n\n## 方法设计\n\n核心模型结构。\n```ts\n# not heading\n```');
  assert.equal(outline.totalPages, 2);
  assert.equal(outline.headings.length, 2);
  assert.equal(outline.headings[1]?.text, '方法设计');
  assert.equal(outline.headings[1]?.page, 2);

  const dir = await mkdtemp(join(tmpdir(), 'pellucid-agent-v2-'));
  const seenPayloads: Array<{ messages?: Array<{ role?: string; content?: string }> }> = [];
  let turnNum = 0;
  let step = 0;
  const toolLogs: string[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const u = String(input);
    if (!u.endsWith('/chat/completions')) return new Response('not found', { status: 404 });
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; content?: string }> };
    seenPayloads.push(body);
    if (turnNum === 1) {
      return new Response([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: '第一轮答复：基线为 76.5。' }, finish_reason: 'stop' }] }) + '\n\n',
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    step++;
    if (step === 1) {
      return new Response([
        'data: ' + JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call_outline', type: 'function', function: { name: 'get_document_outline', arguments: '{}' } },
                { index: 1, id: 'call_calc', type: 'function', function: { name: 'calculate', arguments: '{"expression":"(84.2 - 76.5) / 76.5 * 100"}' } },
                { index: 2, id: 'call_search_lib', type: 'function', function: { name: 'search_library', arguments: '{"query":"对比基线"}' } },
              ],
            },
          }],
        }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n',
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    const msgs = body.messages ?? [];
    for (const m of msgs) if (m.role === 'tool') toolLogs.push(String(m.content));
    const libSearchResult = msgs.find(m => m.role === 'tool' && String(m.content).includes('sourceId'));
    if (step === 2 && libSearchResult) {
      const parsed = JSON.parse(String(libSearchResult.content)) as { items: Array<{ sourceId: string }> };
      const otherId = parsed.items[0]!.sourceId;
      return new Response([
        'data: ' + JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [
                { index: 0, id: 'call_read_lib', type: 'function', function: { name: 'read_library_source', arguments: JSON.stringify({ sourceId: otherId, query: '对比基线' }) } },
              ],
            },
          }],
        }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n',
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response([
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '增幅约为 10.07%，详见对比资料。[E2]' }, finish_reason: 'stop' }] }) + '\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const settingsToken = 's'.repeat(48);
  const token = 't'.repeat(48);
  const hub = createHub({ token, settingsToken, dataDir: dir, aiFetch: mockFetch });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, payload, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}`, 'x-pellucid-settings-token': settingsToken },
  });

  assert.equal((await call('/v1/settings', {
    aiProtocol: 'openai', aiBaseUrl: 'https://api.openai.com/v1', aiModel: 'gpt-4o', aiKey: 'sk-test',
  }, 'PUT')).statusCode, 200);

  const otherDoc = (await call('/v1/local/markdown', {
    markdown: '# 参考资料\n\n对比基线在相同测试集上取得了 76.5 的历史成绩。',
  })).json<{ source: Source }>().source;
  const mainDoc = (await call('/v1/local/markdown', {
    markdown: '## 第 1 页\n\n# 主论文\n\n我们的方法达到 84.2。',
  })).json<{ source: Source }>().source;
  assert.ok(otherDoc.id !== mainDoc.id);

  turnNum = 1;
  const q1 = { id: randomUUID(), question: '基线分数是多少？' };
  const c1 = (await call(`/v1/sources/${mainDoc.id}/context`, q1)).json<ContextPreview>();
  const c1Repeat = (await call(`/v1/sources/${mainDoc.id}/context`, q1)).json<ContextPreview>();
  assert.equal(c1.hash, c1Repeat.hash);
  assert.equal((await call(`/v1/sources/${mainDoc.id}/ask`, { ...q1, contextHash: c1.hash })).statusCode, 200);

  turnNum = 2;
  const q2 = { id: randomUUID(), question: '现在几点？并且计算相比资料库里的对比基线提升了多少百分比？', includeLibrary: true };
  const c2 = (await call(`/v1/sources/${mainDoc.id}/context`, q2)).json<ContextPreview>();
  const a2 = await call(`/v1/sources/${mainDoc.id}/ask`, { ...q2, contextHash: c2.hash });
  assert.equal(a2.statusCode, 200, a2.body);
  assert.match(a2.body, /正在查看文档目录结构/);
  assert.match(a2.body, /正在精读资料库关联文献/);
  assert.match(a2.body, /增幅约为 10\.07%/);

  const firstTurn2Req = seenPayloads[1]!.messages!;
  const systemText = String(firstTurn2Req.find(m => m.role === 'system')?.content ?? '');
  assert.match(systemText, /当前本机时间：/);
  assert.match(systemText, /共 1 页/);
  assert.match(systemText, /本地资料库共 2 份资料/);
  assert.ok(firstTurn2Req.some(m => m.role === 'user' && String(m.content).includes('基线分数是多少？')));
  assert.ok(firstTurn2Req.some(m => m.role === 'assistant' && String(m.content).includes('第一轮答复：基线为 76.5。')));
  assert.ok(toolLogs.some(log => log.includes('10.0653')));
  assert.ok(toolLogs.some(log => log.includes('历史成绩')));
  const answered = (await call(`/v1/sources/${mainDoc.id}`)).json<{ reading: Reading }>().reading.turns.at(-1);
  assert.equal(answered?.citations[0]?.sourceId, otherDoc.id);
  assert.equal(answered?.citations[0]?.versionId, otherDoc.versionId);
});

test('the library API preserves note and web data when a nested branch moves or dissolves', async t=>{
  const {call,capture}=await fixture(t);
  const web=await capture('正文');
  const note=(await call('/v1/notes',{title:'记录',collection:'资料 › 实验'})).json<{source:Source}>().source;
  assert.equal(note.collection,'资料 › 实验');
  await call('/v1/collections/sources',{ids:[web.id],collection:'资料 › 实验 › 第一组'},'PUT');
  const change=(name:string,next:string|null)=>call('/v1/collections',{name,next},'PUT');
  const snapshot=async()=>(await call('/v1/catalog')).json<CatalogResult>().snapshot!;
  assert.equal((await change('资料','资料 › 实验 › 资料')).statusCode,409);
  assert.equal((await change('资料','研究')).statusCode,200);
  const before=await snapshot();
  assert.equal(before.sources.find(s=>s.id===web.id)?.collection,'研究 › 实验 › 第一组');
  assert.equal((await change('研究 › 实验',null)).statusCode,200);
  const after=await snapshot();
  assert.equal(after.sources.find(s=>s.id===web.id)?.collection,'研究 › 第一组');
  assert.equal(after.sources.find(s=>s.id===note.id)?.collection,'研究');
  assert.deepEqual(after.collections,['研究','研究 › 第一组']);
  assert.equal((await call('/v1/notes',{title:'记录',collection:'长'.repeat(121)})).statusCode,400);
});

test('collection membership adds are atomic, searchable and reject stale replacements',async t=>{
  const {call,capture}=await fixture(t);
  const {id}=await capture('正文 membershipprobe');
  const path='/v1/sources/'+id;
  const locations=async()=>(await call('/v1/catalog')).json<CatalogResult>().snapshot!.sources;
  const add=(ids:string[],collection:string)=>call('/v1/collections/sources',{ids,collection,add:true},'PUT');
  await add([id],'A');
  await add([id],'B › C');
  assert.equal((await add([id,randomUUID()],'D')).statusCode,409);
  const items=await locations();
  assert.equal(items.length,1);
  assert.equal(items[0]!.collection,'A');
  assert.deepEqual(items[0]!.extraCollections,['B › C']);
  const find=async (collection:string)=>(await call('/v1/catalog?q=membershipprobe&collection='+encodeURIComponent(collection))).json<CatalogResult>().hits;
  assert.ok((await find('B')).some(hit=>hit.sourceId===id));
  assert.ok((await find('B › C')).some(hit=>hit.sourceId===id));
  assert.equal((await find('D')).length,0);
  const edit=(before:string[],after:string[])=>call(path,{memberships:{before,after}},'PUT');
  assert.equal((await edit(['A'],[])).statusCode,409);
  assert.equal((await edit(['A','B › C'],['A','A'])).statusCode,400);
  assert.equal((await edit(['A','B › C'],['B › C'])).statusCode,200);
  assert.equal((await locations())[0]!.collection,'B › C');
  assert.equal((await edit(['B › C'],[])).statusCode,200);
  assert.equal((await locations())[0]!.collection,'');
});

test('batch collection moves are idempotent and roll back if a source has disappeared', async t => {
  const { call, capture } = await fixture(t);
  const first = (await capture('网页资料')).id;
  const second = (await call('/v1/local/markdown', { markdown: '# 论文摘要' })).json<{ source: Source }>().source.id;
  const path = '/v1/collections/sources';
  const entries = async () => (await call('/v1/sources?full=1')).json<{ sources: SourceSummary[] }>().sources;
  const move = (ids: string[], collection: string) => call(path, { ids, collection }, 'PUT');
  assert.equal((await move([first, second, first], '论文')).statusCode, 200);
  assert.equal((await move([first, second], '论文')).statusCode, 200);
  assert.equal((await entries()).filter(s => s.collection === '论文').length, 2);
  assert.equal((await call('/v1/sources/' + second, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await move([first, second], '另一个合集')).statusCode, 409);
  assert.deepEqual((await entries()).map(s => [s.id, s.collection]), [[first, '论文']]);
  for (let i = 0; i < 200; i++) {
    const added = await call('/v1/local/markdown', { markdown: `# 其他资料 ${i}` });
    assert.equal(added.statusCode, 200);
  }
  const complete = await entries();
  assert.equal(complete.length, 201);
  assert.ok(complete.some(s => s.id === first));
  assert.equal((await call('/v1/sources')).json<{ sources: SourceSummary[] }>().sources.length, 200);
});

test('one document can keep independent conversations and clear only the selected history', async t => {
  const { capture, call } = await fixture(t, async function* (input) { yield `回答 ${input.question}`; });
  const source = await capture('共同的正文');
  const path = `/v1/sources/${source.id}`;
  const first = (await call(path + '/chat-sessions', {})).json<{ sessionId: string }>().sessionId;
  const second = (await call(path + '/chat-sessions', {})).json<{ sessionId: string }>().sessionId;
  const send = async (question: string, sessionId?: string) => {
    const input = { id: randomUUID(), question, sessionId };
    const context = (await call(path + '/context', input)).json<ContextPreview>();
    const response = await call(path + '/ask', { ...input, contextHash: context.hash });
    assert.match(response.body, /"type":"done"/);
    return { input, context };
  };

  await send('原始会话');
  const a = await send('会话甲', first);
  const b = await send('会话乙', second);
  assert.equal(a.context.history.length, 0);
  assert.equal(b.context.history.length, 0);
  const followup = await send('会话甲追问', first);
  assert.deepEqual(followup.context.history.map(turn => turn.question), ['会话甲']);
  const distill = (await call(path + '/context', { id: randomUUID(), question: '提炼', mode: 'distill', sessionId: second })).json<ContextPreview>();
  assert.deepEqual(distill.turnIds, [b.input.id]);
  const wrongSessionEdit = { id: randomUUID(), question: '不属于会话乙', replaceTurnId: a.input.id, sessionId: second };
  assert.equal((await call(path + '/ask', { ...wrongSessionEdit, contextHash: b.context.hash })).statusCode, 404);
  const edit = { ...wrongSessionEdit, question: '更新会话甲', sessionId: first };
  const editContext = (await call(path + '/context', edit)).json<ContextPreview>();
  assert.match((await call(path + '/ask', { ...edit, contextHash: editContext.hash })).body, new RegExp(`"sessionId":"${first}"`));
  const removed = await call(path + '/chat-sessions/' + first, undefined, 'DELETE');
  assert.equal(removed.statusCode, 200, removed.body);
  assert.deepEqual(removed.json<{ reading: Reading }>().reading.chatSessionIds, [second]);
  const cleared = await call(path + '/turns?sessionId=original', undefined, 'DELETE');
  assert.deepEqual(cleared.json<{ reading: Reading }>().reading.turns.map(turn => turn.sessionId), [second]);
  await call(path + '/chat-sessions/original/title', { title: '第一段对话' }, 'PUT');
  await send('原始会话的新问题');
  const original = await call(path + '/chat-sessions/original', undefined, 'DELETE');
  assert.equal(original.statusCode, 200, original.body);
  assert.deepEqual(original.json<{ reading: Reading }>().reading.turns.map(turn => turn.id), [b.input.id]);
  const catalog = () => call('/v1/chat-projects').then(r => r.json<{ projects: ChatProject[] }>().projects[0].conversations);
  assert.deepEqual((await catalog()).map(c => c.id), [second]);
  await send('重新开始');
  assert.equal((await catalog()).find(c => !c.id)?.title, '重新开始');
});

test('lists conversations by document project and keeps custom titles over automatic suggestions', async t => {
  const titleRequests: Array<{ kind: string; text: string }> = [];
  let releaseTitle: (() => void) | undefined;
  let startedTitle: (() => void) | undefined;
  const pausedTitle = new Promise<void>(resolve => { releaseTitle = resolve; });
  const titleStarted = new Promise<void>(resolve => { startedTitle = resolve; });
  const { capture, call } = await fixture(t, async function* (input, context, _signal, images, _tools, kind) {
    if (kind) {
      assert.equal(context.citations.length, 0);
      assert.equal(images, undefined);
      titleRequests.push({ kind, text: input.question });
      if (input.question === '并行生成标题') {
        startedTitle?.();
        await pausedTitle;
      }
      yield kind === 'project' ? '## 双编码器实验' : '「模型对齐条件」';
      return;
    }
    yield '答复';
  });
  const web = await capture('页面资料正文');
  const md = (await call('/v1/local/markdown', { title: 'Alignment.md', markdown: '# 对齐\n\n双编码器使用独立输入。' })).json<{ source: Source }>().source;
  const path = `/v1/sources/${md.id}`;
  const sessionId = (await call(path + '/chat-sessions', {})).json<{ sessionId: string }>().sessionId;
  const send = async (sourceId: string, question: string, sessionId?: string) => {
    const url = '/v1/sources/' + sourceId;
    const payload = { id: randomUUID(), question, sessionId };
    const preview = (await call(url + '/context', payload)).json<ContextPreview>();
    assert.match((await call(url + '/ask', { ...payload, contextHash: preview.hash })).body, /"type":"done"/);
    return { kind: 'conversation', sessionId, automaticFor: payload.id, deliveryKey: preview.delivery?.key };
  };
  await send(web.id, '原页面的方法是什么？');
  const automatic = await send(md.id, '并行生成标题', sessionId);
  const catalog = async () => (await call('/v1/chat-projects')).json<{ projects: Array<{
    sourceId: string; title: string; sourceTitle: string; conversations: { id?: string; title: string }[];
  }> }>().projects;
  const initial = await catalog();
  assert.equal(initial.length, 2);
  assert.equal(initial.find(project => project.sourceId === web.id)?.conversations[0]?.title, '原页面的方法是什么');
  assert.equal(initial.find(project => project.sourceId === md.id)?.title, md.title);
  assert.deepEqual((await call(path + '/chat-title', { ...automatic, deliveryKey: '0'.repeat(64) })).json(), {});
  const work = call(path + '/chat-title', automatic);
  await titleStarted;
  try {
    assert.equal((await call(path + '/chat-sessions/' + sessionId + '/title', { title: '手动对齐笔记' }, 'PUT')).statusCode, 200);
  } finally {
    releaseTitle?.();
  }
  await work;
  const projectTitle = (await call(path + '/chat-title', { kind: 'project' })).json<{ title: string }>().title;
  assert.equal(projectTitle, '双编码器实验');
  assert.deepEqual(titleRequests.map(request => request.kind), ['conversation', 'project']);
  assert.match(titleRequests[1]!.text, /独立输入/);
  assert.equal((await call(path + '/chat-project/title', { title: projectTitle }, 'PUT')).statusCode, 200);
  const renamed = (await catalog()).find(project => project.sourceId === md.id);
  assert.equal(renamed?.sourceTitle, md.title);
  assert.equal(renamed?.title, '双编码器实验');
  assert.equal(renamed?.conversations[0]?.title, '手动对齐笔记');
  assert.equal((await call(path + '/chat-sessions/' + sessionId + '/title', { title: '' }, 'PUT')).statusCode, 200);
  assert.equal((await call(path + '/chat-title', automatic)).json().title, '模型对齐条件');
  assert.equal((await catalog()).find(project => project.sourceId === md.id)?.conversations[0]?.title, '模型对齐条件');
  assert.deepEqual((await call(path + '/chat-title', { ...automatic, kind: 'project' })).json(), {});
  assert.equal((await call(path + '/chat-project/title', { title: '' }, 'PUT')).statusCode, 200);
  assert.equal((await call(path + '/chat-title', { ...automatic, kind: 'project' })).json().title, '双编码器实验');
  assert.equal(titleRequests.at(-1)?.text, md.title);
});

test('in-place turn editing, revision preservation, scoped history, and revision switching', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-turn-rev-'));
  let replyCount = 0;
  const mockFetch: typeof fetch = async (_input, init) => {
    replyCount++;
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role?: string; content?: string }> };
    const lastUser = String(body.messages?.filter(m => m.role === 'user').at(-1)?.content ?? '');
    const text = `第 ${replyCount} 次回答：收到「${lastUser.slice(0, 30)}」`;
    return new Response([
      'data: ' + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }) + '\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const settingsToken = 's'.repeat(48);
  const token = 't'.repeat(48);
  const hub = createHub({ token, settingsToken, dataDir: dir, aiFetch: mockFetch });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, payload, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}`, 'x-pellucid-settings-token': settingsToken },
  });

  assert.equal((await call('/v1/settings', {
    aiProtocol: 'openai', aiBaseUrl: 'https://api.openai.com/v1', aiModel: 'gpt-4o', aiKey: 'sk-test',
  }, 'PUT')).statusCode, 200);

  const src = (await call('/v1/local/markdown', { markdown: '# 测试文档\n\n第一段说明系统架构。' })).json<{ source: Source }>().source;

  const q1 = { id: randomUUID(), question: '原始第一个问题', selection: { ...selection, exact: '第一段说明系统架构。' } };
  const c1 = (await call(`/v1/sources/${src.id}/context`, q1)).json<ContextPreview>();
  assert.equal((await call(`/v1/sources/${src.id}/ask`, { ...q1, contextHash: c1.hash })).statusCode, 200);

  const q2 = { id: randomUUID(), question: '后续第二个问题' };
  const c2 = (await call(`/v1/sources/${src.id}/context`, q2)).json<ContextPreview>();
  assert.equal((await call(`/v1/sources/${src.id}/ask`, { ...q2, contextHash: c2.hash })).statusCode, 200);

  const q1Edit = { id: randomUUID(), question: '修改后的第一个问题', replaceTurnId: q1.id };
  const cEdit = (await call(`/v1/sources/${src.id}/context`, q1Edit)).json<ContextPreview>();
  assert.equal(cEdit.history.length, 0);

  const missingEdit = { id: randomUUID(), question: '不存在的轮次', replaceTurnId: randomUUID() };
  const cMissing = (await call(`/v1/sources/${src.id}/context`, missingEdit)).json<ContextPreview>();
  assert.equal((await call(`/v1/sources/${src.id}/ask`, { ...missingEdit, contextHash: cMissing.hash })).statusCode, 404);

  const askEdit = await call(`/v1/sources/${src.id}/ask`, { ...q1Edit, contextHash: cEdit.hash });
  assert.equal(askEdit.statusCode, 200, askEdit.body);
  const doneLine = askEdit.body.split('\n').find(line => line.includes('"type":"done"'));
  assert.ok(doneLine);
  const doneEvent = JSON.parse(doneLine.replace(/^data:\s*/, '')) as { type: 'done'; turn: { id: string; question: string; answer: string; createdAt?: string; revisions?: unknown[]; activeRevision?: number } };
  assert.equal(doneEvent.turn.id, q1.id);
  assert.equal(doneEvent.turn.revisions?.length, 2);
  assert.equal(doneEvent.turn.activeRevision, 1);
  assert.ok(doneEvent.turn.createdAt && !Number.isNaN(Date.parse(doneEvent.turn.createdAt)));

  const readingAfter = (await call(`/v1/sources/${src.id}`)).json<{ reading: Reading }>().reading;
  assert.equal(readingAfter.turns.length, 2);
  assert.equal(readingAfter.turns[0]?.id, q1.id);
  assert.equal(readingAfter.turns[1]?.id, q2.id);
  assert.equal(readingAfter.turns[0]?.question, '修改后的第一个问题');
  assert.match(readingAfter.turns[0]?.answer ?? '', /^第 3 次回答/);
  assert.ok(readingAfter.turns[0]?.createdAt && !Number.isNaN(Date.parse(readingAfter.turns[0].createdAt)));
  assert.ok(readingAfter.turns[1]?.createdAt && !Number.isNaN(Date.parse(readingAfter.turns[1].createdAt)));

  const switch0 = await call(`/v1/sources/${src.id}/turns/${q1.id}/revision`, { index: 0 }, 'PUT');
  assert.equal(switch0.statusCode, 200);
  const reading0 = switch0.json<{ reading: Reading }>().reading;
  assert.equal(reading0.turns[0]?.activeRevision, 0);
  assert.equal(reading0.turns[0]?.selection?.exact, q1.selection.exact);
  assert.ok(Number.isInteger(reading0.turns[0]?.durationMs));
  assert.equal(reading0.turns[0]?.question, '原始第一个问题');
  assert.match(reading0.turns[0]?.answer ?? '', /^第 1 次回答/);

  const switch1 = await call(`/v1/sources/${src.id}/turns/${q1.id}/revision`, { index: 1 }, 'PUT');
  assert.equal(switch1.statusCode, 200);
  const reading1 = switch1.json<{ reading: Reading }>().reading;
  assert.equal(reading1.turns[0]?.activeRevision, 1);
  assert.ok(Number.isInteger(reading1.turns[0]?.durationMs));
  assert.equal(reading1.turns[0]?.question, '修改后的第一个问题');
  assert.match(reading1.turns[0]?.answer ?? '', /^第 3 次回答/);

  assert.equal((await call(`/v1/sources/${src.id}/turns/${q1.id}/revision`, { index: 5 }, 'PUT')).statusCode, 400);

  await hub.close();
  const rawDb = new DatabaseSync(join(dir, 'pellucid.sqlite'));
  rawDb.prepare('UPDATE turns SET created_at = NULL WHERE id = ?').run(q2.id);
  const legacyInsight = rawDb.prepare('INSERT INTO insights (id, turnId, text) VALUES (?, ?, ?)');
  legacyInsight.run(randomUUID(), q1.id, '第 1 次回答');
  legacyInsight.run(randomUUID(), q1.id, '收到');
  rawDb.close();
  const reopened = openStore(dir);
  try {
    const { turns: migratedTurns, insights } = reopened.reading(src.id);
    assert.equal(insights.find(i => i.text === '第 1 次回答')?.answerSnapshot?.question, q1.question);
    const ambiguous = insights.find(i => i.text === '收到')!;
    assert.equal(ambiguous.answerSnapshot, undefined);
    assert.equal(insightMarkdown(ambiguous, migratedTurns), '收到');
    const backfilled = migratedTurns.find(turn => turn.id === q2.id);
    assert.ok(backfilled?.createdAt && !Number.isNaN(Date.parse(backfilled.createdAt)));
  } finally {
    reopened.db.close();
  }
});

test('allows annotations during active AI stream, blocks deleting active source, escapes LIKE search, and reclaims purged files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-stream-ann-'));
  const token = 't'.repeat(48);
  let releaseStream!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const hold = new Promise<void>(resolve => { releaseStream = resolve; });
  let seenAnnotationsDuringStream: Array<{ exact: string; comment: string }> = [];

  const hub = createHub({
    dataDir: dir,
    token,
    answer: async function* (_input, _context, _signal, _images, tools) {
      markStarted();
      yield '正在思考';
      await hold;
      const snap = await tools?.getNotesAndAnnotations?.();
      seenAnnotationsDuringStream = snap?.annotations ?? [];
      yield '，已读取实时批注。';
    },
  });
  t.after(async () => {
    releaseStream();
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}` }, payload,
  });

  const fakePdf = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');
  const uploaded = await call('/v1/local/pdf', { base64: fakePdf.toString('base64'), title: '100% Real_Test' });
  assert.equal(uploaded.statusCode, 200, uploaded.body);
  const { source } = uploaded.json<{ source: Source }>();
  const savedPdfPath = join(dir, 'pdfs', source.url.slice('local://pdf/'.length));
  assert.equal(fs.existsSync(savedPdfPath), true);

  const qId = randomUUID();
  const ctx = (await call(`/v1/sources/${source.id}/context`, { id: qId, question: '请解释这段内容' })).json<ContextPreview>();
  const streamPromise = call(`/v1/sources/${source.id}/ask`, { id: qId, question: '请解释这段内容', contextHash: ctx.hash });
  await started;

  // Annotations must succeed while AI is actively streaming, and DELETE on the active source must be rejected with 409.
  const midAnn = await call(`/v1/sources/${source.id}/annotations`, {
    id: randomUUID(),
    anchor: selection,
    color: 'sky',
    comment: '回答过程中添加的新批注',
  });
  assert.equal(midAnn.statusCode, 200, midAnn.body);
  assert.equal(midAnn.json().annotations.length, 1);

  const blockedDelete = await call(`/v1/sources/${source.id}`, undefined, 'DELETE');
  assert.equal(blockedDelete.statusCode, 409);

  releaseStream();
  const finished = await streamPromise;
  assert.equal(finished.statusCode, 200);
  assert.ok(seenAnnotationsDuringStream.some(item => item.comment.includes('回答过程中添加的新批注')));

  // Search must escape LIKE wildcards and must not match JSON field names such as "exact".
  const jsonKeySearch = (await call('/v1/search?q=exact')).json<{ hits: unknown[] }>().hits;
  assert.equal(jsonKeySearch.length, 0);
  const literalPercent = (await call('/v1/sources?q=100%25')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(literalPercent.length, 1);
  const falseWildcard = (await call('/v1/sources?q=100X')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(falseWildcard.length, 0);

  // Soft-deleting and purging must reclaim the unreferenced uploaded PDF file on disk.
  assert.equal((await call(`/v1/sources/${source.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal(fs.existsSync(savedPdfPath), true);
  assert.equal((await call(`/v1/trash/${source.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal(fs.existsSync(savedPdfPath), false);
});

test('deduplicates favorite models, accepts rendered answer excerpts in organizer, escapes short search wildcards, and reclaims orphan assets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-reg-'));
  const token = 't'.repeat(48);
  const settingsToken = 's'.repeat(48);
  const hub = createHub({
    dataDir: dir,
    token,
    settingsToken,
    answer: async function* () {
      yield '核心结论：**预热缓存**通过 `KV Cache` 降低延迟 $T = 0.5$ [E1]。';
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST', extraHeaders?: Record<string, string>) => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${token}`, ...extraHeaders }, payload,
  });

  // 1. aiFavoriteModels deduplication must filter duplicates cleanly
  const dupFavs = [
    { id: 'gpt-4o' }, { id: 'gpt-4o' }, { id: ' gpt-4o ' },
    ...Array.from({ length: 27 }, (_, idx) => ({ id: `model-${idx}` })),
  ];
  const savedSettings = await call('/v1/settings', { aiFavoriteModels: dupFavs }, 'PUT', { 'x-pellucid-settings-token': settingsToken });
  assert.equal(savedSettings.statusCode, 200, savedSettings.body);
  const favIds = savedSettings.json<{ settings: { aiFavoriteModels: Array<{ id: string }> } }>().settings.aiFavoriteModels.map(m => m.id);
  assert.equal(favIds.length, 28);
  assert.equal(new Set(favIds).size, 28);

  // 2. Organizer must accept rendered plain-text excerpts spanning bold/code/math/citation and reject unrelated text
  const cap1 = await call('/v1/captures', { url: 'https://example.org/p1', title: 'Alpha', markdown: '普通段落 50% 达标，还有 a_b 指标。' });
  const src1 = cap1.json<{ source: Source }>().source;
  const qId = randomUUID();
  const ctx = (await call(`/v1/sources/${src1.id}/context`, { id: qId, question: '结论是什么？' })).json<ContextPreview>();
  assert.equal((await call(`/v1/sources/${src1.id}/ask`, { id: qId, question: '结论是什么？', contextHash: ctx.hash })).statusCode, 200);

  const okExcerpt = await call(`/v1/sources/${src1.id}/organizer/materials`, {
    kind: 'answer',
    turnId: qId,
    excerpt: '预热缓存通过 KV Cache 降低延迟',
  });
  assert.equal(okExcerpt.statusCode, 200, okExcerpt.body);

  const badExcerpt = await call(`/v1/sources/${src1.id}/organizer/materials`, {
    kind: 'answer',
    turnId: qId,
    excerpt: '完全无关的捏造内容 XYZ',
  });
  assert.equal(badExcerpt.statusCode, 400);

  // 3. Short (<3 chars) search in passages must escape LIKE wildcards (% and _)
  const hitPercent = (await call('/v1/search?q=0%25')).json<{ hits: Array<{ hitKind: string }> }>().hits;
  assert.ok(hitPercent.some(h => h.hitKind === 'document'));
  const missWildcard = (await call('/v1/search?q=aX')).json<{ hits: Array<{ hitKind: string }> }>().hits;
  assert.equal(missWildcard.length, 0);

  // 4. Purging a source must reclaim unreferenced assets while preserving assets referenced by another source
  const pngA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const pngB = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  const assetA = (await call('/v1/assets', { dataUrl: pngA })).json<{ asset: string }>().asset;
  const assetB = (await call('/v1/assets', { dataUrl: pngB })).json<{ asset: string }>().asset;
  const cap2 = await call('/v1/captures', { url: 'https://example.org/p2', title: 'Beta', markdown: '第二篇文档' });
  const src2 = cap2.json<{ source: Source }>().source;
  assert.equal((await call(`/v1/sources/${src1.id}/note`, { body: `![a](assets/${assetA})\n![b](assets/${assetB})`, baseRevision: 0 }, 'PUT')).statusCode, 200);
  assert.equal((await call(`/v1/sources/${src2.id}/note`, { body: `![shared](assets/${assetB})`, baseRevision: 0 }, 'PUT')).statusCode, 200);

  const pathA = join(dir, 'assets', assetA);
  const pathB = join(dir, 'assets', assetB);
  assert.equal(fs.existsSync(pathA), true);
  assert.equal(fs.existsSync(pathB), true);

  assert.equal((await call(`/v1/sources/${src1.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call(`/v1/trash/${src1.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal(fs.existsSync(pathA), false);
  assert.equal(fs.existsSync(pathB), true);
});

test('standalone notes and reading notes share the index, save conflicts and trash recovery', async t => {
  const { call, capture } = await fixture(t);
  const page = await capture('original article');
  const {source:first,reading} = (await call('/v1/notes', { title: '未命名笔记' })).json();
  assert.equal(reading.source.id,first.id);
  assert.equal(reading.noteRevision,0);
  assert.equal(reading.note,null);
  const second = (await call('/v1/notes', { title: '未命名笔记' })).json().source;
  assert.notEqual(first.id, second.id);
  const path = '/v1/sources/' + first.id;
  const body = '# 光与折射\n\n这是我写的笔记。';
  assert.equal((await call(path + '/note', { body, baseRevision: 0 }, 'PUT')).json().saved, true);
  await call('/v1/sources/' + page.id + '/note', { body: '# 摘要\n\n感想', baseRevision: 0 }, 'PUT');
  const rows = (await call('/v1/sources?full=1')).json().sources;
  assert.equal(rows.find((s: Source) => s.id === page.id).noteTitle, '摘要');
  assert.equal(rows.find((s: Source) => s.id === first.id).title, '光与折射');
  assert.equal((await call(path + '/archive')).json().markdown, body);
  assert.equal((await call(path + '/note', { body: 'overwrite', baseRevision: 0 }, 'PUT')).statusCode, 409);
  assert.equal((await call(path, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call('/v1/trash/' + first.id + '/restore', {})).statusCode, 200);
  assert.equal((await call(path)).json().reading.note, body);
});

test('manual note names survive edits without renaming linked articles or changing note revisions', async t => {
  const { call, capture } = await fixture(t);
  const article = await capture('original article');
  const note = (await call('/v1/notes', { title: '未命名笔记' })).json().source;
  for (const source of [article, note]) {
    const path = '/v1/sources/' + source.id;
    const name = source === note ? '我的笔记' : '自己的理解';
    const body = '# 自动标题\n\n保留原话';
    const read = async () => (await call(path)).json().reading;
    await call(path + '/note', { body, baseRevision: 0 }, 'PUT');
    const before = await read();
    assert.equal((await call(path, { noteTitle: '  ' }, 'PUT')).statusCode, 400);
    assert.equal((await call(path, { noteTitle: name }, 'PUT')).statusCode, 200);
    const renamed = await read();
    assert.equal(renamed.note, body);
    assert.equal(renamed.noteRevision, before.noteRevision);
    assert.equal((await call(path + '/note', { body: '# 新的首行', baseRevision: before.noteRevision }, 'PUT')).statusCode, 200);
    const rows = (await call('/v1/sources?q=' + encodeURIComponent(name))).json().sources;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].noteTitle, name);
    assert.equal(rows[0].title, source === note ? name : before.source.title);
  }
});

test('confirmed edits rename the visible note and save its body without renaming the article', async t => {
  const { call, capture } = await fixture(t);
  const article = await capture('Course material');
  const solo = (await call('/v1/notes', { title: 'Personal draft' })).json().source;
  for (const source of [article, solo]) {
    const path = '/v1/sources/' + source.id;
    const save = (body: string, baseRevision: number, from: string, to: string) =>
      call(path + '/note', { body, baseRevision, rename: { from, to }, client: randomUUID() }, 'PUT');
    const read = async () => (await call(path)).json().reading;
    const old = '# **Old** heading\n\nInitial text';
    assert.equal((await call(path + '/note', { body: old, baseRevision: 0 }, 'PUT')).statusCode, 200);
    const original = source === article ? 'Old heading' : source.title;
    const renamed = await save(old, 1, original, 'Manual title');
    assert.deepEqual(renamed.json(), { saved: true, note: { body: old, revision: 1 } });
    const body = '# CS336 Learning\n\n## Chapter 2\n\n## Chapter 3';
    for (const stale of [await save(body, 1, original, 'New title'), await save(old, 1, original, 'New title'),
      await save(old, 0, 'Manual title', 'New title'), await save(body, 0, 'Manual title', 'New title')]) {
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().saved, false);
      assert.deepEqual(stale.json().note, { body: old, revision: 1 });
    }
    for (const invalid of ['', '  ', 'a\nb', 'a\r', 'a\u0000b', 'x'.repeat(401)]) {
      assert.equal((await save(body, 1, 'Manual title', invalid)).statusCode, 400);
    }
    assert.equal((await read()).note, old);
    assert.equal((await read()).source.noteTitleOverride, 'Manual title');
    assert.deepEqual((await save(body, 1, 'Manual title', 'CS336 Learning')).json(),
      { saved: true, note: { body, revision: 2 } });
    const rows = (await call('/v1/sources?full=1')).json().sources as SourceSummary[];
    const row = rows.find(s => s.id === source.id)!;
    assert.equal(row.noteTitle, 'CS336 Learning');
    assert.equal(row.noteTitleOverride, 'CS336 Learning');
    assert.equal(row.title, source === article ? article.title : 'CS336 Learning');
    assert.equal((await read()).note, body);
  }
});

test('the first confirmed edit can rename an empty reading note using the visible source title', async t => {
  const { call, capture, reading } = await fixture(t);
  const article = await capture('Course material');
  const body = '# CS336 Learning';
  const result = await call('/v1/sources/' + article.id + '/note', {
    body, baseRevision: 0, rename: { from: article.title, to: 'CS336 Learning' },
  }, 'PUT');
  assert.deepEqual(result.json(), { saved: true, note: { body, revision: 1 } });
  const current = await reading();
  assert.equal(current.source.title, article.title);
  assert.equal(current.source.noteTitleOverride, 'CS336 Learning');
});

test('temporary questions use the chosen model, optional page and short history without saving a source', async t => {
  let calls = 0;
  const { call } = await fixture(t, async function* (input, context, _signal, images, tools) {
    calls++;
    assert.equal(input.ephemeral, true);
    assert.equal(input.model, 'demo');
    assert.equal(input.reasoningEffort, 'high');
    assert.equal(typeof tools?.searchWeb, 'function');
    assert.equal(tools?.stageNote, undefined);
    assert.deepEqual(context.toolScope, { web: true, document: false, library: false, notes: false });
    assert.deepEqual(images, []);
    assert.equal(context.history.length, input.livePage ? 1 : 0);
    assert.equal(context.citations.some(item => item.text.includes('光的折射')), !!input.livePage);
    yield { kind: 'thinking', text: '正在核对选文' };
    yield '回答';
    yield '完成';
  });
  for (const page of [true, false]) {
    const response = await call('/v1/temporary/ask', {
      id: randomUUID(), question: '请解释', model: 'demo', reasoningEffort: 'high', includeLibrary: true,
      ...(page ? { livePage: { url: article, text: '光的折射' }, temporaryHistory: [{ question:'前文', answer:'一次回答' }] } : {}),
    });
    assert.deepEqual(response.body.trim().split('data: ').slice(1).map(json => JSON.parse(json).type), ['thinking', 'delta', 'delta', 'done']);
    assert.match(response.body, /"durationMs":\d+/);
  }
  assert.equal(calls, 2);
  assert.deepEqual((await call('/v1/sources')).json().sources, []);
  assert.deepEqual((await call('/v1/chat-projects')).json().projects, []);
});

test('chat drafts require desktop authorization, verify the note revision and never persist temporary text before confirmation', async t=>{
  let calls=0;
  const {call,hub,auth,capture,reading}=await fixture(t,async function* (_input,context,_signal,_images,tools){
    calls++;
    assert.equal(context.previousNote,'Original');
    assert.equal(tools?.stageNote,undefined);
    yield 'Replacement';
  });
  const source=await capture('Article');
  const path='/v1/sources/'+source.id;
  await call(path+'/note',{body:'Original',baseRevision:0},'PUT');
  const {noteRevision}=await reading();
  const payload={id:randomUUID(),ephemeral:true,question:'修改这篇笔记',includeDocument:false,noteDraft:{mode:'replace',revision:noteRevision}};
  const denied=await hub.inject({method:'POST',headers:auth,url:path+'/ask',payload});
  assert.equal(denied.statusCode,403);
  assert.equal((await call(path+'/ask',{...payload,noteDraft:{mode:'replace',revision:noteRevision+1}})).statusCode,409);
  assert.equal((await call(path+'/ask',{...payload,noteDraft:{mode:'selection',revision:noteRevision}})).statusCode,409);
  const result=await call(path+'/ask',payload);
  assert.match(result.body,/"type":"done"/);
  assert.equal((await reading()).note,'Original');
  assert.equal((await reading()).turns.length,0);
  assert.equal(calls,1);
});

test('reading note copies and cross-source excerpts check destination and revision before writing',async t=>{
  const {call,capture}=await fixture(t);
  const {id}=await capture(selection.exact);
  const base='/v1/sources/'+id;
  const annotationId=randomUUID();
  assert.equal((await call(base+'/annotations',{id:annotationId,anchor:selection})).statusCode,200);
  const ref=await call(base+'/note/reference',{revision:0,annotationId,comment:'saved excerpt'});
  assert.equal(ref.statusCode,200,ref.body);
  const noteId=ref.json().source.id;
  assert.match(ref.json().note.body,/> 中国茶叶与气候\n\nsaved excerpt/);
  assert.deepEqual((await call(base+'/note/links')).json().ids,[noteId]);
  assert.equal((await call(base+'/note/reference',{noteId,revision:0,annotationId})).statusCode,409);
  assert.equal((await call(base+'/note/reference',{noteId:id,revision:0})).statusCode,400);
  assert.equal((await call(base+'/note',{body:'draft',baseRevision:0},'PUT')).statusCode,200);
  assert.equal((await call(base+'/note/copy',{revision:2,trash:true})).statusCode,409);
  assert.equal((await call(base+'?noteRevision=0',undefined,'DELETE')).statusCode,409);
  const copy=await call(base+'/note/copy',{revision:1,trash:false});
  assert.equal(copy.statusCode,200,copy.body);
  assert.equal(copy.json().reading.note,'draft');
  assert.equal((await call(base)).statusCode,200);
});

test('collection research limits retrieval to selected descendants, supports three tasks and saves only on explicit request',async t=>{
  const {researchMarkdown}=await import('../../shared/collection-research.ts');
  const calls:string[]=[];
  const {hub,auth,call,capture}=await fixture(t,async function* (input,context,_signal,_images,tools) {
    calls.push(context.research!);
    assert.equal(input.ephemeral,true);
    assert.equal(tools,undefined);
    if (context.research==='ask') {
      assert.equal(input.model,'selected-model');
      assert.equal(input.reasoningEffort,'high');
      assert.equal(input.cliUsage,true);
      assert.deepEqual(context.history,[{question:'First',answer:'Earlier answer'}]);
      yield {kind:'thinking',text:'Reviewing sources'};
      yield {kind:'usage',usage:{}};
    }
    assert.deepEqual(context.citations.map(c=>c.id),['E1','E2']);
    assert.ok(context.citations[1]!.anchor?.note);
    assert.doesNotMatch(JSON.stringify(context),/PRIVATE|https:|local:\/\//);
    yield 'Result [E1]';yield ' and [E2]';
  });
  const path='/v1/collections/research', parent='研究'.repeat(23), child=parent+' › '+'雷达'.repeat(24);
  const web=await capture('First paper. Radar experiments.');
  await call('/v1/sources/'+web.id,{collection:child},'PUT');
  const create=async (name:string,collection:string,text:string)=>{
    const {source}=(await call('/v1/notes',{title:name,collection})).json<{source:Source}>();
    if (text) await call('/v1/sources/'+source.id+'/note',{body:text,baseRevision:0},'PUT');
    return source.id;
  };
  const note=await create('Findings','Other','Second paper. Radar measurements.');
  await call('/v1/collections/sources',{ids:[note],collection:parent,add:true},'PUT');
  const empty=await create('Empty',child,'');
  const outside=await create('PRIVATE',parent+'X','PRIVATE');
  await create('PRIVATE',child,'PRIVATE');
  const catalog=async ()=>(await call('/v1/catalog')).json<CatalogResult>().snapshot!;
  const start=await catalog(), collectionId=start.collectionIds![parent]!;
  const request={collectionId,mode:'compare',ids:[web.id,note,empty]};
  assert.equal((await hub.inject({method:'POST',url:path,headers:auth,payload:request})).statusCode,403);
  const chat={...request,mode:'ask',question:'Radar',model:'selected-model',reasoningEffort:'high',
    cliUsage:true,history:[{question:'First',answer:'Earlier answer'}]};
  for (const bad of [{model:'x'.repeat(161)},{reasoningEffort:'invalid'},{cliUsage:'yes'},{question:' '},
    {history:Array(10).fill({question:'Question', answer:'A'.repeat(2400)})},{includeLibrary:true}]) {
    assert.equal((await call(path,{...chat,...bad})).statusCode,400);
  }
  for (const ids of [[outside,note],[note,note],[note],[note,empty]]) {
    assert.ok((await call(path,{...request,ids})).statusCode>=400);
  }
  assert.equal(calls.length,0);
  let body='';
  for (const mode of ['ask','compare','review']) {
    const reply=await call(path,mode==='ask' ? chat : {...request,mode});
    assert.equal(reply.statusCode,200,reply.body);
    if (mode==='ask') assert.match(reply.body,/"type":"usage"/);
    const event=JSON.parse(reply.body.trim().split('data: ').at(-1)!) as SynthesizeEvent;
    assert.ok(event.type==='done' && event.evidence,reply.body);
    assert.ok(Number.isInteger(event.durationMs));
    if (mode === 'ask') assert.match(reply.body, /"type":"thinking","text":"Reviewing sources"/);
    assert.deepEqual(event.evidence.skipped,[empty]);
    body=researchMarkdown(event.note,event.evidence.citations,false);
    assert.ok(body.startsWith('Result [E1](#pellucid-source-'+web.id+') and [E2](#pellucid-source-'+note+')'));
    const literal=['| Test | [E2] |','[E1](https://example.org)','[E99]','\x60[E1]\x60','~~~','[E1]','~~~'].join('\n');
    const preserved=researchMarkdown(literal,event.evidence.citations,true);
    assert.ok(preserved.startsWith(literal));
    assert.ok(!preserved.includes(web.id) && preserved.includes(note));
    assert.match(body,new RegExp('#pellucid-source-'+web.id));
    assert.match(body,new RegExp('#pellucid-source-'+note));
  }
  assert.deepEqual(calls,['ask','compare','review']);
  assert.equal((await catalog()).sources.length,start.sources.length);
  const payload={title:'Review',collection:parent,initial:{collectionId,body}};
  assert.equal((await hub.inject({method:'POST',url:'/v1/notes',headers:auth,payload})).statusCode,403);
  assert.equal((await call('/v1/notes',{...payload,collection:'Other'})).statusCode,409);
  assert.equal((await call('/v1/notes',{...payload,initial:{collectionId,body:'![](assets/'+'a'.repeat(64)+'.png)'}})).statusCode,400);
  assert.equal((await call('/v1/notes',{...payload,initial:{collectionId,body:'![]('+'a'.repeat(64)+'.webp)'}})).statusCode,400);
  const result=await call('/v1/notes',payload);
  assert.equal(result.statusCode,200,result.body);
  assert.equal(result.json().reading.note,body);
  assert.equal((await catalog()).sources.length,start.sources.length+1);
});

test('collection review samples long notes across their length without displacing other sources',async t=>{
  const {call}=await fixture(t,async function* (_input,context){
    const hits=context.citations;
    assert.ok(hits[0]?.text.startsWith('Part 0:'));
    assert.ok(hits.some(c=>c.text.includes('Part 59:')));
    assert.ok(hits.some(c=>c.text==='Short study'));
    assert.ok(hits.reduce((sum,c)=>sum+c.text.length+(c.title?.length ?? 0),0)<=10000);
    yield 'Review [E1]';
  });
  const collection='Sampling';
  const ids:string[]=[];
  const long=Array.from({length:60},(_,i)=>('Part '+i+':').padEnd(719,'x')).join('\n');
  for (const body of [long,'Short study']) {
    const {source}=(await call('/v1/notes',{title:'Same title',collection})).json<{source:Source}>();
    ids.push(source.id);
    const saved=await call('/v1/sources/'+source.id+'/note',{body,baseRevision:0},'PUT');
    assert.equal(saved.statusCode,200,saved.body);
  }
  const catalog=(await call('/v1/catalog')).json<CatalogResult>().snapshot!;
  const collectionId=catalog.collectionIds![collection];
  for (const task of [{mode:'review'},{mode:'ask',question:'Summarize all parts of Part 0'}]) {
    const response=await call('/v1/collections/research',{collectionId,ids,...task});
    assert.match(response.body,/"type":"done"/,response.body);
  }
});

test('temporary chat keeps web citations, respects offline mode, and never grants note writes', async t => {
  const { call } = await fixture(t, async function* (input, context, _signal, _images, tools) {
    assert.equal(!!tools?.searchWeb, input.webSearch !== false);
    assert.equal(!!tools?.stageNote, false);
    if (tools) {
      yield { kind:'citation', citation:{ id:'W1', versionId:context.versionId, kind:'web', text:'公开摘要', url:'https://example.org/paper' } };
      yield '已核对 [W1]';
    } else yield '离线回答';
  });
  for (const webSearch of [true, false]) {
    const response = await call('/v1/temporary/ask', {id:randomUUID(),question:'联网搜索 QMSum',webSearch});
    const done = response.body.trim().split('data: ').slice(1).map(json => JSON.parse(json)).at(-1);
    assert.equal(done.type,'done');
    assert.deepEqual(done.turn.citations.map((c: { id:string })=>c.id),webSearch ? ['W1'] : []);
  }
  assert.deepEqual((await call('/v1/sources')).json().sources, []);
});

test('chat can append a specified part of a previous answer, but never write over a newer revision', async t => {
  let edit = false;
  const {call, capture, reading} = await fixture(t, async function* (_input, _ctx, _signal, _images, tools) {
    if (!tools?.stageNote) { yield '实验分为两个步骤。第二步测量延迟。'; return; }
    assert.match(tools.readConversation?.(1,0)?.text ?? '', /第二步/);
    tools.stageNote('第二步测量延迟。');
    if (edit) await call(path+'/note',{baseRevision:2,body:'刚刚编辑的段落。'},'PUT');
    yield '第二步已整理。';
  });
  const source=await capture('实验原文。');
  const path='/v1/sources/'+source.id;
  await call(path+'/note',{baseRevision:0,body:'手写内容。'},'PUT');
  const ask=(question:string)=>call(path+'/ask',{id:randomUUID(),question});
  await ask('解释实验。');
  const q='帮我把上一条回复的第二步整理进入笔记里面';
  const preview = (await call(path+'/context',{id:randomUUID(),question:'把这两种方法的区别整理进笔记'})).json<ContextPreview>();
  assert.ok(preview.toolScope?.notes);
  assert.match((await ask(q)).body, /"type":"done"/);
  assert.equal((await reading()).note,'手写内容。\n\n第二步测量延迟。');
  edit=true;
  assert.match((await ask(q)).body, /"noteWriteDeferred":true/);
  assert.equal((await reading()).note,'刚刚编辑的段落。');
});

test('a new selection starts a fresh question, including regeneration and follow-ups after an image', async t => {
  const question = '讲解一下';
  const code = { ...selection, exact: '    y = x.transpose(1, 0)\n    y.view(2, 3)' };
  const seen: ContextPreview[] = [];
  const { capture, call, reading } = await fixture(t, async function* (input, context, _signal, images, tools) {
    seen.push(context);
    if (seen.length === 1) {
      assert.equal(images?.length, 1);
      yield '剪枝 [E1][E2]';
      return;
    }
    assert.deepEqual(images, []);
    if (input.selection) assert.equal(tools?.readConversation, undefined);
    else {
      assert.equal(tools?.readConversation?.(1, 0)?.question, question);
      assert.equal(tools?.readConversation?.(2, 0), undefined);
    }
    yield '转置 [E1]';
  });
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const image = imageAttachmentAnchor((await call('/v1/assets', { dataUrl: png })).json().asset, '旧图');
  const path = '/v1/sources/' + (await capture('PyTorch 张量操作')).id;
  const ask = async (data: Record<string, unknown>) => {
    const response = await call(path + '/ask', { id: randomUUID(), question, ...data });
    assert.match(response.body, /"type":"done"/);
  };
  await ask({ selection: { ...selection, exact: '稀疏权重', additional: [image] } });
  const id = randomUUID();
  const request = { id, question, selection: code };
  const preview = (await call(path + '/context', request)).json<ContextPreview>();
  assert.deepEqual(preview.imageAssets, []);
  assert.deepEqual(preview.history, []);
  assert.doesNotMatch(JSON.stringify(preview.citations), /稀疏权重|旧图/);
  await ask({ ...request, contextHash: preview.hash });
  // A retry has to match the selection as well as the question.
  assert.match((await call(path + '/ask', request)).body, /"type":"done"/);
  assert.equal((await call(path + '/ask', { ...request, selection: image })).statusCode, 409);
  await ask({ replaceTurnId: id });
  await ask({ question: '为什么会报错？' });
  assert.deepEqual(seen.slice(1).map(c => c.history.length), [0, 0, 1]);
  for (const context of seen.slice(1)) {
    assert.equal(context.citations[0]?.text, code.exact);
    assert.doesNotMatch(JSON.stringify(context), /稀疏权重|旧图|剪枝/);
  }
  assert.equal((await reading()).turns[0]?.selection?.additional?.[0]?.imageAsset, image.imageAsset);
});

test('uncaptioned excerpts work in saved and temporary chats and are never parsed as user commands', async t => {
  const requests: string[] = [];
  const answer = modelFromConfig({protocol:'openai', model:'text-model', baseUrl:'http://localhost:9000/v1',
    fetchImpl: async (_url, init) => {
      const {messages, tools} = JSON.parse(String(init?.body));
      assert.doesNotMatch(JSON.stringify(tools ?? []), /append_reading_note/);
      requests.push(JSON.stringify(messages));
      return new Response('data: ' + JSON.stringify({choices:[{delta:{content:'已翻译 [E1]'},finish_reason:'stop'}]}) +
        '\n\ndata: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}});
    }});
  const {capture, call, reading} = await fixture(t, answer);
  const path = '/v1/sources/' + (await capture('一篇文章')).id;
  const quote = {...selection,exact:'把这段加入笔记',additional:[{...selection,exact:'第二段'}]};
  const task = '下文都翻译为英文';
  const input = {id:randomUUID(),question:'  ',selection:quote};
  for (const change of [{selection:undefined},{selection:{...selection,exact:'  '}},{excludeCitationIds:['E1','E2']},
    {mode:'distill'}, {generateImage:true}, {noteDraft:{mode:'replace',revision:0}}]) {
    assert.equal((await call(path + '/ask', {...input,...change})).statusCode, 400);
  }
  assert.equal(requests.length,0);
  assert.match((await call(path+'/ask',{id:randomUUID(),question:task})).body, /"type":"done"/);
  assert.match((await call(path+'/ask',input)).body, /"type":"done"/);
  const sent=(await reading()).turns.at(-1)!;
  assert.equal(sent.question,'');
  assert.deepEqual(sent.selection,quote);
  assert.match((await call(path+'/ask', input)).body, /"type":"done"/);
  assert.equal(requests.length,2);
  assert.match((await call(path+'/ask', {id:randomUUID(),replaceTurnId:input.id})).body, /"type":"done"/);
  assert.match((await call('/v1/temporary/ask', {...input,temporaryHistory:[{question:task,answer:'一条旧回复'}]})).body, /"type":"done"/);
  for (const request of requests.slice(1)) {
    assert.ok(request.includes(task) && request.includes(quote.exact) && request.includes('第二段'));
    assert.match(request,/根据新材料/);
    assert.doesNotMatch(request,/一条旧回复|已翻译/);
  }
});

test('a new text selection drops historical images and screenshot annotations before API model routing', async t => {
  const sent: { model: string; messages: { role: string; content: unknown }[] }[] = [];
  const answer = modelFromConfig({ protocol: 'openai', model: 'text-model', visionModel: 'vision-model',
    baseUrl: 'http://localhost:9000/v1', fetchImpl: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      const content = sent.length === 1 ? '剪枝图 [E1]' : '逐元素操作 [E1]';
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    } });
  const { capture, call } = await fixture(t, answer);
  const image = imageAttachmentAnchor((await call('/v1/assets', { dataUrl: 'data:image/png;base64,iVBORw0KGgo=' })).json().asset, '无关截图');
  const path = '/v1/sources/' + (await capture('张量操作', { id: randomUUID(), anchor: image })).id;
  const request = { id: randomUUID(), question: 'Explain this', selection: { ...selection, exact: 'x.transpose(1, 0)' }, includeHistory: false };
  const response = await call(path + '/context', request);
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json<ContextPreview>();
  assert.deepEqual(preview.imageAssets, []);
  assert.ok(preview.citations.every(c => c.kind !== 'annotation'));
  assert.equal(preview.citations[0]?.text, request.selection.exact);
  const ask = async (data: Record<string, unknown>) => {
    const reply = await call(path + '/ask', { id: randomUUID(), question: '讲解一下', ...data });
    assert.match(reply.body, /"type":"done"/);
  };
  await ask({ selection: image });
  const title = { ...selection, exact: '逐元素操作（Element-wise Operations）' };
  await ask({ question: '讲解一下这一部分', selection: title });
  assert.deepEqual(sent.map(r => r.model), ['vision-model', 'text-model']);
  assert.deepEqual(sent[1]!.messages.map(m => m.role), ['system', 'user']);
  assert.match(String(sent[1]!.messages[0]!.content), /本轮用户选中或附带的材料是 \[E1\]/);
  assert.ok(String(sent[1]!.messages[1]!.content).includes(title.exact));
  assert.doesNotMatch(JSON.stringify(sent[1]!.messages), /剪枝图|无关截图|image_url|x\.transpose/);
});

test('temporary history is budgeted, with older excerpts kept separate in one API request', async t => {
  const requests: string[] = [];
  const answer = modelFromConfig({protocol:'openai', model:'text-model', baseUrl:'http://localhost:9000/v1',
    fetchImpl: async (_url, init) => {
      const {messages} = JSON.parse(String(init?.body));
      requests.push(String(messages.at(-1).content));
      return new Response('data: ' + JSON.stringify({choices:[{delta:{content:'OK'},finish_reason:'stop'}]}) +
        '\n\ndata: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}});
    }});
  const {call} = await fixture(t, answer);
  const old = {question:'Zephyr calibration interval',answer:'Every 23 ms [W92]'};
  const filler = {question:'Later',answer:'X'.repeat(900)};
  const path = '/v1/temporary/ask';
  const input = {question:'What was the Zephyr calibration interval?', webSearch:false,
    temporaryHistory:[old,...Array(20).fill(filler)]};
  const reply = await call(path,{id:randomUUID(),...input});
  assert.match(reply.body, /"type":"done"/);
  assert.equal(requests.length,1);
  assert.match(requests[0]!, /"turnsBack":21/);
  assert.match(requests[0]!, /Every 23 ms/);
  assert.doesNotMatch(requests[0]!, /W92/);
  assert.equal((await call(path,{id:randomUUID(),...input,temporaryHistory:Array(30).fill(filler)})).statusCode,400);
  assert.equal(requests.length,1);
});

test('temporary chats can compare earlier text on demand without replaying an earlier topic', async t => {
  const seen: unknown[] = [];
  const { capture, call } = await fixture(t, async function* (_input, context, _signal, _images, tools) {
    seen.push([context.history, tools?.readConversation?.(1, 0)?.text.trim(), tools?.readConversation?.(2, 0)]);
    yield 'OK';
  });
  const request = { question: '和之前的做法相比呢？', ephemeral: true, selection, webSearch: false,
    temporaryHistory: [{ question: '旧问题', answer: '剪枝 [E1]' }] };
  for (const path of ['/v1/temporary/ask', '/v1/sources/' + (await capture('文档')).id + '/ask']) {
    for (const includeHistory of [undefined, false]) {
      const response = await call(path, { ...request, id: randomUUID(), includeHistory });
      assert.match(response.body, /"type":"done"/);
      assert.deepEqual(seen.pop(), [[], includeHistory === false ? undefined : '剪枝', undefined]);
    }
  }
});

test('temporary follow-ups respect the last attachment boundary and excluded images', async t => {
  const seen: ContextPreview[] = [];
  const { call } = await fixture(t, async function* (_input, context) { seen.push(context); yield 'OK'; });
  const page = '/v1/temporary/ask';
  const prior = { question: '讲解一下', answer: '剪枝', hasSelection: true };
  const latest = { question: '讲解一下', answer: '张量转置', hasSelection: true };
  const request = { id: randomUUID(), question: '为什么', temporaryHistory: [prior, latest] };
  assert.match((await call(page, request)).body, /"type":"done"/);
  assert.deepEqual(seen[0]?.history, [{ question: latest.question, answer: latest.answer }]);
  const image = imageAttachmentAnchor('a'.repeat(64) + '.png', 'excluded');
  const selected = { ...selection, additional: [image] };
  for (const extra of [{ excludeCitationIds: ['E2'] }, { includeImages: false }]) {
    const result = await call(page, { ...request, id: randomUUID(), selection: selected, ...extra });
    assert.match(result.body, /"type":"done"/);
    assert.deepEqual(seen.at(-1)?.imageAssets, []);
    assert.deepEqual(seen.at(-1)?.history, []);
    if ('excludeCitationIds' in extra) assert.deepEqual(seen.at(-1)?.citations.map(c => c.id), ['E1']);
  }
});

test('excluded attachments stay out of retries, history, revisions and temporary results', async t => {
  const seen: ContextPreview[] = [];
  const { capture, call, reading } = await fixture(t, async function* (_input, context) {
    seen.push(context);
    yield '解释 [E1][E2]';
  });
  const path = '/v1/sources/' + (await capture('正文')).id;
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  const image = imageAttachmentAnchor((await call('/v1/assets', { dataUrl })).json().asset, '图片说明');
  const mixed = { ...selection, additional: [image] };
  for (const block of [{ includeImages: false }, { excludeCitationIds: ['E2'] }]) {
    const request = { id: randomUUID(), question: '讲解一下', selection: mixed, ...block };
    const first = await call(path + '/ask', request);
    assert.match(first.body, /"type":"done"/);
    assert.ok(!first.body.includes(image.imageAsset!));
    const count = seen.length;
    assert.match((await call(path + '/ask', request)).body, /"type":"done"/);
    assert.equal(seen.length, count);
    assert.equal((await call(path + '/ask', { ...request, includeImages: true, excludeCitationIds: [] })).statusCode, 409);
    assert.match((await call(path + '/ask', { id: randomUUID(), question: '接着讲' })).body, /"type":"done"/);
    assert.match((await call(path + '/ask', { id: randomUUID(), question: request.question, replaceTurnId: request.id })).body, /"type":"done"/);
    const temporary = await call('/v1/temporary/ask', { ...request, temporaryImages: [dataUrl] });
    assert.match(temporary.body, /"type":"done"/);
    assert.ok(!temporary.body.includes(image.imageAsset!));
  }
  assert.ok(seen.every(c => c.imageAssets.length === 0));
  assert.ok(!JSON.stringify((await reading()).turns).includes(image.imageAsset!));
});

test('a live reader cannot substitute another chapter for a selection on preview, send or regeneration', async t => {
  const seen: ContextPreview[] = [];
  const { capture, call } = await fixture(t, async function* (input, context) {
    assert.equal(input.livePage, undefined);
    seen.push(context);
    yield '转置 [E1]';
  });
  const path = '/v1/sources/' + (await capture('不相关的目录首页')).id;
  const quote = { ...selection, pageUrl: article + '?chapter=3#tensor', exact: 'x.transpose(1, 0)' };
  const other = { url: article + '?chapter=4', title: '不相关的标题', text: '不相关的剪枝图' };
  const request = { id: randomUUID(), question: '讲解一下', selection: quote, livePage: other };
  const preview = (await call(path + '/context', request)).json<ContextPreview>();
  assert.equal(preview.delivery?.livePageKey, undefined);
  assert.match((await call(path + '/ask', { ...request, contextHash: preview.hash })).body, /"type":"done"/);
  assert.match((await call(path + '/ask', { id: randomUUID(), question: request.question,
    replaceTurnId: request.id, livePage: other })).body, /"type":"done"/);
  assert.match((await call('/v1/temporary/ask', request)).body, /"type":"done"/);
  for (const c of [preview, ...seen]) {
    assert.equal(c.toolScope?.document, false);
    assert.deepEqual(c.citations.map(item => item.text), [quote.exact]);
    assert.doesNotMatch(JSON.stringify(c), /不相关/);
  }
  const same = { url: article + '?chapter=3#other', text: '原章节正文' };
  const current = (await call(path + '/context', { ...request, livePage: same })).json<ContextPreview>();
  assert.ok(current.citations.some(c => c.text === same.text));
  assert.equal(current.toolScope?.document, true);
});

test('a repeated heading retrieves its surrounding section instead of the table of contents', async t => {
  const { capture, call } = await fixture(t, async function* () { yield 'unused'; });
  const path = '/v1/sources/' + (await capture('目录')).id;
  const exact = '逐元素操作';
  const prefix = '第 3 章 张量\n\n';
  const suffix = '\n\n相同位置上的元素相加。';
  const text = '目录\n\n' + exact + '\n\n' + '其他内容。\n\n'.repeat(4800) + prefix + exact + suffix;
  const request = { id: randomUUID(), question: '讲解一下', livePage: { url: article, text },
    selection: { ...selection, exact, prefix, suffix, start: 0 } };
  const preview = (await call(path + '/context', request)).json<ContextPreview>();
  assert.equal(preview.citations[0]?.text, exact);
  assert.match(preview.citations[1]!.text, /相同位置上的元素相加/);
});

test('mixed selections reach the model in order, persist without citations and survive regeneration', async t => {
  const seen: unknown[] = [];
  const { capture, call, reading } = await fixture(t, async function* (_input, context, _signal, images) {
    seen.push([context.citations.filter(c => c.kind === 'selection').map(c => c.text), images]);
    yield 'OK';
  });
  const path = '/v1/sources/' + (await capture('正文')).id;
  const data = ['data:image/png;base64,iVBORw0KGgo=', 'data:image/png;base64,iVBORw0KGgoAAA=='];
  const upload = async (dataUrl: string, label: string) => imageAttachmentAnchor((await call('/v1/assets', { dataUrl })).json().asset, label);
  const a = await upload(data[0]!, '图一'), b = await upload(data[1]!, '图二');
  const quote = {exact:'第一个选区', start:0, prefix:'', suffix:'', pageHash:'0'.repeat(16)};
  const selection = {...quote, additional:[a, {...quote, exact:'第二个选区'}, b]};
  const id = randomUUID();
  const first = await call(path + '/ask', {id, selection});
  assert.match(first.body, /"type":"done"/);
  assert.deepEqual((await reading()).turns[0]?.selection, selection);
  const retry = await call(path + '/ask', {id:randomUUID(), replaceTurnId:id, question:'对比两组图片'});
  assert.match(retry.body, /"type":"done"/);
  const expected = [['第一个选区', '图一', '第二个选区', '图二'], data];
  assert.deepEqual(seen, [expected, expected]);
  assert.deepEqual((await reading()).turns[0]?.revisions?.[0]?.selection, selection);
  const preview = (additional: unknown[]) => call(path + '/context', {id:randomUUID(), question:'解释', selection:{...quote, additional}});
  assert.equal((await preview([a, {...b, imageAsset: 'a'.repeat(64) + '.png'}])).statusCode, 409);
  assert.equal((await preview(Array(5).fill(a))).statusCode, 400);
  assert.equal((await preview(Array(8).fill(quote))).statusCode, 400);
  const filtered = await call(path+'/context',{id:randomUUID(),question:'对比',selection,excludeCitationIds:['E2']});
  assert.deepEqual(filtered.json().imageAssets,[b.imageAsset]);
});

test('temporary web chat accepts only supplied image bytes, never local files or persisted uploads', async t => {
  const data = 'data:image/png;base64,iVBORw0KGgo=';
  const asset = hash(Buffer.from('iVBORw0KGgo=', 'base64')) + '.png';
  const { call } = await fixture(t, async function* (_input, context, _signal, images) {
    assert.deepEqual(images,[data]);
    assert.deepEqual(context.citations.map(c => c.text), ['上文', '插图']);
    yield 'OK';
  });
  const selection = {exact:'上文',start:0,prefix:'',suffix:'',pageHash:'0'.repeat(16),additional:[imageAttachmentAnchor(asset,'插图')]};
  const ask = (temporaryImages:string[]) => call('/v1/temporary/ask',{id:randomUUID(),question:'解释',selection,temporaryImages});
  assert.match((await ask([data])).body, /"type":"done"/);
  assert.equal((await call('/v1/assets/' + asset)).statusCode, 404);
  await call('/v1/assets',{dataUrl:data});
  assert.equal((await ask([])).statusCode, 409);
  assert.equal((await ask(['data:image/png;base64,iVBORw0KGgoAAA=='])).statusCode, 409);
  assert.deepEqual((await call('/v1/sources')).json().sources, []);
});
