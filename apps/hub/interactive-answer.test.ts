import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasInteractiveAnswer, shouldUseDefaultInteractiveVisual, validateWidgetAnswer, requestsImplementation, wantsInteractiveScene } from '../../shared/interactive-intent.ts';
import { splitAnswerFigures } from '../../shared/answer-figures.ts';
import { auditChatUiQuality, readChatUi } from '../../shared/chat-ui.ts';
import { readChatWidget, widgetValue } from '../../shared/chat-widget.ts';
import { modelFromConfig, type Answer, type AnswerChunk } from './ai.ts';
import { readingUiGuide } from './reading-ui-guide.ts';

test('the suggested routing diagram is accepted as an interactive answer', () => {
  const route = readingUiGuide.split('\n').find(line => line.includes('<script>P.route('));
  assert.ok(route);
  assert.ok('answer' in validateWidgetAnswer(['```reading-ui', route, '```'].join('\n')));
});

const scene = { title: '从查询到片段', nodes: ['查询', '索引', '片段'], states: [
  { label: '检索', active: [0, 1], detail: '查询与索引匹配。' },
  { label: '召回', active: [2], detail: '返回相关的片段。' },
] };
const legacy = ['```reading-scene', JSON.stringify(scene), '```'].join('\n');
const widget = {
  title: '参数如何影响曲线',
  inputs: [{ id: 'rate', label: '变化率', type: 'range', min: 0, max: 9, initial: 2, step: .1 }],
  body: [
    { type: 'controls', ids: ['rate'] },
    { type: 'plot', label: '变化趋势', bounds: [0, 10, 0, 90], marks: [
      { type: 'curve', y: ['*', ['var', 'rate'], ['var', 'x']] },
      { type: 'circle', x: ['var', 'rate'], y: ['*', ['var', 'rate'], ['var', 'rate']], r: 7, drag: { x: 'rate' } },
    ] },
    { type: 'value', label: '第十步的值', value: ['*', 10, ['var', 'rate']] },
  ],
};
const json = JSON.stringify(widget);
const visual = ['```reading-widget', json, '```'].join('\n');
const lab = {
  title: '注意力如何分给片段',
  summary: '变化后的查询对不同片段重新排序。',
  html: '<label>查询<input type="text" data-input="query" value="论文"></label><output data-output="score"></output>',
  script: 'return { score: values.query.length };',
};
const labBlock = ['```reading-lab', JSON.stringify(lab), '```'].join('\n');
const html = ['```html', '<button>切换状态</button>', '```'].join('\n');
const followup = '不不，不是这个交互意思，是形象化的交互组件';
const context: Parameters<Answer>[1] = {
  sourceId: 'document', versionId: 'one', title: '片段检索',
  hash: 'context', imageAssets: [], citations: [],
  history: [{ question: '查询如何召回片段？', answer: '片段依据查询与索引的匹配程度返回。' }],
};

function modelReturning(replies: string[], finishReasons: string[] = []) {
  const requests: string[] = [];
  const model = modelFromConfig({
    baseUrl: 'http://localhost:9000/v1', model: 'kimi-k3.1-pro',
    fetchImpl: async (_url, init) => {
      const content = replies[requests.length];
      assert.notEqual(content, undefined, 'unexpected extra provider call');
      requests.push(String(init?.body));
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: finishReasons[requests.length - 1] ?? 'stop' }] })
        + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  return { requests, async run(input: Parameters<Answer>[0]) {
    const chunks: AnswerChunk[] = [];
    for await (const chunk of model(input, context, new AbortController().signal)) chunks.push(chunk);
    return chunks;
  } };
}

const visible = (chunks: AnswerChunk[]) => chunks.map(c => typeof c === 'string' ? c : c.kind === 'text' ? c.text : '').join('');

test('recognizes in-chat demonstrations, clarifications, code requests and opt-outs', () => {
  for (const q of [followup, '用交互的方式讲解呢', '再形象化的方式讲解一下', '用交互演示解释，别给我 HTML 代码',
    '做一个可切换的图解，不要代码', '画个能点的图讲讲', '做个可以拖动的演示', '让我在图里自己切换看看',
    'Show an interactive visualization, without source code', 'draw an interactive graph']) assert.ok(wantsInteractiveScene(q), q);
  for (const q of ['用 React 写一个交互组件', '交互演示，只给我 HTML', 'interactive diagram, show me the HTML',
    'interactive UI, HTML please', '把交互组件的源码给我']) {
    assert.ok(requestsImplementation(q), q);
    assert.equal(wantsInteractiveScene(q), false, q);
  }
  for (const q of ['交互组件是什么意思？', '不要交互演示，只用文字', '形象一点，用个比喻', '为什么检索不准确？']) assert.equal(wantsInteractiveScene(q), false, q);
});

