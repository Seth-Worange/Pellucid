import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from '../../apps/hub/store.ts';
import { replica, type Rpc } from '../../apps/hub/sync/replica.ts';

// Exercise the normal replica engine using only synthetic stores. No adapter
// may fetch an existing document or change keys other than the new test UUID.
export async function roundtrip(remote: Rpc, report: (stage:string)=>void) {
  const root=mkdtempSync(join(tmpdir(),'pellucid-roundtrip-'));
  const stores:Store[]=[];
  function client(name:string) {
    const store=openStore(join(root,name));
    stores.push(store);
    const sync=replica(store);
    sync.enable('test',false);
    return {store,sync};
  }
  try {
    const a=client('a'), b=client('b');
    const {id}=a.store.createNote('Pellucid sync test');
    const read=async()=>await remote('read',{key:id}) as {rev:number|null;body:Record<string,string>|null};
    const blank=await read();
    assert.equal(blank.rev,null);
    assert.equal(blank.body,null);
    let lastWrite=0;
    const scoped:Rpc=async(op,args)=>{
      if (op==='changes') {
        const rows=await remote('changes',args) as {key:string;rev:number}[];
        assert.ok(rows.length<64,'Use a small test account');
        return rows.filter(row=>row.key===id);
      }
      assert.equal(args.key,id);
      if (op==='read') return read();
      assert.equal(op,'push');
      const ack=await remote(op,args) as {rev:number;conflict?:boolean};
      if (!ack.conflict) lastWrite=ack.rev;
      return ack;
    };
    const save=(store:Store,body:string)=>{
      assert.ok(store.saveNote(id,body,store.noteVersion(id).revision).saved);
    };
    try {
      save(a.store,'测试 · initial');
      await a.sync.sync(scoped);
      await b.sync.sync(scoped);
      assert.equal(b.store.noteVersion(id).body,'测试 · initial');
      report('forward');
      save(b.store,'from B');
      await b.sync.sync(scoped);
      await a.sync.sync(scoped);
      assert.equal(a.store.noteVersion(id).body,'from B');
      report('reverse');
      save(a.store,'offline A');
      save(b.store,'offline B');
      await a.sync.sync(scoped);
      await b.sync.sync(scoped);
      const conflict=b.store.db.prepare('SELECT rev FROM sync_conflicts WHERE key=?').get(id);
      const dirty=b.store.db.prepare('SELECT generation FROM sync_outbox WHERE key=?').get(id);
      assert.ok(conflict && dirty);
      assert.equal(b.store.noteVersion(id).body,'offline B');
      assert.equal((await read()).body?.note,'offline A');
      report('conflict');
      b.sync.resolve(id,Number(conflict.rev),Number(dirty.generation),'local');
      await b.sync.sync(scoped);
      await a.sync.sync(scoped);
      assert.equal(a.store.noteVersion(id).body,'offline B');
      const rev=lastWrite;
      await b.sync.sync(scoped);
      assert.equal(lastWrite,rev);
      report('resolve');
    } finally {
      const row=await read();
      if (row.rev!==null && row.body) {
        assert.equal(row.rev,lastWrite,'Do not clean up an unfamiliar revision');
        const removed=await remote('push',{key:id,base:row.rev,patch:{},remove:Object.keys(row.body)}) as {conflict?:boolean};
        assert.ok(!removed.conflict);
        assert.deepEqual((await read()).body,{});
        report('cleared');
      }
    }
  } finally {
    for (const store of stores) store.db.close();
    rmSync(root,{recursive:true,force:true});
  }
}
