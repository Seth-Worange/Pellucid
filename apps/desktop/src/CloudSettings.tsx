import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, Cloud, CloudCheck, FileText, Globe, LogOut, MessagesSquare } from 'lucide-react';
import { AccountSecurity } from './AccountSecurity.tsx';
import { hubUnavailable } from './hub-client.ts';
import { adminConsoleUrl, signInErrors, type CloudStatus, type OAuthProvider } from '../../../shared/cloud-sync.ts';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, type Locale } from './i18n.ts';
import { AccountDialog, AccountInfo } from './AccountControls.tsx';
import { cachedStatus, passwordSaved, rememberStatus } from './account-profile.ts';
import { AccountCard, formatCloudBytes } from './AccountCard.tsx';
import { AccountIdentities, AccountLogin, AccountPassword, LoginWindow } from './AccountAuth.tsx';
import type { Plan } from '../../../shared/account.ts';

type Api = <T>(path:string,token:string,body?:unknown,method?:string,signal?:AbortSignal) => Promise<T>;
type Connection = {locale:Locale;token:string;api:Api};
type Props = Connection & {view:'account'|'sync';reviewNote?:string;navigate:()=>void;onSignIn:()=>void};
type LoginProps = Connection & {close:()=>void;openAccount:()=>void};
type Command = {op:string; [key:string]:unknown};
type Version = {text:string;collection?:string;deleted:boolean;purged?:boolean;missing?:boolean};
type Versions = {local:Version;cloud:Version & {invalid?:boolean}};

function sameAccount(a?:CloudStatus,b?:CloudStatus) {
  return a?.authSession===b?.authSession && a?.profileSession===b?.profileSession && a?.email===b?.email;
}

function matchesConflict(status:CloudStatus|undefined,row:CloudStatus['conflicts'][number]) {
  return status?.conflicts.some(c=>c.key===row.key && c.rev===row.rev && c.generation===row.generation && c.sourceRev===row.sourceRev);
}

export function CloudSettings(props:Props) {
  return <CloudAccountSettings key={props.token} {...props}/>;
}

export function SignInDialog(props:LoginProps) {
  return <CloudAccountSettings key={props.token} {...props} view="login"/>;
}