test('visual delivery accepts fenced or bare widgets and strips accompanying HTML', () => {
  assert.deepEqual(validateWidgetAnswer(json), { answer: visual });
  assert.deepEqual(validateWidgetAnswer('```json\n' + json + '\n```'), { answer: visual });
  assert.deepEqual(validateWidgetAnswer(html + '\n\n' + visual), { answer: visual });
  assert.deepEqual(validateWidgetAnswer('先试试变化率。\n\n' + visual), { answer: '先试试变化率。\n\n' + visual });
  assert.ok(hasInteractiveAnswer(legacy));
  assert.ok('error' in validateWidgetAnswer(legacy));
  assert.ok(hasInteractiveAnswer('| 参数 | 时间 |\n|---|---|\n|1|2|\n|2|4|'));
  assert.equal(hasInteractiveAnswer('````markdown\n' + visual + '\n````'), false);
  const comparison = { title: '方法', options: ['甲', '乙'], criteria: [{ label: '用途', values: ['读', '写'] }] };
  const card = () => ['```reading-compare', JSON.stringify(comparison), '```'].join('\n');
  assert.equal(hasInteractiveAnswer(card()), false);
  comparison.criteria.push({ label: '位置', values: ['前', '后'] });
  assert.ok(hasInteractiveAnswer(card()));
  assert.ok('error' in validateWidgetAnswer(html));
  assert.deepEqual(validateWidgetAnswer(JSON.stringify(lab)), { answer: labBlock });
  assert.deepEqual(validateWidgetAnswer('试着输入查询。\n\n' + labBlock), { answer: '试着输入查询。\n\n' + labBlock });
  assert.deepEqual(splitAnswerFigures(labBlock), [{ at: 0, kind: 'lab', lab: { ...lab, css: undefined } }]);
  assert.deepEqual(splitAnswerFigures(labBlock.slice(0, -3), true), []);
  assert.ok('error' in validateWidgetAnswer(JSON.stringify({ ...lab, html: lab.html + '<script>0</script>' })));
  assert.deepEqual(splitAnswerFigures('先试试变化率。\n' + visual.slice(0, -3), true),
    [{ at: 0, kind: 'prose', text: '先试试变化率。' }]);
});

test('widget variables drive arbitrary values; inert and unsupported programs are rejected', () => {
  const result = readChatWidget(json);
  assert.ok('widget' in result);
  const resultNode = result.widget.body[2]!;
  assert.equal(resultNode.type, 'value');
  if (resultNode.type !== 'value') return;
  assert.equal(widgetValue(resultNode.value, { rate: 2 }), 20);
  assert.equal(widgetValue(resultNode.value, { rate: 3.7 }), 37);
  const candidate = (value: unknown) => JSON.stringify({ ...widget, body: [widget.body[0], { ...widget.body[2], value }] });
  for (const value of [20, ['var', 'missing'], ['fetch', 'url'], ['constructor'], ['+', 1, 2, 3]]) {
    assert.ok('error' in readChatWidget(candidate(value)), JSON.stringify(value));
  }
});

test('interactive follow-up recovers HTML and text roleplay on the same model without leaking drafts', async () => {
  for (const draft of [html, '让我们玩侦探游戏，请回复 A、B 或 C。', legacy,
    visual.replace('["var","x"]', '["var","unknown"]')]) {
    const fixture = modelReturning([draft, json]);
    const chunks = await fixture.run({ id: 'ask', question: followup });
    assert.equal(visible(chunks), visual);
    assert.ok(chunks.some(c => typeof c !== 'string' && c.kind === 'status' && c.text === '正在绘制图解…'));
    assert.equal(fixture.requests.length, 2);
    for (const req of fixture.requests) {
      assert.match(req, /承接上文/);
      assert.match(req, /查询如何召回片段/);
      assert.ok(req.includes(followup));
    }
    assert.match(fixture.requests[1]!, /校验反馈/);
    assert.equal(JSON.parse(fixture.requests[1]!).tools, undefined);
  }
});

