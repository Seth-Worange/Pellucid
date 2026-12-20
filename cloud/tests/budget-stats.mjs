import {test} from 'node:test';
import assert from 'node:assert/strict';
import {FileBudget,limits} from '../r2-budget.mjs';

const owner = '00000000-0000-0000-0000-000000000001';
const other = '00000000-0000-0000-0000-000000000002';

function fixture(t,now) {
  t.mock.timers.enable({apis:['Date'],now:Date.parse(now)});
  const ledger = new Map();
  const writes = new Map();
  const budget = new FileBudget({storage:{
    kv:{
      get:key=>structuredClone(ledger.get(key)),
      put(key,value) {
        ledger.set(key,structuredClone(value));
        writes.set(key,(writes.get(key)??0)+1);
      },
    },
    transactionSync:fn=>fn(),
  }});
  async function call(input,status=200) {
    const response = await budget.fetch(new Request('https://budget.invalid/',{
      method:'POST',body:JSON.stringify(input),
    }));
    if (Array.isArray(status)) assert.ok(status.includes(response.status));
    else assert.equal(response.status,status);
    return response.json();
  }
  return {ledger,writes,call,setDay:date=>t.mock.timers.setTime(Date.parse(date))};
}

test('archive actual UTC days and retain cumulative upload reservations',async t=>{
  const {call,writes,setDay} = fixture(t,'2026-05-01T23:59:59Z');
  assert.deepEqual(await call({op:'metrics'},503),{error:'uninitialized'});
  await call({op:'initialize'});
  await call({op:'reserve',owner,method:'PUT',size:20});
  await call({op:'reserve',owner,method:'GET'});
  await call({op:'reserve',owner,method:'HEAD'});
  const usage = {enabled:true,day:'2026-05-01',reads:2,writes:1,bytes:20,limits};
  assert.deepEqual(await call({op:'summary',owners:[owner]}),{
    usage,accounts:[{stored:0,reserved:20}],
  });
  const firstDay = {day:'2026-05-01',reads:2,writes:1,bytes:20};
  assert.deepEqual((await call({op:'metrics'})).days,[firstDay]);
  assert.deepEqual(await call({op:'usage'}),usage);
  assert.equal(writes.has('daily-history'),false);

  setDay('2026-05-03T00:00:00Z');
  const thirdDay = {day:'2026-05-03',reads:0,writes:0,bytes:20};
  assert.deepEqual((await call({op:'metrics'})).days,[firstDay,thirdDay]);
  const before = structuredClone(writes);
  assert.deepEqual((await call({op:'metrics'})).days,[firstDay,thirdDay]);
  assert.deepEqual(writes,before);
  await call({op:'reserve',owner,method:'PUT',size:30});

  setDay('2026-05-14T12:00:00Z');
  // Exactly thirteen prior UTC dates remain eligible, without synthetic dates.
  assert.deepEqual((await call({op:'metrics'})).days,[firstDay,
    {...thirdDay,writes:1,bytes:50},{day:'2026-05-14',reads:0,writes:0,bytes:50},
  ]);
  setDay('2026-05-15T00:00:00Z');
  // The first date has aged out. A read-only summary can perform the rollover.
  await call({op:'summary',owners:[]});
  assert.deepEqual((await call({op:'metrics'})).days,[
    {...thirdDay,writes:1,bytes:50},{day:'2026-05-14',reads:0,writes:0,bytes:50},
    {day:'2026-05-15',reads:0,writes:0,bytes:50},
  ]);
  setDay('2026-06-01T00:00:00Z');
  assert.deepEqual((await call({op:'metrics'})).days,[{day:'2026-06-01',reads:0,writes:0,bytes:50}]);
});

test('retain exactly fourteen dates when each day is observed',async t=>{
  const {call,setDay,ledger} = fixture(t,'2026-05-01');
  await call({op:'initialize'});
  for (let date=2;date<=20;date++) {
    setDay(`2026-05-${String(date).padStart(2,'0')}`);
    await call({op:'metrics'});
  }
  const {days} = await call({op:'metrics'});
  assert.equal(days.length,14);
  assert.equal(days[0].day,'2026-05-07');
  assert.equal(days.at(-1).day,'2026-05-20');
  assert.equal(ledger.get('daily-history').length,13);
});

test('rollover works with existing totals and preserves hard reservation limits',async t=>{
  const {call,ledger} = fixture(t,'2026-05-02');
  ledger.set('totals',{enabled:true,day:'2026-05-01',reads:limits.reads,writes:limits.writes,bytes:limits.bytes-1});
  const answers = await Promise.all([owner,other].map(id=>call({op:'reserve',owner:id,method:'PUT',size:1},[200,507])));
  assert.equal(answers.filter(result=>result.reserved===true).length,1);
  assert.equal(answers.filter(result=>result.error==='storage').length,1);
  const stats = await call({op:'metrics'});
  assert.deepEqual(stats.days,[{day:'2026-05-01',reads:limits.reads,writes:limits.writes,bytes:limits.bytes-1},
    {day:'2026-05-02',reads:0,writes:1,bytes:limits.bytes}]);
  assert.deepEqual(stats.usage,{enabled:true,day:'2026-05-02',reads:0,writes:1,bytes:limits.bytes,limits});
  assert.equal(stats.rejections.storage,1);
  ledger.set('totals',{...ledger.get('totals'),day:'2026-05-03'});
  assert.deepEqual(await call({op:'reserve',owner,method:'GET'},503),{error:'invalid budget'});
  assert.deepEqual(await call({op:'metrics'},503),{error:'invalid budget'});
});

test('daily rejection tallies saturate and do not change usage',async t=>{
  const {call,ledger,writes,setDay} = fixture(t,'2026-05-01');
  await call({op:'initialize'});
  await call({op:'pause'});
  const paused = {op:'reserve',owner,method:'GET'};
  for (let i=0;i<105;i++) assert.deepEqual(await call(paused,507),{error:'paused'});
  assert.equal(writes.get('rejections'),100);
  await call({op:'resume'});
  ledger.set('totals',{...ledger.get('totals'),writes:limits.writes,reads:limits.reads});
  await call({op:'reserve',owner,method:'PUT',size:1},429);
  await call({op:'reserve',owner,method:'HEAD'},429);
  ledger.set('totals',{...ledger.get('totals'),writes:0});
  ledger.set('owner:'+owner,limits.ownerBytes);
  await call({op:'reserve',owner,method:'PUT',size:1},507);
  const stats = await call({op:'metrics'});
  assert.deepEqual(stats.rejections,{paused:100,reads:1,writes:1,storage:1,cap:100});
  assert.deepEqual(stats.days,[{day:'2026-05-01',reads:limits.reads,writes:0,bytes:0}]);
  assert.equal(writes.get('rejections'),103);

  setDay('2026-05-02');
  assert.deepEqual((await call({op:'metrics'})).rejections,{paused:0,reads:0,writes:0,storage:0,cap:100});
  assert.equal(writes.get('rejections'),103);
  await call({op:'reserve',owner,method:'PUT',size:1},507);
  assert.deepEqual((await call({op:'metrics'})).rejections,{paused:0,reads:0,writes:0,storage:1,cap:100});
  assert.equal(writes.get('rejections'),104);
});
