import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HUB_URL, type AnswerEvent, type ContextPreview, type Reading, type Source, type SourceSummary, type SynthesizeEvent } from '../../shared/protocol.ts';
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

  const synthInput = { id: randomUUID(), question: '整理结构化笔记', mode: 'synthesize' as const };
  const synthPreview = (await call(`${path}/context`, synthInput)).json<ContextPreview>();
  const synthStream = await call(`${path}/synthesize`, { ...synthInput, contextHash: synthPreview.hash });
  assert.equal(synthStream.statusCode, 200, synthStream.body);
  const synthEvents = synthStream.body.trim().split('\n\n').map(line => JSON.parse(line.slice(6)) as SynthesizeEvent);
  assert.equal(synthEvents.at(-1)?.type, 'done');
  assert.equal((await reading()).turns.length, 1);

  const output = await call(`${path}/export`, { body: '第一版笔记' });
  assert.equal(output.statusCode, 200, output.body);
  const file = output.json().path;
  await writeFile(file, (await readFile(file, 'utf8')) + '\n我的手写内容\n');
  assert.equal((await call(`${path}/export`, { body: '第二版笔记' })).json().path, file);
  const updated = await readFile(file, 'utf8');
  assert.match(updated, /第二版笔记[\s\S]*我的手写内容/);
  assert.doesNotMatch(updated, /第一版笔记/);
  const changed = updated.replace('第二版笔记', '手动编辑管理区');
  await writeFile(file, changed);
  assert.equal((await call(`${path}/export`, { body: '第三版笔记' })).statusCode, 409);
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
  const { path } = exportMarkdown(store, source, 'first draft', dataDir);
  const previous = (await readFile(path, 'utf8')).replace('first draft', 'second draft');
  const managed = previous.match(/<!-- PELLUCID:START -->[\s\S]*<!-- PELLUCID:END -->/)![0];
  await writeFile(path, `${previous}\nmanual notes\n`);
  store.db.prepare('UPDATE exports SET pending_hash = ? WHERE source_id = ?').run(hash(managed), source.id);

  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (to === path) throw new Error('file temporarily locked');
      rename(from, to);
    };
    syncBuiltinESMExports();
    assert.throws(() => exportMarkdown(store, source, 'third draft', dataDir), /file temporarily locked/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }

  assert.equal(exportMarkdown(store, source, 'third draft', dataDir).path, path);
  assert.match(await readFile(path, 'utf8'), /third draft[\s\S]*manual notes/);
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

  const edited = await call(`/v1/sources/${imported.id}/archive`, { markdown: '# 深度学习笔记 v2\n\n更新后的段落。' }, 'PUT');
  assert.equal(edited.statusCode, 200, edited.body);
  assert.match(await readFile(mdPath, 'utf8'), /更新后的段落/);

  await writeFile(mdPath, '# 外部修改标题\n\n外部编辑器写入的内容。');
  const reloaded = (await call(`/v1/sources/${imported.id}/reload`, {})).json<{ source: Source }>().source;
  assert.equal(reloaded.title, '外部修改标题');

  const onlyMd = (await call('/v1/sources?kind=markdown')).json<{ sources: SourceSummary[] }>().sources;
  assert.equal(onlyMd.length, 1);
  assert.equal((await call(`/v1/sources/${imported.id}`, undefined, 'DELETE')).statusCode, 200);
  assert.equal((await call('/v1/sources?kind=markdown')).json<{ sources: SourceSummary[] }>().sources.length, 0);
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
  const call = (url: string, payload?: unknown, method = payload === undefined ? 'GET' : 'POST') => hub.inject({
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
  const preview = (await call(`/v1/sources/${imported.id}/context`, { id: qId, question: '这张图说明了什么？', selection: areaAnchor })).json<{ hash: string }>();
  const askRes = await call(`/v1/sources/${imported.id}/ask`, { id: qId, question: '这张图说明了什么？', selection: areaAnchor, contextHash: preview.hash });
  assert.equal(askRes.statusCode, 200, askRes.body);
  assert.equal(seenImages.length, 1);
  assert.ok(seenImages[0]?.startsWith('data:image/png;base64,'));
});
