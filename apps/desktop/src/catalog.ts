import { isStandaloneNote, type ChatProject, type SourceSummary } from '../../../shared/protocol.ts';
import type { Locale } from './i18n.ts';

export type CatalogView = 'all' | 'pinned' | 'active' | 'unfiled';
export type SourceSort = 'recent' | 'activity' | 'title';

// Refreshing one conversation should not invalidate every mounted document.
export function reconcileChatProjects(previous: ChatProject[] | undefined, next: ChatProject[]) {
  if (!previous) return next;
  const byId = new Map(previous.map(project => [project.sourceId, project]));
  const result = next.map(project => {
    const old = byId.get(project.sourceId);
    if (!old || old.sourceTitle !== project.sourceTitle || old.title !== project.title ||
        old.kind !== project.kind || old.updatedAt !== project.updatedAt ||
        old.conversations.length !== project.conversations.length) return project;
    return project.conversations.every((item, i) => {
      const prior = old.conversations[i]!;
      return item.id === prior.id && item.title === prior.title && item.updatedAt === prior.updatedAt;
    }) ? old : project;
  });
  return result.length === previous.length && result.every((item, i) => item === previous[i]) ? previous : result;
}

const active = (item:SourceSummary) => item.annotationCount>0 || (item.turnCount ?? 0)>0;
const score = (item:SourceSummary) => 2*(item.annotationCount+(item.turnCount ?? 0))+item.insightCount;

export function catalogCounts(items:SourceSummary[]) {
  const counts = {all:items.length, pinned:0, active:0, unfiled:0};
  for (const item of items) {
    if (item.pinned) counts.pinned++;
    if (active(item)) counts.active++;
    if (!item.collection?.trim()) counts.unfiled++;
  }
  return counts;
}

export function matchesView(item:SourceSummary, view:CatalogView|'notes'|'trash') {
  switch (view) {
    case 'notes': return !!item.noteTitle || isStandaloneNote(item);
    case 'pinned': return !!item.pinned;
    case 'active': return active(item);
    case 'unfiled': return !item.collection?.trim();
    case 'trash': return false;
    default: return true;
  }
}

// The Hub searches the body separately. Keep literal title/URL matching local,
// including user-assigned note titles and characters like % and _.
export function filterTitles(items:SourceSummary[], query:string, trash=false) {
  const term=query.trim().toLowerCase();
  if (!term) return items;
  return items.filter(item=>item.title.toLowerCase().includes(term) || item.url.toLowerCase().includes(term)
    || (!trash && item.noteTitleOverride?.toLowerCase().includes(term)));
}

export function sourceOrder(sort:SourceSort, locale:Locale, notes=false) {
  const compare = sort==='title' ? new Intl.Collator(locale==='en' ? 'en' : 'zh-Hans-CN').compare : undefined;
  const title = (item:SourceSummary) => notes && !isStandaloneNote(item) ? item.noteTitle || item.title : item.title;
  return (a:SourceSummary,b:SourceSummary) => {
    if (!!a.pinned!==!!b.pinned) return a.pinned ? -1 : 1;
    if (compare) return compare(title(a),title(b));
    return (sort==='activity' && score(b)-score(a)) || b.updatedAt.localeCompare(a.updatedAt);
  };
}
