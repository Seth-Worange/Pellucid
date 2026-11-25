import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Annotation, Capture, Citation, HighlightColor, Insight, Reading, Source, SourceSummary, Turn } from '../../shared/protocol.ts';
import { sourceUrl } from '../../shared/protocol.ts';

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

export function openStore(directory: string) {
  const archiveDir = join(directory, 'archive');
  mkdirSync(archiveDir, { recursive: true });
  const db = new DatabaseSync(join(directory, 'pellucid.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  db.exec(schema);
  ensureColumn(db, 'sources', 'kind', "TEXT NOT NULL DEFAULT 'web'");
  ensureColumn(db, 'sources', 'updated_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'annotations', 'color', "TEXT NOT NULL DEFAULT 'amber'");

  const touch = (id: string) => db.prepare('UPDATE sources SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);

  function source(id: string): Source {
    const row = db.prepare('SELECT id, kind, url, title, versionId FROM sources WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, '找不到此来源');
    return row as unknown as Source;
  }

  function listSources(query?: string): SourceSummary[] {
    const term = query?.trim();
    const sql = `
      SELECT s.id, s.kind, s.url, s.title, s.versionId, s.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
        (SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id) AS insightCount
      FROM sources s
      ${term ? 'WHERE s.title LIKE ? OR s.url LIKE ?' : ''}
      ORDER BY s.updated_at DESC, s.rowid DESC LIMIT 100
    `;
    const rows = term ? db.prepare(sql).all(`%${term}%`, `%${term}%`) : db.prepare(sql).all();
    return rows as unknown as SourceSummary[];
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
    const digest = hash(input.markdown);
    const path = join(archiveDir, `${digest}.md`);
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

      if (!existsSync(path)) replaceFile(path, input.markdown);
      const id = oldId ?? randomUUID();
      db.prepare('INSERT OR IGNORE INTO sources (id, kind, url, title) VALUES (?, ?, ?, ?)').run(id, 'web', url, input.title);
      const version = db.prepare('SELECT id FROM versions WHERE source_id = ? AND hash = ?').get(id, digest);
      const versionId = version ? String(version.id) : randomUUID();
      if (!version) {
        db.prepare('INSERT INTO versions (id, source_id, hash) VALUES (?, ?, ?)').run(versionId, id, digest);
        const insert = db.prepare('INSERT INTO passages (version_id, text) VALUES (?, ?)');
        for (const passage of passages(input.markdown)) insert.run(versionId, passage.trim());
      }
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
    db, source, listSources, reading, annotations, idForUrl, capture, archive, retrieve,
    updateAnnotation, deleteAnnotation, saveTurn, hasTurn, insight, deleteInsight, saveNote,
  };
}

export type Store = ReturnType<typeof openStore>;
export type Evidence = Omit<Citation, 'id'>;
