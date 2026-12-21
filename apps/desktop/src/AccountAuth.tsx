import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { Check, ChevronDown, ChevronRight, Eye, EyeOff, Github, KeyRound, Link2, Mail, X } from 'lucide-react';
import { signInErrors, validNewPassword, type CloudStatus, type OAuthProvider } from '../../../shared/cloud-sync.ts';
import { L, type Locale } from './i18n.ts';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { AccountDialog, AccountInfo } from './AccountControls.tsx';
import './account-auth.css';

type SignInError = keyof typeof signInErrors | 'unavailable';
type Props = {
  locale:Locale; busy:string; waiting:boolean; retryAt:CloudStatus['retryAt'];
  recheck?:()=>void;
  run:(action:{op:string;[key:string]:unknown})=>Promise<CloudStatus|SignInError|undefined>;
};

export function errorText(locale:Locale,reason:SignInError) {
  if (reason==='unavailable') return L(locale,'操作未确认，请检查网络和账号状态。','Could not confirm the result. Check your connection and account status.');
  const [zh,en]=signInErrors[reason];
  return L(locale,zh,en);
}

function useCountdown(until=0) {
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    setNow(Date.now());
    if (until<=Date.now()) return;
    const timer=window.setInterval(()=>{
      const time=Date.now();
      setNow(time);
      if (time>=until) window.clearInterval(timer);
    },1000);
    return ()=>window.clearInterval(timer);
  },[until]);
  return Math.max(0,Math.ceil((until-now)/1000));
}

function PasswordField({locale,title,waiting,inputRef,name,extra}:Pick<Props,'locale'|'waiting'> & {
  title:string;inputRef?:RefObject<HTMLInputElement|null>;name?:'newPassword'|'repeatPassword';extra?:ReactNode;
}) {
  const [visible,setVisible]=useState(false);
  const id=useId();
  const toggle=visible ? L(locale,'隐藏密码','Hide password') : L(locale,'显示密码','Show password');
  return <div className="account-password-field">
    <div><label htmlFor={id}>{title}</label>{extra}</div>
    <div>
      <input id={id} ref={inputRef} name={name} type={visible?'text':'password'} required maxLength={512}
        placeholder={name==='newPassword' ? L(locale,'至少 8 个字符','At least 8 characters') : undefined}
        autoComplete={name?'new-password':'current-password'} readOnly={waiting} spellCheck={false} autoCapitalize="none"/>
      <button type="button" className="icon-btn sm" aria-label={toggle+' · '+title} title={toggle} aria-controls={id}
        onClick={()=>setVisible(value=>!value)}>{visible ? <EyeOff size={16}/> : <Eye size={16}/>}</button>
    </div>
  </div>;
}

function NewPassword({locale,waiting}:Pick<Props,'locale'|'waiting'>) {
  return <>
    <PasswordField locale={locale} name="newPassword" title={L(locale,'新密码','New password')} waiting={waiting}/>
    <PasswordField locale={locale} name="repeatPassword" title={L(locale,'确认新密码','Confirm new password')} waiting={waiting}/>
  </>;
}

function readNewPassword(form:HTMLFormElement,locale:Locale,fail:(message:string)=>void) {
  const field=form.elements.namedItem('newPassword') as HTMLInputElement;
  const repeat=form.elements.namedItem('repeatPassword') as HTMLInputElement;
  if (!validNewPassword(field.value)) {
    fail(errorText(locale,'newPassword'));
    field.focus();
  } else if (field.value!==repeat.value) {
    fail(L(locale,'两次输入的密码不一致。','Passwords do not match.'));
    repeat.select();
  } else return field.value;
}

type LoginProps=Props & Pick<CloudStatus,'oauthProviders'|'oauthPending'> & {cancelOAuth:()=>Promise<unknown>};
const providerName={google:'Google',github:'GitHub'};

function ProviderMark({name}:{name:OAuthProvider}) {
  return name==='google' ? <span className="account-google" aria-hidden="true"/> : <Github size={20} aria-hidden="true"/>;
}

