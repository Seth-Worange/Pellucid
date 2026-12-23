import { useEffect, useState, useSyncExternalStore } from 'react';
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
export function useCliUsageEnabled() {
  return useSyncExternalStore(subscribe, () => localStorage.getItem(key) === '1');
}

export function CliUsageSetting({ locale }: { locale: Locale }) {
  const enabled = useCliUsageEnabled();
  return <div className="settings-card section-head cli-usage-setting">
    <label htmlFor={key}>{L(locale, '对话中显示 Codex 上下文与额度', 'Show Codex context and quota in chat')}</label>
    <button id={key} type="button" role="switch" className="toggle-switch" aria-checked={enabled} onClick={() => {
      localStorage.setItem(key, enabled ? '0' : '1');
      window.dispatchEvent(new Event(key));
    }}><span className="toggle-knob" /></button>
  </div>;
}

function Meter({ label, value, detail }: { label: string; value: number; detail: string }) {
  return <span className="cli-meter" title={detail} role="meter" aria-label={label} aria-valuenow={value}
    aria-valuemin={0} aria-valuemax={100} aria-valuetext={value + '% · ' + detail} tabIndex={0}>
    {label}<span className="cli-scale"><i style={{ width: value + '%' }}/></span><b>{value}%</b>
  </span>;
}
export function UsageBar({ usage, locale }: { usage: CliUsage; locale: Locale }) {
  const { context, windows } = usage;
  const [, update] = useState(0);
  const now = Date.now();
  const active = windows?.filter(w => !w.resetsAt || w.resetsAt * 1000 > now);
  const next = Math.min(...(active ?? []).map(w => w.resetsAt ? w.resetsAt * 1000 : Infinity));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => update(Date.now()), Math.min(2147483647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  }, [next, now]);
  if (!context && !active?.length) return null;
  const l = (zh: string, en: string) => L(locale, zh, en);
  return <div className="cli-usage" data-liquid-glass="navigation">
    {context && <Meter label={l('上下文','Context')} value={Math.min(100, Math.round(context.used / context.limit * 100))}
      detail={context.used.toLocaleString() + ' / ' + context.limit.toLocaleString() + ' tokens'} />}
    {active?.map(({minutes, remaining, resetsAt}, i) => {
      const duration = !minutes ? '' : minutes % 1440 === 0 ? minutes / 1440 + 'd' : minutes % 60 === 0 ? minutes / 60 + 'h' : minutes + 'm';
      const period = duration || (active.length > 1 ? '#' + (i+1) : '');
      const label = period ? period + l(' 剩余',' left') : l('剩余额度','Quota left');
      return <Meter key={i} label={label} value={remaining}
        detail={resetsAt ? l('重置于 ', 'Resets ') + new Date(resetsAt * 1000).toLocaleString() : l('剩余额度','Quota remaining')}/>;
    })}
  </div>;
}
