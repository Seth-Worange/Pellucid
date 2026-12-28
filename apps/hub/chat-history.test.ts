import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imageAttachmentAnchor, RECENT_CHAT_TURNS, type Anchor, type Citation, type Question, type Reading, type Turn } from '../../shared/protocol.ts';
import { prepareContext } from './ai.ts';
import { openStore, type Store } from './store.ts';

const code = { exact: '    y = x.transpose(0, 1)\n', start: 0, prefix: '', suffix: '', pageHash: '0'.repeat(16) };
const photo = imageAttachmentAnchor('a'.repeat(64) + '.png', 'A');
const other = imageAttachmentAnchor('b'.repeat(64) + '.png', 'B');
const cite = (anchor: Anchor, id = 'E1', versionId = 'v'): Citation =>
  ({ id, kind: 'selection', versionId, anchor, text: anchor.exact });

function context(turns: Turn[], options: Partial<Question> = {}) {
  const reading: Reading = {
    source: { url: 'https://example.org', id: 's', versionId: 'v', kind: 'web', title: 'A' },
    annotations: [], insights: [], note: null, noteRevision: 0, turns,
  };
  return prepareContext({ hasAsset: () => true, selectionBefore: () => undefined } as unknown as Store, reading,
    { id: 'q', question: 'Why?', includeDocument: false, ...options });
}

test('attachment-only messages carry bounded requests, never the previous reply or its evidence', () => {
  const previous = { id: 'old', question: '旧主题', answer: 'old', citations: [] };
  const request = { ...previous, id: 'req', question: '接下来的片段都翻译为英文' };
  const image = { ...previous, id: 'img', question: '保留排版', answer: '剪枝 [E1]', selection: photo, citations: [cite(photo)] };
  const turns = [previous, request, image];
  const input = {question: '', selection: code};
  const result = context(turns, input);
  assert.deepEqual(result.history, [request, image].map(t => ({question: t.question, answer: ''})));
  assert.deepEqual(result.imageAssets, []);
  assert.deepEqual(result.citations.map(c => c.text), [code.exact]);
  assert.equal(result.toolScope?.web, false);
  assert.deepEqual(context(turns, {...input, includeHistory:false}).history, []);
  assert.deepEqual(context(turns, {...input, replaceTurnId:'img'}).history.map(t => t.question), ['旧主题',request.question]);
  assert.deepEqual(context(turns, {...input, sessionId:'another'}).history, []);
  assert.deepEqual(context([], {...input, ephemeral:true, temporaryHistory: turns}).history, result.history);
  assert.deepEqual(context(turns, {question:'解释这段代码', selection:code}).history, []);
});

test('a citation after a long excerpt keeps only the selected, cited attachments', () => {
  const turn = {
    id: 'origin', question: 'Explain', selection: { ...code, additional: [photo, other] },
    answer: 'Explanation. '.repeat(120) + 'Tail [E1] [E2] [E4]',
    citations: [cite(code), cite(photo, 'E2'), cite(imageAttachmentAnchor('c'.repeat(64) + '.png', 'Stale'), 'E4')],
  };
  const next = context([turn]);
  assert.ok(next.history[0]!.answer.length <= 1200);
  assert.deepEqual(next.citations.map(c => c.text), [code.exact, photo.exact]);
  assert.deepEqual(next.imageAssets, [photo.imageAsset]);
  assert.deepEqual(context([turn], { excludeCitationIds: ['E2'] }).imageAssets, []);
  assert.deepEqual(context([turn], { includeImages: false }).imageAssets, []);
  assert.deepEqual(context([turn], { includeHistory: false }).citations, []);
  assert.deepEqual(context([turn], { selection: code }).imageAssets, []);
});

test('a reference outside the window must continue the most recent explicit selection', () => {
  const origin = { id: 'origin', question: 'Explain', selection: photo, answer: 'A [E1]', citations: [cite(photo)] };
  const history = Array.from({ length: RECENT_CHAT_TURNS }, (_, i) => ({
    id: String(i), question: 'Why?', selection: null, answer: 'A [E3]', citations: [cite(photo, 'E3')],
  }));
  const active = context([origin, ...history]);
  assert.deepEqual(active.imageAssets, [photo.imageAsset]);
  assert.ok(active.history.every(turn => turn.answer === 'A [E1]'));
  assert.deepEqual(context(history).imageAssets, []);
  for (const changed of [
    { selection: other }, { citations: [] }, { citations: [cite(photo, 'E1', 'another version')] },
  ]) {
    assert.deepEqual(context([origin, { ...origin, ...changed, id: 'newer' }, ...history]).imageAssets, []);
  }
  const unrelated = { id: 'last', question: 'New topic', answer: 'Something else', citations: [] };
  assert.deepEqual(context([origin, ...history, unrelated]).imageAssets, []);
});

test('the scoped store looks up one earlier selection before the window and respects regeneration', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-selection-history-'));
  const store = openStore(dir.path);
  t.after(() => { store.db.close(); dir.remove(); });
  const { id } = store.capture({ url: 'https://example.org', title: 'Test', markdown: 'Sample' });
  const sessionId = store.createChatSession(id);
  const save = (selection: Anchor | null, attachment: Anchor, session = sessionId) =>
    store.saveTurn(id, { id: randomUUID(), sessionId: session, selection, question: 'Why?',
      answer: 'Explanation [E1]', citations: [cite(attachment)] });
  const old = save(other, other);
  save(photo, photo);
  const outside = save(other, other, store.createChatSession(id));
  // Older payloads must not be decoded just to resolve the current topic.
  store.db.prepare("UPDATE turns SET citations = 'broken' WHERE id IN (?, ?)").run(old.id, outside.id);
  for (let i = 0; i < RECENT_CHAT_TURNS + 1; i++) save(null, photo);
  const input = { id: randomUUID(), question: 'Why?', sessionId, includeDocument: false };
  const recent = store.readingForQuestion(id, input);
  assert.equal(recent.turns.length, RECENT_CHAT_TURNS);
  const inspect = (reading: Reading, request: Question) =>
    prepareContext(store, reading, request, undefined, undefined, undefined, () => true);
  const before = inspect(recent, input);
  assert.deepEqual(before.imageAssets, [photo.imageAsset]);
  assert.equal(store.selectionBefore(id, sessionId, outside.id), undefined);
  assert.equal(store.selectionBefore(id, sessionId, randomUUID()), undefined);
  store.db.prepare("UPDATE turns SET citations = '[]' WHERE id = ?").run(old.id);
  const target = save(null, photo);
  save(other, other);
  const retry = { ...input, replaceTurnId: target.id };
  const regenerated = inspect(store.readingForQuestion(id, retry), retry);
  assert.deepEqual(regenerated.imageAssets, before.imageAssets);
  assert.deepEqual(regenerated.citations, before.citations);
  assert.deepEqual(regenerated.history, before.history);
});
