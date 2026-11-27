import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HUB_URL } from '../../shared/protocol.ts';
import { createHub } from './server.ts';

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

const hub = new URL(HUB_URL);
const vault = process.env.PELLUCID_VAULT?.trim();
const maxContextChars = Number(process.env.PELLUCID_AI_CONTEXT_CHARS) || undefined;
const workbenchDir = process.env.PELLUCID_WORKBENCH_DIR
  ? resolve(process.env.PELLUCID_WORKBENCH_DIR)
  : resolve(import.meta.dirname, '../desktop/dist');
const app = createHub({
  token,
  settingsToken,
  dataDir,
  vault: vault ? resolve(vault) : undefined,
  maxContextChars,
  workbenchDir,
  env: process.env,
});
await app.listen({ host: hub.hostname, port: Number(hub.port) });
console.log(`Pellucid 已启动 · 本地工作台 ${HUB_URL}`);
console.log(`配对令牌位于 ${join(dataDir, 'pairing-token')}`);

for (const event of ['SIGINT', 'SIGTERM'] as const) {
  process.once(event, () => { void app.close(); });
}
