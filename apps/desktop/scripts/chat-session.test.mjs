import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatRequestOptions, preferredChatSession, readChatTarget, visibleChatTurns, withChatHistory } from '../src/chat-session.ts';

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
