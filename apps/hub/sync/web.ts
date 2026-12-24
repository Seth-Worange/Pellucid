import { sourceUrl, WEB_LIVE_ARCHIVE } from '../../../shared/protocol.ts';
import { hash, type Store } from '../store.ts';
import { fingerprints, type Parts } from './document.ts';

// A URL is unique in a library, but two devices can have captured it before
// either signed in. Keep local IDs stable for open readers, exports and notes.
export function webRoutes(store:Store) {
  const {db}=store;
  const byLocal=db.prepare('SELECT remote_id FROM sync_web_routes WHERE local_id=?');
  const byRemote=db.prepare('SELECT local_id FROM sync_web_routes WHERE remote_id=?');
  const copy=db.prepare('SELECT local_id,rev,hashes FROM sync_web_copies WHERE remote_id=?');
  const versions=db.prepare('SELECT remote_version,local_version FROM sync_web_versions WHERE remote_id=?');
  const remoteKey=(key:string)=>String(byLocal.get(key)?.remote_id??key);
  const localKey=(key:string)=>String(byRemote.get(key)?.local_id??key);
  function match(body:Parts) {
    if (!body.meta) return;
    const meta=JSON.parse(body.meta);
    if (meta.kind!=='web') return;
    return db.prepare("SELECT id FROM sources WHERE kind='web' AND is_zotero=0 AND url=?")
      .get(sourceUrl(meta.url))?.id as string|undefined;
  }
  function mapping(remote:string) {
    return new Map(versions.all(remote).map(r=>[String(r.remote_version),String(r.local_version)]));
  }
  function save(remote:string,local:string,ids:Map<string,string>) {
    db.prepare('DELETE FROM sync_web_versions WHERE remote_id=?').run(remote);
    for (const [from,to] of ids) db.prepare('INSERT INTO sync_web_versions VALUES(?,?,?)').run(remote,from,to);
    db.prepare('DELETE FROM sync_web_routes WHERE local_id=?').run(local);
    if (remote!==local) {
      db.prepare('INSERT INTO sync_web_routes VALUES(?,?)').run(local,remote);
      // An offline note can already have been sent before this route was
      // known. Recheck only notes that may contain its local reference.
      db.prepare(`INSERT OR IGNORE INTO sync_outbox(key,generation)
        SELECT n.source_id,1 FROM notes n JOIN sources s ON s.id=n.source_id
        WHERE s.url LIKE 'local://note/%' AND s.is_zotero=0 AND s.deleted_at IS NULL
        AND instr(n.body,?)>0`).run('#pellucid-source-'+local);
    }
  }
  function remember(remote:string,local:string,rev:number,hashes:Parts) {
    db.prepare('INSERT OR REPLACE INTO sync_web_copies VALUES(?,?,?,?)').run(remote,local,rev,JSON.stringify(hashes));
  }
  function outbound(key:string,patch:Parts,remove:string[]) {
    const remote=remoteKey(key);
    const ids=new Map([...mapping(remote)].map(([from,to])=>[to,from]));
    return {key:remote,patch:translate(patch,ids,key,remote),remove:remove.map(k=>translateName(k,ids))};
  }
  return {match,save,remember,remoteKey,localKey,copy,mapping,outbound};
}

export const translateName=(name:string,ids:Map<string,string>)=>name.startsWith('version:') && ids.has(name.slice(8))
  ? 'version:'+ids.get(name.slice(8)) : name;

const citationFields:Record<string,string[]>={
  turns:['citations','revisions'],insights:['answer_snapshot'],knowledge_cards:['provenance','evidence'],
  reading_materials:['snapshot'],organizer:['note_citations'],
};

