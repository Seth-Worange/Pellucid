import { useEffect, useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

const fence = '\x60\x60\x60';
const limit = 16000;
let sequence = 0;
let renderer: Promise<typeof import('mermaid').default> | undefined;

async function draw(code:string) {
  // Notes may be imported or generated. Don't accept per-document configuration,
  // callbacks or external assets. Keep the result in an inert image.
  if (!code.trim() || code.length > limit || /^\s*---|%%\s*\{|^\s*click\s|\bimg\s*:|<\s*(img|image|script|iframe)\b|\x60{3}/im.test(code)) throw Error();
  const mermaid = await (renderer ??= import('mermaid').then(({default:lib})=>{
    lib.initialize({startOnLoad:false, securityLevel:'strict', htmlLabels:false,
      suppressErrorRendering:true, maxEdges:250, maxTextSize:limit, theme:'neutral'});
    return lib;
  }).catch(error=>{ renderer=undefined; throw error; }));
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
  document.body.append(host);
  try {
    const {svg} = await mermaid.render('pellucidDiagram'+(++sequence),code,host);
    return 'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(svg);
  } finally { host.remove(); }
}

function useDiagram(code:string, delay:number) {
  const [preview,setPreview]=useState<{code:string; url:string}>();
  useEffect(()=>{
    let active=true;
    const timer=setTimeout(()=>{
      void draw(code).catch(()=>'').then(url=>{if(active)setPreview({code,url});});
    },delay);
    return ()=>{active=false; clearTimeout(timer);};
  },[code,delay]);
  return preview?.code===code ? preview.url : undefined;
}

export function DiagramForm({locale,initial,save,cancel}:{locale:Locale;initial?:string;save:(block:string)=>void;cancel:()=>void}) {
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const [code,setCode]=useState(initial ?? tr('flowchart LR\n  A[开始] --> B[处理] --> C[结束]','flowchart LR\n  A[Start] --> B[Process] --> C[End]'));
  const url=useDiagram(code,280);
  return <form className="note-equation diagram-form" onSubmit={e=>{e.preventDefault(); if(url)save(fence+'mermaid\n'+code+'\n'+fence);}}
    onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape'&&!e.nativeEvent.isComposing)cancel();}}>
    <textarea aria-label={tr('Mermaid 源码','Mermaid source')} rows={5} spellCheck={false} maxLength={limit}
      value={code} onChange={e=>setCode(e.target.value)} autoFocus/>
    <div className="diagram-sample" aria-live="polite">
      {url ? <img src={url} alt={tr('流程图预览','Diagram preview')}/> : url===undefined ? '…' : tr('请检查 Mermaid 语法或图表大小','Check the Mermaid syntax or diagram size')}
    </div>
    <div className="actions">
      <button type="button" className="ghost" onClick={cancel}>{tr('取消','Cancel')}</button>
      <button type="submit" disabled={!url} className="primary">{initial===undefined ? tr('插入','Insert') : tr('应用','Apply')}</button>
    </div>
  </form>;
}

export function NoteMermaid({text,locale,disabled,replace}:{text:string; locale:Locale; disabled:boolean; replace:(next:string)=>boolean}) {
  const code=text.slice(text.indexOf('\n')+1,text.lastIndexOf('\n'));
  const url=useDiagram(code,0);
  const [editing,edit]=useState(false);
  const label=L(locale,'编辑流程图','Edit diagram');
  const remove=L(locale,'移除流程图','Remove diagram');
  return <div className="note-diagram" tabIndex={disabled ? -1 : 0} data-note-object="">
    {editing && !disabled ? <DiagramForm locale={locale} initial={code} cancel={()=>edit(false)}
      save={next=>{if(replace(next))edit(false);}}/> : <>
      {url ? <img src={url} alt={L(locale,'Mermaid 流程图','Mermaid diagram')}/> : url===undefined ? '…' : <pre>{code}</pre>}
      {!disabled && <div className="diagram-controls">
        <button type="button" className="icon-btn sm" aria-label={label} title={label} onClick={()=>edit(true)}><Pencil size={14}/></button>
        <button type="button" className="icon-btn sm" aria-label={remove} title={remove} onClick={()=>replace('')}><Trash2 size={14}/></button>
      </div>}
    </>}
  </div>;
}