function CloudAccountSettings(props:Props | (LoginProps & {view:'login'})) {
  const {locale,token,api,view}=props;
  const syncView=view==='sync';
  const [linkTarget,setLinkTarget]=useState<OAuthProvider>();
  const l = (zh:string,en:string) => L(locale,zh,en);
  const [status,setStatus] = useState<CloudStatus|undefined>(()=>view==='account' ? cachedStatus(token) : undefined);
  const currentStatus=useRef(status);
  const [files,setFiles] = useState(false);
  const [chats,setChats] = useState(false);
  const [web,setWeb] = useState(false);
  const [usageVersion,setUsageVersion]=useState(0);
  const [deleted,setDeleted]=useState(false);
  const [busy,setBusy] = useState('');
  const [error,setError] = useState('');
  const [readError,setReadError] = useState<Error>();
  const [retry,setRetry] = useState(0);
  const [confirm,setConfirm] = useState<{message:string; action:Command;title?:string;label?:string;scope?:string}>();
  const [compare,setCompare] = useState<CloudStatus['conflicts'][number] & Versions>();
  const lifetime=useRef(0);
  const readSequence=useRef(0);
  const compareSequence=useRef(0);
  const operating=useRef(false);
  const applyStatus=useCallback((next?:CloudStatus)=>{
    const previous=currentStatus.current;
    currentStatus.current=next;
    if (next || previous?.authSession) rememberStatus(token,next);
    if (!next || !sameAccount(previous,next)) {
      compareSequence.current++;
      setConfirm(undefined);
      if (previous?.email || !next) setLinkTarget(undefined);
      setCompare(undefined);
      if (next?.email) setDeleted(false);
      setFiles(next?.files ?? false);
      setChats(next?.includeChats ?? false);
      setWeb(next?.includeWeb ?? false);
    } else {
      if (previous?.enabled && !next.enabled) {
        setChats(next.includeChats ?? false);
        setWeb(next.includeWeb ?? false);
        setFiles(next.files);
      }
      setCompare(value=>value && matchesConflict(next,value) ? value : undefined);
    }
    setStatus(next);
  },[token]);
  const read = useCallback((signal?:AbortSignal) => api<CloudStatus>('/v1/cloud/status',token,undefined,'GET',signal),[api,token]);
  const cancelMail=useCallback((attempt:string)=>api('/v1/cloud/action',token,{op:'cancelEmail',attempt}),[api,token]);
  const onPlan=useCallback((session:string,plan:Plan)=>{
    const current=currentStatus.current;
    if (current?.profileSession!==session || operating.current) return;
    applyStatus({...current,plan});
    const id=++readSequence.current;
    void read().then(next=>{
      if (id===readSequence.current && next.profileSession===session) applyStatus(next);
    }).catch(()=>{}); // The regular local status poll will retry.
  },[applyStatus,read]);
  useLayoutEffect(()=>{
    setBusy('');setError('');setReadError(undefined);
    return ()=>{
      lifetime.current++;
      readSequence.current++;
      compareSequence.current++;
      currentStatus.current=undefined;
      operating.current=false;
    };
  },[applyStatus,read]);
  const awaitingMail=status?.mail?.state==='waiting';
  useLayoutEffect(() => {
    if (busy) return;
    let open = true;
    let timer: number | undefined;
    const controller=new AbortController();
    let backoff = 2000;
    async function reload() {
      if (!open || operating.current) return;
      let delay = awaitingMail ? 1200 : 5000;
      const id=++readSequence.current;
      try {
        const next=await read(controller.signal);
        if (open && id===readSequence.current) {applyStatus(next);setReadError(undefined);backoff=2000;}
      } catch (e) {
        if (open && id===readSequence.current) {
          // Preserve login attempts and form drafts across transient failures.
          if (!hubUnavailable(e)) applyStatus(undefined);
          setReadError(e instanceof Error ? e : new Error(String(e)));
          delay=backoff;
          backoff=Math.min(backoff*2,30_000);
        }
      }
      if (open) timer=window.setTimeout(reload,delay);
    }
    void reload();
    return () => {open=false; controller.abort(); window.clearTimeout(timer);};
  },[read,busy,applyStatus,awaitingMail,retry]);
  const runAuth=(action:Command)=>run(action,true);
  async function run(action:Command,auth=false) {
    if (operating.current || !status || !currentStatus.current || !sameAccount(status,currentStatus.current)) return;
    operating.current=true;
    const id=lifetime.current;
    readSequence.current++;
    compareSequence.current++;
    setError('');
    setReadError(undefined);
    setBusy(action.op);
    setConfirm(undefined);
    setCompare(undefined);
    if (action.op==='logout') applyStatus(undefined);
    try {
      const result = await api<CloudStatus>('/v1/cloud/action',token,auth ? action : {...action,session:status.authSession});
      if (id!==lifetime.current) {
        if ((action.op==='send' || action.op==='signup') && result.mail) void cancelMail(result.mail.attempt).catch(()=>{});
        return;
      }
      applyStatus(result);
      if (action.op==='setPassword' && result.profileSession) passwordSaved(result.profileSession);
      if (action.op==='sync' || action.op==='enable' || action.op==='setPassword') {
        setUsageVersion(value=>value+1);
      }
      setCompare(undefined);
      if (action.op==='deleteAccount' && !result.email) setDeleted(true);
      if (action.op === 'logout' || action.op === 'enable') setFiles(false);
      window.dispatchEvent(new Event('pellucid-cloud-check'));
      return result;
    } catch (e) {
      if (id!==lifetime.current) return;
      if (auth) {
        const reason=e instanceof Error ? e.cause : undefined;
        return typeof reason==='string' && Object.hasOwn(signInErrors,reason) ? reason as keyof typeof signInErrors : 'unavailable' as const;
      }
      applyStatus(undefined);
      setError(locale === 'zh' && e instanceof Error ? e.message : 'Could not complete the operation. Check your connection and try again.');
    } finally {
      if (id===lifetime.current) {operating.current=false;setBusy('');}
    }
  }
  async function inspect(row:CloudStatus['conflicts'][number]) {
    const current=currentStatus.current;
    if (operating.current || !current?.email || !sameAccount(status,current) || !matchesConflict(current,row)) return;
    const id=++compareSequence.current;
    const isCurrent=()=>id===compareSequence.current && matchesConflict(currentStatus.current,row);
    setConfirm(value=>value?.action.op==='resolve' ? undefined : value);
    setCompare(undefined);
    try {
      const data = await api<Versions>('/v1/cloud/compare?key='+encodeURIComponent(row.key),token);
      if (isCurrent()) setCompare({...row,...data});
    } catch (e) {if (isCurrent()) setError(String(e));}
  }
  const requestedReview=useRef(props.view==='sync' ? props.reviewNote : undefined);
  const reviewedRow=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    if (!requestedReview.current || !status?.email) return;
    const row=status.conflicts.find(c=>c.key===requestedReview.current);
    requestedReview.current=undefined;
    if (row) void inspect(row);
  },[status]);
  useLayoutEffect(()=>{
    reviewedRow.current?.scrollIntoView({block:'center'});
  },[compare]);
  const waiting = !!busy || !!status?.syncing || !!readError;
  const retryRead = readError && <div className="section-head">
    {!error && <span role="status">{hubUnavailable(readError)
      ? l('本地服务暂未响应，正在重试…','Local service unavailable. Retrying…')
      : l('暂时无法读取账户，正在重试…','Account unavailable. Retrying…')}</span>}
    <button type="button" className="tool-btn" onClick={()=>setRetry(n=>n+1)}>
      <RefreshIcon/>{l('重试','Retry')}
    </button>
  </div>;
  const syncing = busy==='sync' || busy==='enable' || busy==='resolve' || (status?.syncing && !status.oauthPending);
  const cancelOAuth=()=>api('/v1/cloud/action',token,{op:'cancelOAuth'});
  const linkAfterLogin=!!(linkTarget && status?.email && status.authSession && !status.error &&
    status.oauthProviders?.includes(linkTarget) && !status.linkedProviders?.includes(linkTarget));
  const presented=useRef(false);
  useLayoutEffect(()=>{
    if (props.view!=='login' || !status) return;
    if (!status.email) { presented.current=true; return; }
    if (busy || status.syncing || linkAfterLogin) return;
    if (!presented.current || status.error) props.openAccount();
    else props.close();
  },[props,status,busy,linkAfterLogin]);
  if (props.view==='login') {
    const browser=busy==='oauth' || busy==='linkOAuth' || !!status?.oauthPending;
    return <LoginWindow locale={locale} close={props.close} cancel={browser ? cancelOAuth : undefined}
      locked={!!busy && !browser && busy!=='send'}>
      {retryRead}
      {!status || (status.email && !linkAfterLogin) ? !readError && <span role="status">{l('正在读取账户…','Loading account…')}</span> :
       <AccountLogin key={status.authSession ?? 'login'} linkTarget={linkTarget} setLinkTarget={setLinkTarget}
         account={linkAfterLogin && status.authSession && status.email ? {session:status.authSession,email:status.email} : undefined}
         locale={locale} busy={busy} waiting={waiting} retryAt={status.retryAt} run={runAuth}
         oauthProviders={status.oauthProviders} oauthPending={status.oauthPending} mail={status.mail} cancelMail={cancelMail}
         cancelOAuth={cancelOAuth}/>}
    </LoginWindow>;
  }
  function openAdmin() {
    const current=currentStatus.current;
    if (operating.current || !sameAccount(status,current) || current?.admin!==true || !current.profileSession || current.error==='login') return;
    const url=adminConsoleUrl(current.adminUrl);
    if (!url) return;
    const bridge=(window as unknown as {pellucidDesktop?:{openExternal?:(url:string)=>Promise<boolean>}}).pellucidDesktop;
    if (bridge?.openExternal) void bridge.openExternal(url);
    else window.open(url,'_blank','noopener,noreferrer');
  }
  const failure = status?.error && {
    paused:l('管理员暂停了此账号的同步。恢复后可重新开启，本机资料不受影响。','Sync was paused by an administrator. You can enable it again when restored. Your local library is unchanged.'),
    binding:l('这个资料库已绑定其他账号。请使用原账号登录。','This library belongs to another account. Sign in with the original account.'),
    login:l('登录已失效，请重新登录。','Session expired. Sign in again.'),
    credential:l('本机登录凭据未能清除，请重新登录后再次退出。','Could not clear saved sign-in data. Sign in and sign out again.'),
    configuration:l('云端服务未能完成请求，请稍后重试。','The cloud service could not complete the request. Try again later.'),
    network:l('同步中断，改动已保存在本机，将自动重试。','Changes saved locally. Sync will retry automatically.'),
    file:l('部分文件未同步。请检查源文件和连接，稍后将自动重试。','Some files are pending. Check the originals and your connection. Sync will retry.'),
    textLimit:l('文字同步空间不足。未同步的改动保留在本机。','Cloud text storage is full. Pending edits are safe on this device.'),
    rateLimit:l('已达到传输限制，稍后会自动继续。本机改动已保留。','Transfer limit reached. Local edits are saved and sync will resume automatically.'),
  }[status.error];
  const loggingOut=confirm?.action.op==='logout';
  function signOut(recheck=false) {
    if (!status?.email) return;
    const effect=l(`将退出本机上的 ${status.email}，并停止同步。本机资料会保留。`,
      `Signing out of ${status.email} will stop sync on this device. Local files and notes will be kept.`);
    setConfirm({action:{op:'logout'},title:recheck ? l('需要重新登录','Sign in again') : undefined,
      message:recheck ? l('请在重新登录后 15 分钟内完成此操作。','Complete this action within 15 minutes of signing in again. ')+effect : effect});
  }
  const recheck=status?.recentLogin===false ? ()=>signOut(true) : undefined;
  const enabling=confirm?.action.op==='enable';
  const scope=l('网页链接、Markdown 正文、PDF 条目和提取的文字、笔记、批注、合集及阅读进度',
    'Web links, Markdown content, PDF entries and extracted text, notes, annotations, collections and reading progress');
  const privacy=l('同步内容在传输时会加密。由于未采用端到端加密，云端服务仍可读取这些内容。',
    'Data is encrypted in transit. Sync does not use end-to-end encryption, so the service can read synced content.');
  const timing=l('开启后，改动通常会在几秒内开始同步。空闲时会定期检查更新，也可随时点「立即同步」。',
    'Changes usually start syncing within seconds. Pellucid checks periodically when idle. Select Sync now to check immediately.');
  const enableLabel=status?.syncBound ? l('恢复同步','Resume sync') : l('开启同步','Enable sync');
  const syncOptions=[
    {id:'web',label:l('网页离线正文','Offline web text'),icon:Globe,value:status?.enabled ? !!status.includeWeb : web,set:setWeb,
      message:l('离线正文和批注引用的历史版本','Offline text and versions referenced by highlights')},
    {id:'chats',label:l('问答与收录','Conversations and saved answers'),icon:MessagesSquare,value:status?.enabled ? !!status.includeChats : chats,set:setChats,
      message:l('问答、收录和整理依据','Conversations, saved answers and note sources')},
    {id:'files',label:l('图片和 PDF 原件','Images and original PDFs'),icon:FileText,value:status?.enabled ? status.files : files,set:setFiles,
      message:l('资料库中的图片和 PDF 原件','Images and original PDFs in the library')},
  ].filter(option=>option.id!=='files' || status?.filesAvailable);
  const syncLabel=syncing ? l('正在同步…','Syncing…') : !status?.enabled ? (status?.syncBound ? l('已暂停','Paused') : l('未开启','Off')) :
    status.conflicts.length ? l(`${status.conflicts.length} 处冲突`,`${status.conflicts.length} conflicts`) :
    status.pending ? l(`${status.pending} 项待同步`,`${status.pending} pending`) :
    status.blocked ? l(`${status.blocked} 项未同步`,`${status.blocked} not synced`) :
    status.lastSync ? l('上次同步 ','Last sync ')+new Date(status.lastSync).toLocaleString(locale,{dateStyle:'short',timeStyle:'short'}) : l('尚未同步','Not synced yet');
  const upToDate=status?.enabled && status.lastSync && !status.pending && !status.blocked && !status.conflicts.length && !failure && !syncing;
  return <div className="settings-stack cloud-settings" aria-busy={waiting}>
    {deleted && !status?.email && <p role="status">{l('账户已删除。本机资料已保留，云端文件将自动清理。','Account deleted. Local data was kept. Cloud files are scheduled for removal.')}</p>}
    {(error || failure) && <p className="error" role="alert">{error || failure}</p>}
    {retryRead}
    {!status ? !readError && !error && <span role="status">{l('正在读取账户…','Loading account…')}</span> :
      !status.email ? <section className="settings-card section-head account-signed-out">
        <strong><img src="/assets/pellucid-mark.svg" alt=""/>{syncView ? l('云端同步','Cloud sync') : l('Pellucid 账户','Pellucid account')}</strong>
        <button className="primary" type="button" aria-haspopup="dialog" onClick={props.onSignIn}>{l('登录或注册','Sign in or sign up')}</button>
      </section> : <>
        <AccountCard storageOnly={syncView} key={status.authSession ?? status.profileSession ?? status.email} email={status.email} locale={locale} api={api} token={token}
          openAdmin={status.admin===true && status.profileSession && status.error!=='login' && adminConsoleUrl(status.adminUrl) && !confirm ? openAdmin : undefined}
          plan={status.plan ?? 'free'} onPlan={onPlan} session={status.profileSession} usageVersion={usageVersion} waiting={waiting && busy!=='devices'}
          textUsage={status.textUsage} signOut={()=>signOut()}>
          {data=><>
          {status.email && status.authSession && status.error!=='login' && status.error!=='binding' &&
            <AccountIdentities linkTarget={linkTarget} setLinkTarget={setLinkTarget} identities={status.identities} locale={locale} busy={busy} waiting={waiting || !!confirm} retryAt={status.retryAt} run={runAuth}
              session={status.authSession} email={status.email} profileSession={status.profileSession} oauthProviders={status.oauthProviders} oauthPending={status.oauthPending}
              linkedProviders={status.linkedProviders} cancelOAuth={cancelOAuth} recheck={recheck}/>}
          {status.email && status.authSession && status.error!=='login' && <AccountPassword locale={locale} busy={busy} waiting={waiting || !!confirm}
            passwordSet={data?.passwordSet} resetAllowed={status.resetAllowed} retryAt={status.retryAt} run={runAuth} session={status.authSession} email={status.email} recheck={recheck}/>}
          <button className="ghost account-entry" type="button" onClick={props.navigate} disabled={waiting}>
            <Cloud size={16}/>{l('云端同步','Cloud sync')}<span className="muted">
              {data && <>{formatCloudBytes(data.quota.stored)} / {formatCloudBytes(data.quota.limit)} · </>}{syncLabel}
            </span><ChevronRight size={16}/>
          </button>
          </>}
        </AccountCard>
        {syncView && status.error !== 'binding' && <section className="settings-card settings-stack sync-options">
          <div className="section-head">
            <strong>{l('资料同步','Library sync')}
              <AccountInfo label={l('同步内容与隐私','Sync scope and privacy')}
                text={[timing,scope+l('。Zotero 资料留在本机。','. Zotero stays on this device.'),privacy].join(' ')}/>
            </strong>
            {status.enabled && <button className="ghost" type="button" disabled={waiting} onClick={()=>void run({op:'pause'})}>{l('暂停同步','Pause sync')}</button>}
          </div>
          {!status.profileSession && status.textUsage && <div className="section-head">
            <span>{l('云端文字空间','Cloud text storage')}</span>
            <span>{formatCloudBytes(status.textUsage.used)} / {formatCloudBytes(status.textUsage.limit)}</span>
          </div>}
          {!!status.blocked && <div className="sync-blocked" role="status">
            <p>{l(`${status.blocked} 项内容过大或格式不受支持，已保留在本机。修改后会自动重试。`,
              `${status.blocked} ${status.blocked===1?'item':'items'} could not sync due to size or format. Changes stay on this device. Editing an item retries it.`)}</p>
            {status.blockedTitles?.map((title,i)=><div key={i}>{title===null ? l('合集','Collections') : title || l('未命名资料','Untitled item')}</div>)}
            {status.blockedTitles && status.blocked>status.blockedTitles.length && <div>{l(`另有 ${status.blocked-status.blockedTitles.length} 项`,`And ${status.blocked-status.blockedTitles.length} more`)}</div>}
          </div>}
          <div className="sync-switches">
            {syncOptions.map(({id,label,value,icon:Icon,set,message})=>
              <div className="section-head" key={id}>
                <label htmlFor={'sync-'+id}><Icon size={16}/>{label}</label>
                <button type="button" id={'sync-'+id} role="switch" className="toggle-switch" aria-checked={value}
                  disabled={waiting} onClick={()=>{
                    if (!status.enabled) {set(!value);return;}
                    const action={op:'enable',merge:true,files:status.files,
                      [id==='web'?'includeWeb':id==='chats'?'includeChats':'files']:!value};
                    setConfirm({action,title:value ? l(`停止同步${label}？`,`Stop syncing ${label}?`) : l(`同步${label}？`,`Sync ${label}?`),
                      label:value ? l('停止同步','Stop syncing') : l('开启同步','Enable sync'),
                      scope:value ? undefined : message,
                      message:value ? l('仅在这台设备上停止同步此类内容。本机和云端已有的副本都会保留。','This stops syncing these items on this device. Existing local and cloud copies will be kept.') :
                        l('开启后，本机和云端会自动同步这类内容。','These items will sync automatically between this device and the cloud.')});
                  }}><span className="toggle-knob"/></button>
              </div>)}
          </div>
          {status.fileLimit && <p role="status">{l('文件同步已暂停，请检查用量限制。','File sync paused. Check usage limits.')}</p>}
          {status.fileUnavailable && <p role="status">{l('文件服务暂不可用，仅同步文本和记录。','File service unavailable. Syncing text and records only.')}</p>}
          <div className="section-head cloud-sync-row">
            <div className="actions" role="status">{upToDate ? <CloudCheck size={16}/> : <Cloud size={16}/>}{syncLabel}</div>
            {status.enabled ? <button type="button" className="tool-btn" disabled={waiting} onClick={()=>void run({op:'sync'})}>
              <RefreshIcon busy={busy==='sync'}/>{l('立即同步','Sync now')}</button> :
              <button type="button" className="primary" disabled={waiting} onClick={()=>{
                const selected=[scope,...syncOptions.filter(o=>o.value).map(o=>o.message)].join(l('、',', '));
                setConfirm({title:status.syncBound ? l('在这台设备上恢复同步？','Resume sync on this device?') : l('在这台设备上开启同步？','Enable sync on this device?'),
                  label:enableLabel,scope:selected,
                  action:{op:'enable',merge:true,files:!!status.filesAvailable && files,includeChats:chats,includeWeb:web},
                  message:l('本机会上传所选资料，也会接收云端已有的资料。你在这里修改或删除的内容，也会在同一账户的其他同步设备上更新。',
                    'This device will upload selected items and receive existing items from the cloud. Edits and deletions also apply to other devices syncing with this account.')});
              }}>{enableLabel}</button>}
          </div>
        </section>}
        {syncView && status.conflicts.length>0 && <section className="settings-card settings-stack">
          <strong>{l('同步冲突','Sync conflicts')}</strong>
          {status.conflicts.map(row=><div className="settings-stack" key={row.key} ref={compare?.key===row.key ? reviewedRow : undefined}>
            <div className="section-head"><span>{row.title || l('资料库变更','Library changes')}{row.key.startsWith('web:') && l(' · 同一网址',' · Same URL')}</span>
              <button type="button" className="tool-btn" aria-expanded={compare?.key===row.key}
                onClick={()=>compare?.key===row.key ? setCompare(undefined) : void inspect(row)}>
                {compare?.key===row.key ? l('收起','Collapse') : l('查看','Review')}</button></div>
            {compare?.key===row.key && compare.rev===row.rev && compare.generation===row.generation &&
              <div className="sync-versions">{(['local','cloud'] as const).map(use=>
              <div key={use} className="settings-stack">
                <strong>{use==='local'?l('本机','This device'):l('云端','Cloud')}{compare[use].missing ? l(' · 尚未导入',' · Not imported') : compare[use].purged ? l(' · 已彻底删除',' · Permanently deleted') : compare[use].deleted && l(' · 在回收站',' · In Trash')}
                  {compare[use].collection!==undefined && <span className="sync-collection">{l('合集','Collection')} · {compare[use].collection || l('未整理','Unfiled')}</span>}
                </strong>
                {use==='cloud' && compare.cloud.invalid && <p className="error" role="alert">{l('云端数据格式异常，无法应用','Cloud data is invalid and cannot be applied.')}</p>}
                {compare[use].text && <textarea rows={7} readOnly aria-label={use==='local'?l('本机版本','Local version'):l('云端版本','Cloud version')} value={compare[use].text}/>}
                {!compare[use].missing && <div><button type="button" disabled={waiting || (use==='cloud' && compare.cloud.invalid)} onClick={()=>setConfirm({
                  ...(compare[use].purged && {title:l('确认彻底删除？','Delete permanently?'),label:l('彻底删除','Delete permanently')}),
                  message:compare[use].purged ? (use==='cloud' ?
                    l('将永久删除这台设备上的资料，包括未同步的笔记、批注和问答。无法撤销。','This permanently deletes the local copy, including unsynced notes, annotations and conversations.') :
                    l('将永久删除云端和其他同步设备上的资料，包括云端的新修改。无法撤销。','This permanently deletes the cloud copy and its latest edits across syncing devices.')) :
                    compare.local.missing ? l('将云端版本导入本机？原有云端资料会保留。','Import the cloud version on this device? The cloud copy will be kept.') :
                    use==='local' ? l('按本机版本处理冲突？云端冲突内容将被覆盖。','Resolve using this device? Conflicting cloud edits will be replaced.') :
                    l('按云端版本处理冲突？本机冲突内容将被覆盖。','Resolve using the cloud? Conflicting local edits will be replaced.'),
                  action:{op:'resolve',key:row.key,rev:row.rev,generation:row.generation,sourceRev:row.sourceRev,use}
                })}>{compare[use].purged ? l('确认删除','Confirm deletion') : use==='local'?l('保留本机版本','Keep local'):compare.local.missing?l('重试导入','Retry import'):l('保留云端版本','Keep cloud')}</button></div>}
              </div>)}</div>}
          </div>)}
        </section>}
        {!syncView && status.authSession && <AccountSecurity key={status.authSession} locale={locale} status={status}
          session={status.authSession} email={status.email} busy={busy} waiting={waiting || !!confirm} run={runAuth}
          recheck={recheck ? async ()=>{
            const next=await run({op:'logout'});
            if (next && typeof next!=='string' && !next.email && !next.error) props.onSignIn();
          } : undefined}/>}
      </>}
    {confirm && <AccountDialog locale={locale} danger={!enabling} disabled={waiting}
      title={confirm.title ?? (loggingOut ? l('退出登录？','Sign out?') : l('处理同步冲突？','Resolve conflict?'))}
      description={confirm.message} cancel={()=>setConfirm(undefined)}
      icon={loggingOut ? <LogOut size={22}/> : enabling ? <Cloud size={22}/> : <AlertTriangle size={22}/>}
      action={{label:confirm.label ?? (loggingOut ? l('退出登录','Sign out') : l('确认覆盖','Replace')),
        run:()=>void run(confirm.action)}}>
      {confirm.scope && <div className="sync-consent">
        <dl>
          <dt>{l('当前账户','Account')}</dt><dd><bdi>{status?.email}</bdi></dd>
          <dt>{l('同步内容','Content')}</dt><dd>{confirm.scope}{l('。不含 Zotero 资料。','. Excludes Zotero items.')}</dd>
        </dl>
        <p>{privacy}</p>
      </div>}
    </AccountDialog>}
  </div>;
}
