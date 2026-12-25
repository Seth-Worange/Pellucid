import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cloudCredential } from './credential-vault.mjs';
import { createUpdates, updateHistory } from './updates.mjs';
import { accountDefaults, accountProxy } from './account-service.mjs';
import { oauthURL } from './oauth.mjs';
import { cacheManager, copyLibrary, describeStorage, insideApplication, migrationTarget, previousLibrary, readLocation, reconnectLibrary } from './storage.mjs';
import { noteFilename, saveNoteFile } from './note-files.mjs';
import { Agent, request } from 'node:http';
import { homedir } from 'node:os';
import { delimiter, extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, safeStorage, screen, session, shell, Tray } from 'electron';

const here = fileURLToPath(new URL('.', import.meta.url));
const isMac = process.platform === 'darwin';
const isPackaged = app.isPackaged;
const repoRoot = resolve(here, '../../..');
const preview = !isPackaged && process.argv.includes('--pellucid-preview');
if (preview) {
  const profile = join(repoRoot, '.pellucid-preview');
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setName('Pellucid Preview');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
}
const envPath = join(isPackaged || preview ? app.getPath('userData') : repoRoot, '.env');
const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
const accountEnv = isPackaged ? accountDefaults(here, process.env, fileEnv) : {};
const accountProject = process.env.PELLUCID_SUPABASE_URL ?? fileEnv.PELLUCID_SUPABASE_URL ?? accountEnv.PELLUCID_SUPABASE_URL;
const accountWorker = process.env.PELLUCID_R2_WORKER_URL ?? fileEnv.PELLUCID_R2_WORKER_URL ?? accountEnv.PELLUCID_R2_WORKER_URL;
const fixedLocation = !preview && !!(process.env.PELLUCID_DATA_DIR || fileEnv.PELLUCID_DATA_DIR);
const storageConfig = join(app.getPath('userData'), isPackaged ? 'storage.json' : 'storage-dev.json');
const applicationRoot = isPackaged ? resolve(process.resourcesPath, isMac ? '../..' : '..') : undefined;
let migrating = false;
const defaultDir = preview ? join(app.getPath('userData'), 'data') : isPackaged
  ? resolve(process.env.PELLUCID_DATA_DIR || fileEnv.PELLUCID_DATA_DIR || join(app.getPath('userData'), 'data'))
  : resolve(repoRoot, (process.env.PELLUCID_DATA_DIR ?? fileEnv.PELLUCID_DATA_DIR) || '.pellucid');
