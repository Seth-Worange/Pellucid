import { separator } from '../../../shared/collections.ts';
import type { LibraryRow } from '../../../shared/library-view.ts';
import type { ChatProject, SourceSummary } from '../../../shared/protocol.ts';
import type { Locale } from './i18n.ts';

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

const score = (item:SourceSummary) => 2*(item.annotationCount+(item.turnCount ?? 0))+item.insightCount;

export function sourceOrder(sort:SourceSort, locale:Locale) {
  const compare = sort==='title' ? new Intl.Collator(locale==='en' ? 'en' : 'zh-Hans-CN').compare : undefined;
  return ({item:a, label:left}:LibraryRow, {item:b, label:right}:LibraryRow) => {
    if (!!a.pinned!==!!b.pinned) return a.pinned ? -1 : 1;
    if (compare) return compare(left,right);
    return (sort==='activity' && score(b)-score(a)) || b.updatedAt.localeCompare(a.updatedAt);
  };
}

// Keep enough ancestors to distinguish collections sharing a name, including A › A.
export function collectionLabels(paths: string[]) {
  const counts = new Map<string, number>();
  const options = paths.map(path=>{
    const parts = path.split(separator);
    const suffixes = parts.map((_,i)=>parts.slice(i).join(separator)).reverse();
    for (const name of suffixes) counts.set(name, (counts.get(name) ?? 0)+1);
    return {path, suffixes};
  });
  return new Map(options.map(({path,suffixes})=>[path, suffixes.find(name=>counts.get(name)===1) ?? path]));
}
