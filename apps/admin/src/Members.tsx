import {useState} from 'react';
import {ChevronLeft,ChevronRight,Search,ShieldCheck,Monitor,ArrowRight,History,UserRound,PauseCircle,Pencil,Check} from 'lucide-react';
import {t,plans,tiers,num,size,date,isoToday,describe,Meter,Modal} from './ui.tsx';
import type {AdminCommand,AdminList,User,Devices,MemberValue,Change,AdminAudit} from './protocol.ts';

export type Query=Extract<AdminCommand,{action:'list'}>;
export const initial:Query={action:'list',page:0,search:'',filter:'all'};
export type Review={change:Change;title:string;before:string;after:string;effect:string};

export function Members({data,q,load,open,edit}:{data:AdminList;q:Query;load:(next:Query)=>void;open:(user:User)=>void;edit:(user:User)=>void}){
  const [text,setText]=useState(q.search);
  const pages=Math.max(1,Math.ceil(data.matched/12));
  return <section className="card members">
    <div className="spread filters">
      <form onSubmit={e=>{e.preventDefault();load({...q,page:0,search:text.trim()})}}>
        <input type="search" placeholder={t('搜索邮箱','Search by email')} aria-label={t('搜索邮箱','Search by email')} value={text}
          maxLength={120} onChange={e=>{setText(e.target.value);if(!e.target.value&&q.search)load({...q,search:'',page:0})}}/>
        <button className="icon" aria-label={t('搜索','Search')}><Search/></button>
      </form>
      <div className="tabs">{(['all',...tiers,'paused'] as const).map(f=><button key={f} aria-pressed={q.filter===f}
        onClick={()=>load({...q,page:0,filter:f,search:text.trim()})}>{f==='all'?t('全部','All'):f==='paused'?t('已暂停','Paused'):plans[f]}</button>)}</div>
    </div>
    <div className="table-wrap"><table>
      <thead><tr><th>{t('账号','Account')}</th><th>{t('等级','Plan')}</th><th>{t('设备','Devices')}</th><th>{t('上传预扣','Reserved')}</th><th>{t('最近活跃','Last active')}</th><th/></tr></thead>
      <tbody>{data.users.map(u=><tr key={u.id} onClick={()=>open(u)}>
        <td><button className="plain identity"><span className="avatar">{u.email[0]?.toUpperCase()||'·'}</span>
          <bdi dir="ltr">{u.email||u.id}</bdi>
          {u.admin&&<ShieldCheck aria-label={t('管理员','Admin')}/>}{u.paused&&<PauseCircle className="warn" aria-label={t('已暂停','Paused')}/>}</button></td>
        <td>{u.admin?<span className={'badge '+u.plan}>{plans[u.plan]} · {t('管理员','Admin')}</span>:
          <button className={'badge editable '+u.plan} aria-haspopup="dialog" title={t('修改等级','Change plan')}
            aria-label={t('修改等级','Change plan')+' · '+(u.email||u.id)+' · '+plans[u.plan]}
            onClick={e=>{e.stopPropagation();edit(u)}}>{plans[u.plan]}<Pencil/></button>}
          {u.until&&<small className="expiry">{u.plan==='free'&&t('已到期 · ','Expired · ')}{u.until}</small>}
        </td><td>{u.devices}</td>
        <td>{size(u.reserved)} <small>/ {size(Math.min(data.rules[u.plan]*1e6,data.usage.limits.ownerBytes))}</small>
          <Meter value={u.reserved} max={Math.min(data.rules[u.plan]*1e6,data.usage.limits.ownerBytes)}/></td>
        <td>{date(u.seen)}</td><td><ChevronRight/></td></tr>)}</tbody>
    </table></div>
    {!data.users.length&&<p className="empty">{t('未找到用户','No users found')}</p>}
    {data.total===1&&data.users[0]?.admin&&<p className="empty">{t('目前只有管理员。其他用户验证邮箱后，点击其等级即可修改。','Only the administrator is listed. Once another user verifies their email, select their plan to change it.')}</p>}
    <footer><small>{num(data.matched)} {t('位用户','users')}</small>
      <button className="icon" disabled={!q.page} onClick={()=>load({...q,page:q.page-1})} aria-label={t('上一页','Previous')}><ChevronLeft/></button>
      <span>{q.page+1} / {pages}</span><button className="icon" disabled={q.page+1>=pages} onClick={()=>load({...q,page:q.page+1})} aria-label={t('下一页','Next')}><ChevronRight/></button></footer>
  </section>
}
export function Detail({user:u,list,devices,review,close}:{user:User;list:AdminList;devices?:Devices;review:(action:Review)=>void;close:()=>void}){
  const [plan,setPlan]=useState(u.plan);
  const [paused,setPaused]=useState(u.paused);
  const [until,setUntil]=useState(u.plan==='free'?null:u.until);
  const member:MemberValue={plan,paused,until:plan==='free'?null:until};
  const dirty=u.plan!==member.plan||u.paused!==member.paused||(u.plan!=='free'&&u.until!==member.until);
  const today=isoToday();
  const endDate=(days:number)=>new Date(Date.parse(today)+(days-1)*86400000).toISOString().slice(0,10);
  const summary=(v:MemberValue)=>[plans[v.plan],list.rules[v.plan]+' MB',
    v.plan!=='free'&&(v.until?v.until+' UTC':t('长期','No expiry')),
    v.paused?t('暂停同步','Sync paused'):t('允许同步','Sync enabled')].filter(Boolean).join(' · ');
  const warnings:string[]=[];
  if(u.paused!==member.paused)warnings.push(member.paused?t('所有设备将停止同步。本地和云端资料均保留。','All devices will stop syncing. Existing data is kept.'):
    t('用户可以重新开启同步。','The user can enable sync again.'));
  if(list.rules[member.plan]<list.rules[u.plan])warnings.push(t('超出新额度后无法继续上传，已有文件保留。','Uploads above the new limit will stop. Existing files are kept.'));
  const title=u.email||u.id;
  return <Modal title={devices?t('用户详情','User details'):t('修改等级','Change plan')} drawer={!!devices} close={close}>
    <div className="person"><span className="avatar">{title[0]?.toUpperCase()}</span><div><bdi dir="ltr">{title}</bdi>
      {devices&&u.email&&<small>{u.id}</small>}</div></div>
    {devices&&<>
      <div className="spread line">{t('注册时间','Joined')}<b>{date(u.joined)}</b></div>
      <div className="spread line">{t('最近活跃','Last active')}<b>{date(u.seen)}</b></div>
      <div className="spread line">{t('已存入','Stored')}<b>{size(u.stored)}</b></div>
      <div className="spread line">{t('预扣 / 额度','Reserved / limit')}<b>{size(u.reserved)} / {list.rules[u.plan]} MB</b></div>
      <Meter value={u.reserved} max={list.rules[u.plan]*1e6}/>
    </>}
    {u.admin?<h3><ShieldCheck/>{t('管理员账号受保护','Protected admin')} · {plans[u.plan]}</h3>:
    <form className="fields membership" onSubmit={e=>{e.preventDefault();if(dirty)review({change:{action:'member',id:u.id,revision:list.revision,value:member},
        title,before:summary(u),after:summary(member),effect:warnings.join(' ')})}}>
      {devices&&<h3><UserRound/>{t('用户等级','Membership')}</h3>}
      <div className="levels" role="group" aria-label={t('用户等级','Membership')}>{tiers.map(k=><button key={k} type="button" aria-pressed={k===plan}
        onClick={()=>setPlan(k)}><span>{plans[k]}{k===plan&&<Check/>}</span><small>{list.rules[k]} MB</small></button>)}</div>
      {plan!=='free'&&<div>
        <div className="spread terms">
          <label htmlFor="plan-end">{t('有效期至','Valid through')} · UTC</label>
          <div className="tabs">{[0,30,90,365].map(days=><button key={days} type="button"
            aria-pressed={days?until===endDate(days):!until} onClick={()=>setUntil(days?endDate(days):null)}>
            {days?days+t(' 天','d'):t('长期','No expiry')}</button>)}</div>
        </div>
        <input id="plan-end" type="date" value={until??''} min={plan===u.plan&&until===u.until ? undefined : today} max="9999-12-31" onChange={e=>setUntil(e.target.value||null)}/>
      </div>}
      {devices&&<label className="switch">{t('允许云同步','Allow cloud sync')}<input type="checkbox" role="switch" checked={!paused} onChange={e=>setPaused(!e.target.checked)}/></label>}
      <button className="primary" disabled={!dirty}>{t('检查更改','Review changes')}<ArrowRight/></button>
    </form>}
    {devices&&<h3><Monitor/>{t('同步设备','Linked devices')} · {devices.devices.length}</h3>}
    {devices?.devices.map(d=><div key={d.id} className="spread device">
      <div><bdi>{d.label}</bdi><small>{date(d.seen)} · {d.id.slice(0,8)}</small></div>
      {!u.admin&&<button className="danger plain" disabled={dirty} onClick={()=>review({
        change:{action:'revoke',id:u.id,device:d.id,revision:devices.revision},title,
        before:d.label+' · '+d.id.slice(0,8),after:t('移除设备授权','Revoke device access'),
        effect:t('此设备需重新登录才能同步。已下载的本地资料不会被删除。','This device must sign in again to sync. Downloaded data will remain on it.')
      })}>{t('移除','Revoke')}</button>}
    </div>)}
  </Modal>
}

