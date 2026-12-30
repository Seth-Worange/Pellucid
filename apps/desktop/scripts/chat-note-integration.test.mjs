import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createNoteEditor } from '../../../shared/note-editor.ts';
import { HUB_URL } from '../../../shared/protocol.ts';
import { modelFromConfig } from '../../hub/ai.ts';
import { createHub } from '../../hub/server.ts';
import { canUseChapterPage, chapterRetry, draftQuestion, planNote, reviewedBody, reviewNote } from '../src/chat-note-review.ts';
import { chatPageContext } from '../src/chat-session.ts';
import { api, consumeSSE, hubRequest, MissingChaptersError } from '../src/hub-client.ts';
import { previousPassage, selectedSection } from '../../../shared/heading-context.ts';

test('a selected heading on a long page requests an append preview with its source', async () => {
  const url = 'https://example.org/chapter3';
  const selection = {exact:'算术强度的定义',prefix:'7.3 ',suffix:'',start:0,pageHash:'0'.repeat(16),pageUrl:url};
  const question = '这个部分需要整理进笔记';
  const input = {id:randomUUID(),question,selection};
  assert.equal(planNote(input,false)?.mode,'append');
  assert.equal(planNote(input,false,true)?.mode,'append');
  assert.equal(planNote(input,false,false),undefined);
  for (const phrase of [question+'吗？','这个部分不需要整理进笔记','是否需要整理进笔记']) {
    assert.equal(planNote({...input,question:phrase},false),undefined);
  }
  assert.equal(draftQuestion(input,'append',1,false).includeDocument,true);
  assert.equal(draftQuestion({...input,includeDocument:false},'append',1,false).includeDocument,false);
  assert.equal(draftQuestion(input,'append',1,true).includeDocument,false);
  const text = '[算术强度的定义](#toc)\n\n' + 'Intro.\n'.repeat(23_000) +
    '\n### 7.3 算术强度的定义\n\nFormula\n\n### 7.4 Other\n\nEnd';
  const page = await chatPageContext(selection,url,url,{currentUrl:()=>url,extractPage:async locate=>{
    assert.equal(locate,true);
    return {url,text};
  }});
  assert.ok(page.livePage.text.length <= 120_000);
  assert.match(page.livePage.text,/Formula/);
  const section = selectedSection(page.livePage.text,selection);
  assert.equal(page.livePage.text.slice(section.start,section.end).trim(),'### 7.3 算术强度的定义\n\nFormula');
  const double = '### 算术强度的定义\n\nFirst\n\n### 算术强度的定义\n\nSecond';
  assert.equal(selectedSection(double,selection),undefined);
  assert.equal(selectedSection('~~~md\n'+double+'\n~~~',selection),undefined);
  const previous = [{...input,answer:'只有标题',citations:[]}];
  const followUp = {id:randomUUID(),question:'你找不到正文吗'};
  assert.equal(previousPassage(followUp,previous),selection);
  for (const change of [{selection:{exact:'新选文'}},{question:'帮我找第 4 章的正文'},{sessionId:'other'},
    {includeHistory:false},{excludeCitationIds:['E1']},{ephemeral:true}]) {
    assert.equal(previousPassage({...followUp,...change},previous),undefined);
  }
});

test('a chat request from the article previews chapters 2 and 3 before renaming and saving the linked note',
  t => reviewFromArticle(t, false));
test('a first visit to chapter 3 waits for chapter 2 and retries with both pages before drafting',
  t => reviewFromArticle(t, true));

