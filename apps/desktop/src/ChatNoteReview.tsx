import { memo, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, BookOpen, Check, FilePenLine, LoaderCircle, PenLine, Plus, X } from 'lucide-react';
import { NoteTextReview, type NoteUpdateRenderers } from '../../../shared/NoteUpdateView.tsx';
import { MAX_NOTE_CHARS, type ChatSelection } from '../../../shared/protocol.ts';
import { generatedAsset, namedNoteDestination, requestsNoteAddition } from '../../../shared/note-assist.ts';
import { splitNoteTitle } from '../../../shared/note-sections.ts';
import { L, type Locale } from './i18n.ts';
import { parseChatNoteCommand } from './chat-note-command.ts';
import { planNote, reviewedBody, type ChatNoteReview } from './chat-note-review.ts';
import './ai-draft.css';
import './chat-note-review.css';

export const ChatNoteIntent=memo(function ChatNoteIntent({locale,question,selection,noteContext,name,choice,empty,onChange}:{
  locale:Locale; question:string; selection?:ChatSelection; noteContext:boolean; name:string;
  choice?:boolean; empty:boolean; onChange:(enabled:boolean)=>void;
}) {
  if (selection?.imageAsset || selection?.additional?.length || namedNoteDestination(question) || parseChatNoteCommand(question)) return null;
  const plan=planNote({id:'',question,selection,noteContext},empty,choice);
  if (!plan && choice===undefined && (!/笔记|\bnote\b/i.test(question) || requestsNoteAddition(question))) return null;
  const target=plan?.title ? name+' → '+plan.title : name;
  const label=plan?.titleOnly ? L(locale,'修改标题','Rename note')
    : plan?.mode==='selection' ? L(locale,'修改选区','Edit selection')
    : plan?.mode==='append' ? L(locale,'追加到笔记','Append to note') : L(locale,'修改笔记','Edit note');
  const hint=plan ? L(locale,'切换为仅提问','Switch to question only') : L(locale,'生成笔记修改稿','Draft note changes');
  return <button type="button" className="note-intent" data-liquid-glass="control" aria-pressed={!!plan}
    title={target+' · '+hint} onClick={()=>onChange(!plan)}>
    <PenLine size={14} aria-hidden="true"/><span>{label} · {plan?.title || name}</span>
    <i className="note-intent-check" aria-hidden="true">{plan && <Check size={12} strokeWidth={3}/>}</i>
  </button>;
});

export function MissingChapterBar({locale,missing,busy,onAdd,onDismiss}:{
  locale:Locale;missing:number[];busy:boolean;onAdd:()=>void;onDismiss:()=>void;
}) {
  const target=L(locale,'第 '+missing.join('、')+' 章','chapter'+(missing.length===1?' ':'s ')+missing.join(', '));
  const hint=L(locale,'请在原网站打开'+target+'，再补入当前页。','Open '+target+' on the same site, then add the page.');
  return <div className="note-suggestion is-missing" data-liquid-glass="navigation">
    <BookOpen size={15} aria-hidden="true"/>
    <span role="status" title={hint}>{L(locale,'请打开'+target,'Open '+target)}</span>
    <button type="button" className="tool-btn" disabled={busy} title={hint} onClick={onAdd}>
      <Plus size={14}/>{L(locale,'补入当前页','Add this page')}
    </button>
    <button className="icon-btn sm" type="button" disabled={busy} onClick={onDismiss}
      aria-label={L(locale,'取消补充章节','Cancel adding chapters')}><X size={15}/></button>
  </div>;
}

type Props = {
  review: ChatNoteReview;
  locale: Locale;
  stale: boolean;
  busy: boolean;
  blocked: boolean;
  renderers: NoteUpdateRenderers;
  onKeep?: (edited:string) => void;
  onDismiss: () => void;
  onApply: (body:string) => Promise<void>;
};

