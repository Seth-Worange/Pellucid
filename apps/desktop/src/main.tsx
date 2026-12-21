import { PaneGrip, startPaneDrag, usePaneLayout } from './PaneLayout.tsx';
import { LIBRARY_SOURCE, useLibraryDrop } from './library-drop.ts';
import { useReadingSplit } from './ReadingSplit.tsx';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { createChatPreview } from '../../../shared/chat-preview.ts';
import { sceneSource } from '../../../shared/chat-recovery.ts';
import { buildTextIndex, createReaderLocator, locateFuzzyTextInRoot, locateInReader, makeAnchor } from '../../../shared/text-anchor.ts';
import { ChatPassages, confirmChatAnnotationRemoval, saveChatAnnotation } from '../../../shared/chat-passage.tsx';
import { cleanGeneratedNote, cleanNoteReferences, defaultOmissions } from '../../../shared/note-sections.ts';
import { NoteSources } from '../../../shared/NoteSources.tsx';
import { NoteUpdateView } from '../../../shared/NoteUpdateView.tsx';
import '../../../shared/note-diff.css';
import { refineChatExcerpt, acceptNoteUpdate, generateReadingNote } from '../../../shared/reading-note-client.ts';
import { lazy, memo, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { preparePaneMotion } from './pane-motion.ts';
import type { ChangeEvent, CSSProperties, FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeftRight, ArrowUpDown, ArrowUpRight, Bookmark, BookOpen, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code2, Columns2, Columns3, Crop, ExternalLink, Eye,
  FileText, Folder, FolderPlus, Globe, Highlighter, History, Inbox, LayoutPanelLeft, Link2, ListTree, Maximize2, MessageSquare, Minus, PanelLeft, PanelRight,
  Ellipsis, FolderOpen, Pencil, PenLine, Plus, RefreshCw, RotateCcw, Save, Search, Settings2, Sigma, Star, Trash2, Upload, X,
} from 'lucide-react';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { isStandaloneNote, CLI_DEFAULT_MODEL_LABELS, DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, chatVersion, WEB_LIVE_ARCHIVE, imageAttachmentAnchor, insightMarkdown, isCliProtocol, reasoningProfile } from '../../../shared/protocol.ts';
import { createAnnotationEdits, type AnnotationEdits } from '../../../shared/annotation-edits.ts';
import { appendNoteText, createNoteEditor, insertNoteImage } from '../../../shared/note-editor.ts';
import { useNoteAccess } from '../../../shared/NoteAccess.tsx';
import type {
  Anchor, Annotation, AnswerEvent, CardEvidence, CardProvenance, ChatProject, Citation, ContextPreview, HighlightColor, HubStatus,
  NoteSaveResult, NotionExportResult, NotionExportTarget, PdfIndexStatus, Question, Reading, ReadingOrganizer, ReasoningEffort, SearchHit, Source, SourceSummary, SynthesizeEvent, Turn,
} from '../../../shared/protocol.ts';
import { ChatPanel, SavedInsightCard, type QueuedQuestion } from './ChatPanel.tsx';
import { ChatCatalog, type ChatTitleTarget } from './ChatCatalog.tsx';
import { CollectionPicker } from './CollectionPicker.tsx';
import { CopyLinkButton, TitleMenu } from './CopyLinkButton.tsx';
import { FloatingToolbar, type FloatingToolbarState } from './FloatingToolbar.tsx';
import { ExtensionApproval } from './ExtensionSetup.tsx';
import { HomeView } from './HomeView.tsx';
import { NoteActions } from './NoteActions.tsx';
import { UpdateButton, useUpdateGuard } from './Updates.tsx';
import { TitleAccount } from './TitleAccount.tsx';
import { updateTitleAccount } from './account-profile.ts';
import type { CloudStatus } from '../../../shared/cloud-sync.ts';
import { SourceActivity } from './SourceActivity.tsx';
import { ZoteroLibrary } from './ZoteroLibrary.tsx';
import type { ZoteroCatalog } from '../../../shared/protocol.ts';
import { DocumentMarkdown, MathBlock, RichText } from './MarkdownView.tsx';
import { AssetImage } from './AssetImage.tsx';
import type { PdfCiteFlash } from './PdfViewer.tsx';
import type { ColorPalette } from './SettingsModal.tsx';
import { NotionPublishDialog } from './NotionPublishDialog.tsx';
import { TooltipLayer } from '../../../shared/TooltipLayer.tsx';
import { LiquidGlassFilters } from '../../../shared/LiquidGlassFilters.tsx';
import { Presence } from '../../../shared/motion.tsx';
import { lastSavedPageVersion, WebLiveViewer, type LivePageSnapshot, type WebLiveViewerHandle } from './WebLiveViewer.tsx';
import { RegionCaptureOverlay, type CaptureViewportRect } from './RegionCaptureOverlay.tsx';
import {
  PELLUCID_IMAGE_MIME,
  blobToUploadableDataUrl,
  isInternalDragActive,
  remoteUrlToDataUrl,
  setInternalDragActive,
  setWebviewImageDrag,
  uploadImageAsset,
  type DraggedImagePayload,
} from './imageUtils.ts';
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
const LiveNoteEditor = lazy(() => import('./LiveNoteEditor.tsx'));
const SettingsModal = lazy(loadSettings);
const loadSignIn = () => import('./CloudSettings.tsx').then(m=>({default:m.SignInDialog}));
const SignInDialog = lazy(loadSignIn);
const warmAccount = (signedIn:boolean) => { if (signedIn) warmSettings(); else void loadSignIn().catch(()=>{}); };
const ReadingGuide = lazy(() => import('./ReadingGuide.tsx'));
const warmSettings = () => { void loadSettings().catch(() => {}); };
const PdfViewer = lazy(() => import('./PdfViewer.tsx').then(m => ({ default: m.PdfViewer })));

type Section = 'annotations' | 'questions' | 'note';
type OpenSection = { section: Section; seq: number; conversation?: { id?: string } };
type ChatRemoval = { sourceId: string; sessionId?: string; reading: Reading };
type ChatComposerDraft = { question: string; selection?: Anchor; queue: QueuedQuestion[] };
type LayoutPreset = 'classic' | 'swapped' | 'focus' | 'zen';
type FilterKind = 'notes' | 'all' | 'pinned' | 'active' | 'unfiled' | 'trash';
type SourceSort = 'recent' | 'activity' | 'title';
type ThemeMode = 'system' | 'light' | 'dark';

const MIN_LIBRARY_WIDTH = 152;
const MIN_INSPECTOR_WIDTH = 224;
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

interface DesktopBridge {
  saveNoteFile?: (format: 'md' | 'pdf', title: string, body: string, english: boolean) => Promise<string | null>;
  platform?: string;
  copyToken: () => Promise<boolean>;
  copyImage?: (dataUrl: string) => Promise<boolean>;
  captureRect?: (rect: CaptureViewportRect) => Promise<string | null>;
  openExternal?: (url: string) => Promise<boolean>;
  pickFile: () => Promise<string | null>;
  pickDirectory: (title?: string) => Promise<string | null>;
  setTheme: (mode: ThemeMode) => Promise<void>;
}

const desktopBridge = (window as unknown as { pellucidDesktop?: DesktopBridge }).pellucidDesktop;
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, note: 2 };
const COLOR_NAMES: Record<HighlightColor, [string, string]> = {
  amber: ['琥珀黄', 'Amber'],
  sage: ['苔藓绿', 'Sage'],
  sky: ['晴空蓝', 'Sky'],
  rose: ['珊瑚红', 'Rose'],
};
async function hubRequest(path: string, token: string, init: RequestInit = {}, acceptConflict = false) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (!res.ok && !(acceptConflict && res.status === 409)) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.message || `服务返回 HTTP ${res.status}`, {cause:err?.signInError ?? err?.profileError});
  }
  return res;
}

