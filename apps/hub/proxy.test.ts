import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fetchViaHttpProxy } from './ai.ts';
import { normalizeProxyStr } from './proxy.ts';

test('system proxy parsing keeps the protocol and ignores malformed or unsupported entries',()=>{
  assert.equal(normalizeProxyStr('http=foo:8080; https=https://bar:8443;socks=localhost:1080'),'https://bar:8443/');
  assert.equal(normalizeProxyStr('127.0.0.1:8888'),'http://127.0.0.1:8888/');
  for (const value of ['socks=localhost:1080','socks5://localhost:1080','http://:invalid','http://foo:99999','']) {
    assert.equal(normalizeProxyStr(value),'');
  }
});

test('public fetch sends only the checked address to the proxy and preserves HTTP Host',async t=>{
  const requests:string[]=[];
  const proxy=createServer((request,response)=>{
    requests.push([request.url,request.headers.host].join(' '));
    response.end('ok');
  });
  proxy.on('connect',(request,socket)=>{
    requests.push(request.url!);
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>{proxy.close();proxy.closeAllConnections();});
  const address=proxy.address();
  assert.ok(address && typeof address!=='string');
  const local=new URL('http://127.0.0.1:'+address.port);
  const init={signal:AbortSignal.timeout(3000)};
  const result=await fetchViaHttpProxy(new URL('http://example.org/test?q=x#fragment'),local,init,'192.0.2.5');
  assert.equal(await result.text(),'ok');
  await assert.rejects(fetchViaHttpProxy(new URL('https://example.org/'),local,init,'2001:db8::1'),/CONNECT failed/);
  assert.deepEqual(requests,['http://192.0.2.5/test?q=x example.org','[2001:db8::1]:443']);
});
