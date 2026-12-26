import assert from 'node:assert/strict';
import test from 'node:test';
import { syncTurnRail } from '../../../shared/chat-navigation.ts';

function rail(count, height, step = 16) {
  const edges = new Set();
  const list = {
    clientHeight: height, scrollHeight: count * step, childElementCount: count, scrollTop: 0,
    toggleAttribute(name, enabled) { if (enabled) edges.add(name); else edges.delete(name); },
  };
  const reveal = index => syncTurnRail(list, { offsetTop: index * step, offsetHeight: step });
  return { list, reveal, edges };
}

test('the end marks stay bright as long as their centers are in view', () => {
  const { list, edges } = rail(20, 240);
  for (const [top, above, below] of [
    [0, false, true], [7.5, false, true], [40, true, true], [72.5, true, false], [80, true, false],
  ]) {
    list.scrollTop = top;
    syncTurnRail(list);
    assert.equal(edges.has('data-above'), above);
    assert.equal(edges.has('data-below'), below);
    assert.equal(list.scrollTop, top, 'scrolling the rail independently must not snap back');
  }
  list.clientHeight = list.scrollHeight;
  list.scrollTop = 0;
  syncTurnRail(list);
  assert.equal(edges.size, 0);
});

test('following and keyboard navigation keep the target clear of both fades', () => {
  const { list, reveal, edges } = rail(1000, 400);
  reveal(999);
  assert.equal(list.scrollTop, list.scrollHeight - list.clientHeight);
  assert.deepEqual([...edges], ['data-above']);
  reveal(501);
  assert.equal(501 * 16 - list.scrollTop, 48);
  const held = list.scrollTop;
  reveal(502);
  assert.equal(list.scrollTop, held);
  list.clientHeight = 80;
  reveal(504);
  assert.equal(505 * 16 - list.scrollTop, 64);
  assert.equal(edges.size, 2);
  reveal(0);
  assert.equal(list.scrollTop, 0);
  assert.deepEqual([...edges], ['data-below']);
});
