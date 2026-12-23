import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HUB_URL, PREVIEW_HUB_URL } from '../../shared/protocol.ts';
import { createHub } from './server.ts';
import { credentialIPC } from './sync/session.ts';
import { desktopCloudTransport } from './sync/transport.ts';

const dataDir = resolve(process.env.PELLUCID_DATA_DIR || '.pellucid');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
function loadToken(filename: string) {
  const path = join(dataDir, filename);
  try {
    writeFileSync(path, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  }
  const value = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{48}$/.test(value)) throw new Error(`${filename} 文件无效，请检查数据目录`);
  return value;
}
const token = loadToken('pairing-token');
const settingsToken = loadToken('settings-token');

const preview = Boolean(process.send) && process.argv.includes('--pellucid-preview');
const hub = new URL(preview ? PREVIEW_HUB_URL : HUB_URL);
const vault = process.env.PELLUCID_VAULT?.trim();
const maxContextChars = Number(process.env.PELLUCID_AI_CONTEXT_CHARS) || undefined;
const workbenchDir = process.env.PELLUCID_WORKBENCH_DIR
  ? resolve(process.env.PELLUCID_WORKBENCH_DIR)
  : resolve(import.meta.dirname, '../desktop/dist');
function confirmExtension(code: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (!process.connected || signal.aborted) { resolve(false); return; }
    const id = randomUUID();
    function finish(allowed: boolean) {
      process.off('message', answer);
      process.off('disconnect', cancel);
      signal.removeEventListener('abort', cancel);
      if (process.connected) process.send?.({ type: 'pair-end', id }, () => {});
      resolve(allowed);
    }
    const cancel = () => finish(false);
    function answer(message: unknown) {
      const value = message as { type?: string; id?: string; allow?: boolean } | null;
      if (value?.type === 'pair-reply' && value.id === id) finish(value.allow === true);
    }
    process.on('message', answer);
    process.once('disconnect', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    process.send?.({ type: 'pair', id, code }, error => { if (error) cancel(); });
  });
}

const cloudTransport = process.send && process.env.PELLUCID_SYSTEM_CLOUD_PROXY==='1'
  ? desktopCloudTransport() : undefined;
const app = createHub({
  preview,
  cloudFetch: cloudTransport?.request,
  credentials: process.send ? credentialIPC : undefined,
  token,
  confirmExtension: process.send ? confirmExtension : undefined,
  settingsToken,
  dataDir,
  vault: vault ? resolve(vault) : undefined,
  maxContextChars,
  workbenchDir,
  env: process.env,
});
if (cloudTransport) app.addHook('onClose', () => cloudTransport.close());
if (process.send) {
  // Include requests from the extension, which the desktop renderer cannot see.
  let active = 0;
  app.server.on('request', (request, response) => {
    if (request.method === 'GET' || request.method === 'HEAD') return;
    active++;
    response.once('close', () => active--);
  });
  const close = () => { void app.close(); };
  process.once('disconnect', close);
  process.on('message', message => {
    if (message !== 'shutdown' && message !== 'quit') return;
    if (active && message === 'shutdown') { process.send?.('busy'); return; }
    process.off('disconnect', close);
    void app.close().then(() => { if (process.connected) process.disconnect(); });
  });
}
await app.listen({ host: hub.hostname, port: Number(hub.port) });
process.send?.('listening');
console.log(`Pellucid 已启动 · 本地工作台 ${hub.origin}`);
console.log(`配对令牌位于 ${join(dataDir, 'pairing-token')}`);

for (const event of ['SIGINT', 'SIGTERM'] as const) {
  process.once(event, () => { void app.close(); });
}
