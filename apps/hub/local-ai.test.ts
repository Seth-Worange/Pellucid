import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { listAvailableModels } from './ai.ts';
import { runCodexCli, runWorkCli, scanLocalAiProviders } from './local-ai.ts';

test('Codex discovery follows the executable on PATH and shares its model catalog with settings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid codex fixture '));
  const windows = process.platform === 'win32';
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const initialPath = process.env[pathKey];
  process.env[pathKey] = [dir, initialPath].filter(Boolean).join(delimiter);
  t.after(async () => {
    if (initialPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = initialPath;
    await rm(dir, { recursive: true, force: true });
  });
  const path = join(dir, windows ? 'fixture.cjs' : 'codex');
  await writeFile(path, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const send = (value) => console.log(JSON.stringify(value));
if (process.argv[2] === 'app-server') {
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.method === 'initialize') send({ id: request.id, result: {} });
    if (request.method === 'account/read') send({ id: request.id, result: { account: { type: 'chatgpt' } } });
    if (request.method === 'model/list') {
      const next = request.params.cursor === 'next';
      const one = { id: 'menu-item', model: 'codex-actual-a', displayName: 'Fixture A', isDefault: true,
        inputModalities: ['text'], supportedReasoningEfforts: [{ reasoningEffort: 'low' }] };
      const two = { id: 'codex-actual-b', model: 'codex-actual-b', inputModalities: ['text', 'image'] };
      send({ id: request.id, result: { data: next ? [two] : [one, { id: 'hidden-model', hidden: true }], nextCursor: next ? null : 'next' } });
    }
  });
} else if (process.argv[2] === 'exec') {
  let input = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; });
  process.stdin.on('end', () => {
    const args = process.argv.slice(2);
    if (!args.includes('read-only') || !args.includes('--ephemeral') || !args.includes('--ignore-user-config')
      || !args.includes('shell_tool') || !args.includes('hooks') || !args.includes('model_reasoning_effort=low')) process.exit(4);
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

  const scan = await scanLocalAiProviders(async () => new Response(null, { status: 503 }));
  const codex = scan.find(provider => provider.id === 'codex-cli');
  assert.ok(codex);
  assert.equal(codex.loggedIn, true);
  assert.equal(codex.defaultModel, 'codex-actual-a');
  assert.deepEqual(codex.models, ['codex-actual-a', 'codex-actual-b']);
  const list = await listAvailableModels({ protocol: 'codex-cli' }, AbortSignal.timeout(15_000));
  assert.deepEqual(list.map(item => item.id), codex.models);
  assert.deepEqual(list[0]?.capabilities?.reasoningEfforts, ['low']);
  assert.equal(list[0]?.capabilities?.vision, false);

  let text = '';
  for await (const chunk of runCodexCli('answer', 'codex-actual-a', AbortSignal.timeout(15_000), undefined, 'low')) {
    if (typeof chunk !== 'string' && chunk.kind === 'text') text += chunk.text;
  }
  assert.equal(text, '第一段\n\n第二段');
  await assert.rejects(async () => {
    for await (const _ of runCodexCli('fail', 'codex-actual-a', AbortSignal.timeout(15_000), undefined, 'low')) { /* consume */ }
  }, /模型/);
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
