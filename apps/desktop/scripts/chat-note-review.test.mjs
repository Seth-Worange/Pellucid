import assert from 'node:assert/strict';
import test from 'node:test';
import { editedReview, planNote, reviewNote, reviewedBody, reviewStatus } from '../src/chat-note-review.ts';

const target={name:'旧笔记',title:'CS336 Learning',body:'# 旧笔记\n\n这一段不能丢。',revision:5};

test('restored previews only apply to their own conversation and active answer',()=>{
  const turn={id:'turn',sessionId:'first',answer:'## 第二章\n\n分词'};
  const draft=reviewNote(target,'replace',turn);
  const edited={...draft,edited:draft.insert+'\n\n我的补充'};
  assert.equal(editedReview(edited),true);
  assert.equal(editedReview({...draft,edited:''}),true);
  assert.equal(editedReview({...draft,edited:draft.insert}),false);
  assert.equal(reviewStatus(edited,[turn],'first'),'current');
  assert.equal(reviewStatus(edited,[turn],'second'),'missing');
  assert.equal(reviewStatus(edited,[turn]),'missing');
  assert.equal(reviewStatus(edited,[{...turn,sessionId:undefined}]),'current');
  assert.equal(reviewStatus(edited,[],'first'),'missing');
  const revised=[{...turn,answer:'不同版本'}];
  assert.equal(reviewStatus(draft,revised,'first'),'missing');
  assert.equal(reviewStatus(edited,revised,'first'),'stale');
  assert.equal(reviewedBody(edited,edited.edited),'# CS336 Learning\n\n## 第二章\n\n分词\n\n我的补充');
  assert.equal(reviewStatus(reviewNote(target,'replace'),[], 'first'),'current');
});

test('renaming alone needs no model reply and preserves the rest of the Markdown exactly',()=>{
  const request={question:'把该资料对应笔记的标题改为CS336 Learning'};
  assert.equal(planNote(request,false).titleOnly,true);
  assert.equal(planNote(request,false,false),undefined);
  for (const [body,next] of [
    ['\r\n# 原标题\r\n\r\n正文  \r\n','\r\n# CS336 Learning\r\n\r\n正文  \r\n'],
    ['## 一个小节\n\n保留','## 一个小节\n\n保留'],
    ['    # 代码','    # 代码'],
    ['',''],
  ]) {
    const review=reviewNote({...target,body},'replace');
    assert.equal(reviewedBody(review),next);
    assert.deepEqual(review.rename,{from:'旧笔记',to:'CS336 Learning'});
  }
  assert.equal(reviewNote({...target,title:'旧笔记'},'replace'),undefined);
  assert.equal(reviewNote({...target,title:'$& $1'},'replace').insert,'# $& $1\n\n这一段不能丢。');
});

test('a user can opt into drafting without changing destinations or attachment constraints',()=>{
  const input={question:'这篇笔记还有哪些地方能更清楚？'};
  assert.equal(planNote(input,false),undefined);
  assert.equal(planNote(input,false,true).mode,'replace');
  assert.equal(planNote({...input,selection:{note:true,exact:'这里'}},false,true).mode,'selection');
  for (const extra of [{generateImage:true},{selection:{imageAsset:'pic'}},{selection:{additional:[{}]}},
    {includeNotes:false},{question:'新建一个标题为《另一篇》的笔记'},{question:'添加到笔记《另一篇》'}]) {
    assert.equal(planNote({...input,...extra},false,true),undefined);
  }
});

test('a refusal or empty feedback never becomes note content, even with a valid rename',()=>{
  for (const answer of ['','我无法直接重命名或覆盖现有笔记。\n\n# 新稿','请先提供第 2 章正文。','I cannot update your saved note.']) {
    assert.equal(reviewNote(target,'replace',{id:'turn',answer}),undefined);
  }
  const unchanged=reviewNote(target,'replace',{id:'turn',answer:target.body});
  assert.equal(unchanged.titleOnly,true);
  assert.equal(unchanged.turnId,'turn');
  assert.equal(reviewedBody(unchanged),'# CS336 Learning\n\n这一段不能丢。');
  assert.equal(reviewNote(target,'replace',{id:'turn',answer:'## 分词\n新内容'}).insert,'# CS336 Learning\n\n## 分词\n新内容');
});

test('a manually adjusted selection or append cannot change the rest of the note or rename it',()=>{
  const selection={note:true,start:target.body.indexOf('不能丢'),exact:'不能丢'};
  const turn={answer:'保留',id:'new',selection};
  const review=reviewNote(target,'selection',turn);
  assert.equal(review.rename,undefined);
  assert.equal(reviewedBody(review,'应保留'),'# 旧笔记\n\n这一段应保留。');
  assert.equal(reviewNote(target,'selection',{...turn,selection:{...selection,start:0}}),undefined);
  const append=reviewNote(target,'append',turn);
  assert.equal(append.rename,undefined);
  assert.equal(reviewedBody(append),target.body+'\n\n保留');
});
