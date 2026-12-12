import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSearchQuery, parseBingHtml, parseDuckDuckGoHtml, searchWeb } from './web-search.ts';

test('buildSearchQuery enriches deictic or short questions with title/selection', () => {
  const q1 = buildSearchQuery('这篇文章的核心贡献是什么？', 'Components of Agent Memory');
  assert.match(q1, /Components of Agent Memory/);
  const q2 = buildSearchQuery('为什么', '', 'Sliding window attention reduces KV cache');
  assert.match(q2, /Sliding window attention/);
});

test('parseDuckDuckGoHtml decodes uddg redirect URLs and strips snippet tags', () => {
  const html = `
    <div class="result results_links">
      <h2 class="result__title">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.anthropic.com%2Fresearch&amp;rut=abc">Anthropic <b>Research</b></a>
      </h2>
      <a class="result__snippet" href="#">Detailed notes on <b>agent memory</b> architecture.</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.url, 'https://www.anthropic.com/research');
  assert.equal(parsed[0]!.title, 'Anthropic Research');
  assert.equal(parsed[0]!.snippet, 'Detailed notes on agent memory architecture.');
});

test('searchWeb falls back to Bing when DDG yields no results, supports Tavily, and degrades safely on error', async () => {
  const bingHtml = `
    <ol id="b_results">
      <li class="b_algo">
        <h2><a href="https://example.org/agent-memory">Agent Memory Guide</a></h2>
        <div class="b_caption"><p>Long-term memory patterns for LLM agents.</p></div>
      </li>
    </ol>
  `;
  assert.equal(parseBingHtml(bingHtml)[0]!.url, 'https://example.org/agent-memory');

  const fallbackFetch = (async (url: string) => {
    if (String(url).includes('duckduckgo.com')) return new Response('<html></html>', { status: 200 });
    return new Response(bingHtml, { status: 200 });
  }) as unknown as typeof fetch;

  const fallbackRes = await searchWeb('agent memory', { provider: 'auto', fetchImpl: fallbackFetch });
  assert.equal(fallbackRes.length, 1);
  assert.equal(fallbackRes[0]!.title, 'Agent Memory Guide');

  const tavilyFetch = (async () => new Response(JSON.stringify({
    results: [{ title: 'Tavily Result', url: 'https://tavily.com/doc', content: 'Verified snippet' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
  const tavilyRes = await searchWeb('agent memory', { provider: 'tavily', apiKey: 'tvly-test', fetchImpl: tavilyFetch });
  assert.equal(tavilyRes[0]!.url, 'https://tavily.com/doc');

  const failingFetch = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  const emptyRes = await searchWeb('agent memory', { provider: 'auto', fetchImpl: failingFetch });
  assert.deepEqual(emptyRes, []);

  const cnFallbackFetch = (async (url: string) => {
    const u = String(url);
    if (u.includes('duckduckgo.com') || u.includes('www.bing.com')) return new Response('<html></html>', { status: 200 });
    if (u.includes('cn.bing.com')) return new Response(bingHtml, { status: 200 });
    return new Response('', { status: 404 });
  }) as unknown as typeof fetch;
  const cnRes = await searchWeb('agent memory', { provider: 'auto', fetchImpl: cnFallbackFetch });
  assert.equal(cnRes.length, 1);
  assert.equal(cnRes[0]!.url, 'https://example.org/agent-memory');
});

test('parseDuckDuckGoHtml ignores out-of-range numeric HTML entities safely', () => {
  const html = `
    <div class="result results_links">
      <h2 class="result__title">
        <a class="result__a" href="https://example.org/entity">Safe &#99999999; &#x110000; &#x41;</a>
      </h2>
      <a class="result__snippet" href="#">Body &#999999999; ok</a>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(html);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]!.title, 'Safe &#99999999; &#x110000; A');
  assert.equal(parsed[0]!.snippet, 'Body &#999999999; ok');
});
