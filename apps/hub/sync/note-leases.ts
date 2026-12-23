import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { NoteAccess, NoteLeaseCommand, NoteLeaseReply } from '../../../shared/note-lease.ts';
import { HttpError, type Store } from '../store.ts';
import type { Rpc } from './replica.ts';
import { CloudOffline } from './session.ts';

const reply=z.discriminatedUnion('state',[
  z.object({state:z.literal('editing'),rev:z.int().nonnegative()}),
  z.object({state:z.enum(['busy','lost','limit'])}),
]);
type Entry={client:string;lease:string;session:string | undefined;until:number;offline:boolean};
type Options={
  managed:(key:string)=>boolean;
  session:()=>string|undefined;
  loginReady?:Promise<void>;
  restoringOffline?:()=>boolean;
  rpc:Rpc;
  transfer:(key:string,session:string,rev?:number)=>Promise<void>;
  now?:()=>number;
};

// PostgreSQL owns the 90 s lease. Use a shorter local deadline measured from
// before the round trip. Nothing here is persisted or restored after a restart.
export function noteLeases(store:Store,{managed,session,loginReady,restoringOffline,rpc,transfer,now=Date.now}:Options) {
  const leases=new Map<string,Entry>();
  const queue=new Map<string,Promise<unknown>>();
  const conflicted=store.db.prepare('SELECT 1 FROM sync_conflicts WHERE ? IN (key,related)');
  const pending=store.db.prepare('SELECT 1 FROM sync_outbox WHERE key=?');
  const base=store.db.prepare('SELECT rev FROM sync_base WHERE key=?');
  function serial<T>(key:string,work:()=>Promise<T>) {
    const next=(queue.get(key) ?? Promise.resolve()).then(work,work);
    queue.set(key,next);
    const done=()=>{ if (queue.get(key)===next) queue.delete(key); };
    void next.then(done,done);
    return next;
  }
  function current(key:string) {
    const entry=leases.get(key);
    const auth=session();
    if (entry && now()<entry.until && (entry.session ? entry.session===auth
      : entry.offline && (auth || restoringOffline?.()))) return entry;
    leases.delete(key);
  }
  async function release(key:string,entry:Entry) {
    if (leases.get(key)===entry) leases.delete(key);
    if (!entry.offline && session()===entry.session) {
      await rpc('note_lease',{key,action:'finish',lease:entry.lease}).catch(()=>{});
    }
  }
  async function start(key:string,client:string,renew:boolean):Promise<NoteAccess> {
    const auth=session();
    if (!auth && !restoringOffline?.()) return 'unavailable';
    if (conflicted.get(key)) return 'conflict';
    for (const [id,item] of leases) if (item.until<=now()) leases.delete(id);
    const previous=current(key);
    if (previous && previous.client!==client) return 'busy';
    if (renew && !previous) return 'lost';
    const entry=previous ?? {client,lease:randomUUID(),session:auth,until:0,offline:false};
    const until=now()+80_000;
    if (!auth) {
      leases.set(key,{...entry,offline:true,until});
      return 'offline';
    }
    entry.session=auth;
    const acquiring=!previous || previous.offline;
    let acquired=false;
    try {
      let response:unknown;
      try {
        response=await rpc('note_lease',{key,lease:entry.lease,action:acquiring?'start':'renew'});
      } catch (err) {
        // Only a transport failure can enter offline editing. HTTP errors,
        // invalid replies, rate limits and account changes must fail closed.
        if (auth!==session() || !managed(key) || !(err instanceof CloudOffline)) throw err;
        entry.offline=true;
        entry.until=now()+80_000;
        leases.set(key,entry);
        return 'offline';
      }
      const result=reply.parse(response);
      if (result.state!=='editing') {
        leases.delete(key);
        return result.state;
      }
      acquired=true;
      if (auth!==session() || !managed(key) || until<=now()) throw Error('stale lease');
      // Do not let an old open reader overwrite what the last editor saved.
      entry.offline=false;
      if (acquiring && result.rev!==Number(base.get(key)?.rev ?? 0)) {
        await transfer(key,auth,result.rev);
        if (conflicted.get(key) || result.rev>Number(base.get(key)?.rev ?? 0)) {
          await release(key,entry);
          return 'conflict';
        }
        store.source(key);
      }
      if (auth!==session() || !managed(key) || until<=now()+5000) throw Error('expired lease');
      entry.until=until;
      leases.set(key,entry);
      return 'editing';
    } catch {
      if (acquired) await release(key,entry);
      else leases.delete(key);
      return 'unavailable';
    }
  }
  async function finish(key:string,entry:Entry):Promise<NoteAccess> {
    try {
      if (entry.offline || !entry.session) return pending.get(key) ? 'pending':'ready';
      if (pending.get(key)) await transfer(key,entry.session);
      return pending.get(key) ? 'pending' : 'ready';
    } catch { return 'pending'; }
    finally { await release(key,entry); }
  }
  function command(key:string,{action,client}:NoteLeaseCommand):Promise<NoteLeaseReply> {
    return serial(key,async ():Promise<NoteLeaseReply>=>{
      if (!managed(key)) return {state:'local'};
      if (action==='status') return {state:conflicted.get(key) ? 'conflict' : 'ready'};
      // Stay in this note's queue so an early autosave cannot overtake login.
      if (action==='start' && !session() && loginReady) {
        await loginReady;
        if (!managed(key)) return {state:'local'};
      }
      if (action==='finish') {
        const entry=current(key);
        return {state:entry?.client===client ? await finish(key,entry) : 'ready'};
      }
      const state=await start(key,client,action==='renew');
      if (state!=='editing' && state!=='offline') return {state};
      const entry=current(key);
      if (!entry) return {state:'lost'};
      return {state,validFor:entry.until-now(),...(action==='start' && {note:store.noteVersion(key)})};
    });
  }
  function denied(state:NoteAccess) {
    return new HttpError(423,state==='busy' ? '另一台设备正在编辑这篇笔记'
      : state==='conflict' ? '请先在存储与同步中处理笔记冲突' : '无法确认笔记编辑权限，请联网后重新编辑');
  }
  // Existing editor saves carry a client id. One-shot writes (e.g. a chat
  // excerpt, AI proposal, rename) also require the device lease at commit time.
  function change<T>(key:string,write:()=>T,client?:string):Promise<T> {
    return serial(key,async ()=>{
      if (!managed(key)) return write();
      if (!session() && loginReady) await loginReady;
      if (!managed(key)) return write();
      if (conflicted.get(key)) throw denied('conflict');
      const active=current(key);
      if (active && (!client || active.client===client)) {
        if (active.offline && !active.session && session()) {
          const state=await start(key,active.client,true);
          if (state!=='editing' && state!=='offline') throw denied(state);
        }
        return write();
      }
      if (client) throw denied(active?'busy':'lost');
      const before=store.noteVersion(key).revision;
      const state=await start(key,randomUUID(),false);
      const entry=current(key);
      if ((state!=='editing' && state!=='offline') || !entry) throw denied(state);
      try {
        if (before!==store.noteVersion(key).revision) throw new HttpError(412,'笔记已更新，请重新查看');
        return write();
      } finally { await finish(key,entry); }
    });
  }
  async function releaseAll() {
    await Promise.allSettled([...leases].map(([key,entry])=>release(key,entry)));
  }
  return {command,change,releaseAll,editing:(key:string)=>!!current(key),clear:()=>leases.clear()};
}
