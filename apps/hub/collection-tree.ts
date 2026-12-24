import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { childOf, collectionDepth, collectionPaths, leafOf, parentOf, planCollectionChange, separator, validPath } from '../../shared/collections.ts';

export type CollectionNode = {id:string; parentId:string|null; path:string};
type Fields = Record<string,string>;

// Two devices upgrading the same path-only library need the same initial ID.
// Subsequent creations, including reusing a deleted name, get a fresh identity.
const legacyId = (path:string) => createHash('sha256').update('collection\0'+path).digest('hex').slice(0,32);
const freshId = () => randomUUID().replaceAll('-','');

export function collectionNodes(db:DatabaseSync) {
  return db.prepare('SELECT id,parent_id AS parentId,name AS path FROM collections ORDER BY name').all() as unknown as CollectionNode[];
}

export function ensureCollections(db:DatabaseSync, paths:string[], migrate=false) {
  if (!paths.length) return;
  const lookup=db.prepare('SELECT id FROM collections WHERE name=?');
  const insert=db.prepare('INSERT INTO collections(id,parent_id,name) VALUES(?,?,?)');
  for (const path of collectionPaths(paths)) {
    if (lookup.get(path)) continue;
    const parent=parentOf(path);
    insert.run(migrate ? legacyId(path) : freshId(), parent ? lookup.get(parent)!.id : null, path);
  }
}

export function migrateCollections(db:DatabaseSync) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('collections') WHERE name='id'").get()) return;
  const names=db.prepare(`SELECT name FROM collections UNION SELECT collection FROM sources WHERE collection<>''
    UNION SELECT value FROM sources,json_each(sources.extra_collections) WHERE extra_collections<>'[]'`).all();
  // Runs inside openLibrary's transaction. Never alter source content or its
  // revision during migration. name is the path projection used by search.
  db.exec(`DROP TRIGGER IF EXISTS collect_insert;
    DROP TRIGGER IF EXISTS collect_update;
    DROP TRIGGER IF EXISTS collect_extra_update;
    DROP TABLE collections;
    CREATE TABLE collections (
      id TEXT PRIMARY KEY NOT NULL,
      parent_id TEXT REFERENCES collections(id) DEFERRABLE INITIALLY DEFERRED,
      name TEXT NOT NULL UNIQUE
    );
    CREATE INDEX collection_parent ON collections(parent_id);`);
  ensureCollections(db,names.map(row=>String(row.name)),true);
}

export function replaceTree(db:DatabaseSync, nodes:CollectionNode[]) {
  // New offline notes have no remote membership patch to follow a rename.
  // Already published rows reconcile their own location fields in replica.
  const byId=new Map(nodes.map(n=>[n.id,n.path]));
  const adopted=new Map(nodes.map(n=>[n.path,n.id]));
  const previous=collectionNodes(db);
  const known=new Set(previous.map(n=>n.id));
  const changes=new Map<string,string>();
  for (const old of previous) {
    const path=byId.get(old.id);
    const replacement=adopted.get(old.path);
    if (!path && replacement && !known.has(replacement)) continue;
    if (path!==old.path) changes.set(old.path,path ?? (old.parentId && byId.get(old.parentId)) ?? '');
  }
  if (changes.size) remapPaths(db,changes,true);
  db.exec('DELETE FROM collections');
  const insert=db.prepare('INSERT INTO collections(id,parent_id,name) VALUES(?,?,?)');
  for (const node of nodes) insert.run(node.id,node.parentId,node.path);
}

// Only the changed node's name/parent changes on the wire. Source locations
// remain readable paths for FTS, exports, and the existing membership protocol.
export function treeFields(nodes:CollectionNode[]):Fields {
  return Object.fromEntries(nodes.map(n=>['node:'+n.id,JSON.stringify([n.parentId,leafOf(n.path)])]));
}

export function legacyFields(fields:Fields) {
  const paths=Object.keys(fields).map(name=>{
    const path=name.slice(11);
    if (!name.startsWith('collection:') || !validPath(path)) throw Error('invalid legacy collection');
    return path;
  });
  return treeFields(collectionPaths(paths).map(path=>({
    path,id:legacyId(path),parentId:parentOf(path) ? legacyId(parentOf(path)) : null,
  })));
}

