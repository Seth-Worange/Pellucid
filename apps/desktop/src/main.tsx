import type { ChatRemoval, OpenSection } from './DocumentWorkspace.tsx';
import { DocumentWorkspace, warmNote } from './workspace-views.tsx';
import { NoteNameInput, PaneResizer, MIN_INSPECTOR_WIDTH } from './WorkspaceControls.tsx';
import { desktopBridge, type ThemeMode } from './desktop-bridge.ts';
import { api, readHub } from './hub-client.ts';
import { PaneGrip, usePaneLayout } from './PaneLayout.tsx';
import { LIBRARY_SOURCE, useLibraryDrop } from './library-drop.ts';
import { useReadingSplit } from './ReadingSplit.tsx';
import '../../../shared/note-diff.css';
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { preparePaneMotion } from './pane-motion.ts';
import type { ChangeEvent, CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeftRight, ArrowUpDown, BookOpen, Check, ChevronDown, ChevronLeft, ChevronRight, Columns2, Columns3, FileText,
  Folder, FolderPlus, Globe, History, Inbox, LayoutPanelLeft, Link2, Maximize2, PanelLeft, PanelRight,
  Ellipsis, FolderOpen, Pencil, PenLine, Plus, RotateCcw, Search, Settings2, Star, Trash2, Upload,
  X,
} from 'lucide-react';
import { isStandaloneNote, DEFAULT_APPEARANCE } from '../../../shared/protocol.ts';
import type { ChatProject, HubStatus, Reading, Source, SourceSummary } from '../../../shared/protocol.ts';
import { ChatCatalog, type ChatTitleTarget } from './ChatCatalog.tsx';
import { CollectionPicker } from './CollectionPicker.tsx';
import { CopyLinkButton, TitleMenu } from './CopyLinkButton.tsx';
import { ExtensionApproval } from './ExtensionSetup.tsx';
import { HomeView } from './HomeView.tsx';
import { canRestart, UpdateButton, useUpdateGuard } from './Updates.tsx';
import { maintainAttachments } from './attachment-cleanup.ts';
import { filterTitles, matchesView, reconcileChatProjects, sourceOrder, type CatalogView, type SourceSort } from './catalog.ts';
import { useCatalog } from './useCatalog.ts';
import { TitleAccount } from './TitleAccount.tsx';
import { rememberStatus } from './account-profile.ts';
import type { CloudStatus } from '../../../shared/cloud-sync.ts';
import { SourceActivity } from './SourceActivity.tsx';
import { ZoteroLibrary } from './ZoteroLibrary.tsx';
import type { ZoteroCatalog } from '../../../shared/protocol.ts';
import type { ColorPalette } from './SettingsModal.tsx';
import { TooltipLayer } from '../../../shared/TooltipLayer.tsx';
import { LiquidGlassFilters } from '../../../shared/LiquidGlassFilters.tsx';
import { Presence } from '../../../shared/motion.tsx';
import { PELLUCID_IMAGE_MIME, isInternalDragActive, setInternalDragActive, setWebviewImageDrag } from './imageUtils.ts';
import { L, t, type Locale } from './i18n.ts';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'pdfjs-dist/web/pdf_viewer.css';
import './desktop.css';
import '../../../shared/glass-navigation.css';

function useGlassPrefs(surface: 'glass' | 'toolbar-glass', key: string) {
  const storageKey = `pellucid-${surface}-prefs-v3`;
  const [prefs, setPrefs] = useState<Record<string, { alpha: number; blur: number }>>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(storageKey) || '{}');
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  });
  const { alpha = DEFAULT_APPEARANCE.opacity, blur = DEFAULT_APPEARANCE.blur } = prefs[key] ?? {};
  useLayoutEffect(() => {
    const style = document.documentElement.style;
    style.setProperty(`--${surface}-alpha`, String(alpha));
    style.setProperty(`--${surface}-blur`, `${blur}px`);
  }, [surface, alpha, blur]);
  useEffect(() => {
    localStorage.setItem(storageKey, JSON.stringify(prefs));
  }, [storageKey, prefs]);
  const update = (value?: Partial<{ alpha: number; blur: number }>) => setPrefs(prev => {
    const next = { ...prev };
    if (value) next[key] = { ...(prev[key] ?? { alpha, blur }), ...value };
    else delete next[key];
    return next;
  });
  return { alpha, blur, setAlpha: (alpha: number) => update({ alpha }), setBlur: (blur: number) => update({ blur }), reset: () => update() };
}

const loadSettings = () => import('./SettingsModal.tsx').then(m => ({ default: m.SettingsModal }));
const SettingsModal = lazy(loadSettings);
const loadSignIn = () => import('./CloudSettings.tsx').then(m=>({default:m.SignInDialog}));
const SignInDialog = lazy(loadSignIn);
const DeleteDialog = lazy(()=>import('./AccountControls.tsx').then(m=>({default:m.AccountDialog})));
const warmAccount = (signedIn:boolean) => { if (signedIn) warmSettings(); else void loadSignIn().catch(()=>{}); };
const warmSettings = () => { void loadSettings().catch(() => {}); };

type LayoutPreset = 'classic' | 'swapped' | 'focus' | 'zen';
type FilterKind = CatalogView | 'notes' | 'trash';

const MIN_LIBRARY_WIDTH = 152;
const MIN_READER_WIDTH = 640;

function paneWidths(width: number, leftRatio: number, rightRatio: number, left: boolean, right: boolean, reading: boolean) {
  const minLeft = left ? MIN_LIBRARY_WIDTH : 0;
  const minRight = right ? MIN_INSPECTOR_WIDTH : 0;
  const available = Math.max(minLeft + minRight, width - 16 - (reading ? MIN_READER_WIDTH : 320));
  const leftExtra = left ? Math.max(0, Math.round(width * leftRatio) - minLeft) : 0;
  const rightExtra = right ? Math.max(0, Math.round(width * rightRatio) - minRight) : 0;
  const spare = available - minLeft - minRight;
  const scale = Math.min(1, spare / Math.max(1, leftExtra + rightExtra));
  const leftWidth = minLeft + Math.round(leftExtra * scale);
  const rightWidth = Math.min(available - leftWidth, minRight + Math.round(rightExtra * scale));
  return { leftWidth, rightWidth, leftMax: available - rightWidth, rightMax: available - leftWidth };
}

function kindIcon(kind: Source['kind']) {
  if (kind === 'pdf') return <BookOpen size={14} strokeWidth={1.8} />;
  if (kind === 'web') return <Globe size={14} strokeWidth={1.8} />;
  return <FileText size={14} strokeWidth={1.8} />;
}

function Brand() {
  return <div className="brand">
    <img className="brand-symbol" src="/assets/pellucid-mark.svg" alt="" />
    <img className="brand-wordmark" src="/assets/pellucid-wordmark.png" alt="Pellucid" />
  </div>;
}