// Translate only structured version references. Never replace UUIDs in user text.
export function translate(body:Parts,ids:Map<string,string>,from:string,to:string):Parts {
  if (!ids.size && from===to) return body;
  const result:Parts=Object.create(null);
  for (const [name,value] of Object.entries(body)) {
    const target=translateName(name,ids);
    if (Object.hasOwn(result,target)) throw Error('ambiguous version mapping');
    if (name==='meta' || name.startsWith('annotations:')) {
      const row=JSON.parse(value);
      result[target]=ids.has(row.versionId) ? JSON.stringify({...row,versionId:ids.get(row.versionId)}) : value;
    } else if (Object.hasOwn(citationFields,name.split(':')[0])) {
      const row=JSON.parse(value);
      for (const field of citationFields[name.split(':')[0]]) {
        if (!row[field]) continue;
        row[field]=JSON.stringify(JSON.parse(row[field],(_key,ref)=>{
          if (!ref || typeof ref.versionId!=='string' || ref.sourceId && ref.sourceId!==from) return ref;
          if (ref.sourceId===from) ref.sourceId=to;
          ref.versionId=ids.get(ref.versionId)??ref.versionId;
          return ref;
        }));
      }
      result[target]=JSON.stringify(row);
    } else result[target]=value;
  }
  return result;
}

export function joinWeb(local:Parts,incoming:Parts,previous:Parts,from:string,to:string,prefer?:'cloud'|'local') {
  const here=JSON.parse(local.meta),there=JSON.parse(incoming.meta);
  if (here.kind!=='web' || there.kind!=='web' || sourceUrl(here.url)!==sourceUrl(there.url)) throw Error('different sources');
  const ids=new Map<string,string>();
  const current=local['version:'+here.versionId],other=incoming['version:'+there.versionId];
  if (here.versionId!==there.versionId && current===other) ids.set(there.versionId,here.versionId);
  const remote=translate(incoming,ids,from,to);
  const result={...local};
  // Two pre-existing copies have no common ancestor. Missing fields are never
  // removals. Only combine disjoint edits, or accept an explicit review choice.
  if (!!local.trash!==!!remote.trash && !prefer) throw Error('different trash states');
  if (prefer==='cloud' && !remote.trash) delete result.trash;
  const hashes=fingerprints(remote);
  // A duplicate URL represents one source. Review its full location set
  // together so choosing a side never mixes paths from both records.
  const multiple=!!local.memberships || !!remote.memberships;
  if (multiple && (local.collection!==remote.collection || local.memberships!==remote.memberships)) {
    if (!prefer && local.collection && remote.collection) throw Error('different collections');
    if (prefer==='cloud' || !local.collection) {
      result.collection=remote.collection;
      if (remote.memberships) result.memberships=remote.memberships;
      else delete result.memberships;
    }
  }
  for (const [name,value] of Object.entries(remote)) {
    if (multiple && (name==='collection' || name==='memberships')) continue;
    if (name==='meta' || hashes[name]===previous[name] || local[name]===value) continue;
    if (name==='trash' && prefer==='local') continue;
    if (!Object.hasOwn(local,name)) { result[name]=value;continue; }
    if (name.startsWith('version:')) throw Error('different version contents');
    if (name==='pinned') { result.pinned='1';continue; }
    if (name==='collection' || name==='note') {
      if (!value) continue;
      if (!local[name]) { result[name]=value;continue; }
    }
    if (name==='chat') {
      const titles=JSON.parse(local.chat);
      for (const [k,v] of Object.entries(JSON.parse(value))) {
        if (v===null || titles[k]===v) continue;
        if (titles[k]!==null && !prefer) throw Error('different chat titles');
        if (titles[k]===null || prefer==='cloud') titles[k]=v;
      }
      result.chat=JSON.stringify(titles);
      continue;
    }
    if (!prefer && previous[name]!==hash(local[name])) throw Error('different edits');
    if (prefer!=='local') result[name]=value;
  }
  if (other!==current) {
    if (current!==WEB_LIVE_ARCHIVE && other!==WEB_LIVE_ARCHIVE && !prefer) throw Error('different archives');
    if (current===WEB_LIVE_ARCHIVE || prefer==='cloud') result.meta=remote.meta;
  }
  return {result,ids,remote};
}
