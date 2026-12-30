import { addAttachment, attachments, hasChatContent, packAttachments, temporaryHistory } from '../../../shared/chat-attachments.ts';
import { selectionOnly } from '../../../shared/note-assist.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverSelection } from '../../extension/lib/selection-delivery.ts';
import { createPanelDrafts } from '../../extension/lib/panel-drafts.ts';
import { chatModelOptions } from '../../../shared/chat-model.ts';
import { firstVisibleTurn, questionIndex } from '../../../shared/chat-navigation.ts';
import { CLI_DEFAULT_MODEL_LABELS } from '../../../shared/protocol.ts';

test('temporary history marks selections without sending earlier attachments or cutting off comparison turns', () => {
  const turns = [
    { id: 'a', question: '讲解一下', answer: '剪枝', selection: { exact: '旧图', imageAsset: 'old.png' } },
    { id: 'b', question: '讲解一下', answer: '转置', selection: { exact: 'x.transpose(0, 1)', additional: [{ imageAsset: 'data.png' }] } },
    { id: 'c', question: '为什么？', answer: '原因', selection: null, citations: [{ text: '引用' }] },
  ];
  const history = [
    { question: '讲解一下', answer: '剪枝', hasSelection: true },
    { question: '讲解一下', answer: '转置', hasSelection: true },
    { question: '为什么？', answer: '原因' },
  ];
  assert.deepEqual(temporaryHistory(turns), history);
  assert.deepEqual(temporaryHistory(turns, 'b'), history.slice(0, 1));
  assert.deepEqual(temporaryHistory(turns, 'a'), []);
});

test('regeneration uses a bounded text tail before the target without a fixed exchange count', () => {
  const turns = Array.from({ length: 12 }, (_, i) => ({ id: String(i), question: 'q'.repeat(510), answer: i + 'a'.repeat(1300) }));
  const context = temporaryHistory(turns, '8');
  assert.deepEqual(context.map(t => t.answer[0]), ['0', '1', '2', '3', '4', '5', '6', '7']);
  const long = temporaryHistory(Array(100).fill(turns[0]));
  assert.ok(long.length > context.length && long.length < 100);
  assert.ok(long.reduce((n,t) => n + t.answer.length + t.question.length, 0) <= 24_000);
  assert.ok(context.every(t => t.question.length === 500 && t.answer.length === 1200));
  assert.deepEqual(temporaryHistory(turns, 'missing'), temporaryHistory(turns));
});

test('panel keeps saved drafts separate, including attachments and edits in temporary chat', () => {
  const drafts = createPanelDrafts();
  const first = { question: 'A', selection: { exact: 'first', imageAsset: 'first.png' } };
  const second = { question: 'B', selection: { exact: 'second' } };
  const temporary = { question: 'private', selection: { exact: 'local', imageAsset: 'temp.png' } };
  assert.equal(drafts.switchTo('source:a', first), undefined, 'keep selections arriving before the page loads');
  assert.equal(drafts.switchTo('source:a', first), undefined, 'a refresh keeps the draft');
  assert.deepEqual(drafts.switchTo('source:b', first), { question: '' });
  assert.equal(drafts.parked.get('source:a'), first);
  assert.equal(drafts.switchTo('temporary', second), second);
  assert.equal(drafts.switchTo('source:b', temporary), second);
  assert.equal(drafts.switchTo('source:a', second), first);
  assert.equal(drafts.switchTo('temporary', first), temporary);
  assert.ok(drafts.retainSaved(new Set(['source:a'])));
  assert.deepEqual([...drafts.parked.keys()], ['source:a']);
  assert.deepEqual(drafts.switchTo('source:b', temporary), { question: '' });
});

test('a stopped or failed panel reply can restore its question and attachment only to its own empty composer', () => {
  const drafts = createPanelDrafts();
  drafts.switchTo('source:a', { question: '' });
  assert.equal(drafts.canRestore('source:a', '', false), true);
  assert.equal(drafts.canRestore('source:a', 'new question', false), false);
  assert.equal(drafts.canRestore('source:a', '', true), false, 'an image may still be decoding');
  drafts.switchTo('source:b', { question: '' });
  assert.equal(drafts.canRestore('source:a', '', false), false);
});

