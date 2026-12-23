import { z } from 'zod';
import { command,adminResponse,type AdminCommand } from './protocol.ts';
import { validNewPassword } from '../../../shared/cloud-sync.ts';

export class RequestError extends Error {
  constructor(readonly status:number,readonly reason?:string) { super('HTTP '+status); }
}

const config=z.object({project:z.string().regex(/^https:\/\/[a-z0-9-]+\.supabase\.co$/),key:z.string().startsWith('sb_publishable_')});
const login=z.object({access_token:z.string().min(1),expires_in:z.number().positive(),user:z.object({email:z.string(),id:z.uuid()})});
type Project=z.infer<typeof config>;
type Login=z.infer<typeof login>;
type Reply<A extends AdminCommand>=z.infer<(typeof adminResponse)[A['action']]>;

async function checked(url:string,init:RequestInit={}) {
  const response=await fetch(url,{cache:'no-store',credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',...init});
  if(!response.ok){
    const reason=(await response.json().catch(()=>null))?.error_code;
    throw new RequestError(response.status,typeof reason==='string'?reason:undefined);
  }
  return response;
}

async function project(){
  return config.parse(await (await checked('/console/config',{signal:AbortSignal.timeout(10000)})).json());
}

function auth(p:Project,path:string,payload:unknown,jwt?:string){
  return checked(p.project+'/auth/v1/'+path,{
    method:'POST',keepalive:path==='logout?scope=local',signal:AbortSignal.timeout(20000),
    headers:{apikey:p.key,'Content-Type':'application/json',...(jwt?{Authorization:'Bearer '+jwt}:{})},
    body:JSON.stringify(payload),
  });
}

export async function sendLink(email:string){
  await auth(await project(),'otp',{email,create_user:false});
}

export function verification(origin:string,email:string,value:string){
  if(/^\d{6,10}$/.test(value))return {email,token:value,type:'email'};
  const link=URL.parse(value);
  const hashes=link?.searchParams.getAll('token')??[];
  const types=link?.searchParams.getAll('type')??[];
  if(link && link.origin===origin && link.pathname==='/auth/v1/verify' && !link.username && !link.password && !link.hash &&
    types.length===1 && ['magiclink','email'].includes(types[0]) &&
    hashes.length===1 && /^[a-zA-Z0-9_-]{32,256}$/.test(hashes[0]))return {token_hash:hashes[0],type:'email'};
  throw new RequestError(422);
}

// Keep a short-lived access token in this tab only. Never retain the refresh token.
function createSession(p:Project,data:Login){
  const device=crypto.randomUUID();
  const controller=new AbortController();
  const expires=Date.now()+Math.min(3600,data.expires_in)*1000;
  let closed=false;
  async function close(){
    if(closed)return;
    closed=true;
    controller.abort();
    await auth(p,'logout?scope=local',{},data.access_token);
  }
  async function request<A extends AdminCommand>(input:A):Promise<Reply<A>>{
    if(closed || Date.now()>=expires)throw new RequestError(401);
    const response=await checked('/admin',{
      method:'POST', signal:AbortSignal.any([controller.signal,AbortSignal.timeout(22000)]),
      headers:{Authorization:'Bearer '+data.access_token,'Content-Type':'application/json','X-Pellucid-Device':device},
      body:JSON.stringify(command.parse(input))
    });
    const result=adminResponse[input.action].parse(await response.json());
    if(closed)throw new RequestError(401);
    return result as Reply<A>;
  }
  // Only Auth can change a password. Keep credentials away from the Worker
  // and never accept a target account, metadata or token from the form.
  async function setPassword(password:string,currentPassword?:string){
    if(!validNewPassword(password))throw new RequestError(422,'weak_password');
    if((await request({action:'open'})).id!==data.user.id)throw new RequestError(403);
    const res=await checked(p.project+'/auth/v1/user',{
      method:'PUT',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),
      headers:{apikey:p.key,Authorization:'Bearer '+data.access_token,'Content-Type':'application/json'},
      body:JSON.stringify({password,current_password:currentPassword})
    });
    const user=login.shape.user.parse(await res.json());
    if(closed||user.id!==data.user.id||user.email.toLowerCase()!==data.user.email.toLowerCase())throw new RequestError(401);
  }
  return {email:data.user.email,request,close,expires,setPassword};
}

export type Session=ReturnType<typeof createSession>;

export async function signIn(email:string,value:string,password:boolean){
  const p=await project();
  const response=password ? await auth(p,'token?grant_type=password',{email,password:value}) :
    await auth(p,'verify',verification(p.project,email,value.trim()));
  const data=login.parse(await response.json());
  const session=createSession(p,data);
  try{
    if(data.user.email.toLowerCase()!==email.toLowerCase())throw new RequestError(422);
    if((await session.request({action:'open'})).id!==data.user.id)throw new RequestError(403);
    return session;
  }catch(error){
    void session.close().catch(()=>{});
    throw error;
  }
}
