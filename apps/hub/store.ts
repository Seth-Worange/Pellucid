import { candidateTerm, rankPassagesByRelevance } from './passage-ranking.ts';
import { passageMatch } from './passage-sql.ts';
import { splitIntoCiteChunks } from './evidence-text.ts';
import { ensureCollections } from './collection-tree.ts';
import { noteSourceIds, noteSourceLink } from '../../shared/note-links.ts';
import { annotationMarkdown } from '../../shared/note-editor.ts';
import { noteFlowPattern } from '../../shared/note-flow.ts';
import { openLibrary, transaction } from './library.ts';
import { membershipLimit, sourceCollections } from '../../shared/collections.ts';
import { openCatalog, noteTitle, parseExtras } from './catalog.ts';
import { ASSET_NAME, MAX_ASSET_BYTES, openAssetCleanup, scanAssets } from './asset-cleanup.ts';
import { cleanGeneratedNote, cleanNoteReferences, mergeNoteChanges, noteSectionHeadings, splitNoteTitle } from '../../shared/note-sections.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, lstatSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Annotation, Capture, CardEvidence, CardProvenance, ChatConversation, ChatProject, Citation, CreateAnnotation, HighlightColor, Insight,
  LocalMarkdownImport, LocalPdfImport, NoteSaveResult, NoteVersion, PageDrawing, ParseStatus, PdfDrawingEdit, PdfIndexHeading, PdfIndexStatus, Question, Reading, ReadingOrganizer, Source, Turn, TurnRevision, ZoteroCatalog,
} from '../../shared/protocol.ts';
import { MAX_CARD_TURNS, isStandaloneNote, MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, SHAPE_COLORS, annotationDrawing, shapeAnnotation, sourceUrl } from '../../shared/protocol.ts';
import { exchangeCost, MAX_RECENT_CHARS } from './conversation-window.ts';
import { CHAT_EXCERPT } from '../../shared/history-window.ts';

const ASSET_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const MAX_PDF_BYTES = 20 * 1024 * 1024;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export const cardRevisionKey = (turn: TurnRevision) => hash(JSON.stringify([turn.question, turn.answer, turn.createdAt, turn.citations]));

export function validNoteName(name: string) {
  return name.length <= 400 && !!name.trim() && name.isWellFormed() && !/[\p{Cc}\u2028\u2029]/u.test(name);
}

export function cleanChatTitle(text: string) {
  return Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('');
}

