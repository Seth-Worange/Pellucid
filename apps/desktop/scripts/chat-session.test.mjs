import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatPageContext, chatRequestOptions, matchesRetryDraft, preferredChatSession, readChatTarget, visibleChatTurns, withChatHistory } from '../src/chat-session.ts';

const home = 'https://example.test/book';
const chapter = home + '?edition=2#/transpose';
const other = home + '?edition=2#/pruning';
const code = { exact: 'x.transpose(1, 0).view(2, 3)', pageUrl: chapter };

test('retry cannot reuse an old attachment or image generation mode after a composer change', () => {
  const draft = { question: '讲解一下', selection: code };
  assert.equal(matchesRetryDraft(draft, draft, false), true);
  assert.equal(matchesRetryDraft(draft, { ...draft, selection: { exact: 'another excerpt' } }, false), false);
  const plain = { question: '张量图' };
  const image = { ...plain, generateImage: true };
  assert.equal(matchesRetryDraft(image, plain, true), true);
  assert.equal(matchesRetryDraft(image, plain, false), false);
  assert.equal(matchesRetryDraft(plain, plain, true), false);
});

test('queued chat and regeneration never attach a different chapter or fall back to the book homepage', async () => {
  const moved = { currentUrl: () => other, extractPage: () => assert.fail('unrelated page must not be read') };
  assert.deepEqual(await chatPageContext(code, home, other, moved), { includeDocument: false });
  assert.deepEqual(await chatPageContext(code, home, chapter, moved), { includeDocument: false });
  assert.deepEqual(await chatPageContext(code, home, undefined, null), { includeDocument: false });
  assert.equal(await chatPageContext(undefined, home, chapter, moved), null, 'stop a page-only question after navigation');
  const missing = { currentUrl: () => chapter, extractPage: async () => null };
  assert.deepEqual(await chatPageContext(code, home, chapter, missing), { includeDocument: false });
  assert.equal(await chatPageContext(undefined, home, chapter, missing), null);
});

test('a navigation racing page extraction cannot change the content sent to the model', async () => {
  const racing = { currentUrl: () => chapter, extractPage: async () => ({ url: other, text: 'wrong chapter' }) };
  assert.deepEqual(await chatPageContext(code, home, chapter, racing), { includeDocument: false });
  assert.equal(await chatPageContext(undefined, home, chapter, racing), null);
  const changedQuery = { currentUrl: () => chapter.replace('edition=2', 'edition=3'), extractPage: () => assert.fail() };
  assert.equal(await chatPageContext(undefined, home, chapter, changedQuery), null);
});

test('same-page fragments allow context, while mixed page attachments keep only their explicit excerpts', async () => {
  const livePage = { url: home + '#new', title: 'Book', text: 'source text' };
  const viewer = { currentUrl: () => home + '#old', extractPage: async () => livePage };
  const passage = { exact: 'source', pageUrl: home + '#selection' };
  assert.deepEqual(await chatPageContext(passage, home, home, viewer), { livePage });
  assert.deepEqual(await chatPageContext({ ...passage, additional: [code] }, home, home, viewer), { includeDocument: false });
  assert.deepEqual(await chatPageContext({ exact: 'archived' }, home, chapter, viewer), { includeDocument: false });
  assert.deepEqual(await chatPageContext(passage, home, undefined, viewer), {}, 'archived questions stay archived');
});

const original = { id: 'first', createdAt: '2026-01-01T00:00:00Z' };
const older = { id: 'older', sessionId: 'a', createdAt: '2026-01-02T00:00:00Z' };
const latest = { id: 'latest', sessionId: 'b', createdAt: '2026-01-03T00:00:00Z' };
const synced = { turns: [original, older, latest], chatSessionIds: ['empty', 'b', 'a'], insights: [] };

test('a new device opens the most recent populated session, preserving explicit local choices', () => {
  assert.equal(preferredChatSession(synced, null), 'b');
  assert.equal(preferredChatSession(synced, 'deleted'), 'b');
  assert.equal(preferredChatSession(synced, ''), undefined);
  assert.equal(preferredChatSession(synced, 'empty'), 'empty');
  assert.equal(preferredChatSession(synced, 'a'), 'a');
  assert.equal(preferredChatSession({ turns: [] }, null), undefined);
  assert.equal(preferredChatSession({ turns: [original] }, 'deleted'), undefined);
  const onlyNamed = { turns: [older, latest], chatSessionIds: ['b', 'a'] };
  assert.deepEqual(visibleChatTurns(onlyNamed.turns, preferredChatSession(onlyNamed, null)), [latest]);
});

test('temporary chat stays separate from original and named turns during a sync', () => {
  const temporary = [{ id: 'private' }];
  assert.deepEqual(visibleChatTurns(synced.turns, 'b', []), []);
  assert.deepEqual(visibleChatTurns(synced.turns, 'b', temporary), temporary);
  assert.deepEqual(visibleChatTurns(synced.turns, undefined, temporary), temporary);
  assert.deepEqual(visibleChatTurns(synced.turns, undefined), [original]);
  assert.deepEqual(visibleChatTurns(synced.turns, 'b'), [latest]);
});

test('follow-ups use local model options and only saved questions carry a session ID', () => {
  const session = preferredChatSession(synced, null);
  const local = { model: 'model-on-device-b', reasoningEffort: 'low' };
  assert.deepEqual(chatRequestOptions(session, false, local), { ...local, sessionId: 'b' });
  assert.deepEqual(chatRequestOptions(undefined, false, local), local);
  assert.deepEqual(chatRequestOptions(session, true, local), { ...local, ephemeral: true });
});

test('catalog navigation catches up a stale tab without replacing edits', async () => {
  const tab = { turns: [older], chatSessionIds: ['a'], note: 'unsaved changes', annotations: [{id:'local'}] };
  const fresh = await readChatTarget(tab, 'b', latest.createdAt, async () => ({ ...synced, note: 'remote', annotations: [] }));
  assert.deepEqual(withChatHistory(tab, fresh), { ...tab, ...synced });
  const stale = { ...synced, turns: [original, older, { ...latest, createdAt: older.createdAt }] };
  assert.equal(await readChatTarget(stale, 'b', latest.createdAt, async () => synced), synced);
  assert.equal(await readChatTarget(tab, undefined, original.createdAt, async () => synced), synced);
  assert.equal(await readChatTarget(synced, 'b', latest.createdAt, () => assert.fail('already loaded')), undefined);
});

test('catalog navigation reads a missing conversation once and accepts a new empty session', async () => {
  let reads = 0;
  const reload = async () => { reads++; return synced; };
  assert.equal(await readChatTarget(synced, 'missing', undefined, reload), null);
  assert.equal(reads, 1);
  assert.equal(await readChatTarget(synced, 'empty', undefined, reload), synced);
  assert.equal(reads, 2);
});
