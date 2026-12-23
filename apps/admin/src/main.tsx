import {useState,useRef,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {LayoutDashboard,Users,Cloud,History,LogOut,RefreshCw,ArrowRight,LockKeyhole,Check,LoaderCircle,KeyRound,Mail,UserPlus} from 'lucide-react';
import {signIn,sendLink,RequestError,type Session} from './client.ts';
import {t,zh,failure,Brand,Language,Modal,describe} from './ui.tsx';
import {Dashboard,Resources} from './Dashboard.tsx';
import {initial,Members,Detail,Log,type Query,type Review} from './Members.tsx';
import {Invitations,IssuedCode} from './Invitations.tsx';
import type {CreatedCode} from './protocol.ts';
import type {AdminList,AdminAudit,User,Overview,Devices,Invites} from './protocol.ts';
import {signInErrors,validNewPassword} from '../../../shared/cloud-sync.ts';
import './style.css';

function Login({enter,message}:{enter:(s:Session)=>void;message:string}){
  const [password,setPassword]=useState(true);
  const [email,setEmail]=useState('');
  const [value,setValue]=useState('');
  const [sent,setSent]=useState('');
  const [counter,setCounter]=useState(0);
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const [error,setError]=useState(message);
  const code=useRef<HTMLInputElement>(null);
  useEffect(()=>{
    if(counter>0){const id=setTimeout(()=>setCounter(counter-1),1000);return ()=>clearTimeout(id)}
  },[counter]);
  async function submit(send:boolean){
    if(lock.current || (send&&counter))return;
    lock.current=true;setBusy(true);setError('');
    try{
      if(send){
        await sendLink(email.trim());
        setCounter(60);setSent(email.trim());
        requestAnimationFrame(()=>code.current?.focus());
      }else enter(await signIn(email.trim(),value,password));
    }catch(e){
      if(e instanceof RequestError && e.status===429 && send)setCounter(60);
      setError(e instanceof RequestError && e.reason==='over_email_send_rate_limit'?t(...signInErrors.quota):
        e instanceof RequestError && password && [400,422].includes(e.status)?t('邮箱或密码有误。未设置密码时，请使用邮件登录。','Check your email and password. If you have no password, sign in by email.'):failure(e));
    }finally{setBusy(false);lock.current=false}
  }
  return <main className="login">
    <Language/>
    <section className="login-box">
      <Brand/>
      <h1>{t('登录管理后台','Sign in to manage')}</h1>
      <div className="tabs">
        {[true,false].map(p=><button key={String(p)} aria-pressed={password===p} disabled={busy} onClick={()=>{if(password!==p){setPassword(p);setValue('');setError('')}}}>
          {p?<LockKeyhole/>:<Mail/>}{p?t('密码登录','Password'):t('邮件登录','Email')}</button>)}
      </div>
      <form onSubmit={e=>{e.preventDefault();void submit(!password&&!value.trim())}}>
        <fieldset className="fields" disabled={busy}>
          <label>{t('管理员邮箱','Admin email')}<input required type="email" autoComplete="username" maxLength={320} value={email} placeholder="name@example.com"
            onChange={e=>{setEmail(e.target.value);setValue('');setError('')}}/></label>
          <label>{password?t('密码','Password'):t('登录链接或验证码','Sign-in link or code')}
            <input key={String(password)} ref={code} required={password} type="password" value={value} maxLength={4096}
              autoComplete={password?'current-password':'one-time-code'} placeholder={password?t('Pellucid 账号密码','Pellucid password'):t('粘贴邮件链接或输入验证码','Paste the link or enter the code')}
              onChange={e=>setValue(e.target.value)}/></label>
          {!password&&sent&&sent===email.trim()&&!error&&!value&&<span role="status" className="sent">{t('请输入验证码，或右键复制邮件中的链接，勿直接打开。','Enter the code or copy the link without opening it.')}</span>}
          {error&&<span className="error" role="alert">{error}</span>}
          <button className="primary" disabled={!!counter&&!password&&!value.trim()}>{!password&&!value.trim()?
            (counter?t(counter+' 秒后可重发','Resend in '+counter+'s'):t('发送登录邮件','Send sign-in email')):t('登录','Sign in')}
            {busy?<LoaderCircle className="spin"/>:<ArrowRight/>}</button>
        </fieldset>
      </form>
    </section>
  </main>
}

function PasswordDialog({session,close,exit}:{session:Session;close:(saved:boolean)=>void;exit:(e:unknown)=>void}){
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  const [current,requireCurrent]=useState(false);
  return <Modal title={t('设置密码','Set password')} close={saving?undefined:()=>close(false)}>
    <form className="fields" onInput={()=>setError('')} onSubmit={async e=>{
      e.preventDefault();
      if(saving)return;
      const values=new FormData(e.currentTarget);
      const password=String(values.get('next')??'');
      if(!validNewPassword(password))return setError(t(...signInErrors.newPassword));
      if(password!==values.get('repeat'))return setError(t('两次输入的密码不一致。','Passwords do not match.'));
      setSaving(true);
      try{
        await session.setPassword(password,current?String(values.get('current')):undefined);
        close(true);
      }catch(e){
        setSaving(false);
        if(e instanceof RequestError){
          if(['current_password_required','current_password_invalid'].includes(e.reason??'')){
            requireCurrent(true);
            return setError(t(...signInErrors.currentPassword));
          }
          if(e.reason==='weak_password')return setError(t(...signInErrors.weakPassword));
          if(e.reason==='same_password')return setError(t(...signInErrors.samePassword));
          if(e.reason==='insufficient_aal')return setError(t(...signInErrors.mfa));
          if(e.reason==='reauthentication_needed')return setError(t('请重新登录后再设置密码。','Sign in again before setting your password.'));
          if([401,403].includes(e.status))return exit(e);
        }
        setError(failure(e));
      }
    }}>
      <bdi className="wrap" dir="ltr">{session.email}</bdi>
      <input hidden autoComplete="username" value={session.email} readOnly/>
      {current&&<label>{t('当前密码','Current password')}<input name="current" autoFocus required type="password" autoComplete="current-password" readOnly={saving}/></label>}
      <label>{t('新密码','New password')}<input name="next" required type="password" autoComplete="new-password" readOnly={saving} placeholder={t('至少 8 个字符','At least 8 characters')}/></label>
      <label>{t('确认新密码','Confirm new password')}<input name="repeat" required type="password" autoComplete="new-password" readOnly={saving}/></label>
      {error&&<span role="alert" className="error">{error}</span>}
      <small>{t('此密码用于 Pellucid 和管理后台。保存后会替换原密码，其他设备可能需要重新登录。','This replaces your Pellucid password for the app and console. Other devices may need to sign in again.')}</small>
      <button className="primary" disabled={saving}>{saving&&<LoaderCircle className="spin"/>}{t('保存密码','Save password')}</button>
    </form>
  </Modal>
}

const nav={
  overview:[LayoutDashboard,t('概览','Overview')],
  members:[Users,t('用户管理','Users')],
  invites:[UserPlus,t('内测邀请','Beta invites')],
  usage:[Cloud,t('同步与用量','Sync & usage')],
  audit:[History,t('操作记录','Activity')]
} as const;
type Page=keyof typeof nav;
type View={page:'members';list:AdminList;query:Query}|{page:'overview'|'usage';stats:Overview}
  |{page:'audit';audit:AdminAudit;cursors:number[]}|{page:'invites';invites:Invites};

function Console({session,exit}:{session:Session;exit:(e?:unknown)=>void}){
  const [view,setView]=useState<View>();
  const [page,setPage]=useState<Page>('overview');
  const [detail,show]=useState<{user:User;devices?:Devices}>();
  const [passwordDialog,showPassword]=useState(false);
  const [review,setReview]=useState<Review>();
  const [issued,setIssued]=useState<CreatedCode>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [saved,setSaved]=useState(false);
  const [refreshed,setRefreshed]=useState('');
  const lock=useRef(false);
  const closed=useRef(false);
  async function run(work:()=>Promise<void>){
    if(lock.current||closed.current)return;
    lock.current=true;setBusy(true);setError('');setSaved(false);
    try{await work()}catch(e){
      if(closed.current)return;
      if(e instanceof RequestError&&[401,403].includes(e.status)){exit(e);return}
      setError(e instanceof RequestError&&e.status===422&&review?.change.action==='invite'
        ?t('该邮箱已注册或已获邀请。','This email is already registered or invited.'):failure(e));
      show(undefined);setReview(undefined);
    }finally{lock.current=false;setBusy(false)}
  }
  async function read(next:Page,q:Query=initial,cursors:number[]=[]){
    setPage(next);
    if(next!==page)setView(undefined);
    let result:View;
    if(next==='members'){
      const list=await session.request(q);
      if(q.page>0&&list.matched<=q.page*12){
        await read('members',{...q,page:Math.max(0,Math.ceil(list.matched/12)-1)});
        return;
      }
      result={page:next,query:q,list};
    }else if(next==='invites'){
      result={page:next,invites:await session.request({action:'invites',codes:true})};
    }else if(next==='audit'){
      result={page:next,cursors,audit:await session.request({action:'audit',includeDevices:true,beforeRevision:cursors.at(-1)})};
    }else result={page:next,stats:await session.request({action:'overview'})};
    setView(result);setRefreshed(new Date().toLocaleTimeString(zh?'zh-CN':'en',{hour12:false}));
  }
  const go=(next:Page,filter:Query['filter']='all')=>void run(()=>read(next,{...initial,filter}));
  const reload=()=>read(page,view?.page==='members'?view.query:initial,view?.page==='audit'?view.cursors:[]);
  useEffect(()=>{
    go('overview');
    let last=Date.now();
    const check=()=>{
      if(Date.now()-last>=900000||Date.now()>=session.expires)exit(new RequestError(401));
    };
    const activity=()=>{check();last=Date.now()};
    const timer=setInterval(check,10000);
    const leave=()=>exit();
    window.addEventListener('keydown',activity);
    window.addEventListener('pointerdown',activity);
    window.addEventListener('pagehide',leave);
    document.addEventListener('visibilitychange',check);
    return ()=>{
      closed.current=true;
      clearInterval(timer);
      window.removeEventListener('keydown',activity);
      window.removeEventListener('pointerdown',activity);
      window.removeEventListener('pagehide',leave);
      document.removeEventListener('visibilitychange',check);
    }
  },[]);
  const display=(user:User)=>void run(async()=>{
    const devices=await session.request({action:'devices',id:user.id});
    if(view?.page!=='members'||devices.revision!==view.list.revision)throw new RequestError(409);
    show({user,devices});
  });
  return <div className="shell">
    <aside>
      <Brand/>
      <nav>{(Object.keys(nav) as Page[]).map(k=>{
        const [Icon,label]=nav[k];
        return <button key={k} aria-current={k===page?'page':undefined} disabled={busy} onClick={()=>go(k)}><Icon/>{label}</button>
      })}</nav>
      <div className="signed">
        <button className="plain account-key" aria-label={t('设置密码','Set password')} title={session.email} disabled={busy} onClick={()=>{setSaved(false);showPassword(true)}}>
          <KeyRound/><span>{session.email}</span><small>{t('设置密码','Set password')}</small>
        </button>
        <button className="icon" onClick={()=>exit()} title={t('退出登录','Sign out')} aria-label={t('退出登录','Sign out')}><LogOut/></button>
      </div>
    </aside>
    <main className="workspace" aria-busy={busy}>
      <header><h1>{nav[page][1]}</h1>
        {saved&&<span className="sent" role="status"><Check/>{t('更改已保存','Changes saved')}</span>}
        <small>{refreshed}</small>
        <button className="icon refresh" aria-label={t('刷新','Refresh')} disabled={busy} onClick={()=>void run(reload)}><RefreshCw className={busy?'spin':''}/></button>
      </header>
      {error&&<div role="alert" className="alert">{error}<button onClick={()=>void run(reload)}>{t('重试','Retry')}</button></div>}
      {!view&&busy&&<div className="empty"><LoaderCircle className="spin"/></div>}
      {view&&<div className="stack" inert={busy}>
        {view.page==='overview'&&<Dashboard data={view.stats} go={go}/>}
        {view.page==='members'&&<Members key={view.query.search} data={view.list} open={display} edit={user=>{setSaved(false);show({user})}} q={view.query} load={q=>void run(()=>read('members',q))}/>}
        {view.page==='invites'&&<Invitations key={view.invites.revision} data={view.invites} review={setReview}/>}
        {view.page==='usage'&&<Resources key={view.stats.revision} data={view.stats} review={next=>{
          const {rules,revision}=view.stats;
          const notices=[];
          if(next.files!==rules.files)notices.push(next.files?t('恢复符合条件的账号的文件传输。','Eligible accounts can transfer files again.'):
            t('所有账号停止上传和下载文件，文字同步继续。','File transfers stop for all users. Text sync continues.'));
          if(next.free<rules.free||next.plus<rules.plus||next.pro<rules.pro)notices.push(t('超额账号无法继续上传。已有文件保留。','Over-limit accounts cannot upload. Existing files are kept.'));
          setReview({title:t('修改全局文件策略','Update file policy'),before:describe(rules),after:describe(next),effect:notices.join(' '),change:{action:'policy',value:next,revision}})
        }}/>}
        {view.page==='audit'&&<Log key={view.cursors.length} audit={view.audit} more={cursor=>void run(()=>read('audit',initial,[...view.cursors,cursor]))}
          back={view.cursors.length?()=>void run(()=>read('audit',initial,view.cursors.slice(0,-1))):undefined}/>}
      </div>}
    </main>
    {passwordDialog&&<PasswordDialog session={session} close={ok=>{showPassword(false);setSaved(ok)}} exit={exit}/>}
    {view?.page==='members'&&detail&&<Detail {...detail} list={view.list} review={setReview} close={()=>show(undefined)}/>}
    {issued&&<IssuedCode value={issued} close={()=>{setIssued(undefined);void run(reload)}}/>}
    {review&&<Modal title={t('确认更改','Confirm changes')} close={busy?undefined:()=>setReview(undefined)}>
      <strong className="wrap">{review.title}</strong>
      <div className="diff"><span>{review.before}</span><ArrowRight/><b>{review.after}</b></div>
      {review.effect&&<p>{review.effect}</p>}
      <footer><button disabled={busy} onClick={()=>setReview(undefined)}>{t('返回','Back')}</button>
        <button className={['revoke','revokeInvite','revokeCode'].includes(review.change.action)?'destructive':'primary'} disabled={busy} onClick={()=>void run(async()=>{
          if(review.change.action==='createCode')setIssued(await session.request(review.change));
          else await session.request(review.change);
          setReview(undefined);show(undefined);setSaved(true);
          if(review.change.action!=='createCode')await reload();
        })}>{busy?<LoaderCircle className="spin"/>:null}{t('确认更改','Confirm changes')}</button></footer>
    </Modal>}
  </div>
}

function App(){
  const [session,setSession]=useState<Session>();
  const [message,setMessage]=useState('');
  if(!session)return <Login enter={s=>{setMessage('');setSession(s)}} message={message}/>;
  return <Console session={session} exit={e=>{
    setMessage(e?failure(e):'');setSession(undefined);
    void session.close().catch(()=>{});
  }}/>;
}
document.documentElement.lang=zh?'zh-CN':'en';
createRoot(document.getElementById('root')!).render(<App/>);
