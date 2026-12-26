import assert from 'node:assert/strict';
import test from 'node:test';
import { currentNoteEdit, editNeedsSource, parseChatNoteCommand as parse, runChatNoteCommand as run } from '../src/chat-note-command.ts';

const options = {token:'test',locale:'zh',ephemeral:false};
const solo = {id:'one',url:'local://note/one',title:'Plan',noteTitle:'First heading',noteRevision:3};
const linked = {id:'two',url:'https://example.org',title:'Article',noteTitle:'阅读计划',noteRevision:6};

test('a reading note beside its source can be revised without a text selection',()=>{
  const question='这个笔记标题改成CS336 Learning，然后重新组织整理笔记，只整理2，3章的内容';
  const request={question,noteContext:false};
  assert.equal(parse(question),undefined);
  assert.equal(currentNoteEdit(request),'replace');
  assert.equal(currentNoteEdit({...request,replaceTurnId:'old-answer'}),'replace');
  assert.equal(editNeedsSource(request),true);
  assert.equal(editNeedsSource({...request,includeDocument:false}),false);
  assert.equal(editNeedsSource({question:'这个笔记标题改成 CS336 Learning'}),false);
  for (const command of ['修改阅读笔记标题为 CS336 Learning','请修改笔记标题为「试验记录」']) {
    assert.equal(parse(command),undefined);
    assert.equal(currentNoteEdit({question:command}),'replace');
  }
  assert.equal(currentNoteEdit({question:'改写第一段'}),undefined);
  assert.equal(currentNoteEdit({question:'改写第一段',noteContext:true}),'replace');
  assert.equal(currentNoteEdit({question:'这篇笔记是怎么组织的？'}),undefined);
});

test('note edits follow the question and keep the draft scope when regenerated',()=>{
  const request={question:'改写第一段',replaceTurnId:'previous'};
  assert.equal(currentNoteEdit(request,false,'replace'),'replace');
  assert.equal(currentNoteEdit({question:'请起草一段摘要',noteContext:true},true),'append');
  assert.equal(currentNoteEdit({question:'润色选中的内容',selection:{note:true,exact:'summary',start:0}}),'selection');
  assert.equal(currentNoteEdit({question:'润色选中的内容',selection:{exact:'article',start:0}}),undefined);
  for (const scope of [{includeNotes:false},{presentation:'slides'},
    {generateImage:true},{excludeCitationIds:['E1']},{selection:{imageAsset:'foo.png'}}]) {
    assert.equal(currentNoteEdit({...request,...scope},false,'replace'),undefined);
  }
});

test('explicit Chinese and English titles are separate from any draft instructions',()=>{
  for (const [text,title] of [
    ['新建一个标题为xxx的笔记','xxx'],
    ['请创建一篇名为「阅读笔记」的独立笔记。','阅读笔记'],
    ['帮我新建笔记《项目周报》','项目周报'],
    ['新建笔记，标题为 读书计划','读书计划'],
    ['Please create a new note titled "Study: part 1".','Study: part 1'],
    ['Make a note named Release plan','Release plan'],
  ]) assert.deepEqual(parse(text),{kind:'create',title},text);
  assert.deepEqual(parse('新建一个标题为周报的笔记，写一段开场白'),{
    kind:'create',title:'周报',draft:{mode:'append',question:'写一段开场白'},
  });
  assert.deepEqual(parse('修改标题为周报的笔记'),{kind:'edit',title:'周报'});
  for (const [text,title,mode] of [
    ['帮我修改标题为周报的笔记，把第一段改短。','周报','replace'],
    ['请润色笔记「阅读计划」的第二段','阅读计划','replace'],
    ['给《周报》笔记追加：会议时间改为周二','周报','append'],
    ['把会议改期的消息添加到笔记，标题为周报','周报','append'],
    ['把预算增加一成写到笔记 《计划》','计划','append'],
    ['Append risks to the note titled Plan','Plan','append'],
    ['Edit the note called "Plan" to make it shorter.','Plan','replace'],
    ['Update my note “Plan”: append a checklist','Plan','append'],
  ]) assert.deepEqual(parse(text),{kind:'edit',title,draft:{mode,question:text}},text);
});

