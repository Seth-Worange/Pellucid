import { within } from './collections.ts';
import { isStandaloneNote, type SearchHit, type SourceSummary } from './protocol.ts';

export const libraryTypes = ['all', 'sources', 'notes'] as const;
export type LibraryType = typeof libraryTypes[number];
export type LibraryScope = 'all' | 'pinned' | 'unfiled' | 'trash';
export type LibraryFilter = { scope: LibraryScope; collection: string; type: LibraryType };
export type LibraryRow = {
  item: SourceSummary;
  label: string;
  note: boolean;
  linked: boolean;
  hits: SearchHit[];
};

export function matchesView(item: SourceSummary, {scope, collection, type}: LibraryFilter) {
  const path = item.collection?.trim() || '';
  if (scope === 'trash' || (scope === 'pinned' && !item.pinned) || (scope === 'unfiled' && path)) return false;
  if (collection !== 'all' && !within(path, collection) && !item.extraCollections?.some(p=>within(p, collection))) return false;
  if (type === 'notes') return isStandaloneNote(item) || !!item.noteTitle;
  return type === 'all' || !isStandaloneNote(item);
}

export const hitsNote = (hit: SearchHit) => hit.hitKind === 'note' || !!hit.anchor?.note;

export function matchesTitle(item: SourceSummary, term: string) {
  return item.title.toLowerCase().includes(term) || (!isStandaloneNote(item) && item.url.toLowerCase().includes(term));
}

// One row per library id. A reading note shares its source's location and pin.
// When only the note matches a search, open it directly even in All.
export function libraryRows(items: SourceSummary[], filter: LibraryFilter, query: string, hits: SearchHit[] = []) {
  const term = query.trim().toLowerCase();
  const byId = new Map<string, SearchHit[]>();
  for (const hit of hits) {
    if (filter.type !== 'all' && hitsNote(hit) !== (filter.type === 'notes')) continue;
    const group = byId.get(hit.sourceId);
    if (group) group.push(hit);
    else byId.set(hit.sourceId, [hit]);
  }
  const rows: LibraryRow[] = [];
  for (const item of items) {
    if (!matchesView(item, filter)) continue;
    const matches = byId.get(item.id) ?? [];
    const standalone = isStandaloneNote(item);
    const sourceMatch = !term || matchesTitle(item, term);
    const noteMatch = term && filter.type !== 'sources' &&
      (item.noteTitle?.toLowerCase().includes(term) || item.noteTitleOverride?.toLowerCase().includes(term));
    if (term && !matches.length && !noteMatch && !(sourceMatch && (filter.type !== 'notes' || standalone))) continue;
    const linked = !standalone && (filter.type === 'notes' || (!sourceMatch && (noteMatch || matches.some(hitsNote))));
    rows.push({item, linked, note: standalone || linked, label: linked ? item.noteTitle || item.title : item.title, hits: matches});
  }
  return rows;
}

export function searchParams(query: string, {scope, collection, type}: LibraryFilter) {
  if (scope === 'trash' || !query.trim()) return '';
  const params = new URLSearchParams({q: query.trim()});
  if (scope !== 'all') params.set('scope', scope);
  if (type !== 'all') params.set('type', type);
  if (collection !== 'all') params.set('collection', collection);
  return params.toString();
}
