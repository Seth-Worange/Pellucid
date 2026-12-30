import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ContextPreview } from '../../shared/protocol.ts';
import { initialEvidenceBudget, materialBudget } from './context-budget.ts';
import { recentHistory } from './conversation-window.ts';
import { EXCHANGE_OVERHEAD } from '../../shared/history-window.ts';
import { createHub } from './server.ts';
import { createRuntimeConfig } from './settings.ts';

test('model metadata replaces legacy character limits, including after restart and an endpoint switch', () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-auto-'));
  try {
    const path = join(dir.path, 'settings.json');
    writeFileSync(path, JSON.stringify({ aiContextChars: 4000, autoSourceTitle: false }));
    const options = { dataDir: dir.path, env: { PELLUCID_AI_CONTEXT_CHARS: '6000' } };
    const runtime = createRuntimeConfig(options);
    assert.ok(!('aiContextChars' in runtime.view()));
    assert.equal(materialBudget(runtime.contextWindow(), ''), 24000);
    runtime.update({ aiProtocol: 'openai', aiBaseUrl: 'http://localhost:1234/v1',
      aiModel: 'text-only', aiModelContextWindow: 8192, aiVisionModel: 'images',
      aiFavoriteModels: [{ id: 'images', capabilities: { contextWindow: 32768 } }] });
    assert.equal(runtime.contextWindow(), 8192);
    assert.equal(runtime.contextWindow(undefined, true), 32768);
    assert.equal(runtime.contextWindow('images'), 32768);
    assert.equal(runtime.contextWindow('unknown'), undefined);
    assert.equal(createRuntimeConfig(options).contextWindow(), 8192);
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(saved.autoSourceTitle, false);
    assert.ok(!('aiContextChars' in saved));
    runtime.update({ aiBaseUrl: 'http://localhost:1235/v1' });
    assert.equal(runtime.contextWindow(), undefined);
    assert.equal(runtime.contextWindow('images'), undefined);
    assert.equal(runtime.view().aiFavoriteModels[0]?.id, 'images');
  } finally { dir.remove(); }
});

test('a CLI-reported limit stays scoped to the reporting model and connection', () => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-auto-'));
  try {
    const runtime = createRuntimeConfig({ dataDir: dir.path });
    runtime.update({ aiProtocol: 'claude-cli', aiModel: 'model-a', aiFavoriteModels: [{ id: 'model-b' }] });
    const scope = runtime.modelScope;
    runtime.observeWindow(scope, 'model-b', 16000);
    assert.equal(runtime.contextWindow('model-b'), 16000);
    assert.equal(runtime.contextWindow(), undefined);
    runtime.update({ aiModel: 'model-b' });
    runtime.observeWindow(scope, 'model-b', 4096);
    assert.equal(runtime.contextWindow(), undefined);
    runtime.observeWindow(runtime.modelScope, undefined, 32000);
    assert.equal(runtime.contextWindow(), 32000);
    runtime.update({ aiProtocol: 'openai', aiBaseUrl: 'http://localhost:1234/v1' });
    assert.equal(runtime.contextWindow(), undefined);
  } finally { dir.remove(); }
});

test('preview follows the requested model and rejects an oversized edit before any model call', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'pellucid-auto-'));
  const token = randomUUID(), settingsToken = randomUUID();
  let calls = 0;
  const hub = createHub({ dataDir: dir.path, token, settingsToken, aiFetch: async () => {
    calls++;
    throw Error('Unexpected model request');
  } });
  t.after(async () => { await hub.close(); dir.remove(); });
  const send = (url: string, payload: Record<string, unknown>, method: 'POST' | 'PUT' = 'POST') => hub.inject({
    method, url: '/v1' + url, payload,
    headers: { host: '127.0.0.1:37741', authorization: 'Bearer ' + token, 'x-pellucid-settings-token': settingsToken },
  });
  const settings = await send('/settings', { aiProtocol: 'openai', aiBaseUrl: 'http://localhost:1234/v1',
    aiModel: 'small', aiModelContextWindow: 4096, aiContextChars: 120000,
    aiFavoriteModels: [{ id: 'large', capabilities: { contextWindow: 64000 } }] }, 'PUT');
  assert.equal(settings.statusCode, 200, settings.body);
  const markdown = Array.from({ length: 80 }, (_, i) => 'Sample ' + i + ' ' + '正文'.repeat(48)).join('\n\n');
  const source = await send('/local/markdown', { markdown });
  const base = '/sources/' + source.json().source.id;
  const input = { id: randomUUID(), question: 'Explain Sample' };
  async function preview(model?: string) {
    const result = await send(base + '/context', { ...input, model });
    assert.equal(result.statusCode, 200, result.body);
    return result.json<ContextPreview>();
  }
  const chars = (context: ContextPreview) => context.citations.reduce((n, c) => n + c.text.length, 0);
  const small = await preview(), large = await preview('large');
  assert.ok(chars(small) > 0 && chars(small) <= 2048 - input.question.length);
  assert.ok(chars(large) > 7000);
  assert.equal((await preview()).hash, small.hash);
  const saved = await send(base + '/note', { body: markdown, baseRevision: 0 }, 'PUT');
  assert.equal(saved.statusCode, 200, saved.body);
  const ask = await send(base + '/ask', { ...input, noteDraft: { mode: 'replace', revision: 1 } });
  assert.equal(ask.statusCode, 400);
  assert.match(ask.body, /笔记较长/);
  assert.equal(calls, 0);
});

test('bound material after question and images, then retain only complete recent turns', () => {
  assert.equal(materialBudget(8192, 'test', 1), 3068);
  assert.equal(materialBudget(1_000_000, ''), 120000);
  assert.throws(() => materialBudget(1024, 'x'.repeat(512)), { status: 400 });
  const turns = [{ question: 'first', answer: 'a'.repeat(1000) }, { question: 'last', answer: 'b' }];
  const fit = 5 + EXCHANGE_OVERHEAD;
  assert.deepEqual(recentHistory(turns, fit).turns, [turns[1]]);
  assert.equal(recentHistory(turns, fit).used, fit);
  assert.deepEqual(recentHistory(turns, fit - 1).turns, []);
});

test('first retrieval scales with model capacity while preserving explicit selections', () => {
  const input = { id: 'q', question: 'Compare' };
  const amount = (size: number) => initialEvidenceBudget(input, materialBudget(size, input.question), 0);
  assert.ok(amount(8192) < amount(32000));
  assert.ok(amount(32000) < amount(64000));
  assert.ok(amount(64000) < amount(128000));
  assert.equal(initialEvidenceBudget(input, 30000, 21000), 21000);
  assert.equal(initialEvidenceBudget(input, 3000, 5000), 3000);
});
