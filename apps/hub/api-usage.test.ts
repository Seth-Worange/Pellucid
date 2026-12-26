import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CliUsage, Question } from '../../shared/protocol.ts';
import { modelFromConfig, type AgentTools, type Answer } from './ai.ts';
import { createRuntimeConfig } from './settings.ts';

const context = {
  sourceId:'doc', versionId:'v', title:'Document', history:[], citations:[], imageAssets:[], hash:'test',
  toolScope:{ web:false, notes:false, library:false, document:true },
};
const endpoint = 'http://localhost:9000/v1';
function stream(...events: unknown[]) {
  const data = events.map(event => 'data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\n\n').join('');
  return new Response(data, { headers:{ 'content-type':'text/event-stream' } });
}
const final = { choices:[{ delta:{content:'answer'}, finish_reason:'stop' }] };
async function collect(answer: Answer, options: Partial<Question> = {}, tools?: AgentTools, images?: string[]) {
  const reports: CliUsage[] = [];
  let text = '';
  const input = { id:'test', question:'Read the source.', cliUsage:true, ...options };
  for await (const part of answer(input, context, AbortSignal.timeout(5000), images, tools)) {
    if (typeof part === 'string') text += part;
    else if (part.kind === 'text') text += part.text;
    else if (part.kind === 'usage') reports.push(part.usage);
  }
  assert.equal(text, 'answer');
  return reports;
}

test('Chat Completions opts in per request and counts cached prompt tokens once', async () => {
  const requests: unknown[] = [];
  const answer = modelFromConfig({ model:'gpt-4o', baseUrl:'https://api.openai.com/v1', apiKey:'mock',
    fetchImpl:async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).stream_options);
      return stream(final, {choices:[],usage:{prompt_tokens:61,prompt_tokens_details:{cached_tokens:20},
        completion_tokens:10,total_tokens:71}}, '[DONE]');
    },
  });
  assert.deepEqual(await collect(answer, {cliUsage:undefined}), []);
  assert.deepEqual(await collect(answer, {cliUsage:false}), []);
  assert.deepEqual(await collect(answer), [{context:{used:61}}]);
  assert.deepEqual(requests, [undefined, undefined, {include_usage:true}]);
});

test('compatible SSE adapters preserve the request and ignore missing or invalid input counts', async () => {
  const reports = [{completion_tokens:123,total_tokens:200},{prompt_tokens:-4},{prompt_tokens:1.5},
    {input_tokens:44,output_tokens:5}];
  const answer = modelFromConfig({model:'test',baseUrl:endpoint,fetchImpl:async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).stream_options, undefined);
    return stream({...final,usage:reports.shift()}, '[DONE]');
  }});
  for (let i=0;i<3;i++) assert.deepEqual(await collect(answer), []);
  assert.deepEqual(await collect(answer), [{context:{used:44}}]);
  assert.equal(reports.length, 0);
});

test('Responses, Gemini and Anthropic report only input including cache reads and writes', async () => {
  const responses = modelFromConfig({protocol:'openai-responses',model:'test',baseUrl:endpoint,fetchImpl:async () => stream(
    {type:'response.output_item.added',output_index:0,item:{id:'msg_1',type:'message',role:'assistant',content:[]}},
    {type:'response.content_part.added',item_id:'msg_1',output_index:0,content_index:0,part:{type:'output_text',text:''}},
    {type:'response.output_text.delta',item_id:'msg_1',output_index:0,content_index:0,delta:'answer'},
    {type:'response.output_item.done',output_index:0,item:{id:'msg_1',type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}},
    {type:'response.completed',response:{usage:{input_tokens:52,output_tokens:5,input_tokens_details:{cached_tokens:30},total_tokens:57}}}
  )});
  assert.deepEqual(await collect(responses), [{context:{used:52}}]);
  const gemini = modelFromConfig({protocol:'gemini',model:'test',baseUrl:endpoint,fetchImpl:async () => stream(
    {candidates:[{content:{parts:[{text:'answer'}]},finishReason:'STOP'}],
      usageMetadata:{promptTokenCount:80,cachedContentTokenCount:12,candidatesTokenCount:5,totalTokenCount:85}}
  )});
  assert.deepEqual(await collect(gemini), [{context:{used:80}}]);
  const anthropic = modelFromConfig({protocol:'anthropic',model:'claude-sonnet-4-5',baseUrl:endpoint,fetchImpl:async () => stream(
    {type:'message_start',message:{id:'msg_1',type:'message',role:'assistant',content:[],model:'claude-sonnet-4-5',stop_reason:null,
      usage:{input_tokens:8,cache_read_input_tokens:47,cache_creation_input_tokens:9,output_tokens:1}}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'answer'}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:12}},
    {type:'message_stop'}
  )});
  assert.deepEqual(await collect(anthropic), [{context:{used:64}}]);
});

