import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate } from './metrics.mjs';

const data = {
  passages: ['a', 'b', 'c'].map(id => ({id, text:id})),
  queries: [
    {id:'two', group:'multi', text:'two', relevant:['a','b']},
    {id:'none', group:'absent', text:'none', relevant:[]},
  ],
};

test('rank unique evidence, distinguish partial from complete, and exclude unanswerable questions', () => {
  const report = evaluate(data, () => ['c','c','a','b'], 2);
  const gain = 1 / Math.log2(3);
  assert.deepEqual(report.positive, {n:1, hit:1, complete:0, recall:0.5, rr:0.5,
    ndcg:Number((gain / (1 + gain)).toFixed(5))});
  assert.deepEqual(report.negative, {n:1, empty:0});
  assert.deepEqual(report.groups, {multi:report.positive});
  const empty = evaluate(data, () => [], 2);
  assert.equal(empty.positive.ndcg, 0);
  assert.equal(empty.negative.empty, 1);
  assert.equal(empty.fingerprint, report.fingerprint);
});

test('fail on invalid rankings or labels and fingerprint changes to the ground truth', () => {
  assert.throws(() => evaluate(data, () => ['unknown'], 2));
  const relabeled = structuredClone(data);
  relabeled.queries[0].relevant = ['a','c'];
  assert.notEqual(evaluate(relabeled, () => [], 2).fingerprint, evaluate(data, () => [], 2).fingerprint);
  relabeled.queries[0].relevant.push('missing');
  assert.throws(() => evaluate(relabeled, () => [], 2));
});
