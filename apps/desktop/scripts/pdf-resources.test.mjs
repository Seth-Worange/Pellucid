import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageRetirementQueue, sharePageReads } from '../src/pdf-resources.ts';

test('recent PDF pages share a byte limit and returning cancels retirement', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retire = createPageRetirementQueue(100, 1000);
  const released = [];
  const first = retire(60, () => released.push(1));
  const second = retire(60, () => released.push(2));
  assert.deepEqual(released, [1]);
  first(); // cleanup of a previously evicted page must not subtract its size twice
  second();
  retire(100, () => released.push(3));
  t.mock.timers.tick(999);
  assert.deepEqual(released, [1]);
  t.mock.timers.tick(1);
  assert.deepEqual(released, [1, 3]);
});

test('oversized previews retire immediately and small pages cannot accumulate unbounded DOM', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const retire = createPageRetirementQueue(100, 1000);
  const released = [];
  retire(101, () => released.push(0));
  assert.deepEqual(released, [0]);
  for (let i = 1; i <= 10; i++) retire(0, () => released.push(i));
  assert.deepEqual(released, [0, 1, 2, 3, 4]);
  t.mock.timers.tick(1000);
  assert.equal(released.length, 11);
});

test('simultaneous search and index reads share only their in-flight page', async () => {
  const calls = [];
  const read = sharePageReads(async page => {
    calls.push(page);
    if (calls.length === 1) throw Error('interrupted');
    return String(page);
  });
  const first = read(1);
  assert.equal(read(1), first);
  await assert.rejects(first, /interrupted/);
  assert.deepEqual(await Promise.all([read(1), read(2), read(1)]), ['1','2','1']);
  await read(1);
  assert.deepEqual(calls, [1,1,2,1]);
});
