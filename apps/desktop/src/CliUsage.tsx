import { useComposerPopover } from '../../../shared/useComposerPopover.ts';
import { useEffect, useEffectEvent, useState, useSyncExternalStore } from 'react';
import type { ChatUsage } from './chat-usage.ts';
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

function UsageRings({used,remaining}:{used?:number;remaining?:number}) {
  const dual=used!==undefined && remaining!==undefined;
  function ring(metric:'context'|'quota',value:number,radius:number) {
    return <g className={'cli-'+metric} data-alert={metric==='context' ? value>=90 : value<=10}>
      <circle r={radius} opacity=".22"/>
      {value>0 && <circle r={radius} pathLength="100" strokeDasharray={value+' 100'} />}
    </g>;
  }
  return <svg className="cli-rings" aria-hidden="true" viewBox="-11 -11 22 22" fill="none"
    stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
    <g transform="rotate(-90)">
      {used!==undefined && ring('context',used,9)}
      {remaining!==undefined && ring('quota',remaining,dual ? 5.1 : 9)}
      {used===undefined && remaining===undefined && <circle r="9" pathLength="100" strokeDasharray="5 5" opacity=".72"/>}
    </g>
  </svg>;
}

function compact(n:number) {
  if (n<1000) return String(n);
  const scale=n>=1_000_000 ? 1_000_000 : 1000;
  return Number((n/scale).toFixed(1))+(scale===1000?'k':'M');
}

type Refresh = (signal: AbortSignal) => Promise<boolean | undefined>;

function useUsageRefresh(enabled: boolean, open: boolean, refresh: Refresh) {
  const [state,setState]=useState<'idle'|'checking'|'failed'>('idle');
  const read=useEffectEvent(refresh);
  useEffect(()=>{
    setState('idle');
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let delay: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    function schedule() { timer=setTimeout(check,open ? 30_000 : 120_000); }
    async function check() {
      if (document.hidden || pending) return;
      const request=new AbortController();
      pending=request;
      // Don't flash the spinner when the Hub already has a fresh snapshot.
      if (open) delay=setTimeout(()=>setState('checking'),160);
      const ok=await read(AbortSignal.any([request.signal,AbortSignal.timeout(12_000)])).catch(()=>false);
      if (request.signal.aborted) return;
      clearTimeout(delay);
      pending=undefined;
      setState(ok===false?'failed':'idle');
      schedule();
    }
    function pause() {
      clearTimeout(timer);
      clearTimeout(delay);
      pending?.abort();
      pending=undefined;
    }
    function visible() {
      pause();
      setState('idle');
      if (!document.hidden) void check();
    }
    if (open) void check();
    else if (!document.hidden) schedule();
    document.addEventListener('visibilitychange',visible);
    return ()=>{pause();document.removeEventListener('visibilitychange',visible);};
  },[enabled,open]);
  return state;
}