export function ChatNoteReviewBar({review,locale,stale,busy,blocked,renderers,onKeep,onDismiss,onApply}:Props) {
  const l=(zh:string,en:string)=>L(locale,zh,en);
  const {name,rename,mode,titleOnly}=review;
  const before=review.before.slice(review.from,review.to);
  const [insert,setInsert]=useState(review.edited ?? review.insert);
  const [open,setOpen]=useState(false);
  const [error,setError]=useState('');
  const dialog=useRef<HTMLDialogElement>(null);
  const image=!!generatedAsset(review.insert.trim());
  const replace=mode==='replace' && !!before.trim() && !titleOnly;
  const [view,setView]=useState<'diff'|'result'|'edit'>(before && !titleOnly ? 'diff' : 'result');
  useEffect(()=>{
    if (!open) return;
    const el=dialog.current!;
    el.showModal();
    return ()=>el.close();
  },[open]);
  const action=titleOnly ? l('确认改名','Rename') : replace
    ? rename ? l('改名并替换全文','Rename and replace entire note') : l('替换笔记全文','Replace entire note')
    : mode==='selection' ? l('替换选区','Replace selection') : image ? l('插入图片','Insert image')
      : rename ? l('改名并写入','Rename and save') : l('写入笔记','Add to note');
  const nameLabel=rename ? name+' → '+rename.to : name;
  const staleText=l('笔记已更改，请重新生成','Note changed. Generate again.');
  const body=reviewedBody(review,insert);
  const warning=stale ? staleText : body.length>MAX_NOTE_CHARS ? l('笔记过长，请精简后再应用','Shorten the note before applying')
    : rename && !titleOnly && splitNoteTitle(insert).title!==rename.to
      ? l('请让首行标题与新名称一致','Match the first heading to the new name') : '';
  const invalid=!!warning || busy || blocked || (!titleOnly && !insert.trim()) || (!rename && body===review.before);
  async function apply() {
    if (invalid) return;
    setError('');
    try { await onApply(body); }
    catch (err) { setError(err instanceof Error ? err.message : l('未能保存，请重试','Could not save. Try again.')); }
  }
  const heading=l('核对修改','Review changes');
  const close=l('关闭','Close');
  function back() {
    if (busy) return;
    if (insert!==(review.edited ?? review.insert)) onKeep?.(insert);
    setOpen(false);
  }
  return <>
    <div className="note-suggestion" data-liquid-glass="navigation">
      <FilePenLine size={15} aria-hidden="true"/>
      <span role="status" title={nameLabel}>{stale ? staleText : rename?.to ?? name}</span>
      <button className="primary" type="button" disabled={busy} onClick={()=>setOpen(true)}>
        {stale ? l('查看草稿','View draft') : heading}
      </button>
      <button className="icon-btn sm" type="button" disabled={busy} onClick={onDismiss}
        aria-label={l('放弃修改','Discard changes')} title={l('放弃修改','Discard changes')}><X size={15}/></button>
    </div>
    {open && createPortal(<dialog ref={dialog} className="ai-draft note-review" aria-label={heading}
      data-liquid-glass="popover" onCancel={e=>{e.preventDefault();back();}}>
      <header>
        <FilePenLine size={17}/><strong>{titleOnly ? l('修改笔记标题','Rename note') : heading}</strong>
        <button className="icon-btn sm" disabled={busy} type="button" aria-label={close} onClick={back}><X size={16}/></button>
      </header>
      <div className="note-review-target"><span>{name}</span>
        {rename && <><ArrowRight size={16} aria-label={l('改为','Rename to')}/><strong>{rename.to}</strong></>}
      </div>
      {!titleOnly && !image && <div className="nd-mode-switch" role="group" aria-label={l('查看方式','View')}>
        {before && <button className="nd-mode-btn" type="button" aria-pressed={view==='diff'}
          onClick={()=>setView('diff')}>{l('对比','Compare')}</button>}
        <button className="nd-mode-btn" type="button" aria-pressed={view==='result'}
          onClick={()=>setView('result')}>{l('修改稿','Preview')}</button>
        <button className="nd-mode-btn" type="button" aria-pressed={view==='edit'}
          onClick={()=>setView('edit')}>{l('编辑','Edit')}</button>
      </div>}
      {!titleOnly && (view==='edit'
        ? <textarea aria-label={l('编辑修改稿','Edit draft')} value={insert} readOnly={busy}
            onChange={e=>{setError('');setInsert(e.target.value);}}/>
        : <div className="note-review-paper" tabIndex={0} key={view}>
            <NoteTextReview before={before} after={insert} compare={view==='diff'} renderers={renderers} en={locale==='en'}/>
          </div>)}
      {(warning || error) && <div role="alert" className="error">{warning || error}</div>}
      <footer>
        <button type="button" className="tool-btn" disabled={busy} onClick={back}>{l('返回','Back')}</button>
        <button type="button" className="primary" disabled={invalid} onClick={apply}>
          {busy && <LoaderCircle className="spin" size={15}/>}{action}
        </button>
      </footer>
    </dialog>,document.body)}
  </>;
}
