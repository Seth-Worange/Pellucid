import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {test} from 'node:test';
import {PGlite} from '@electric-sql/pglite';
import {setupSyncDb} from './sync-db.mjs';
import worker,{FileBudget} from '../r2-worker.mjs';

const proof='a'.repeat(64);
const sha=value=>createHash('sha256').update(value).digest('hex');
const migration='20261222083124_pellucid_012_file_gc';

test('only newly purged, unreferenced attachments qualify after the grace period',async t=>{
  const db=new PGlite();
  t.after(()=>db.close());
  const {one,two,migrate,sync,call}=await setupSyncDb(db);
  for(const version of ['007_text_budget','008_note_leases','20261221040044_pellucid_009_account_controls',
    '20261221070946_pellucid_010_invite_codes','20261221071359_pellucid_011_owner_seat',migration,migration]) await migrate(version);
  for (const who of [one,two]) await sync(who,'register');
  const gc=(action,args={},token=proof,role='anon')=>call(one,
    'select public.pellucid_file_gc($1,$2,$3) as reply',[token,action,JSON.stringify(args)],role);
  const push=(who,key,base,patch,remove=[])=>sync(who,'push',{key,base,patch,remove});
  const age=()=>db.exec("update pellucid_private.file_gc set due=now()-interval '2 days'");
  const rows=async()=> (await db.query('select * from pellucid_private.file_gc')).rows;
  const a=randomUUID(),b=randomUUID(),c=randomUUID(),d=randomUUID(),image=sha('pic'),chunk=sha('pdf');
  const pic={meta:'{}',['image:'+image+'.png']:'1'};
  const all={...pic,pdf:JSON.stringify({chunks:[chunk,chunk],hash:sha('whole')})};
  const purge=(key,rev,body)=>push(one,key,rev,{},Object.keys(body));
  await purge(d,(await push(one,d,0,pic)).rev,pic);
  assert.equal((await rows()).length,0);
  await db.query('insert into pellucid_private.file_gc_config values(true,$1)',[sha(proof)]);
  await assert.rejects(gc('claim',{},'b'.repeat(64)),{code:'42501'});
  await assert.rejects(gc('claim',{},proof,'authenticated'),{code:'42501'});
  await assert.rejects(call(one,'select * from pellucid_private.file_gc',[]),{code:'42501'});
  const start=await push(one,a,0,all);
  const shared=await push(one,b,0,{...pic,trash:'yes'});
  await push(two,c,0,all);
  const trash=await push(one,a,start.rev,{trash:'yes'});
  assert.equal((await rows()).length,0);
  await purge(a,trash.rev,{...all,trash:'yes'});
  assert.equal((await rows()).length,2);
  assert.deepEqual(await gc('claim'),[]);
  await age();
  const [job,...more]=await gc('claim');
  assert.equal(job.key,chunk);
  assert.equal(job.owner,one.uid);
  assert.deepEqual(more,[]);
  assert.deepEqual(await gc('claim'),[]);
  await assert.rejects(push(one,c,0,all),{code:'PT409'});
  assert.equal(await gc('restored',job),false);
  await age();
  assert.deepEqual(await gc('claim'),[job]);
  assert.equal(await gc('finish',{...job,ticket:randomUUID()}),false);
  assert.equal(await gc('finish',job),true);
  await assert.rejects(push(one,c,0,all),{code:'PT409'});
  assert.equal(await gc('restored',{...job,ticket:randomUUID()}),false);
  assert.equal(await gc('restored',job),true);
  await purge(b,shared.rev,{...pic,trash:'yes'});
  assert.equal((await rows()).length,1);
  await push(one,c,0,all);
  assert.equal((await rows()).length,0);
});