const tools: AgentTools = {
  searchDocument:async()=>[], readPageRange:async()=>[], getNotesAndAnnotations:async()=>({annotations:[],note:'',insightCount:0}),
  searchLibrary:async()=>[], searchWeb:async()=>[], fetchWebpage:async()=>null,
};
test('native tool steps expose the last input only and never reuse stale counts', async () => {
  let requests=0;
  const answer=modelFromConfig({baseUrl:endpoint,model:'kimi-k3.1-pro',fetchImpl:async()=>{
    if (++requests%2) return stream({choices:[{delta:{tool_calls:[{index:0,id:'read',type:'function',
      function:{name:'search_document',arguments:'{"query":"test"}'}}]},finish_reason:'tool_calls'}],
      usage:{prompt_tokens:20,completion_tokens:5}}, '[DONE]');
    return stream({...final,usage:requests===2?{prompt_tokens:43,completion_tokens:4}:undefined}, '[DONE]');
  }});
  assert.deepEqual(await collect(answer,{},tools), [{context:{used:43}}]);
  assert.deepEqual(await collect(answer,{},tools), []);
  assert.equal(requests,4);
});

test('a text tool fallback reports only the final request and never probes for usage', async () => {
  let requests=0;
  const answer=modelFromConfig({baseUrl:endpoint,model:'glm-5.3',fetchImpl:async(_url,init)=>{
    const payload=JSON.parse(String(init?.body));
    requests++;
    if (payload.tools) return Response.json({error:{message:'tools not supported'}},{status:400});
    if (requests===2) {
      const tag=JSON.stringify(payload.messages).match(/<pellucid-call-[a-f0-9]+>/)?.[0];
      const content=tag+'{"name":"search_document","input":{"query":"test"}}';
      return stream({choices:[{delta:{content},finish_reason:'stop'}],usage:{prompt_tokens:55}}, '[DONE]');
    }
    return stream({...final,usage:{prompt_tokens:73}}, '[DONE]');
  }});
  assert.deepEqual(await collect(answer,{},tools), [{context:{used:73}}]);
  assert.equal(requests,3);
});

test('API context uses runtime limits for the selected model including a vision fallback', async () => {
  const dir=mkdtempDisposableSync(join(tmpdir(),'pellucid-usage-'));
  try {
    const runtime=createRuntimeConfig({dataDir:dir.path,env:{},aiFetch:async()=>stream({...final,usage:{prompt_tokens:120}}, '[DONE]')});
    runtime.update({aiProtocol:'openai',aiBaseUrl:endpoint,aiModel:'text-only',aiModelContextWindow:8192,
      aiVisionModel:'images',aiFavoriteModels:[{id:'images',capabilities:{contextWindow:32768}}]});
    const answer=runtime.answer!;
    assert.deepEqual(await collect(answer), [{context:{used:120,limit:8192}}]);
    assert.deepEqual(await collect(answer,{model:'images'}), [{context:{used:120,limit:32768}}]);
    assert.deepEqual(await collect(answer,{},undefined,['data:image/png;base64,AQID']), [{context:{used:120,limit:32768}}]);
  } finally { dir.remove(); }
});
