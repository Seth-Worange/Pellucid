import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { cliBursts, cliTextDelta } from './cli-output.ts';

test('stream-json text snapshots supplement rather than repeat partial messages', () => {
  const event = {type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Hello'}}};
  const sent = cliTextDelta(event, '');
  assert.equal(sent, 'Hello');
  const snapshot = {type:'assistant',message:{content:[{type:'thinking',text:'private'},{type:'text',text:'Hello!'}]}};
  assert.equal(cliTextDelta(snapshot, sent), '!');
  assert.equal(cliTextDelta(snapshot, 'Hello!'), '');
  assert.equal(cliTextDelta(snapshot, 'Other'), '');
});

test('CLI compatibility bursts preserve Unicode and progress, keep live deltas intact and abort immediately', async () => {
  const text = 'a' + '🌍'.repeat(180);
  const step = {kind:'status' as const,text:'Reading'};
  const signal = AbortSignal.timeout(5000);
  async function collect<T>(stream: AsyncIterable<T>) {
    const parts: T[] = [];
    for await (const value of stream) parts.push(value);
    return parts;
  }
  async function* stream(first: string) { yield step; yield first; yield text; }
  assert.deepEqual(await collect(cliBursts(stream('a'), signal)), [step, 'a', text]);
  const parts = await collect(cliBursts(stream(text), signal));
  assert.deepEqual(parts.shift(), step);
  assert.equal(parts.pop(), text);
  assert.ok(parts.length > 1 && parts.length <= 5);
  assert.equal(parts.join(''), text);
  for (const part of parts) assert.ok(typeof part === 'string' && part.isWellFormed());
  const controller = new AbortController();
  const streamIt = cliBursts(stream(text), controller.signal)[Symbol.asyncIterator]();
  await streamIt.next();
  await streamIt.next();
  controller.abort();
  await assert.rejects(streamIt.next(), { name: 'AbortError' });
});
