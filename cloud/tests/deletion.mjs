import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import worker,{FileBudget} from '../r2-worker.mjs';
import {limits} from '../r2-budget.mjs';

test('R2 sweep waits for durable confirmation, retries within budget and cannot touch another prefix',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-01T23:30:00Z')});
  const owner=randomUUID(),other=randomUUID(),device=randomUUID(),objects=new Set([owner+'/a',other+'/b']);
  const ledger=new Map([['profile:'+owner,{}],['profile:'+other,{}],['object:'+owner+':a',10]]);
  let alarm,receipt,mode='last',failList=true;
  const kv={get:k=>structuredClone(ledger.get(k)),put:(k,v)=>ledger.set(k,structuredClone(v)),delete:k=>ledger.delete(k)};
  const storage={kv,transactionSync:f=>f(),transaction:f=>f({...kv,getAlarm:()=>alarm,setAlarm:n=>{alarm=n;}}),
    setAlarm:n=>{alarm=n;},delete:keys=>keys.forEach(k=>ledger.delete(k)),
    list:({prefix,limit})=>new Map([...ledger].filter(([k])=>k.startsWith(prefix)).slice(0,limit))};
  const env={SUPABASE_URL:'https://test.supabase.co',SUPABASE_PUBLISHABLE_KEY:'sb_publishable_test',
    FILES:{list:async({prefix})=>{
      assert.equal(prefix,owner+'/');
      if (failList) throw new Error('retry');
      return {objects:[...objects].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false};
    },delete:async keys=>keys.forEach(k=>objects.delete(k))},
    BUDGET:{getByName:()=>({fetch:(url,init)=>counter.fetch(new Request(url,init))})}};
  const counter=new FileBudget({storage},env);
  const budget=async args=>counter.fetch(new Request('https://budget.invalid/',{method:'POST',body:JSON.stringify(args)}));
  await budget({op:'initialize'});
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    const data=JSON.parse(init.body);
    assert.equal(init.redirect,'manual');
    if (url.endsWith('/pellucid_deletion_committed')) {
      assert.equal(init.headers.Authorization,undefined);
      assert.equal(data.account_id,owner);
      return Response.json(data.ticket===receipt);
    }
    assert.equal(init.headers.Authorization,'Bearer fake');
    assert.equal(data.device_id,device);
    if (url.endsWith('/pellucid_sync')) return Response.json({id:owner,limit:100,files:false});
    assert.ok(url.endsWith('/pellucid_delete_account'));
    assert.ok(alarm>Date.now());
    assert.equal(data.ticket,ledger.get('purge:'+owner).ticket);
    if (mode==='last') return Response.json({message:'last administrator'},{status:409});
    if (mode==='offline') throw new Error('no commit');
    receipt=data.ticket;
    if (mode==='lost') throw new Error('lost response');
    return Response.json({deleted:owner});
  });
  const erase=async(extra={})=>{
    const body=JSON.stringify({confirmation:'DELETE account@example.org',...extra});
    return worker.fetch(new Request('https://test.invalid/account',{method:'DELETE',body,headers:{
      Authorization:'Bearer fake','X-Pellucid-Device':device,'Content-Type':'application/json','Content-Length':String(body.length),
    }}),env);
  };
  assert.equal((await erase({owner:other})).status,400);
  assert.equal((await erase()).status,409);
  assert.equal(ledger.has('purge:'+owner),false);
  mode='offline';
  assert.equal((await erase()).status,503);
  t.mock.timers.tick(900_000);
  await counter.alarm();
  assert.equal(ledger.has('profile:'+owner),true);
  mode='lost';
  assert.equal((await erase()).status,503);
  t.mock.timers.tick(130_000);
  await counter.alarm();
  assert.equal(ledger.has('profile:'+owner),false);
  assert.equal(ledger.has('purge:'+owner),true);
  assert.equal((await budget({op:'confirm',owner,size:1,key:'a'.repeat(64)})).status,410);
  assert.equal(ledger.get('totals').writes,1);
  failList=false;
  ledger.get('totals').writes=limits.writes;
  await counter.alarm();
  assert.equal(objects.size,2);
  t.mock.timers.tick(86400_000);
  await counter.alarm();
  assert.deepEqual([...objects],[other+'/b']);
  assert.equal(ledger.has('profile:'+other),true);
  assert.equal(ledger.has('object:'+owner+':a'),false);
  assert.equal(ledger.has('purge:'+owner),false);
});
