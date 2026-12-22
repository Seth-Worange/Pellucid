import { useEffect, useRef, useState } from 'react';
import { Check, Laptop, LogOut, Pencil, Trash2, X } from 'lucide-react';
import { deletionPhrase, nameLimit, profileText } from '../../../shared/account.ts';
import type { CloudStatus, signInErrors } from '../../../shared/cloud-sync.ts';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { AccountDialog } from './AccountControls.tsx';
import { errorText } from './AccountAuth.tsx';
import { L, type Locale } from './i18n.ts';

type Device=CloudStatus['devices'][number];
type Action={op:'signOutDevice';device:Device} | {op:'signOutOthers'} | {op:'deleteAccount'};
type Props={
  locale:Locale;status:CloudStatus;email:string;session:string;busy:string;waiting:boolean;recheck?:()=>void;
  run:(action:{op:string;[key:string]:unknown})=>Promise<CloudStatus|keyof typeof signInErrors|'unavailable'|undefined>;
};

export function AccountSecurity({locale,status,email,session,busy,waiting,recheck,run}:Props) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [editing,setEditing]=useState<string>();
  const [action,setAction]=useState<Action>();
  const [typed,setTyped]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const checked=useRef(false);
  const current=status.devices.find(d=>d.id===status.device);
  const others=status.devices.filter(d=>d.id!==status.device);
  const rows=current ? [current,...others] : others;
  const phrase=deletionPhrase(email);
  const deleting=action?.op==='deleteAccount';
  const needsLogin=deleting && !!recheck;
  const target=action?.op==='signOutDevice' ? action.device : undefined;
  const validName=!!editing?.trim() && profileText(editing.trim(),nameLimit);
  const signOut=l('退出登录','Sign out');
  const all=l('退出其他设备','Sign out other devices');
  const remove=l('删除账户','Delete account');
  function open(next?:Action) {
    setError('');setNotice('');setTyped('');setAction(next);
  }
  async function execute(op:string,params:Record<string,unknown>={}) {
    if (waiting) return;
    setError('');setNotice('');
    const result=await run({op,session,...params});
    if (!result) return;
    if (op==='devices' && result==='deviceConnection' && rows.length) {
      setNotice(l('暂时无法连接，显示上次的设备列表。','Could not connect. Showing the last known device list.'));
      return;
    }
    if (typeof result==='string') { setError(errorText(locale,result));return; }
    open();
    if (op==='renameDevice') setEditing(undefined);
    if (op==='signOutDevice' && target) setNotice(l('已退出设备“'+target.label+'”','Signed out of “'+target.label+'”'));
    if (op==='signOutOthers') setNotice(l('其他设备已退出登录','Signed out of all other devices'));
  }
  useEffect(()=>{
    if (checked.current || waiting || Date.now()-(status.devicesCheckedAt??0)<60_000) return;
    checked.current=true;
    void execute('devices');
  },[waiting,status.devicesCheckedAt]);
  function confirm() {
    if (!action || waiting) return;
    if (action.op==='deleteAccount') {
      if (recheck) { open();recheck();return; }
      if (typed!==phrase) return;
      void execute(action.op,{confirmation:typed});
    } else if (action.op==='signOutDevice') {
      void execute(action.op,{target:action.device.id,ref:action.device.ref});
    } else void execute(action.op);
  }
  return <>
    <section className="settings-card settings-stack account-devices">
      <div className="section-head">
        <strong>{l('登录设备','Signed-in devices')}</strong>
        <div className="actions">
          {others.length>0 && <button type="button" className="ghost" disabled={waiting}
            onClick={()=>open({op:'signOutOthers'})}>{all}</button>}
          <button type="button" className="icon-btn sm" aria-label={l('刷新设备','Refresh devices')}
            title={l('刷新设备','Refresh devices')} disabled={waiting} onClick={()=>void execute('devices')}>
            <RefreshIcon busy={busy==='devices'}/>
          </button>
        </div>
      </div>
      {rows.map(d=>d===current && editing!==undefined ?
        <form key={d.id} className="cloud-device-form" onSubmit={e=>{
          e.preventDefault();
          if (validName) void execute('renameDevice',{label:editing.trim()});
        }}>
          <Laptop size={16}/><input autoFocus required maxLength={nameLimit} value={editing} disabled={waiting}
            aria-label={l('本机名称','Device name')} onChange={e=>setEditing(e.target.value)}/>
          <button type="submit" className="icon-btn sm" disabled={waiting || !validName}
            aria-label={l('保存名称','Save name')}><Check size={15}/></button>
          <button type="button" className="icon-btn sm" disabled={waiting} onClick={()=>setEditing(undefined)}
            aria-label={l('取消','Cancel')}><X size={15}/></button>
        </form> : <div className="section-head cloud-device-row" key={d.id}>
          <div><Laptop size={17}/><bdi>{d.label}</bdi>
            <small className="muted">{l('最近活动 · ','Last active · ')}{new Date(d.seen).toLocaleString(locale,{dateStyle:'short',timeStyle:'short'})}</small>
          </div>
          {d===current ? <span className="actions">
            <span className="device-current">{l('本机','This device')}</span>
            <button className="icon-btn sm" type="button" title={l('重命名本机','Rename this device')} aria-label={l('重命名本机','Rename this device')}
              disabled={waiting} onClick={()=>setEditing(d.label)}><Pencil size={14}/></button></span> :
            <button type="button" className="ghost device-logout" disabled={waiting || !d.ref}
              title={!d.ref?l('请先更新云端服务','Update the cloud service first'):undefined}
              aria-label={signOut+' · '+d.label} onClick={()=>open({op:'signOutDevice',device:d})}>
              <LogOut size={14}/>{signOut}
            </button>}
        </div>)}
      {notice && <small role="status" className="muted">{notice}</small>}
      {error && !action && <p role="alert" className="error">{error}</p>}
    </section>
    <div className="account-delete-row">
      <button type="button" className="delete-account" aria-haspopup="dialog" disabled={waiting}
        onClick={()=>open({op:'deleteAccount'})}><Trash2 size={15}/>{remove}</button>
    </div>
    {action && <AccountDialog locale={locale} danger pending={busy===action.op}
      disabled={waiting || (deleting && !needsLogin && typed!==phrase)}
      title={needsLogin ? l('删除前请重新登录','Sign in again before deleting') : deleting ? l('永久删除账户？','Permanently delete account?') :
        target ? l('退出这台设备？','Sign out this device?') : l('退出其他设备？','Sign out other devices?')}
      icon={deleting ? <Trash2 size={21}/> : <LogOut size={21}/>}
      description={needsLogin ? l('本机将退出登录并暂停同步，本地资料会保留。请在重新登录后 15 分钟内再次点击「删除账户」并确认。此步骤不会删除账户。',
        'This device will sign out and pause sync. Local data will stay on this device. Sign back in and confirm deletion within 15 minutes. This step will keep your account.') : deleting ?
        l('所有设备将退出登录。账户、云端笔记、批注和文件将被永久删除，无法恢复。已下载的本机资料会保留。重新注册需再次受邀。',
          'All devices will be signed out. Your account, cloud notes, annotations and files will be permanently deleted. Downloaded copies stay on your devices. Signing up again requires a new invitation.') :
        target ? l('“'+target.label+'” 将停止同步，需要重新登录。设备上的本地资料会保留。',
          '“'+target.label+'” will stop syncing and require a new sign-in. Local copies will remain.') :
          l('仅保留本机登录，其他设备和浏览器会话将退出。各设备的本地资料会保留。',
            'Only this device will stay signed in. All other devices and browsers will be signed out. Local copies will remain.')}
      cancel={()=>open()} action={{label:busy===action.op ? l('处理中…','Working…') :
        needsLogin ? l('退出并重新登录','Sign out and sign in again') : deleting ? l('永久删除账户','Permanently delete account') : target ? signOut : all,run:confirm}}>
      {deleting && !needsLogin && <label className="account-delete-confirm">
        {l('输入以下文字以确认','Type the following to confirm')}
        <code dir="ltr">{phrase}</code>
        <input autoFocus dir="ltr" value={typed} autoCapitalize="none" spellCheck={false} autoComplete="off"
          disabled={!!busy} onChange={e=>{setTyped(e.target.value);setError('');}}/>
      </label>}
      {error && <p role="alert" className="error">{error}</p>}
    </AccountDialog>}
  </>;
}
