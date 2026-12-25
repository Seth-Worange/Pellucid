import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { codexSession, generatedImage, usageWindows, type CodexOptions } from './codex-session.ts';
import { locateNoteMark, noteAnchor } from '../../shared/note-anchor.ts';

async function collect<T>(stream: AsyncIterable<T>) {
  const events: T[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
function mock(options: Partial<CodexOptions> = {}, config = {}, limits?: object) {
  const stdout = new PassThrough(), stdin = new PassThrough(), stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr });
  const controller = new AbortController();
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const send = (message: unknown) => stdout.write(JSON.stringify(message) + '\n');
  let stopped = 0;
  const notify = (method: string, params: object) => send({ method, params: { threadId: 'test', ...params } });
  stdin.on('data', bytes => {
    const { id, method, params } = JSON.parse(bytes.toString());
    requests.push({method, params});
    if (method === 'initialize') send({ id, result: { userAgent: 'test' } });
    if (method === 'config/read') send({ id, result: { config } });
    if (method === 'account/rateLimits/read' && limits) send({id, result: limits});
    if (method === 'modelProvider/capabilities/read') send({ id, result: { imageGeneration: true } });
    if (method === 'thread/start') send({ id, result: { thread: { id: 'test', ephemeral: true }, modelProvider: 'openai',
      sandbox: { type:'readOnly', networkAccess: false }, approvalPolicy:'never' } });
    if (method === 'turn/start') send({ id, result: { turn: { id: 'turn' } } });
  });
  const session = codexSession(child as unknown as ChildProcessWithoutNullStreams,
    { cwd: '.', home: '.', files: [], version: 'test', ...options }, controller.signal, () => { stopped++; stdout.end(); });
  const complete = () => notify('turn/completed', { turn: { id: 'turn', status: 'completed' } });
  return { session, controller, requests, notify, complete, stopped: () => stopped };
}

test('checking quota uses the account endpoint only and closes its client', async () => {
  const limits = {rateLimitsByLimitId:{codex:{primary:{usedPercent:13},secondary:null}},
    rateLimits:{limitId:'another-product',primary:{usedPercent:89},secondary:null}};
  const query = mock({}, {chatgpt_base_url:'https://chatgpt.com/backend-api/',mcp_servers:{work:{}}}, limits);
  assert.deepEqual(await query.session.readQuota(), [{remaining:87}]);
  assert.deepEqual(query.requests.map(r => r.method), ['initialize','initialized','config/read','account/rateLimits/read']);
  assert.equal(query.stopped(), 1);
  const unsafe = mock({}, {chatgpt_base_url:'https://chatgpt.com.example.org/'}, limits);
  assert.equal(await unsafe.session.readQuota(), undefined);
  assert.equal(unsafe.requests.length, 3);
  const other = mock({}, {}, {rateLimits:limits.rateLimits});
  assert.equal(await other.session.readQuota(), undefined);
  const waiting = mock();
  const read = waiting.session.readQuota();
  waiting.controller.abort();
  assert.equal(await read, undefined);
  assert.equal(waiting.stopped(), 1);
});

test('Codex streams before completion and does not repeat snapshots, images, or prior prompts on tool follow-ups', async () => {
  const { session, requests, notify, complete, stopped } = mock({ files: ['sample.png'] });
  assert.ok(await session.start());
  const turn = session.run('original');
  const first = turn.next();
  notify('item/agentMessage/delta', { threadId: 'different', itemId: '1', delta: 'other' });
  notify('item/agentMessage/delta', { itemId: '1', delta: 'Hello' });
  assert.deepEqual((await first).value, { kind: 'text', text: 'Hello' });
  notify('item/completed', { item: {type: 'agentMessage', id: '1', text: 'Hello!'} });
  complete();
  assert.deepEqual(await collect(turn), [{kind:'text',text:'!'}]);
  const second = session.run('tool result');
  const next = second.next();
  notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 1 }, modelContextWindow: 2 } });
  notify('item/completed', { item: {type: 'agentMessage', id: '2', text: 'OK'} });
  complete();
  assert.deepEqual((await next).value, {kind:'text',text:'OK'});
  assert.ok((await second.next()).done);
  assert.equal(requests.filter(r => r.method === 'thread/start').length, 1);
  const init = requests.find(r => r.method === 'thread/start')!.params;
  assert.equal(init.sandbox,'read-only');
  assert.equal(init.ephemeral,true);
  assert.equal(init.approvalPolicy,'never');
  assert.equal(requests.some(r => r.method === 'account/rateLimits/read'), false);
  assert.deepEqual(requests.filter(r => r.method === 'turn/start').map(r => r.params.input), [
    [{ type: 'text', text: 'original' }, { type: 'localImage', path: 'sample.png' }],
    [{ type: 'text', text: 'tool result' }],
  ]);
  session.close(); session.close();
  assert.equal(stopped(),1);
});

test('Codex can omit its window size without hiding the last usage or another valid quota', async ()=>{
  assert.deepEqual(usageWindows({primary:{usedPercent:-1},secondary:{usedPercent:32}}),[{remaining:68}]);
  const { session,notify,complete }=mock({usage:true});
  assert.ok(await session.start());
  const result=collect(session.run('test'));
  notify('thread/tokenUsage/updated',{threadId:'other',tokenUsage:{last:{totalTokens:999}}});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:12},modelContextWindow:null}});
  notify('thread/tokenUsage/updated',{tokenUsage:{last:{totalTokens:34},total:{totalTokens:780}}});
  notify('item/completed',{item:{type:'agentMessage',id:'1',text:'OK'}});
  complete();
  assert.deepEqual(await result,[
    {kind:'usage',usage:{context:{used:12}}},{kind:'usage',usage:{context:{used:34}}},{kind:'text',text:'OK'}
  ]);
  session.close();
});

