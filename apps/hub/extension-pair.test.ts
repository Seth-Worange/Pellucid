import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EXTENSION_ID, EXTENSION_PUBLIC_KEY } from '../../shared/extension-identity.ts';
import { HUB_URL } from '../../shared/protocol.ts';
import { createHub } from './server.ts';

test('bundled extension ID matches the public key embedded by the Windows installer', () => {
  const id = createHash('sha256').update(Buffer.from(EXTENSION_PUBLIC_KEY, 'base64')).digest('hex')
    .slice(0, 32).replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, EXTENSION_ID);
});

test('pairing is restricted to the bundled origin, single-use and explicitly approved', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pellucid-pair-'));
  const origin = 'chrome-extension://' + EXTENSION_ID;
  const asked = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<boolean>();
  let prompts = 0;
  const hub = createHub({ token: 'reader-access', settingsToken: 'desktop-only', dataDir,
    confirmExtension: async code => {
      if (++prompts > 1) return false;
      asked.resolve(code);
      return answer.promise;
    } });
  t.after(async () => { await hub.close(); await rm(dataDir, { recursive: true, force: true }); });
  const post = (from: string, code = '104857') => hub.inject({ method: 'POST', url: '/extension-pair',
    headers: { host: new URL(HUB_URL).host, origin: from }, payload: { code } });
  for (const other of ['', 'https://example.org', HUB_URL, 'chrome-extension://' + 'b'.repeat(32)]) {
    assert.equal((await post(other)).statusCode, 403);
  }
  assert.equal((await post(origin, 'hello')).statusCode, 400);
  assert.equal(prompts, 0);
  const pending = post(origin).then(result => result.json());
  assert.equal(await asked.promise, '104857');
  assert.equal((await post(origin)).statusCode, 409);
  answer.resolve(true);
  assert.deepEqual(await pending, { token: 'reader-access' });
  const replay = await post(origin);
  assert.equal(replay.statusCode, 403);
  assert.equal(replay.json().token, undefined);
  assert.equal(prompts, 2);
});
