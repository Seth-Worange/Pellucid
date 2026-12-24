import { useEffect, useRef, useState } from 'react';
import { membershipLimit, sourceCollections, validPath } from '../../../shared/collections.ts';
import { BookOpen, Folder, FolderPlus, PenLine, Search, X } from 'lucide-react';
import { isStandaloneNote, type SourceSummary } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

type Choice = {id:string; title:string; source?:SourceSummary};

export function CollectionPicker({locale, collection, sources, add, close}: {
  locale:Locale; collection:string; sources:SourceSummary[]; add:(ids:string[])=>Promise<void>; close:()=>void;
}) {
  const choices = sources.filter(item=>!sourceCollections(item).includes(collection))
    .map(source=>({id:source.id,title:source.title,source}));
  return <Picker locale={locale} title={L(locale,'添加到合集','Add to collection')} destination={collection}
    choices={choices} save={add} close={close}/>;
}

export function MembershipPicker({locale, item, collections, save, close}: {
  locale:Locale; item:SourceSummary; collections:string[]; save:(paths:string[])=>Promise<void>; close:()=>void;
}) {
  const title=item.noteTitle && !isStandaloneNote(item) ? L(locale,'原文与笔记的合集','Collections for source and note') : L(locale,'所属合集','Collections');
  return <Picker locale={locale} title={title} destination={item.title} initial={sourceCollections(item)}
    choices={collections.map(id=>({id,title:id}))} save={save} close={close}/>;
}

function Picker({locale,title,destination,choices,save,initial,close}: {
  locale:Locale; title:string; destination:string; choices:Choice[]; initial?:string[];
  save:(ids:string[])=>Promise<void>; close:()=>void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(()=>new Set(initial));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  const name=query.trim();
  const term=name.toLocaleLowerCase();
  const visible=choices.filter(item=>item.title.toLocaleLowerCase().includes(term) || item.source?.noteTitle?.toLocaleLowerCase().includes(term));
  const created=initial ? [...selected].filter(id=>!choices.some(row=>row.id===id)) : [];
  if (initial && validPath(name) && !choices.some(row=>row.id===name) && !selected.has(name)) created.unshift(name);
  for (const id of created) if (id.toLocaleLowerCase().includes(term)) visible.unshift({id,title:id});
  const unchanged=initial ? selected.size===initial.length && initial.every(path=>selected.has(path)) : !selected.size;
  const search=initial ? L(locale,'搜索或新建合集','Find or create a collection') : L(locale,'搜索资料或笔记','Search sources or notes');
  const allChecked = visible.length > 0 && visible.every(item => selected.has(item.id));
  function toggle(items: Choice[], checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous);
      for (const item of items) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  }
  async function submit() {
    setBusy(true);
    setError('');
    try { await save([...selected]); close(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '保存失败', 'Could not save')); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} data-liquid-glass="modal" className="chat-catalog collection-picker" aria-labelledby="collection-picker-title collection-picker-destination"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header className="chat-catalog-header">
      <div className="collection-picker-heading">
        <h2 id="collection-picker-title">{title}</h2>
        <span className="collection-picker-destination"><Folder size={14} aria-hidden="true" />
          <span id="collection-picker-destination" title={destination}>{destination}</span>
        </span>
      </div>
      <button type="button" className="icon-btn sm" disabled={busy} aria-label={L(locale, '关闭', 'Close')} onClick={close}><X size={16} /></button>
    </header>
    <label className="chat-catalog-search"><Search size={15} aria-hidden="true" />
      <input autoFocus type="search" value={query} onChange={e => setQuery(e.target.value)}
        placeholder={search} aria-label={search} />
    </label>
    {!initial && visible.length > 0 && <label className="collection-picker-all">
      <input type="checkbox" checked={allChecked} disabled={busy}
        ref={node => { if (node) node.indeterminate = !allChecked && visible.some(item => selected.has(item.id)); }}
        onChange={e => toggle(visible, e.target.checked)} />
      {term ? L(locale, '全选搜索结果', 'Select all results') : L(locale, '全选', 'Select all')}
    </label>}
    <div className="collection-picker-list">
      {visible.map(item => <label key={item.id} className="collection-picker-row">
        <input type="checkbox" checked={selected.has(item.id)} disabled={busy || (!!initial && selected.size>=membershipLimit && !selected.has(item.id))} onChange={e => toggle([item], e.target.checked)} />
        {item.source ? (isStandaloneNote(item.source) ? <PenLine size={14} aria-label={L(locale,'笔记','Note')}/> : <BookOpen size={14} aria-label={L(locale,'资料','Source')}/>)
          : created.includes(item.id) ? <FolderPlus size={14} aria-label={L(locale,'新建合集','New collection')}/> : <Folder size={14}/>}
        <span title={item.title}>{item.title}{item.source && !isStandaloneNote(item.source) && item.source.noteTitle && <small> · {item.source.noteTitle}</small>}</span>
        {item.source?.collection && <small title={sourceCollections(item.source).join('\n')}><Folder size={12} aria-hidden="true" />{item.source.collection}{item.source.extraCollections && ' +'+item.source.extraCollections.length}</small>}
      </label>)}
      {!visible.length && !error && <p className="muted" role="status">{term ? L(locale, '没有匹配的内容', 'No matches') : initial ? L(locale,'输入名称新建合集','Type a name to create a collection') : L(locale, '没有可添加的内容', 'No items to add')}</p>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <footer className="actions">
      <button type="button" disabled={busy} onClick={close}>{L(locale, '取消', 'Cancel')}</button>
      <button type="button" className="primary" disabled={busy || unchanged} onClick={() => void submit()}>
        {busy ? L(locale, '正在保存…', 'Saving…') : initial ? L(locale,'保存','Save') : selected.size ? L(locale, `添加（${selected.size}）`, `Add (${selected.size})`) : L(locale, '添加', 'Add')}
      </button>
    </footer>
  </dialog>;
}