async function reviewFromArticle(t, separatePages) {
  const question = '把该资料对应笔记的标题改为CS336 Learning，然后笔记内容目前只整理第2，3章涉及的内容';
  const chapter2 = '## 第2章 分词\n\nBPE 合并高频词元对。';
  const chapter3 = '## 第3章 架构\n\n注意力计算加权和。';
  const chapters = chapter2 + '\n\n' + chapter3;
  const requests = [];
  const model = modelFromConfig({ baseUrl: 'http://localhost:9000/v1', model: 'glm-5.3', fetchImpl: async (_url, init) => {
    const { messages } = JSON.parse(init.body);
    requests.push(JSON.parse(messages.at(-1).content));
    // The explicit title must win even when the model suggests a different heading.
    const chunks = ['# 模型建议的标题\n\n', chapters].map((content, index) =>
      'data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: index ? 'stop' : null }] }) + '\n\n');
    return new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const answer = t.mock.fn(model);
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-chat-note-'));
  const token = randomUUID(), settingsToken = randomUUID();
  const hub = createHub({ dataDir: dir.path, token, settingsToken, env: {}, answer });
  t.after(async () => { await hub.close(); dir.remove(); });

  // Substitute Fastify injection for Electron's local Hub transport. No network or user profile.
  t.mock.method(globalThis, 'fetch', async (url, { method, headers, body }) => {
    assert.match(url, /^\/v1\//);
    const result = await hub.inject({ url, method: method ?? 'GET', payload: body, headers: {
      ...Object.fromEntries(headers), host: new URL(HUB_URL).host,
      ...(headers.has('x-pellucid-note-draft') && { 'x-pellucid-settings-token': settingsToken }),
    } });
    return new Response(result.rawPayload, { status: result.statusCode, headers: result.headers });
  });
  const page = { url: 'https://example.org/course', title: '课程原文' };
  const { source } = await api('/v1/captures', token, { ...page, markdown: '归档首页' });
  const path = '/v1/sources/' + source.id;
  const read = async () => (await api(path, token)).reading;
  const summary = async () => (await api('/v1/sources?full=1', token)).sources.find(row => row.id === source.id);
  const original = '# 多模态学习\n\n无关的图片问答';
  await api(path + '/note', token, { body: original, baseRevision: 0 }, 'PUT');
  await api(path, token, { noteTitle: '手动命名的笔记' }, 'PUT');

  // The article is open, so there is no active editing client or local recovery draft.
  const reading = await read();
  const writes = [];
  const recovery = { length: 0, key: () => null, getItem: () => null, setItem: t.mock.fn(), removeItem: t.mock.fn() };
  const editor = createNoteEditor(source.id, recovery, async draft => {
    writes.push(draft);
    return (await hubRequest(path + '/note', token, { method: 'PUT', body: JSON.stringify(draft) }, true)).json();
  });
  editor.load({ body: reading.note, revision: reading.noteRevision });
  const input = { id: randomUUID(), mode: 'qa', question, noteContext: false };
  const plan = planNote(input, !reading.note.trim());
  assert.equal(plan?.mode, 'replace');
  assert.ok(!plan.titleOnly);
  const target = { ...await editor.save(), name: (await summary()).noteTitle, title: plan.title };
  async function draftFor(livePage) {
    const request = draftQuestion(input, plan.mode, target.revision, false);
    assert.equal(request.includeDocument, true);
    const context = await chatPageContext(input.selection, reading.source.url, livePage.url, {
      currentUrl: () => livePage.url,
      extractPage: async () => livePage,
    });
    return { ...request, ...context };
  }
  const ask = request => hubRequest(path + '/ask', token, {
    method: 'POST', headers: { 'X-Pellucid-Note-Draft': '1' }, body: JSON.stringify(request),
  });
  let request;
  if (separatePages) {
    assert.deepEqual(reading.turns, []);
    const first = await draftFor({ url: page.url + '/3', title: '第3章 架构', text: chapter3 });
    const missing = await ask(first).catch(error => error);
    assert.ok(missing instanceof MissingChaptersError, missing.message);
    assert.deepEqual(missing.chapters, [2]);
    assert.equal(answer.mock.callCount(), 0);
    assert.deepEqual(requests, []);
    const unchanged = await read();
    assert.deepEqual(unchanged.turns, []);
    assert.equal(unchanged.note, original);
    assert.equal(unchanged.noteRevision, 1);

    const retry = chapterRetry(first, missing.chapters);
    assert.deepEqual(retry.pages, [first.livePage]);
    request = await draftFor({ url: page.url + '/2', title: '第2章 分词', text: chapter2 });
    assert.equal(request.noteDraft.revision, retry.revision);
    assert.ok(canUseChapterPage(retry, request.livePage.url));
    request.noteDraft.pages = retry.pages;
  } else {
    request = await draftFor({ ...page, text: '# 第1章\n\n课程简介\n\n' + chapters + '\n\n## 第4章\n\n优化器' });
  }
  const response = await ask(request);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const events = [];
  await consumeSSE(response, event => { events.push(event); });
  const done = events.at(-1);
  assert.equal(done?.type, 'done', done?.message);
  assert.equal(done.note, undefined);
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join(''), done.turn.answer);
  assert.equal(answer.mock.callCount(), 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].instruction, question);
  assert.match(JSON.stringify(requests[0].evidence), /BPE[\s\S]+注意力/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /课程简介|优化器|图片问答|归档首页/);

  const review = reviewNote(target, plan.mode, done.turn);
  const body = reviewedBody(review);
  assert.equal(body, '# CS336 Learning\n\n' + chapters);
  assert.deepEqual(review.rename, { from: '手动命名的笔记', to: 'CS336 Learning' });
  const pending = await read();
  assert.equal(pending.turns.length, 1);
  assert.equal(pending.turns.find(turn => turn.id === review.turnId)?.answer, review.answer);
  assert.equal(pending.note, original);
  assert.equal(pending.noteRevision, 1);
  assert.equal((await summary()).noteTitle, '手动命名的笔记');
  assert.equal(editor.getSnapshot().body, original);
  assert.equal(recovery.setItem.mock.callCount(), 0);
  assert.deepEqual(writes, []);

  const saved = await editor.applyReviewed({ body: review.before, revision: review.revision }, body, review.rename);
  assert.deepEqual(writes, [{ body, baseRevision: 1, rename: review.rename }]);
  assert.deepEqual(saved, { body, revision: 2 });
  assert.equal(editor.getSnapshot().body, body);
  const after = await read();
  assert.equal(after.note, body);
  assert.equal(after.noteRevision, 2);
  assert.equal(after.source.title, page.title);
  assert.equal((await summary()).noteTitle, 'CS336 Learning');
}
