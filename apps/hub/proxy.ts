import { execFile } from 'node:child_process';

let cachedWinProxy: { url: string; ts: number } | null = null;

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

function normalizeProxyStr(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  const httpsPart = /(?:^|;)https=([^;]+)/i.exec(cleaned)?.[1] || /(?:^|;)http=([^;]+)/i.exec(cleaned)?.[1];
  const hostPort = (httpsPart || cleaned).replace(/^(?:https?|socks5?):\/\//i, '').trim();
  return hostPort ? `http://${hostPort}` : '';
}

export async function resolveLiveProxyUrl(): Promise<string> {
  const now = Date.now();
  if (process.platform === 'win32') {
    if (cachedWinProxy && now - cachedWinProxy.ts < 3000) return cachedWinProxy.url;
    const enabled = await queryWinReg('ProxyEnable');
    let proxyUrl = '';
    if (enabled === '0x1' || enabled === '1') {
      proxyUrl = normalizeProxyStr(await queryWinReg('ProxyServer'));
    }
    // Fall back to explicit env proxy only if registry proxy is not active
    if (!proxyUrl) {
      proxyUrl = normalizeProxyStr(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
    }
    cachedWinProxy = { url: proxyUrl, ts: now };
    return proxyUrl;
  }
  return normalizeProxyStr(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
}

export function resetLiveProxy() {
  cachedWinProxy = null;
}
