import {useState} from 'react';
import {UserPlus} from 'lucide-react';
import {command,type Invites} from './protocol.ts';
import {date,num,t,InfoTip} from './ui.tsx';
import type {Review} from './Members.tsx';

export function Invitations({data,review}:{data:Invites;review:(r:Review)=>void}){
  const {capacity,members,pending,revision}=data;
  const available=Math.max(0,capacity-members-pending.length);
  const [error,setError]=useState('');
  return <>
    <section className="card stats">
      <div><span>{t('剩余名额','Available')}</span><strong>{num(available)}</strong></div>
      <div><span>{t('已注册','Registered')}</span><strong>{num(members)}</strong></div>
      <div><span>{t('待验证','Pending')}</span><strong>{num(pending.length)}</strong></div>
      <div><span>{t('总名额','Capacity')}<InfoTip text={t('已验证的账号和待验证的邀请各占一个名额。','Each verified account and pending invitation takes one seat.')}/></span>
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
      <h3>{t('待验证','Pending invitations')}</h3>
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
