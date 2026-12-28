import { GenerateImageIcon } from '../../../shared/action-icons.ts';
import {useLayoutEffect, useRef, useState, type RefObject} from 'react';
import {DiagramForm} from './NoteMermaid.tsx';
import {Undo2, Redo2, Workflow, Bold, Braces, ChevronDown, Code2, Heading, ImagePlus, Italic, List, ListChecks, LoaderCircle, Minus, Pilcrow, Plus, Quote, Sigma, Table2} from 'lucide-react';
import {undo, redo} from '@codemirror/commands';
import {insertNoteBlock} from './note-markdown.ts';
import {EditorView} from '@codemirror/view';
import type {Text} from '@codemirror/state';
import {syntaxTree} from '@codemirror/language';
import {emptyTable} from '../../../shared/note-table.ts';
import {MathBlock} from './MarkdownView.tsx';
import {L, type Locale} from './i18n.ts';

type Kind='mermaid'|'headings'|'insert'|'table'|'formula';
type Menu={kind:Kind; box:DOMRect; doc:Text; at?:number};
type Props={
  canUndo:boolean; canRedo:boolean;
  editor:RefObject<EditorView|null>; disabled:boolean; uploading:boolean; generateImage?:()=>void; locale:Locale;
  chooseImages:(at?:number)=>void;
  format:(view:EditorView,prefix:string,suffix?:string)=>boolean;
};
const blocks=[
  [List,'- ','列表','List'], [ListChecks,'- [ ] ','待办清单','Checklist'], [Quote,'> ','引用','Quote'],
] as const;
const headingLevels=[1,2,3,4,5,6];

function TablePicker({locale,onPick}:{locale:Locale;onPick:(rows:number,cols:number)=>void}) {
  const [point,set]=useState({rows:3,cols:3});
  const active=useRef<number|null>(null);
  function locate(event: React.PointerEvent<HTMLDivElement>) {
    const rect=event.currentTarget.getBoundingClientRect();
    const at=(x:number,length:number)=>Math.min(10,Math.max(1,1+Math.floor(x*10/length)));
    const rows=at(event.clientY-rect.top,rect.height), cols=at(event.clientX-rect.left,rect.width);
    if (rows!==point.rows||cols!==point.cols)set({rows,cols});
    return {rows,cols};
  }
  const title=L(locale,point.rows+' 行 × '+point.cols+' 列',point.rows+' rows × '+point.cols+' columns');
  return <div className="note-dimensions">
    <div aria-live="polite">{title}</div>
    <div className="note-size-grid" tabIndex={0} role="group" aria-label={title}
      onPointerDown={e=>{
        if (e.button!==0)return;
        active.current=e.pointerId; e.currentTarget.setPointerCapture(e.pointerId); locate(e);
      }}
      onPointerMove={locate} onLostPointerCapture={()=>{active.current=null}}
      onPointerUp={e=>{
        if (active.current!==e.pointerId)return;
        active.current=null;
        const {rows,cols}=locate(e);
        onPick(rows,cols);
      }}
      onKeyDown={e=>{
        const {rows,cols}=point;
        if(e.key==='Enter'||e.key===' '){e.preventDefault();onPick(rows,cols);return}
        if(!e.key.startsWith('Arrow'))return;
        e.preventDefault();
        set({rows: Math.min(10,Math.max(1,rows+Number(e.key==='ArrowDown')-Number(e.key==='ArrowUp'))),
          cols: Math.min(10,Math.max(1,cols+Number(e.key==='ArrowRight')-Number(e.key==='ArrowLeft')))});
      }}>
      {Array.from({length:100},(_,i)=><i key={i} data-lit={i%10<point.cols&&i<point.rows*10}/>)}
    </div>
  </div>;
}

