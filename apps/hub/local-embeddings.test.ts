import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import { test, type TestContext } from 'node:test';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { localEmbeddings } from './local-embeddings.ts';

const model = 'intfloat/multilingual-e5-small';
const config = { PELLUCID_E5_MODEL: model, PELLUCID_E5_PORT: '1234' };
const valid = JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] });

async function fixture(t: TestContext, handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const client = localEmbeddings({ ...config, PELLUCID_E5_PORT: String(address.port) })!;
  t.after(() => client.close());
  return client;
}

test('E5 requires a model ID and a decimal port, never a configurable URL', () => {
  for (const port of [undefined, '', '0', '-1', '65536', '1e3', '80/other', '1234@example.org'])
    assert.equal(localEmbeddings({ ...config, PELLUCID_E5_PORT: port }), undefined);
  for (const id of [undefined, ' ', 'a\nb', 'https://example.org/model', '../model', 'x'.repeat(257)])
    assert.equal(localEmbeddings({ ...config, PELLUCID_E5_MODEL: id }), undefined);
  assert.ok(localEmbeddings({ ...config, PELLUCID_E5_MODEL: 'my-e5:latest', PELLUCID_E5_PORT: '65535' }));
});

test('direct loopback preserves prefixes, restores index order and returns unit vectors', async t => {
  const previous = getGlobalDispatcher();
  const blocked = new MockAgent();
  blocked.disableNetConnect();
  setGlobalDispatcher(blocked);
  t.after(async () => { setGlobalDispatcher(previous); await blocked.close(); });
  let received, requestBody = '';
  const embed = await fixture(t, async (req, res) => {
    received = [req.method, req.url, req.socket.remoteAddress, req.headers.authorization, req.headers['proxy-authorization'], req.headers.cookie];
    req.setEncoding('utf8');
    for await (const chunk of req) requestBody += chunk;
    res.end(JSON.stringify({ data: [{ index: 1, embedding: [0, -5] }, { index: 0, embedding: [3, 4] }] }));
  });
  const input = ['query: 训练', 'passage: example'];
  const vectors = await embed(input, AbortSignal.timeout(3000));
  assert.deepEqual(received, ['POST', '/v1/embeddings', '127.0.0.1', undefined, undefined, undefined]);
  assert.deepEqual(JSON.parse(requestBody), { model, input, encoding_format: 'float' });
  assert.deepEqual(vectors, [new Float32Array([0.6, 0.8]), new Float32Array([0, -1])]);
});

test('invalid or cancelled batches never dispatch and an in-flight body can be cancelled', async t => {
  let calls = 0;
  const started = Promise.withResolvers<void>();
  const embed = await fixture(t, (_req, res) => {
    calls++;
    res.write('{');
    started.resolve();
  });
  for (const batch of [[], [' '], ['a'.repeat(1801)], Array(33).fill('x')])
    await assert.rejects(embed(batch, AbortSignal.timeout(3000)), /batch/);
  await assert.rejects(embed(['x'], AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, 0);
  const controller = new AbortController();
  const pending = embed(['x'], AbortSignal.any([controller.signal, AbortSignal.timeout(3000)]));
  await Promise.race([started.promise, pending]);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('redirects, HTTP errors, and oversized declared or streamed responses fail closed', async t => {
  let calls = 0;
  const embed = await fixture(t, (req, res) => {
    calls++;
    if (req.url !== '/v1/embeddings') { res.end(valid); return; }
    if (calls === 1) res.writeHead(307, { location: '/leak' });
    else if (calls === 2) res.writeHead(500);
    else if (calls === 3) res.setHeader('content-length', 3 * 1024 * 1024);
    else res.write(' '.repeat(2 * 1024 * 1024));
    res.end(valid);
  });
  for (let i = 0; i < 4; i++) await assert.rejects(embed(['query: x'], AbortSignal.timeout(3000)));
  assert.equal(calls, 4);
});

test('malformed payloads and invalid vectors reject the entire batch', async t => {
  let response = '';
  const embed = await fixture(t, (_req, res) => res.end(response));
  const row = { index: 0, embedding: [3, 4] };
  const invalid = [
    'PRIVATE_TEXT', 'null', '{}', '{"data":[null,null]}', JSON.stringify({ data: [row] }),
    ...[0, -1, 2, 0.5, '1'].map(index => JSON.stringify({ data: [row, { ...row, index }] })),
    ...[[], [0, 0], ['1', 0], [1, null], [1, 0, 0], 'base64'].map(embedding =>
      JSON.stringify({ data: [row, { index: 1, embedding }] })),
    '{"data":[{"index":0,"embedding":[1,0]},{"index":1,"embedding":[1e999,0]}]}',
  ];
  for (response of invalid) {
    await assert.rejects(embed(['a', 'b'], AbortSignal.timeout(3000)), err =>
      err instanceof Error && err.message.startsWith('Invalid ') && !err.message.includes('PRIVATE_TEXT'));
  }
});
