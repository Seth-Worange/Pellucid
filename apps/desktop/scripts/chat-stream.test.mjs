import assert from 'node:assert/strict';
import test from 'node:test';
import { createChatPreview } from '../../../shared/chat-preview.ts';
import { createDocumentPreview, streamKnowledgeCard } from '../src/chat-stream.ts';

test('progress is local to one reply, bounded, and reset even when retaining interrupted text', () => {
  const preview = createDocumentPreview();
  const other = createDocumentPreview();
  let progress = 0, text = 0;
  const stop = preview.subscribeProgress(() => progress++);
  const stopText = preview.subscribe(() => text++);
  preview.status('Drafting', false);
  assert.deepEqual(preview.getProgress().steps, []);
  for (let i = 0; i < 12; i++) {
    preview.status(String(i));
    preview.status(String(i));
  }
  assert.equal(progress, 13);
  assert.equal(text, 0);
  stop();
  preview.status('正在结合检索结果生成回答…');
  preview.append('thinking', 'reading');
  assert.equal(progress, 13);
  assert.deepEqual(preview.getProgress(), { status: '', steps: ['4', '5', '6', '7', '8', '9', '10', '11'] });
  assert.deepEqual(other.getProgress(), { status: '', steps: [] });
  preview.append('delta', 'partial');
  preview.finish(true);
  assert.equal(preview.getSnapshot().text, 'partial');
  assert.equal(preview.getSnapshot().thinking, '');
  assert.deepEqual(preview.getProgress(), other.getProgress());
  preview.finish();
  assert.equal(preview.getSnapshot().text, '');
  stopText();
});

const input = { id: 'card', mode: 'distill', sessionId: 'one' };
const done = { type: 'done', note: 'final', provenance: { turnIds: ['1'], citations: [] } };
const delta = { type: 'delta', text: '字' };

function cardStream(t, events, controller = new AbortController()) {
  t.mock.method(globalThis, 'fetch', async (url, { signal, body }) => {
    assert.equal(signal, controller.signal);
    if (url === '/source/context') return Response.json({ hash: 'context' });
    assert.equal(url, '/source/synthesize');
    assert.deepEqual(JSON.parse(body), { ...input, contextHash: 'context' });
    return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
  });
  return preview => streamKnowledgeCard('/source', 'test', input, preview, controller.signal);
}

test('1000 card deltas in one interval publish a first and trailing preview and return only the final card', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 1000);
  const run = cardStream(t, [...Array(1000).fill(delta), done, { type: 'error', message: 'after done' }]);
  const preview = createChatPreview();
  let updates = 0;
  const stop = preview.subscribe(() => updates++);
  assert.deepEqual(await run(preview), { text: done.note, provenance: done.provenance });
  assert.equal(updates, 1);
  assert.equal(preview.getSnapshot().text, '字');
  t.mock.timers.tick(60);
  assert.equal(updates, 2);
  assert.equal(preview.getSnapshot().text, '字'.repeat(1000));
  stop();
});

test('a hidden card maintains its complete preview without notifications or a pending timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = cardStream(t, [...Array(1000).fill(delta), done]);
  const preview = createChatPreview();
  let updates = 0;
  const stop = preview.subscribe(() => { updates++; stop(); });
  await run(preview);
  assert.equal(preview.getSnapshot().text, '字'.repeat(1000));
  const resume = preview.subscribe(() => updates++);
  t.mock.timers.tick(1000);
  assert.equal(updates, 1);
  resume();
});

test('a cancelled context read never starts synthesis', async t => {
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    assert.equal(signal, controller.signal);
    assert.equal(url, '/source/context');
    controller.abort();
    return Response.json({ hash: 'stale' });
  });
  await assert.rejects(streamKnowledgeCard('/source', 'test', input, createChatPreview(), controller.signal), { name: 'AbortError' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('cancelled synthesis cannot commit a done event already buffered in the same response', async t => {
  const controller = new AbortController();
  const run = cardStream(t, [delta, done], controller);
  const preview = createChatPreview();
  preview.subscribe(() => controller.abort());
  await assert.rejects(run(preview), { name: 'AbortError' });
});

test('a card without provenance cannot be persisted', async t => {
  const run = cardStream(t, [delta, { type: 'done', note: 'missing provenance' }]);
  assert.equal(await run(createChatPreview()), undefined);
});
