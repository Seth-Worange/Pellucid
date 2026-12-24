import { decodeTree } from '../collection-tree.ts';
import { z } from 'zod';
import type { CloudStatus } from '../../../shared/cloud-sync.ts';
import { HttpError, type Store } from '../store.ts';
import { replica } from './replica.ts';
import { noteLeases } from './note-leases.ts';
import { syncSchedule } from './schedule.ts';
import type { OpenOAuth } from './oauth.ts';
import { cloudSession, CloudOffline, SignInError, type Credentials } from './session.ts';
import { fileBudget, syncFiles } from './files.ts';
import { projectedParts, snapshot, validateParts, type Parts } from './document.ts';
import { nameLimit, profileText, validProfile, type Profile } from '../../../shared/account.ts';
import { WEB_LIVE_ARCHIVE } from '../../../shared/protocol.ts';

const profileCommand = z.strictObject({
  session:z.uuid(),profile:z.custom<Profile>(validProfile).optional(),refreshPlan:z.boolean().optional(),includeInfo:z.boolean().optional(),
});

const email = z.email().max(320);
const password = z.string().min(1).max(512);
const command = z.discriminatedUnion('op',[
  z.strictObject({op:z.literal('oauth'),provider:z.enum(['google','github']),locale:z.enum(['zh','en']).optional()}),
  z.strictObject({op:z.literal('linkOAuth'),session:z.uuid(),provider:z.enum(['google','github']),locale:z.enum(['zh','en']).optional()}),
  z.strictObject({op:z.literal('refreshIdentities'),session:z.uuid()}),
  z.strictObject({op:z.literal('unlinkOAuth'),session:z.uuid(),provider:z.enum(['google','github']),key:z.string().regex(/^[0-9a-f]{64}$/)}),
  z.strictObject({op:z.literal('cancelOAuth')}),
  z.strictObject({op:z.literal('wake')}),
  z.strictObject({op:z.literal('send'),email,existingOnly:z.literal(true).optional(),callbackLocale:z.enum(['zh','en']).optional()}),
  z.strictObject({op:z.literal('verify'),email,code:z.string().trim().min(1).max(1400)}),
  z.strictObject({op:z.literal('password'),email,password}),
  z.strictObject({op:z.literal('claimInvite'),email,code:z.string().regex(/^[a-f0-9]{32}$/)}),
  z.strictObject({op:z.literal('signup'),email,password,callbackLocale:z.enum(['zh','en']).optional()}),
  z.strictObject({op:z.literal('finishEmail'),attempt:z.uuid()}),
  z.strictObject({op:z.literal('cancelEmail'),attempt:z.uuid()}),
  z.strictObject({op:z.literal('reauthenticate'),session:z.uuid()}),
  z.strictObject({op:z.literal('setPassword'),session:z.uuid(),password,
    nonce:z.string().trim().regex(/^\d{6,10}$/).optional(),currentPassword:password.optional()}),
  z.object({op:z.literal('enable'),session:z.uuid().optional(),merge:z.literal(true),files:z.boolean(),includeChats:z.boolean().optional(),includeWeb:z.boolean().optional()}),
  z.object({op:z.literal('revoke'),session:z.uuid().optional(),target:z.uuid()}),
  z.strictObject({op:z.literal('signOutDevice'),session:z.uuid(),target:z.uuid(),ref:z.string().regex(/^[0-9a-f]{64}$/)}),
  z.strictObject({op:z.literal('signOutOthers'),session:z.uuid()}),
  z.strictObject({op:z.literal('deleteAccount'),session:z.uuid(),confirmation:z.string().min(1).max(327)}),
  z.strictObject({op:z.literal('renameDevice'),session:z.uuid().optional(),label:z.string().trim().min(1).refine(s=>profileText(s,nameLimit))}),
  z.object({op:z.literal('resolve'),session:z.uuid().optional(),key:z.string().max(60),rev:z.int().positive(),generation:z.int().nonnegative(),
    sourceRev:z.int().nonnegative().optional(),use:z.enum(['local','cloud'])}),
  z.object({op:z.enum(['pause','sync','logout','devices']),session:z.uuid().optional()}),
]);

