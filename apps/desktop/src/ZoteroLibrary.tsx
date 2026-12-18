import { useEffect, useRef, useState } from 'react';
import { BookOpen, ChevronDown, ChevronRight, FileText, Folder, X } from 'lucide-react';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import type { ZoteroCatalog } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import { SourceActivity } from './SourceActivity.tsx';

export function ZoteroLibrary({ locale, load, open, close }: {
  locale: Locale; load: () => Promise<ZoteroCatalog>; open: (path: string, title: string) => Promise<void>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [data, setData] = useState<ZoteroCatalog>();
  const [revision, refresh] = useState(0);
  const [folder, select] = useState<number | null>(null);
  const [expanded, setExpanded] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    let active = true;
    setLoading(true); setError('');
    load().then(result => {
      if (!active) return;
      setData(result);
      select(prev => result.collections.some(f => f.id === prev) ? prev : null);
    }).catch(e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision, load]);

  async function read(path: string, title: string) {
    setBusy(true); setError('');
    try { await open(path, title); close(); }
    catch (e) { setError(e instanceof Error ? e.message : L(locale, '附件读取失败', 'Could not open attachment')); }
    finally { setBusy(false); }
  }
  const rows = data?.items.filter(item => (folder === null || item.collections.includes(folder)) && item.title.toLowerCase().includes(search.trim().toLowerCase()));
  function folders(parent: number | null) {
    return data?.collections.filter(f => f.parent === parent).map(f => {
      const nested = data.collections.some(child => child.parent === f.id);
      const unfolded = expanded.includes(f.id);
      const Icon = nested ? (unfolded ? ChevronDown : ChevronRight) : Folder;
      return <li key={f.id}>
        <div className="zotero-folder" data-selected={folder === f.id}>
          {nested ? <button className="icon-btn sm" aria-expanded={unfolded} aria-label={(unfolded ? L(locale,'折叠','Collapse') : L(locale,'展开','Expand')) + ' ' + f.name}
            onClick={() => setExpanded(ids => unfolded ? ids.filter(id => id !== f.id) : [...ids, f.id])}><Icon size={14}/></button>
            : <Folder className="zotero-folder-icon" size={14} aria-hidden="true"/>}
          <button className="lib-nav-row" aria-pressed={folder === f.id} onClick={() => select(f.id)}>
            <span className="lib-nav-label" title={f.name}>{f.name}</span></button>
        </div>
        {nested && unfolded && <ul>{folders(f.id)}</ul>}
      </li>;
    });
  }
  return <dialog ref={dialog} data-liquid-glass="modal" className="chat-catalog zotero-dialog" aria-labelledby="zotero-title"
    onClick={event => { if (event.target === event.currentTarget) close(); }}
    onCancel={close}>
    <div className="section-head"><h2 id="zotero-title">{L(locale,'Zotero 资料库','Zotero library')}</h2>
      <div className="subbar-group"><button type="button" className="icon-btn" aria-label={L(locale,'刷新','Refresh')} aria-busy={loading} disabled={loading} onClick={()=>refresh(v=>v+1)}><RefreshIcon size={15} busy={loading}/></button>
      <button type="button" className="icon-btn" aria-label={L(locale,'关闭','Close')} onClick={close}><X size={16}/></button></div></div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="zotero-columns"><nav aria-label={L(locale,'Zotero 分类','Zotero collections')}>
      <button className="lib-nav-row" aria-pressed={folder===null} onClick={()=>select(null)}><BookOpen size={14}/><span className="lib-nav-label">{L(locale,'全部条目','All items')}</span></button>
      <ul>{folders(null)}</ul></nav>
      <section><input type="search" aria-label={L(locale,'搜索条目','Search items')} placeholder={L(locale,'搜索条目','Search items')} value={search} onChange={e=>setSearch(e.target.value)} />
      <div className="zotero-items" aria-busy={loading}>
        {loading && !data && <p className="muted">{L(locale,'正在读取…','Loading…')}</p>}
        {!loading && !error && !rows?.length && <p className="muted">{L(locale,'没有匹配的条目','No matching items')}</p>}
        {rows?.map(item => {
          const title = item.title || item.files[0]?.name || L(locale,'未命名条目','Untitled item');
          const fileButton = (file: typeof item.files[number], label: string) => <button key={file.path} title={file.name} disabled={busy} onClick={()=>void read(file.path,title)}>
            <FileText size={15}/><span className="zotero-file-title">{label}</span>{file.activity && <SourceActivity item={file.activity} locale={locale}/>}
          </button>;
          if (item.files.length === 1) return fileButton(item.files[0]!, title);
          return <div key={item.id} className="zotero-item"><strong>{title}</strong>
            {item.files.length ? item.files.map(file=>fileButton(file,file.name))
              : <small className="muted">{L(locale,'无本地 PDF','No local PDF')}</small>}</div>;
        })}
      </div></section>
    </div>
  </dialog>;
}
