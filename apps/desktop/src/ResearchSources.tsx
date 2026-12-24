import { memo, useLayoutEffect, useRef, useState } from 'react';
import { BookOpen, ChevronDown, FileText, Globe, PenLine, Search } from 'lucide-react';
import { isStandaloneNote, type SourceSummary } from '../../../shared/protocol.ts';
import { researchLimit } from '../../../shared/collection-research.ts';
import { L, type Locale } from './i18n.ts';

type Props = {
  sources:SourceSummary[]; ids:string[]; disabled:boolean; locale:Locale;
  onChange:(selection:Set<string>)=>void;
};

export const ResearchSources=memo(function ResearchSources({sources,ids,disabled,locale,onChange}:Props) {
  const [search,setSearch]=useState('');
  const [expanded,setExpanded]=useState(false);
  const [limitRows,setLimitRows]=useState(80);
  const panel=useRef<HTMLElement>(null);
  const trigger=useRef<HTMLButtonElement>(null);
  useLayoutEffect(()=>{
    if (!expanded) return;
    const dismiss=(e:Event)=>{if (!panel.current?.contains(e.target as Node)) setExpanded(false);};
    document.addEventListener('pointerdown',dismiss,true);
    document.addEventListener('focusin',dismiss,true);
    return ()=>{
      document.removeEventListener('pointerdown',dismiss,true);
      document.removeEventListener('focusin',dismiss,true);
    };
  },[expanded]);
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const query=search.trim().toLowerCase();
  const selected=new Set(ids);
  const visible=sources.filter(s=>s.title.toLowerCase().includes(query));
  const checked=visible.filter(s=>selected.has(s.id)).length;
  const all=checked===visible.length && checked>0;
  const overflow=ids.length+visible.length-checked>researchLimit;
  const count=tr('已选','Selected')+' '+ids.length+' / '+sources.length;
  const limit=tr('每次最多选择 '+researchLimit+' 项','Select up to '+researchLimit+' items');
  function toggle(rows:SourceSummary[],check:boolean) {
    const next=new Set(selected);
    for (const row of rows) check ? next.add(row.id) : next.delete(row.id);
    if (next.size<=researchLimit) onChange(next);
  }
  return <aside ref={panel} className="research-sources" onKeyDown={e=>{
    if (expanded && e.key==='Escape') {
      e.preventDefault();e.stopPropagation();setExpanded(false);trigger.current?.focus();
    }
  }}>
    <button ref={trigger} type="button" className="tool-btn research-source-toggle" aria-expanded={expanded} onClick={()=>setExpanded(v=>!v)}>
      <BookOpen size={15}/>{count}<ChevronDown size={14}/>
    </button>
    <div className="research-list">
      <label className="chat-catalog-search"><Search size={15}/><input type="search" aria-label={tr('搜索资料','Search items')}
        value={search} placeholder={tr('搜索资料','Search items')} onChange={e=>{setSearch(e.target.value);setLimitRows(80);}}/></label>
      <label className="collection-picker-all" title={overflow?limit:undefined}>
        <input type="checkbox" checked={all} disabled={disabled || !visible.length || overflow}
          ref={el=>{if(el)el.indeterminate=!all && checked>0;}}
          onChange={e=>toggle(visible,e.target.checked)}/>{query?tr('全选结果','All results'):tr('全选','Select all')}
        <span className="muted">{count}</span>
      </label>
      {sources.length>researchLimit && <small className="muted">{limit}</small>}
      <div className="collection-picker-list">
        {visible.slice(0,limitRows).map(item=>{
          const Icon=isStandaloneNote(item)?PenLine:item.kind==='web'?Globe:FileText;
          return <label className="collection-picker-row" key={item.id} title={item.title}>
            <input type="checkbox" checked={selected.has(item.id)} onChange={e=>toggle([item],e.target.checked)}
              disabled={disabled || (!selected.has(item.id) && ids.length>=researchLimit)}/>
            <Icon size={14} aria-hidden="true"/><span>{item.title}</span>
          </label>;
        })}
        {visible.length>limitRows && <button className="tool-btn" onClick={()=>setLimitRows(n=>n+80)}>{tr('显示更多','Show more')}</button>}
        {!visible.length && <p className="muted">{tr('暂无匹配资料','No matching items')}</p>}
      </div>
    </div>
  </aside>;
});
