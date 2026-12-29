import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageAttachmentAnchor, type Reading, type Turn } from '../../shared/protocol.ts';
import { noteDialogue } from './note-dialogue.ts';

const reading = (turns: Turn[]): Reading => ({
  source: { id: 'a', versionId: 'v1', url: 'https://example.org', kind: 'web', title: '缓存预热的延迟与成本' },
  turns, annotations: [], insights: [], note: null, noteRevision: 0,
});
const turn = (question: string, id = 't1'): Turn => ({
  id, question, answer: '首次计算提前完成，减小读取耗时。[E5]', citations: [
    { id: 'E5', kind: 'document', text: '预热在首次读取之前计算结果。', versionId: 'v1' },
  ],
});

test('note dialogue preserves unclassified exchange windows within the session and excludes noise', () => {
  const start = turn('文中的缓存预热有什么作用？');
  const follow = { ...turn('那为什么呢？', 't2'), citations: [] };
  const conversation = [start, follow, turn('谢谢！', 't3'), turn('不要记录这个问题，缓存的成本呢？', 't6')];
  const result = noteDialogue(reading(conversation), '', []);
  assert.deepEqual(result.map(m => m.dialogue), [{group:1, adjacent:false}, {group:1, adjacent:true}]);
  assert.equal(result[1]!.comment, follow.question);
  assert.deepEqual(result[1]!.references, []);
  assert.equal(noteDialogue(reading([start, { ...follow, sessionId: 'another' }]), '', []).length, 1);
  const changed = noteDialogue(reading([start, { ...follow, question: '为什么西瓜是红色的？' }]), '', []);
  assert.equal(changed[1]?.comment, '为什么西瓜是红色的？');
  assert.deepEqual(changed[1]?.references, []);
  assert.equal(noteDialogue(reading([start, follow, { ...follow, id: 't3' }]), '', []).length, 2);
});

test('note dialogue excludes saved material, old versions, other documents and failed responses', () => {
  const question = turn('缓存与预热的区别是什么？');
  const doc = reading([question]);
  assert.equal(noteDialogue(doc, '', [ { id: 'm', kind: 'answer', text: '摘选', answerVersion: { turnId: 't1' } } ]).length, 0);
  assert.equal(noteDialogue({ ...doc, insights: [{ id: 'm', turnId: 't1', text: '已收录' }] }, '', []).length, 0);
  for (const patch of [{ versionId: 'old' }, { sourceId: 'b' }, { kind: 'web' as const }]) {
    const old = { ...question, citations: [{ ...question.citations[0]!, ...patch }] };
    assert.equal(noteDialogue(reading([old]), '', []).length, 0);
  }
  assert.equal(noteDialogue(reading([{...question, answer: '我无法访问这些文件，请稍后再问。'}]), '', []).length, 0);
});

test('note dialogue keeps the latest correction, bounds the input and separates material from instructions', () => {
  const turns = Array.from({length:18}, (_, i) => ({ ...turn('缓存方案 ' + i + ' 的区别有哪些？', String(i)),
    answer: '解释'.repeat(1500), thinking: 'not shared' }));
  turns.push({ ...turn('文中缓存预热的结论有什么局限？', 'last'), thinking: 'not shared' });
  const items = noteDialogue(reading(turns), '', []);
  assert.ok(items.length > 0 && items.length <= 5);
  assert.match(items.at(-1)!.comment!, /局限/);
  assert.ok(items.every(m => m.text.length <= 1200));
  assert.doesNotMatch(JSON.stringify(items), /not shared|\[E5\]/);
});

test('note dialogue diversifies repeated questions and respects interleaved chat boundaries', () => {
  const first = turn('如何测量实验噪声和吞吐指标？', 'one');
  const other = { ...turn('缓存预热怎样启动？', 'two'), sessionId:'other' };
  const reply = { ...turn('如果数据完全反过来，我先前那个判断还能成立么', 'three'), citations: [] };
  const items = noteDialogue(reading([first, other, reply]), '', []);
  assert.deepEqual(items.map(m => m.dialogue?.group), [1,2,1]);
  const repeated = Array.from({length:15}, (_,i)=>turn('缓存预热怎样启动？'+'！'.repeat(i), 'r'+i));
  const diverse = noteDialogue(reading([first,...repeated]),'',[]);
  assert.deepEqual(diverse.map(m=>m.comment),[first.question,repeated.at(-1)!.question]);
});

test('identical requests about different figures retain their own cited image and passage', () => {
  function figure(id: string): Turn {
    const question = turn('这个图呢，讲解一下', id);
    const anchor = imageAttachmentAnchor(id.repeat(64) + '.png', '截图');
    return { ...question, selection: anchor, citations: [
      ...question.citations,
      { id: 'E6', kind: 'document', text: '更多背景', versionId: 'v1' },
      { id: 'E7', kind: 'selection', text: anchor.exact, versionId: 'v1', anchor },
    ] };
  }
  const a = figure('a'), b = figure('b');
  const repeated = { ...a, id: 'again', answer: '再说明一次。[E7]' };
  const items = noteDialogue(reading([a, b, repeated]), '', []);
  assert.deepEqual(items.map(m => m.references?.[0]?.anchor?.imageAsset), [b.selection?.imageAsset, a.selection?.imageAsset]);
  assert.ok(items.every(m => m.references?.[1]?.text === a.citations[0]?.text));

  const oldImage = { ...a.citations[2]!, versionId: 'old' };
  const mixed = { ...a, citations: [oldImage, a.citations[0]!] };
  assert.ok(!JSON.stringify(noteDialogue(reading([mixed]), '', [])).includes(a.selection!.imageAsset!));
  const privateSelection = { ...a.selection!, additional: [{ ...b.selection!, note: true as const }] };
  assert.deepEqual(noteDialogue(reading([{ ...a, selection: privateSelection }]), '', []), []);
});