function useProviderAuth({locale,waiting,run,oauthPending,cancelOAuth}:LoginProps,setError:(message:string)=>void,session?:string) {
  const [opening,setOpening]=useState<OAuthProvider>();
  const [cancelling,setCancelling]=useState(false);
  async function start(provider:OAuthProvider) {
    if (waiting || opening || oauthPending) return;
    setError('');
    setOpening(provider);
    try {
      const result=await run(session ? {op:'linkOAuth',session,provider,locale} : {op:'oauth',provider,locale});
      if (typeof result==='string' && result!=='oauthCancelled') setError(errorText(locale,result));
    } finally {setOpening(undefined);}
  }
  async function cancel() {
    setCancelling(true);
    try { await cancelOAuth(); }
    catch { setError(errorText(locale,'unavailable')); }
    finally {setCancelling(false);}
  }
  return {provider:opening ?? oauthPending,start,cancel,cancelling};
}

type LinkIntent={linkTarget?:OAuthProvider;setLinkTarget:(target?:OAuthProvider)=>void};

function linkNotice(locale:Locale,key:OAuthProvider,email:string) {
  return L(locale,`确认后，您选择的 ${providerName[key]} 账户将可以登录 ${email}，并访问其中的资料。`,
    `The ${providerName[key]} account you select will be able to sign in to ${email} and access its data.`);
}

export function AccountIdentities(props:LoginProps & LinkIntent & Pick<CloudStatus,'linkedProviders'|'identities'|'profileSession'> & {session:string;email:string}) {
  const {locale,waiting,oauthProviders,linkedProviders,identities,session,email,run,linkTarget,setLinkTarget}=props;
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [error,setError]=useState('');
  const [unlink,setUnlink]=useState<string>();
  const {provider,start,cancel,cancelling}=useProviderAuth(props,setError,session);
  const target=identities?.find(i=>i.key===unlink && i.removable);
  const canLink=linkTarget && oauthProviders?.includes(linkTarget) && !linkedProviders?.includes(linkTarget);
  useEffect(()=>{
    if (linkTarget && !canLink) setLinkTarget();
  },[linkTarget,canLink,setLinkTarget]);
  async function manage(details?:{provider:OAuthProvider;key:string}) {
    setError('');
    setUnlink(undefined);
    const result=await run(details ? {op:'unlinkOAuth',session,...details} : {op:'refreshIdentities',session});
    if (typeof result==='string') setError(errorText(locale,result));
  }
  if (!oauthProviders?.length) return null;
  return <div className="account-identities" role="group" aria-label={l('登录方式','Sign-in methods')}>
    <div className="section-head">
      <strong>{l('登录方式','Sign-in methods')}
        <AccountInfo label={l('关于登录方式','About sign-in methods')} text={l('关联后，即使用不同邮箱，也能登录同一账户。请保留至少一种可登录主邮箱的方式。','Link another email to sign in to this account. Keep a verified sign-in for your primary email.')}/>
      </strong>
      {!props.profileSession && <button type="button" className="icon-btn sm" disabled={waiting || !!provider} aria-label={l('刷新登录方式','Refresh sign-in methods')}
        onClick={()=>void manage()}><RefreshIcon busy={props.busy==='refreshIdentities'}/></button>}
    </div>
    <div className="account-methods">
      {oauthProviders.map(key=>{
        const name=providerName[key];
        const linked=linkedProviders?.includes(key);
        const item=identities?.find(i=>i.provider===key);
        return <div className="account-method" key={key}>
          <ProviderMark name={key}/>
          <div><span>{name}</span>{item?.emailHint && <bdi className="muted" dir="ltr">{item.emailHint}</bdi>}</div>
          {linked ? <>
            <span className="account-linked"><Check size={14}/>{l('已关联','Linked')}</span>
            {item?.removable && <button type="button" className="ghost" disabled={waiting || !!provider}
              aria-label={l('解除关联 ','Unlink ')+name} onClick={props.recheck ?? (()=>setUnlink(item.key))}>{l('解绑','Unlink')}</button>}
          </> : <button className="ghost account-connect" type="button" disabled={waiting || !!provider}
              aria-label={l('关联 ','Link ')+name} onClick={props.recheck ?? (()=>{setError('');setLinkTarget(key);})}>
            <Link2 size={14}/>{l('关联','Link')}</button>}
        </div>;
      })}
    </div>
    {provider && <div className="account-link-action">
      <span role="status">{l('请在浏览器中选择 '+providerName[provider]+' 账户','Choose your '+providerName[provider]+' account in the browser')}</span>
      <button type="button" disabled={cancelling} onClick={cancel}>{l('停止等待','Stop waiting')}</button>
    </div>}
    {canLink && linkTarget && !provider && <AccountDialog locale={locale} icon={<ProviderMark name={linkTarget}/>}
      title={l('关联 ','Link ')+providerName[linkTarget]} disabled={waiting}
      description={linkNotice(locale,linkTarget,email)}
      cancel={()=>setLinkTarget()} action={{label:l('继续关联','Continue'),run:()=>{setLinkTarget();void start(linkTarget);}}}/>}
    {target && <AccountDialog locale={locale} icon={<ProviderMark name={target.provider}/>} danger disabled={waiting}
      title={l('解除关联 ','Unlink ')+providerName[target.provider]+'?'}
      description={l(`移除 ${target.emailHint || providerName[target.provider]} 这项登录方式。Pellucid 账户 ${email} 和资料将保留。`,
        `Remove ${target.emailHint || providerName[target.provider]} as a sign-in method. Your Pellucid account ${email} and its data will be kept.`)}
      cancel={()=>setUnlink(undefined)} action={{label:l('解除关联','Unlink'),run:()=>void manage({provider:target.provider,key:target.key})}}/>}
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
}