function titleFromQuestion(question: string) {
  const firstLine = question.trim().split(/\r?\n/)[0] ?? '';
  const topic = firstLine.replace(/^(?:请(?:帮我|你)?|帮我)\s*/, '')
    .replace(/[.!?。？！]+$/, '').trim();
  const chars = Array.from(topic || firstLine);
  return chars.length > 48 ? chars.slice(0, 47).join('').trimEnd() + '…' : chars.join('');
}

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
  CREATE TABLE IF NOT EXISTS pdf_indexes (
    version_id TEXT PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE, digest TEXT NOT NULL,
    total_pages INTEGER NOT NULL, indexed_pages INTEGER NOT NULL DEFAULT 0,
    text_pages INTEGER NOT NULL DEFAULT 0, text_chars INTEGER NOT NULL DEFAULT 0, headings TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pdf_pages (
    id INTEGER PRIMARY KEY, version_id TEXT NOT NULL REFERENCES pdf_indexes(version_id) ON DELETE CASCADE,
    page INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE(version_id, page)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS pdf_pages_fts USING fts5(text, content='pdf_pages', content_rowid='id', tokenize='trigram');
  CREATE TRIGGER IF NOT EXISTS pdf_pages_add AFTER INSERT ON pdf_pages WHEN new.text <> '' BEGIN
    INSERT INTO pdf_pages_fts(rowid, text) VALUES(new.id, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS pdf_pages_remove AFTER DELETE ON pdf_pages WHEN old.text <> '' BEGIN
    INSERT INTO pdf_pages_fts(pdf_pages_fts, rowid, text) VALUES('delete', old.id, old.text);
  END;
  CREATE TABLE IF NOT EXISTS pdf_note_summaries (
    version_id TEXT NOT NULL REFERENCES pdf_indexes(version_id) ON DELETE CASCADE,
    key TEXT NOT NULL, summary TEXT NOT NULL, PRIMARY KEY(version_id, key)
  );
  CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    versionId TEXT NOT NULL REFERENCES versions(id), anchor TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT 'amber', comment TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS turns (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id),
    question TEXT NOT NULL, answer TEXT NOT NULL, citations TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE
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
  CREATE TABLE IF NOT EXISTS reading_organizers (
    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
    purpose TEXT NOT NULL DEFAULT '', proposal TEXT
  );
  CREATE TABLE IF NOT EXISTS source_note_preferences (
    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE,
    auto_prepare INTEGER NOT NULL DEFAULT 0,
    last_attempt INTEGER NOT NULL DEFAULT 0, attempt_key TEXT, prepared_inputs TEXT
  );
  CREATE TABLE IF NOT EXISTS reading_materials (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    id TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY (source_id, id)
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
  -- Catalog insight counts join by turn ID without fetching answers or revisions.
  CREATE INDEX IF NOT EXISTS turns_source_id ON turns(source_id, id);
  CREATE INDEX IF NOT EXISTS chat_sessions_source ON chat_sessions(source_id);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(col => col.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export { rankPassagesByRelevance } from './passage-ranking.ts';

function inferMarkdownTitle(markdown: string, fallback: string, plain = false) {
  const lines = markdown.slice(0, 16384).split(/\r?\n/);
  let start = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((s, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(s));
    if (end > 0) {
      const title = lines.slice(1, end).find(s => /^title\s*:/i.test(s))?.replace(/^title\s*:\s*/i, '').trim().replace(/^(['"])(.*)\1$/, '$2');
      if (title && !/^[>|]/.test(title)) return title.slice(0, 400);
      start = end + 1;
    }
  }
  let fence = '', first = '';
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const mark = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark) { if (!fence) fence = mark; else if (line.startsWith(fence)) fence = ''; continue; }
    if (!line || fence) continue;
    first ||= line;
    const heading = line.match(/^#\s+(.+)/)?.[1] || (/^=+\s*$/.test(lines[i + 1] ?? '') ? line : '');
    if (heading) return heading.replace(/\s+#+$/, '').trim().slice(0, 400);
  }
  return ((plain && first.length <= 120 && first) || fallback || '未命名文档').slice(0, 400);
}

function readLocalMarkdownFile(rawPath: string) {
  const resolved = resolve(rawPath.trim());
  const ext = extname(resolved).toLowerCase();
  if (!['.md', '.markdown', '.txt'].includes(ext)) throw new HttpError(400, '仅支持导入 .md、.markdown 或 .txt 文件');
  const info = lstatSync(resolved, {throwIfNoEntry:false});
  if (!info?.isFile()) throw new HttpError(404, '找不到该本地文件');
  if (info.size > MAX_ARCHIVE_CHARS * 4) throw new HttpError(413, '本地文本文件过大，请拆分后导入');
  const bytes = readFileSync(resolved);
  const decoded = bytes.toString('utf8');
  const content = decoded.trim();
  const markdown = content.length > MAX_ARCHIVE_CHARS ? content.slice(0, MAX_ARCHIVE_CHARS) : content;
  const fallback = basename(resolved, ext);
  return {
    url: pathToFileURL(resolved).href, fallback, markdown,
    digest: hash(bytes), writable: content.length <= MAX_ARCHIVE_CHARS && Buffer.from(decoded).equals(bytes), decoded,
  };
}

export function decodeImageAsset(dataUrl: string) {
  const match = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) throw new HttpError(400, '仅支持 PNG、JPEG 或 WebP 截图');
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1]!;
  const buf = Buffer.from(match[2]!, 'base64');
  if (!buf.length || buf.length > MAX_ASSET_BYTES) throw new HttpError(400, '截图为空或超过 5 MB 限制');
  const name = `${createHash('sha256').update(buf).digest('hex')}.${ext}`;
  return { name, buf };
}

export function openStore(directory: string, autoTitle = () => true, zoteroDirectory?: string) {
  const archiveDir = join(directory, 'archive');
  const assetsDir = join(directory, 'assets');
  const pdfsDir = join(directory, 'pdfs');
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(pdfsDir, { recursive: true });
  const db = new DatabaseSync(join(directory, 'pellucid.sqlite'));
  // Let SQLite recycle the WAL only after a completed checkpoint. Active
  // readers and uncommitted work must never be interrupted to reclaim space.
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    PRAGMA wal_autocheckpoint=512; PRAGMA journal_size_limit=1048576;`);
  db.exec(schema);
  ensureColumn(db, 'sources', 'kind', "TEXT NOT NULL DEFAULT 'web'");
  ensureColumn(db, 'sources', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'sources', 'local_file_hash', 'TEXT');
  ensureColumn(db, 'sources', 'parse_status', "TEXT NOT NULL DEFAULT 'native'");
  ensureColumn(db, 'sources', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sources', 'collection', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'sources', 'extra_collections', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'sources', 'deleted_at', 'TEXT');
  ensureColumn(db, 'sources', 'pdf_metadata_title', 'TEXT');
  ensureColumn(db, 'sources', 'pdf_title_manual', 'INTEGER');
  ensureColumn(db, 'sources', 'is_zotero', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sources', 'note_title_override', 'TEXT');
  db.exec("UPDATE sources SET parse_status = 'failed' WHERE parse_status = 'parsing'");
  ensureColumn(db, 'annotations', 'color', "TEXT NOT NULL DEFAULT 'amber'");
  ensureColumn(db, 'turns', 'thinking', 'TEXT');
  ensureColumn(db, 'turns', 'duration_ms', 'INTEGER');
  ensureColumn(db, 'turns', 'selection', 'TEXT');
  ensureColumn(db, 'turns', 'revisions', 'TEXT');
  ensureColumn(db, 'turns', 'active_revision', 'INTEGER');
  ensureColumn(db, 'turns', 'created_at', 'TEXT');
  ensureColumn(db, 'insights', 'answer_snapshot', 'TEXT');
  ensureColumn(db, 'knowledge_cards', 'evidence', 'TEXT');
  const legacyInsights = db.prepare(`SELECT i.id, i.text, t.question, t.answer, t.citations, t.created_at, t.revisions
    FROM insights i JOIN turns t ON i.turnId = t.id WHERE i.answer_snapshot IS NULL`).all();
  if (legacyInsights.length) {
    const saveSnapshot = db.prepare('UPDATE insights SET answer_snapshot = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of legacyInsights) {
        const revisions = parseRevisions(row.revisions);
        const matches = revisions?.filter(r => r.answer.includes(String(row.text)));
        const version = matches ? (matches.length === 1 ? matches[0] : undefined)
          : { question: String(row.question), citations: JSON.parse(String(row.citations)), createdAt: row.created_at };
        // Ambiguous old excerpts retain their text without borrowing a later question or citation.
        saveSnapshot.run(JSON.stringify(version ? { question: version.question, citations: version.citations, createdAt: version.createdAt ?? undefined } : null), row.id!);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  ensureColumn(db, 'turns', 'session_id', 'TEXT REFERENCES chat_sessions(id)');
  // Keep rowid as the tie-breaker so each session streams in insertion order.
  db.exec('CREATE INDEX IF NOT EXISTS turns_session ON turns(source_id, session_id)');
  db.exec(`CREATE INDEX IF NOT EXISTS turns_session_selection ON turns(source_id, session_id)
    WHERE selection IS NOT NULL AND selection <> 'null'`);
  ensureColumn(db, 'sources', 'chat_project_title', 'TEXT');
  ensureColumn(db, 'sources', 'chat_project_auto_title', 'TEXT');
  ensureColumn(db, 'sources', 'original_chat_title', 'TEXT');
  ensureColumn(db, 'sources', 'original_chat_auto_title', 'TEXT');
  ensureColumn(db, 'chat_sessions', 'title', 'TEXT');
  ensureColumn(db, 'chat_sessions', 'auto_title', 'TEXT');
  ensureColumn(db, 'chat_sessions', 'created_at', 'TEXT');
  db.exec(`
    UPDATE turns
    SET created_at = COALESCE(
      (
        SELECT CASE
          WHEN s.updated_at IS NOT NULL AND s.updated_at <> '' THEN
            CASE
              WHEN instr(s.updated_at, 'T') > 0 THEN s.updated_at
              ELSE replace(s.updated_at, ' ', 'T') || 'Z'
            END
          ELSE NULL
        END
        FROM sources s
        WHERE s.id = turns.source_id
      ),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    )
    WHERE created_at IS NULL OR created_at = ''
  `);
  ensureColumn(db, 'reading_organizers', 'last_apply', 'TEXT');
  ensureColumn(db, 'reading_organizers', 'excluded', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'reading_organizers', 'prepared_key', 'TEXT');
  ensureColumn(db, 'reading_organizers', 'owned_sections', "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'reading_organizers', 'note_citations', "TEXT NOT NULL DEFAULT '[]'");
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
  ensureColumn(db, 'notion_exports', 'stage_hash', 'TEXT');
  ensureColumn(db, 'notion_exports', 'pending_note', 'TEXT');
  ensureColumn(db, 'notion_exports', 'local_body', 'TEXT');
  ensureColumn(db, 'notion_exports', 'kept_edits', 'INTEGER NOT NULL DEFAULT 0');

  const touch = (id: string) => db.prepare('UPDATE sources SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);

  function upsertVersion(id: string, markdown: string, importedId?: string, web=false) {
    // Link-only web versions retain their identities for annotation anchors.
    // A marker never replaces a real local archive or claims to be a file.
    const marker=web && importedId ? 'link:'+importedId : undefined;
    if (marker && markdown===WEB_LIVE_ARCHIVE) {
      db.prepare(`INSERT INTO versions(id,source_id,hash) VALUES (?,?,?) ON CONFLICT(id) DO NOTHING`).run(importedId!,id,marker);
      if (!db.prepare('SELECT 1 FROM versions WHERE id=? AND source_id=?').get(importedId!,id)) throw Error('version mismatch');
      return importedId!;
    }
    const digest = hash(markdown);
    const path = join(archiveDir, `${digest}.md`);
    if (!existsSync(path)) replaceFile(path, markdown);
    const version = db.prepare('SELECT id FROM versions WHERE source_id = ? AND hash = ?').get(id, digest);
    const versionId = version ? String(version.id) : importedId ?? randomUUID();
    if (!version) {
      attachments.reuseArchive(markdown);
      const hydrated=marker && db.prepare('UPDATE versions SET hash=? WHERE id=? AND source_id=? AND hash=?').run(digest,versionId,id,marker).changes;
      if (!hydrated) db.prepare('INSERT INTO versions (id, source_id, hash) VALUES (?, ?, ?)').run(versionId, id, digest);
      const insert = db.prepare('INSERT INTO passages (version_id, text) VALUES (?, ?)');
      for (const passage of splitIntoCiteChunks(markdown)) insert.run(versionId, passage.text);
    }
    return versionId;
  }

  function sourceRowAny(id: string): (Source & { deletedAt: string | null }) | null {
    const row = db.prepare('SELECT id, kind, url, title, versionId, parse_status AS parseStatus, pinned, collection, extra_collections AS extraCollections, deleted_at AS deletedAt FROM sources WHERE id = ?').get(id);
    if (!row) return null;
    return {
      ...(row as unknown as Omit<Source, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      extraCollections: parseExtras(row.extraCollections),
      deletedAt: row.deletedAt ? String(row.deletedAt) : null,
    };
  }

  function source(id: string): Source {
    const row = db.prepare('SELECT id, kind, url, title, versionId, parse_status AS parseStatus, pdf_metadata_title AS pdfMetadataTitle, note_title_override AS noteTitleOverride, pinned, collection, extra_collections AS extraCollections FROM sources WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) throw new HttpError(404, '找不到此来源');
    return {
      ...(row as unknown as Omit<Source, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      extraCollections: parseExtras(row.extraCollections),
    };
  }

  function setParseStatus(id: string, status: ParseStatus) {
    db.prepare('UPDATE sources SET parse_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, id);
  }

  function updateSource(id: string, patch: { title?: string; noteTitle?: string; url?: string; pinned?: boolean; collection?: string; memberships?: {before:string[];after:string[]} }): Source {
    const current = source(id);
    const standalone = current.url.startsWith('local://note/');
    const name = patch.noteTitle ?? (standalone ? patch.title : undefined);
    const nextTitle = ((standalone ? name : patch.title) ?? current.title).trim().slice(0, 400);
    if (!nextTitle) throw new HttpError(400, '标题不能为空');
    let nextUrl = current.url;
    if (patch.url !== undefined && current.kind === 'web') {
      const normalized = sourceUrl(patch.url.trim());
      if (normalized !== current.url) {
        const conflict = db.prepare('SELECT id, deleted_at FROM sources WHERE url = ?').get(normalized) as { id: string; deleted_at: string | null } | undefined;
        if (conflict && conflict.id !== id) {
          if (conflict.deleted_at) throw new HttpError(409, '该网页链接位于回收站中，请先清空回收站或还原原资料');
          throw new HttpError(409, '该网页链接已存在于资料库中');
        }
        nextUrl = normalized;
      }
    }
    const nextPinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (current.pinned ? 1 : 0);
    let locations = sourceCollections(current);
    if (patch.memberships) {
      if (JSON.stringify(locations)!==JSON.stringify(patch.memberships.before))
        throw new HttpError(409,'资料所属合集已变更，请刷新后重试');
      locations=patch.memberships.after;
    } else if (patch.collection!==undefined && patch.collection.trim()!==(current.collection ?? '')) {
      locations=patch.collection.trim() ? [patch.collection.trim()] : [];
    }
    const [nextCollection='', ...others]=locations;
    const write = () => {
      if (patch.memberships || patch.collection!==undefined) ensureCollections(db,locations);
      db.prepare(`UPDATE sources SET title = ?, url = ?, pinned = ?, collection = ?, extra_collections = ?,
        note_title_override = coalesce(?, note_title_override),
        pdf_title_manual = CASE WHEN ? THEN 1 ELSE pdf_title_manual END,
        updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(nextTitle, nextUrl, nextPinned, nextCollection, JSON.stringify(others), name?.trim() ?? null, Number(patch.title !== undefined), id);
    };
    if (db.isTransaction || (!patch.memberships && patch.collection===undefined)) write();
    else transaction(db,write);
    return source(id);
  }

  function moveToCollection(ids: string[], collection: string, add = false) {
    transaction(db, () => {
      const rows = db.prepare(`SELECT id,collection,extra_collections FROM sources
        WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
      if (rows.length !== ids.length) throw new HttpError(409, '部分资料已移至回收站或被删除，请重新选择');
      ensureCollections(db,[collection]);
      const update=db.prepare('UPDATE sources SET collection=?,extra_collections=?,updated_at=CURRENT_TIMESTAMP WHERE id=?');
      for (const row of rows) {
        const paths=sourceCollections({collection:String(row.collection),extraCollections:parseExtras(row.extra_collections)});
        if (add && paths.includes(collection)) continue;
        if (add && paths.length>=membershipLimit) throw new HttpError(400,'所属合集数量已达上限');
        const [first, ...others]=add ? [...paths,collection] : [collection];
        update.run(first!,JSON.stringify(others),row.id!);
      }
    });
  }

  function localPdfActivity() {
    const rows = db.prepare(`SELECT s.url,
      (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
      (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount
      FROM sources s WHERE s.deleted_at IS NULL AND s.kind = 'pdf' AND s.url LIKE 'file:%'`).all();
    return new Map(rows.map(row => [String(row.url), { annotationCount: Number(row.annotationCount), turnCount: Number(row.turnCount) }]));
  }


  function annotations(id: string, limit=-1): Annotation[] {
    const rows = db.prepare('SELECT id, versionId, anchor, color, comment FROM annotations WHERE source_id = ? ORDER BY rowid LIMIT ?').all(id,limit);
    return rows.map(row => ({ ...row, anchor: JSON.parse(String(row.anchor)) }) as Annotation);
  }

  function noteSummary(id:string) {
    source(id);
    const count=db.prepare(`SELECT
      (SELECT count(*) FROM insights i JOIN turns t ON t.id=i.turnId WHERE t.source_id=?) +
      (SELECT count(*) FROM knowledge_cards WHERE source_id=?) AS total`).get(id,id);
    return {annotations:annotations(id,30),note:noteVersion(id).body,insightCount:Number(count!.total)};
  }

  function parseRevisions(raw: unknown): TurnRevision[] | undefined {
    if (typeof raw !== 'string' || !raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) && parsed.length > 0 ? (parsed as TurnRevision[]) : undefined;
    } catch {
      return undefined;
    }
  }

  function turns(id: string, scope?: { turnIds: string[] }): Turn[] {
    const params: (string | null)[] = [id];
    let filter = '';
    if (scope) {
      filter = ` AND id IN (${scope.turnIds.map(() => '?').join(',')})`;
      params.push(...scope.turnIds);
    }
    // For a handful of turn IDs SQLite may otherwise scan the entire source
    // in insertion order to avoid sorting the small result.
    const index = scope ? ' INDEXED BY turns_source_id' : '';
    const rows = db.prepare(`SELECT id, session_id, question, answer, thinking, duration_ms, citations, selection, revisions, active_revision AS activeRevision, created_at AS createdAt FROM turns${index} WHERE source_id = ?${filter} ORDER BY rowid ASC`).all(...params);
    return rows.map(row => {
      const revisions = parseRevisions(row.revisions);
      const hasMulti = revisions && revisions.length > 1;
      const activeIdx = hasMulti && typeof row.activeRevision === 'number'
        ? Math.max(0, Math.min(revisions.length - 1, row.activeRevision))
        : hasMulti ? revisions.length - 1 : undefined;
      return {
        id: String(row.id),
        ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
        question: String(row.question),
        answer: String(row.answer),
        ...(row.selection ? { selection: JSON.parse(String(row.selection)) } : {}),
        ...(row.thinking ? { thinking: String(row.thinking) } : {}),
        ...(typeof row.duration_ms === 'number' ? { durationMs: row.duration_ms } : {}),
        citations: JSON.parse(String(row.citations)),
        ...(row.createdAt ? { createdAt: String(row.createdAt) } : {}),
        ...(hasMulti ? { revisions, activeRevision: activeIdx } : {}),
      } as Turn;
    });
  }

  function readingBase(id: string) {
    const item = source(id);
    const draft = noteVersion(id);
    return { source: item, annotations: annotations(id), note: draft.revision ? draft.body : null, noteRevision: draft.revision };
  }

  // Scan cheap text projections before decoding citations and revisions.
  // Regeneration includes the target for revision lookup but never later turns.
  function recentTurnIds(id: string, input: Partial<Question>) {
    const session = input.sessionId ?? null;
    const target = input.replaceTurnId;
    const params = target ? [id, session, target, id, session] : [id, session];
    const bound = target ? ' AND rowid <= (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?)' : '';
    const rows = db.prepare(`SELECT id, substr(question,1,${CHAT_EXCERPT.question}) AS question, substr(answer,1,${CHAT_EXCERPT.answer}) AS answer
      FROM turns WHERE source_id = ? AND session_id IS ?${bound} ORDER BY rowid DESC`).iterate(...params);
    const ids: string[] = [];
    let spent = 0;
    for (const row of rows) {
      if (row.id !== target) {
        if (input.mode === 'distill') {
          if (ids.length >= MAX_CARD_TURNS + (target ? 1 : 0)) break;
        } else {
          spent += exchangeCost({ question: String(row.question), answer: String(row.answer) }, spent).cost;
          if (spent > MAX_RECENT_CHARS) break;
        }
      }
      ids.push(String(row.id));
    }
    return ids;
  }

  function readingForQuestion(id: string, input: Partial<Question>): Reading {
    if (input.mode === 'synthesize') return reading(id);
    const turnIds = input.ephemeral || (input.includeHistory === false && !input.replaceTurnId) ? [] : recentTurnIds(id, input);
    return { ...readingBase(id), turns: turnIds.length ? turns(id, { turnIds }) : [], insights: [] };
  }

  // Text only, newest first. The caller stops at its local scan budget.
  function *historyBefore(sourceId: string, sessionId: string | undefined, beforeId: string) {
    const rows = db.prepare(`SELECT substr(question,1,${CHAT_EXCERPT.question}) AS question, substr(answer,1,${CHAT_EXCERPT.answer}) AS answer,
        selection IS NOT NULL AND selection <> 'null' AS attached
      FROM turns WHERE source_id = ? AND session_id IS ?
        AND rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?)
      ORDER BY rowid DESC`).iterate(sourceId, sessionId ?? null, beforeId, sourceId, sessionId ?? null);
    for (const row of rows) {
      if (row.attached) break;
      yield { question: String(row.question), answer: String(row.answer) };
    }
  }

  // Only inspect active citations in this conversation, never past answers
  // or inactive revisions. A retry must not see pages cited after its turn.
  function citedPageVersions(sourceId: string, pageOrigin: string, sessionId?: string, before?: string) {
    const rows = db.prepare(`SELECT citations FROM turns WHERE source_id = ? AND session_id IS ?
      AND (? IS NULL OR rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?))
      ORDER BY rowid DESC LIMIT 24`).all(sourceId, sessionId ?? null, before ?? null, before ?? null, sourceId, sessionId ?? null);
    const pages = new Map<string, string>();
    for (const row of rows) {
      for (const { kind, anchor, versionId, sourceId: origin } of JSON.parse(String(row.citations)) as Citation[]) {
        if ((kind !== 'document' && kind !== 'selection') || !anchor?.pageUrl || anchor.note || anchor.chat ||
            (origin && origin !== sourceId) || pages.has(versionId)) continue;
        // Navigating to another site in the same tab must not mix chapters.
        const page = URL.parse(anchor.pageUrl);
        if (!page || page.username || page.password || page.origin !== pageOrigin) continue;
        pages.set(versionId, anchor.pageUrl);
        if (pages.size >= 6) return pages;
      }
    }
    return pages;
  }

  // Resolve the subject just before the recent window without loading older
  // answers or revisions. Never skip a newer selection to find a matching one.
  function selectionBefore(sourceId: string, sessionId: string | undefined, beforeTurnId: string) {
    const row = db.prepare(`SELECT selection, citations FROM turns
      WHERE source_id = ? AND session_id IS ? AND selection IS NOT NULL AND selection <> 'null'
        AND rowid < (SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?)
      ORDER BY rowid DESC LIMIT 1`).get(sourceId, sessionId ?? null, beforeTurnId, sourceId, sessionId ?? null);
    if (row) return {
      selection: JSON.parse(String(row.selection)) as Turn['selection'],
      citations: JSON.parse(String(row.citations)) as Citation[],
    };
  }

  function reading(id: string): Reading {
    const base = readingBase(id);
    const insights: Insight[] = db.prepare(`SELECT insights.id, turnId, text, answer_snapshot FROM insights JOIN turns ON turnId = turns.id
      WHERE turns.source_id = ? ORDER BY insights.rowid`).all(id).map(row => ({
        id: String(row.id), turnId: String(row.turnId), text: String(row.text),
        answerSnapshot: JSON.parse(String(row.answer_snapshot ?? 'null')) ?? undefined,
      }));
    const cards = db.prepare('SELECT id, text, provenance FROM knowledge_cards WHERE source_id = ? ORDER BY rowid').all(id)
      .map(row => ({ id: String(row.id), text: String(row.text), provenance: JSON.parse(String(row.provenance)) as CardProvenance }));
    return {
      ...base, turns: turns(id),
      chatSessionIds: db.prepare('SELECT id FROM chat_sessions WHERE source_id = ? ORDER BY rowid DESC').all(id).map(row => String(row.id)),
      insights: [...insights, ...cards],
    };
  }

  function requireChatSession(sourceId: string, sessionId: string) {
    if (!db.prepare('SELECT 1 FROM chat_sessions WHERE source_id = ? AND id = ?').get(sourceId, sessionId)) {
      throw new HttpError(404, '找不到此会话');
    }
  }

  function createChatSession(sourceId: string) {
    source(sourceId);
    const id = randomUUID();
    db.prepare('INSERT INTO chat_sessions (id, source_id, created_at) VALUES (?, ?, ?)').run(id, sourceId, new Date().toISOString());
    return id;
  }

  function listChatProjects(sourceId?: string): ChatProject[] {
    const filter = sourceId ? 'AND s.id = ?' : '';
    const parameters = sourceId ? [sourceId] : [];
    // Preserve the previous live-version scan order when activity timestamps tie.
    const sources = db.prepare(`SELECT s.id, s.title, s.kind, s.updated_at, s.chat_project_title, s.chat_project_auto_title, s.original_chat_title, s.original_chat_auto_title
      FROM sources s WHERE s.deleted_at IS NULL ${filter}
        AND (EXISTS (SELECT 1 FROM chat_sessions c WHERE c.source_id = s.id)
          OR EXISTS (SELECT 1 FROM turns t WHERE t.source_id = s.id)
          OR s.chat_project_title IS NOT NULL OR s.original_chat_title IS NOT NULL)
      ORDER BY s.versionId, s.rowid`).all(...parameters);
    const projects = new Map(sources.map(row => {
      const sourceTitle = String(row.title);
      const project: ChatProject = {
        sourceId: String(row.id), sourceTitle, kind: row.kind as Source['kind'],
        title: String(row.chat_project_title ?? row.chat_project_auto_title
          ?? (cleanChatTitle(sourceTitle.replace(/\.(pdf|md|markdown)$/i, '')) || sourceTitle)),
        updatedAt: String(row.updated_at), conversations: [],
      };
      return [project.sourceId, project];
    }));
    const sessions = db.prepare(`SELECT c.id, c.source_id, c.title, c.auto_title, c.created_at
      FROM chat_sessions c JOIN sources s ON s.id = c.source_id WHERE s.deleted_at IS NULL ${filter}
      ORDER BY c.rowid DESC`).all(...parameters);
    const histories = db.prepare(`WITH activity AS (
        SELECT t.source_id, t.session_id, MIN(t.rowid) AS first_turn, MAX(t.rowid) AS last_turn
        FROM turns t JOIN sources s ON s.id = t.source_id
        WHERE s.deleted_at IS NULL ${filter} GROUP BY t.source_id, t.session_id
      ) SELECT activity.source_id, activity.session_id,
          COALESCE(NULLIF(first.question, ''), substr(json_extract(first.selection, '$.exact'), 1, 160), '') AS question, last.created_at
        FROM activity JOIN turns first ON first.rowid = activity.first_turn JOIN turns last ON last.rowid = activity.last_turn`).all(...parameters);
    const historyBySession = new Map(histories.map(row => [`${row.source_id}:${row.session_id ?? ''}`, row]));
    const forSort = (value: string) => Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z') || 0;
    const add = (project: ChatProject, id: string | undefined, title: string | null, createdAt?: string) => {
      const history = historyBySession.get(`${project.sourceId}:${id ?? ''}`);
      const conversation: ChatConversation = {
        ...(id ? { id } : {}),
        title: title || (history ? titleFromQuestion(String(history.question)) : ''),
        updatedAt: String(history?.created_at ?? createdAt ?? project.updatedAt),
      };
      project.conversations.push(conversation);
    };
    for (const row of sessions) {
      const project = projects.get(String(row.source_id));
      if (project) add(project, String(row.id), (row.title ?? row.auto_title) as string | null, row.created_at as string | undefined);
    }
    for (const row of sources) {
      const project = projects.get(String(row.id))!;
      if (row.original_chat_title || historyBySession.has(`${project.sourceId}:`)) {
        add(project, undefined, (row.original_chat_title ?? row.original_chat_auto_title) as string | null);
      }
      project.conversations.sort((a, b) => forSort(b.updatedAt) - forSort(a.updatedAt));
      project.updatedAt = project.conversations[0]?.updatedAt ?? project.updatedAt;
    }
    return [...projects.values()].sort((a, b) => forSort(b.updatedAt) - forSort(a.updatedAt));
  }

  function chatTitleTurns(sourceId: string, sessionId: string | null | undefined, count: number) {
    const onlySession = sessionId === undefined ? '' : 'AND session_id IS ?';
    const params = sessionId === undefined ? [sourceId, count] : [sourceId, sessionId, count];
    return db.prepare(`SELECT id, question, selection, citations FROM turns WHERE source_id = ? ${onlySession} ORDER BY rowid LIMIT ?`).all(...params)
      .map(row => ({ id: String(row.id), question: String(row.question),
        selection: row.selection ? JSON.parse(String(row.selection)) as Turn['selection'] : null,
        citations: JSON.parse(String(row.citations)) as Citation[] }));
  }

  function renameChatProject(sourceId: string, title: string) {
    source(sourceId);
    db.prepare('UPDATE sources SET chat_project_title = ? WHERE id = ?').run(title || null, sourceId);
  }

  function needsAutomaticProjectTitle(sourceId: string) {
    return Boolean(db.prepare('SELECT 1 FROM sources WHERE id = ? AND chat_project_title IS NULL AND chat_project_auto_title IS NULL').get(sourceId));
  }

  function saveAutomaticProjectTitle(sourceId: string, title: string) {
    db.prepare('UPDATE sources SET chat_project_auto_title = ? WHERE id = ? AND chat_project_title IS NULL AND chat_project_auto_title IS NULL')
      .run(title, sourceId);
  }

  function renameChatSession(sourceId: string, sessionId: string | undefined, title: string) {
    source(sourceId);
    if (sessionId) {
      requireChatSession(sourceId, sessionId);
      db.prepare('UPDATE chat_sessions SET title = ? WHERE source_id = ? AND id = ?').run(title || null, sourceId, sessionId);
    } else {
      db.prepare('UPDATE sources SET original_chat_title = ? WHERE id = ?').run(title || null, sourceId);
    }
  }

  function saveAutomaticChatTitle(sourceId: string, sessionId: string | undefined, title: string) {
    if (sessionId) {
      db.prepare('UPDATE chat_sessions SET auto_title = ? WHERE source_id = ? AND id = ? AND title IS NULL AND auto_title IS NULL')
        .run(title, sourceId, sessionId);
    } else {
      db.prepare('UPDATE sources SET original_chat_auto_title = ? WHERE id = ? AND original_chat_title IS NULL AND original_chat_auto_title IS NULL')
        .run(title, sourceId);
    }
  }

  function needsAutomaticChatTitle(sourceId: string, sessionId?: string) {
    return Boolean(sessionId
      ? db.prepare('SELECT 1 FROM chat_sessions WHERE source_id = ? AND id = ? AND title IS NULL AND auto_title IS NULL').get(sourceId, sessionId)
      : db.prepare('SELECT 1 FROM sources WHERE id = ? AND original_chat_title IS NULL AND original_chat_auto_title IS NULL').get(sourceId));
  }

  function resetAutomaticChatTitle(sourceId: string, sessionId: string | null) {
    if (sessionId) db.prepare('UPDATE chat_sessions SET auto_title = NULL WHERE source_id = ? AND id = ?').run(sourceId, sessionId);
    else db.prepare('UPDATE sources SET original_chat_auto_title = NULL WHERE id = ?').run(sourceId);
  }

  function idForUrl(url: string) {
    return db.prepare('SELECT id FROM sources WHERE url = ? AND deleted_at IS NULL').get(sourceUrl(url))?.id as string | undefined;
  }

  function capture(input: Capture): Source {
    const url = sourceUrl(input.url);
    db.exec('BEGIN IMMEDIATE');
    try {
      const { annotation } = input;
      const saved = annotation && db.prepare('SELECT source_id FROM annotations WHERE id = ?').get(annotation.id);
      const existingRow = db.prepare('SELECT id, title, versionId, deleted_at FROM sources WHERE url = ?').get(url) as
        { id: string; title: string; versionId: string | null; deleted_at: string | null } | undefined;
      const oldId = existingRow?.id;
      if (oldId && !existingRow?.deleted_at && input.markdown === WEB_LIVE_ARCHIVE && !annotation) {
        const current = source(oldId);
        db.exec('COMMIT');
        return current;
      }
      if (saved) {
        if (saved.source_id !== oldId) throw new HttpError(409, '该高亮标识已用于另一来源');
        if (existingRow?.deleted_at) {
          db.prepare('UPDATE sources SET deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(oldId);
        }
        const current = source(String(saved.source_id));
        db.exec('COMMIT');
        return current;
      }

      const id = oldId ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'web', url, input.title);
      const retained = input.markdown === WEB_LIVE_ARCHIVE ? existingRow : undefined;
      const versionId = retained?.versionId ?? upsertVersion(id, input.markdown);
      const title = !autoTitle() ? existingRow?.title ?? input.title
        : /^https?:\/\//i.test(input.title) ? inferMarkdownTitle(input.markdown, input.title) : input.title;
      db.prepare('UPDATE sources SET versionId = ?, title = CASE WHEN pdf_title_manual = 1 THEN title ELSE ? END, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, retained?.title ?? title, id);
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

  function insertNote(title: string, collection='') {
    const id = randomUUID();
    if (collection) ensureCollections(db,[collection]);
    db.prepare("INSERT INTO sources (id, kind, url, title, collection) VALUES (?, 'markdown', ?, ?, ?)").run(id, 'local://note/' + id, title, collection);
    db.prepare('UPDATE sources SET versionId = ? WHERE id = ?').run(upsertVersion(id, ''), id);
    return source(id);
  }

  function createNote(title: string, collection='', body='') {
    return transaction(db,()=>{
      const item=insertNote(title,collection);
      if (body) writeNote(item.id,body,0);
      return source(item.id);
    });
  }

  // A copied remote image reference must not authorize uploading a matching
  // local file. A whole-note copy includes references in marks and evidence.
  function protectRemoteImages(from:string, to:string, body?:string) {
    db.prepare(`INSERT OR IGNORE INTO sync_remote_asset_refs(source_id,name)
      SELECT ?,name FROM sync_remote_asset_refs WHERE source_id=? AND (? IS NULL OR instr(?,name)>0)`).run(to,from,body ?? null,body ?? null);
  }

  function copyReadingNote(id:string, revision:number, trash=false, title?:string) {
    return transaction(db,()=>{
      const original=source(id);
      const current=noteVersion(id);
      if (isStandaloneNote(original) || !current.body.trim()) throw new HttpError(400,'没有可另存的阅读笔记');
      if (current.revision!==revision) throw new HttpError(409,'笔记已更新，请重新查看');
      if (db.prepare('SELECT 1 FROM sync_conflicts WHERE key=?').get(id) && trash)
        throw new HttpError(409,'请先在存储与同步中处理冲突');
      const name=title || original.noteTitleOverride || noteTitle(current.body) || original.title;
      const copy=insertNote(name,original.collection);
      if (title || original.noteTitleOverride) updateSource(copy.id,{noteTitle:name});
      writeNote(copy.id,current.body,0);
      const insert=db.prepare('INSERT INTO annotations (id, source_id, versionId, anchor, color, comment) VALUES (?, ?, ?, ?, ?, ?)');
      for (const row of db.prepare(`SELECT anchor,color,comment FROM annotations
        WHERE source_id=? AND json_extract(anchor,'$.note')=1 AND json_extract(anchor,'$.chat') IS NULL`).iterate(id)) {
        insert.run(randomUUID(),copy.id,copy.versionId,row.anchor!,row.color!,row.comment!);
      }
      // Retain evidence numbers and attribution without duplicating chat,
      // pending proposals or the original note's undo history.
      const evidence=db.prepare('SELECT note_citations FROM reading_organizers WHERE source_id=?').get(id);
      if (evidence?.note_citations && evidence.note_citations!=='[]') {
        const refs=(JSON.parse(String(evidence.note_citations)) as Citation[]).map(c=>({...c,sourceId:c.sourceId || id}));
        db.prepare('INSERT INTO reading_organizers (source_id,note_citations) VALUES (?,?)').run(copy.id,JSON.stringify(refs));
      }
      protectRemoteImages(id,copy.id);
      if (trash) trashSource(id);
      return source(copy.id);
    });
  }

  // Two installations can independently import the same web page. Use
  // its shared identity in Markdown but navigate using the current local id.
  const referenceKey=(id:string)=>String(db.prepare('SELECT remote_id FROM sync_web_routes WHERE local_id=?').get(id)?.remote_id ?? id);

  function noteLinks(id:string) {
    if (isStandaloneNote(source(id))) {
      const keys=[...noteSourceIds(noteVersion(id).body)];
      return db.prepare(`SELECT s.id FROM sources s LEFT JOIN sync_web_routes r ON r.local_id=s.id
        WHERE s.deleted_at IS NULL AND s.url NOT LIKE 'local://note/%'
        AND (s.id IN (SELECT value FROM json_each(?)) OR r.remote_id IN (SELECT value FROM json_each(?)))`)
        .all(JSON.stringify(keys),JSON.stringify(keys)).map(row=>String(row.id));
    }
    const remote=referenceKey(id);
    const notes=db.prepare(`SELECT s.id,n.body FROM notes n JOIN sources s ON s.id=n.source_id
      WHERE s.deleted_at IS NULL AND s.url LIKE 'local://note/%' AND (instr(n.body,?) OR instr(n.body,?))`);
    const result:string[]=[];
    for (const row of notes.iterate('#pellucid-source-'+id,'#pellucid-source-'+remote)) {
      const links=noteSourceIds(String(row.body));
      if (links.has(id) || links.has(remote)) result.push(String(row.id));
    }
    return result;
  }

  function citeSource(id:string, input:{noteId?:string; revision:number; annotationId?:string; comment?:string; english?:boolean}) {
    return transaction(db,()=>{
      const original=source(id);
      if (isStandaloneNote(original) || library.isZotero(id))
        throw new HttpError(400,'请选择资料库中的原文');
      const target=input.noteId ? source(input.noteId) : insertNote(input.english ? 'Untitled note' : '未命名笔记',original.collection);
      if (!isStandaloneNote(target)) throw new HttpError(400,'请选择独立笔记');
      const current=noteVersion(target.id);
      if (current.revision!==input.revision) throw new HttpError(409,'笔记已更新，请重新查看');
      const key=referenceKey(id);
      const existing=noteSourceIds(current.body);
      if (!input.annotationId && (existing.has(key) || existing.has(id))) return {source:target,note:current};
      const parts=[noteSourceLink(key,original.title)];
      if (input.annotationId) {
        const row=db.prepare('SELECT anchor,comment FROM annotations WHERE id=? AND source_id=?').get(input.annotationId,id);
        if (!row) throw new HttpError(404,'批注已删除');
        const anchor=JSON.parse(String(row.anchor)) as Annotation['anchor'];
        if (anchor.note || anchor.chat || (anchor.imageAsset && !ASSET_NAME.test(anchor.imageAsset)))
          throw new HttpError(400,'请选择原文批注');
        parts.push(annotationMarkdown(anchor,input.comment ?? String(row.comment),input.english));
      }
      const added=parts.join('\n\n');
      const before=current.body ? current.body+'\n\n' : '';
      const body=before+added;
      if (body.length>MAX_NOTE_CHARS) throw new HttpError(400,'笔记已达到长度上限');
      if (!noteSourceIds(body).has(key)) throw new HttpError(409,'请先补全笔记末尾的代码块');
      const result=writeNote(target.id,body,current.revision);
      protectRemoteImages(id,target.id,added);
      return {source:source(target.id),note:result.note,insertedAt:before.length};
    });
  }

  // A guide is a normal, editable document. Never reseed the user's version on replay.
  function openWelcome(english: boolean, firstRun: boolean): Source | null {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (firstRun && db.prepare('SELECT 1 FROM sources LIMIT 1').get()) {
        db.exec('COMMIT');
        return null;
      }
      const prefix = english ? 'local://welcome/en/' : 'local://welcome/zh/';
      const found = db.prepare('SELECT id FROM sources WHERE url LIKE ? AND deleted_at IS NULL LIMIT 1')
        .get(prefix + '%');
      const id = found ? String(found.id) : randomUUID();
      if (!found) {
        const title = english ? 'Welcome to Pellucid' : '欢迎使用 Pellucid';
        db.prepare("INSERT INTO sources (id, kind, url, title) VALUES (?, 'markdown', ?, ?)").run(id, prefix + id, title);
        const text = english ? `# Welcome to Pellucid

The best reading notes begin with a question you want to answer.

## Why do we forget what we read?

Rereading a paragraph makes it feel familiar. Close the page and try explaining it to someone else. Where your explanation stalls, you have found a question worth asking.

## Try it here

1. Highlight one sentence that matters to you.
2. In Chat, ask for an example from your own field.
3. Open **Note** and write the idea in your own words. Your note saves automatically.

## Create a standalone note

Choose **+ → New note** in the top bar and start typing. Click the title to rename it. Select text to highlight it or ask a question.

Use the toolbar to add headings, tables and Mermaid diagrams. Choose the pen for live preview or the angle brackets for Markdown source. Open **⋯** to adjust the font, size and outline position.

Right-click a collection to create a subcollection or a note inside it.

## Keep reading

Use **+** to open a PDF, Markdown file or web page. Drag another source to the edge of the reader to compare them. To close a pane, drag its dotted handle to the red button at the bottom. Your sources stay in the library.

## Ask about a figure

1. Start your local model server or sign in to your CLI. Open **Settings → Local AI**, rescan and connect. If you have an API key, choose **Models** instead.
2. Open a PDF. Hold **Alt** (Option on Mac) and drag across the figure and its caption.
3. Click the sparkle on the floating toolbar. In Chat, choose a vision model and ask which comparison supports the conclusion.

Find the walkthrough and illustrated guide in **Settings → Help**.` :
          `# 欢迎使用 Pellucid

一份值得重读的笔记，往往从一个你想弄明白的问题开始。

## 为什么读过的内容容易忘？

重读一段话时，我们很容易把熟悉感当成理解。合上书，试着讲给朋友听。讲到一半卡住的地方，恰好是值得追问的地方。

## 用这一页试一试

1. 划出一句你想记住的话，选个颜色。
2. 在「问答」里追问，试着让模型用你熟悉的例子解释它。
3. 打开「笔记」，用自己的话写下理解。内容会自动保存。

## 新建独立笔记

点左上角 **＋ → 新建笔记** 就能开始写。点上方标题可改名，选中文字能添加批注或提问。

用工具栏插入标题、表格和 Mermaid 流程图。点右上角的代码图标查看 Markdown 源码，点铅笔切回直接编辑。点 **⋯** 调整字体、字号和目录位置。

右键点击左侧合集，可以在里面新建子合集或笔记。

## 继续阅读

用左上角的 **＋** 打开 PDF、Markdown 或网页。把第二份资料拖到阅读区边缘，就能对照阅读。把栏标题旁的点阵手柄拖到底部红色按钮上可关闭该栏，资料仍会保留。

## 用论文里的图提问

1. 启动本地模型服务或登录命令行工具。打开 **设置 → 本机服务**，重新扫描，点「一键接入」。有 API 密钥也可以在「模型接入」配置。
2. 打开 PDF，按住 **Alt**（Mac 用 Option）拖动，框住图表和图注。
3. 点悬浮工具条的星芒图标。在问答里选择支持图片的模型，试问「哪一组对比最能支持作者的结论？」。

在 **设置 → 帮助** 可以重走引导，也能打开完整图文教程。`;
        db.prepare('UPDATE sources SET versionId = ? WHERE id = ?').run(upsertVersion(id, text), id);
      }
      const result = source(id);
      db.exec('COMMIT');
      return result;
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
      title = input.title?.trim() || (autoTitle() ? inferMarkdownTitle(file.markdown, file.fallback, /\.txt$/i.test(file.url)) : file.fallback);
      markdown = file.markdown;
      fileHash = file.digest;
      if (!markdown) throw new HttpError(400, '文件内容为空');
    } else if (input.markdown?.trim()) {
      markdown = input.markdown.trim().slice(0, MAX_ARCHIVE_CHARS);
      title = inferMarkdownTitle(markdown, input.title?.trim() || '本地笔记');
      const slug = title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'note';
      url = `local://markdown/${slug}-${hash(markdown).slice(0, 10)}`;
      if (!autoTitle()) title = input.title?.trim() || '本地笔记';
      else if (input.plainText) title = inferMarkdownTitle(markdown, title, true);
    } else {
      throw new HttpError(400, '请提供本地文件路径或 Markdown 正文');
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT id FROM sources WHERE url = ?').get(url)?.id as string | undefined;
      const id = existing ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'markdown', url, title);
      const versionId = upsertVersion(id, markdown);
      db.prepare('UPDATE sources SET versionId = ?, title = CASE WHEN pdf_title_manual = 1 THEN title ELSE ? END, local_file_hash = ?, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(versionId, title, fileHash, id);
      db.exec('COMMIT');
      return source(id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  let zoteroStorage: string | undefined;
  function inZoteroStorage(path: string) {
    if (/[\\/]Zotero[\\/]storage[\\/]/i.test(path)) return true;
    if (!zoteroStorage) return false;
    const part = relative(zoteroStorage,path);
    return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
  }

  // Older imports only retain a file URL. Match paths locally, without reading
  // any PDFs. Keep the origin when the library is disconnected or moved.
  function markZoteroLinks(matches: (path:string) => boolean) {
    const linked = db.prepare("SELECT id,url FROM sources WHERE kind='pdf' AND is_zotero=0 AND url LIKE 'file:%'").all();
    const ids = linked.filter(row => {
      try { return matches(fileURLToPath(String(row.url))); }
      catch { return true; } // Never sync an unresolvable file URL.
    });
    if (ids.length) transaction(db, () => {
      const mark = db.prepare('UPDATE sources SET is_zotero=1 WHERE id=?');
      for (const row of ids) mark.run(row.id);
    });
  }

  function configureZotero(root?: string) {
    zoteroStorage = root && resolve(root);
    if (zoteroStorage && basename(zoteroStorage).toLowerCase() !== 'storage') zoteroStorage = join(zoteroStorage,'storage');
    markZoteroLinks(inZoteroStorage);
  }

  // Legacy external links can also be recognized when the user opens the
  // catalog. Never copy Zotero's database just to run a sync.
  function matchZoteroCatalog(catalog: ZoteroCatalog) {
    const normalize = (path:string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    const paths = new Set<string>();
    for (const item of catalog.items) for (const file of item.files) paths.add(normalize(file.path));
    markZoteroLinks(path => paths.has(normalize(path)));
  }

  function importPdf(input: LocalPdfImport): Source {
    let url: string;
    let title: string;
    let zotero = false;
    if (input.path?.trim()) {
      const resolved = resolve(input.path.trim());
      zotero = input.origin === 'zotero' || inZoteroStorage(resolved);
      const ext = extname(resolved).toLowerCase();
      if (ext !== '.pdf') throw new HttpError(400, '仅支持导入 .pdf 文件');
      if (!existsSync(resolved) || !lstatSync(resolved).isFile()) throw new HttpError(404, '找不到该本地 PDF 文件');
      const file = openSync(resolved, 'r');
      try {
        const header = Buffer.alloc(5);
        if (readSync(file, header) !== header.length || header.toString('ascii') !== '%PDF-') {
          throw new HttpError(400, '该文件不是有效的 PDF 文档');
        }
      } finally { closeSync(file); }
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
      db.prepare("INSERT OR IGNORE INTO sources (id, kind, url, title, pdf_title_manual, is_zotero) VALUES (?, 'pdf', ?, ?, 0, ?)").run(id, url, title, Number(zotero));
      if (existing && zotero) db.prepare('UPDATE sources SET is_zotero=1 WHERE id=? AND is_zotero=0').run(id);
      const versionId = existing?.versionId || upsertVersion(id, PDF_PENDING_ARCHIVE);
      db.prepare('UPDATE sources SET versionId = ?, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(versionId, id);
      db.exec('COMMIT');
      return source(id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function recordPdfTitle(id: string, metadataTitle: string, automatic: boolean) {
    const current = source(id);
    if (current.kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
    const flag = db.prepare('SELECT pdf_title_manual FROM sources WHERE id = ?').get(id)!.pdf_title_manual;
    // Older uploads have no original filename on record. Keep their display title until the user chooses one.
    const legacyFilename = current.url.startsWith('file://') ? basename(fileURLToPath(current.url)).replace(/\.pdf$/i, '') : '本地 PDF';
    const manual = flag === null ? current.title !== legacyFilename : Boolean(flag);
    const title = automatic && !manual && metadataTitle ? metadataTitle : current.title;
    const changed = current.pdfMetadataTitle !== metadataTitle || current.title !== title;
    if (changed || flag === null) {
      db.prepare('UPDATE sources SET pdf_metadata_title = ?, pdf_title_manual = ?, title = ? WHERE id = ?')
        .run(metadataTitle, Number(manual), title, id);
    }
    return { source: changed ? source(id) : current, changed };
  }

  function readPdfBinary(id: string): Buffer {
    const current = source(id);
    if (current.kind !== 'pdf') throw new HttpError(400, '该来源不是 PDF 文档');
    let filePath: string;
    if (current.url.startsWith('file://')) {
      filePath = fileURLToPath(current.url);
    } else if (current.url.startsWith('local://cloud/')) {
      const name = db.prepare("SELECT json_extract(descriptor,'$.hash') AS hash FROM sync_pdfs WHERE source_id=?").get(id)?.hash;
      if (typeof name !== 'string' || !/^[a-f0-9]{64}$/.test(name)) throw new HttpError(409, '原设备未同步 PDF 文件');
      filePath = join(pdfsDir, name + '.pdf');
      if (!existsSync(filePath)) throw new HttpError(409, '请登录账号并开启文件同步后下载 PDF');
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
    const { name, buf } = decodeImageAsset(dataUrl);
    const dest = join(assetsDir, name);
    if (!existsSync(dest)) writeFileSync(dest, buf, { mode: 0o600 });
    attachments.stage(name);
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
      if (current.kind !== 'markdown' && current.kind !== 'pdf' && current.kind !== 'web') {
        throw new HttpError(400, '不支持更新此来源的正文索引');
      }
      const title = current.kind === 'markdown' && autoTitle() && !db.prepare('SELECT pdf_title_manual FROM sources WHERE id = ?').get(id)?.pdf_title_manual
        ? inferMarkdownTitle(clean, current.title, /\.txt$/i.test(current.url)) : current.title;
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

  function removeSourcePermanent(id: string) {
    db.prepare('DELETE FROM insights WHERE turnId IN (SELECT id FROM turns WHERE source_id = ?)').run(id);
    db.prepare('DELETE FROM knowledge_cards WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM turns WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM chat_sessions WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM annotations WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM notes WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM reading_materials WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM reading_organizers WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM exports WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM notion_exports WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM passages WHERE version_id IN (SELECT id FROM versions WHERE source_id = ?)').run(id);
    db.prepare('DELETE FROM versions WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  }

  function trashSource(id: string, noteRevision?:number) {
    source(id);
    if (noteRevision!==undefined && noteVersion(id).revision!==noteRevision) throw new HttpError(409,'笔记已更新，请重新查看');
    db.prepare('UPDATE sources SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL').run(id);
  }

  function restoreSource(id: string): Source {
    const row = sourceRowAny(id);
    if (!row || !row.deletedAt) throw new HttpError(404, '回收站中找不到此资料');
    db.prepare('UPDATE sources SET deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    return source(id);
  }

  // Repeated storage previews only need the filenames in each immutable
  // version. Check the file identity again before reusing the index.
  const archiveImages = new Map<string,{identity:string;names:Set<string>}>();
  function scanArchive(digest: string, visit: (name: string) => void) {
    if (digest.startsWith('link:')) return true;
    if (!/^[a-f0-9]{64}$/.test(digest)) return false;
    try {
      const path = join(archiveDir, `${digest}.md`);
      if (!lstatSync(archiveDir).isDirectory()) return false;
      const info=lstatSync(path,{bigint:true});
      if (!info.isFile()) return false;
      const identity=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
      let index=archiveImages.get(digest);
      if (index?.identity!==identity) {
        const text=readFileSync(path,'utf8');
        if (hash(text)!==digest) return false;
        const names=new Set<string>();
        scanAssets(text,name=>names.add(name));
        index={identity,names};
        if (archiveImages.size<4096 && names.size<=512) archiveImages.set(digest,index);
      }
      for (const name of index.names) visit(name);
      return true;
    } catch { return false; }
  }

  function collectOwnedFiles(id: string) {
    const hashes = (db.prepare('SELECT DISTINCT hash FROM versions WHERE source_id = ?').all(id) as Array<{ hash: string }>)
      .map(r => r.hash);
    const src = db.prepare('SELECT url FROM sources WHERE id = ?').get(id) as { url?: string } | undefined;
    const pdfUrls = src?.url && src.url.startsWith('local://pdf/') ? [src.url] : [];
    const assets = new Set<string>();
    const collect = (name: string) => assets.add(name);
    attachments.scanStoredAssets(collect, id);
    for (const digest of hashes) scanArchive(digest, collect);
    const cloud = db.prepare("SELECT json_extract(descriptor,'$.hash') AS hash FROM sync_pdfs WHERE source_id=?").get(id)?.hash;
    if (cloud) pdfUrls.push('local://pdf/' + cloud + '.pdf');
    return { hashes, pdfUrls, assets };
  }

  function reclaimUnreferencedFiles(hashes: Set<string>, pdfUrls: Set<string>, assets: Set<string>) {
    for (const digest of hashes) {
      if (!/^[a-f0-9]{64}$/.test(digest)) continue;
      const stillUsed = db.prepare('SELECT 1 FROM versions WHERE hash = ? LIMIT 1').get(digest);
      if (!stillUsed) {
        archiveImages.delete(digest);
        try { rmSync(join(archiveDir, `${digest}.md`), { force: true }); } catch { /* ignore */ }
      }
    }
    for (const url of pdfUrls) {
      const name = url.slice('local://pdf/'.length);
      if (!/^[a-f0-9]{64}\.pdf$/.test(name)) continue;
      const stillUsed = db.prepare('SELECT 1 FROM sources WHERE url = ? LIMIT 1').get(url)
        ?? db.prepare("SELECT 1 FROM sync_pdfs WHERE json_extract(descriptor,'$.hash')=? LIMIT 1").get(name.slice(0,64));
      if (!stillUsed) {
        try { rmSync(join(pdfsDir, name), { force: true }); } catch { /* ignore */ }
      }
    }
    if (!assets.size) return;
    // One pass per purge batch, not a full library scan per image.
    if (!attachments.excludeReferences(assets)) return;
    for (const name of assets) {
      try { attachments.remove(name); } catch { /* best effort */ }
    }
  }

  // A pulled deletion and its acknowledgement must commit together. Delete
  // only managed files, and only after SQLite has committed successfully.
  function purgeSources(ids: string[], acknowledge?:()=>void) {
    const hashes = new Set<string>();
    const pdfUrls = new Set<string>();
    const assets = new Set<string>();
    transaction(db,()=>{
      if (acknowledge) db.exec('UPDATE journal_mode_flag SET active=0');
      for (const id of ids) {
        if (acknowledge && !sourceRowAny(id)) {
          db.prepare('DELETE FROM sync_deferred_pages WHERE source_id=?').run(id);
          continue;
        }
        const owned = collectOwnedFiles(id);
        for (const h of owned.hashes) hashes.add(h);
        for (const u of owned.pdfUrls) pdfUrls.add(u);
        for (const a of owned.assets) assets.add(a);
        removeSourcePermanent(id);
        db.prepare('DELETE FROM sync_deferred_pages WHERE source_id=?').run(id);
      }
      if (acknowledge) {
        db.exec('UPDATE journal_mode_flag SET active=1');
        acknowledge();
      }
    });
    reclaimUnreferencedFiles(hashes, pdfUrls, assets);
    return ids.length;
  }

  function purgeSource(id:string, fromTrash=false) {
    const row=sourceRowAny(id);
    if (!row) throw new HttpError(404,'找不到此来源');
    if (fromTrash && !row.deletedAt) throw new HttpError(409,'资料已还原，请刷新回收站');
    purgeSources([id]);
  }

  function purgeSyncedSource(id:string, acknowledge:()=>void) {
    if (library.isZotero(id)) throw Error('local attachment');
    purgeSources([id],acknowledge);
  }

  function trashSummary() {
    const rows=db.prepare('SELECT id,deleted_at,updated_at FROM sources WHERE deleted_at IS NOT NULL ORDER BY rowid').all();
    return {count:rows.length,stamp:hash(JSON.stringify(rows))};
  }

  function emptyTrash(expected?:string): number {
    if (expected && expected!==trashSummary().stamp) throw new HttpError(409,'回收站内容已变化，请重新确认');
    return purgeSources(db.prepare('SELECT id FROM sources WHERE deleted_at IS NOT NULL').all().map(row=>String(row.id)));
  }

  function deleteSource(id: string) {
    purgeSource(id);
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
    const row = db.prepare(`SELECT v.hash, s.url FROM versions v JOIN sources s ON s.id=v.source_id
      WHERE v.source_id = ? AND v.id = ?`).get(id, versionId);
    if (String(row?.url).startsWith('local://note/')) return noteVersion(id).body;
    if (!row) throw new HttpError(404, '找不到此归档版本');
    if (row.hash==='link:'+versionId) return WEB_LIVE_ARCHIVE;
    return readFileSync(join(archiveDir, `${row.hash}.md`), 'utf8');
  }

  function pdfIndex(versionId: string): PdfIndexStatus {
    const row = db.prepare(`SELECT digest, total_pages AS totalPages, indexed_pages AS indexedPages,
      text_pages AS textPages, text_chars AS textChars, headings FROM pdf_indexes WHERE version_id = ?`).get(versionId);
    if (!row) return { versionId, digest: null, totalPages: 0, indexedPages: 0, textPages: 0, textChars: 0, headings: [] };
    return { versionId, digest: String(row.digest), totalPages: Number(row.totalPages), indexedPages: Number(row.indexedPages),
      textPages: Number(row.textPages), textChars: Number(row.textChars), headings: JSON.parse(String(row.headings)) };
  }

  function savePdfPages(sourceId: string, input: {
    versionId: string; digest: string; previousDigest?: string | null; totalPages: number;
    startPage: number; pages: string[]; headings?: PdfIndexHeading[];
  }) {
    const { versionId, digest, previousDigest, totalPages, startPage, headings } = input;
    const current = source(sourceId);
    if (current.kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
    if (current.versionId !== versionId) throw new HttpError(409, 'PDF 版本已更新，请重试索引');
    if (startPage + input.pages.length - 1 > totalPages) throw new HttpError(400, '索引页码超出 PDF 范围');
    db.exec('BEGIN IMMEDIATE');
    try {
      const index = pdfIndex(versionId);
      if (index.digest !== digest) {
        if (startPage !== 1 || previousDigest !== index.digest) throw new HttpError(409, 'PDF 文件已变更，请重试索引');
        db.prepare('DELETE FROM pdf_indexes WHERE version_id = ?').run(versionId);
        db.prepare('INSERT INTO pdf_indexes (version_id, digest, total_pages, headings) VALUES (?, ?, ?, ?)')
          .run(versionId, digest, totalPages, JSON.stringify(headings ?? []));
      } else if (index.totalPages !== totalPages) {
        throw new HttpError(409, 'PDF 页数已变更，请重试索引');
      }
      const indexed = index.digest === digest ? index.indexedPages : 0;
      if (startPage > indexed + 1) throw new HttpError(409, 'PDF 索引有缺页，请从已完成的页码继续');
      const skipped = Math.max(0, indexed - startPage + 1);
      const pages = input.pages.slice(skipped);
      if (pages.length) {
        const insert = db.prepare('INSERT INTO pdf_pages (version_id, page, text) VALUES (?, ?, ?)');
        for (const [offset, text] of pages.entries()) insert.run(versionId, startPage + skipped + offset, text);
        db.prepare(`UPDATE pdf_indexes SET indexed_pages = indexed_pages + ?, text_pages = text_pages + ?,
          text_chars = text_chars + ? WHERE version_id = ?`).run(pages.length, pages.filter(Boolean).length,
          pages.reduce((sum, text) => sum + text.length, 0), versionId);
      }
      const result = pdfIndex(versionId);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function pdfPages(versionId: string, start: number, end: number) {
    return db.prepare('SELECT page, text FROM pdf_pages WHERE version_id = ? AND page BETWEEN ? AND ? ORDER BY page')
      .all(versionId, start, end) as Array<{ page: number; text: string }>;
  }

  function pdfSamples(versionId:string, pages:number[]) {
    if (!pages.length) return [];
    const rows=db.prepare(`SELECT page,substr(text,1,80) AS preview FROM pdf_pages
      WHERE version_id=? AND page IN (${pages.map(()=>'?').join(',')})`).all(versionId,...pages);
    const byPage=new Map(rows.map(row=>[Number(row.page),String(row.preview)]));
    return pages.flatMap(page=>byPage.has(page) ? [{page,preview:byPage.get(page)!}] : []);
  }

  function findPdfPages(versionId: string, terms: string[], start: number, end: number) {
    const distinct = [...new Set(terms.map(term => term.trim().toLowerCase()).filter(Boolean))];
    const longer = distinct.filter(term => [...term].length >= 2);
    // Singletons are noisy in a sentence, but can be the entire query.
    const tokens = longer.length ? longer : distinct;
    for (const term of [...tokens]) {
      const alt = candidateTerm(term);
      if (alt !== term && !tokens.includes(alt)) tokens.push(alt);
    }
    const match = tokens.filter(term => [...term].length >= 3).map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
    const ranked = match ? db.prepare(`SELECT p.page, p.text FROM pdf_pages_fts f JOIN pdf_pages p ON p.id = f.rowid
      WHERE pdf_pages_fts MATCH ? AND p.version_id = ? AND p.page BETWEEN ? AND ? ORDER BY rank, p.page LIMIT 32`)
      .all(match, versionId, start, end) as Array<{ page: number; text: string }> : [];
    const short = tokens.filter(term => [...term].length < 3);
    if (!short.length) return ranked;
    // FTS5 trigrams cannot see one- or two-character terms. Rank their intersections
    // *before* the cutoff, so a common word on early pages cannot fill all slots.
    // Keep the sort narrow; only materialize the text of the winning pages.
    const coverage = tokens.map(t => passageMatch('text',t));
    const filters = short.map(t => passageMatch('text',t));
    const extra = db.prepare(`SELECT p.page, p.text FROM (
      SELECT id, ${coverage.map(m=>m.sql).join(' + ')} AS coverage
      FROM pdf_pages WHERE version_id = ? AND page BETWEEN ? AND ?
        AND (${filters.map(m=>m.sql).join(' OR ')})
      ORDER BY coverage DESC, page LIMIT 20
    ) hits JOIN pdf_pages p ON p.id = hits.id ORDER BY hits.coverage DESC, p.page`)
      .all(...coverage.map(m=>m.value), versionId, start, end, ...filters.map(m=>m.value)) as Array<{ page: number; text: string }>;
    return [...new Map([...ranked, ...extra].map(row => [row.page, row])).values()];
  }

  function retrieve(versionId: string, terms: string[], rawQuery = '') {
    const longTerms = terms.filter(term => [...term].length >= 3);
    const hasShortTerms = terms.some(term => [...term].length > 0 && [...term].length < 3);
    const query = longTerms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
    const ftsMatches = query ? db.prepare(`SELECT text FROM passages WHERE version_id = ? AND passages MATCH ?
      ORDER BY rank LIMIT 24`).all(versionId, query).map(row => String(row.text)) : [];
    if (ftsMatches.length >= 6 && !hasShortTerms) {
      const ranked = rankPassagesByRelevance([...new Set(ftsMatches)], terms, rawQuery, 8);
      if (ranked.length > 0) return ranked;
    }
    const all = db.prepare('SELECT text FROM passages WHERE version_id = ? ORDER BY rowid').all(versionId).map(row => String(row.text));
    const pool = [...new Set([...ftsMatches, ...all])];
    const ranked = rankPassagesByRelevance(pool, terms, rawQuery, 8);
    if (ranked.length > 0) return ranked;
    return all.slice(0, 2);
  }

  function updateAnnotation(sourceId: string, annotationId: string, patch: { comment?: string; color?: HighlightColor }) {
    const fields: string[] = [];
    const values: string[] = [];
    if (patch.comment !== undefined) { fields.push('comment = ?'); values.push(patch.comment); }
    if (patch.color !== undefined) {
      fields.push('color = ?', "anchor = CASE WHEN json_type(anchor, '$.shape') = 'object' THEN json_set(anchor, '$.shape.stroke', ?) ELSE anchor END");
      values.push(patch.color, SHAPE_COLORS[patch.color]);
    }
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

  function saveTurn(id: string, turn: Turn, livePage?: Question['livePage'], addition?: { markdown: string; citations: Citation[] }): Turn {
    db.exec('BEGIN IMMEDIATE');
    try {
      const createdAt = turn.createdAt ?? new Date().toISOString();
      const liveCitations = livePage && turn.citations.filter(citation =>
        (citation.kind === 'document' || citation.kind === 'selection') && citation.anchor?.pageUrl === livePage.url);
      if (livePage && liveCitations?.length) {
        const versionId = upsertVersion(id, livePage.text.trim());
        turn = { ...turn, citations: turn.citations.map(citation => liveCitations.includes(citation) ? { ...citation, versionId } : citation) };
      }
      turn = { ...turn, createdAt };
      if (turn.sessionId) requireChatSession(id, turn.sessionId);
      db.prepare('INSERT INTO turns (id, source_id, question, answer, thinking, duration_ms, citations, created_at, session_id, selection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(turn.id, id, turn.question, turn.answer, turn.thinking ?? null, turn.durationMs ?? null, JSON.stringify(turn.citations), createdAt, turn.sessionId ?? null, JSON.stringify(turn.selection ?? null));
      if (addition) {
        const current = noteVersion(id);
        const row = db.prepare('SELECT note_citations, owned_sections FROM reading_organizers WHERE source_id = ?').get(id);
        const prior = String(row?.note_citations ?? '[]');
        const markdown = cleanGeneratedNote(addition.markdown).trim();
        if (!markdown) throw new HttpError(400, '没有可加入笔记的内容');
        const draft = splitNoteTitle(markdown);
        const body = current.body ? current.body + '\n\n' + noteSectionHeadings(markdown)
          : '# ' + (draft.title || source(id).title.replace(/\s+/g, ' ').trim() || '阅读笔记') + '\n\n' + noteSectionHeadings(draft.content);
        if (body.length > MAX_NOTE_CHARS) throw new HttpError(409, '笔记已达到长度上限');
        const saved = writeNote(id, body, current.revision).note;
        const undo = JSON.stringify({ revision: saved.revision, body: current.body, owned: row?.owned_sections ?? '[]', citations: prior });
        db.prepare(`INSERT INTO reading_organizers (source_id, note_citations, last_apply) VALUES (?, ?, ?)
          ON CONFLICT(source_id) DO UPDATE SET note_citations = excluded.note_citations, last_apply = excluded.last_apply`).run(id, prior, undo);
      }
      touch(id);
      db.exec('COMMIT');
      return turn;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function reviseTurn(sourceId: string, turnId: string, next: TurnRevision, livePage?: Question['livePage']): Turn {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT session_id, question, answer, thinking, duration_ms, citations, selection, revisions, created_at AS createdAt FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
      if (!row) throw new HttpError(404, '找不到要更新的问答记录');
      const createdAt = next.createdAt ?? new Date().toISOString();
      let effectiveNext: TurnRevision = { ...next, createdAt };
      const liveCitations = livePage && next.citations.filter(citation =>
        (citation.kind === 'document' || citation.kind === 'selection') && citation.anchor?.pageUrl === livePage.url);
      if (livePage && liveCitations?.length) {
        const versionId = upsertVersion(sourceId, livePage.text.trim());
        effectiveNext = {
          ...effectiveNext,
          citations: next.citations.map(citation => liveCitations.includes(citation) ? { ...citation, versionId } : citation),
        };
      }
      const existingRevisions = parseRevisions(row.revisions) ?? [{
        ...(row.selection ? { selection: JSON.parse(String(row.selection)) } : {}),
        question: String(row.question),
        answer: String(row.answer),
        ...(row.thinking ? { thinking: String(row.thinking) } : {}),
        ...(typeof row.duration_ms === 'number' ? { durationMs: row.duration_ms } : {}),
        citations: JSON.parse(String(row.citations)) as Citation[],
        ...(row.createdAt ? { createdAt: String(row.createdAt) } : {}),
      }];
      const nextRevisions = [...existingRevisions, effectiveNext].slice(-20);
      const activeRevision = nextRevisions.length - 1;
      db.prepare('UPDATE turns SET question = ?, answer = ?, thinking = ?, duration_ms = ?, citations = ?, revisions = ?, active_revision = ?, created_at = ?, selection = ? WHERE source_id = ? AND id = ?')
        .run(
          effectiveNext.question,
          effectiveNext.answer,
          effectiveNext.thinking ?? null,
          effectiveNext.durationMs ?? null,
          JSON.stringify(effectiveNext.citations),
          JSON.stringify(nextRevisions),
          activeRevision,
          createdAt,
          JSON.stringify(effectiveNext.selection ?? null),
          sourceId,
          turnId,
        );
      touch(sourceId);
      db.exec('COMMIT');
      return {
        id: turnId,
        ...(row.session_id ? { sessionId: String(row.session_id) } : {}),
        ...effectiveNext,
        revisions: nextRevisions,
        activeRevision,
      };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function selectTurnRevision(sourceId: string, turnId: string, index: number): Reading {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT revisions, created_at AS createdAt FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
      if (!row) throw new HttpError(404, '找不到该条问答记录');
      const revisions = parseRevisions(row.revisions);
      if (!revisions || index < 0 || index >= revisions.length) {
        throw new HttpError(400, '无效的回答版本索引');
      }
      const target = revisions[index]!;
      const createdAt = target.createdAt ?? (row.createdAt ? String(row.createdAt) : null);
      db.prepare('UPDATE turns SET question = ?, answer = ?, thinking = ?, duration_ms = ?, citations = ?, active_revision = ?, created_at = ?, selection = ? WHERE source_id = ? AND id = ?')
        .run(
          target.question,
          target.answer,
          target.thinking ?? null,
          target.durationMs ?? null,
          JSON.stringify(target.citations),
          index,
          createdAt,
          target.selection === undefined ? null : JSON.stringify(target.selection),
          sourceId,
          turnId,
        );
      touch(sourceId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return reading(sourceId);
  }

  function saveShape(id: string, drawing: PageDrawing, versionId: string) {
    if (drawing.kind !== 'rect' && drawing.kind !== 'ellipse' || !drawing.rect) return false;
    const a = shapeAnnotation(drawing, versionId)!;
    // Keep the annotation row as the sole owner of the shape and of its handwritten comment.
    const saved = db.prepare(`INSERT INTO annotations (id, source_id, versionId, anchor, color, comment) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET anchor = excluded.anchor, color = excluded.color
      WHERE annotations.source_id = excluded.source_id AND json_type(annotations.anchor, '$.shape') = 'object'`)
      .run(a.id, id, a.versionId, JSON.stringify(a.anchor), a.color, a.comment);
    if (!saved.changes) throw new HttpError(409, '标注标识已被占用');
    return true;
  }

  function pdfDrawings(id: string): PageDrawing[] {
    if (source(id).kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
    const row = db.prepare('SELECT drawings FROM pdf_drawings WHERE source_id = ?').get(id);
    const plain: PageDrawing[] = row ? JSON.parse(String(row.drawings)) : [];
    return plain.concat(annotations(id).flatMap(a => annotationDrawing(a) ?? []));
  }

  function editPdfDrawings(id: string, edit: PdfDrawingEdit): PageDrawing[] {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = pdfDrawings(id);
      if (db.prepare('INSERT OR IGNORE INTO pdf_drawing_edits (source_id, id) VALUES (?, ?)').run(id, edit.id).changes === 0) {
        db.exec('COMMIT');
        return current;
      }
      const versionId = source(id).versionId;
      const initialized = db.prepare('SELECT 1 FROM pdf_drawings WHERE source_id = ?').get(id);
      const drawings = new Map(current.map(item => [item.id, item]));
      const removed = new Set(edit.remove);
      for (const key of removed) {
        drawings.delete(key);
        db.prepare("DELETE FROM annotations WHERE source_id = ? AND id = ? AND json_type(anchor, '$.shape') = 'object'").run(id, key);
      }
      for (const item of [...(!initialized ? edit.legacy ?? [] : []), ...edit.upsert]) {
        if (removed.has(item.id)) continue;
        if (saveShape(id, item, versionId)) drawings.delete(item.id);
        else drawings.set(item.id, item);
      }
      const json = JSON.stringify([...drawings.values()].filter(d => d.kind !== 'rect' && d.kind !== 'ellipse' || !d.rect));
      if (Buffer.byteLength(json) > 16 * 1024 * 1024) throw new HttpError(400, 'PDF 绘图数据超过保存上限');
      db.prepare('INSERT INTO pdf_drawings (source_id, drawings) VALUES (?, ?) ON CONFLICT(source_id) DO UPDATE SET drawings = excluded.drawings').run(id, json);
      const result = pdfDrawings(id);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function deleteTurn(sourceId: string, turnId: string) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT session_id FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
      if (!existing) throw new HttpError(404, '找不到该条问答记录');
      db.prepare('DELETE FROM insights WHERE turnId = ?').run(turnId);
      db.prepare('DELETE FROM turns WHERE source_id = ? AND id = ?').run(sourceId, turnId);
      const sessionId = existing.session_id as string | null;
      if (!db.prepare('SELECT 1 FROM turns WHERE source_id = ? AND session_id IS ? LIMIT 1').get(sourceId, sessionId)) {
        resetAutomaticChatTitle(sourceId, sessionId);
      }
      touch(sourceId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return reading(sourceId);
  }

  function clearTurns(sourceId: string, sessionId?: string | null, deleteSession = false) {
    source(sourceId);
    if (sessionId) requireChatSession(sourceId, sessionId);
    const filter = sessionId === undefined ? 'source_id = ?' : 'source_id = ? AND session_id IS ?';
    const params = sessionId === undefined ? [sourceId] : [sourceId, sessionId];
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`DELETE FROM insights WHERE turnId IN (SELECT id FROM turns WHERE ${filter})`).run(...params);
      db.prepare(`DELETE FROM turns WHERE ${filter}`).run(...params);
      if (deleteSession && sessionId) db.prepare('DELETE FROM chat_sessions WHERE id = ?').run(sessionId);
      else if (deleteSession && sessionId === null) db.prepare('UPDATE sources SET original_chat_title = NULL, original_chat_auto_title = NULL WHERE id = ?').run(sourceId);
      else resetAutomaticChatTitle(sourceId, sessionId ?? null);
      if (sessionId === undefined) db.prepare('UPDATE chat_sessions SET auto_title = NULL WHERE source_id = ?').run(sourceId);
      touch(sourceId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return reading(sourceId);
  }

  // A replay may refer to an answer older than the initial context window.
  function existingTurn(sourceId: string, input: Question) {
    const row = db.prepare('SELECT source_id, session_id FROM turns WHERE id = ?').get(input.id);
    if (!row) return;
    if (input.replaceTurnId || input.ephemeral || row.source_id !== sourceId || row.session_id !== (input.sessionId ?? null))
      throw new HttpError(409, '该问答标识已被使用');
    return turns(sourceId, { turnIds: [input.id] })[0];
  }

  // The session index covers rowid, not the UUID. Snapshot positions without
  // loading overflow pages from every old answer. The first recent turn is
  // the high-water mark: if it goes away, fail closed on recycled positions.
  function olderPositions(sourceId: string, session: string | null, beforeId: string, sameSubject: boolean) {
    const first = db.prepare('SELECT rowid FROM turns WHERE id = ? AND source_id = ? AND session_id IS ?')
      .get(beforeId, sourceId, session)?.rowid;
    if (first == null) return [];
    const start = sameSubject ? db.prepare(`SELECT rowid FROM turns WHERE source_id = ? AND session_id IS ?
      AND selection IS NOT NULL AND selection <> 'null' AND rowid < ? ORDER BY rowid DESC LIMIT 1`)
      .get(sourceId, session, first)?.rowid : undefined;
    return db.prepare(`SELECT rowid FROM turns WHERE source_id = ? AND session_id IS ?
      AND rowid >= ? AND rowid < ? ORDER BY rowid DESC`).all(sourceId, session, start ?? 0, first);
  }

  function conversationReader(sourceId: string, sessionId: string | undefined, recent: Turn[], access: 'subject' | 'session' = 'subject') {
    const boundary = access === 'subject' ? recent.findLastIndex(turn => turn.selection) : -1;
    const older = boundary < 0 && recent.length ? olderPositions(sourceId, sessionId ?? null, recent[0]!.id, access === 'subject') : [];
    return (turnsBack: number) => {
      if (boundary >= 0 && turnsBack > recent.length - boundary) return;
      if (turnsBack <= recent.length) return recent.at(-turnsBack);
      const slot = older[turnsBack - recent.length - 1];
      if (!slot) return;
      const row = db.prepare(`SELECT id, question, answer, citations FROM turns
        WHERE rowid = ? AND source_id = ? AND session_id IS ?
        AND rowid < (SELECT rowid FROM turns WHERE id = ?)`)
        .get(slot.rowid, sourceId, sessionId ?? null, recent[0]!.id);
      if (!row) return;
      return { id: String(row.id), question: String(row.question), answer: String(row.answer),
        citations: JSON.parse(String(row.citations)) as Citation[] };
    };
  }

  function insight(sourceId: string, turnId: string, text: string, createdAt?: string) {
    const row = db.prepare('SELECT question, citations, created_at FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
    if (!row) throw new HttpError(404, '找不到关联的问答');
    if (createdAt && row.created_at !== createdAt) throw new HttpError(409, '回答版本已改变，请重新选择要收录的回答');
    const snapshot = { question: row.question, citations: JSON.parse(String(row.citations)), createdAt: row.created_at ?? undefined };
    db.prepare('INSERT OR IGNORE INTO insights (id, turnId, text, answer_snapshot) VALUES (?, ?, ?, ?)').run(randomUUID(), turnId, text, JSON.stringify(snapshot));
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

  function resolveCardEvidence(provenance: CardProvenance, history: Turn[]): CardEvidence[] {
    return provenance.turnIds.map((turnId, index) => {
      const turn = history.find(item => item.id === turnId);
      const question = provenance.questions?.[index];
      const key = provenance.revisionKeys?.[index];
      const versions = (turn?.revisions ?? (turn ? [turn] : [])).filter(revision =>
        (question === undefined || revision.question === question) && (!key || cardRevisionKey(revision) === key));
      const original = key !== undefined || versions.length === 1 ? versions[0] : undefined;
      const knownQuestion = question ?? (versions.every(v => v.question === versions[0]?.question) ? versions[0]?.question : undefined);
      return { turnId, question: knownQuestion, answer: original?.answer, citations: original?.citations ?? [] };
    });
  }

  function knowledgeCardEvidence(sourceId: string, cardId: string): CardEvidence[] {
    const row = db.prepare('SELECT evidence, provenance FROM knowledge_cards WHERE source_id = ? AND id = ?').get(sourceId, cardId);
    if (!row) throw new HttpError(404, '找不到这张知识卡');
    if (row.evidence) return JSON.parse(String(row.evidence));
    const provenance: CardProvenance = JSON.parse(String(row.provenance));
    return resolveCardEvidence(provenance, turns(sourceId, { turnIds: provenance.turnIds }));
  }

  function saveKnowledgeCard(sourceId: string, text: string, provenance: CardProvenance) {
    source(sourceId);
    const history = turns(sourceId, { turnIds: provenance.turnIds });
    const hasVersion = db.prepare('SELECT 1 FROM versions WHERE source_id = ? AND id = ?');
    if ((provenance.questions && provenance.questions.length !== provenance.turnIds.length) ||
        history.length !== provenance.turnIds.length ||
        provenance.citations.some(citation => !hasVersion.get(sourceId, citation.versionId))) {
      throw new HttpError(409, '知识卡的引用来源已改变');
    }
    const evidence = resolveCardEvidence(provenance, history);
    if (provenance.revisionKeys && (provenance.revisionKeys.length !== evidence.length || evidence.some(item => item.answer === undefined))) {
      throw new HttpError(409, '知识卡的回答版本已不可用');
    }
    db.prepare('INSERT OR IGNORE INTO knowledge_cards (id, source_id, text, provenance, evidence) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), sourceId, text, JSON.stringify(provenance), JSON.stringify(evidence));
    touch(sourceId);
    return reading(sourceId);
  }

  function noteVersion(id: string): NoteVersion {
    const row = db.prepare('SELECT body, revision FROM notes WHERE source_id = ?').get(id) as NoteVersion | undefined;
    return row ? { body: row.body, revision: row.revision } : { body: '', revision: 0 };
  }

  function writeNote(id: string, body: string, baseRevision: number, current = noteVersion(id)): NoteSaveResult {
    if (body === current.body) return { saved: true, note: current };
    if (current.revision !== baseRevision) return { saved: false, note: current };
    const revision = current.revision + 1;
    db.prepare(`INSERT INTO notes (source_id, body, revision) VALUES (?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET body = excluded.body, revision = excluded.revision`).run(id, body, revision);
    const title = noteTitle(body);
    if (title) db.prepare(`UPDATE sources SET title = ? WHERE id = ? AND url LIKE 'local://note/%' AND note_title_override IS NULL
      AND title IN ('未命名笔记','Untitled note',?)`).run(title, id, noteTitle(current.body) || '');
    touch(id);
    return { saved: true, note: { body, revision } };
  }

  function saveNote(id: string, body: string, baseRevision: number, rename?: { from: string; to: string }): NoteSaveResult {
    return transaction(db, () => {
      const item = source(id);
      const current = noteVersion(id);
      // Manual renames do not increment the body revision. Check both values
      // before the unchanged-body shortcut, including for title-only edits.
      if (rename) {
        if (!validNoteName(rename.from) || !validNoteName(rename.to)) throw new HttpError(400, '笔记标题无效');
        const name = isStandaloneNote(item) ? item.title : item.noteTitleOverride || noteTitle(current.body) || item.title;
        if (current.revision !== baseRevision || name !== rename.from) return { saved: false, note: current };
      }
      const result = writeNote(id, body, baseRevision, current);
      if (rename && result.saved) updateSource(id, { noteTitle: rename.to.trim() });
      return result;
    });
  }

  function applyReadingProposal(id: string, proposalId: string, selected?: string[], diagrams?: Record<string, string>): NoteVersion {
    db.exec('BEGIN IMMEDIATE');
    try {
      source(id);
      const row = db.prepare('SELECT proposal, owned_sections, note_citations FROM reading_organizers WHERE source_id = ?').get(id);
      const proposal = row?.proposal && JSON.parse(String(row.proposal)) as ReadingOrganizer['proposal'];
      if (!proposal || proposal.id !== proposalId) throw new HttpError(409, '候选稿已改变，请重新核对');
      const current = noteVersion(id);
      let body: string;
      if (proposal.changes) {
        const changes = proposal.changes.filter(change => !selected || selected.includes(change.heading)).map(change => ({
          ...change, after: change.after.replace(noteFlowPattern(), (block, steps: string) => {
            const asset = diagrams?.[block];
            if (asset && hasAsset(asset)) return '![' + steps.trim().split(/\r?\n/).join(' → ').replace(/[[\]]/g, '') + '](assets/' + asset + ')';
            return steps.trim().split(/\r?\n/).map((line, i) => (i + 1) + '. ' + line.trim()).join('\n');
          }),
        }));
        const title = proposal.noteTitle ? splitNoteTitle(current.body) : undefined;
        const bodyChanges = changes.filter(change => !change.isTitle);
        const merged = mergeNoteChanges(title?.content ?? current.body, bodyChanges, JSON.parse(String(row!.owned_sections)), selected);
        const skipped = bodyChanges.filter(change => !merged.appliedHeadings.has(change.heading));
        if (!changes.length || !bodyChanges.length && proposal.changes.some(change => !change.isTitle)) {
          throw new HttpError(409, '请先选择要采纳的正文');
        }
        if (skipped.length) {
          const names = skipped.map(change => change.heading || '开篇').join('、');
          throw new HttpError(409, '「' + names + '」需要重新核对。请取消勾选这些章节，或重新生成更新。');
        }
        const prefix = title?.prefix || (proposal.noteTitle ? '# ' + proposal.noteTitle : '');
        body = prefix ? prefix + (prefix.endsWith('\n') || !merged.body ? '' : '\n\n') + merged.body : merged.body;
        const prior = JSON.parse(String(row!.note_citations)) as Citation[];
        const accepted = new Set(changes.flatMap(change => change.evidenceIds ?? []));
        const refs = new Map(prior.map(c => [c.id, c]));
        for (const c of proposal.citations ?? []) {
          if (accepted.has(c.id) || body.includes('[' + c.id + ']')) refs.set(c.id, c);
        }
        db.prepare('UPDATE reading_organizers SET owned_sections = ?, note_citations = ? WHERE source_id = ?')
          .run(JSON.stringify(merged.owned), JSON.stringify([...refs.values()].slice(-200)), id);
      } else {
        // A pending draft saved before section ownership was introduced still needs explicit acceptance.
        if (current.revision !== proposal.baseRevision) throw new HttpError(409, '笔记已编辑，请重新生成建议');
        body = current.body ? current.body + '\n\n' + proposal.body : proposal.body;
      }
      if (body.length > MAX_NOTE_CHARS) throw new HttpError(400, '采纳后整理稿超过长度上限');
      const result = writeNote(id, body, current.revision);
      const undo = result.note.revision !== current.revision ? JSON.stringify({
        revision: result.note.revision, body: current.body, owned: row!.owned_sections, citations: row!.note_citations,
      }) : null;
      db.prepare('UPDATE reading_organizers SET proposal = NULL, last_apply = ? WHERE source_id = ?').run(undo, id);
      db.exec('COMMIT');
      return result.note;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function deleteReadingNote(id: string, revision: number, basisKey: string): NoteVersion {
    db.exec('BEGIN IMMEDIATE');
    try {
      const current = noteVersion(id);
      const item = source(id);
      if (item.url.startsWith('local://note/')) throw new HttpError(400, '独立笔记请移至回收站');
      if (!current.body.trim() || current.revision !== revision) throw new HttpError(409, '笔记已有修改，请重新确认删除');
      const row = db.prepare('SELECT owned_sections, note_citations FROM reading_organizers WHERE source_id = ?').get(id);
      // Leave a new revision in place so an old window cannot recreate a deleted note.
      const cleared = writeNote(id, '', revision).note;
      const undo = JSON.stringify({ revision: cleared.revision, body: current.body, title: item.noteTitleOverride ?? null,
        owned: row?.owned_sections ?? '[]', citations: row?.note_citations ?? '[]' });
      db.prepare('UPDATE sources SET note_title_override = NULL WHERE id = ?').run(id);
      db.prepare(`INSERT INTO reading_organizers (source_id, last_apply, prepared_key) VALUES (?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET last_apply = excluded.last_apply, prepared_key = excluded.prepared_key,
        owned_sections = '[]', note_citations = '[]', proposal = NULL`).run(id, undo, basisKey);
      db.exec('COMMIT');
      return cleared;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function undoReadingUpdate(id: string, revision: number): NoteVersion {
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT last_apply FROM reading_organizers WHERE source_id = ?').get(id);
      const undo = row?.last_apply && JSON.parse(String(row.last_apply));
      if (!undo || undo.revision !== revision || noteVersion(id).revision !== revision) throw new HttpError(409, '笔记已有新修改，无法撤回这次更新');
      const reverted = writeNote(id, undo.body, revision).note;
      if ('title' in undo) db.prepare('UPDATE sources SET note_title_override = ? WHERE id = ?').run(undo.title, id);
      db.prepare('UPDATE reading_organizers SET owned_sections = ?, note_citations = ?, last_apply = NULL, proposal = NULL WHERE source_id = ?')
        .run(undo.owned, undo.citations, id);
      db.exec('COMMIT');
      return reverted;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function noteForPublication(id: string, revision: number): NoteVersion {
    const current = noteVersion(id);
    if (current.revision !== revision) throw new HttpError(409, '笔记已经更新，请核对当前版本后重新发布');
    if (!current.body.trim()) throw new HttpError(400, '笔记内容为空，无法发布');
    const row = db.prepare('SELECT note_citations FROM reading_organizers WHERE source_id = ?').get(id);
    const citations: Citation[] = JSON.parse(String(row?.note_citations ?? '[]'));
    if (!citations.length) return current;
    const body = cleanNoteReferences(current.body, new Set(citations.map(c => c.id)));
    return { ...current, body };
  }


  // Upgrade saved vector regions in place. Other drawings keep their original representation.
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of db.prepare("SELECT p.source_id, p.drawings, s.versionId FROM pdf_drawings p JOIN sources s ON s.id = p.source_id WHERE EXISTS (SELECT 1 FROM json_each(p.drawings) WHERE value ->> 'kind' IN ('rect', 'ellipse') AND json_type(value, '$.rect') = 'object')").all()) {
      const id = String(row.source_id);
      const drawings: PageDrawing[] = JSON.parse(String(row.drawings));
      const remaining = drawings.filter(d => !saveShape(id, d, String(row.versionId)));
      db.prepare('UPDATE pdf_drawings SET drawings = ? WHERE source_id = ?').run(JSON.stringify(remaining), id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const library = openLibrary(db);
  const catalog = openCatalog(db);
  const attachments = openAssetCleanup(db,assetsDir,scanArchive);
  configureZotero(zoteroDirectory);
  return {
    sweepAttachments: attachments.sweep,
    db, library, ...catalog, configureZotero, matchZoteroCatalog, upsertVersion, source, setParseStatus, updateSource, moveToCollection, reading, readingForQuestion, historyBefore, selectionBefore, annotations, idForUrl, capture, createNote, copyReadingNote, noteLinks, citeSource, importMarkdown, importPdf,
    readPdfBinary, localPdfActivity, pdfIndex, savePdfPages, pdfPages, pdfSamples, findPdfPages, noteSummary, saveAsset, readAsset, readAssetDataUrl, hasAsset, reloadLocal,
    updateArchive, deleteSource, trashSource, restoreSource, purgeSource, purgeSyncedSource, emptyTrash, trashSummary,
    addAnnotation, archive, citedPageVersions, retrieve, pdfDrawings, editPdfDrawings, recordPdfTitle,
    updateAnnotation, deleteAnnotation, saveTurn, reviseTurn, selectTurnRevision, deleteTurn, clearTurns, existingTurn, conversationReader, createChatSession, requireChatSession, listChatProjects,
    renameChatProject, renameChatSession, chatTitleTurns, saveAutomaticChatTitle, needsAutomaticChatTitle, saveAutomaticProjectTitle, needsAutomaticProjectTitle,
    insight, deleteInsight, saveKnowledgeCard, knowledgeCardEvidence, noteVersion, saveNote, deleteReadingNote, noteForPublication, applyReadingProposal, undoReadingUpdate, openWelcome,
  };
}

export type Store = ReturnType<typeof openStore>;
export type Evidence = Omit<Citation, 'id'>;
