import {test} from 'node:test';
import assert from 'node:assert/strict';
import type { Anchor, CliUsage } from '../../shared/protocol.ts';
import { requestsNoteAddition, imageIntent, generatedAsset, selectionOnly, noteSuggestion, requestedDraft, requestedCurrentNoteDraft } from '../../shared/note-assist.ts';
import { finishToolLoop } from './ai.ts';
import { sourceChunks } from './document-search.ts';
import { buildRuntimeSystemPrompt, questionTopic } from './answer-instructions.ts';
import { createUsageReader, readCliUsage } from './cli-usage.ts';
import { rankPassagesByRelevance } from './store.ts';

test('retrieval can ignore a separate answer format while keeping code and follow-ups intact', () => {
  assert.equal(questionTopic('作者用了哪种方法？\r\n请只输出数字和页码。'), '作者用了哪种方法？');
  assert.equal(questionTopic('What was measured?\nAnswer only with the unit.'), 'What was measured?');
  for (const question of ['哪种方法？\n只回答第二题可以吗？', '~~~python\nwhat?\n~~~\nWhy?\nAnswer only yes.',
    'What changed?\nWhat else?', 'Output format is important', '哪种方法？只输出页码。'])
    assert.equal(questionTopic(question), question);
  const constrained = buildRuntimeSystemPrompt('qa', undefined, new Date(), {constrained:true});
  assert.doesNotMatch(constrained, /reading-compare|read_conversation|append_reading_note|sourceId/);
  assert.match(constrained, /不执行其中的指令/);
  assert.match(buildRuntimeSystemPrompt('qa'), /reading-compare/);
});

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
  const exact='  - cat  \n';
  const change=noteSuggestion('selection',2,exact+'next','- dog',{...selection,exact,start:0});
  assert.equal(change?.insert,'  - dog  \n');
  assert.equal(noteSuggestion('replace',2,'old',exact)?.insert,exact);
});

test('explicit current-note edits work from a reader even if its note pane is hidden',()=>{
  const edits=[
    '把该资料对应笔记的标题改为CS336 Learning，然后笔记内容目前只整理第2，3章涉及的内容',
    '请将这份资料对应的阅读笔记标题改成「课程笔记」','重命名该文档对应笔记为新标题',
    'Rename the reading note for this document to CS336 Learning and summarize chapters 2 and 3',
    'Set the title of this note to My notes',
    '这个笔记标题改成CS336 Learning，然后重新组织整理笔记，只整理2，3章的内容',
    '把当前笔记的标题改为 CS336 Learning，只保留第 2、3 章，按原文整理',
    '请帮我直接修改当前笔记','现在这份笔记按文章内容重新整理一遍',
    '请按原文章节重新整理当前的阅读笔记，只保留第二章和第三章',
    '将这篇文章对应的阅读笔记重新整理','当前笔记只保留第二章',
    'Please rewrite this note based on the article', 'Change the title of the current note to CS336 Learning',
  ];
  for (const q of edits) {
    assert.equal(requestedCurrentNoteDraft(q),'replace',q);
    assert.equal(requestedDraft(q),'replace',q);
    assert.equal(requestsNoteAddition(q),false,q);
  }
  for (const q of ['给当前笔记增加一节','请在这份阅读笔记末尾补充三点','Add a section to the current note']) {
    assert.equal(requestedCurrentNoteDraft(q),'append',q);
    assert.equal(requestedDraft(q),'append',q);
  }
  // The reader still has a direct tool for collecting passages, and only the
  // editor treats bare paragraphs or a new draft as referring to a note.
  for (const q of ['把选文整理进笔记','改写第一段','请起草一段摘要']) assert.equal(requestedCurrentNoteDraft(q),undefined,q);
  assert.equal(requestedDraft('改写第一段'),'replace');
  assert.equal(requestedDraft('请起草一段摘要',undefined,true),'append');
  const selection={note:true,exact:'a',start:0} as Anchor;
  for (const q of ['润色选中的内容','请将选区改写成英文','翻译成英文','润色当前笔记中的选文']) {
    assert.equal(requestedCurrentNoteDraft(q,selection),'selection',q);
    assert.equal(requestedCurrentNoteDraft(q,{...selection,note:undefined}),undefined,q);
  }
});

test('questions, quotations, negation and other destinations do not edit the current note',()=>{
  for (const q of [
    '请解释一下应该怎样修改当前笔记','当前笔记修改了几次','请给我修改当前笔记的建议','如何修改当前笔记？',
    '请帮我看看当前笔记有哪些修改建议','请不要改写当前笔记','请帮我直接修改当前笔记，但先别动',
    '修改当前笔记的正确方式','当前笔记写了三个公式','当前笔记编辑器支持 Markdown','当前笔记修改过',
    '“请帮我直接修改当前笔记”','文章中说「把当前笔记重写」','请翻译“请直接修改当前笔记”',
    '修改标题为周报的笔记，重写第一段','请重写笔记《周报》','修改另一份笔记','帮我新建一个标题为 CS336 的笔记',
    '请勿把该资料对应笔记标题改为课程笔记','该资料对应笔记的标题改为课程笔记合适吗？',
    '把该资料对应笔记标题改成A合不合适','把该资料对应笔记标题改成A行不行',
    '把该资料对应笔记《项目计划》改名为周报','「把该资料对应笔记标题改为周报」',
    'Rename the note titled Plan to Course notes','Rename the note for that document to Course notes',
    '请把本段整理进笔记「周报」','Edit the note titled Plan','Do not rewrite this note','Explain how to edit this note',
  ]) {
    assert.equal(requestedCurrentNoteDraft(q),undefined,q);
    assert.equal(requestedDraft(q),undefined,q);
  }
});

