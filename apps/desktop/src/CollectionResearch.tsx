import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, BookOpen, Columns2, FilePenLine, Folder, Info, MessagesSquare, ArrowUpRight, Sparkles, Square, X } from 'lucide-react';
import { isStandaloneNote, type Citation, type HubStatus, type Reading, type SourceSummary } from '../../../shared/protocol.ts';
import { researchLimit } from '../../../shared/collection-research.ts';
import { sourceCollections, within } from '../../../shared/collections.ts';
import { useCollectionResearch } from './useCollectionResearch.ts';
import { ResearchSources } from './ResearchSources.tsx';
import { L, type Locale } from './i18n.ts';
import { RichText } from './MarkdownView.tsx';
import './collection-research.css';

type Props = {
  collectionId:string; path:string; items:SourceSummary[]; locale:Locale; token:string; status:HubStatus;
  close:()=>void; configure:()=>void; open:(id:string,note:boolean,reading?:Reading,reveal?:{citation:Citation})=>void;
};

export default function CollectionResearch({collectionId,path,items,locale,token,status,close,configure,open}:Props) {
  const tr=(zh:string,en:string)=>L(locale,zh,en);
  const modes=[
    {key:'ask',label:tr('问答','Ask'),icon:MessagesSquare,placeholder:tr('向所选资料提问…','Ask about your selection…')},
    {key:'compare',label:tr('文献对比','Compare'),icon:Columns2,placeholder:tr('对比维度（可选）','Comparison criteria (optional)')},
    {key:'review',label:tr('专题综述','Review'),icon:BookOpen,placeholder:tr('研究主题或侧重点（可选）','Topic or focus (optional)')},
  ] as const;
  const sources=useMemo(()=>items.filter(row=>!row.zoteroLocal && sourceCollections(row).some(p=>within(p,path))),[items,path]);
  const [selected,setSelected]=useState(()=>new Set(sources.length<=researchLimit ? sources.map(s=>s.id) : []));
  const ids=useMemo(()=>sources.filter(s=>selected.has(s.id)).map(s=>s.id),[sources,selected]);
  const research=useCollectionResearch({token,collectionId,path,locale},ids);
  const {mode,setMode,question,setQuestion,result,canFollow,error,preview,running,saving,busy,enough,ready,clearError}=research;
  const changeSelection=useCallback((next:Set<string>)=>{setSelected(next);clearError();},[clearError]);
  const modelHint=tr('当前模型会收到所选资料的摘录和提问。','The current model receives excerpts from selected items and your questions.');
  const [excerpt,setExcerpt]=useState<Citation>();
  const composer=useRef<HTMLTextAreaElement>(null);
  const [hidden,setHidden]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const output=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current!;
    if (!hidden) element.showModal();
    return ()=>element.close();
  },[hidden]);
  const current=modes.find(m=>m.key===mode)!;
  const title=tr('合集研究','Collection research');
  useLayoutEffect(()=>{output.current?.scrollTo(0,0);setExcerpt(undefined);},[mode,running,result]);
  const suggestions={
    ask:[tr('这些资料的核心观点是什么？','What are the main findings?'),tr('有哪些相互矛盾的结论？','Which conclusions conflict?')],
    compare:[tr('研究方法与实验设计','Methods and experimental design'),tr('主要结论与局限','Findings and limitations')],
    review:[tr('研究进展与关键分歧','Research progress and debates'),tr('现有证据与研究空白','Evidence and research gaps')],
  };
  async function save() {
    const reading=await research.save(current.label);
    if (reading) {close();open(reading.source.id,true,reading);}
  }
  const closeLabel=tr('关闭','Close');
  const inspect=(c:Citation)=>setExcerpt(old=>old?.id===c.id ? undefined : c);
  return <>
    {hidden && <button className="research-return primary" onClick={()=>setHidden(false)}><Sparkles size={15}/>{tr('返回合集研究','Back to research')}</button>}
    <dialog ref={dialog} className="chat-catalog collection-picker research" data-liquid-glass="modal" aria-labelledby="research-title"
      onCancel={e=>{e.preventDefault();if (!saving) close();}}>
      <header className="chat-catalog-header">
        <div className="collection-picker-heading"><h2 id="research-title">{title}</h2>
          <span className="collection-picker-destination"><Folder size={14}/><span title={path}>{path}</span></span>
        </div>
        <button aria-label={closeLabel} className="icon-btn sm" onClick={close} disabled={saving}><X size={16}/></button>
      </header>
      <div className="research-grid">
        <ResearchSources sources={sources} ids={ids} locale={locale} disabled={busy}
          onChange={changeSelection}/>
        <section className="research-work">
          <div className="research-modes" role="group" aria-label={title}>
            {modes.map(({key,label,icon:Icon})=><button key={key} className="study-subtab-btn" disabled={busy}
              aria-pressed={mode===key} onClick={()=>setMode(key)}><Icon size={14}/>{label}</button>)}
          </div>
          <div className="research-result" ref={output} aria-busy={running}>
            {running ? <div className="research-stream">{preview || tr('正在分析…','Analyzing…')}</div>
              : result ? <>
                {result.question && <h3>{result.question}</h3>}
                <RichText text={result.answer} citations={result.citations} locale={locale} onCite={inspect}/>
                {!!result.skipped.length && <p className="muted">{tr('无可用正文，已跳过','Skipped without text')} · {sources.filter(s=>result.skipped.includes(s.id)).map(s=>s.title).join('、')}</p>}
                <details className="research-refs">
                  <summary>{tr('来源摘录','Source excerpts')} · {result.citations.length}</summary>
                  <div>{result.citations.map(c=><button key={c.id} className="tool-btn" aria-pressed={excerpt?.id===c.id}
                    title={c.title} onClick={()=>inspect(c)}>{c.id} · {c.title?.slice(0,20)}{c.anchor?.page?' · p. '+c.anchor.page:''}</button>)}</div>
                </details>
              </> : <div className="research-empty">
                <span className="research-glyph"><current.icon size={22} strokeWidth={1.65}/></span>
                {enough ? suggestions[mode].map(text=><button className="research-suggestion" key={text}
                  onClick={()=>{setQuestion(text);composer.current?.focus();}}>{text}<ArrowUpRight size={14}/></button>)
                  : mode==='compare' ? tr('请至少选择两份资料','Select at least two items') : tr('请选择资料','Select items')}
              </div>}
          </div>
          {excerpt && <div className="research-excerpt">
            <button className="tool-btn" title={tr('定位到原文','Show in source')+' · '+excerpt.title} disabled={!sources.some(s=>s.id===excerpt.sourceId)} onClick={()=>{
              const item=sources.find(s=>s.id===excerpt.sourceId);
              if (item) { setHidden(true);open(item.id,isStandaloneNote(item),undefined,{citation:excerpt}); }
            }}><BookOpen size={14}/><span>{excerpt.id} · {excerpt.title}</span></button>
            <button className="icon-btn sm" aria-label={closeLabel} onClick={()=>setExcerpt(undefined)}><X size={14}/></button>
            <p>{excerpt.text}</p>
          </div>}
          {error && <span className="error" role="alert">{error}</span>}
          <form onSubmit={e=>{e.preventDefault();if (status.aiEnabled) void research.submit();}}>
            <textarea ref={composer} rows={2} maxLength={4000} value={question} disabled={busy} onChange={e=>setQuestion(e.target.value)}
              aria-label={current.placeholder} placeholder={canFollow?tr('继续提问…','Ask a follow-up…'):current.placeholder}
              onKeyDown={e=>{if (e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {e.preventDefault();e.currentTarget.form?.requestSubmit();}}}/>
            <div className="research-actions">
              <span className="muted" title={modelHint}><span title={status.aiModel}>{status.aiModel}</span>
                {status.aiEnabled && <Info size={13} aria-label={modelHint} role="img" tabIndex={0}/>}</span>
              {result && !running && <button type="button" className="tool-btn" disabled={busy} onClick={()=>void save()}>
                <FilePenLine size={14}/>{tr('保存为笔记','Save as note')}</button>}
              {!status.aiEnabled ? <button type="button" className="primary" onClick={configure}>{tr('接入模型','Set up AI')}</button>
                : running ? <button type="button" onClick={research.stop}><Square size={13}/>{tr('停止','Stop')}</button>
                : <button type="submit" disabled={!ready} className="primary"><ArrowUp size={15}/>{mode==='ask'?tr('提问','Ask'):mode==='compare'?tr('生成对比','Compare'):tr('生成综述','Generate')}</button>}
            </div>
          </form>
        </section>
      </div>
    </dialog>
  </>;
}
