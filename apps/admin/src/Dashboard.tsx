import {useState} from 'react';
import {ArrowUpRight,ShieldCheck,PauseCircle,TriangleAlert,Cloud,Monitor,Users,Activity,Check,Settings2} from 'lucide-react';
import {t,num,size,plans,tiers,InfoTip,Meter} from './ui.tsx';
import type {Overview,Rules} from './protocol.ts';

export const counters=['bytes','reads','writes'] as const;
const labels={bytes:t('累计上传预扣','Reserved uploads'),reads:t('今日读取','Reads today'),writes:t('今日写入','Writes today')};
const metric=(key:keyof typeof labels,n:number)=>key==='bytes'?size(n):num(n);
function Usage({data}:{data:Overview}){
  const {usage}=data.metrics;
  return <div className="gauges">{counters.map(key=><div key={key}>
    <div className="spread"><span>{labels[key]}</span><b>{metric(key,usage[key])} <small>/ {metric(key,usage.limits[key])}</small></b></div>
    <Meter value={usage[key]} max={usage.limits[key]}/>
  </div>)}</div>
}

function textUsage(budget:Overview['textBudget']){
  return budget?[
    {label:t('文字存储','Text storage'),value:budget.used,max:budget.limit},
    {label:t('今日文字响应（预估）','Text responses today (est.)'),value:budget.daily,max:budget.dailyLimit}
  ]:[];
}

function Warnings({data}:{data:Overview}){
  const {usage}=data.metrics;
  const alerts=[...counters.map(k=>({label:labels[k],value:usage[k],max:usage.limits[k]})),...textUsage(data.textBudget)]
    .filter(({value,max})=>max>0&&value>=.7*max);
  return <>
    {(!data.rules.files||!usage.enabled)&&<div className="alert"><PauseCircle/>{usage.enabled?t('已暂停所有用户的文件同步','File transfers are paused'):t('运维已暂停文件服务','Operator hold on file transfers')}</div>}
    {alerts.map(({label,value,max})=><div key={label} className="alert"><TriangleAlert/>{label} · {Math.floor(value*100/max)}% {t('已用','used')}</div>)}
  </>;
}

