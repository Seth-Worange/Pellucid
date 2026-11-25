import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, lstatSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Annotation, Capture, Citation, CreateAnnotation, HighlightColor, Insight,
  LocalMarkdownImport, LocalPdfImport, Reading, Source, SourceSummary, Turn,
} from '../../shared/protocol.ts';
import { MAX_ARCHIVE_CHARS, sourceUrl } from '../../shared/protocol.ts';

const ASSET_NAME = /^[a-f0-9]{64}\.(png|jpg|webp)$/;
const ASSET_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const MAX_ASSET_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function replaceFile(path: string, contents: string) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const schema = `
  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'web', url TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL, versionId TEXT, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS versions (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    hash TEXT NOT NULL, captured_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(source_id, hash)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(version_id UNINDEXED, text, tokenize='trigram');
  CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    versionId TEXT NOT NULL REFERENCES versions(id), anchor TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'amber', comment TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    question TEXT NOT NULL, answer TEXT NOT NULL, citations TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS insights (
    id TEXT PRIMARY KEY, turnId TEXT NOT NULL REFERENCES turns(id), text TEXT NOT NULL, UNIQUE(turnId, text)
  );
  CREATE TABLE IF NOT EXISTS notes (source_id TEXT PRIMARY KEY REFERENCES sources(id), body TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS exports (
    source_id TEXT NOT NULL REFERENCES sources(id), directory TEXT NOT NULL, filename TEXT NOT NULL,
    hash TEXT, pending_hash TEXT, PRIMARY KEY (source_id, directory)
  );
  CREATE INDEX IF NOT EXISTS annotations_source ON annotations(source_id);
  CREATE INDEX IF NOT EXISTS turns_source ON turns(source_id);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(col => col.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function passages(markdown: string): string[] {
  return markdown.match(/[\s\S]{1,1200}(?:\n\n|$)|[\s\S]{1,1200}/g) ?? [];
}

function inferMarkdownTitle(markdown: string, fallback: string) {
  const heading = markdown.match(/^\s*#\s+(.+)$/m)?.[1]?.trim();
  return (heading || fallback || '未命名文档').slice(0, 400);
}

function readLocalMarkdownFile(rawPath: string) {
  const resolved = resolve(rawPath.trim());
  const ext = extname(resolved).toLowerCase();
  if (!['.md', '.markdown', '.txt'].includes(ext)) throw new HttpError(400, '仅支持导入 .md、.markdown 或 .txt 文件');
  if (!existsSync(resolved) || !lstatSync(resolved).isFile()) throw new HttpError(404, '找不到该本地文件');
  const content = readFileSync(resolved, 'utf8').trim();
  if (!content) throw new HttpError(400, '文件内容为空');
  const markdown = content.length > MAX_ARCHIVE_CHARS ? content.slice(0, MAX_ARCHIVE_CHARS) : content;
  const fallback = basename(resolved, ext);
  return { resolved, url: pathToFileURL(resolved).href, title: inferMarkdownTitle(markdown, fallback), markdown };
}

export function openStore(directory: string) {
  const archiveDir = join(directory, 'archive');
  const assetsDir = join(directory, 'assets');
  const pdfsDir = join(directory, 'pdfs');
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(pdfsDir, { recursive: true });
  const db = new DatabaseSync(join(directory, 'pellucid.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(schema);
  ensureColumn(db, 'sources', 'kind', "TEXT NOT NULL DEFAULT 'web'");
  ensureColumn(db, 'sources', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'annotations', 'color', "TEXT NOT NULL DEFAULT 'amber'");

  const touch = (id: string) => db.prepare('UPDATE sources SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);

  function upsertVersion(id: string, markdown: string) {
    const digest = hash(markdown);
    const path = join(archiveDir, `${digest}.md`);
    if (!existsSync(path)) replaceFile(path, markdown);
    const version = db.prepare('SELECT id FROM versions WHERE source_id = ? AND hash = ?').get(id, digest);
    const versionId = version ? String(version.id) : randomUUID();
    if (!version) {
      db.prepare('INSERT INTO versions (id, source_id, hash) VALUES (?, ?, ?)').run(versionId, id, digest);
      const insert = db.prepare('INSERT INTO passages (version_id, text) VALUES (?, ?)');
      for (const passage of passages(markdown)) insert.run(versionId, passage.trim());
    }
    return versionId;
  }

  function source(id: string): Source {
    const row = db.prepare('SELECT id, kind, url, title, versionId FROM sources WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, '找不到此来源');
    return row as unknown as Source;
  }

  function listSources(query?: string, kind?: string): SourceSummary[] {
    const term = query?.trim();
    const where: string[] = [];
    const params: string[] = [];
    if (term) { where.push('(s.title LIKE ? OR s.url LIKE ?)'); params.push(`%${term}%`, `%${term}%`); }
    if (kind && ['web', 'pdf', 'markdown'].includes(kind)) { where.push('s.kind = ?'); params.push(kind); }
    const sql = `
      SELECT s.id, s.kind, s.url, s.title, s.versionId, s.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
        (SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id) AS insightCount
      FROM sources s
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 200
    `;
    return db.prepare(sql).all(...params) as unknown as SourceSummary[];
  }

  function annotations(id: string): Annotation[] {
    const rows = db.prepare('SELECT id, versionId, anchor, color, comment FROM annotations WHERE source_id = ? ORDER BY rowid').all(id);
    return rows.map(row => ({ ...row, anchor: JSON.parse(String(row.anchor)) }) as Annotation);
  }

  function turns(id: string): Turn[] {
    const rows = db.prepare('SELECT id, question, answer, citations FROM turns WHERE source_id = ? ORDER BY rowid').all(id);
    return rows.map(row => ({ ...row, citations: JSON.parse(String(row.citations)) }) as Turn);
  }

  function reading(id: string): Reading {
    return {
      source: source(id), annotations: annotations(id), turns: turns(id),
      insights: db.prepare(`SELECT insights.id, turnId, text FROM insights JOIN turns ON turnId = turns.id
        WHERE turns.source_id = ? ORDER BY insights.rowid`).all(id) as unknown as Insight[],
      note: db.prepare('SELECT body FROM notes WHERE source_id = ?').get(id)?.body as string | undefined ?? null,
    };
  }

  function idForUrl(url: string) {
    return db.prepare('SELECT id FROM sources WHERE url = ?').get(sourceUrl(url))?.id as string | undefined;
  }

  function capture(input: Capture): Source {
    const url = sourceUrl(input.url);
    db.exec('BEGIN IMMEDIATE');
    try {
      const { annotation } = input;
      const saved = annotation && db.prepare('SELECT source_id FROM annotations WHERE id = ?').get(annotation.id);
      const oldId = idForUrl(url);
      if (saved) {
        if (saved.source_id !== oldId) throw new HttpError(409, '该高亮标识已用于另一来源');
        const current = source(String(saved.source_id));
        db.exec('COMMIT');
        return current;
      }

      const id = oldId ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'web', url, input.title);
      const versionId = upsertVersion(id, input.markdown);
      db.prepare('UPDATE sources SET versionId = ?, title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, input.title, id);
      if (annotation) {
        db.prepare('INSERT INTO annotations (id, source_id, versionId, anchor, color) VALUES (?, ?, ?, ?, ?)')
          .run(annotation.id, id, versionId, JSON.stringify(annotation.anchor), annotation.color ?? 'amber');
      }
      db.exec('COMMIT');
      return { id, kind: 'web', url, title: input.title, versionId };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function importMarkdown(input: LocalMarkdownImport): Source {
    let url: string;
    let title: string;
    let markdown: string;
    if (input.path?.trim()) {
      const file = readLocalMarkdownFile(input.path);
      url = file.url;
      title = input.title?.trim() || file.title;
      markdown = file.markdown;
    } else if (input.markdown?.trim()) {
      markdown = input.markdown.trim().slice(0, MAX_ARCHIVE_CHARS);
      title = inferMarkdownTitle(markdown, input.title?.trim() || '本地笔记');
      const slug = title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'note';
      url = `local://markdown/${slug}-${hash(markdown).slice(0, 10)}`;
    } else {
      throw new HttpError(400, '请提供本地文件路径或 Markdown 正文');
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT id FROM sources WHERE url = ?').get(url)?.id as string | undefined;
      const id = existing ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'markdown', url, title);
      const versionId = upsertVersion(id, markdown);
      db.prepare('UPDATE sources SET versionId = ?, title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, title, id);
      db.exec('COMMIT');
      return { id, kind: 'markdown', url, title, versionId };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function importPdf(input: LocalPdfImport): Source {
    let url: string;
    let title: string;
    if (input.path?.trim()) {
      const resolved = resolve(input.path.trim());
      const ext = extname(resolved).toLowerCase();
      if (ext !== '.pdf') throw new HttpError(400, '仅支持导入 .pdf 文件');
      if (!existsSync(resolved) || !lstatSync(resolved).isFile()) throw new HttpError(404, '找不到该本地 PDF 文件');
      const head = readFileSync(resolved).subarray(0, 5).toString('ascii');
      if (!head.startsWith('%PDF-')) throw new HttpError(400, '该文件不是有效的 PDF 文档');
      url = pathToFileURL(resolved).href;
      title = (input.title?.trim() || basename(resolved, ext) || '未命名 PDF').slice(0, 400);
    } else if (input.base64?.trim()) {
      const raw = input.base64.replace(/^data:application\/pdf;base64,/, '').replace(/\s+/g, '');
      const buf = Buffer.from(raw, 'base64');
      if (!buf.length || buf.length > MAX_PDF_BYTES) throw new HttpError(400, 'PDF 文件为空或超过 20 MB 限制');
      if (!buf.subarray(0, 5).toString('ascii').startsWith('%PDF-')) throw new HttpError(400, '上传的文件不是有效的 PDF 文档');
      const digest = createHash('sha256').update(buf).digest('hex');
      const dest = join(pdfsDir, `${digest}.pdf`);
      if (!existsSync(dest)) writeFileSync(dest, buf, { mode: 0o600 });
      url = `local://pdf/${digest}.pdf`;
      title = (input.title?.trim() || '本地 PDF').slice(0, 400);
    } else {
      throw new HttpError(400, '请提供本地 PDF 路径或文件数据');
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT id, versionId FROM sources WHERE url = ?').get(url) as { id: string; versionId: string } | undefined;
      const id = existing?.id ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'pdf', url, title);
      const versionId = existing?.versionId || upsertVersion(id, '[PDF 正在建立全文索引]');
      db.prepare('UPDATE sources SET versionId = ?, title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, title, id);
      db.exec('COMMIT');
      return { id, kind: 'pdf', url, title, versionId };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function readPdfBinary(id: string): Buffer {
    const current = source(id);
    if (current.kind !== 'pdf') throw new HttpError(400, '该来源不是 PDF 文档');
    let filePath: string;
    if (current.url.startsWith('file://')) {
      filePath = fileURLToPath(current.url);
    } else if (current.url.startsWith('local://pdf/')) {
      const name = current.url.slice('local://pdf/'.length);
      if (!/^[a-f0-9]{64}\.pdf$/.test(name)) throw new HttpError(400, '无效的 PDF 存储路径');
      filePath = join(pdfsDir, name);
    } else {
      throw new HttpError(400, '不支持的 PDF 来源地址');
    }
    if (!existsSync(filePath) || !lstatSync(filePath).isFile()) throw new HttpError(404, '找不到对应的 PDF 文件（可能已被移动或删除）');
    return readFileSync(filePath);
  }

  function saveAsset(dataUrl: string): string {
    const match = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) throw new HttpError(400, '仅支持 PNG、JPEG 或 WebP 截图');
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1]!;
    const buf = Buffer.from(match[2]!, 'base64');
    if (!buf.length || buf.length > MAX_ASSET_BYTES) throw new HttpError(400, '截图为空或超过 5 MB 限制');
    const name = `${createHash('sha256').update(buf).digest('hex')}.${ext}`;
    const dest = join(assetsDir, name);
    if (!existsSync(dest)) writeFileSync(dest, buf, { mode: 0o600 });
    return name;
  }

  function readAsset(name: string): { buffer: Buffer; mime: string } {
    const match = name.match(ASSET_NAME);
    if (!match) throw new HttpError(400, '无效的截图资源名');
    const filePath = join(assetsDir, name);
    if (!existsSync(filePath)) throw new HttpError(404, '找不到该截图资源');
    return { buffer: readFileSync(filePath), mime: ASSET_MIME[match[1]!] || 'application/octet-stream' };
  }

  function readAssetDataUrl(name: string): string | null {
    try {
      const { buffer, mime } = readAsset(name);
      return `data:${mime};base64,${buffer.toString('base64')}`;
    } catch {
      return null;
    }
  }

  function reloadLocal(id: string): Source {
    const current = source(id);
    if (current.kind !== 'markdown' || !current.url.startsWith('file://')) {
      throw new HttpError(400, '仅支持重新同步本地文件路径导入的 Markdown');
    }
    return importMarkdown({ path: fileURLToPath(current.url) });
  }

  function updateArchive(id: string, markdown: string): Source {
    const current = source(id);
    if (current.kind !== 'markdown' && current.kind !== 'pdf') throw new HttpError(400, '仅支持更新 Markdown 或 PDF 正文索引');
    const clean = markdown.trim().slice(0, MAX_ARCHIVE_CHARS);
    if (!clean) throw new HttpError(400, '正文不能为空');
    const title = current.kind === 'markdown' ? inferMarkdownTitle(clean, current.title) : current.title;
    if (current.kind === 'markdown' && current.url.startsWith('file://')) {
      replaceFile(fileURLToPath(current.url), clean);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const versionId = upsertVersion(id, clean);
      db.prepare('UPDATE sources SET versionId = ?, title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, title, id);
      db.exec('COMMIT');
      return { ...current, title, versionId };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function deleteSource(id: string) {
    source(id);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM insights WHERE turnId IN (SELECT id FROM turns WHERE source_id = ?)').run(id);
      db.prepare('DELETE FROM turns WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM annotations WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM notes WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM exports WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM passages WHERE version_id IN (SELECT id FROM versions WHERE source_id = ?)').run(id);
      db.prepare('DELETE FROM versions WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM sources WHERE id = ?').run(id);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function addAnnotation(sourceId: string, input: CreateAnnotation): Annotation[] {
    const current = source(sourceId);
    const exists = db.prepare('SELECT source_id FROM annotations WHERE id = ?').get(input.id);
    if (exists) {
      if (exists.source_id !== sourceId) throw new HttpError(409, '该高亮标识已用于另一来源');
      return annotations(sourceId);
    }
    db.prepare('INSERT INTO annotations (id, source_id, versionId, anchor, color, comment) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.id, sourceId, current.versionId, JSON.stringify(input.anchor), input.color ?? 'amber', input.comment ?? '');
    touch(sourceId);
    return annotations(sourceId);
  }

  function archive(id: string, versionId: string) {
    const row = db.prepare('SELECT hash FROM versions WHERE source_id = ? AND id = ?').get(id, versionId);
    if (!row) throw new HttpError(404, '找不到此归档版本');
    return readFileSync(join(archiveDir, `${row.hash}.md`), 'utf8');
  }

  function retrieve(versionId: string, terms: string[]) {
    const query = terms.filter(term => [...term].length >= 3).map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
    const matches = query ? db.prepare(`SELECT text FROM passages WHERE version_id = ? AND passages MATCH ?
      ORDER BY rank LIMIT 5`).all(versionId, query) : [];
    const all = db.prepare('SELECT text FROM passages WHERE version_id = ? ORDER BY rowid').all(versionId);
    const short = terms.filter(term => [...term].length < 3);
    const additional = short.length ? all.filter(row => short.some(term => String(row.text).includes(term))).slice(0, 3) : [];
    return [...new Set([...matches, ...additional, ...all.slice(0, 2)].map(row => String(row.text)))];
  }

  function updateAnnotation(sourceId: string, annotationId: string, patch: { comment?: string; color?: HighlightColor }) {
    const fields: string[] = [];
    const values: string[] = [];
    if (patch.comment !== undefined) { fields.push('comment = ?'); values.push(patch.comment); }
    if (patch.color !== undefined) { fields.push('color = ?'); values.push(patch.color); }
    if (!fields.length) return annotations(sourceId);
    const changed = db.prepare(`UPDATE annotations SET ${fields.join(', ')} WHERE source_id = ? AND id = ?`)
      .run(...values, sourceId, annotationId).changes;
    if (!changed) throw new HttpError(404, '找不到此高亮');
    touch(sourceId);
    return annotations(sourceId);
  }

  function deleteAnnotation(sourceId: string, annotationId: string) {
    const changed = db.prepare('DELETE FROM annotations WHERE source_id = ? AND id = ?').run(sourceId, annotationId).changes;
    if (!changed) throw new HttpError(404, '找不到此高亮');
    touch(sourceId);
    return annotations(sourceId);
  }

  function saveTurn(id: string, turn: Turn) {
    db.prepare('INSERT INTO turns (id, source_id, question, answer, citations) VALUES (?, ?, ?, ?, ?)')
      .run(turn.id, id, turn.question, turn.answer, JSON.stringify(turn.citations));
    touch(id);
  }

  function hasTurn(id: string) {
    return Boolean(db.prepare('SELECT id FROM turns WHERE id = ?').get(id));
  }

  function insight(sourceId: string, turnId: string, text: string) {
    const exists = db.prepare('SELECT id FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
    if (!exists) throw new HttpError(404, '找不到关联的问答');
    db.prepare('INSERT OR IGNORE INTO insights (id, turnId, text) VALUES (?, ?, ?)').run(randomUUID(), turnId, text);
    touch(sourceId);
    return reading(sourceId);
  }

  function deleteInsight(sourceId: string, insightId: string) {
    const changed = db.prepare(`DELETE FROM insights WHERE id = ? AND turnId IN (SELECT id FROM turns WHERE source_id = ?)`)
      .run(insightId, sourceId).changes;
    if (!changed) throw new HttpError(404, '找不到此精选问答');
    touch(sourceId);
    return reading(sourceId);
  }

  function saveNote(id: string, body: string) {
    source(id);
    db.prepare(`INSERT INTO notes (source_id, body) VALUES (?, ?)
      ON CONFLICT(source_id) DO UPDATE SET body = excluded.body`).run(id, body);
    touch(id);
  }

  return {
    db, source, listSources, reading, annotations, idForUrl, capture, importMarkdown, importPdf,
    readPdfBinary, saveAsset, readAsset, readAssetDataUrl, reloadLocal,
    updateArchive, deleteSource, addAnnotation, archive, retrieve,
    updateAnnotation, deleteAnnotation, saveTurn, hasTurn, insight, deleteInsight, saveNote,
  };
}

export type Store = ReturnType<typeof openStore>;
export type Evidence = Omit<Citation, 'id'>;
