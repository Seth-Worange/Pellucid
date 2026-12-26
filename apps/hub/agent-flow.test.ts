import {test} from 'node:test';
import assert from 'node:assert/strict';
import type { Anchor, CliUsage } from '../../shared/protocol.ts';
import { requestsNoteAddition, imageIntent, generatedAsset, selectionOnly, noteSuggestion, requestedDraft } from '../../shared/note-assist.ts';
import { finishToolLoop, sourceChunks } from './ai.ts';
import { readCliUsage } from './cli-usage.ts';
import { rankPassagesByRelevance } from './store.ts';

test('draft mode requires a request and exact selection before applying edits',()=>{
  assert.equal(requestedDraft('帮我这个新建的笔记，写一点简短的test内容'),'append');
  assert.equal(requestedDraft('please rewrite this note'),'replace');
  assert.equal(requestedDraft('不要修改笔记'),undefined);
  assert.equal(requestedDraft('如何修改这篇笔记？'),undefined);
  assert.equal(requestedDraft('笔记里写了什么'),undefined);
  assert.equal(requestedDraft('给我写一段测试',undefined,true),'append');
  const selection={note:true,start:2,exact:'cat'} as Anchor;
  assert.equal(requestedDraft('润色选中的内容',selection),'selection');
  assert.equal(noteSuggestion('selection',1,'a dog','test',selection),undefined);
  const edit=noteSuggestion('selection',1,'a cat','dog',selection)!;
  assert.equal(edit.before.slice(0,edit.from)+edit.insert+edit.before.slice(edit.to),'a dog');
  const fence='\x60\x60\x60';
  assert.equal(noteSuggestion('append',0,'',fence+'markdown\n# test\n'+fence)?.insert,'# test');
  assert.equal(noteSuggestion('append',2,'abc','def')?.insert,'\n\ndef');
});

test('CLI telemetry accepts reported windows only and ignores unknown counters',()=>{
  const usage:CliUsage={};
  const result={type:'result',num_turns:1,usage:{input_tokens:10,output_tokens:10,cache_read_input_tokens:20},
    modelUsage:{model:{contextWindow:100}}};
  const quota={type:'rate_limit_event',rate_limit_info:{utilization:.25}};
  readCliUsage({...quota,rate_limit_info:{utilization:35}},usage);
  readCliUsage({...result,num_turns:3},usage);
  readCliUsage({type:'final',usage:{total_tokens:700}},usage);
  assert.deepEqual(usage,{});
  readCliUsage(result,usage);
  readCliUsage(quota,usage);
  assert.deepEqual(usage,{context:{used:40,limit:100},windows:[{remaining:75}]});
  readCliUsage({type:'final',usage:{total_tokens:10,context_window:80}},usage);
  assert.equal(usage.context?.limit,80);
  const fallback:CliUsage={};
  readCliUsage({type:'turn.completed',usage:{input_tokens:88,cached_input_tokens:30,output_tokens:4}},fallback);
  assert.deepEqual(fallback,{turnInput:88});
  readCliUsage({type:'turn.completed',usage:{input_tokens:50,output_tokens:20,model_context_window:120}},fallback);
  assert.deepEqual(fallback,{context:{used:70,limit:120}});
});

test('simple transforms skip discovery, repeated native tool steps settle and retrieval reuses chunks',()=>{
  const q={id:'q',question:'请帮我翻译成英文',selection:{exact:'早上好'} as Anchor};
  assert.ok(selectionOnly(q));
  for(const extra of [{question:'结合上下文翻译'},{webSearch:true},{includeDocument:true},{includeNotes:true}])
    assert.ok(!selectionOnly({...q,...extra}));
  const read={toolName:'read_document_page',input:{startPage:2}};
  const first={toolCalls:[read]};
  assert.ok(!finishToolLoop([first]));
  assert.ok(finishToolLoop([first,first]));
  assert.ok(!finishToolLoop([first,{toolCalls:[read,{...read,input:{startPage:3}}]}]));
  assert.ok(finishToolLoop([{toolCalls:[{toolName:'append_reading_note',input:{}}]}]));
  const chunks=sourceChunks();
  assert.equal(chunks('one'),chunks('one'));
  assert.notEqual(chunks('one'),chunks('two'));
});

test('bounded passage ranking preserves term weighting, exact matches, stable ties and cutoffs',()=>{
  const pool=Array.from({length:170},(_,i)=>('a '.repeat(i%3)+'BC '.repeat(i%5)+'中文'.repeat(i%4)+i));
  const terms=['a','bc','中文'];
  const weights=terms.map(t=>Math.log(1+pool.length/(1+pool.filter(c=>c.toLowerCase().includes(t)).length))+.6);
  const expected=pool.map(text=>{
    let count=0, score=text.toLowerCase().replace(/\s/g,'').includes('abc') ? 8 : 0;
    terms.forEach((term,i)=>{
      const tf=text.toLowerCase().split(term).length-1;
      if(tf){ count++;score+=weights[i]!*(.6+tf/(tf+1.2)); }
    });
    return {text,score:score+count/terms.length*3};
  }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score).map(item=>item.text);
  for(const n of [0,1,5,18,200]) assert.deepEqual(rankPassagesByRelevance(pool,terms,'a bc',n),expected.slice(0,n));
});

test('image generation intent excludes questions about drawing and diagram requests',()=>{
  for (const input of ['请帮我画一只猫','生成一张橘猫的图片','请画一幅日出','draw a landscape','Create a new logo'])
    assert.ok(imageIntent(input),input);
  for (const input of ['请帮我画流程图','如何生成一张图片','请帮我画一张图的提示词','帮我写笔记','不要生成图片','Explain how to draw a cat','生成图片是什么意思？'])
    assert.ok(!imageIntent(input),input);
  assert.equal(generatedAsset('![Pellucid](assets/'+'a'.repeat(64)+'.png)'), 'a'.repeat(64)+'.png');
  assert.equal(generatedAsset('![Pellucid](assets/../../private.png)'),undefined);
});

test('explicit requests to organize a passage append, never replace a note or authorize a question', () => {
  for (const q of ['把本段添加到笔记，标题为周报', '把这一段写到笔记 《计划》', 'Append risks to the note titled Plan',
      '请把摘要添加到阅读笔记「未闭合', 'Please add a paragraph to my note called "Other"']) {
    assert.equal(requestsNoteAddition(q), false, q);
    assert.equal(requestedDraft(q), undefined, q);
  }
  for (const q of ['请把这部分精炼到笔记中','请把两种方法的区别整理进笔记','帮我把刚才回答的第二点整理进笔记里','把这一节整理进入笔记里面',
      '整理上一轮结论到我的阅读笔记中','将选区中的公式和注意事项补充到笔记','Please summarize the selected passage into my notes']) {
    assert.equal(requestsNoteAddition(q), true, q);
    assert.equal(requestedDraft(q), 'append', q);
  }
  for (const q of ['如何整理到笔记？','请不要把任何内容整理进笔记','能否把这段加入笔记','总结我的笔记','请把这部分写入笔记，但先不要保存','Please do not append this to my notes']) {
    assert.equal(requestsNoteAddition(q), false, q);
  }
});
