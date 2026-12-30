import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imageAttachmentAnchor, type Anchor, type Citation, type Question, type Reading, type Turn } from '../../shared/protocol.ts';
import { prepareContext } from './ai.ts';
import { openStore, type Store } from './store.ts';
import { temporaryHistory } from '../../shared/chat-attachments.ts';
import { conversationAccess } from './chat-history.ts';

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
  return prepareContext({ hasAsset: () => true, selectionBefore: () => undefined, historyBefore: () => [] } as unknown as Store, reading,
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
  const history = Array.from({ length: 100 }, (_, i) => ({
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
  assert.deepEqual(context([origin, unrelated]).imageAssets, []);
});

const filler = (count: number, length = 500): Turn[] => Array.from({length:count}, (_, i) => ({
  id: String(i), question: 'Topic ' + i, answer: 'Some other material. '.repeat(length).slice(0, length), citations: [],
}));

test('recent context scales with the text, not exchange count, and small windows keep the nearest question', () => {
  const short = filler(24, 18);
  assert.equal(context(short).history.length, 24);
  const long = filler(24, 2000);
  const recent = context(long).history;
  assert.ok(recent.length < short.length);
  assert.ok(recent[0]!.answer.length < recent.at(-1)!.answer.length);
  assert.ok(recent.reduce((n,t) => n + t.question.length + t.answer.length, 0) < 6_000);
  const reading: Reading = {source:{id:'s',versionId:'v',kind:'web',url:'',title:'T'},
    annotations:[],insights:[],turns:long,note:null,noteRevision:0};
  const small = prepareContext({} as Store,reading,{id:'q',question:'Why?',includeDocument:false},2000);
  assert.equal(small.history.length, 1);
  assert.equal(small.history[0]?.question, 'Topic 23');
  assert.ok(small.history[0]!.answer.length <= 500);
});

test('older excerpts use the latest matching user correction, with no attachment or citation replay', () => {
  const turns = [
    {id:'first',question:'设定北斗项目采样周期为 10 秒',answer:'旧值 [E1]',citations:[cite(photo)]},
    {id:'edit',question:'北斗项目采样周期改为 30 秒',answer:'确认更正 [E8][W1]',citations:[cite(photo)]},
    ...filler(20),
  ];
  const question = '北斗项目的采样周期是多少？';
  const result = context(turns,{question});
  assert.deepEqual(result.earlierExcerpts, [{turnsBack:21,question:turns[1]!.question,answer:'确认更正'}]);
  assert.deepEqual(result.citations,[]);
  assert.deepEqual(result.imageAssets,[]);
  const revised = [...turns,{id:'final',question:'北斗项目采样周期改为 60 秒',answer:'确认',citations:[]}];
  assert.equal(context(revised,{question}).earlierExcerpts,undefined);
  assert.equal(context(turns, {question:'怎么计算矩阵的行列式？'}).earlierExcerpts,undefined);
  assert.equal(context(turns, {question,includeHistory:false}).earlierExcerpts,undefined);
  assert.equal(context(turns, {question,excludeCitationIds:['E1']}).earlierExcerpts,undefined);
  assert.equal(context(turns, {question,selection:code}).earlierExcerpts,undefined);
  assert.equal(context(turns, {question,sessionId:'b'}).earlierExcerpts,undefined);
  const temp = {question,ephemeral:true,temporaryHistory:temporaryHistory(turns)};
  assert.deepEqual(context([], temp).earlierExcerpts,result.earlierExcerpts);
  const newer = {id:'cut',selection:code,question:'讲解一下',answer:'转置 [E1]',citations:[cite(code)]};
  turns.splice(2,0,newer);
  assert.equal(context(turns,{question}).earlierExcerpts,undefined);
  assert.equal(context([],{...temp,temporaryHistory:temporaryHistory(turns)}).earlierExcerpts,undefined);
});

test('historical references leave room for current evidence, keeping the latest IDs correctly mapped', () => {
  const turns: Turn[] = filler(20, 24).map((t,i) => ({...t,answer:'See [E1]',citations:[
    {id:'E1',kind:'document',versionId:'v',text:String(i).padEnd(500,'!')},
  ]}));
  const reading: Reading = {source:{id:'s',versionId:'v',kind:'web',url:'https://example.org',title:'T'},
    annotations:[],insights:[],turns,note:null,noteRevision:0};
  const c = prepareContext({archive:()=>'Current evidence'} as unknown as Store, reading, {id:'q',question:'Why?'});
  assert.equal(c.history.length,20);
  assert.equal(c.history.at(-1)?.answer,'See [E4]');
  assert.equal(c.history[0]?.answer.trim(),'See');
  assert.equal(c.citations[3]?.text,turns[19]!.citations[0]!.text);
  assert.equal(c.citations.at(-1)?.text,'Current evidence');
});

test('the stored cursor respects subject, source, session, correction, and retry boundaries', t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-memory-'));
  const store = openStore(dir.path);
  t.after(() => {store.db.close(); dir.remove();});
  const { id } = store.capture({ url:'https://example.org',title:'Test',markdown:'Sample' });
  const sessionId = store.createChatSession(id);
  const save = (question:string,answer:string,session=sessionId,selection:Anchor|null=null) =>
    store.saveTurn(id,{id:randomUUID(),question,answer,sessionId:session,selection,citations:[]});
  save('Zephyr calibration interval','Old private topic');
  save('Explain','Subject boundary',sessionId,code);
  save('Zephyr calibration interval','Every 23 ms [W2]');
  for (const turn of filler(30, 980)) save(turn.question,turn.answer);
  save('Zephyr calibration interval','Unrelated session',store.createChatSession(id));
  const input = {id:randomUUID(),question:'What was the Zephyr calibration interval?',sessionId,includeDocument:false};
  const inspect = (q:Question) => prepareContext(store,store.readingForQuestion(id,q),q);
  const before = inspect(input);
  assert.deepEqual(before.earlierExcerpts,[{turnsBack:31,question:'Zephyr calibration interval',answer:'Every 23 ms'}]);
  assert.deepEqual(before,prepareContext(store,store.reading(id),input));
  const recent = store.readingForQuestion(id,input);
  assert.equal(store.conversationReader(id,sessionId,recent.turns)(33),undefined);
  assert.equal(store.conversationReader(id,sessionId,recent.turns,'session')(33)?.answer,'Old private topic');
  assert.equal(conversationAccess({...input,selection:code}),undefined);
  assert.equal(conversationAccess({...input,selection:code,question:'Compare with the previous example'}),'session');
  assert.equal(conversationAccess({...input,selection:code,includeHistory:false}),undefined);
  assert.deepEqual([...store.historyBefore(id,randomUUID(),recent.turns[0]!.id)],[]);
  const target = save(input.question,'Target');
  save('Zephyr calibration interval','Future');
  assert.deepEqual(inspect({...input,replaceTurnId:target.id}).earlierExcerpts,before.earlierExcerpts);
  assert.doesNotMatch(JSON.stringify(inspect({...input,replaceTurnId:target.id})),/Future|Target|Unrelated session|Old private/);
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
  for (let i = 0; i < 90; i++) save(null, photo);
  const input = { id: randomUUID(), question: 'Why?', sessionId, includeDocument: false };
  const recent = store.readingForQuestion(id, input);
  assert.ok(recent.turns.length > 6 && recent.turns.length < 90);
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
