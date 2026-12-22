import { randomUUID } from 'node:crypto';
import type { Dispatcher } from 'undici';
import { HttpError } from '../store.ts';

type Resolver = (origin:string) => Promise<string|null>;

function proxyIPC(origin:string) {
  const id=randomUUID();
  return new Promise<string|null>(resolve=>{
    if (!process.send || !process.connected) return resolve(null);
    function finish(proxy:string|null) {
      clearTimeout(timer);
      process.off('message',reply);
      process.off('disconnect',disconnect);
      resolve(proxy);
    }
    function reply(message:unknown) {
      const result=message as {type:string;id:string;proxy:unknown};
      if (result?.type==='cloud-proxy-result' && result.id===id)
        finish(typeof result.proxy==='string' ? result.proxy : null);
    }
    const disconnect=()=>finish(null);
    const timer=setTimeout(disconnect,4000);
    process.on('message',reply);
    process.once('disconnect',disconnect);
    process.send({type:'cloud-proxy',origin,id},error=>{if (error) disconnect();});
  });
}

function selectedProxy(result:string|null) {
  // Only an explicit DIRECT permits a direct connection. Never bypass a
  // failing proxy by trying the remainder of a PAC list on our own.
  const first=result?.split(';',1)[0].trim();
  if (first==='DIRECT') return '';
  const match=/^(PROXY|HTTPS|SOCKS5)\s+(\[[\da-f:]+\]|[\w.-]+):(\d{1,5})$/i.exec(first ?? '');
  if (!match || !Number(match[3]) || Number(match[3])>65535)
    throw new HttpError(503,'无法解析系统代理');
  const scheme=match[1].toUpperCase()==='PROXY' ? 'http' : match[1].toLowerCase();
  return scheme+'://'+match[2]+':'+match[3];
}

// Node's --use-env-proxy captures the desktop's startup settings. Use a
// per-service dispatcher instead, without changing the global fetch routes.
export function desktopCloudTransport(resolve:Resolver=proxyIPC, send:typeof fetch=fetch) {
  const pools=new Map<string,{route:string;dispatcher:Dispatcher}>();
  const resolving=new Map<string,Promise<string>>();
  let closed=false;
  function routeFor(origin:string) {
    let pending=resolving.get(origin);
    if (!pending) {
      pending=resolve(origin).then(selectedProxy).finally(()=>resolving.delete(origin));
      resolving.set(origin,pending);
    }
    return pending;
  }
  const request:typeof fetch=async (input,init)=>{
    const url=new URL(input instanceof Request ? input.url : input);
    const signal=init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    if (closed) throw new DOMException('Closed','AbortError');
    const loopback=['127.0.0.1','[::1]','localhost'].includes(url.hostname);
    if (url.username || url.password || (url.protocol!=='https:' && !(loopback && url.protocol==='http:')))
      throw new HttpError(503,'云端服务需要 HTTPS');
    const secure={...init,redirect:'error',cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer'} as const;
    if (loopback && url.protocol==='http:') return send(input,secure);
    const [route,{Agent,ProxyAgent}]=await Promise.all([routeFor(url.origin),import('undici')]);
    signal?.throwIfAborted();
    if (closed) throw new DOMException('Closed','AbortError');
    let pool=pools.get(url.origin);
    if (pool?.route!==route) {
      const tls={rejectUnauthorized:true,minVersion:'TLSv1.2'} as const;
      const dispatcher=route ? new ProxyAgent({uri:route,requestTls:tls,proxyTls:tls}) : new Agent({connect:tls});
      // Retire only after outstanding requests (including downloads) drain.
      void pool?.dispatcher.close().catch(()=>{});
      pool={route,dispatcher};
      pools.set(url.origin,pool);
    }
    const options={...secure,dispatcher:pool.dispatcher};
    try {
      return await send(input,options);
    } catch (error) {
      if (!signal?.aborted && pools.get(url.origin)===pool) {
        pools.delete(url.origin);
        void pool.dispatcher.close().catch(()=>{});
      }
      throw error;
    }
  };
  return {
    request,
    async close() {
      closed=true;
      await Promise.allSettled([...pools.values()].map(pool=>pool.dispatcher.destroy()));
      pools.clear();
    },
  };
}
