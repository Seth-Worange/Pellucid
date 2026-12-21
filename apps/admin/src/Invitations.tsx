import {useState} from 'react';
import {UserPlus,Ticket,Copy,Check} from 'lucide-react';
import type {CreatedCode} from './protocol.ts';
import {Modal} from './ui.tsx';
import {command,type Invites} from './protocol.ts';
import {date,num,t,InfoTip} from './ui.tsx';
import type {Review} from './Members.tsx';

export function Invitations({data,review}:{data:Invites;review:(r:Review)=>void}){
  const {capacity,members,pending,revision}=data;
  const codes=data.codes??[];
  const seats=pending.length+codes.length;
  const available=Math.max(0,capacity-members-seats);
  const [error,setError]=useState('');
  return <>
    <section className="card stats">
      <div><span>{t('剩余名额','Available')}</span><strong>{num(available)}</strong></div>
      <div><span>{t('已用名额','Occupied')}</span><strong>{num(members)}</strong></div>
      <div><span>{t('已预留','Reserved')}</span><strong>{num(seats)}</strong></div>
      <div><span>{t('总名额','Capacity')}<InfoTip text={t('项目所有者不占名额。每个内测账号、待验证邮箱或未兑换邀请码占一个名额。','The project owner is excluded. Each beta member, pending email or unused code takes one seat.')}/></span>
        <strong>{num(capacity)}</strong></div>
    </section>
    <section className="card">
      {available>0?<form className="invite-form" onInput={()=>setError('')} onSubmit={e=>{
        e.preventDefault();
        const input=command.safeParse({action:'invite',email:new FormData(e.currentTarget).get('email'),revision});
        if(!input.success||input.data.action!=='invite')return setError(t('请输入有效邮箱。','Enter a valid email.'));
        const change=input.data;
        if(pending.some(i=>i.email===change.email))return setError(t('该邮箱已获邀请。','This email already has an invitation.'));
        review({change,title:change.email,before:t('无邀请','No invitation'),after:t('保留名额 7 天','Reserve for 7 days'),
          effect:t('请自行通知对方用此邮箱注册并完成验证。系统不会发送邀请邮件。','Let them know to register and verify this email. No invitation email will be sent.')});
      }}>
        <label>{t('受邀邮箱','Invitee email')}<input type="email" name="email" placeholder="name@example.com" required maxLength={254} autoComplete="off"/></label>
        <button className="primary"><UserPlus/>{t('添加邀请','Add invitation')}</button>
      </form>:<h2>{t('名额已满','No seats available')}</h2>}
      {error&&<p role="alert" className="error">{error}</p>}
      <div className="spread line">
        <h3>{t('一次性邀请码','Single-use codes')}</h3>
        <button type="button" disabled={!available} onClick={()=>review({change:{action:'createCode',revision},
          title:t('生成一次性邀请码','Create a single-use code'),before:t('剩余名额 ','Available ')+available,
          after:t('剩余名额 ','Available ')+(available-1),
          effect:t('预留一个名额 7 天。首位兑换者将绑定注册邮箱，邀请码只显示一次。','Reserves one seat for 7 days. The first person to redeem it chooses the email. The code is shown once.')})}>
          <Ticket/>{t('生成邀请码','Create code')}</button>
      </div>
      {codes.map(({id,expires})=><div className="device spread line" key={id}>
        <div><b>#{id.slice(0,8)}</b><small>{t('到期时间 ','Expires ')}{date(expires)}</small></div>
        <button className="danger plain" onClick={()=>review({change:{action:'revokeCode',id,revision},
          title:'#'+id.slice(0,8),before:t('有效至 ','Expires ')+date(expires),after:t('撤销邀请码','Revoke code'),
          effect:t('邀请码将立即失效并释放名额。','This invalidates the code and frees the seat immediately.')})}>{t('撤销','Revoke')}</button>
      </div>)}
      <h3>{t('待验证邮箱','Pending emails')}</h3>
      {pending.map(({email,expires})=><div className="device spread line" key={email}>
        <div><bdi dir="ltr"><b>{email}</b></bdi><small>{t('到期时间 ','Expires ')}{date(expires)}</small></div>
        <button className="danger plain" aria-label={t('撤销邀请','Revoke invitation')+' · '+email} onClick={()=>review({
          change:{action:'revokeInvite',email,revision},title:email,
          before:t('邀请有效至 ','Invited until ')+date(expires),after:t('撤销邀请','Revoke invitation'),
          effect:t('立即释放名额。该邮箱即使已收到验证码，也无法完成注册。','This releases the seat immediately. The invitee will be unable to complete signup, even with a verification code.')
        })}>{t('撤销','Revoke')}</button>
      </div>)}
      {!pending.length&&<p className="empty">{t('暂无待验证邀请','No pending invitations')}</p>}
    </section>
  </>
}

export function IssuedCode({value,close}:{value:CreatedCode;close:()=>void}){
  const [state,setState]=useState<'copied'|'manual'>();
  const code=value.code.toUpperCase().match(/.{4}/g)!.join('-');
  return <Modal title={t('邀请码','Invitation code')+' #'+value.id.slice(0,8)} close={close}>
    <small>{t('仅显示一次 · 到期时间 ','Shown once · Expires ')}{date(value.expires)}</small>
    <input aria-label={t('邀请码','Invitation code')} dir="ltr" readOnly value={code} onFocus={e=>e.target.select()}/>
    {state==='manual'&&<p role="status">{t('请选择上方邀请码手动复制。','Select the code above to copy it manually.')}</p>}
    <footer><button onClick={close}>{t('关闭','Close')}</button>
      <button className="primary" onClick={async()=>{
        try { await navigator.clipboard.writeText(code);setState('copied'); } catch {setState('manual');}
      }}>{state==='copied'?<><Check/>{t('已复制','Copied')}</>:<><Copy/>{t('复制邀请码','Copy code')}</>}</button>
    </footer>
  </Modal>
}