test('scheduled cleanup retries both services, protects the budget and requires a fresh upload',async t=>{
  const owner=randomUUID(),device=randomUUID(),key=sha('pdf'),ticket=randomUUID(),job={owner,key,ticket};
  const map=new Map(),deletes=[];
  const kv={get:k=>structuredClone(map.get(k)),put:(k,v)=>map.set(k,structuredClone(v)),delete:k=>map.delete(k)};
  const storage={kv,transactionSync:f=>f()};
  let failure='delete',stage='deleting';
  const env={FILE_GC_TOKEN:proof,SUPABASE_URL:'https://test.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
    FILES:{delete:async path=>{deletes.push(path); if(failure==='delete') throw Error('offline');},
      put:async(path,body,opts)=>{assert.equal(path,owner+'/'+key);assert.equal(opts.sha256,sha(Buffer.from(body)));}},
    BUDGET:{getByName:()=>({fetch:(url,init)=>counter.fetch(new Request(url,init))})}};
  const counter=new FileBudget({storage},env);
  const budget=async args=>counter.fetch(new Request('https://budget.invalid/',{method:'POST',body:JSON.stringify(args)}));
  const collect=()=>worker.scheduled({},env);
  const request=method=>worker.fetch(new Request('https://test.invalid/'+key,{method,
    headers:{Authorization:'Bearer fake','X-Pellucid-Device':device,'content-length':'3'},body:method==='PUT'?'pdf':undefined}),env);
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(url.endsWith('pellucid_sync'))return Response.json({id:owner,limit:1000,files:true});
    assert.ok(url.endsWith('pellucid_file_gc'));
    assert.equal(init.redirect,'manual');
    assert.equal(init.headers.Authorization,undefined);
    const data=JSON.parse(init.body);
    assert.equal(data.proof,proof);
    if(data.action==='claim')return Response.json(stage==='deleting'?[job]:[]);
    assert.deepEqual(data.args,job);
    if(data.action==='finish'){
      if(failure==='finish')throw Error('ack failed');
      stage='missing';
    }else{
      assert.equal(data.action,'restored');
      assert.equal(stage,'missing');
      stage='active';
    }
    return Response.json(true);
  });
  await budget({op:'initialize'});
  const check=async keys=>{
    const body=JSON.stringify(keys);
    return worker.fetch(new Request('https://test.invalid/'+key,{method:'POST',body,
      headers:{Authorization:'Bearer fake','X-Pellucid-Device':device,'content-length':String(body.length)}}),env);
  };
  const calls=[];
  env.FILES.head=async path=>{calls.push(path);return path===owner+'/'+key?{}:null;};
  assert.equal((await check([key,key])).status,400);
  assert.deepEqual(await (await check([key,sha('other')])).json(),[true,false]);
  assert.deepEqual(calls,[owner+'/'+key,owner+'/'+sha('other')]);
  assert.equal(kv.get('totals').reads,2);
  assert.equal((await request('PUT')).status,204);
  await budget({op:'pause'});
  await collect();
  assert.equal(deletes.length,0);
  await budget({op:'resume'});
  await assert.rejects(collect(),/offline/);
  assert.equal(kv.get('stored:'+owner),3);
  failure='finish';
  await assert.rejects(collect(),/ack failed/);
  assert.equal(kv.get('stored:'+owner),0);
  failure='';
  await Promise.all([collect(),collect()]);
  assert.deepEqual(deletes,[owner+'/'+key,owner+'/'+key]);
  assert.equal(kv.get('totals').bytes,3);
  assert.equal(kv.get('owner:'+owner),3);
  assert.equal((await request('HEAD')).status,404);
  assert.deepEqual(await (await check([key,sha('other')])).json(),[false,false]);
  assert.equal(calls.length,3);
  assert.equal((await budget({op:'confirm',owner,key,size:3})).status,409);
  assert.equal((await request('PUT')).status,204);
  assert.equal(stage,'active');
  assert.equal(kv.get('stored:'+owner),3);
  assert.equal(kv.get('totals').bytes,6);
  assert.equal((await request('DELETE')).status,405);
});
