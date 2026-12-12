import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canRecoverChatScene, sceneSource, sceneTopicExcerpt } from '../../shared/chat-recovery.ts';
import { HUB_URL, type ContextPreview } from '../../shared/protocol.ts';
import { createHub } from './server.ts';

test('only offer a historical reply a diagram when the user sought a visual explanation', () => {
  const html = '<!doctype html><html><body><input type="range"></body></html>';
  const plain = '选 A 继续解释训练，选 B 继续解释推理。';
  assert.equal(canRecoverChatScene('用交互的方式讲解呢', plain), true);
  assert.equal(canRecoverChatScene('不不，不是这个交互意思，是形象化的交互组件', html), true);
  assert.equal(canRecoverChatScene('请讲解论文中探测的原理', html), true);
  assert.equal(canRecoverChatScene('讲解上述机制', '```jsx\nexport default () => <button>切换</button>\n```'), true);
  assert.equal(canRecoverChatScene('给我 HTML 代码', html), false);
  assert.equal(canRecoverChatScene('解释下面的 HTML', html), false);
  assert.equal(canRecoverChatScene('只用文字讲解原理', html), false);
  assert.equal(canRecoverChatScene('请讲解论文的结论', plain), false);
  const rendered = ['```reading-scene', JSON.stringify({ title: '信号',
    nodes: ['发射机', '接收机'], states: [
      { label: '发射', active: [0], detail: '信号从发射机输出。' }, { label: '接收', active: [1], detail: '接收机采集信号。' },
    ] }), '```'].join('\n');
  assert.equal(canRecoverChatScene('用交互的方式讲解呢', rendered), false);
});

test('recovery gets topic text from the chosen answer version and ephemeral replies without changing the original question', async t => {
  const html = ['```html', '<html><head><style>.unused { color:red }</style><title>回波的往返时间</title></head>',
    '<body><p>比较近目标和远目标 [E9]。</p><script>console.log(42)</script></body></html>', '```'].join('\n');
  const clue = sceneTopicExcerpt(html);
  assert.match(clue, /回波的往返时间/);
  assert.match(clue, /近目标和远目标/);
  assert.doesNotMatch(clue, /unused|\[E9\]|console|<html/);
  assert.ok(sceneTopicExcerpt('很长的旧回复'.repeat(20_000)).length <= 1_200);
  const dir = await mkdtempDisposable(join(tmpdir(), 'pellucid-recover-'));
  const token = randomUUID();
  const contexts: ContextPreview[] = [];
  let answer = html;
  const hub = createHub({ dataDir: dir.path, token, answer: async function* (_input, context) {
    contexts.push(context); yield answer;
  } });
  t.after(async () => { await hub.close(); await dir.remove(); });
  const call = (method: 'POST' | 'GET', url: string, payload?: object) =>
    hub.inject({ method, url, payload, headers: { host: new URL(HUB_URL).host, authorization: 'Bearer ' + token } });
  const { source } = (await call('POST', '/v1/captures', { url: 'https://example.org/test', title: '波形', markdown: '根据延时测距。' })).json();
  const path = '/v1/sources/' + source.id;
  const original = { id: randomUUID(), question: '这样讲解呢' };
  const revision = { replaceTurnId: original.id, question: original.question };
  assert.equal((await call('POST', path + '/ask', original)).statusCode, 200);
  answer = '无关答复';
  const later = { id: randomUUID(), question: '另一个话题' };
  await call('POST', path + '/ask', later);
  await call('POST', path + '/ask', { ...revision, id: randomUUID() });
  assert.equal(contexts.at(-1)?.sceneExcerpt, undefined);
  answer = '图解';
  await call('POST', path + '/ask', { ...revision, id: randomUUID(), presentation: 'scene', sceneSource: sceneSource(html) });
  assert.equal(contexts.at(-1)?.sceneExcerpt, clue);
  assert.equal(contexts.at(-1)?.history.length, 0);
  const reading = (await call('GET', path)).json().reading;
  assert.equal(reading.turns[0].question, original.question);
  assert.equal(reading.turns[0].revisions[0].answer, html);
  assert.equal(reading.turns[1].id, later.id);
  const temporary = '临时例子：往返两次的时间 [W3]。';
  await call('POST', path + '/ask', { ...revision, replaceTurnId: randomUUID(), id: randomUUID(), ephemeral: true,
    presentation: 'scene', sceneSource: sceneSource(temporary, true) });
  assert.equal(contexts.at(-1)?.sceneExcerpt, '临时例子：往返两次的时间 。');
  assert.equal((await call('GET', path)).json().reading.turns.length, 2);
});
