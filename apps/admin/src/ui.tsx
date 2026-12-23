import {useEffect, useId, useRef, type ReactNode} from 'react';
import {X,Info,ArrowUpRight} from 'lucide-react';
import mark from '../../../shared/brand/pellucid-mark.svg';
import {RequestError} from './client.ts';
import type {AdminAudit} from './protocol.ts';

export const zh=(localStorage.getItem('pellucid-admin-locale')||navigator.language).startsWith('zh');
export const t=(cn:string,en:string)=>zh?cn:en;
const locale=zh?'zh-CN':'en';
export const plans={free:'Free',plus:'Plus',pro:'Pro'};
export const tiers=['free','plus','pro'] as const;
export const num=(n:number)=>n.toLocaleString(locale);
export function size(n:number){
  const i=n>=1e9?3:n>=1e6?2:n>=1e3?1:0;
  return (n/1000**i).toLocaleString(locale,{maximumFractionDigits:2})+' '+['B','KB','MB','GB'][i];
}
export const date=(s:string|null)=>s?new Date(s).toLocaleString(locale,{dateStyle:'medium',timeStyle:'short'}):'—';
export const isoToday=()=>new Date().toISOString().slice(0,10);
export function describe(v:AdminAudit['entries'][number]['after']){
  if('invitation' in v)return v.expires?t('邀请有效至 ','Invited until ')+date(v.expires):t('无邀请','No invitation');
  if('device' in v)return t('同步设备 ','Device ')+v.device.slice(0,8)+' · '+(v.revoked?t('已移除','Revoked'):t('已授权','Authorized'));
  if('files' in v)return tiers.map(k=>plans[k]+' '+v[k]+' MB').join(' · ')+' · '+(v.files?t('文件同步开启','Files enabled'):t('文件同步暂停','Files paused'));
  return [plans[v.plan],v.until,v.paused?t('暂停同步','Sync paused'):t('允许同步','Sync enabled')].filter(Boolean).join(' · ');
}
export function failure(e:unknown){
  const code=e instanceof RequestError?e.status:0;
  if(code===403)return t('该账号或设备没有管理权限。','Administrator access required.');
  if(code===401)return t('登录已失效，请重新登录。','Session expired. Sign in again.');
  if(code===409)return t('数据已在别处更改。请刷新后重新检查。','Data changed elsewhere. Refresh before editing.');
  if(code===429)return t('请求过于频繁，请稍后再试。','Too many requests. Try again later.');
  if(code===400||code===422)return t('请检查输入，或确认登录链接仍有效。','Check your input or the validity of your link.');
  return t('暂时无法确认最新状态，请刷新核对。','Could not confirm the latest state. Refresh to check.');
}
export function Brand(){
  return <div className="brand"><img src={mark} width="31" height="31" alt=""/>Pellucid <span>Admin</span></div>
}
export function Language(){
  return <button className="plain lang" onClick={()=>{localStorage.setItem('pellucid-admin-locale',zh?'en':'zh');location.reload()}}>{t('English','简体中文')} <ArrowUpRight size={14}/></button>
}
export function InfoTip({text}:{text:string}){
  return <span tabIndex={0} className="tip" role="img" aria-label={text}><Info size={14}/><span>{text}</span></span>
}
export function Meter({value,max}:{value:number;max:number}){
  if(max<=0)return null;
  return <progress className={value>=max*.9?'hot':value>=max*.7?'warm':''} aria-label={t('额度占用','Usage')} value={Math.min(max,value)} max={max}/>;
}
export function Modal({title,close,drawer,children}:{title:string;close?:()=>void;drawer?:boolean;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null);
  const id=useId();
  useEffect(()=>{
    const node=ref.current!;
    node.showModal();
    return ()=>node.close();
  },[]);
  return <dialog className={drawer?'drawer':''} ref={ref} aria-labelledby={id}
    onCancel={e=>{e.preventDefault();close?.()}}>
    <header><h2 id={id}>{title}</h2><button className="icon" aria-label={t('关闭','Close')} onClick={close} disabled={!close}><X/></button></header>
    {children}
  </dialog>
}
