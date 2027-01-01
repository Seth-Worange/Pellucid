import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Question } from '../../shared/protocol.ts';
import { prepareContext } from './answer-context.ts';
import { openStore } from './store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-store-'));
  const store = openStore(dir.path);
  t.after(() => { store.db.close(); dir.remove(); });
  return store;
}

test('scoped question reads preserve context hashes, turn order and revision history', t => {
  const store = fixture(t);
  const selection = { exact: 'example', start: 0, prefix: '', suffix: '', pageHash: '0000000000000000' };
  const { id } = store.capture({ title: 'Example', url: 'https://example.org', markdown: 'example',
    annotation: { id: randomUUID(), anchor: selection } });
  store.saveNote(id, 'Test note', 0);
  const sessionId = store.createChatSession(id);
  const other = store.createChatSession(id);
  const save = (question: string, sessionId?: string) =>
    store.saveTurn(id, { id: randomUUID(), question, sessionId, answer: question, selection, citations: [] });
  const original = save('Original');
  const first = save('First', sessionId);
  const unrelated = save('Other session', other);
  const last = save('Last', sessionId);
  store.reviseTurn(id, last.id, { question: 'Revised', answer: 'Update', selection, citations: [] });
  store.insight(id, original.id, original.answer);
  store.saveKnowledgeCard(id, 'Card', { turnIds: [unrelated.id, first.id], citations: [] });
  const full = store.reading(id);
  const scoped = store.readingForQuestion(id, { sessionId });
  assert.deepEqual(scoped.turns, full.turns.filter(turn => turn.sessionId === sessionId));
  assert.deepEqual(scoped.turns.map(turn => turn.id), [first.id, last.id]);
  assert.deepEqual(scoped.insights, []);
  assert.equal(scoped.chatSessionIds, undefined);
  assert.deepEqual(store.readingForQuestion(id, {}).turns.map(turn => turn.id), [original.id]);
  assert.deepEqual(store.readingForQuestion(id, { mode: 'synthesize', sessionId }), full);
  const cases: Partial<Question>[] = [
    {}, { sessionId }, { sessionId, mode: 'distill' }, { sessionId, mode: 'synthesize' },
    { sessionId, replaceTurnId: last.id }, { sessionId, includeHistory: false },
    { sessionId, ephemeral: true, temporaryHistory: [{ question: 'Temp', answer: 'Reply' }] },
  ];
  for (const options of cases) {
    const input = { id: randomUUID(), question: 'Explain', ...options };
    assert.deepEqual(prepareContext(store, store.readingForQuestion(id, input), input), prepareContext(store, full, input));
  }
  // A malformed payload in a different session detects accidental eager decoding.
  store.db.prepare("UPDATE turns SET citations = 'broken' WHERE id = ?").run(unrelated.id);
  assert.deepEqual(store.readingForQuestion(id, { sessionId }), scoped);
  const unknown = randomUUID();
  assert.deepEqual(store.readingForQuestion(id, { sessionId: unknown }).turns, []);
  assert.throws(() => store.requireChatSession(id, unknown), { status: 404 });
});

test('indexed catalog pages preserve pin order, ties, trash exclusion and aggregate counts', t => {
  const store = fixture(t);
  store.db.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 205)
    INSERT INTO sources(id, url, title, pinned, updated_at)
      SELECT n, 'https://example.org/' || n, 'Example', n = 1, '2026-01-01' FROM seq;
  `);
  const turn = store.saveTurn('1', { id: randomUUID(), question: 'Q1', answer: 'A1', citations: [] });
  store.saveTurn('1', { id: randomUUID(), question: 'Q2', answer: 'A2', citations: [], createdAt: turn.createdAt });
  store.insight('1', turn.id, turn.answer);
  store.saveKnowledgeCard('1', 'Card', { turnIds: [turn.id], citations: [] });
  store.db.exec("UPDATE sources SET updated_at='2020-01-01' WHERE id='1'");
  store.trashSource('205');
  const page = store.listSources();
  const full = store.listSources(undefined, undefined, true);
  assert.equal(full.length, 204);
  assert.deepEqual(page.map(row => row.id), full.slice(0, 200).map(row => row.id));
  assert.deepEqual(page.slice(0, 3).map(row => row.id), ['1', '204', '203']);
  assert.equal(page[0].lastQuestion, 'Q2');
  assert.equal(page[0].turnCount, 2);
  assert.equal(page[0].insightCount, 2);

  // Pin changes must not reorder chat projects with identical activity times.
  store.saveTurn('2', { id: randomUUID(), question: 'Q3', answer: 'A3', citations: [], createdAt: turn.createdAt });
  const projects = store.listChatProjects();
  store.updateSource('1', { pinned: false });
  store.updateSource('2', { pinned: true });
  assert.deepEqual(store.listChatProjects(), projects);
});

test('search resolves tied timestamps before applying annotation and note limits', t => {
  const store = fixture(t);
  store.db.exec(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 18)
    INSERT INTO sources(id, url, title, versionId, pinned, updated_at)
      SELECT n, 'https://example.org/' || n, 'Example', printf('v%02d', n), n % 2,
        CASE WHEN n = 4 THEN '2026-01-02' ELSE '2026-01-01' END FROM seq;
    INSERT INTO versions(id, source_id, hash) SELECT versionId, id, id FROM sources;
    INSERT INTO notes(source_id, body) SELECT id, 'needle' FROM sources;
    INSERT INTO annotations(id, source_id, versionId, anchor)
      SELECT 'a' || id, id, versionId, '{"exact":"needle"}' FROM sources;
    INSERT INTO annotations(id, source_id, versionId, anchor)
      SELECT 'b' || id, id, versionId, '{"exact":"needle"}' FROM sources;
  `);
  // A more recent unpinned item still leads. Ties use catalog order, then annotation order.
  for (const scope of [undefined, 'pinned'] as const) {
    const hits = store.searchAll('needle', { scope });
    const ids = scope ? [17, 15, 13, 11, 9, 7, 5, 3] : [4, 17, 15, 13, 11, 9, 7, 5];
    assert.deepEqual(hits.filter(hit => hit.hitKind === 'note').map(hit => hit.sourceId), ids.map(String));
    assert.deepEqual(hits.filter(hit => hit.hitKind === 'annotation').map(hit => hit.annotationId),
      ids.slice(0, 6).flatMap(id => ['a' + id, 'b' + id]));
  }
});

