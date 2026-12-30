import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { benchmarkQasper, prepareQasper, scoreQasper } from './qasper.mjs';

const question = (id, ...sets) => ({question_id: id, question: 'Which mineral was collected at Redmond Creek?',
  answers: sets.map(set => ({answer: {evidence: set ?? [], unanswerable: set === null}}))});
const paper = (...qas) => ({paper: {title: 'Survey', abstract: 'Fieldwork',
  full_text: [{section_name: 'Methods', paragraphs: ['Site one', 'Site  one', 'Site two', 'Redmond Creek yielded quartz.']}],
  qas}});

test('QASPER uses all text candidates and only complete, distinct evidence alternatives', () => {
  const raw = paper(question('a', ['Methods','Site one'], ['Site  one', 'Methods'], ['Site two']),
    question('b', ['Site one', 'Site two'], ['Site one', 'FLOAT SELECTED: Table 1'], null),
    question('c', null), question('d', [], ['Site one', 'not in paper']), question('e', ['FLOAT SELECTED: Fig. 1']));
  const {papers, coverage, fingerprint} = prepareQasper(raw);
  const [{pages, queries}] = papers;
  assert.deepEqual(pages, ['Survey','Fieldwork','Methods','Site one','Site two','Redmond Creek yielded quartz.']);
  assert.deepEqual(pages, prepareQasper(paper()).papers[0].pages);
  assert.deepEqual(queries.map(q => [q.id, q.group, q.relevant]), [
    ['a','single',[[3,4],[5]]], ['b','multi',[[4,5]]],
  ]);
  assert.deepEqual(coverage.excluded, {unanswerable: 1, 'missing+unmapped': 1, visual: 1});
  assert.equal(coverage.alternatives, 1);
  assert.equal(coverage.mixedAnswerability, 1);
  assert.equal(coverage.scored, 2);
  raw.paper.qas[0].answers[0].answer.free_form_answer = 'Hidden answer';
  assert.equal(prepareQasper(raw).fingerprint, fingerprint);
  raw.paper.qas[0].answers[0].answer.evidence = ['Fieldwork'];
  assert.notEqual(prepareQasper(raw).fingerprint, fingerprint);
});

test('QASPER does not combine partial evidence from incompatible references', () => {
  const sets = [[1, 2], [3, 4]];
  assert.equal(scoreQasper([1, 3], sets).complete, 0);
  assert.equal(scoreQasper([1, 3], sets).recall, 0.5);
  assert.equal(scoreQasper([4, 3], sets).complete, 1);
  assert.deepEqual(scoreQasper([], sets), {hit: 0, rr: 0, ndcg: 0, recall: 0, complete: 0});
  const long = scoreQasper([1,2,3,4,5,6], [[1,2,3,4,5,6]]);
  assert.equal(long.complete, 0);
  assert.equal(long.recall, 5/6);
  assert.equal(long.ndcg, 1);
});

test('duplicate chunks consume slots but do not increase support', () => {
  const score = scoreQasper([9, 1, 1, 2], [[1, 2]], 3);
  assert.equal(score.complete, 0);
  assert.equal(score.recall, 0.5);
  assert.equal(score.rr, 0.5);
  const discount = 1 / Math.log2(3);
  assert.equal(score.ndcg, discount / (1 + discount));
});

test('QASPER indexes multiple batches and returns paper-local page anchors through the Hub', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qasper-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, 'sample.json');
  const raw = paper(question('a', ['Redmond Creek yielded quartz.']));
  raw.paper.full_text[0].paragraphs.unshift(...Array.from({length: 9}, (_, i) => 'Unrelated paragraph ' + i));
  writeFileSync(path, JSON.stringify(raw));
  const report = await benchmarkQasper(path, undefined, true);
  assert.equal(report.questions, 1);
  assert.deepEqual(report.rows[0].relevant, [[15]]);
  assert.equal(report.rows[0].result[0], 15);
  assert.equal(report.positive.complete, 1);
  assert.equal(report.groups.multi.n, 0);
});
