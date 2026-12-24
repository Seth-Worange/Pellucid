import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, BookOpen, Columns2, CopyPlus, Link2, PenLine, Plus, Search, X } from 'lucide-react';
import { isStandaloneNote, type SourceSummary, type NoteVersion, type Reading, type Source } from '../../../shared/protocol.ts';
import { sourceCollections } from '../../../shared/collections.ts';
import { api } from './hub-client.ts';
import { L, type Locale } from './i18n.ts';
import { NoteLibrary, savedRevision, type NoteRequest } from './note-library.ts';
import { AccountDialog } from './AccountControls.tsx';
import './note-relations.css';

export default function NoteRelations({item,items,request,token,locale,close,open,changed,compare}:{
  item:SourceSummary; items:SourceSummary[]; request:NoteRequest; token:string; locale:Locale;
  compare:(source:string,note:string)=>void; close:()=>void; open:(id:string,note:boolean,reading?:Reading,reveal?:{revision:number;from:number})=>void; changed:()=>Promise<void>;
}) {
  const {editors}=useContext(NoteLibrary)!;
  const dialog=useRef<HTMLDialogElement>(null);
  const [ids,setIds]=useState<Set<string>>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [limit,setLimit]=useState(50);
  const [name,setName]=useState(item.noteTitle || item.title);
  const [query,setQuery]=useState('');
  const note=isStandaloneNote(item);
  const excerpt=!!request.annotationId;
  const {copy}=request;
  const title=copy ? L(locale,'另存为独立笔记','Save as standalone note') :
    note ? L(locale,'引用资料','Cite sources') : excerpt ? L(locale,'插入独立笔记','Add to standalone note') : L(locale,'关联笔记','Linked notes');
  useLayoutEffect(()=>{
    if (copy) return;
    const modal=dialog.current!;
    modal.showModal();
    const controller=new AbortController();
    void api<{ids:string[]}>('/v1/sources/'+item.id+'/note/links',token,undefined,'GET',controller.signal)
      .then(data=>setIds(new Set(data.ids))).catch(err=>{if (!controller.signal.aborted) setError(err.message);});
    return ()=>{controller.abort();modal.close();};
  },[copy,item.id,token]);
  const lists=useMemo(()=>{
    const linked:SourceSummary[]=[], candidates:SourceSummary[]=[];
    const term=query.toLowerCase().trim();
    if (ids) for (const row of items) {
      if (row.zoteroLocal || isStandaloneNote(row)===note ||
          term && !(row.title+' '+sourceCollections(row).join(' ')).toLowerCase().includes(term)) continue;
      (ids.has(row.id) ? linked : candidates).push(row);
    }
    return {linked,candidates};
  },[items,ids,note,query]);

  async function save(row?:SourceSummary) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const target=copy || note ? item : row;
      const revision=target ? await savedRevision(target,editors,locale) : 0;
      const sourceId=note ? row!.id : item.id;
      const path='/v1/sources/'+sourceId+'/note/';
      const result=copy
        ? await api<{source:Source;reading:Reading}>(path+'copy',token,{revision,title:name.trim(),trash:false})
        : await api<{source:Source;note:NoteVersion;reading?:Reading;insertedAt?:number}>(path+'reference',token,
          {noteId:target?.id,revision,annotationId:request.annotationId,comment:request.comment,english:locale==='en'});
      if ('note' in result) editors.get(result.source.id)?.load(result.note);
      await changed();
      close();
      open(result.source.id,true,result.reading,'insertedAt' in result && result.insertedAt!==undefined
        ? {revision:result.note.revision,from:result.insertedAt} : undefined);
    } catch (err) {
      void changed();
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  if (copy) return <AccountDialog locale={locale} title={title} icon={<CopyPlus size={22}/>}
    description={item.zoteroLocal ? L(locale,'原笔记留在 Zotero 资料下。独立副本可参与云同步。','The original stays with the Zotero item. The copy can sync to the cloud.') :
      L(locale,'原笔记保留，副本可单独编辑。','The original stays in place. Edit the copy independently.')}
    pending={busy} disabled={busy || !name.trim()} cancel={close}
    action={{label:L(locale,'另存为','Save copy'),run:()=>void save()}}>
    <input className="note-copy-name" autoFocus aria-label={L(locale,'笔记名称','Note title')} maxLength={400} value={name}
      onFocus={e=>e.target.select()} onChange={e=>setName(e.target.value)} disabled={busy}
      onKeyDown={e=>{if (e.key==='Enter' && !e.nativeEvent.isComposing && name.trim()) void save();}}/>
    {error && <p role="alert" className="error">{error}</p>}
  </AccountDialog>;

  const add=note ? L(locale,'引用','Cite') : L(locale,'插入','Insert');
  function group(label:string,rows:SourceSummary[],linked:boolean) {
    if (!rows.length) return null;
    const visible=rows.slice(0,limit);
    const compareLabel=L(locale,'对照阅读','Compare side by side');
    return <section>
      <h4>{label}</h4>
      {visible.map(row=>{
        const go=linked && !excerpt;
        return <div className="reference-row" key={row.id}>
          <button type="button" className="reference-option" disabled={busy}
          title={row.title} onClick={()=>{if (go) {close();open(row.id,!note);} else void save(row);}}>
          {note ? <BookOpen size={16}/> : <PenLine size={16}/>}
          <span>{row.title}{row.collection && <small title={sourceCollections(row).join('\n')}>{row.collection}{row.extraCollections && ' +'+row.extraCollections.length}</small>}</span>
          {go ? <ArrowUpRight size={16} aria-label={L(locale,'打开','Open')}/> : <span>{add}</span>}
          </button>
          {go && <button type="button" className="icon-btn sm" disabled={busy} title={compareLabel}
            aria-label={compareLabel+' · '+row.title}
            onClick={()=>{close();if (note) compare(row.id,item.id);else compare(item.id,row.id);}}>
            <Columns2 size={16}/></button>}
        </div>;
      })}
      {visible.length<rows.length && <button type="button" className="reference-new" onClick={()=>setLimit(limit+50)}>
        {L(locale,'显示更多','Show more')}</button>}
    </section>;
  }
  return <dialog className="account-dialog reference-dialog" ref={dialog} aria-label={title}
    onCancel={e=>{e.preventDefault();if (!busy) close();}} onKeyDown={e=>e.stopPropagation()}>
    <header><Link2 size={18}/><h3>{title}</h3>
      <button type="button" disabled={busy} className="icon-btn sm" onClick={close} aria-label={L(locale,'关闭','Close')}><X size={16}/></button>
    </header>
    <label><Search size={16}/><input autoFocus type="search" value={query} onChange={e=>{setLimit(50);setQuery(e.target.value);}}
      aria-label={L(locale,'搜索','Search')} placeholder={note ? L(locale,'搜索资料或合集','Search sources or collections') : L(locale,'搜索独立笔记或合集','Search notes or collections')}/></label>
    {error && <p role="alert" className="error">{error}</p>}
    <div className="reference-list" aria-busy={!ids || busy}>
      {group(note ? L(locale,'已引用','Cited') : L(locale,'引用此资料的笔记','Notes citing this source'),lists.linked,true)}
      {group(note ? L(locale,'添加引用','Add citation') : L(locale,'插入独立笔记','Add to standalone note'),lists.candidates,false)}
      {ids && !lists.linked.length && !lists.candidates.length && <p className="muted">{query ? L(locale,'无匹配结果','No results') :
        note ? L(locale,'暂无可引用的资料','No sources available') : L(locale,'暂无独立笔记','No standalone notes')}</p>}
    </div>
    {!note && <button type="button" className="reference-new" disabled={busy || !ids} onClick={()=>void save()}>
      <Plus size={16}/>{L(locale,'新建笔记并插入','Insert into new note')}</button>}
  </dialog>;
}
