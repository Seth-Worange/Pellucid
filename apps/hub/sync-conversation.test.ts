import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openStore } from './store.ts';
import { applyRemote, snapshot } from './sync/document.ts';

function devices(t: TestContext, count = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-sync-conversation-'));
  const writer = openStore(join(dir, 'writer'));
  const reader = openStore(join(dir, 'reader'));
  t.after(() => {
    writer.db.close();
    reader.db.close();
    rmSync(dir, {recursive: true, force: true});
  });
  const {id} = writer.createNote('Shared');
  const sessionId = writer.createChatSession(id);
  const stamp = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
  const append = (index: number) => writer.saveTurn(id, {
    id: randomUUID(), sessionId, question: 'Question ' + index, answer: 'Answer ' + index,
    createdAt: stamp(index), citations: [],
  }).id;
  const turns = Array.from({length: count}, (_, i) => append(i+1));
  writer.insight(id, turns[0], 'Original excerpt');
  const revise = (turn: string) => writer.reviseTurn(id, turn, {
    question: 'Revised', answer: 'Another answer', createdAt: stamp(count+1), durationMs: 42, citations: [],
  });
  const pull = () => applyRemote(reader, id, snapshot(writer, id), () => {});
  return {id, sessionId, writer, reader, turns, pull, revise, append};
}

test('the first download orders revised answers by the original turn, not the selected answer', t => {
  const {writer, reader, id, turns, revise, pull} = devices(t);
  revise(turns[0]);
  pull();
  assert.deepEqual(reader.reading(id).turns, writer.reading(id).turns);
  writer.selectTurnRevision(id, turns[0], 0);
  pull();
  assert.deepEqual(reader.reading(id).turns, writer.reading(id).turns);
});

test('a remote session rename, answer edit and append only write changed conversation rows', t => {
  const {writer, reader, id, sessionId, turns, revise, append, pull} = devices(t, 40);
  pull();
  reader.db.exec('CREATE TEMP TABLE writes (op TEXT)');
  for (const table of ['chat_sessions', 'turns', 'insights']) {
    for (const op of ['INSERT','UPDATE','DELETE']) {
      reader.db.exec(`CREATE TEMP TRIGGER log_${table}_${op} AFTER ${op} ON ${table}
        BEGIN INSERT INTO writes VALUES('${table} ${op}'); END`);
    }
  }
  writer.renameChatSession(id, sessionId, 'New title');
  revise(turns[3]);
  append(42);
  pull();
  const writes = reader.db.prepare('SELECT op FROM writes ORDER BY op').all().map(row => row.op);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes, ['chat_sessions UPDATE', 'turns INSERT', 'turns UPDATE']);
  assert.deepEqual(reader.reading(id).turns, writer.reading(id).turns);
  assert.deepEqual(reader.reading(id).insights, writer.reading(id).insights);
  assert.deepEqual(snapshot(reader, id), snapshot(writer, id));
});

test('backfilled turns use original dates even when their latest reply is newer than the tail', t => {
  const {reader, id, turns, pull, revise, append} = devices(t);
  pull();
  const older = append(0);
  revise(older);
  pull();
  assert.deepEqual(reader.reading(id).turns.map(turn => turn.id), [older, ...turns]);
});

test('deleting a session rebuilds its dependents without dropping unrelated turns or excerpts', t => {
  const {writer, reader, id, sessionId, pull} = devices(t);
  pull();
  const other = writer.createChatSession(id);
  const turn = writer.saveTurn(id, {id: randomUUID(), sessionId: other, question: 'Keep', answer: 'Reply', citations: []});
  writer.insight(id, turn.id, 'Kept excerpt');
  pull();
  writer.clearTurns(id, sessionId, true);
  pull();
  assert.deepEqual(snapshot(reader, id), snapshot(writer, id));
  assert.deepEqual(reader.reading(id).insights.map(item => item.text), ['Kept excerpt']);
  assert.deepEqual(reader.db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('a turn cannot be reassigned to a session in another document during an incremental update', t => {
  const {writer, reader, id, turns, pull} = devices(t);
  pull();
  const other = reader.createChatSession(reader.createNote('Other').id);
  const before = snapshot(reader, id);
  const remote = snapshot(writer, id);
  const key = 'turns:' + turns[0];
  remote[key] = JSON.stringify({...JSON.parse(remote[key]), session_id: other});
  remote.note = 'Must roll back';
  assert.throws(() => applyRemote(reader, id, remote, () => {}), /unrelated session/);
  assert.deepEqual(snapshot(reader, id), before);
});
