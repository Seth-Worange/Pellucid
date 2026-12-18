import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUpdates, updateHistory } from '../electron/updates.mjs';

function fixture(t, overrides = {}) {
  let loads = 0;
  const installs = [];
  const states = [];
  const file = { url: 'Pellucid-Setup-0.1.8.exe', sha512: createHash('sha512').update('installer').digest('base64') };
  const service = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '0.1.8', files: [file] } }),
    downloadUpdate: async () => {
      service.emit('download-progress', { percent: 42.5 });
      return ['setup.exe'];
    },
    quitAndInstall: (...args) => installs.push(args),
  });
  const updates = createUpdates({
    version: '0.1.7', automatic: true, persist() {},
    load: () => { loads++; return service; }, notify: state => states.push(state),
    stopHub: async () => true, checkFile: async () => true, ...overrides,
  });
  t.after(updates.dispose);
  return { run: updates.run, service, file, installs, states, loads: () => loads };
}

test('lazy update checks coalesce, wait for explicit restart and honor a busy Hub', async t => {
  let busy = true;
  const { run, installs, states, service, loads } = fixture(t, { stopHub: async () => !busy });
  assert.equal(loads(), 0);
  await run('install');
  await Promise.all([run('background'), run('check')]);
  assert.equal(service.autoInstallOnAppQuit, false);
  assert.deepEqual(states.map(s => s.phase), ['checking', 'available', 'downloading', 'downloading', 'ready']);
  assert.equal(states[3].percent, 42);
  assert.equal((await run('install')).blocked, true);
  assert.deepEqual(installs, []);
  busy = false;
  await Promise.all([run('install'), run('install')]);
  assert.deepEqual(installs, [[true, true]]);
});

test('an unsafe library blocks install before shutdown or any change to update history', async t => {
  let safe = false, stops = 0, historyWrites = 0;
  const { run, installs } = fixture(t, {
    canInstall: async () => safe,
    stopHub: async () => { stops++; return true; },
    history: { beforeInstall: () => { historyWrites++; } },
  });
  await run('check');
  const blocked = await run('install');
  assert.equal(blocked.phase, 'ready');
  assert.equal(blocked.reason, 'storage');
  assert.equal(stops, 0);
  assert.equal(historyWrites, 0);
  assert.deepEqual(installs, []);
  safe = true;
  await run('install');
  assert.equal(stops, 1);
  assert.equal(historyWrites, 1);
  assert.deepEqual(installs, [[true, true]]);
});

test('skip intermediate installations and revalidate pending releases without a second identical download', async t => {
  const { run, service, installs, file } = fixture(t, { version: '0.1.11', automatic: false });
  let latest = '0.1.12';
  const fetched = [];
  service.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: {
    version: latest, files: [{ ...file, url: 'Pellucid-Setup-' + latest + '.exe' }],
  } });
  service.downloadUpdate = async () => { fetched.push(latest); return ['setup.exe']; };
  await run('check');
  latest = '0.1.14';
  assert.equal((await run('download')).next, latest);
  assert.equal((await run('check')).phase, 'ready');
  latest = '0.1.15';
  assert.equal((await run('install')).phase, 'ready');
  assert.deepEqual(installs, []);
  assert.deepEqual(fetched, ['0.1.14', '0.1.15']);
  await run('install');
  assert.equal(installs.length, 1);
});

test('manual mode rechecks the cached file before shutting down the Hub', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'pellucid-update-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const cache = join(folder, 'pellucid-updater', 'pending');
  await mkdir(cache, { recursive: true });
  const path = join(cache, 'Pellucid-Setup-0.1.8.exe');
  let stops = 0;
  const { run, service, installs } = fixture(t, {
    checkFile: undefined, stopHub: async () => { stops++; return true; },
  });
  service.downloadUpdate = async () => {
    await writeFile(path, 'installer');
    return [path];
  };
  assert.equal((await run('disable')).automatic, false);
  assert.equal((await run('check')).phase, 'available');
  assert.equal((await run('download')).phase, 'ready');
  await writeFile(path, 'changed');
  assert.equal((await run('install')).phase, 'failed');
  assert.equal(stops, 0);
  await assert.rejects(access(path), { code: 'ENOENT' });
  assert.deepEqual(installs, []);
  await run('check');
  await run('download');
  assert.equal((await run('install')).phase, 'installing');
  assert.equal(stops, 1);
  assert.equal(installs.length, 1);
});