async function api<T>(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const res = await hubRequest(path, token, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return res.json();
}

async function consumeSSE<T>(response: Response, onEvent: (event: T) => void | false) {
  if (!response.body) throw new Error('模型响应无法读取');
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (onEvent(JSON.parse(value.data) as T) === false) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function tightRect(range: Range) {
  const list = Array.from(range.getClientRects()).filter(r => r.width >= 2 && r.height >= 2);
  if (!list.length) {
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }
  let left = Infinity; let top = Infinity; let right = -Infinity; let bottom = -Infinity;
  for (const r of list) {
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return { left, right, top, bottom };
}

function extractHeadings(markdown: string) {
  const items: Array<{ id: string; level: number; text: string }> = [];
  let inFence = false;
  markdown.split(/\r?\n/).forEach((line, index) => {
    if (line.trim().startsWith('```')) { inFence = !inFence; return; }
    if (inFence) return;
    const match = line.match(/^(#{1,3})\s+(.+)$/);
    if (match) items.push({ id: `h-${index}`, level: match[1]!.length, text: match[2]!.trim() });
  });
  return items;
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


function NoteNameInput({ value, locale, save, close }: {
  value: string; locale: Locale; save: (title: string) => Promise<void>; close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const initial = useRef(value).current;
  const [error, setError] = useState('');
  useUpdateGuard(() => true);
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  async function finish(cancel = false) {
    const field = input.current;
    if (!field || done.current) return;
    done.current = true;
    const name = field.value.trim();
    if (!cancel && name && name !== initial) {
      field.readOnly = true;
      try { await save(name); }
      catch (err) {
        field.readOnly = false;
        done.current = false;
        setError(err instanceof Error ? err.message : String(err));
        field.focus();
        return;
      }
    }
    close();
  }
  return <input ref={input} className="note-name-input" maxLength={400} defaultValue={initial}
    aria-label={L(locale, '笔记标题', 'Note title')} aria-invalid={!!error} title={error || undefined}
    onDragStart={e => e.stopPropagation()} onBlur={() => void finish()} onKeyDown={e => {
      e.stopPropagation();
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); void finish(e.key === 'Escape'); }
    }} />;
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
  const [uiFontSize, setUiFontSize] = useState(() => Number(localStorage.getItem('pellucid-ui-font-size')) || 14);

  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [allSources, setAllSources] = useState<SourceSummary[]>([]);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<FilterKind>('all');
  const [collectionFilter, setCollectionFilter] = useState<string>('all');
  const [showSourceInfo, setShowSourceInfo] = useState(false);
  const [sourceSort, setSourceSort] = useState<SourceSort>(() => (localStorage.getItem('pellucid-source-sort') as SourceSort) || 'recent');
  const [customCollections, setCustomCollections] = useState<string[]>([]);
  const [cloudAvailable,setCloudAvailable] = useState(false);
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

  useEffect(() => {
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
    document.documentElement.style.setProperty('--ui-font-en', enMap[fontEn] || enMap.system!);
    document.documentElement.style.setProperty('--ui-font-zh', zhMap[fontZh] || zhMap.yahei!);
    document.documentElement.style.setProperty('--ui-font-size', `${uiFontSize}px`);
    localStorage.setItem('pellucid-font-en', fontEn);
    localStorage.setItem('pellucid-font-zh', fontZh);
    localStorage.setItem('pellucid-ui-font-size', String(uiFontSize));
  }, [fontEn, fontZh, uiFontSize]);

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
    if (token) void connect(token);
  }, [connect, token]);

  const [trashedSources, setTrashedSources] = useState<SourceSummary[]>([]);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [confirmPurgeId, setConfirmPurgeId] = useState<string | null>(null);
  const [confirmDissolveCol, setConfirmDissolveCol] = useState<string | null>(null);
  const [undoTrash, setUndoTrash] = useState<{ id: string; title: string } | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
  }, []);

  const loadSourcesSeqRef = useRef(0);
  const loadSources = useCallback(async () => {
    if (!connected || !token) return;
    const seq = ++loadSourcesSeqRef.current;
    const qs = query.trim() ? '&' + new URLSearchParams({ q: query.trim() }).toString() : '';
    const [data, allData, trashData, hitData] = await Promise.all([
      api<{ sources: SourceSummary[]; collections?: string[] }>(`/v1/sources?full=1${qs}`, token),
      (qs ? api<{ sources: SourceSummary[]; collections?: string[] }>('/v1/sources?full=1', token) : Promise.resolve(null)),
      api<{ sources: SourceSummary[] }>('/v1/trash', token).catch(() => ({ sources: [] })),
      query.trim() ? api<{ hits: SearchHit[] }>(`/v1/search?q=${encodeURIComponent(query.trim())}`, token) : Promise.resolve({ hits: [] }),
    ]);
    if (seq !== loadSourcesSeqRef.current) return;
    setSources(data.sources);
    setAllSources(allData ? allData.sources : data.sources);
    setCustomCollections((allData ?? data).collections ?? []);
    setTrashedSources(trashData.sources);
    setSearchHits(hitData.hits);
    if (!initializedTabs.current) {
      initializedTabs.current = true;
      const available = new Set((allData?.sources ?? data.sources).map(source => source.id));
      setOpenTabs(items => items.filter(id => available.has(id)));
      setNoteTabs(items => new Set([...items].filter(id => available.has(id))));
      selectId(current => (current && available.has(current) ? current : null));
    }
  }, [connected, query, token]);

  useEffect(() => {
    if (!query.trim()) { void loadSources(); return; }
    const timer = window.setTimeout(() => { void loadSources(); }, 100);
    return () => clearTimeout(timer);
  }, [loadSources, query]);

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
  const emptyLibrary = initializedTabs.current && !allSources.length && !trashedSources.length;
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
      const target = allSources.find(s => s.id === id);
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

  async function purgeTrashedSource(id: string) {
    setLibraryError('');
    try {
      await api(`/v1/trash/${id}`, token, undefined, 'DELETE');
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '彻底删除失败', 'Failed to permanently delete item'));
    }
  }

  async function emptyTrash() {
    setLibraryError('');
    try {
      await api('/v1/trash', token, undefined, 'DELETE');
      setConfirmEmptyTrash(false);
      await loadSources();
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : L(locale, '清空回收站失败', 'Failed to empty trash'));
    }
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
      if (request === chatProjectsRequest.current) { setChatProjects(projects); setChatProjectsError(''); }
    } catch (error) {
      if (request === chatProjectsRequest.current) setChatProjectsError(error instanceof Error ? error.message : L(locale, '无法读取历史会话', 'Could not load conversations'));
    }
  }, [locale, token]);

  useEffect(() => {
    if (connected) void refreshChatProjects();
  }, [connected, refreshChatProjects]);

  const cloudReceived = useRef(0);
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
    let sequence=0;
    const check = async (event?:Event) => {
      if (document.hidden) return;
      const request=++sequence;
      const wake=event?.type==='focus' || event?.type==='online';
      const state = await (wake ? api<CloudStatus>('/v1/cloud/action',token,{op:'wake'})
        : api<CloudStatus>('/v1/cloud/status',token)).catch(() => null);
      if (!state || closed || request!==sequence) return;
      updateTitleAccount(state);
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
      updateTitleAccount();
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
  async function newNote() {
    if (creatingNote) return;
    setCreatingNote(true);
    setLibraryError('');
    try {
      const { source } = await api<{ source: Source }>('/v1/notes', token, { title: L(locale, '未命名笔记', 'Untitled note') });
      setQuery('');
      selectLibraryView('notes');
      await loadSources();
      selectLibrarySource(source.id, true);
    } catch (err) {
      setLibraryError(err instanceof Error ? err.message : String(err));
    } finally { setCreatingNote(false); }
  }

  function selectLibrarySource(id: string, note = kindFilter === 'notes') {
    toggleNote(id, note);
    setSelectedId(id);
    setShowSourceInfo(true);
  }

  const inLibraryView = useCallback((item: SourceSummary) => {
    const col = (item.collection || '').trim();
    if (collectionFilter !== 'all') return col === collectionFilter;
    if (kindFilter === 'notes') return !!item.noteTitle || isStandaloneNote(item);
    if (kindFilter === 'pinned' && !item.pinned) return false;
    if (kindFilter === 'active' && item.annotationCount === 0 && (item.turnCount ?? 0) === 0) return false;
    if (kindFilter === 'unfiled' && col !== '') return false;
    return true;
  }, [collectionFilter, kindFilter]);
  const displayedSources = useMemo(() => {
    const list = sources.filter(inLibraryView);
    list.sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      if (sourceSort === 'activity') {
        const sa = a.annotationCount * 2 + (a.turnCount ?? 0) * 2 + a.insightCount;
        const sb = b.annotationCount * 2 + (b.turnCount ?? 0) * 2 + b.insightCount;
        if (sa !== sb) return sb - sa;
      } else if (sourceSort === 'title') {
        const name = (item: SourceSummary) => kindFilter === 'notes' && !isStandaloneNote(item) ? item.noteTitle || item.title : item.title;
        return name(a).localeCompare(name(b), locale === 'en' ? 'en' : 'zh-Hans-CN');
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return list;
  }, [inLibraryView, kindFilter, locale, sourceSort, sources]);

  const visibleHits = useMemo(() => {
    if (!query.trim() || !searchHits.length) return [];
    if (collectionFilter === 'all' && kindFilter === 'all') return searchHits;
    const ids = new Set(allSources.filter(inLibraryView).map(item => item.id));
    return searchHits.filter(hit => ids.has(hit.sourceId) && (kindFilter !== 'notes' || hit.hitKind === 'note'));
  }, [query, searchHits, collectionFilter, kindFilter, allSources, inLibraryView]);
  const trashQuery = query.trim().toLowerCase();
  const visibleTrash = trashQuery ? trashedSources.filter(item =>
    item.title.toLowerCase().includes(trashQuery) || item.url.toLowerCase().includes(trashQuery)) : trashedSources;
  const statusSource = showSourceInfo && kindFilter !== 'trash' ? allSources.find(item => item.id === selectedId) : undefined;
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

  const sourcesById = useMemo(() => new Map(allSources.map(item => [item.id, item])), [allSources]);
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
              const label = (noteTabs.has(id) && !isStandaloneNote(source) ? source?.noteTitle : undefined) ?? source?.title ?? projectsById.get(id)?.sourceTitle ?? L(locale, '正在加载', 'Loading');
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
                    onChange={e => { setShowSourceInfo(false); setQuery(e.target.value); }} />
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
                className={`lib-nav-row${collectionFilter === 'all' && kindFilter === 'active' ? ' active' : ''}`}
                aria-current={collectionFilter === 'all' && kindFilter === 'active' ? 'true' : undefined}
                onClick={() => selectLibraryView('active')}
              >
                <Highlighter size={14} strokeWidth={1.7} />
                <span className="lib-nav-label">{t(locale, 'filter.active')}</span>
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
                onClick={() => { selectLibraryView('trash'); setConfirmEmptyTrash(false); }}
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
                        onClick={() => {
                          if (!confirmEmptyTrash) {
                            setConfirmEmptyTrash(true);
                            window.setTimeout(() => setConfirmEmptyTrash(false), 3000);
                          } else {
                            void emptyTrash();
                          }
                        }}
                      >
                        <Trash2 size={12} /> {confirmEmptyTrash ? L(locale, '确认清空？', 'Empty Now?') : L(locale, '清空回收站', 'Empty Trash')}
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
                              {confirmPurgeId === item.id ? (
                                <>
                                  <button
                                    type="button"
                                    className="chat-action-btn danger"
                                    onClick={() => { setConfirmPurgeId(null); void purgeTrashedSource(item.id); }}
                                  >
                                    {L(locale, '彻底删除', 'Delete')}
                                  </button>
                                  <button type="button" className="icon-btn xs" aria-label={L(locale, '取消', 'Cancel')} onClick={() => setConfirmPurgeId(null)}>
                                    <X size={11} />
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="icon-btn xs danger"
                                  title={L(locale, '彻底删除（不可恢复）', 'Delete permanently')}
                                  aria-label={L(locale, '彻底删除', 'Delete permanently')}
                                  onClick={() => setConfirmPurgeId(item.id)}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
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
          onSelectSource={id => selectLibrarySource(id, false)}
          onUpdateSource={(id, patch) => updateSourceMeta(id, patch)}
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
        uiFontSize={uiFontSize}
        setUiFontSize={setUiFontSize}
        onResetFontSize={() => setUiFontSize(14)}
        hasDesktopBridge={Boolean(desktopBridge)}
        initialTab={typeof settingsTab==='string' ? settingsTab : 'storage'}
        reviewNote={typeof settingsTab==='object' ? settingsTab.reviewNote : undefined}
        onCopyToken={desktopBridge ? () => desktopBridge.copyToken() : undefined}
        onPickDirectory={desktopBridge ? (title?: string) => desktopBridge.pickDirectory(title) : undefined}
        onReconnect={v => connect(desktopBridge ? token : v, true)}
        onStatusChange={setHubStatus}
        onClose={() => setShowSettings(false)}
        apiFetch={api}
      /></Suspense>
    )}</Presence>
    {showSignIn && <Suspense fallback={null}>
      <SignInDialog token={token} api={api} locale={locale} close={()=>setShowSignIn(false)} openAccount={()=>openAccount(true)}/>
    </Suspense>}
    <ExtensionApproval locale={locale} />
    <LiquidGlassFilters />
    <TooltipLayer />
  </div>;
}

const DocumentWorkspace = memo(function DocumentWorkspace({ guideId, endGuide, splitHeader, sideBySide, sourceId, noteTab, onToggleNote, libraryTitle, noteTitle, onRenameNote, fillStudio, showReader, autoSourceTitle, translateSelection, active, token, locale, hubStatus, chatProject, chatRemoval, openSectionHint, showRight, swapInspector, rightWidth, rightMax, rightDefault, onRightWidthChange, onOpenRight, onOpenHistory, onOpenSource, onChatProjectsChanged, onOpenSettings, onReviewNote, onStatusChange, onChanged, onImportWebUrl }: {
  onReviewNote: (id:string) => void;
  guideId?: number;
  endGuide: () => void;
  translateSelection: boolean;
  libraryTitle?: string;
  noteTitle?: string;
  onRenameNote: (id: string, title: string) => Promise<void>;
  fillStudio: boolean;
  splitHeader?: React.ReactNode;
  sideBySide?: boolean;
  showReader: boolean;
  autoSourceTitle: boolean;
  sourceId: string; active: boolean; token: string; locale: Locale; hubStatus: HubStatus;
  noteTab: boolean; onToggleNote: (id: string, show: boolean) => void;
  chatProject?: ChatProject; chatRemoval?: ChatRemoval; openSectionHint?: OpenSection;
  showRight: boolean; swapInspector: boolean; rightWidth: number; rightMax: number; rightDefault: number; onRightWidthChange: (w: number) => void;
  onOpenRight: () => void; onOpenHistory: (sourceId: string, id?: string) => void; onChatProjectsChanged: () => Promise<void>;
  onOpenSource: (id: string) => void;
  onOpenSettings: () => void; onStatusChange: (s: HubStatus) => void; onChanged: () => void; onImportWebUrl: (url: string) => void;
}) {
  const ai = hubStatus.aiEnabled;
  const noteDestination = hubStatus.noteDestination ?? (hubStatus.notionEnabled ? 'notion' : 'local');
  const [reading, setReading] = useState<Reading | null>(null);
  const [loadError, setLoadError] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [editBody, setEditBody] = useState('');
  const [archiveVersion, setArchiveVersion] = useState<string>();
  const [readerMode, setReaderMode] = useState<'read' | 'source'>('read');
  const [showOutline, setShowOutline] = useState(false);
  const [fontSize, setFontSize] = useState(() => Number(localStorage.getItem('pellucid-font-size')) || 15);

  const [showMdFind, setShowMdFind] = useState(false);
  const [mdFindQuery, setMdFindQuery] = useState('');
  const [mdMatchIdx, setMdMatchIdx] = useState(0);
  const mdFindInputRef = useRef<HTMLInputElement>(null);

  const [activeSection, selectSection] = useState<Section>(() => openSectionHint?.section ?? 'annotations');
  const section = isStandaloneNote(reading?.source) || (noteTab && activeSection === 'note') ? 'questions' : activeSection;
  // Delay rendering the conversation history until first use, then preserve its scroll and draft.
  const [chatOpened, setChatOpened] = useState(section === 'questions');
  const setSection = useCallback((next: Section) => {
    if (next === 'questions') setChatOpened(true);
    selectSection(next);
  }, []);
  useEffect(() => {
    if (openSectionHint) setSection(openSectionHint.section);
  }, [openSectionHint, setSection]);
  const [studySubTab, setStudySubTab] = useState<'highlights' | 'saved'>('highlights');
  const [savedFilter, setSavedFilter] = useState<'all' | 'cards' | 'answers'>('all');
  const [ephemeralMode, setEphemeralMode] = useState(false);
  const [ephemeralTurns, setEphemeralTurns] = useState<Reading['turns']>([]);
  const temporaryTurns = useRef(ephemeralTurns);
  temporaryTurns.current = ephemeralTurns;
  const [focusComposerSeq, setFocusComposerSeq] = useState(0);
  const [activeModel, setActiveModel] = useState(() => hubStatus.aiModel || '');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() => hubStatus.aiReasoningEffort ?? 'auto');

  useEffect(() => {
    if (hubStatus.aiModel) setActiveModel(hubStatus.aiModel);
  }, [hubStatus.aiModel]);

  useEffect(() => {
    if (hubStatus.aiReasoningEffort) setReasoningEffort(hubStatus.aiReasoningEffort);
  }, [hubStatus.aiReasoningEffort]);

  const handleSelectModel = (modelId: string) => {
    setActiveModel(modelId);
    if (desktopBridge) {
      void api<{ status: HubStatus }>('/v1/settings', token, { aiModel: modelId }, 'PUT')
        .then(res => onStatusChange(res.status))
        .catch(() => {});
    }
  };

  const handleChangeEffort = (effort: ReasoningEffort) => {
    setReasoningEffort(effort);
    if (desktopBridge) {
      void api<{ status: HubStatus }>('/v1/settings', token, { aiReasoningEffort: effort }, 'PUT')
        .then(res => onStatusChange(res.status))
        .catch(() => {});
    }
  };
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const excerptRequest = useRef<AbortController | null>(null);
  useEffect(() => () => excerptRequest.current?.abort(), [sourceId]);
  const [chatTarget, setChatTarget] = useState<Anchor>();
  const openAnnotation = useCallback((id: string) => {
    setToolbar(null);
    setWideDraft(false);
    onOpenRight();
    setSection('annotations');
    setStudySubTab('highlights');
    setFocusAnnotationId(id);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => document.getElementById('annotation-' + id)?.scrollIntoView({ block: 'center' }));
  }, [onOpenRight]);
  const [selection, setSelection] = useState<Anchor>();
  const [toolbar, setToolbar] = useState<FloatingToolbarState | null>(null);
  const [pdfLocate, setPdfLocate] = useState<{ page: number; seq: number }>();
  const [pdfCiteFlash, setPdfCiteFlash] = useState<PdfCiteFlash | null>(null);

  const [question, setQuestion] = useState('');
  const chatPreferenceKey = `pellucid-chat-session:${sourceId}`;
  const [chatSessionId, setChatSessionId] = useState(() => localStorage.getItem(chatPreferenceKey) ?? undefined);
  const chatDrafts = useRef(new Map<string | undefined, ChatComposerDraft>());
  const temporaryDraft = useRef<ChatComposerDraft>(undefined);
  const chatNavigation = useRef<OpenSection>(undefined);
  const lastChatRemoval = useRef<ChatRemoval>(undefined);
  const [omittedSections, setOmittedSections] = useState<Set<string>>(new Set());
  const noteGeneration = useRef<AbortController | null>(null);
  const autoAttempt = useRef('');
  useEffect(() => () => noteGeneration.current?.abort(), []);
  const [organizer, setOrganizer] = useState<ReadingOrganizer>();
  const [materialsExpanded, setMaterialsExpanded] = useState(false);
  const [reviewingProposal, setReviewingProposal] = useState(false);
  const [renamingNote, setRenamingNote] = useState(false);
  const draftEditor = useRef<HTMLDivElement>(null);
  const [adoptingProposal, setAdoptingProposal] = useState(false);
  const [wideDraft, setWideDraft] = useState(false);
  const [purpose, setPurpose] = useState('');
  function saveNotePreferences(patch: { autoPrepare: boolean }) {
    void perform(async () => setOrganizer(await api<ReadingOrganizer>(path + '/organizer/preferences', token, patch, 'PUT')));
  }
  const [distillCard, setDistillCard] = useState<{ text: string; provenance: CardProvenance }>();
  const [distillPartial, setDistillPartial] = useState<string>();
  const [showNotionPublish, setShowNotionPublish] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [replacingTurnId, setReplacingTurnId] = useState<string>();
  const [streamStatus, setStreamStatus] = useState('');
  const [streamSteps, setStreamSteps] = useState<string[]>([]);
  const [pendingQuestion, setPendingQuestion] = useState<string>();
  const [pendingSelection, setPendingSelection] = useState<Anchor>();
  const [chatPreview] = useState(createChatPreview);
  const [queuedQuestions, setQueuedQuestions] = useState<QueuedQuestion[]>([]);
  const queuedRef = useRef<QueuedQuestion[]>([]);
  const composerRef = useRef({ question, selection });
  composerRef.current = { question, selection };
  function updateQueue(update: (items: QueuedQuestion[]) => QueuedQuestion[]) {
    queuedRef.current = update(queuedRef.current);
    setQueuedQuestions(queuedRef.current);
  }
  const citationCleanup = useRef<() => void>(undefined);
  const [buildingCandidate, setBuildingCandidate] = useState(false);
  const [noteProgress, setNoteProgress] = useState('');
  const [pdfIndex, setPdfIndex] = useState<PdfIndexStatus | null>(null);
  const [evidence, setEvidence] = useState<Citation>();
  const [chatError, setChatError] = useState<{ message: string; retryItem?: QueuedQuestion } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busyCountRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const chatBusy = busy || streaming || distillPartial !== undefined;

  const articleRef = useRef<HTMLElement>(null);
  const archiveSelectionStarted = useRef(false);
  const webLiveRef = useRef<WebLiveViewerHandle>(null);
  const pendingWebLocateRef = useRef<{ anchor?: Anchor; text?: string } | null>(null);
  const [webViewMode, setWebViewMode] = useState<'live' | 'archive'>('archive');
  const [webLiveUrl, setWebLiveUrl] = useState<string>('');
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [mdCaptureMode, setMdCaptureMode] = useState(false);
  const pendingStream = useRef<AbortController | null>(null);
  const path = `/v1/sources/${sourceId}`;

  const attachImageToChat = useCallback(async (
    payload: DraggedImagePayload & { file?: File; label?: string; pageUrl?: string },
  ) => {
    try {
      setError('');
      let asset = payload.asset;
      if (!asset) {
        const src = payload.dataUrl || payload.src;
        let dataUrl: string | undefined;
        if (payload.file) {
          dataUrl = await blobToUploadableDataUrl(payload.file);
        } else if (src) {
          dataUrl = await remoteUrlToDataUrl(src, token, payload.referer || reading?.source.url);
        }
        if (!dataUrl) throw new Error(L(locale, '未能读取图片内容', 'Could not read image'));
        asset = await uploadImageAsset(dataUrl, token);
      }
      const cleanLabel = (payload.label || payload.alt || '').trim();
      setSelection(imageAttachmentAnchor(asset, cleanLabel || L(locale, '图片', 'Image'), payload.pageUrl));
      onOpenRight();
      setSection('questions');
      setFocusComposerSeq(n => n + 1);
      setNotice(L(locale, '已附带图片到对话框', 'Image attached to chat'));
    } catch (err) {
      setError(err instanceof Error ? err.message : L(locale, '图片附带失败', 'Failed to attach image'));
    }
  }, [locale, onOpenRight, reading?.source.url, token]);

  const handleCaptureViewportRect = useCallback((rect: CaptureViewportRect, pageUrl?: string) => {
    if (!desktopBridge?.captureRect) return;
    void desktopBridge.captureRect(rect).then(dataUrl => {
      if (!dataUrl) {
        setError(L(locale, '区域截图失败，请重试', 'Region capture failed, please try again'));
        return;
      }
      void attachImageToChat({
        dataUrl,
        label: pageUrl
          ? L(locale, '网页区域截图', 'Web region snapshot')
          : L(locale, '文档区域截图', 'Document region snapshot'),
        pageUrl,
      });
    });
  }, [attachImageToChat, locale]);
  const annotationEdits = useMemo(() => createAnnotationEdits(), [sourceId]);
  const noteSourceId = sourceId;
  const noteEditor = useMemo(() => createNoteEditor(noteSourceId, localStorage, async draft => {
    const res = await hubRequest(`${path}/note`, token, { method: 'PUT', body: JSON.stringify(draft) }, true);
    const result = await res.json() as NoteSaveResult;
    if (result.saved) notifyLibraryChanged();
    return result;
  }), [noteSourceId, path, token]);
  const noteView = useSyncExternalStore(noteEditor.subscribe, noteEditor.getSnapshot);
  useUpdateGuard(() => {
    const unsent = (draft?: ChatComposerDraft) => !!(draft?.question.trim() || draft?.queue.length || draft?.selection?.imageAsset);
    return chatBusy || buildingCandidate || savingSnapshot || adoptingProposal || showNotionPublish ||
      !!pendingStream.current || unsent(saveChatComposer()) || (!ephemeralMode && unsent(temporaryDraft.current)) ||
      [...chatDrafts.current].some(([id, draft]) => (ephemeralMode || id !== chatSessionId) && unsent(draft)) ||
      (readerMode === 'source' && editBody !== markdown) || annotationEdits.hasPending() ||
      ['editing', 'saving', 'failed', 'conflict'].includes(noteEditor.getSnapshot().status);
  });
  const standalone = isStandaloneNote(reading?.source);
  const centerNote = standalone || noteTab;
  const note = noteView.body;
  const noteAccess=useNoteAccess({editor:noteEditor,api,path,token,en:locale==='en',
    onReview:desktopBridge ? ()=>onReviewNote(sourceId) : undefined,
    visible:!!reading && (centerNote ? showReader && (active || !!splitHeader) : active && showRight && section==='note')});
  const noteReady = noteView.status !== 'loading' && noteView.status !== 'unavailable';
  const canEditNote = noteReady && !noteAccess.readOnly;
  const canPublishDraft = !busy && noteReady && !noteView.conflict && !!note.trim();
  const proposal = organizer?.proposal;
  useLayoutEffect(() => {
    setOmittedSections(defaultOmissions(proposal?.changes));
  }, [proposal?.id]);
  const visibleProposal = reviewingProposal && !noteView.conflict ? proposal : undefined;

  useEffect(() => {
    if (centerNote) {
      setWideDraft(false);
      if (standalone || activeSection === 'note') setSection('questions');
    }
  }, [centerNote, standalone, activeSection, setSection]);

  const prepareNotion = useCallback(async () => {
    const revision = await noteEditor.publicationRevision();
    const { target } = await api<{ target: NotionExportTarget }>(`${path}/export/notion/target?revision=${revision}`, token);
    return { target, revision };
  }, [noteEditor, path, token]);

  async function publishNotion({ target, revision }: { target: NotionExportTarget; revision: number }) {
    if (await noteEditor.publicationRevision() !== revision) {
      throw new Error(L(locale, '笔记已经修改，请重新确认发布', 'Draft changed; please confirm again'));
    }
    return api<NotionExportResult>(`${path}/export/notion`, token, { revision, confirmation: target.confirmation });
  }

  function saveNoteAs(format: 'md' | 'pdf') {
    if (!canPublishDraft || !reading) return;
    const title = noteTitle || libraryTitle || reading.source.title;
    void perform(async () => {
      const body = noteEditor.getSnapshot().body;
      const revision = await noteEditor.publicationRevision();
      const save = async () => {
        if (desktopBridge?.saveNoteFile) return desktopBridge.saveNoteFile(format, title, body, locale === 'en');
        if (format === 'pdf') { window.print(); return null; }
        const res = await api<{ path: string }>(path + '/export', token, { revision, destination: 'local' });
        return res.path;
      };
      const file = format === 'pdf' ? await (await import('./print-note.tsx')).printNote(title, body, locale, token, save) : await save();
      if (file) setNotice(L(locale, '已导出到 ' + file, 'Exported to ' + file));
    });
  }

  function publishDraft() {
    if (noteDestination === 'local') return saveNoteAs('md');
    if (noteDestination === 'notion') {
      setShowNotionPublish(true);
      return;
    }
    void perform(async () => {
      const revision = await noteEditor.publicationRevision();
      const res = await api<{ path: string }>(`${path}/export`, token, { revision, destination: noteDestination });
      setNotice(L(locale, `已导出到 ${res.path}`, `Exported to ${res.path}`));
    });
  }

  const publishLabel = {
    local: L(locale, '导出 Markdown', 'Export Markdown'),
    obsidian: L(locale, '导出到 Obsidian', 'Export to Obsidian'),
    typora: L(locale, '导出到 Typora', 'Export to Typora'),
    notion: L(locale, '同步到 Notion', 'Sync to Notion'),
  }[noteDestination];

  useEffect(() => noteEditor.activate(), [noteEditor]);
  useEffect(() => {
    if (reading) noteEditor.load({ body: reading.note ?? '', revision: reading.noteRevision });
  }, [noteEditor, reading?.note, reading?.noteRevision]);

  useEffect(() => {
    localStorage.setItem('pellucid-font-size', String(fontSize));
  }, [fontSize]);

  const loadReadingSeqRef = useRef(0);
  // Opening the note index should not depend on its source archive being readable.
  const deferArchive = useRef(noteTab);
  const load = useCallback(async () => {
    const seq = ++loadReadingSeqRef.current;
    const { reading: r } = await api<{ reading: Reading }>(path, token);
    const skip = deferArchive.current && r.source.kind !== 'pdf' && !isStandaloneNote(r.source);
    const md = skip || r.source.kind === 'pdf' || isStandaloneNote(r.source) ? '' :
      (await api<{ markdown: string }>(`${path}/archive?version=${r.source.versionId}`, token)).markdown;
    if (seq !== loadReadingSeqRef.current) return;
    setReading(r);
    setChatSessionId(current => current && r.chatSessionIds?.includes(current) ? current : undefined);
    setMarkdown(md);
    setEditBody(md);
    setArchiveVersion(skip ? undefined : r.source.versionId);
    if (r.source.kind === 'web') {
      setWebLiveUrl(cur => cur || r.source.url);
      if (md === WEB_LIVE_ARCHIVE && desktopBridge) setWebViewMode('live');
    }
  }, [path, token]);

  useEffect(() => {
    setWebLiveUrl('');
    setWebViewMode('archive');
  }, [sourceId]);

  const openReading = useCallback(() => {
    setLoadError('');
    void load().catch(err => setLoadError(err instanceof Error ? err.message : String(err)));
  }, [load]);

  useEffect(() => {
    openReading();
    return () => { pendingStream.current?.abort(); };
  }, [openReading]);

  const syncReading = useEffectEvent(() => {
    if (!chatBusy && !buildingCandidate && !annotationEdits.hasPending() &&
        readerMode === 'read' && noteEditor.getSnapshot().status === 'saved') openReading();
  });
  useEffect(() => {
    const refresh = () => syncReading();
    window.addEventListener('pellucid-cloud-received',refresh);
    return () => window.removeEventListener('pellucid-cloud-received',refresh);
  },[]);

  useEffect(() => {
    if (!noteTab && deferArchive.current) {
      deferArchive.current = false;
      if (reading && !archiveVersion) openReading();
    }
  }, [noteTab, openReading, reading, archiveVersion]);

  useEffect(() => {
    if (!reading) return;
    let current = true;
    void api<ReadingOrganizer>(`${path}/organizer/basis`, token).then(value => {
      if (current) {
        setOrganizer(value);
        if (!organizer) setPurpose(value.purpose);
      }
    }).catch(err => { if (current) setError(err instanceof Error ? err.message : '整理素材加载失败'); });
    return () => { current = false; };
  }, [path, token, reading?.annotations, reading?.insights, reading?.noteRevision]);

  const isPdf = reading?.source.kind === 'pdf';
  const isWeb = reading?.source.kind === 'web';
  const isLinkOnlyWeb = isWeb && markdown === WEB_LIVE_ARCHIVE;
  const savedWebVersion = useMemo(() => reading && isLinkOnlyWeb ? lastSavedPageVersion(reading) : undefined, [reading, isLinkOnlyWeb]);
  const inLiveWeb = Boolean(isWeb && desktopBridge && webViewMode === 'live');
  const readingArticle = active && !centerNote && !!reading && !isPdf && !inLiveWeb && readerMode === 'read';

  useEffect(() => {
    if (!active) {
      setToolbar(null);
      setMdCaptureMode(false);
    }
    return () => citationCleanup.current?.();
  }, [active]);

  const archiveMouseUp = useEffectEvent(handleArticleMouseUp);
  useEffect(() => {
    if (!readingArticle) return;
    const finish = (event: MouseEvent) => {
      if (event.button !== 0 || !archiveSelectionStarted.current) return;
      archiveSelectionStarted.current = false;
      archiveMouseUp(event);
    };
    const cancel = () => { archiveSelectionStarted.current = false; };
    window.addEventListener('mouseup', finish, true);
    window.addEventListener('blur', cancel);
    return () => {
      cancel();
      window.removeEventListener('mouseup', finish, true);
      window.removeEventListener('blur', cancel);
    };
  }, [readingArticle]);

  // Ctrl+F for Markdown/Web reader
  useEffect(() => {
    if (!readingArticle) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowMdFind(true);
        requestAnimationFrame(() => mdFindInputRef.current?.focus());
      } else if (e.key === 'Escape' && showMdFind) {
        setShowMdFind(false);
        setMdFindQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readingArticle, showMdFind]);

  // Paint 4-color CSS Custom Highlights inside Markdown/Web reader
  useEffect(() => {
    if (!readingArticle || !articleRef.current || !reading?.annotations.length || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
    const root = articleRef.current;
    const sets = new Map<HighlightColor, Highlight>();
    for (const color of HIGHLIGHT_COLORS) {
      const set = new Highlight();
      CSS.highlights.set(`pellucid-${color}`, set);
      sets.set(color, set);
    }
    const locate = createReaderLocator(root);
    for (const ann of reading.annotations) {
      if (ann.anchor.chat) continue;
      const range = locate(ann.anchor);
      if (range) sets.get(ann.color || 'amber')?.add(range);
    }
    return () => {
      for (const [color, set] of sets) {
        const key = `pellucid-${color}`;
        if (CSS.highlights.get(key) === set) CSS.highlights.delete(key);
      }
    };
  }, [readingArticle, markdown, reading?.annotations]);

  const [mdMatches, setMdMatches] = useState<Range[]>([]);

  useEffect(() => {
    const q = mdFindQuery.trim().toLowerCase();
    if (!q || isPdf || inLiveWeb || !articleRef.current) {
      setMdMatches([]);
      return;
    }
    const { text, segments } = buildTextIndex(articleRef.current);
    const lower = text.toLowerCase();
    const ranges: Range[] = [];
    let from = 0;
    while (ranges.length < 200) {
      const pos = lower.indexOf(q, from);
      if (pos < 0) break;
      const end = pos + q.length;
      const first = segments.find(s => s.end > pos);
      const last = segments.find(s => s.end >= end);
      if (first && last) {
        const range = document.createRange();
        range.setStart(first.node, Math.max(0, pos - first.start));
        range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
        ranges.push(range);
      }
      from = end;
    }
    setMdMatches(ranges);
  }, [isPdf, inLiveWeb, mdFindQuery, markdown, readerMode]);

  useEffect(() => {
    setMdMatchIdx(0);
    if (mdMatches[0]) {
      mdMatches[0].startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [mdMatches]);

  useEffect(() => {
    if (!readingArticle || !showMdFind || !mdMatches.length || !('highlights' in CSS)) return;
    const all = new Highlight(...mdMatches);
    const current = new Highlight(mdMatches[mdMatchIdx] ?? mdMatches[0]!);
    CSS.highlights.set('pellucid-find', all);
    CSS.highlights.set('pellucid-find-active', current);
    return () => {
      if (CSS.highlights.get('pellucid-find') === all) CSS.highlights.delete('pellucid-find');
      if (CSS.highlights.get('pellucid-find-active') === current) CSS.highlights.delete('pellucid-find-active');
    };
  }, [readingArticle, showMdFind, mdMatches, mdMatchIdx]);

  useEffect(() => {
    if (!inLiveWeb || !pendingWebLocateRef.current || !webLiveRef.current) return;
    const queued = pendingWebLocateRef.current;
    pendingWebLocateRef.current = null;
    webLiveRef.current.locate(queued);
  }, [inLiveWeb, webLiveUrl]);

  const headings = useMemo(() => extractHeadings(markdown), [markdown]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    busyCountRef.current += 1;
    setBusy(true);
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed')); }
    finally {
      busyCountRef.current = Math.max(0, busyCountRef.current - 1);
      if (busyCountRef.current === 0) setBusy(false);
    }
  }

  async function runAnnotationAction(action: () => Promise<unknown>) {
    setError('');
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed')); }
  }

  function handleArticleMouseUp(event: MouseEvent) {
    if (!active || readerMode !== 'read' || mdCaptureMode || !articleRef.current || !reading) return;
    const sel = window.getSelection();
    const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    // 1. Clean click: hit-test existing Markdown highlights to open Edit/Delete Liquid Glass toolbar!
    if (!range || event.detail >= 2) {
      const { clientX, clientY } = event;
      const root = articleRef.current;
      const locate = createReaderLocator(root);
      for (const ann of reading.annotations) {
        if (ann.anchor.chat) continue;
        const located = locate(ann.anchor);
        if (!located) continue;
        const hit = Array.from(located.getClientRects()).some(
          r => clientX >= r.left - 2 && clientX <= r.right + 2 && clientY >= r.top - 2 && clientY <= r.bottom + 2,
        );
        if (hit) {
          if (event.detail >= 2) { openAnnotation(ann.id); return; }
          setToolbar({ mode: 'edit', rect: tightRect(located), annotation: ann });
          return;
        }
      }
      if (!range) return;
    }

    // 2. Text selection
    const anchor = makeAnchor(range, articleRef.current);
    if (!anchor) { setToolbar(null); return; }
    const article = document.createRange();
    article.selectNodeContents(articleRef.current);
    const clipped = range.cloneRange();
    if (range.compareBoundaryPoints(Range.START_TO_START, article) < 0) clipped.setStart(article.startContainer, article.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, article) > 0) clipped.setEnd(article.endContainer, article.endOffset);
    setToolbar({ mode: 'create', rect: tightRect(clipped), anchor });
  }

  function handleToolbarHighlight(color: HighlightColor) {
    if (!toolbar) return;
    if (toolbar.mode === 'edit') {
      const targetId = toolbar.annotation.id;
      setToolbar(null);
      void runAnnotationAction(async () => {
        const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${targetId}`, token, { color }, 'PUT');
        setReading(cur => cur && { ...cur, annotations });
        onChanged();
      });
      return;
    }
    const { anchor } = toolbar;
    const id = crypto.randomUUID();
    setToolbar(null);
    window.getSelection()?.removeAllRanges();
    webLiveRef.current?.clearNativeSelection();
    void runAnnotationAction(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  function handleToolbarComment() {
    if (!toolbar) return;
    onOpenRight();
    if (toolbar.mode === 'edit') {
      openAnnotation(toolbar.annotation.id);
      setToolbar(null);
      return;
    }
    const draft = toolbar;
    const id = crypto.randomUUID();
    setToolbar(null);
    window.getSelection()?.removeAllRanges();
    webLiveRef.current?.clearNativeSelection();
    void runAnnotationAction(async () => {
      const anchor = draft.resolveImage ? await draft.resolveImage() : draft.anchor;
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color: 'amber' });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      openAnnotation(id);
    });
  }

  function handleToolbarAskAI() {
    if (!toolbar) return;
    onOpenRight();
    const draft = toolbar;
    setToolbar(null);
    setSection('questions');
    if (draft.mode === 'create' && draft.resolveImage) {
      void runAnnotationAction(async () => setSelection(await draft.resolveImage!()));
    } else setSelection(draft.mode === 'edit' ? draft.annotation.anchor : draft.anchor);
  }

  function insertImage(anchor: Anchor, comment?: string) {
    if (!anchor.imageAsset) return;
    const asset = anchor.imageAsset;
    const caption = anchor.page ? L(locale, `第 ${anchor.page} 页截图`, `Page ${anchor.page} snapshot`) : L(locale, '阅读截图', 'Reading snapshot');
    void perform(async () => {
      await insertNoteImage(noteEditor, asset, caption, comment);
      setReviewingProposal(false);
      setSection('note');
      setNotice(L(locale, '图片已插入笔记', 'Image inserted into note'));
    });
  }

  function collectMaterial(input: Record<string, unknown>, onSaved?: () => void) {
    void runAnnotationAction(async () => {
      await api(`${path}/organizer/materials`, token, input);
      setOrganizer(await api<ReadingOrganizer>(`${path}/organizer/basis`, token));
      onSaved?.();
      setNotice(L(locale, '已加入整理', 'Added to materials'));
    });
  }

  function collectToolbarMaterial() {
    if (!toolbar || toolbar.mode === 'edit') return;
    collectMaterial({ kind: 'selection', anchor: toolbar.anchor });
    setToolbar(null);
  }

  function handleToolbarDelete() {
    if (!toolbar || toolbar.mode !== 'edit') return;
    const targetId = toolbar.annotation.id;
    setToolbar(null);
    if (toolbar.removeDrawing) { toolbar.removeDrawing(); return; }
    void runAnnotationAction(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${targetId}`, token, undefined, 'DELETE');
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  function flashReaderRange(range: Range) {
    range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
      citationCleanup.current?.();
      const highlight = new Highlight(range);
      CSS.highlights.set('pellucid-cite', highlight);
      const clear = () => {
        clearTimeout(timer);
        if (CSS.highlights.get('pellucid-cite') === highlight) CSS.highlights.delete('pellucid-cite');
        citationCleanup.current = undefined;
      };
      const timer = setTimeout(clear, 4200);
      citationCleanup.current = clear;
    }
  }

  function locateAnchor(anchor: Anchor) {
    const chat = anchor.chat;
    if (chat) {
      const turn = reading?.turns.find(t => t.id === chat.turnId);
      const revision = turn?.revisions?.findIndex(r => chatVersion(r[chat.part]) === chat.version) ?? -1;
      if (!turn || (chatVersion(turn[chat.part]) !== chat.version && revision < 0)) {
        setNotice(L(locale, '原对话或回答版本已移除，摘录已保留', 'The original conversation or version was removed. The excerpt is saved.'));
        return;
      }
      const needsSwitch = turn.sessionId !== chatSessionId || chatVersion(turn[chat.part]) !== chat.version;
      if (needsSwitch && (chatBusy || pendingStream.current)) { setNotice(L(locale, '请在当前操作完成后定位对话', 'Finish the current operation to locate this passage')); return; }
      if (turn.sessionId !== chatSessionId) switchChatSession(turn.sessionId);
      setChatTarget({ ...anchor });
      setSection('questions');
      if (chatVersion(turn[chat.part]) !== chat.version) void perform(async () => {
        setReading((await api<{ reading: Reading }>(path + '/turns/' + turn.id + '/revision', token, { index: revision }, 'PUT')).reading);
      });
      return;
    }
    if (!showReader) onOpenSource(sourceId);
    if (noteTab && !standalone) onToggleNote(sourceId, false);
    if (reading?.source.kind === 'pdf') {
      if (anchor.page) {
        setPdfCiteFlash({ page: anchor.page, rects: anchor.rects, text: anchor.exact, seq: Date.now() });
      }
      return;
    }
    if (!inLiveWeb && isWeb && anchor.pageUrl && articleRef.current && reading?.source.url.split('#')[0] === anchor.pageUrl.split('#')[0]) {
      const range = locateInReader(anchor, articleRef.current);
      if (range) { flashReaderRange(range); return; }
    }
    if (inLiveWeb || (isWeb && desktopBridge && anchor.pageUrl)) {
      if (!inLiveWeb) {
        pendingWebLocateRef.current = { anchor };
        setWebLiveUrl(anchor.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
      } else {
        webLiveRef.current?.locate({ anchor });
      }
      return;
    }
    setReaderMode('read');
    requestAnimationFrame(() => {
      if (!articleRef.current) return;
      const range = locateInReader(anchor, articleRef.current);
      if (!range) { setNotice(L(locale, '正文中未找到该段定位（可能已编辑）', 'Passage not found in document (it may have been edited)')); return; }
      flashReaderRange(range);
    });
  }

  function locateCitation(citation: Citation) {
    if (citation.sourceId && citation.sourceId !== sourceId) return;
    if (citation.anchor?.chat) { locateAnchor(citation.anchor); return; }
    if (citation.kind === 'web') return;
    if (!showReader) onOpenSource(sourceId);
    if (noteTab && !standalone) onToggleNote(sourceId, false);
    if (reading?.source.kind === 'pdf') {
      setPdfCiteFlash({
        page: citation.anchor?.page,
        rects: citation.anchor?.rects,
        text: citation.anchor?.exact || citation.text,
        seq: Date.now(),
      });
      return;
    }
    if (inLiveWeb || (isWeb && desktopBridge && citation.anchor?.pageUrl)) {
      if (!inLiveWeb) {
        pendingWebLocateRef.current = { anchor: citation.anchor, text: citation.text };
        setWebLiveUrl(citation.anchor?.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
      } else {
        webLiveRef.current?.locate({ anchor: citation.anchor, text: citation.text });
      }
      return;
    }
    setReaderMode('read');
    requestAnimationFrame(() => {
      if (!articleRef.current) return;
      if (citation.anchor) {
        const exactRange = locateInReader(citation.anchor, articleRef.current);
        if (exactRange) { flashReaderRange(exactRange); return; }
      }
      const range = locateFuzzyTextInRoot(articleRef.current, citation.text || citation.anchor?.exact || '');
      if (range) { flashReaderRange(range); return; }
      setNotice(L(locale, '正文中未找到该段定位（可能原网页内容已变动）', 'Passage not found in document'));
    });
  }

  function handleSelectCitation(citation: Citation) {
    setEvidence(citation);
    locateCitation(citation);
  }

  function openCitationSource(citation: Citation) {
    const targetId = citation.sourceId;
    if (targetId && targetId !== sourceId) {
      void perform(async () => { await api(`/v1/sources/${targetId}`, token); onOpenSource(targetId); });
    } else if (citation.kind === 'web' && citation.url) {
      openExternalHref(citation.url);
    } else {
      locateCitation(citation);
    }
  }

  async function runAskStream(input: Question, signal: AbortSignal) {
    setStreamStatus('');
    setStreamSteps([]);
    let deliveryKey: string | undefined;
    let showingStatus = false;
    let finished = false;
    const res = await hubRequest(`${path}/ask`, token, {
      method: 'POST', signal, body: JSON.stringify(input),
    });
    await consumeSSE<AnswerEvent>(res, event => {
      signal.throwIfAborted();
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'status') {
        showingStatus = Boolean(event.text);
        setStreamStatus(event.text);
        if (event.text && event.text !== '正在结合检索结果生成回答…') {
          setStreamSteps(prev => (prev.at(-1) === event.text ? prev : [...prev, event.text].slice(-8)));
        }
      }
      if (event.type === 'thinking' || event.type === 'delta') {
        if (showingStatus) { showingStatus = false; setStreamStatus(''); }
        chatPreview.append(event.type, event.text);
      }
      if (event.type === 'done') {
        setStreamStatus('');
        setStreamSteps([]);
        deliveryKey = event.deliveryKey;
        if (event.noteWriteDeferred) setNotice(L(locale,'回答已保存，笔记暂不可写，未追加内容','Answer saved. The note was unavailable and remains unchanged.'));
        if (event.note) {
          const saved = event.note;
          noteEditor.load(saved);
          setReading(cur => cur && { ...cur, note: saved.body, noteRevision: saved.revision });
          setNotice(L(locale, '已加入阅读笔记', 'Added to reading note'));
        }
        const doneTurn = event.turn.createdAt
          ? event.turn
          : { ...event.turn, createdAt: new Date().toISOString() };
        if (input.replaceTurnId) {
          const targetId = input.replaceTurnId;
          if (input.ephemeral) {
            setEphemeralTurns(cur => cur.map(t => {
              if (t.id !== targetId) return t;
              const prevRevs = t.revisions?.length
                ? t.revisions
                : [{ question: t.question, answer: t.answer, selection: t.selection, thinking: t.thinking, citations: t.citations, createdAt: t.createdAt }];
              const nextRev = {
                selection: doneTurn.selection,
                question: doneTurn.question,
                answer: doneTurn.answer,
                ...(doneTurn.thinking ? { thinking: doneTurn.thinking } : {}),
                citations: doneTurn.citations,
                createdAt: doneTurn.createdAt,
              };
              const nextRevisions = [...prevRevs, nextRev].slice(-20);
              return {
                ...doneTurn,
                id: targetId,
                revisions: nextRevisions,
                activeRevision: nextRevisions.length - 1,
              };
            }));
          } else {
            setReading(cur => cur && {
              ...cur,
              turns: cur.turns.map(t => (t.id === doneTurn.id ? doneTurn : t)),
            });
          }
        } else if (input.ephemeral) {
          const next = [...temporaryTurns.current.filter(t => t.id !== doneTurn.id), doneTurn];
          temporaryTurns.current = next;
          setEphemeralTurns(next);
        } else {
          setReading(cur => cur && { ...cur, turns: [...cur.turns.filter(t => t.id !== doneTurn.id), doneTurn] });
        }
        finished = true;
        return false;
      }
    });
    if (!finished) throw new Error(L(locale, '连接中断，请重试', 'Connection interrupted, please retry'));
    if (!input.ephemeral) {
      void onChatProjectsChanged();
      if (deliveryKey && !input.replaceTurnId
        && !reading?.turns.some(turn => turn.sessionId === input.sessionId)) {
        const { id, sessionId, model } = input;
        const metadata = { sessionId, model, automaticFor: id, deliveryKey };
        const kinds = reading?.turns.length ? ['conversation'] : ['conversation', 'project'];
        for (const kind of kinds) {
          void api(`${path}/chat-title`, token, { ...metadata, kind }).then(() => onChatProjectsChanged()).catch(() => {});
        }
      }
    }
  }

  function restoreQuestion(item: QueuedQuestion) {
    if (!composerRef.current.question.trim() && !composerRef.current.selection) {
      composerRef.current = { question: item.input.question, selection: item.input.selection };
      setQuestion(item.input.question);
      setSelection(item.input.selection);
      return true;
    }
    updateQueue(items => [{ ...item, retry: true }, ...items]);
    return false;
  }

  async function sendQuestionNow(item: QueuedQuestion) {
    if (pendingStream.current) return;
    let effectiveInput = item.input;
    const controller = new AbortController();
    pendingStream.current = controller;
    setChatError(null);
    chatPreview.finish();
    setStreaming(true);
    setReplacingTurnId(effectiveInput.replaceTurnId);
    setStreamStatus('');
    setStreamSteps([]);
    setPendingQuestion(effectiveInput.question);
    setPendingSelection(effectiveInput.selection);
    setError('');
    let ok = false;
    try {
      if (standalone) await noteEditor.save();
      if (effectiveInput.ephemeral) {
        const turns = temporaryTurns.current;
        const index = turns.findIndex(turn => turn.id === effectiveInput.replaceTurnId);
        effectiveInput = { ...effectiveInput, temporaryHistory: (index < 0 ? turns : turns.slice(0, index)).slice(-6)
          .map(turn => ({ question: turn.question.slice(0, 500), answer: turn.answer.slice(0, 1_200) })) };
      }
      if (inLiveWeb && webLiveRef.current && !effectiveInput.livePage) {
        const snap = await webLiveRef.current.extractPage();
        if (snap && snap.text.trim().length > 0) {
          effectiveInput = {
            ...effectiveInput,
            livePage: { url: snap.url, title: snap.title, text: snap.text.slice(0, 120_000) },
          };
        }
      }
      controller.signal.throwIfAborted();
      await runAskStream(effectiveInput, controller.signal);
      ok = true;
    } catch (err) {
      const returnedToComposer = item.input.replaceTurnId ? false : restoreQuestion(item);
      if (controller.signal.aborted && returnedToComposer) setFocusComposerSeq(n => n + 1);
      if (!controller.signal.aborted) setChatError({
        message: err instanceof Error ? err.message : L(locale, '请求失败，请重试', 'Request failed, please retry'),
        retryItem: returnedToComposer ? item : undefined,
      });
    } finally {
      pendingStream.current = null;
      setStreaming(false);
      setReplacingTurnId(undefined);
      setStreamStatus('');
      setStreamSteps([]);
      setPendingQuestion(undefined);
      setPendingSelection(undefined);
      chatPreview.finish(!ok && !controller.signal.aborted);
    }
    if (ok) {
      const next = queuedRef.current.find(entry => !entry.retry);
      if (next) startQueuedQuestion(next);
    }
  }

  function saveChatComposer(): ChatComposerDraft {
    const draft = composerRef.current;
    return { ...draft, queue: queuedRef.current };
  }

  function loadChatComposer(next?: ChatComposerDraft) {
    composerRef.current = { question: next?.question ?? '', selection: next?.selection };
    setQuestion(composerRef.current.question);
    setSelection(composerRef.current.selection);
    updateQueue(() => next?.queue ?? []);
    setDistillCard(undefined);
    setEvidence(undefined);
    setChatError(null);
    chatPreview.finish();
    setFocusComposerSeq(n => n + 1);
  }

  function switchChatSession(nextId?: string) {
    if (pendingStream.current || (nextId === chatSessionId && !ephemeralMode)) return;
    if (ephemeralMode) {
      temporaryDraft.current = saveChatComposer();
      setEphemeralMode(false);
    } else {
      chatDrafts.current.set(chatSessionId, saveChatComposer());
    }
    loadChatComposer(chatDrafts.current.get(nextId));
    setChatSessionId(nextId);
    if (nextId) localStorage.setItem(chatPreferenceKey, nextId);
    else localStorage.removeItem(chatPreferenceKey);
  }

  function toggleTemporaryChat() {
    if (pendingStream.current || queuedRef.current.length) return;
    if (ephemeralMode) {
      setEphemeralTurns([]);
      temporaryDraft.current = undefined;
      loadChatComposer(chatDrafts.current.get(chatSessionId));
    } else {
      chatDrafts.current.set(chatSessionId, saveChatComposer());
      loadChatComposer(temporaryDraft.current);
    }
    setEphemeralMode(!ephemeralMode);
  }

  useEffect(() => {
    if (!reading || chatBusy || !openSectionHint?.conversation || chatNavigation.current === openSectionHint) return;
    chatNavigation.current = openSectionHint;
    const id = openSectionHint.conversation.id;
    switchChatSession(id && reading.chatSessionIds?.includes(id) ? id : undefined);
  }, [reading, chatBusy, openSectionHint, chatSessionId, ephemeralMode]);

  useEffect(() => {
    if (!chatRemoval || lastChatRemoval.current === chatRemoval) return;
    lastChatRemoval.current = chatRemoval;
    const { sessionId, reading: current } = chatRemoval;
    if (sessionId === chatSessionId) {
      if (ephemeralMode) {
        const nextId = current.chatSessionIds?.[0];
        setChatSessionId(nextId);
        if (nextId) localStorage.setItem(chatPreferenceKey, nextId);
        else localStorage.removeItem(chatPreferenceKey);
      } else if (sessionId === undefined && !current.chatSessionIds?.length) loadChatComposer(undefined);
      else switchChatSession(current.chatSessionIds?.[0]);
    }
    chatDrafts.current.delete(sessionId);
    setReading(previous => previous && {
      ...previous, turns: current.turns, chatSessionIds: current.chatSessionIds, insights: current.insights,
    });
  }, [chatRemoval, chatSessionId, ephemeralMode]);

  function createChatSession() {
    if (chatBusy || pendingStream.current || ephemeralMode) return;
    void perform(async () => {
      const { sessionId } = await api<{ sessionId: string }>(`${path}/chat-sessions`, token, {});
      setReading(cur => cur && { ...cur, chatSessionIds: [sessionId, ...(cur.chatSessionIds ?? [])] });
      switchChatSession(sessionId);
      void onChatProjectsChanged();
    });
  }

  function startQueuedQuestion(item: QueuedQuestion) {
    if (pendingStream.current) return;
    updateQueue(items => items.filter(entry => entry.input.id !== item.input.id));
    void sendQuestionNow(item);
  }

  const activeProtocol = hubStatus.aiProtocol;
  const requestModel = isCliProtocol(activeProtocol) && activeModel === CLI_DEFAULT_MODEL_LABELS[activeProtocol] ? '' : activeModel;
  const requestEfforts = hubStatus.aiFavoriteModels?.find(option => option.id === activeModel)?.capabilities?.reasoningEfforts
    ?? (activeModel === hubStatus.aiModel ? hubStatus.aiModelCapabilities?.reasoningEfforts : undefined)
    ?? reasoningProfile(activeProtocol, activeModel)?.levels;
  const requestEffort = requestEfforts?.includes(reasoningEffort) ? reasoningEffort : 'auto';

  function submitQuestion(text: string) {
    const clean = text.trim() || (selection?.imageAsset ? L(locale, '请解读这张图片的内容。', 'Explain this image.') : '');
    if (!clean ||  (busy && !streaming)) return;
    const input: Question = {
      id: crypto.randomUUID(), question: clean, selection, mode: 'qa',
      ...(chatSessionId && !ephemeralMode ? { sessionId: chatSessionId } : {}),
      ...(requestModel ? { model: requestModel } : {}),
      reasoningEffort: requestEffort,
      ...(ephemeralMode ? { ephemeral: true } : {}),
    };
    const item = { input };
    composerRef.current = { question: '', selection: undefined };
    setQuestion('');
    setSelection(undefined);
    if (pendingStream.current) updateQueue(items => [...items, item]);
    else void sendQuestionNow(item);
  }

  function buildAskInput(questionText: string, turn: Turn): Question {
    return {
      id: crypto.randomUUID(),
      question: questionText,
      mode: 'qa',
      ...(chatSessionId && !ephemeralMode ? { sessionId: chatSessionId } : {}),
      ...(requestModel ? { model: requestModel } : {}),
      reasoningEffort: requestEffort,
      ...(ephemeralMode ? { ephemeral: true } : {}),
      replaceTurnId: turn.id,
      selection: turn.selection ?? undefined,
    };
  }

  async function editTurn(turn: Turn, nextQuestion: string) {
    const clean = nextQuestion.trim();
    if (!clean || chatBusy || pendingStream.current) return;
    void sendQuestionNow({ input: buildAskInput(clean, turn) });
  }

  async function regenerateTurn(turn: Turn, presentation?: Question['presentation']) {
    if (chatBusy || pendingStream.current) return;
    void sendQuestionNow({ input: { ...buildAskInput(turn.question, turn), presentation,
      ...(presentation === 'scene' ? { sceneSource: sceneSource(turn.answer, ephemeralMode) } : {}) } });
  }

  async function switchTurnRevision(turnId: string, index: number) {
    if (chatBusy || pendingStream.current) return;
    if (ephemeralMode) {
      setEphemeralTurns(cur => cur.map(t => {
        if (t.id !== turnId || !t.revisions || index < 0 || index >= t.revisions.length) return t;
        const rev = t.revisions[index]!;
        return {
          ...t,
          question: rev.question,
          selection: rev.selection,
          answer: rev.answer,
          thinking: rev.thinking,
          citations: rev.citations,
          createdAt: rev.createdAt ?? t.createdAt,
          activeRevision: index,
        };
      }));
      return;
    }
    await perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}/revision`, token, { index }, 'PUT')).reading);
      onChanged();
    });
  }

  function runDistill() {
    if (pendingStream.current) return;
    const input: Question = {
      id: crypto.randomUUID(),
      question: '请将当前多轮追问对话压缩提炼为一张结构清晰、可直接归档的 Q&A 知识卡片',
      mode: 'distill',
      ...(chatSessionId ? { sessionId: chatSessionId } : {}),
    };
    setError('');
    setNotice('');
    void (async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      let finished: { text: string; provenance: CardProvenance } | undefined;
      setDistillPartial('');
      try {
        const context = await api<ContextPreview>(path + '/context', token, input);
        const res = await hubRequest(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...input, contextHash: context.hash }),
        });
        await consumeSSE<SynthesizeEvent>(res, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setDistillPartial(current => (current ?? '') + event.text);
          if (event.type === 'done' && event.provenance) finished = { text: event.note, provenance: event.provenance };
        });
        if (controller.signal.aborted) return;
        if (!finished) throw new Error(L(locale, '提炼中断，请重试', 'Distillation interrupted, please retry'));
        // Auto-persist distilled knowledge card immediately so it survives reloads/switching docs
        const saved = await api<{ reading: Reading }>(`${path}/knowledge-cards`, token, finished);
        setReading(saved.reading);
        setDistillCard(finished);
        onChanged();
        setNotice(L(locale, '知识卡已自动收录至「收录」', 'Knowledge Card saved to Saved tab'));
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed'));
      } finally {
        pendingStream.current = null;
        setDistillPartial(undefined);
      }
    })();
  }

  async function saveOrganizerPurpose() {
    if (!organizer || organizer.purpose === purpose) return;
    await api(`${path}/organizer/purpose`, token, { purpose }, 'PUT');
    setOrganizer(value => value && { ...value, purpose });
  }

  async function applyUpdate(proposal: NonNullable<ReadingOrganizer['proposal']>, selected?: string[]) {
    await noteEditor.save();
    const saved = await acceptNoteUpdate(path, token, proposal, api, selected);
    noteEditor.load(saved);
    setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
    setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
    setReviewingProposal(false);
  }

  async function generateNote(background = false, wholePdf = false) {
    if (noteGeneration.current || !reading || !organizer) return;
    const controller = new AbortController();
    noteGeneration.current = controller;
    setBuildingCandidate(true);
    setNoteProgress('');
    if (!background) setError('');
    try {
      if (background) {
        const fresh = await api<ReadingOrganizer>(path + '/organizer/basis', token);
        if (!fresh.autoPrepare || fresh.preparedKey === fresh.basisKey || fresh.proposal) { setOrganizer(fresh); return; }
      }
      await saveOrganizerPurpose();
      const base = await noteEditor.save();
      const snap = inLiveWeb ? await webLiveRef.current?.extractPage() : undefined;
      const input: Question = {
        id: crypto.randomUUID(), mode: 'synthesize', question: purpose.trim() || L(locale, '整理这篇文章的阅读笔记', 'Write my reading note in English'),
        organizer: { materialIds: [], baseRevision: base.revision, readingNote: true, locale, ...(wholePdf ? { wholePdf: true } : {}) },
        ...(snap?.text.trim() ? { livePage: { url: snap.url, title: snap.title, text: snap.text.slice(0, 120_000) } } : {}),
      };
      const update = await generateReadingNote(path, token, input, controller.signal, api, hubRequest, consumeSSE, setNoteProgress);
      if (!base.body && !noteEditor.getSnapshot().body && update.changes?.length) {
        await applyUpdate(update);
      } else if (!update.changes?.length) {
        await api(path + '/organizer/proposal/' + update.id, token, undefined, 'DELETE');
        setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
        if (!background) setNotice(L(locale, '没有可更新的章节，已保留现有笔记', 'No changes to apply'));
      } else {
        setOrganizer(value => value && { ...value, proposal: update });
        if (!background && !draftEditor.current?.contains(document.activeElement)) setReviewingProposal(true);
      }
      return true;
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '笔记生成失败');
    } finally {
      noteGeneration.current = null;
      setBuildingCandidate(false);
      setNoteProgress('');
    }
  }
  const generateRef = useRef(generateNote);
  generateRef.current = generateNote;
  const basisKey = organizer?.basisKey;
  useEffect(() => {
    if (!active || !organizer?.autoPrepare || !ai || chatBusy || buildingCandidate || !canEditNote || noteView.conflict || !organizer.materials.length || proposal
      || !basisKey || basisKey === organizer.preparedKey) return;
    const timer = window.setTimeout(() => {
      if (autoAttempt.current === basisKey) return;
      autoAttempt.current = basisKey;
      void generateRef.current(true);
    }, 25_000);
    return () => window.clearTimeout(timer);
  }, [active, ai, organizer, chatBusy, buildingCandidate, canEditNote, noteView.conflict, proposal, basisKey, sourceId]);

  function adoptProposal(proposal: NonNullable<ReadingOrganizer['proposal']>) {
    void perform(async () => {
      setAdoptingProposal(true);
      try { await applyUpdate(proposal, proposal.changes?.filter(c => !omittedSections.has(c.heading)).map(c => c.heading)); }
      finally { setAdoptingProposal(false); }
    });
  }

  async function handleSaveLiveSnapshot(snap: LivePageSnapshot) {
    if (!reading) return;
    setSavingSnapshot(true);
    try {
      await perform(async () => {
        const { source } = await api<{ source: Source }>('/v1/web/import', token, {
          url: snap.url,
          mode: 'archive',
          cacheImages: true,
          title: snap.title || reading.source.title,
          markdown: snap.markdown,
        });
        if (source.id === reading.source.id) {
          await load();
          onChanged();
          setNotice(L(locale, '已将当前网页及图片保存到本地离线归档，可随时切换「离线」查看', 'Saved current page & images offline — switch to Offline anytime'));
        } else {
          onChanged();
          setNotice(L(locale, `已将章节「${source.title}」另存为本地离线归档`, `Saved chapter "${source.title}" as a local offline archive`));
        }
      });
    } finally {
      setSavingSnapshot(false);
    }
  }

  async function restoreOfflineText() {
    if (!savedWebVersion || !reading || savingSnapshot) return;
    setSavingSnapshot(true);
    try {
      await perform(async () => {
        const { markdown: saved } = await api<{ markdown: string }>(`${path}/archive?version=${savedWebVersion}`, token);
        await api(`${path}/archive`, token, { markdown: saved, baseVersion: reading.source.versionId }, 'PUT');
        await load();
        setWebViewMode('archive');
        onChanged();
      });
    } finally { setSavingSnapshot(false); }
  }

  const openExternalHref = useCallback((href: string) => {
    if (desktopBridge?.openExternal) void desktopBridge.openExternal(href);
    else window.open(href, '_blank', 'noopener,noreferrer');
  }, []);

  const handleOpenMarkdownLink = useCallback((href: string) => {
    if (isWeb && desktopBridge && !/\.(png|jpe?g|gif|webp|svg|bmp|avif)(?:[?#].*)?$/i.test(href)) {
      setWebLiveUrl(href);
      setWebViewMode('live');
      if (inLiveWeb) webLiveRef.current?.navigate(href);
      return;
    }
    openExternalHref(href);
  }, [inLiveWeb, isWeb, openExternalHref]);

  const visibleTurns = useMemo(
    () => (ephemeralMode ? ephemeralTurns : (reading?.turns ?? []).filter(turn => turn.sessionId === chatSessionId)),
    [ephemeralMode, ephemeralTurns, reading?.turns, chatSessionId],
  );

  const chatPassageActions = {
    open: openAnnotation,
    change: (change: Parameters<typeof saveChatAnnotation>[3]) => void runAnnotationAction(async () => {
      const { annotations } = await saveChatAnnotation(api, path, token, change);
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      if (change.action === 'create' && change.openComment) openAnnotation(change.id);
    }),
    ask: (anchor: Anchor) => { setSelection(anchor); setFocusComposerSeq(n => n + 1); },
    insert: (text: string, part: 'question' | 'answer') => void perform(async () => {
      if (excerptRequest.current || !text.trim()) return;
      const controller = new AbortController();
      excerptRequest.current = controller;
      try {
        if (ai && part === 'answer') setNotice(L(locale, '正在整理选段…', 'Refining excerpt…'));
        const passage = ai && part === 'answer' ? await refineChatExcerpt(path, token, text, locale, controller.signal, hubRequest, consumeSSE) : text;
        controller.signal.throwIfAborted();
        await appendNoteText(noteEditor, part === 'answer' ? cleanGeneratedNote(passage) : passage);
        setNotice(L(locale, '选段已加入笔记', 'Excerpt added to note'));
      } finally { excerptRequest.current = null; }
      setSection('note'); setReviewingProposal(false);
    }),
  };
  const chatPassagesActionRef = useRef(chatPassageActions);
  chatPassagesActionRef.current = chatPassageActions;

  const canChangeChatPassage = !ephemeralMode && !busy;
  const canAskChatPassage = Boolean(ai && !busy);
  const canInsertChatPassage = Boolean(!busy && canEditNote && !noteView.conflict);
  const insertInsight = (markdown:string) => void perform(async () => {
    if (!canEditNote) throw Error(L(locale, '笔记暂不可编辑', 'Draft is currently read-only'));
    await appendNoteText(noteEditor, cleanGeneratedNote(markdown));
    setReviewingProposal(false);
    setSection('note');
    setNotice(L(locale, '已插入到手写笔记', 'Inserted into Draft'));
  });
  const chatPassagesValue = useMemo(() => ({
    locale,
    annotations: reading?.annotations ?? [],
    target: chatTarget,
    open: (id: string) => chatPassagesActionRef.current.open(id),
    change: canChangeChatPassage ? (change: Parameters<typeof saveChatAnnotation>[3]) => chatPassagesActionRef.current.change(change) : undefined,
    ask: canAskChatPassage ? (anchor: Anchor) => chatPassagesActionRef.current.ask(anchor) : undefined,
    refine: !!ai,
    insert: canInsertChatPassage ? (text: string, part: 'question' | 'answer') => chatPassagesActionRef.current.insert(text, part) : undefined,
  }), [locale, reading?.annotations, chatTarget, canChangeChatPassage, canAskChatPassage, ai, canInsertChatPassage]);

  const isLocalFile = Boolean(reading?.source.kind === 'markdown' && reading.source.url.startsWith('file://'));
  const notifyLibraryChanged = useEffectEvent(() => onChanged());
  const handlePdfDrawingsSaved = useCallback((annotations: Annotation[]) => {
    setReading(cur => cur && { ...cur, annotations });
    notifyLibraryChanged();
  }, []);
  const handleDocumentAskImage = useCallback((img: DraggedImagePayload) => {
    void attachImageToChat(img);
  }, [attachImageToChat]);
  const recordPdfTitle = useCallback(async (title: string) => {
    const result = await api<{ source: Source; changed: boolean }>(`${path}/pdf-title`, token, { title, automatic: autoSourceTitle }, 'PUT');
    if (result.changed) {
      setReading(current => current && { ...current, source: { ...current.source, title: result.source.title, pdfMetadataTitle: title } });
      notifyLibraryChanged();
    }
  }, [autoSourceTitle, path, token]);
  function removeReadingNote() {
    if (standalone || !reading || !canPublishDraft) return;
    void perform(async () => {
      if (noteEditor.getSnapshot().body !== note) throw Error(L(locale, '笔记已变更，请重新确认', 'The note changed. Please confirm again.'));
      const revision = await noteEditor.publicationRevision();
      const { note: cleared } = await api<NoteSaveResult>(path + '/note', token, { revision }, 'DELETE');
      noteEditor.load(cleared);
      setReading(value => value && { ...value, note: '', noteRevision: cleared.revision });
      setOrganizer(undefined);
      setReviewingProposal(false);
      setMaterialsExpanded(false);
      onToggleNote(sourceId, false);
      onOpenRight();
      setSection('note');
      notifyLibraryChanged();
      onChanged();
    });
  }
  const basisPanel = reading && !standalone && (
            <section className="organizer-materials" aria-label={L(locale, '查看依据', 'Sources')}>
              <header className="organizer-header">
                <h2><button type="button" className="ghost organizer-material-toggle" aria-expanded={materialsExpanded}
                  aria-controls={`organizer-materials-${sourceId}`}
                  onClick={() => setMaterialsExpanded(v => !v)}>
                  {materialsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {L(locale, '笔记依据', 'Note sources')}
                </button></h2>
                {buildingCandidate ? <button className="tool-btn" onClick={() => noteGeneration.current?.abort()}>{L(locale, '取消整理', 'Cancel')}</button>
                  : <button type="button" className="tool-btn" disabled={busy || !canEditNote || !organizer || !!noteView.conflict}
                      onClick={() => ai ? void generateNote() : onOpenSettings()}>{!ai ? L(locale, '设置模型', 'Set up model') : note.trim() ? L(locale, '更新笔记', 'Update note') : L(locale, '生成阅读笔记', 'Generate reading note')}</button>}
              </header>
              {buildingCandidate && <p className="organizer-progress" role="status">
                {noteProgress || L(locale, '正在整理笔记…', 'Preparing the note…')}
              </p>}
              <div id={`organizer-materials-${sourceId}`} className="organizer-material-body" hidden={!materialsExpanded}>
                <div className="organizer-material-scroll" tabIndex={0} role="region" aria-label={L(locale, '笔记依据', 'Note sources')}>
                    <div className="note-preparation-row">
                      <label htmlFor={`auto-note-${sourceId}`}>{L(locale, '阅读时自动整理', 'Prepare notes as I read')}</label>
                      <button id={`auto-note-${sourceId}`} type="button" role="switch" className="toggle-switch"
                        aria-checked={!!organizer?.autoPrepare} disabled={busy || !organizer}
                        onClick={() => saveNotePreferences({ autoPrepare: !organizer?.autoPrepare })}><span className="toggle-knob" /></button>
                    </div>
                    <label className="organizer-field">
                      <span>{L(locale, '阅读目的', 'Reading goal')}</span>
                      <textarea rows={1} maxLength={1_000} value={purpose} disabled={busy || !organizer} onChange={event => setPurpose(event.target.value)}
                        placeholder={L(locale, '希望留下什么？', 'What do you want to keep?')}
                        onBlur={() => { if (!busy) void saveOrganizerPurpose().catch(err => setError(err instanceof Error ? err.message : '保存阅读目的失败')); }} />
                    </label>
                    {isPdf && pdfIndex && (pdfIndex.totalPages >= 40 || pdfIndex.textChars > 12_000) && pdfIndex.textPages > 0 &&
                      <button type="button" className="tool-btn organizer-whole-pdf"
                        disabled={pdfIndex.indexedPages !== pdfIndex.totalPages || busy || buildingCandidate || !organizer || !canEditNote || !!noteView.conflict}
                        title={L(locale, '按章节整理全文，耗时取决于页数和模型', 'Summarizes the full PDF by section. Time depends on its length and the model.')}
                        onClick={() => ai ? void generateNote(false, true) : onOpenSettings()}>
                        {L(locale, '整理整份 PDF', 'Summarize full PDF')}
                      </button>}
                  </div>
              </div>
            </section>
  );

  const draftPanel = reading && (centerNote || section === 'note') && <section className="organizer-draft" aria-label={L(locale, '阅读笔记', 'Reading note')}>
              <header className="organizer-header">
                {centerNote && <PaneGrip pane="reader" title={L(locale, '拖动笔记栏', 'Move note pane')} />}
                {centerNote && !visibleProposal ? (renamingNote
                  ? <NoteNameInput value={noteTitle || libraryTitle || reading.source.title} locale={locale}
                    save={name => onRenameNote(sourceId, name)} close={() => setRenamingNote(false)} />
                  : <h2><button className="note-name" type="button" draggable={!!splitHeader} title={L(locale, '重命名笔记', 'Rename note')}
                    data-copy-title={noteTitle || libraryTitle || reading.source.title}
                    disabled={noteAccess.readOnly} onClick={() => setRenamingNote(true)}>{noteTitle || libraryTitle || reading.source.title}</button></h2>)
                  : !proposal && <h2>{L(locale, '阅读笔记', 'Reading note')}</h2>}
                {proposal && !noteView.conflict && <div className="organizer-draft-switch" role="group" aria-label={L(locale, '稿件视图', 'Draft view')}>
                  <button type="button" className="study-subtab-btn" aria-pressed={!visibleProposal} onClick={() => setReviewingProposal(false)}>{L(locale, '阅读笔记', 'Reading note')}</button>
                  <button type="button" className="study-subtab-btn" aria-pressed={!!visibleProposal} onClick={() => setReviewingProposal(true)}>{L(locale, '查看更新', 'Review changes')}</button>
                </div>}
                <div className="actions">
                  {noteAccess.control}
                  {!standalone && <button type="button" className="icon-btn sm"
                    aria-label={centerNote ? L(locale,'返回原文','Back to source') : L(locale,'在主栏打开','Open in reader')}
                    title={centerNote ? L(locale,'返回原文','Back to source') : L(locale,'在主栏打开','Open in reader')}
                    onClick={() => { setWideDraft(false); if (centerNote) setSection('note'); onToggleNote(sourceId, !centerNote); }}>
                    {centerNote ? <BookOpen size={15} /> : <PanelLeft size={15} />}</button>}
                  {!centerNote && <button type="button" className="icon-btn sm" aria-pressed={wideDraft}
                    aria-label={wideDraft ? L(locale, '收起整理稿', 'Collapse draft') : L(locale, '展开整理稿', 'Expand draft')}
                    title={wideDraft ? L(locale, '收起整理稿', 'Collapse draft') : L(locale, '展开整理稿', 'Expand draft')}
                    onClick={() => setWideDraft(v => !v)}>{wideDraft ? <X size={15} /> : <Maximize2 size={15} />}</button>}
                  <NoteActions locale={locale} disabled={!canPublishDraft || buildingCandidate} saveFile={saveNoteAs}
                    publish={publishDraft} destination={noteDestination === 'local' ? undefined : publishLabel}
                    title={noteTitle || libraryTitle || reading.source.title} remove={canEditNote && !standalone && note.trim() ? removeReadingNote : undefined}>
                    {centerNote && !standalone && <>
                      <button disabled={busy || !canEditNote || !organizer || !!noteView.conflict || buildingCandidate}
                        onClick={() => ai ? void generateNote() : onOpenSettings()}>
                        <RefreshCw size={15}/>{!ai ? L(locale,'设置模型','Set up model') : note.trim() ? L(locale,'更新笔记','Update note') : L(locale,'生成阅读笔记','Generate reading note')}
                      </button>
                      <button onClick={() => setMaterialsExpanded(v => !v)}><ListTree size={15}/>{L(locale,'笔记依据','Note sources')}</button>
                      <hr/>
                    </>}
                  </NoteActions>
                  {centerNote && splitHeader}
                </div>
              </header>
              {centerNote && (materialsExpanded || buildingCandidate) && basisPanel}
              {(wideDraft || centerNote) && error && <p className="error organizer-draft-banner" role="alert">{error}</p>}
              {(wideDraft || centerNote && !showRight) && notice && <p className="notice organizer-draft-banner" role="status">{notice}</p>}
              {visibleProposal ? <div key={visibleProposal.id} className="organizer-draft-scroll" tabIndex={0}
                role="region" aria-label={L(locale, '更新预览', 'Proposal preview')}>
                {visibleProposal?.changes ? <NoteUpdateView
                  currentNote={note}
                  changes={visibleProposal.changes}
                  citations={visibleProposal.citations}
                  omitted={omittedSections}
                  onOmittedChange={setOmittedSections}
                  onCiteEvidence={openCitationSource}
                  en={locale === 'en'}
                  renderers={{
                    renderMath: (expr, display) => <MathBlock expr={expr} display={display} />,
                    renderImage: (src, alt) => {
                      const assetMatch = src.match(/^assets\/([a-f0-9]{64}\.(?:png|jpg|webp))$/);
                      if (assetMatch && token) return <AssetImage asset={assetMatch[1]!} token={token} alt={alt} locale={locale} />;
                      return <span className="muted">[{alt || src}]</span>;
                    },
                    renderCitation: () => null,
                    onOpenLink: openExternalHref,
                  }}
                /> : <div className="prose organizer-paper">
                  <DocumentMarkdown citations={organizer?.citations} onCite={locateCitation} markdown={cleanNoteReferences(visibleProposal?.body ?? note, new Set((visibleProposal?.citations ?? organizer?.citations ?? []).map(c => c.id)))} token={token} locale={locale} allowRemoteImages={false} onOpenExternal={openExternalHref} />
                  <NoteSources citations={visibleProposal?.citations ?? organizer?.citations} en={locale === 'en'}
                    onCite={openCitationSource} />
                </div>}
              </div> : <div className={`organizer-draft-scroll is-writing${noteView.conflict ? ' has-conflict' : ''}`}>
                <Suspense fallback={<div aria-busy="true" />}>
                  <LiveNoteEditor host={draftEditor} locale={locale} token={token} value={note}
                    disabled={!canEditNote || adoptingProposal} autoFocus={active && centerNote && showReader}
                    hideTools={noteAccess.readOnly}
                    hint={standalone ? L(locale, '开始写作…', 'Start writing…') : L(locale, '写下你的想法，或生成阅读笔记…', 'Write a thought or generate a reading note…')}
                    onChange={noteEditor.edit} onSave={() => void perform(() => noteEditor.save())} onError={setError}
                    upload={async file => {
                      if (noteEditor.getSnapshot().conflict) throw Error(L(locale, '请先解决笔记冲突', 'Resolve the conflict first'));
                      return uploadImageAsset(await blobToUploadableDataUrl(file), token);
                    }} openLink={openExternalHref} />
                </Suspense>
                {!noteView.conflict && <NoteSources citations={organizer?.citations} en={locale === 'en'} onCite={openCitationSource} />}
                {noteView.conflict && <div className="stack organizer-draft-conflict">
                  <label htmlFor={`note-conflict-${sourceId}`}>{L(locale, '另一窗口已保存的版本', 'Saved version from another window')}</label>
                  <textarea id={`note-conflict-${sourceId}`} rows={5} value={noteView.conflict.body} readOnly />
                  <p className="muted">{L(locale, '对照两份稿件，在编辑区合并后保存。', 'Compare both drafts, merge in the editor, then save.')}</p>
                  <button type="button" disabled={busy || !canEditNote} onClick={() => void perform(() => noteEditor.saveMerged())}>{L(locale, '已核对，保存合并稿', 'Save merged draft')}</button>
                </div>}
              </div>}
              {visibleProposal ? <footer className="organizer-draft-footer">
                <button type="button" className="icon-btn sm" disabled={busy} title={L(locale, '忽略更新', 'Dismiss update')} aria-label={L(locale, '忽略更新', 'Dismiss update')}
                  onClick={() => {
                    if (!window.confirm(L(locale, '忽略这次建议的更新？', 'Dismiss these suggested changes?'))) return;
                    void perform(async () => {
                      await api(`${path}/organizer/proposal/${visibleProposal.id}`, token, undefined, 'DELETE');
                      setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                      setReviewingProposal(false);
                    });
                  }}><Trash2 size={15} /></button>
                <button type="button" className="primary" disabled={busy || buildingCandidate || !canEditNote || visibleProposal.changes?.every(c => c.isTitle || omittedSections.has(c.heading))}
                  onClick={() => adoptProposal(visibleProposal)}>{L(locale, '采用所选更新', 'Apply selected changes')}</button>
              </footer> : <footer className="organizer-draft-footer">
                <div className="organizer-save">
                  <p className={`note-status is-${noteAccess.message ? 'held' : noteView.status}`} role="status">
                    <span className="note-status-dot" aria-hidden="true" />
                    {noteAccess.message ?? ({
                      loading: L(locale, '正在加载笔记', 'Loading draft…'),
                      unavailable: L(locale, '笔记暂不可编辑', 'Draft unavailable'),
                      saved: L(locale, '已保存', 'Saved'),
                      editing: L(locale, '等待自动保存', 'Unsaved changes…'),
                      saving: L(locale, '正在保存', 'Saving…'),
                      failed: L(locale, '自动保存失败', 'Autosave failed'),
                      conflict: L(locale, '有来自另一个窗口的修改', 'Modified in another window'),
                    })[noteView.status]}
                  </p>
                  {canEditNote && ['editing', 'failed'].includes(noteView.status) && <button type="button" className="ghost" disabled={busy}
                    onClick={() => void perform(() => noteEditor.save())}>{noteView.status === 'failed' ? L(locale, '重试', 'Retry') : L(locale, '立即保存', 'Save now')}</button>}
                </div>
                {noteView.message && <p className="error organizer-save-error" role="alert">{noteView.message}</p>}
                <div className="actions">
                  {canEditNote && organizer?.undoRevision === reading.noteRevision && noteView.status === 'saved' && organizer?.undoRevision !== undefined &&
                    <button type="button" className="ghost" disabled={busy || buildingCandidate} onClick={() => void perform(async () => {
                      const { note: saved } = await api<NoteSaveResult>(path + '/organizer/undo', token, { revision: organizer.undoRevision });
                      noteEditor.load(saved);
                      setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
                      setOrganizer(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                      notifyLibraryChanged();
                      onChanged();
                    })}>{note.trim() ? L(locale, '撤回更新', 'Undo update') : L(locale, '恢复已删除的笔记', 'Restore deleted note')}</button>}
                  {noteDestination !== 'local' && <button type="button" className="primary" disabled={!canPublishDraft}
                    aria-haspopup={noteDestination === 'notion' ? 'dialog' : undefined} onClick={publishDraft}>{publishLabel}</button>}
                </div>
              </footer>}
            </section>;

  return <>
    <main className="reader-pane">
      {!centerNote && splitHeader}
      {!centerNote && !splitHeader && isPdf && (
        <header className="pdf-document-heading">
          <PaneGrip pane="reader" title={L(locale, '拖动阅读栏', 'Move reader pane')} />
          <h2 data-copy-title={libraryTitle || reading.source.title} title={libraryTitle || reading.source.title}>{libraryTitle || reading.source.title}</h2>
        </header>
      )}
      {!reading || (!centerNote && !archiveVersion) ? (
        <div className="reader-load-message" role="status">
          <span>{loadError || L(locale, '正在打开资料…', 'Opening source…')}</span>
          {loadError && <button type="button" className="tool-btn" onClick={openReading}><RefreshCw size={14} /> {L(locale, '重试', 'Retry')}</button>}
        </div>
      ) : centerNote ? <div className="center-note">{draftPanel}</div> : isPdf ? (
        <Suspense fallback={<div className="muted" aria-busy="true">{L(locale, '加载 PDF…', 'Loading PDF…')}</div>}>
        <PdfViewer
          sideBySide={sideBySide}
          stacked={!!splitHeader && !sideBySide}
          active={active}
          locale={locale}
          sourceId={sourceId}
          token={token}
          annotations={reading.annotations}
          activeAnnotationId={toolbar?.mode === 'edit' ? toolbar.annotation.id : undefined}
          toolbarOpen={Boolean(toolbar)}
          locateTarget={pdfLocate}
          citeFlash={pdfCiteFlash}
          onOpenExternal={openExternalHref}
          onToolbar={setToolbar}
          onOpenAnnotation={openAnnotation}
          onDrawingsSaved={handlePdfDrawingsSaved}
          onIndexStatus={setPdfIndex}
          onMetadataTitle={recordPdfTitle}
          onNotice={setNotice}
          onError={setError}
        />
        </Suspense>
      ) : inLiveWeb && reading ? (
        <WebLiveViewer
          ref={webLiveRef}
          key={reading.source.id}
          locale={locale}
          initialUrl={webLiveUrl || reading.source.url}
          rootUrl={reading.source.url}
          annotations={reading.annotations}
          hasOfflineArchive={!isLinkOnlyWeb}
          savingSnapshot={savingSnapshot}
          onToolbar={setToolbar}
          onOpenAnnotation={openAnnotation}
          onSaveSnapshot={snap => void handleSaveLiveSnapshot(snap)}
          onRestoreOffline={savedWebVersion ? () => void restoreOfflineText() : undefined}
          onSwitchToArchive={() => { setToolbar(null); setWebViewMode('archive'); }}
          onOpenExternal={desktopBridge?.openExternal ? url => void desktopBridge.openExternal!(url) : undefined}
          onNotice={setNotice}
          onAskImage={img => void attachImageToChat({ ...img, pageUrl: img.referer })}
          canCaptureRect={Boolean(desktopBridge?.captureRect)}
          onCaptureRect={(rect, pageUrl) => handleCaptureViewportRect(rect, pageUrl)}
        />
      ) : (
        <div className="md-shell">
          <div className="reader-subbar" data-liquid-glass={readerMode === 'read' ? 'control' : 'navigation'}>
            <div className="subbar-group">
              <PaneGrip pane="reader" title={L(locale,'拖动阅读栏','Move reader pane')}/>
              {isWeb && desktopBridge && (
                <div className="seg-group">
                  <button className="seg-btn reader-icon" title={L(locale, '在线', 'Live')} aria-label={L(locale, '在线', 'Live')} aria-pressed={false} onClick={() => { setToolbar(null); setWebLiveUrl(reading?.source.url || ''); setWebViewMode('live'); }}>
                    <Globe size={16} strokeWidth={1.8} />
                  </button>
                  <button className="seg-btn reader-icon" title={L(locale, '离线', 'Offline')} aria-label={L(locale, '离线', 'Offline')} aria-pressed={true}>
                    <FileText size={16} strokeWidth={1.8} />
                  </button>
                </div>
              )}
              {headings.length > 0 && (
                <button className="tool-btn reader-icon" title={t(locale, 'pdf.outline')} aria-label={t(locale, 'pdf.outline')} aria-pressed={showOutline} onClick={() => setShowOutline(v => !v)}>
                    <ListTree size={16} strokeWidth={1.8} />
                </button>
              )}
              {isWeb && reading?.source.url && (
                <CopyLinkButton url={reading.source.url} locale={locale} className="icon-btn sm" iconOnly />
              )}
              {isWeb && !desktopBridge && reading?.source.url && (
                <button className="tool-btn reader-icon" title={L(locale, '打开原网页', 'Open Original')} aria-label={L(locale, '打开原网页', 'Open Original')} onClick={() => window.open(reading.source.url, '_blank', 'noopener,noreferrer')}>
                    <ExternalLink size={16} strokeWidth={1.8} />
                </button>
              )}
              {(reading?.source.kind === 'markdown' || (isWeb && !isLinkOnlyWeb)) && (
                <div className="seg-group">
                  <button className="seg-btn reader-icon" title={L(locale, '阅读', 'Read')} aria-label={L(locale, '阅读', 'Read')} aria-pressed={readerMode === 'read'} onClick={() => setReaderMode('read')}>
                    <Eye size={16} strokeWidth={1.8} />
                  </button>
                  <button className="seg-btn reader-icon" title={isWeb ? L(locale, '编辑', 'Edit') : L(locale, '源码', 'Source')} aria-label={isWeb ? L(locale, '编辑', 'Edit') : L(locale, '源码', 'Source')} aria-pressed={readerMode === 'source'} onClick={() => { setToolbar(null); setReaderMode('source'); }}>
                    <Code2 size={16} strokeWidth={1.8} />
                  </button>
                </div>
              )}
              {isLocalFile && (
                <button className="icon-btn sm" title={L(locale, '从磁盘重新读取最新文件', 'Reload from disk')} disabled={busy}
                  onClick={() => void perform(async () => { await api(`${path}/reload`, token, {}); await load(); onChanged(); setNotice(L(locale, '已同步磁盘最新版本', 'Reloaded latest file from disk')); })}>
                  <RefreshIcon busy={busy}/>
                </button>
              )}
            </div>
            <div className="subbar-group">
              {readerMode === 'read' && desktopBridge?.captureRect && (
                <button
                  type="button"
                  className="tool-btn reader-icon"
                  aria-label={L(locale, '区域截图', 'Snip')} aria-pressed={mdCaptureMode}
                  title={L(locale, '框选文档区域截图以向 AI 提问 (Esc 取消)', 'Snip a region of this document to ask AI (Esc to cancel)')}
                  onClick={() => {
                    setToolbar(null);
                    setMdCaptureMode(v => !v);
                  }}
                >
                  <Crop size={16} strokeWidth={1.8} />
                </button>
              )}
              <button className="icon-btn sm" title={L(locale, '缩小字号', 'Decrease font size')} onClick={() => setFontSize(s => Math.max(13, s - 1))}>
                <Minus size={14} strokeWidth={1.8} />
              </button>
              <span className="mono muted tabular">{fontSize}px</span>
              <button className="icon-btn sm" title={L(locale, '放大字号', 'Increase font size')} onClick={() => setFontSize(s => Math.min(22, s + 1))}>
                <Plus size={14} strokeWidth={1.8} />
              </button>
              <button className="icon-btn sm" aria-pressed={showMdFind} title={L(locale, '文档内搜索 (Ctrl+F)', 'Find in document (Ctrl+F)')}
                onClick={() => { setShowMdFind(v => !v); requestAnimationFrame(() => mdFindInputRef.current?.focus()); }}>
                <Search size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <div className="md-body">
            {showOutline && headings.length > 0 && (
              <nav className="outline-drawer" aria-label={L(locale, '文档目录', 'Document outline')}>
                <div className="drawer-label">{L(locale, '文档目录', 'Outline')}</div>
                {headings.map(item => (
                  <button key={item.id} className={`outline-item level-${item.level}`}
                    onClick={() => articleRef.current?.querySelector(`[data-heading="${item.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
                    <span className="outline-text">{item.text}</span>
                  </button>
                ))}
              </nav>
            )}

            <div className="md-stage">
              {showMdFind && (
                <div data-liquid-glass="popover" className="find-bar">
                  <Search size={14} strokeWidth={1.8} />
                  <input
                    ref={mdFindInputRef}
                    placeholder={L(locale, '在正文中查找…', 'Find in text…')}
                    value={mdFindQuery}
                    onChange={e => setMdFindQuery(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && mdMatches.length) {
                        const next = (mdMatchIdx + (e.shiftKey ? -1 : 1) + mdMatches.length) % mdMatches.length;
                        setMdMatchIdx(next);
                        mdMatches[next]?.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                      }
                    }}
                  />
                  <span className="mono muted tabular">
                    {mdFindQuery.trim() ? (mdMatches.length ? `${mdMatchIdx + 1}/${mdMatches.length}` : L(locale, '无匹配', 'No match')) : ''}
                  </span>
                  <button type="button" className="icon-btn sm" disabled={!mdMatches.length} title={L(locale, '上一处匹配', 'Previous match')} aria-label={L(locale, '上一处匹配', 'Previous match')} onClick={() => {
                    const next = (mdMatchIdx - 1 + mdMatches.length) % mdMatches.length;
                    setMdMatchIdx(next);
                    mdMatches[next]?.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}><ChevronUp size={14} /></button>
                  <button type="button" className="icon-btn sm" disabled={!mdMatches.length} title={L(locale, '下一处匹配', 'Next match')} aria-label={L(locale, '下一处匹配', 'Next match')} onClick={() => {
                    const next = (mdMatchIdx + 1) % mdMatches.length;
                    setMdMatchIdx(next);
                    mdMatches[next]?.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}><ChevronDown size={14} /></button>
                  <button type="button" className="icon-btn sm" title={L(locale, '关闭搜索', 'Close find')} aria-label={L(locale, '关闭搜索', 'Close find')} onClick={() => { setShowMdFind(false); setMdFindQuery(''); }}><X size={14} /></button>
                </div>
              )}

              {readerMode === 'read' ? (
                <div className="prose-scroller" onScroll={() => setToolbar(null)} onMouseDownCapture={event => {
                  if (event.button === 0) archiveSelectionStarted.current = true;
                }}>
                  <article ref={articleRef} className="prose" style={{ fontSize }}>
                    <DocumentMarkdown
                      markdown={markdown}
                      token={token}
                      sourceUrl={reading?.source.url}
                      onOpenLink={handleOpenMarkdownLink}
                      onOpenExternal={openExternalHref}
                      onAskImage={handleDocumentAskImage}
                      locale={locale}
                    />
                  </article>
                </div>
              ) : (
                <div className="source-editor">
                  <textarea value={editBody} onChange={e => setEditBody(e.target.value)} />
                  <div className="actions">
                    <button className="primary" disabled={busy || editBody === markdown} onClick={() => void perform(async () => {
                      await api(`${path}/archive`, token, { markdown: editBody, baseVersion: archiveVersion }, 'PUT');
                      await load();
                      onChanged();
                      setReaderMode('read');
                      setNotice(isLocalFile ? L(locale, '已保存并写回本地文件', 'Saved and synced to disk') : L(locale, '已保存新版本', 'Saved new version'));
                    })}><Save size={15} strokeWidth={1.8} /> {L(locale, '保存正文', 'Save')}</button>
                    <button onClick={() => { setEditBody(markdown); setReaderMode('read'); }}>{L(locale, '取消', 'Cancel')}</button>
                  </div>
                </div>
              )}
              <RegionCaptureOverlay
                locale={locale}
                active={active && mdCaptureMode && readerMode === 'read'}
                onCancel={() => setMdCaptureMode(false)}
                onCapture={rect => {
                  setMdCaptureMode(false);
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      handleCaptureViewportRect(rect);
                    });
                  });
                }}
              />
            </div>
          </div>
        </div>
      )}
    </main>

    {guideId && readingArticle && <Suspense fallback={null}>
      <ReadingGuide key={guideId} locale={locale} sourceId={sourceId} section={section}
        selecting={toolbar?.mode === 'create'} count={reading.annotations.length} ai={!!ai}
        open={setSection} finish={endGuide} />
    </Suspense>}
    <FloatingToolbar
      onOpenExternal={openExternalHref}
      translationToken={translateSelection && active ? token : undefined}
      locale={locale}
      state={active ? toolbar : null}
      busy={busy}
      onHighlight={handleToolbarHighlight}
      onComment={handleToolbarComment}
      onAskAI={handleToolbarAskAI}
      onCollect={toolbar?.mode === 'edit' ? undefined : collectToolbarMaterial}
      onDelete={handleToolbarDelete}
      onClose={() => setToolbar(null)}
    />

    <div className={`inspector-group${swapInspector ? ' is-swapped' : ''}${showRight ? ' is-open' : ' is-closed'}`}>
      {showRight && !fillStudio && (
        <PaneResizer
          locale={locale}
          side={swapInspector ? 'left' : 'right'}
          value={rightWidth}
          min={MIN_INSPECTOR_WIDTH}
          max={rightMax}
          defaultValue={rightDefault}
          onChange={onRightWidthChange}
        />
      )}
      <div
        className="inspector-drawer"
        data-open={showRight}
        style={{ width: showRight ? rightWidth : 0 }}
        aria-hidden={!showRight}
        inert={!showRight}
      >
      <aside className="inspector" data-standalone={standalone || undefined} style={{ width: `calc(${rightWidth}px - 2 * var(--pane-gutter))` }} aria-label={L(locale, '批注、问答、收录与笔记', 'Notes, Chat, Saved & Draft')}>
        {!standalone && <header className="studio-header">
          <PaneGrip pane="studio" title={L(locale, '拖动工作台', 'Move studio pane')} />
          <nav data-liquid-glass="navigation" className={centerNote ? 'tabs note-in-center' : 'tabs'} aria-label={L(locale, '精读工作台', 'Reading Studio')}>
            <span className="tab-pill" style={{ transform: `translateX(${SECTION_INDEX[section] * 100}%)` }} />
            <button draggable onDragStart={e => startPaneDrag(e, 'studio')} aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}>
              <Highlighter size={14} strokeWidth={1.7} />
              <span>{t(locale, 'tab.annotations')}</span>
            </button>
            <button draggable onDragStart={e => startPaneDrag(e, 'studio')} aria-pressed={section === 'questions'} onClick={() => setSection('questions')}>
              <MessageSquare size={14} strokeWidth={1.7} />
              <span>{t(locale, 'tab.questions')}</span>
            </button>
            {!centerNote && <button draggable onDragStart={e => startPaneDrag(e, 'studio')} aria-pressed={section === 'note'} onClick={() => setSection('note')}>
              <PenLine size={14} strokeWidth={1.7} />
              <span>{L(locale, '笔记', 'Note')}</span>
            </button>}
          </nav>
        </header>}

        <div className="inspector-body">
          {error && section !== 'questions' && <p className="error inspector-banner" role="alert">{error}</p>}
          <Presence show={!!notice}><p className="notice inspector-banner" role="status">{notice}</p></Presence>

          <div className="inspector-panes">
          {reading && section === 'annotations' && <div className="inspector-pane is-annotations"><section className="stack">
            <div className="study-subtabs" role="group" aria-label={L(locale, '摘记分类', 'Clippings view')}>
              <button
                type="button"
                className="study-subtab-btn"
                aria-pressed={studySubTab === 'highlights'}
                onClick={() => setStudySubTab('highlights')}
              >
                <span>{t(locale, 'tab.highlights')}</span>
              </button>
              <button
                type="button"
                className="study-subtab-btn"
                aria-pressed={studySubTab === 'saved'}
                onClick={() => setStudySubTab('saved')}
              >
                <span>{t(locale, 'tab.saved')}</span>
              </button>
            </div>

            {studySubTab === 'highlights' ? <>
              {reading.annotations.length === 0 && (
                <p className="muted empty-pad">
                  {L(locale, '划选正文以添加高亮', 'Select text to highlight')}
                </p>
              )}
              {reading.annotations.map(item => <AnnotationCard key={item.id} edits={annotationEdits} locale={locale} annotation={item} token={token} busy={busy}
                insertImage={canEditNote && !noteView.conflict ? () => insertImage(item.anchor, item.comment) : undefined}
                ocrEnabled={hubStatus.ocrEnabled}
                autoFocus={focusAnnotationId === item.id} locate={() => locateAnchor(item.anchor)}
                askAbout={() => { setSelection(item.anchor); setSection('questions'); }}
                ocrAsset={async asset => {
                  const res = await api<{ text: string }>('/v1/ocr/formula', token, { asset, kind: 'formula' });
                  return res.text;
                }}
                update={patch => void runAnnotationAction(() => annotationEdits.save(item.id, patch, async change => {
                  const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, change, 'PUT');
                  const saved = annotations.find(a => a.id === item.id);
                  if (!saved) throw new Error(L(locale, '批注已移除', 'Annotation removed'));
                  setReading(cur => cur && { ...cur, annotations: cur.annotations.map(a => a.id === saved.id ? saved : a) });
                  onChanged();
                  if (change.comment !== undefined) setNotice(L(locale, '批注已保存', 'Note saved'));
                }))}
                remove={() => void runAnnotationAction(async () => {
                  if (item.anchor.chat && !confirmChatAnnotationRemoval(item, locale === 'en')) return;
                  const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
                  setReading(cur => cur && { ...cur, annotations });
                  onChanged();
                })} />)}
            </> : (
              <div className="stack saved-tab-body">
                <div className="saved-filter-bar">
                  {([
                    ['all', `${t(locale, 'saved.all')} (${reading.insights.length})`],
                    ['cards', `${t(locale, 'saved.cards')} (${reading.insights.filter(i => Boolean(i.provenance)).length})`],
                    ['answers', `${t(locale, 'saved.answers')} (${reading.insights.filter(i => !i.provenance).length})`],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`saved-filter-pill${savedFilter === key ? ' active' : ''}`}
                      aria-pressed={savedFilter === key}
                      onClick={() => setSavedFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {(() => {
                  const list = reading.insights.slice().reverse().filter(item => (
                    savedFilter === 'cards' ? Boolean(item.provenance)
                      : savedFilter === 'answers' ? !item.provenance
                        : true
                  ));
                  if (list.length === 0) {
                    return (
                      <div className="chat-empty-state">
                        <div className="chat-empty-icon"><Bookmark size={20} /></div>
                        <h3>
                          {savedFilter === 'cards'
                            ? L(locale, '还没有知识卡', 'No Knowledge Cards Yet')
                            : savedFilter === 'answers'
                              ? L(locale, '还没有收录回答', 'No Saved Replies Yet')
                              : L(locale, '暂无收录内容', 'Nothing Saved Yet')}
                        </h3>
                      </div>
                    );
                  }
                  return list.map(item => (
                    <SavedInsightCard
                      key={item.id}
                      locale={locale}
                      item={item}
                      turns={reading.turns}
                      busy={busy}
                      readEvidence={() => api<CardEvidence[]>(`${path}/knowledge-cards/${item.id}/evidence`, token)}
                      onCite={handleSelectCitation}
                      onInsert={() => insertInsight(insightMarkdown(item, reading.turns))}
                      onDelete={() => void perform(async () => {
                        setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                        onChanged();
                      })}
                    />
                  ));
                })()}
              </div>
            )}
          </section></div>}

          {reading && chatOpened && (
            <div
              className="inspector-pane is-chat"
              data-active={section === 'questions'}
              aria-hidden={section !== 'questions'}
              inert={section !== 'questions'}
            >
            <ChatPassages.Provider value={chatPassagesValue}>
            <ChatPanel
              key={chatSessionId ?? 'original'}
              active={active && showRight && section === 'questions'}
              locale={locale}
              sourceTitle={libraryTitle ?? reading.source.title}
              sourceKind={reading.source.kind}
              hasAnnotations={reading.annotations.length > 0}
              turns={visibleTurns}
              sessionTitle={chatProject?.conversations.find(item => item.id === chatSessionId)?.title
                || (chatSessionId ? L(locale, '新会话', 'New chat') : undefined)}
              onNewSession={createChatSession}
              onOpenHistory={() => onOpenHistory(sourceId, chatSessionId)}
              insights={reading.insights}
              hubStatus={hubStatus}
              token={token}
              busy={chatBusy}
              ephemeralMode={ephemeralMode}
              onToggleEphemeral={toggleTemporaryChat}
              focusComposerSeq={focusComposerSeq}
              replacingTurnId={replacingTurnId}
              onEditTurn={(turn, nextQuestion) => { void editTurn(turn, nextQuestion); }}
              onRegenerateTurn={regenerateTurn}
              onSwitchTurnRevision={(turnId, index) => { void switchTurnRevision(turnId, index); }}
              onWithdrawPending={() => pendingStream.current?.abort()}
              onDeleteTurn={turnId => {
                if (ephemeralMode) {
                  setEphemeralTurns(cur => cur.filter(t => t.id !== turnId));
                  return;
                }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}`, token, undefined, 'DELETE')).reading);
                  onChanged();
                  void onChatProjectsChanged();
                });
              }}
              onClearTurns={() => {
                if (ephemeralMode) { setEphemeralTurns([]); return; }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns?sessionId=${chatSessionId ?? 'original'}`, token, undefined, 'DELETE')).reading);
                  onChanged();
                  void onChatProjectsChanged();
                });
              }}
              activeModel={activeModel}
              onSelectModel={handleSelectModel}
              reasoningEffort={reasoningEffort}
              onChangeReasoningEffort={handleChangeEffort}
              streamStatus={streamStatus}
              streamSteps={streamSteps}
              selection={selection}
              question={question}
              setQuestion={setQuestion}
              streaming={streaming}
              pendingQuestion={pendingQuestion}
              pendingSelection={pendingSelection}
              preview={chatPreview}
              queuedQuestions={queuedQuestions}
              onRemoveQueued={qid => updateQueue(items => items.filter(item => item.input.id !== qid))}
              onStartQueued={startQueuedQuestion}
              distillCard={distillCard}
              distillPartial={distillPartial}
              evidence={evidence}
              chatError={chatError?.message || (section === 'questions' ? error : '')}
              onRetryError={chatError?.retryItem && composerRef.current.question === chatError.retryItem.input.question &&
                composerRef.current.selection === chatError.retryItem.input.selection ? () => {
                const retry = chatError.retryItem!;
                setChatError(null);
                composerRef.current = { question: '', selection: undefined };
                setQuestion('');
                setSelection(undefined);
                void sendQuestionNow(retry);
              } : undefined}
              onDismissError={() => { setChatError(null); setError(''); chatPreview.finish(); }}
              onSelectCitation={handleSelectCitation}
              onOpenWebCitationUrl={openExternalHref}
              onImportWebCitation={onImportWebUrl}
              onAttachImage={img => void attachImageToChat(img)}
              onCloseEvidence={() => {
                setEvidence(undefined);
                setPdfCiteFlash(null);
                citationCleanup.current?.();
              }}
              onClearSelection={() => setSelection(undefined)}
              onSubmitQuestion={submitQuestion}
              onStopStream={() => pendingStream.current?.abort()}
              onSaveInsight={(turn, text) => void perform(async () => {
                setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text, createdAt: turn.createdAt })).reading);
                onChanged();
                setNotice(L(locale, '已收录至「摘记 · 收录」', 'Saved to Clippings · Saved'));
              })}
              onCollectTurn={(turn, excerpt) => collectMaterial({ kind: 'answer', turnId: turn.id, createdAt: turn.createdAt, ...(excerpt ? { excerpt } : {}) })}
              onCollectSelection={anchor => collectMaterial({ kind: 'selection', anchor })}
              onInsertInsightToNote={insertInsight}
              onOpenSavedTab={() => { setSection('annotations'); setStudySubTab('saved'); }}
              onDistill={runDistill}
              onCancelDistill={() => pendingStream.current?.abort()}
              onDismissDistillCard={() => setDistillCard(undefined)}
              onLocateCitation={locateCitation}
              onOpenLibraryCitation={openCitationSource}
              onOpenModelSettings={onOpenSettings}
            /></ChatPassages.Provider>
            </div>
          )}

          {reading && section === 'note' && <div className="inspector-pane is-note"><section className={`organizer-workbench${wideDraft ? ' is-expanded' : ''}${!materialsExpanded ? ' is-materials-collapsed' : ''}`}
            aria-label={L(locale, '整理工作台', 'Reading organizer')} onKeyDown={event => {
              if (wideDraft && event.key === 'Escape') setWideDraft(false);
            }}>
            {basisPanel}
            {draftPanel}
          </section></div>}
          </div>
        </div>
      </aside>
      </div>
    </div>
    {showNotionPublish && <NotionPublishDialog locale={locale} prepare={prepareNotion} publish={publishNotion}
      onClose={() => setShowNotionPublish(false)} onOpenPage={openExternalHref} />}
  </>;
});

