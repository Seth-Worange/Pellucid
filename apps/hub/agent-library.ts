import type { DatabaseSync } from 'node:sqlite';
import { isStandaloneNote, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, type ContextPreview, type Source } from '../../shared/protocol.ts';
import type { AgentTools } from './agent-session.ts';
import { indexNote, readLibrarySourcePassages } from './document-search.ts';
import { queryTerms } from './evidence-text.ts';
import { rankPassagesByRelevance } from './passage-ranking.ts';
import { passageMatch } from './passage-sql.ts';
import { HttpError, type Store } from './store.ts';

type Match = {
  sourceId: string; title: string; kind: Source['kind']; excerpt: string;
  hitKind: 'title' | 'document' | 'note' | 'annotation';
  versionId: string; noteRevision: number | null; digest: string | null;
};

// A tool searches for a handful of distinct sources. The catalog UI keeps its
// literal search and can return many individual annotations from one source.
function search(db: DatabaseSync, activeId: string, raw: string, notes: boolean) {
  const query = raw.trim();
  if (!query || query.length > 300 || query.includes('\0')) return [];
  const keywords = queryTerms(query, false);
  const terms = keywords.length > 1 && keywords.length <= 6 ? keywords : [query.toLowerCase()];
  const long = terms.filter(t => [...t].length >= 3);
  const standalone = "s.url LIKE 'local://note/%'";
  const title = notes ? `CASE WHEN ${standalone} THEN coalesce(s.note_title_override,s.title) ELSE s.title END` : 's.title';
  const revision = notes ? `CASE WHEN ${standalone} THEN coalesce((SELECT revision FROM notes WHERE source_id=s.id),0) END` : 'NULL';
  const matches = new Map<string, Match>();

  // All SQL fragments are fixed by the caller. Bind the keywords, including
  // punctuation, and let FTS5 narrow the scan before checking shorter words.
  function collect(hitKind: Match['hitKind'], table: 'passages' | 'pdf_pages' | 'notes' | 'annotations' | '', text: string) {
    const indexed = hitKind === 'document' && long.length > 0;
    const fts = table === 'pdf_pages' ? 'pdf_pages_fts' : 'passages';
    const remaining = indexed ? terms.filter(t => !long.includes(t)) : terms;
    const filters = remaining.map(term => passageMatch(text,term));
    const conditions = filters.map(m=>m.sql);
    const params = filters.map(m=>m.value);
    const join = hitKind === 'document' ? 'version_id=s.versionId' : 'source_id=s.id';
    if (indexed) {
      conditions.unshift(`${fts} MATCH ?`);
      params.unshift(long.map(t => '"' + t.replaceAll('"', '""') + '"').join(' AND '));
    }
    if (table === 'passages') {
      conditions.push('passages.text NOT IN (?,?)');
      params.push(PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE);
    }
    if (hitKind === 'annotation') conditions.push('annotations.versionId=s.versionId');
    // SQLite's single MIN selects the other columns from the winning row.
    // Group row IDs before fetching excerpts so neither large PDF pages nor
    // entire notes have to be materialized in the sort.
    const rows = db.prepare(`
      WITH candidates AS (
        SELECT s.rowid AS parent, ${table || 's'}.rowid AS detail, min(${indexed ? fts + '.rank' : '0'}) AS best
        FROM sources s ${table ? 'JOIN ' + table + ' ON ' + table + '.' + join : ''}
          ${indexed && table === 'pdf_pages' ? 'JOIN pdf_pages_fts ON pdf_pages_fts.rowid=pdf_pages.id' : ''}
        WHERE s.deleted_at IS NULL AND s.id <> ? AND s.versionId IS NOT NULL
          ${notes ? '' : 'AND NOT (' + standalone + ')'} AND ${conditions.join(' AND ')}
        GROUP BY s.id ORDER BY lower(${title})=? DESC, best, s.updated_at DESC, s.rowid DESC LIMIT 12
      )
      SELECT s.id AS sourceId, s.versionId, s.kind, substr(${title},1,400) AS title, ${revision} AS noteRevision,
        (SELECT digest FROM pdf_indexes WHERE version_id=s.versionId) AS digest,
        substr(${text},max(1,instr(lower(${text}),?)-48),240) AS excerpt
      FROM candidates c JOIN sources s ON s.rowid=c.parent
        ${table ? 'JOIN ' + table + ' ON ' + table + '.rowid=c.detail' : ''}
      ORDER BY c.best, s.updated_at DESC, s.rowid DESC
    `).all(activeId, ...params, query.toLowerCase(), terms[0]!) as Match[];
    for (const row of rows) {
      if (matches.has(row.sourceId)) continue;
      row.hitKind = hitKind;
      row.excerpt = hitKind === 'title' ? '' : row.excerpt.replace(/\s+/g, ' ').trim();
      matches.set(row.sourceId, row);
    }
  }

  collect('document', 'passages', 'passages.text');
  collect('document', 'pdf_pages', 'pdf_pages.text');
  if (notes) {
    collect('note', 'notes', 'notes.body');
    collect('annotation', 'annotations', "coalesce(json_extract(annotations.anchor,'$.exact'),'') || ' — ' || annotations.comment");
  }
  collect('title', '', title);
  const key = (hit: Match) => hit.title + '\n' + hit.excerpt;
  const texts = [...new Set([...matches.values()].map(key))];
  const order = new Map(rankPassagesByRelevance(texts, terms, query, texts.length).map((text, i) => [text, i]));
  const exact = (hit: Match) => Number(hit.title.toLowerCase() === query.toLowerCase());
  return [...matches.values()].filter(hit => order.has(key(hit)))
    .sort((a, b) => exact(b) - exact(a) || order.get(key(a))! - order.get(key(b))!).slice(0, 6);
}

