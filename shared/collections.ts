// Paths are projections of the tree, also understood by legacy sources.
// Ordinary slashes in existing names (AI/ML, 2025/26) remain literal.
export const separator = ' › ';
export const collectionLimit = 120;
export const collectionDepth = 32;
export const collectionPathLimit = collectionDepth * (collectionLimit + separator.length);
export function parentOf(path:string) {
  const i=path.lastIndexOf(separator);
  return i<0 ? '' : path.slice(0,i);
}
export function leafOf(path:string) {
  return path.split(separator).at(-1)!;
}
export const childOf = (parent:string, name:string) => parent ? parent+separator+name : name;
export const within = (value:string, path:string) => value===path || value.startsWith(path+separator);
export function validPath(path:string) {
  if (!path || path.length>collectionPathLimit || /[\u0000-\u001f]/.test(path)) return false;
  const parts=path.split(separator);
  return parts.length<=collectionDepth && parts[0]!=='all' && parts[0]!=='__unfiled__' &&
    parts.every(part=>part && part.length<=collectionLimit && part===part.trim());
}

export function collectionPaths(names:Iterable<string>) {
  const children=new Map<string,string[]>();
  const seen=new Set<string>();
  for (let name of names) {
    while (name && !seen.has(name)) {
      seen.add(name);
      const parent=parentOf(name);
      const siblings=children.get(parent) ?? [];
      siblings.push(name);
      children.set(parent,siblings);
      name=parent;
    }
  }
  const result:string[]=[];
  function visit(parent:string) {
    const siblings=children.get(parent);
    if (!siblings) return;
    for (const name of siblings.sort((a,b)=>a.localeCompare(b))) {
      result.push(name);
      visit(name);
    }
  }
  visit('');
  return result;
}

// Deleting a collection promotes its children and keeps every item.
export function relocated(path:string, from:string, to:string|null) {
  if (!within(path,from)) return path;
  if (to) return to+path.slice(from.length);
  const parent=parentOf(from);
  return path===from ? parent : childOf(parent,path.slice(from.length+separator.length));
}
export function planCollectionChange(paths:string[], from:string, to:string|null) {
  const existing=new Set(paths);
  if (!existing.has(from) || (to && parentOf(to) && !existing.has(parentOf(to)))) return 'missing';
  if (to!==null && (!validPath(to) || within(to,from))) return 'invalid';
  const changes=new Map<string,string>();
  for (const path of paths) {
    if (!within(path,from)) continue;
    const target=relocated(path,from,to);
    if (path!==from || to!==null) {
      // A promoted child can reuse any path vacated by this same operation.
      if (existing.has(target) && !within(target,from)) return 'duplicate';
      if (!validPath(target)) return 'invalid';
    }
    changes.set(path,target);
  }
  return changes;
}

// The first location is the legacy single collection. A reading note and
// its source share one identity and therefore one ordered set of paths.
export const membershipLimit = 100;
export function sourceCollections(item:{collection?:string; extraCollections?:string[]}) {
  return item.collection ? [item.collection, ...item.extraCollections ?? []] : [];
}
