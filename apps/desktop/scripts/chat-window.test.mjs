import assert from 'node:assert/strict';
import test from 'node:test';
import { activateTurnTick } from '../../../shared/chat-navigation.ts';
import { createChatPreview } from '../../../shared/chat-preview.ts';

test('a long chat moves the accessible tab stop by updating just two markers', () => {
  const touched = new Set();
  const ticks = Array.from({length: 1000}, () => ({
    tabIndex: -1,
    setAttribute(key, value) { touched.add(this); this[key] = value; },
    removeAttribute(key) { touched.add(this); delete this[key]; },
  }));
  activateTurnTick(null, ticks[999]);
  touched.clear();
  activateTurnTick(ticks[999], ticks[10]);
  assert.equal(touched.size, 2);
  assert.deepEqual(ticks.filter(t => t.tabIndex === 0), [ticks[10]]);
  assert.deepEqual(ticks.filter(t => t['aria-current'] === 'location'), [ticks[10]]);
  touched.clear();
  activateTurnTick(ticks[10], ticks[10]);
  assert.equal(touched.size, 0);
});

test('hiding the last live reply preserves the buffered text without a delayed paint', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(performance, 'now', () => 1000);
  const preview = createChatPreview();
  let paints = 0;
  const stopFirst = preview.subscribe(() => paints++);
  const stopSecond = preview.subscribe(() => paints++);
  preview.append('delta', 'a');
  preview.append('delta', 'b');
  stopFirst();
  assert.equal(preview.getSnapshot().text, 'a');
  stopSecond();
  assert.equal(preview.getSnapshot().text, 'ab');
  preview.append('delta', 'c');
  assert.equal(preview.getSnapshot().text, 'abc');
  const stop = preview.subscribe(() => paints++);
  t.mock.timers.tick(1000);
  assert.equal(paints, 2);
  preview.finish(true);
  assert.equal(preview.getSnapshot().text, 'abc');
  stop();
});
