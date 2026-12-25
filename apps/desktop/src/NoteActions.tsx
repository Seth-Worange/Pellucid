import { useId, useRef, useState } from 'react';
import { setOutlineSide, useOutlineSide } from './note-outline-side.ts';
import { MoveHorizontal, ListTree, Check, ChevronLeft, ChevronRight, Download, Ellipsis, FileText, FileType, Trash2, Type } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import { currentNoteFont, noteFonts, setNoteFont, currentNoteScale, setNoteScale } from './typography.ts';

export function NoteActions({ locale, fullWidth, toggleWidth, disabled, saveFile, destination, publish, children, remove, title: noteTitle }: {
  fullWidth: boolean; toggleWidth?: () => void;
  locale: Locale; disabled: boolean; saveFile: (format: 'md' | 'pdf') => void;
  destination?: string; publish: () => void;
  children?: React.ReactNode; remove?: () => void; title: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = useRef(remove);
  const id = useId();
  const title = L(locale, '笔记选项与导出', 'Note options and export');
  const [section, setSection] = useState<'font'|'outline'>();
  const outline = useOutlineSide();
  const choosingFont = section === 'font';
  const outlineLabel = L(locale, '笔记目录', 'Note outline');
  const [selectedFont,selectFont]=useState(currentNoteFont);
  const [scale, selectScale] = useState(currentNoteScale);
  const selected = choosingFont && selectedFont;
  const label = L(locale, '笔记字体', 'Note font');
  return <>
    <button type="button" className="icon-btn sm" aria-label={title} title={title} ref={trigger} popoverTarget={id}>
      <Ellipsis size={18}/>
    </button>
    <div className="note-export-menu note-options" data-liquid-glass="popover" id={id} popover="auto" role="group" aria-label={choosingFont ? label : section ? outlineLabel : title}
      onBeforeToggle={e => {
        if (e.newState === 'closed') setSection(undefined);
        if (e.newState !== 'open' || !trigger.current) return;
        const box = trigger.current.getBoundingClientRect();
        e.currentTarget.style.top = Math.max(8, Math.min(box.bottom + 6, innerHeight - e.currentTarget.offsetHeight - 8)) + 'px';
        e.currentTarget.style.left = Math.max(8, Math.min(box.right - 208, innerWidth - 216)) + 'px';
      }}
      onClick={e => { if ((e.target as Element).closest('button')) e.currentTarget.hidePopover(); }}>
      {section && <button type="button" aria-label={L(locale,'返回笔记选项','Back to note options')}
        onClick={e => {e.stopPropagation(); setSection(undefined);}}>
        <ChevronLeft size={15}/>{choosingFont ? label : outlineLabel}
      </button>}
      {section && <hr/>}
      {section === 'outline' ? (['left','right'] as const).map(side =>
        <button key={side} type="button" aria-pressed={side === outline}
          onClick={()=>setOutlineSide(side)}>
          {side === 'left' ? L(locale,'左侧','Left') : L(locale,'右侧','Right')}
          {side === outline && <Check className="note-menu-end" size={15}/>}
        </button>) :
      selected ? <>{noteFonts.map(font => <button type="button" key={font.id} aria-pressed={font === selected}
        onClick={event => { event.stopPropagation(); setNoteFont(font); selectFont(font); }}>
        <span style={{fontFamily:font.family}} data-note-sample={font.id}>{L(locale,font.zh,font.en)}</span>
        {font === selected && <Check className="note-menu-end" size={15}/>}
      </button>)}
      <hr/>
      <div className="note-scale" onClick={e => e.stopPropagation()}>
        <label htmlFor={id+'-size'}>{L(locale,'全部笔记字号','All note sizes')}</label>
        <button type="button" title={L(locale,'恢复默认字号','Reset size')} onClick={()=>{setNoteScale(100);selectScale(100);}}>{scale}%</button>
        <input type="range" min={85} max={120} step={5} id={id+'-size'} value={scale} aria-valuetext={scale+'%'}
          onChange={e=>{const size=e.target.valueAsNumber;setNoteScale(size);selectScale(size);}}/>
      </div>
      </> : <>
      <button type="button" onClick={e => { e.stopPropagation(); selectFont(currentNoteFont()); selectScale(currentNoteScale()); setSection('font'); }}>
        <Type size={15}/>{label}<ChevronRight size={14} className="note-menu-end"/>
      </button>
      <button type="button" onClick={e => { e.stopPropagation(); setSection('outline'); }}>
        <ListTree size={15}/>{outlineLabel}<ChevronRight size={14} className="note-menu-end"/>
      </button>
      {toggleWidth && <button type="button" aria-pressed={fullWidth} onClick={toggleWidth}>
        <MoveHorizontal size={15}/>{L(locale,'全宽','Full width')}
        {fullWidth && <Check className="note-menu-end" size={15}/>}
      </button>}
      <hr/>
      {children}
      <button type="button" disabled={disabled} onClick={() => saveFile('md')}><FileText size={15}/>{L(locale, '导出 Markdown', 'Export Markdown')}</button>
      <button type="button" disabled={disabled} onClick={() => saveFile('pdf')}><FileType size={15}/>{L(locale, '导出 PDF', 'Export PDF')}</button>
      {destination && <><hr/><button type="button" disabled={disabled} onClick={publish}><Download size={15}/>{destination}</button></>}
      {remove && <><hr/><button type="button" className="danger" disabled={disabled} onClick={() => {
        confirm.current = remove;
        dialog.current?.showModal();
      }}><Trash2 size={15}/>{L(locale,'删除阅读笔记','Delete reading note')}</button></>}
      </>}
    </div>
    {remove && <dialog ref={dialog} data-liquid-glass="modal" className="modal-card chat-delete-dialog"
      aria-labelledby={id + '-title'} aria-describedby={id + '-body'} onCancel={e => e.stopPropagation()}>
      <h2 id={id + '-title'}>{L(locale, '删除阅读笔记？', 'Delete reading note?')}</h2>
      <p id={id + '-body'}>{L(locale, '将删除「' + noteTitle + '」的本地笔记全文（包括手写内容）和待采纳建议。原资料、批注、问答和已导出的文件会保留。',
        'Delete the local note “' + noteTitle + '”, including your edits and pending suggestions. The source, annotations, chats and exports will remain.')}</p>
      <div className="actions">
        <button type="button" autoFocus onClick={() => dialog.current?.close()}>{L(locale,'取消','Cancel')}</button>
        <button type="button" disabled={disabled} className="danger chat-delete-confirm" onClick={() => {
          dialog.current?.close();
          confirm.current?.();
        }}>{L(locale,'删除笔记','Delete note')}</button>
      </div>
    </dialog>}
  </>;
}
