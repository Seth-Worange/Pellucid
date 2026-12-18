import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

function newer(next, current) {
  if (typeof next !== 'string' || !/^\d+\.\d+\.\d+$/.test(next)) return false;
  const parts = current.split('.').map(Number);
  for (const [i, value] of next.split('.').map(Number).entries()) {
    if (value !== parts[i]) return value > parts[i];
  }
  return false;
}

// Remember the last working build, never a path to an executable. An installer
// may return control to the old version without reporting an error to Electron.
export function updateHistory(dir, version) {
  const file = join(dir, 'update-history.json');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first run */ }
  const previous = [data?.working, data?.previous].find(v => typeof v === 'string' &&
    /^\d+\.\d+\.\d+$/.test(v) && newer(version, v));
  function save(target) {
    writeFileSync(file + '.tmp', JSON.stringify({ working: version, previous, target }));
    renameSync(file + '.tmp', file);
  }
  return {
    previous,
    interrupted: data?.working === version && newer(data?.target, version),
    beforeInstall: save,
    ready() { try { save(); } catch { /* A read-only profile must still open. */ } },
  };
}

async function verifyInstaller(path, digest) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('base64') === digest;
}

// Only the NSIS build carries the updater module and app-update.yml.
// Never load its dependency tree on the startup path or in a portable build.
export function createUpdates({ version, load, notify, automatic, persist, stopHub, history, canInstall, checkFile = verifyInstaller }) {
  const previous = history?.previous;
  let state = { version, automatic, previous, phase: history?.interrupted ? 'failed' : 'idle',
    ...(history?.interrupted ? { reason: 'interrupted' } : {}) };
  let updater, pending, digest, notes, timer, disposed = false, failures = 0;
  let lastCheck = -Infinity;
  function change(phase, fields = {}) {
    // Keep the retry entry for a verified update. A check starts without a target.
    if (phase === 'failed' && state.next) fields = { next: state.next, ...fields };
    state = { version, automatic, previous, phase, ...fields, ...(fields.next && notes ? { notes } : {}) };
    notify(state);
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (!automatic || disposed || state.phase === 'installing') return;
    timer = setTimeout(() => void run('background'), delay);
    timer.unref();
  }
  function getUpdater() {
    if (updater) return updater;
    const service = load();
    service.logger = null;
    service.autoDownload = false;
    service.autoInstallOnAppQuit = false;
    service.allowPrerelease = false;
    service.allowDowngrade = false;
    service.disableWebInstaller = true;
    service.on('error', () => {
      // Check/download failures are handled by the caller of the promise.
      if (state.phase === 'installing') change('failed', { reason: 'installer' });
    });
    service.on('download-progress', ({ percent }) => {
      const value = Math.min(100, Math.max(0, Math.floor(percent)));
      if (state.phase === 'downloading' && value !== state.percent) {
        change('downloading', { next: state.next, percent: value });
      }
    });
    updater = service;
    return service;
  }
  async function download() {
    const next = state.next;
    change('downloading', { next, percent: 0 });
    [pending] = await updater.downloadUpdate();
    if (!pending) throw new Error('Missing installer');
    change('ready', { next });
  }
  async function run(command) {
    if (command === 'state' || disposed) return state;
    if (command === 'resume') {
      if (!automatic || state.reason === 'interrupted' || Date.now() - lastCheck < 60000) return state;
      command = 'background';
    }
    if (command === 'enable' || command === 'disable') {
      const enabled = command === 'enable';
      persist(enabled);
      automatic = enabled;
      state = { ...state, automatic };
      notify(state);
      schedule(1000);
      return state;
    }
    if (['checking', 'downloading', 'installing'].includes(state.phase)) return state;
    const before = state;
    const install = command === 'install' && before.phase === 'ready';
    const requested = command === 'download' && before.phase === 'available';
    if (!install && !requested && command !== 'check' && command !== 'background') return state;
    try {
      // A machine can stay open for several releases. Resolve the stable tag
      // again before using either a pending download or a cached installer.
      lastCheck = Date.now();
      change('checking', before.phase === 'ready' ? { next: before.next } : {});
      const result = await getUpdater().checkForUpdates();
      if (disposed) return state;
      if (!result) throw new Error('Updater unavailable');
      if (!result.isUpdateAvailable) {
        pending = digest = notes = undefined;
        change('current');
        return state;
      }
      const { version: next, files, releaseNotes } = result.updateInfo;
      if (!newer(next, version) || files?.length !== 1 ||
          files[0].url !== 'Pellucid-Setup-' + next + '.exe' || !/^[A-Za-z0-9+/]{86}==$/.test(files[0].sha512)) {
        throw new Error('Unexpected release manifest');
      }
      if (before.next && newer(before.next, next)) throw new Error('Stale release manifest');
      notes = typeof releaseNotes === 'string' ? releaseNotes.slice(0, 32768) : undefined;
      const cached = before.phase === 'ready' && pending && before.next === next && digest === files[0].sha512;
      if (!cached) {
        pending = undefined;
        digest = files[0].sha512;
        change('available', { next });
        if (automatic || requested || install) await download();
      } else if (!install) {
        change('ready', { next });
      } else {
        change('installing', { next });
        // Verify again after the file has been sitting in the update cache.
        if (!await checkFile(pending, digest).catch(() => false)) {
          // The updater trusts the existence of files it downloaded this session.
          // Drop only the failed installer in our own cache so retry fetches a clean copy.
          const cache = dirname(pending);
          if (basename(pending) === 'Pellucid-Setup-' + next + '.exe' &&
              basename(cache) === 'pending' && basename(dirname(cache)) === 'pellucid-updater') {
            await unlink(pending).catch(() => {});
          }
          change('failed', { reason: 'integrity' });
          return state;
        }
        if (canInstall && !await canInstall()) {
          change('ready', { next, reason: 'storage' });
          return state;
        }
        if (disposed || state.phase !== 'installing') return state;
        history?.beforeInstall(next);
        if (!await stopHub()) {
          history?.ready();
          change('ready', { next, blocked: true });
        } else if (!disposed && state.phase === 'installing') updater.quitAndInstall(true, true);
      }
    } catch (error) {
      if (state.phase === 'installing') change('failed', { reason: 'installer' });
      else if (state.phase === 'checking' && before.phase === 'ready') {
        change('ready', { next: before.next, reason: 'offline' });
      }
      else change(error.code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ? 'unpublished' : 'failed');
    } finally {
      // Transient network failures get two early retries. Never retry an install.
      failures = state.phase === 'failed' && !state.reason ? failures + 1 : 0;
      schedule((failures === 1 ? 2 : failures === 2 ? 15 : 720) * 60_000);
    }
    return state;
  }
  schedule(history?.interrupted ? 12 * 60 * 60 * 1000 : 3500);
  return { run, dispose() { disposed = true; clearTimeout(timer); } };
}