// Only sources actually returned in this question may be opened. PDF indexes
// and standalone notes can change independently of the source version.
export function agentLibrary(store: Store, activeId: string, scope: ContextPreview['toolScope']):
  Pick<AgentTools, 'searchLibrary' | 'readLibrarySource'> {
  if (!scope?.library) return { searchLibrary: async () => [] };
  const visible = new Map<string, Match>();
  return {
    searchLibrary: async query => !scope.library ? [] : search(store.db, activeId, query, scope.notes).map(hit => {
      visible.set(hit.sourceId, hit);
      const { sourceId, title, kind, hitKind, excerpt } = hit;
      return { sourceId, title, kind, hitKind, excerpt };
    }),
    readLibrarySource: async (sourceId, query, startPage) => {
      const hit = visible.get(sourceId);
      if (!hit || !scope.library || sourceId === activeId ||
          (!scope.notes && (hit.hitKind === 'annotation' || hit.hitKind === 'note' || hit.noteRevision !== null)))
        throw new HttpError(403, '请先检索该资料');
      const source = store.source(sourceId);
      const note = isStandaloneNote(source);
      const stale = () => new HttpError(409, '资料已变更，请重新检索');
      if (source.versionId !== hit.versionId || source.kind !== hit.kind || note !== (hit.noteRevision !== null)) throw stale();
      const index = source.kind === 'pdf' ? store.pdfIndex(source.versionId) : undefined;
      if (index && index.digest !== hit.digest) throw stale();
      const saved = note ? store.noteVersion(sourceId) : undefined;
      if (saved && saved.revision !== hit.noteRevision) throw stale();
      const pages = saved ? indexNote(saved.body) : undefined;
      const passages = pages ? (query?.trim() ? pages.search(query).slice(0, 4) : pages.read(startPage)) :
        readLibrarySourcePassages(store, source, query, startPage, { index, archive: () => store.archive(sourceId, source.versionId) });
      return { sourceId, versionId: source.versionId, title: hit.title, kind: source.kind,
        passages: passages.filter(p => p.text !== PDF_PENDING_ARCHIVE && p.text !== WEB_LIVE_ARCHIVE) };
    },
  };
}
