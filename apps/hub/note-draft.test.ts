import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { HUB_URL, type AnswerEvent, type Reading } from '../../shared/protocol.ts';
import { modelFromConfig } from './ai.ts';
import { createHub, type HubOptions } from './server.ts';

async function fixture(t: TestContext, original: string, answer: HubOptions['answer']) {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-draft-'));
  const token = randomUUID(), settingsToken = randomUUID();
  const hub = createHub({ dataDir: dir.path, token, settingsToken, env: {}, answer });
  t.after(async () => { await hub.close(); dir.remove(); });
  const call = (url: string, payload?: Record<string, unknown>, method = payload ? 'POST' : 'GET', desktop = true) =>
    hub.inject({ method, url: '/v1' + url, payload, headers: { host: new URL(HUB_URL).host,
      authorization: 'Bearer ' + token, ...(desktop && { 'x-pellucid-settings-token': settingsToken }) } });
  const page = { url: 'https://example.org/course', title: 'Course' };
  const source = (await call('/captures', { ...page, markdown: 'PRIVATE_ARCHIVE' })).json().source;
  const path = '/sources/' + source.id;
  const read = async () => (await call(path)).json<{ reading: Reading }>().reading;
  assert.equal((await call(path + '/note', { body: original, baseRevision: 0 }, 'PUT')).statusCode, 200);
  return { call, page, path, read };
}

