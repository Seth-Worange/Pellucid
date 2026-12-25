import assert from 'node:assert/strict';
import {test} from 'node:test';
import {modelFromConfig, type AgentTools, type AnswerChunk} from './ai.ts';

const base = {
  sourceId:'src',versionId:'ver',title:'Document',history:[],citations:[],imageAssets:[],hash:'test',
  toolScope:{web:false,notes:false,library:false,document:true},
};
const tools:AgentTools={
  searchDocument:async()=>[],readPageRange:async()=>[],getNotesAndAnnotations:async()=>({annotations:[],note:'',insightCount:0}),
  searchLibrary:async()=>[],searchWeb:async()=>[],fetchWebpage:async()=>null,
};
async function run(request:string, available:AgentTools, onResult?:(messages:string)=>void, toolScope=base.toolScope) {
  let turns=0;
  const answer=modelFromConfig({baseUrl:'http://localhost:9000/v1',model:'glm-5.3',fetchImpl:async(_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    if(payload.tools) return new Response('{"error":{"message":"tools not supported"}}',{status:400});
    const context=JSON.stringify(payload.messages);
    const tag=context.match(/<pellucid-call-[a-f0-9]+>/)?.[0];
    if(turns===0)assert.ok(tag);
    else onResult?.(context);
    const output=turns++===0 ? request.replace('TAG',tag!): 'answer [E1]';
    return new Response([output.slice(0,6),output.slice(6)].map((content,i)=>
      'data: '+JSON.stringify({choices:[{delta:{content},finish_reason:i?'stop':null}]})+'\n\n').join('')+'data: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  }});
  const chunks:AnswerChunk[]=[];
  for await(const part of answer({id:'q',question:toolScope.notes?'请把结论加入笔记':'explain'},{...base,toolScope},AbortSignal.timeout(10000),undefined,available))chunks.push(part);
  return {turns,chunks,text:chunks.map(p=>typeof p==='string'?p:p.kind==='text'?p.text:'').join('')};
}
test('API rejecting native tools can still retrieve evidence and cite it',async()=>{
  const result=await run('TAG{"name":"search_document","input":{"query":"abc"}}',
    {...tools,searchDocument:async q=>[{page:1,text:q+' from the source'}]},
    context=>assert.match(context,/abc from the source/));
  assert.equal(result.turns,2);
  assert.equal(result.text,'answer [E1]');
  assert.ok(result.chunks.some(c=>typeof c!=='string'&&c.kind==='citation'&&c.citation.id==='E1'));
});
test('only complete validated frames within scope can execute, and prose streams normally',async()=>{
  let calls=0;
  const guarded={...tools,readPageRange:async()=>{calls++;return []}, searchWeb:async()=>{calls++;return []}};
  for(const command of ['TAG{"name":"web_search","input":{"query":"secret"}}','TAG{"name":"read_document_page","input":{"startPage":-1}}',
    'TAG{"name":"read_document_page","input":{"startPage":1}} trailing text','TAG{"name":"constructor","input":{}}']){
    const r=await run(command,guarded);
    assert.equal(r.text,'answer [E1]');
  }
  const r=await run('Sample TAG{"name":"read_document_page","input":{"startPage":2}}',guarded);
  assert.equal(r.turns,1);
  assert.match(r.text,/^Sample /);
  assert.equal(calls,0);
});
test('text tool fallback respects note scopes and can stage one authorized addition',async()=>{
  const notes:string[]=[];
  const available={...tools,stageNote:(markdown:string)=>notes.push(markdown)};
  const command='TAG{"name":"append_reading_note","input":{"markdown":"保留原文，补上结论。"}}';
  await run(command,available);
  assert.equal(notes.length,0);
  const staged = await run(command,available,undefined,{...base.toolScope,notes:true});
  assert.equal(staged.turns,1);
  assert.deepEqual(notes,['保留原文，补上结论。']);
});
test('automatic web tools reject private queries and arbitrary addresses before dispatch', async () => {
  let requests = 0;
  const available = {...tools,searchWeb:async()=>{requests++; return []},fetchWebpage:async()=>{requests++;return null}};
  for (const frame of ['TAG{"name":"web_search","input":{"query":"reader@example.org"}}',
    'TAG{"name":"fetch_webpage","input":{"url":"https://example.org/?draft=private"}}']) {
    await run(frame, available, context=>assert.match(context,/关键词|请先搜索/), {...base.toolScope,web:true});
  }
  assert.equal(requests,0);
});
test('authorized text search yields a web citation without leaking the tool frame',async()=>{
  const reply=await run('TAG{"name":"web_search","input":{"query":"research"}}',
    {...tools,searchWeb:async query=>[{title:'Paper',url:'https://example.org/paper',snippet:query}]},
    context=>assert.match(context,/example.org\/paper/),{...base.toolScope,web:true});
  assert.ok(reply.chunks.some(p=>typeof p!=='string'&&p.kind==='citation'&&p.citation.id==='W1'));
  assert.doesNotMatch(reply.text,/pellucid-call/);
});

test('direct public lookup precedes a single model call and retains a verifiable W citation', async () => {
  let searches = 0, models = 0;
  const answer = modelFromConfig({baseUrl:'http://localhost:9000/v1',model:'glm-5.3',fetchImpl:async(_url,init)=>{
    models++;
    const payload = JSON.parse(String(init?.body));
    assert.match(JSON.stringify(payload.messages), /verified public evidence/);
    assert.notEqual(payload.tool_choice?.function?.name, 'web_search');
    return new Response('data: '+JSON.stringify({choices:[{delta:{content:'Result [W1]'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  }});
  const output: AnswerChunk[] = [];
  for await (const part of answer({id:'q',question:'联网搜索 QMSum NAACL'},{...base,toolScope:{ ...base.toolScope,web:true }},
    AbortSignal.timeout(10000),undefined,{...tools,searchWeb:async query => {
      searches++;
      assert.equal(query,'QMSum NAACL');
      return [{title:'Paper',url:'https://example.org/paper',snippet:'verified public evidence'}];
    }})) output.push(part);
  assert.equal(searches,1);
  assert.equal(models,1);
  assert.ok(output.some(c => typeof c !== 'string' && c.kind === 'citation' && c.citation.id === 'W1'));
});
