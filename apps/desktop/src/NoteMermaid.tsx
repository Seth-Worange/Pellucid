import { useEffect, useState } from 'react';
import { MoveHorizontal, Minus, Plus, Pencil, Trash2 } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

import { diagramBlock, diagramSource } from '../../../shared/note-diagram.ts';
import { useMediaWidth } from './note-blocks.tsx';

const limit = 16000;
let sequence = 0;
let renderer: Promise<typeof import('mermaid').default> | undefined;

async function draw(code:string) {
  // Notes may be imported or generated. Don't accept per-document configuration,
  // callbacks or external assets. Keep the result in an inert image.
  if (!code.trim() || code.length > limit || /^\s*---|%%\s*\{|^\s*click\s|\bimg\s*:|<\s*(img|image|script|iframe)\b|\x60{3}/im.test(code)) throw Error();
  const mermaid = await (renderer ??= import('mermaid').then(({default:lib})=>{
    lib.initialize({startOnLoad:false, securityLevel:'strict', htmlLabels:false,
      suppressErrorRendering:true, maxEdges:250, maxTextSize:limit, theme:'base',
      fontFamily:'"Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif',
      flowchart:{useMaxWidth:false,diagramPadding:14,padding:14,nodeSpacing:32,rankSpacing:44,curve:'rounded'},
      themeVariables:{
        fontSize:'15px', primaryColor:'#e9f5f2', primaryTextColor:'#173c3a', primaryBorderColor:'#78a79f',
        secondaryColor:'#f0f4fb', tertiaryColor:'#f4f7fa', lineColor:'#658681',
        clusterBkg:'#f5f9f8', clusterBorder:'#cadcd8', edgeLabelBackground:'#f8faf9',
      },
      themeCSS:`
        .node.default rect:not([rx]) { rx: 9px; ry: 9px; }
        .node.default rect[rx="0"] { rx: 9px; ry: 9px; }
        .nodeLabel { font-weight: 500; }
        .flowchart-link { stroke-width: 1.5px; }
        .cluster rect { rx: 12px; ry: 12px; }
        .marker { fill:#658681; stroke:#658681; }
      `});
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

// Reuse the insertion preview when the editor mounts or scrolls back to it.
const drawings=new Map<string,Promise<string>>();
function renderDiagram(code:string) {
  const cached=drawings.get(code);
  if (cached) return cached;
  if (drawings.size>=8) drawings.delete(drawings.keys().next().value!);
  const pending=draw(code).catch(()=>'').then(url=>{
    if ((!url || url.length>320_000) && drawings.get(code)===pending) drawings.delete(code);
    return url;
  });
  drawings.set(code,pending);
  return pending;
}

function useDiagram(code:string, delay:number) {
  const [preview,setPreview]=useState<{code:string; url:string}>();
  useEffect(()=>{
    let active=true;
    const timer=setTimeout(()=>{
      void renderDiagram(code).then(url=>{if(active)setPreview({code,url});});
    },drawings.has(code)?0:delay);
    return ()=>{active=false; clearTimeout(timer);};
  },[code,delay]);
  return preview?.code===code ? preview.url : undefined;
}

export function DiagramForm({locale,initial,save,cancel}:{locale:Locale;initial?:ReturnType<typeof diagramSource>;save:(block:string)=>void;cancel:()=>void}) {
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const [code,setCode]=useState(initial?.code ?? tr('flowchart LR\n  A([开始]) --> B[处理]\n  B --> C([结束])','flowchart LR\n  A([Start]) --> B[Process]\n  B --> C([End])'));
  const url=useDiagram(code,280);
  return <form className="note-equation diagram-form" onSubmit={e=>{e.preventDefault(); if(url)save(diagramBlock(code,initial?.width));}}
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
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const source=diagramSource(text);
  const {code,width}=source;
  const url=useDiagram(code,0);
  const [editing,edit]=useState(false);
  useEffect(()=>{if(disabled) edit(false);},[disabled]);
  const resize=(n?:number)=>replace(diagramBlock(code,n,text));
  const {box,value,grip,step}=useMediaWidth(width,tr('调整流程图宽度','Resize diagram'),resize);
  const reset=tr('恢复原尺寸','Reset size');
  return <div className="note-diagram">
    {editing && !disabled ? <DiagramForm locale={locale} initial={source} cancel={()=>edit(false)}
      save={next=>{if(replace(next))edit(false);}}/> : <>
      {url ? <span className="diagram-frame" tabIndex={disabled?-1:0} data-note-object="" ref={box}
        style={{width:value ? value+'%' : undefined}} onClick={()=>box.current?.focus({preventScroll:true})}>
        <img draggable={false} src={url} alt={tr('流程图','Diagram')}/>
        {!disabled && grip}
      </span> : url===undefined ? '…' : <pre>{code}</pre>}
      {!disabled && <div className="diagram-controls" role="group" aria-label={tr('流程图','Diagram')}>
        {url && <>
          <button type="button" className="icon-btn sm" title={tr('缩小','Zoom out')} aria-label={tr('缩小','Zoom out')} disabled={value===15} onClick={()=>step(-10)}><Minus size={14}/></button>
          <button type="button" className="diagram-size" title={reset} aria-label={reset} onClick={()=>resize()}>{value ? value+'%' : tr('自动','Auto')}</button>
          <button type="button" className="icon-btn sm" title={tr('放大','Zoom in')} aria-label={tr('放大','Zoom in')} disabled={value===100} onClick={()=>step(10)}><Plus size={14}/></button>
          <button type="button" className="icon-btn sm" title={tr('适应宽度','Fit width')} aria-label={tr('适应宽度','Fit width')} onClick={()=>resize(100)}><MoveHorizontal size={14}/></button>
        </>}
        <button type="button" className="icon-btn sm" aria-label={tr('编辑流程图','Edit diagram')} title={tr('编辑流程图','Edit diagram')} onClick={()=>edit(true)}><Pencil size={14}/></button>
        <button type="button" className="icon-btn sm" aria-label={tr('移除流程图','Remove diagram')} title={tr('移除流程图','Remove diagram')} onClick={()=>replace('')}><Trash2 size={14}/></button>
      </div>}
    </>}
  </div>;
}