export function LoginWindow({locale,close,cancel,locked,children}:{
  locale:Locale;close:()=>void;cancel?:()=>Promise<unknown>;locked:boolean;children:ReactNode;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const outside=useRef(false);
  const [closing,setClosing]=useState(false);
  const [failed,setFailed]=useState(false);
  useLayoutEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>node.close();
  },[]);
  async function dismiss() {
    if (locked || closing) return;
    if (cancel) {
      setClosing(true);
      try {await cancel();}
      catch {setClosing(false);setFailed(true);return;}
    }
    close();
  }
  const label=L(locale,'关闭登录窗口','Close sign-in');
  return <dialog ref={dialog} lang={locale} className="sign-in-dialog cloud-settings" data-liquid-glass="modal"
    aria-label={L(locale,'Pellucid 账户','Pellucid account')} onKeyDown={event=>event.stopPropagation()}
    onCancel={event=>{event.preventDefault();void dismiss();}}
    onPointerDown={event=>{outside.current=event.target===event.currentTarget;}}
    onClick={event=>{if (outside.current && event.target===event.currentTarget) void dismiss();outside.current=false;}}>
    <div className="sign-in-content">
      <button type="button" className="icon-btn sm sign-in-close" title={label} aria-label={label}
        disabled={locked || closing} onClick={dismiss}><X size={16}/></button>
      {children}
      {failed && cancel && <p className="error" role="alert">{L(locale,'取消失败，请重试。','Could not cancel. Try again.')}</p>}
    </div>
  </dialog>;
}

