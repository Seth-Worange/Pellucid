import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HUB_URL, type AnswerEvent, type ContextPreview, type Reading, type Source } from '../../shared/protocol.ts';
import { createHub, type HubOptions } from './server.ts';
import { exportMarkdown } from './export.ts';
import { hash, openStore } from './store.ts';

const article = 'https://example.com/research';
const selection = { exact: '中国茶叶与气候', prefix: '', suffix: '', start: 0, pageHash: '0123456789abcdef' };

async function fixture(t: TestContext, answer?: HubOptions['answer']) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-test-'));
  const token = randomUUID();
  const hub = createHub({ dataDir, token, answer, vault: dataDir });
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

test('captures, versions, and annotates a page without duplicating a retried highlight', async t => {
  const { hub, auth, call, capture, reading } = await fixture(t);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { host: auth.host } })).statusCode, 401);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { ...auth, origin: 'https://example.com' } })).statusCode, 403);
  assert.equal((await hub.inject({ url: '/v1/status', headers: { ...auth, host: 'example.com' } })).statusCode, 403);
  const annotation = { id: randomUUID(), anchor: selection };
  const first = await capture(selection.exact, annotation);
  assert.deepEqual(await capture(selection.exact, annotation), first);
  const second = await capture(`${selection.exact}\n\n新的段落`);
  assert.equal(second.id, first.id);
  assert.notEqual(second.versionId, first.versionId);
  assert.equal((await capture(selection.exact, annotation)).versionId, second.versionId);

  const path = `/v1/sources/${first.id}`;
  assert.equal((await call(`${path}/archive?version=${first.versionId}`)).json().markdown, selection.exact);
  assert.equal((await call(`${path}/annotations/${annotation.id}`, { comment: '注意海拔' }, 'PUT')).statusCode, 200);
  const state = await reading();
  assert.deepEqual(state.annotations, [{ ...annotation, comment: '注意海拔', versionId: first.versionId }]);
});

test('previews a bounded context before streaming, then exports without overwriting manual notes', async t => {
  let calls = 0;
  const { call, capture, reading } = await fixture(t, async function* (_input, context) {
    calls++;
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