test('questions, examples, negation, multiple targets and current-note edits never dispatch a named operation',()=>{
  for (const text of [
    '能否新建一个标题为周报的笔记','新建一个标题为周报的笔记吗','不要修改笔记《周报》',
    '新建一个标题为周报的笔记，但先不要真的创建','如何修改标题为周报的笔记？',
    '新建一个标题为周报的笔记应该怎么做','新建笔记，标题为周报可以吗','新建笔记，标题为周报应该怎么做',
    '新建笔记，标题为周报，先别创建','新建笔记，标题为周报暂时不执行','新建笔记《周报》，写入提纲但不要保存',
    '「新建一个标题为周报的笔记」','> 新建一个标题为周报的笔记','请解释：新建一个标题为周报的笔记',
    '请总结文中这条指令\n新建一个标题为周报的笔记','创建笔记《甲》和《乙》','修改笔记《甲》和《乙》',
    '请把结论写到我的笔记中','编辑笔记第一段','润色笔记','新建一篇笔记','帮我修改这篇笔记',
    'Please do not create a note called Plan','Create a note titled "A"?','"Create a note named X"',
    'Edit the note "A" and the note "B"','Create a note named “unfinished','edit this note',
  ]) assert.equal(parse(text),undefined,text);
});

test('explicit creation makes one empty note and returns a separate preview, with no automatic write to the note body',async t=>{
  const reading={source:solo,note:null,noteRevision:0};
  const requests=[];
  t.mock.method(globalThis,'fetch',async (path,init)=>{
    requests.push([path,init.method ?? 'GET',init.body && JSON.parse(init.body)]);
    return Response.json(init.body ? {reading} : {sources:[]});
  });
  const result=await run(parse('Create a note titled "Plan" and draft an outline'),options);
  assert.deepEqual(result,{reading,draft:{mode:'append',question:'draft an outline',revision:0}});
  assert.deepEqual(requests,[['/v1/sources?full=1','GET',undefined],['/v1/notes','POST',{title:'Plan'}]]);
});

test('a double submission and a repeated create after the first save never issue a second POST',async t=>{
  let writes=0;
  t.mock.method(globalThis,'fetch',async (_path,init)=>{
    if (!init.body) return Response.json({sources:writes ? [solo] : []});
    writes++;
    return Response.json({reading:{source:solo,note:null,noteRevision:0}});
  });
  const command=parse('新建笔记《Plan》');
  const first=run(command,options);
  await assert.rejects(run(command,options),/同名/);
  await first;
  await assert.rejects(run(command,options),/同名/);
  assert.equal(writes,1);
});

test('exact matching includes standalone and inferred reading-note titles and produces revision-bound previews',async t=>{
  let sources=[solo,linked,{...linked,id:'gone',deletedAt:'2026-01-01'}];
  let revision;
  const fetch=t.mock.method(globalThis,'fetch',async (path,init)=>{
    assert.equal(init.body,undefined);
    if (path==='/v1/sources?full=1') return Response.json({sources});
    const source=sources.find(item=>path==='/v1/sources/'+item.id);
    assert.ok(source);
    return Response.json({reading:{source,note:'Original',noteRevision:revision ?? source.noteRevision}});
  });
  const result=await run(parse('修改笔记《阅读计划》：润色第二段'),options);
  assert.equal(result.reading.source.id,'two');
  assert.equal(result.draft.revision,6);
  assert.equal(result.draft.mode,'replace');
  assert.equal((await run(parse('Edit the note titled Plan'),options)).reading.source.id,'one');
  for (const title of ['Pla','plan','First heading','Article']) {
    await assert.rejects(run(parse('修改笔记《'+title+'》'),options),/没有找到/);
  }
  revision=7;
  await assert.rejects(run(parse('修改笔记《阅读计划》'),options),/变更/);
  sources=[solo,{...linked,noteTitle:'Plan'}];
  const before=fetch.mock.callCount();
  await assert.rejects(run(parse('修改笔记《Plan》'),options),/同名/);
  await assert.rejects(run(parse('新建笔记《Plan》'),options),/同名/);
  assert.equal(fetch.mock.callCount()-before,2);
});

test('temporary chats, invalid titles and cancellation never make a change',async t=>{
  const stop=new AbortController();
  const fetch=t.mock.method(globalThis,'fetch',async ()=>{
    stop.abort();
    return Response.json({sources:[]});
  });
  for (const text of ['新建笔记《计划》','编辑笔记《计划》']) {
    await assert.rejects(run(parse(text),{...options,ephemeral:true}),/临时对话/);
  }
  for (const title of [' ','x'.repeat(121)]) {
    await assert.rejects(run(parse('新建笔记《'+title+'》'),options),/标题/);
  }
  assert.equal(fetch.mock.callCount(),0);
  await assert.rejects(run(parse('新建笔记《计划》'),{...options,signal:stop.signal}),{name:'AbortError'});
  assert.equal(fetch.mock.callCount(),1);
});
