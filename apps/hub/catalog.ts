import { hasTablePipe, isTableSeparator, splitMarkdownTableRow } from '../../shared/markdown-utils.ts';
import { separator } from '../../shared/collections.ts';
import type { LibraryFilter } from '../../shared/library-view.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { SearchHit, Source, SourceSummary } from '../../shared/protocol.ts';

export function parseExtras(value:unknown):string[]|undefined {
  return value && value!=='[]' ? JSON.parse(String(value)) : undefined;
}

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

export function noteTitle(body: string) {
  const [first='',second='']=body.trimStart().slice(0,240).split('\n',2);
  if (/^(?:\x60{3,}|~{3,}|(?:-{3,}|\*{3,}|_{3,})\s*$)/.test(first)) return '';
  const line=hasTablePipe(first) && isTableSeparator(second)
    ? splitMarkdownTableRow(first).filter(Boolean).join(' · ') : first;
  return line.replace(/^(?:>\s*)*(?:#{1,6}\s+)?/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '').trim().slice(0, 120);
}

const summaryColumns = `s.id, s.kind, s.url, s.title, s.versionId, s.parse_status AS parseStatus, s.pinned, s.collection, s.extra_collections AS extraCollections, s.updated_at AS updatedAt,
  (SELECT COUNT(*) FROM annotations a WHERE a.source_id = s.id) AS annotationCount,
  ((SELECT COUNT(*) FROM insights i JOIN turns t ON t.id = i.turnId WHERE t.source_id = s.id)
    + (SELECT COUNT(*) FROM knowledge_cards k WHERE k.source_id = s.id)) AS insightCount,
  (SELECT COUNT(*) FROM turns t WHERE t.source_id = s.id) AS turnCount,
  (SELECT t.question FROM turns t WHERE t.source_id = s.id ORDER BY t.rowid DESC LIMIT 1) AS lastQuestion`;

export function openCatalog(db: DatabaseSync) {
  // FTS returns version IDs. Without this index every hit scans the library.
  db.exec('CREATE INDEX IF NOT EXISTS sources_live_version ON sources(versionId) WHERE deleted_at IS NULL');
  // SQLite scans this index backwards, including rowid, and can stop after the first page.
  db.exec('CREATE INDEX IF NOT EXISTS sources_live_order ON sources(pinned, updated_at) WHERE deleted_at IS NULL');
  const count = db.prepare('SELECT COUNT(*) AS n FROM sources WHERE deleted_at IS NULL');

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
      SELECT ${summaryColumns}, s.pdf_metadata_title AS pdfMetadataTitle,
        s.note_title_override AS noteTitleOverride, s.is_zotero AS zoteroLocal, r.remote_id AS remoteId,
        coalesce(n.revision,0) AS noteRevision, substr(ltrim(n.body, char(9,10,13,32)),1,240) AS noteTitle
      FROM sources s
      LEFT JOIN notes n ON n.source_id=s.id
      LEFT JOIN sync_web_routes r ON r.local_id=s.id
      WHERE ${where.join(' AND ')}
      ORDER BY s.pinned DESC, s.updated_at DESC, s.rowid DESC LIMIT ?
    `;
    return (db.prepare(sql).all(...params, fullLibrary ? -1 : 200) as Array<Record<string, unknown>>).map(row => ({
      ...(row as unknown as Omit<SourceSummary, 'pinned' | 'collection'>),
      zoteroLocal: !!row.zoteroLocal || undefined,
      remoteId: row.remoteId?.toString(),
      notePreview: fullLibrary && row.noteTitle ? String(row.noteTitle).replace(/^#{1,6}[^\n]*(?:\n|$)/, '')
        .replace(/!\[[^\]]*\]\([^)]*(?:\)|$)/g, '').replace(/\s+/g,' ').trim().slice(0,140) || undefined : undefined,
      noteTitle: row.noteTitleOverride?.toString() || (row.noteTitle?.toString().trim() ? noteTitle(String(row.noteTitle)) || String(row.title) : undefined),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      extraCollections: parseExtras(row.extraCollections),
    }));
  }

  function listTrash(): SourceSummary[] {
    const sql = `
      SELECT ${summaryColumns}, s.deleted_at AS deletedAt
      FROM sources s
      WHERE s.deleted_at IS NOT NULL
      ORDER BY s.deleted_at DESC, s.rowid DESC LIMIT 200
    `;
    return (db.prepare(sql).all() as Array<Record<string, unknown>>).map(row => ({
      ...(row as unknown as Omit<SourceSummary, 'pinned' | 'collection'>),
      pinned: Boolean(row.pinned),
      collection: String(row.collection || ''),
      extraCollections: parseExtras(row.extraCollections),
      deletedAt: row.deletedAt ? String(row.deletedAt) : undefined,
    }));
  }

  function excerptAround(text: string, term: string) {
    const clean = text.replace(/\s+/g, ' ').trim();
    const idx = clean.toLowerCase().indexOf(term.toLowerCase());
    if (idx < 0) return clean.slice(0, 140);
    const start = Math.max(0, idx - 48);
    const end = Math.min(clean.length, idx + term.length + 80);
    return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
  }

  function searchAll(rawQuery: string, {scope, type, collection}: Partial<LibraryFilter> = {}): SearchHit[] {
    const term = rawQuery.trim();
    if (!term) return [];
    const like = `%${escapeLike(term)}%`;
    const hits: SearchHit[] = [];

    // Scope before each LIMIT so activity outside this collection can't displace its matches.
    const params: string[] = [];
    let where = 's.deleted_at IS NULL';
    if (scope === 'pinned') where += ' AND s.pinned = 1';
    if (scope === 'unfiled') where += " AND coalesce(trim(s.collection),'') = ''";
    if (collection && collection !== 'all') {
      where += ` AND (s.collection = ? OR instr(s.collection, ?) = 1 OR
        (s.extra_collections <> '[]' AND EXISTS (SELECT 1 FROM json_each(s.extra_collections) WHERE value=? OR instr(value,?)=1)))`;
      params.push(collection, collection + separator, collection, collection + separator);
    }
    if (type === 'sources') where += " AND s.url NOT LIKE 'local://note/%'";
    const anchorFilter = type === 'notes' ? " AND (s.url LIKE 'local://note/%' OR json_extract(a.anchor, '$.note') = 1)"
      : type === 'sources' ? " AND coalesce(json_extract(a.anchor, '$.note'), 0) = 0" : '';
    // Keep recency first and break ties in catalog order before limiting matches.
    const sourceOrder = 's.updated_at DESC, s.pinned DESC, s.rowid DESC';

    const annRows = db.prepare(`
      SELECT a.id AS annotationId, a.source_id AS sourceId, a.anchor, a.comment, s.title, s.kind
      FROM annotations a JOIN sources s ON s.id = a.source_id
      WHERE ${where}${anchorFilter} AND (json_extract(a.anchor, '$.exact') LIKE ? ESCAPE '\\' OR a.comment LIKE ? ESCAPE '\\')
      ORDER BY ${sourceOrder}, a.rowid ASC LIMIT 12
    `).all(...params, like, like) as Array<{ annotationId: string; sourceId: string; anchor: string; comment: string; title: string; kind: Source['kind'] }>;
    for (const row of annRows) {
      const anchor = JSON.parse(row.anchor);
      const joined = row.comment ? `${anchor.exact} — ${row.comment}` : anchor.exact;
      hits.push({
        sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'annotation',
        snippet: excerptAround(joined, term), annotationId: row.annotationId, anchor,
      });
    }

    const noteRows = type === 'sources' ? [] : db.prepare(`
      SELECT n.source_id AS sourceId, n.body, s.title, s.kind
      FROM notes n JOIN sources s ON s.id = n.source_id
      WHERE ${where} AND n.body LIKE ? ESCAPE '\\'
      ORDER BY ${sourceOrder} LIMIT 8
    `).all(...params, like) as Array<{ sourceId: string; body: string; title: string; kind: Source['kind'] }>;
    for (const row of noteRows) {
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'note', snippet: excerptAround(row.body, term) });
    }

    if (type === 'notes') return hits;
    const match = [...term].length >= 3 ? '"' + term.replaceAll('"','""') + '"' : undefined;
    const docRows = match
      ? db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE ${where} AND passages MATCH ?
          ORDER BY rank LIMIT 15
        `).all(...params, match) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>
      : db.prepare(`
          SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM passages p JOIN sources s ON s.versionId = p.version_id
          WHERE ${where} AND p.text LIKE ? ESCAPE '\\'
          LIMIT 15
        `).all(...params, like) as Array<{ sourceId: string; title: string; kind: Source['kind']; text: string }>;
    const pdfRows = match
      ? db.prepare(`SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM pdf_pages_fts f JOIN pdf_pages p ON p.id = f.rowid JOIN sources s ON s.versionId = p.version_id
          WHERE ${where} AND pdf_pages_fts MATCH ? ORDER BY rank LIMIT 24`)
        .all(...params, match)
      : db.prepare(`SELECT s.id AS sourceId, s.title, s.kind, p.text
          FROM pdf_pages p JOIN sources s ON s.versionId = p.version_id
          WHERE ${where} AND p.text LIKE ? ESCAPE '\\' LIMIT 24`).all(...params, like);
    const seenDoc = new Set<string>();
    for (const row of [...pdfRows as typeof docRows, ...docRows]) {
      if (seenDoc.has(row.sourceId)) continue;
      seenDoc.add(row.sourceId);
      hits.push({ sourceId: row.sourceId, title: row.title, kind: row.kind, hitKind: 'document', snippet: excerptAround(row.text, term) });
    }
    return hits.slice(0, 30);
  }

  return {listSources, listTrash, searchAll, sourceCount: () => Number(count.get()!.n)};
}