function PaneResizer({ locale, side, value, min, max, defaultValue, onChange }: {
  locale: Locale;
  side: 'left' | 'right';
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange: (next: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanupDragRef.current?.(); }, []);
  const clamp = (width: number) => Math.max(min, Math.min(max, width));
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-orientation="vertical"
      aria-label={side === 'left' ? L(locale, '调整左侧栏宽度（双击重置）', 'Resize left sidebar (double-click to reset)') : L(locale, '调整右侧栏宽度（双击重置）', 'Resize right pane (double-click to reset)')}
      title={L(locale, '拖动调整宽度，双击恢复默认', 'Drag to resize, double-click to reset')}
      className={`pane-resizer is-${side}${dragging ? ' dragging' : ''}`}
      onDoubleClick={() => onChange(clamp(defaultValue))}
      onKeyDown={e => {
        const direction = side === 'left' ? 1 : -1;
        const widths: Record<string, number> = { ArrowLeft: value - direction * 16, ArrowRight: value + direction * 16, Home: min, End: max };
        if (!(e.key in widths)) return;
        e.preventDefault();
        onChange(clamp(widths[e.key]!));
      }}
      onPointerDown={e => {
        e.preventDefault();
        cleanupDragRef.current?.();
        const startX = e.clientX;
        const startW = value;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        setDragging(true);
        document.body.classList.add('is-resizing-pane');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        const onMove = (ev: PointerEvent) => {
          const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
          onChange(clamp(Math.round(startW + delta)));
        };
        const onUp = () => {
          cleanupDragRef.current = null;
          setDragging(false);
          document.body.classList.remove('is-resizing-pane');
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          el.removeEventListener('pointermove', onMove);
          el.removeEventListener('pointerup', onUp);
          el.removeEventListener('pointercancel', onUp);
        };
        cleanupDragRef.current = onUp;
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onUp);
      }}
    />
  );
}