test('question navigation keeps one marker per turn across streaming, edits and deletion', () => {
  const turns = [
    {id: 'a', question: 'First', answer: 'Original reply'},
    {id: 'b', question: 'Second', answer: 'Another reply'},
  ];
  assert.equal(questionIndex([]).length, 0);
  assert.equal(questionIndex(turns.slice(0, 1)).length, 1);
  const live = questionIndex(turns, '');
  assert.equal(live.length, 3, 'image-only questions also have a marker');
  assert.equal(live[2].live, true);
  const edited = questionIndex(turns, 'Edited', 'a');
  assert.deepEqual(edited.map(t => [t.key, t.question, t.live]), [['a', 'Edited', true], ['b', 'Second', false]]);
  assert.equal(edited[0].answer, '');
  assert.equal(questionIndex(turns, '', 'a')[0].question, 'First');
  assert.equal(questionIndex(turns.slice(1))[0].key, 'b');
  assert.equal(questionIndex(turns)[0].answer, 'Original reply');
});

test('question navigation finds a visible row without measuring every long chat answer', () => {
  let reads = 0;
  const rows = Array.from({length: 1024}, (_, i) => ({
    getBoundingClientRect() { reads++; return {bottom: i * 200 + 180}; },
  }));
  assert.equal(firstVisibleTurn(rows, 800 * 200 + 179), 800);
  assert.ok(reads <= 11);
  assert.equal(firstVisibleTurn(rows, 800 * 200 + 180), 801);
  assert.equal(firstVisibleTurn(rows, -20), 0);
  assert.equal(firstVisibleTurn(rows, 1024 * 200), 1024);
  assert.equal(firstVisibleTurn([], 0), 0);
});

test('a selection can wake a sleeping worker, but explicit errors are never resubmitted', async () => {
  let count = 0;
  await deliverSelection(async () => {
    if (++count === 1) throw Error('Could not establish connection. Receiving end does not exist.');
    return {ok:true, data:{}};
  });
  assert.equal(count, 2);
  count = 0;
  await assert.rejects(deliverSelection(async () => {
    count++;
    return {ok:false, message:'网页地址已变化'};
  }), /网页地址已变化/);
  assert.equal(count, 1);
  await assert.rejects(deliverSelection(async () => { throw Error('Extension context invalidated.'); }), /刷新网页/);
});

test('desktop and panel use model-specific reasoning levels without sending a CLI placeholder', () => {
  const model = CLI_DEFAULT_MODEL_LABELS['codex-cli'];
  const status = { aiProtocol:'codex-cli', aiModel:model, aiModelCapabilities:{reasoningEfforts:['high']},
    aiFavoriteModels:[{id:'other',capabilities:{reasoningEfforts:['low']}}] };
  assert.deepEqual(chatModelOptions(status, model, 'high'), {requestModel:'',requestEffort:'high',effortLevels:['high']});
  assert.deepEqual(chatModelOptions(status, 'other', 'high'), {requestModel:'other',requestEffort:'auto',effortLevels:['low']});
  assert.equal(chatModelOptions({aiProtocol:'openai'}, 'text-only', 'high').effortLevels, undefined);
});

test('mixed drafts preserve order and independent locations, promote a new first item, and cap attachments', () => {
  const first = { exact: 'word', page: 1, start: 4, pageHash: '0'.repeat(16), prefix: '', suffix: '' };
  const second = { ...first, page: 2 };
  const picture = { ...first, imageAsset: 'a'.repeat(64) + '.png' };
  let draft = addAttachment(undefined, first);
  assert.equal(draft, first);
  assert.equal(selectionOnly({question:'翻译', selection:draft}), true);
  draft = addAttachment(addAttachment(draft, picture), second);
  assert.deepEqual(attachments(draft), [first, picture, second]);
  assert.equal(selectionOnly({question:'翻译', selection:draft}), false);
  assert.ok(hasChatContent('', draft));
  assert.ok(hasChatContent(' ', first));
  assert.ok(hasChatContent('', picture));
  assert.ok(hasChatContent('你好'));
  assert.equal(hasChatContent('  '), false);
  assert.equal(hasChatContent('', {...first, exact:'  '}), false);
  assert.equal(questionIndex([{id: 'excerpt', question: '', selection: first, answer: 'OK'}])[0].question, first.exact);
  assert.equal(addAttachment(draft, {...picture, exact:'image'}), draft);
  const remaining = packAttachments(attachments(draft).slice(1));
  assert.deepEqual(attachments(remaining), [picture, second]);
  assert.deepEqual(packAttachments([second]), second);
  assert.equal(packAttachments([]), undefined);
  for (const c of 'bcd') draft = addAttachment(draft, {...picture, imageAsset:c.repeat(64)+'.png'});
  assert.throws(() => addAttachment(draft, {...picture, imageAsset:'e'.repeat(64)+'.png'}), /4/);
  for (const page of [3,4]) draft = addAttachment(draft, {...first, page});
  assert.throws(() => addAttachment(draft, {...first, page:5}), /8/);
  assert.equal(attachments(draft).length, 8);
});
