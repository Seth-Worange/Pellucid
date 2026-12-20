import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronRight, Cloud, CloudCheck, FileText, Globe, Laptop, LogOut, MessagesSquare, Pencil, X } from 'lucide-react';
import { nameLimit, profileText } from '../../../shared/account.ts';
import { adminConsoleUrl, signInErrors, type CloudStatus, type OAuthProvider } from '../../../shared/cloud-sync.ts';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, type Locale } from './i18n.ts';
import { AccountDialog, AccountInfo } from './AccountControls.tsx';
import { updateTitleAccount } from './account-profile.ts';
import { AccountCard, formatCloudBytes } from './AccountCard.tsx';
import { AccountIdentities, AccountLogin, AccountPassword, LoginWindow } from './AccountAuth.tsx';
import type { Plan } from '../../../shared/account.ts';

type Api = <T>(path:string,token:string,body?:unknown) => Promise<T>;
type Connection = {locale:Locale;token:string;api:Api};
type Props = Connection & {view:'account'|'sync';navigate:()=>void;onSignIn:()=>void};
type LoginProps = Connection & {close:()=>void;openAccount:()=>void};
type Command = {op:string; [key:string]:unknown};
type Version = {text:string;deleted:boolean};
type Versions = {local:Version;cloud:Version & {invalid?:boolean}};

function sameAccount(a?:CloudStatus,b?:CloudStatus) {
  return a?.authSession===b?.authSession && a?.profileSession===b?.profileSession && a?.email===b?.email;
}