export function Log({audit,more,back}:{audit:AdminAudit;more:(cursor:number)=>void;back? :()=>void}){
  const [kind,change]=useState('all');
  const [text,search]=useState('');
  const rows=audit.entries.filter(item=>(kind==='all'||kind===('invitation' in item.after?'invite':item.policy?'policy':'device' in item.after?'device':'member'))&&
    [item.actor,'invitation' in item.after?item.after.invitation:item.target].some(email=>!text.trim()||email?.toLowerCase().includes(text.trim().toLowerCase())));
  return <section className="card">
    <div className="spread filters">
      <input type="search" value={text} onChange={e=>search(e.target.value)} placeholder={t('在本页查找邮箱','Find email on this page')} aria-label={t('在本页查找邮箱','Find email on this page')}/>
      <div className="tabs">{Object.entries({all:t('全部','All'),member:t('账号','Users'),invite:t('邀请','Invites'),device:t('设备','Devices'),policy:t('全局','Policy')}).map(([k,label])=>
        <button key={k} aria-pressed={k===kind} onClick={()=>change(k)}>{label}</button>)}</div>
    </div>
    {rows.map(item=><details key={item.revision}><summary>
      <History/><span><strong>{'invitation' in item.after?item.after.invitation:item.policy?t('全局文件策略','File policy'):(item.target??t('已删除用户','Deleted user'))}</strong>
      <small>{item.actor??'—'} · {date(item.at)}</small></span><ChevronRight/></summary>
      <div className="diff"><span>{describe(item.before)}</span><ArrowRight/><b>{describe(item.after)}</b></div>
    </details>)}
    {!rows.length&&<p className="empty">{t('暂无匹配记录','No matching events')}</p>}
    {(back||audit.entries.length===50)&&<footer>
      <button disabled={!back} onClick={back}>{t('上一页','Newer')}</button>
      <button disabled={audit.entries.length!==50} onClick={()=>more(audit.entries.at(-1)!.revision)}>{t('下一页','Older')}</button>
    </footer>}
  </section>
}
