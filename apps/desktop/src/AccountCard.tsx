import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Cloud, ExternalLink, LogOut, Pencil, ShieldCheck } from 'lucide-react';
import { nameLimit, validProfile, type AccountData, type Plan, type Profile } from '../../../shared/account.ts';
import { AccountAvatar, AvatarCrop, avatarPixels, readPhoto, savedPhoto } from './AccountAvatar.tsx';
import { cachedAccount, invalidateAccount, readAccount, rememberAccount, titleAccount, type AccountApi } from './account-profile.ts';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { L, type Locale } from './i18n.ts';

type ProfileResult = AccountData & {plan?:Plan};
type Props = {
  locale:Locale; email:string; plan:Plan; session?:string; token:string;
  usageVersion:number; storageOnly:boolean;
  onPlan:(session:string,plan:Plan)=>void;
  api:AccountApi;
  waiting:boolean; signOut:()=>void; openAdmin?:()=>void;
  children?:(data?:AccountData)=>ReactNode;
  textUsage?:AccountData['textUsage'];
};

export function formatCloudBytes(n:number) {
  const power=n>=1e9 ? 3 : n>=1e6 ? 2 : n>=1e3 ? 1 : 0;
  return Number((n/1000**power).toFixed(2))+' '+['B','KB','MB','GB'][power];
}

const size=formatCloudBytes;