let dataDir = defaultDir;
const HUB_URL = new URL(preview ? 'http://127.0.0.1:37742' : 'http://127.0.0.1:37741');
const WORKBENCH = 'pellucid://workbench/';
const dist = resolve(here, preview ? '../out/preview' : '../dist');
const brandIcon = size => join(dist, 'assets', `pellucid-${size}.png`);
const hubBundle = resolve(here, '../dist-hub/hub.mjs');
const LAB_FRAME = new URL('assets/reading-lab.html', WORKBENCH).href;
const desktopCsp = `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-src ${LAB_FRAME}; frame-ancestors 'none'; base-uri 'none'`;
const moduleTypes = new Set(['.js', '.mjs']);
const fontTypes = { '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

protocol.registerSchemesAsPrivileged([{
  scheme: 'pellucid', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

let mainWindow = null;
let tray = null;
let hubProcess = null;
let startingHub;
let quitting = false;
let quitOnClose = false;
let closeInEnglish = false;
let savingFile = false;
let updates;
let updating = false;
let pendingPair;
const extensionDir = join(process.resourcesPath, '..', 'ChromeExtension');
const hasExtension = () => isPackaged && process.platform === 'win32' && existsSync(join(extensionDir, 'manifest.json'));

function publishPair(request) {
  pendingPair = request;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('pellucid:pair-request', request);
  if (request && !mainWindow.isFocused()) mainWindow.flashFrame(true);
  else mainWindow.flashFrame(false);
}

function openExtensions(browser) {
  if (process.platform !== 'win32' || !['chrome', 'edge'].includes(browser)) return false;
  const relative = browser === 'chrome' ? 'Google/Chrome/Application/chrome.exe' : 'Microsoft/Edge/Application/msedge.exe';
  for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (!dir) continue;
    const binary = join(dir, relative);
    if (!existsSync(binary)) continue;
    return new Promise(resolve => {
      const child = spawn(binary, [browser + '://extensions/'], { stdio: 'ignore', detached: true });
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    });
  }
  return false;
}

function readToken() {
  const tokenPath = join(dataDir, 'pairing-token');
  return existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : '';
}

function verifyProof(header, token, challenge) {
  const expected = createHmac('sha256', token).update(challenge).digest();
  const received = Buffer.from(String(header ?? ''), 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function connectHub(signal, settingsToken) {
  const token = readToken();
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('找不到有效的 Pellucid 配对令牌');
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let verifiedSocket;

  function send(url, { method = 'GET', headers, body, signal, requireVerified = false } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(url, { agent, method, headers, signal }, resolve);
      req.once('error', reject);
      req.once('socket', socket => {
        // Keep credentials on the connection that proved possession of the pairing token.
        if (requireVerified && socket !== verifiedSocket) {
          req.destroy(Object.assign(new Error('本地核心连接已断开'), { code: 'ECONNRESET' }));
          return;
        }
        verifiedSocket = socket;
        req.end(body);
      });
    });
  }

  try {
    const nonce = randomBytes(32).toString('hex');
    const proof = await send(new URL(`/health?nonce=${nonce}`, HUB_URL), { signal });
    if (proof.statusCode !== 204 || !verifyProof(proof.headers['x-pellucid-proof'], token, `pellucid-hub:${nonce}`)) {
      throw new Error('无法验证本地核心服务身份');
    }
    if (settingsToken && !verifyProof(proof.headers['x-pellucid-settings-proof'], settingsToken, `pellucid-settings:${nonce}`)) {
      throw new Error('无法验证本地核心的设置权限，请重启 Hub');
    }
    proof.resume();
    await finished(proof, { cleanup: true });
    return {
      send: (url, init) => send(url, {
        ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` }, requireVerified: true,
      }),
      close: () => agent.destroy(),
    };
  } catch (error) {
    agent.destroy();
    throw error;
  }
}

async function isHubUp(timeout = 800) {
  try {
    const hub = await connectHub(AbortSignal.timeout(timeout));
    hub.close();
    return true;
  } catch {
    return false;
  }
}

function readWinRegValue(valueName) {
  return new Promise(resolveVal => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', valueName],
      { timeout: 1500, windowsHide: true },
      (err, stdout) => {
        if (err) { resolveVal(''); return; }
        const line = String(stdout || '').split(/\r?\n/).find(l => l.includes(valueName));
        const match = line?.match(/REG_(?:SZ|DWORD)\s+(.+)$/i);
        resolveVal(match?.[1]?.trim() || '');
      },
    );
  });
}

function normalizeProxyUrl(raw) {
  const cleaned = raw.trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  // Windows per-protocol syntax: "http=127.0.0.1:7890;https=127.0.0.1:7890"
  const httpsPart = /(?:^|;)https=([^;]+)/i.exec(cleaned)?.[1] || /(?:^|;)http=([^;]+)/i.exec(cleaned)?.[1];
  const hostPort = (httpsPart || cleaned).replace(/^https?:\/\//i, '').trim();
  return hostPort ? `http://${hostPort}` : '';
}

const explicitProxy = ['HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy'].some(key => process.env[key] || fileEnv[key]);
const localProxyEnv = {
  NODE_USE_ENV_PROXY: '1', NO_PROXY: '127.0.0.1,localhost,::1',
  PELLUCID_SYSTEM_CLOUD_PROXY: explicitProxy ? '0' : '1',
};

async function resolveSystemProxyEnv() {
  const proxyEnv = { ...localProxyEnv };
  if (explicitProxy) {
    return proxyEnv;
  }
  let proxyUrl = '';
  try {
    const resolved = await session.defaultSession.resolveProxy('https://opencode.ai');
    const match = /\b(?:PROXY|HTTPS)\s+([^\s;]+)/i.exec(resolved || '');
    if (match?.[1]) proxyUrl = normalizeProxyUrl(match[1]);
    if (resolved === 'DIRECT') return proxyEnv;
  } catch { /* ignore */ }
  if (!proxyUrl && process.platform === 'win32') {
    const enabled = await readWinRegValue('ProxyEnable');
    if (enabled === '0x1' || enabled === '1') {
      proxyUrl = normalizeProxyUrl(await readWinRegValue('ProxyServer'));
    }
  }
  if (proxyUrl) {
    proxyEnv.HTTPS_PROXY = proxyUrl;
    proxyEnv.HTTP_PROXY = proxyUrl;
  }
  return proxyEnv;
}

function buildHubPath(currentPath = process.env.PATH || '') {
  if (!isMac) return currentPath;
  const home = homedir();
  const extras = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    join(home, '.local', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.bun', 'bin'),
  ];
  const nvmDir = join(home, '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir).filter(v => /^v\d+\.\d+\.\d+$/.test(v))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const version of versions) extras.push(join(nvmDir, version, 'bin'));
    } catch { /* ignore */ }
  }
  const existing = currentPath.split(delimiter).filter(Boolean);
  const seen = new Set(existing);
  const merged = [...existing];
  for (const dir of extras) {
    if (!seen.has(dir) && existsSync(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged.join(delimiter);
}

async function startupLocation() {
  const en = !app.getLocale().startsWith('zh');
  for (;;) {
    try { return await readLocation(storageConfig, defaultDir); }
    catch (error) {
      const previous = await previousLibrary(storageConfig, defaultDir, applicationRoot);
      const buttons = en ? ['Retry', 'Choose library…'] : ['重试', '选择已有资料库…'];
      if (previous) buttons.push(en ? 'Use previous library…' : '使用原资料库…');
      buttons.push(en ? 'Quit' : '退出');
      const { response } = await dialog.showMessageBox({
        type: 'warning', buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true,
        message: en ? 'Cannot open your library' : '无法打开资料库',
        detail: en ? 'Reconnect the drive or choose a folder containing pellucid.sqlite.\n' + error.message.split('\n').slice(1).join('\n')
          : (error.message.includes('\n') ? error.message : '请检查存储设备，或选择包含 pellucid.sqlite 的资料库文件夹。'),
      });
      if (response === buttons.length - 1) return null;
      if (response === 0) continue;
      let path = previous;
      if (response === 1) {
        const picked = await dialog.showOpenDialog({ properties: ['openDirectory'],
          title: en ? 'Choose a library containing pellucid.sqlite' : '选择包含 pellucid.sqlite 的资料库文件夹' });
        if (picked.canceled) continue;
        path = picked.filePaths[0];
      } else {
        const confirm = await dialog.showMessageBox({
          type: 'question', buttons: en ? ['Cancel', 'Use library'] : ['取消', '使用此资料库'],
          defaultId: 0, cancelId: 0,
          message: en ? 'Switch to the previous library?' : '切换到原资料库？',
          detail: path + '\n\n' + (en ? 'This copy may lack recent edits. The unavailable library will not be changed.'
            : '这份资料库可能不包含迁移后的修改。当前无法连接的资料库会保留原样。'),
        });
        if (confirm.response !== 1) continue;
      }
      try { return await reconnectLibrary(storageConfig, path, applicationRoot); }
      catch { dialog.showErrorBox(en ? 'Cannot use this folder' : '无法使用此文件夹',
        en ? 'Choose a complete Pellucid library outside the installation folder.' : '请选择安装目录之外的完整 Pellucid 资料库。'); }
    }
  }
}

function ensureHub() {
  startingHub ??= startHub().finally(() => { startingHub = undefined; });
  return startingHub;
}

// The renderer, extension and movable data folder never receive cloud tokens.
// Without a protected OS keyring, login is intentionally session-only.
let credentialQueue = Promise.resolve();

async function startHub() {
  // The local library shouldn't have to wait for a slow corporate PAC server.
  // The Hub also discovers the live system proxy on outbound model requests.
  const [running, proxyEnv] = await Promise.all([
    isHubUp(350),
    Promise.race([resolveSystemProxyEnv(), new Promise(resolve => setTimeout(resolve, 350, localProxyEnv))]),
  ]);
  if (running || quitting) return;
  if (!fixedLocation && await readLocation(storageConfig, defaultDir) !== dataDir) {
    throw Error('资料目录已更改，请重启 Pellucid');
  }
  const hubPathEnv = buildHubPath();
  const child = isPackaged
    ? spawn(process.execPath, ['--use-env-proxy', '--env-file-if-exists=' + envPath, hubBundle], {
        cwd: isPackaged ? app.getPath('userData') : repoRoot,
        env: { ...accountEnv, ...process.env, ...proxyEnv, PATH: hubPathEnv, ELECTRON_RUN_AS_NODE: '1', PELLUCID_DATA_DIR: dataDir, PELLUCID_WORKBENCH_DIR: dist },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      })
    : spawn('node', ['--use-env-proxy', '--env-file-if-exists=' + envPath, 'apps/hub/main.ts', ...(preview ? ['--pellucid-preview'] : [])], {
        cwd: repoRoot,
        env: { ...process.env, ...proxyEnv, PATH: hubPathEnv, PELLUCID_DATA_DIR: dataDir,
          ...(preview && { PELLUCID_WORKBENCH_DIR: dist }) },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        windowsHide: true,
      });
  hubProcess = child;
  child.on('message', message => {
    if (hubProcess !== child || !message || typeof message !== 'object') return;
    if (message.type === 'cloud-proxy' && !explicitProxy) {
      void accountProxy(message.origin, [accountProject, accountWorker], url => session.defaultSession.resolveProxy(url))
        .then(proxy => {
          if (child.connected) child.send({type:'cloud-proxy-result',id:message.id,proxy}, () => {});
        });
    }
    if (message.type === 'oauth-open') {
      const url = oauthURL(accountProject, message);
      const reply = opened => {
        if (child.connected) child.send({type:'oauth-opened',id:message.id,opened}, () => {});
      };
      if (!url || quitting) reply(false);
      else void shell.openExternal(url).then(() => reply(true), () => reply(false));
    }
    if (message.type === 'credential') {
      // An in-flight refresh must finish before a subsequent logout clears its file.
      const op = credentialQueue.then(() => cloudCredential(app.getPath('userData'),safeStorage,message)).catch(() => null);
      credentialQueue = op.then(() => {});
      void op.then(value => {
        if (child.connected) child.send({type:'credential-response',id:message.id,value}, () => {});
      });
    }
    if (message.type === 'pair') publishPair({ id: message.id, code: message.code });
    if (message.type === 'pair-end' && message.id === pendingPair?.id) publishPair(null);
  });
  child.once('exit', () => {
    if (hubProcess !== child) return;
    hubProcess = null;
    if (pendingPair) publishPair(null);
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('本地核心启动超时，请重新打开 Pellucid')), 30000);
      function finish(error) {
        clearTimeout(timer);
        child.off('message', ready);
        child.off('exit', exit);
        if (error) reject(error);
        else resolve();
      }
      function ready(message) { if (message === 'listening') finish(); }
      function exit() { finish(new Error(`本地核心未能启动，请检查端口 ${HUB_URL.port} 是否被占用`)); }
      child.once('error', finish);
      child.once('exit', exit);
      child.on('message', ready);
    });
    // The IPC message only replaces polling. Still authenticate the HTTP endpoint.
    if (!(await isHubUp(3000))) throw new Error('无法验证本地核心服务身份');
  } catch (error) {
    if (child.exitCode === null) child.kill();
    if (!quitting && !(await isHubUp())) throw error;
  }
}

async function stopHubForUpdate() {
  const child = hubProcess;
  // Never stop a separately launched Hub or interrupt a request in flight.
  if (!child?.connected || startingHub || quitting) return false;
  updating = true;
  const stopped = await new Promise(resolve => {
    const timer = setTimeout(() => done(false), 8000);
    const exited = () => done(true);
    const refused = (message = 'busy') => { if (message === 'busy') done(false); };
    function done(ok) {
      clearTimeout(timer);
      child.off('exit', exited);
      child.off('message', refused);
      resolve(ok);
    }
    child.once('exit', exited);
    child.on('message', refused);
    child.send('shutdown', error => { if (error) refused(); });
  });
  if (!stopped) updating = false;
  return stopped;
}

async function serveWorkbench(incoming) {
  const url = new URL(incoming.url);
  if (url.host !== 'workbench') return new Response(null, { status: 404 });
  if (url.pathname.startsWith('/v1/')) {
    if (updating) return Response.json({ message: 'Pellucid 正在更新' }, { status: 503 });
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(incoming.method)) return new Response(null, { status: 405 });
    let hub;
    try {
      // Static assets can load alongside the Hub. Keep API requests behind its verified startup.
      if (startingHub) await startingHub;
      const needsSettingsToken = url.pathname.startsWith('/v1/cloud/')
        || (incoming.method === 'POST' && ['/v1/storage/attachments','/v1/collections/research','/v1/notes'].includes(url.pathname))
        || url.pathname === '/v1/settings'
        || (incoming.method === 'POST' && /^\/v1\/sources\/[^/]+\/ask$/.test(url.pathname) && (incoming.headers.has('x-pellucid-cli-usage') || incoming.headers.has('x-pellucid-note-draft') || incoming.headers.has('x-pellucid-generate-image')))
        || (incoming.method === 'POST' && /^\/v1\/sources\/[^/]+\/note\/(?:image|rewrite)$/.test(url.pathname))
        || (incoming.method === 'POST' && /^\/v1\/(?:local\/(?:markdown|pdf)|sources\/[^/]+\/reload)$/.test(url.pathname))
        || (incoming.method === 'PUT' && /^\/v1\/sources\/[^/]+\/archive$/.test(url.pathname))
        || (incoming.method === 'POST' && url.pathname === '/v1/models/list')
        || (incoming.method === 'GET' && ['/v1/ai/local-scan', '/v1/ai/cli-usage', '/v1/zotero'].includes(url.pathname));
      const settingsTokenPath = join(dataDir, 'settings-token');
      const settingsToken = needsSettingsToken && existsSync(settingsTokenPath)
        ? readFileSync(settingsTokenPath, 'utf8').trim()
        : '';
      if (needsSettingsToken && !/^[a-f0-9]{48}$/.test(settingsToken)) {
        return Response.json({ message: '设置权限尚不可用，请重启本地 Hub' }, { status: 403 });
      }
      const body = incoming.body ? Buffer.from(await incoming.arrayBuffer()) : undefined;
      const verify = () => connectHub(AbortSignal.any([incoming.signal, AbortSignal.timeout(5000)]), settingsToken);
      try {
        hub = await verify();
      } catch (error) {
        // Recover before sending the request so writes are never replayed.
        if (quitting || incoming.signal.aborted) throw error;
        if (error.code === 'ECONNREFUSED') await ensureHub();
        else if (error.code !== 'ECONNRESET') throw error;
        hub = await verify();
      }
      const endpoint = new URL(HUB_URL);
      endpoint.pathname = url.pathname;
      endpoint.search = url.search;
      const contentType = incoming.headers.get('content-type');
      const response = await hub.send(endpoint, {
        method: incoming.method, body, signal: incoming.signal,
        headers: {
          ...(contentType ? { 'Content-Type': contentType } : {}),
          ...(body ? { 'Content-Length': body.length } : {}),
          ...(settingsToken ? { 'X-Pellucid-Settings-Token': settingsToken } : {}),
        },
      });
      response.once('close', hub.close);
      const noBody = [204, 205, 304].includes(response.statusCode);
      if (noBody) response.resume();
      const responseHeaders = {
        'Content-Type': response.headers['content-type'] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
      };
      for (const name of ['x-pellucid-pdf-hash', 'x-pellucid-pdf-page', 'x-pellucid-proof', 'content-disposition', 'etag']) {
        const val = response.headers[name];
        if (typeof val === 'string' && val) responseHeaders[name] = val;
      }
      return new Response(noBody ? null : Readable.toWeb(response), {
        status: response.statusCode,
        headers: responseHeaders,
      });
    } catch (error) {
      hub?.close();
      const unavailable = error.code === 'ECONNREFUSED' || error.code === 'ECONNRESET';
      const timedOut = error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError';
      const message = unavailable ? '本地核心连接已断开，请重试'
        : timedOut ? '本地核心响应超时，请重试'
        : hub ? '读取本地核心响应失败，请重试' : error.message;
      return Response.json({ message, hubUnavailable: timedOut || unavailable }, { status: 502 });
    }
  }
  const asset = /^\/assets\/([a-z\d_-][a-z\d._-]*\.[a-z\d]+)$/i.exec(url.pathname);
  const file = url.pathname === '/' ? join(dist, 'index.html') : asset && join(dist, 'assets', asset[1]);
  if (incoming.method !== 'GET' || !file || !existsSync(file)) return new Response(null, { status: 404 });
  const response = await net.fetch(pathToFileURL(file).href);
  const headers = new Headers(response.headers);
  const ext = extname(file);
  if (moduleTypes.has(ext)) headers.set('Content-Type', 'text/javascript; charset=utf-8');
  else if (ext === '.json') headers.set('Content-Type', 'application/json; charset=utf-8');
  else if (fontTypes[ext]) headers.set('Content-Type', fontTypes[ext]);
  if (url.href === LAB_FRAME) {
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Content-Security-Policy', "sandbox allow-scripts; frame-ancestors pellucid://workbench");
  } else headers.set('Content-Security-Policy', desktopCsp);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, headers });
}

function trayIcon() {
  const icon = nativeImage.createFromPath(brandIcon(16));
  icon.addRepresentation({ scaleFactor: 2, buffer: readFileSync(brandIcon(32)) });
  return icon;
}

let currentZoomFactor = 1;
let lastDisplayKey = '';
let displaySyncTimer = null;

function computeDisplayZoom(display) {
  if (!display || isMac) return 1;
  const h = display.workAreaSize?.height || display.size?.height || 1040;
  // Windows Per-Monitor DPI already scales by display.scaleFactor;
  // adjust further when logical resolution differs markedly from standard 1080p desktop.
  if (h >= 1260) {
    return Number(Math.min(1.25, Math.max(1.06, h / 1160)).toFixed(2));
  }
  if (h <= 820) {
    return Number(Math.max(0.88, Math.min(0.96, h / 880)).toFixed(2));
  }
  return 1;
}

function overlayColors(isDark, zoom = currentZoomFactor) {
  return {
    color: '#00000000',
    symbolColor: isDark ? '#e2e8f0' : '#1e293b',
    height: Math.max(32, Math.round(50 * zoom)),
  };
}

function syncDisplayScale(force = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const display = screen.getDisplayMatching(mainWindow.getBounds());
    const key = `${display.id}:${display.scaleFactor}:${display.workAreaSize.width}x${display.workAreaSize.height}`;
    if (!force && key === lastDisplayKey) return;
    lastDisplayKey = key;
    const zoom = computeDisplayZoom(display);
    currentZoomFactor = zoom;
    mainWindow.webContents.setZoomFactor(zoom);
    if (!isMac) {
      mainWindow.setTitleBarOverlay?.(overlayColors(nativeTheme.shouldUseDarkColors, zoom));
    }
  } catch { /* ignore transient bounds errors */ }
}

function scheduleDisplaySync() {
  if (displaySyncTimer) clearTimeout(displaySyncTimer);
  displaySyncTimer = setTimeout(() => syncDisplayScale(false), 80);
}

function setupMacMenu() {
  if (!isMac) return;
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: '关于 Pellucid' },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏 Pellucid' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        {
          label: '退出 Pellucid',
          accelerator: 'Command+Q',
          click: () => { quitting = true; app.quit(); },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'delete', label: '删除' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' },
        { type: 'separator' },
        { role: 'close', label: '关闭窗口' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  const isDark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: preview ? 'Pellucid Preview' : 'Pellucid',
    icon: brandIcon(256),
    show: false,
    autoHideMenuBar: !isMac,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac
      ? { trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarOverlay: overlayColors(isDark) }),
    backgroundColor: isDark ? '#111318' : '#f6f7f9',
    webPreferences: {
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });

  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (params.partition !== 'persist:pellucid-web' || typeof params.src !== 'string' || !/^https?:\/\//i.test(params.src)) {
      event.preventDefault();
      return;
    }
    delete webPreferences.preloadURL;
    webPreferences.preload = join(here, 'webview-preload.cjs');
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    params.partition = 'persist:pellucid-web';
  });

  const onThemeUpdated = () => {
    if (!isMac && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitleBarOverlay?.(overlayColors(nativeTheme.shouldUseDarkColors));
    }
  };
  nativeTheme.on('updated', onThemeUpdated);

  mainWindow.once('ready-to-show', () => {
    syncDisplayScale(true);
    mainWindow?.show();
  });
  mainWindow.on('show', () => { void updates?.run('resume'); });
  mainWindow.on('moved', scheduleDisplaySync);
  mainWindow.on('resized', scheduleDisplaySync);
  mainWindow.on('maximize', scheduleDisplaySync);
  mainWindow.on('unmaximize', scheduleDisplaySync);
  screen.on('display-metrics-changed', scheduleDisplaySync);
  mainWindow.on('closed', () => {
    nativeTheme.off('updated', onThemeUpdated);
    screen.off('display-metrics-changed', scheduleDisplaySync);
    if (displaySyncTimer) {
      clearTimeout(displaySyncTimer);
      displaySyncTimer = null;
    }
    mainWindow = null;
  });
  mainWindow.webContents.on('did-finish-load', () => syncDisplayScale(true));
  mainWindow.on('close', event => {
    if (migrating) { event.preventDefault(); return; }
    if (quitting || updating) return;
    if (quitOnClose && savingFile) { event.preventDefault(); return; }
    if (!quitOnClose && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.webContents.on('will-prevent-unload', event => {
    // Electron overrides the renderer's veto when this event is prevented.
    if (updating || (!quitting && !quitOnClose)) { event.preventDefault(); return; }
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning', defaultId: 0, cancelId: 0,
      buttons: closeInEnglish ? ['Cancel', 'Quit anyway'] : ['取消', '仍然退出'],
      message: closeInEnglish ? 'Quit Pellucid?' : '退出 Pellucid？',
      detail: closeInEnglish ? 'Unsaved changes may be lost and running tasks will stop.' : '尚未保存的更改可能丢失，进行中的任务将中断。',
    });
    if (choice === 1) event.preventDefault();
    else quitting = false;
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-frame-navigate', event => {
    if (event.isMainFrame || event.url !== LAB_FRAME) event.preventDefault();
  });
  mainWindow.webContents.on('will-redirect', event => { event.preventDefault(); });

  return mainWindow.loadURL(WORKBENCH);
}

