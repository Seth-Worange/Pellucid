import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { listAvailableModels, modelFromConfig } from './ai.ts';
import { knownCodexModels, runCodexCli, runWorkCli, scanLocalAiProviders } from './local-ai.ts';

test('Codex discovery follows the executable on PATH and shares its model catalog with settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid codex fixture '));
  const windows = process.platform === 'win32';
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const initialPath = process.env[pathKey];
  process.env[pathKey] = [dir, initialPath].filter(Boolean).join(delimiter);
  t.after(async () => {
    if (initialPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = initialPath;
    // On Windows cmd.exe can retain the fixture handle briefly after the CLI exits.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const path = join(dir, windows ? 'fixture.cjs' : 'codex');
  await writeFile(path, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const send = (value) => console.log(JSON.stringify(value));
if (process.argv[2] === 'app-server') {
  let authenticated = false;
  const mode = require('node:fs').readFileSync(require('node:path').join(__dirname, 'mode'), 'utf8');
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') send({ id: request.id, result: {} });
    if (request.method === 'account/read') setTimeout(() => {
      authenticated = true;
      send({ id: request.id, result: { account: { type: 'chatgpt' } } });
    }, 25);
    if (request.method === 'model/list') {
      if (mode === 'legacy' && request.params.modelProvider) return send({ id: request.id, error: { code: -32602 } });
      if (!authenticated || (mode !== 'legacy' && request.params.modelProvider !== 'openai')) {
        return send({ id: request.id, result: { data: [{ id: 'wrong-provider' }] } });
      }
      const next = request.params.cursor === 'next';
      const one = { id: 'menu-item', model: 'codex-actual-a', displayName: 'Fixture A', isDefault: true,
        inputModalities: ['text'], supportedReasoningEfforts: [{ reasoningEffort: 'low' }] };
      const two = { id: 'codex-actual-b', model: 'codex-actual-b', inputModalities: ['text', 'image'] };
      const extra = Array.from({length: 7}, (_, i) => ({id: 'model-' + i}));
      const more = ['gpt-6-sol','gpt-6.2-sol','gpt-6.3-astra'].map(id => ({id}));
      send({ id: request.id, result: { data: next ? [two, one, ...more] : [one, ...extra, { id: 'hidden-model', hidden: true }], nextCursor: next && mode !== 'loop' ? null : 'next' } });
    }
  });
} else if (process.argv[2] === 'exec') {
  let input = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    const args = process.argv.slice(2);
    if (!args.includes('read-only') || !args.includes('--ephemeral') || !args.includes('--ignore-user-config')
      || !args.includes('shell_tool') || !args.includes('hooks') || !args.includes('model_reasoning_effort=low')) process.exit(4);
    if (input.includes('CLI_FIXTURE')) {
      const tag = input.match(/<pellucid-call-[a-f0-9]+>/)?.[0];
      const reply = input.includes('CLI_FIXTURE_REPAIR') && !input.includes('未收到有效检索请求') ? '我无法联网。' :
        input.includes('CLI_FIXTURE_MEMORY') && input.includes('"earlierExcerpts":[{"turnsBack":21') &&
          input.includes('23 ms') && input.includes('"previousTurns":[{"question":"Recent"') ? 'Found earlier turn' :
        input.includes('CLI_FIXTURE_SELECTION') && input.includes('本轮用户选中或附带的材料是 [E1]、[E3]') &&
          input.includes('"instruction":"讲解一下"') && input.includes('"text":"x.transpose(1, 0)"') ? '转置 [E3]' :
        input.includes('CLI_FIXTURE_DRAFT') && !tag && input.includes('"previousNote":"原始笔记"') &&
          input.includes('"answer":"上次建议"') ? '# CLI 修改稿' :
        input.includes('CLI_FIXTURE_NOTE') ? tag + JSON.stringify({name:'append_reading_note',input:{markdown:'提炼后的实验条件。'}}) :
        input.includes('CLI_FIXTURE_LOOKUP') ?
        (input.includes('unique public evidence') ? 'Web answer [W1]' :
          input.includes('请先调用 web_search') ? tag + JSON.stringify({ name:'web_search', input:{query:'public paper'} }) : 'No lookup') :
        input.includes('unique page content') ? 'Answer [E1]' :
        tag + JSON.stringify({ name:'read_document_page', input:{startPage:2} });
      send({ type: 'item.updated', item: { id:'answer', type:'agent_message', text:reply.slice(0,5) } });
      send({ type: 'item.completed', item: { id:'answer', type:'agent_message', text:reply } });
      send({ type:'turn.completed' });
      return;
    }
    send({ type: 'item.completed', item: { id: 'progress', type: 'agent_message', phase: 'commentary', text: 'Reading' } });
    send({ type: 'item.updated', item: { id: '1', type: 'agent_message', text: '第一' } });
    send({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: '第一段' } });
    if (input.includes('fail')) {
      send({ type: 'turn.failed', error: { message: 'The requested model is not supported.' } });
      process.exitCode = 1;
    } else {
      send({ type: 'item.completed', item: { id: '2', type: 'agent_message', text: '第二段' } });
      send({ type: 'turn.completed' });
    }
  });
}
`, { mode: 0o755 });
  if (windows) await writeFile(join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${path}" %*\r\n`);
  await writeFile(join(dir, 'mode'), 'normal');

  const scan = await scanLocalAiProviders(async () => new Response(null, { status: 503 }));
  const codex = scan.find(provider => provider.id === 'codex-cli');
  assert.ok(codex);
  assert.equal(codex.loggedIn, true);
  assert.equal(codex.defaultModel, 'codex-actual-a');
  assert.deepEqual(codex.models, ['codex-actual-a', ...Array.from({length: 7}, (_, i) => 'model-' + i),
    'codex-actual-b', 'gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.3-astra']);
  const list = await listAvailableModels({ protocol: 'codex-cli' }, AbortSignal.timeout(15_000));
  assert.deepEqual(list.map(item => item.id), codex.models);
  assert.deepEqual(list[0]?.capabilities?.reasoningEfforts, ['low']);
  assert.equal(list[0]?.capabilities?.vision, false);
  await writeFile(join(dir, 'mode'), 'legacy');
  const legacy = await listAvailableModels({ protocol: 'codex-cli' }, AbortSignal.timeout(15_000));
  assert.deepEqual(legacy, list);

  let text = '';
  for await (const chunk of runCodexCli('answer', 'codex-actual-a', AbortSignal.timeout(15_000), undefined, 'low')) {
    if (typeof chunk !== 'string' && chunk.kind === 'text') text += chunk.text;
  }
  assert.equal(text, '第一段\n\n第二段');
  const ask = modelFromConfig({protocol:'codex-cli',model:'codex-actual-a',reasoningEffort:'low'});
  const chunks = [];
  for await (const part of ask({id:'test',question:'CLI_FIXTURE'}, {
    title:'PDF',sourceId:'s',versionId:'v',hash:'h',history:[],imageAssets:[],citations:[],
    toolScope:{document:true,notes:false,web:false,library:false},
  },AbortSignal.timeout(15000),undefined,{
    searchDocument:async()=>[],readPageRange:async start=>{assert.equal(start,2);return [{text:'unique page content',page:2}]},
    getNotesAndAnnotations:async()=>({annotations:[],note:'',insightCount:0}),searchLibrary:async()=>[],
    searchWeb:async()=>[],fetchWebpage:async()=>null,
  })) chunks.push(part);
  assert.match(JSON.stringify(chunks),/unique page content/);
  assert.doesNotMatch(JSON.stringify(chunks),/pellucid-call/);
  assert.equal(chunks.map(p=>typeof p==='string'?p:p.kind==='text'?p.text:'').join(''),'Answer [E1]');
  const memory = [];
  for await (const part of ask({id:'memory',question:'CLI_FIXTURE_MEMORY'}, {
    title:'Test',sourceId:'s',versionId:'v',hash:'h',history:[{question:'Recent',answer:'Answer'}],
    earlierExcerpts:[{turnsBack:21,question:'Interval?',answer:'23 ms'}],imageAssets:[],citations:[],
  },AbortSignal.timeout(15000))) memory.push(part);
  assert.equal(memory.map(p=>typeof p==='string'?p:p.kind==='text'?p.text:'').join(''),'Found earlier turn');
  const webChunks = [];
  for await (const part of ask({id:'lookup',question:'CLI_FIXTURE_LOOKUP 有后续研究吗？'}, {
    title:'PDF',sourceId:'s',versionId:'v',hash:'h',history:[],imageAssets:[],citations:[],
    toolScope:{document:true,notes:false,web:true,library:false},
  },AbortSignal.timeout(15000),undefined,{
    searchDocument:async()=>[],readPageRange:async()=>[],
    getNotesAndAnnotations:async()=>({annotations:[],note:'',insightCount:0}),searchLibrary:async()=>[],
    searchWeb:async query=>{assert.equal(query,'public paper'); return [{title:'Paper',url:'https://example.org/paper',snippet:'unique public evidence'}]},
    fetchWebpage:async()=>null,
  })) webChunks.push(part);
  assert.ok(webChunks.some(c=>typeof c!=='string' && c.kind==='citation' && c.citation.id==='W1'));
  assert.equal(webChunks.map(p=>typeof p==='string'?p:p.kind==='text'?p.text:'').join(''),'Web answer [W1]');
  const webTools = {
    searchDocument:async()=>[],readPageRange:async()=>[],
    getNotesAndAnnotations:async()=>({annotations:[],note:'',insightCount:0}),searchLibrary:async()=>[],fetchWebpage:async()=>null,
    searchWeb:async(query:string)=>[{title:'Paper',url:'https://example.org/paper',snippet:'unique public evidence '+query}],
  };
  const cliContext={title:'PDF',sourceId:'s',versionId:'v',hash:'h',history:[],imageAssets:[],citations:[],
    toolScope:{document:true,notes:true,web:true,library:false}};
  for (const question of ['CLI_FIXTURE_LOOKUP CLI_FIXTURE_REPAIR 有后续研究吗？','联网搜索 CLI_FIXTURE_LOOKUP']) {
    let text='';
    for await (const part of ask({id:'lookup',question},cliContext,AbortSignal.timeout(15000),undefined,webTools)) {
      text+=typeof part==='string'?part:part.kind==='text'?part.text:'';
    }
    assert.equal(text,'Web answer [W1]');
  }
  const additions:string[]=[];
  const selection={exact:'实验条件',prefix:'',suffix:'',start:0,pageHash:'0123456789abcdef'};
  const code = { ...selection, exact: 'x.transpose(1, 0)' };
  const selected = { ...selection, exact: 'CLI_FIXTURE_SELECTION', additional: [selection, code] };
  const context = { ...cliContext, citations: [selected, code].map((a, i) => ({
    id: i ? 'E3' : 'E1', kind: 'selection' as const, versionId: 'v', text: a.exact,
  })) };
  let explanation = '';
  for await (const part of ask({id:'selection',question:'讲解一下',selection:selected,excludeCitationIds:['E2']},
    context,AbortSignal.timeout(15000))) {
    explanation += typeof part === 'string' ? part : part.kind === 'text' ? part.text : '';
  }
  assert.equal(explanation, '转置 [E3]');
  for await (const _ of ask({id:'note',question:'请把 CLI_FIXTURE_NOTE 整理到笔记',selection},cliContext,
      AbortSignal.timeout(15000),undefined,{...webTools,stageNote:text=>additions.push(text)})) { /* consume */ }
  assert.deepEqual(additions, ['提炼后的实验条件。']);
  let draft = '';
  for await (const part of ask({id:'draft',question:'CLI_FIXTURE_DRAFT',noteDraft:{mode:'replace',revision:1}},
      {...cliContext,previousNote:'原始笔记',history:[{question:'之前的问题',answer:'上次建议'}]},AbortSignal.timeout(15000))) {
    draft += typeof part==='string' ? part : part.kind==='text' ? part.text : '';
  }
  assert.equal(draft, '# CLI 修改稿');
  for await (const _ of runCodexCli('answer', undefined, AbortSignal.timeout(15_000), undefined, 'low')) { /* CLI default also supports low */ }
  await assert.rejects(async () => {
    for await (const _ of runCodexCli('fail', 'codex-actual-a', AbortSignal.timeout(15_000), undefined, 'low')) { /* consume */ }
  }, /模型/);
  await writeFile(join(dir, 'mode'), 'loop');
  await assert.rejects(listAvailableModels({ protocol: 'codex-cli' }, AbortSignal.timeout(15_000)), /分页异常/);
  assert.equal(knownCodexModels(), undefined);
});

