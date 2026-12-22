import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { hash, HttpError } from '../store.ts';
import { fileWorkerOrigin, signInErrors, validNewPassword, type OAuthProvider, type SignInMethod } from '../../../shared/cloud-sync.ts';
import { avatarSize, deletionPhrase, validProfile, type AccountData, type Plan, type Profile } from '../../../shared/account.ts';
import { browserSignIn, emailCallback, openOAuthIPC, type AuthorizeLink, type OpenOAuth } from './oauth.ts';
import type { LoginLocale, LoginOutcome } from './oauth-page.ts';

const savedPortrait=z.strictObject({
  owner:z.string().regex(/^[a-f0-9]{64}$/),plan:z.enum(['free','plus','pro']),
  pixels:z.string().length(avatarSize*avatarSize*4/3*4).regex(/^[A-Za-z0-9+/]+$/),
});
type SavedPortrait=z.infer<typeof savedPortrait>;
type CredentialResult=string | {token:string;portrait:unknown} | null;
export type Credentials = (key: string, value?: string | null, portrait?:SavedPortrait) => Promise<CredentialResult>;
// Only failures reported by the HTTP transport qualify for offline editing.
export class CloudOffline extends Error {}
const interrupted = new Set(['ECONNRESET','ECONNREFUSED','EPIPE','UND_ERR_SOCKET','ENETUNREACH','EHOSTUNREACH','EAI_AGAIN']);

function gatewayPage(response:Response) {
  return [400,401,403,407].includes(response.status) && /^text\/html\b/i.test(response.headers.get('content-type') ?? '');
}
export const credentialIPC: Credentials = async (key,value,portrait) => {
  if (!process.send || !process.connected) {
    if (value===null) throw new HttpError(503,'无法清除本机登录凭据');
    return null;
  }
  const id = randomUUID();
  return new Promise((resolve,reject) => {
    function finish(result: CredentialResult) {
      clearTimeout(timer);
      process.off('message',listener);
      if (value===null && result!=='cleared') reject(new HttpError(503,'无法清除本机登录凭据'));
      else resolve(value===undefined ? result : null);
    }
    function listener(msg: unknown) {
      const reply = msg as { type:string; id:string; value:CredentialResult };
      if (reply?.type === 'credential-response' && reply.id === id) finish(reply.value);
    }
    const timer = setTimeout(() => finish(null),5000);
    process.on('message',listener);
    process.send?.({type:'credential',key,id,value,portrait,withPortrait:value===undefined},error => { if (error) finish(null); });
  });
};

