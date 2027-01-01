import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { knownCodexContextWindow, listCodexModels } from './local-ai.ts';

test('Codex windows use only discovered model IDs and tolerate an unavailable local cache', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pellucid codex windows '));
  const { PATH, CODEX_HOME } = process.env;
  t.after(async () => {
    if (PATH === undefined) delete process.env.PATH;
    else process.env.PATH = PATH;
    if (CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = CODEX_HOME;
    // Windows may still hold the .cmd wrapper while the test CLI exits.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const windows = process.platform === 'win32';
  const fixture = join(dir, windows ? 'fixture.cjs' : 'codex');
  await writeFile(fixture, `#!/usr/bin/env node
const data = [{id:'menu', model:'main', isDefault:true}, {id:'direct', contextWindow:8192},
  {id:'other', context_window:32000, effective_context_window_percent:90},
  {id:'bad'}, {id:'hidden', hidden:true}];
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {method,id} = JSON.parse(line);
  if (id) console.log(JSON.stringify({id, result: method === 'model/list' ? {data} : {account:{}}}));
});
`, { mode: 0o755 });
  if (windows) await writeFile(join(dir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  process.env.PATH = [dir, PATH].join(delimiter);
  process.env.CODEX_HOME = dir;
  const cache = join(dir, 'models_cache.json');
  const scan = () => listCodexModels(AbortSignal.timeout(15_000));
  await scan();
  assert.equal(knownCodexContextWindow(), undefined);
  assert.equal(knownCodexContextWindow('direct'), 8192);
  assert.equal(knownCodexContextWindow('other'), 28800);

  const json = JSON.stringify({ models: [
    {slug:'main', context_window:272000, max_context_window:872000, effective_context_window_percent:95, description:'private'},
    {slug:'direct', context_window:99999}, {slug:'bad', context_window:32000, effective_context_window_percent:101},
    {slug:'hidden', context_window:99999}, {slug:'missing', context_window:99999},
  ] });
  await writeFile(cache, json);
  assert.equal(knownCodexContextWindow(), undefined, 'no cache reads on individual turns');
  const models = await scan();
  assert.doesNotMatch(JSON.stringify(models), /private/);
  for (const id of [undefined, '', 'main']) assert.equal(knownCodexContextWindow(id), 258400);
  for (const id of ['menu', 'Main', 'bad', 'hidden', 'missing']) assert.equal(knownCodexContextWindow(id), undefined);
  assert.equal(knownCodexContextWindow('direct'), 8192);

  for (const contents of ['{', json + ' '.repeat(4 * 1024 * 1024)]) {
    await writeFile(cache, contents);
    await scan();
    assert.equal(knownCodexContextWindow(), undefined);
    assert.equal(knownCodexContextWindow('direct'), 8192);
  }
});