test('WorkBuddy and Doubao use the local CLI integrations and surface login failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid work cli fixture '));
  const windows = process.platform === 'win32';
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const initialPath = process.env[pathKey];
  process.env[pathKey] = [dir, initialPath].filter(Boolean).join(delimiter);
  t.after(async () => {
    if (initialPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = initialPath;
    await rm(dir, { recursive: true, force: true });
  });
  for (const name of ['codebuddy', 'doubao', 'codex']) {
    const script = join(dir, windows ? name + '.cjs' : name);
    await writeFile(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
const doubao = ${name === 'doubao'};
const send = (value) => console.log(JSON.stringify(value));
if (doubao && args[0] === 'auth') console.log('当前已登录');
else if (doubao && args[0] === 'model') send({type:'result',is_error:false,result:{type:'model_list',models:[
  {id:'doubao-current',name:'Current model',efforts:['none','low']},{id:'doubao-current',name:'duplicate'}]}});
else if (args[0] === '-p') {
  let data = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { data += chunk; });
  process.stdin.on('end', () => {
    if (doubao ? !args.includes('ask_always') :
      (!args.includes('dontAsk') || args[args.indexOf('--tools')+1] !== '' || !args.includes('--strict-mcp-config'))) {
      console.error('Unexpected permissions');
      process.exitCode = 6;
    } else if (data.includes('logout')) {
      send({type:'result',is_error:true,errors:['login_required']});
      process.exitCode = 1;
    } else if (doubao) {
      if (!args.includes('doubao-current') || !args.includes('none')) process.exitCode = 7;
      send({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'豆包'}}});
      send({type:'result',is_error:false,result:{type:'text',content:'豆包答复'}});
    } else send({type:'result',is_error:false,result:'WorkBuddy reply'});
  });
}`, { mode: 0o755 });
    if (windows) await writeFile(join(dir, name + '.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  }
  const signal = AbortSignal.timeout(25_000);
  const providers = await scanLocalAiProviders(async () => new Response(null, { status: 503 }));
  assert.ok(providers.find(provider => provider.id === 'codebuddy-cli')?.available);
  assert.deepEqual(providers.find(provider => provider.id === 'doubao-cli')?.models, ['doubao-current']);
  const models = await listAvailableModels({ protocol: 'doubao-cli' }, signal);
  assert.deepEqual(models[0]?.capabilities?.reasoningEfforts, ['off', 'low']);
  assert.deepEqual(await listAvailableModels({ protocol: 'codebuddy-cli' }, signal), []);
  async function readReply(chunks: AsyncIterable<string>) {
    let reply = '';
    for await (const chunk of chunks) reply += chunk;
    return reply;
  }
  assert.equal(await readReply(runWorkCli('codebuddy-cli', 'test', undefined, signal)), 'WorkBuddy reply');
  assert.equal(await readReply(runWorkCli('doubao-cli', 'test', 'doubao-current', signal, 'off')), '豆包答复');
  await assert.rejects(() => readReply(runWorkCli('doubao-cli', 'logout', undefined, signal)), /doubao login/);
});

test('DeepSeek Harness uses isolated headless sessions and only trusts the final answer', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid dsh fixture '));
  const windows = process.platform === 'win32';
  const before = process.env.PATH!;
  process.env.PATH = [dir, before].join(delimiter);
  t.after(async () => {
    process.env.PATH = before;
    await rm(dir, { recursive: true, force: true });
  });
  const script = join(dir, windows ? 'dsh.cjs' : 'dsh');
  await writeFile(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
const patch = JSON.parse(require('node:fs').readFileSync(args[args.indexOf('--patch') + 1]));
if (!args.includes('headless') || !args.includes('--json') || !args.includes('read-only') || !args.includes('never')
  || args.at(-1) !== '-' || args.join('').includes('真实问题')
  || require('node:path').relative(process.cwd(), patch.find(x=>x.id === 'session-persistence-jsonl').config.root) !== 'sessions'
  || !patch.find(x=>x.id === 'session-log-deepseek').disabled || !patch.find(x=>x.id === 'tool-bash').disabled
  || process.env.DSH_TELEMETRY_DISABLED !== '1' || process.env.PELLUCID_DATA_DIR) process.exit(9);
const send = x => console.log(JSON.stringify(x));
let q = '';
process.stdin.setEncoding('utf8').on('data',c=>q+=c).on('end',()=>{
  send({type:'thinking',text:'private'});
  send({type:'text',text:'partial'});
  if(q==='cancel') return setTimeout(()=>{},10000);
  if(q==='login') return send({type:'error',message:'missing DEEPSEEK_API_KEY'});
  if(q==='incomplete') return;
  send({type:'final',reason:{kind:'completed'},text:'完整回复'});
});
`, { mode: 0o755 });
  if (windows) await writeFile(join(dir, 'dsh.cmd'), '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n');
  const reply = async (input: string, signal = AbortSignal.timeout(8000)) => {
    let out = '';
    for await (const part of runWorkCli('dsh-cli', input, undefined, signal)) out += part;
    return out;
  };
  assert.deepEqual(await listAvailableModels({ protocol: 'dsh-cli' }, AbortSignal.timeout(2000)), []);
  assert.equal(await reply('真实问题 & | %'), '完整回复');
  await assert.rejects(reply('login'), /授权不可用/);
  await assert.rejects(reply('incomplete'), /未完成回复/);
  const start = Date.now();
  await assert.rejects(reply('cancel', AbortSignal.timeout(600)), { name: 'TimeoutError' });
  assert.ok(Date.now() - start < 6000, 'cancel must not wait for the model to finish');
});