export function AccountLogin(props:LoginProps & LinkIntent & {
  account?:{session:string;email:string};
  mail?:CloudStatus['mail']; cancelMail:(attempt:string)=>Promise<unknown>;
}) {
  const {locale,busy,waiting,retryAt,run,oauthProviders,linkTarget,setLinkTarget,mail,cancelMail,account}=props;
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [mode,setMode]=useState<'password'|'verify'|'signup'>('password');
  const [sent,setSent]=useState(false);
  const [manual,setManual]=useState(false);
  const [error,setError]=useState('');
  const [choice,setChoice]=useState<OAuthProvider>();
  const {provider,start,cancel,cancelling}=useProviderAuth(props,setError,account?.session);
  const available=oauthProviders?.filter(name=>name!==linkTarget);
  const emailId=useId();
  const email=useRef<HTMLInputElement>(null);
  const login=useRef<HTMLInputElement>(null);
  const invite=useRef<HTMLInputElement>(null);
  const [redeemed,setRedeemed]=useState('');
  const [inviting,setInviting]=useState(false);
  async function redeem() {
    const input=email.current;
    if (!input?.reportValidity() || waiting) return;
    const code=invite.current?.value.replace(/[\s-]/g,'').toLowerCase()??'';
    if (!/^[a-f0-9]{32}$/.test(code)) {
      setError(errorText(locale,'inviteCode'));
      invite.current?.focus();
      return;
    }
    setError('');
    const address=input.value.trim();
    const result=await run({op:'claimInvite',email:address,code});
    if (typeof result==='string') setError(errorText(locale,result));
    else if (result) {setRedeemed(address);setInviting(false);}
  }
  const [codeLength,setCodeLength]=useState(0);
  const [attempt,setAttempt]=useState<string>();
  const claimed=useRef<string|undefined>(undefined);
  const signup=mode==='signup';
  const verify=mode==='verify';
  const activeMail=attempt && mail?.attempt===attempt ? mail : undefined;
  const manualEntry=verify && (manual || (sent && !activeMail) || activeMail?.state==='expired');
  const sendWait=useCountdown(verify || signup ? retryAt?.send : 0);
  const wait=useCountdown(verify ? retryAt?.verify : signup ? 0 : retryAt?.password);
  useLayoutEffect(()=>{
    if (!provider && !choice && !account && !manualEntry) {
      const input=email.current;
      (input?.value && login.current ? login.current : input)?.focus({preventScroll:true});
    }
  },[mode,provider,choice,account,manualEntry]);
  useEffect(()=>{
    if (!attempt) return;
    return ()=>{if (claimed.current!==attempt) void cancelMail(attempt).catch(()=>{});};
  },[attempt,cancelMail]);
  useEffect(()=>{
    if (!activeMail || activeMail.state!=='ready' || !verify || waiting || wait || claimed.current===activeMail.attempt) return;
    claimed.current=activeMail.attempt;
    setError('');
    void run({op:'finishEmail',attempt:activeMail.attempt}).then(result=>{
      if (typeof result==='string') {
        setError(errorText(locale,result));
        setAttempt(undefined);
        setManual(true);
      }
    });
  },[activeMail,verify,waiting,wait,run,locale]);
  function resetMail() {
    setSent(false);
    setAttempt(undefined);
    setManual(false);
    setCodeLength(0);
    if (verify && login.current) login.current.value='';
  }
  function changeMode(next:typeof mode) {
    resetMail();
    setInviting(false);
    setMode(next);
    setError('');
  }
  async function send() {
    if (!email.current?.reportValidity() || waiting || sendWait || codeLength) return;
    setError('');
    const result=await run({op:'send',email:email.current.value.trim(),existingOnly:true,callbackLocale:locale});
    if (typeof result==='string') {
      setError(errorText(locale,result));
      if (!attempt) setManual(true);
    } else if (result) {
      setSent(true);
      setAttempt(result.mail?.attempt);
      setManual(false);
    }
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (waiting || !email.current) return;
    if (signup && inviting) {await redeem();return;}
    if (verify && !manualEntry) {
      if (!sent) await send();
      return;
    }
    if (wait || (signup && sendWait)) return;
    const address=email.current.value.trim();
    const value=signup ? readNewPassword(event.currentTarget,locale,setError) : login.current?.value;
    if (!value || (verify && !value.trim())) return;
    setError('');
    if (mode==='password' && login.current) login.current.value='';
    const result=await run(verify ? {op:mode,email:address,code:value.trim()} :
      {op:mode,email:address,password:value,...(signup && {callbackLocale:locale})});
    if (typeof result==='string') {
      if (result==='unconfirmed') changeMode('verify');
      else if (!signup) login.current?.select();
      setError(errorText(locale,result));
    } else if (signup && result && !result.email) {
      changeMode('verify');
      setSent(true);
      setAttempt(result.mail?.attempt);
    }
  }
  const actionWait=inviting ? 0 : signup ? sendWait : wait;
  const label=linkTarget ? l('登录原账户','Sign in to your existing account') :
    signup ? l('创建 Pellucid 账户','Create your Pellucid account') :
    verify ? l('邮件登录','Sign in by email') : l('登录 Pellucid','Sign in to Pellucid');
  const sendLabel=busy==='send' ? l('发送中…','Sending…') : sendWait ? l(`${sendWait} 秒后重发`,`Resend in ${sendWait}s`) :
    sent ? l('重新发送','Resend email') : l('发送登录邮件','Send sign-in email');
  const back=()=>changeMode('password');
  if (provider) return <div className="sign-in-inner sign-in-pending">
    <h3><ProviderMark name={provider}/>{providerName[provider]}</h3>
    <p role="status">{l('请在浏览器中完成授权','Continue in your browser')}</p>
    <button type="button" onClick={cancel} disabled={cancelling}>{account ? l('停止等待','Stop waiting') : l('取消登录','Cancel sign-in')}</button>
    {error && <p role="alert" className="error">{error}</p>}
  </div>;
  if (account && linkTarget) return <div className="sign-in-inner sign-in-choice">
    <h3><ProviderMark name={linkTarget}/>{l('关联 ','Link ')+providerName[linkTarget]}</h3>
    <p>{linkNotice(locale,linkTarget,account.email)}</p>
    {error && <p role="alert" className="error">{error}</p>}
    <button type="button" className="primary sign-in-primary" disabled={waiting} onClick={()=>void start(linkTarget)}>{l('继续关联','Continue')}</button>
    <button type="button" className="sign-in-link" disabled={waiting} onClick={()=>setLinkTarget()}>{l('暂不关联','Not now')}</button>
  </div>;
  return <>
    {choice && <div className="sign-in-inner sign-in-choice" onKeyDown={e=>{
      if (e.key==='Escape') {e.preventDefault();setChoice(undefined);}
    }}>
      <h3><ProviderMark name={choice}/>{l('使用 '+providerName[choice]+' 继续','Continue with '+providerName[choice])}</h3>
      <p>{l('不同邮箱可能会创建新账户。要保留原有资料和会员等级，请先关联已有账户。','A different email may create a new account. Link your existing account to keep your library and plan.')}</p>
      <button type="button" className="primary sign-in-primary" disabled={waiting}
        onClick={()=>{setChoice(undefined);void start(choice);}}>{l('登录或注册','Sign in or sign up')}</button>
      <button type="button" className="sign-in-primary" disabled={waiting}
        onClick={()=>{setLinkTarget(choice);setChoice(undefined);back();}}>{l('关联已有账户','Link to existing account')}</button>
      <button type="button" className="sign-in-link" autoFocus onClick={()=>setChoice(undefined)}>{l('返回','Back')}</button>
    </div>}
    <form className="account-login" hidden={!!choice} onSubmit={submit} onInput={()=>setError('')}>
      <div className="sign-in-inner">
        <h3><img src="/assets/pellucid-mark.svg" alt=""/>{label}</h3>
        {linkTarget && <div className="account-intent"><ProviderMark name={linkTarget}/>
          <span>{l('登录后确认关联 ','Confirm after signing in to link ')+providerName[linkTarget]}</span>
          <button className="ghost" type="button" disabled={waiting} onClick={()=>{setLinkTarget();back();}}>{l('取消','Cancel')}</button>
        </div>}
        <div className="sign-in-email">
          <div>
            <label htmlFor={emailId}>{l('邮箱','Email')}</label>
            {signup && !redeemed && <button type="button" className="sign-in-link" aria-expanded={inviting}
              disabled={waiting} onClick={()=>{setError('');setInviting(!inviting);}}>
              {inviting?l('已获邮箱邀请','Invited by email'):l('使用邀请码','Use invitation code')}</button>}
            {verify && (sent || manualEntry) && <button type="button" className="sign-in-link"
              disabled={waiting || !!sendWait || !!codeLength} onClick={send}>{sendLabel}</button>}
          </div>
          <input id={emailId} ref={email} type="email" autoComplete="username" maxLength={320} required
            spellCheck={false} placeholder="name@example.com" autoCapitalize="none"
            readOnly={waiting} onChange={()=>{resetMail();setRedeemed('');}}/>
        </div>
        {signup && redeemed && <span className="account-linked" role="status"><Check size={14}/>{l('已获邀请，请使用此邮箱注册','Invited. Sign up with this email.')}</span>}
        {signup && inviting ? <label className="sign-in-email">{l('一次性邀请码','Single-use code')}
          <input ref={invite} autoFocus required autoComplete="off" maxLength={64} spellCheck={false} readOnly={waiting}/>
          <small className="muted">{l('兑换后将绑定上方邮箱。','Redeeming reserves the seat for the email above.')}</small>
        </label> : signup ? <NewPassword locale={locale} waiting={waiting}/> : !verify ?
          <PasswordField key="password" locale={locale} title={l('密码','Password')} inputRef={login} waiting={waiting}
            extra={<button type="button" className="sign-in-link" disabled={waiting} onClick={()=>changeMode('verify')}>
              {l('用邮件登录','Use email link')}</button>}/> :
          <>
            {sent && !error && (!manualEntry || activeMail?.state==='expired' || busy==='finishEmail') &&
              <p className="mail-status" role="status">{busy==='finishEmail' ? l('正在确认登录…','Completing sign-in…') :
              activeMail?.state==='expired' ? l('等待已结束。请粘贴未打开的链接或输入验证码。','Waiting ended. Paste an unopened link or enter a code.') :
              l('请保持此页打开，在这台电脑上点击最新邮件中的链接。','Leave this page open and follow the latest email link on this computer.')}</p>}
            {manualEntry && <label key="verify">{l('邮件链接或验证码','Email link or code')}
              <input ref={login} autoFocus required autoComplete="one-time-code" autoCapitalize="none" spellCheck={false}
                placeholder={l('粘贴未打开的链接，或输入数字','Paste an unopened link or enter digits')}
                maxLength={1400} className={codeLength>10?'cloud-link-input':undefined} readOnly={waiting}
                onChange={e=>setCodeLength(e.target.value.trim().length)}/>
            </label>}
          </>}
        {error && <p role="alert" className="error">{error}</p>}
        {verify && !manualEntry ? <>
          {!sent && <button type="submit" className="primary sign-in-primary" disabled={waiting || !!sendWait}>{sendLabel}</button>}
          <button type="button" className={sent?'sign-in-primary':'sign-in-link'} disabled={waiting} onClick={()=>setManual(true)}>
            {l('粘贴链接或输入验证码','Paste a link or enter a code')}</button>
        </> : <>
          <button type="submit" className="primary sign-in-primary" disabled={waiting || !!actionWait || (verify && !codeLength)}>
            {actionWait ? l(`${actionWait} 秒后重试`,`Retry in ${actionWait}s`) :
              signup && inviting ? l('兑换邀请码','Redeem code') :
              signup ? busy==='signup' ? l('创建中…','Creating…') : l('创建账户','Create account') :
              busy==='verify' || busy==='password' ? l('登录中…','Signing in…') : l('登录','Sign in')}
          </button>
        </>}
        {!verify && !inviting && !!available?.length && <>
          <div className="sign-in-divider">{l('或','or')}</div>
          <div className="account-providers">
            {available.map(key=><button type="button" key={key} disabled={waiting} onClick={()=>linkTarget ? void start(key) : setChoice(key)}>
              <ProviderMark name={key}/>
              {linkTarget ? l('使用原 '+providerName[key]+' 账户登录','Use existing '+providerName[key]+' sign-in') :
                signup ? l('使用 '+providerName[key]+' 注册','Sign up with '+providerName[key]) :
                l('使用 '+providerName[key]+' 登录','Sign in with '+providerName[key])}
            </button>)}
          </div>
        </>}
        {(!linkTarget || verify) && <div className="sign-in-footer">
          {!verify && <span>{signup ? l('已有账户？','Already have an account?') : l('还没有账户？','New to Pellucid?')}</span>}
          <button className="sign-in-link" type="button" disabled={waiting} onClick={signup || verify ? back : ()=>changeMode('signup')}>
            {verify ? l('返回密码登录','Back to password sign-in') : signup ? l('登录','Sign in') : l('注册','Create account')}
          </button>
        </div>}
      </div>
    </form>
  </>;
}