test('usage is opt-in, based on the last turn, and rejects missing, expired or invalid values', async () => {
  assert.equal(usageWindows({ primary: { usedPercent: -2 } }), undefined);
  assert.equal(usageWindows({ primary: { usedPercent: 24, resetsAt: 1 } }), undefined);
  const { session, requests, notify, complete } = mock({ usage: true });
  assert.ok(await session.start());
  const result = collect(session.run('hi'));
  notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 15, windowDurationMins: 300 }, secondary: { usedPercent: 100 } } });
  notify('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 120 }, total: { totalTokens: 900 }, modelContextWindow: 500 } });
  notify('item/completed', { item: { type: 'agentMessage', id:'1', text:'OK' } });
  complete();
  assert.deepEqual(await result, [
    {kind:'usage',usage:{windows:[{remaining:85,minutes:300},{remaining:0}]}},
    {kind:'usage',usage:{context:{used:120,limit:500}}}, {kind:'text',text:'OK'},
  ]);
  assert.equal(requests.filter(r => r.method === 'account/rateLimits/read').length,1);
  session.close();
});

test('Codex refuses unisolated startup and cancels a pending turn without retry', async () => {
  const unsafe = mock({}, { mcp_servers: { personal: {} } });
  assert.equal(await unsafe.session.start(),false);
  assert.ok(!unsafe.requests.some(r => r.method === 'thread/start'));
  unsafe.session.close();
  const { session, controller, requests, stopped } = mock();
  await session.start();
  const first = session.run('wait').next();
  controller.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(stopped(),1);
  assert.equal(requests.filter(r => r.method === 'turn/start').length,1);
});

test('image mode accepts only native image output and never follows text in the model reply', async () => {
  const { session, notify, complete } = mock({image:true});
  await session.start();
  const result = collect(session.run('image'));
  notify('item/completed', { item: { type: 'agentMessage', text: 'secret/file.jpg' } });
  notify('item/completed', { item: { type: 'imageGeneration', status: 'completed', result: pixel } });
  complete();
  assert.deepEqual(await result,[{kind:'text',text:'data:image/png;base64,'+pixel}]);
  session.close();
  await assert.rejects(generatedImage({ result: Buffer.from('text').toString('base64') }, '.', 'test'));
  await assert.rejects(generatedImage({ savedPath: 'secret/file.jpg' }, '.', 'test'));
});

test('accepts a native Responses image item when Codex does not issue a separate UI item', async () => {
  const { session, notify, complete, requests } = mock({image:true});
  assert.ok(await session.start());
  assert.equal(requests.find(r => r.method === 'thread/start')?.params.experimentalRawEvents,true);
  const result = collect(session.run('one illustration'));
  notify('rawResponseItem/completed', {item:{type:'image_generation_call', status:'completed', result:pixel}});
  notify('item/completed', {item:{type:'imageGeneration', status:'completed', result:pixel}});
  complete();
  assert.deepEqual(await result,[{kind:'text',text:'data:image/png;base64,'+pixel}]);
  session.close();
});

test('note anchors retain UTF-16 offsets and do not guess between duplicated paragraphs', () => {
  const body = '🪶 Intro\n  First line  \nEnd';
  const a = noteAnchor(body, body.indexOf('  First'), body.indexOf('\nEnd'))!;
  assert.equal(a.exact,'First line');
  assert.equal(a.start,body.indexOf('First'));
  assert.equal(locateNoteMark('Title\n'+body,a)?.from, a.start+6);
  assert.equal(locateNoteMark(body+body,a),undefined);
  assert.equal(locateNoteMark('rewritten',a),undefined);
  assert.equal(noteAnchor(body,0,0),undefined);
});

test('Codex retries only named overrides and requires disabled servers before starting a thread', async () => {
  for (const name of ['personal', 'unsafe.name']) {
    const blocked = mock({}, { mcp_servers: { [name]: {} } });
    assert.equal(await blocked.session.start(), false);
    assert.deepEqual(blocked.session.disableServers, name === 'personal' ? [name] : []);
    assert.ok(!blocked.requests.some(r => r.method === 'thread/start'));
    blocked.session.close();
  }
  const { session } = mock({}, { mcp_servers: { personal: { enabled: false } } });
  assert.ok(await session.start());
  session.close();
});

test('Codex streams commentary and public summary tails once, ignoring raw reasoning', async () => {
  const { session, notify, complete } = mock();
  assert.ok(await session.start());
  const turn = session.run('question');
  const first = turn.next();
  notify('item/reasoning/textDelta', { itemId: 'r', delta: 'private' });
  notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'Checking' });
  assert.deepEqual((await first).value, { kind: 'thinking', text: 'Checking' });
  notify('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['Checking.', 'Done'], content: ['private'] } });
  notify('item/started', { item: { type: 'agentMessage', phase: 'commentary', id: 'c' } });
  notify('item/agentMessage/delta', { itemId: 'c', delta: 'Writing' });
  notify('item/completed', { item: { type: 'agentMessage', id: 'c', text: 'Writing' } });
  notify('item/completed', { item: { type: 'agentMessage', id: 'a', text: 'Answer' } });
  complete();
  assert.deepEqual(await collect(turn), [
    {kind:'thinking', text:'.'}, {kind:'thinking', text:'\n\nDone'},
    {kind:'thinking', text:'\n\nWriting'}, {kind:'text', text:'Answer'},
  ]);
  session.close();
});
