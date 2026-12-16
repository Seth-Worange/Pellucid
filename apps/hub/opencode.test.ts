import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCodeBase, openCodePlan, type OpenCodeCatalog } from '../../shared/opencode.ts';
import { fetchOpenCodeCatalog, modelFromConfig } from './ai.ts';
import { createHub } from './server.ts';
import { createRuntimeConfig } from './settings.ts';

const chat = (api: string) => ({
  type: 'chat', api: { [api]: { base_url: 'https://untrusted.example/api' } }, limit: { context: 200000 },
});
const free = { ...chat('chat-completions'), cost: { text: { input: { price: 0 }, output: { price: 0 } } } };
const standard = openCodeBase('opencode', 'openai');
const go = openCodeBase('opencode-go', 'openai');

test('OpenCode refresh distinguishes expired Go, restricted free chat and usable paid models', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-opencode-'));
  let calls = 0;
  const aiFetch: typeof fetch = async (url, init) => {
    assert.equal(String(url), 'https://opencode.ai/console/api/v1/models');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-key');
    assert.equal(init?.redirect, 'error');
    calls++;
    return Response.json({
      ...(calls === 1 ? { 'opencode-go': { models: { shared: free } } } : {}),
      opencode: { models: {
        ...(calls >= 3 ? { shared: chat('responses'), claude: chat('messages'), vision: chat('generate-content') } : {}),
        pickle: free, 'other-free': chat('responses'), disabled: { ...chat('messages'), disabled: true },
        embed: { type: 'embedding' }, decision: { type: 'decision' },
      } },
      'console-custom': { models: { hidden: chat('messages') } },
    });
  };
  const hub = createHub({ dataDir, token: 't'.repeat(48), settingsToken: 's'.repeat(48), aiFetch });
  t.after(async () => { await hub.close(); await rm(dataDir, { recursive: true, force: true }); });
  async function request(method: 'PUT' | 'POST', payload: object) {
    const res = await hub.inject({
      method, url: method === 'PUT' ? '/v1/settings' : '/v1/models/list', payload,
      headers: { host: '127.0.0.1:37741', authorization: 'Bearer ' + 't'.repeat(48), 'x-pellucid-settings-token': 's'.repeat(48) },
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.body.includes('fixture-key'));
    return res.json();
  }
  await request('PUT', { aiBaseUrl: go, aiKey: 'fixture-key', aiModel: 'shared', aiProtocol: 'openai' });
  const refresh = async (): Promise<OpenCodeCatalog> => (await request('POST', { aiBaseUrl: go })).openCode;
  assert.equal((await refresh())['opencode-go'][0].id, 'shared');
  assert.deepEqual(await refresh(), { 'opencode-go': [], opencode: [], restrictedFree: 2 });
  const catalog = await refresh();
  assert.deepEqual(catalog.opencode.map(m => m.protocol), ['anthropic', 'openai-responses', 'gemini']);
  assert.equal(catalog.opencode[0].capabilities?.contextWindow, 200000);
  assert.equal((await request('PUT', {})).settings.aiBaseUrl, go);
  const saved = await request('PUT', { aiBaseUrl: standard, aiModel: 'shared', aiOpenCodeModels: catalog.opencode,
    aiFavoriteModels: [{ id: 'removed' }, { id: 'claude' }] });
  assert.equal(saved.status.aiProtocol, 'openai-responses');
  assert.equal(saved.settings.aiFavoriteModels.length, 2);
  assert.deepEqual(saved.status.aiFavoriteModels.map((m: { id: string }) => m.id), ['claude']);
  const changed = await request('PUT', { aiModel: 'claude' });
  assert.equal(changed.settings.aiBaseUrl, 'https://opencode.ai/inference/anthropic/v1');
  assert.equal(changed.settings.aiProtocol, 'anthropic');
  assert.equal(changed.settings.hasAiKey, true);
  const runtime = createRuntimeConfig({ dataDir });
  assert.equal(runtime.resolveKeyForEndpoint('https://opencode.ai/zen/v1'), 'fixture-key');
  assert.equal(runtime.resolveKeyForEndpoint('https://opencode.ai/inference/custom/abc'), '');
  assert.equal(runtime.resolveKeyForEndpoint('https://opencode.ai.example.com/zen/v1'), '');
  assert.equal(openCodePlan('https://opencode.ai/zen/go/v1/'), 'opencode-go');
  assert.equal((await request('PUT', { aiBaseUrl: 'https://example.com/v1' })).settings.hasAiKey, false);
  assert.equal(calls, 3);
});

test('OpenCode permission errors never fall back to public catalogs', async () => {
  const signal = AbortSignal.timeout(2000);
  await assert.rejects(fetchOpenCodeCatalog('key', signal, async () => new Response(null, { status: 403 })), /Models/);
  await assert.rejects(fetchOpenCodeCatalog('key', signal, async () => Response.json({ opencode: {} })), /格式异常/);
});

test('OpenCode override selects Gemini within the original plan and uses Console auth', async () => {
  const requests: { url: string; headers: Headers }[] = [];
  const answer = modelFromConfig({ baseUrl: go, model: 'primary', apiKey: 'test', protocol: 'openai',
    openCodeModels: [{ id: 'secondary', protocol: 'gemini' }],
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response('data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } });
    },
  });
  const stream = answer({ id: '1', question: 'title', model: 'secondary' },
    { sourceId: 's', versionId: 'v', hash: '', title: '', citations: [], history: [], imageAssets: [] },
    AbortSignal.timeout(3000), undefined, undefined, 'conversation');
  for await (const _chunk of stream) { /* drain */ }
  assert.equal(requests.length, 1);
  assert.ok(requests[0].url.startsWith('https://opencode.ai/inference/go/google/v1beta/models/secondary:streamGenerateContent'));
  assert.equal(requests[0].headers.get('authorization'), 'Bearer test');
  assert.ok(requests[0].headers.has('x-opencode-session'));
});