test('background updates wait for startup and cancel future checks when disabled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, loads } = fixture(t);
  t.mock.timers.tick(3499);
  assert.equal(loads(), 0);
  await run('disable');
  t.mock.timers.tick(12 * 60 * 60 * 1000);
  assert.equal(loads(), 0);
  await run('enable');
  t.mock.timers.tick(1000);
  assert.equal(loads(), 1);
});

test('interrupted download can be retried without quitting or touching the Hub', async t => {
  const { run, service, installs } = fixture(t, { stopHub: () => assert.fail('no shutdown during download') });
  const good = service.downloadUpdate;
  service.downloadUpdate = async () => { throw new Error('disconnected'); };
  const interrupted = await run('check');
  assert.equal(interrupted.phase, 'failed');
  assert.equal(interrupted.next, '0.1.8');
  service.downloadUpdate = good;
  assert.equal((await run('check')).phase, 'ready');
  assert.deepEqual(installs, []);
});

test('the toolbar only retains a retry target after a validated update', async t => {
  const { run, service } = fixture(t);
  service.downloadUpdate = async () => { throw Error('offline'); };
  assert.equal((await run('background')).next, '0.1.8');
  service.checkForUpdates = async () => { throw Error('offline'); };
  assert.equal((await run('check')).next, undefined);
  service.checkForUpdates = async () => ({ isUpdateAvailable: false });
  assert.equal((await run('check')).next, undefined);
});

test('legacy releases, untrusted paths and absent updates do not start downloads', async t => {
  const { run, service, file, installs } = fixture(t);
  file.url = 'https://example.invalid/other.exe';
  assert.equal((await run('check')).phase, 'failed');
  service.checkForUpdates = async () => { throw Object.assign(new Error(), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' }); };
  assert.equal((await run('check')).phase, 'unpublished');
  service.checkForUpdates = async () => ({ isUpdateAvailable: false });
  assert.equal((await run('check')).phase, 'current');
  assert.deepEqual(installs, []);
});

test('only a successful launch advances update history, including after an interrupted install', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'pellucid-history-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const old = updateHistory(folder, '0.1.7');
  old.ready();
  old.beforeInstall('0.1.8');
  const interrupted = updateHistory(folder, '0.1.7');
  const { run } = fixture(t, { history: interrupted });
  assert.equal((await run('state')).reason, 'interrupted');
  const next = updateHistory(folder, '0.1.8');
  assert.equal(next.interrupted, false);
  assert.equal(next.previous, '0.1.7');
  next.ready();
  assert.equal(updateHistory(folder, '0.1.8').previous, '0.1.7');
  assert.equal(updateHistory(folder, '0.1.7').previous, undefined);
});

test('short retries recover a lost connection but never launch the installer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { run, service, installs } = fixture(t);
  const check = service.checkForUpdates;
  service.checkForUpdates = async () => { throw Error('offline'); };
  assert.equal((await run('check')).phase, 'failed');
  service.checkForUpdates = check;
  t.mock.timers.tick(120000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await run('state')).phase, 'ready');
  assert.deepEqual(installs, []);
});

test('same and older versions are rejected even when the provider flags an update', async t => {
  const { run, file, service } = fixture(t);
  for (const version of ['0.1.7', '0.0.99']) {
    file.url = 'Pellucid-Setup-' + version + '.exe';
    service.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: { version, files: [file] } });
    assert.equal((await run('check')).phase, 'failed');
  }
});

test('window reopen checks immediately, coalesces rapid shows and respects manual mode', async t => {
  const { service, run } = fixture(t);
  let checks = 0;
  service.checkForUpdates = async () => { checks++; return { isUpdateAvailable: false }; };
  assert.equal((await run('resume')).phase, 'current');
  await run('resume');
  assert.equal(checks, 1);
  const manual = fixture(t, { automatic: false });
  await manual.run('resume');
  assert.equal(manual.loads(), 0);
});