export function decodeTree(fields:Fields):CollectionNode[] {
  if (Object.keys(fields).some(key=>key.startsWith('collection:'))) {
    if (Object.values(fields).some(value=>value!=='1')) throw Error('invalid legacy collection');
    fields=legacyFields(fields);
  }
  const edges=new Map<string,[string|null,string]>();
  for (const [key,value] of Object.entries(fields)) {
    const pair=JSON.parse(value);
    if (!/^node:[a-f0-9]{32}$/.test(key) || !Array.isArray(pair) || pair.length!==2 ||
        (pair[0]!==null && typeof pair[0]!=='string') || typeof pair[1]!=='string' || pair[1].includes(separator))
      throw Error('invalid collection node');
    edges.set(key.slice(5),[pair[0],pair[1]]);
  }
  const nodes=new Map<string,CollectionNode>(), paths=new Set<string>();
  function resolve(id:string,depth:number):string {
    const cached=nodes.get(id);
    if (cached) return cached.path;
    const edge=edges.get(id);
    if (!edge || depth>collectionDepth) throw Error('missing or cyclic collection parent');
    const [parentId,name]=edge;
    const path=parentId===null ? name : childOf(resolve(parentId,depth+1),name);
    if (!validPath(path) || paths.has(path)) throw Error('invalid or duplicate collection path');
    paths.add(path);
    nodes.set(id,{id,parentId,path});
    return path;
  }
  for (const id of edges.keys()) resolve(id,1);
  return [...nodes.values()];
}

export function changeTree(db:DatabaseSync, name:string, next:string|null, expectedId?:string) {
  const nodes=collectionNodes(db);
  const byPath=new Map(nodes.map(n=>[n.path,n]));
  if (expectedId && byPath.get(name)?.id!==expectedId) return 'missing';
  const changes=planCollectionChange([...byPath.keys()],name,next);
  if (typeof changes==='string') return changes;
  const parent=next ? parentOf(next) : parentOf(name);
  const parentId=byPath.get(parent)?.id ?? null;
  const remove=db.prepare('DELETE FROM collections WHERE id=?');
  const insert=db.prepare('INSERT INTO collections(id,parent_id,name) VALUES(?,?,?)');
  // Vacate the whole branch first. A promoted child may take its parent's name.
  for (const from of changes.keys()) remove.run(byPath.get(from)!.id);
  for (const [from,to] of changes) {
    if (from===name && !next) continue;
    const node=byPath.get(from)!;
    const reparent=from===name || (!next && parentOf(from)===name);
    insert.run(node.id,reparent ? parentId : node.parentId,to);
  }
  remapPaths(db,changes);
}

function remapPaths(db:DatabaseSync, changes:Map<string,string>, unpublishedOnly=false) {
  const update=db.prepare('UPDATE sources SET collection=?, extra_collections=? WHERE id=?');
  const filter=unpublishedOnly ? " AND NOT EXISTS (SELECT 1 FROM sync_base b WHERE b.key=sources.id)" : "";
  for (const row of db.prepare("SELECT id,collection,extra_collections FROM sources WHERE collection<>''"+filter).all()) {
    const paths:string[]=[String(row.collection), ...JSON.parse(String(row.extra_collections))];
    if (!paths.some(path=>changes.has(path))) continue;
    const [primary='', ...others]=new Set(paths.map(path=>changes.get(path) ?? path).filter(Boolean));
    update.run(primary,JSON.stringify(others),row.id!);
  }
}

// Offline creation of the same previously absent path on two devices
// coalesces at the already published ID, including descendants' parent links.
// Never unify two known IDs just because they now have the same name.
export function alignNewNodes(local:Fields,remote:Fields,base:Fields):Fields {
  const fresh=Object.keys(local).some(k=>!base[k] && !remote[k]);
  if (!fresh || !Object.keys(remote).some(k=>!base[k] && !local[k])) return local;
  const published=new Map(decodeTree(remote).filter(n=>!base['node:'+n.id] && !local['node:'+n.id])
    .map(n=>[n.path,n.id]));
  const nodes=decodeTree(local);
  const aliases=new Map<string,string>();
  for (const {id,path} of nodes) {
    const other=published.get(path);
    if (other && !base['node:'+id] && !remote['node:'+id]) aliases.set(id,other);
  }
  if (!aliases.size) return local;
  return treeFields(nodes.map(n=>({
    ...n,id:aliases.get(n.id) ?? n.id,parentId:n.parentId && (aliases.get(n.parentId) ?? n.parentId),
  })));
}