async function copyPairingToken() {
  try {
    const token = readToken();
    if (!token) return false;
    await clipboard.writeText(token);
    return true;
  } catch {
    return false;
  }
}

function showMainWindow() {
  if (quitting || updating) return;
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  } else if (app.isReady() && tray) {
    void createWindow().catch(error => dialog.showErrorBox('Pellucid', error.message));
  }
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('Pellucid · 本地阅读与知识提炼工作台');
  const menu = Menu.buildFromTemplate([
    { label: '打开 Pellucid', click: showMainWindow },
    { label: '复制配对令牌', click: copyPairingToken },
    { type: 'separator' },
    { label: '退出 Pellucid', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', showMainWindow);
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);

  function handle(channel, action) {
    ipcMain.handle(`pellucid:${channel}`, (event, ...args) => {
      if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame?.url !== WORKBENCH) throw new Error('无权调用桌面接口');
      return action(...args);
    });
  }
  handle('update', command => {
    if (migrating && command === 'install') return null;
    if (!updates || !['state', 'check', 'enable', 'disable', 'download', 'install'].includes(command)) return null;
    return updates.run(command);
  });
  handle('save-note-file', async (format, title, markdown, english) => {
    if (!['md', 'pdf'].includes(format) || typeof title !== 'string' ||
        typeof markdown !== 'string' || !markdown.trim() || markdown.length > 60000) throw Error('Invalid note');
    if (savingFile || migrating || updating || quitting) return null;
    savingFile = true;
    try {
      const owner = mainWindow;
      const target = await dialog.showSaveDialog(owner, {
        defaultPath: noteFilename(title, format),
        filters: [{ name: format === 'md' ? 'Markdown' : 'PDF', extensions: [format] }],
        properties: ['createDirectory', 'showOverwriteConfirmation'],
      });
      if (target.canceled || !target.filePath || owner.isDestroyed()) return null;
      if (extname(target.filePath).toLowerCase() !== '.' + format) throw Error(
        english ? 'Use the .' + format + ' extension.' : '请使用 .' + format + ' 扩展名');
      try {
        const data = format === 'md' ? markdown : await owner.webContents.printToPDF({
          printBackground: true, pageSize: 'A4', preferCSSPageSize: true,
        });
        await saveNoteFile(target.filePath, dataDir, format, data);
        return target.filePath;
      } catch {
        throw Error(english ? 'Could not export. Check the folder and note images.' : '导出失败，请检查保存目录和笔记图片是否可用');
      }
    } finally { savingFile = false; }
  });
  let cache;
  handle('storage', async () => ({ ...await describeStorage(dataDir), fixedLocation }));
  handle('cache', (action,value) => {
    if (!['status','clear','limit'].includes(action)) throw Error('Invalid cache command');
    return cache(action,value);
  });
  handle('storage-change', async english => {
    if (fixedLocation || migrating || updating || quitting || savingFile) return false;
    const pick = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: english ? 'Choose a parent folder' : '选择存放资料库的文件夹',
    });
    const parent = pick.filePaths[0];
    if (pick.canceled || !parent) return false;
    let target;
    try { target = await migrationTarget(parent, applicationRoot); }
    catch (error) {
      throw Error(english ? 'Choose a folder outside the Pellucid installation. Updates replace the installation folder.' : error.message);
    }
    const confirm = await dialog.showMessageBox(mainWindow, {
      type: 'question', buttons: english ? ['Cancel', 'Copy and restart'] : ['取消', '复制并重启'],
      defaultId: 0, cancelId: 0,
      message: english ? 'Use this location for your library?' : '将资料库转移到这里？',
      detail: dataDir + '\n→ ' + target + '\n\n' + (english
        ? 'Includes private notes, files, settings and credentials. Use a private folder. Keep the old copy unless you select deletion below.'
        : '包含笔记、附件、设置和密钥，请使用私人文件夹。默认保留旧副本，不再同步。'),
      checkboxLabel: english ? 'Delete original library files after verification (permanent)' : '校验通过后删除原位置的资料库文件（不可撤销）',
      checkboxChecked: false,
    });
    if (confirm.response !== 1 || migrating || updating || quitting) return false;
    migrating = true;
    mainWindow?.setEnabled(false);
    try {
      if (!await stopHubForUpdate()) throw Error(english ? 'Finish active tasks and retry.' : '请先结束进行中的任务，确认本地核心由桌面端启动');
      let incomplete = false;
      await copyLibrary(dataDir, parent, storageConfig, applicationRoot, {
        removeOriginal: confirm.checkboxChecked, onIncomplete: () => { incomplete = true; },
      });
      if (incomplete) await dialog.showMessageBox({
        type: 'warning', message: english ? 'Library moved. Some original files were kept.' : '资料库已转移，部分原文件未删除。', detail: dataDir,
      }).catch(() => {});
    } catch (error) {
      migrating = false;
      mainWindow?.setEnabled(true);
      updating = false;
      if (!quitting && !hubProcess?.connected) await ensureHub();
      throw error;
    }
    migrating = false;
    app.relaunch();
    app.quit();
    return true;
  });
  handle('pick-file', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '打开文件', properties: ['openFile'],
      filters: [{ name: 'PDF / Markdown', extensions: ['pdf', 'md', 'markdown', 'txt'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('pick-directory', async title => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : '选择目录',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('extension', async command => {
    if (command === 'available') return hasExtension();
    if (command === 'request') return pendingPair ?? null;
    if (command === 'folder') return hasExtension() && !(await shell.openPath(extensionDir));
    return openExtensions(command);
  });
  handle('pair-reply', (id, allow) => {
    if (!pendingPair || pendingPair.id !== id || !hubProcess?.connected) return false;
    hubProcess.send({ type: 'pair-reply', id, allow: allow === true }, () => {});
    publishPair(null);
    return true;
  });
  handle('copy-token', copyPairingToken);
  handle('copy-text', async text => {
    if (typeof text !== 'string' || !text.length) throw new Error('缺少要复制的内容');
    await clipboard.writeText(text);
    const written = await clipboard.readText();
    if (written.replaceAll('\r\n', '\n') !== text.replaceAll('\r\n', '\n')) {
      throw new Error('剪贴板写入失败');
    }
  });
  handle('copy-image', async dataUrl => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false;
    try {
      const img = nativeImage.createFromDataURL(dataUrl);
      if (img.isEmpty()) return false;
      const png = new Blob([img.toPNG()], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': png })]);
      return true;
    } catch {
      return false;
    }
  });
  handle('capture-rect', async rect => {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    if (!rect || typeof rect !== 'object') return null;
    const x = Number(rect.x);
    const y = Number(rect.y);
    const width = Number(rect.width);
    const height = Number(rect.height);
    if (![x, y, width, height].every(Number.isFinite) || width < 8 || height < 8) return null;
    try {
      const zoom = mainWindow.webContents.getZoomFactor() || 1;
      const bounds = mainWindow.getContentBounds();
      const sx = Math.max(0, Math.round(x * zoom));
      const sy = Math.max(0, Math.round(y * zoom));
      const sw = Math.max(1, Math.min(bounds.width - sx, Math.round(width * zoom)));
      const sh = Math.max(1, Math.min(bounds.height - sy, Math.round(height * zoom)));
      if (sw < 4 || sh < 4) return null;
      const image = await mainWindow.webContents.capturePage({ x: sx, y: sy, width: sw, height: sh });
      if (image.isEmpty()) return null;
      return image.toDataURL();
    } catch {
      return null;
    }
  });
  handle('open-external', url => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    void shell.openExternal(url);
    return true;
  });
  handle('set-quit-on-close', (enabled, english) => {
    quitOnClose = !preview && enabled === true;
    closeInEnglish = english === true;
  });
  handle('set-theme', mode => {
    if (mode === 'system' || mode === 'light' || mode === 'dark') {
      nativeTheme.themeSource = mode;
      const isDark = mode === 'dark' || (mode === 'system' && nativeTheme.shouldUseDarkColors);
      if (!isMac && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitleBarOverlay?.(overlayColors(isDark));
      }
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    const guest = contents.getType()==='webview';
    contents.on('context-menu', (event, params) => {
      if (contents.isDestroyed() || (!guest && contents!==mainWindow?.webContents)) return;
      const items=[];
      if (guest && params.mediaType==='image' && params.hasImageContents) {
        items.push({label:app.getLocale().startsWith('zh')?'复制图片':'Copy image',
          click:()=>{ if (!contents.isDestroyed()) contents.copyImageAt(params.x,params.y); }});
      }
      const flags=params.editFlags;
      if (params.isEditable) {
        if (flags.canUndo) items.push({role:'undo'});
        if (flags.canRedo) items.push({role:'redo'});
        if (flags.canCut) items.push({role:'cut'});
      }
      if (flags.canCopy && params.selectionText) items.push({role:'copy'});
      if (params.isEditable) {
        if (flags.canPaste) items.push({role:'paste'});
        if (flags.canSelectAll) items.push({role:'selectAll'});
      }
      if (!items.length) return;
      event.preventDefault();
      Menu.buildFromTemplate(items).popup({window:mainWindow});
    });
    if (!guest) return;
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void contents.loadURL(url).catch(() => { /* handled by did-fail-load */ });
      return { action: 'deny' };
    });
    const limitNavigation = (event, url) => {
      const target = event.url ?? url;
      if (event.isMainFrame === false && /^(?:about:(?:blank|srcdoc)|blob:https?:\/\/)/i.test(target)) return;
      if (!/^https?:\/\//i.test(target)) event.preventDefault();
    };
    contents.on('will-navigate', limitNavigation);
    contents.on('will-redirect', limitNavigation);
    contents.on('will-frame-navigate', limitNavigation);
  });

  app.on('activate', showMainWindow);

  app.on('window-all-closed', () => {
    if (preview || quitOnClose || !isMac) app.quit();
  });

  app.whenReady().then(async () => {
    let history;
    try {
      for (const partition of [session.defaultSession, session.fromPartition('persist:pellucid-web')]) {
        partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        partition.setPermissionCheckHandler(() => false);
        partition.setDevicePermissionHandler(() => false);
      }
      if (!fixedLocation) {
        const location = await startupLocation();
        if (!location) { app.quit(); return; }
        dataDir = location;
      }
      if (preview) {
        // Build only after acquiring the single-instance lock. Never replace files a live window is reading.
        await promisify(execFile)('node', ['node_modules/vite/bin/vite.js', 'build', '--mode', 'preview',
          '--outDir', 'out/preview', '--logLevel', 'error'], { cwd: resolve(here, '..'), windowsHide: true });
      }
      setupMacMenu();
      if (isMac && !isPackaged && existsSync(brandIcon(256))) {
        app.dock?.setIcon(brandIcon(256));
      }
      protocol.handle('pellucid', serveWorkbench);
      cache=cacheManager(join(app.getPath('userData'),'cache-limit'),[
        session.defaultSession,session.fromPartition('persist:pellucid-web'),
      ]);
      const trim=()=>void cache('check').catch(()=>{});
      trim();
      const cacheTimer=setInterval(trim,5*60_000);
      cacheTimer.unref();
      app.once('will-quit',()=>clearInterval(cacheTimer));
      if (!existsSync(join(dist, 'index.html'))) throw new Error('请先构建 Pellucid 桌面工作台');
      if (process.platform === 'win32') app.setAppUserModelId(preview ? 'app.pellucid.preview' : 'app.pellucid.desktop');
      const updaterPath = join(here, 'updater-vendor.cjs');
      if (isPackaged && process.platform === 'win32' && existsSync(updaterPath)) {
        const disabled = join(app.getPath('userData'), 'updates-disabled');
        history = updateHistory(app.getPath('userData'), app.getVersion());
        updates = createUpdates({
          history,
          version: app.getVersion(),
          load: () => createRequire(import.meta.url)(updaterPath),
          automatic: !existsSync(disabled),
          persist: enabled => enabled ? rmSync(disabled, { force: true }) : writeFileSync(disabled, ''),
          stopHub: () => !migrating && !savingFile && !updating && stopHubForUpdate(),
          canInstall: async () => !(await insideApplication(dataDir, applicationRoot)),
          notify(state) {
            if (state.phase === 'failed' && updating && !migrating) {
              updating = false;
              if (!quitting) void ensureHub().catch(() => {});
            }
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('pellucid:update-state', state);
          },
        });
      }
      await Promise.all([ensureHub(), createWindow()]);
      if (!preview) createTray();
      history?.ready();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (history?.previous) {
        const choice = dialog.showMessageBoxSync({ type: 'error', message: 'Pellucid 启动失败', detail,
          buttons: ['关闭', '查看上一版本 v' + history.previous], defaultId: 0, cancelId: 0 });
        if (choice === 1) await shell.openExternal('https://github.com/Seth-Worange/Pellucid/releases/tag/v' + history.previous).catch(() => {});
      } else dialog.showErrorBox('Pellucid 启动失败', detail);
      quitting = true;
      app.quit();
    }
  });

  app.on('before-quit', event => {
    if (migrating || savingFile) { quitting = false; event.preventDefault(); return; }
    quitting = true;
  });

  // Keep the Hub alive through renderer unload. Only the child we spawned
  // receives this message. Separately launched Hubs stay untouched.
  let draining = false;
  let drained = false;
  app.on('will-quit', event => {
    if (drained) return;
    updates?.dispose();
    if (displaySyncTimer) {
      clearTimeout(displaySyncTimer);
      displaySyncTimer = null;
    }
    if (updating) return;
    event.preventDefault();
    if (draining) return;
    draining = true;
    const child = hubProcess;
    const closed = new Promise(resolve => {
      if (!child || child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const deadline = setTimeout(() => {
        if (!child.killed) child.kill();
      }, 10_000);
      child.once('exit', () => { clearTimeout(deadline); resolve(); });
      if (child.connected) child.send('quit', () => {});
    });
    // Read the queue after exit so we also wait for the last credential IPC.
    void closed.then(() => credentialQueue).then(() => {
      drained = true;
      app.quit();
    });
  });
}
