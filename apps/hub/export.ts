import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { splitNoteTitle } from '../../shared/note-sections.ts';
import { join, resolve } from 'node:path';
import { hash, HttpError, replaceFile, type Store } from './store.ts';
import type { NoteVersion, Source } from '../../shared/protocol.ts';

const START = '<!-- PELLUCID:START -->';
const END = '<!-- PELLUCID:END -->';
const ASSET_REF = /assets\/([a-f0-9]{64}\.(?:png|jpg|webp))/g;

function linkedAssets(body: string) {
  const names = new Set<string>();
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && !fence) { fence = marker[1]!; continue; }
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = '';
      continue;
    }
    const prose = line.replace(/(`+)(.*?)\1/g, '');
    for (const match of prose.matchAll(/(?:\]\(\s*<?|\[\[|^ {0,3}\[[^\]]+\]:\s*<?|\b(?:src|href)\s*=\s*["'])(?:\.\/)?assets\/([a-f0-9]{64}\.(?:png|jpg|webp))(?=[\s)\]|>"']|$)/gi)) names.add(match[1]!);
  }
  return names;
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

function conflict(message: string): never {
  throw new HttpError(409, `${message}。草稿已保存在 Pellucid。`);
}

export function exportMarkdown(store: Store, source: Source, { body, revision }: NoteVersion, dataDir: string,
  target?: { destination: 'obsidian' | 'typora'; directory: string }) {
  if (body.includes(START) || body.includes(END)) throw new HttpError(400, '草稿包含导出标记，请移除后重试');
  if (target && (!existsSync(target.directory) || !lstatSync(target.directory).isDirectory())) {
    throw new HttpError(400, target.destination === 'typora' ? 'Typora 导出目录不存在' : 'Obsidian 笔记库目录不存在');
  }
  const parent = realpathSync(target?.directory ?? dataDir);
  const directory = target?.destination === 'typora' ? parent : join(parent, target ? 'Pellucid' : 'exports');
  mkdirSync(directory, { recursive: true });
  if (!samePath(realpathSync(directory), directory)) throw new HttpError(409, '导出目录指向其他位置');

  const db = store.db;
  const name = (source.noteTitleOverride || splitNoteTitle(body).title || source.title).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'Pellucid';
  db.prepare('INSERT OR IGNORE INTO exports (source_id, directory, filename) VALUES (?, ?, ?)')
    .run(source.id, directory, `${name}-${source.id}.md`);
  const record = db.prepare('SELECT filename, hash, pending_hash FROM exports WHERE source_id = ? AND directory = ?')
    .get(source.id, directory)!;
  const path = join(directory, String(record.filename));
  if (existsSync(path) && !lstatSync(path).isFile()) conflict('导出目标不是普通文件');
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (existing === null && record.hash) conflict('上次导出的文件已被移动或删除');

  const newline = existing?.includes('\r\n') ? '\r\n' : '\n';
  const generated = [START, body.replace(/\r?\n/g, newline).trim(), '', `来源：<${source.url}>`, END].join(newline);
  const nextHash = hash(generated);
  let previousHash: string | null = null;
  let output: string;
  if (existing !== null) {
    const start = existing.indexOf(START);
    const end = existing.indexOf(END) + END.length;
    if (start < 0 || end - END.length < start || existing.lastIndexOf(START) !== start || existing.lastIndexOf(END) !== end - END.length) {
      conflict('导出标记丢失或重复，已保留文件');
    }
    previousHash = hash(existing.slice(start, end));
    if (previousHash !== record.hash && previousHash !== record.pending_hash) conflict('导出管理区已被手动修改，已保留文件');
    output = existing.slice(0, start) + generated + existing.slice(end);
  } else {
    output = ['---', `pellucid_source_id: ${source.id}`, `pellucid_note_id: ${source.id}`, '---', '', generated, ''].join(newline);
  }

  const refs = [...new Set([...body.matchAll(ASSET_REF)].map(m => m[1]!))];
  if (refs.length) {
    let required: Set<string> | undefined;
    const targetAssets = join(directory, 'assets');
    mkdirSync(targetAssets, { recursive: true });
    if (!samePath(realpathSync(targetAssets), targetAssets)) conflict('图片目录指向其他位置');
    for (const name of refs) {
      const src = join(dataDir, 'assets', name);
      const dest = join(targetAssets, name);
      if (existsSync(dest)) {
        if (!lstatSync(dest).isFile()) conflict('图片目标不是普通文件');
        if (!existsSync(src) && hash(readFileSync(dest)) !== name.slice(0, 64)) conflict('原图缺失，导出目录中的副本也已改变');
      } else if (existsSync(src)) {
        copyFileSync(src, dest);
      } else if ((required ??= linkedAssets(body)).has(name)) {
        throw new HttpError(409, '笔记中的图片缺失，请恢复图片或移除引用后再导出：' + name);
      }
    }
  }
  if (output !== existing) {
    const current = existsSync(path) && lstatSync(path).isFile() ? readFileSync(path, 'utf8') : null;
    if (current !== existing || (current === null && existsSync(path))) conflict('导出期间目标文件发生变化');
    db.prepare('UPDATE exports SET hash = ?, pending_hash = ? WHERE source_id = ? AND directory = ?')
      .run(previousHash, nextHash, source.id, directory);
    replaceFile(path, output);
  }
  db.prepare('UPDATE exports SET hash = ?, pending_hash = NULL, note_revision = ? WHERE source_id = ? AND directory = ?')
    .run(nextHash, revision, source.id, directory);
  return { path };
}
