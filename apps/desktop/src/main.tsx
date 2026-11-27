import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, FormEvent, MouseEvent as ReactMouseEvent } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeftRight, ArrowUpRight, Bookmark, BookOpen, Check, ChevronDown, ChevronUp, Code2, Columns2, Columns3, Copy, ExternalLink, Eye,
  FileText, Globe, Highlighter, History, LayoutPanelLeft, Link2, ListTree, MapPin, Maximize2, MessageSquare, Minus, PanelLeft, PanelRight,
  Pencil, PenLine, Plus, RefreshCw, Save, Search, Settings2, Sigma, Trash2, Upload, X,
} from 'lucide-react';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, MAX_NOTE_CHARS, MAX_QUOTE_CHARS, PDF_PENDING_ARCHIVE, REVIEW_EVERY_SEND_KEY, WEB_LIVE_ARCHIVE, insightMarkdown, reasoningProfile } from '../../../shared/protocol.ts';
import { createNoteEditor, insertCandidateSelection } from '../../../shared/note-editor.ts';
import type {
  Anchor, Annotation, AnswerEvent, CardProvenance, Citation, ContextPreview, HighlightColor, HubStatus,
  NoteSaveResult, NotionExportResult, NotionExportTarget, Question, Reading, ReasoningEffort, SearchHit, Source, SourceSummary, SynthesizeEvent,
} from '../../../shared/protocol.ts';
import { ChatPanel, SavedInsightCard, type QueuedQuestion } from './ChatPanel.tsx';
import { FloatingToolbar, type FloatingToolbarState } from './FloatingToolbar.tsx';
import { DocumentMarkdown, RichText } from './MarkdownView.tsx';
import { AssetImage, PdfViewer, type PdfCiteFlash } from './PdfViewer.tsx';
import { SettingsModal, type ColorPalette } from './SettingsModal.tsx';
import { WebLiveViewer, type LivePageSnapshot, type WebLiveViewerHandle } from './WebLiveViewer.tsx';
import { L, t, type Locale } from './i18n.ts';
import './desktop.css';

type Section = 'annotations' | 'questions' | 'saved' | 'note';
type SidebarTab = 'library' | 'chats';
type LayoutPreset = 'classic' | 'swapped' | 'focus' | 'zen';
type FilterKind = 'all' | 'web' | 'pdf' | 'markdown';
type ThemeMode = 'system' | 'light' | 'dark';

interface DesktopBridge {
  copyToken: () => Promise<boolean>;
  copyImage?: (dataUrl: string) => Promise<boolean>;
  openExternal?: (url: string) => Promise<boolean>;
  pickMarkdownFile: () => Promise<string | null>;
  pickPdfFile: () => Promise<string | null>;
  pickDirectory: () => Promise<string | null>;
  setTheme: (mode: ThemeMode) => Promise<void>;
}

const desktopBridge = (window as unknown as { pellucidDesktop?: DesktopBridge }).pellucidDesktop;
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, saved: 2, note: 3 };
const COLOR_NAMES: Record<HighlightColor, [string, string]> = {
  amber: ['琥珀黄', 'Amber'],
  sage: ['苔藓绿', 'Sage'],
  sky: ['晴空蓝', 'Sky'],
  rose: ['珊瑚红', 'Rose'],
};
const CITE_LABELS: Record<Citation['kind'], [string, string]> = {
  selection: ['引自选区', 'Selection'],
  document: ['引自', 'Quoted from'],
  annotation: ['引自批注', 'Note'],
  insight: ['引自收录', 'Saved Q&A'],
};

type DeliveryApproval = { destination?: string; page?: string; images?: string[] };
function readDeliveryApproval(key: string): DeliveryApproval {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

async function hubRequest(path: string, token: string, init: RequestInit = {}, acceptConflict = false) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (!res.ok && !(acceptConflict && res.status === 409)) {
    const err = await res.json().catch(() => null);
    throw new Error(err?.message || `服务返回 HTTP ${res.status}`);
  }
  return res;
}

async function api<T>(path: string, token: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
  const res = await hubRequest(path, token, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return res.json();
}

async function consumeSSE<T>(response: Response, onEvent: (event: T) => void) {
  if (!response.body) throw new Error('模型响应无法读取');
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  const reader = stream.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      onEvent(JSON.parse(value.data) as T);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// Text-index anchoring inside Markdown/Web reader pane
function buildTextIndex(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let text = '';
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data;
    if (!data) continue;
    const start = text.length;
    text += data;
    segments.push({ node, start, end: text.length });
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  const pageHash = (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
  return { text, segments, pageHash };
}

function makeAnchor(range: Range, root: HTMLElement): Anchor | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const { text, segments, pageHash } = buildTextIndex(root);
  let start = -1;
  let end = -1;
  for (const seg of segments) {
    if (seg.node === range.startContainer) start = seg.start + range.startOffset;
    if (seg.node === range.endContainer) end = seg.start + range.endOffset;
  }
  if (start < 0 || end <= start) return null;
  const raw = text.slice(start, end);
  const exact = raw.trim();
  if (!exact || exact.length > MAX_QUOTE_CHARS) return null;
  const trimStart = start + raw.length - raw.trimStart().length;
  return {
    exact,
    start: trimStart,
    prefix: text.slice(Math.max(0, trimStart - 48), trimStart),
    suffix: text.slice(trimStart + exact.length, trimStart + exact.length + 48),
    pageHash,
  };
}

function stripMarkdownForMatch(raw: string): string {
  return raw
    .replace(/^##\s*第\s*\d+\s*页\s*\n+/, '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function locateCitationInRoot(root: HTMLElement, rawText: string): Range | null {
  const { segments } = buildTextIndex(root);
  const cleaned = stripMarkdownForMatch(rawText);
  const needle = cleaned.replace(/\s+/g, '').toLowerCase();
  if (needle.length < 4) return null;

  let compact = '';
  const map: Array<{ sIdx: number; offset: number }> = [];
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const data = segments[sIdx]!.node.data;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i]!;
      if (!/\s/.test(ch)) {
        compact += ch.toLowerCase();
        map.push({ sIdx, offset: i });
      }
    }
  }

  const makeSpan = (startIdx: number, endIdx: number): Range | null => {
    if (startIdx < 0 || endIdx <= startIdx || endIdx > map.length) return null;
    const first = map[startIdx]!;
    const last = map[endIdx - 1]!;
    const range = document.createRange();
    range.setStart(segments[first.sIdx]!.node, first.offset);
    range.setEnd(segments[last.sIdx]!.node, Math.min(segments[last.sIdx]!.node.data.length, last.offset + 1));
    return range;
  };

  const fullPos = compact.indexOf(needle);
  if (fullPos >= 0) return makeSpan(fullPos, fullPos + needle.length);

  for (const probeLen of [44, 28, 18]) {
    if (needle.length < probeLen) continue;
    const head = needle.slice(0, probeLen);
    const startPos = compact.indexOf(head);
    if (startPos < 0) continue;
    const tail = needle.slice(-probeLen);
    const maxEnd = Math.min(compact.length, startPos + Math.max(Math.round(needle.length * 1.5), needle.length + 240));
    const tailPos = compact.indexOf(tail, startPos + Math.min(probeLen, Math.floor(needle.length * 0.4)));
    if (tailPos >= 0 && tailPos + tail.length <= maxEnd) {
      return makeSpan(startPos, tailPos + tail.length);
    }
    return makeSpan(startPos, Math.min(compact.length, startPos + needle.length));
  }

  const sentences = cleaned.split(/(?<=[.!?。！？])\s+/).map(s => s.trim()).filter(s => s.length >= 12);
  for (const sent of sentences) {
    const sNeedle = sent.replace(/\s+/g, '').toLowerCase();
    const pos = compact.indexOf(sNeedle);
    if (pos >= 0) return makeSpan(pos, pos + sNeedle.length);
  }
  return null;
}

