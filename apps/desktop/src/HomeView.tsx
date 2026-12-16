import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight, ArrowUpRight, BookOpen, BookOpenCheck, CheckCircle2, FileText, FolderPlus, Globe,
  Highlighter, LayoutGrid, Link2, List, MessageSquare, Settings2, Star, Upload, Puzzle, FileOutput, X,
} from 'lucide-react';
import type { HubStatus, SourceSummary } from '../../../shared/protocol.ts';
import { CustomSelect } from './CustomSelect.tsx';
import { L, t, type Locale } from './i18n.ts';
import { AnimatedNumber } from './motion.tsx';
import { DemoTour } from './DemoTour.tsx';
import './home-guide.css';

type CatalogView = 'all' | 'pinned' | 'active' | 'unfiled';
type CatalogSort = 'recent' | 'activity' | 'title';
type CatalogLayout = 'grid' | 'list';

const HOME_LAYOUT_KEY = 'pellucid-home-layout';
const HOME_GUIDE_KEY = 'pellucid-reading-guide-v1';

interface HomeViewProps {
  locale: Locale;
  sources: SourceSummary[];
  newLibrary: boolean;
  collections: string[];
  hubStatus: HubStatus;
  hasDesktopBridge: boolean;
  importUrl: string;
  setImportUrl: (v: string) => void;
  webImportMode: 'link' | 'archive';
  setWebImportMode: (m: 'link' | 'archive') => void;
  importingUrl: boolean;
  importError: string;
  onImportUrl: (url: string) => void;
  onPickPdf: () => void;
  onPickMarkdown: () => void;
  onOpenImportModal: () => void;
  onOpenSettings: (tab?: 'appearance' | 'model' | 'local' | 'export' | 'connection') => void;
  onSelectSource: (id: string) => void;
  onUpdateSource: (id: string, patch: { title?: string; url?: string; pinned?: boolean; collection?: string }) => Promise<void>;
  onCreateCollection: (name: string) => void;
  onAddToCollection: (name: string) => void;
}

function formatShortDate(iso: string, locale: Locale): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return date.toLocaleDateString(locale === 'en' ? 'en-US' : 'zh-CN', {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
  });
}

function sourceSubtitle(item: SourceSummary, locale: Locale): string {
  if (item.kind === 'web') {
    try {
      return new URL(item.url).hostname;
    } catch {
      return item.url;
    }
  }
  if (item.url.startsWith('file://')) {
    return decodeURIComponent(item.url.split('/').pop() || item.kind);
  }
  return item.kind === 'pdf' ? '' : L(locale, '本地 Markdown', 'Local Markdown');
}

function useSlidingPill(activeKey: string, depsKey?: string) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean }>({ left: 0, width: 0, ready: false });

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const activeEl = el.querySelector<HTMLElement>('[aria-selected="true"], [aria-pressed="true"]');
    if (!activeEl) return;
    setPill({ left: activeEl.offsetLeft, width: activeEl.offsetWidth, ready: true });
  }, []);

  useLayoutEffect(() => {
    measure();
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeKey, depsKey, measure]);

  return { containerRef, pill };
}

