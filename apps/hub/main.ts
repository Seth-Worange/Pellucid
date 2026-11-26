import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HUB_URL } from '../../shared/protocol.ts';
import { modelFromEnv, type Answer } from './ai.ts';
import { createHub } from './server.ts';

const dataDir = resolve(process.env.PELLUCID_DATA_DIR || '.pellucid');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const tokenPath = join(dataDir, 'pairing-token');
try {
  writeFileSync(tokenPath, randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
}
const token = readFileSync(tokenPath, 'utf8').trim();
if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('配对令牌文件无效，请检查数据目录');

const hub = new URL(HUB_URL);
let answer: Answer | undefined;
try {
  answer = modelFromEnv(process.env);
} catch (error) {
  console.warn(`问答配置无效 · ${error instanceof Error ? error.message : '请检查 .env'}`);
}
const vault = process.env.PELLUCID_VAULT?.trim();
const maxContextChars = Number(process.env.PELLUCID_AI_CONTEXT_CHARS) || undefined;
const notionToken = process.env.PELLUCID_NOTION_TOKEN?.trim();
const notionParentId = process.env.PELLUCID_NOTION_PARENT_ID?.trim();
const notion = notionToken && notionParentId
  ? {
      token: notionToken,
      parentId: notionParentId,
      parentType: process.env.PELLUCID_NOTION_PARENT_TYPE === 'database' ? 'database' as const : 'page' as const,
    }
  : undefined;
const workbenchDir = resolve(import.meta.dirname, '../desktop/dist');
const app = createHub({ token, dataDir, answer, vault: vault ? resolve(vault) : undefined, maxContextChars, workbenchDir, notion });
await app.listen({ host: hub.hostname, port: Number(hub.port) });
console.log(`Pellucid 已启动 · 本地工作台 ${HUB_URL}`);
console.log(`配对令牌位于 ${tokenPath}`);
if (!answer) console.log('AI 问答待配置，网页归档和导出可用。');

for (const event of ['SIGINT', 'SIGTERM'] as const) {
  process.once(event, () => { void app.close(); });
}