export function createCloud(store:Store, options:{dataDir:string;env?:NodeJS.ProcessEnv;cloudFetch?:typeof fetch;credentials?:Credentials;openOAuth?:OpenOAuth},busy?:(id:string)=>boolean) {
  const { db } = store;
  const local = replica(store,(key):boolean=>!!busy?.(key) || notes.editing(key));
  const device = String(local.state().device);
  const session = cloudSession(options.env ?? {},device,options.cloudFetch ?? fetch,options.credentials,options.openOAuth);
  const budget = fileBudget(store,session.fileRequest);
  const files = syncFiles(store,options.dataDir,(key,method,bytes)=>{
    if (!enabled() || !local.state().files) throw new HttpError(409,'文件同步已暂停');
    return budget.request(key,method,bytes);
  });
  let devices: CloudStatus['devices'] = [];
  let error: CloudStatus['error'];
  const schedule = syncSchedule();
  let received = 0, retryRestore = false, offlineRestore = false;
  let usage:CloudStatus['textUsage'], usageChecked = 0;
  let running: Promise<void> | undefined;
  let stopped = false;
  const bound = () => !!session.account && local.state().account === session.account;
  const enabled = () => bound() && !!local.state().enabled;
  function status():CloudStatus {
    const current = local.state();
    const same = bound();
    const blocked = budget.blocked();
    const blockedItems = same ? local.blocked() : 0;
    const conflicts = same ? db.prepare(`SELECT c.key,c.rev,coalesce(o.generation,0) AS generation,coalesce(b.rev,0) AS sourceRev,
      coalesce(s.title,CASE WHEN json_valid(json_extract(c.remote,'$.title'))
        THEN substr(json_extract(json_extract(c.remote,'$.title'),'$.title'),1,400) END,'') AS title
      FROM sync_conflicts c LEFT JOIN sync_base b ON b.key=c.related
      LEFT JOIN sync_outbox o ON coalesce(c.related,c.key)=o.key
      LEFT JOIN sources s ON s.id=coalesce(c.related,c.key)`).all() : [];
    return {
      configured:session.configured,filesAvailable:session.filesAvailable && blocked!==1,device,devices,email:session.email,
      devicesCheckedAt:session.email && devices.length ? checkedAt : undefined,
      oauthProviders:session.oauthProviders,oauthPending:session.oauthPending,linkedProviders:session.linkedProviders,
      identities:session.identities,mail:session.mail,recentLogin:session.recentLogin,resetAllowed:session.resetAllowed,
      plan:session.plan,admin:session.admin,adminUrl:session.adminUrl,profileSession:session.profileSession,authSession:session.authSession,
      fileLimit:same && (blocked===1 || blocked===2),
      fileUnavailable:same && blocked===3,
      retryAt:session.retryAt,
      enabled:enabled(),files:same && !!current.files,syncing:!!running,pending:same ? local.pending() : 0,
      syncBound:same,blocked:blockedItems,blockedTitles:blockedItems ? local.blockedTitles() : undefined,
      textUsage:same ? usage : undefined,includeChats:same && !!current.include_chats,
      includeWeb:same && !!current.include_web,
      lastSync:same && current.last_sync ? Number(current.last_sync) : undefined,
      error:session.account && current.account && !same ? 'binding' : error,
      received,conflicts:conflicts as unknown as CloudStatus['conflicts'],
    };
  }

  // Startup has two milestones. Neither waits for device registration or a library sync.
  const localReady=Promise.withResolvers<void>();
  const loginReady=Promise.withResolvers<void>();
  let restoring=!!(session.configured && options.credentials);
  const noteSession=()=>!stopped && enabled() && (session.syncRetryAt ?? 0)<=Date.now() ? session.authSession : undefined;
  const notes=noteLeases(store,{
    loginReady:restoring ? loginReady.promise : undefined,
    managed:key=>!!local.state().enabled && !store.library.isZotero(key),
    restoringOffline:()=>retryRestore && offlineRestore && !session.authSession && !!local.state().account,
    session:noteSession,rpc:(op,args)=>session.rpc(op,{...args,key:local.remoteKey(String(args.key))}),
    async transfer(key,auth,rev) {
      while (running) await running.catch(()=>{});
      if (auth!==noteSession()) throw new HttpError(409,'同步状态已改变');
      await exclusive(async()=>{
        const result=await local.sync(session.rpc,local.state().files ? files : undefined,{key,rev})
          .catch(async reason=>{ await handleFailure(reason); throw reason; });
        if (result.received) received++;
        if (result.quotaFailure || result.fileFailure) {
          schedule.fail(Date.now(),0,result.quotaFailure ? 900_000 : 30_000);
          error=result.quotaFailure ? 'textLimit' : 'file';
        }
      });
    },
  });
  function pause() {
    notes.clear();
    db.exec('UPDATE sync_state SET enabled=0');
  }
  async function clearLogin(alreadyEnded=false) {
    pause();
    devices=[];
    schedule.reset();
    retryRestore=false;
    usage=undefined;
    usageChecked=0;
    try { await session.logout(alreadyEnded); }
    catch { error='credential'; }
  }
  function exclusive(fn:()=>Promise<void>) {
    if (running) throw new HttpError(409,'正在同步，请稍后重试');
    running = Promise.resolve().then(fn).finally(() => {running=undefined;});
    return running;
  }

  async function synchronize(manual=false) {
    if (!enabled()) throw new HttpError(409,'请先开启同步');
    if (local.state().files && !session.filesAvailable) throw new HttpError(409,'文件服务未配置');
    const dirty = local.due();
    const cursor = local.state().cursor;
    let finished=false;
    try {
      const result = await local.sync(session.rpc,local.state().files ? files : undefined);
      finished=true;
      if (result.received) received++;
      const retryFiles=result.fileFailure;
      if (result.quotaFailure || retryFiles) {
        schedule.fail(Date.now(),0,result.quotaFailure ? 900_000 : 30_000);
        error = result.quotaFailure ? 'textLimit' : 'file';
      } else {
        schedule.success(Date.now(),dirty || result.received);
        error=undefined;
      }
      if (manual || !usageChecked || (dirty || result.received) && Date.now()-usageChecked>300_000) {
        usageChecked=Date.now();
        // An unavailable meter on an older deployment must not break sync.
        const reply=await session.rpc('text_usage').catch((e:unknown)=>{
          if (e instanceof HttpError && [401,423,429].includes(e.status)) throw e;
          return null;
        });
        const meter=z.object({used:z.int().nonnegative(),limit:z.int().positive()}).safeParse(reply);
        if (meter.success) usage=meter.data;
      }
    } finally {
      // A partial batch can still have committed visible changes before an outage.
      if (!finished && local.state().cursor !== cursor) received++;
    }
  }

  async function attempt(fn:()=>Promise<void>) {
    try { await fn(); }
    catch (e) { await handleFailure(e); }
  }
  async function handleFailure(e:unknown) {
    if (stopped) return;
    schedule.fail(Date.now(),session.syncRetryAt);
    if (e instanceof HttpError && (e.status===401 || e.status===400)) {
      error='login';
      await clearLogin();
    } else if (e instanceof HttpError && e.status===423) {
      error='paused';
      pause();
    } else if (e instanceof HttpError && e.status===429) error='rateLimit';
    else error = e instanceof HttpError && e.status === 502 ? 'configuration' : 'network';
  }

  // A signed-in device can be logged out remotely even with sync paused.
  // Check on foreground and occasionally while idle, never on every UI poll.
  let checkedAt=0;
  async function refreshDevices() {
    devices=await session.devices('devices');
    // With sync disabled there will be no subsequent sync to clear a
    // connection warning left by startup restoration.
    if (!enabled() && error==='network') error=undefined;
  }
  async function checkDevices() {
    checkedAt=Date.now();
    try {
      await refreshDevices();
    } catch (e) {
      if (e instanceof HttpError && e.status===401) {
        error='login';
        await clearLogin(true);
      }
      if (e instanceof CloudOffline || (e instanceof HttpError && e.status===503))
        throw new SignInError('deviceConnection',503);
      throw e;
    }
  }
  async function checkIdleDevice() {
    try { await checkDevices(); } catch { /* An outage must not remove a saved login. */ }
  }
  // Do not perform even a DNS lookup on an unconfigured/local-only install.
  async function restore() {
    retryRestore=true;
    try { await session.restore(localReady.resolve); }
    catch (e) { offlineRestore=e instanceof CloudOffline; throw e; }
    finally {
      restoring=false;
      localReady.resolve();
      loginReady.resolve();
    }
    offlineRestore=false;
    retryRestore=false;
    if (!session.email) return;
    await refreshDevices();
    checkedAt=Date.now();
    if (enabled()) await synchronize();
  }
  if (session.configured && options.credentials) void exclusive(() => attempt(restore));
  const timer = session.configured ? setInterval(() => {
    if (stopped || running) return;
    if (!retryRestore && !enabled()) {
      if (session.email && Date.now()-checkedAt>=600_000) void exclusive(checkIdleDevice);
      return;
    }
    if (!schedule.due(Date.now(),local.due)) return;
    if (retryRestore) void exclusive(() => attempt(restore));
    else void exclusive(() => attempt(synchronize));
  },5000).unref() : undefined;

  async function act(raw:unknown) {
    const input = command.parse(raw);
    if (!session.configured) throw new HttpError(409,'尚未配置云同步');
    if (input.op==='cancelOAuth') { session.cancelOAuth(); return status(); }
    if (input.op==='cancelEmail') { session.stopMail(input.attempt); return status(); }
    if (input.op==='wake') {
      if (!running && enabled() && schedule.wake(Date.now())) await exclusive(()=>attempt(synchronize));
      else if (!running && session.email && !enabled() && Date.now()-checkedAt>=60_000) await exclusive(checkIdleDevice);
      return status();
    }
    await exclusive(async () => {
      if ('session' in input && input.session && input.session!==session.authSession)
        throw new SignInError('session',session.email ? 409 : 401);
      if (input.op==='claimInvite') {
        if (session.email) throw new HttpError(409,'请先退出当前账号');
        await session.claimInvite(input.code,input.email);
        return;
      }
      if (input.op === 'logout') {
        error=undefined;
        await clearLogin();
        return;
      }
      if (input.op === 'oauth' || input.op === 'send' || input.op === 'signup' || input.op === 'verify' || input.op === 'password' || input.op==='finishEmail') {
        if (session.email) throw new HttpError(409,'请先退出当前账号');
        if (input.op === 'send') { await session.send(input.email,input.callbackLocale); return; }
        if (input.op==='oauth' || input.op==='password') session.stopMail();
        try {
          // Don't pause a saved library on an expired link, cancellation or failed login.
          const register=async()=>{ pause(); devices=await session.devices('register'); checkedAt=Date.now(); };
          if (input.op === 'oauth') await session.oauth(input.provider,input.locale,register);
          else if (input.op==='finishEmail') await session.finishEmail(input.attempt,register);
          else {
            if (input.op === 'signup') await session.signup(input.email,input.password,input.callbackLocale);
            else if (input.op === 'verify') await session.verify(input.email,input.code);
            else await session.password(input.email,input.password);
            if (!session.email) return;
            await register();
          }
        } catch (e) {
          if (session.email) await clearLogin();
          throw e;
        }
        retryRestore=false;
        schedule.reset();
        error=undefined;
        return;
      }
      if (!session.email) throw new HttpError(401,'请先登录');
      if (input.op==='deleteAccount' || input.op==='signOutOthers' || input.op==='signOutDevice') {
        try {
          if (input.op==='deleteAccount') {
            const account=session.account!;
            await session.deleteAccount(input.session,input.confirmation);
            error=undefined;
            try { local.forgetDeletedAccount(account); }
            finally { await clearLogin(true); }
          } else {
            devices=await session.signOutDevices(input.session,input.op==='signOutDevice' ? input : undefined);
            checkedAt=Date.now();
          }
        } catch (e) {
          if (e instanceof HttpError && e.status===401) {
            error='login';
            await clearLogin(true);
          }
          throw e;
        }
        return;
      }
      if (input.op==='linkOAuth') {
        await session.linkOAuth(input.session,input.provider,input.locale);
        return;
      }
      if (input.op==='setPassword' || input.op==='reauthenticate' || input.op==='refreshIdentities' || input.op==='unlinkOAuth') {
        try {
          if (input.op==='setPassword') await session.setPassword(input.session,input.password,input.nonce,input.currentPassword);
          else if (input.op==='refreshIdentities') await session.refreshIdentities(input.session);
          else if (input.op==='unlinkOAuth') await session.unlinkOAuth(input.session,input.provider,input.key);
          else await session.reauthenticate(input.session);
        } catch (e) {
          if (e instanceof HttpError && e.status===401) {
            error='login';
            await clearLogin();
          }
          throw e;
        }
        return;
      }
      if (input.op === 'renameDevice') {
        // The RPC binds registration to this device and the signed-in session.
        devices=await session.devices('register',undefined,input.label);
        checkedAt=Date.now();
        return;
      }
      if (input.op==='devices') return checkDevices();
      if (input.op === 'revoke') {
        devices = await session.devices(input.op,input.target);
        return;
      }
      if (input.op === 'enable') {
        if (!session.account || (input.files && !session.filesAvailable)) throw new HttpError(409,'同步配置不可用');
        if (input.files && budget.blocked()===1) throw new HttpError(429,'已达到本机文件同步上限');
        local.enable(session.account,input.files,input.includeChats,input.includeWeb);
      }
      if (!bound()) throw new HttpError(409,'账号与当前资料库不匹配');
      if (input.op === 'pause') { pause(); return; }
      if (input.op === 'resolve') {
        local.resolve(input.key,input.rev,input.generation,input.use,input.sourceRev);
        received++;
      }
      if (enabled() && (session.syncRetryAt ?? 0)>Date.now()) error='rateLimit';
      else if (enabled()) await attempt(()=>synchronize(true));
    });
    return status();
  }
  return {
    configured:session.configured,status,act,notes,
    async startupStatus(wait:boolean):Promise<CloudStatus> {
      if (restoring) await (wait ? loginReady : localReady).promise;
      return {...status(),restoring,portrait:restoring || session.profileSession ? session.portrait : undefined};
    },
    profile(raw:unknown) {
      const input=profileCommand.parse(raw);
      return session.profile(input.session,input.profile,input.refreshPlan,input.includeInfo);
    },
    compare(key:string) {
      if (!bound()) throw new HttpError(403,'请先登录');
      const row = db.prepare('SELECT * FROM sync_conflicts WHERE key=?').get(key);
      if (!row) throw new HttpError(404,'冲突已处理');
      let remote = JSON.parse(String(row.remote)) as Parts;
      const source=String(row.related??key);
      const duplicate=!!row.related;
      const current = snapshot(store,source);
      const missing=!current.meta && key!=='collections' && !key.startsWith('page:') &&
        (duplicate || !db.prepare('SELECT 1 FROM sync_outbox WHERE key=?').get(key));
      function preview(side:Parts, other:Parts) {
        const lines:string[] = [];
        if (key==='collections') {
          const otherPaths=new Set(decodeTree(other).map(n=>n.path));
          lines.push(...decodeTree(side).map(n=>n.path).filter(p=>!otherPaths.has(p)).slice(0,12));
        }
        if (side.title) lines.push(JSON.parse(side.title).title);
        if (duplicate && side.meta) lines.push(JSON.parse(side.meta).url);
        const collection=side.meta && other.meta && (side.collection!==other.collection || side.memberships!==other.memberships)
          ? [side.collection,...JSON.parse(side.memberships ?? '[]')].join(' · ') : undefined;
        if (side.note && (collection===undefined || side.note!==other.note)) lines.push(side.note);
        for (const name of Object.keys(side)) {
          if (side[name] === other[name] || lines.length > 10) continue;
          if (name.startsWith('annotations:')) {
            const item = JSON.parse(side[name]);
            lines.push([JSON.parse(item.anchor).exact,item.comment].filter(Boolean).join(' · '));
          } else if (name.startsWith('turns:')) {
            const item = JSON.parse(side[name]);
            lines.push(item.question + '\n' + item.answer.slice(0,500));
          } else if (name.startsWith('version:') && side[name]!==WEB_LIVE_ARCHIVE) lines.push(side[name].slice(0,500));

        }
        const absent=side===current && missing;
        const purged=!absent && key!=='collections' && !key.startsWith('page:') && !Object.keys(side).length;
        return {text:lines.join('\n\n'),collection,deleted:!!side.trash || purged,purged,missing:absent};
      }
      try {
        validateParts(duplicate ? key.slice(4) : key,remote);
        remote=projectedParts(remote,!!local.state().include_chats,!!local.state().include_web);
      }
      catch { return {local:preview(current,{}),cloud:{text:'',deleted:false,invalid:true}}; }
      return { local:preview(current,remote), cloud:preview(remote,current) };
    },
    async ensurePdf(key:string) {
      if (enabled() && local.state().files && session.filesAvailable) await files.ensurePdf(key);
    },
    async close() {
      clearInterval(timer);
      const releasing=notes.releaseAll();
      stopped=true;
      await Promise.race([releasing,new Promise<void>(resolve=>setTimeout(resolve,1500).unref())]);
      session.close();
      await running?.catch(() => {});
    },
  };
}