function matchesConflict(status:CloudStatus|undefined,row:CloudStatus['conflicts'][number]) {
  return status?.conflicts.some(c=>c.key===row.key && c.rev===row.rev && c.generation===row.generation);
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
  const [status,setStatus] = useState<CloudStatus>();
  const currentStatus=useRef<CloudStatus>(undefined);
  const [files,setFiles] = useState(false);
  const [chats,setChats] = useState(false);
  const [web,setWeb] = useState(false);
  const [usageVersion,setUsageVersion]=useState(0);
  const [deviceName,setDeviceName]=useState<string>();
  const [busy,setBusy] = useState('');
  const [error,setError] = useState('');
  const [readError,setReadError] = useState('');
  const [confirm,setConfirm] = useState<{message:string; action:Command;title?:string;label?:string}>();
  const [compare,setCompare] = useState<CloudStatus['conflicts'][number] & Versions>();
  const lifetime=useRef(0);
  const readSequence=useRef(0);
  const compareSequence=useRef(0);
  const operating=useRef(false);
  const applyStatus=useCallback((next?:CloudStatus)=>{
    const previous=currentStatus.current;
    currentStatus.current=next;
    if (next || previous?.authSession) updateTitleAccount(next);
    if (!next || !sameAccount(previous,next)) {
      compareSequence.current++;
      setConfirm(undefined);
      if (previous?.email || !next) setLinkTarget(undefined);
      setCompare(undefined);
      setDeviceName(undefined);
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
  },[]);
  const read = useCallback(() => api<CloudStatus>('/v1/cloud/status',token),[api,token]);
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
    applyStatus(undefined);
    setBusy('');setError('');setReadError('');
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
    let open = true;
    let loading=false;
    async function reload() {
      if (!open || loading || operating.current) return;
      loading=true;
      const id=++readSequence.current;
      try {
        const next=await read();
        if (open && id===readSequence.current) {applyStatus(next);setReadError('');}
      } catch (e) {
        if (open && id===readSequence.current) {
          applyStatus(undefined);
          setReadError(e instanceof Error ? e.message : String(e));
        }
      } finally {loading=false;}
    }
    if (!busy) reload();
    const timer = !busy && window.setInterval(reload,awaitingMail ? 1200 : 5000);
    return () => {open=false; if (timer) window.clearInterval(timer);};
  },[read,busy,applyStatus,awaitingMail]);
  const runAuth=(action:Command)=>run(action,true);
  async function run(action:Command,auth=false) {
    if (operating.current || !status || !currentStatus.current || !sameAccount(status,currentStatus.current)) return;
    operating.current=true;
    const id=lifetime.current;
    readSequence.current++;
    compareSequence.current++;
    setError('');
    setReadError('');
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
      if ((action.op==='sync' || action.op==='enable') && (result.files || result.fileLimit)) {
        setUsageVersion(value=>value+1);
      }
      setCompare(undefined);
      if (action.op==='renameDevice' || action.op==='logout') setDeviceName(undefined);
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
  const waiting = !!busy || !!status?.syncing;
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
      {readError ? <p className="error" role="alert">{l('暂时无法读取账户，正在重试…','Account unavailable. Retrying…')}</p> :
       !status || (status.email && !linkAfterLogin) ? <span role="status">{l('正在读取账户…','Loading account…')}</span> :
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
    configuration:l('请检查云端服务配置。','Check the cloud service configuration.'),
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
      message:recheck ? l('修改密码或登录方式需要在登录后 15 分钟内完成。','Change your password or sign-in methods within 15 minutes of signing in. ')+effect : effect});
  }
  const recheck=status?.recentLogin===false ? ()=>signOut(true) : undefined;
  const removing=confirm?.action.op==='revoke';
  const enabling=confirm?.action.op==='enable';
  const scope=l('网页链接、Markdown 正文、PDF 条目、批注、笔记、合集和阅读进度','Web links, Markdown text, PDF entries, highlights, notes, collections and reading progress');
  const privacy=l('Zotero 资料留在本机。云端数据未做端到端加密。','Zotero stays local. Cloud data is not end-to-end encrypted.');
  const syncOptions=[
    {id:'web',label:l('网页离线正文','Offline web text'),icon:Globe,value:status?.enabled ? !!status.includeWeb : web,set:setWeb,
      message:l('离线正文和批注引用的历史版本','Offline text and versions referenced by highlights')},
    {id:'chats',label:l('问答与收录','Conversations and saved answers'),icon:MessagesSquare,value:status?.enabled ? !!status.includeChats : chats,set:setChats,
      message:l('问答、收录和整理依据','Conversations, saved answers and note sources')},
    {id:'files',label:l('图片和 PDF 原件','Images and original PDFs'),icon:FileText,value:status?.enabled ? status.files : files,set:setFiles,
      message:l('资料库中的图片和 PDF 原件','Images and original PDFs in the library')},
  ].filter(option=>option.id!=='files' || status?.filesAvailable);
  const syncLabel=syncing ? l('正在同步…','Syncing…') : !status?.enabled ? l('未开启','Off') :
    status.conflicts.length ? l(`${status.conflicts.length} 处冲突`,`${status.conflicts.length} conflicts`) :
    status.pending ? l(`${status.pending} 项待同步`,`${status.pending} pending`) :
    status.lastSync ? l('上次同步 ','Last sync ')+new Date(status.lastSync).toLocaleString(locale,{dateStyle:'short',timeStyle:'short'}) : l('尚未同步','Not synced yet');
  return <div className="settings-stack cloud-settings" aria-busy={waiting}>
    {(error || readError || failure) && <p className="error" role="alert">{error || readError || failure}</p>}
    {!status ? <span role="status">{l('正在读取账号…','Loading account…')}</span> :
      !status.email ? <section className="settings-card section-head account-signed-out">
        <strong><img src="/assets/pellucid-mark.svg" alt=""/>{syncView ? l('云端同步','Cloud sync') : l('Pellucid 账户','Pellucid account')}</strong>
        <button className="primary" type="button" aria-haspopup="dialog" onClick={props.onSignIn}>{l('登录或注册','Sign in or sign up')}</button>
      </section> : <>
        <AccountCard storageOnly={syncView} key={status.authSession ?? status.profileSession ?? status.email} email={status.email} locale={locale} api={api} token={token}
          openAdmin={status.admin===true && status.profileSession && status.error!=='login' && adminConsoleUrl(status.adminUrl) && !confirm ? openAdmin : undefined}
          plan={status.plan ?? 'free'} onPlan={onPlan} session={status.profileSession} usageVersion={usageVersion} waiting={waiting}
          signOut={()=>signOut()}>
          {status.authSession && status.error!=='login' && status.error!=='binding' &&
            <AccountIdentities linkTarget={linkTarget} setLinkTarget={setLinkTarget} identities={status.identities} locale={locale} busy={busy} waiting={waiting || !!confirm} retryAt={status.retryAt} run={runAuth}
              session={status.authSession} email={status.email} profileSession={status.profileSession} oauthProviders={status.oauthProviders} oauthPending={status.oauthPending}
              linkedProviders={status.linkedProviders} cancelOAuth={cancelOAuth} recheck={recheck}/>}
          {status.authSession && status.error!=='login' && <AccountPassword locale={locale} busy={busy} waiting={waiting || !!confirm}
            retryAt={status.retryAt} run={runAuth} session={status.authSession} email={status.email} recheck={recheck}/>}
          <button className="ghost account-entry" type="button" onClick={props.navigate} disabled={waiting}>
            <Cloud size={16}/>{l('云端同步','Cloud sync')}<span className="muted">{syncLabel}</span><ChevronRight size={16}/>
          </button>
        </AccountCard>
        {syncView && status.error !== 'binding' && <section className="settings-card settings-stack sync-options">
          <div className="section-head">
            <strong>{l('资料同步','Library sync')}
              <AccountInfo label={l('同步内容与隐私','Sync scope and privacy')} text={scope+l('。','. ')+privacy}/>
            </strong>
            {status.enabled && <button className="ghost" type="button" disabled={waiting} onClick={()=>void run({op:'pause'})}>{l('暂停同步','Pause sync')}</button>}
          </div>
          {status.textUsage && <div className="account-quota">
            <div className="section-head"><span>{l('云端文字空间','Cloud text storage')}</span>
              <span>{formatCloudBytes(status.textUsage.used)} <span className="muted">/ {formatCloudBytes(status.textUsage.limit)}</span></span>
            </div>
            <div className="account-meter" role="meter" aria-label={l('文字用量','Text usage')}
              aria-valuenow={Math.min(status.textUsage.used,status.textUsage.limit)} aria-valuemin={0} aria-valuemax={status.textUsage.limit}>
              <i style={{width:Math.min(100,100*status.textUsage.used/status.textUsage.limit)+'%'}}/>
            </div>
          </div>}
          {!!status.blocked && <p role="status">{l(`${status.blocked} 项过大或格式异常，暂留本机，编辑后重试。`,
            `${status.blocked} items are too large or invalid. They remain local and will retry after editing.`)}</p>}
          <div className="sync-switches">
            {syncOptions.map(({id,label,value,icon:Icon,set,message})=>
              <div className="section-head" key={id}>
                <label htmlFor={'sync-'+id}><Icon size={16}/>{label}</label>
                <button type="button" id={'sync-'+id} role="switch" className="toggle-switch" aria-checked={value}
                  disabled={waiting} onClick={()=>{
                    if (!status.enabled) {set(!value);return;}
                    const action={op:'enable',merge:true,files:status.files,
                      [id==='web'?'includeWeb':id==='chats'?'includeChats':'files']:!value};
                    setConfirm({action,title:value ? l('停止同步','Stop syncing') : l('开启同步','Enable sync'),
                      label:value ? l('停止同步','Stop syncing') : l('开启同步','Enable sync'),
                      message:value ? l(`停止在本机同步「${label}」？已有副本将保留。`,`Stop syncing ${label.toLowerCase()} here? Existing copies will be kept.`) :
                        l(`将与 ${status.email} 同步${message}。`,`Sync ${message.toLowerCase()} with ${status.email}. `)+privacy});
                  }}><span className="toggle-knob"/></button>
              </div>)}
          </div>
          {status.fileLimit && <p role="status">{l('文件同步已暂停，请检查用量限制。','File sync paused. Check usage limits.')}</p>}
          {status.fileUnavailable && <p role="status">{l('文件服务暂不可用，仅同步文本和记录。','File service unavailable. Syncing text and records only.')}</p>}
          <div className="section-head cloud-sync-row">
            <div className="actions" role="status">{status.enabled ? <CloudCheck size={16}/> : <Cloud size={16}/>}{syncLabel}</div>
            {status.enabled ? <button type="button" className="tool-btn" disabled={waiting} onClick={()=>void run({op:'sync'})}>
              <RefreshIcon busy={busy==='sync'}/>{l('立即同步','Sync now')}</button> :
              <button type="button" className="primary" disabled={waiting} onClick={()=>{
                const selected=[scope,...syncOptions.filter(o=>o.value).map(o=>o.message)].join(l('、',', '));
                setConfirm({title:l('合并并开启同步？','Merge and enable sync?'),label:l('合并并开启','Merge and enable'),
                  action:{op:'enable',merge:true,files:!!status.filesAvailable && files,includeChats:chats,includeWeb:web},
                  message:l(`与 ${status.email} 合并并同步${selected}。`,`Merge and sync with ${status.email}. Included data is ${selected}. `)+privacy});
              }}>{l('开启同步','Enable sync')}</button>}
          </div>
        </section>}
        {syncView && status.conflicts.length>0 && <section className="settings-card settings-stack">
          <strong>{l('同步冲突','Sync conflicts')}</strong>
          {status.conflicts.map(row=><div className="settings-stack" key={row.key}>
            <div className="section-head"><span>{row.title || l('资料库变更','Library changes')}</span>
              <button type="button" className="tool-btn" onClick={()=>void inspect(row)}>{l('查看','Review')}</button></div>
            {compare?.key===row.key && compare.rev===row.rev && compare.generation===row.generation && (['local','cloud'] as const).map(use=>
              <div key={use} className="settings-stack">
                <strong>{use==='local'?l('本机','This device'):l('云端','Cloud')}{compare[use].deleted && l(' · 已删除',' · Deleted')}</strong>
                {use==='cloud' && compare.cloud.invalid && <p className="error" role="alert">{l('云端数据格式异常，无法应用','Cloud data is invalid and cannot be applied.')}</p>}
                {compare[use].text && <textarea rows={4} readOnly aria-label={use} value={compare[use].text}/>}
                <div><button type="button" disabled={waiting || (use==='cloud' && compare.cloud.invalid)} onClick={()=>setConfirm({
                  message:use==='local' ? l('按本机版本处理冲突？云端冲突内容将被覆盖。','Resolve using this device? Conflicting cloud edits will be replaced.') :
                    l('按云端版本处理冲突？本机冲突内容将被覆盖。','Resolve using the cloud? Conflicting local edits will be replaced.'),
                  action:{op:'resolve',key:row.key,rev:row.rev,generation:row.generation,use}
                })}>{use==='local'?l('保留本机版本','Keep local'):l('保留云端版本','Keep cloud')}</button></div>
              </div>)}
          </div>)}
        </section>}
        {!syncView && <section className="settings-card settings-stack account-devices">
          <div className="section-head"><strong>{l('登录设备','Devices')}</strong>
            <button type="button" className="icon-btn" aria-label={l('刷新设备','Refresh devices')} disabled={waiting} onClick={()=>void run({op:'devices'})}><RefreshIcon busy={busy==='devices'}/></button></div>
          {status.devices.map(d=>d.id===status.device && deviceName!==undefined ?
            <form key={d.id} className="cloud-device-form" onSubmit={e=>{
              e.preventDefault();
              if (!waiting && deviceName.trim() && profileText(deviceName.trim(),nameLimit)) void run({op:'renameDevice',label:deviceName.trim()});
            }}>
              <Laptop size={16}/><input autoFocus required maxLength={nameLimit} value={deviceName} disabled={waiting}
                aria-label={l('本机名称','Device name')} onChange={e=>setDeviceName(e.target.value)}/>
              <button type="submit" className="icon-btn sm" disabled={waiting || !deviceName.trim() || !profileText(deviceName.trim(),nameLimit)}
                aria-label={l('保存名称','Save name')}><Check size={15}/></button>
              <button type="button" className="icon-btn sm" disabled={waiting} onClick={()=>setDeviceName(undefined)}
                aria-label={l('取消','Cancel')}><X size={15}/></button>
            </form> : <div className="section-head cloud-device-row" key={d.id}>
            <div><Laptop size={16}/><bdi>{d.label}</bdi><small className="muted">{new Date(d.seen).toLocaleString(locale,{dateStyle:'short',timeStyle:'short'})}</small></div>
            {d.id===status.device ? <span className="actions muted">{l('本机','This device')}
              <button className="icon-btn sm" type="button" title={l('重命名本机','Rename this device')} aria-label={l('重命名本机','Rename this device')}
                disabled={waiting} onClick={()=>setDeviceName(d.label)}><Pencil size={14}/></button></span> :
              <button type="button" className="ghost" disabled={waiting} onClick={()=>setConfirm({message:l('停止这台设备的云端访问？设备上的本地副本会保留。','Revoke cloud access? Local copies on that device will remain.'),action:{op:'revoke',target:d.id}})}>{l('移除','Remove')}</button>}
          </div>)}
        </section>}
      </>}
    {confirm && <AccountDialog locale={locale} danger={!enabling} disabled={waiting}
      title={confirm.title ?? (loggingOut ? l('退出登录？','Sign out?') : removing ? l('移除设备？','Remove device?') : l('处理同步冲突？','Resolve conflict?'))}
      description={confirm.message} cancel={()=>setConfirm(undefined)}
      icon={loggingOut ? <LogOut size={22}/> : enabling ? <Cloud size={22}/> : <AlertTriangle size={22}/>}
      action={{label:confirm.label ?? (loggingOut ? l('退出登录','Sign out') : removing ? l('移除设备','Remove device') : l('确认覆盖','Replace')),
        run:()=>void run(confirm.action)}}/>}
  </div>;
}
