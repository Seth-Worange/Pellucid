import { execFile, spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { deflateSync } from 'node:zlib';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, screen, session, shell, Tray } from 'electron';

const here = fileURLToPath(new URL('.', import.meta.url));
const isPackaged = app.isPackaged;
const repoRoot = resolve(here, '../../..');
const envPath = isPackaged ? join(app.getPath('userData'), '.env') : join(repoRoot, '.env');
const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
const dataDir = isPackaged
  ? resolve(process.env.PELLUCID_DATA_DIR || fileEnv.PELLUCID_DATA_DIR || join(app.getPath('userData'), 'data'))
  : resolve(repoRoot, (process.env.PELLUCID_DATA_DIR ?? fileEnv.PELLUCID_DATA_DIR) || '.pellucid');
const tokenPath = join(dataDir, 'pairing-token');
const settingsTokenPath = join(dataDir, 'settings-token');
const HUB_URL = new URL('http://127.0.0.1:37741');
const WORKBENCH = 'pellucid://workbench/';
const dist = resolve(here, '../dist');
const hubBundle = resolve(here, '../dist-hub/hub.mjs');
const desktopCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const moduleTypes = new Set(['.js', '.mjs']);
const fontTypes = { '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };

protocol.registerSchemesAsPrivileged([{
  scheme: 'pellucid', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);

let mainWindow = null;
let tray = null;
let hubProcess = null;
let quitting = false;

function readToken() {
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
          req.destroy(new Error('本地核心连接已断开'));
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

async function isHubUp() {
  try {
    const hub = await connectHub(AbortSignal.timeout(800));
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

async function resolveSystemProxyEnv() {
  const proxyEnv = { NODE_USE_ENV_PROXY: '1', NO_PROXY: '127.0.0.1,localhost,::1' };
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy) {
    return proxyEnv;
  }
  let proxyUrl = '';
  try {
    const resolved = await session.defaultSession.resolveProxy('https://opencode.ai');
    const match = /\b(?:PROXY|HTTPS)\s+([^\s;]+)/i.exec(resolved || '');
    if (match?.[1]) proxyUrl = normalizeProxyUrl(match[1]);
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

async function ensureHub() {
  if (await isHubUp()) return;
  const proxyEnv = await resolveSystemProxyEnv();
  const child = isPackaged
    ? spawn(process.execPath, ['--use-env-proxy', '--env-file-if-exists=' + envPath, hubBundle], {
        cwd: isPackaged ? app.getPath('userData') : repoRoot,
        env: { ...process.env, ...proxyEnv, ELECTRON_RUN_AS_NODE: '1', PELLUCID_DATA_DIR: dataDir, PELLUCID_WORKBENCH_DIR: dist },
        stdio: 'ignore',
        windowsHide: true,
      })
    : spawn('node', ['--use-env-proxy', '--env-file-if-exists=.env', 'apps/hub/main.ts'], {
        cwd: repoRoot,
        env: { ...process.env, ...proxyEnv },
        stdio: 'ignore',
        windowsHide: true,
      });
  hubProcess = child;
  let failed = false;
  child.once('error', () => { failed = true; });
  child.once('exit', () => { hubProcess = null; });
  for (let i = 0; i < 40; i++) {
    if (await isHubUp()) return;
    if (failed || child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('本地核心服务启动超时，请检查端口 37741 是否被占用');
}

async function serveWorkbench(incoming) {
  const url = new URL(incoming.url);
  if (url.host !== 'workbench') return new Response(null, { status: 404 });
  if (url.pathname.startsWith('/v1/')) {
    if (!['GET', 'POST', 'PUT', 'DELETE'].includes(incoming.method)) return new Response(null, { status: 405 });
    let hub;
    try {
      const needsSettingsToken = (incoming.method === 'PUT' && url.pathname === '/v1/settings')
        || (incoming.method === 'POST' && url.pathname === '/v1/models/list')
        || (incoming.method === 'GET' && url.pathname === '/v1/ai/local-scan');
      const settingsToken = needsSettingsToken && existsSync(settingsTokenPath)
        ? readFileSync(settingsTokenPath, 'utf8').trim()
        : '';
      if (needsSettingsToken && !/^[a-f0-9]{48}$/.test(settingsToken)) {
        return Response.json({ message: '设置权限尚不可用，请重启本地 Hub' }, { status: 403 });
      }
      const body = incoming.body ? Buffer.from(await incoming.arrayBuffer()) : undefined;
      hub = await connectHub(AbortSignal.any([incoming.signal, AbortSignal.timeout(2000)]), settingsToken);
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
      return new Response(Readable.toWeb(response), {
        status: response.statusCode,
        headers: { 'Content-Type': response.headers['content-type'] ?? 'application/octet-stream', 'Cache-Control': 'no-store' },
      });
    } catch {
      hub?.close();
      return Response.json({ message: '无法连接到已验证的 Pellucid 本地核心' }, { status: 502 });
    }
  }
  const asset = /^\/assets\/([a-z\d_-][a-z\d._-]*\.[a-z\d]+)$/i.exec(url.pathname);
  const file = url.pathname === '/' ? join(dist, 'index.html') : asset && join(dist, 'assets', asset[1]);
  if (incoming.method !== 'GET' || !file || !existsSync(file)) return new Response(null, { status: 404 });
  const response = await net.fetch(pathToFileURL(file).href);
  const headers = new Headers(response.headers);
  const ext = extname(file);
  if (moduleTypes.has(ext)) headers.set('Content-Type', 'text/javascript; charset=utf-8');
  else if (fontTypes[ext]) headers.set('Content-Type', fontTypes[ext]);
  headers.set('Content-Security-Policy', desktopCsp);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, headers });
}

// 16x16 crisp rounded-square PNG tray icon (Windows Tray requires PNG/ICO, not SVG)
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crc]);
}

function trayIcon() {
  const size = 16;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const row = y * (size * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < size; x++) {
      const idx = row + 1 + x * 4;
      const dx = Math.abs(x - 7.5);
      const dy = Math.abs(y - 7.5);
      const corner = Math.max(0, dx - 4.2) ** 2 + Math.max(0, dy - 4.2) ** 2;
      if (corner > 3.1 ** 2) {
        raw[idx + 3] = 0;
        continue;
      }
      const distCenter = Math.hypot(x - 7.5, y - 7.5);
      if (distCenter <= 2.6) {
        raw[idx] = 255; raw[idx + 1] = 255; raw[idx + 2] = 255; raw[idx + 3] = 242;
      } else {
        const t = (x + y) / (2 * (size - 1));
        const r = t < 0.5 ? Math.round(240 + (40 - 240) * (t * 2)) : Math.round(40 + (43 - 40) * ((t - 0.5) * 2));
        const g = t < 0.5 ? Math.round(180 + (169 - 180) * (t * 2)) : Math.round(169 + (136 - 169) * ((t - 0.5) * 2));
        const b = t < 0.5 ? Math.round(41 + (110 - 41) * (t * 2)) : Math.round(110 + (235 - 110) * ((t - 0.5) * 2));
        raw[idx] = r; raw[idx + 1] = g; raw[idx + 2] = b; raw[idx + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return nativeImage.createFromBuffer(png);
}

let currentZoomFactor = 1;
let lastDisplayKey = '';
let displaySyncTimer = null;

function computeDisplayZoom(display) {
  if (!display) return 1;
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
    height: Math.max(32, Math.round(40 * zoom)),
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
    mainWindow.setTitleBarOverlay?.(overlayColors(nativeTheme.shouldUseDarkColors, zoom));
  } catch { /* ignore transient bounds errors */ }
}

function scheduleDisplaySync() {
  if (displaySyncTimer) clearTimeout(displaySyncTimer);
  displaySyncTimer = setTimeout(() => syncDisplayScale(false), 80);
}

function createWindow() {
  const isDark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    title: 'Pellucid',
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayColors(isDark),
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
    if (typeof params.src !== 'string' || !/^https?:\/\//i.test(params.src)) {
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

  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitleBarOverlay?.(overlayColors(nativeTheme.shouldUseDarkColors));
    }
  });

  mainWindow.once('ready-to-show', () => {
    syncDisplayScale(true);
    mainWindow?.show();
  });
  mainWindow.on('moved', scheduleDisplaySync);
  mainWindow.on('resized', scheduleDisplaySync);
  mainWindow.on('maximize', scheduleDisplaySync);
  mainWindow.on('unmaximize', scheduleDisplaySync);
  screen.on('display-metrics-changed', scheduleDisplaySync);
  mainWindow.webContents.on('did-finish-load', () => syncDisplayScale(true));
  mainWindow.on('close', event => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-frame-navigate', event => { event.preventDefault(); });
  mainWindow.webContents.on('will-redirect', event => { event.preventDefault(); });
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  mainWindow.webContents.session.setPermissionCheckHandler(() => false);
  return mainWindow.loadURL(WORKBENCH);
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('Pellucid · 本地阅读与知识提炼工作台');
  const menu = Menu.buildFromTemplate([
    { label: '打开 Pellucid', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
    { label: '复制配对令牌', click: () => { const t = readToken(); if (t) clipboard.writeText(t); } },
    { type: 'separator' },
    { label: '退出 Pellucid', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

const singleLock = app.requestSingleInstanceLock();
if (!singleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  function handle(channel, action) {
    ipcMain.handle(`pellucid:${channel}`, (event, ...args) => {
      if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame?.url !== WORKBENCH) throw new Error('无权调用桌面接口');
      return action(...args);
    });
  }
  handle('pick-markdown', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择本地 Markdown 文件',
      properties: ['openFile'],
      filters: [{ name: 'Markdown 文档', extensions: ['md', 'markdown', 'txt'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('pick-pdf', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择本地 PDF 文档',
      properties: ['openFile'],
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('pick-directory', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择 Obsidian Vault 导出目录',
      properties: ['openDirectory'],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('copy-token', () => {
    const t = readToken();
    if (t) clipboard.writeText(t);
    return Boolean(t);
  });
  handle('copy-image', dataUrl => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false;
    try {
      const img = nativeImage.createFromDataURL(dataUrl);
      if (img.isEmpty()) return false;
      clipboard.writeImage(img);
      return true;
    } catch {
      return false;
    }
  });
  handle('open-external', url => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
    void shell.openExternal(url);
    return true;
  });
  handle('set-theme', mode => {
    if (mode === 'system' || mode === 'light' || mode === 'dark') {
      nativeTheme.themeSource = mode;
      const isDark = mode === 'dark' || (mode === 'system' && nativeTheme.shouldUseDarkColors);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setTitleBarOverlay?.(overlayColors(isDark));
      }
    }
  });

  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;
    contents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void contents.loadURL(url);
      return { action: 'deny' };
    });
    contents.on('will-navigate', (event, url) => {
      if (!/^https?:\/\//i.test(url)) event.preventDefault();
    });
  });

  app.whenReady().then(async () => {
    try {
      await ensureHub();
      protocol.handle('pellucid', serveWorkbench);
      if (!existsSync(join(dist, 'index.html'))) throw new Error('请先构建 Pellucid 桌面工作台');
      await createWindow();
      createTray();
    } catch (error) {
      dialog.showErrorBox('Pellucid 启动失败', error instanceof Error ? error.message : String(error));
      quitting = true;
      app.quit();
    }
  });

  app.on('before-quit', () => {
    quitting = true;
    if (hubProcess) {
      hubProcess.kill();
      hubProcess = null;
    }
  });
}