function FormulaPicker({locale,inline,initial,onPick}:{locale:Locale;inline:boolean;initial:string;onPick:(text:string,display:boolean)=>void}) {
  const [display,toggle]=useState(!inline);
  const [text,set]=useState(initial);
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const expr=text.trim().replace(/^\$\$([\s\S]+)\$\$$|^\$([^$\n]+)\$$/,(_m,a,b)=>a||b).trim();
  const valid=expr && !/(?<!\\)\$/.test(expr) && (display||!expr.includes('\n'));
  return <form className="note-equation" onSubmit={e=>{e.preventDefault();if(valid)onPick(expr,display)}}>
    <div className="seg-group">
      {inline && <button type="button" className="seg-btn" aria-pressed={!display} onClick={()=>toggle(false)}>{tr('行内','Inline')}</button>}
      <button type="button" className="seg-btn" aria-pressed={display} onClick={()=>toggle(true)}>{tr('独立公式','Display math')}</button>
    </div>
    <textarea aria-label="LaTeX" placeholder="a^2 + b^2 = c^2" rows={3} value={text} onChange={e=>set(e.target.value)}
      onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();if(valid)onPick(expr,display)}}}/>
    {expr && <div className="note-equation-preview">{valid ? <MathBlock expr={expr} display={display}/> : tr('请检查 $ 或换行','Check delimiters and line breaks')}</div>}
    <button type="submit" className="primary" disabled={!valid}>{tr('插入公式','Insert formula')}</button>
  </form>;
}

const fence = '\x60\x60\x60';
function insertCodeBlock(view: EditorView, at?: number) {
  if (view.state.readOnly) return;
  const {from, to} = view.state.selection.main;
  if (at !== undefined || from === to) {
    insertBlockAtCaret(view, fence + '\n\n' + fence, true, at);
    return;
  }
  // Preserve selected code, including consecutive backticks in pasted examples.
  const code = view.state.sliceDoc(from, to);
  const ticks = code.match(/\x60{3,}/g)?.reduce((n,m) => Math.max(n,m.length+1), 3) ?? 3;
  const delimiter = '\x60'.repeat(ticks);
  const before = (from > view.state.doc.lineAt(from).from ? '\n\n' : '') + delimiter + '\n';
  const after = (code.endsWith('\n') ? '' : '\n') + delimiter + (to < view.state.doc.lineAt(to).to ? '\n\n' : '');
  view.dispatch({changes:{from, to, insert:before+code+after},
    selection:{anchor:from+before.length+code.length},userEvent:'input.block',scrollIntoView:true});
  view.focus();
}

function insertBlockAtCaret(view: EditorView,value:string,separate=true,at?:number){
  if(view.state.readOnly)return;
  const {doc}=view.state;
  const pos = at ?? view.state.selection.main.from;
  let node = syntaxTree(view.state).resolveInner(pos, -1);
  while (node.parent && !['Table','FencedCode'].includes(node.name)) node = node.parent;
  const line = doc.lineAt(node.name === 'FencedCode' ? node.to : node.name === 'Table' ? view.lineBlockAt(node.from).to : pos);
  const from=line.length?line.to:line.from;
  view.dispatch(insertNoteBlock(doc, from, value, separate));
  view.focus();
}