const accountUser=z.object({id:z.uuid(),email:z.email(),email_confirmed_at:z.string().min(1).nullish(),
  identities:z.array(z.object({provider:z.string(),user_id:z.uuid().optional(),identity_id:z.string().optional(),
    identity_data:z.object({email:z.unknown(),email_verified:z.unknown()}).partial().nullish()})).nullish(),
  app_metadata:z.object({
  pellucid_plan:z.unknown().optional(),pellucid_until:z.unknown().optional(),pellucid_admin:z.unknown().optional(),
}).nullish()});
function planFor(user:z.infer<typeof accountUser>):Plan {
  const until=user.app_metadata?.pellucid_until;
  if (until!=null && (typeof until!=='string' || !z.iso.date().safeParse(until).success ||
      until<new Date().toISOString().slice(0,10))) return 'free';
  const tier=user.app_metadata?.pellucid_plan;
  return tier==='plus' || tier==='pro' ? tier : 'free';
}
const tokens = z.object({
  access_token:z.string().min(1),refresh_token:z.string().min(1),expires_in:z.number().positive(),
  user:accountUser,
});
const accountData = z.strictObject({
  profile:z.custom<Profile>(validProfile),
  quota:z.strictObject({reserved:z.int().nonnegative(),stored:z.int().nonnegative(),limit:z.int().positive()})
    .refine(q=>q.stored<=q.reserved),
});
const devices = z.array(z.object({id:z.uuid(), label:z.string(), seen:z.string(),ref:z.string().regex(/^[0-9a-f]{64}$/).optional()}));
function origin(input?: string) {
  if (!input) return;
  try {
    const url = new URL(input);
    if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch { /* disabled */ }
}

// Supabase's built-in emails place the token hash in the verify URL.
// Never follow a pasted link or forward its redirect_to or other parameters.
function verification(project:string | undefined, email:string, code:string) {
  if (/^\d{6,10}$/.test(code)) return {email, token:code, type:'email'};
  const link = URL.parse(code);
  if (project && link && link.origin === project && link.protocol === 'https:' &&
      !link.username && !link.password && !link.hash && link.pathname === '/auth/v1/verify') {
    const hashes = link.searchParams.getAll('token');
    const types = link.searchParams.getAll('type');
    if (hashes.length === 1 && /^[a-zA-Z0-9_-]{32,256}$/.test(hashes[0]) &&
        types.length === 1 && ['signup','magiclink','email'].includes(types[0])) {
      return {token_hash:hashes[0],type:'email'};
    }
  }
  throw new SignInError('link');
}

export class SignInError extends HttpError {
  readonly reason: keyof typeof signInErrors;
  constructor(reason:keyof typeof signInErrors, status=400) {
    super(status,signInErrors[reason][0]);
    this.reason=reason;
  }
}

function retryTime(header:string | null, message:string) {
  const now=Date.now();
  if (header && /^\d+$/.test(header)) return now + Math.min(86400,Number(header)) * 1000;
  const date=Date.parse(header ?? '');
  if (date > now) return date;
  const seconds=message.match(/after (\d+) seconds?\b/i)?.[1];
  // A local debounce when the server doesn't give a reset time, not a quota estimate.
  return now + (seconds ? Math.min(86400,Number(seconds)) : 60) * 1000;
}

export function cloudSession(env: NodeJS.ProcessEnv, device: string, request: typeof fetch, vault?: Credentials,
    openOAuth:OpenOAuth|undefined=process.send && process.connected ? openOAuthIPC : undefined) {
  const url = origin(env.PELLUCID_SUPABASE_URL);
  const worker = fileWorkerOrigin(env.PELLUCID_R2_WORKER_URL);
  const apikey = env.PELLUCID_SUPABASE_PUBLISHABLE_KEY?.trim() || '';
  const configured = !!url && /^sb_publishable_[A-Za-z0-9_-]+$/.test(apikey);
  const providers=env.PELLUCID_OAUTH_PROVIDERS?.split(',').map(name=>name.trim());
  const oauthProviders:OAuthProvider[]=configured && openOAuth
    ? (['google','github'] as const).filter(name=>providers?.includes(name)) : [];
  const vaultKey = hash(url + ':' + device);
  let portrait:SavedPortrait|undefined;
  let portraitRevision=-1;
  let nextClaim = 0;
  let verifiedByEmail = false;
  let controller = new AbortController();
  let closed = false;
  let session: z.infer<typeof tokens> | undefined;
  let expires = 0;
  let refresh: Promise<void> | undefined;
  let generation = 0;
  let authSession:string | undefined;
  let signedInAt=0;
  let pending:{provider:OAuthProvider;cancel:AbortController}|undefined;
  let mail:{attempt:string;email:string;callback:NonNullable<Awaited<ReturnType<typeof emailCallback>>>}|undefined;
  function stopMail(attempt?:string) {
    if (!mail || (attempt && mail.attempt!==attempt)) return;
    mail.callback.stop();
    mail=undefined;
  }
  let syncRetryAt:number|undefined;
  const retryAt:Partial<Record<SignInMethod,number>> = {};
  const mailQuota=new Set<SignInMethod>();

  function checkRetry(method:SignInMethod) {
    if ((retryAt[method] ?? 0)>Date.now()) throw new SignInError(mailQuota.has(method)?'quota':method,429);
  }
  function mailSent(method:'send'|'reauthenticate') {
    retryAt[method]=Date.now()+60000;
    mailQuota.delete(method);
  }
  // A switch can break an already-open tunnel after proxy resolution.
  // Only repeat explicit reads, once, inside the original timeout. Never
  // replay token rotation, account changes, or metered file transfers.
  async function accountRequest(target:string, init:RequestInit, read=false) {
    for (let attempt=0; ; attempt++) {
      init.signal?.throwIfAborted();
      try {
        const response=await request(target,init);
        // A proxy block page is not a session revocation from Auth.
        if (gatewayPage(response)) {
          void response.body?.cancel().catch(()=>{});
          throw new HttpError(503,'请检查网络或代理设置');
        }
        return response;
      } catch (cause) {
        if (cause instanceof TypeError) {
          const code=(cause.cause as NodeJS.ErrnoException|undefined)?.code;
          if (read && attempt===0 && code && interrupted.has(code)) continue;
          if (!init.signal?.aborted) throw new CloudOffline('云服务连接中断',{cause});
        }
        if (cause instanceof DOMException && cause.name==='TimeoutError')
          throw new CloudOffline('云服务连接超时',{cause});
        throw cause;
      }
    }
  }
  async function api(path:string, payload:unknown, bearer?:string, method?:SignInMethod, cancel=controller.signal, verb?:'DELETE') {
    if (!configured) throw new HttpError(409,'尚未配置云同步');
    if (method) checkRetry(method);
    const signal=AbortSignal.any([cancel,AbortSignal.timeout(25000)]);
    const deviceRead=path==='/rest/v1/rpc/pellucid_sync' && !!payload && typeof payload==='object' &&
      'op' in payload && payload.op==='devices';
    const response = await accountRequest(url + path, {
      method:verb ?? (payload===undefined?'GET':method==='setPassword'?'PUT':'POST'),
      redirect:'error',cache:'no-store',signal,
      headers:{apikey,'Content-Type':'application/json',...(bearer && { Authorization:'Bearer ' + bearer })},
      body:JSON.stringify(payload),
    },deviceRead);
    if (!response.ok) {
      const error = await response.json().catch(() => ({})) as {message?:string;msg?:string;error_code?:string;code?:string};
      signal.throwIfAborted();
      const code=error?.error_code ?? error?.code;
      if (path.startsWith('/auth/v1/user/identities/')) {
        if (code==='manual_linking_disabled') throw new SignInError('linkingDisabled',403);
        if (code==='identity_already_exists') throw new SignInError('identityTaken',409);
        if (code==='single_identity_not_deletable') throw new SignInError('keepLogin',409);
        if (code==='insufficient_aal') throw new SignInError('mfa',403);
        if (verb==='DELETE' && response.status!==401) throw new SignInError('unlinkFailed',409);
      }
      if (path.startsWith('/rest/v1/rpc/')) {
        if (path.endsWith('/pellucid_sign_out')) {
          if (code==='PGRST202') throw new SignInError('accountUpgrade',503);
          if (response.status===409) throw new SignInError('deviceChanged',409);
        }
        if (code==='PGRST202' && (path.endsWith('/pellucid_read_many') || path.endsWith('/pellucid_read_delta') ||
          path.endsWith('/pellucid_text_usage'))) return null;
        if (response.status===413 || error?.message==='document too large') throw new HttpError(413,'单篇资料超出同步大小限制');
        if (response.status===409 && error?.message==='pellucid_file_recheck' && path.endsWith('/pellucid_sync'))
          throw new HttpError(424,'云端附件需要重新核对');
        // Only isolate a rejected document. A read or authentication failure
        // must still stop the batch without advancing the cursor.
        if (response.status===400 && (code==='22P05' || code==='22021') && path.endsWith('/pellucid_sync') &&
          payload && typeof payload==='object' && 'op' in payload && payload.op==='push')
          throw new HttpError(422,'资料中包含无法同步的字符');
        if (error?.message==='invalid document parts') throw new HttpError(422,'资料内容不符合云同步要求');
        if (error?.message==='pellucid_text_quota') throw new HttpError(507,'云端文本空间已满');
        if (response.status===429) {
          const transfer=error?.message==='pellucid_transfer_quota';
          const next=transfer ? new Date().setUTCHours(24,0,0,0) : retryTime(response.headers.get('retry-after'),'');
          syncRetryAt=Math.max(syncRetryAt ?? 0,next);
          throw new HttpError(429,transfer?'已达到今日同步流量上限':'请求过于频繁，请稍后重试');
        }
      }
      if (path.startsWith('/auth/') && response.status===403 &&
          (error?.msg==='beta_invite_required' || error?.message==='beta_invite_required')) throw new SignInError('invite',403);
      if (method && response.status === 429) {
        const message=String(error?.msg ?? error?.message ?? '');
        retryAt[method]=retryTime(response.headers.get('retry-after'),message);
        const quota=(method==='send'||method==='reauthenticate') && (code==='over_email_send_rate_limit' ||
          /email rate limit exceeded/i.test(message)) && !/after \d+ seconds?/i.test(message);
        if (quota) mailQuota.add(method); else mailQuota.delete(method);
        throw new SignInError(quota?'quota':method,429);
      }
      if (response.status === 423) throw new HttpError(423,'账号同步已暂停');
      if (response.status === 429) throw new HttpError(429,'请求过于频繁，请稍后重试');
      if (code==='email_address_not_authorized') throw new SignInError('team');
      if (code==='email_not_confirmed') throw new SignInError('unconfirmed');
      if (code==='signup_disabled' || code==='email_provider_disabled') throw new SignInError('signupDisabled');
      if (code==='weak_password') throw new SignInError('weakPassword');
      // Match Auth's obfuscated sign-up response even on projects that return an explicit duplicate error.
      if (path.split('?')[0]==='/auth/v1/signup' && [400,409,422].includes(response.status) &&
          (code==='user_already_exists' || code==='email_exists' || error?.msg==='User already registered')) return undefined;
      if (method==='setPassword') {
        if (code==='insufficient_aal') throw new SignInError('mfa',403);
        if (code==='same_password') throw new SignInError('samePassword');
        if (code==='reauthentication_needed') throw new SignInError('reauthentication');
        if (code==='reauthentication_not_valid' || code==='otp_expired') throw new SignInError('invalidNonce');
        if (code==='current_password_required' || code==='current_password_invalid') throw new SignInError('currentPassword');
      }
      if (method === 'password' && [400,422].includes(response.status)) throw new SignInError('credentials');
      if (method === 'verify' && [400,403,422].includes(response.status)) throw new SignInError('expired');
      if (error?.message === 'device revoked' || response.status === 401 || response.status === 403 ||
          (path.endsWith('grant_type=refresh_token') && response.status===400)) throw new HttpError(401,'请重新登录');
      if (path.startsWith('/auth/') && response.status < 500) throw new HttpError(400,'请检查邮箱或重新获取登录邮件');
      throw new HttpError(502,'请检查云同步服务配置');
    }
    if (verb==='DELETE') { await response.body?.cancel(); return; }
    return response.status === 204 ? null : response.json();
  }

  async function accept(value: unknown, expected: number, {email,requireConfirmed,renewal}:{email?:string;requireConfirmed?:boolean;renewal?:boolean}={}) {
    if (closed || generation !== expected) throw new HttpError(401,'请重新登录');
    const next = tokens.parse(value);
    // Unlike numeric OTP verification, token_hash verification has no email field.
    const unconfirmed=next.user.email_confirmed_at===null || (requireConfirmed && !next.user.email_confirmed_at);
    if (unconfirmed || (email && next.user.email.toLowerCase()!==email.toLowerCase())) {
      await api('/auth/v1/logout?scope=local',{},next.access_token).catch(() => {});
      throw new SignInError(unconfirmed?'unconfirmed':'mismatch');
    }
    if (session && next.user.id !== session.user.id) throw new HttpError(409,'账号不一致');
    stopMail();
    if (!session) authSession = randomUUID();
    if (!renewal) { signedInAt=Date.now(); verifiedByEmail=false; }
    session = next;
    expires = Date.now() + next.expires_in*1000;
    if (!renewal || portrait?.owner!==hash(url+':'+next.user.id)) portrait=undefined;
    if (portrait) portrait.plan=planFor(next.user);
    await vault?.(vaultKey,next.refresh_token,portrait);
  }
  function renew(token: string) {
    const expected = generation;
    if (refresh) return refresh;
    const task=api('/auth/v1/token?grant_type=refresh_token',{ refresh_token:token })
      .then(data => accept(data,expected,{renewal:true})).finally(() => { if (refresh===task) refresh=undefined; });
    refresh=task;
    return task;
  }
  async function access() {
    const expected=generation;
    if (session && expires < Date.now()+60000) await renew(session.refresh_token);
    if (closed || !session || generation!==expected) throw new HttpError(401,'请重新登录');
    return session.access_token;
  }
  async function rpc(op:string,args:Record<string,unknown> = {},signal?:AbortSignal) {
    if (op==='note_lease') return api('/rest/v1/rpc/pellucid_note_lease',{device_id:device,args},await access(),undefined,signal);
    if (op==='read_many') return api('/rest/v1/rpc/pellucid_read_many',{device_id:device,keys:args.keys},await access());
    if (op==='text_usage') return api('/rest/v1/rpc/pellucid_text_usage',{device_id:device},await access());
    return api('/rest/v1/rpc/pellucid_sync',{op,device_id:device,args},await access(),undefined,signal);
  }
  function currentUser(expected:string) {
    if (!session || expected!==authSession) throw new SignInError('session',409);
    return session;
  }
  function recentLogin() {
    const age=Date.now()-signedInAt;
    return !!signedInAt && age>=0 && age<=15*60_000;
  }
  function requireRecentLogin(expected:string) {
    currentUser(expected);
    if (!recentLogin()) throw new SignInError('recentLogin',403);
  }
  async function deviceAccess(expected:string, method?:'setPassword'|'reauthenticate',signal?:AbortSignal) {
    currentUser(expected);
    if (method) checkRetry(method);
    // Auth itself doesn't know when a Pellucid device has been revoked.
    const permission=await rpc('access',{},signal);
    const current=currentUser(expected);
    if (permission?.id!==current.user.id) throw new SignInError('session',401);
    return current.access_token;
  }
  function linked(user:z.infer<typeof accountUser>) {
    return oauthProviders.filter(name=>user.identities?.some(item=>item.provider===name &&
      (!item.user_id || item.user_id===user.id)));
  }
  // Only expose a session-bound reference. Provider subjects and raw metadata stay in the Hub.
  function loginIdentities(user:z.infer<typeof accountUser>) {
    const owned=user.identities?.filter(i=>i.user_id===user.id) ?? [];
    return owned.flatMap(item=>{
      const provider=oauthProviders.find(name=>name===item.provider);
      if (!provider) return [];
      const email=z.email().max(320).safeParse(item.identity_data?.email).data;
      const alternate=owned.some(other=>other.provider!==provider &&
        (other.provider==='email' || oauthProviders.some(name=>name===other.provider)) &&
        other.identity_data?.email_verified===true &&
        z.email().safeParse(other.identity_data.email).data?.toLowerCase()===user.email.toLowerCase());
      const [local,domain]=email?.split('@') ?? [];
      const emailHint=local ? local.slice(0,2)+'…'+(local.length>4 ? local.slice(-2) : '')+'@'+domain : undefined;
      return [{provider,emailHint,key:hash(JSON.stringify([authSession,provider,item.identity_id,email])),
        removable:!!user.email_confirmed_at && alternate && z.uuid().safeParse(item.identity_id).success}];
    });
  }
  async function verifyIdentities(expected:string,signal:AbortSignal) {
    const data=await api('/auth/v1/user',undefined,await access(),undefined,signal);
    signal.throwIfAborted();
    const current=currentUser(expected).user;
    const user=accountUser.parse(data);
    if (user.id!==current.id || user.email.toLowerCase()!==current.email.toLowerCase() ||
        !user.email_confirmed_at || !user.identities || user.identities.some(item=>item.user_id && item.user_id!==current.id))
      throw new SignInError('linkFailed');
    current.identities=user.identities;
    return linked(current);
  }
  // A deliberate refresh can pick up plan changes before token renewal. Never
  // use the profile service or editable user_metadata as a source of tiers.
  async function refreshMembership(current:z.infer<typeof tokens>) {
    const previous=current.user.identities;
    try {
      const res=await request(url+'/auth/v1/user',{
        method:'GET',redirect:'error',cache:'no-store',
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]),
        headers:{apikey,Authorization:'Bearer '+current.access_token},
      });
      if (!res.ok) { await res.body?.cancel(); return; }
      const user=accountUser.parse(await res.json());
      if (session!==current || user.id!==current.user.id || user.email.toLowerCase()!==current.user.email.toLowerCase()) return;
      current.user.app_metadata=user.app_metadata;
      if (user.identities && previous===current.user.identities && user.email_confirmed_at &&
          user.identities.every(item=>!item.user_id || item.user_id===user.id)) current.user.identities=user.identities;
      return planFor(user);
    } catch { /* Keep the previously verified tier if Auth is unreachable. */ }
  }
  async function authorizeProvider(provider:OAuthProvider, locale:LoginLocale,
      operation:{session:string}|{register?:()=>Promise<void>}) {
    const linking='session' in operation;
    const failed=linking?'linkFailed':'oauthFailed';
    if (!openOAuth || !oauthProviders.includes(provider)) throw new SignInError(failed,403);
    if (closed || pending || (!linking && session)) throw new SignInError('session',409);
    if (linking) requireRecentLogin(operation.session);
    const expected=generation;
    const cancel=new AbortController();
    const timeout=AbortSignal.timeout(180000);
    const signal=AbortSignal.any([controller.signal,cancel.signal,timeout]);
    const disconnect=()=>cancel.abort();
    if (openOAuth===openOAuthIPC) process.once('disconnect',disconnect);
    pending={provider,cancel};
    let report:((outcome:LoginOutcome)=>void)|undefined;
    let outcome:LoginOutcome='oauthFailed';
    try {
      let authorize:AuthorizeLink|undefined;
      if (linking) {
        await deviceAccess(operation.session,undefined,signal);
        signal.throwIfAborted();
        // Rechecking first makes a retry safe even if the previous callback was lost.
        if ((await verifyIdentities(operation.session,signal)).includes(provider)) return;
        authorize=async query=>{
          const token=currentUser(operation.session).access_token;
          const result=await api('/auth/v1/user/identities/authorize?'+query,undefined,token,undefined,signal);
          currentUser(operation.session);
          return z.string().url().max(8192).parse(result?.url);
        };
      }
      const body=await browserSignIn(provider,openOAuth,signal,locale,authorize);
      if ('error' in body) throw new SignInError(body.error,body.error==='invite'?403:400);
      report=body.report;
      signal.throwIfAborted();
      if (linking) {
        // Auth attaches the identity before redirecting. Verify it with the original
        // session instead of redeeming the code and creating a second session.
        if (!(await verifyIdentities(operation.session,signal)).includes(provider)) throw new SignInError('linkFailed');
      } else {
        const result=await api('/auth/v1/token?grant_type=pkce',body.exchange,undefined,undefined,signal);
        signal.throwIfAborted();
        pending=undefined;
        await accept(result,expected,{requireConfirmed:true});
        await operation.register?.();
      }
      outcome='success';
    } catch (error) {
      if (signal.aborted) {
        outcome=timeout.aborted?'oauthTimeout':'oauthCancelled';
        throw new SignInError(linking && timeout.aborted?'linkTimeout':outcome);
      }
      if (error instanceof SignInError) {
        if (error.reason==='invite' || error.reason==='oauthCancelled' || error.reason==='identityTaken') {
          outcome=error.reason;
          throw error;
        }
        if (linking && ['session','linkingDisabled'].includes(error.reason)) throw error;
      }
      if (!linking && session) throw error;
      throw new SignInError(failed);
    } finally {
      report?.(outcome);
      process.off('disconnect',disconnect);
      cancel.abort();
      pending=undefined;
    }
  }
  const canManage=()=>!!worker && session?.user.app_metadata?.pellucid_admin===true;
  async function sendMail(email:string,fields:{password:string}|{create_user:boolean},locale?:LoginLocale) {
    checkRetry('send');
    const path='password' in fields ? '/auth/v1/signup' : '/auth/v1/otp';
    // A project without desktop OAuth may not allow the loopback redirect.
    const callback=locale && oauthProviders.length ? await emailCallback(locale,controller.signal) : undefined;
    try {
      const params=callback?.params;
      const target=params ? path+'?'+new URLSearchParams({redirect_to:params.redirectTo}) : path;
      const result=await api(target,{email,...fields,...(params && {code_challenge:params.challenge,code_challenge_method:'s256'})},undefined,'send');
      stopMail();
      if (callback && !closed && !session && !result?.access_token) mail={attempt:randomUUID(),email,callback};
      return result;
    } finally {
      if (mail?.callback!==callback) callback?.stop();
    }
  }
  return {
    configured, filesAvailable: !!worker && configured, oauthProviders,
    get oauthPending() { return pending?.provider; },
    get mail() { return mail && {attempt:mail.attempt,state:mail.callback.state}; },
    stopMail,
    get linkedProviders() { return session && linked(session.user); },
    get identities() { return session && loginIdentities(session.user); },
    get syncRetryAt() { return syncRetryAt; },
    get admin() { return canManage(); },
    get adminUrl() { return worker && canManage() ? worker+'/console/' : undefined; },
    get retryAt() {
      return session ? {reauthenticate:retryAt.reauthenticate,setPassword:retryAt.setPassword} : {...retryAt};
    },
    get email() { return session?.user.email; },
    get authSession() { return authSession; },
    get recentLogin() { return session && recentLogin(); },
    get resetAllowed() { return !!session && verifiedByEmail && recentLogin(); },
    get profileSession() { return worker ? authSession : undefined; },
    get plan() { return session && planFor(session.user); },
    get account() { return session && hash(url + ':' + session.user.id); },
    get portrait() {
      return portrait && {pixels:portrait.pixels,plan:portrait.plan};
    },
    async restore(onLocal?:()=>void) {
      if (!configured || !vault) return;
      const expected=generation;
      const stored = await vault(vaultKey);
      if (!stored || closed || generation!==expected || session) return;
      if (worker && typeof stored!=='string') portrait=savedPortrait.safeParse(stored.portrait).data;
      onLocal?.();
      await renew(typeof stored==='string' ? stored : stored.token);
    },
    async claimInvite(code:string,email:string) {
      if (session || !/^[0-9a-f]{32}$/.test(code) || nextClaim>Date.now()) throw new SignInError('inviteCode');
      nextClaim=Date.now()+1500;
      const ok=await api('/rest/v1/rpc/pellucid_claim_invite',{code,email_address:email});
      if (ok!==true) throw new SignInError('inviteCode');
    },
    async send(email:string,locale?:LoginLocale) {
      await sendMail(email,{create_user:false},locale);
      mailSent('send');
    },
    async signup(email:string,password:string,locale?:LoginLocale) {
      if (!validNewPassword(password)) throw new SignInError('newPassword');
      const expected=generation;
      const result=await sendMail(email,{password},locale);
      // A user object alone can be obfuscated and never proves ownership.
      if (result?.access_token) return accept(result,expected,{email});
      if (result!==undefined) {
        const pending=accountUser.safeParse(result);
        if (!pending.success || pending.data.email.toLowerCase()!==email.toLowerCase()) {stopMail();throw new HttpError(502,'无法确认注册状态');}
      }
      mailSent('send');
    },
    async finishEmail(attempt:string,register:()=>Promise<void>) {
      if (closed || session || !mail || attempt!==mail.attempt || mail.callback.state!=='ready')
        throw new SignInError('mailCallback',409);
      const {email,callback}=mail;
      mail=undefined;
      const response=callback.take();
      if (!response || 'error' in response) throw new SignInError(response?.error==='invite'?'invite':'mailCallback');
      const expected=generation;
      let outcome:LoginOutcome='oauthFailed';
      try {
        const result=await api('/auth/v1/token?grant_type=pkce',response.exchange,undefined,'verify');
        await accept(result,expected,{email,requireConfirmed:true});
        verifiedByEmail=true;
        await register();
        outcome='success';
      } finally { response.report(outcome); }
    },
    async verify(email:string,code:string) {
      const expected = generation;
      await accept(await api('/auth/v1/verify',verification(url,email,code),undefined,'verify'),expected,{email});
      verifiedByEmail=true;
    },
    async password(email:string,password:string) {
      const expected = generation;
      await accept(await api('/auth/v1/token?grant_type=password',{email,password},undefined,'password'),expected,{email});
    },
    oauth(provider:OAuthProvider, locale:LoginLocale='zh', register?:()=>Promise<void>) {
      return authorizeProvider(provider,locale,{register});
    },
    linkOAuth(session:string, provider:OAuthProvider, locale:LoginLocale='zh') {
      return authorizeProvider(provider,locale,{session});
    },
    async refreshIdentities(expected:string) {
      await deviceAccess(expected);
      await verifyIdentities(expected,controller.signal);
    },
    async unlinkOAuth(expected:string,provider:OAuthProvider,key:string) {
      requireRecentLogin(expected);
      const signal=controller.signal;
      await deviceAccess(expected,undefined,signal);
      await verifyIdentities(expected,signal);
      const current=currentUser(expected);
      const methods=loginIdentities(current.user).filter(i=>i.provider===provider);
      const matches=current.user.identities?.filter(i=>i.provider===provider);
      if (matches?.length!==1 || methods.length!==1 || methods[0].key!==key) throw new SignInError('unlinkFailed',409);
      if (!methods[0].removable) throw new SignInError('keepLogin',409);
      const id=z.uuid().parse(matches[0].identity_id);
      await api('/auth/v1/user/identities/'+id,undefined,current.access_token,undefined,signal,'DELETE');
      try {
        if (!(await verifyIdentities(expected,signal)).includes(provider)) return;
      } catch (error) {
        if (error instanceof HttpError && error.status===401) throw error;
      }
      throw new SignInError('unlinkFailed',409);
    },
    cancelOAuth() { pending?.cancel.abort(); },
    async reauthenticate(expected:string) {
      requireRecentLogin(expected);
      const jwt=await deviceAccess(expected,'reauthenticate');
      await api('/auth/v1/reauthenticate',undefined,jwt,'reauthenticate');
      currentUser(expected);
      mailSent('reauthenticate');
    },
    async setPassword(expected:string,password:string,nonce?:string,currentPassword?:string) {
      requireRecentLogin(expected);
      if (!validNewPassword(password)) throw new SignInError('newPassword');
      if (password===currentPassword) throw new SignInError('samePassword');
      const jwt=await deviceAccess(expected,'setPassword');
      const result=await api('/auth/v1/user',{password,nonce,current_password:currentPassword},jwt,'setPassword');
      const current=currentUser(expected);
      const user=accountUser.safeParse(result);
      if (!user.success || user.data.id!==current.user.id ||
          user.data.email.toLowerCase()!==current.user.email.toLowerCase()) throw new HttpError(502,'无法确认密码修改结果');
      verifiedByEmail=false;
    },
    async logout(alreadyEnded=false) {
      const old = session;
      stopMail();
      generation++;
      controller.abort();
      if (!closed) controller=new AbortController();
      refresh=undefined;
      session = undefined;
      portrait = undefined;
      portraitRevision=-1;
      authSession = undefined;
      signedInAt=0;
      syncRetryAt=undefined;
      delete retryAt.reauthenticate;
      delete retryAt.setPassword;
      mailQuota.delete('reauthenticate');
      // Attempt server sign-out even if the OS refuses to remove the saved token.
      const signOut=old && !alreadyEnded && api('/auth/v1/logout?scope=local',{},old.access_token).catch(()=>{});
      try { await vault?.(vaultKey,null); }
      finally { await signOut; }
    },
    async devices(op:'register'|'devices'|'revoke',target?:string,label?:string) {
      const os = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
      return devices.parse(await rpc(op, {target, label:label ?? os}));
    },
    async signOutDevices(expected:string,row?:{target:string;ref:string}) {
      currentUser(expected);
      if (row?.target===device) throw new SignInError('deviceChanged',409);
      const result=await api('/rest/v1/rpc/pellucid_sign_out',{
        device_id:device,target:row?.target??null,handle:row?.ref??null,all_others:!row,
      },await access());
      currentUser(expected);
      const remaining=devices.parse(result);
      if (!remaining.some(d=>d.id===device) ||
          remaining.some(d=>row ? d.id===row.target && d.ref===row.ref : d.id!==device))
        throw new SignInError('deviceChanged',409);
      return remaining;
    },
    async deleteAccount(expected:string,confirmation:string) {
      requireRecentLogin(expected);
      const user=currentUser(expected).user;
      if (confirmation!==deletionPhrase(user.email)) throw new SignInError('deleteMismatch');
      if (!worker) throw new SignInError('accountUpgrade',503);
      const jwt=await access();
      currentUser(expected);
      const response=await request(worker+'/account',{
        method:'DELETE',redirect:'error',cache:'no-store',
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(40000)]),
        headers:{'X-Pellucid-Device':device,Authorization:'Bearer '+jwt,'Content-Type':'application/json'},
        body:JSON.stringify({confirmation}),
      }).catch(()=>{throw new SignInError('deleteUnknown',502);});
      if (!response.ok) {
        void response.body?.cancel().catch(()=>{});
        if (response.status===409) throw new SignInError('lastAdmin',409);
        if (response.status===400) throw new SignInError('deleteMismatch');
        if (response.status===405 || response.status===404) throw new SignInError('accountUpgrade',503);
        if (response.status===401) throw new SignInError('session',401);
        if (response.status===403) throw new SignInError('recentLogin',403);
        throw new SignInError('deleteUnknown',502);
      }
      const result=await response.json().catch(()=>null);
      if (result?.deleted!==user.id) throw new SignInError('deleteUnknown',502);
      currentUser(expected);
    },
    rpc:Object.assign(rpc,{
      async readDelta(requests:{key:string;have:Record<string,string>}[],chats:boolean,web:boolean) {
        return api('/rest/v1/rpc/pellucid_read_delta',{device_id:device,requests,include_chats:chats,include_web:web},await access());
      },
    }),
    async profile(expected:string, profile?:Profile, refreshPlan=false, includeInfo=false):Promise<AccountData & {plan?:Plan}> {
      if (!worker || !session || expected!==authSession) throw new HttpError(401,'请重新打开账号设置');
      const jwt = await access();
      if (expected!==authSession) throw new HttpError(401,'登录已更改');
      // Only the settings UI needs the supplemental counters. Older hosts
      // without this RPC can still serve a profile and accept edits.
      const [response,plan,info] = await Promise.all([accountRequest(worker+'/account',{
        method:profile?'PUT':'GET',redirect:'error',cache:'no-store',
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)]),
        headers:{'X-Pellucid-Device':device,Authorization:'Bearer '+jwt,...(profile && {'Content-Type':'application/json'})},
        body:profile ? JSON.stringify(profile) : undefined,
      },!profile),refreshPlan && !profile ? refreshMembership(session) : undefined,
      includeInfo && !profile ? api('/rest/v1/rpc/pellucid_account_info',{device_id:device},jwt,undefined,
        AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]))
        .then(value=>z.strictObject({passwordSet:z.boolean(),textUsage:z.strictObject({
          used:z.int().nonnegative(),limit:z.int().positive(),
        })}).parse(value)).catch(()=>undefined) : undefined]);
      if (!response.ok) {
        void response.body?.cancel().catch(()=>{});
        if (response.status===409) throw new HttpError(409,'资料已在其他设备更改，请刷新后再编辑');
        if (response.status===429) throw new HttpError(429,'已达到今日个人资料修改上限');
        if ([401,403].includes(response.status)) throw new HttpError(401,'请重新登录');
        throw new HttpError(502,'暂时无法访问个人资料');
      }
      const result = accountData.safeParse(await response.json());
      if (expected!==authSession) throw new HttpError(401,'登录已更改');
      if (!result.success) throw new HttpError(502,'无法读取个人资料');
      const pixels=result.data.profile.avatar;
      if (session && result.data.profile.revision>portraitRevision) {
        portraitRevision=result.data.profile.revision;
        if ((portrait?.pixels??null)!==pixels) {
          portrait=pixels ? {owner:hash(url+':'+session.user.id),plan:planFor(session.user),pixels} : undefined;
          void vault?.(vaultKey,session.refresh_token,portrait).catch(()=>{});
        }
      }
      return {...result.data,...info,...(plan && {plan})};
    },
    async fileRequest(key:string, method:string, bytes?:Buffer) {
      if (!worker) throw Error('worker not configured');
      return request(worker + '/' + key,{
        method, redirect:'error', cache:'no-store', signal:AbortSignal.any([controller.signal,AbortSignal.timeout(90000)]),
        headers:{'X-Pellucid-Device': device,Authorization:'Bearer ' + await access()},
        body: bytes ? new Uint8Array(bytes) : undefined,
      });
    },
    close() { closed=true; generation++; stopMail(); controller.abort(); session=undefined; authSession=undefined; },
  };
}