test('a fresh selection can bypass unrelated turns without hiding comparison, retry or caption history', t => {
  const store = fixture(t);
  const { id } = store.capture({ title: 'Page', url: 'https://example.org/quotes', markdown: 'New text' });
  const sessionId = store.createChatSession(id);
  const turn = store.saveTurn(id, { id: randomUUID(), sessionId, question: 'Translate', answer: 'Old', citations: [] });
  const selection = { exact: 'New text', start: 0, prefix: '', suffix: '', pageHash: '0'.repeat(16) };
  const input = { id: randomUUID(), sessionId, question: 'Explain', selection };
  const full = store.reading(id);
  for (const extra of [{ question: '' }, { question: 'Compare with the previous example' },
    { includeHistory: true }, { replaceTurnId: turn.id }]) {
    assert.equal(store.readingForQuestion(id, { ...input, ...extra }).turns[0]?.id, turn.id);
  }
  store.db.prepare("UPDATE turns SET citations='broken' WHERE id=?").run(turn.id);
  const lean = store.readingForQuestion(id, input);
  assert.deepEqual(lean.turns, []);
  assert.deepEqual(prepareContext(store, lean, input), prepareContext(store, full, input));
});

test('a long conversation reads recent turns first, with stable earlier positions and safe replay', t => {
  const store = fixture(t);
  const { id } = store.capture({ title: 'Long conversation', url: 'https://example.org/long', markdown: 'sample' });
  const sessionId = store.createChatSession(id);
  const save = (question: string, session?: string) =>
    store.saveTurn(id, { id: randomUUID(), question, sessionId: session, answer: question.repeat(4), citations: [] });
  const saved = Array.from({ length: 12 }, (_, i) => {
    save('Unrelated');
    return save('Turn ' + i + ' ' + 'x'.repeat(400), sessionId);
  });
  const full = store.reading(id);
  const input = { id: randomUUID(), question: 'Explain', sessionId };
  const recent = store.readingForQuestion(id, input);
  assert.ok(recent.turns.length > 0 && recent.turns.length < 7);
  assert.deepEqual(recent.turns.map(t => t.id), saved.slice(-recent.turns.length).map(t => t.id));
  for (const request of [input, { ...input, mode: 'distill' as const }, { ...input, replaceTurnId: saved[1]!.id }]) {
    assert.deepEqual(prepareContext(store, store.readingForQuestion(id, request), request), prepareContext(store, full, request));
  }
  const prior = store.conversationReader(id, sessionId, recent.turns);
  const replay = { ...input, id: saved[0]!.id };
  assert.equal(store.existingTurn(id, replay)?.id, saved[0]!.id);
  assert.throws(() => store.existingTurn(id, { ...replay, sessionId: undefined }), { status: 409 });
  assert.throws(() => store.existingTurn(id, { ...replay, ephemeral: true }), { status: 409 });
  assert.equal(prior(1)?.id, saved.at(-1)!.id);
  assert.equal(prior(7)?.id, saved[5]!.id);
  assert.equal(prior(12)?.id, saved[0]!.id);
  assert.equal(prior(13), undefined);
  assert.equal(prior(0), undefined);
  assert.equal(prior(-1), undefined);
  store.deleteTurn(id, saved[5]!.id);
  save('Next', sessionId);
  assert.equal(prior(7), undefined);
  assert.equal(prior(8)?.id, saved[4]!.id);
  store.db.prepare("UPDATE turns SET citations='broken' WHERE id=?").run(saved[0]!.id);
  assert.ok(store.readingForQuestion(id, input).turns.length < saved.length);
  store.db.prepare('DELETE FROM turns WHERE source_id=?').run(id);
  save('Reused position', sessionId);
  assert.equal(prior(12), undefined);
  // Cloud rebuilds can restore the original UUID in a different row.
  store.saveTurn(id, saved.at(-recent.turns.length)!);
  assert.equal(prior(12), undefined);
});
