import {legacyFields} from '../collection-tree.ts';
import { z } from 'zod';
import { WEB_LIVE_ARCHIVE } from '../../../shared/protocol.ts';
import { hash, HttpError, type Store } from '../store.ts';
import { transaction } from '../library.ts';
import { joinWeb, translate, translateName, webRoutes } from './web.ts';
import { applyRemote, conversationField, delta, fingerprints, hasPrivateContent, invalidDocument, merge, projectedParts, snapshot, unsupportedDocument, validateParts, type Parts } from './document.ts';

export type Rpc = {
  (op: string, args: Record<string,unknown>): Promise<unknown>;
  readDelta?(requests:{key:string;have:Parts}[], chats:boolean, web:boolean):Promise<unknown>;
};
const revision = z.number().int().positive();
const itemKey = z.union([z.literal('collections'), z.uuid(), z.string().startsWith('page:').refine(k => z.uuid().safeParse(k.slice(5)).success)]);
const remoteDoc = z.object({ rev: revision, body: z.record(z.string(),z.string()) });
const changes = z.array(z.object({ key: itemKey, rev: revision })).max(64);
const documents = z.array(remoteDoc.extend({ key:itemKey })).max(64);
type Remote = z.infer<typeof remoteDoc> & {keep?:Set<string>};
const fieldNames=z.array(z.string().min(1).max(128)).max(50_000);
const patches=z.array(remoteDoc.extend({key:itemKey,same:fieldNames,hidden:fieldNames,total:z.number().int().nonnegative()})).max(64);

// Keep the exact values advertised before I/O. Re-reading them after an edit
// could acknowledge a newer local change as though it came from the server.
async function pullDelta(read:NonNullable<Rpc['readDelta']>,keys:string[],
  local:(key:string)=>{parts:Parts;hashes:Parts}|undefined,chats:boolean,web:boolean) {
  const retained=new Map<string,Parts>();
  let fields=640, bytes=8*1024*1024, inventory=100_000;
  const requests=keys.map(key=>{
    const have:Parts=Object.create(null), values:Parts=Object.create(null);
    retained.set(key,values);
    if (fields && bytes>0 && inventory>0 && key!=='collections' && !key.startsWith('page:')) {
      const current=local(key);
      if (current) for (const [name,value] of Object.entries(current.parts)) {
        if (value.length<128) continue;
        const size=Buffer.byteLength(value);
        if (size<256 || size>bytes) continue;
        // Only advertise values previously shared with this account.
        if (!current.hashes[name] || hash(value)!==current.hashes[name]) continue;
        have[name]=current.hashes[name];
        values[name]=value;
        bytes-=size;
        inventory-=Buffer.byteLength(JSON.stringify(name))+72;
        if (!--fields || inventory<=0) break;
      }
    }
    return {key,have};
  });
  const reply=await read(requests,chats,web);
  if (reply===null) return null;
  if (Buffer.byteLength(JSON.stringify(reply))>2*1024*1024) throw Error('invalid delta size');
  return patches.parse(reply).map(({key,rev,body,same,hidden,total},i)=>{
    if (key!==keys[i]) throw Error('invalid delta order');
    if (Object.keys(body).length+same.length+hidden.length!==total) throw Error('incomplete field inventory');
    const values=retained.get(key)!;
    for (const name of same) {
      if (!Object.hasOwn(values,name) || Object.hasOwn(body,name)) throw Error('invalid reused field');
      body[name]=values[name];
    }
    const keep=new Set<string>();
    for (const name of hidden) {
      if (!body.meta || keep.has(name) || Object.hasOwn(body,name)) throw Error('invalid hidden field');
      if (!web && name.startsWith('version:') && JSON.parse(body.meta).kind==='web') body[name]=WEB_LIVE_ARCHIVE;
      else if (chats || name==='chat' || !conversationField(name)) throw Error('invalid hidden scope');
      keep.add(name);
    }
    return {key,rev,body,keep};
  });
}

function sendable(key:string, parts:Parts) {
  try { validateParts(key,parts); }
  catch { return false; }
  // The server limits body::text, including JSON escapes and the spaces
  // PostgreSQL inserts after each colon and comma in this flat object.
  const spaces = Math.max(0,2*Object.keys(parts).length-1);
  return Buffer.byteLength(JSON.stringify(parts))+spaces <= 32*1024*1024;
}

export interface Files {
  prepare(key: string, parts: Parts): Promise<void>;
  receive(parts: Parts): Promise<void>;
  recheck?(key:string, parts:Parts): Promise<void>;
}