function locateInReader(anchor: Anchor, root: HTMLElement): Range | null {
  const { text, segments } = buildTextIndex(root);
  let pos = text.startsWith(anchor.exact, anchor.start) ? anchor.start : text.indexOf(anchor.exact);
  if (pos < 0) return null;
  const end = pos + anchor.exact.length;
  const first = segments.find(s => s.end > pos);
  const last = segments.find(s => s.end >= end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, Math.max(0, pos - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
  return range;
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

function App() {
  const [token, setToken] = useState(() => desktopBridge ? 'desktop' : localStorage.getItem('pellucid-token') || '');
  const [tokenInput, setTokenInput] = useState(() => desktopBridge ? '' : localStorage.getItem('pellucid-token') || '');
  const [connected, setConnected] = useState(false);
  const [hubStatus, setHubStatus] = useState<HubStatus>({ aiEnabled: false, ocrEnabled: false, notionEnabled: false, parserEnabled: false });
  const [authError, setAuthError] = useState('');

  // Mature desktop shell state: collapsible panels, theme, Liquid Glass settings, modals
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [winWidth, setWinWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  const [leftRatio, setLeftRatio] = useState(() => {
    const saved = Number(localStorage.getItem('pellucid-left-ratio'));
    return saved >= 0.12 && saved <= 0.32 ? saved : 0.18;
  });
  const [rightRatio, setRightRatio] = useState(() => {
    const saved = Number(localStorage.getItem('pellucid-right-ratio'));
    return saved >= 0.18 && saved <= 0.48 ? saved : 0.28;
  });

  useEffect(() => {
    const onResize = () => setWinWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Compute responsive pane widths proportionally with center-pane protection
  const { leftWidth, rightWidth, leftMax, rightMax } = (() => {
    const minCenter = 380;
    const minL = 180;
    const minR = 260;
    const maxL = Math.min(420, Math.max(minL, Math.round(winWidth * 0.32)));
    const maxR = Math.min(680, Math.max(minR, Math.round(winWidth * 0.48)));
    let l = showLeft ? Math.round(Math.max(minL, Math.min(maxL, winWidth * leftRatio))) : 0;
    let r = showRight ? Math.round(Math.max(minR, Math.min(maxR, winWidth * rightRatio))) : 0;
    const avail = Math.max(0, winWidth - minCenter);
    if (l + r > avail && l + r > 0) {
      const k = avail / (l + r);
      if (showLeft) l = Math.max(160, Math.round(l * k));
      if (showRight) r = Math.max(240, Math.round(r * k));
    }
    return {
      leftWidth: l || 240,
      rightWidth: r || 360,
      leftMax: Math.max(minL, Math.min(maxL, winWidth - minCenter - (showRight ? r : 0))),
      rightMax: Math.max(minR, Math.min(maxR, winWidth - minCenter - (showLeft ? l : 0))),
    };
  })();
  const [showSettings, setShowSettings] = useState(false);
  const [showImport, setShowImport] = useState(false);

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
  const [glassPrefs, setGlassPrefs] = useState<Record<string, { alpha: number; blur: number }>>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('pellucid-glass-prefs') || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  });
  const glassAlpha = glassPrefs[glassKey]?.alpha ?? DEFAULT_APPEARANCE.opacity;
  const glassBlur = glassPrefs[glassKey]?.blur ?? DEFAULT_APPEARANCE.blur;
  const setGlassAlpha = (v: number) => {
    setGlassPrefs(prev => {
      const next = { ...prev, [glassKey]: { alpha: v, blur: prev[glassKey]?.blur ?? DEFAULT_APPEARANCE.blur } };
      localStorage.setItem('pellucid-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  const setGlassBlur = (v: number) => {
    setGlassPrefs(prev => {
      const next = { ...prev, [glassKey]: { alpha: prev[glassKey]?.alpha ?? DEFAULT_APPEARANCE.opacity, blur: v } };
      localStorage.setItem('pellucid-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  const resetGlass = () => {
    setGlassPrefs(prev => {
      const next = { ...prev };
      delete next[glassKey];
      localStorage.setItem('pellucid-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  const [toolbarGlassPrefs, setToolbarGlassPrefs] = useState<Record<string, { alpha: number; blur: number }>>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('pellucid-toolbar-glass-prefs') || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  });
  const toolbarGlassAlpha = toolbarGlassPrefs[glassKey]?.alpha ?? DEFAULT_APPEARANCE.opacity;
  const toolbarGlassBlur = toolbarGlassPrefs[glassKey]?.blur ?? DEFAULT_APPEARANCE.blur;
  const setToolbarGlassAlpha = (v: number) => {
    setToolbarGlassPrefs(prev => {
      const next = { ...prev, [glassKey]: { alpha: v, blur: prev[glassKey]?.blur ?? DEFAULT_APPEARANCE.blur } };
      localStorage.setItem('pellucid-toolbar-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  const setToolbarGlassBlur = (v: number) => {
    setToolbarGlassPrefs(prev => {
      const next = { ...prev, [glassKey]: { alpha: prev[glassKey]?.alpha ?? DEFAULT_APPEARANCE.opacity, blur: v } };
      localStorage.setItem('pellucid-toolbar-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  const resetToolbarGlass = () => {
    setToolbarGlassPrefs(prev => {
      const next = { ...prev };
      delete next[glassKey];
      localStorage.setItem('pellucid-toolbar-glass-prefs', JSON.stringify(next));
      return next;
    });
  };
  useEffect(() => {
    localStorage.setItem('pellucid-locale', locale);
  }, [locale]);
  const [swapInspector, setSwapInspector] = useState(() => localStorage.getItem('pellucid-swap-inspector') === '1');
  const [layoutMenuOpen, setLayoutMenuOpen] = useState(false);
  const layoutMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!layoutMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (layoutMenuRef.current && !layoutMenuRef.current.contains(e.target as Node)) setLayoutMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [layoutMenuOpen]);

  const applyLayoutPreset = (preset: LayoutPreset) => {
    if (preset === 'classic') { setShowLeft(true); setShowRight(true); setSwapInspector(false); localStorage.setItem('pellucid-swap-inspector', '0'); }
    else if (preset === 'swapped') { setShowLeft(true); setShowRight(true); setSwapInspector(true); localStorage.setItem('pellucid-swap-inspector', '1'); }
    else if (preset === 'focus') { setShowLeft(false); setShowRight(true); setSwapInspector(false); localStorage.setItem('pellucid-swap-inspector', '0'); }
    else if (preset === 'zen') { setShowLeft(false); setShowRight(false); }
    setLayoutMenuOpen(false);
  };
  const [fontEn, setFontEn] = useState(() => localStorage.getItem('pellucid-font-en') || 'system');
  const [fontZh, setFontZh] = useState(() => localStorage.getItem('pellucid-font-zh') || 'yahei');
  const [uiFontSize, setUiFontSize] = useState(() => Number(localStorage.getItem('pellucid-ui-font-size')) || 14);

  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [allSources, setAllSources] = useState<SourceSummary[]>([]);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('library');
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<FilterKind>('all');
  const [selectedId, setSelectedId] = useState<string | null>(() => localStorage.getItem('pellucid-last-source'));
  const [openTabs, setOpenTabs] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('pellucid-open-tabs') || '[]');
      return Array.isArray(saved) ? [...new Set(saved.filter((id): id is string => typeof id === 'string'))] : [];
    } catch { return []; }
  });
  const [visitedTabs, setVisitedTabs] = useState<string[]>(() => selectedId ? [selectedId] : []);
  const initializedTabs = useRef(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const [expandedSourceId, setExpandedSourceId] = useState<string | null>(null);
  const [editSourceTitle, setEditSourceTitle] = useState('');
  const [editSourceUrl, setEditSourceUrl] = useState('');
  const [savingSourceMeta, setSavingSourceMeta] = useState(false);
  const [sourceMetaErr, setSourceMetaErr] = useState('');
  const [copiedSourceId, setCopiedSourceId] = useState<string | null>(null);
  const [openSectionHint, setOpenSectionHint] = useState<{ sourceId: string; section: Section; seq: number }>();
  const [importPath, setImportPath] = useState('');
  const [importUrl, setImportUrl] = useState('');
  const [webImportMode, setWebImportMode] = useState<'link' | 'archive'>(() => (desktopBridge ? 'link' : 'archive'));
  const [cacheWebImages, setCacheWebImages] = useState(true);
  const [importingUrl, setImportingUrl] = useState(false);
  const [showQuickUrl, setShowQuickUrl] = useState(false);
  const [importError, setImportError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [settingsTab, setSettingsTab] = useState<'appearance' | 'model' | 'local' | 'export' | 'connection'>('appearance');
  const importBackdropDownRef = useRef(false);

  // Sync theme + palette + Liquid Glass CSS variables to documentElement
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    localStorage.setItem('pellucid-theme', theme);
    void desktopBridge?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.setAttribute('data-palette', palette);
    localStorage.setItem('pellucid-palette', palette);
  }, [palette]);

  useEffect(() => {
    document.documentElement.style.setProperty('--glass-alpha', String(glassAlpha));
    document.documentElement.style.setProperty('--glass-blur', `${glassBlur}px`);
    localStorage.setItem('pellucid-glass-alpha', String(glassAlpha));
    localStorage.setItem('pellucid-glass-blur', String(glassBlur));
  }, [glassAlpha, glassBlur]);

  useEffect(() => {
    document.documentElement.style.setProperty('--toolbar-glass-alpha', String(toolbarGlassAlpha));
    document.documentElement.style.setProperty('--toolbar-glass-blur', `${toolbarGlassBlur}px`);
  }, [toolbarGlassAlpha, toolbarGlassBlur]);

  useEffect(() => {
    const enMap: Record<string, string> = {
      system: "'Segoe UI Variable Text', 'Segoe UI', system-ui",
      inter: "'Inter', 'Segoe UI Variable Text', system-ui",
      google: "'Google Sans', 'Roboto', 'Segoe UI', system-ui",
      sf: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Helvetica Neue', Arial",
      georgia: "Georgia, 'Times New Roman', serif",
      mono: "'JetBrains Mono', 'Cascadia Mono', Consolas, monospace",
    };
    const zhMap: Record<string, string> = {
      yahei: "'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif",
      pingfang: "'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei UI', sans-serif",
      noto: "'Noto Sans SC', 'Source Han Sans SC', 'Microsoft YaHei UI', sans-serif",
      serif: "'Noto Serif SC', 'Source Han Serif SC', 'SimSun', serif",
      kaiti: "'LXGW WenKai', 'KaiTi', 'STKaiti', serif",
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
      tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else localStorage.removeItem('pellucid-last-source');
  }, [selectedId]);

  useEffect(() => { localStorage.setItem('pellucid-open-tabs', JSON.stringify(openTabs)); }, [openTabs]);

  // Global desktop shortcuts: Ctrl+B (left sidebar), Ctrl+\ (right inspector)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setShowLeft(v => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key === '\\') {
        e.preventDefault();
        setShowRight(v => !v);
      } else if (e.key === 'Escape') {
        setShowSettings(false);
        setShowImport(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const connect = useCallback(async (value: string, save = false) => {
    setAuthError('');
    try {
      const status = await api<Partial<HubStatus>>('/v1/status', value);
      if (save && !desktopBridge) localStorage.setItem('pellucid-token', value);
      setToken(value);
      setConnected(true);
      setHubStatus({
        ...status,
        aiEnabled: Boolean(status.aiEnabled),
        ocrEnabled: Boolean(status.ocrEnabled),
        notionEnabled: Boolean(status.notionEnabled),
        parserEnabled: Boolean(status.parserEnabled),
      });
    } catch (err) {
      setConnected(false);
      setAuthError(err instanceof Error ? err.message : L(locale, '连接失败', 'Connection failed'));
    }
  }, []);

  useEffect(() => {
    if (token) void connect(token);
  }, [connect, token]);

  const loadSources = useCallback(async () => {
    if (!connected || !token) return;
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (kindFilter !== 'all') params.set('kind', kindFilter);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const [data, allData, hitData] = await Promise.all([
      api<{ sources: SourceSummary[] }>(`/v1/sources${qs}`, token),
      (qs ? api<{ sources: SourceSummary[] }>('/v1/sources', token) : Promise.resolve(null)),
      query.trim() ? api<{ hits: SearchHit[] }>(`/v1/search?q=${encodeURIComponent(query.trim())}`, token) : Promise.resolve({ hits: [] }),
    ]);
    setSources(data.sources);
    setAllSources(allData ? allData.sources : data.sources);
    setSearchHits(hitData.hits);
    if (!initializedTabs.current) {
      initializedTabs.current = true;
      const available = allData?.sources ?? data.sources;
      setOpenTabs(items => items.filter(id => available.some(source => source.id === id)));
      setSelectedId(current => current && available.some(source => source.id === current) ? current : (data.sources[0]?.id ?? null));
    }
  }, [connected, kindFilter, query, token]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadSources(); }, 100);
    return () => clearTimeout(timer);
  }, [loadSources]);

  const importByUrl = useCallback(async (rawUrl: string, modeOverride?: 'link' | 'archive') => {
    const target = rawUrl.trim();
    if (!target) return;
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
    } catch (err) {
      setImportError(err instanceof Error ? err.message : L(locale, '网页抓取失败', 'Failed to import webpage'));
    } finally {
      setImportingUrl(false);
    }
  }, [cacheWebImages, loadSources, locale, token, webImportMode]);

  // Global paste listener: pasting an http(s) URL outside any text input opens URL import ready to go!
  useEffect(() => {
    if (!connected) return;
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
  }, [connected]);

  async function saveSourceMeta(id: string) {
    setSavingSourceMeta(true);
    setSourceMetaErr('');
    try {
      await api<{ source: Source }>(`/v1/sources/${id}`, token, {
        title: editSourceTitle.trim(),
        ...(editSourceUrl.trim() ? { url: editSourceUrl.trim() } : {}),
      }, 'PUT');
      setExpandedSourceId(null);
      await loadSources();
    } catch (err) {
      setSourceMetaErr(err instanceof Error ? err.message : L(locale, '保存失败', 'Failed to save'));
    } finally {
      setSavingSourceMeta(false);
    }
  }

  function copySourceUrl(id: string, targetUrl: string) {
    void navigator.clipboard?.writeText(targetUrl).then(() => {
      setCopiedSourceId(id);
      window.setTimeout(() => setCopiedSourceId(cur => (cur === id ? null : cur)), 1500);
    }).catch(() => {});
  }

  function toggleExpandSource(item: SourceSummary) {
    setSourceMetaErr('');
    if (expandedSourceId === item.id) {
      setExpandedSourceId(null);
    } else {
      setExpandedSourceId(item.id);
      setEditSourceTitle(item.title);
      setEditSourceUrl(item.kind === 'web' ? item.url : '');
    }
  }

  async function importByPath(event: FormEvent) {
    event.preventDefault();
    setImportError('');
    const target = importPath.trim();
    if (/^https?:\/\//i.test(target)) {
      await importByUrl(target);
      if (!importError) setImportPath('');
      return;
    }
    const endpoint = /\.pdf$/i.test(target) ? '/v1/local/pdf' : '/v1/local/markdown';
    try {
      const { source } = await api<{ source: Source }>(endpoint, token, { path: target });
      setImportPath('');
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : L(locale, '导入失败', 'Import failed'));
    }
  }

  async function pickNativeMarkdown() {
    if (!desktopBridge) return;
    setImportError('');
    try {
      const picked = await desktopBridge.pickMarkdownFile();
      if (!picked) return;
      const { source } = await api<{ source: Source }>('/v1/local/markdown', token, { path: picked });
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
    }
  }

  async function pickNativePdf() {
    if (!desktopBridge) return;
    setImportError('');
    try {
      const picked = await desktopBridge.pickPdfFile();
      if (!picked) return;
      const { source } = await api<{ source: Source }>('/v1/local/pdf', token, { path: picked });
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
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
      const { source } = await api<{ source: Source }>('/v1/local/markdown', token, { title, markdown });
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

  async function removeSource(id: string) {
    await api(`/v1/sources/${id}`, token, undefined, 'DELETE');
    closeTab(id);
    await loadSources();
  }

  function closeTab(id: string) {
    const index = openTabs.indexOf(id);
    setOpenTabs(items => items.filter(item => item !== id));
    setVisitedTabs(items => items.filter(item => item !== id));
    setSelectedId(current => current === id ? (openTabs[index + 1] ?? openTabs[index - 1] ?? null) : current);
  }

  async function clearSourceChat(id: string) {
    await api(`/v1/sources/${id}/turns`, token, undefined, 'DELETE');
    await loadSources();
  }

  const chatSessions = useMemo(
    () => allSources.filter(s => (s.turnCount ?? 0) > 0),
    [allSources],
  );

  const openSourceInChat = useCallback((id: string) => {
    setSelectedId(id);
    setShowRight(true);
    setOpenSectionHint({ sourceId: id, section: 'questions', seq: Date.now() });
  }, []);

  const tabIds = selectedId && !openTabs.includes(selectedId) ? [...openTabs, selectedId] : openTabs;

  if (!connected) {
    return <div className="auth-page">
      <section className="modal-card stack auth-card">
        <div className="brand"><span className="brand-mark" /> Pellucid</div>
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

  return <div
    className={`app-shell${dragging ? ' dragging' : ''}${desktopBridge ? ' is-electron' : ''}`}
    data-locale={locale}
    onDragOver={e => { e.preventDefault(); setDragging(true); }}
    onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false); }}
    onDrop={e => {
      e.preventDefault();
      setDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file) { void importRawFile(file); return; }
      const droppedText = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain');
      if (/^https?:\/\/\S+/i.test(droppedText.trim())) {
        void importByUrl(droppedText.trim().split(/\r?\n/)[0]!);
      }
    }}
  >
    <header className="titlebar">
      <div className="titlebar-left no-drag">
        <div className="brand"><span className="brand-mark" /> Pellucid</div>
        <span className="titlebar-sep" />
        <button className="icon-btn sm" aria-pressed={showLeft} title={L(locale, '切换资料库侧栏 (Ctrl+B)', 'Toggle library sidebar (Ctrl+B)')} onClick={() => setShowLeft(v => !v)}>
          <PanelLeft size={16} strokeWidth={1.8} />
        </button>
        <button className="tool-btn" title={L(locale, '导入本地文件或网页链接', 'Import PDF, Markdown, or Web URL')} onClick={() => { setShowImport(true); setImportError(''); }}>
          <Plus size={14} strokeWidth={2} /> {t(locale, 'btn.import')}
        </button>
      </div>

      <div className="titlebar-center">
        {tabIds.length === 0 && <span className="muted">{t(locale, 'app.subtitle')}</span>}
      </div>

      <div className="titlebar-right no-drag">
        <div className="layout-menu-wrap" ref={layoutMenuRef}>
          <button
            className="icon-btn sm"
            aria-pressed={layoutMenuOpen}
            title={L(locale, '切换界面布局组合', 'Switch layout preset')}
            onClick={() => setLayoutMenuOpen(v => !v)}
          >
            <LayoutPanelLeft size={15} strokeWidth={1.8} />
          </button>
          {layoutMenuOpen && (
            <div className="layout-popover" role="menu" aria-label={t(locale, 'layout.title')}>
              <div className="layout-popover-title">{t(locale, 'layout.title')}</div>
              <button type="button" className={`layout-option${showLeft && showRight && !swapInspector ? ' active' : ''}`} onClick={() => applyLayoutPreset('classic')}>
                <Columns3 size={14} /> <span>{t(locale, 'layout.classic')}</span> <span className="muted">{t(locale, 'layout.classicDesc')}</span>
              </button>
              <button type="button" className={`layout-option${showLeft && showRight && swapInspector ? ' active' : ''}`} onClick={() => applyLayoutPreset('swapped')}>
                <ArrowLeftRight size={14} /> <span>{t(locale, 'layout.swapped')}</span> <span className="muted">{t(locale, 'layout.swappedDesc')}</span>
              </button>
              <button type="button" className={`layout-option${!showLeft && showRight ? ' active' : ''}`} onClick={() => applyLayoutPreset('focus')}>
                <Columns2 size={14} /> <span>{t(locale, 'layout.focus')}</span> <span className="muted">{t(locale, 'layout.focusDesc')}</span>
              </button>
              <button type="button" className={`layout-option${!showLeft && !showRight ? ' active' : ''}`} onClick={() => applyLayoutPreset('zen')}>
                <Maximize2 size={14} /> <span>{t(locale, 'layout.zen')}</span> <span className="muted">{t(locale, 'layout.zenDesc')}</span>
              </button>
            </div>
          )}
        </div>
        <button className="icon-btn sm" aria-pressed={showRight} title={L(locale, '切换精读栏 (Ctrl+\\)', 'Toggle studio pane (Ctrl+\\)')} onClick={() => setShowRight(v => !v)}>
          <PanelRight size={16} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title={L(locale, '设置', 'Settings')} onClick={() => { setSettingsTab('appearance'); setShowSettings(true); }}>
          <Settings2 size={16} strokeWidth={1.8} />
        </button>
      </div>
    </header>

    {tabIds.length > 0 && <div className="source-tabs-bar">
      <div className="source-tabs" ref={tabsRef} role="tablist" aria-label={L(locale, '打开的资料', 'Open sources')}>
        {tabIds.map((id, index) => {
          const source = allSources.find(item => item.id === id);
          const Icon = source?.kind === 'web' ? Globe : source?.kind === 'pdf' ? BookOpen : FileText;
          const active = id === selectedId;
          const label = source?.title ?? L(locale, '正在加载', 'Loading');
          return <div className={`source-tab${active ? ' active' : ''}`} key={id}>
            <button id={`source-tab-${id}`} type="button" role="tab" aria-selected={active} aria-controls={`source-tab-panel-${id}`}
              className="source-tab-select" title={label} tabIndex={active ? 0 : -1} onClick={() => setSelectedId(id)} onKeyDown={event => {
                const offset = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
                if (!offset) return;
                event.preventDefault();
                const next = tabIds[(index + offset + tabIds.length) % tabIds.length]!;
                setSelectedId(next);
                document.getElementById(`source-tab-${next}`)?.focus();
              }}><Icon size={14} /><span>{label}</span></button>
            <button type="button" className="source-tab-close" onClick={() => closeTab(id)} aria-label={L(locale, `关闭 ${label}`, `Close ${label}`)}><X size={12} /></button>
          </div>;
        })}
      </div>
      <button type="button" className="icon-btn sm" title={L(locale, '打开文件或链接', 'Open file or link')}
        aria-label={L(locale, '打开文件或链接', 'Open file or link')} onClick={() => { setShowImport(true); setImportError(''); }}><Plus size={15} /></button>
    </div>}

    <div className="app-body">
      {showLeft && <>
        <aside className="sidebar" style={{ width: leftWidth }} aria-label={L(locale, '本地资料库与历史问答', 'Library and chat history')}>
          <div className="sidebar-mode-bar" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'library'}
              className={`sidebar-mode-btn${sidebarTab === 'library' ? ' active' : ''}`}
              onClick={() => setSidebarTab('library')}
            >
              <BookOpen size={13} /> {t(locale, 'sidebar.library')}
              <span className="tab-count tabular">{allSources.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={sidebarTab === 'chats'}
              className={`sidebar-mode-btn${sidebarTab === 'chats' ? ' active' : ''}`}
              onClick={() => setSidebarTab('chats')}
            >
              <History size={13} /> {t(locale, 'sidebar.chats')}
              <span className="tab-count tabular">{chatSessions.length}</span>
            </button>
          </div>

          {sidebarTab === 'library' ? <>
            <div className="sidebar-controls">
              <div className="sidebar-search-row">
                <div className="search-field">
                  <Search size={14} strokeWidth={1.8} />
                  <input type="search" placeholder={t(locale, 'sidebar.search')} value={query} onChange={e => setQuery(e.target.value)} />
                </div>
                <button
                  type="button"
                  className="icon-btn sm"
                  aria-pressed={showQuickUrl}
                  title={L(locale, '粘贴网页链接直接读取', 'Paste a webpage URL to read')}
                  onClick={() => { setShowQuickUrl(v => !v); setImportError(''); }}
                >
                  <Link2 size={14} strokeWidth={1.8} />
                </button>
              </div>
              {showQuickUrl && (
                <form className="url-quick-wrap" onSubmit={e => { e.preventDefault(); void importByUrl(importUrl); }}>
                  <div className="url-quick-bar">
                    <input
                      type="url"
                      autoFocus
                      placeholder={L(locale, '粘贴 https:// 网页或 PDF 链接…', 'Paste https:// article or PDF URL…')}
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
                        <Globe size={11} /> {L(locale, '仅收录链接（在线精读）', 'Link only (Live)')}
                      </button>
                      <button type="button" aria-pressed={webImportMode === 'archive'} onClick={() => setWebImportMode('archive')}>
                        <FileText size={11} /> {L(locale, '保存到本地', 'Save offline')}
                      </button>
                    </div>
                  )}
                </form>
              )}
              {showQuickUrl && importError && <p className="error sidebar-inline-err">{importError}</p>}
              <div className="filter-pills">
                {([
                  ['all', t(locale, 'filter.all')],
                  ['pdf', t(locale, 'filter.pdf')],
                  ['markdown', t(locale, 'filter.markdown')],
                  ['web', t(locale, 'filter.web')],
                ] as const).map(([key, label]) => (
                  <button key={key} aria-pressed={kindFilter === key} onClick={() => setKindFilter(key)}>{label}</button>
                ))}
              </div>
            </div>

            <div className="source-list">
              {sources.length === 0 && !searchHits.length && (
                <div className="empty-pad stack">
                  <p className="muted">{t(locale, 'sidebar.empty')}</p>
                  <button className="tool-btn" onClick={() => setShowImport(true)}>
                    <Upload size={14} /> {L(locale, '导入文件 / 网页链接', 'Import File or URL')}
                  </button>
                </div>
              )}
              {sources.map(item => {
                const isExpanded = expandedSourceId === item.id;
                const subtitle = item.kind === 'web'
                  ? (() => { try { return new URL(item.url).hostname; } catch { return item.url; } })()
                  : item.url.startsWith('file://')
                    ? decodeURIComponent(item.url.split('/').pop() || item.kind)
                    : (item.kind === 'pdf' ? L(locale, '本地 PDF', 'Local PDF') : L(locale, '本地 Markdown', 'Local Markdown'));
                return <div key={item.id} className={`source-item${selectedId === item.id ? ' active' : ''}${isExpanded ? ' expanded' : ''}`} onClick={() => setSelectedId(item.id)}>
                  <div className="source-item-head">
                    <span className={`kind-icon kind-${item.kind}`}>{kindIcon(item.kind)}</span>
                    <span className="source-item-title">{item.title}</span>
                    <div className="source-item-actions" onClick={e => e.stopPropagation()}>
                      {item.kind === 'web' && (
                        <button
                          type="button"
                          className="icon-btn xs"
                          title={copiedSourceId === item.id ? L(locale, '已复制链接', 'Copied URL') : L(locale, '复制网页链接', 'Copy URL')}
                          aria-label={L(locale, '复制网页链接', 'Copy URL')}
                          onClick={() => copySourceUrl(item.id, item.url)}
                        >
                          {copiedSourceId === item.id ? <Check size={12} /> : <Copy size={12} />}
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-btn xs"
                        aria-pressed={isExpanded}
                        title={item.kind === 'web' ? L(locale, '展开查看或编辑链接与标题', 'Expand to view or edit URL & title') : L(locale, '重命名', 'Rename')}
                        aria-label={L(locale, '编辑资料信息', 'Edit source details')}
                        onClick={() => toggleExpandSource(item)}
                      >
                        <Pencil size={12} />
                      </button>
                      <button className="icon-btn xs danger small-del" title={L(locale, '删除资料', 'Delete source')} aria-label={L(locale, '删除资料', 'Delete source')}
                        onClick={() => void removeSource(item.id)}>
                        <Trash2 size={13} strokeWidth={1.8} />
                      </button>
                    </div>
                  </div>
                  <div className="source-item-meta">
                    <span
                      className={`mono meta-sub${item.kind === 'web' ? ' clickable' : ''}`}
                      title={item.kind === 'web' ? `${item.url}\n${L(locale, '点击展开完整链接', 'Click to expand full URL')}` : item.url}
                      onClick={item.kind === 'web' ? e => { e.stopPropagation(); toggleExpandSource(item); } : undefined}
                    >
                      {subtitle}
                    </span>
                    <span className="mono tabular meta-counts">
                      {item.annotationCount > 0 ? `${item.annotationCount} ${t(locale, 'sidebar.annotations')}` : ''}
                      {item.annotationCount > 0 && (item.turnCount ?? 0) > 0 ? ' · ' : ''}
                      {(item.turnCount ?? 0) > 0 ? `${item.turnCount} ${t(locale, 'sidebar.turns')}` : (item.annotationCount === 0 ? `0 ${t(locale, 'sidebar.annotations')}` : '')}
                    </span>
                  </div>
                  {isExpanded && (
                    <form
                      className="source-url-drawer"
                      onClick={e => e.stopPropagation()}
                      onSubmit={e => { e.preventDefault(); void saveSourceMeta(item.id); }}
                    >
                      <input
                        type="text"
                        value={editSourceTitle}
                        placeholder={L(locale, '资料标题', 'Title')}
                        disabled={savingSourceMeta}
                        onChange={e => setEditSourceTitle(e.target.value)}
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
                          <button type="button" onClick={() => copySourceUrl(item.id, editSourceUrl || item.url)}>
                            {copiedSourceId === item.id ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制链接', 'Copy URL')}</>}
                          </button>
                        )}
                        <button type="button" onClick={() => setExpandedSourceId(null)}>{L(locale, '取消', 'Cancel')}</button>
                        <button type="submit" className="primary" disabled={savingSourceMeta || !editSourceTitle.trim()}>
                          {L(locale, '保存', 'Save')}
                        </button>
                      </div>
                    </form>
                  )}
                </div>;
              })}
              {searchHits.length > 0 && <div className="search-hits">
                <div className="search-hits-title mono muted">{L(locale, `全文与批注命中 · ${searchHits.length}`, `Matches · ${searchHits.length}`)}</div>
                {searchHits.map((hit, idx) => (
                  <button key={`${hit.sourceId}-${hit.hitKind}-${idx}`} className="search-hit-item" onClick={() => setSelectedId(hit.sourceId)}>
                    <div className="search-hit-head">
                      <span className="search-hit-title">{hit.title}</span>
                      <span className="mono muted">
                        {hit.hitKind === 'annotation' ? L(locale, '批注', 'Note') : hit.hitKind === 'note' ? L(locale, '笔记', 'Draft') : L(locale, '正文', 'Text')}
                      </span>
                    </div>
                    <p className="search-hit-snippet">{hit.snippet}</p>
                  </button>
                ))}
              </div>}
            </div>
          </> : (
            <div className="source-list">
              {chatSessions.length === 0 ? (
                <div className="empty-pad stack">
                  <p className="muted">{L(locale, '暂无历史问答记录', 'No chat history yet')}</p>
                  <p className="field-hint">{L(locale, '打开任意文档并在右侧「问答」中提问后，历史会话会自动汇总于此。', 'Open any source and ask a question in Chat — all conversations will appear here.')}</p>
                </div>
              ) : chatSessions.map(item => (
                <div key={item.id} className={selectedId === item.id ? 'source-item active' : 'source-item'} onClick={() => openSourceInChat(item.id)}>
                  <div className="source-item-head">
                    <span className={`kind-icon kind-${item.kind}`}>{kindIcon(item.kind)}</span>
                    <span className="source-item-title">{item.title}</span>
                    <button
                      className="icon-btn xs danger small-del"
                      title={L(locale, '清空此文档的聊天记录', 'Clear chat history')}
                      aria-label={L(locale, '清空此文档的聊天记录', 'Clear chat history')}
                      onClick={e => { e.stopPropagation(); void clearSourceChat(item.id); }}
                    >
                      <Trash2 size={13} strokeWidth={1.8} />
                    </button>
                  </div>
                  {item.lastQuestion && <p className="sidebar-chat-preview">{item.lastQuestion}</p>}
                  <div className="source-item-meta">
                    <span className="mono tabular">{item.turnCount ?? 0} {t(locale, 'sidebar.turns')}</span>
                    {item.insightCount > 0 && <span className="mono tabular">{item.insightCount} {t(locale, 'tab.saved')}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </aside>
        <PaneResizer
          locale={locale}
          side="left"
          value={leftWidth}
          min={180}
          max={leftMax}
          defaultValue={Math.round(winWidth * 0.18)}
          onChange={w => {
            const ratio = Math.max(0.12, Math.min(0.32, w / Math.max(1, winWidth)));
            setLeftRatio(ratio);
            localStorage.setItem('pellucid-left-ratio', ratio.toFixed(4));
          }}
        />
      </>}

      {tabIds.map(id => (id === selectedId || visitedTabs.includes(id)) && (
        <div key={id} className="source-tab-panel" role="tabpanel" id={`source-tab-panel-${id}`} aria-labelledby={`source-tab-${id}`} hidden={id !== selectedId}>
        <DocumentWorkspace
          sourceId={id}
          active={id === selectedId}
          token={token}
          locale={locale}
          hubStatus={hubStatus}
          chatSessions={chatSessions}
          openSectionHint={id === openSectionHint?.sourceId ? openSectionHint : undefined}
          showRight={showRight}
          swapInspector={swapInspector}
          rightWidth={rightWidth}
          rightMax={rightMax}
          rightDefault={Math.round(winWidth * 0.28)}
          onRightWidthChange={w => {
            const ratio = Math.max(0.18, Math.min(0.48, w / Math.max(1, winWidth)));
            setRightRatio(ratio);
            localStorage.setItem('pellucid-right-ratio', ratio.toFixed(4));
          }}
          onOpenRight={() => setShowRight(true)}
          onSwitchSourceToChat={openSourceInChat}
          onClearSourceChat={id => void clearSourceChat(id)}
          onOpenSettings={() => { setSettingsTab('model'); setShowSettings(true); }}
          onStatusChange={setHubStatus}
          onChanged={() => void loadSources()}
        />
        </div>
      ))}
      {!selectedId && (
        <main className="empty-workspace">
          <div className="empty-hero">
            <Highlighter size={28} strokeWidth={1.6} />
            <h2>{L(locale, '打开一篇文档开始精读', 'Open a Document to Begin')}</h2>
            <p className="muted">
              {L(locale, '支持本地 PDF 论文与书籍、双向同步 Markdown，以及直接粘贴网页链接读取归档。把文件或链接拖进窗口即可导入。', 'Read local PDFs, two-way synced Markdown, or paste any webpage URL to capture and read. Drag files or links anywhere to import.')}
            </p>
            <div className="actions">
              {desktopBridge ? <>
                <button className="primary" onClick={() => void pickNativePdf()}><BookOpen size={15} /> {L(locale, '打开本地 PDF', 'Open PDF')}</button>
                <button onClick={() => void pickNativeMarkdown()}><FileText size={15} /> {L(locale, '打开 Markdown', 'Open Markdown')}</button>
                <button onClick={() => { setShowImport(true); setImportError(''); }}><Link2 size={15} /> {L(locale, '粘贴网页链接', 'Paste Web URL')}</button>
              </> : (
                <button className="primary" onClick={() => setShowImport(true)}><Upload size={15} /> {L(locale, '导入文档或网页', 'Import File or URL')}</button>
              )}
            </div>
          </div>
        </main>
      )}
    </div>

    {showImport && (
      <div
        className="modal-backdrop"
        onPointerDown={e => { importBackdropDownRef.current = e.target === e.currentTarget; }}
        onClick={e => {
          if (importBackdropDownRef.current && e.target === e.currentTarget) setShowImport(false);
          importBackdropDownRef.current = false;
        }}
      >
        <section className="modal-card glass-modal stack" onClick={e => e.stopPropagation()} role="dialog" aria-label={L(locale, '导入资料', 'Import Source')}>
          <div className="section-head">
            <h2>{L(locale, '导入资料', 'Import Source')}</h2>
            <button className="icon-btn sm" onClick={() => setShowImport(false)} aria-label={L(locale, '关闭', 'Close')}><X size={16} /></button>
          </div>
          <form className="stack" onSubmit={e => { e.preventDefault(); void importByUrl(importUrl); }}>
            <label htmlFor="imp-url" className="field-title"><Link2 size={13} /> {L(locale, '粘贴网页链接（支持多章节文档、文章与在线 PDF）', 'Paste Webpage, Docs Site, or PDF URL')}</label>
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
                  onClick={() => setWebImportMode('link')}
                >
                  <strong><Globe size={13} /> {L(locale, '仅收录链接（在线精读）', 'Link Only (Live View)')}</strong>
                  <span className="muted">{L(locale, '不占空间，原生支持多章节跳转与图片，随时划词问 AI', 'Zero local storage, full chapters & images, live highlights & AI')}</span>
                </button>
              )}
              <button
                type="button"
                className={`import-mode-card${webImportMode === 'archive' ? ' active' : ''}`}
                onClick={() => setWebImportMode('archive')}
              >
                <strong><FileText size={13} /> {L(locale, '保存到本地（离线归档）', 'Save Offline (Markdown)')}</strong>
                <span className="muted">{L(locale, '抓取正文为本地 Markdown，支持全文搜索与离线阅读', 'Saves Markdown locally for offline reading & full-text search')}</span>
              </button>
            </div>
            {webImportMode === 'archive' && (
              <label className="web-cache-check muted">
                <input type="checkbox" checked={cacheWebImages} onChange={e => setCacheWebImages(e.target.checked)} />
                <span>{L(locale, '同时将网页图片缓存到本地（彻底离线可读）', 'Also cache webpage images locally for full offline reading')}</span>
              </label>
            )}
          </form>
          {desktopBridge ? (
            <div className="import-grid">
              <button className="import-tile" type="button" onClick={() => void pickNativePdf()}>
                <BookOpen size={20} strokeWidth={1.7} />
                <strong>{L(locale, '本地 PDF', 'Local PDF')}</strong>
                <span className="muted">{L(locale, '支持目录、划词与框选截图', 'Outline, highlights & region snip')}</span>
              </button>
              <button className="import-tile" type="button" onClick={() => void pickNativeMarkdown()}>
                <FileText size={20} strokeWidth={1.7} />
                <strong>{L(locale, '本地 Markdown', 'Local Markdown')}</strong>
                <span className="muted">{L(locale, '编辑与原文件双向同步', 'Two-way sync with local file')}</span>
              </button>
            </div>
          ) : (
            <label className="upload-btn">
              <Upload size={15} strokeWidth={1.8} /> {L(locale, '选择本地 .pdf / .md 文件', 'Choose local .pdf / .md file')}
              <input type="file" accept=".pdf,.md,.markdown,.txt" hidden onChange={e => void importByFile(e)} />
            </label>
          )}
          <form className="stack" onSubmit={e => void importByPath(e)}>
            <label htmlFor="imp-path" className="muted">{L(locale, '或按本地绝对路径导入', 'Or import by local file path')}</label>
            <div className="inline-form">
              <input id="imp-path" placeholder={L(locale, '例如 C:\\Papers\\paper.pdf 或 D:\\Notes\\note.md', 'e.g. C:\\Papers\\paper.pdf or D:\\Notes\\note.md')} value={importPath} onChange={e => setImportPath(e.target.value)} />
              <button disabled={!importPath.trim()}>{t(locale, 'btn.import')}</button>
            </div>
          </form>
          {importError && <p className="error">{importError}</p>}
        </section>
      </div>
    )}

    {showSettings && (
      <SettingsModal
        token={token}
        tokenInput={tokenInput}
        setTokenInput={setTokenInput}
        authError={authError}
        status={hubStatus}
        locale={locale}
        setLocale={setLocale}
        theme={theme}
        setTheme={setTheme}
        palette={palette}
        setPalette={setPalette}
        glassAlpha={glassAlpha}
        setGlassAlpha={setGlassAlpha}
        glassBlur={glassBlur}
        setGlassBlur={setGlassBlur}
        onResetGlass={resetGlass}
        toolbarGlassAlpha={toolbarGlassAlpha}
        setToolbarGlassAlpha={setToolbarGlassAlpha}
        toolbarGlassBlur={toolbarGlassBlur}
        setToolbarGlassBlur={setToolbarGlassBlur}
        onResetToolbarGlass={resetToolbarGlass}
        fontEn={fontEn}
        setFontEn={setFontEn}
        fontZh={fontZh}
        setFontZh={setFontZh}
        uiFontSize={uiFontSize}
        setUiFontSize={setUiFontSize}
        onResetFontSize={() => setUiFontSize(14)}
        hasDesktopBridge={Boolean(desktopBridge)}
        initialTab={settingsTab}
        onCopyToken={desktopBridge ? () => desktopBridge.copyToken() : undefined}
        onPickDirectory={desktopBridge ? () => desktopBridge.pickDirectory() : undefined}
        onReconnect={v => connect(desktopBridge ? token : v, true)}
        onStatusChange={setHubStatus}
        onClose={() => setShowSettings(false)}
        apiFetch={api}
      />
    )}
  </div>;
}

function DocumentWorkspace({ sourceId, active, token, locale, hubStatus, chatSessions, openSectionHint, showRight, swapInspector, rightWidth, rightMax, rightDefault, onRightWidthChange, onOpenRight, onSwitchSourceToChat, onClearSourceChat, onOpenSettings, onStatusChange, onChanged }: {
  sourceId: string; active: boolean; token: string; locale: Locale; hubStatus: HubStatus; chatSessions: SourceSummary[];
  openSectionHint?: { section: Section; seq: number };
  showRight: boolean; swapInspector: boolean; rightWidth: number; rightMax: number; rightDefault: number; onRightWidthChange: (w: number) => void;
  onOpenRight: () => void; onSwitchSourceToChat: (id: string) => void; onClearSourceChat: (id: string) => void;
  onOpenSettings: () => void; onStatusChange: (s: HubStatus) => void; onChanged: () => void;
}) {
  const ai = hubStatus.aiEnabled;
  const notion = hubStatus.notionEnabled;
  const [reading, setReading] = useState<Reading | null>(null);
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

  const [section, setSection] = useState<Section>(() => openSectionHint?.section ?? 'annotations');
  useEffect(() => {
    if (openSectionHint) setSection(openSectionHint.section);
  }, [openSectionHint]);
  const [savedFilter, setSavedFilter] = useState<'all' | 'cards' | 'answers'>('all');
  const [ephemeralMode, setEphemeralMode] = useState(false);
  const [ephemeralTurns, setEphemeralTurns] = useState<Reading['turns']>([]);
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
  const [selection, setSelection] = useState<Anchor>();
  const [toolbar, setToolbar] = useState<FloatingToolbarState | null>(null);
  const [pdfLocate, setPdfLocate] = useState<{ page: number; seq: number }>();
  const [pdfCiteFlash, setPdfCiteFlash] = useState<PdfCiteFlash | null>(null);

  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [lastContext, setLastContext] = useState<{ input: Question; context: ContextPreview }>();
  const temporaryApproval = useRef<DeliveryApproval>({});
  const [synthPreview, setSynthPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [distillPreview, setDistillPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [distillCard, setDistillCard] = useState<{ text: string; provenance: CardProvenance }>();
  const [distillPartial, setDistillPartial] = useState<string>();
  const [notionReview, setNotionReview] = useState<{ target: NotionExportTarget; revision: number }>();
  const [deepParsing, setDeepParsing] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [pendingQuestion, setPendingQuestion] = useState<string>();
  const [pendingSelection, setPendingSelection] = useState<Anchor>();
  const [partialThinking, setPartialThinking] = useState('');
  const [thinkingSeconds, setThinkingSeconds] = useState(0);
  const [partial, setPartial] = useState('');
  const [queuedQuestions, setQueuedQuestions] = useState<QueuedQuestion[]>([]);
  const queuedRef = useRef<QueuedQuestion[]>([]);
  const composerRef = useRef({ question, selection });
  composerRef.current = { question, selection };
  function updateQueue(update: (items: QueuedQuestion[]) => QueuedQuestion[]) {
    queuedRef.current = update(queuedRef.current);
    setQueuedQuestions(queuedRef.current);
  }
  const citeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [candidate, setCandidate] = useState('');
  const [buildingCandidate, setBuildingCandidate] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [chatError, setChatError] = useState<{ message: string; retryItem?: QueuedQuestion } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const articleRef = useRef<HTMLElement>(null);
  const webLiveRef = useRef<WebLiveViewerHandle>(null);
  const [webViewMode, setWebViewMode] = useState<'live' | 'archive'>('archive');
  const [webLiveUrl, setWebLiveUrl] = useState<string>('');
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const pendingStream = useRef<AbortController | null>(null);
  const path = `/v1/sources/${sourceId}`;
  const noteField = useRef<HTMLTextAreaElement>(null);
  const candidateField = useRef<HTMLTextAreaElement>(null);
  const noteSourceId = sourceId;
  const noteEditor = useMemo(() => createNoteEditor(noteSourceId, localStorage, async draft => {
    const res = await hubRequest(`${path}/note`, token, { method: 'PUT', body: JSON.stringify(draft) }, true);
    return res.json() as Promise<NoteSaveResult>;
  }), [noteSourceId, path, token]);
  const noteView = useSyncExternalStore(noteEditor.subscribe, noteEditor.getSnapshot);
  const note = noteView.body;
  const canEditNote = noteView.status !== 'loading' && noteView.status !== 'unavailable';

  useEffect(() => noteEditor.activate(), [noteEditor]);
  useEffect(() => {
    if (reading) noteEditor.load({ body: reading.note ?? '', revision: reading.noteRevision });
  }, [noteEditor, reading]);

  useEffect(() => {
    localStorage.setItem('pellucid-font-size', String(fontSize));
  }, [fontSize]);

  const load = useCallback(async () => {
    const { reading: r } = await api<{ reading: Reading }>(path, token);
    const { markdown: md } = await api<{ markdown: string }>(`${path}/archive?version=${r.source.versionId}`, token);
    setReading(r);
    setMarkdown(md);
    setEditBody(md);
    setArchiveVersion(r.source.versionId);
    if (r.source.kind === 'web') {
      setWebLiveUrl(cur => cur || r.source.url);
      if (md === WEB_LIVE_ARCHIVE && desktopBridge) setWebViewMode('live');
    }
  }, [path, token]);

  useEffect(() => {
    setWebLiveUrl('');
    setWebViewMode('archive');
  }, [sourceId]);

  useEffect(() => {
    void load().catch(err => setError(err instanceof Error ? err.message : L(locale, '加载失败', 'Failed to load')));
    return () => { pendingStream.current?.abort(); };
  }, [load]);

  const isPdf = reading?.source.kind === 'pdf';
  const isWeb = reading?.source.kind === 'web';
  const isLinkOnlyWeb = isWeb && markdown === WEB_LIVE_ARCHIVE;
  const inLiveWeb = Boolean(isWeb && desktopBridge && webViewMode === 'live');

  // Ctrl+F for Markdown/Web reader
  useEffect(() => {
    if (isPdf || !active) return;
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
  }, [active, isPdf, showMdFind]);

  // Paint 4-color CSS Custom Highlights inside Markdown/Web reader
  useEffect(() => {
    if (!active || isPdf || readerMode !== 'read' || !articleRef.current || !reading || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
    const root = articleRef.current;
    const sets = new Map<HighlightColor, Highlight>();
    for (const color of HIGHLIGHT_COLORS) {
      const set = new Highlight();
      CSS.highlights.set(`pellucid-${color}`, set);
      sets.set(color, set);
    }
    for (const ann of reading.annotations) {
      const range = locateInReader(ann.anchor, root);
      if (range) sets.get(ann.color || 'amber')?.add(range);
    }
    return () => {
      for (const color of HIGHLIGHT_COLORS) CSS.highlights.delete(`pellucid-${color}`);
    };
  }, [active, isPdf, markdown, readerMode, reading]);

  const mdMatches = useMemo(() => {
    const q = mdFindQuery.trim().toLowerCase();
    if (!q || isPdf || !articleRef.current) return [] as Range[];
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
    return ranges;
  }, [isPdf, mdFindQuery, markdown, readerMode]);

  useEffect(() => {
    setMdMatchIdx(0);
    if (mdMatches[0]) {
      mdMatches[0].startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [mdMatches]);

  const headings = useMemo(() => extractHeadings(markdown), [markdown]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : L(locale, '操作失败', 'Operation failed')); }
    finally { setBusy(false); }
  }

  function handleArticleMouseUp(event: ReactMouseEvent<HTMLElement>) {
    if (readerMode !== 'read' || !articleRef.current || !reading) { setToolbar(null); return; }
    const sel = window.getSelection();
    const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    // 1. Clean click: hit-test existing Markdown highlights to open Edit/Delete Liquid Glass toolbar!
    if (!range) {
      const { clientX, clientY } = event;
      for (const ann of reading.annotations) {
        const located = locateInReader(ann.anchor, articleRef.current);
        if (!located) continue;
        const hit = Array.from(located.getClientRects()).some(
          r => clientX >= r.left - 2 && clientX <= r.right + 2 && clientY >= r.top - 2 && clientY <= r.bottom + 2,
        );
        if (hit) {
          setToolbar({ mode: 'edit', rect: tightRect(located), annotation: ann });
          return;
        }
      }
      return;
    }

    // 2. Text selection
    const anchor = makeAnchor(range, articleRef.current);
    if (!anchor) { setToolbar(null); return; }
    setToolbar({ mode: 'create', rect: tightRect(range), anchor });
  }

  function handleToolbarHighlight(color: HighlightColor) {
    if (!toolbar) return;
    if (toolbar.mode === 'edit') {
      const targetId = toolbar.annotation.id;
      setToolbar(null);
      void perform(async () => {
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
    void perform(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  function handleToolbarComment() {
    if (!toolbar) return;
    onOpenRight();
    if (toolbar.mode === 'edit') {
      setFocusAnnotationId(toolbar.annotation.id);
      setSection('annotations');
      setToolbar(null);
      return;
    }
    const { anchor } = toolbar;
    const id = crypto.randomUUID();
    setToolbar(null);
    window.getSelection()?.removeAllRanges();
    webLiveRef.current?.clearNativeSelection();
    void perform(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color: 'amber' });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      setFocusAnnotationId(id);
      setSection('annotations');
    });
  }

  function handleToolbarAskAI() {
    if (!toolbar || toolbar.mode !== 'create') return;
    onOpenRight();
    setSelection(toolbar.anchor);
    setToolbar(null);
    setSection('questions');
  }

  function handleToolbarDelete() {
    if (!toolbar || toolbar.mode !== 'edit') return;
    const targetId = toolbar.annotation.id;
    setToolbar(null);
    void perform(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${targetId}`, token, undefined, 'DELETE');
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
    });
  }

  function flashReaderRange(range: Range) {
    range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
      CSS.highlights.set('pellucid-cite', new Highlight(range));
      if (citeTimerRef.current) clearTimeout(citeTimerRef.current);
      citeTimerRef.current = setTimeout(() => { CSS.highlights.delete('pellucid-cite'); }, 4200);
    }
  }

  function locateAnchor(anchor: Anchor) {
    if (reading?.source.kind === 'pdf') {
      if (anchor.page) {
        setPdfCiteFlash({ page: anchor.page, rects: anchor.rects, text: anchor.exact, seq: Date.now() });
      }
      return;
    }
    if (inLiveWeb || (isWeb && desktopBridge && anchor.pageUrl)) {
      if (!inLiveWeb) {
        setWebLiveUrl(anchor.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
        window.setTimeout(() => webLiveRef.current?.locate({ anchor }), 350);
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
        setWebLiveUrl(citation.anchor?.pageUrl || reading?.source.url || '');
        setWebViewMode('live');
        window.setTimeout(() => webLiveRef.current?.locate({ anchor: citation.anchor, text: citation.text }), 350);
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
      const range = locateCitationInRoot(articleRef.current, citation.text || citation.anchor?.exact || '');
      if (range) { flashReaderRange(range); return; }
      setNotice(L(locale, '正文中未找到该段定位（可能原网页内容已变动）', 'Passage not found in document'));
    });
  }

  function handleSelectCitation(citation: Citation) {
    setEvidence(citation);
    locateCitation(citation);
  }

  async function runAskStream(target: { input: Question; context: ContextPreview }, signal: AbortSignal) {
    setPartial('');
    setPartialThinking('');
    setThinkingSeconds(0);
    let thinkStart: number | null = null;
    let finished = false;
    const res = await hubRequest(`${path}/ask`, token, {
      method: 'POST', signal, body: JSON.stringify({ ...target.input, contextHash: target.context.hash }),
    });
    await consumeSSE<AnswerEvent>(res, event => {
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'thinking') {
        if (thinkStart === null) thinkStart = Date.now();
        setThinkingSeconds(Math.max(1, Math.round((Date.now() - thinkStart) / 1000)));
        setPartialThinking(t => t + event.text);
      }
      if (event.type === 'delta') {
        if (thinkStart !== null) {
          setThinkingSeconds(Math.max(1, Math.round((Date.now() - thinkStart) / 1000)));
          thinkStart = null;
        }
        setPartial(t => t + event.text);
      }
      if (event.type === 'done') {
        if (target.input.ephemeral) {
          setEphemeralTurns(cur => [...cur.filter(t => t.id !== event.turn.id), event.turn]);
        } else {
          setReading(cur => cur && { ...cur, turns: [...cur.turns.filter(t => t.id !== event.turn.id), event.turn] });
        }
        finished = true;
      }
    });
    if (!finished) throw new Error(L(locale, '连接中断，请重试', 'Connection interrupted, please retry'));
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

  async function sendQuestionNow(item: QueuedQuestion, approved?: ContextPreview) {
    if (pendingStream.current) return;
    let effectiveInput = item.input;
    const controller = new AbortController();
    pendingStream.current = controller;
    setChatError(null);
    setStreaming(true);
    setPendingQuestion(effectiveInput.question);
    setPendingSelection(effectiveInput.selection);
    let ok = false;
    await perform(async () => {
      try {
        if (!approved && inLiveWeb && webLiveRef.current && !effectiveInput.livePage) {
          const snap = await webLiveRef.current.extractPage();
          if (snap && snap.text.trim().length > 0) {
            effectiveInput = {
              ...effectiveInput,
              livePage: { url: snap.url, title: snap.title, text: snap.text.slice(0, 120_000) },
            };
          }
        }
        controller.signal.throwIfAborted();
        const context: ContextPreview = approved ?? await (await hubRequest(`${path}/context`, token, {
          method: 'POST', body: JSON.stringify(effectiveInput), signal: controller.signal,
        })).json();
        controller.signal.throwIfAborted();
        const delivery = context.delivery;
        const approvalKey = `pellucid-delivery:${sourceId}`;
        const savedApproval = effectiveInput.ephemeral ? temporaryApproval.current : readDeliveryApproval(approvalKey);
        const sameDestination = delivery?.key === savedApproval.destination;
        const previous = sameDestination ? savedApproval : {};
        const knownImages = Array.isArray(previous.images) ? previous.images : [];
        const reviewEnabled = localStorage.getItem(REVIEW_EVERY_SEND_KEY) === '1';
        const newPage = Boolean(delivery?.livePageKey && delivery.livePageKey !== previous.page);
        const newImages = context.imageAssets.some(asset => !knownImages.includes(asset));
        const changedDestination = !sameDestination && (delivery?.external || Boolean(savedApproval.destination));
        if (!approved && (!item.autoSend || reviewEnabled || !delivery || changedDestination || newPage || newImages)) {
          setPreview({ input: effectiveInput, context });
          return;
        }
        await runAskStream({ input: effectiveInput, context }, controller.signal);
        setLastContext({ input: effectiveInput, context });
        if (delivery) {
          const nextApproval = {
            destination: delivery.key, page: delivery.livePageKey ?? previous.page,
            images: [...new Set([...knownImages, ...context.imageAssets])].slice(-64),
          };
          try {
            if (effectiveInput.ephemeral) temporaryApproval.current = nextApproval;
            else localStorage.setItem(approvalKey, JSON.stringify(nextApproval));
          } catch { /* A later send will ask again if approval could not be saved. */ }
        }
        ok = true;
      } catch (err) {
        const returnedToComposer = restoreQuestion(item);
        if (!controller.signal.aborted) setChatError({
          message: err instanceof Error ? err.message : L(locale, '请求失败，请重试', 'Request failed, please retry'),
          retryItem: returnedToComposer ? item : undefined,
        });
      } finally {
        pendingStream.current = null;
        setStreaming(false);
        setPendingQuestion(undefined);
        setPendingSelection(undefined);
        setPartial('');
        setPartialThinking('');
      }
    });
    if (ok) {
      const next = queuedRef.current.find(entry => !entry.retry);
      if (next) startQueuedQuestion(next);
    }
  }

  function startQueuedQuestion(item: QueuedQuestion) {
    if (pendingStream.current) return;
    updateQueue(items => items.filter(entry => entry.input.id !== item.input.id));
    void sendQuestionNow(item);
  }

  function submitQuestion(text: string, autoSend: boolean) {
    const clean = text.trim();
    if (!clean || preview || (busy && !streaming)) return;
    const input: Question = {
      id: crypto.randomUUID(), question: clean, selection, mode: 'qa',
      ...(activeModel && activeModel !== 'Codex 默认' && activeModel !== 'Claude 默认' ? { model: activeModel } : {}),
      reasoningEffort: reasoningProfile(hubStatus.aiProtocol, activeModel)?.levels.includes(reasoningEffort) ? reasoningEffort : 'auto',
      ...(ephemeralMode ? { ephemeral: true } : {}),
    };
    const item = { input, autoSend };
    composerRef.current = { question: '', selection: undefined };
    setQuestion('');
    setSelection(undefined);
    if (pendingStream.current) updateQueue(items => [...items, item]);
    else void sendQuestionNow(item);
  }

  function ask() {
    if (!preview || pendingStream.current) return;
    const current = preview;
    setPreview(undefined);
    void sendQuestionNow({ input: current.input, autoSend: false }, current.context);
  }

  function cancelAsk() {
    if (!preview) return;
    restoreQuestion({ input: preview.input, autoSend: false });
    setPreview(undefined);
  }

  function previewDistill() {
    const input: Question = {
      id: crypto.randomUUID(),
      question: '请将当前多轮追问对话压缩提炼为一张结构清晰、可直接归档的 Q&A 知识卡片',
      mode: 'distill',
    };
    void perform(async () => {
      setDistillPreview({ input, context: await api<ContextPreview>(`${path}/context`, token, input) });
    });
  }

  function runDistill() {
    if (!distillPreview) return;
    void perform(async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      let finished: { text: string; provenance: CardProvenance } | undefined;
      setDistillPartial('');
      try {
        const res = await hubRequest(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...distillPreview.input, contextHash: distillPreview.context.hash }),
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
        setDistillPreview(undefined);
        onChanged();
        setNotice(L(locale, '知识卡已自动收录至「收录」', 'Knowledge Card saved to Saved tab'));
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        pendingStream.current = null;
        setDistillPartial(undefined);
      }
    });
  }

  function previewSynthesize() {
    const input: Question = {
      id: crypto.randomUUID(),
      question: '请结合全文、我的批注与精选问答，整理一份结构清晰的 Markdown 阅读笔记',
      mode: 'synthesize',
    };
    void perform(async () => {
      setSynthPreview({ input, context: await api<ContextPreview>(`${path}/context`, token, input) });
    });
  }

  function runSynthesize() {
    if (!synthPreview) return;
    void perform(async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      let finished: string | undefined;
      setBuildingCandidate('');
      try {
        const res = await hubRequest(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...synthPreview.input, contextHash: synthPreview.context.hash }),
        });
        await consumeSSE<SynthesizeEvent>(res, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setBuildingCandidate(current => (current ?? '') + event.text);
          if (event.type === 'done') finished = event.note;
        });
        if (controller.signal.aborted) return;
        if (finished === undefined) throw new Error(L(locale, '整理中断，请重试', 'Synthesis interrupted, please retry'));
        setCandidate(finished);
        setSynthPreview(undefined);
        setNotice(L(locale, 'AI 候选稿已生成，可选中文字插入手写笔记', 'AI candidate draft ready — select text to insert into your draft'));
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        pendingStream.current = null;
        setBuildingCandidate(undefined);
      }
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

  function handleOpenMarkdownLink(href: string) {
    if (isWeb && desktopBridge) {
      setWebLiveUrl(href);
      setWebViewMode('live');
      if (inLiveWeb) webLiveRef.current?.navigate(href);
      return;
    }
    if (desktopBridge?.openExternal) void desktopBridge.openExternal(href);
    else window.open(href, '_blank', 'noopener,noreferrer');
  }

  const isLocalFile = Boolean(reading?.source.kind === 'markdown' && reading.source.url.startsWith('file://'));
  const indexPdf = useCallback(async (text: string) => {
    if (!archiveVersion) return;
    const { source } = await api<{ source: Source }>(`${path}/archive`, token, { markdown: text, baseVersion: archiveVersion }, 'PUT');
    setMarkdown(text);
    setArchiveVersion(source.versionId);
  }, [archiveVersion, path, token]);

  return <>
    <main className="reader-pane">
      {isPdf && reading ? (
        <PdfViewer
          active={active}
          locale={locale}
          sourceId={sourceId}
          token={token}
          annotations={reading.annotations}
          needsIndex={markdown === PDF_PENDING_ARCHIVE && !deepParsing}
          parserEnabled={hubStatus.parserEnabled}
          parserBusy={busy}
          parseStatus={deepParsing ? 'parsing' : reading.source.parseStatus}
          activeAnnotationId={toolbar?.mode === 'edit' ? toolbar.annotation.id : undefined}
          toolbarOpen={Boolean(toolbar)}
          locateTarget={pdfLocate}
          citeFlash={pdfCiteFlash}
          onToolbar={setToolbar}
          onIndexed={indexPdf}
          onDeepParse={async () => {
            setDeepParsing(true);
            try {
              await perform(async () => {
                await api(`${path}/parse`, token, {});
                await load();
                onChanged();
                setNotice(L(locale, '已完成 PDF 深度解析并更新全文索引', 'Deep PDF parse completed and index updated'));
              });
            } finally {
              setDeepParsing(false);
            }
          }}
          onNotice={setNotice}
          onError={setError}
        />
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
          onSaveSnapshot={snap => void handleSaveLiveSnapshot(snap)}
          onSwitchToArchive={() => { setToolbar(null); setWebViewMode('archive'); }}
          onOpenExternal={desktopBridge?.openExternal ? url => void desktopBridge.openExternal!(url) : undefined}
          onNotice={setNotice}
        />
      ) : (
        <div className="md-shell">
          <div className="reader-subbar">
            <div className="subbar-group">
              {isWeb && desktopBridge && (
                <div className="seg-group">
                  <button className="seg-btn" aria-pressed={false} onClick={() => { setToolbar(null); setWebLiveUrl(reading?.source.url || ''); setWebViewMode('live'); }}>
                    <Globe size={13} strokeWidth={1.8} /> {L(locale, '在线', 'Live')}
                  </button>
                  <button className="seg-btn" aria-pressed={true}>
                    <FileText size={13} strokeWidth={1.8} /> {L(locale, '离线', 'Offline')}
                  </button>
                </div>
              )}
              {headings.length > 0 && (
                <button className="tool-btn" aria-pressed={showOutline} onClick={() => setShowOutline(v => !v)}>
                  <ListTree size={14} strokeWidth={1.8} /> {t(locale, 'pdf.outline')}
                </button>
              )}
              {isWeb && reading?.source.url && (
                <button
                  type="button"
                  className="tool-btn"
                  title={reading.source.url}
                  onClick={() => {
                    void navigator.clipboard?.writeText(reading.source.url).then(() => {
                      setNotice(L(locale, '已复制网页链接', 'Web URL copied'));
                    }).catch(() => {});
                  }}
                >
                  <Copy size={13} strokeWidth={1.8} /> {L(locale, '复制链接', 'Copy URL')}
                </button>
              )}
              {isWeb && !desktopBridge && reading?.source.url && (
                <button className="tool-btn" onClick={() => window.open(reading.source.url, '_blank', 'noopener,noreferrer')}>
                  <ExternalLink size={13} strokeWidth={1.8} /> {L(locale, '打开原网页', 'Open Original')}
                </button>
              )}
              {reading?.source.kind === 'markdown' && (
                <div className="seg-group">
                  <button className="seg-btn" aria-pressed={readerMode === 'read'} onClick={() => setReaderMode('read')}>
                    <Eye size={13} strokeWidth={1.8} /> {L(locale, '阅读', 'Read')}
                  </button>
                  <button className="seg-btn" aria-pressed={readerMode === 'source'} onClick={() => { setToolbar(null); setReaderMode('source'); }}>
                    <Code2 size={13} strokeWidth={1.8} /> {L(locale, '源码', 'Source')}
                  </button>
                </div>
              )}
              {isLocalFile && (
                <button className="icon-btn sm" title={L(locale, '从磁盘重新读取最新文件', 'Reload from disk')} disabled={busy}
                  onClick={() => void perform(async () => { await api(`${path}/reload`, token, {}); await load(); onChanged(); setNotice(L(locale, '已同步磁盘最新版本', 'Reloaded latest file from disk')); })}>
                  <RefreshCw size={14} strokeWidth={1.8} />
                </button>
              )}
            </div>
            <div className="subbar-group">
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
                    onClick={() => document.getElementById(item.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
                    <span className="outline-text">{item.text}</span>
                  </button>
                ))}
              </nav>
            )}

            <div className="md-stage">
              {showMdFind && (
                <div className="find-bar">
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
                  <button className="icon-btn sm" disabled={!mdMatches.length} onClick={() => {
                    const next = (mdMatchIdx - 1 + mdMatches.length) % mdMatches.length;
                    setMdMatchIdx(next);
                    mdMatches[next]?.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}><ChevronUp size={14} /></button>
                  <button className="icon-btn sm" disabled={!mdMatches.length} onClick={() => {
                    const next = (mdMatchIdx + 1) % mdMatches.length;
                    setMdMatchIdx(next);
                    mdMatches[next]?.startContainer.parentElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}><ChevronDown size={14} /></button>
                  <button className="icon-btn sm" onClick={() => { setShowMdFind(false); setMdFindQuery(''); }}><X size={14} /></button>
                </div>
              )}

              {readerMode === 'read' ? (
                <div className="prose-scroller" onScroll={() => setToolbar(null)}>
                  <article ref={articleRef} className="prose" style={{ fontSize }} onMouseUp={handleArticleMouseUp}>
                    <DocumentMarkdown
                      markdown={markdown}
                      token={token}
                      sourceUrl={reading?.source.url}
                      onOpenLink={handleOpenMarkdownLink}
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
            </div>
          </div>
        </div>
      )}
    </main>

    <FloatingToolbar
      locale={locale}
      state={toolbar}
      busy={busy}
      onHighlight={handleToolbarHighlight}
      onComment={handleToolbarComment}
      onAskAI={handleToolbarAskAI}
      onDelete={handleToolbarDelete}
      onClose={() => setToolbar(null)}
    />

    {showRight && <div className={`inspector-group${swapInspector ? ' is-swapped' : ''}`}>
      <PaneResizer
        locale={locale}
        side={swapInspector ? 'left' : 'right'}
        value={rightWidth}
        min={260}
        max={rightMax}
        defaultValue={rightDefault}
        onChange={onRightWidthChange}
      />
      <aside className="inspector" style={{ width: rightWidth }} aria-label={L(locale, '批注、问答、收录与笔记', 'Notes, Chat, Saved & Draft')}>
        <nav className="tabs tabs-4" aria-label={L(locale, '精读工作台', 'Reading Studio')}>
          <span className="tab-pill" style={{ transform: `translateX(${SECTION_INDEX[section] * 100}%)` }} />
          <button aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}>
            {t(locale, 'tab.annotations')} <span className="tab-count tabular">{reading?.annotations.length ?? 0}</span>
          </button>
          <button aria-pressed={section === 'questions'} onClick={() => setSection('questions')}>
            {t(locale, 'tab.questions')} <span className="tab-count tabular">{(ephemeralMode ? ephemeralTurns.length : reading?.turns.length) ?? 0}</span>
          </button>
          <button aria-pressed={section === 'saved'} onClick={() => setSection('saved')}>
            {t(locale, 'tab.saved')} <span className="tab-count tabular">{reading?.insights.length ?? 0}</span>
          </button>
          <button aria-pressed={section === 'note'} onClick={() => setSection('note')}>{t(locale, 'tab.note')}</button>
        </nav>

        <div className={`inspector-body${section === 'questions' ? ' chat-mode' : ''}`}>
          {error && section !== 'questions' && <p className="error inspector-banner" role="alert">{error}</p>}
          {notice && <p className="notice inspector-banner" role="status">{notice}</p>}

          {reading && section === 'annotations' && <section className="stack">
            {reading.annotations.length === 0 && (
              <p className="muted empty-pad">
                {L(locale, '在正文中划选文字（或框选 PDF 区域）即可高亮批注；点击已有高亮可随时换色或删除。', 'Select text (or snip a PDF region) to highlight and annotate; click any highlight to recolor or delete.')}
              </p>
            )}
            {reading.annotations.map(item => <AnnotationCard key={item.id} locale={locale} annotation={item} token={token} busy={busy}
              ocrEnabled={hubStatus.ocrEnabled}
              autoFocus={focusAnnotationId === item.id} locate={() => locateAnchor(item.anchor)}
              askAbout={() => { setSelection(item.anchor); setSection('questions'); }}
              ocrAsset={async asset => {
                const res = await api<{ text: string }>('/v1/ocr/formula', token, { asset, kind: 'formula' });
                return res.text;
              }}
              update={patch => void perform(async () => {
                const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, patch, 'PUT');
                setReading(cur => cur && { ...cur, annotations });
                onChanged();
                if (patch.comment !== undefined) setNotice(L(locale, '批注已保存', 'Note saved'));
              })}
              remove={() => void perform(async () => {
                const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
                setReading(cur => cur && { ...cur, annotations });
                onChanged();
              })} />)}
          </section>}

          {reading && section === 'questions' && (
            <ChatPanel
              locale={locale}
              sourceId={sourceId}
              sourceTitle={reading.source.title}
              sourceKind={reading.source.kind}
              hasAnnotations={reading.annotations.length > 0}
              turns={ephemeralMode ? ephemeralTurns : reading.turns}
              insights={reading.insights}
              chatSessions={chatSessions}
              hubStatus={hubStatus}
              token={token}
              busy={busy}
              ephemeralMode={ephemeralMode}
              onToggleEphemeral={() => {
                setEphemeralMode(v => {
                  const next = !v;
                  if (!next) setEphemeralTurns([]);
                  return next;
                });
              }}
              onDeleteTurn={turnId => {
                if (ephemeralMode) {
                  setEphemeralTurns(cur => cur.filter(t => t.id !== turnId));
                  return;
                }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}`, token, undefined, 'DELETE')).reading);
                  onChanged();
                });
              }}
              onClearTurns={() => {
                if (ephemeralMode) { setEphemeralTurns([]); return; }
                void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/turns`, token, undefined, 'DELETE')).reading);
                  onChanged();
                });
              }}
              onSwitchSourceToChat={onSwitchSourceToChat}
              onClearSourceChat={targetId => {
                if (targetId === sourceId) {
                  void perform(async () => {
                    setReading((await api<{ reading: Reading }>(`${path}/turns`, token, undefined, 'DELETE')).reading);
                    onChanged();
                  });
                } else {
                  onClearSourceChat(targetId);
                }
              }}
              activeModel={activeModel}
              onSelectModel={handleSelectModel}
              reasoningEffort={reasoningEffort}
              onChangeReasoningEffort={handleChangeEffort}
              selection={selection}
              question={question}
              setQuestion={setQuestion}
              streaming={streaming}
              pendingQuestion={pendingQuestion}
              pendingSelection={pendingSelection}
              partialThinking={partialThinking}
              thinkingSeconds={thinkingSeconds}
              partial={partial}
              queuedQuestions={queuedQuestions}
              onRemoveQueued={qid => updateQueue(items => items.filter(item => item.input.id !== qid))}
              onStartQueued={startQueuedQuestion}
              preview={preview}
              lastContext={lastContext}
              distillPreview={distillPreview}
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
              onDismissError={() => { setChatError(null); setError(''); }}
              onSelectCitation={handleSelectCitation}
              onCloseEvidence={() => {
                setEvidence(undefined);
                setPdfCiteFlash(null);
                if (typeof CSS !== 'undefined' && 'highlights' in CSS) CSS.highlights.delete('pellucid-cite');
              }}
              onClearSelection={() => setSelection(undefined)}
              onSubmitQuestion={submitQuestion}
              onConfirmAsk={ask}
              onCancelAsk={cancelAsk}
              onStopStream={() => pendingStream.current?.abort()}
              onSaveInsight={(turnId, text) => void perform(async () => {
                setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId, text })).reading);
                onChanged();
                setNotice(L(locale, '已收录至「收录」标签页', 'Saved to Saved tab'));
              })}
              onInsertInsightToNote={md => {
                if (!canEditNote) { setError(L(locale, '笔记暂不可编辑', 'Draft is currently read-only')); return; }
                const next = note.trim() ? `${note.trimEnd()}\n\n${md}` : md;
                noteEditor.edit(next);
                setSection('note');
                setNotice(L(locale, '已插入到手写笔记', 'Inserted into Draft'));
              }}
              onOpenSavedTab={() => setSection('saved')}
              onPreviewDistill={previewDistill}
              onConfirmDistill={runDistill}
              onCancelDistill={() => { if (busy) pendingStream.current?.abort(); else setDistillPreview(undefined); }}
              onDismissDistillCard={() => setDistillCard(undefined)}
              onLocateCitation={locateCitation}
              onOpenModelSettings={onOpenSettings}
            />
          )}

          {reading && section === 'saved' && (
            <section className="stack saved-tab-body">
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
                          ? L(locale, '还没有提炼的知识卡', 'No Knowledge Cards Yet')
                          : savedFilter === 'answers'
                            ? L(locale, '还没有收录的问答', 'No Saved Replies Yet')
                            : L(locale, '还没有收录内容', 'Nothing Saved Yet')}
                      </h3>
                      <p className="muted">
                        {L(locale, '在「问答」中点击回答下方的「收录」可保存单条回答；点击右上角知识卡图标可将多轮对话提炼为结构化知识卡并自动收录。', 'Click Save below any AI reply to keep it here, or distill multi-turn chats into a structured Knowledge Card.')}
                      </p>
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
                    onCite={handleSelectCitation}
                    onInsert={() => {
                      if (!canEditNote) { setError(L(locale, '笔记暂不可编辑', 'Draft is currently read-only')); return; }
                      const md = insightMarkdown(item, reading.turns);
                      const next = note.trim() ? `${note.trimEnd()}\n\n${md}` : md;
                      noteEditor.edit(next);
                      setSection('note');
                      setNotice(L(locale, '已插入到手写笔记', 'Inserted into Draft'));
                    }}
                    onDelete={() => void perform(async () => {
                      setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                      onChanged();
                    })}
                  />
                ));
              })()}
            </section>
          )}

          {reading && section === 'note' && <section className="stack">
            {synthPreview && <PreviewCard locale={locale} preview={synthPreview.context} token={token} busy={busy} label={L(locale, '生成候选稿', 'Generate Draft')}
              onConfirm={runSynthesize} onCancel={() => busy ? pendingStream.current?.abort() : setSynthPreview(undefined)} />}
            <div className="card stack">
              <div className="section-head">
                <label htmlFor="note">{L(locale, '手写笔记', 'Reading Draft')}</label>
                <div className="actions">
                  {ai && <button disabled={busy} onClick={previewSynthesize}><PenLine size={14} /> {L(locale, 'AI 整理', 'AI Synthesize')}</button>}
                  <button disabled={busy || !canEditNote} onClick={() => void perform(async () => { noteEditor.edit(updateExcerpt(note, reading)); })}>
                    {note.includes(EXCERPT_START) ? L(locale, '更新摘记', 'Update Excerpts') : L(locale, '插入摘记', 'Insert Excerpts')}
                  </button>
                </div>
              </div>
              <textarea id="note" ref={noteField} rows={13} maxLength={MAX_NOTE_CHARS}
                disabled={!canEditNote} placeholder={L(locale, '记录你的思考', 'Write your reading notes…')}
                value={note} onChange={event => noteEditor.edit(event.target.value)} />
              <p className="muted" role="status">
                {({
                  loading: L(locale, '正在加载笔记', 'Loading draft…'),
                  unavailable: L(locale, '笔记暂不可编辑', 'Draft unavailable'),
                  saved: L(locale, '已保存', 'Saved'),
                  editing: L(locale, '等待自动保存', 'Unsaved changes…'),
                  saving: L(locale, '正在保存', 'Saving…'),
                  failed: L(locale, '自动保存失败，可重试', 'Autosave failed — retry'),
                  conflict: L(locale, '有来自另一个窗口的修改', 'Modified in another window'),
                })[noteView.status]}
              </p>
              {noteView.message && <p className="error" role="alert">{noteView.message}</p>}
              {noteView.conflict && <div className="stack">
                <label htmlFor="note-conflict">{L(locale, '另一窗口已保存的版本', 'Saved version from another window')}</label>
                <textarea id="note-conflict" rows={5} value={noteView.conflict.body} readOnly />
                <p className="muted">{L(locale, '对照两个版本，在手写区合并后保存。', 'Compare both versions, merge into your draft, then save.')}</p>
                <button type="button" disabled={busy} onClick={() => void perform(() => noteEditor.saveMerged())}>{L(locale, '已核对，保存手写区', 'Save Merged Draft')}</button>
              </div>}
              <div className="actions">
                <button disabled={busy || !['editing', 'failed'].includes(noteView.status)}
                  onClick={() => void perform(() => noteEditor.save())}>{L(locale, '立即保存', 'Save Now')}</button>
                <button className="primary" disabled={busy || !canEditNote || !!noteView.conflict || !note.trim()} onClick={() => void perform(async () => {
                  const res = await api<{ path: string }>(`${path}/export`, token, { revision: await noteEditor.publicationRevision() });
                  setNotice(L(locale, `已导出到 ${res.path}`, `Exported to ${res.path}`));
                })}><ArrowUpRight size={14} /> {L(locale, '导出 Markdown', 'Export Markdown')}</button>
                {notion && <button disabled={busy || !canEditNote || !!noteView.conflict || !note.trim()} onClick={() => void perform(async () => {
                  const revision = await noteEditor.publicationRevision();
                  const { target } = await api<{ target: NotionExportTarget }>(`${path}/export/notion/target`, token);
                  setNotionReview({ target, revision });
                })}><ArrowUpRight size={14} /> {L(locale, '同步 Notion', 'Sync Notion')}</button>}
              </div>
            </div>
            {notionReview && <div className="card stack">
              <h2>{L(locale, '确认 Notion 发布目标', 'Confirm Notion Target')}</h2>
              <p>{notionReview.target.parentType === 'database' ? L(locale, '目标数据库', 'Database') : L(locale, '目标父页面', 'Parent page')} <code>{notionReview.target.parentId}</code></p>
              <p>{notionReview.target.pageId ? <>{L(locale, '更新已绑定页面', 'Update linked page')} <code>{notionReview.target.pageId}</code></> : L(locale, '在当前目标下创建或恢复已发起的页面', 'Create or resume page under this target')}</p>
              <div className="actions">
                <button className="primary" disabled={busy} onClick={() => void perform(async () => {
                  if (await noteEditor.publicationRevision() !== notionReview.revision) {
                    setNotionReview(undefined);
                    throw new Error(L(locale, '笔记已经修改，请重新确认发布', 'Draft changed; please confirm again'));
                  }
                  const res = await api<NotionExportResult>(`${path}/export/notion`, token, {
                    revision: notionReview.revision, confirmation: notionReview.target.confirmation,
                  });
                  setNotionReview(undefined);
                  setNotice(res.updated ? L(locale, `已同步到 Notion：${res.url}`, `Synced to Notion: ${res.url}`) : L(locale, 'Notion 已是最新版本', 'Notion is already up to date'));
                })}>{L(locale, '确认发布', 'Publish')}</button>
                <button disabled={busy} onClick={() => setNotionReview(undefined)}>{L(locale, '取消', 'Cancel')}</button>
              </div>
            </div>}
            {(candidate || buildingCandidate !== undefined) && <div className="card stack">
              <label htmlFor="note-candidate">{L(locale, 'AI 候选稿', 'AI Candidate Draft')}</label>
              <textarea id="note-candidate" ref={candidateField} rows={8} readOnly
                value={buildingCandidate ?? candidate} placeholder={L(locale, '正在生成候选稿…', 'Generating candidate draft…')} />
              <p className="muted">{L(locale, '选中要采纳的文字，插入手写笔记的光标处。', 'Highlight text above to insert it at your draft cursor.')}</p>
              <div className="actions">
                <button type="button" disabled={busy || !canEditNote || !candidate} onClick={() => void perform(async () => {
                  if (noteField.current && candidateField.current) insertCandidateSelection(noteField.current, candidateField.current, noteEditor.edit);
                })}>{L(locale, '插入选中文字', 'Insert Selection')}</button>
                <button type="button" disabled={busy} onClick={() => setCandidate('')}>{L(locale, '丢弃候选稿', 'Discard')}</button>
              </div>
            </div>}
          </section>}
        </div>
      </aside>
    </div>}
  </>;
}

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
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={side === 'left' ? L(locale, '调整左侧栏宽度（双击重置）', 'Resize left sidebar (double-click to reset)') : L(locale, '调整右侧栏宽度（双击重置）', 'Resize right pane (double-click to reset)')}
      title={L(locale, '拖动调整宽度，双击恢复默认', 'Drag to resize, double-click to reset')}
      className={`pane-resizer${dragging ? ' dragging' : ''}`}
      onDoubleClick={() => onChange(defaultValue)}
      onPointerDown={e => {
        e.preventDefault();
        const startX = e.clientX;
        const startW = value;
        const el = e.currentTarget;
        el.setPointerCapture(e.pointerId);
        setDragging(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        const onMove = (ev: PointerEvent) => {
          const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
          onChange(Math.max(min, Math.min(max, Math.round(startW + delta))));
        };
        const onUp = () => {
          setDragging(false);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          el.removeEventListener('pointermove', onMove);
          el.removeEventListener('pointerup', onUp);
          el.removeEventListener('pointercancel', onUp);
        };
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onUp);
      }}
    />
  );
}

function AnnotationCard({ locale, annotation, token, busy, ocrEnabled, autoFocus, update, remove, locate, askAbout, ocrAsset }: {
  locale: Locale; annotation: Annotation; token: string; busy: boolean; ocrEnabled: boolean; autoFocus: boolean;
  update: (patch: { comment?: string; color?: HighlightColor }) => void; remove: () => void;
  locate: () => void; askAbout: () => void; ocrAsset: (asset: string) => Promise<string>;
}) {
  const [comment, setComment] = useState(annotation.comment);
  const [ocring, setOcring] = useState(false);
  const [ocrErr, setOcrErr] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setComment(annotation.comment); }, [annotation.comment]);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const activeColor = annotation.color || 'amber';
  return <article className="card stack">
    {annotation.anchor.imageAsset && <AssetImage asset={annotation.anchor.imageAsset} token={token} locale={locale} />}
    <blockquote className={`quote-${activeColor}`}>
      {annotation.anchor.page && <span className="mono muted">p.{annotation.anchor.page} · </span>}
      {annotation.anchor.pageUrl && (
        <span className="ann-page-url mono muted" title={annotation.anchor.pageUrl}>
          {(() => { try { const u = new URL(annotation.anchor.pageUrl); return decodeURIComponent(u.pathname).replace(/^\/|\/$/g, '') || u.hostname; } catch { return annotation.anchor.pageUrl; } })()} ·{' '}
        </span>
      )}
      {annotation.anchor.exact}
    </blockquote>
    {comment.includes('$') && (
      <div className="comment-math-preview">
        <RichText locale={locale} text={comment} citations={[]} onCite={() => {}} />
      </div>
    )}
    <textarea ref={ref} rows={2} placeholder={L(locale, '写下你的批注（支持 $...$ / $$...$$ 公式）…', 'Add a note (supports $...$ / $$...$$ math)…')} value={comment} onChange={e => setComment(e.target.value)} />
    {ocrErr && <p className="error">{ocrErr}</p>}
    <div className="card-footer">
      <div className="swatches">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={locale === 'en' ? COLOR_NAMES[color][1] : COLOR_NAMES[color][0]} aria-pressed={activeColor === color} disabled={busy} onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        {annotation.anchor.imageAsset && ocrEnabled && (
          <button className="icon-btn sm" disabled={busy || ocring} title={L(locale, '识别截图中的公式 / 文字为 LaTeX', 'Recognize formula / text as LaTeX')}
            onClick={() => {
              setOcrErr('');
              setOcring(true);
              void ocrAsset(annotation.anchor.imageAsset!)
                .then(text => setComment(cur => (cur.trim() ? `${cur.trimEnd()}\n\n${text}` : text)))
                .catch(err => setOcrErr(err instanceof Error ? err.message : L(locale, '公式识别失败', 'Formula OCR failed')))
                .finally(() => setOcring(false));
            }}>
            <Sigma size={14} />
          </button>
        )}
        <button className="icon-btn sm" title={L(locale, '围绕此批注追问 AI', 'Ask AI about this highlight')} onClick={askAbout}><MessageSquare size={14} /></button>
        <button className="icon-btn sm" title={L(locale, '定位正文', 'Locate in document')} onClick={locate}><MapPin size={14} /></button>
        <button className="icon-btn sm danger" title={L(locale, '删除高亮', 'Delete highlight')} onClick={remove}><Trash2 size={14} /></button>
        <button disabled={busy || comment === annotation.comment} onClick={() => update({ comment })}>{L(locale, '保存', 'Save')}</button>
      </div>
    </div>
  </article>;
}

function PreviewCard({ locale, preview, token, busy, label, onConfirm, onCancel }: {
  locale: Locale; preview: ContextPreview; token: string; busy: boolean; label: string; onConfirm: () => void; onCancel: () => void;
}) {
  return <section className="card stack">
    <h2>{L(locale, '发送给模型的内容', 'Context Sent to Model')}</h2>
    <p className="muted">{preview.title} · <span className="mono tabular">{preview.citations.length}</span> {L(locale, '段证据', 'excerpts')}</p>
    {preview.citations.map(c => (
      <details key={c.id}>
        <summary><span className="mono">{c.id}</span> · {locale === 'en' ? CITE_LABELS[c.kind][1] : CITE_LABELS[c.kind][0]}</summary>
        <pre>{c.text}</pre>
      </details>
    ))}
    {preview.history.length > 0 && <details>
      <summary>{L(locale, `最近 ${preview.history.length} 轮对话`, `Last ${preview.history.length} turns`)}</summary>
      {preview.history.map(({ question, answer }, i) => <pre key={i}>{question}{'\n\n'}{answer}</pre>)}
    </details>}
    {preview.imageAssets.length > 0 && <details open>
      <summary>{L(locale, `随请求发送的 ${preview.imageAssets.length} 张截图`, `${preview.imageAssets.length} attached snapshots`)}</summary>
      {preview.imageAssets.map(asset => <AssetImage key={asset} asset={asset} token={token} locale={locale} />)}
    </details>}
    <div className="actions">
      <button className="primary" disabled={busy} onClick={onConfirm}>{label}</button>
      <button onClick={onCancel}>{busy ? L(locale, '停止', 'Stop') : L(locale, '取消', 'Cancel')}</button>
    </div>
  </section>;
}

const EXCERPT_START = '<!-- PELLUCID:EXCERPTS -->';
const EXCERPT_END = '<!-- PELLUCID:END-EXCERPTS -->';

function updateExcerpt(note: string, reading: Reading) {
  const blocks = [];
  if (reading.annotations.length) blocks.push('## 阅读批注', ...reading.annotations.map(item => {
    const pagePrefix = item.anchor.page ? `[p.${item.anchor.page}] ` : '';
    const quote = item.anchor.exact.split(/\r?\n/).map((l, i) => `> ${i === 0 ? pagePrefix : ''}${l}`).join('\n');
    const image = item.anchor.imageAsset ? `\n\n![PDF 区域截图](assets/${item.anchor.imageAsset})` : '';
    const comment = item.comment ? `\n\n${item.comment}` : '';
    return `${quote}${image}${comment}`;
  }));
  if (reading.insights.length) blocks.push('## 精选问答', ...reading.insights.map(item => insightMarkdown(item, reading.turns)));
  if (!blocks.length) throw new Error('保存批注或收藏回答后即可整理摘记');
  const generated = `${EXCERPT_START}\n${blocks.join('\n\n')}\n${EXCERPT_END}`;
  const start = note.indexOf(EXCERPT_START);
  const end = note.indexOf(EXCERPT_END);
  if (start === -1 && end === -1) return `${note.trim() ? note.trimEnd() : `# ${reading.source.title}`}\n\n${generated}`;
  if (start === -1 || end < start) throw new Error('阅读摘记的起止标记不完整');
  return note.slice(0, start) + generated + note.slice(end + EXCERPT_END.length);
}

createRoot(document.getElementById('root')!).render(<App />);
