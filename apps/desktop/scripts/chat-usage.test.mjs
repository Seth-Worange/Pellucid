import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeUsage, startUsage } from '../src/chat-usage.ts';

test('starting a question keeps the last context and quota until replacements arrive', () => {
  const context={used:12316,limit:258400};
  const windows=[{remaining:92}];
  const initial={context, windows, sampleId:'old'};
  const waiting=startUsage(initial);
  assert.equal(waiting.sampleId,undefined);
  assert.equal(waiting.previous,true);
  assert.deepEqual(waiting.context,context);
  const next=mergeUsage(waiting,{sampleId:'new',windows:[{remaining:91}]});
  assert.equal(next.previous,true);
  assert.deepEqual(next.context,context);
  const updated=mergeUsage(next,{context:{used:14850,limit:258400}});
  assert.deepEqual(updated,{context:{used:14850,limit:258400},sampleId:'new',windows:[{remaining:91}]});
  assert.equal(mergeUsage(updated),updated);
  assert.deepEqual(initial,{context,windows,sampleId:'old'});
});

test('failed refresh, missing telemetry and fallback turn input cannot blank or mislabel a reading', () => {
  const initial={context:{used:12,limit:100},windows:[{remaining:80}]};
  assert.deepEqual(mergeUsage(initial,{windows:undefined}),initial);
  const previous=mergeUsage(startUsage(initial));
  assert.equal(previous.previous,true);
  assert.deepEqual(previous.context,initial.context);
  const legacy=mergeUsage(previous,{turnInput:32});
  assert.deepEqual(legacy.context,undefined);
  assert.equal(legacy.turnInput,32);
  assert.equal(legacy.previous,undefined);
  const current=mergeUsage(startUsage(legacy),{context:{used:32}});
  assert.equal(current.turnInput,undefined);
  assert.deepEqual(current.context,{used:32});
  assert.deepEqual(mergeUsage(startUsage(undefined)),{});
});
