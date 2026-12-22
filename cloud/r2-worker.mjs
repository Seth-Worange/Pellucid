import {maxChunk} from './r2-budget.mjs';
import {profileBodyLimit,validProfile} from '../shared/account.ts';
export {FileBudget} from './r2-budget.mjs';

const deny = status => new Response(null,{status,headers:{'Cache-Control':'no-store'}});
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
async function budget(env,input) {
  const counter = env.BUDGET.getByName('pellucid-files-v1');
  return counter.fetch('https://budget.invalid/',{method:'POST',body:JSON.stringify(input)});
}

async function reserve(env,owner,method,size=0,limit,key) {
  try {
    const reservation = await budget(env,{op:'reserve',owner,method,size,limit,key});
    if (!reservation.ok) return deny([404,429,507].includes(reservation.status) ? reservation.status : 503);
    const result=await reservation.json();
    if (result.reserved !== true) return deny(503);
    if (result.ticket) return {ticket:result.ticket};
  } catch { return deny(503); }
}

// Persist a cleanup job BEFORE committing the Auth deletion. The alarm
// checks the transaction receipt even if the HTTP response is lost.
async function deleteAccount(env,request,auth,device,owner) {
  const size=Number(request.headers.get('content-length'));
  if (!Number.isSafeInteger(size) || size<1 || size>1024 || request.headers.has('content-encoding') ||
      request.headers.get('content-type')!=='application/json') return deny(400);
  const body=await request.json().catch(()=>null);
  if (typeof body?.confirmation!=='string' || !body.confirmation.startsWith('DELETE ') ||
      Object.keys(body).length!==1) return deny(400);
  const ticket=crypto.randomUUID();
  const ready=await budget(env,{op:'prepareDeletion',owner,ticket});
  if (!ready.ok) return deny(ready.status===429?429:503);
  const response=await fetch(env.SUPABASE_URL+'/rest/v1/rpc/pellucid_delete_account',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
    headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,Authorization:auth,'Content-Type':'application/json'},
    body:JSON.stringify({device_id:device,confirmation:body.confirmation,ticket}),
  });
  if (response.status!==200) {
    const reason=(await response.json().catch(()=>null))?.message;
    if (response.status>=400 && response.status<500) {
      await budget(env,{op:'cancelDeletion',owner,ticket});
      if (reason==='last administrator') return deny(409);
      if (reason==='recent sign in required') return deny(403);
      if (response.status===401 || reason==='device revoked') return deny(401);
      if (reason==='confirmation mismatch') return deny(400);
    }
    return deny(503);
  }
  if ((await response.json())?.deleted!==owner) return deny(503);
  return Response.json({deleted:owner},{headers:{'Cache-Control':'no-store'}});
}

// The database verifies the session and returns the exact page of owners. The
// browser cannot request arbitrary ledger keys, profiles or bucket listings.
async function admin(env,auth,device,request) {
  const size=Number(request.headers.get('content-length'));
  if (request.method!=='POST' || request.headers.get('content-type')!=='application/json' ||
      request.headers.has('content-encoding') || !Number.isSafeInteger(size) || size<1 || size>2048) return deny(400);
  const args=await request.json().catch(()=>null);
  if (!['open','overview','list','member','policy','audit','devices','revoke','invites','invite','revokeInvite','createCode','revokeCode'].includes(args?.action)) return deny(400);
  const open=args.action==='open';
  const res=await fetch(env.SUPABASE_URL+'/rest/v1/rpc/'+(open?'pellucid_admin_console':'pellucid_admin'),{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
    headers:{apikey:env.SUPABASE_PUBLISHABLE_KEY,Authorization:auth,'Content-Type':'application/json'},
    body:JSON.stringify(open?{device_id:device}:{device_id:device,args}),
  });
  if (res.status===422 && args.action==='invite') return deny(422);
  if (res.status!==200) return deny([400,401,403,409,429].includes(res.status)?res.status:503);
  const result=await res.json();
  if (args.action==='overview') {
    const metrics=await budget(env,{op:'metrics'});
    if(!metrics.ok) return deny(503);
    result.metrics=await metrics.json();
  }
  if (args.action==='list') {
    const owners=result.users.map(row=>row.id);
    const counters=await budget(env,{op:'summary',owners});
    if (!counters.ok) return deny(503);
    const {usage,accounts}=await counters.json();
    result.usage=usage;
    result.users=result.users.map((row,i)=>({...row,...accounts[i]}));
  }
  return Response.json(result,{headers:{'Cache-Control':'no-store'}});
}

