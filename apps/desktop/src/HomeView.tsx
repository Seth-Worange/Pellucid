import { CollectionResearchIcon } from '../../../shared/action-icons.ts';
import { childOf, collectionLimit, separator, sourceCollections, validPath } from '../../../shared/collections.ts';
import { memo, type ReactNode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, ArrowUpRight, BookOpen, BookOpenCheck, CheckCircle2, FileText, FolderOpen, FolderPlus, Globe,
  PenLine, Highlighter, LayoutGrid, Link2, List, ListPlus, MessageSquare, Settings2, Star, Upload, Puzzle, FileOutput, X,
} from 'lucide-react';
import type { HubStatus, SourceSummary } from '../../../shared/protocol.ts';
import { CustomSelect } from '../../../shared/CustomSelect.tsx';
import { L, t, type Locale } from './i18n.ts';
import { AnimatedNumber } from '../../../shared/motion.tsx';
import { collectionLabels, type SourceSort } from './catalog.ts';
import type { LibraryFilter, LibraryRow, LibraryScope, LibraryType } from '../../../shared/library-view.ts';
import { LibraryTypes } from '../../../shared/LibraryTypes.tsx';
import { RelatedItem, type LibraryActions } from './RelatedItem.tsx';
import './home-guide.css';

type CatalogLayout = 'grid' | 'list';

const HOME_LAYOUT_KEY = 'pellucid-home-layout';
const HOME_GUIDE_KEY = 'pellucid-reading-guide-v1';

interface HomeViewProps extends LibraryActions {
  locale: Locale;
  rows: LibraryRow[];
  filter: LibraryFilter;
  hasItems: boolean;
  showSidebar: boolean;
  trashList: ReactNode;
  query: string;
  onClearSearch: () => void;
  onReset: () => void;
  onNavigate: (scope:LibraryScope, collection?:string) => void;
  onType: (type:LibraryType) => void;
  sortBy: SourceSort;
  onSort: (sort:SourceSort) => void;
  newLibrary: boolean;
  onGuide: () => void;
  hubStatus: HubStatus;
  hasDesktopBridge: boolean;
  importUrl: string;
  setImportUrl: (v: string) => void;
  webImportMode: 'link' | 'archive';
  setWebImportMode: (m: 'link' | 'archive') => void;
  importingUrl: boolean;
  importError: string;
  onImportUrl: (url: string) => void;
  onPickFile: () => void;
  onNewNote: () => void;
  onOpenImportModal: () => void;
  onOpenSettings: (tab?: 'appearance' | 'model' | 'local' | 'export' | 'connection') => void;
  onCreateCollection: (name: string) => Promise<boolean>;
  onResearch:(path:string)=>void;
  onAddToCollection: (name: string) => void;
}

function shortDateFormatter(locale:Locale) {
  const lang=locale==='en' ? 'en-US' : 'zh-CN';
  const short=new Intl.DateTimeFormat(lang,{month:'short',day:'numeric'});
  const full=new Intl.DateTimeFormat(lang,{year:'numeric',month:'short',day:'numeric'});
  return (iso:string) => {
    const date=new Date(iso);
    if (Number.isNaN(date.getTime())) return '—';
    return (date.getFullYear()===new Date().getFullYear() ? short : full).format(date);
  };
}

function sourceSubtitle({item, hits, linked, note, label}: LibraryRow, locale: Locale): string {
  if (hits.length) return hits[0]!.snippet;
  if (linked) return L(locale,'原文 · ','Source · ')+item.title;
  if (note) return item.notePreview!==label ? item.notePreview || '' : '';
  if (item.kind === 'web') {
    try {
      return new URL(item.url).hostname;
    } catch {
      return item.url;
    }
  }
  if (item.url.startsWith('file://')) {
    const raw = item.url.split('/').pop() || '';
    let filename = raw;
    try { filename = decodeURIComponent(raw); } catch { /* A literal % is valid in a local file name. */ }
    return filename === item.title || filename.replace(/\.(pdf|md|markdown|txt)$/i, '') === item.title ? '' : filename;
  }
  return item.kind === 'pdf' ? '' : 'Markdown';
}

