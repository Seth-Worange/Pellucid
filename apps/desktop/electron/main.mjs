import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray } from 'electron';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../..');
const dataDir = resolve(repoRoot, process.env.PELLUCID_DATA_DIR || '.pellucid');
const tokenPath = join(dataDir, 'pairing-token');
const HUB_URL = 'http://127.0.0.1:37741';

let mainWindow = null;
let tray = null;
let hubProcess = null;
let quitting = false;

function readToken() {
  return existsSync(tokenPath) ? readFileSync(tokenPath, 'utf8').trim() : '';
}

async function isHubUp() {
  try {
    const res = await fetch(`${HUB_URL}/`, { signal: AbortSignal.timeout(800) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function ensureHub() {
  if (await isHubUp()) return;
  hubProcess = spawn(process.execPath.includes('electron') ? 'node' : process.execPath, ['--env-file-if-exists=.env', 'apps/hub/main.ts'], {
    cwd: repoRoot,
    stdio: 'ignore',
    windowsHide: true,
  });
  hubProcess.once('exit', () => { hubProcess = null; });
  for (let i = 0; i < 40; i++) {
    if (await isHubUp() && existsSync(tokenPath)) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('本地核心服务启动超时，请检查端口 37741 是否被占用');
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

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 620,
    title: 'Pellucid',
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0c0e13' : '#eef2f7',
    webPreferences: {
      preload: join(here, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('close', event => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  void mainWindow.loadURL(HUB_URL);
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

  ipcMain.handle('pellucid:get-token', () => readToken());
  ipcMain.handle('pellucid:pick-markdown', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择本地 Markdown 文件',
      properties: ['openFile'],
      filters: [{ name: 'Markdown 文档', extensions: ['md', 'markdown', 'txt'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('pellucid:pick-pdf', async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: '选择本地 PDF 文档',
      properties: ['openFile'],
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  ipcMain.handle('pellucid:copy-token', () => {
    const t = readToken();
    if (t) clipboard.writeText(t);
    return Boolean(t);
  });
  ipcMain.handle('pellucid:open-external', (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//.test(url)) void shell.openExternal(url);
  });

  app.whenReady().then(async () => {
    try {
      await ensureHub();
      createWindow();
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
