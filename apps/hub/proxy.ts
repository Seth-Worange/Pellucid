import { execFile } from 'node:child_process';

let cachedSystemProxy: { url: string; ts: number } | null = null;

function queryWinReg(valueName: string): Promise<string> {
  return new Promise(resolveVal => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', valueName],
      { timeout: 1200, windowsHide: true },
      (err, stdout) => {
        if (err) { resolveVal(''); return; }
        const line = String(stdout || '').split(/\r?\n/).find(l => l.includes(valueName));
        const match = line?.match(/REG_(?:SZ|DWORD)\s+(.+)$/i);
        resolveVal(match?.[1]?.trim() || '');
      },
    );
  });
}

function queryMacProxy(): Promise<string> {
  return new Promise(resolveVal => {
    execFile('scutil', ['--proxy'], { timeout: 1200 }, (err, stdout) => {
      if (err) { resolveVal(''); return; }
      const text = String(stdout || '');
      const readField = (key: string) => new RegExp(`^\\s*${key}\\s*:\\s*(.+)$`, 'm').exec(text)?.[1]?.trim() || '';
      if (readField('HTTPSEnable') === '1') {
        const host = readField('HTTPSProxy');
        const port = readField('HTTPSPort');
        if (host) { resolveVal(port ? `http://${host}:${port}` : `http://${host}`); return; }
      }
      if (readField('HTTPEnable') === '1') {
        const host = readField('HTTPProxy');
        const port = readField('HTTPPort');
        if (host) { resolveVal(port ? `http://${host}:${port}` : `http://${host}`); return; }
      }
      resolveVal('');
    });
  });
}

export function normalizeProxyStr(raw: string): string {
  const cleaned = raw.trim();
  const value = (/(?:^|;)\s*https=([^;]+)/i.exec(cleaned)?.[1] ??
    /(?:^|;)\s*http=([^;]+)/i.exec(cleaned)?.[1] ?? cleaned).trim();
  if (!value || /[;\s]/.test(value) || /^\w+=/.test(value)) return '';
  const url = URL.parse(value.includes('://') ? value : 'http://' + value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) return '';
  return url.href;
}

function envProxy(): string {
  return normalizeProxyStr(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
}

export async function resolveLiveProxyUrl(): Promise<string> {
  const now = Date.now();
  if (process.platform === 'win32') {
    if (cachedSystemProxy && now - cachedSystemProxy.ts < 3000) return cachedSystemProxy.url;
    const enabled = await queryWinReg('ProxyEnable');
    let proxyUrl = '';
    if (enabled === '0x1' || enabled === '1') {
      proxyUrl = normalizeProxyStr(await queryWinReg('ProxyServer'));
    }
    if (!proxyUrl) proxyUrl = envProxy();
    cachedSystemProxy = { url: proxyUrl, ts: now };
    return proxyUrl;
  }
  if (process.platform === 'darwin') {
    if (cachedSystemProxy && now - cachedSystemProxy.ts < 3000) return cachedSystemProxy.url;
    const proxyUrl = normalizeProxyStr(await queryMacProxy()) || envProxy();
    cachedSystemProxy = { url: proxyUrl, ts: now };
    return proxyUrl;
  }
  return envProxy();
}

export function resetLiveProxy() {
  cachedSystemProxy = null;
}