export function HomeView({
  locale, sources, newLibrary, collections, hubStatus, hasDesktopBridge,
  importUrl, setImportUrl, webImportMode, setWebImportMode, importingUrl, importError,
  onImportUrl, onPickPdf, onPickMarkdown, onOpenImportModal, onOpenSettings, onSelectSource,
  onUpdateSource, onCreateCollection, onAddToCollection,
}: HomeViewProps) {
  const [view, setView] = useState<CatalogView>('all');
  const [collectionFilter, setCollectionFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<CatalogSort>('recent');
  const [layout, setLayout] = useState<CatalogLayout>(() => {
    try {
      return localStorage.getItem(HOME_LAYOUT_KEY) === 'list' ? 'list' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const guideTrigger = useRef<HTMLButtonElement>(null);
  const autoOpenedGuide = useRef(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [showSetup, setShowSetup] = useState(() => !localStorage.getItem('pellucid-setup-dismissed') && !localStorage.getItem(HOME_GUIDE_KEY));
  const quickSetup = newLibrary && hasDesktopBridge && showSetup;
  const [deskAwake, setDeskAwake] = useState(false);
  const [guideSeen, setGuideSeen] = useState(() => {
    try {
      const saved = localStorage.getItem(HOME_GUIDE_KEY);
      return saved === 'seen' || saved === 'closed';
    } catch {
      return true;
    }
  });

  useEffect(() => {
    if (autoOpenedGuide.current || guideSeen || !newLibrary) return;
    autoOpenedGuide.current = true;
    const timer = window.setTimeout(() => setGuideOpen(true), 240);
    return () => window.clearTimeout(timer);
  }, [guideSeen, newLibrary]);

  function openGuide() { setGuideOpen(true); }
  function closeGuide(withLaunch = false) {
    setGuideOpen(false);
    setGuideSeen(true);
    try { localStorage.setItem(HOME_GUIDE_KEY, 'seen'); } catch {}
    if (withLaunch) {
      setDeskAwake(true);
      window.setTimeout(() => setDeskAwake(false), 520);
    }
    guideTrigger.current?.focus({ preventScroll: true });
  }

  const updateLayout = (next: CatalogLayout) => {
    setLayout(next);
    try { localStorage.setItem(HOME_LAYOUT_KEY, next); } catch {}
  };

  const modePill = useSlidingPill(webImportMode, locale);
  const viewPill = useSlidingPill(view, `${locale}:${sources.length}`);
  const layoutPill = useSlidingPill(layout, locale);

  const counts = useMemo(() => ({
    all: sources.length,
    pinned: sources.filter(s => s.pinned).length,
    active: sources.filter(s => s.annotationCount > 0 || (s.turnCount ?? 0) > 0).length,
    unfiled: sources.filter(s => !(s.collection || '').trim()).length,
  }), [sources]);

  const rows = useMemo(() => {
    const filtered = sources.filter(item => {
      const col = (item.collection || '').trim();
      if (view === 'pinned' && !item.pinned) return false;
      if (view === 'active' && item.annotationCount === 0 && (item.turnCount ?? 0) === 0) return false;
      if (view === 'unfiled' && col !== '') return false;
      if (collectionFilter === '__unfiled__' && col !== '') return false;
      if (collectionFilter !== 'all' && collectionFilter !== '__unfiled__' && col !== collectionFilter) return false;
      return true;
    });
    const list = [...filtered];
    list.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (sortBy === 'activity') {
        const scoreA = a.annotationCount * 2 + (a.turnCount ?? 0) * 2 + a.insightCount;
        const scoreB = b.annotationCount * 2 + (b.turnCount ?? 0) * 2 + b.insightCount;
        if (scoreA !== scoreB) return scoreB - scoreA;
      } else if (sortBy === 'title') {
        return a.title.localeCompare(b.title, locale === 'en' ? 'en' : 'zh-Hans-CN');
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return list;
  }, [collectionFilter, locale, sortBy, sources, view]);

  const submitNewCollection = () => {
    const clean = newGroupName.trim();
    if (!clean) return;
    onCreateCollection(clean);
    setCollectionFilter(clean);
    setNewGroupName('');
    setNewGroupOpen(false);
  };

  return (
    <main className="home-workspace">
      <div className={`home-shell${deskAwake ? ' is-awakening' : ''}`}>
        <header className="home-header">
          <div className="home-header-copy">
            <h1>{L(locale, '阅读工作台', 'Reading Desk')}</h1>
          </div>
          <div className="home-header-status">
            <button type="button" ref={guideTrigger} className="home-guide-trigger" aria-haspopup="dialog"
              onClick={openGuide}>
              <BookOpenCheck size={15} />{L(locale, '阅读入门', 'Reading guide')}
            </button>
            {!quickSetup && (hubStatus.aiEnabled ? (
              <button type="button" className="home-status-link" onClick={() => onOpenSettings('model')}>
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
              placeholder={L(locale, '粘贴文章、论文或文档站链接 (https://...)', 'Paste an article, paper, or docs URL (https://...)')}
              value={importUrl}
              disabled={importingUrl}
              onChange={e => setImportUrl(e.target.value)}
            />
            {hasDesktopBridge && (
              <div ref={modePill.containerRef} className="home-mode-switch" role="group" aria-label={L(locale, '网页收录方式', 'Web capture mode')}>
                <div
                  className="sliding-pill"
                  aria-hidden="true"
                  style={{
                    transform: `translateX(${modePill.pill.left}px)`,
                    width: modePill.pill.width,
                    opacity: modePill.pill.ready ? 1 : 0,
                  }}
                />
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
              {hasDesktopBridge ? (
                <>
                  <button type="button" className="tool-btn" onClick={onPickPdf}>
                    <BookOpen size={14} /> {L(locale, '打开本地 PDF', 'Open PDF')}
                  </button>
                  <button type="button" className="tool-btn" onClick={onPickMarkdown}>
                    <FileText size={14} /> {L(locale, '打开 Markdown', 'Open Markdown')}
                  </button>
                </>
              ) : (
                <button type="button" className="tool-btn" onClick={onOpenImportModal}>
                  <Upload size={14} /> {L(locale, '导入文件或链接', 'Import File or URL')}
                </button>
              )}
              <button type="button" className="tool-btn" onClick={() => onOpenSettings('appearance')}>
                <Settings2 size={14} /> {L(locale, '外观与字体', 'Appearance & Fonts')}
              </button>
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

        <DemoTour open={guideOpen} locale={locale} onClose={closeGuide} onImport={() => onOpenImportModal()} />

        <section className="home-catalog-section" aria-label={L(locale, '资料阅读索引', 'Reading catalog')}>
          <div className="home-catalog-toolbar">
            <div ref={viewPill.containerRef} className="home-view-tabs" role="tablist">
              <div
                className="sliding-pill"
                aria-hidden="true"
                style={{
                  transform: `translateX(${viewPill.pill.left}px)`,
                  width: viewPill.pill.width,
                  opacity: viewPill.pill.ready ? 1 : 0,
                }}
              />
              {([
                ['all', t(locale, 'filter.all'), counts.all],
                ['pinned', t(locale, 'filter.pinned'), counts.pinned],
                ['active', t(locale, 'filter.active'), counts.active],
                ['unfiled', t(locale, 'filter.unfiled'), counts.unfiled],
              ] as const).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={view === key}
                  className={view === key ? 'active' : ''}
                  onClick={() => setView(key)}
                >
                  <span>{label}</span>
                  <span className="mono tabular">{count}</span>
                </button>
              ))}
            </div>

            <div className="home-catalog-controls">
              <CustomSelect
                ariaLabel={L(locale, '按合集筛选', 'Filter by collection')}
                value={collectionFilter}
                options={[
                  { value: 'all', label: L(locale, '全部合集', 'All collections') },
                  ...collections.map(col => ({ value: col, label: col })),
                ]}
                onChange={setCollectionFilter}
              />

              <CustomSelect
                ariaLabel={L(locale, '排序方式', 'Sort order')}
                value={sortBy}
                options={[
                  { value: 'recent', label: L(locale, '最近更新', 'Recently updated') },
                  { value: 'activity', label: L(locale, '批注与问答优先', 'Most annotated') },
                  { value: 'title', label: L(locale, '按标题排序', 'Title A–Z') },
                ]}
                onChange={val => setSortBy(val as CatalogSort)}
              />

              {collections.includes(collectionFilter) && <button type="button" className="tool-btn" onClick={() => onAddToCollection(collectionFilter)}>
                <FolderPlus size={14} /> {L(locale, '添加资料', 'Add sources')}
              </button>}
              {newGroupOpen ? (
                <form
                  className="home-new-col-form"
                  onSubmit={e => {
                    e.preventDefault();
                    submitNewCollection();
                  }}
                >
                  <input
                    type="text"
                    autoFocus
                    aria-label={L(locale, '新合集名称', 'New collection name')}
                    value={newGroupName}
                    placeholder={L(locale, '新合集名称', 'Collection name')}
                    maxLength={60}
                    onChange={e => setNewGroupName(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Escape') { setNewGroupOpen(false); setNewGroupName(''); } }}
                  />
                  <button type="submit" className="tool-btn" disabled={!newGroupName.trim()}>{L(locale, '创建', 'Add')}</button>
                </form>
              ) : (
                <button type="button" className="tool-btn" onClick={() => setNewGroupOpen(true)}>
                  <FolderPlus size={14} /> {L(locale, '新建合集', 'New Collection')}
                </button>
              )}

              <div ref={layoutPill.containerRef} className="home-layout-switch" role="group" aria-label={L(locale, '切换视图', 'Switch layout')}>
                <div
                  className="sliding-pill"
                  aria-hidden="true"
                  style={{
                    transform: `translateX(${layoutPill.pill.left}px)`,
                    width: layoutPill.pill.width,
                    opacity: layoutPill.pill.ready ? 1 : 0,
                  }}
                />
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
          </div>

          {sources.length === 0 ? (
            <div className="home-catalog-empty">
              <p className="home-empty-title">{L(locale, '资料库还没有内容', 'Your library is empty')}</p>
              <div className="actions">
                {hasDesktopBridge ? (
                  <>
                    <button type="button" className="primary" onClick={onPickPdf}>
                      <BookOpen size={14} /> {L(locale, '打开本地 PDF', 'Open PDF')}
                    </button>
                    <button type="button" className="tool-btn" onClick={onPickMarkdown}>
                      <FileText size={14} /> {L(locale, '打开 Markdown', 'Open Markdown')}
                    </button>
                  </>
                ) : (
                  <button type="button" className="primary" onClick={onOpenImportModal}>
                    <Upload size={14} /> {L(locale, '导入文件或链接', 'Import File or URL')}
                  </button>
                )}
              </div>
            </div>
          ) : rows.length === 0 ? (
            <div className="home-catalog-empty">
              <p className="home-empty-title">{L(locale, '当前视图下没有匹配资料', 'No items match this view')}</p>
              <button
                type="button"
                className="tool-btn"
                onClick={() => { setView('all'); setCollectionFilter('all'); }}
              >
                {L(locale, '显示全部资料', 'Show all items')}
              </button>
            </div>
          ) : layout === 'grid' ? (
            <div className="home-catalog-grid" role="list" aria-label={L(locale, '阅读卡片网格', 'Catalog grid')}>
              {rows.map(item => {
                const sub = sourceSubtitle(item, locale);
                const kindLabel = item.kind === 'pdf' ? 'PDF' : item.kind === 'web' ? 'Web' : 'Markdown';
                return (
                  <article
                    key={item.id}
                    role="listitem"
                    className={`catalog-card${item.pinned ? ' is-pinned' : ''}`}
                    onClick={() => onSelectSource(item.id)}
                  >
                    <div className="catalog-card-top">
                      <span className={`catalog-kind-badge kind-${item.kind}`}>
                        {item.kind === 'pdf' ? <BookOpen size={13} /> : item.kind === 'web' ? <Globe size={13} /> : <FileText size={13} />}
                        <span>{kindLabel}</span>
                      </span>
                      <button
                        type="button"
                        className={`icon-btn xs pin-btn${item.pinned ? ' active' : ''}`}
                        title={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶收藏', 'Pin')}
                        aria-label={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶收藏', 'Pin')}
                        onClick={e => {
                          e.stopPropagation();
                          void onUpdateSource(item.id, { pinned: !item.pinned });
                        }}
                      >
                        <Star size={13} fill={item.pinned ? 'currentColor' : 'none'} />
                      </button>
                    </div>

                    <div className="catalog-card-body">
                      <h3 className="catalog-card-title"><button type="button" className="catalog-open"
                        onClick={e => { e.stopPropagation(); onSelectSource(item.id); }}>{item.title}</button></h3>
                      <ArrowUpRight className="catalog-open-hint" size={15} aria-hidden="true" />
                      {sub && <span className="catalog-card-sub">{sub}</span>}
                    </div>

                    <div className="catalog-card-foot" onClick={e => e.stopPropagation()}>
                      <div className="catalog-card-col">
                        <CustomSelect
                          size="sm"
                          variant="ghost"
                          assigned={Boolean(item.collection)}
                          className="catalog-col-select"
                          ariaLabel={L(locale, `设置 ${item.title} 的合集`, `Set collection for ${item.title}`)}
                          value={(item.collection || '').trim()}
                          options={[
                            { value: '', label: L(locale, '未整理', 'Unfiled') },
                            ...collections.map(col => ({ value: col, label: col })),
                          ]}
                          onChange={val => void onUpdateSource(item.id, { collection: val })}
                        />
                      </div>
                      <div className="catalog-card-meta tabular">
                        {item.annotationCount > 0 && (
                          <span className="catalog-mini-stat" title={t(locale, 'sidebar.annotations')}>
                            <Highlighter size={11} /> <AnimatedNumber value={item.annotationCount} />
                          </span>
                        )}
                        {(item.turnCount ?? 0) > 0 && (
                          <span className="catalog-mini-stat" title={t(locale, 'sidebar.turns')}>
                            <MessageSquare size={11} /> <AnimatedNumber value={item.turnCount ?? 0} />
                          </span>
                        )}
                        <span className="catalog-card-date">{formatShortDate(item.updatedAt, locale)}</span>
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="home-catalog-table" role="table" aria-label={L(locale, '阅读目录', 'Catalog list')}>
              <div className="catalog-head" role="row">
                <span role="columnheader">{L(locale, '资料名称', 'Title')}</span>
                <span role="columnheader">{L(locale, '合集归类', 'Collection')}</span>
                <span role="columnheader">{L(locale, '阅读记录', 'Notes & Chats')}</span>
                <span role="columnheader" className="col-right">{L(locale, '最近更新', 'Updated')}</span>
                <span role="columnheader" className="col-center">{L(locale, '置顶', 'Pin')}</span>
              </div>

              {rows.map(item => {
                const sub = sourceSubtitle(item, locale);
                const noteSummary = item.annotationCount > 0 || (item.turnCount ?? 0) > 0
                  ? [
                      item.annotationCount > 0 ? `${item.annotationCount} ${t(locale, 'sidebar.annotations')}` : '',
                      (item.turnCount ?? 0) > 0 ? `${item.turnCount} ${t(locale, 'sidebar.turns')}` : '',
                    ].filter(Boolean).join(' · ')
                  : L(locale, '待精读', 'To read');
                return (
                  <div
                    key={item.id}
                    role="row"
                    className="catalog-row"
                    tabIndex={0}
                    onClick={() => onSelectSource(item.id)}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectSource(item.id);
                      }
                    }}
                  >
                    <div className="catalog-cell-title" role="cell">
                      <span className={`kind-icon kind-${item.kind}`}>
                        {item.kind === 'pdf' ? <BookOpen size={15} /> : item.kind === 'web' ? <Globe size={15} /> : <FileText size={15} />}
                      </span>
                      <div className="catalog-title-stack">
                        <span className="catalog-title">{item.title}</span>
                        {sub && <span className="catalog-sub">{sub}</span>}
                      </div>
                    </div>

                    <div className="catalog-cell-col" role="cell" onClick={e => e.stopPropagation()}>
                      <CustomSelect
                        size="sm"
                        variant="ghost"
                        assigned={Boolean(item.collection)}
                        className="catalog-col-select"
                        ariaLabel={L(locale, `设置 ${item.title} 的合集`, `Set collection for ${item.title}`)}
                        value={(item.collection || '').trim()}
                        options={[
                          { value: '', label: L(locale, '未整理', 'Unfiled') },
                          ...collections.map(col => ({ value: col, label: col })),
                        ]}
                        onChange={val => void onUpdateSource(item.id, { collection: val })}
                      />
                    </div>

                    <div className="catalog-cell-stats tabular" role="cell">
                      {noteSummary}
                    </div>

                    <div className="catalog-cell-date tabular col-right" role="cell">
                      {formatShortDate(item.updatedAt, locale)}
                    </div>

                    <div className="catalog-cell-pin col-center" role="cell" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className={`icon-btn sm pin-btn${item.pinned ? ' active' : ''}`}
                        title={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶收藏', 'Pin')}
                        aria-label={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶收藏', 'Pin')}
                        onClick={() => void onUpdateSource(item.id, { pinned: !item.pinned })}
                      >
                        <Star size={14} fill={item.pinned ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
