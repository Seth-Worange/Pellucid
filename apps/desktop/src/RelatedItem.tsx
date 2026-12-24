import { useContext, useId, useRef, useState } from 'react';
import { BookOpen, Columns2, CopyPlus, Ellipsis, FolderInput, PenLine, Pencil } from 'lucide-react';
import type { LibraryRow } from '../../../shared/library-view.ts';
import { NoteLibrary } from './note-library.ts';
import { L, type Locale } from './i18n.ts';

export interface LibraryActions {
  collections: string[];
  onManageCollections:(item:LibraryRow['item'])=>void;
  onUpdateSource: (id:string, patch:{pinned?:boolean;collection?:string}) => Promise<void>;
  onSelectSource: (id:string, note:boolean|'beside') => void;
  onRenameNote: (id:string, title:string) => Promise<void>;
}

// A reading note can only move with its source. Never give it the source's trash action.
export function RelatedItem({row:{item, linked, note}, locale, onSelectSource, onRenameNote, onManageCollections}:
  Pick<LibraryActions,'onSelectSource'|'onRenameNote'|'onManageCollections'> & {row:LibraryRow; locale:Locale}) {
  const library=useContext(NoteLibrary);
  const menu = useId();
  const popover = useRef<HTMLDivElement>(null);
  const [edit,setEdit] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!linked && (note || !item.noteTitle)) return null;
  const open = linked ? L(locale,'打开原文','Open source') : L(locale,'打开阅读笔记','Open reading note');
  const rename = L(locale,'重命名笔记','Rename note');
  const disabled = saving || !edit?.trim();
  async function save() {
    if (disabled || !edit) return;
    setSaving(true);
    try {
      await onRenameNote(item.id,edit.trim());
      popover.current?.hidePopover();
    } catch { setError(L(locale,'保存失败，请重试','Could not save. Try again.')); }
    finally { setSaving(false); }
  }
  function select(asNote:boolean|'beside') {
    popover.current?.hidePopover();
    onSelectSource(item.id, asNote);
  }
  return <span className="related-item" onClick={e=>e.stopPropagation()}>
    <button type="button" className="icon-btn xs" title={open+' · '+(linked ? item.title : item.noteTitle)} aria-label={open}
      onClick={()=>select(!linked)}>{linked ? <BookOpen size={14}/> : <PenLine size={14}/>}</button>
    {linked && <>
      <button type="button" className="icon-btn xs source-more" popoverTarget={menu}
        aria-label={L(locale,'笔记操作','Note actions')}><Ellipsis size={16}/></button>
      <div id={menu} ref={popover} popover="auto" data-liquid-glass="popover" className="source-action-menu"
        onToggle={e=>{ if (e.newState==='closed') { setEdit(undefined); setError(''); } }}>
        {edit===undefined ? <>
          <button type="button" onClick={()=>select(true)}><PenLine size={14}/>{L(locale,'打开笔记','Open note')}</button>
          <button type="button" onClick={()=>setEdit(item.noteTitle || item.title)}><Pencil size={14}/>{rename}</button>
          <button type="button" onClick={()=>{popover.current?.hidePopover();onManageCollections(item);}}><FolderInput size={14}/>{L(locale,'原文与笔记的合集','Collections for source and note')}</button>
          <button type="button" onClick={()=>{popover.current?.hidePopover();library?.show({id:item.id,copy:true});}}>
            <CopyPlus size={14}/>{L(locale,'另存为独立笔记','Save as standalone note')}</button>
          <button type="button" onClick={()=>select('beside')}><Columns2 size={14}/>{L(locale,'与原文对照','Show beside source')}</button>
          <button type="button" onClick={()=>select(false)}><BookOpen size={14}/>{open}</button>
        </> : <form className="library-rename" onSubmit={e=>{e.preventDefault(); void save();}}>
          <input autoFocus onFocus={e=>e.target.select()} aria-label={rename} value={edit} maxLength={400}
            disabled={saving} onChange={e=>setEdit(e.target.value)}/>
          {error && <p role="alert" className="error">{error}</p>}
          <button type="button" onClick={()=>popover.current?.hidePopover()}>{L(locale,'取消','Cancel')}</button>
          <button type="submit" className="primary" disabled={disabled}>{L(locale,'保存','Save')}</button>
        </form>}
      </div>
    </>}
  </span>;
}