function App() {
  const [token, setToken] = useState(() => desktopBridge ? 'desktop' : localStorage.getItem('pellucid-token') || '');
  const [tokenInput, setTokenInput] = useState(() => desktopBridge ? '' : localStorage.getItem('pellucid-token') || '');
  const [connected, setConnected] = useState(false);
  const [hubStatus, setHubStatus] = useState<HubStatus>({ aiEnabled: false, ocrEnabled: false, notionEnabled: false, noteDestination: 'local' });
  const [authError, setAuthError] = useState('');

  // Mature desktop shell state: collapsible panels, theme, Liquid Glass settings, modals
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [winWidth, setWinWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  const [leftRatio, setLeftRatio] = useState(() => {
    const saved = Number(localStorage.getItem('pellucid-left-ratio'));
    return saved > 0 && saved < 1 ? saved : 0.18;
  });
  const [rightRatio, setRightRatio] = useState(() => {
    const saved = Number(localStorage.getItem('pellucid-right-ratio'));
    return saved > 0 && saved < 1 ? saved : 0.28;
  });

  useEffect(() => {
    const onResize = () => setWinWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [autoSourceTitle, setAutoSourceTitle] = useState(() => localStorage.getItem('pellucid-auto-pdf-title') !== '0');
  const [translateSelection, setTranslateSelection] = useState(() => localStorage.getItem('pellucid-translate-selection') === '1');
  const [quitOnClose, setQuitOnClose] = useState(() => localStorage.getItem('pellucid-quit-on-close') === '1');
  const [showSettings, setShowSettings] = useState(false);
  const [showSignIn,setShowSignIn]=useState(false);
  const [guide, setGuide] = useState<{ id: string; seq: number }>();
  const guideStarting = useRef(false);
  const endGuide = useCallback(() => setGuide(undefined), []);
  const [showZotero, setShowZotero] = useState(false);
  const loadZotero = useCallback(() => api<ZoteroCatalog>('/v1/zotero', token), [token]);
  const [showImport, setShowImport] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);

  const [locale, setLocale] = useState<Locale>(() => (localStorage.getItem('pellucid-locale') === 'en' ? 'en' : 'zh'));
  const [theme, setTheme] = useState<ThemeMode>(() => (localStorage.getItem('pellucid-theme') as ThemeMode) || 'system');
  const [palette, setPalette] = useState<ColorPalette>(() => (localStorage.getItem('pellucid-palette') as ColorPalette) || 'codex');
  const [sysDark, setSysDark] = useState(() => typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSysDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const resolvedMode: 'light' | 'dark' = theme === 'system' ? (sysDark ? 'dark' : 'light') : theme;
  const glassKey = `${resolvedMode}:${palette}`;
  const glass = useGlassPrefs('glass', glassKey);
  const toolbarGlass = useGlassPrefs('toolbar-glass', glassKey);
  useEffect(() => {
    localStorage.setItem('pellucid-locale', locale);
  }, [locale]);
  const [readerOpen, setReaderOpen] = useState(true);
  const panes = usePaneLayout(locale, () => {
    setShowLeft(true);
    setShowRight(true);
    setReaderOpen(true);
  });
  const swapInspector = panes.studio < panes.reader;
  const libraryFirst = panes.library < panes.reader;
  const layoutMenuRef = useRef<HTMLDivElement>(null);

  const applyLayoutPreset = (preset: LayoutPreset) => {
    split.reset();
    setReaderOpen(true);
    if (preset === 'classic') { setShowLeft(true); setShowRight(true); panes.reset(false); }
    else if (preset === 'swapped') { setShowLeft(true); setShowRight(true); panes.reset(true); }
    else if (preset === 'focus') { setShowLeft(false); setShowRight(true); panes.reset(false); }
    else if (preset === 'zen') { setShowLeft(false); setShowRight(false); panes.reset(false); }
    layoutMenuRef.current?.hidePopover();
  };
  const [fontEn, setFontEn] = useState(() => localStorage.getItem('pellucid-font-en') || 'system');
  const [fontZh, setFontZh] = useState(() => localStorage.getItem('pellucid-font-zh') || 'yahei');
  const [noteFont, setNoteFont] = useState(() => localStorage.getItem('pellucid-note-font') || 'system');
  const [uiFontSize, setUiFontSize] = useState(() => Number(localStorage.getItem('pellucid-ui-font-size')) || 14);

  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<FilterKind>('all');
  const [collectionFilter, setCollectionFilter] = useState<string>('all');
  const [showSourceInfo, setShowSourceInfo] = useState(false);
  const [sourceSort, setSourceSort] = useState<SourceSort>(() => (localStorage.getItem('pellucid-source-sort') as SourceSort) || 'recent');
  const [cloudAvailable,setCloudAvailable] = useState(false);
  const startupAccount=useRef<Promise<CloudStatus|null>>(undefined);
  const [collectionsOpen, setCollectionsOpen] = useState(true);
  const [creatingCollection, setCreatingCollection] = useState(false);
  const [addingToCollection, setAddingToCollection] = useState<string>();
  const [newCollectionInput, setNewCollectionInput] = useState('');
  const [renamingCollection, setRenamingCollection] = useState<string | null>(null);
  const [renameCollectionDraft, setRenameCollectionDraft] = useState('');
  const [noteTabs, setNoteTabs] = useState<Set<string>>(() => {
    try {
      const items: unknown = JSON.parse(localStorage.getItem('pellucid-note-tabs') || '[]');
      if (Array.isArray(items)) return new Set(items.filter(id => typeof id === 'string'));
    } catch { /* Invalid session cache. */ }
    return new Set();
  });
  useEffect(() => { localStorage.setItem('pellucid-note-tabs', JSON.stringify([...noteTabs])); }, [noteTabs]);
  const toggleNote = useCallback((id: string, show: boolean) => {
    setReaderOpen(true);
    setNoteTabs(prev => {
      if (prev.has(id) === show) return prev;
      const next = new Set(prev);
      if (show) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const [selectedId, selectId] = useState<string | null>(() => localStorage.getItem('pellucid-last-source'));
  const [createdNote,setCreatedNote] = useState<Reading>();
  useEffect(()=>{
    if (createdNote && createdNote.source.id!==selectedId) setCreatedNote(undefined);
  },[selectedId,createdNote]);
  const setSelectedId = useCallback((id: string | null) => {
    setReaderOpen(true);
    selectId(id);
  }, []);
  const showReader = !selectedId || readerOpen || panes.reader === 1;
  const fillLibrary = !showReader && panes.library === 1;
  const fillStudio = !showReader && panes.studio === 1;
  const { leftWidth, rightWidth, leftMax, rightMax } = paneWidths(winWidth, leftRatio, rightRatio,
    showLeft && !fillLibrary, showRight && !!selectedId && !fillStudio, !!selectedId && showReader);
  // The edge buttons and their shortcuts always address the same physical slot.
  const leftPane = selectedId ? panes.order[0] : libraryFirst ? 'library' : undefined;
  const rightPane = selectedId ? panes.order[2] : !libraryFirst ? 'library' : undefined;
  const sidebarRef = useRef<HTMLDivElement>(null);
  const motion = useRef<ReturnType<typeof preparePaneMotion>>(undefined);
  useLayoutEffect(() => {
    const play = motion.current;
    motion.current = undefined;
    return play?.();
  }, [showLeft, showRight, readerOpen]);
  const toggleEdge = useCallback((left: boolean) => {
    const pane = left ? leftPane : rightPane;
    if (!pane) return;
    motion.current = preparePaneMotion(sidebarRef.current?.parentElement, pane, left);
    if (pane === 'library') setShowLeft(v => !v);
    if (pane === 'studio') setShowRight(v => !v);
    if (pane === 'reader') {
      if (readerOpen && panes.library === 1) setShowLeft(true);
      if (readerOpen && panes.studio === 1) setShowRight(true);
      setReaderOpen(v => !v);
    }
  }, [leftPane, rightPane, readerOpen, panes.library, panes.studio]);
  function edgeButton(left: boolean) {
    const pane = left ? leftPane : rightPane;
    if (!pane) return null;
    const Icon = left ? PanelLeft : PanelRight;
    const name = panes.labels[pane];
    const visible = pane === 'library' ? showLeft : pane === 'studio' ? showRight : showReader;
    const label = visible ? L(locale, `收起${name}栏`, `Hide ${name} pane`) : L(locale, `展开${name}栏`, `Show ${name} pane`);
    return <button type="button" className="icon-btn sm" aria-label={label} aria-pressed={visible}
      title={label + (left ? ' (Ctrl+B)' : ' (Ctrl+\\)')} onClick={() => toggleEdge(left)}>
      <Icon size={16} strokeWidth={1.8} />
    </button>;
  }
  const resizePane = useCallback((side: 'left' | 'right', width: number) => {
    const save = (pane: 'left' | 'right', pixels: number) => {
      const ratio = pixels / winWidth;
      (pane === 'left' ? setLeftRatio : setRightRatio)(ratio);
      localStorage.setItem(`pellucid-${pane}-ratio`, String(ratio));
    };
    // Anchor the opposite divider if shrinking the window previously compressed both panes.
    if (side === 'left' && rightWidth && Math.round(winWidth * rightRatio) > rightWidth) save('right', rightWidth);
    if (side === 'right' && leftWidth && Math.round(winWidth * leftRatio) > leftWidth) save('left', leftWidth);
    save(side, width);
  }, [winWidth, leftRatio, rightRatio, leftWidth, rightWidth]);
  const resizeRight = useCallback((width: number) => resizePane('right', width), [resizePane]);
  const openRight = useCallback(() => setShowRight(true), []);
  const [openTabs, setOpenTabs] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('pellucid-open-tabs') || '[]');
      return Array.isArray(saved) ? [...new Set(saved.filter((id): id is string => typeof id === 'string'))] : [];
    } catch { return []; }
  });
  const [visitedTabs, setVisitedTabs] = useState<string[]>(() => selectedId ? [selectedId] : []);
  const initializedTabs = useRef(false);
  const tabsCheckedAt = useRef(0);
  const tabIds = selectedId && !openTabs.includes(selectedId) ? [...openTabs, selectedId] : openTabs;
  const split = useReadingSplit({
    selected: selectedId, tabs: tabIds, locale, space: winWidth - leftWidth - rightWidth - 8,
    order: panes.order, activate: setSelectedId,
    open(id, note) {
      if (note !== undefined) toggleNote(id, note);
      setOpenTabs(items => items.includes(id) ? items : [...items, id]);
      setSelectedId(id);
    },
  });
  const libraryDrop = useLibraryDrop(split.libraryDrag);
  const tabsRef = useRef<HTMLDivElement>(null);
  const activeIndex = selectedId ? tabIds.indexOf(selectedId) : -1;
  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);
  const [editSourceTitle, setEditSourceTitle] = useState<string | null>(null);
  const [renamingTab, setRenamingTab] = useState<string>();
  const [editSourceUrl, setEditSourceUrl] = useState('');
  const [editSourceCollection, setEditSourceCollection] = useState('');
  const [savingSourceMeta, setSavingSourceMeta] = useState(false);
  const [sourceMetaErr, setSourceMetaErr] = useState('');
  const [libraryError, setLibraryError] = useState('');
  const [openSectionHint, setOpenSectionHint] = useState<OpenSection & { sourceId: string }>();
  const [catalog, setCatalog] = useState<{ sourceId?: string; sessionId?: string }>();
  const [chatProjects, setChatProjects] = useState<ChatProject[]>();
  const [chatProjectsError, setChatProjectsError] = useState('');
  const [chatRemoval, setChatRemoval] = useState<ChatRemoval>();
  const chatProjectsRequest = useRef(0);
  const [importUrl, setImportUrl] = useState('');
  const [webImportMode, setWebImportMode] = useState<'link' | 'archive'>(() => (desktopBridge ? 'link' : 'archive'));
  const [cacheWebImages, setCacheWebImages] = useState(true);
  const [importingUrl, setImportingUrl] = useState(false);
  const [showQuickUrl, setShowQuickUrl] = useState(false);
  const [importError, setImportError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'general' | 'appearance' | 'model' | 'local' | 'export' | 'connection' | 'cloud' | {reviewNote:string}>('general');
  const reviewNote = useCallback((id:string) => { setSettingsTab({reviewNote:id}); setShowSettings(true); }, []);
  const openModels = useCallback(() => { setSettingsTab('model'); setShowSettings(true); }, []);
  const openAccount=useCallback((signedIn:boolean)=>{
    if (!signedIn) { setShowSignIn(true); return; }
    setShowSignIn(false);
    setSettingsTab('cloud');
    setShowSettings(true);
  },[]);
  const importBackdropDownRef = useRef(false);

  // Track any drag initiated inside this window so in-page image/text drags never trigger global file import.
  useEffect(() => {
    const onDragStart = () => setInternalDragActive(true);
    const clearDrag = () => {
      setInternalDragActive(false);
      setWebviewImageDrag(null);
      setDragging(false);
    };
    window.addEventListener('dragstart', onDragStart, true);
    window.addEventListener('dragend', clearDrag, true);
    window.addEventListener('drop', clearDrag, true);
    return () => {
      window.removeEventListener('dragstart', onDragStart, true);
      window.removeEventListener('dragend', clearDrag, true);
      window.removeEventListener('drop', clearDrag, true);
    };
  }, []);

  // Apply palette and material together before paint.
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    localStorage.setItem('pellucid-theme', theme);
    void desktopBridge?.setTheme(theme);
  }, [theme]);

  useLayoutEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    localStorage.setItem('pellucid-palette', palette);
  }, [palette]);

  useLayoutEffect(() => {
    if (!desktopBridge?.setQuitOnClose || import.meta.env.MODE === 'preview') return;
    localStorage.setItem('pellucid-quit-on-close', quitOnClose ? '1' : '0');
    void desktopBridge.setQuitOnClose(quitOnClose, locale === 'en');
    if (!quitOnClose) return;
    const guard = (event: BeforeUnloadEvent) => { if (!canRestart()) event.preventDefault(); };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [quitOnClose, locale]);

  useLayoutEffect(() => {
    const enMap: Record<string, string> = {
      system: "'Inter Variable', 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont",
      inter: "'Inter Variable', 'Inter', 'Segoe UI Variable Text', 'Segoe UI'",
      google: "'Google Sans', 'Roboto', 'Segoe UI'",
      sf: "'SF Pro Text', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', Arial",
      arial: "Arial, 'Helvetica Neue', sans-serif",
      verdana: "Verdana, 'DejaVu Sans', sans-serif",
      georgia: "Georgia, 'Times New Roman'",
      mono: "'JetBrains Mono Variable', 'JetBrains Mono', 'Cascadia Mono', Consolas",
    };
    const zhMap: Record<string, string> = {
      yahei: "'Microsoft YaHei UI', 'Microsoft YaHei', 'PingFang SC', 'Noto Sans SC', sans-serif",
      dengxian: "'DengXian', 'PingFang SC', 'Noto Sans SC', 'Microsoft YaHei UI', sans-serif",
      heiti: "'SimHei', 'Heiti SC', 'STHeiti', 'Microsoft YaHei', sans-serif",
      pingfang: "'PingFang SC', 'HarmonyOS Sans SC', 'MiSans', 'Noto Sans SC', 'DengXian', 'Microsoft YaHei UI', sans-serif",
      noto: "'Noto Sans SC', 'Source Han Sans SC', 'DengXian', 'Microsoft YaHei UI', sans-serif",
      serif: "'Noto Serif SC', 'Source Han Serif SC', 'STSong', 'SimSun', 'NSimSun', serif",
      kaiti: "'LXGW WenKai', 'KaiTi', 'STKaiti', 'Kaiti SC', serif",
      fangsong: "'FangSong', 'STFangsong', 'Noto Serif SC', serif",
    };
    const noteFonts: Record<string, string> = {
      system: 'system-ui, sans-serif',
      sans: enMap.inter + ', ' + zhMap.yahei,
      serif: enMap.georgia + ', ' + zhMap.serif,
      kai: "'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, " + zhMap.kaiti,
    };
    const family = Object.hasOwn(noteFonts, noteFont) ? noteFonts[noteFont]! : noteFonts.system!;
    document.documentElement.style.setProperty('--note-font', family);
    localStorage.setItem('pellucid-note-font', noteFont);
    document.documentElement.style.setProperty('--ui-font-en', enMap[fontEn] || enMap.system!);
    document.documentElement.style.setProperty('--ui-font-zh', zhMap[fontZh] || zhMap.yahei!);
    document.documentElement.style.setProperty('--ui-font-size', `${uiFontSize}px`);
    localStorage.setItem('pellucid-font-en', fontEn);
    localStorage.setItem('pellucid-font-zh', fontZh);
    localStorage.setItem('pellucid-ui-font-size', String(uiFontSize));
    window.dispatchEvent(new Event('pellucid-typography'));
  }, [fontEn, fontZh, noteFont, uiFontSize]);

  useEffect(() => {
    if (selectedId) {
      localStorage.setItem('pellucid-last-source', selectedId);
      setOpenTabs(items => items.includes(selectedId) ? items : [...items, selectedId]);
      setVisitedTabs(items => items.includes(selectedId) ? items : [...items, selectedId]);
    } else localStorage.removeItem('pellucid-last-source');
  }, [selectedId]);

  useLayoutEffect(() => {
    const strip = tabsRef.current;
    const bar = strip?.parentElement;
    if (!strip || !bar) return;
    const [back, forward] = bar.querySelectorAll<HTMLButtonElement>('.tab-scroll');
    const syncArrows = () => {
      if (back) back.disabled = strip.scrollLeft <= 1;
      if (forward) forward.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
    };
    const layout = () => {
      strip.removeAttribute('data-slide');
      const tabWidth = 140;
      const capacity = Math.max(1, Math.floor((bar.clientWidth - 4) / tabWidth));
      const overflow = strip.childElementCount > capacity;
      bar.toggleAttribute('data-overflow', overflow);
      const slots = overflow ? Math.max(1, Math.floor((strip.clientWidth + 2) / tabWidth)) : strip.childElementCount;
      strip.style.setProperty('--slots', String(slots));
      if (overflow) strip.querySelector('.source-tab.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      syncArrows();
    };
    layout();
    const observer = new ResizeObserver(layout);
    observer.observe(bar);
    strip.addEventListener('scroll', syncArrows, { passive: true });
    return () => {
      observer.disconnect();
      strip.removeEventListener('scroll', syncArrows);
    };
  }, [connected, tabIds.length]);

  // Move a single highlight within the scroll strip. A resize or a long jump
  // should settle immediately instead of sweeping across unrelated tabs.
  useLayoutEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const previous = strip.style.getPropertyValue('--tab-index');
    const slots = Number(strip.style.getPropertyValue('--slots'));
    const distance = Math.abs(activeIndex - Number(previous));
    strip.toggleAttribute('data-slide', !!previous && activeIndex >= 0 && distance > 0 && distance < slots && distance <= 3);
    if (activeIndex < 0) strip.style.removeProperty('--tab-index');
    else {
      strip.style.setProperty('--tab-index', String(activeIndex));
      if (strip.parentElement?.hasAttribute('data-overflow')) {
        strip.children[activeIndex]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }
  }, [connected, activeIndex, tabIds.length]);

  useEffect(() => { localStorage.setItem('pellucid-open-tabs', JSON.stringify(openTabs)); }, [openTabs]);

  // Global desktop shortcuts: Ctrl+B (left sidebar), Ctrl+\ (right inspector)
  useEffect(() => {
    if (showSignIn) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleEdge(true);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        e.preventDefault();
        toggleEdge(false);
      } else if (e.key === 'Escape') {
        setShowSettings(false);
        setShowImport(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleEdge,showSignIn]);

  const connect = useCallback(async (value: string, save = false) => {
    setAuthError('');
    try {
      const status = await api<Partial<HubStatus>>('/v1/status', value);
      // Start the protected local read before mounting the library and restored tab.
      if (desktopBridge && status.cloudConfigured)
        startupAccount.current=api<CloudStatus>('/v1/cloud/status?startup=local',value).catch(()=>null);
      setCloudAvailable(!!status.cloudConfigured);
      if (status.autoSourceTitle !== undefined) setAutoSourceTitle(status.autoSourceTitle);
      else if (desktopBridge && localStorage.getItem('pellucid-auto-pdf-title') === '0') {
        // Migrate the old desktop-only manual preference once, including extension imports.
        await api('/v1/settings', value, { autoSourceTitle: false }, 'PUT').catch(() => {});
      }
      // Remove the legacy list only after the Hub committed the import.
      try {
        const previous = JSON.parse(localStorage.getItem('pellucid-custom-collections') || 'null');
        if (Array.isArray(previous)) {
          const names = previous.filter((name): name is string => typeof name === 'string' && !!name.trim());
          await api('/v1/collections', value, names);
          localStorage.removeItem('pellucid-custom-collections');
        }
      } catch { /* retry on the next connection */ }
      if (save && !desktopBridge) localStorage.setItem('pellucid-token', value);
      setToken(value);
      setConnected(true);
      setHubStatus({
        ...status,
        aiEnabled: Boolean(status.aiEnabled),
        ocrEnabled: Boolean(status.ocrEnabled),
        notionEnabled: Boolean(status.notionEnabled),
        noteDestination: status.noteDestination ?? (status.notionEnabled ? 'notion' : 'local'),
      });
    } catch (err) {
      setConnected(false);
      setAuthError(err instanceof Error ? err.message : L(locale, '连接失败', 'Connection failed'));
    }
  }, []);

  useEffect(() => {
    if (selectedId) {
      if (noteTabs.has(selectedId)) warmNote();
      else void DocumentWorkspace.warm().catch(()=>{});
    }
  },[selectedId,noteTabs]);
  useEffect(() => {
    if (token) void connect(token);
  }, [connect, token]);

  const [purge,setPurge]=useState<{id:string;title:string}|{count:number;stamp:string}>();
  const [purging,setPurging]=useState(false);
  const [confirmDissolveCol, setConfirmDissolveCol] = useState<string | null>(null);
  const [undoTrash, setUndoTrash] = useState<{ id: string; title: string } | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
  }, []);

  const cloudReceived = useRef(0);
  const {refresh:loadSources, ready:catalogReady, snapshot, hits:searchHits} =
    useCatalog(readHub, connected ? token : '', kindFilter==='trash' ? '' : query, setLibraryError);
  const {sources:allSources, collections:customCollections, trash:trashedSources, trashSummary} = snapshot;
  const sourcesById = useMemo(() => new Map(allSources.map(item => [item.id, item])), [allSources]);

  useLayoutEffect(() => {
    if (!catalogReady) { initializedTabs.current=false; return; }
    if (initializedTabs.current && tabsCheckedAt.current===cloudReceived.current) return;
    tabsCheckedAt.current=cloudReceived.current;
    initializedTabs.current=true;
    setOpenTabs(items => items.every(id=>sourcesById.has(id)) ? items : items.filter(id=>sourcesById.has(id)));
    setNoteTabs(items => [...items].every(id=>sourcesById.has(id)) ? items : new Set([...items].filter(id=>sourcesById.has(id))));
    selectId(current => current && sourcesById.has(current) ? current : null);
  }, [catalogReady, sourcesById]);

  async function startGuide(firstRun = false) {
    if (guideStarting.current) return;
    guideStarting.current = true;
    try {
      const { source } = await api<{ source: Source | null }>('/v1/local/welcome', token, { english: locale === 'en', firstRun });
      if (!source) return;
      localStorage.setItem('pellucid-reading-guide-v1', 'seen');
      setShowSettings(false);
      setLibraryError('');
      split.reset();
      setShowRight(true);
      toggleNote(source.id, false);
      setOpenTabs(prev => prev.includes(source.id) ? prev : [...prev, source.id]);
      setSelectedId(source.id);
      const seq = Date.now();
      setOpenSectionHint({ sourceId: source.id, section: 'annotations', seq });
      setGuide({ id: source.id, seq });
      await loadSources();
    } catch (err) {
      setShowSettings(false);
      setShowLeft(true);
      setLibraryError(err instanceof Error ? err.message : L(locale, '无法打开入门文档', 'Could not open guide'));
    } finally { guideStarting.current = false; }
  }
  const firstGuide = useEffectEvent(() => { void startGuide(true); });
  const emptyLibrary = catalogReady && !allSources.length && !trashedSources.length;
  useEffect(() => {
    if (emptyLibrary && connected && !selectedId && !localStorage.getItem('pellucid-reading-guide-v1')) firstGuide();
  }, [emptyLibrary, connected, selectedId]);
  useEffect(() => {
    if (guide && (selectedId !== guide.id || !showReader || !showRight || noteTabs.has(guide.id) || split.ids)) endGuide();
  }, [guide, selectedId, noteTabs, showReader, showRight, split.ids, endGuide]);

  const importByUrl = useCallback(async (rawUrl: string, modeOverride?: 'link' | 'archive'): Promise<boolean> => {
    const target = rawUrl.trim();
    if (!target) return false;
    const mode = modeOverride ?? webImportMode;
    setImportError('');
    setImportingUrl(true);
    try {
      const { source } = await api<{ source: Source }>('/v1/web/import', token, {
        url: target,
        mode,
        ...(mode === 'archive' ? { cacheImages: cacheWebImages } : {}),
      });
      setImportUrl('');
      setShowQuickUrl(false);
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
      return true;
    } catch (err) {
      setImportError(err instanceof Error ? err.message : L(locale, '网页抓取失败', 'Failed to import webpage'));
      return false;
    } finally {
      setImportingUrl(false);
    }
  }, [cacheWebImages, loadSources, locale, token, webImportMode]);

  // Global paste listener: pasting an http(s) URL outside any text input opens URL import ready to go!
  useEffect(() => {
    if (!connected || showSignIn) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      const text = e.clipboardData?.getData('text/plain')?.trim() || '';
      if (/^https?:\/\/\S+$/i.test(text)) {
        e.preventDefault();
        setImportUrl(text);
        setImportError('');
        setShowImport(true);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [connected,showSignIn]);

  const updateSourceMeta = useCallback(async (id: string, patch: { title?: string; noteTitle?: string; url?: string; pinned?: boolean; collection?: string }) => {
    const cleanPatch = {
      ...patch,
      ...(patch.collection !== undefined ? { collection: patch.collection.trim() } : {}),
    };
    await api<{ source: Source }>(`/v1/sources/${id}`, token, cleanPatch, 'PUT');
    await loadSources();
  }, [loadSources, token]);

  const renameNote = useCallback((id: string, noteTitle: string) => updateSourceMeta(id, { noteTitle }), [updateSourceMeta]);

  const createCollection = useCallback(async (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    try {
      await api('/v1/collections', token, [clean]);
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '新建合集失败', 'Failed to create collection'));
    }
  }, [loadSources, locale, token]);

  const renameCollection = useCallback(async (oldName: string, nextName: string) => {
    const clean = nextName.trim();
    if (!clean || clean === oldName) { setRenamingCollection(null); return; }
    setLibraryError('');
    try {
      await api('/v1/collections', token, { name: oldName, next: clean }, 'PUT');
      if (collectionFilter === oldName) setCollectionFilter(clean);
      setRenamingCollection(null);
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '重命名合集失败', 'Failed to rename collection'));
    }
  }, [collectionFilter, loadSources, locale, token]);

  const deleteCollection = useCallback(async (name: string) => {
    setLibraryError('');
    try {
      await api('/v1/collections', token, { name, next: null }, 'PUT');
      if (collectionFilter === name) setCollectionFilter('all');
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '解散合集失败', 'Failed to remove collection'));
    }
  }, [collectionFilter, loadSources, locale, token]);

  async function saveSourceMeta(id: string) {
    setSavingSourceMeta(true);
    setSourceMetaErr('');
    try {
      await updateSourceMeta(id, {
        ...(editSourceTitle !== null && editSourceTitle.trim() !== sourcesById.get(id)?.title ? { title: editSourceTitle.trim() } : {}),
        collection: editSourceCollection.trim(),
        ...(editSourceUrl.trim() ? { url: editSourceUrl.trim() } : {}),
      });
      setExpandedSourceId(null);
    } catch (err) {
      setSourceMetaErr(err instanceof Error ? err.message : L(locale, '保存失败', 'Failed to save'));
    } finally {
      setSavingSourceMeta(false);
    }
  }

  async function togglePinSource(item: SourceSummary) {
    try {
      await updateSourceMeta(item.id, { pinned: !item.pinned });
    } catch { /* ignore */ }
  }

  function toggleExpandSource(item: SourceSummary) {
    setSourceMetaErr('');
    if (expandedSourceId === item.id) {
      setExpandedSourceId(null);
    } else {
      setExpandedSourceId(item.id);
      setEditSourceTitle(null);
      if (item.kind === 'pdf' && item.pdfMetadataTitle == null) setSelectedId(item.id);
      setEditSourceCollection(item.collection ?? '');
      setEditSourceUrl(item.kind === 'web' ? item.url : '');
    }
  }

  async function pickNativeFile() {
    if (!desktopBridge) return;
    setImportError('');
    try {
      const picked = await desktopBridge.pickFile();
      if (!picked) return;
      const endpoint = /\.pdf$/i.test(picked) ? '/v1/local/pdf' : '/v1/local/markdown';
      const { source } = await api<{ source: Source }>(endpoint, token, { path: picked });
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : L(locale, '导入失败', 'Import failed'));
      setShowImport(true);
    }
  }

  async function importRawFile(file: File) {
    setImportError('');
    try {
      if (/\.pdf$/i.test(file.name)) {
        const buf = new Uint8Array(await file.arrayBuffer());
        let binary = '';
        for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        const title = file.name.replace(/\.pdf$/i, '');
        const { source } = await api<{ source: Source }>('/v1/local/pdf', token, { title, base64: btoa(binary) });
        setShowImport(false);
        await loadSources();
        setSelectedId(source.id);
        return;
      }
      if (!/\.(md|markdown|txt)$/i.test(file.name)) throw new Error(L(locale, '仅支持导入 .pdf、.md、.markdown 或 .txt 文件', 'Only .pdf, .md, .markdown, or .txt files are supported'));
      const markdown = await file.text();
      const title = file.name.replace(/\.(md|markdown|txt)$/i, '');
      const { source } = await api<{ source: Source }>('/v1/local/markdown', token, { title, markdown, plainText: /\.txt$/i.test(file.name) });
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
      setShowImport(true);
    }
  }

  async function importByFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) await importRawFile(file);
  }

  const dropInTrash = (id: string) => void removeSource(id, false);

  async function removeSource(id: string, showUndo = true) {
    setLibraryError('');
    try {
      const target = sourcesById.get(id);
      await api(`/v1/sources/${id}`, token, undefined, 'DELETE');
      closeTab(id);
      await loadSources();
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (!showUndo) {
        undoTimerRef.current = null;
        setUndoTrash(null);
        return;
      }
      setUndoTrash({ id, title: target?.title || L(locale, '该资料', 'Item') });
      undoTimerRef.current = window.setTimeout(() => { setUndoTrash(null); undoTimerRef.current = null; }, 7000);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '移入回收站失败', 'Failed to move item to trash'));
    }
  }

  async function restoreTrashedSource(id: string) {
    setLibraryError('');
    try {
      await api(`/v1/trash/${id}/restore`, token, {});
      setUndoTrash(cur => (cur?.id === id ? null : cur));
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '恢复资料失败', 'Failed to restore item'));
    }
  }

  async function confirmPurge() {
    if (!purge || purging) return;
    setPurging(true);
    setLibraryError('');
    try {
      const target='id' in purge ? '/v1/trash/'+purge.id : '/v1/trash?stamp='+purge.stamp;
      await api(target, token, undefined, 'DELETE');
      setUndoTrash(current=>'id' in purge && current?.id!==purge.id ? current : null);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '彻底删除失败', 'Failed to permanently delete item'));
    } finally { setPurging(false);setPurge(undefined); }
    await loadSources();
  }

  function closeTab(id: string) {
    const index = tabIds.indexOf(id);
    if (index < 0) return;
    const neighbor = split.ids?.find(item => item !== id) ?? tabIds[index + 1] ?? tabIds[index - 1] ?? null;
    if (tabsRef.current?.contains(document.activeElement)) {
      const target = selectedId && selectedId !== id ? selectedId : neighbor;
      const nextFocus = target ? document.getElementById(`source-tab-${target}`) : document.querySelector<HTMLButtonElement>('.brand-home-btn');
      nextFocus?.focus({ preventScroll: true });
    }
    toggleNote(id, false);
    setOpenTabs(items => items.filter(item => item !== id));
    setVisitedTabs(items => items.filter(item => item !== id));
    selectId(current => current === id ? neighbor : current);
  }

  const refreshChatProjects = useCallback(async () => {
    const request = ++chatProjectsRequest.current;
    try {
      const { projects } = await api<{ projects: ChatProject[] }>('/v1/chat-projects', token);
      if (request === chatProjectsRequest.current) {
        setChatProjects(previous => reconcileChatProjects(previous, projects));
        setChatProjectsError('');
      }
    } catch (error) {
      if (request === chatProjectsRequest.current) setChatProjectsError(error instanceof Error ? error.message : L(locale, '无法读取历史会话', 'Could not load conversations'));
    }
  }, [locale, token]);

  useEffect(() => {
    if (connected) void refreshChatProjects();
  }, [connected, refreshChatProjects]);

  const hadConflicts = useRef(false);
  const syncEnabled = useRef<boolean|undefined>(undefined);
  const refreshLibrary = useEffectEvent(() => {
    void loadSources();
    void refreshChatProjects();
    window.dispatchEvent(new Event('pellucid-cloud-received'));
  });
  useEffect(() => {
    if (!cloudAvailable || !connected || !desktopBridge) return;
    let closed = false;
    let startup=true;
    let sequence=0;
    const check = async (event?:Event) => {
      if (document.hidden) return;
      const request=++sequence;
      const wake=!startup && (event?.type==='focus' || event?.type==='online');
      const initial=startupAccount.current;
      startupAccount.current=undefined;
      let state = await (initial ?? (wake ? api<CloudStatus>('/v1/cloud/action',token,{op:'wake'})
        : api<CloudStatus>(startup?'/v1/cloud/status?startup=local':'/v1/cloud/status',token))).catch(() => null);
      if (!state || closed || request!==sequence) return;
      if (state.restoring) {
        rememberStatus(token,state);
        state=await api<CloudStatus>('/v1/cloud/status?startup=login',token).catch(()=>null);
        if (!state || closed || request!==sequence) return;
      }
      startup=false;
      rememberStatus(token,state);
      if (syncEnabled.current!==undefined && syncEnabled.current!==state.enabled)
        window.dispatchEvent(new Event('pellucid-note-scope'));
      syncEnabled.current=state.enabled;
      const hasConflicts=state.conflicts.length>0;
      if (hasConflicts!==hadConflicts.current || hasConflicts && state.received!==cloudReceived.current)
        window.dispatchEvent(new Event('pellucid-note-conflicts'));
      hadConflicts.current=hasConflicts;
      if (state.received === cloudReceived.current) return;
      cloudReceived.current = state.received;
      refreshLibrary();
    };
    void check();
    const timer = window.setInterval(check,15000);
    window.addEventListener('focus',check);
    window.addEventListener('online',check);
    window.addEventListener('pellucid-cloud-check',check);
    return () => {
      closed = true;
      rememberStatus(token);
      window.clearInterval(timer);
      window.removeEventListener('focus',check);
      window.removeEventListener('online',check);
      window.removeEventListener('pellucid-cloud-check',check);
    };
  },[cloudAvailable,connected,token]);

  const openChatCatalog = useCallback((sourceId?: string, sessionId?: string) => {
    setCatalog({ sourceId, sessionId });
    void refreshChatProjects();
  }, [refreshChatProjects]);

  async function renameChatTitle(target: ChatTitleTarget, title: string) {
    const path = target.kind === 'project' ? 'chat-project/title' : `chat-sessions/${target.sessionId ?? 'original'}/title`;
    await api(`/v1/sources/${target.sourceId}/${path}`, token, { title }, 'PUT');
    await refreshChatProjects();
  }

  async function suggestChatTitle(target: ChatTitleTarget) {
    const { title } = await api<{ title: string }>(`/v1/sources/${target.sourceId}/chat-title`, token, target);
    return title;
  }

  async function removeCatalogSession(sourceId: string, sessionId?: string) {
    const { reading } = await api<{ reading: Reading }>(`/v1/sources/${sourceId}/chat-sessions/${sessionId ?? 'original'}`, token, undefined, 'DELETE');
    setChatRemoval({ sourceId, sessionId, reading });
    setCatalog(current => current?.sourceId === sourceId && current.sessionId === sessionId
      ? { sourceId, sessionId: reading.chatSessionIds?.[0] } : current);
    await Promise.all([refreshChatProjects(), loadSources()]);
  }

  const collections = useMemo(
    () => [...new Set([...customCollections, ...allSources.map(s => (s.collection || '').trim()).filter(Boolean)])].sort((a, b) => a.localeCompare(b)),
    [allSources, customCollections],
  );

  function selectLibraryView(kind: FilterKind, collection = 'all') {
    setKindFilter(kind);
    setCollectionFilter(collection);
    setShowSourceInfo(false);
  }

  const [creatingNote, setCreatingNote] = useState(false);
  useEffect(()=>{
    if (!connected || selectedId || !window.requestIdleCallback) return;
    const idle=window.requestIdleCallback(warmNote);
    return ()=>window.cancelIdleCallback(idle);
  },[connected,selectedId]);
  async function newNote() {
    if (creatingNote) return;
    warmNote();
    setCreatingNote(true);
    setLibraryError('');
    try {
      const { source,reading } = await api<{ source: Source; reading?:Reading }>('/v1/notes', token, { title: L(locale, '未命名笔记', 'Untitled note') });
      setQuery('');
      selectLibraryView('notes');
      setCreatedNote(reading);
      selectLibrarySource(source.id, true);
      // Clearing a search already triggers a catalogue refresh.
      if (!query.trim() || kindFilter==='trash') void loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : String(err));
    } finally { setCreatingNote(false); }
  }

  const selectLibrarySource = useCallback((id: string, note = kindFilter === 'notes') => {
    toggleNote(id, note);
    setSelectedId(id);
    setShowSourceInfo(true);
  }, [kindFilter,toggleNote,setSelectedId]);
  const openFromHome = useCallback((id:string)=>selectLibrarySource(id,false),[selectLibrarySource]);

  const inLibraryView = useCallback((item: SourceSummary) =>
    collectionFilter !== 'all' ? item.collection?.trim()===collectionFilter : matchesView(item,kindFilter),
  [collectionFilter,kindFilter]);
  const orderedSources = useMemo(() => allSources.filter(inLibraryView)
    .sort(sourceOrder(sourceSort,locale,kindFilter==='notes')), [allSources,inLibraryView,sourceSort,locale,kindFilter]);
  const displayedSources = useMemo(() => filterTitles(orderedSources,query),[orderedSources,query]);
  const visibleHits = useMemo(() => searchHits.filter(hit => {
    const source = sourcesById.get(hit.sourceId);
    return source && inLibraryView(source) && (kindFilter!=='notes' || hit.hitKind==='note');
  }), [searchHits,sourcesById,inLibraryView,kindFilter]);
  const visibleTrash = useMemo(() => filterTitles(trashedSources,query,true),[trashedSources,query]);
  const statusSource = showSourceInfo && kindFilter !== 'trash' ? sourcesById.get(selectedId ?? '') : undefined;
  const viewTitle = kindFilter === 'notes' ? L(locale, '全部笔记', 'Notes')
    : collectionFilter === 'all' ? t(locale, 'filter.' + kindFilter) : collectionFilter;
  const statusTitle = (kindFilter === 'notes' && !isStandaloneNote(statusSource) ? statusSource?.noteTitle : undefined) ?? statusSource?.title ?? viewTitle;
  const viewCount = kindFilter === 'trash' ? visibleTrash.length : visibleHits.length
    ? new Set([...displayedSources.map(item => item.id), ...visibleHits.map(hit => hit.sourceId)]).size : displayedSources.length;
  const turnCount = statusSource?.turnCount ?? 0;
  const statusDetail = statusSource
    ? kindFilter === 'notes' ? '' : L(locale, `${statusSource.annotationCount} 条批注 · ${turnCount} 条问答`,
      `${statusSource.annotationCount} annotation${statusSource.annotationCount === 1 ? '' : 's'} · ${turnCount} Q&A`)
    : kindFilter === 'notes' ? L(locale, `${viewCount} 篇笔记`, `${viewCount} note${viewCount === 1 ? '' : 's'}`)
    : L(locale, `${viewCount} 份资料`, `${viewCount} source${viewCount === 1 ? '' : 's'}`);

  function scrollTabs(direction: number) {
    const strip = tabsRef.current;
    const tab = strip?.firstElementChild;
    if (!strip || !tab) return;
    strip.scrollBy({ left: direction * (tab.getBoundingClientRect().width + 2) });
  }

  function openSourceInChat(id: string, sessionId?: string) {
    setCatalog(undefined);
    setOpenTabs(previous => previous.includes(id) ? previous : [...previous, id]);
    setSelectedId(id);
    setShowRight(true);
    setOpenSectionHint({ sourceId: id, section: 'questions', seq: Date.now(), conversation: { id: sessionId } });
  }

  const projectsById = useMemo(() => new Map(chatProjects?.map(item => [item.sourceId, item])), [chatProjects]);
  const visited = useMemo(() => new Set(visitedTabs), [visitedTabs]);

  useLayoutEffect(() => {
    const root = sidebarRef.current?.firstElementChild;
    if (!root || !showLeft) return;
    // The initial ResizeObserver delivery also covers a changed list. Batch
    // all measurements before touching attributes to avoid layout thrashing.
    const ro = new ResizeObserver(() => {
      const nodes = root.querySelectorAll<HTMLElement>('.source-item-title, .lib-nav-label');
      const clipped = Array.from(nodes, el => el.scrollWidth > el.clientWidth + 1);
      nodes.forEach((el, i) => {
        if (clipped[i] === (el.dataset.clipped === 'true')) return;
        if (clipped[i]) el.dataset.clipped = 'true';
        else delete el.dataset.clipped;
      });
    });
    ro.observe(root);
    return () => ro.disconnect();
  }, [connected, showLeft, displayedSources, visibleTrash, collections, kindFilter, query]);

  useUpdateGuard(() => importingUrl || savingSourceMeta);
  useEffect(() => {
    if (desktopBridge && connected) return maintainAttachments(api,token);
  }, [connected,token]);
  const starting = !connected && !!desktopBridge && !authError;
  useLayoutEffect(() => {
    if (starting) return;
    const launch = document.getElementById('launch');
    if (!launch) return;
    if (getComputedStyle(launch.firstElementChild!).opacity === '0') launch.remove();
    else {
      launch.dataset.ready = '';
      setTimeout(() => launch.remove(), 180);
    }
  }, [starting]);
  if (starting) return <div className="auth-page" aria-busy="true"><Brand /></div>;
  if (!connected) {
    return <div className="auth-page">
      <section className="modal-card stack auth-card">
        <Brand />
        {desktopBridge ? (
          <button className="primary" onClick={() => void connect(token)}>{L(locale, '重连本地核心', 'Reconnect Local Hub')}</button>
        ) : <>
          <p className="muted">{L(locale, '输入 `.pellucid/pairing-token` 中的 48 位配对令牌连接本地阅读核心。', 'Enter the 48-character pairing token from `.pellucid/pairing-token` to connect.')}</p>
          <form className="stack" onSubmit={e => { e.preventDefault(); void connect(tokenInput.trim(), true); }}>
            <label htmlFor="tok">{L(locale, '配对令牌', 'Pairing Token')}</label>
            <input id="tok" type="password" autoComplete="off" value={tokenInput} onChange={e => setTokenInput(e.target.value)} />
            <div className="actions">
              <button className="primary" disabled={!tokenInput.trim()}>{L(locale, '连接核心服务', 'Connect Hub')}</button>
            </div>
          </form>
        </>}
        {authError && <p className="error" role="alert">{authError}</p>}
      </section>
    </div>;
  }

  const canAcceptExternalImportDrag = (dt: DataTransfer): boolean => {
    if (isInternalDragActive()) return false;
    if (dt.types.includes(LIBRARY_SOURCE) || dt.types.includes(PELLUCID_IMAGE_MIME)) return false;
    if (dt.types.includes('Files')) {
      const items = Array.from(dt.items || []).filter(item => item.kind === 'file');
      // External image files should be dropped onto the AI chat box rather than opening the document import overlay.
      if (items.length > 0 && items.every(item => item.type.startsWith('image/'))) return false;
      return true;
    }
    // Accept plain external URL drags (e.g. from browser address bar), but ignore rich HTML/image drags.
    return dt.types.includes('text/uri-list') && !dt.types.includes('text/html');
  };

  return <div
    className={`app-shell${dragging ? ' dragging' : ''}${desktopBridge ? ' is-electron' : ''}${desktopBridge?.platform === 'darwin' ? ' is-mac' : ''}`}
    data-locale={locale}
    onDragEnd={() => { panes.clear(); split.clear(); }}
    onDragOver={e => {
      if (showSignIn) return;
      if (!canAcceptExternalImportDrag(e.dataTransfer)) {
        if (dragging) setDragging(false);
        return;
      }
      e.preventDefault();
      setDragging(true);
    }}
    onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false); }}
    onDrop={e => {
      setDragging(false);
      if (showSignIn) return;
      if (!canAcceptExternalImportDrag(e.dataTransfer)) return;
      e.preventDefault();
      const file = e.dataTransfer.files?.[0];
      if (file) {
        if (file.type.startsWith('image/')) return;
        void importRawFile(file);
        return;
      }
      const droppedText = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')).trim();
      const firstLine = droppedText.split(/\r?\n/).find(line => line.trim() && !line.trim().startsWith('#'))?.trim() || '';
      if (/^https?:\/\/\S+/i.test(firstLine) && !/\.(?:png|jpe?g|webp|gif|svg|bmp|ico)(?:[?#].*)?$/i.test(firstLine)) {
        void importByUrl(firstLine);
      }
    }}
  >
    <header className="titlebar">
      <div className="titlebar-left">
        <button type="button" className="brand-home-btn" aria-label={t(locale, 'btn.home')} title={L(locale, '回到开始页', 'Go to Start Page')} onClick={() => setSelectedId(null)}>
          <Brand />
          {import.meta.env.MODE === 'preview' && <span className="doc-kind-chip">{L(locale, '预览', 'Preview')}</span>}
        </button>
        <div data-liquid-glass="navigation" className="titlebar-tools">
          {edgeButton(true)}
          <button type="button" className="icon-btn sm" aria-haspopup="dialog" title={L(locale, '历史会话', 'Conversations')}
            aria-label={L(locale, '历史会话', 'Conversations')} onClick={() => openChatCatalog(selectedId ?? undefined, selectedId ? localStorage.getItem(`pellucid-chat-session:${selectedId}`) ?? undefined : undefined)}>
            <History size={16} strokeWidth={1.8} />
          </button>
          <button ref={addButton} type="button" className="icon-btn sm add-trigger" aria-label={L(locale,'新建或导入','New or import')}
            title={L(locale,'新建或导入','New or import')} popoverTarget="quick-add">
            <Plus size={17} strokeWidth={1.9} />
          </button>
          <div id="quick-add" popover="auto" className="quick-add" data-liquid-glass="popover"
            onBeforeToggle={event => {
              if (event.newState !== 'open') return;
              const box = addButton.current!.getBoundingClientRect();
              event.currentTarget.style.left = Math.max(8, Math.min(box.left - 12, innerWidth - 206)) + 'px';
              event.currentTarget.style.top = box.bottom + 8 + 'px';
            }}
            onClick={event => { if ((event.target as Element).closest('button')) event.currentTarget.hidePopover(); }}>
            <button disabled={creatingNote} onClick={() => void newNote()}><PenLine size={15}/>{L(locale,'新建笔记','New note')}</button>
            {selectedId && sourcesById.has(selectedId) && !isStandaloneNote(sourcesById.get(selectedId)) &&
              <button onClick={() => {
                toggleNote(selectedId, false);
                setShowRight(true);
                setOpenSectionHint({ sourceId: selectedId, section: 'note', seq: Date.now() });
              }}><BookOpen size={15}/>{L(locale,'随文笔记','Note beside source')}</button>}
            <hr/>
            <button onClick={() => {
              if (desktopBridge) void pickNativeFile();
              else document.getElementById('quick-file')?.click();
            }}><FolderOpen size={15}/>{L(locale,'打开文件','Open file')}</button>
            <button onClick={() => { setShowImport(true); setImportError(''); }}><Link2 size={15}/>{L(locale,'添加网页','Add website')}</button>
          </div>
          {!desktopBridge && <input id="quick-file" type="file" accept=".pdf,.md,.markdown,.txt" hidden onChange={e => void importByFile(e)}/>}
        </div>
      </div>

      <div className="titlebar-center">
        {tabIds.length > 0 && <div className="source-tabs-bar no-drag" data-liquid-glass="navigation"
          style={{ '--tab-count': tabIds.length } as CSSProperties}>
          <button className="icon-btn tab-scroll" aria-label={L(locale, '向左滚动标签', 'Scroll tabs left')} onClick={() => scrollTabs(-1)}><ChevronLeft size={14} /></button>
          <div className="source-tabs" ref={tabsRef} role="tablist" aria-label={L(locale, '打开的资料', 'Open sources')}
            onWheel={event => {
              const strip = event.currentTarget;
              if (event.ctrlKey || event.deltaX || strip.scrollWidth <= strip.clientWidth) return;
              if (event.deltaY) scrollTabs(Math.sign(event.deltaY));
            }}>
            {tabIds.map((id, index) => {
              const source = sourcesById.get(id);
              const isNote = noteTabs.has(id) || isStandaloneNote(source);
              const Icon = isNote ? PenLine : source?.kind === 'web' ? Globe : source?.kind === 'pdf' ? BookOpen : FileText;
              const active = id === selectedId;
              const label = (noteTabs.has(id) && !isStandaloneNote(source) ? source?.noteTitle : undefined) ?? source?.title ??
                (createdNote?.source.id===id ? createdNote.source.title : undefined) ?? projectsById.get(id)?.sourceTitle ?? L(locale, '正在加载', 'Loading');
              return <div className={`source-tab${active ? ' active' : ''}`} key={id}>
                {renamingTab === id ? <NoteNameInput value={label} locale={locale} save={name => renameNote(id, name)}
                  close={() => setRenamingTab(current => current === id ? undefined : current)} /> :
                <button id={`source-tab-${id}`} type="button" role="tab" aria-selected={active} aria-controls={`source-tab-panel-${id}`}
                  draggable onDragStart={e => split.begin(e, id)}
                  className="source-tab-select" data-copy-title={label} title={label} tabIndex={active || (!selectedId && index === 0) ? 0 : -1}
                  onClick={() => active && isNote && source && showReader ? setRenamingTab(id) : setSelectedId(id)} onKeyDown={event => {
                    if (event.key === 'F2' && active && isNote && source) { event.preventDefault(); setRenamingTab(id); return; }
                    const offset = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
                    if (!offset && event.key !== 'Home' && event.key !== 'End') return;
                    event.preventDefault();
                    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? tabIds.length - 1
                      : (index + offset + tabIds.length) % tabIds.length;
                    const next = tabIds[nextIndex]!;
                    setSelectedId(next);
                    document.getElementById(`source-tab-${next}`)?.focus({ preventScroll: true });
                  }}><Icon size={14} /><span>{label}</span></button>}
                <button type="button" className="source-tab-close" onClick={() => closeTab(id)} aria-label={L(locale, `关闭 ${label}`, `Close ${label}`)}><X size={12} /></button>
              </div>;
            })}
          </div>
          <button className="icon-btn tab-scroll" aria-label={L(locale, '向右滚动标签', 'Scroll tabs right')} onClick={() => scrollTabs(1)}><ChevronRight size={14} /></button>
        </div>}
      </div>

      <div className="titlebar-end">
        <div data-liquid-glass="navigation" className="titlebar-right no-drag">
          <button type="button" className="icon-btn sm layout-trigger" popoverTarget="layout-options"
            aria-label={t(locale, 'layout.title')} aria-haspopup="dialog" title={t(locale, 'layout.title')}>
            <LayoutPanelLeft size={16} strokeWidth={1.8} />
          </button>
          <div id="layout-options" ref={layoutMenuRef} popover="auto" className="layout-popover"
            data-liquid-glass="popover" role="dialog" aria-label={t(locale, 'layout.title')}>
            {panes.controls}
            {selectedId && ((panes.library === 1 && !showLeft) || (panes.studio === 1 && !showRight)) &&
              <button type="button" className="layout-option"
                onClick={() => {
                  if (panes.library === 1) setShowLeft(true);
                  else setShowRight(true);
                  layoutMenuRef.current?.hidePopover();
                }}>
                <Columns3 size={15}/><span>{panes.library === 1 ? L(locale, '展开资料栏', 'Show library pane') : L(locale, '展开工作台栏', 'Show studio pane')}</span>
              </button>}
            {([
              ['classic', Columns3, showLeft && showRight && panes.library === 0 && !swapInspector],
              ['swapped', ArrowLeftRight, showLeft && showRight && panes.library === 0 && swapInspector],
              ['focus', Columns2, !showLeft && showRight && !swapInspector],
              ['zen', Maximize2, !showLeft && !showRight],
            ] as const).map(([id, Icon, current]) =>
              <button key={id} type="button" aria-pressed={current && !split.ids}
                className={`layout-option${current && !split.ids ? ' active' : ''}`} onClick={() => applyLayoutPreset(id)}>
                <Icon size={15} /><span>{t(locale, 'layout.' + id)}</span>{current && !split.ids && <Check size={14}/>}
              </button>)}
          </div>
          {edgeButton(false)}
          <button type="button" className="icon-btn sm" title={L(locale, '设置', 'Settings')} aria-label={L(locale, '设置', 'Settings')}
            aria-haspopup="dialog" onPointerEnter={warmSettings} onFocus={warmSettings} onClick={() => { setSettingsTab('general'); setShowSettings(true); }}>
            <Settings2 size={16} strokeWidth={1.8} />
          </button>
          <TitleMenu locale={locale} />
          <UpdateButton locale={locale} />
        </div>
        {cloudAvailable && desktopBridge && <TitleAccount locale={locale} api={api} token={token} warm={warmAccount} open={openAccount}/>}
      </div>
    </header>

    {panes.closeZone(pane => {
      if (pane === 'library') { setShowLeft(false); setReaderOpen(true); }
      else if (pane === 'studio') { setShowRight(false); setReaderOpen(true); }
      else if (selectedId) split.leave(selectedId);
    })}
    <div className="app-body" {...(panes.drag ? panes.bodyProps : split.capture)} data-pane-drag={panes.drag}
      data-comparing={showReader ? split.capture['data-comparing'] : undefined} data-fill={fillLibrary ? 'library' : fillStudio ? 'studio' : undefined}
      style={{ ...split.grid, '--library-order': panes.library * 2, '--divider-order': panes.library * 2 + (libraryFirst ? 1 : -1),
        '--reader-order': panes.reader * 2, '--studio-order': panes.studio * 2 } as CSSProperties}>
      <div
        ref={sidebarRef}
        className="sidebar-drawer"
        data-open={showLeft}
        style={{ width: showLeft ? leftWidth : 0 }}
        aria-hidden={!showLeft}
        inert={!showLeft}
      >
        <aside className="library-sidebar" style={{ width: `calc(${leftWidth}px - 2 * var(--pane-gutter))` }} aria-label={L(locale, '本地资料库', 'Library')}>
            <div className="sidebar-controls">
              <div className="sidebar-search-row">
                <PaneGrip pane="library" title={L(locale,'拖动资料栏','Move library')}/>
                <div className="search-field">
                  <Search size={14} strokeWidth={1.7} />
                  <input type="search" aria-label={t(locale, 'sidebar.search')} placeholder={L(locale,'搜索资料','Search')} value={query}
                    maxLength={200} onChange={e => { setShowSourceInfo(false); setQuery(e.target.value); }} />
                </div>
                <button
                  type="button"
                  className="icon-btn sm"
                  title={
                    sourceSort === 'recent'
                      ? L(locale, '排序：最近更新（点击切换）', 'Sort: Recently updated (click to cycle)')
                      : sourceSort === 'activity'
                        ? L(locale, '排序：批注与问答最多（点击切换）', 'Sort: Most annotated (click to cycle)')
                        : L(locale, '排序：按标题字母（点击切换）', 'Sort: Title A–Z (click to cycle)')
                  }
                  onClick={() => {
                    const order: SourceSort[] = ['recent', 'activity', 'title'];
                    const next = order[(order.indexOf(sourceSort) + 1) % order.length]!;
                    setSourceSort(next);
                    localStorage.setItem('pellucid-source-sort', next);
                  }}
                >
                  <ArrowUpDown size={14} strokeWidth={1.7} />
                </button>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-pressed={showQuickUrl}
                  title={L(locale, '粘贴网页链接', 'Paste URL')}
                  onClick={() => { setShowQuickUrl(v => !v); setImportError(''); }}
                >
                  <Link2 size={14} strokeWidth={1.7} />
                </button>
              </div>
              {showQuickUrl && (
                <form className="url-quick-wrap" onSubmit={e => { e.preventDefault(); void importByUrl(importUrl); }}>
                  <div className="url-quick-bar">
                    <input
                      type="url"
                      autoFocus
                      placeholder={L(locale, '粘贴 https:// 链接', 'Paste https:// URL')}
                      value={importUrl}
                      disabled={importingUrl}
                      onChange={e => setImportUrl(e.target.value)}
                    />
                    <button type="submit" className="primary" disabled={importingUrl || !importUrl.trim()}>
                      {importingUrl ? L(locale, '处理中…', 'Loading…') : webImportMode === 'link' ? L(locale, '收录', 'Add') : L(locale, '归档', 'Save')}
                    </button>
                  </div>
                  {desktopBridge && (
                    <div className="web-mode-mini">
                      <button type="button" aria-pressed={webImportMode === 'link'} onClick={() => setWebImportMode('link')}>
                        <Globe size={12} /> {L(locale, '仅收录链接', 'Link only')}
                      </button>
                      <button type="button" aria-pressed={webImportMode === 'archive'} onClick={() => setWebImportMode('archive')}>
                        <FileText size={12} /> {L(locale, '保存到本地', 'Save offline')}
                      </button>
                    </div>
                  )}
                </form>
              )}
              {showQuickUrl && importError && <p className="error sidebar-inline-err">{importError}</p>}
            </div>

            <nav className="lib-nav" aria-label={L(locale, '资料视图与合集树', 'Library views and collections')}>
              <button
                type="button"
                className={`lib-nav-row${collectionFilter === 'all' && kindFilter === 'all' ? ' active' : ''}`}
                aria-current={collectionFilter === 'all' && kindFilter === 'all' ? 'true' : undefined}
                onClick={() => selectLibraryView('all')}
              >
                <BookOpen size={14} strokeWidth={1.7} />
                <span className="lib-nav-label">{t(locale, 'filter.all')}</span>
              </button>
              <div className="library-notes-row">
                <button type="button" className={`lib-nav-row${kindFilter === 'notes' ? ' active' : ''}`}
                  aria-current={kindFilter === 'notes' ? 'true' : undefined} onClick={() => selectLibraryView('notes')}>
                  <PenLine size={14} strokeWidth={1.7} /><span className="lib-nav-label">{L(locale, '全部笔记', 'Notes')}</span>
                </button>
                <button type="button" className="icon-btn sm" title={L(locale, '新建笔记', 'New note')} aria-label={L(locale, '新建笔记', 'New note')}
                  disabled={creatingNote} onClick={() => void newNote()}><Plus size={15}/></button>
              </div>
              <button
                type="button"
                className={`lib-nav-row${collectionFilter === 'all' && kindFilter === 'pinned' ? ' active' : ''}`}
                aria-current={collectionFilter === 'all' && kindFilter === 'pinned' ? 'true' : undefined}
                onClick={() => selectLibraryView('pinned')}
                {...libraryDrop(id => void updateSourceMeta(id, { pinned: true }))}
              >
                <Star size={14} strokeWidth={1.7} />
                <span className="lib-nav-label">{t(locale, 'filter.pinned')}</span>
              </button>
              <button
                type="button"
                className={`lib-nav-row${collectionFilter === 'all' && kindFilter === 'unfiled' ? ' active' : ''}`}
                aria-current={collectionFilter === 'all' && kindFilter === 'unfiled' ? 'true' : undefined}
                onClick={() => selectLibraryView('unfiled')}
                {...libraryDrop(id => void updateSourceMeta(id, { collection: '' }))}
              >
                <Inbox size={14} strokeWidth={1.7} />
                <span className="lib-nav-label">{t(locale, 'filter.unfiled')}</span>
              </button>

              {hubStatus.zoteroEnabled && desktopBridge && <button className="lib-nav-row" aria-haspopup="dialog" onClick={()=>setShowZotero(true)}>
                <Folder size={14} strokeWidth={1.7}/><span className="lib-nav-label">Zotero</span><ChevronRight size={14} aria-hidden="true"/>
              </button>}
              <div className="lib-section-head">
                <button type="button" className="lib-section-toggle" aria-expanded={collectionsOpen} onClick={() => setCollectionsOpen(v => !v)}>
                  {collectionsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>{L(locale, '合集分类', 'Collections')}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn xs"
                  title={L(locale, '新建合集', 'New collection')}
                  aria-label={L(locale, '新建合集', 'New collection')}
                  onClick={() => { setCollectionsOpen(true); setCreatingCollection(v => !v); setNewCollectionInput(''); }}
                >
                  <FolderPlus size={13} strokeWidth={1.7} />
                </button>
              </div>

              {collectionsOpen && creatingCollection && (
                <form
                  className="lib-col-inline-form"
                  onSubmit={e => {
                    e.preventDefault();
                    if (!newCollectionInput.trim()) return;
                    const created = newCollectionInput.trim();
                    createCollection(created);
                    selectLibraryView('all', created);
                    setNewCollectionInput('');
                    setCreatingCollection(false);
                  }}
                >
                  <input
                    type="text"
                    autoFocus
                    placeholder={L(locale, '输入合集名称', 'Collection name')}
                    maxLength={60}
                    value={newCollectionInput}
                    onChange={e => setNewCollectionInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Escape') { setCreatingCollection(false); setNewCollectionInput(''); } }}
                  />
                  <button type="submit" className="icon-btn xs" disabled={!newCollectionInput.trim()} title={L(locale, '创建', 'Add')}>
                    <Check size={13} />
                  </button>
                </form>
              )}

              {collectionsOpen && collections.map(col => (
                renamingCollection === col ? (
                  <form
                    key={col}
                    className="lib-col-inline-form"
                    onSubmit={e => { e.preventDefault(); void renameCollection(col, renameCollectionDraft); }}
                  >
                    <input
                      type="text"
                      autoFocus
                      value={renameCollectionDraft}
                      maxLength={60}
                      onChange={e => setRenameCollectionDraft(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Escape') setRenamingCollection(null); }}
                    />
                    <button type="submit" className="icon-btn xs" title={L(locale, '保存', 'Save')}><Check size={13} /></button>
                  </form>
                ) : (
                  <div key={col} className="lib-col-item">
                    <button
                      type="button"
                      className={`lib-nav-row${collectionFilter === col ? ' active' : ''}`}
                      aria-current={collectionFilter === col ? 'true' : undefined}
                      onClick={() => selectLibraryView('all', collectionFilter === col ? 'all' : col)}
                      {...libraryDrop(id => void updateSourceMeta(id, { collection: col }))}
                    >
                      <Folder size={14} strokeWidth={1.7} />
                      <span className="lib-nav-label">{col}</span>
                    </button>
                    <div className="lib-col-actions">
                      <button type="button" className="icon-btn xs" title={L(locale, '添加资料', 'Add sources')}
                        aria-label={L(locale, `添加资料到「${col}」`, `Add sources to ${col}`)}
                        onClick={() => setAddingToCollection(col)}><Plus size={14} /></button>
                      <button
                        type="button"
                        className="icon-btn xs"
                        title={L(locale, '重命名合集', 'Rename collection')}
                        aria-label={L(locale, '重命名合集', 'Rename collection')}
                        onClick={() => { setRenamingCollection(col); setRenameCollectionDraft(col); }}
                      >
                        <Pencil size={12} />
                      </button>
                      {confirmDissolveCol === col ? (
                        <>
                          <button
                            type="button"
                            className="chat-action-btn danger"
                            onClick={() => { setConfirmDissolveCol(null); void deleteCollection(col); }}
                          >
                            {L(locale, '解散', 'Remove')}
                          </button>
                          <button type="button" className="icon-btn xs" aria-label={L(locale, '取消', 'Cancel')} onClick={() => setConfirmDissolveCol(null)}>
                            <X size={11} />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="icon-btn xs danger"
                          title={L(locale, '解散合集（保留资料）', 'Remove collection (keep items)')}
                          aria-label={L(locale, '解散合集', 'Remove collection')}
                          onClick={() => setConfirmDissolveCol(col)}
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                )
              ))}

              <div className="lib-trash-sep" />
              <button
                type="button"
                className={`lib-nav-row lib-trash-row${collectionFilter === 'all' && kindFilter === 'trash' ? ' active' : ''}`}
                aria-current={collectionFilter === 'all' && kindFilter === 'trash' ? 'true' : undefined}
                onClick={() => selectLibraryView('trash')}
                {...libraryDrop(dropInTrash)}
              >
                <Trash2 size={14} strokeWidth={1.7} />
                <span className="lib-nav-label">{t(locale, 'filter.trash')}</span>
              </button>
            </nav>

            <div className="source-list">
              {libraryError && (
                <div className="trash-undo-banner error" role="alert">
                  <span className="trash-undo-text" title={libraryError}>{libraryError}</span>
                  <button type="button" className="icon-btn xs" onClick={() => setLibraryError('')} aria-label={L(locale, '关闭错误提示', 'Dismiss error')}>
                    <X size={11} />
                  </button>
                </div>
              )}
              <datalist id="pellucid-collections">
                {collections.map(col => <option key={col} value={col} />)}
              </datalist>
              <Presence show={!!undoTrash && kindFilter !== 'trash'}>{undoTrash && kindFilter !== 'trash' && (
                <div className="trash-undo-banner" role="status">
                  <span className="trash-undo-text" title={undoTrash.title}>
                    {L(locale, `已移至回收站：${undoTrash.title}`, `Moved to Trash: ${undoTrash.title}`)}
                  </span>
                  <div className="trash-undo-actions">
                    <button type="button" className="chat-action-btn" onClick={() => void restoreTrashedSource(undoTrash.id)}>
                      <RotateCcw size={11} /> {L(locale, '撤销', 'Undo')}
                    </button>
                    <button type="button" className="icon-btn xs" onClick={() => setUndoTrash(null)} aria-label={L(locale, '关闭提示', 'Dismiss')}>
                      <X size={11} />
                    </button>
                  </div>
                </div>
              )}</Presence>
              {kindFilter === 'trash' ? (
                <>
                  {trashedSources.length > 0 && <div className="trash-bar">
                      <button
                        type="button"
                        className="chat-action-btn danger"
                        onClick={() => setPurge(trashSummary)}
                      >
                        <Trash2 size={12} /> {L(locale, '清空回收站', 'Empty Trash')}
                      </button>
                  </div>}
                  {visibleTrash.length === 0 ? (
                    <div className="empty-pad stack">
                      <p className="muted">{trashedSources.length ? L(locale, '没有匹配的资料', 'No matching sources') : L(locale, '回收站是空的', 'Trash is empty')}</p>
                    </div>
                  ) : (
                    visibleTrash.map(item => (
                        <div key={item.id} className="source-item is-trashed">
                          <div className="source-item-head">
                            <span className={`kind-icon kind-${item.kind}`}>{kindIcon(item.kind)}</span>
                            <span className="source-item-title" title={item.title}>{item.title}</span>
                            <div className="source-item-actions">
                              <button
                                type="button"
                                className="icon-btn xs"
                                title={L(locale, '还原到资料库', 'Restore to Library')}
                                aria-label={L(locale, '还原到资料库', 'Restore to Library')}
                                onClick={() => void restoreTrashedSource(item.id)}
                              >
                                <RotateCcw size={12} />
                              </button>
                                <button
                                  type="button"
                                  className="icon-btn xs danger"
                                  title={L(locale, '彻底删除（不可恢复）', 'Delete permanently')}
                                  aria-label={L(locale, '彻底删除', 'Delete permanently')}
                                  onClick={() => setPurge({id:item.id,title:item.title})}
                                >
                                  <Trash2 size={12} />
                                </button>
                            </div>
                          </div>
                          <div className="source-item-meta">
                            <span className="meta-sub">{item.collection || (item.kind === 'web' ? (() => { try { return new URL(item.url).hostname; } catch { return item.url; } })() : item.kind.toUpperCase())}</span>
                            <SourceActivity item={item} locale={locale} />
                          </div>
                        </div>
                      ))
                  )}
                </>
              ) : <>
              {displayedSources.length === 0 && !visibleHits.length && (
                <div className="empty-pad stack">
                  <p className="muted">
                    {allSources.length === 0 ? t(locale, 'sidebar.empty') : collectionFilter !== 'all' && !query.trim()
                      ? L(locale, '合集里还没有资料', 'This collection is empty') : L(locale, '当前筛选下暂无资料', 'No sources match this filter')}
                  </p>
                  {allSources.length === 0 ? (
                    <button className="tool-btn" onClick={() => { setImportError(''); setShowImport(true); }}>
                      <Upload size={14} /> {L(locale, '导入资料', 'Import')}
                    </button>
                  ) : collectionFilter !== 'all' && !query.trim() ? (
                    <button className="tool-btn" onClick={() => setAddingToCollection(collectionFilter)}>
                      <Plus size={14} /> {L(locale, '添加资料', 'Add sources')}
                    </button>
                  ) : (
                    <button className="tool-btn" onClick={() => { setQuery(''); selectLibraryView('all'); }}>
                      {L(locale, '查看全部资料', 'Show All')}
                    </button>
                  )}
                </div>
              )}
              {displayedSources.map(item => {
                const linkedNote = kindFilter === 'notes' && !isStandaloneNote(item);
                const label = linkedNote ? item.noteTitle || item.title : item.title;
                const isExpanded = !linkedNote && expandedSourceId === item.id;
                const actionsId = 'source-actions-' + item.id;
                return <div
                  key={item.id}
                  draggable={!isExpanded}
                  onDragStart={e => {
                    if (!linkedNote) e.dataTransfer.setData(LIBRARY_SOURCE, item.id);
                    split.begin(e, item.id, kindFilter === 'notes');
                  }}
                  className={`source-item${selectedId === item.id ? ' active' : ''}${isExpanded ? ' expanded' : ''}`}
                  onClick={() => selectLibrarySource(item.id)}
                >
                  <div className="source-item-head">
                    <span className={`kind-icon kind-${item.kind}`}>{linkedNote || isStandaloneNote(item) ? <PenLine size={13}/> : kindIcon(item.kind)}</span>
                    <button type="button" className="source-item-title source-open" aria-current={selectedId === item.id ? 'page' : undefined} title={[label, linkedNote && item.title, item.collection, item.kind === 'web' && item.url].filter(Boolean).join('\n')}>{label}</button>
                    {item.pinned && <Star className="source-pin" size={12} fill="currentColor" aria-label={L(locale,'已置顶','Pinned')}/>}
                    {linkedNote ? <button type="button" className="icon-btn xs" title={L(locale,'打开原文','Open source')} aria-label={L(locale,'打开原文','Open source')}
                      onClick={e => { e.stopPropagation(); selectLibrarySource(item.id, false); }}><BookOpen size={14}/></button> : <>
                    <SourceActivity item={item} locale={locale} />
                    <button type="button" className="icon-btn xs source-more" popoverTarget={actionsId}
                      aria-label={L(locale,'资料操作','Source actions')} onClick={e => e.stopPropagation()}><Ellipsis size={16}/></button>
                    <div id={actionsId} popover="auto" data-liquid-glass="popover" className="source-action-menu" onClick={e => {
                      e.stopPropagation();
                      if ((e.target as Element).closest('button')) e.currentTarget.hidePopover();
                    }}>
                      <button
                        type="button"
                        className={item.pinned ? 'source-pin' : undefined}
                        title={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶资料', 'Pin to top')}
                        aria-label={item.pinned ? L(locale, '取消置顶', 'Unpin') : L(locale, '置顶资料', 'Pin to top')}
                        onClick={() => void togglePinSource(item)}
                      >
                        <Star size={12} fill={item.pinned ? 'currentColor' : 'none'} />
                        {item.pinned ? L(locale,'取消置顶','Unpin') : L(locale,'置顶','Pin')}
                      </button>
                      {item.kind === 'web' && (
                        <CopyLinkButton url={item.url} locale={locale} />
                      )}
                      <button
                        type="button"
                        aria-pressed={isExpanded}
                        title={item.kind === 'web' ? L(locale, '展开编辑标题、合集与链接', 'Edit title, group & URL') : L(locale, '编辑标题与合集', 'Edit title & collection')}
                        aria-label={L(locale, '编辑资料信息', 'Edit source details')}
                        onClick={() => toggleExpandSource(item)}
                      >
                        <Pencil size={12} />
                        {L(locale,'编辑资料','Edit details')}
                      </button>
                      <button className="danger" title={L(locale, '移至回收站', 'Move to Trash')} aria-label={L(locale, '移至回收站', 'Move to Trash')}
                        onClick={() => void removeSource(item.id)}>
                        <Trash2 size={13} strokeWidth={1.8} />
                        {L(locale,'移至回收站','Move to Trash')}
                      </button>
                    </div></>}
                  </div>
                  {isExpanded && (
                    <form
                      className="source-url-drawer"
                      onClick={e => e.stopPropagation()}
                      onSubmit={e => { e.preventDefault(); void saveSourceMeta(item.id); }}
                    >
                      <input
                        type="text"
                        value={editSourceTitle ?? item.title}
                        aria-label={L(locale, '资料标题', 'Title')}
                        placeholder={L(locale, '资料标题', 'Title')}
                        disabled={savingSourceMeta}
                        onChange={e => setEditSourceTitle(e.target.value)}
                      />
                      {item.kind === 'pdf' && item.pdfMetadataTitle && item.pdfMetadataTitle !== (editSourceTitle ?? item.title) &&
                        <button type="button" className="tool-btn" disabled={savingSourceMeta} title={item.pdfMetadataTitle}
                          onClick={() => setEditSourceTitle(item.pdfMetadataTitle!)}>
                          <BookOpen size={13} />{L(locale, '使用论文标题', 'Use paper title')}
                        </button>}
                      <input
                        type="text"
                        list="pellucid-collections"
                        value={editSourceCollection}
                        placeholder={L(locale, '合集（例如：大模型基础）', 'Collection (optional)')}
                        disabled={savingSourceMeta}
                        onChange={e => setEditSourceCollection(e.target.value)}
                      />
                      {item.kind === 'web' && (
                        <input
                          type="url"
                          className="mono"
                          value={editSourceUrl}
                          placeholder="https://..."
                          disabled={savingSourceMeta}
                          onFocus={e => e.currentTarget.select()}
                          onChange={e => setEditSourceUrl(e.target.value)}
                        />
                      )}
                      {sourceMetaErr && <p className="error">{sourceMetaErr}</p>}
                      <div className="source-url-drawer-actions">
                        {item.kind === 'web' && (
                          <CopyLinkButton url={editSourceUrl} locale={locale} />
                        )}
                        <button type="button" onClick={() => setExpandedSourceId(null)}>{L(locale, '取消', 'Cancel')}</button>
                        <button type="submit" className="primary" disabled={savingSourceMeta || !(editSourceTitle ?? item.title).trim()}>
                          {L(locale, '保存', 'Save')}
                        </button>
                      </div>
                    </form>
                  )}
                </div>;
              })}
              {visibleHits.length > 0 && <div className="search-hits">
                <div className="search-hits-title muted">{L(locale, '全文与批注命中', 'Text and annotation matches')}</div>
                {visibleHits.map((hit, idx) => (
                  <button key={`${hit.sourceId}-${hit.hitKind}-${idx}`} className="search-hit-item" onClick={() => selectLibrarySource(hit.sourceId, hit.hitKind === 'note' || kindFilter === 'notes')}>
                    <div className="search-hit-head">
                      <span className="search-hit-title">{hit.title}</span>
                      <span className="muted">
                        {hit.hitKind === 'annotation' ? L(locale, '批注', 'Note') : hit.hitKind === 'note' ? L(locale, '笔记', 'Draft') : L(locale, '正文', 'Text')}
                      </span>
                    </div>
                    <p className="search-hit-snippet">{hit.snippet}</p>
                  </button>
                ))}
              </div>}
              </>}
            </div>
            <footer className="library-status" role="status" aria-atomic="true">
              <span className="library-status-title" title={statusTitle}>{statusTitle}</span>
              <span className="library-status-detail">{statusDetail}</span>
            </footer>
            <div className="library-trash-drop" data-visible={!!split.libraryDrag} aria-hidden="true" {...libraryDrop(dropInTrash)}>
              <span><Trash2 size={16} />{L(locale, '移至回收站', 'Move to Trash')}</span>
            </div>
        </aside>
      </div>
      {showLeft && !fillLibrary && (
        <PaneResizer
          locale={locale}
          side={libraryFirst ? 'left' : 'right'}
          value={leftWidth}
          min={MIN_LIBRARY_WIDTH}
          max={leftMax}
          defaultValue={Math.round(winWidth * 0.18)}
          onChange={w => resizePane('left', w)}
        />
      )}

      {showReader && split.divider}
      {showReader && split.preview}
      {tabIds.map(id => (id === selectedId || visited.has(id) || split.ids?.includes(id)) && (
        <div key={id} className="source-tab-panel" role="tabpanel" id={`source-tab-panel-${id}`} aria-labelledby={`source-tab-${id}`}
          {...split.panel(id)} hidden={id !== selectedId && !split.ids?.includes(id)}>
        <DocumentWorkspace
          created={createdNote?.source.id===id ? createdNote : undefined}
          guideId={guide?.id === id && !showSettings && !showSignIn && !showImport ? guide.seq : undefined}
          endGuide={endGuide}
          splitHeader={split.header(id, (noteTabs.has(id) && sourcesById.get(id)?.noteTitle) || sourcesById.get(id)?.title || '')}
          sideBySide={split.capture['data-comparing'] === 'side' && split.ids?.includes(id)}
          sourceId={id}
          libraryTitle={sourcesById.get(id)?.title}
          noteTitle={isStandaloneNote(sourcesById.get(id)) ? sourcesById.get(id)?.title : sourcesById.get(id)?.noteTitle}
          onRenameNote={renameNote}
          noteTab={noteTabs.has(id)}
          onToggleNote={toggleNote}
          autoSourceTitle={autoSourceTitle}
          translateSelection={translateSelection}
          active={id === selectedId}
          token={token}
          locale={locale}
          hubStatus={hubStatus}
          chatProject={projectsById.get(id)}
          chatRemoval={chatRemoval?.sourceId === id ? chatRemoval : undefined}
          openSectionHint={id === openSectionHint?.sourceId ? openSectionHint : undefined}
          showRight={showRight && (!split.ids || id === selectedId)}
          fillStudio={fillStudio}
          showReader={showReader}
          swapInspector={swapInspector}
          rightWidth={rightWidth}
          rightMax={rightMax}
          rightDefault={Math.round(winWidth * 0.28)}
          onRightWidthChange={resizeRight}
          onOpenRight={openRight}
          onOpenHistory={openChatCatalog}
          onOpenSource={setSelectedId}
          onChatProjectsChanged={refreshChatProjects}
          onImportWebUrl={importByUrl}
          onOpenSettings={openModels}
          onReviewNote={reviewNote}
          onStatusChange={setHubStatus}
          onChanged={loadSources}
        />
        </div>
      ))}
      {!selectedId && (
        <HomeView
          locale={locale}
          sources={allSources}
          newLibrary={emptyLibrary}
          onGuide={() => void startGuide()}
          collections={collections}
          hubStatus={hubStatus}
          hasDesktopBridge={Boolean(desktopBridge)}
          importUrl={importUrl}
          setImportUrl={setImportUrl}
          webImportMode={webImportMode}
          setWebImportMode={setWebImportMode}
          importingUrl={importingUrl}
          importError={importError}
          onImportUrl={url => void importByUrl(url)}
          onPickFile={() => void pickNativeFile()}
          onNewNote={() => void newNote()}
          onOpenImportModal={() => { setShowImport(true); setImportError(''); }}
          onOpenSettings={(tab = 'model') => { setSettingsTab(tab); setShowSettings(true); }}
          onSelectSource={openFromHome}
          onUpdateSource={updateSourceMeta}
          onCreateCollection={createCollection}
          onAddToCollection={setAddingToCollection}
        />
      )}
    </div>

    <Presence show={showImport}>{showImport && (
      <div
        className="modal-backdrop"
        onPointerDown={e => { importBackdropDownRef.current = e.target === e.currentTarget; }}
        onClick={e => {
          if (importBackdropDownRef.current && e.target === e.currentTarget) setShowImport(false);
          importBackdropDownRef.current = false;
        }}
      >
        <section data-liquid-glass="modal" className="modal-card glass-modal stack" onClick={e => e.stopPropagation()} role="dialog" aria-label={L(locale, '导入资料', 'Import Source')}>
          <div className="section-head">
            <h2>{L(locale, '导入资料', 'Import Source')}</h2>
            <button className="icon-btn sm" onClick={() => setShowImport(false)} aria-label={L(locale, '关闭', 'Close')}><X size={16} /></button>
          </div>
          <form className="stack" onSubmit={e => { e.preventDefault(); void importByUrl(importUrl); }}>
            <label htmlFor="imp-url" className="field-title"><Link2 size={13} /> {L(locale, '网页链接', 'Web URL')}</label>
            <div className="inline-form">
              <input
                id="imp-url"
                type="url"
                placeholder="https://..."
                value={importUrl}
                disabled={importingUrl}
                onChange={e => setImportUrl(e.target.value)}
              />
              <button className="primary" disabled={importingUrl || !importUrl.trim()}>
                {importingUrl
                  ? L(locale, '处理中…', 'Loading…')
                  : webImportMode === 'link'
                    ? L(locale, '收录链接', 'Add Link')
                    : L(locale, '存到本地', 'Save Local')}
              </button>
            </div>
            <div className="import-mode-opts">
              {desktopBridge && (
                <button
                  type="button"
                  className={`import-mode-card${webImportMode === 'link' ? ' active' : ''}`}
                  title={L(locale, '不占本地空间，支持多章节跳转与实时划词问答', 'Zero local storage, chapters & live highlights')}
                  onClick={() => setWebImportMode('link')}
                >
                  <strong><Globe size={13} /> {L(locale, '在线直读', 'Live View')}</strong>
                </button>
              )}
              <button
                type="button"
                className={`import-mode-card${webImportMode === 'archive' ? ' active' : ''}`}
                title={L(locale, '抓取正文为本地 Markdown，支持离线阅读与全文搜索', 'Save Markdown locally for offline reading & search')}
                onClick={() => setWebImportMode('archive')}
              >
                <strong><FileText size={13} /> {L(locale, '离线归档', 'Save Offline')}</strong>
              </button>
            </div>
            {webImportMode === 'archive' && (
              <label className="web-cache-check muted">
                <input type="checkbox" checked={cacheWebImages} onChange={e => setCacheWebImages(e.target.checked)} />
                <span>{L(locale, '缓存网页图片到本地', 'Cache webpage images locally')}</span>
              </label>
            )}
          </form>
          {desktopBridge ? (
            <button type="button" className="import-file" onClick={() => void pickNativeFile()}><FolderOpen size={16} /> {L(locale, "打开文件", "Open file")}</button>
          ) : (
            <label className="upload-btn">
              <Upload size={15} strokeWidth={1.8} /> {L(locale, '打开文件', 'Open file')}
              <input type="file" accept=".pdf,.md,.markdown,.txt" hidden onChange={e => void importByFile(e)} />
            </label>
          )}
          {importError && <p className="error">{importError}</p>}
        </section>
      </div>
    )}</Presence>

    {addingToCollection && <CollectionPicker locale={locale} collection={addingToCollection} sources={allSources}
      close={() => setAddingToCollection(undefined)} move={async ids => {
        await api('/v1/collections/sources', token, { ids, collection: addingToCollection }, 'PUT');
        await loadSources();
      }} />}
    {catalog && <ChatCatalog locale={locale} projects={chatProjects} error={chatProjectsError}
      activeSourceId={catalog.sourceId} activeSessionId={catalog.sessionId} aiEnabled={hubStatus.aiEnabled}
      onClose={() => setCatalog(undefined)} onOpen={openSourceInChat}
      onRename={renameChatTitle} onSuggest={suggestChatTitle} onDelete={removeCatalogSession} />}
    {showZotero && <ZoteroLibrary locale={locale} load={loadZotero} close={()=>setShowZotero(false)} open={async (path, title)=>{
      const { source } = await api<{ source: Source }>('/v1/local/pdf', token, { path, title: title.slice(0,400), origin: 'zotero' });
      await loadSources();
      setSelectedId(source.id);
    }}/>}
    <Presence show={showSettings}>{showSettings && (
      <Suspense fallback={null}><SettingsModal
        signingIn={showSignIn}
        onSignIn={()=>setShowSignIn(true)}
        onGuide={() => void startGuide()}
        translateSelection={translateSelection}
        quitOnClose={desktopBridge?.setQuitOnClose && import.meta.env.MODE !== 'preview' ? quitOnClose : undefined}
        setQuitOnClose={setQuitOnClose}
        setTranslateSelection={value => {
          setTranslateSelection(value);
          localStorage.setItem('pellucid-translate-selection', value ? '1' : '0');
        }}
        autoSourceTitle={autoSourceTitle}
        setAutoSourceTitle={value => {
          setAutoSourceTitle(value);
          localStorage.setItem('pellucid-auto-pdf-title', value ? '1' : '0');
        }}
        token={token}
        tokenInput={tokenInput}
        setTokenInput={setTokenInput}
        authError={authError}
        status={{...hubStatus,cloudConfigured:cloudAvailable}}
        locale={locale}
        setLocale={setLocale}
        theme={theme}
        setTheme={setTheme}
        palette={palette}
        setPalette={setPalette}
        glassAlpha={glass.alpha}
        setGlassAlpha={glass.setAlpha}
        glassBlur={glass.blur}
        setGlassBlur={glass.setBlur}
        onResetGlass={glass.reset}
        toolbarGlassAlpha={toolbarGlass.alpha}
        setToolbarGlassAlpha={toolbarGlass.setAlpha}
        toolbarGlassBlur={toolbarGlass.blur}
        setToolbarGlassBlur={toolbarGlass.setBlur}
        onResetToolbarGlass={toolbarGlass.reset}
        fontEn={fontEn}
        setFontEn={setFontEn}
        fontZh={fontZh}
        setFontZh={setFontZh}
        noteFont={noteFont}
        setNoteFont={setNoteFont}
        uiFontSize={uiFontSize}
        setUiFontSize={setUiFontSize}
        onResetFontSize={() => setUiFontSize(14)}
        hasDesktopBridge={Boolean(desktopBridge)}
        initialTab={typeof settingsTab==='string' ? settingsTab : 'storage'}
        reviewNote={typeof settingsTab==='object' ? settingsTab.reviewNote : undefined}
        onCopyToken={desktopBridge?.copyToken}
        onPickDirectory={desktopBridge?.pickDirectory}
        onReconnect={v => connect(desktopBridge ? token : v, true)}
        onStatusChange={setHubStatus}
        onClose={() => setShowSettings(false)}
        apiFetch={api}
      /></Suspense>
    )}</Presence>
    {purge && <Suspense fallback={null}>
      <DeleteDialog locale={locale} danger pending={purging} disabled={purging} icon={<Trash2 size={22}/>}
        title={'id' in purge ? L(locale,'彻底删除这份资料？','Permanently delete this item?') :
          L(locale,`清空回收站中的全部 ${purge.count} 项？`,`Permanently delete all ${purge.count} items in Trash?`)}
        description={('id' in purge ? '“'+purge.title+'” ' : '')+L(locale,
          '资料及其笔记、批注和问答将永久删除，无法撤销。已同步的资料也会从云端和其他同步设备删除。外部原文件会保留。',
          'This permanently removes the selected items, notes, annotations and conversations. Synced items will also be deleted from the cloud and other syncing devices. External originals are kept.')}
        cancel={()=>setPurge(undefined)} action={{label:L(locale,'彻底删除','Delete permanently'),run:()=>void confirmPurge()}}/>
    </Suspense>}
    {showSignIn && <Suspense fallback={null}>
      <SignInDialog token={token} api={api} locale={locale} close={()=>setShowSignIn(false)} openAccount={()=>openAccount(true)}/>
    </Suspense>}
    <ExtensionApproval locale={locale} />
    <LiquidGlassFilters />
    <TooltipLayer />
  </div>;
}

createRoot(document.getElementById('root')!).render(<App />);