export function CliUsageButton({usage,locale,streaming,model,active,cli,refresh}:{
  usage:ChatUsage|null;locale:Locale;streaming:boolean;model:string;active:boolean;cli:boolean;refresh:Refresh;
}) {
  const {popoverId,triggerRef,popoverRef,togglePopover,open}=useComposerPopover();
  // The running CLI supplies live events. Avoid launching a second CLI for the popover.
  const state=useUsageRefresh(active && cli && !streaming,open,refresh);
  const [,update]=useState(0);
  const now=Date.now();
  const {context,windows,turnInput}=usage ?? {};
  const quotas=windows?.filter(w=>!w.resetsAt || w.resetsAt*1000>now) ?? [];
  const next=Math.min(...quotas.map(w=>w.resetsAt ? w.resetsAt*1000 : Infinity));
  useEffect(()=>{
    if (!Number.isFinite(next)) return;
    const timer=setTimeout(()=>update(Date.now()),Math.min(2147483647,Math.max(0,next-Date.now())));
    return ()=>clearTimeout(timer);
  },[next]);
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const label=l('上下文与额度','Context and quota');
  const number=(n:number)=>n.toLocaleString(locale);
  const tokens=context?.used ?? turnInput;
  const ratio=context?.limit ? Math.min(100,context.used/context.limit*100) : undefined;
  const percent=ratio===undefined ? undefined : Math.round(ratio);
  const remaining=quotas.length ? Math.min(...quotas.map(w=>w.remaining)) : undefined;
  const waiting=streaming && (tokens===undefined || !!usage?.previous);
  const refreshing=waiting || state==='checking';
  const contextLabel=!cli ? l('上次请求输入','Last request input')
    : context ? usage?.previous ? l('上次上下文','Previous context') : l('本轮上下文','Turn context')
    : usage?.previous ? l('上次输入','Previous input') : l('本轮输入','Turn input');
  const contextHint=cli && context ? l('最近一次模型调用的用量，包含指令、选取的对话和资料。','Usage of the latest model call, including instructions, selected history and sources.') : undefined;
  const share=percent===undefined ? undefined : percent===0 && tokens ? '<1%' : percent+'%';
  const quotaLabel=l('剩余额度','Quota remaining');
  const unavailable=streaming ? l('获取中…','Checking…') : !usage || (cli && windows && !usage.sampleId)
    ? l('发送消息后获取','Available after sending') : cli ? l('CLI 未提供用量','No usage reported by CLI') : l('API 未返回用量','No usage reported by API');
  const tooltip=[
    tokens!==undefined && contextLabel+' '+(share ?? number(tokens)+' tokens'),
    remaining!==undefined && quotaLabel+' '+remaining+'%',
  ].filter(Boolean).join(' · ') || unavailable;
  return <>
    <button type="button" ref={triggerRef} popoverTarget={popoverId} className="icon-btn sm cli-trigger"
      aria-label={label} aria-description={tooltip} aria-expanded={open} aria-busy={waiting} title={tooltip}>
      <UsageRings used={ratio} remaining={remaining}/>
      {tokens!==undefined && ratio===undefined && compact(tokens)}
    </button>
    <div popover="auto" id={popoverId} ref={popoverRef} onToggle={togglePopover} role="group" aria-label={label} data-liquid-glass="popover" className="cli-detail">
      <section>
        <header className="cli-row"><strong>{model}</strong>
          {refreshing ? <small role="status" className="cli-refreshing" aria-label={l('刷新中','Refreshing')}/>
            : state==='failed' && <small role="status">{quotas.length ? l('上次额度','Last known quota') : l('额度不可用','Quota unavailable')}</small>}
        </header>
        {tokens!==undefined ? <>
          <div className="cli-row" title={contextHint}><span>{contextLabel}</span>
            <strong className="cli-metric">{share ?? number(tokens)+' tokens'}{ratio!==undefined && <UsageRings used={ratio}/>}</strong>
          </div>
          {context?.limit ? <small>{number(tokens)} / {number(context.limit)} tokens</small> : null}
        </> : <span>{unavailable}</span>}
      </section>
      {!!quotas.length && <section>
        <header>{quotaLabel}</header>
        {quotas.map(({minutes,remaining,resetsAt},i)=>{
          const duration=minutes===10080 ? l('每周','Weekly') : !minutes ? l('当前额度','Current quota') :
            minutes%1440===0 ? minutes/1440+l(' 天',' days') : minutes%60===0 ? minutes/60+l(' 小时',' hours') : minutes+l(' 分钟',' min');
          return <div key={i}>
            <div className="cli-row"><span>{duration}</span><b className="cli-metric">{remaining}% <UsageRings remaining={remaining}/></b></div>
            {resetsAt && <small>{l('重置于 ','Resets ')}{new Date(resetsAt*1000).toLocaleString(locale,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</small>}
          </div>;
        })}
      </section>}
    </div>
  </>;
}
