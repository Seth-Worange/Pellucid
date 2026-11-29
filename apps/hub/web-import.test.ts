import assert from 'node:assert/strict';
import test from 'node:test';
import { cacheMarkdownImages, fetchWebImage, fetchWebMetadata, fetchWebSource, htmlToMarkdown } from './web-import.ts';

test('htmlToMarkdown extracts article title, headings, code, links, and strips scripts/nav', () => {
  const html = `<!doctype html>
    <html>
      <head>
        <title>Site Name - Test Article</title>
        <meta property="og:title" content="Deep Dive into Transformers" />
        <script>alert("xss")</script>
      </head>
      <body>
        <nav><a href="/">Home</a></nav>
        <article>
          <h1>Deep Dive into Transformers</h1>
          <p>Attention is <strong>all</strong> you need. Read <a href="/paper">the paper</a> for details.</p>
          <pre><code class="language-python">def attn(q, k, v):\n    return q @ k.T</code></pre>
          <ul><li>Fast parallel training</li><li>Long-range context</li></ul>
        </article>
        <footer>Copyright 2026</footer>
      </body>
    </html>`;
  const result = htmlToMarkdown(html, 'https://example.com/posts/transformers');
  assert.equal(result.title, 'Deep Dive into Transformers');
  assert.match(result.markdown, /# Deep Dive into Transformers/);
  assert.match(result.markdown, /Attention is \*\*all\*\* you need/);
  assert.match(result.markdown, /\[the paper\]\(https:\/\/example\.com\/paper\)/);
  assert.match(result.markdown, /```python\ndef attn\(q, k, v\):/);
  assert.doesNotMatch(result.markdown, /alert\("xss"\)/);
  assert.doesNotMatch(result.markdown, /Copyright 2026/);
});

test('fetchWebSource blocks private/loopback URLs (SSRF protection)', async () => {
  await assert.rejects(
    () => fetchWebSource('http://127.0.0.1:37741/v1/status'),
    /局域网或本机地址/,
  );
  await assert.rejects(
    () => fetchWebSource('http://192.168.1.1/admin'),
    /局域网或本机地址/,
  );
});

test('fetchWebSource imports HTML and remote PDF via mocked fetch', async () => {
  const htmlFetch = (async () => new Response(
    '<article><h1>Hello Web</h1><p>This is a sufficiently long article paragraph imported directly from a pasted webpage link inside Pellucid.</p></article>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
  )) as unknown as typeof fetch;

  const web = await fetchWebSource('https://example.org/hello', htmlFetch);
  assert.equal(web.kind, 'web');
  if (web.kind === 'web') {
    assert.equal(web.title, 'Hello Web');
    assert.match(web.markdown, /imported directly from a pasted webpage link/);
  }

  const pdfBytes = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
  const pdfFetch = (async () => new Response(pdfBytes, {
    status: 200,
    headers: { 'content-type': 'application/pdf' },
  })) as unknown as typeof fetch;

  const pdf = await fetchWebSource('https://arxiv.org/pdf/2401.12345.pdf', pdfFetch);
  assert.equal(pdf.kind, 'pdf');
  if (pdf.kind === 'pdf') {
    assert.equal(pdf.title, '2401.12345');
    assert.equal(Buffer.from(pdf.base64, 'base64').toString('ascii').startsWith('%PDF-'), true);
  }
});

test('cancels an in-flight archive fetch when the caller stops', async () => {
  const controller = new AbortController();
  const fetchImpl: typeof fetch = async (_input, init) => {
    assert.ok(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    });
  };
  const pending = fetchWebSource('https://example.org/archive', fetchImpl, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('bounds metadata and archive streams before buffering the entire response', async () => {
  let cancelled = 0;
  const endless = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode('<title>Bounded title</title>')); },
    pull(controller) { controller.enqueue(new Uint8Array(32_768)); },
    cancel() { cancelled += 1; },
  }), { headers: { 'content-type': 'text/html' } });
  const meta = await fetchWebMetadata('https://example.org/metadata', endless);
  assert.equal(meta.title, 'Bounded title');
  assert.equal(cancelled, 1);
  await assert.rejects(fetchWebSource('https://example.org/archive', endless), /超过 6 MB/);
  assert.equal(cancelled, 2);
});

test('htmlToMarkdown prioritizes data-src over data: lazy placeholder and resolves relative image URLs', () => {
  const html = `<article>
    <h1>DIY LLM</h1>
    <p>Intro paragraph long enough to be selected as the main article body in our extraction heuristic.</p>
    <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" data-src="./images/arch.png" alt="Transformer" />
    <img src="/diy-llm/assets/flow.webp" alt="Flow" />
  </article>`;
  const res = htmlToMarkdown(html, 'https://datawhalechina.github.io/diy-llm/zh/ch01.html');
  assert.match(res.markdown, /!\[Transformer\]\(https:\/\/datawhalechina\.github\.io\/diy-llm\/zh\/images\/arch\.png\)/);
  assert.match(res.markdown, /!\[Flow\]\(https:\/\/datawhalechina\.github\.io\/diy-llm\/assets\/flow\.webp\)/);
});

test('fetchWebImage validates image response, blocks SSRF, and cacheMarkdownImages rewrites local assets', async () => {
  await assert.rejects(() => fetchWebImage('http://127.0.0.1/secret.png'), /局域网或本机地址/);
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  const imgFetch = (async () => new Response(pngHeader, {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as unknown as typeof fetch;

  const proxied = await fetchWebImage('https://example.org/pic.png', 'https://example.org/', imgFetch);
  assert.equal(proxied.mime, 'image/png');
  assert.equal(proxied.buffer.length, pngHeader.length);

  const rewritten = await cacheMarkdownImages(
    'Text\n\n![Diagram](https://example.org/pic.png)\n',
    'https://example.org/',
    () => `${'a'.repeat(64)}.png`,
    imgFetch,
  );
  assert.match(rewritten, new RegExp(`!\\[Diagram\\]\\(assets/${'a'.repeat(64)}\\.png\\)`));

  const meta = await fetchWebMetadata('https://example.org/docs/', (async () => new Response(
    '<html><head><title>DIY LLM Docs</title></head><body></body></html>',
    { status: 200, headers: { 'content-type': 'text/html' } },
  )) as unknown as typeof fetch);
  assert.equal(meta.kind, 'link');
  assert.equal(meta.title, 'DIY LLM Docs');
});