test('Gemini can select a widget in ordinary chat and uses the same repair contract on demand', async () => {
  const requests: string[] = [];
  const replies = ['先试试变化率。\n\n' + visual, html, JSON.stringify(lab)];
  const model = modelFromConfig({
    protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-pro', apiKey: 'test-only',
    fetchImpl: async (_url, init) => {
      const text = replies[requests.length];
      requests.push(String(init?.body));
      const content = { parts: [{ text }], role: 'model' };
      return new Response('data: ' + JSON.stringify({ candidates: [{ content, finishReason: 'STOP' }] }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  async function ask(question: string) {
    const chunks: AnswerChunk[] = [];
    for await (const chunk of model({ id: 'gemini', question }, context, new AbortController().signal)) chunks.push(chunk);
    return visible(chunks);
  }
  assert.equal(await ask('变化率有什么影响？'), replies[0]);
  assert.equal(requests.length, 1);
  assert.equal(await ask(followup), labBlock);
  assert.equal(requests.length, 3);
  assert.match(requests[2]!, /校验反馈/);
});

test('implementation requests keep normal output; explicit recovery repairs once at most', async () => {
  const source = modelReturning([html]);
  assert.equal(visible(await source.run({ id: 'source', question: '请给我交互组件的 HTML 源码' })), html);
  assert.equal(source.requests.length, 1);
  const fresh = modelReturning([visual]);
  assert.equal(visible(await fresh.run({ id: 'convert', question: '讲解这个方法', presentation: 'scene' })), visual);
  assert.equal(fresh.requests.length, 1);
  const broken = modelReturning([html, html]);
  await assert.rejects(broken.run({ id: 'ask', question: followup }), /未能生成可操作的图解/);
  assert.equal(broken.requests.length, 2);
  const truncated = modelReturning(['<html><body>', visual], ['length', 'stop']);
  assert.equal(visible(await truncated.run({ id: 'truncated', question: followup })), visual);
});

test('default interactive mode guides explanations automatically while off mode requires explicit triggers', async () => {
  for (const q of ['解释一下注意力机制的原理', '这段公式是什么意思？', '比较一下两种采样策略']) {
    assert.equal(shouldUseDefaultInteractiveVisual(q), true, q);
  }
  for (const q of ['你好', '把这段加入笔记', '翻译一下这段话', '只用文字讲解原理', '给我 HTML 源码', '现在几点']) {
    assert.equal(shouldUseDefaultInteractiveVisual(q), false, q);
  }
  // Enabled by default config -> injects default interactive visual prompt on ordinary explanation questions
  const autoReq: string[] = [];
  const autoModel = modelFromConfig({
    baseUrl: 'http://localhost:9000/v1',
    model: 'kimi-k3.1-pro',
    interactiveVisuals: true,
    fetchImpl: async (_url, init) => {
      autoReq.push(String(init?.body));
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: labBlock }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const chunks: AnswerChunk[] = [];
  for await (const chunk of autoModel({ id: 'auto-1', question: '解释一下自注意力机制' }, context, new AbortController().signal)) chunks.push(chunk);
  assert.equal(visible(chunks), labBlock);
  assert.equal(autoReq.length, 1);
  assert.match(autoReq[0]!, /交互图解讲解：默认开启/);

  // Utility/plain-text questions skip default interactive guide even when enabled
  const plainChunks: AnswerChunk[] = [];
  for await (const chunk of autoModel({ id: 'auto-2', question: '只用文字讲解原理' }, context, new AbortController().signal)) plainChunks.push(chunk);
  assert.equal(autoReq.length, 2);
  assert.doesNotMatch(autoReq[1]!, /交互图解讲解：默认开启|P\.drag|reading-widget/);

  // When disabled via setting -> instructs on-demand mode, while explicit trigger still enters verified visual loop
  const offReq: string[] = [];
  const offReplies = ['简短文字回答。', html, labBlock];
  const offModel = modelFromConfig({
    baseUrl: 'http://localhost:9000/v1',
    model: 'kimi-k3.1-pro',
    interactiveVisuals: false,
    fetchImpl: async (_url, init) => {
      const content = offReplies[offReq.length]!;
      offReq.push(String(init?.body));
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const offChunks: AnswerChunk[] = [];
  for await (const chunk of offModel({ id: 'off-1', question: '解释一下自注意力机制' }, context, new AbortController().signal)) offChunks.push(chunk);
  assert.equal(visible(offChunks), '简短文字回答。');
  assert.equal(offReq.length, 1);
  assert.match(offReq[0]!, /交互图解讲解：按需触发/);

  const explicitChunks: AnswerChunk[] = [];
  for await (const chunk of offModel({ id: 'off-2', question: '用交互演示解释一下自注意力机制' }, context, new AbortController().signal)) explicitChunks.push(chunk);
  assert.equal(visible(explicitChunks), labBlock);
  assert.equal(offReq.length, 3);
});

test('reading-ui sandboxed HTML visuals parse titles, stream loading skeletons, block external resources, and enforce direct-manipulation quality', () => {
  const uiHtml = [
    '<!-- title: Forge V2.0 训练数据流 -->',
    '<div class="ui-shell"><div class="ui-bar"><div class="ui-seg"><button data-mode="a" class="is-active">同步</button><button data-mode="b">流水线</button></div></div>',
    '<div class="ui-canvas-wrap"><svg viewBox="0 0 400 140"><g class="ui-hit" data-node="0"><rect x="20" y="50" width="80" height="40" rx="8"/></g><circle id="h" class="ui-handle" cx="200" cy="70" r="6"/></svg></div>',
    '<div class="ui-eq">$S = QK^T$</div></div>',
    '<script>P.drag("#h",{xRange:[40,360],onDrag:()=>{}});</script>',
  ].join('\n');
  const uiBlock = ['```reading-ui', uiHtml, '```'].join('\n');

  const parsed = readChatUi(uiHtml);
  assert.ok('ui' in parsed);
  assert.equal(parsed.ui.title, 'Forge V2.0 训练数据流');
  assert.doesNotMatch(parsed.ui.html, /<!--\s*title:/);
  assert.equal(auditChatUiQuality(parsed.ui), null);

  // Built-in guide example itself must pass parser and quality audit
  const exampleMatch = /```reading-ui\n([\s\S]+?)\n```/.exec(readingUiGuide);
  assert.ok(exampleMatch?.[1], 'readingUiGuide should embed a reading-ui example');
  const parsedExample = readChatUi(exampleMatch[1]);
  assert.ok('ui' in parsedExample);
  assert.equal(auditChatUiQuality(parsedExample.ui), null);

  // Passive autoplay-only animation with only play button / scrubber must be rejected by quality audit
  const passiveMovieHtml = [
    '<!-- title: 被动动画 -->',
    '<div class="ui-shell"><div class="ui-bar"><button class="ui-play" data-play>⏸</button><input type="range" class="ui-scrub" data-scrub min="0" max="1" value="0"></div>',
    '<div class="ui-canvas-wrap"><svg viewBox="0 0 400 140"><path id="p" d="M20 70 H380"/><circle id="c" r="6"/></svg></div>',
    '<div class="ui-eq">$S = QK^T$</div></div>',
    '<script>P.timeline({duration:4, autoplay:true, playBtn:"[data-play]", scrub:"[data-scrub]", onUpdate:()=>{}});</script>',
  ].join('\n');
  const parsedPassive = readChatUi(passiveMovieHtml);
  assert.ok('ui' in parsedPassive);
  assert.match(auditChatUiQuality(parsedPassive.ui) ?? '', /被动自动播放|直接操作/);
  assert.ok('error' in validateWidgetAnswer(['```reading-ui', passiveMovieHtml, '```'].join('\n')));

  // Backward-compatible parser still loads legacy card-only saved turns,
  // while quality audit rejects text-card-only slideshows and prose-heavy dumps on new generations.
  const legacyCardOnly = readChatUi('<title>注意力权重</title><div class="ui-stage"><button type="button">切换</button></div>');
  assert.ok('ui' in legacyCardOnly);
  assert.equal(legacyCardOnly.ui.title, '注意力权重');
  assert.doesNotMatch(legacyCardOnly.ui.html, /<title>/i);
  assert.match(auditChatUiQuality(legacyCardOnly.ui) ?? '', /<svg>|<canvas>/);

  const detailProseWall = readChatUi([
    '<!-- title: 幻灯片 -->',
    '<div class="ui-stage"><svg viewBox="0 0 100 40"><rect width="20" height="20"/></svg><div class="ui-detail"></div></div>',
    '<script>const info=["朴素未融合实现会反复读写完整的注意力矩阵到显存，造成严重带宽瓶颈，并且每次都需要等待回写完成才能进入下一步计算。","分块计算将矩阵拆成小块后留在高速片上缓存中完成局部计算，大幅降低显存往返次数并提升整体吞吐效率。"];</script>',
  ].join('\n'));
  assert.ok('ui' in detailProseWall);
  assert.match(auditChatUiQuality(detailProseWall.ui) ?? '', /ui-detail|文字解说/);

  // Non-interactive plain HTML without controls/script is rejected
  assert.ok('error' in readChatUi('<div class="ui-stage">static only</div>'));

  // External resources & iframes must be rejected
  assert.ok('error' in readChatUi('<script src="https://evil.example/x.js"></script><div>x</div>'));
  assert.ok('error' in readChatUi('<link rel="stylesheet" href="https://cdn.example/a.css"><div>x</div>'));
  assert.ok('error' in readChatUi('<iframe src="https://example.com"></iframe>'));
  assert.ok('error' in readChatUi('plain text without markup'));

  // Streaming unclosed reading-ui shows loading skeleton, closed shows ui figure
  assert.deepEqual(
    splitAnswerFigures('核心原理如下。\n\n```reading-ui\n<!-- title: 流转 -->\n<div>loading', true),
    [
      { at: 0, kind: 'prose', text: '核心原理如下。\n' },
      { at: 2, kind: 'ui-loading' },
    ],
  );
  const parts = splitAnswerFigures('核心原理如下。\n\n' + uiBlock);
  assert.equal(parts.length, 2);
  assert.equal(parts[1]?.kind, 'ui');
  if (parts[1]?.kind === 'ui') assert.equal(parts[1].ui.title, 'Forge V2.0 训练数据流');

  // Intent validation accepts kinetic reading-ui, strips stray raw html blocks, and rejects text-card-only UI
  assert.equal(hasInteractiveAnswer(uiBlock), true);
  assert.deepEqual(validateWidgetAnswer('先看数据流。\n\n' + uiBlock), { answer: '先看数据流。\n\n' + uiBlock });
  assert.deepEqual(validateWidgetAnswer(html + '\n\n' + uiBlock), { answer: uiBlock });
  assert.ok('error' in validateWidgetAnswer('```reading-ui\n<div class="ui-stage"><button>仅文字卡片</button></div>\n```'));
  assert.ok('error' in validateWidgetAnswer('```reading-ui\n<iframe src="x"></iframe>\n```'));
});

test('automatic diagrams stream prose and repair inert controls once without repeating the answer', async () => {
  const bad = ['```reading-ui', '<svg viewBox="0 0 100 40"></svg><button>无效按钮</button>', '```'].join('\n');
  const parts = [['正文 [E1]\n', '``', '`read', 'ing-ui\n', bad.split('\n').slice(1).join('\n'), '\n结论。'], ['正文 [E1]\n', visual]];
  let calls = 0;
  const model = modelFromConfig({
    baseUrl: 'http://localhost:9000/v1', model: 'kimi-k3.1-pro', interactiveVisuals: true,
    fetchImpl: async (_url, init) => {
      if (calls) assert.match(String(init?.body), /缺少交互事件/);
      const events = parts[calls++]!.map((content, i, all) => 'data: ' + JSON.stringify({
        choices: [{ delta: { content }, finish_reason: i === all.length - 1 ? 'stop' : null }],
      }) + '\n\n').join('');
      return new Response(events + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const chunks: AnswerChunk[] = [];
  for await (const chunk of model({ id: 'auto-repair', question: '解释这个过程' }, context, new AbortController().signal)) {
    chunks.push(chunk);
    if (visible(chunks) === '正文 [E1]\n' && chunks.length === 1) assert.equal(calls, 1);
  }
  assert.equal(calls, 2);
  assert.equal(visible(chunks), '正文 [E1]\n' + visual + '\n结论。');
  assert.ok('error' in validateWidgetAnswer(visual + '\n' + bad));
});