export function replica(store: Store, busy:(key:string)=>boolean=()=>false) {
  const { db } = store;
  const web=webRoutes(store);
  // Keep the outbox entry. A later edit increments generation automatically,
  // making the new snapshot eligible even if an older push failed in flight.
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS sync_deferred(key TEXT PRIMARY KEY,until_s INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS sync_blocked (
    key TEXT PRIMARY KEY REFERENCES sync_outbox(key) ON DELETE CASCADE, generation INTEGER NOT NULL
  );`);
  const outbox = `FROM sync_outbox o LEFT JOIN sync_blocked b ON b.key=o.key AND b.generation=o.generation
    WHERE o.key NOT IN (SELECT key FROM sync_conflicts)
      AND NOT EXISTS (SELECT 1 FROM sync_conflicts c WHERE c.related=o.key)`;
  const pending = () => Number(db.prepare(`SELECT count(*) AS n ${outbox} AND b.key IS NULL`).get()!.n);
  const eligible=db.prepare(`SELECT 1 ${outbox} AND b.key IS NULL
    AND (? OR o.key NOT LIKE 'page:%')
    AND o.key NOT IN (SELECT key FROM sync_deferred WHERE until_s>unixepoch()) LIMIT 1`);
  const due = (includeProgress=true) => !!eligible.get(Number(includeProgress));
  const blocked = () => Number(db.prepare(`SELECT count(*) AS n ${outbox} AND b.key IS NOT NULL`).get()!.n);
  const blockedTitles = () => db.prepare(`SELECT CASE WHEN o.key='collections' THEN NULL
      ELSE coalesce((SELECT substr(title,1,100) FROM sources WHERE id=
        CASE WHEN o.key LIKE 'page:%' THEN substr(o.key,6) ELSE o.key END),'') END AS title
    ${outbox} AND b.key IS NOT NULL ORDER BY o.rowid LIMIT 3`).all()
    .map(row=>row.title===null ? null : String(row.title));
  const block = db.prepare(`INSERT OR REPLACE INTO sync_blocked
    SELECT key,generation FROM sync_outbox WHERE key=? AND generation=?`);
  const known = db.prepare('SELECT rev FROM sync_base WHERE key=?');
  // Recheck deferred joins once the reader has finished writing. On restart,
  // try stored matches once. Genuine disagreements still require a choice.
  const retryJoins=new Set(db.prepare('SELECT key FROM sync_conflicts WHERE related IS NOT NULL')
    .all().map(row=>String(row.key)));
  let legacyReads = false, legacyDelta = false, firstPull = true;
  const state = () => db.prepare('SELECT * FROM sync_state').get()!;
  const base = (key: string) => {
    const row = db.prepare('SELECT rev,hashes FROM sync_base WHERE key=?').get(key);
    return { rev: Number(row?.rev ?? 0), hashes: JSON.parse(String(row?.hashes ?? '{}')) as Parts };
  };
  const setBase = (key: string, rev: number, hashes: Parts, keep?:Set<string>) => {
    db.prepare('INSERT OR REPLACE INTO sync_base VALUES(?,?,?)').run(key,rev,JSON.stringify(hashes));
    db.prepare('DELETE FROM sync_blocked WHERE key=?').run(key);
    if (keep?.size) db.prepare('INSERT OR REPLACE INTO sync_omitted VALUES(?,?)').run(key,JSON.stringify([...keep]));
    else if (keep || !hashes.meta) db.prepare('DELETE FROM sync_omitted WHERE key=?').run(key);
    if (!hashes.meta) db.prepare('DELETE FROM sync_chat_previous WHERE key=?').run(key);
  };
  function project(key:string,remote:Remote):Remote {
    const options=state();
    validateParts(key,remote.body);
    // A full replay releases any fields protected by the previous projection.
    // An omitted keep argument is reserved for acknowledgements of local edits.
    if (options.include_chats && options.include_web) return {...remote,keep:new Set<string>()};
    const keep=new Set(remote.keep);
    return {rev:remote.rev,body:projectedParts(remote.body,!!options.include_chats,!!options.include_web,keep),keep};
  }
  const dirty = (key: string) => db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(key)?.generation;
  const queue = (key: string) => db.prepare('INSERT OR IGNORE INTO sync_outbox VALUES(?,1)').run(key);
  const clear = (key: string) => db.prepare('DELETE FROM sync_outbox WHERE key=?').run(key);

  function enable(account: string, files: boolean, includeChats?:boolean, includeWeb?:boolean) {
    const old = state();
    if (old.account && old.account !== account) throw new HttpError(409,'此资料库已绑定其他账号');
    const chats=includeChats ?? !!old.include_chats;
    const web=includeWeb ?? !!old.include_web;
    const chatChanged=!!old.account && chats!==!!old.include_chats;
    transaction(db, () => {
      db.prepare('UPDATE sync_state SET account=?,enabled=1,files=?,include_chats=?,include_web=?').run(account,Number(files),Number(chats),Number(web));
      if (chatChanged) {
        if (chats) {
          // Restore only previously shared chat fingerprints, never contents.
          // This distinguishes an offline edit from a deletion on another device.
          const update=db.prepare('UPDATE sync_base SET hashes=? WHERE key=?');
          for (const row of db.prepare('SELECT * FROM sync_chat_previous').iterate()) {
            const current=base(String(row.key)).hashes;
            if (!current.meta) continue;
            const previous=JSON.parse(String(row.hashes)) as Parts;
            for (const name of Object.keys(previous)) {
              if (conversationField(name) || !Object.hasOwn(current,name)) current[name]=previous[name];
            }
            update.run(JSON.stringify(current),row.key);
          }
          db.exec('DELETE FROM sync_chat_previous; DELETE FROM sync_omitted');
        } else {
          // Save only the fingerprints actually shared while this device
          // participated in chat sync. Remote-only keys are not a merge base.
          const save=db.prepare('INSERT OR REPLACE INTO sync_chat_previous VALUES(?,?)');
          const anchors=db.prepare(`SELECT id,versionId FROM annotations
            WHERE source_id=? AND json_extract(anchor,'$.chat') IS NOT NULL`);
          for (const row of db.prepare("SELECT key,hashes FROM sync_base WHERE json_type(hashes,'$.meta')='text'").iterate()) {
            const hashes=JSON.parse(String(row.hashes)) as Parts;
            const hidden:Parts=Object.create(null);
            for (const name of Object.keys(hashes)) if (conversationField(name)) hidden[name]=hashes[name];
            for (const anchor of anchors.iterate(row.key)) {
              for (const name of ['annotations:'+anchor.id,'version:'+anchor.versionId]) {
                if (hashes[name]) hidden[name]=hashes[name];
              }
            }
            save.run(row.key,JSON.stringify(hidden));
          }
        }
      }
      if (chatChanged || old.account && web!==!!old.include_web) {
        // Replay each current snapshot through the new projection before any
        // push. Retain fingerprints for the three-way merge and unsent edits.
        db.exec(`UPDATE sync_state SET cursor=0;
          UPDATE sync_web_copies SET rev=0;
          UPDATE sync_base SET rev=0 WHERE key<>'collections' AND key NOT LIKE 'page:%' AND hashes<>'{}';
          DELETE FROM sync_conflicts WHERE key<>'collections' AND key NOT LIKE 'page:%';
          DELETE FROM sync_blocked;
          INSERT INTO sync_outbox SELECT id,1 FROM sources WHERE deleted_at IS NULL AND is_zotero=0
            ON CONFLICT(key) DO UPDATE SET generation=generation+1;`);
      }
      if (files) db.exec('UPDATE sync_file_budget SET blocked=0 WHERE blocked IN (2,3)');
      if (!old.account || (!old.files && files)) {
        db.exec(`INSERT OR IGNORE INTO sync_outbox SELECT id,1 FROM sources WHERE deleted_at IS NULL AND is_zotero=0;
          INSERT OR IGNORE INTO sync_outbox SELECT 'page:' || p.source_id,1 FROM reading_progress p
          JOIN sources s ON s.id=p.source_id WHERE s.deleted_at IS NULL AND s.is_zotero=0;`);
        queue('collections');
      }
    });
  }

  function install(key: string, remote: Remote, next: Parts) {
    if (!next.meta && key!=='collections' && !key.startsWith('page:') && busy(key)) throw new HttpError(409,'请先结束正在进行的编辑或导出');
    applyRemote(store, key, next, () => {
      const hashes = fingerprints(remote.body);
      setBase(key,remote.rev,hashes,remote.keep);
      db.prepare('DELETE FROM sync_conflicts WHERE key=?').run(key);
      // Reading an unchanged legacy tree must not force an upgrade on the
      // other devices. Keep the original hashes until an actual tree edit.
      const legacy=key==='collections' && Object.keys(hashes).some(k=>k.startsWith('collection:'));
      const { patch,remove } = delta(next,legacy ? fingerprints(legacyFields(hashes)) : hashes);
      if (remove.length || Object.keys(patch).length) queue(key);
      else clear(key);
    });
  }

  function duplicate(key:string,local:string,remote:Remote,prefer?:'local'|'cloud') {
    if (busy(local) || db.prepare('SELECT 1 FROM sync_conflicts WHERE key=?').get(local)) {
      retryJoins.add('web:'+key);
      throw Error('source busy');
    }
    if (store.library.isZotero(local)) throw Error('local attachment');
    const current=snapshot(store,local);
    const match=web.match(remote.body);
    const old=web.remoteKey(local);
    const prior=base(local);
    if (!current.meta && prefer==='cloud' && !match && remote.body.meta && JSON.parse(remote.body.meta).kind==='web') {
      // The local capture was purged during review. An explicit restore may
      // re-create it, but cannot turn that purge into a delete of the other ID.
      const restored=translate(remote.body,new Map(),key,local);
      applyRemote(store,local,restored,()=>{
        if (old===key || !prior.hashes.meta) {
          db.prepare('DELETE FROM sync_web_copies WHERE remote_id=?').run(key);
          web.save(key,local,new Map());
          setBase(local,remote.rev,fingerprints(restored),remote.keep);
          clear(local);
        } else {
          web.remember(key,local,remote.rev,fingerprints(restored));
          queue(local);
        }
        db.prepare('DELETE FROM sync_conflicts WHERE key=?').run('web:'+key);
      });
      return;
    }
    if (!current.meta || match!==local) throw Error('source changed');
    const shadow=web.copy.get(key);
    const previous=JSON.parse(String(shadow?.hashes??'{}')) as Parts;
    const {result,ids,remote:normalized}=joinWeb(current,remote.body,previous,key,local,prefer);
    // Prefer an existing cloud ID to an unsent capture. For old libraries with
    // both IDs already published, converge independently of feed order. Keep
    // the other ID intact and watch for further changes, never send a purge.
    const primary=!shadow && (!prior.hashes.meta || key<=old);
    const keep=new Set([...remote.keep??[]].map(name=>translateName(name,ids)));
    const acknowledge=(after:Parts)=>{
      if (primary) {
        if (prior.hashes.meta && old!==key) web.remember(old,local,prior.rev,prior.hashes);
        web.save(key,local,ids);
        setBase(local,remote.rev,fingerprints(normalized),keep);
      } else web.remember(key,local,remote.rev,fingerprints(normalized));
      const diff=delta(after,base(local).hashes);
      if (diff.remove.length || Object.keys(diff.patch).length) queue(local);
      db.prepare('DELETE FROM sync_conflicts WHERE key=? OR (key=? AND related IS NULL AND key<>?)')
        .run('web:'+key,key,local);
    };
    // A redundant link only needs routing metadata. Do not move it to the
    // top of Recents or rewrite the archive, note and search indexes.
    const names=Object.keys(result);
    if (names.length===Object.keys(current).length && names.every(name=>result[name]===current[name])) {
      transaction(db,()=>acknowledge(current));
    } else applyRemote(store,local,result,()=>acknowledge(snapshot(store,local)));
  }

  function conflict(key:string,rev:number,remote?:Remote,related?:string) {
    db.prepare('INSERT OR REPLACE INTO sync_conflicts(key,rev,remote,omitted,related) VALUES(?,?,?,?,?)')
      .run(key,rev,remote ? JSON.stringify(remote.body) : unsupportedDocument,remote?.keep ? JSON.stringify([...remote.keep]) : null,related??null);
  }

  function seen(key:string) {
    const copy=web.copy.get(key);
    if (copy) return Number(copy.rev);
    // A late acknowledgement for a previously unsent capture can arrive
    // after routing has changed. Never use the other document's revision.
    if (web.remoteKey(key)!==key) return 0;
    return Number(known.get(web.localKey(key))?.rev??0);
  }

  function reconcile(wire: string, raw: Remote) {
    const copy=web.copy.get(wire);
    const key=web.localKey(wire);
    const prior = base(key);
    if (seen(wire)>=raw.rev) return;
    let remote:Remote|undefined;
    const waiting=db.prepare('SELECT related FROM sync_conflicts WHERE key=?').get('web:'+wire);
    let related=copy ? String(copy.local_id) : waiting?.related ? String(waiting.related) :
      web.remoteKey(wire)!==wire ? wire : undefined;
    try {
      const projected=project(key,raw);
      if (projected.body!==raw.body) validateParts(key,projected.body);
      remote=projected;
      if (related && web.remoteKey(related)!==wire && !remote.body.meta) {
        // A tombstone for a folded copy never deletes the surviving document.
        const target=related;
        transaction(db,()=>{
          web.remember(wire,target,raw.rev,{});
          db.prepare('DELETE FROM sync_conflicts WHERE key=?').run('web:'+wire);
        });
        return;
      }
      const local = snapshot(store,key);
      if (related && web.remoteKey(related)===wire && !remote.body.meta) {
        db.prepare('DELETE FROM sync_conflicts WHERE key=?').run('web:'+wire);
        related=undefined;
      }
      if (!related && wire===key && !local.meta && !prior.hashes.meta && !dirty(key) && remote.body.meta) {
        related=web.match(remote.body);
      }
      if (related) {
        duplicate(wire,related,remote);
        return;
      }
      if (remote.body.meta) {
        const ids=web.mapping(wire);
        // Two link-only captures can reveal distinct archives on opt-in.
        // Leave both immutable version IDs intact for the review.
        for (const [from,to] of ids) {
          const a=local['version:'+to],b=remote.body['version:'+from];
          if (a!==undefined && b!==undefined && a!==WEB_LIVE_ARCHIVE && b!==WEB_LIVE_ARCHIVE && a!==b) {
            related=key;
            throw Error('review distinct offline archives');
          }
        }
        remote.body=translate(remote.body,ids,wire,key);
        if (remote.keep) remote.keep=new Set([...remote.keep].map(name=>translateName(name,ids)));
      }
      if (key!=='collections' && !key.startsWith('page:')) {
        if (local.meta && !remote.body.meta && (!prior.hashes.meta || hasPrivateContent(store,key)))
          throw Error('review deletion of local content');
        // A new cloud revision can change only fields excluded on this
        // device. A projected diff would miss those edits. Also covers the
        // first upload committing just before the connection died.
        if (!local.meta && remote.body.meta) {
          if (dirty(key)) throw Error('review deletion of a newer cloud revision');
          // A missing row alone is never a delete intent, even with an old base.
          install(key,remote,remote.body);
          return;
        }
      }
      const next = merge(key,local,remote.body,prior.hashes);
      if (next) {
        install(key,remote,next);
        return;
      }
    } catch { /* Keep invalid changes isolated so other sources can still sync. */ }
    // Keep only the selected fields and the names needed to protect hidden
    // dependencies. A failed projection must not persist the unfiltered body.
    conflict(related?'web:'+wire:key,raw.rev,remote,related);
  }

  function resolve(key: string, rev: number, generation: number, use: 'local' | 'cloud',sourceRev?:number) {
    const row = db.prepare('SELECT * FROM sync_conflicts WHERE key=? AND rev=?').get(key,rev);
    if (!row || Number(dirty(String(row.related??key)) ?? 0) !== generation) throw new HttpError(409,'内容已更改，请重新检查冲突');
    let remote:Remote = { rev,body: JSON.parse(String(row.remote)) as Parts };
    if (row.related) {
      if (sourceRev!==undefined && sourceRev!==base(String(row.related)).rev)
        throw new HttpError(409,'内容已更改，请重新检查冲突');
      try {
        const wire=z.uuid().parse(key.slice(4));
        validateParts(wire,remote.body);
        if (row.omitted===null) remote=project(wire,remote);
        else remote.keep=new Set<string>(JSON.parse(String(row.omitted)));
        duplicate(wire,String(row.related),remote,use);
        return;
      } catch { throw new HttpError(409,'无法安全同步同网址资料，请结束编辑后重新同步'); }
    }
    const local = snapshot(store,key);
    if (use === 'local' && !Object.keys(local).length && !dirty(key) && key!=='collections' && !key.startsWith('page:')) {
      // An import collision (e.g. same URL with different IDs) does not
      // authorize deleting a document this replica has never owned.
      throw new HttpError(409,'本机尚未导入这份资料，云端版本已保留。');
    }
    let combined:Parts|null=null;
    try {
      validateParts(key,remote.body);
      // Scope changes invalidate pending conflicts. Only legacy records still
      // contain an unprojected copy and need filtering here.
      if (row.omitted===null) remote=project(key,remote);
      else remote.keep=new Set<string>(JSON.parse(String(row.omitted)));
      // An explicit decision on deletion overrides the usual unchanged-side
      // shortcut, including when the first acknowledgement was lost.
      if (!!local.meta===!!remote.body.meta) combined = merge(key,local,remote.body,base(key).hashes,use);
    } catch { throw new HttpError(409,'云端数据格式异常，无法安全合并'); }
    if (use==='cloud' && !local.meta && !dirty(key)) {
      const related=web.match(remote.body);
      if (related) {
        try { duplicate(key,related,remote); }
        catch { throw new HttpError(409,'本机有同一网址的资料，请立即同步后核对差异。'); }
        return;
      }
    }
    if (use === 'cloud' || combined && (key==='collections' || local.meta && remote.body.meta)) {
      try { install(key,remote,combined ?? remote.body); }
      catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409,'无法应用此版本，请检查本机是否有相同网址或已关联的文件');
      }
    } else {
      transaction(db, () => {
        setBase(key,rev,fingerprints(remote.body),remote.keep);
        db.prepare('DELETE FROM sync_conflicts WHERE key=?').run(key);
        queue(key);
      });
    }
  }

  async function sync(rpc: Rpc, files?: Files, focus?:{key:string;rev?:number}, retryInvalid=false) {
    let cursor = Number(state().cursor);
    // A rejected revision is already behind the cursor. Only revisit conflicts
    // that predate this pull, never fetch a just-received bad document twice.
    const revisit=!focus && (firstPull || retryInvalid) ? db.prepare(`SELECT key,rev FROM sync_conflicts
      WHERE rev<=? AND (length(key)=36 OR related IS NOT NULL)`).all(cursor) : [];
    let received = false, fileFailure = false, quotaFailure = false;
    let rejectedBytes=Infinity, storageDenials=0;
    async function readFields(keys:string[]) {
      if (!rpc.readDelta || legacyDelta) return null;
      const options=state();
      const batch=await pullDelta(rpc.readDelta,keys,wire=>{
        const local=web.localKey(wire);
        if (web.remoteKey(local)!==wire || store.library.isZotero(local)) return;
        const {hashes}=base(local);
        if (!hashes.meta) return;
        try { return {parts:snapshot(store,local),hashes}; }
        catch { return; } // No local proof. Request the complete fields.
      },!!options.include_chats,!!options.include_web);
      if (batch===null) legacyDelta=true;
      return batch;
    }
    const receive = async (key:string,remote:Remote) => {
      if (store.library.isZotero(key)) return;
      reconcile(key,remote);
      received = true;
      if (files && seen(key) === remote.rev) {
        try { await files.receive(projectedParts(remote.body,!!state().include_chats,!!state().include_web)); }
        catch { queue(String(web.copy.get(key)?.local_id??web.localKey(key))); fileFailure=true; }
      }
    };
    // Hand off a single note without replaying other documents or advancing
    // the global cursor. The next regular pull still visits every revision.
    if (focus) {
      const {key,rev}=focus;
      db.prepare('DELETE FROM sync_deferred WHERE key=?').run(key);
      if (rev!==undefined) {
        if (Number(known.get(key)?.rev ?? 0)<rev) {
          const wire=web.remoteKey(key);
          const batch=await readFields([wire]);
          const remote=batch?.[0] ?? remoteDoc.parse(await rpc('read',{key:wire}));
          if (remote.rev<rev) throw Error('invalid note revision');
          await receive(wire,remote);
        }
        // Acquisition only needs a current, reconciled draft. Uploads stay
        // queued for regular sync or the explicit hand-off on finish.
        return {received,fileFailure,quotaFailure};
      }
    }
    while (!focus) {
      const page = changes.parse(await rpc('changes',{ cursor }));
      if (page.some(({rev},i)=>rev <= (i ? page[i-1].rev : cursor)) || new Set(page.map(r=>r.key)).size!==page.length) {
        throw Error('invalid cursor');
      }
      const needed = page.filter(({key,rev})=>seen(key)<rev && !store.library.isZotero(key));
      let index = 0;
      let bodies:(Remote & {key:string})[] = [];
      for (const { key,rev } of page) {
        if (needed[index]?.key===key) {
          let oversized=false;
          if (rpc.readDelta && !legacyDelta && !bodies.length &&
              needed.some((item,i)=>i>=index && item.key!=='collections' && !item.key.startsWith('page:'))) {
            const batch=await readFields(needed.slice(index).map(item=>item.key));
            if (batch) { bodies=batch; oversized=!batch.length; }
          }
          if (!oversized && !legacyReads && !bodies.length && needed.length-index>1) {
            const keys = needed.slice(index).map(item=>item.key);
            const reply = await rpc('read_many',{keys});
            // Only an explicitly missing RPC permits downgrading. Authentication
            // and transport failures stop here, before advancing this cursor.
            if (reply===null) legacyReads=true;
            else {
              bodies=documents.parse(reply);
              if (bodies.some((doc,i)=>doc.key!==keys[i]) || Buffer.byteLength(JSON.stringify(reply))>2*1024*1024) {
                throw Error('invalid document batch');
              }
            }
          }
          const remote = bodies.shift() ?? remoteDoc.parse(await rpc('read',{ key }));
          if (remote.rev < rev) throw Error('invalid revision');
          await receive(key,remote);
          index++;
        }
        // Advance only past this list item. Its current body may be newer.
        db.prepare('UPDATE sync_state SET cursor=?').run(rev);
        cursor = rev;
      }
      if (page.length < 64) break;
    }
    if (!focus) {
      const upgrading=firstPull;
      firstPull=false;
      for (const {key,rev} of revisit) {
        // A newer revision in the normal feed may already have fixed it.
        const row=db.prepare('SELECT * FROM sync_conflicts WHERE key=? AND rev=?').get(key,rev);
        if (!row) continue;
        const wire=row.related ? String(key).slice(4) : web.remoteKey(String(key));
        if (!z.uuid().safeParse(wire).success || seen(wire)>=Number(rev) || store.library.isZotero(web.localKey(wire))) continue;
        if (row.remote!==invalidDocument && row.remote!==unsupportedDocument) {
          // Older full-scope clients retained the body. Recheck it locally.
          const body=JSON.parse(String(row.remote)) as Parts;
          let valid=true;
          try { validateParts(wire,body); } catch { valid=false; }
          if (valid) {
            // Valid routed conflicts already carry translated IDs or have a join retry.
            if (upgrading && !row.related && wire===key && body.meta && !body.trash && Object.keys(body).some(k=>k.startsWith('turns:'))) {
              await receive(wire,{rev:Number(rev),body,keep:new Set(JSON.parse(String(row.omitted??'[]')))});
            }
            continue;
          }
          if (!retryInvalid) continue;
        }
        // An older client may have seen an unknown field (e.g. a second
        // attachment) and kept only a marker to avoid storing excluded data.
        // Use the current scope and the usual validation and merge path.
        const batch=await readFields([wire]);
        const remote=batch?.[0] ?? remoteDoc.parse(await rpc('read',{key:wire}));
        if (remote.rev<Number(rev)) throw Error('invalid revision');
        await receive(wire,remote);
      }
      for (const id of [...retryJoins]) {
        const row=db.prepare('SELECT * FROM sync_conflicts WHERE key=? AND related IS NOT NULL').get(id);
        if (row && busy(String(row.related))) continue;
        retryJoins.delete(id);
        if (!row || row.omitted===null) continue;
        try {
          const key=z.uuid().parse(id.slice(4));
          const body=JSON.parse(String(row.remote)) as Parts;
          validateParts(key,body);
          duplicate(key,String(row.related),{rev:Number(row.rev),body,keep:new Set(JSON.parse(String(row.omitted)))});
          received=true;
          if (files) await files.receive(body).catch(()=>{queue(String(row.related));fileFailure=true;});
        } catch { /* Keep both versions for explicit review. */ }
      }
      // v0.2.4 already advanced its cursor past failed unique-URL inserts.
      // Revisit those saved projections even when the feed is empty.
      const legacy=db.prepare(`SELECT c.* FROM sync_conflicts c WHERE c.related IS NULL AND length(c.key)=36
        AND NOT EXISTS (SELECT 1 FROM sources WHERE id=c.key)
        AND NOT EXISTS (SELECT 1 FROM sync_outbox WHERE key=c.key)
        AND NOT EXISTS (SELECT 1 FROM sync_base WHERE key=c.key)`).all();
      for (const row of legacy) {
        const key=String(row.key);
        try {
          const body=JSON.parse(String(row.remote)) as Parts;
          validateParts(key,body);
          const local=web.match(body);
          if (!local) continue;
          const raw={body,rev:Number(row.rev)};
          const remote=row.omitted===null ? project(key,raw) : {...raw,keep:new Set<string>(JSON.parse(String(row.omitted)))};
          try {
            duplicate(key,local,remote);
            if (files) await files.receive(remote.body).catch(()=>{queue(local);fileFailure=true;});
          }
          catch {
            transaction(db,()=>{
              conflict('web:'+key,raw.rev,remote,local);
              db.prepare('DELETE FROM sync_conflicts WHERE key=?').run(key);
            });
          }
          received=true;
        } catch { /* A malformed import must stay available for review. */ }
      }
    }
    const batch = focus
      ? db.prepare(`SELECT o.key ${outbox} AND b.key IS NULL AND o.key=?`).all(focus.key)
      : db.prepare(`SELECT o.key ${outbox} AND b.key IS NULL
        AND o.key NOT IN (SELECT key FROM sync_deferred WHERE until_s>unixepoch())
        ORDER BY o.key<>'collections', o.key LIKE 'page:%', o.rowid`).all();
    for (const row of batch) {
      const key = String(row.key);
      if (store.library.isZotero(key)) { clear(key); continue; }
      for (let attempt = 0; attempt < 3; attempt++) {
        const generation = Number(dirty(key));
        if (!generation) break;
        const { rev,hashes } = base(key);
        // After hitting a quota, still allow changes that can free space.
        if (!rev && storageDenials>=3) break;
        let local:Parts;
        try { local = snapshot(store,key); }
        catch (error) {
          if (!(error instanceof z.ZodError || error instanceof SyntaxError)) throw error;
          block.run(key,generation);
          break;
        }
        // Never backfill an already trashed source on first sign-in.
        if (!rev && local.trash) { clear(key); break; }
        if (!sendable(key,local)) { block.run(key,generation); break; }
        if (!rev && quotaFailure && Buffer.byteLength(JSON.stringify(local))>=rejectedBytes) break;
        let retryFile = false;
        if (files) {
          try { await files.prepare(key,local); }
          catch { fileFailure = retryFile = true; }
          if (store.library.isZotero(key) || generation!==dirty(key)) break;
        }
        const diff = delta(local,hashes);
        if (diff.remove.length) {
          // An omitted field or shared attachment is never a deletion. Only
          // an explicit purge of the entire source may clear those keys.
          const omitted=db.prepare('SELECT names FROM sync_omitted WHERE key=?').get(key);
          if (omitted) {
            const keep=new Set<string>(JSON.parse(String(omitted.names)));
            diff.remove=local.meta ? diff.remove.filter(name=>!keep.has(name)) : [...new Set([...diff.remove,...keep])];
          }
        }
        if (!diff.remove.length && !Object.keys(diff.patch).length) {
          if (!retryFile && generation === dirty(key)) clear(key);
          break;
        }
        let response:unknown;
        try { response = await rpc('push',{base:rev,...web.outbound(key,diff.patch,diff.remove)}); }
        catch (error) {
          if (!(error instanceof HttpError)) throw error;
          if (error.status===424) {
            // Only revalidate stale content-addressed caches when the server
            // explicitly rejects one. Never drop a manifest to force a push.
            if (files?.recheck && attempt===0 && generation===dirty(key)) {
              try {
                await files.recheck(key,local);
                if (generation===dirty(key)) continue;
                break;
              } catch { /* A missing local file must leave this item pending. */ }
            }
            fileFailure=true;
            db.prepare('INSERT OR REPLACE INTO sync_deferred VALUES(?,unixepoch()+300)').run(key);
            break;
          }
          if (error.status===507) {
            quotaFailure=true;
            storageDenials++;
            if (!rev) rejectedBytes=Math.min(rejectedBytes,Buffer.byteLength(JSON.stringify(local)));
          }
          else if (error.status===413 || error.status===422) block.run(key,generation);
          else throw error;
          break;
        }
        if (z.object({locked:z.literal(true)}).safeParse(response).success) {
          // Retain the generation and let unrelated notes continue syncing.
          db.prepare('INSERT OR REPLACE INTO sync_deferred VALUES(?,unixepoch()+60)').run(key);
          break;
        }
        const ack = z.object({ rev: revision, conflict:z.boolean().optional() }).parse(response);
        if (ack.conflict) {
          const remote = remoteDoc.parse(response);
          await receive(web.remoteKey(key),remote);
          if (db.prepare('SELECT 1 FROM sync_conflicts WHERE key=?').get(key)) break;
          continue;
        }
        transaction(db, () => {
          setBase(key,ack.rev,diff.hashes);
          // Never acknowledge a newer keystroke made while the request was in flight.
          if (!retryFile) db.prepare('DELETE FROM sync_outbox WHERE key=? AND generation=?').run(key,generation);
        });
        break;
      }
    }
    if (!focus) {
      db.exec('DELETE FROM sync_deferred WHERE until_s<=unixepoch()');
      db.prepare('UPDATE sync_state SET last_sync=?').run(Date.now());
    }
    return {received,fileFailure,quotaFailure};
  }
  function forgetDeletedAccount(account:string) {
    // A library can be signed in to a different, unbound account. Never
    // discard that library's sync history or reset its local traffic budget.
    if (state().account!==account) return;
    retryJoins.clear();
    transaction(db,()=>db.exec(`
      UPDATE sync_state SET account=NULL,enabled=0,files=0,include_chats=0,include_web=0,cursor=0,last_sync=NULL;
      DELETE FROM sync_base; DELETE FROM sync_conflicts; DELETE FROM sync_outbox;
      DELETE FROM sync_web_routes; DELETE FROM sync_web_copies; DELETE FROM sync_web_versions;
      DELETE FROM sync_omitted; DELETE FROM sync_chat_previous; DELETE FROM sync_deferred;
      DELETE FROM sync_deferred_pages; DELETE FROM sync_files; DELETE FROM sync_remote_asset_refs;
      DELETE FROM sync_pdfs;`));
  }
  return { state, enable, sync, resolve, pending, due, blocked, blockedTitles, forgetDeletedAccount,remoteKey:web.remoteKey };
}
