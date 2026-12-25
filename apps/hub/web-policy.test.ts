import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directLookup, publicQuery, userProvidedLink, webPolicy } from './web-policy.ts';

test('normal QA exposes search, and external verification is only directed on the first step', () => {
  for (const question of ['解释这篇论文的实验', 'What is the difference?', '总结一下', '这个说法有什么依据？', '推导积分']) {
    assert.equal(webPolicy({ question }), 'auto', question);
  }
  for (const question of ['这篇论文有后续工作吗？', '现在还有人用这个框架吗', 'Azure 怎么收费？', 'Has it been replicated in recent studies?', 'Check the official documentation']) {
    assert.equal(webPolicy({ question }), 'web_search', question);
  }
  assert.equal(webPolicy({ question: '联网确认 https://example.org/paper' }), 'fetch_webpage');
  assert.equal(webPolicy({ question: '翻译这段关于最新版本的介绍' }), 'auto');
});

test('network opt-out takes priority over tools, current facts and previous context', () => {
  for (const question of ['不要联网，讨论最新进展', '仅根据原文分析', '只看本文', '不需要联网', 'Use only the paper', 'Do not search the web', 'No browsing please']) {
    assert.equal(webPolicy({question, webSearch:true}), 'off', question);
  }
  const question = '有哪些后续研究？';
  assert.equal(webPolicy({ question, webSearch:false }), 'off');
  assert.equal(webPolicy({ question, mode:'synthesize' }), 'off');
  assert.equal(webPolicy({ question, mode:'distill' }), 'off');
  assert.equal(webPolicy({ question, excludeCitationIds:['E2'] }), 'off');
  assert.equal(webPolicy({ question:'帮我整理我的笔记' }), 'off');
});

test('only complete links supplied by the user authorize direct reading', () => {
  const q = 'Read https://example.org/path#heading and [a second link](https://example.net).';
  assert.ok(userProvidedLink(q, 'https://example.org/path'));
  assert.ok(userProvidedLink(q, 'https://example.net/'));
  for (const url of ['https://example.or', 'https://example.org/path?q=secret', 'file:///draft', 'invalid']) {
    assert.equal(userProvidedLink(q, url), false);
  }
});

test('queries keep public terms and reject private identifiers and pasted content', () => {
  for (const query of ['C:\\Users\\reader\\draft.txt', 'me@example.com', 'api_key:secret', 'sk-abcdefghijk',
    'localhost:8080', 'paragraph\nparagraph', 'https://example.org/private', 'a'.repeat(200)]) {
    assert.equal(publicQuery(query), '', query);
  }
  assert.equal(publicQuery('  GPT   benchmarks 2026  '), 'GPT benchmarks 2026');
});

test('only a direct short public lookup skips query planning', () => {
  const plan = (question: string) => directLookup(question, webPolicy({ question }));
  assert.deepEqual(plan('请联网搜索 QMSum NAACL'), {query:'QMSum NAACL'});
  assert.deepEqual(plan('search the web for Transformer XL'), {query:'Transformer XL'});
  assert.deepEqual(plan('联网核对 https://example.org/paper'), {url:'https://example.org/paper'});
  for (const question of ['联网搜索上文提到的理论', '请联网搜索我的笔记', '联网搜索 reader@example.org', '不要联网，联网搜索 QMSum', '联网搜索这篇论文', '联网核对 https://example.org/?key=abc']) {
    assert.equal(plan(question), undefined, question);
  }
});