function useSlidingPill(activeKey: string, depsKey?: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = containerRef.current;
    const pill = el?.querySelector<HTMLElement>('.sliding-pill');
    const active = el?.querySelector<HTMLElement>('[aria-selected="true"], [aria-pressed="true"]');
    if (!el || !pill || !active) return;
    // Keep the highlight on its row when compact windows wrap the filters.
    const measure = () => {
      const {offsetLeft, offsetTop, offsetWidth, offsetHeight} = active;
      pill.style.transform = `translate(${offsetLeft}px, ${offsetTop}px)`;
      pill.style.width = offsetWidth + 'px';
      pill.style.height = offsetHeight + 'px';
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(active);
    return () => ro.disconnect();
  }, [activeKey, depsKey]);

  return containerRef;
}

const CatalogRows = memo(function CatalogRows({rows,layout,collections,locale,onSelectSource,onRenameNote,onUpdateSource,onManageCollections}:
  Pick<HomeViewProps,'collections'|'locale'|'onSelectSource'|'onRenameNote'|'onUpdateSource'|'onManageCollections'|'rows'> & {layout:CatalogLayout}) {
  const labels=useMemo(()=>collectionLabels(collections),[collections]);
  const formatDate=useMemo(()=>shortDateFormatter(locale),[locale]);
  const related = (row:LibraryRow) => (row.linked || !row.note && row.item.noteTitle)
    ? <RelatedItem row={row} locale={locale} onManageCollections={onManageCollections} onSelectSource={onSelectSource} onRenameNote={onRenameNote}/> : null;
  const collectionSelect=({item}:LibraryRow)=>{
    const label=item.collection ? labels.get(item.collection) || item.collection : L(locale,'未整理','Unfiled');
    const names=sourceCollections(item);
    return <button type="button" className="catalog-col-select" title={names.join('\n') || label}
      aria-label={L(locale, '设置 '+item.title+' 的合集','Set collections for '+item.title)+' · '+(names.join(', ')||label)}
      onClick={()=>onManageCollections(item)}>
      <FolderOpen size={13}/><span>{label}</span>{names.length>1 && <small>+{names.length-1}</small>}
    </button>;
  };
  return layout==='grid' ? (
    <div className="home-catalog-grid" role="list" aria-label={L(locale, '阅读卡片网格', 'Catalog grid')}>
      {rows.map(row => {
        const {item,note,label,linked} = row;
        const sub = sourceSubtitle(row, locale);
        const kindLabel = linked ? L(locale,'阅读笔记','Reading note') : note ? L(locale,'笔记','Note') : item.kind === 'pdf' ? 'PDF' : item.kind === 'web' ? L(locale,'网页','Web') : 'Markdown';
        return (
          <article
            key={item.id}
            role="listitem"
            className={`catalog-card${item.pinned ? ' is-pinned' : ''}`}
            onClick={() => onSelectSource(item.id,note)}
          >
            <div className="catalog-card-top">
              <span className={`catalog-kind-badge kind-${note?'note':item.kind}`}>
                {note ? <PenLine size={14}/> : item.kind === 'pdf' ? <BookOpen size={13} /> : item.kind === 'web' ? <Globe size={13} /> : <FileText size={13} />}
                <span>{kindLabel}</span>
              </span>
              <div className="catalog-card-actions">{related(row)}
              {!linked && <button
                type="button"
                className={`icon-btn xs pin-btn${item.pinned ? ' active' : ''}`}
                title={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶', 'Pin')}
                aria-label={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶', 'Pin')}
                onClick={e => {
                  e.stopPropagation();
                  void onUpdateSource(item.id, { pinned: !item.pinned });
                }}
              >
                <Star size={13} fill={item.pinned ? 'currentColor' : 'none'} />
              </button>}
              </div>
            </div>

            <div className="catalog-card-body">
              <h3 className="catalog-card-title"><button type="button" className="catalog-open" title={label}
                onClick={e => { e.stopPropagation(); onSelectSource(item.id,note); }}>{label}</button></h3>
              <ArrowUpRight className="catalog-open-hint" size={15} aria-hidden="true" />
              {sub && <span className="catalog-card-sub">{sub}</span>}
            </div>

            <div className="catalog-card-foot" onClick={e => e.stopPropagation()}>
              <div className="catalog-card-col">
                {collectionSelect(row)}
              </div>
              <div className="catalog-card-meta tabular">
                {!linked && item.annotationCount > 0 && (
                  <span className="catalog-mini-stat" title={t(locale, 'sidebar.annotations')}>
                    <Highlighter size={13} /> <AnimatedNumber value={item.annotationCount} />
                  </span>
                )}
                {!linked && (item.turnCount ?? 0) > 0 && (
                  <span className="catalog-mini-stat" title={t(locale, 'sidebar.turns')}>
                    <MessageSquare size={13} /> <AnimatedNumber value={item.turnCount ?? 0} />
                  </span>
                )}
                <span className="catalog-card-date">{formatDate(item.updatedAt)}</span>
              </div>
            </div>
          </article>
        );
      })}
    </div>
  ) : (
    <div className="home-catalog-table" role="table" aria-label={L(locale, '阅读目录', 'Catalog list')}>
      <div className="catalog-head" role="row">
        <span role="columnheader">{L(locale, '标题', 'Title')}</span>
        <span role="columnheader">{L(locale, '合集', 'Collection')}</span>
        <span role="columnheader">{L(locale, '概况', 'Activity')}</span>
        <span role="columnheader" className="col-right">{L(locale, '最近更新', 'Updated')}</span>
        <span role="columnheader" className="col-center">{L(locale, '置顶', 'Pin')}</span>
      </div>

      {rows.map(row => {
        const {item,note,label,linked} = row;
        const sub = sourceSubtitle(row, locale);
        const noteSummary = linked ? L(locale,'阅读笔记','Reading note') : item.annotationCount > 0 || (item.turnCount ?? 0) > 0
          ? [
              item.annotationCount > 0 ? `${item.annotationCount} ${t(locale, 'sidebar.annotations')}` : '',
              (item.turnCount ?? 0) > 0 ? `${item.turnCount} ${t(locale, 'sidebar.turns')}` : '',
            ].filter(Boolean).join(' · ')
          : note ? L(locale,'笔记','Note') : '—';
        return (
          <div
            key={item.id}
            role="row"
            className="catalog-row"
            tabIndex={0}
            onClick={() => onSelectSource(item.id,note)}
            onKeyDown={e => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectSource(item.id,note);
              }
            }}
          >
            <div className="catalog-cell-title" role="cell">
              <span className={`kind-icon kind-${note?'note':item.kind}`}>
                {note ? <PenLine size={14}/> : item.kind === 'pdf' ? <BookOpen size={15} /> : item.kind === 'web' ? <Globe size={15} /> : <FileText size={15} />}
              </span>
              <div className="catalog-title-stack">
                <span className="catalog-title" title={label}>{label}</span>
                {sub && <span className="catalog-sub">{sub}</span>}
              </div>
              {related(row)}
            </div>

            <div className="catalog-cell-col" role="cell" onClick={e => e.stopPropagation()}>
              {collectionSelect(row)}
            </div>

            <div className="catalog-cell-stats tabular" role="cell">
              {noteSummary}
            </div>

            <div className="catalog-cell-date tabular col-right" role="cell">
              {formatDate(item.updatedAt)}
            </div>

            <div className="catalog-cell-pin col-center" role="cell" onClick={e => e.stopPropagation()}>
              {linked ? (item.pinned && <Star size={14} fill="currentColor" aria-label={L(locale,'已置顶','Pinned')}/>) : <button
                type="button"
                className={`icon-btn sm pin-btn${item.pinned ? ' active' : ''}`}
                title={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶', 'Pin')}
                aria-label={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶', 'Pin')}
                onClick={() => void onUpdateSource(item.id, { pinned: !item.pinned })}
              >
                <Star size={14} fill={item.pinned ? 'currentColor' : 'none'} />
              </button>}
            </div>
          </div>
        );
      })}
    </div>
  );
});

function CollectionPath({path,locale,onNavigate}:Pick<HomeViewProps,'locale'|'onNavigate'> & {path:string}) {
  const parts=path.split(separator);
  const steps=parts.map((name,index)=>({name,path:parts.slice(0,index+1).join(separator)}));
  const visible=steps.length>3 ? steps.slice(-2) : steps;
  const ancestors=steps.slice(0,steps.length-visible.length);
  return <>
    {!!ancestors.length && <CustomSelect value="" variant="ghost" size="sm"
      ariaLabel={L(locale,'上级合集','Parent collections')}
      options={ancestors.map(step=>({value:step.path,label:step.path,triggerLabel:'…'}))}
      onChange={value=>onNavigate('all',value)}/>}
    {visible.map(step=><button type="button" className="ghost library-crumb" key={step.path}
      title={step.path} onClick={()=>onNavigate('all',step.path)}><span>{step.name}</span></button>)}
  </>;
}

export function HomeView({
  locale, rows, filter, hasItems, showSidebar, trashList, query, onClearSearch, onReset,
  onNavigate, onType, sortBy, onSort, onRenameNote, newLibrary, onGuide, collections, hubStatus, hasDesktopBridge,
  importUrl, setImportUrl, webImportMode, setWebImportMode, importingUrl, importError,
  onImportUrl, onPickFile, onNewNote, onOpenImportModal, onOpenSettings, onSelectSource,
  onUpdateSource, onManageCollections, onCreateCollection, onAddToCollection, onResearch,
}: HomeViewProps) {
  const {scope, collection:collectionFilter, type} = filter;
  const inTrash = scope==='trash';
  const showToolbar = !inTrash && (hasItems || !!collections.length || !!query || type==='notes' || scope!=='all');
  const [layout, setLayout] = useState<CatalogLayout>(() => {
    try {
      return localStorage.getItem(HOME_LAYOUT_KEY) === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [showSetup, setShowSetup] = useState(() => !localStorage.getItem('pellucid-setup-dismissed') && !localStorage.getItem(HOME_GUIDE_KEY));
  const quickSetup = newLibrary && hasDesktopBridge && showSetup;

  const updateLayout = (next: CatalogLayout) => {
    setLayout(next);
    try { localStorage.setItem(HOME_LAYOUT_KEY, next); } catch {}
  };

  const modePill = useSlidingPill(webImportMode, locale);
  const layoutPill = useSlidingPill(layout, `${locale}:${showToolbar}`);
  const parent=collections.includes(collectionFilter)?collectionFilter:'';
  const clean=childOf(parent,newGroupName.trim());
  const nameError=!newGroupName.trim()?'' : !validPath(clean)||newGroupName.includes(separator)
    ? L(locale,'请检查合集名称和层级','Check the collection name and nesting depth.')
    : collections.includes(clean) ? L(locale,'已有同名合集','This collection already exists') : '';
  const canCreate=!!newGroupName.trim() && !nameError;
  const [creating,setCreating]=useState(false);
  const submitNewCollection = async () => {
    if (!canCreate || creating) return;
    setCreating(true);
    const created=await onCreateCollection(clean);
    setCreating(false);
    if(!created) return;
    setNewGroupName('');
    setNewGroupOpen(false);
  };

  const collectionAction = newGroupOpen ? (
    <form
      className="home-new-col-form"
      onSubmit={e => {
        e.preventDefault();
        void submitNewCollection();
      }}
    >
      <input
        type="text"
        autoFocus
        aria-label={L(locale, '新合集名称', 'New collection name')}
        disabled={creating} value={newGroupName} aria-invalid={!!nameError} title={nameError||undefined}
        placeholder={L(locale, '新合集名称', 'Collection name')}
        maxLength={collectionLimit}
        onChange={e => setNewGroupName(e.target.value)}
        onKeyDown={e => { if (e.key === 'Escape') { setNewGroupOpen(false); setNewGroupName(''); } }}
      />
      <button type="submit" className="tool-btn" disabled={!canCreate||creating} title={nameError||undefined}>{L(locale, '创建', 'Add')}</button>
    </form>
  ) : (
    <button type="button" className="tool-btn" onClick={() => setNewGroupOpen(true)}>
      <FolderPlus size={14} /> {parent?L(locale,'新建子合集','New subcollection'):L(locale, '新建合集', 'New collection')}
    </button>
  );

  return (
    <main className="home-workspace">
      <div className="home-shell">
        <header className="home-header">
          <div className="home-header-copy">
            <h1>{L(locale, '阅读工作台', 'Reading Desk')}</h1>
          </div>
          <div className="home-header-status">
            <button type="button" className="home-guide-trigger" onClick={onGuide}>
              <BookOpenCheck size={15} />{L(locale, '阅读入门', 'Reading guide')}
            </button>
            {!quickSetup && (hubStatus.aiEnabled ? (
              <button type="button" className="home-status-link" title={hubStatus.aiModel} onClick={() => onOpenSettings('model')}>
                <CheckCircle2 size={14} className="step-done" />
                <span>{hubStatus.aiModel || L(locale, 'AI 模型已就绪', 'AI model ready')}</span>
              </button>
            ) : (
              <button type="button" className="home-status-link needs-setup" onClick={() => onOpenSettings('model')}>
                <Settings2 size={14} />
                <span>{L(locale, '接入 AI 模型', 'Connect an AI model')}</span>
              </button>
            ))}
          </div>
        </header>

        <section data-liquid-glass="navigation" className="home-capture-card" aria-label={L(locale, '快速导入与打开', 'Quick open and capture')}>
          <form
            className="home-url-row"
            onSubmit={e => {
              e.preventDefault();
              if (importUrl.trim()) onImportUrl(importUrl);
            }}
          >
            <Link2 size={15} className="home-url-icon" />
            <input
              type="url"
              aria-label={L(locale, '粘贴网页或文档链接', 'Paste article or document URL')}
              placeholder={L(locale, '粘贴文章或文档链接', 'Paste an article or document URL')}
              value={importUrl}
              disabled={importingUrl}
              onChange={e => setImportUrl(e.target.value)}
            />
            {hasDesktopBridge && (
              <div ref={modePill} className="home-mode-switch" role="group" aria-label={L(locale, '网页收录方式', 'Web capture mode')}>
                <div className="sliding-pill" aria-hidden="true" />
                <button type="button" aria-pressed={webImportMode === 'link'} onClick={() => setWebImportMode('link')}>
                  {L(locale, '在线直读', 'Live')}
                </button>
                <button type="button" aria-pressed={webImportMode === 'archive'} onClick={() => setWebImportMode('archive')}>
                  {L(locale, '存到本地', 'Offline')}
                </button>
              </div>
            )}
            <button type="submit" className="primary" disabled={importingUrl || !importUrl.trim()}>
              {importingUrl ? L(locale, '加载中…', 'Loading…') : L(locale, '打开链接', 'Open URL')}
              <ArrowRight size={14} />
            </button>
          </form>

          <div className="home-capture-footer">
            <div className="home-capture-actions">
              <button type="button" className="tool-btn" onClick={onNewNote}><PenLine size={14} /> {L(locale, '新建笔记', 'New note')}</button>
              {!showToolbar && !inTrash ? collectionAction : hasDesktopBridge ? (
                <button type="button" className="tool-btn" onClick={onPickFile}>
                  <FileText size={14} /> {L(locale, '打开文件', 'Open file')}
                </button>
              ) : (
                <button type="button" className="tool-btn" onClick={onOpenImportModal}>
                  <Upload size={14} /> {L(locale, '导入文件或链接', 'Import File or URL')}
                </button>
              )}
            </div>
            {importError && <p className="error">{importError}</p>}
          </div>
        </section>

        {quickSetup && <section className="quick-setup" aria-label={L(locale, '快速设置', 'Quick setup')}>
          <button type="button" onClick={() => onOpenSettings('model')}>
            {hubStatus.aiEnabled ? <CheckCircle2 size={16} className="step-done" /> : <Settings2 size={16} />}
            {L(locale, '配置 AI 模型', 'AI model')}<ArrowUpRight size={13} />
          </button>
          <button type="button" onClick={() => onOpenSettings('connection')}>
            <Puzzle size={16} />{L(locale, '浏览器扩展', 'Browser extension')}<ArrowUpRight size={13} />
          </button>
          <button type="button" onClick={() => onOpenSettings('export')}>
            <FileOutput size={16} />{L(locale, '笔记导出', 'Note export')}<ArrowUpRight size={13} />
          </button>
          <button type="button" className="icon-btn sm" title={L(locale, '跳过设置', 'Skip setup')} aria-label={L(locale, '跳过设置', 'Skip setup')}
            onClick={() => { setShowSetup(false); localStorage.setItem('pellucid-setup-dismissed', '1'); }}><X size={14} /></button>
        </section>}


        <section className="home-catalog-section" aria-label={L(locale, '资料库内容', 'Library items')}>
          {showToolbar && <div className="home-catalog-toolbar">
            <div className="catalog-location">
              {showSidebar ? <nav className="library-path" aria-label={L(locale,'当前位置','Location')}>
                <button type="button" className="ghost" onClick={()=>onNavigate('all')}>{t(locale,'filter.all')}</button>
                {scope!=='all' && <span>{t(locale,'filter.'+scope)}</span>}
                {parent && <CollectionPath path={parent} locale={locale} onNavigate={onNavigate}/>}
                <span>{type==='notes' ? L(locale,'笔记','Notes') : L(locale,'资料','Sources')}</span>
              </nav> : <>
                <CustomSelect ariaLabel={L(locale,'当前位置','Location')} value={parent ? 'path:'+parent : scope}
                  options={[
                    ...(['all','pinned','unfiled'] as const).map(value=>({value,label:t(locale,'filter.'+value)})),
                    ...collections.map(col=>({value:'path:'+col,label:col})),
                  ]}
                  onChange={val=>val.startsWith('path:') ? onNavigate('all',val.slice(5)) : onNavigate(val as LibraryScope)}/>
                <LibraryTypes value={type} onChange={onType} english={locale==='en'}/>
              </>}
              <span className="muted tabular">{rows.length}</span>
              {query.trim() && <button type="button" className="tool-btn catalog-query" onClick={onClearSearch}
                aria-label={L(locale,'清除搜索','Clear search')}><span>{query.trim()}</span><X size={13}/></button>}
            </div>
            <div className="home-catalog-controls">
              <CustomSelect
                ariaLabel={L(locale, '排序方式', 'Sort order')}
                value={sortBy}
                options={[
                  { value: 'recent', label: L(locale, '最近更新', 'Recently updated') },
                  { value: 'activity', label: L(locale, '批注与问答优先', 'Most annotated') },
                  { value: 'title', label: L(locale, '按标题排序', 'Title A–Z') },
                ]}
                onChange={val => onSort(val as SourceSort)}
              />

              {parent && <button type="button" className="tool-btn research-trigger" onClick={()=>onResearch(parent)}>
                <CollectionResearchIcon size={17} strokeWidth={1.85} /> {L(locale,'合集研究','Collection research')}
              </button>}
              {parent && <button type="button" className="tool-btn" onClick={() => onAddToCollection(collectionFilter)}>
                <ListPlus size={16} strokeWidth={1.85} /> {L(locale, '添加到此合集', 'Add items')}
              </button>}
              {collectionAction}

              <div ref={layoutPill} className="home-layout-switch" role="group" aria-label={L(locale, '切换视图', 'Switch layout')}>
                <div className="sliding-pill" aria-hidden="true" />
                <button
                  type="button"
                  aria-pressed={layout === 'grid'}
                  title={L(locale, '卡片视图', 'Grid view')}
                  aria-label={L(locale, '卡片视图', 'Grid view')}
                  onClick={() => updateLayout('grid')}
                >
                  <LayoutGrid size={14} />
                </button>
                <button
                  type="button"
                  aria-pressed={layout === 'list'}
                  title={L(locale, '列表视图', 'List view')}
                  aria-label={L(locale, '列表视图', 'List view')}
                  onClick={() => updateLayout('list')}
                >
                  <List size={14} />
                </button>
              </div>
            </div>
          </div>}

          {inTrash ? <div className="home-trash">
            <div className="catalog-location"><button type="button" className="ghost" onClick={()=>onNavigate('all')}>{t(locale,'filter.all')}</button>
              <span>›</span>{t(locale,'filter.trash')}
              {query.trim() && <button type="button" className="tool-btn" onClick={onClearSearch}>{L(locale,'清除搜索','Clear search')}</button>}
            </div>
            {trashList}
          </div> : !showToolbar ? (
            <button type="button" className="home-drop" onClick={hasDesktopBridge ? onPickFile : onOpenImportModal}>
              <FolderOpen size={28} strokeWidth={1.5} aria-hidden="true"/>
              {L(locale, '拖入文件，或点击打开', 'Drop a file or click to open')}
              <small>PDF · Markdown · TXT</small>
            </button>
          ) : rows.length === 0 ? (
            <div className="home-catalog-empty">
              <p className="home-empty-title">{L(locale, '没有匹配的内容', 'No matches')}</p>
              <button
                type="button"
                className="tool-btn"
                onClick={onReset}
              >
                {L(locale, '显示全部', 'Show all items')}
              </button>
            </div>
          ) : <CatalogRows rows={rows} layout={layout} collections={collections} locale={locale}
            onSelectSource={onSelectSource} onRenameNote={onRenameNote} onUpdateSource={onUpdateSource} onManageCollections={onManageCollections}/>}
        </section>
      </div>
    </main>
  );
}
