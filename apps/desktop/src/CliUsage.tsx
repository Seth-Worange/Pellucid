import { useComposerPopover } from '../../../shared/useComposerPopover.ts';
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';
import type { CliUsage } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import './cli-usage.css';

const key = 'pellucid-cli-usage';
function subscribe(onChange: () => void) {
  window.addEventListener(key, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(key, onChange);
    window.removeEventListener('storage', onChange);
  };
}
const preference=()=>localStorage.getItem(key)==='1';
export function useCliUsageEnabled() {
  return useSyncExternalStore(subscribe, preference);
}

export function CliUsageSetting({ locale }: { locale: Locale }) {
  const enabled = useCliUsageEnabled();
  return <div className="settings-card"><div className="section-head cli-usage-setting">
    <label htmlFor={key}>{L(locale,'上下文与额度','Context and quota indicator')}</label>
    <button id={key} type="button" role="switch" className="toggle-switch" aria-checked={enabled} onClick={() => {
      localStorage.setItem(key, enabled ? '0' : '1');
      window.dispatchEvent(new Event(key));
    }}><span className="toggle-knob" /></button>
  </div></div>;
}

function Ring({ percent }: { percent?: number }) {
  return <svg className="cli-ring" aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.5">
    <circle cx="10" cy="10" r="8" opacity={percent===undefined ? .58 : .24}/>
    {percent===undefined && <circle cx="10" cy="10" r="2.25" fill="currentColor" stroke="none"/>}
    {percent!==undefined && <circle cx="10" cy="10" r="8" pathLength="100" strokeDasharray={percent+' 100'} transform="rotate(-90 10 10)"/>}
  </svg>;
}

type Refresh = (signal: AbortSignal) => Promise<boolean | undefined>;

function useUsageRefresh(enabled: boolean, open: boolean, refresh: Refresh) {
  const [state,setState]=useState<'idle'|'checking'|'failed'>('idle');
  const read=useEffectEvent(refresh);
  useEffect(()=>{
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    function schedule() { timer=setTimeout(check,open ? 30_000 : 120_000); }
    async function check() {
      if (document.hidden || pending) return;
      const request=new AbortController();
      pending=request;
      if (open) setState('checking');
      const ok=await read(AbortSignal.any([request.signal,AbortSignal.timeout(12_000)])).catch(()=>false);
      if (request.signal.aborted) return;
      pending=undefined;
      setState(ok===false?'failed':'idle');
      schedule();
    }
    function pause() {
      clearTimeout(timer);
      pending?.abort();
      pending=undefined;
    }
    function visible() {
      pause();
      if (!document.hidden) void check();
    }
    if (open) void check();
    else if (!document.hidden) schedule();
    document.addEventListener('visibilitychange',visible);
    return ()=>{pause();document.removeEventListener('visibilitychange',visible);};
  },[enabled,open]);
  return state;
}

export function CliUsageButton({usage,locale,streaming,model,enabled,refresh}:{
  usage:CliUsage|null|'inactive';locale:Locale;streaming:boolean;model:string;enabled:boolean;refresh:Refresh;
}) {
  const {popoverId,triggerRef,popoverRef,togglePopover,open}=useComposerPopover();
  const state=useUsageRefresh(enabled,open,refresh);
  const [,update]=useState(0);
  const now=Date.now();
  const {context,windows,turnInput}=usage==='inactive' ? {} : usage ?? {};
  const active=windows?.filter(w=>!w.resetsAt || w.resetsAt*1000>now) ?? [];
  const next=Math.min(...active.map(w=>w.resetsAt ? w.resetsAt*1000 : Infinity));
  useEffect(()=>{
    if (!Number.isFinite(next)) return;
    const timer=setTimeout(()=>update(Date.now()),Math.min(2147483647,Math.max(0,next-Date.now())));
    return ()=>clearTimeout(timer);
  },[next]);
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const label=l('上下文与额度','Context and quota');
  const unavailable=usage==='inactive' ? l('需选择本机 CLI 模型','Select a local CLI model') : streaming ? l('获取中…','Checking…') : usage===null ? l('发送消息后获取','Available after sending') : l('CLI 未提供','Unavailable from CLI');
  const percent=context?.limit ? Math.min(100,Math.round(context.used/context.limit*100)) : undefined;
  const used=percent!==undefined ? percent+'% '+l('已用','used') : l('已用','Used');
  const number=(n:number)=>n.toLocaleString(locale);
  return <>
    <button type="button" ref={triggerRef} popoverTarget={popoverId} className="icon-btn sm cli-trigger" aria-label={label}
      data-level={percent!==undefined && percent>=90?'high':context || active.length || turnInput!==undefined?'normal':'empty'}
      title={label+' · '+(context ? percent!==undefined ? used : number(context.used)+' tokens' : turnInput!==undefined ? l('本轮输入 ','Turn input ')+number(turnInput)+' tokens' : active.length ? l('剩余额度','Quota remaining') : unavailable)}>
      <Ring percent={percent}/>
    </button>
    <div popover="auto" id={popoverId} ref={popoverRef} onToggle={togglePopover} role="group" aria-label={label} data-liquid-glass="popover" className="cli-detail">
      <section>
        <header>{l('上下文窗口','Context window')}</header>
        {context?.limit ? <>
          <div className="cli-row"><strong>{used}</strong><span>{number(context.used)} / {number(context.limit)} tokens</span></div>
          <div className="cli-scale"><i style={{width:percent+'%'}}/></div>
          <div className="cli-row"><span>{l('可用','Free')}</span>{number(Math.max(0,context.limit-context.used))}</div>
        </> : context || turnInput!==undefined ?
          <div className="cli-row"><span>{context ? used : l('本轮输入','Turn input')}</span><strong>{number(context?.used ?? turnInput!)} tokens</strong></div>
          : <span>{!streaming && usage && usage!=='inactive' && windows && !usage.sampleId
            ? l('发送消息后获取','Available after sending') : unavailable}</span>}
      </section>
      <section>
        <header className="cli-row">{l('剩余额度','Quota remaining')}
          <small role="status">{state==='checking' ? l('刷新中…','Refreshing…') : state==='failed' && active.length ? l('上次结果','Last known') : ''}</small>
        </header>
        <strong>{model}</strong>
        {!active.length && state!=='checking' && <span>{state==='failed' ? l('暂时无法获取','Currently unavailable')
          : windows?.length ? l('等待刷新','Awaiting refresh') : unavailable}</span>}
        {active.map(({minutes,remaining,resetsAt},i)=>{
          const duration=minutes===10080 ? l('每周','Weekly') : !minutes ? l('当前额度','Current quota') :
            minutes%1440===0 ? minutes/1440+l(' 天',' days') : minutes%60===0 ? minutes/60+l(' 小时',' hours') : minutes+l(' 分钟',' min');
          return <div key={i}>
            <div className="cli-row"><span>{duration}</span><b data-low={remaining<=10}>{remaining}% <Ring percent={remaining}/></b></div>
            {resetsAt && <small>{l('重置于 ','Resets ')}{new Date(resetsAt*1000).toLocaleString(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</small>}
          </div>;
        })}
      </section>
    </div>
  </>;
}
