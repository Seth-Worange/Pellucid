import { noteFlowPattern } from '../../shared/note-flow.ts';
import { openLibrary, transaction } from './library.ts';
import { cleanGeneratedNote, cleanNoteReferences, mergeNoteChanges, noteSectionHeadings, splitNoteTitle } from '../../shared/note-sections.ts';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, lstatSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  Annotation, Capture, CardEvidence, CardProvenance, ChatConversation, ChatProject, Citation, CreateAnnotation, HighlightColor, Insight,
  LocalMarkdownImport, LocalPdfImport, NoteSaveResult, NoteVersion, PageDrawing, ParseStatus, PdfDrawingEdit, PdfIndexHeading, PdfIndexStatus, Question, Reading, ReadingOrganizer, SearchHit, Source, SourceSummary, Turn, TurnRevision, ZoteroCatalog,
} from '../../shared/protocol.ts';
import { MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, SHAPE_COLORS, annotationDrawing, shapeAnnotation, sourceUrl } from '../../shared/protocol.ts';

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

export const cardRevisionKey = (turn: TurnRevision) => hash(JSON.stringify([turn.question, turn.answer, turn.createdAt, turn.citations]));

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
  CREATE TABLE IF NOT EXISTS note_preferences (
    id INTEGER PRIMARY KEY CHECK (id = 1), auto_prepare INTEGER NOT NULL DEFAULT 0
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
  CREATE INDEX IF NOT EXISTS chat_sessions_source ON chat_sessions(source_id);
`;

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some(col => col.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function splitLongParagraph(paragraph: string, maxChars = 360): string[] {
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
    const parts = splitLongParagraph(block, 360);
    for (const part of parts) {
      const piece = currentPageHeader && !buf ? `${currentPageHeader}\n\n${part}` : part;
      if (buf && buf.length + 2 + piece.length > 420) {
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

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx >= 0) {
    count++;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

export function rankPassagesByRelevance(
  candidates: string[],
  queryTerms: string[],
  rawQuery = '',
  limit = 6,
): string[] {
  const terms = [...new Set(queryTerms.map(t => t.trim().toLowerCase()).filter(Boolean))];
  const compactQuery = rawQuery.replace(/\s+/g, '').toLowerCase();
  const totalDocs = candidates.length;
  if (!totalDocs || (!terms.length && compactQuery.length < 2)) return [];

  const loweredDocs = candidates.map(c => c.toLowerCase());
  const dfMap = new Map<string, number>();
  for (const term of terms) {
    let df = 0;
    for (const doc of loweredDocs) {
      if (doc.includes(term)) df++;
    }
    dfMap.set(term, df);
  }

  const scored = candidates.map((text, idx) => {
    const low = loweredDocs[idx]!;
    let score = 0;
    if (compactQuery.length >= 2) {
      const compactDoc = low.replace(/\s+/g, '');
      if (compactDoc.includes(compactQuery)) score += 8;
    }
    let matchedTerms = 0;
    for (const term of terms) {
      const tf = countOccurrences(low, term);
      if (tf > 0) {
        matchedTerms++;
        const idf = Math.log(1 + totalDocs / (1 + (dfMap.get(term) ?? 0)));
        const bm25Tf = tf / (tf + 1.2);
        score += (idf + 0.6) * (0.6 + bm25Tf);
      }
    }
    if (matchedTerms > 0 && terms.length > 0) {
      score += (matchedTerms / terms.length) * 3;
    }
    return { text, idx, score };
  });

  return scored
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, limit)
    .map(item => item.text);
}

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
  if (!existsSync(resolved) || !lstatSync(resolved).isFile()) throw new HttpError(404, '找不到该本地文件');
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

export function openStore(directory: string, autoTitle = () => true, zoteroDirectory?: string) {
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
  ensureColumn(db, 'sources', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sources', 'collection', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'sources', 'deleted_at', 'TEXT');
  ensureColumn(db, 'sources', 'pdf_metadata_title', 'TEXT');
  ensureColumn(db, 'sources', 'pdf_title_manual', 'INTEGER');
  ensureColumn(db, 'sources', 'is_zotero', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'sources', 'note_title_override', 'TEXT');
  db.exec("UPDATE sources SET parse_status = 'failed' WHERE parse_status = 'parsing'");
  ensureColumn(db, 'annotations', 'color', "TEXT NOT NULL DEFAULT 'amber'");
  ensureColumn(db, 'turns', 'thinking', 'TEXT');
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
      const hydrated=marker && db.prepare('UPDATE versions SET hash=? WHERE id=? AND source_id=? AND hash=?').run(digest,versionId,id,marker).changes;
      if (!hydrated) db.prepare('INSERT INTO versions (id, source_id, hash) VALUES (?, ?, ?)').run(versionId, id, digest);
      const insert = db.prepare('INSERT INTO passages (version_id, text) VALUES (?, ?)');
      for (const passage of passages(markdown)) insert.run(versionId, passage.trim());
    }
    return versionId;
  }

  function sourceRowAny(id: string): (Source & { deletedAt: string | null }) | null {
    const row = db.prepare('SELECT id, kind, url, title, versionId, parse_status AS parseStatus, pinned, collection, deleted_at AS deletedAt FROM sources WHERE id = ?').get(id);
    if (!row) return null;
    return {
      ...(row as unknown as Omit<Source, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      deletedAt: row.deletedAt ? String(row.deletedAt) : null,
    };
  }

  function source(id: string): Source {
    const row = db.prepare('SELECT id, kind, url, title, versionId, parse_status AS parseStatus, pdf_metadata_title AS pdfMetadataTitle, note_title_override AS noteTitleOverride, pinned, collection FROM sources WHERE id = ? AND deleted_at IS NULL').get(id);
    if (!row) throw new HttpError(404, '找不到此来源');
    return {
      ...(row as unknown as Omit<Source, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
    };
  }

  function setParseStatus(id: string, status: ParseStatus) {
    db.prepare('UPDATE sources SET parse_status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, id);
  }

  function updateSource(id: string, patch: { title?: string; noteTitle?: string; url?: string; pinned?: boolean; collection?: string }): Source {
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
    const nextCollection = patch.collection !== undefined ? patch.collection.trim().slice(0, 60) : (current.collection ?? '');
    db.prepare(`UPDATE sources SET title = ?, url = ?, pinned = ?, collection = ?,
      note_title_override = coalesce(?, note_title_override),
      pdf_title_manual = CASE WHEN ? THEN 1 ELSE pdf_title_manual END,
      updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(nextTitle, nextUrl, nextPinned, nextCollection, name?.trim() ?? null, Number(patch.title !== undefined), id);
    return source(id);
  }

  function escapeLike(value: string) {
    return value.replace(/[\\%_]/g, ch => `\\${ch}`);
  }

  function noteTitle(body: string) {
    return body.trimStart().slice(0, 240).split('\n', 1)[0]?.replace(/^#{1,6}\s+/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').trim().slice(0, 120);
  }

  function listSources(query?: string, kind?: string, fullLibrary = false): SourceSummary[] {
    const term = query?.trim();
    const where: string[] = ['s.deleted_at IS NULL'];
    const params: string[] = [];
    if (term) {
      const like = `%${escapeLike(term)}%`;
      where.push("(s.title LIKE ? ESCAPE '\\' OR s.url LIKE ? ESCAPE '\\' OR s.note_title_override LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    if (kind && ['web', 'pdf', 'markdown'].includes(kind)) { where.push('s.kind = ?'); params.push(kind); }
    const sql = `
      SELECT s.id, s.kind, s.url, s.title, s.versionId, s.parse_status AS parseStatus, s.pdf_metadata_title AS pdfMetadataTitle, s.pinned, s.collection, s.updated_at AS updatedAt,
        s.note_title_override AS noteTitleOverride,
        (SELECT substr(ltrim(n.body, char(9,10,13,32)),1,240) FROM notes n WHERE n.source_id=s.id) AS noteTitle,
        (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
        ((SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id)
          + (SELECT COUNT(*) FROM knowledge_cards k WHERE k.source_id = s.id)) AS insightCount,
        (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount,
        (SELECT t.question FROM turns t WHERE t.source_id = s.id ORDER BY t.rowid DESC LIMIT 1) AS lastQuestion
      FROM sources s
      WHERE ${where.join(' AND ')}
      ORDER BY s.pinned DESC, s.updated_at DESC, s.rowid DESC LIMIT ?
    `;
    return (db.prepare(sql).all(...params, fullLibrary ? -1 : 200) as Array<Record<string, unknown>>).map(row => ({
      ...(row as unknown as Omit<SourceSummary, 'pinned' | 'collection'>),
      noteTitle: row.noteTitleOverride?.toString() || (row.noteTitle?.toString().trim() ? noteTitle(String(row.noteTitle)) || String(row.title) : undefined),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
    }));
  }

  function moveToCollection(ids: string[], collection: string) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const updated = db.prepare(`UPDATE sources SET collection = ?, updated_at = CURRENT_TIMESTAMP
        WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`).run(collection, JSON.stringify(ids));
      if (Number(updated.changes) !== ids.length) throw new HttpError(409, '部分资料已移至回收站或被删除，请重新选择');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function localPdfActivity() {
    const rows = db.prepare(`SELECT s.url,
      (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
      (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount
      FROM sources s WHERE s.deleted_at IS NULL AND s.kind = 'pdf' AND s.url LIKE 'file:%'`).all();
    return new Map(rows.map(row => [String(row.url), { annotationCount: Number(row.annotationCount), turnCount: Number(row.turnCount) }]));
  }

  function listTrash(): SourceSummary[] {
    const sql = `
      SELECT s.id, s.kind, s.url, s.title, s.versionId, s.parse_status AS parseStatus, s.pinned, s.collection,
        s.updated_at AS updatedAt, s.deleted_at AS deletedAt,
        (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
        ((SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id)
          + (SELECT COUNT(*) FROM knowledge_cards k WHERE k.source_id = s.id)) AS insightCount,
        (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount,
        (SELECT t.question FROM turns t WHERE t.source_id = s.id ORDER BY t.rowid DESC LIMIT 1) AS lastQuestion
      FROM sources s
      WHERE s.deleted_at IS NOT NULL
      ORDER BY s.deleted_at DESC, s.rowid DESC LIMIT 200
    `;
    return (db.prepare(sql).all() as Array<Record<string, unknown>>).map(row => ({
      ...(row as unknown as Omit<SourceSummary, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      deletedAt: row.deletedAt ? String(row.deletedAt) : undefined,
    }));
  }

  function annotations(id: string): Annotation[] {
    const rows = db.prepare('SELECT id, versionId, anchor, color, comment FROM annotations WHERE source_id = ? ORDER BY rowid').all(id);
    return rows.map(row => ({ ...row, anchor: JSON.parse(String(row.anchor)) }) as Annotation);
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

  function turns(id: string, turnIds?: string[]): Turn[] {
    const filter = turnIds ? ` AND id IN (${turnIds.map(() => '?').join(',')})` : '';
    const rows = db.prepare(`SELECT id, session_id, question, answer, thinking, citations, selection, revisions, active_revision AS activeRevision, created_at AS createdAt FROM turns WHERE source_id = ?${filter} ORDER BY rowid`).all(id, ...(turnIds ?? []));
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
        citations: JSON.parse(String(row.citations)),
        ...(row.createdAt ? { createdAt: String(row.createdAt) } : {}),
        ...(hasMulti ? { revisions, activeRevision: activeIdx } : {}),
      } as Turn;
    });
  }

  function reading(id: string): Reading {
    const draft = noteVersion(id);
    const insights: Insight[] = db.prepare(`SELECT insights.id, turnId, text, answer_snapshot FROM insights JOIN turns ON turnId = turns.id
      WHERE turns.source_id = ? ORDER BY insights.rowid`).all(id).map(row => ({
        id: String(row.id), turnId: String(row.turnId), text: String(row.text),
        answerSnapshot: JSON.parse(String(row.answer_snapshot ?? 'null')) ?? undefined,
      }));
    const cards = db.prepare('SELECT id, text, provenance FROM knowledge_cards WHERE source_id = ? ORDER BY rowid').all(id)
      .map(row => ({ id: String(row.id), text: String(row.text), provenance: JSON.parse(String(row.provenance)) as CardProvenance }));
    return {
      source: source(id), annotations: annotations(id), turns: turns(id),
      chatSessionIds: db.prepare('SELECT id FROM chat_sessions WHERE source_id = ? ORDER BY rowid DESC').all(id).map(row => String(row.id)),
      insights: [...insights, ...cards],
      note: draft.revision ? draft.body : null,
      noteRevision: draft.revision,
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
    const sources = db.prepare(`SELECT s.id, s.title, s.kind, s.updated_at, s.chat_project_title, s.chat_project_auto_title, s.original_chat_title, s.original_chat_auto_title
      FROM sources s WHERE s.deleted_at IS NULL ${filter}
        AND (EXISTS (SELECT 1 FROM chat_sessions c WHERE c.source_id = s.id)
          OR EXISTS (SELECT 1 FROM turns t WHERE t.source_id = s.id)
          OR s.chat_project_title IS NOT NULL OR s.original_chat_title IS NOT NULL)`).all(...parameters);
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
      ) SELECT activity.source_id, activity.session_id, first.question, last.created_at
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
    return db.prepare(`SELECT id, question, citations FROM turns WHERE source_id = ? ${onlySession} ORDER BY rowid LIMIT ?`).all(...params)
      .map(row => ({ id: String(row.id), question: String(row.question), citations: JSON.parse(String(row.citations)) as Citation[] }));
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

  function createNote(title: string) {
    const id = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare("INSERT INTO sources (id, kind, url, title) VALUES (?, 'markdown', ?, ?)").run(id, 'local://note/' + id, title);
      db.prepare('UPDATE sources SET versionId = ? WHERE id = ?').run(upsertVersion(id, ''), id);
      const created = source(id);
      db.exec('COMMIT');
      return created;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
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
3. In Note, write the idea in your own words. Come back tomorrow and see what you can explain.

## Keep reading

Use **+** to open a PDF, Markdown file or web page. Drag another document into the reader to compare the two.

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
3. 在「笔记」里用自己的话写下理解。明天再读，看看自己能讲清多少。

## 继续阅读

用左上角的 **＋** 打开 PDF、Markdown 或网页。把第二份资料拖进阅读区，就能对照阅读。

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

  function trashSource(id: string) {
    source(id);
    db.prepare('UPDATE sources SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL').run(id);
  }

  function restoreSource(id: string): Source {
    const row = sourceRowAny(id);
    if (!row || !row.deletedAt) throw new HttpError(404, '回收站中找不到此资料');
    db.prepare('UPDATE sources SET deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    return source(id);
  }

  // Use the same references to identify candidates and to protect surviving files.
  // In particular, an undo snapshot can be the only remaining owner of a picture.
  const assetQueries = [
    'SELECT anchor, comment FROM annotations',
    'SELECT body FROM notes',
    'SELECT snapshot FROM reading_materials',
    'SELECT proposal, last_apply, owned_sections, note_citations FROM reading_organizers',
    'SELECT selection, citations, question, answer, revisions FROM turns',
    'SELECT i.text, i.answer_snapshot FROM insights i JOIN turns t ON t.id = i.turnId',
    'SELECT text, provenance FROM knowledge_cards',
    'SELECT drawings FROM pdf_drawings',
    'SELECT local_body FROM notion_exports',
  ];

  function scanAssets(text: string, visit: (name: string) => void) {
    for (const match of text.matchAll(/[a-f0-9]{64}\.(?:png|jpg|webp)/gi)) visit(match[0].toLowerCase());
  }

  function scanStoredAssets(visit: (name: string) => void, sourceId?: string) {
    for (const sql of assetQueries) {
      const rows = sourceId === undefined
        ? db.prepare(sql).iterate()
        : db.prepare(sql + ' WHERE source_id = ?').iterate(sourceId);
      for (const row of rows) {
        for (const value of Object.values(row)) if (typeof value === 'string') scanAssets(value, visit);
      }
    }
  }

  function scanArchive(digest: string, visit: (name: string) => void) {
    if (digest.startsWith('link:')) return true;
    if (!/^[a-f0-9]{64}$/.test(digest)) return false;
    try {
      scanAssets(readFileSync(join(archiveDir, `${digest}.md`), 'utf8'), visit);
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
    scanStoredAssets(collect, id);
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
    const preserve = (name: string) => assets.delete(name);
    scanStoredAssets(preserve);
    if (!assets.size) return;
    for (const row of db.prepare('SELECT DISTINCT hash FROM versions').iterate()) {
      // An unreadable archive leaves ownership unknown. Keep the remaining files.
      if (!scanArchive(String(row.hash), preserve) || !assets.size) return;
    }
    for (const name of assets) {
      if (!ASSET_NAME.test(name)) continue;
      try { rmSync(join(assetsDir, name), { force: true }); } catch { /* best effort */ }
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

  function findPdfPages(versionId: string, terms: string[], start: number, end: number) {
    const tokens = [...new Set(terms)].filter(term => [...term].length >= 2);
    const match = tokens.filter(term => [...term].length >= 3).map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ');
    const ranked = match ? db.prepare(`SELECT p.page, p.text FROM pdf_pages_fts f JOIN pdf_pages p ON p.id = f.rowid
      WHERE pdf_pages_fts MATCH ? AND p.version_id = ? AND p.page BETWEEN ? AND ? ORDER BY rank, p.page LIMIT 32`)
      .all(match, versionId, start, end) as Array<{ page: number; text: string }> : [];
    const fallback = ranked.length ? tokens.filter(term => [...term].length < 3) : tokens;
    if (!fallback.length) return ranked;
    const extra = db.prepare(`SELECT page, text FROM pdf_pages WHERE version_id = ? AND page BETWEEN ? AND ?
      AND (${fallback.map(() => "instr(lower(text), ?) > 0").join(' OR ')}) ORDER BY page LIMIT 20`)
      .all(versionId, start, end, ...fallback.map(term => term.toLowerCase())) as Array<{ page: number; text: string }>;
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
      db.prepare('INSERT INTO turns (id, source_id, question, answer, thinking, citations, created_at, session_id, selection) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(turn.id, id, turn.question, turn.answer, turn.thinking ?? null, JSON.stringify(turn.citations), createdAt, turn.sessionId ?? null, JSON.stringify(turn.selection ?? null));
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
      const row = db.prepare('SELECT session_id, question, answer, thinking, citations, selection, revisions, created_at AS createdAt FROM turns WHERE source_id = ? AND id = ?').get(sourceId, turnId);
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
        citations: JSON.parse(String(row.citations)) as Citation[],
        ...(row.createdAt ? { createdAt: String(row.createdAt) } : {}),
      }];
      const nextRevisions = [...existingRevisions, effectiveNext].slice(-20);
      const activeRevision = nextRevisions.length - 1;
      db.prepare('UPDATE turns SET question = ?, answer = ?, thinking = ?, citations = ?, revisions = ?, active_revision = ?, created_at = ?, selection = ? WHERE source_id = ? AND id = ?')
        .run(
          effectiveNext.question,
          effectiveNext.answer,
          effectiveNext.thinking ?? null,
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
      db.prepare('UPDATE turns SET question = ?, answer = ?, thinking = ?, citations = ?, active_revision = ?, created_at = ?, selection = ? WHERE source_id = ? AND id = ?')
        .run(
          target.question,
          target.answer,
          target.thinking ?? null,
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

  function hasTurn(id: string) {
    return Boolean(db.prepare('SELECT id FROM turns WHERE id = ?').get(id));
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
    return resolveCardEvidence(provenance, turns(sourceId, provenance.turnIds));
  }

  function saveKnowledgeCard(sourceId: string, text: string, provenance: CardProvenance) {
    source(sourceId);
    const history = turns(sourceId, provenance.turnIds);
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

  function writeNote(id: string, body: string, baseRevision: number): NoteSaveResult {
    const current = noteVersion(id);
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

  function saveNote(id: string, body: string, baseRevision: number): NoteSaveResult {
    db.exec('BEGIN IMMEDIATE');
    try {
      source(id);
      const result = writeNote(id, body, baseRevision);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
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
    const like = `%${escapeLike(term)}%`;
    const hits: SearchHit[] = [];

    const annRows = db.prepare(`
      SELECT a.id AS annotationId, a.source_id AS sourceId, a.anchor, a.comment, s.title, s.kind
      FROM annotations a JOIN sources s ON s.id = a.source_id
      WHERE s.deleted_at IS NULL AND (json_extract(a.anchor, '$.exact') LIKE ? ESCAPE '\\' OR a.comment LIKE ? ESCAPE '\\')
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
      WHERE s.deleted_at IS NULL AND n.body LIKE ? ESCAPE '\\'
      ORDER BY s.updated_at DESC LIMIT 8
    `).all(like) as Array<{ sourceId: string; body: string; title: string; kind: Source['kind'] }>;
    for (const row of noteRows) {
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'note', snippet: excerptAround(row.body, term) });
    }

    const docRows = [...term].length >= 3
      ? db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE s.deleted_at IS NULL AND passages MATCH ?
          ORDER BY rank LIMIT 15
        `).all(`"${term.replaceAll('"', '""')}"`) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>
      : db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE s.deleted_at IS NULL AND p.text LIKE ? ESCAPE '\\'
          LIMIT 15
        `).all(like) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>;
    const pdfRows = [...term].length >= 3
      ? db.prepare(`SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM pdf_pages_fts f JOIN pdf_pages p ON p.id = f.rowid JOIN sources s ON s.versionId = p.version_id
          WHERE s.deleted_at IS NULL AND pdf_pages_fts MATCH ? ORDER BY rank LIMIT 24`)
        .all(`"${term.replaceAll('"', '""')}"`)
      : db.prepare(`SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM pdf_pages p JOIN sources s ON s.versionId = p.version_id
          WHERE s.deleted_at IS NULL AND p.text LIKE ? ESCAPE '\\' LIMIT 24`).all(like);
    const seenDoc = new Set<string>();
    for (const row of [...pdfRows as typeof docRows, ...docRows]) {
      if (seenDoc.has(row.sourceId)) continue;
      seenDoc.add(row.sourceId);
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'document', snippet: excerptAround(row.text, term) });
    }
    return hits.slice(0, 30);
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
  configureZotero(zoteroDirectory);
  return {
    db, library, configureZotero, matchZoteroCatalog, upsertVersion, source, setParseStatus, updateSource, listSources, moveToCollection, listTrash, searchAll, reading, annotations, idForUrl, capture, createNote, importMarkdown, importPdf,
    readPdfBinary, localPdfActivity, pdfIndex, savePdfPages, pdfPages, findPdfPages, saveAsset, readAsset, readAssetDataUrl, hasAsset, reloadLocal,
    updateArchive, deleteSource, trashSource, restoreSource, purgeSource, purgeSyncedSource, emptyTrash, trashSummary,
    addAnnotation, archive, retrieve, pdfDrawings, editPdfDrawings, recordPdfTitle,
    updateAnnotation, deleteAnnotation, saveTurn, reviseTurn, selectTurnRevision, deleteTurn, clearTurns, hasTurn, createChatSession, requireChatSession, listChatProjects,
    renameChatProject, renameChatSession, chatTitleTurns, saveAutomaticChatTitle, needsAutomaticChatTitle, saveAutomaticProjectTitle, needsAutomaticProjectTitle,
    insight, deleteInsight, saveKnowledgeCard, knowledgeCardEvidence, noteVersion, saveNote, deleteReadingNote, noteForPublication, applyReadingProposal, undoReadingUpdate, openWelcome,
  };
}

export type Store = ReturnType<typeof openStore>;
export type Evidence = Omit<Citation, 'id'>;