test('a reading-note edit sends the complete Markdown and only permitted references as one API request', async t => {
  const kept = '## 第 2 章\n\n图注 [E1] 和公式 \\(x\\)\n\n## 第 3 章\n\n### 例子\n\n| a | b |\n|---|---|\n| 1 | 2 |';
  const original = '# 旧标题\n\n## 第 1 章\n\n背景\n\n' + kept + '\n\n## 第 4 章\n\n小结';
  const expected = '# CS336 Learning\n\n' + kept + '\n\n  - 补充说明  \n';
  const earlier = '我无法直接修改 [W1]。' + '内容'.repeat(750) + '末尾的建议';
  const requests: { messages: { role: string; content: string }[]; tools?: unknown }[] = [];
  const model = modelFromConfig({ baseUrl: 'http://localhost:9000/v1', model: 'glm-5.3', fetchImpl: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const chunk = { choices: [{ delta: { content: expected }, finish_reason: 'stop' }] };
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const { call, page, path, read } = await fixture(t, original, async function* (input, context, signal, images, tools) {
    if (!input.noteDraft) {
      yield { kind: 'citation', citation: { id: 'W1', versionId: context.versionId, kind: 'web',
        url: 'https://example.org/private', text: 'PRIVATE_OLD_WEB' } };
      yield earlier;
      return;
    }
    yield* model(input, context, signal, images, tools);
  });
  const question = '结合上一轮的建议和当前网页，把已保存的阅读笔记标题改为 CS336 Learning，只保留第 2、3 章。';
  const draft = { question, noteDraft: { mode: 'replace', revision: 1 }, noteContext: true, includeNotes: true,
    includeLibrary: false, webSearch: false, livePage: { ...page, text: 'LIVE_CURRENT_WEB' } };
  async function edit(overrides: Record<string, unknown>) {
    const count = requests.length;
    const result = await call(path + '/ask', { id: randomUUID(), ...draft, ...overrides });
    assert.match(result.body, /"type":"done"/);
    assert.equal(requests.length, count + 1);
    const request = requests[count]!;
    assert.deepEqual(request.messages.map(m => m.role), ['system', 'user']);
    assert.equal(request.tools, undefined);
    assert.match(request.messages[0]!.content, /完整 Markdown/);
    const payload = JSON.parse(request.messages[1]!.content);
    assert.equal(payload.instruction, question);
    assert.equal(payload.previousNote, original);
    return payload;
  }
  const seed = await call(path + '/ask', { id: randomUUID(), question: '旧的提问', includeDocument: false });
  assert.match(seed.body, /PRIVATE_OLD_WEB/);
  const live = await edit({ includeDocument: true });
  assert.deepEqual(live.previousTurns, [{ question: '旧的提问', answer: earlier }]);
  assert.match(JSON.stringify(live.evidence), /LIVE_CURRENT_WEB/);
  assert.doesNotMatch(JSON.stringify(live), /PRIVATE_ARCHIVE|PRIVATE_OLD_WEB/);
  const reading = await read();
  assert.equal(reading.note, original);
  assert.equal(reading.noteRevision, 1);
  assert.equal(reading.turns.at(-1)?.answer, expected);
  assert.deepEqual(reading.turns.at(-1)?.citations, []);

  const followUp = await edit({ includeDocument: false });
  assert.equal(followUp.previousTurns.at(-1).answer, expected);
  const isolated = await edit({ includeHistory: false, includeDocument: false });
  assert.deepEqual(isolated.previousTurns, []);
  assert.deepEqual(isolated.evidence, []);
  const archived = await edit({ includeHistory: false, includeDocument: true, livePage: undefined });
  assert.match(JSON.stringify(archived.evidence), /PRIVATE_ARCHIVE/);
  const temporaryHistory = [{ question: '临时提问', answer: '临时建议' }];
  const ephemeral = await edit({ ephemeral: true, temporaryHistory });
  assert.deepEqual(ephemeral.previousTurns, temporaryHistory);
  assert.deepEqual(ephemeral.evidence, []);
  assert.equal((await read()).turns.length, 5);
  assert.equal((await read()).note, original);

  const replay = { ...draft, id: reading.turns.at(-1)!.id, includeDocument: true };
  assert.equal((await call(path + '/ask', replay)).statusCode, 200);
  assert.equal((await call(path + '/note', { body: '手动修订', baseRevision: 1 }, 'PUT')).statusCode, 200);
  assert.equal((await call(path + '/ask', replay)).statusCode, 409);
  assert.equal((await read()).note, '手动修订');
  assert.equal(requests.length, 5);
});

test('regenerating or editing a question can produce a note preview without overwriting the note or another session', async t => {
  const exact = '  - 公式 \\(a+b\\) 和图注 [E1]  \n';
  const original = '# 旧标题\n\n' + exact + '\n## 第 4 章';
  const selection = { note: true, exact, start: original.indexOf(exact), prefix: '', suffix: '', pageHash: '0123456789abcdef' };
  const question = '修改阅读笔记标题为 CS336 Learning';
  const revised = '# CS336 Learning\n\n' + exact;
  const history: string[][] = [];
  let duringEdit: (() => Promise<void>) | undefined;
  const { call, read, path } = await fixture(t, original, async function* (input, context, _signal, _images, tools) {
    if (!input.noteDraft) { yield '我无法直接修改'; return; }
    history.push(context.history.map(turn => turn.question));
    assert.equal(tools?.stageNote, undefined);
    assert.equal(tools?.readConversation, undefined);
    if (input.noteDraft.mode === 'selection') {
      assert.equal(context.citations[0]?.text, exact);
      yield exact + '  - 注释';
    } else {
      assert.equal(context.previousNote, original);
      yield revised;
    }
    await duringEdit?.();
  });
  const session = async () => (await call(path + '/chat-sessions', {})).json<{ sessionId: string }>().sessionId;
  const sessionId = await session(), other = await session();
  const ask = (payload: Record<string, unknown>, desktop = true) =>
    call(path + '/ask', { id: randomUUID(), sessionId, question, ...payload }, 'POST', desktop);
  const replaceTurnId = randomUUID();
  for (const seed of [{ question: '首轮' }, { id: replaceTurnId }, { question: '后续' }, { sessionId: other, question: '另一会话' }])
    assert.match((await ask(seed)).body, /"type":"done"/);
  const retry = { replaceTurnId, noteDraft: { mode: 'replace', revision: 1 }, includeNotes: true, noteContext: true };
  const selected = { ...retry, noteDraft: { mode: 'selection', revision: 1 }, selection };
  assert.equal((await ask(retry, false)).statusCode, 403);
  assert.equal((await ask({ ...retry, sessionId: other })).statusCode, 404);
  assert.equal((await ask({ ...retry, noteDraft: { mode: 'replace', revision: 0 } })).statusCode, 409);
  assert.equal((await ask({ ...selected, selection: { ...selection, start: 0 } })).statusCode, 409);
  for (const blocked of [{ generateImage: true }, { includeNotes: false }, { presentation: 'scene' },
    { selection: { ...selection, imageAsset: 'a'.repeat(64) + '.png' } }, { selection: { ...selection, additional: [selection] } }])
    assert.equal((await ask({ ...retry, ...blocked })).statusCode, 400);
  assert.equal(history.length, 0);

  const events = (body: string): AnswerEvent[] => body.trim().split('\n\n').map(chunk => JSON.parse(chunk.slice('data: '.length)));
  const regenerate = async (input: Record<string, unknown>) => {
    const last = events((await ask(input)).body).at(-1);
    assert.ok(last?.type === 'done');
    assert.equal(last.note, undefined);
    assert.equal(last.turn.id, input.replaceTurnId);
    return last.turn;
  };
  const first = await regenerate(retry);
  assert.equal(first.sessionId, sessionId);
  assert.equal(first.answer, revised);
  assert.equal(first.revisions?.[0]?.answer, '我无法直接修改');
  const edit = await regenerate({ ...retry, question: '修改笔记标题并删除第 4 章' });
  assert.equal(edit.revisions?.[1]?.answer, revised);
  assert.equal(edit.answer, revised);
  await regenerate(selected);
  const restored = await regenerate({ ...selected, selection: undefined });
  assert.equal(restored.selection?.exact, exact);
  assert.deepEqual(history, [['首轮'], ['首轮'], ['首轮'], ['首轮']]);
  const before = await read();
  assert.equal(before.note, original);
  assert.equal(before.turns.length, 4);
  assert.equal(before.turns[1]?.revisions?.[2]?.answer, revised);
  await regenerate({ ...retry, ephemeral: true, sessionId: undefined, replaceTurnId: randomUUID(),
    temporaryHistory: [{ question: '临时上文', answer: '临时回答' }] });
  assert.deepEqual(history.at(-1), ['临时上文']);
  assert.deepEqual((await read()).turns, before.turns);

  duringEdit = async () => {
    await call(path + '/note', { body: '另一处编辑', baseRevision: 1 }, 'PUT');
  };
  const conflict = events((await ask(retry)).body);
  assert.deepEqual(conflict.map(e => e.type), ['delta', 'error']);
  assert.deepEqual(conflict[0], { type: 'delta', text: revised });
  assert.equal((await read()).note, '另一处编辑');
  assert.deepEqual((await read()).turns, before.turns);
  assert.equal((await ask({ ...retry, noteDraft: { mode: 'selection', revision: 2 } })).statusCode, 409);
});
