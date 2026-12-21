import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHub } from '../../hub/server.ts';
import { HUB_URL } from '../../../shared/protocol.ts';
import { accountDefaults, accountProxy, accountWorker } from '../electron/account-service.mjs';
import { stageAccounts } from './package-accounts.mjs';

const config = {
  project: 'https://lnyrwplnvahncnapiqcx.supabase.co',
  key: 'sb_publishable_test_only_sample_key',
};

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pellucid-package-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('desktop proxy resolution is limited to configured account origins', async () => {
  const calls = [];
  const resolve = origin => accountProxy(origin, [config.project,accountWorker,undefined], url => {
    calls.push(url);
    return 'DIRECT';
  });
  for (const invalid of ['https://other.test', config.project+'.other.test', accountWorker+'/account', config.project+'?code=secret'])
    assert.equal(await resolve(invalid), null);
  assert.equal(await resolve(config.project), 'DIRECT');
  assert.equal(await resolve(accountWorker), 'DIRECT');
  assert.deepEqual(calls, [config.project+'/',accountWorker+'/']);
  assert.equal(await accountProxy(accountWorker,[accountWorker],()=>{ throw Error('proxy offline'); }),null);
});

test('a clean installation exposes sign-in without enabling sync or contacting the cloud', async t => {
  const dir = sandbox(t);
  await stageAccounts(dir, async (url, options) => {
    assert.equal(url, accountWorker + '/console/config');
    assert.equal(options.redirect, 'error');
    return Response.json({ ...config, other: 'discard' });
  });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'account-service.json'), 'utf8')), config);
  const env = accountDefaults(dir, {}, {});
  let requests = 0;
  const hub = createHub({
    dataDir: dir, env, token: 'pair', settingsToken: 'private',
    openOAuth: async () => false,
    cloudFetch: async () => { requests++; throw Error('unexpected network request'); },
  });
  try {
    const headers = { host: new URL(HUB_URL).host, authorization: 'Bearer pair', 'x-pellucid-settings-token': 'private' };
    const status = await hub.inject({ method: 'GET', url: '/v1/status', headers });
    assert.equal(status.json().cloudConfigured, true);
    const cloud = await hub.inject({ method: 'GET', url: '/v1/cloud/status', headers });
    assert.equal(cloud.json().configured, true);
    assert.equal(cloud.json().filesAvailable, true);
    assert.deepEqual(cloud.json().oauthProviders, ['google', 'github']);
    assert.equal(cloud.json().enabled, false);
    assert.equal(cloud.json().email, undefined);
    assert.equal(requests, 0);
  } finally {
    await hub.close();
  }
});

test('custom services cannot inherit official credentials or file storage', async t => {
  const dir = sandbox(t);
  await stageAccounts(dir, async () => Response.json(config));
  for (const override of [
    { PELLUCID_SUPABASE_URL: 'https://custom.example' },
    { PELLUCID_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_other' },
    { PELLUCID_R2_WORKER_URL: 'https://files.example' },
    { PELLUCID_SUPABASE_URL: '' },
  ]) {
    assert.deepEqual(accountDefaults(dir, override, {}), {});
    assert.deepEqual(accountDefaults(dir, {}, override), {});
  }
  assert.equal(accountDefaults(dir, {}, { PELLUCID_OAUTH_PROVIDERS: '' }).PELLUCID_OAUTH_PROVIDERS, '');
});

test('invalid public settings fail the build while missing or damaged resources allow local use', async t => {
  const dir = sandbox(t);
  for (const value of [{ ...config, project: 'https://other.supabase.co' }, { ...config, key: 'sb_secret_test' }, {}]) {
    await assert.rejects(stageAccounts(dir, async () => Response.json(value)), /Unexpected/);
  }
  await assert.rejects(stageAccounts(dir, async () => new Response(null, { status: 403 })), /HTTP 403/);
  assert.deepEqual(accountDefaults(dir, {}, {}), {});
  writeFileSync(join(dir, 'account-service.json'), '{');
  assert.deepEqual(accountDefaults(dir, {}, {}), {});
});
