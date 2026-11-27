import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, lstatSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Annotation, Capture, CardProvenance, Citation, CreateAnnotation, HighlightColor, Insight,
  LocalMarkdownImport, LocalPdfImport, NoteSaveResult, NoteVersion, PageDrawing, ParseStatus, PdfDrawingEdit, Question, Reading, SearchHit, Source, SourceSummary, Turn,
} from '../../shared/protocol.ts';
import { MAX_ARCHIVE_CHARS, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, sourceUrl } from '../../shared/protocol.ts';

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

export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function replaceFile(path: string, contents: string, beforeRename?: () => void) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 });
    beforeRename?.();
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

const notionExportSchema = `
  CREATE TABLE IF NOT EXISTS notion_exports (
    source_id TEXT NOT NULL REFERENCES sources(id), target_key TEXT NOT NULL DEFAULT '',
    page_id TEXT NOT NULL, hash TEXT NOT NULL, remote_hash TEXT, pending_hash TEXT, note_revision INTEGER,
    PRIMARY KEY (source_id, target_key)
  );
`;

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
  CREATE TABLE IF NOT EXISTS knowledge_cards (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    text TEXT NOT NULL, provenance TEXT NOT NULL, UNIQUE(source_id, text, provenance)
  );
  CREATE TABLE IF NOT EXISTS notes (
    source_id TEXT PRIMARY KEY REFERENCES sources(id), body TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS pdf_drawings (
    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE, drawings TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pdf_drawing_edits (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, id TEXT NOT NULL, PRIMARY KEY (source_id, id)
  );
  CREATE TABLE IF NOT EXISTS exports (
    source_id TEXT NOT NULL REFERENCES sources(id), directory TEXT NOT NULL, filename TEXT NOT NULL,
    hash TEXT, pending_hash TEXT, PRIMARY KEY (source_id, directory)
  );
  ${notionExportSchema}
  CREATE INDEX IF NOT EXISTS annotations_source ON annotations(source_id);
  CREATE INDEX IF NOT EXISTS turns_source ON turns(source_id);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(col => col.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function splitLongParagraph(paragraph: string, maxChars = 1100): string[] {
  if (paragraph.length <= maxChars) return [paragraph];
  const sentences = paragraph.match(/[^.!?。！？\n]+(?:[.!?。！？]+["'”’)\]]*|\n+|$)/g) ?? [paragraph];
  const result: string[] = [];
  let buf = '';
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    if (buf && buf.length + 1 + s.length > maxChars) {
      result.push(buf);
      buf = s;
    } else {
      buf = buf ? `${buf} ${s}` : s;
    }
  }
  if (buf) result.push(buf);
  return result.length ? result : [paragraph];
}

function passages(markdown: string): string[] {
  const blocks = markdown.split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  const out: string[] = [];
  let currentPageHeader = '';
  let buf = '';

  const flush = () => {
    if (buf.trim()) out.push(buf.trim());
    buf = '';
  };

  for (const block of blocks) {
    if (/^##\s*第\s*\d+\s*页$/.test(block)) {
      flush();
      currentPageHeader = block;
      continue;
    }
    const parts = splitLongParagraph(block, 1100);
    for (const part of parts) {
      const piece = currentPageHeader && !buf ? `${currentPageHeader}\n\n${part}` : part;
      if (buf && buf.length + 2 + piece.length > 1200) {
        flush();
        buf = currentPageHeader ? `${currentPageHeader}\n\n${part}` : part;
      } else {
        buf = buf ? `${buf}\n\n${piece}` : piece;
      }
    }
  }
  flush();
  return out.length ? out : [markdown.trim()].filter(Boolean);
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
  const bytes = readFileSync(resolved);
  const decoded = bytes.toString('utf8');
  const content = decoded.trim();
  const markdown = content.length > MAX_ARCHIVE_CHARS ? content.slice(0, MAX_ARCHIVE_CHARS) : content;
  const fallback = basename(resolved, ext);
  return {
    url: pathToFileURL(resolved).href, title: inferMarkdownTitle(markdown, fallback), markdown,
    digest: hash(bytes), writable: content.length <= MAX_ARCHIVE_CHARS && Buffer.from(decoded).equals(bytes), decoded,
  };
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
  ensureColumn(db, 'sources', 'local_file_hash', 'TEXT');
  ensureColumn(db, 'sources', 'parse_status', "TEXT NOT NULL DEFAULT 'native'");
  db.exec("UPDATE sources SET parse_status = 'failed' WHERE parse_status = 'parsing'");
  ensureColumn(db, 'annotations', 'color', "TEXT NOT NULL DEFAULT 'amber'");
  ensureColumn(db, 'turns', 'thinking', 'TEXT');
  ensureColumn(db, 'notes', 'revision', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn(db, 'exports', 'note_revision', 'INTEGER');
  ensureColumn(db, 'notion_exports', 'note_revision', 'INTEGER');
  ensureColumn(db, 'notion_exports', 'remote_hash', 'TEXT');
  ensureColumn(db, 'notion_exports', 'pending_hash', 'TEXT');
  if (!db.prepare('PRAGMA table_info(notion_exports)').all().some(col => col.name === 'target_key')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE notion_exports RENAME TO legacy_notion_exports');
      db.exec(notionExportSchema);
      db.exec(`INSERT INTO notion_exports (source_id, page_id, hash, remote_hash, pending_hash, note_revision)
        SELECT source_id, page_id, hash, remote_hash, pending_hash, note_revision FROM legacy_notion_exports`);
      db.exec('DROP TABLE legacy_notion_exports');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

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
    const row = db.prepare('SELECT id, kind, url, title, versionId, parse_status AS parseStatus FROM sources WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, '找不到此来源');
    return row as unknown as Source;
  }

  function setParseStatus(id: string, status: ParseStatus) {
    db.prepare('UPDATE sources SET parse_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, id);
  }

  function updateSource(id: string, patch: { title?: string; url?: string }): Source {
    const current = source(id);
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 400) : current.title;
    if (!nextTitle) throw new HttpError(400, '标题不能为空');
    let nextUrl = current.url;
    if (patch.url !== undefined && current.kind === 'web') {
      const normalized = sourceUrl(patch.url.trim());
      if (normalized !== current.url) {
        const conflict = idForUrl(normalized);
        if (conflict && conflict !== id) throw new HttpError(409, '该网页链接已存在于资料库中');
        nextUrl = normalized;
      }
    }
    db.prepare('UPDATE sources SET title = ?, url = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(nextTitle, nextUrl, id);
    return source(id);
  }

  function listSources(query?: string, kind?: string): SourceSummary[] {
    const term = query?.trim();
    const where: string[] = [];
    const params: string[] = [];
    if (term) { where.push('(s.title LIKE ? OR s.url LIKE ?)'); params.push(`%${term}%`, `%${term}%`); }
    if (kind && ['web', 'pdf', 'markdown'].includes(kind)) { where.push('s.kind = ?'); params.push(kind); }
    const sql = `
      SELECT s.id, s.kind, s.url, s.title, s.versionId, s.parse_status AS parseStatus, s.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
        ((SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id)
          + (SELECT COUNT(*) FROM knowledge_cards k WHERE k.source_id = s.id)) AS insightCount,
        (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount,
        (SELECT t.question FROM turns t WHERE t.source_id = s.id ORDER BY t.rowid DESC LIMIT 1) AS lastQuestion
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
    const rows = db.prepare('SELECT id, question, answer, thinking, citations FROM turns WHERE source_id = ? ORDER BY rowid').all(id);
    return rows.map(row => ({
      id: String(row.id),
      question: String(row.question),
      answer: String(row.answer),
      ...(row.thinking ? { thinking: String(row.thinking) } : {}),
      citations: JSON.parse(String(row.citations)),
    }) as Turn);
  }

  function reading(id: string): Reading {
    const draft = noteVersion(id);
    const insights = db.prepare(`SELECT insights.id, turnId, text FROM insights JOIN turns ON turnId = turns.id
      WHERE turns.source_id = ? ORDER BY insights.rowid`).all(id) as unknown as Insight[];
    const cards = db.prepare('SELECT id, text, provenance FROM knowledge_cards WHERE source_id = ? ORDER BY rowid').all(id)
      .map(row => ({ id: String(row.id), text: String(row.text), provenance: JSON.parse(String(row.provenance)) as CardProvenance }));
    return {
      source: source(id), annotations: annotations(id), turns: turns(id),
      insights: [...insights, ...cards],
      note: draft.revision ? draft.body : null,
      noteRevision: draft.revision,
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
      if (oldId && input.markdown === WEB_LIVE_ARCHIVE && !annotation) {
        const current = source(oldId);
        db.exec('COMMIT');
        return current;
      }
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
      return source(id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function importMarkdown(input: LocalMarkdownImport): Source {
    let url: string;
    let title: string;
    let markdown: string;
    let fileHash: string | null = null;
    if (input.path?.trim()) {
      const file = readLocalMarkdownFile(input.path);
      url = file.url;
      title = input.title?.trim() || file.title;
      markdown = file.markdown;
      fileHash = file.digest;
      if (!markdown) throw new HttpError(400, '文件内容为空');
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
      db.prepare('UPDATE sources SET versionId = ?, title = ?, local_file_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(versionId, title, fileHash, id);
      db.exec('COMMIT');
      return source(id);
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
      const versionId = existing?.versionId || upsertVersion(id, PDF_PENDING_ARCHIVE);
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
    const buffer = readFileSync(filePath);
    if (hash(buffer) !== name.slice(0, 64)) throw new HttpError(409, '截图内容已变更');
    return { buffer, mime: ASSET_MIME[match[1]!] || 'application/octet-stream' };
  }

  function readAssetDataUrl(name: string): string | null {
    try {
      const { buffer, mime } = readAsset(name);
      return `data:${mime};base64,${buffer.toString('base64')}`;
    } catch {
      return null;
    }
  }

  function hasAsset(name: string) {
    return ASSET_NAME.test(name) && existsSync(join(assetsDir, name));
  }

  function reloadLocal(id: string): Source {
    const current = source(id);
    if (current.kind !== 'markdown' || !current.url.startsWith('file://')) {
      throw new HttpError(400, '仅支持重新同步本地文件路径导入的 Markdown');
    }
    return importMarkdown({ path: fileURLToPath(current.url) });
  }

  function updateArchive(id: string, markdown: string, baseVersion?: string, parsed?: 'parsed'): Source {
    const clean = markdown.trim().slice(0, MAX_ARCHIVE_CHARS);
    if (!clean) throw new HttpError(400, '正文不能为空');
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = source(id);
      if (current.kind !== 'markdown' && current.kind !== 'pdf') throw new HttpError(400, '仅支持更新 Markdown 或 PDF 正文索引');
      const title = current.kind === 'markdown' ? inferMarkdownTitle(clean, current.title) : current.title;
      const localPath = current.kind === 'markdown' && current.url.startsWith('file://') ? fileURLToPath(current.url) : null;
      if ((localPath || baseVersion !== undefined) && baseVersion !== current.versionId) {
        throw new HttpError(409, '正文版本已更新，请重新载入后再保存');
      }
      const fileHash = localPath ? db.prepare('SELECT local_file_hash FROM sources WHERE id = ?').get(id)?.local_file_hash : null;
      let checkFile: (() => void) | undefined;
      let contents = clean;
      if (localPath) {
        const verify = () => {
          const file = readLocalMarkdownFile(localPath);
          if (!file.writable) throw new HttpError(409, '原文件超出归档长度上限或使用非 UTF-8 编码，无法安全写回');
          return file;
        };
        const file = verify();
        if (!fileHash) throw new HttpError(409, '请先同步一次磁盘内容，再保存此前导入的文件');
        if (file.digest !== fileHash) {
          throw new HttpError(409, '磁盘原文件已修改，请同步磁盘内容后再保存');
        }
        contents = file.decoded.slice(0, file.decoded.length - file.decoded.trimStart().length)
          + clean + file.decoded.slice(file.decoded.trimEnd().length);
        checkFile = () => {
          if (verify().digest !== file.digest) throw new HttpError(409, '保存期间原文件已修改');
        };
      }
      const versionId = upsertVersion(id, clean);
      db.prepare('UPDATE sources SET versionId = ?, title = ?, local_file_hash = ?, parse_status = COALESCE(?, parse_status), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(versionId, title, localPath ? hash(contents) : null, parsed ?? null, id);
      if (localPath) replaceFile(localPath, contents, checkFile);
      db.exec('COMMIT');
      return { ...current, title, versionId, parseStatus: parsed ?? current.parseStatus };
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
      db.prepare('DELETE FROM knowledge_cards WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM turns WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM annotations WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM notes WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM exports WHERE source_id = ?').run(id);
      db.prepare('DELETE FROM notion_exports WHERE source_id = ?').run(id);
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

  function saveTurn(id: string, turn: Turn, livePage?: Question['livePage']): Turn {
    db.exec('BEGIN IMMEDIATE');
    try {
      const liveCitations = livePage && turn.citations.filter(citation =>
        (citation.kind === 'document' || citation.kind === 'selection') && citation.anchor?.pageUrl === livePage.url);
      if (livePage && liveCitations?.length) {
        const versionId = upsertVersion(id, livePage.text.trim());
        turn = { ...turn, citations: turn.citations.map(citation => liveCitations.includes(citation) ? { ...citation, versionId } : citation) };
      }
      db.prepare('INSERT INTO turns (id, source_id, question, answer, thinking, citations) VALUES (?, ?, ?, ?, ?, ?)')
        .run(turn.id, id, turn.question, turn.answer, turn.thinking ?? null, JSON.stringify(turn.citations));
      touch(id);
      db.exec('COMMIT');
      return turn;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function pdfDrawings(id: string): PageDrawing[] {
    if (source(id).kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
    const row = db.prepare('SELECT drawings FROM pdf_drawings WHERE source_id = ?').get(id);
    return row ? JSON.parse(String(row.drawings)) as PageDrawing[] : [];
  }

  function editPdfDrawings(id: string, edit: PdfDrawingEdit): PageDrawing[] {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = pdfDrawings(id);
      if (db.prepare('INSERT OR IGNORE INTO pdf_drawing_edits (source_id, id) VALUES (?, ?)').run(id, edit.id).changes === 0) {
        db.exec('COMMIT');
        return current;
      }
      const initialized = db.prepare('SELECT 1 FROM pdf_drawings WHERE source_id = ?').get(id);
      const drawings = new Map((initialized ? current : edit.legacy ?? []).map(item => [item.id, item]));
      for (const key of edit.remove) drawings.delete(key);
      for (const item of edit.upsert) drawings.set(item.id, item);
      const next = [...drawings.values()];
      const json = JSON.stringify(next);
      if (Buffer.byteLength(json) > 16 * 1024 * 1024) throw new HttpError(400, 'PDF 绘图数据超过保存上限');
      db.prepare('INSERT INTO pdf_drawings (source_id, drawings) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET drawings = excluded.drawings').run(id, json);
      db.exec('COMMIT');
      return next;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function deleteTurn(sourceId: string, turnId: string) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const belongs = db.prepare('SELECT 1 FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
      if (!belongs) throw new HttpError(404, '找不到该条问答记录');
      db.prepare('DELETE FROM insights WHERE turnId = ?').run(turnId);
      db.prepare('DELETE FROM turns WHERE source_id = ? AND id = ?').run(sourceId, turnId);
      touch(sourceId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return reading(sourceId);
  }

  function clearTurns(sourceId: string) {
    source(sourceId);
    db.prepare('DELETE FROM insights WHERE turnId IN (SELECT id FROM turns WHERE source_id = ?)').run(sourceId);
    db.prepare('DELETE FROM turns WHERE source_id = ?').run(sourceId);
    touch(sourceId);
    return reading(sourceId);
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
    const changed = db.prepare('DELETE FROM knowledge_cards WHERE source_id = ? AND id = ?').run(sourceId, insightId).changes
      || db.prepare(`DELETE FROM insights WHERE id = ? AND turnId IN (SELECT id FROM turns WHERE source_id = ?)`)
        .run(insightId, sourceId).changes;
    if (!changed) throw new HttpError(404, '找不到此精选问答');
    touch(sourceId);
    return reading(sourceId);
  }

  function saveKnowledgeCard(sourceId: string, text: string, provenance: CardProvenance) {
    source(sourceId);
    const hasTurn = db.prepare('SELECT 1 FROM turns WHERE source_id = ? AND id = ?');
    const hasVersion = db.prepare('SELECT 1 FROM versions WHERE source_id = ? AND id = ?');
    if (new Set(provenance.turnIds).size !== provenance.turnIds.length ||
        provenance.turnIds.some(id => !hasTurn.get(sourceId, id)) ||
        provenance.citations.some(citation => !hasVersion.get(sourceId, citation.versionId))) {
      throw new HttpError(409, '知识卡的引用来源已改变');
    }
    db.prepare('INSERT OR IGNORE INTO knowledge_cards (id, source_id, text, provenance) VALUES (?, ?, ?, ?)')
      .run(randomUUID(), sourceId, text, JSON.stringify(provenance));
    touch(sourceId);
    return reading(sourceId);
  }

  function noteVersion(id: string): NoteVersion {
    const row = db.prepare('SELECT body, revision FROM notes WHERE source_id = ?').get(id) as NoteVersion | undefined;
    return row ? { body: row.body, revision: row.revision } : { body: '', revision: 0 };
  }

  function saveNote(id: string, body: string, baseRevision: number): NoteSaveResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      source(id);
      const current = noteVersion(id);
      let result: NoteSaveResult = { saved: body === current.body, note: current };
      if (!result.saved && current.revision === baseRevision) {
        const revision = current.revision + 1;
        db.prepare(`INSERT INTO notes (source_id, body, revision) VALUES (?, ?, ?)
          ON CONFLICT(source_id) DO UPDATE SET body = excluded.body, revision = excluded.revision`).run(id, body, revision);
        touch(id);
        result = { saved: true, note: { body, revision } };
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function noteForPublication(id: string, revision: number): NoteVersion {
    const current = noteVersion(id);
    if (current.revision !== revision) throw new HttpError(409, '笔记已经更新，请核对当前版本后重新发布');
    if (!current.body.trim()) throw new HttpError(400, '笔记内容为空，无法发布');
    return current;
  }

  function excerptAround(text: string, term: string) {
    const clean = text.replace(/\s+/g, ' ').trim();
    const idx = clean.toLowerCase().indexOf(term.toLowerCase());
    if (idx < 0) return clean.slice(0, 140);
    const start = Math.max(0, idx - 48);
    const end = Math.min(clean.length, idx + term.length + 80);
    return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
  }

  function searchAll(rawQuery: string): SearchHit[] {
    const term = rawQuery.trim();
    if (!term) return [];
    const like = `%${term}%`;
    const hits: SearchHit[] = [];

    const annRows = db.prepare(`
      SELECT a.id AS annotationId, a.source_id AS sourceId, a.anchor, a.comment, s.title, s.kind
      FROM annotations a JOIN sources s ON s.id = a.source_id
      WHERE a.anchor LIKE ? OR a.comment LIKE ?
      ORDER BY s.updated_at DESC LIMIT 12
    `).all(like, like) as Array<{ annotationId: string; sourceId: string; anchor: string; comment: string; title: string; kind: Source['kind'] }>;
    for (const row of annRows) {
      const anchor = JSON.parse(row.anchor);
      const joined = row.comment ? `${anchor.exact} — ${row.comment}` : anchor.exact;
      hits.push({
        sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'annotation',
        snippet: excerptAround(joined, term), annotationId: row.annotationId, anchor,
      });
    }

    const noteRows = db.prepare(`
      SELECT n.source_id AS sourceId, n.body, s.title, s.kind
      FROM notes n JOIN sources s ON s.id = n.source_id
      WHERE n.body LIKE ?
      ORDER BY s.updated_at DESC LIMIT 8
    `).all(like) as Array<{ sourceId: string; body: string; title: string; kind: Source['kind'] }>;
    for (const row of noteRows) {
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'note', snippet: excerptAround(row.body, term) });
    }

    const docRows = [...term].length >= 3
      ? db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE passages MATCH ?
          ORDER BY rank LIMIT 15
        `).all(`"${term.replaceAll('"', '""')}"`) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>
      : db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE p.text LIKE ?
          LIMIT 15
        `).all(like) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>;
    const seenDoc = new Set<string>();
    for (const row of docRows) {
      if (seenDoc.has(row.sourceId)) continue;
      seenDoc.add(row.sourceId);
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'document', snippet: excerptAround(row.text, term) });
    }
    return hits.slice(0, 30);
  }

  return {
    db, source, setParseStatus, updateSource, listSources, searchAll, reading, annotations, idForUrl, capture, importMarkdown, importPdf,
    readPdfBinary, saveAsset, readAsset, readAssetDataUrl, hasAsset, reloadLocal,
    updateArchive, deleteSource, addAnnotation, archive, retrieve, pdfDrawings, editPdfDrawings,
    updateAnnotation, deleteAnnotation, saveTurn, deleteTurn, clearTurns, hasTurn, insight, deleteInsight, saveKnowledgeCard, saveNote, noteForPublication,
  };
}

export type Store = ReturnType<typeof openStore>;
export type Evidence = Omit<Citation, 'id'>;