function AnnotationCard({ edits, locale, annotation, token, busy, ocrEnabled, autoFocus, update, remove, locate, askAbout, ocrAsset, insertImage }: {
  edits: AnnotationEdits; locale: Locale; annotation: Annotation; token: string; busy: boolean; ocrEnabled: boolean; autoFocus: boolean;
  update: (patch: { comment?: string; color?: HighlightColor }) => void; remove: () => void;
  insertImage?: () => void;
  locate: () => void; askAbout: () => void; ocrAsset: (asset: string) => Promise<string>;
}) {
  const subscribe = useCallback((fn: () => void) => edits.subscribe(annotation.id, fn), [edits, annotation.id]);
  const draft = useSyncExternalStore(subscribe, () => edits.draft(annotation.id));
  const comment = draft ?? annotation.comment;
  const [ocring, setOcring] = useState(false);
  const [ocrErr, setOcrErr] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const activeColor = annotation.color || 'amber';
  const dirty = draft !== undefined;
  const hasComment = Boolean(annotation.comment.trim() || comment.trim());
  const saveIfDirty = () => {
    if (dirty) update({ comment });
  };
  return <article id={'annotation-' + annotation.id} className={'card stack' + (autoFocus ? ' annotation-current' : '')}>
    {annotation.anchor.imageAsset && <button className="annotation-jump" onClick={locate} aria-label={L(locale, '定位框选区域', 'Locate marked region')}><AssetImage asset={annotation.anchor.imageAsset} token={token} locale={locale} /></button>}
    <blockquote className={`quote-${activeColor}`}>
      <button className="annotation-jump" type="button" onClick={locate} title={L(locale, '定位来源', 'Locate source')}>
      {annotation.anchor.chat && <span className="muted">{L(locale, '对话', 'Chat')} · </span>}
      {annotation.anchor.page && <span className="mono muted">p.{annotation.anchor.page} · </span>}
      {annotation.anchor.pageUrl && (
        <span className="ann-page-url mono muted" title={annotation.anchor.pageUrl}>
          {(() => { try { const u = new URL(annotation.anchor.pageUrl); return decodeURIComponent(u.pathname).replace(/^\/|\/$/g, '') || u.hostname; } catch { return annotation.anchor.pageUrl; } })()} ·{' '}
        </span>
      )}
      {annotation.anchor.exact}</button>
    </blockquote>
    {comment.includes('$') && (
      <div className="comment-math-preview">
        <RichText locale={locale} text={comment} citations={[]} onCite={() => {}} />
      </div>
    )}
    <textarea
      ref={ref}
      rows={2}
      aria-label={L(locale, '批注内容', 'Annotation note')}
      placeholder={L(locale, '添加批注…', 'Add a note…')}
      value={comment}
      onChange={e => edits.edit(annotation.id, e.target.value)}
      onBlur={saveIfDirty}
      onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          saveIfDirty();
        }
      }}
    />
    {ocrErr && <p className="error">{ocrErr}</p>}
    <div className="card-footer">
      <div className="swatches">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={locale === 'en' ? COLOR_NAMES[color][1] : COLOR_NAMES[color][0]} aria-pressed={activeColor === color} disabled={busy} onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        {annotation.anchor.imageAsset && <button type="button" className="tool-btn" disabled={busy || !insertImage} onClick={insertImage}>
          <PenLine size={14} />{L(locale, '插入笔记', 'Insert into note')}
        </button>}
        {annotation.anchor.imageAsset && ocrEnabled && (
          <button type="button" className="icon-btn sm" disabled={busy || ocring} title={L(locale, '识别截图中的公式 / 文字为 LaTeX', 'Recognize formula / text as LaTeX')} aria-label={L(locale, '公式识别', 'Recognize formula')}
            onClick={() => {
              setOcrErr('');
              setOcring(true);
              void ocrAsset(annotation.anchor.imageAsset!)
                .then(text => {
                  const cur = edits.draft(annotation.id) ?? comment;
                  edits.edit(annotation.id, cur.trim() ? `${cur.trimEnd()}\n\n${text}` : text);
                })
                .catch(err => setOcrErr(err instanceof Error ? err.message : L(locale, '公式识别失败', 'Formula OCR failed')))
                .finally(() => setOcring(false));
            }}>
            <Sigma size={14} />
          </button>
        )}
        <button type="button" className="icon-btn sm" title={L(locale, '围绕此批注追问 AI', 'Ask AI about this highlight')} aria-label={L(locale, '围绕此批注追问 AI', 'Ask AI about this highlight')} onClick={askAbout}><MessageSquare size={14} /></button>

        {confirmDelete ? (
          <>
            <button type="button" className="chat-action-btn danger" disabled={busy} onClick={() => { setConfirmDelete(false); remove(); }}>
              {L(locale, '确认删除', 'Delete')}
            </button>
            <button type="button" className="chat-action-btn" onClick={() => setConfirmDelete(false)}>
              {L(locale, '取消', 'Cancel')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="icon-btn sm danger"
            title={L(locale, '删除高亮', 'Delete highlight')}
            aria-label={L(locale, '删除高亮', 'Delete highlight')}
            onClick={() => { if (hasComment) setConfirmDelete(true); else remove(); }}
          >
            <Trash2 size={14} />
          </button>
        )}
        {dirty && <button type="button" disabled={busy} onClick={saveIfDirty}>{L(locale, '保存', 'Save')}</button>}
      </div>
    </div>
  </article>;
}

createRoot(document.getElementById('root')!).render(<App />);
