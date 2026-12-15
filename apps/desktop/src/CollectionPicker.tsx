import { useEffect, useRef, useState } from 'react';
import { Folder, Search, X } from 'lucide-react';
import type { SourceSummary } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

export function CollectionPicker({ locale, collection, sources, move, close }: {
  locale: Locale;
  collection: string;
  sources: SourceSummary[];
  move: (ids: string[]) => Promise<void>;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  const term = query.trim().toLocaleLowerCase();
  const visible = sources.filter(item => item.collection !== collection && item.title.toLocaleLowerCase().includes(term));
  const allChecked = visible.length > 0 && visible.every(item => selected.has(item.id));
  const moving = sources.some(item => item.collection && selected.has(item.id));
  function toggle(items: SourceSummary[], checked: boolean) {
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
    try { await move([...selected]); close(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '未能加入合集', 'Could not add to collection')); }
    finally { setBusy(false); }
  }
  return <dialog ref={dialog} data-liquid-glass="modal" className="chat-catalog collection-picker" aria-labelledby="collection-picker-title collection-picker-destination"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header className="chat-catalog-header">
      <div className="collection-picker-heading">
        <h2 id="collection-picker-title">{L(locale, '添加资料', 'Add sources')}</h2>
        <span className="collection-picker-destination"><Folder size={14} aria-hidden="true" />
          <span id="collection-picker-destination" title={collection}>{collection}</span>
        </span>
      </div>
      <button type="button" className="icon-btn sm" disabled={busy} aria-label={L(locale, '关闭', 'Close')} onClick={close}><X size={16} /></button>
    </header>
    <label className="chat-catalog-search"><Search size={15} aria-hidden="true" />
      <input autoFocus type="search" value={query} onChange={e => setQuery(e.target.value)}
        placeholder={L(locale, '搜索资料', 'Search sources')} aria-label={L(locale, '搜索资料', 'Search sources')} />
    </label>
    {visible.length > 0 && <label className="collection-picker-all">
      <input type="checkbox" checked={allChecked} disabled={busy}
        ref={node => { if (node) node.indeterminate = !allChecked && visible.some(item => selected.has(item.id)); }}
        onChange={e => toggle(visible, e.target.checked)} />
      {term ? L(locale, '全选搜索结果', 'Select all results') : L(locale, '全选', 'Select all')}
    </label>}
    <div className="collection-picker-list">
      {visible.map(item => <label key={item.id} className="collection-picker-row">
        <input type="checkbox" checked={selected.has(item.id)} disabled={busy} onChange={e => toggle([item], e.target.checked)} />
        <span title={item.title}>{item.title}</span>
        {item.collection && <small title={item.collection}><Folder size={12} aria-hidden="true" />{item.collection}</small>}
      </label>)}
      {!visible.length && !error && <p className="muted" role="status">{term ? L(locale, '没有匹配的资料', 'No matching sources') : L(locale, '没有可添加的资料', 'No sources to add')}</p>}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    <footer className="actions">
      <button type="button" disabled={busy} onClick={close}>{L(locale, '取消', 'Cancel')}</button>
      <button type="button" className="primary" disabled={busy || !selected.size} onClick={() => void submit()}>
        {busy ? L(locale, '正在保存…', 'Saving…') : moving ? L(locale, `移入合集（${selected.size}）`, `Move (${selected.size})`)
          : selected.size ? L(locale, `添加（${selected.size}）`, `Add (${selected.size})`) : L(locale, '添加', 'Add')}
      </button>
    </footer>
  </dialog>;
}
