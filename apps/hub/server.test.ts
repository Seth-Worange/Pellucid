import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { HUB_URL, MAX_ARCHIVE_CHARS, imageAttachmentAnchor, insightMarkdown, type AnswerEvent, type ContextPreview, type NoteSaveResult, type NotionExportTarget, type Reading, type Source, type SourceSummary, type SynthesizeEvent } from '../../shared/protocol.ts';
import { evaluateMathExpression, extractDocumentOutline, refineCitationsForAnswer, searchDocumentPassages } from './ai.ts';
import { createHub, type HubOptions } from './server.ts';
import { exportMarkdown } from './export.ts';
import { createRuntimeConfig } from './settings.ts';
import { hash, openStore } from './store.ts';

const article = 'https://example.com/research';
const selection = { exact: '中国茶叶与气候', prefix: '', suffix: '', start: 0, pageHash: '0123456789abcdef' };

async function fixture(t: TestContext, answer?: HubOptions['answer']) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-test-'));
  const token = randomUUID();
  const hub = createHub({ dataDir, token, answer, vault: dataDir, maxContextChars: 10_000 });
  t.after(async () => {
    await hub.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const auth = { host: new URL(HUB_URL).host, authorization: `Bearer ${token}` };
  async function call(path: string, payload?: Record<string, unknown>, method = payload ? 'POST' : 'GET') {
    return hub.inject({ method, url: path, payload, headers: auth });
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
    token: 't'.repeat(48),
    dataDir: dir,
    async *answer(_input, _context, _signal, images) {
      seenImages = images ?? [];
      yield '图中的柱状图显示指标上升 [E1]。';
    },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}` }, payload,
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

test('cross-source search, Obsidian asset copy on export, and Notion incremental sync', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-v1-'));
  const vault = join(dir, 'vault');
  await mkdir(vault);
  const notionCalls: Array<{ method: string; url: string }> = [];
  const parents = new Map([['legacy-page', 'parent-1']]);
  let notionMarkdown = '';
  let remoteConflict = false;
  let loseCreateResponse = false;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    notionCalls.push({ method, url });
    if (method === 'POST' && url.endsWith('/pages')) {
      const { children, parent } = JSON.parse(String(init?.body)) as {
        children: Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }>;
        parent: { page_id: string };
      };
      const id = parent.page_id === 'parent-2' ? 'page-5678' : 'page-1234';
      parents.set(id, parent.page_id);
      notionMarkdown = children.map(block => block.paragraph.rich_text[0]!.text.content).join('\n\n');
      if (loseCreateResponse) {
        loseCreateResponse = false;
        throw new Error('连接中断');
      }
      return Response.json({ id });
    }
    if (method === 'POST' && url.endsWith('/search')) {
      return Response.json({ results: [{ id: 'page-1234', parent: { page_id: 'parent-1' } }] });
    }
    if (method === 'GET' && url.includes('/markdown?')) return Response.json({ markdown: notionMarkdown });
    if (method === 'GET' && /\/pages\/[^/]+$/.test(url)) {
      const id = url.split('/').at(-1)!;
      return Response.json({ id, parent: { page_id: parents.get(id) } });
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
  const exported = (await call(`/v1/sources/${src.id}/export`, first)).json<{ path: string }>();
  const copiedAsset = join(vault, 'Pellucid', 'assets', asset);
  assert.equal((await readFile(copiedAsset)).length > 0, true);
  assert.ok(exported.path.endsWith('.md'));

  const n1 = (await publish(src.id, first)).json<{ pageId: string; updated: boolean }>();
  assert.equal(n1.pageId, 'page-1234');
  assert.equal(n1.updated, true);

  const n2 = (await publish(src.id, first)).json<{ updated: boolean }>();
  assert.equal(n2.updated, false);

  notionMarkdown += '\n\n保留手写段落';
  const second = await save(src.id, `${noteBody}\n\n补充第二版结论。`, first.revision);
  assert.equal((await publish(src.id, first)).statusCode, 409);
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
  assert.equal((await target(src.id)).pageId, 'page-1234');
});

test('runtime settings hot-reload, formula OCR, deep PDF parser, and Q&A distill mode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-settings-'));
  let parsedFilename = '';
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
    const input = { id: randomUUID(), question };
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
  assert.equal((await call(`/v1/trash/${s1.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call('/v1/trash')).json<{ sources: SourceSummary[] }>().sources.length, 1);
  assert.deepEqual((await call('/v1/trash', undefined, 'DELETE')).json(), { purged: 1 });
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
      assert.ok(messages.some(m => m.role === 'tool' && String(m.content).includes('W1')));
      const sseFinal = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '结合基准测试，详见 [W1]。' } }] }) + '\n\ndata: [DONE]\n\n';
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
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '第 2 页确认采用双编码器架构 [E2]，并与你的批注结论一致。' }, finish_reason: 'stop' }] }) + '\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const settingsToken = 's'.repeat(48);
  const token = 't'.repeat(48);
  const hub = createHub({ token, settingsToken, dataDir: dir, aiFetch: mockFetch, maxContextChars: 4_000 });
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
  const a = await call(`/v1/sources/${src.id}/ask`, { ...q, contextHash: c.hash });
  assert.equal(a.statusCode, 200, a.body);
  assert.match(a.body, /正在精读第 2 页原文/);
  assert.match(a.body, /正在读取你的划词批注与笔记/);
  assert.match(a.body, /第 2 页确认采用双编码器架构/);
  assert.ok(toolResponses.some(r => r.includes('双编码器架构')));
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
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '增幅约为 10.07%，详见对比资料。' }, finish_reason: 'stop' }] }) + '\n\n',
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

  const q1 = { id: randomUUID(), question: '原始第一个问题' };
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
  assert.equal(reading0.turns[0]?.question, '原始第一个问题');
  assert.match(reading0.turns[0]?.answer ?? '', /^第 1 次回答/);

  const switch1 = await call(`/v1/sources/${src.id}/turns/${q1.id}/revision`, { index: 1 }, 'PUT');
  assert.equal(switch1.statusCode, 200);
  const reading1 = switch1.json<{ reading: Reading }>().reading;
  assert.equal(reading1.turns[0]?.activeRevision, 1);
  assert.equal(reading1.turns[0]?.question, '修改后的第一个问题');
  assert.match(reading1.turns[0]?.answer ?? '', /^第 3 次回答/);

  assert.equal((await call(`/v1/sources/${src.id}/turns/${q1.id}/revision`, { index: 5 }, 'PUT')).statusCode, 400);

  await hub.close();
  const rawDb = new DatabaseSync(join(dir, 'pellucid.sqlite'));
  rawDb.prepare('UPDATE turns SET created_at = NULL WHERE id = ?').run(q2.id);
  rawDb.close();
  const reopened = openStore(dir);
  try {
    const migratedTurns = reopened.reading(src.id).turns;
    const backfilled = migratedTurns.find(turn => turn.id === q2.id);
    assert.ok(backfilled?.createdAt && !Number.isNaN(Date.parse(backfilled.createdAt)));
  } finally {
    reopened.db.close();
  }
});