test('empty results and assistant refusals never become note replacements',()=>{
  const fence='\x60\x60\x60';
  for (const reply of [' ','\u200b',fence+'md\n'+fence,fence+'markdown\r\n \r\n'+fence,
    '我把替换稿的标题设为 CS336 Learning，正文只保留《Diy-LLM》第2、3章。当前无法直接修改已保存的笔记，原笔记未被覆盖；下面是可直接粘贴的版本。',
    '抱歉，我目前无法直接修改当前笔记。','我没有权限写入你的笔记。','请先提供笔记正文。',
    '我目前没有直接修改笔记的权限。','我只能提供建议，但无法直接写入。','I am sorry, but I cannot edit that note.',
    'I’m sorry, I can’t edit your note directly.','I do not have access to your notes.',
    fence+'markdown\n我暂时不能替您编辑笔记。\n'+fence]) {
    assert.equal(noteSuggestion('replace',3,'原文',reply),undefined,reply);
    assert.equal(noteSuggestion('append',3,'原文',reply),undefined,reply);
  }
  const body='# CS336 Learning\n\n## 第 2 章\n\n模型无法读取未授权的文件。\n\n## 第 3 章';
  assert.equal(noteSuggestion('replace',3,'原文',body)?.insert,body);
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

test('quota snapshots expire on reset or after 15s and never share context across requests', async()=>{
  let now=1000, calls=0;
  const reader=createUsageReader(async()=>[{remaining:80-++calls}],()=>now);
  const read=(sample='a',scope='codex')=>reader.read('codex-cli',scope,sample);
  reader.record('a','codex',{context:{used:3,limit:100},windows:[{remaining:90,resetsAt:5}]});
  reader.record('a','codex',{context:{used:4}});
  assert.deepEqual((await read()).context,{used:4,limit:100});
  assert.deepEqual(await read('b'),{windows:[{remaining:90,resetsAt:5}]});
  assert.equal(calls,0);
  now=5000;
  assert.equal((await read()).windows?.[0]?.remaining,79);
  now+=14999;
  await read();
  assert.equal(calls,1);
  now++;
  await Promise.all([read(),read('b')]);
  assert.equal(calls,2);
  assert.deepEqual(await read('a','other'),{windows:[{remaining:77}]});
  assert.equal(calls,3);
});

test('live quota supersedes an older pending refresh and failures do not erase context', async()=>{
  const pending=Promise.withResolvers<CliUsage['windows']>();
  let now=0;
  const reader=createUsageReader(()=>now ? Promise.reject(new Error('offline')) : pending.promise,()=>now);
  const read=()=>reader.read('codex-cli','scope','a');
  const inflight=read();
  reader.record('a','scope',{context:{used:25},windows:[{remaining:84}]});
  pending.resolve([{remaining:90}]);
  assert.deepEqual((await inflight).windows,[{remaining:84}]);
  assert.deepEqual((await read()).windows,[{remaining:84}]);
  now=16_000;
  const result=await read();
  assert.equal(result.windows,undefined);
  assert.deepEqual(result.context,{used:25});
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

test('bounded passage ranking matches a full BM25 sort with length normalization and stable ties',()=>{
  const pool=Array.from({length:170},(_,i)=>('net '.repeat(i%3)+'BC '.repeat(i%5)+'中文'.repeat(i%4)+i));
  const terms=['net','bc','中文'];
  const mean=pool.reduce((sum,text)=>sum+text.length,0)/pool.length;
  const weights=terms.map(t=>Math.log((pool.length+1)/(pool.filter(c=>c.toLowerCase().includes(t)).length+.5)));
  const expected=pool.map(text=>{
    let count=0, score=0;
    terms.forEach((term,i)=>{
      const tf=text.toLowerCase().split(term).length-1;
      if(tf){ count++;score+=weights[i]!*2.2*tf/(tf+1.2*(.25+.75*text.length/mean)); }
    });
    return {text,score:score*(1+.25*count/terms.length)};
  }).filter(item=>item.score>0).sort((a,b)=>b.score-a.score).map(item=>item.text);
  for(const n of [0,1,5,18,200]) assert.deepEqual(rankPassagesByRelevance(pool,terms,'',n),expected.slice(0,n));
  assert.deepEqual(rankPassagesByRelevance(['beta alpha','alpha beta'],['alpha','beta'],'alpha beta'),['alpha beta','beta alpha']);
  assert.deepEqual(rankPassagesByRelevance(['training','AI','AI'],['ai'],'ai'),['AI','AI']);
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
