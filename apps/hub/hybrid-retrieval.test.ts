import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHybridScorer, fuseScores, PdfVectorCache } from './hybrid-retrieval.ts';
import { topIndices } from './passage-ranking.ts';

const vector = (x:number) => Float32Array.of(x, 1 - x);
const docs = ['apple', 'wind', 'bicycle'];
const scores = Float64Array.of(3, 2, 1);

test('a second question only encodes changed passages, never shares its own query and preserves order', async t => {
  const index = new PdfVectorCache();
  t.after(() => index.clear());
  const batches: string[][] = [];
  const turn = () => createHybridScorer(async inputs => {
    batches.push([...inputs]);
    return inputs.map(s => vector(Number(s.startsWith('query: ') || s.endsWith('bicycle'))));
  }, new AbortController().signal, index.forPdf('v', 'digest'));
  const first = await turn()(docs, scores, 'q1');
  assert.deepEqual(await turn()(docs, scores, 'q2'), first);
  await turn()(['apple','ocean','bicycle'], scores, 'q2');
  assert.deepEqual(batches, [
    ['query: q1', 'passage: apple', 'passage: wind', 'passage: bicycle'],
    ['query: q2'], ['query: q2', 'passage: ocean'],
  ]);
  const cache = index.forPdf('v', 'digest')!;
  assert.equal(cache.size, 4);
  assert.ok([...cache.keys()].every(key => /^[0-9a-f]{64}$/.test(key)));
  const bad = createHybridScorer(async () => [Float32Array.of(1,0,0)], new AbortController().signal, cache);
  assert.equal(await bad(docs, scores, 'bad'), scores);
  assert.equal(cache.size, 0);
});

test('PDF vector cache isolates in-flight work by version and digest, then expires after inactivity', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const index = new PdfVectorCache();
  t.after(() => index.clear());
  assert.equal(index.forPdf('v', ''), undefined);
  const old = index.forPdf('v', 'd1')!;
  const encode = createHybridScorer(async inputs => inputs.map(() => vector(1)), new AbortController().signal, old);
  const late = encode(docs, scores, 'first');
  const next = index.forPdf('v', 'd2')!;
  await late;
  assert.equal(old.size, 3);
  assert.equal(next.size, 0);
  const other = index.forPdf('v2', 'd2')!;
  assert.notEqual(other, next);
  t.mock.timers.tick(299_999);
  assert.equal(index.forPdf('v2', 'd2'), other);
  t.mock.timers.tick(300_001);
  assert.notEqual(index.forPdf('v2', 'd2'), other);
});

test('a long PDF uses a bounded cache and maps its shortlist back to the original passages', async t => {
  const index = new PdfVectorCache();
  t.after(() => index.clear());
  const cache = index.forPdf('v', 'digest')!;
  const pool = Array.from({length:600}, (_,i) => 'p'+i);
  const signal = new AbortController().signal;
  let vectors = 0;
  for (let start=0; start<576; start+=48) {
    const lexical = new Float64Array(pool.length);
    lexical.fill(1, start, start+48);
    const rank = createHybridScorer(async inputs => {
      vectors += inputs.length;
      return inputs.map(s => vector(Number(s.startsWith('query:') || s === 'passage: p'+(start+47))));
    }, signal, cache);
    const ranked = await rank(pool, lexical, 'chapter');
    assert.deepEqual(topIndices(ranked, 2), [start+47, start]);
    assert.equal(ranked[599], 0);
  }
  assert.equal(vectors, 12*49);
  assert.equal(cache.size, 512);
});

test('cosine background has no effect on a tie and fusion preserves candidate IDs', () => {
  assert.equal(fuseScores(scores, Float64Array.of(.9, .9, .9)), scores);
  const fused = fuseScores(scores, Float64Array.of(.70, .91, .69));
  assert.deepEqual(topIndices(fused, 2), [1, 0]);
  assert.deepEqual([...scores], [3, 2, 1]);
  assert.throws(() => fuseScores(scores, Float64Array.of(.2)));
});

test('parallel searches batch shared passages once and keep identical texts at distinct positions', async () => {
  const batches: string[][] = [];
  const rank = createHybridScorer(async inputs => {
    batches.push([...inputs]);
    return inputs.map(s => vector(Number(s.startsWith('query: ') || s.endsWith('bicycle'))));
  }, new AbortController().signal);
  const pool = [...Array.from({length:47},(_,i) => 'text-' + i), 'bicycle','bicycle'];
  const results = await Promise.all(['cycle','bike'].map(q => rank(pool, new Float64Array(pool.length), q)));
  assert.deepEqual(results.map(s => topIndices(s, 5)), [[47,48],[47,48]]);
  assert.equal(batches.flat().length, 50);
  assert.equal(new Set(batches.flat()).size, 50);
  assert.ok(batches.every(items => items.length <= 32));
  assert.ok(batches.flat().includes('query: bike'));
  assert.ok(batches.flat().includes('passage: bicycle'));
});

test('an unavailable encoder falls back once and stops pending batches', async () => {
  let requests = 0;
  const rank = createHybridScorer(async () => {requests++; throw Error('offline');}, new AbortController().signal);
  const pool = Array.from({length:75}, (_,i) => 'text-' + i);
  const sparse = new Float64Array(pool.length);
  sparse[33] = 1;
  assert.deepEqual(topIndices(await rank(pool, sparse, 'abc'), 5), [33]);
  assert.deepEqual(topIndices(await rank(docs, scores, 'xyz'), 5), [0,1,2]);
  assert.equal(requests, 1);
});

test('cancellation propagates and an oversized query never reaches the encoder', async () => {
  const controller = new AbortController();
  const rank = createHybridScorer(async () => {controller.abort(); throw Error('cancelled');}, controller.signal);
  assert.deepEqual(topIndices(await rank(docs, scores, 'q'.repeat(1800)), 5), [0,1,2]);
  await assert.rejects(rank(docs, scores, 'a'), {name:'AbortError'});
});

test('long books stay bounded and a failed dimension check never mixes vector spaces', async () => {
  const pool = Array.from({length:300}, (_,i) => 'row-' + i);
  let calls = 0;
  const rank = createHybridScorer(async inputs => {
    calls++;
    return inputs.map(() => calls === 1 ? vector(1) : Float32Array.of(1,0,0));
  }, new AbortController().signal);
  assert.deepEqual(topIndices(await rank(pool, new Float64Array(300), 'query'), 5), []);
  assert.equal(calls, 0);
  const lexical = Float64Array.from(pool, (_,i) => i);
  assert.deepEqual(topIndices(await rank(pool, lexical, 'entry'), 5), [299,298,297,296,295]);
  assert.equal(calls, 2);
});