async function consolePage(env,request,key) {
  if (!['GET','HEAD'].includes(request.method)) return deny(405);
  const project=env.SUPABASE_URL;
  if (typeof project!=='string' || !/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(project)) return deny(503);
  if (key==='console/config') {
    // Never fall back to a legacy JWT or a secret configured in the wrong slot.
    if(!/^sb_publishable_[a-zA-Z0-9_-]+$/.test(env.SUPABASE_PUBLISHABLE_KEY)) return deny(503);
    return Response.json({project,key:env.SUPABASE_PUBLISHABLE_KEY},{headers:{
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'
    }});
  }
  if (key==='console') return Response.redirect(new URL('/console/',request.url),302);
  if (!env.ASSETS || (key!=='console/' && !/^console\/assets\/[a-zA-Z0-9_.-]+$/.test(key))) return deny(404);
  const asset=await env.ASSETS.fetch(request);
  if (!asset.ok) return deny(404);
  const headers=new Headers(asset.headers);
  headers.set('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self' "+project+"; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  headers.set('Referrer-Policy','no-referrer');
  headers.set('X-Content-Type-Options','nosniff');
  headers.set('X-Frame-Options','DENY');
  headers.set('Cross-Origin-Opener-Policy','same-origin');
  headers.set('Cross-Origin-Resource-Policy','same-origin');
  headers.set('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  headers.set('Cache-Control',key==='console/'?'no-store':'public, max-age=31536000, immutable');
  return new Response(asset.body,{status:asset.status,headers});
}

// Only a digest of the operator token is deployed. The probe has no caller-
// supplied path or payload and goes through the same metering as real files.
async function manage(env,request,key,auth) {
  if (!/^Bearer [0-9a-f]{64}$/.test(auth ?? '')) return deny(403);
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(auth.slice(7)));
  const hex = Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
  if (hex !== env.OPERATOR_HASH) return deny(403);
  const op = key.slice(1);
  if (op === 'probe' && request.method === 'POST') {
    const owner = '00000000-0000-0000-0000-000000000000';
    const body = new TextEncoder().encode('Pellucid R2 test');
    const path = '_health/v1';
    const writeDenied = await reserve(env,owner,'PUT',body.length);
    if (writeDenied) return writeDenied;
    await env.FILES.put(path,body,{sha256:await crypto.subtle.digest('SHA-256',body),storageClass:'Standard'});
    const readDenied = await reserve(env,owner,'GET');
    if (readDenied) return readDenied;
    const result = await env.FILES.get(path);
    return Response.json({ok:!!result && await result.text() === 'Pellucid R2 test'});
  }
  if (op === 'usage' ? request.method !== 'GET' :
      !['initialize','pause','resume'].includes(op) || request.method !== 'POST') return deny(405);
  return budget(env,{op});
}

// The Supabase RPC verifies the user's JWT and the individual device session.
export default {
  async scheduled(_event,env) {
    if (env.FILE_GC_TOKEN && !(await budget(env,{op:'collect'})).ok) throw Error('File collection unavailable');
  },
  async fetch(request, env) {
    const key = new URL(request.url).pathname.slice(1);
    if(key==='console'||key.startsWith('console/')) return consolePage(env,request,key);
    const auth = request.headers.get('Authorization');
    if (key.startsWith('_')) return manage(env,request,key,auth);
    const device = request.headers.get('X-Pellucid-Device');
    const account = key === 'account';
    if (!auth?.startsWith('Bearer ') || !uuid.test(device ?? '')) return deny(400);
    if (key==='admin') {
      try { return await admin(env,auth,device,request); } catch { return deny(503); }
    }
    if (!account && !/^[a-f0-9]{64}$/.test(key)) return deny(400);
    const method = request.method;
    if (!(account ? ['GET','PUT','DELETE'] : ['HEAD','GET','PUT','POST']).includes(method)) return deny(405);
    let keys;
    if (method==='POST') {
      const length=Number(request.headers.get('content-length'));
      if (!Number.isSafeInteger(length) || length<1 || length>600 || request.headers.has('content-encoding')) return deny(413);
      keys=await request.json().catch(()=>null);
      if (!Array.isArray(keys) || keys[0]!==key || keys.length>8 || new Set(keys).size!==keys.length ||
          keys.some(k=>typeof k!=='string'|| !/^[a-f0-9]{64}$/.test(k))) return deny(400);
    }
    const size = method === 'PUT' ? Number(request.headers.get('content-length')) : 0;
    if (method === 'PUT' && (!request.body || !Number.isSafeInteger(size) || size < 1 ||
        size > (account ? profileBodyLimit : maxChunk) || request.headers.has('content-encoding'))) return deny(413);
    if (account && method === 'PUT' && request.headers.get('content-type') !== 'application/json') return deny(415);
    if (!env.FILES || !env.BUDGET) return deny(503);
    let access;
    try {
      // Our workerd compatibility date supports manual redirects. Never
      // forward a Supabase token to a redirect target or trust a 3xx body.
      const response = await fetch(env.SUPABASE_URL + '/rest/v1/rpc/pellucid_sync', {
        method:'POST', redirect:'manual', signal:AbortSignal.timeout(15000),
        headers:{ apikey:env.SUPABASE_PUBLISHABLE_KEY, Authorization:auth, 'Content-Type':'application/json' },
        body:JSON.stringify({ op:'access', device_id:device, args:{} }),
      });
      if (response.status !== 200) {
        if (account && method==='DELETE' && response.status===401) return deny(401);
        return deny([400,401,403].includes(response.status) ? 403 : 503);
      }
      access = await response.json();
    } catch { return deny(503); }
    const {id:owner,limit,files}=access ?? {};
    if (typeof owner !== 'string' || !uuid.test(owner) || !Number.isSafeInteger(limit) || limit<=0) return deny(403);
    if (account) {
      try {
        if (method==='DELETE') return await deleteAccount(env,request,auth,device,owner);
        if (method === 'GET') return await budget(env,{op:'account',owner,limit});
        const profile = await request.json().catch(()=>null);
        if (!validProfile(profile)) return deny(400);
        return await budget(env,{op:'saveProfile',owner,profile,limit});
      } catch { return deny(503); }
    }
    if (files!==true) return deny(507);
    // One access check and one atomic budget reservation per window. A
    // deletion ticket always masks the object, including during restoration.
    if (keys) {
      try {
        const res=await budget(env,{op:'reserve',method:'CHECK',owner,limit,keys});
        if (!res.ok) return deny([429,507].includes(res.status)?res.status:503);
        const {check}=await res.json();
        if (!Array.isArray(check) || check.some(k=>!keys.includes(k))) return deny(503);
        const present=await Promise.all(keys.map(async k=>check.includes(k) && !!await env.FILES.head(owner+'/'+k)));
        return Response.json(present,{headers:{'Cache-Control':'private, no-store'}});
      } catch { return deny(503); }
    }
    const reservation = await reserve(env,owner,method,size,limit,key);
    if (reservation instanceof Response) return reservation;
    const path = owner + '/' + key;
    const headers = { 'Cache-Control':'private, no-store', 'Content-Type':'application/octet-stream' };
    if (request.method === 'PUT') {
      const body = await request.arrayBuffer();
      if (body.byteLength !== size) return deny(413);
      try {
        await env.FILES.put(path,body,{ sha256:key, storageClass:'Standard' });
        const ack = await budget(env,{op:'confirm',owner,key,size,ticket:reservation?.ticket});
        if (ack.status===410) { await env.FILES.delete(path); return deny(403); }
        if (ack.status===409) return deny(409);
        if (!ack.ok || (await ack.json()).confirmed !== true) return deny(503);
      } catch { return deny(503); }
      return new Response(null,{status:204});
    }
    if (request.method === 'HEAD') return new Response(null,{status:await env.FILES.head(path) ? 200 : 404, headers});
    const object = await env.FILES.get(path);
    return new Response(object?.body ?? null,{status:object ? 200 : 404, headers});
  },
};
