import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { desktopCloudTransport } from './sync/transport.ts';

test('remote requests require TLS, never follow redirects and do not reuse browser state',async t=>{
  let calls=0;
  const transport=desktopCloudTransport(async()=>'DIRECT',async(_,init)=>{
    calls++;
    assert.equal(init?.cache,'no-store');
    assert.equal(init?.redirect,'error');
    assert.equal(init?.credentials,'omit');
    assert.equal(init?.referrerPolicy,'no-referrer');
    return new Response();
  });
  t.after(()=>transport.close());
  for (const target of ['http://service.invalid','https://name@service.invalid','http://localhost.invalid'])
    await assert.rejects(transport.request(target),{status:503});
  await transport.request('https://service.invalid',{redirect:'follow',credentials:'include'});
  assert.equal(calls,1);
});

test('cloud requests follow proxy changes without reusing a stale route or sending credentials in CONNECT', async t=>{
  const tunnels:{name:string;target?:string;credentials:boolean}[]=[];
  const servers=await Promise.all(['first','second'].map(async name=>{
    const server=createServer();
    server.on('connect',(req,socket)=>{
      tunnels.push({name,target:req.url,credentials:'authorization' in req.headers || 'apikey' in req.headers});
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>server.close());
    const address=server.address();
    assert.ok(address && typeof address==='object');
    return 'PROXY 127.0.0.1:'+address.port+'; DIRECT';
  }));
  const transport=desktopCloudTransport(async origin=>{
    assert.equal(origin,'https://account.invalid');
    return servers.shift() ?? null;
  });
  t.after(()=>transport.close());
  const send=()=>transport.request('https://account.invalid/auth/v1/user?private=1',{
    headers:{authorization:'Bearer test',apikey:'key'},redirect:'error',signal:AbortSignal.timeout(4000),
  });
  await assert.rejects(send(),TypeError);
  await assert.rejects(send(),TypeError);
  await assert.rejects(send(),{status:503});
  assert.deepEqual(tunnels,['first','second'].map(name=>({name,target:'account.invalid:443',credentials:false})));
});

test('coalesce only concurrent lookups per origin, reuse pools and retire them on route changes',async t=>{
  let proxy:string|null='PROXY 127.0.0.1:7890';
  const lookups:string[]=[];
  const agents:unknown[]=[];
  const transport=desktopCloudTransport(async origin=>{
    lookups.push(origin);
    return proxy;
  },async (_,init)=>{
    agents.push((init as RequestInit & {dispatcher?:unknown}).dispatcher);
    return new Response(null,{status:204});
  });
  t.after(()=>transport.close());
  const read=()=>transport.request('https://a.invalid/one');
  await Promise.all([read(),read(),transport.request('https://b.invalid/two')]);
  assert.deepEqual(lookups,['https://a.invalid','https://b.invalid']);
  assert.equal(new Set(agents).size,2);
  await read();
  const first=agents.at(-1);
  assert.ok(first);
  assert.ok(agents.slice(0,3).includes(first));
  proxy='DIRECT';
  await read();
  assert.ok(agents.at(-1));
  assert.notEqual(first,agents.at(-1));
  proxy='HTTPS proxy.invalid:443';
  await read();
  assert.notEqual(agents.at(-2),agents.at(-1));
  proxy='INVALID; DIRECT';
  await assert.rejects(read(),{status:503});
  const before=lookups.length;
  await transport.request('http://127.0.0.1:8080/account',{redirect:'error'});
  assert.equal(lookups.length,before);
  assert.equal(agents.at(-1),undefined);
  assert.equal(agents.length,7);
});

test('cancellation during a proxy lookup cannot send a delayed request',async t=>{
  const pending=Promise.withResolvers<string>();
  let sends=0;
  const transport=desktopCloudTransport(()=>pending.promise,async()=>{ sends++;return new Response(); });
  t.after(()=>transport.close());
  const controller=new AbortController();
  const result=transport.request('https://service.invalid',{signal:controller.signal});
  controller.abort();
  pending.resolve('DIRECT');
  await assert.rejects(result,{name:'AbortError'});
  assert.equal(sends,0);
});