export function AccountPassword({locale,busy,waiting,retryAt,run,session,email,recheck,passwordSet,resetAllowed}:Props & {
  session:string;email:string;passwordSet?:boolean;resetAllowed?:boolean;
}) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const [state,setState]=useState<'closed'|'open'|'saved'>('closed');
  const open=state==='open';
  const label=passwordSet || state==='saved' ? l('修改密码','Change password') :
    passwordSet===false ? l('设置密码','Set password') : l('账户密码','Account password');
  const [error,setError]=useState('');
  const [needCurrent,setNeedCurrent]=useState(false);
  const [needCode,setNeedCode]=useState(false);
  const [sent,setSent]=useState(false);
  const current=useRef<HTMLInputElement>(null);
  const nonce=useRef<HTMLInputElement>(null);
  const toggle=useRef<HTMLButtonElement>(null);
  const sendWait=useCountdown(retryAt?.reauthenticate);
  const wait=useCountdown(retryAt?.setPassword);
  function close(saved=false) {
    setState(saved?'saved':'closed');
    setNeedCurrent(false);
    setNeedCode(false);
    setSent(false);
    setError('');
    requestAnimationFrame(()=>toggle.current?.focus());
  }
  async function send() {
    if (waiting || sendWait) return;
    setError('');
    const result=await run({op:'reauthenticate',session});
    if (typeof result==='string') setError(errorText(locale,result));
    else if (result) {
      setSent(true);
      if (nonce.current) {
        nonce.current.value='';
        nonce.current.focus();
      }
    }
  }
  async function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (waiting || wait) return;
    const password=readNewPassword(event.currentTarget,locale,setError);
    if (!password) return;
    setError('');
    if (current.current?.value===password) {setError(errorText(locale,'samePassword'));return;}
    const result=await run({op:'setPassword',session,password,currentPassword:current.current?.value,nonce:nonce.current?.value});
    if (typeof result==='string') {
      if (result==='currentPassword') {setNeedCurrent(true);current.current?.select();}
      if (result==='reauthentication' || result==='invalidNonce') {setNeedCode(true);nonce.current?.select();}
      setError(errorText(locale,result));
    } else if (result) close(true);
  }
  return <>
    <button type="button" className="ghost account-entry" ref={toggle} disabled={waiting} aria-expanded={open}
      aria-label={label} onClick={()=>open ? close() : recheck ? recheck() : setState('open')}>
      <KeyRound size={16}/>{label}
      {state==='saved' && <span role="status"><Check size={14}/>{l('密码已更新','Password updated')}</span>}
      {open ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
    </button>
    {open && <form className="settings-stack account-editor" onSubmit={submit} onInput={()=>setError('')}>
      <input hidden type="email" autoComplete="username" readOnly value={email}/>
      {(needCurrent || passwordSet && !resetAllowed) && <PasswordField locale={locale} title={l('当前密码','Current password')}
        inputRef={current} waiting={waiting} extra={<AccountInfo label={l('忘记密码','Forgot password')}
          text={l('退出后选择「用邮件登录」，验证邮箱后重新设置密码。','Sign out and use an email link to verify your address and reset your password.')}/>}/>}
      <NewPassword locale={locale} waiting={waiting}/>
      {needCode && <div className="cloud-email-row">
        <label>{l('邮箱验证码','Email verification code')}
          <input ref={nonce} autoFocus required autoComplete="one-time-code" inputMode="numeric"
            readOnly={waiting} pattern="[0-9]{6,10}" maxLength={10}/></label>
        <button type="button" onClick={send} disabled={waiting || !!sendWait}>
          <Mail size={15}/>{busy==='reauthenticate' ? l('发送中…','Sending…') :
            sendWait ? l(`重发 · ${sendWait}s`,`Resend · ${sendWait}s`) : sent ? l('重新发送','Resend') : l('发送验证码','Send code')}
        </button>
      </div>}
      {error && <p role="alert" className="error">{error}</p>}
      {passwordSet!==false && <small className="muted">{l('保存后将替换原密码，其他设备可能需要重新登录。','This replaces any existing password. Other devices may need to sign in again.')}</small>}
      <div className="actions">
        <button type="button" disabled={waiting} onClick={()=>close()}>{l('取消','Cancel')}</button>
        <button type="submit" className="primary" disabled={waiting || !!wait}>
          {wait ? l(`${wait} 秒后重试`,`Retry in ${wait}s`) : busy==='setPassword' ? l('保存中…','Saving…') : l('保存密码','Save password')}
        </button>
      </div>
    </form>}
  </>;
}
