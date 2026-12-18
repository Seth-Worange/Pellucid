import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comparisonDrop, placeReader, splitPercent } from '../src/comparison.ts';

test('dragging a visible reader to an edge changes the axis and keeps both documents', () => {
  const pair = { ids: ['one', 'two'], stacked: true };
  assert.equal(comparisonDrop(true, true, true, .9, .6), 'right');
  assert.equal(comparisonDrop(true, true, false, .1, .6), 'left');
  assert.equal(comparisonDrop(false, true, false, .5, .9), 'bottom');
  assert.equal(comparisonDrop(false, true, true, .5, .1), 'top');
  const side = placeReader(pair, 'two', 'two', 'left');
  assert.deepEqual(side, { ids: ['two', 'one'], stacked: false });
  assert.deepEqual(placeReader(side, 'two', 'one', 'bottom'), pair);
});

test('replacing and swapping slots preserves the orientation and never creates a third view', () => {
  const pair = { ids: ['one', 'two'], stacked: false };
  assert.equal(comparisonDrop(false, true, false, .4, .5), 'swap');
  assert.equal(comparisonDrop(true, true, true, .4, .5), undefined);
  assert.equal(comparisonDrop(true, false, true, .1, .5), undefined);
  assert.deepEqual(placeReader(pair, 'one', 'two', 'swap'), { ids: ['two', 'one'], stacked: false });
  assert.deepEqual(placeReader(pair, 'three', 'one', 'replace'), { ids: ['three', 'two'], stacked: false });
  assert.deepEqual(placeReader(pair, 'three', 'two', 'replace'), { ids: ['one', 'three'], stacked: false });
});

test('comparison dividers limit both views and fall back to half in very small windows', () => {
  assert.equal(splitPercent(0, 600, true), 30);
  assert.equal(splitPercent(100, 600, true), 70);
  assert.equal(splitPercent(0, 800, false), 35.5);
  assert.equal(splitPercent(60, 800, false), 60);
  assert.equal(splitPercent(80, 250, true), 50);
});
