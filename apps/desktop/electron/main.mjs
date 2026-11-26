import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, protocol, Tray } from 'electron';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../..');
const envPath = join(repoRoot, '.env');
const fileEnv = existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {};
const dataDir = resolve(repoRoot, (process.env.PELLUCID_DATA_DIR ?? fileEnv.PELLUCID_DATA_DIR) || '.pellucid');
const tokenPath = join(dataDir, 'pairing-token');
const HUB_URL = new URL('http://127.0.0.1:37741');
const WORKBENCH = 'pellucid://workbench/';
const dist = resolve(here, '../dist');
const desktopCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const moduleTypes = new Set(['.js', '.mjs']);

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

async function connectHub(signal) {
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
    const expected = createHmac('sha256', token).update(`pellucid-hub:${nonce}`).digest();
    const received = Buffer.from(String(proof.headers['x-pellucid-proof'] ?? ''), 'hex');
    if (proof.statusCode !== 204 || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      throw new Error('无法验证本地核心服务身份');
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

async function ensureHub() {
  if (await isHubUp()) return;
  const child = spawn('node', ['--env-file-if-exists=.env', 'apps/hub/main.ts'], {
    cwd: repoRoot,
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
      const body = incoming.body ? Buffer.from(await incoming.arrayBuffer()) : undefined;
      hub = await connectHub(AbortSignal.any([incoming.signal, AbortSignal.timeout(2000)]));
      const endpoint = new URL(HUB_URL);
      endpoint.pathname = url.pathname;
      endpoint.search = url.search;
      const contentType = incoming.headers.get('content-type');
      const response = await hub.send(endpoint, {
        method: incoming.method, body, signal: incoming.signal,
        headers: { ...(contentType ? { 'Content-Type': contentType } : {}), ...(body ? { 'Content-Length': body.length } : {}) },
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
  if (moduleTypes.has(extname(file))) headers.set('Content-Type', 'text/javascript; charset=utf-8');
  headers.set('Content-Security-Policy', desktopCsp);
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(response.body, { status: response.status, headers });
}

// 16x16 crisp rounded-square tray icon (amber -> sage -> sky)
function trayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f0b429"/><stop offset="50%" stop-color="#28a96e"/><stop offset="100%" stop-color="#2b88eb"/>
    </linearGradient></defs>
    <rect x="3" y="3" width="26" height="26" rx="8" fill="url(#g)"/>
    <circle cx="16" cy="16" r="5" fill="rgba(255,255,255,0.92)"/>
  </svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`).resize({ width: 16, height: 16 });
}

function overlayColors(isDark) {
  return {
    color: '#00000000',
    symbolColor: isDark ? '#e2e8f0' : '#1e293b',
    height: 40,
  };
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
    },
  });

  nativeTheme.on('updated', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitleBarOverlay?.(overlayColors(nativeTheme.shouldUseDarkColors));
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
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
    { label: '复制配对令牌（供 Chrome 扩展）', click: () => { const t = readToken(); if (t) clipboard.writeText(t); } },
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
  handle('copy-token', () => {
    const t = readToken();
    if (t) clipboard.writeText(t);
    return Boolean(t);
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