export function AccountCard({locale,email,plan,session,token,api,waiting,signOut,usageVersion,onPlan,openAdmin,children,storageOnly,textUsage}:Props) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [data,setData]=useState<AccountData | undefined>(()=>cachedAccount(session));
  const [draft,setDraft]=useState<Profile>();
  const [busy,setBusy]=useState<'load'|'save'|'image'>();
  const [error,setError]=useState<number|'image'|'invalid'|'plan'>();
  const file=useRef<HTMLInputElement>(null);
  const preview=useRef<HTMLCanvasElement>(null);
  const [photo,setPhoto]=useState<{frame:HTMLCanvasElement;id:number}>();
  const sequence=useRef(0);
  const seenUsage=useRef(usageVersion);
  const load=useCallback(async (profile?:Profile,refreshPlan=false,force=false)=>{
    if (!session) return;
    const id=++sequence.current;
    const background=!profile && !refreshPlan && !!cachedAccount(session);
    if (!background) setBusy(profile?'save':'load');
    setError(undefined);
    try {
      const result:ProfileResult=await (profile || refreshPlan
        ? api<ProfileResult>('/v1/cloud/profile',token,{session,profile,refreshPlan,includeInfo:refreshPlan})
        : readAccount(api,token,session,force));
      if (profile || refreshPlan) rememberAccount(session,result);
      if (sequence.current===id) {
        if (result.plan) onPlan(session,result.plan);
        else if (refreshPlan) setError('plan');
        setData(cachedAccount(session)??result);
        if (!background) {
          setDraft(undefined);
          setPhoto(undefined);
        }
      }
    } catch (err) {
      if (sequence.current===id) {
        const code=err instanceof Error && typeof err.cause==='number' ? err.cause : 502;
        if (code===401 || code===409) invalidateAccount(session);
        if (code===401) { setDraft(undefined); setData(undefined); setPhoto(undefined); }
        setError(code);
      }
    } finally {
      if (!background && sequence.current===id) setBusy(undefined);
    }
  },[api,session,token,onPlan]);
  useEffect(()=>{
    void load();
    return ()=>{sequence.current++;};
  },[load]);
  useEffect(()=>{
    if (usageVersion===seenUsage.current || draft || busy) return;
    seenUsage.current=usageVersion;
    void load(undefined,false,true);
  },[usageVersion,draft,busy,load]);
  const profile=draft ?? data?.profile;
  const badge=titleAccount();
  const pixels=profile ? profile.avatar : session && badge?.profileSession===session ? badge.pixels : undefined;
  const name=profile?.displayName || email.split('@')[0];
  const quota=data?.quota;
  const text=textUsage??data?.textUsage;
  const textSpace=text && <div className="account-quota">
    <div className="section-head"><span>{l('云端文字空间','Cloud text storage')}</span>
      <span>{size(text.used)} <span className="muted">/ {size(text.limit)}</span></span>
    </div>
    <div className="account-meter" role="meter" aria-label={l('文字用量','Text usage')}
      aria-valuenow={Math.min(text.used,text.limit)} aria-valuemin={0} aria-valuemax={text.limit}>
      <i style={{width:Math.min(100,100*text.used/text.limit)+'%'}}/>
    </div>
  </div>;
  const lowSpace=quota && quota.reserved>=quota.limit*.9;
  const remaining=quota && size(Math.max(0,quota.limit-quota.reserved));
  const hasChanges=!!photo || (draft && data && (draft.displayName.trim()!==data.profile.displayName ||
    draft.avatar!==data.profile.avatar));
  const changeImage=profile?.avatar ? l('编辑头像','Edit picture') : l('更换头像','Change picture');
  const edit=l('编辑资料','Edit profile');
  const refresh=l('刷新资料、会员等级和用量','Refresh profile, plan and usage');
  const logout=l('退出登录','Sign out');
  const blocked=!!busy || waiting;
  const conflict=error===409;
  const stale=error===503 && !!data && !draft;
  async function pick(image:File) {
    if (!data || blocked || conflict) return;
    const id=++sequence.current;
    setBusy('image');
    setError(undefined);
    try {
      const frame=await readPhoto(image);
      if (sequence.current!==id) return;
      setPhoto({frame,id});
      setDraft(draft ?? data.profile);
    } catch { if (sequence.current===id) setError('image'); }
    finally { if (sequence.current===id) setBusy(undefined); }
  }
  const message=error==='image' ? l('请选择 5 MB 以内的 JPG、PNG 或 WebP 图片。','Choose a JPG, PNG or WebP image up to 5 MB.') :
    error==='plan' ? l('会员等级和登录方式暂未刷新，请重试。','Could not refresh your plan and sign-in methods. Try again.') :
    error==='invalid' ? l('请检查昵称中的特殊字符。','Check your name for unsupported characters.') :
    error===401 ? l('登录已失效，请重新登录。','Session expired. Sign in again.') :
    error===503 && draft ? l('未能确认保存结果，请检查网络或代理设置。','Could not confirm changes. Check your network or proxy settings.') :
    error===503 ? l('无法刷新资料，请检查网络或代理设置。','Could not refresh your profile. Check your network or proxy settings.') :
    error===429 ? l('今天的修改次数已达上限。','Daily profile edit limit reached.') :
    conflict ? l('其他设备已修改资料。重新加载会放弃本次编辑。','Profile changed on another device. Reloading discards your edits.') :
    error ? l('暂时无法访问个人资料，请重试。','Profile unavailable. Try again.') : '';
  const feedback=stale ? <small role="status" className="muted">
    {l('正在显示上次的资料，请检查网络或代理后刷新。','Showing your last saved profile. Check your network or proxy, then refresh.')}
  </small> : message && <p role="alert" className="error">{message}</p>;

  if (storageOnly) return session ? <section className="settings-card settings-stack account-space" aria-busy={!!busy}>
    <div className="account-quota">
      <div className="section-head">
        <strong><Cloud size={16}/>{l('云端文件空间','Cloud file storage')}</strong>
        <div className="actions">
          {quota && <span>{size(quota.stored)} <span className="muted">/ {size(quota.limit)}</span></span>}
          <button type="button" className="icon-btn sm" aria-label={refresh} title={refresh}
            disabled={blocked} onClick={()=>void load(undefined,true)}><RefreshIcon busy={busy==='load'}/></button>
        </div>
      </div>
      {quota && <>
        <div className="account-meter" role="meter" aria-label={l('已占用额度','Quota used')}
          aria-valuemin={0} aria-valuenow={Math.min(quota.reserved,quota.limit)} aria-valuemax={quota.limit}
          aria-valuetext={size(quota.reserved)+' / '+size(quota.limit)}>
          <i style={{width:Math.min(100,100*quota.stored/quota.limit)+'%'}}/>
          <i style={{width:Math.min(100,100*(quota.reserved-quota.stored)/quota.limit)+'%'}}/>
        </div>
        <div className="section-head muted">
          <span>{l('PDF 和图片','PDFs and images')}</span>
          <span className={lowSpace?'quota-warning':undefined}>
            {quota.reserved>=quota.limit ? l('上传额度已用完','Upload limit reached') :
              lowSpace ? l('仅剩 '+remaining,'Only '+remaining+' left') : l('剩余额度 ','Available ')+remaining}
          </span>
        </div>
        {quota.reserved>quota.stored && <small className="muted">
          {l('另有 '+size(quota.reserved-quota.stored)+' 上传预扣，含失败或重传。',size(quota.reserved-quota.stored)+' reserved for uploads, including retries and failures.')}
        </small>}
      </>}
    </div>
    {textSpace}
    {feedback}
  </section> : null;

  return <section className="settings-card settings-stack account-card" aria-busy={!!busy}>
    <input type="file" hidden ref={file} accept="image/png,image/jpeg,image/webp" aria-label={changeImage}
      onChange={e=>{const img=e.target.files?.[0];e.target.value='';if(img)void pick(img);}}/>
    {photo ? <AvatarCrop key={photo.id} photo={photo.frame} preview={preview} locale={locale}
      disabled={blocked || conflict} pick={()=>file.current?.click()}/> : <div className="account-identity">
      <AccountAvatar pixels={pixels} name={name} plan={plan} changeImage={changeImage}
        disabled={!data || blocked || conflict} pick={()=>{
          if (!profile?.avatar) return file.current?.click();
          setDraft(profile);
          setPhoto({frame:savedPhoto(profile.avatar),id:++sequence.current});
        }}/>
      <div className="account-name">
        <strong dir="auto">{name}{plan==='free' && <small className="account-free">Free</small>}</strong>
        <span className="muted" dir="ltr">{email}</span>
      </div>
      {!draft && <div className="actions account-tools">
        {data && <button type="button" className="tool-btn" aria-label={edit} title={edit} disabled={blocked}
          onClick={()=>{sequence.current++;setError(undefined);setDraft(data.profile);}}>
          <Pencil size={14}/><span>{edit}</span></button>}
        {session && <button type="button" className="icon-btn sm" aria-label={l('刷新账户和登录方式','Refresh account and sign-in methods')}
          title={l('刷新账户和登录方式','Refresh account and sign-in methods')} disabled={blocked} onClick={()=>void load(undefined,true)}><RefreshIcon busy={busy==='load'}/></button>}
        <button type="button" className="icon-btn sm account-logout" title={logout} aria-label={logout} onClick={signOut} disabled={!!draft || busy==='save' || waiting}><LogOut size={16}/></button>
      </div>}
    </div>}
    {draft && <form className="settings-stack account-editor" onSubmit={e=>{
      e.preventDefault();
      if (blocked || conflict || !hasChanges) return;
      const next={...draft,displayName:draft.displayName.trim()};
      if (photo) {
        if (!preview.current) return;
        try { next.avatar=avatarPixels(preview.current); } catch { setError('image'); return; }
      }
      if (!validProfile(next)) { setError('invalid'); return; }
      void load(next);
    }}>
      <label>{l('昵称','Display name')}
        <input autoFocus={!photo} value={draft.displayName} placeholder={email.split('@')[0]} readOnly={!!busy || conflict}
          maxLength={nameLimit} onChange={e=>setDraft({...draft,displayName:e.target.value})}/></label>
      <div className="section-head">
        {draft.avatar || photo ? <button type="button" className="ghost" disabled={!!busy || conflict} onClick={()=>{
          if (photo) setPhoto(undefined);
          else setDraft({...draft,avatar:null});
          setError(undefined);
        }}>
          {photo ? l('撤销更换','Undo change') : l('移除头像','Remove picture')}</button> : <span/>}
        <div className="actions">
          <button type="button" disabled={!!busy} onClick={()=>{setPhoto(undefined);setDraft(undefined);setError(undefined);if(conflict) void load();}}>{l('取消','Cancel')}</button>
          {conflict ? <button type="button" disabled={blocked} onClick={()=>void load()}>{l('重新加载','Reload')}</button> :
            <button type="submit" disabled={blocked || !hasChanges} className="primary">{busy==='save'?l('保存中…','Saving…'):l('保存资料','Save profile')}</button>}
        </div>
      </div>
    </form>}
    {feedback}
    {!draft && children?.(data)}
    {openAdmin && !draft && <button type="button" className="ghost account-entry" disabled={blocked} onClick={openAdmin}>
      <ShieldCheck size={16}/>{l('管理后台','Admin console')}<ExternalLink size={15}/>
    </button>}
  </section>;
}
