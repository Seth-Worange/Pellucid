import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { HUB_URL, MAX_ARCHIVE_CHARS, type AnswerEvent, type ContextPreview, type NoteSaveResult, type Reading, type Source, type SourceSummary, type SynthesizeEvent } from '../../shared/protocol.ts';
import { createHub, type HubOptions } from './server.ts';
import { exportMarkdown } from './export.ts';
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

  const bin = await call(`/v1/sources/${imported.id}/pdf`);
  assert.equal(bin.statusCode, 200);
  assert.equal(bin.rawPayload.toString('ascii'), fakePdf.toString('ascii'));

  const indexed = await call(`/v1/sources/${imported.id}/archive`, { markdown: '## 第 1 页\n\n实验结果显示准确率提升 12%。' }, 'PUT');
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
});

test('cross-source search, Obsidian asset copy on export, and Notion incremental sync', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid-v1-'));
  const vault = join(dir, 'vault');
  await mkdir(vault);
  const notionCalls: Array<{ method: string; url: string }> = [];
  let notionMarkdown = '';
  let remoteConflict = false;
  let loseCreateResponse = false;
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    notionCalls.push({ method, url });
    if (method === 'POST' && url.endsWith('/pages')) {
      const { children } = JSON.parse(String(init?.body)) as { children: Array<{ paragraph: { rich_text: Array<{ text: { content: string } }> } }> };
      notionMarkdown = children.map(block => block.paragraph.rich_text[0]!.text.content).join('\n\n');
      if (loseCreateResponse) {
        loseCreateResponse = false;
        throw new Error('连接中断');
      }
      return Response.json({ id: 'page-1234', url: 'https://www.notion.so/page1234' });
    }
    if (method === 'POST' && url.endsWith('/search')) {
      return Response.json({ results: [{ id: 'page-1234', parent: { page_id: 'parent-1' } }] });
    }
    if (method === 'GET' && url.includes('/markdown?')) return Response.json({ markdown: notionMarkdown });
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
    dataDir: dir,
    vault,
    notion: { token: 'secret_test', parentId: 'parent-1', fetchImpl: fakeFetch },
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
    method, url, headers: { host: '127.0.0.1:37741', authorization: `Bearer ${'t'.repeat(48)}` }, payload,
  });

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

  const n1 = (await call(`/v1/sources/${src.id}/export/notion`, first)).json<{ pageId: string; updated: boolean }>();
  assert.equal(n1.pageId, 'page-1234');
  assert.equal(n1.updated, true);

  const n2 = (await call(`/v1/sources/${src.id}/export/notion`, first)).json<{ updated: boolean }>();
  assert.equal(n2.updated, false);

  notionMarkdown += '\n\n保留手写段落';
  const second = await save(src.id, `${noteBody}\n\n补充第二版结论。`, first.revision);
  assert.equal((await call(`/v1/sources/${src.id}/export/notion`, first)).statusCode, 409);
  const n3 = (await call(`/v1/sources/${src.id}/export/notion`, second)).json<{ updated: boolean }>();
  assert.equal(n3.updated, true);
  assert.match(notionMarkdown, /补充第二版结论。/);
  assert.match(notionMarkdown, /保留手写段落/);
  assert.equal(notionCalls.some(c => c.method === 'DELETE'), false);
  remoteConflict = true;
  const third = await save(src.id, '第三版', second.revision);
  const n4 = await call(`/v1/sources/${src.id}/export/notion`, third);
  assert.equal(n4.statusCode, 409);
  assert.match(notionMarkdown, /Notion 里的并发修改/);
  const fourth = await save(src.id, '第四版', third.revision);
  const n5 = await call(`/v1/sources/${src.id}/export/notion`, fourth);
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
  const migrated = await call(`/v1/sources/${legacy.id}/export/notion`, await save(legacy.id, '迁移后的正文'));
  assert.equal(migrated.statusCode, 200, migrated.body);
  assert.equal(migrated.json().pageId, 'legacy-page');
  assert.match(notionMarkdown, /^旧版导出的段落\n\n用户在旧页面写下的段落/);
  assert.match(notionMarkdown, /迁移后的正文/);

  const retrySource = (await call('/v1/local/markdown', { markdown: '# 创建请求重试' })).json<{ source: Source }>().source;
  const retryPath = `/v1/sources/${retrySource.id}/export/notion`;
  const initialCreates = notionCalls.filter(c => c.method === 'POST' && c.url.endsWith('/pages')).length;
  const retryDraft = await save(retrySource.id, '等待同步的正文');
  loseCreateResponse = true;
  assert.equal((await call(retryPath, retryDraft)).statusCode, 502);
  const retried = await call(retryPath, retryDraft);
  assert.equal(retried.statusCode, 200, retried.body);
  assert.equal(notionCalls.filter(c => c.method === 'POST' && c.url.endsWith('/pages')).length, initialCreates + 1);
  assert.match(notionMarkdown, /等待同步的正文/);
});