function Signups({days}:{days:Overview['days']}){
  const [range,setRange]=useState(14);
  const [focus,setFocus]=useState<string>();
  const rows=days.slice(-range);
  const top=Math.max(1,...rows.map(d=>d.joined));
  const total=rows.reduce((s,d)=>s+d.joined,0);
  const current=rows.find(r=>r.day===focus);
  return <section className="card growth">
    <div className="spread"><h2>{t('新注册用户','New users')}</h2>
      <div className="tabs">{[7,14].map(n=><button key={n} aria-pressed={n===range} onClick={()=>setRange(n)}>{n}{t(' 天','d')}</button>)}</div>
    </div>
    <div className="chart-value">{num(current?.joined??total)}<small>{current?.day??t('合计','total')} · UTC</small></div>
    <div className="bars" onMouseLeave={()=>setFocus(undefined)} onBlur={()=>setFocus(undefined)}>
      {rows.map(({day,joined},i)=><div className="bar" key={day} tabIndex={0} role="img" aria-label={day+' · '+joined} onFocus={()=>setFocus(day)} onMouseEnter={()=>setFocus(day)}>
        <svg viewBox="0 0 30 120" preserveAspectRatio="none" aria-hidden="true"><rect rx="4" width="30" y={120-Math.max(2,joined/top*116)} height={Math.max(2,joined/top*116)} className={joined?'':'zero'}/></svg>
        <small>{range===7||(i%3===0&&i<range-2)||i===range-1?day.slice(5).replace('-','/'):''}</small>
      </div>)}
    </div>
  </section>;
}
export function Dashboard({data,go}:{data:Overview;go:(section:'members'|'usage',filter?:keyof typeof plans|'paused')=>void}){
  const stats=[
    {label:t('已验证用户','Verified users'),value:data.total,Icon:Users},
    {label:t('近 7 天活跃','Active · 7 days'),value:data.active,Icon:Activity,info:t('有效设备在最近 7 天内登录或检查同步。','Valid devices signed in or checked sync within seven days.')},
    {label:t('已授权设备','Linked devices'),value:data.devices,Icon:Monitor},
    {label:t('曾写入云端','Cloud contributors'),value:data.ownersWithData,Icon:Cloud,info:t('至少上传过一次文字同步数据的账号。','Accounts with at least one text sync write.')}
  ];
  return <>
    <Warnings data={data}/>
    <div className="card stats">{stats.map(({label,value,info,Icon})=><div key={label}><span><Icon/>{label}{info&&<InfoTip text={info}/>}</span><strong>{num(value)}</strong></div>)}</div>
    <div className="grid"><Signups days={data.days}/>
      <section className="card">
        <div className="spread"><h2>{t('用户分布','Membership')}</h2><button className="icon" onClick={()=>go('members')} aria-label={t('查看用户','Users')}><ArrowUpRight/></button></div>
        <div className="segments">
          {tiers.map(k=>data.plans[k]>0&&<svg key={k} className={k} width={(data.plans[k]*100/data.total)+'%'} height="12"><rect width="100%" height="100%"/></svg>)}
        </div>
        {tiers.map(k=><button className="spread plan-row" key={k} onClick={()=>go('members',k)}>
          <span><i className={k}/>{plans[k]}</span><b>{num(data.plans[k])}</b></button>)}
        <button className="spread plan-row muted" onClick={()=>go('members','paused')}><span>{t('暂停同步','Sync paused')}</span>{num(data.paused)}</button>
      </section>
    </div>
    <section className="card">
      <div className="spread"><h2>{t('文件同步额度','File sync limits')} <InfoTip text={scope}/></h2>
        <button className="plain" onClick={()=>go('usage')}>{t('查看用量','View usage')} <ArrowUpRight/></button></div>
      <Usage data={data}/>
    </section>
  </>
}
const scope=t('仅统计此 Worker 的文件请求。失败与重传也可能占用预扣，完整账单请在 Cloudflare 核对。','This Worker only. Failed or repeated uploads can count. Check Cloudflare for account-wide billing.');
export function Resources({data,review}:{data:Overview;review:(next:Rules)=>void}){
  const {metrics,rules,textBudget}=data;
  const max=Math.min(800,Math.floor(metrics.usage.limits.ownerBytes/1e6));
  const [next,setNext]=useState(rules);
  const valid=tiers.every(k=>Number.isInteger(next[k])&&next[k]>0&&next[k]<=max)&&next.free<=next.plus&&next.plus<=next.pro;
  const {rejections:r}=metrics;
  return <>
    <Warnings data={data}/>
    {textBudget&&<section className="card">
      <div className="spread"><h2>{t('文字同步','Text sync')} <InfoTip text={t(
        '按文档逻辑大小和今日预估的同步接口响应字节数统计。实际用量请在 Supabase 核对。',
        'Logical document size and estimated sync response bytes today. Check Supabase for actual usage.'
      )}/></h2><small>UTC</small></div>
      <div className="gauges">
        {textUsage(textBudget).map(({label,value,max})=><div key={label}>
          <div className="spread"><span>{label}</span><b>{size(value)} <small>/ {size(max)}</small></b></div>
          <Meter value={value} max={max}/>
        </div>)}
        <div><div className="spread"><span>{t('每人存储上限','Storage per user')}</span><b>{size(textBudget.ownerLimit)}</b></div></div>
      </div>
    </section>}
    <section className="card"><div className="spread"><h2>{t('文件请求','File requests')} <InfoTip text={scope}/></h2><small>UTC · {metrics.usage.day}</small></div><Usage data={data}/></section>
    <div className="grid">
      <form className="card fields" onSubmit={e=>{e.preventDefault();if(valid)review(next)}}>
        <div className="spread"><h2><Settings2/>{t('每人文件额度','File limits per user')}</h2>
          <small>{t('每人上限 ','Per-user cap ')}{size(metrics.usage.limits.ownerBytes)}</small></div>
        <div className="quotas">{tiers.map(k=><label key={k}>{plans[k]}<span className="unit"><input type="number" min={1} max={max} required value={next[k]||''}
          onChange={e=>setNext({...next,[k]:Number(e.target.value)})}/>MB</span></label>)}</div>
        {!valid&&<span className="error">1 ≤ Free ≤ Plus ≤ Pro ≤ {max} MB</span>}
        <label className="switch">{t('全局文件同步','File sync for all users')}<input type="checkbox" role="switch" checked={next.files} onChange={e=>setNext({...next,files:e.target.checked})}/></label>
        <button className="primary" disabled={!valid||JSON.stringify(next)===JSON.stringify(rules)}><Check/>{t('检查更改','Review changes')}</button>
      </form>
      <section className="card">
        <h2><ShieldCheck/>{t('今日额度拦截','Budget denials today')}<InfoTip text={t('按原因计数，每项每日最多记录 100 次。仅含预算检查。','Budget checks only. Each counter saturates at 100 per UTC day.')}/></h2>
        {(['storage','reads','writes','paused'] as const).map(k=><div key={k} className="spread line">
          <span>{{storage:t('存储额度','Storage'),reads:t('读取上限','Read limit'),writes:t('写入上限','Write limit'),paused:t('运维暂停','Operator hold')}[k]}</span>
          <b>{r[k]}{r[k]===r.cap?'+':''}</b>
        </div>)}
      </section>
    </div>
    <section className="card"><h2>{t('近期用量','Usage history')} <InfoTip text={t('近 14 天有记录的日期，按 UTC 统计。','Recorded days within the last 14 days, in UTC.')}/></h2>
      <div className="table-wrap"><table><thead><tr><th>UTC</th><th>{t('读取','Reads')}</th><th>{t('写入','Writes')}</th><th>{labels.bytes}</th></tr></thead>
        <tbody>{metrics.days.slice().reverse().map(d=><tr key={d.day}><td>{d.day}</td><td>{num(d.reads)}</td><td>{num(d.writes)}</td><td>{size(d.bytes)}</td></tr>)}</tbody></table></div>
    </section>
  </>
}