export function NoteTools({editor,canUndo,canRedo,locale,disabled,uploading,chooseImages,generateImage,format}:Props) {
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const popup=useRef<HTMLDivElement>(null);
  const [menu,show]=useState<Menu|null>(null);
  const view=editor.current;
  const close=()=>show(null);
  useLayoutEffect(()=>{
    if(!menu||!popup.current||!view)return;
    if(menu.doc!==view.state.doc||disabled){close();return}
    const node=popup.current;
    node.showPopover();
    const position=()=>{
      const {width,height}=node.getBoundingClientRect(), {box}=menu;
      node.style.left=Math.max(8,Math.min(box.x,innerWidth-width-8))+'px';
      const top=box.bottom+5+height<=innerHeight?box.bottom+5:box.top-5-height;
      node.style.top=Math.max(8,Math.min(top,innerHeight-height-8))+'px';
    };
    position();
    const observer=new ResizeObserver(position);
    observer.observe(node);
    node.querySelector<HTMLElement>('textarea,.note-size-grid')?.focus({preventScroll:true});
    const changed=()=>{if(!node.matches(':popover-open'))show(null)};
    node.addEventListener('toggle',changed);
    view.scrollDOM.addEventListener('scroll',close);
    window.addEventListener('resize',close);
    return ()=>{
      node.removeEventListener('toggle',changed);
      view.scrollDOM.removeEventListener('scroll',close);
      window.removeEventListener('resize',close);
      observer.disconnect();node.hidePopover();
    };
  },[menu,view,view?.state.doc,disabled]);
  function open(kind:Kind,button:HTMLElement,at?:number){
    const v=editor.current;
    if(!v || disabled || (at!==undefined && (!Number.isInteger(at) || at<0 || at>v.state.doc.length)))return;
    show({kind,box:button.getBoundingClientRect(),doc:v.state.doc,at});
  }
  function insert(value:string,separate=true){
    close();
    if(view && menu && menu.doc===view.state.doc)insertBlockAtCaret(view,value,separate,menu.at);
  }
  function choosePrefix(prefix:string){
    if(menu?.at!==undefined)return insert(prefix,false);
    close();
    if(view)format(view,prefix);
  }
  function apply(prefix:string,suffix=''){
    const target=document.activeElement;
    const cell=target instanceof HTMLElement&&editor.current?.dom.contains(target)&&target.closest('.cell-editor')?EditorView.findFromDOM(target):null;
    const current=cell||editor.current;
    if(current&&(!cell||suffix))format(current,prefix,suffix);
  }
  function navigateHistory(command:typeof undo) {
    const current=editor.current;
    if (current && !current.state.readOnly && !current.composing && command(current)) current.focus();
  }
  function icon(Icon:typeof Plus,label:string,run:(button:HTMLButtonElement)=>void,kind?:Kind){
    return <button key={label} type="button" className="icon-btn sm" title={label} aria-label={label}
      disabled={disabled || (Icon===Undo2&&!canUndo) || (Icon===Redo2&&!canRedo) || (Icon===ImagePlus&&uploading)} aria-expanded={kind?menu?.kind===kind:undefined}
      onMouseDown={e=>e.preventDefault()} onClick={e=>run(e.currentTarget)}>
      {Icon===ImagePlus&&uploading?<LoaderCircle className="spin" size={15}/>:<Icon size={16} strokeWidth={1.85}/>}
      {kind==='headings'&&<ChevronDown size={10}/>}
    </button>;
  }
  const heading=tr('标题级别','Heading level'), table=tr('插入表格','Insert table'), equation=tr('插入公式','Insert formula');
  const divider=tr('分割线','Divider'), images=tr('插入图片','Insert images');
  const diagram=tr('插入流程图','Insert flowchart');
  const paragraph=tr('正文','Paragraph');
  return <>
    <div role="group" className="note-tools" aria-label={tr('格式','Formatting')}>
      {icon(Undo2,tr('撤销','Undo'),()=>navigateHistory(undo))}
      {icon(Redo2,tr('重做','Redo'),()=>navigateHistory(redo))}
      {icon(Heading,heading,b=>open('headings',b),'headings')}
      {icon(Bold,tr('加粗','Bold'),()=>apply('**','**'))}
      {icon(Italic,tr('斜体','Italic'),()=>apply('*','*'))}
      {blocks.map(([Icon,prefix,zh,en])=>icon(Icon,tr(zh,en),()=>apply(prefix)))}
      {icon(Code2,tr('行内代码','Inline code'),()=>apply('\x60','\x60'))}
      {icon(Braces,tr('代码块','Code block'),()=>{const v=editor.current;if(v)insertCodeBlock(v)})}
      {icon(ImagePlus,images,()=>chooseImages())}
      {generateImage && icon(GenerateImageIcon,tr('生成图片','Generate image'),generateImage)}
      {icon(Table2,table,b=>open('table',b),'table')}
      {icon(Workflow,diagram,b=>open('mermaid',b),'mermaid')}
      {icon(Sigma,equation,b=>open('formula',b),'formula')}
      {icon(Minus,divider,()=>{const v=editor.current;if(v)insertBlockAtCaret(v,'---')})}
    </div>
    {!disabled && <button type="button" title={tr('插入内容','Insert block')} aria-label={tr('插入内容','Insert block')} className="live-add"
      onMouseDown={e=>e.preventDefault()} onClick={e=>open('insert',e.currentTarget,Number(e.currentTarget.dataset.at))}><Plus size={16}/></button>}
    {menu && view && <div ref={popup} popover="auto" data-liquid-glass="popover" className={'note-export-menu live-popup live-popup-'+menu.kind}>
      {(menu.kind==='headings'||menu.kind==='insert')&&<>
        <button type="button" onClick={()=>choosePrefix('')}><Pilcrow size={15}/>{paragraph}</button>
        <div className="live-levels">{headingLevels.map(level=><button type="button" key={level} aria-label={tr(level+' 级标题','Heading '+level)}
          onClick={()=>choosePrefix('#'.repeat(level)+' ')}>H{level}</button>)}</div>
      </>}
      {menu.kind==='insert'&&<>
        <hr/>
        {blocks.map(([Icon,prefix,zh,en])=><button type="button" key={prefix} onClick={()=>choosePrefix(prefix)}><Icon size={16} strokeWidth={1.85}/>{tr(zh,en)}</button>)}
        <button type="button" onClick={()=>{close();if(menu.doc===view.state.doc)insertCodeBlock(view,menu.at)}}><Braces size={15}/>{tr('代码块','Code block')}</button>
        <hr/>
        <button type="button" disabled={uploading} onClick={()=>{close();chooseImages(menu.at)}}><ImagePlus size={15}/>{images}</button>
        <button type="button" onClick={()=>show({...menu,kind:'table'})}><Table2 size={15}/>{table}</button>
        <button type="button" onClick={()=>show({...menu,kind:'mermaid'})}><Workflow size={15}/>{diagram}</button>
        <button type="button" onClick={()=>show({...menu,kind:'formula'})}><Sigma size={15}/>{equation}</button>
        <button type="button" onClick={()=>insert('---')}><Minus size={15}/>{divider}</button>
      </>}
      {menu.kind==='table'&&<TablePicker locale={locale} onPick={(rows,cols)=>insert(emptyTable(rows,cols))}/>}
      {menu.kind==='mermaid'&&<DiagramForm locale={locale} save={insert} cancel={close}/>}
      {menu.kind==='formula'&&<FormulaPicker locale={locale} inline={menu.at===undefined}
        initial={menu.at===undefined?view.state.sliceDoc(view.state.selection.main.from,view.state.selection.main.to):''}
        onPick={(expr,display)=>{
          if(display)return insert('$$'+expr+'$$');
          const {from,to}=view.state.selection.main;
          close();
          if(view.state.readOnly||menu.doc!==view.state.doc)return;
          view.dispatch({changes:{from,to,insert:'$'+expr+'$'},selection:{anchor:from+expr.length+2},scrollIntoView:true,userEvent:'input.math'});
          view.focus();
        }}/>}
    </div>}
  </>;
}
// One reusable handle for the visible line, independent of document length.
export function lineHandle(view:EditorView) {
  const surface=view.dom.parentElement!, frame=surface.closest<HTMLElement>('.organizer-draft-scroll')!;
  let target:HTMLElement|null=null, raf=0;
  const hide=()=>{
    target=null;
    frame.querySelector<HTMLElement>('.live-add')?.removeAttribute('data-at');
  };
  const move=(e:PointerEvent)=>{
    const node=e.target instanceof Element?e.target:null;
    if(node?.closest('.live-add,.live-popup'))return;
    const el=node?.closest<HTMLElement>('.note-grid')?.closest<HTMLElement>('.live-block')
      ?? node?.closest<HTMLElement>('.live-block,.cm-line');
    if (!el && target && node?.matches('.cm-content')) {
      const rect=target.getBoundingClientRect();
      if(e.clientX<=rect.left && e.clientY>=rect.top && e.clientY<=rect.bottom)return;
    }
    if(!el||!view.dom.contains(el)||view.state.readOnly){if(target)hide();return}
    if(target===el)return;
    target=el;
    if(raf)return;
    raf=requestAnimationFrame(()=>{
      raf=0;
      const handle=frame.querySelector<HTMLElement>('.live-add');
      if(!handle||!target||!view.dom.contains(target))return;
      const rect=target.getBoundingClientRect(), outer=frame.getBoundingClientRect();
      const start=view.posAtDOM(target);
      const end=target.classList.contains('live-block')?view.lineBlockAt(start).to:start;
      const y=rect.top-outer.top+Math.min(rect.height/2,20)-11;
      if(y<surface.getBoundingClientRect().top-outer.top-3)return hide();
      handle.style.top=(y+frame.scrollTop)+'px';
      handle.style.left=Math.max(1,rect.left-outer.left-25)+'px';
      handle.dataset.at=String(view.state.doc.lineAt(end).to);
    });
  };
  frame.addEventListener('pointermove',move);
  frame.addEventListener('pointerleave',hide);
  view.scrollDOM.addEventListener('scroll',hide);
  view.contentDOM.addEventListener('beforeinput',hide);
  view.contentDOM.addEventListener('keydown',hide,true);
  return ()=>{
    cancelAnimationFrame(raf);
    frame.removeEventListener('pointermove',move);
    frame.removeEventListener('pointerleave',hide);
    view.scrollDOM.removeEventListener('scroll',hide);
    view.contentDOM.removeEventListener('beforeinput',hide);
    view.contentDOM.removeEventListener('keydown',hide,true);
  };
}
