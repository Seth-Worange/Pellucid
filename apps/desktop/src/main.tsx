import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ChangeEvent, FormEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUpRight, Bookmark, BookOpen, Check, ChevronDown, ChevronUp, Code2, Copy, Eye,
  FileText, Globe, Highlighter, ListTree, MapPin, Minus, PanelLeft, PanelRight,
  PenLine, Plus, RefreshCw, Save, Search, Settings2, Trash2, Upload, X,
} from 'lucide-react';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, MAX_NOTE_CHARS, MAX_QUOTE_CHARS } from '../../../shared/protocol.ts';
import { createNoteEditor, insertCandidateSelection } from '../../../shared/note-editor.ts';
import type {
  Anchor, Annotation, AnswerEvent, Citation, ContextPreview, HighlightColor,
  NoteSaveResult, NotionExportResult, Question, Reading, SearchHit, Source, SourceSummary, SynthesizeEvent, Turn,
} from '../../../shared/protocol.ts';
import { FloatingToolbar, type FloatingToolbarState } from './FloatingToolbar.tsx';
import { AssetImage, PdfViewer } from './PdfViewer.tsx';
import './desktop.css';

type Section = 'annotations' | 'questions' | 'note';
type FilterKind = 'all' | 'web' | 'pdf' | 'markdown';
type ThemeMode = 'system' | 'light' | 'dark';

interface DesktopBridge {
  copyToken: () => Promise<boolean>;
  pickMarkdownFile: () => Promise<string | null>;
  pickPdfFile: () => Promise<string | null>;
  setTheme: (mode: ThemeMode) => Promise<void>;
}

const desktopBridge = (window as unknown as { pellucidDesktop?: DesktopBridge }).pellucidDesktop;
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, note: 2 };
const COLOR_NAMES: Record<HighlightColor, string> = { amber: '琥珀黄', sage: '苔藓绿', sky: '晴空蓝', rose: '珊瑚红' };
const LABELS: Record<Citation['kind'], string> = { selection: '选区原文', document: '归档正文', annotation: '我的批注', insight: '精选问答' };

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
  const [ai, setAI] = useState(false);
  const [notion, setNotion] = useState(false);
  const [authError, setAuthError] = useState('');

  // Mature desktop shell state: collapsible panels, theme, Liquid Glass settings, modals
  const [showLeft, setShowLeft] = useState(true);
  const [showRight, setShowRight] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);

  const [theme, setTheme] = useState<ThemeMode>(() => (localStorage.getItem('pellucid-theme') as ThemeMode) || 'system');
  const [glassAlpha, setGlassAlpha] = useState(() => Number(localStorage.getItem('pellucid-glass-alpha')) || DEFAULT_APPEARANCE.opacity);
  const [glassBlur, setGlassBlur] = useState(() => Number(localStorage.getItem('pellucid-glass-blur')) || DEFAULT_APPEARANCE.blur);

  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<FilterKind>('all');
  const [selectedId, setSelectedId] = useState<string | null>(() => localStorage.getItem('pellucid-last-source'));
  const [importPath, setImportPath] = useState('');
  const [importError, setImportError] = useState('');
  const [dragging, setDragging] = useState(false);

  // Sync theme + Liquid Glass CSS variables to documentElement
  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
    localStorage.setItem('pellucid-theme', theme);
    void desktopBridge?.setTheme(theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.style.setProperty('--glass-alpha', String(glassAlpha));
    document.documentElement.style.setProperty('--glass-blur', `${glassBlur}px`);
    localStorage.setItem('pellucid-glass-alpha', String(glassAlpha));
    localStorage.setItem('pellucid-glass-blur', String(glassBlur));
  }, [glassAlpha, glassBlur]);

  useEffect(() => {
    if (selectedId) localStorage.setItem('pellucid-last-source', selectedId);
  }, [selectedId]);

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
      const status = await api<{ aiEnabled: boolean; notionEnabled?: boolean }>('/v1/status', value);
      if (save && !desktopBridge) localStorage.setItem('pellucid-token', value);
      setToken(value);
      setConnected(true);
      setAI(status.aiEnabled);
      setNotion(Boolean(status.notionEnabled));
    } catch (err) {
      setConnected(false);
      setAuthError(err instanceof Error ? err.message : '连接失败');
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
    const [data, hitData] = await Promise.all([
      api<{ sources: SourceSummary[] }>(`/v1/sources${qs}`, token),
      query.trim() ? api<{ hits: SearchHit[] }>(`/v1/search?q=${encodeURIComponent(query.trim())}`, token) : Promise.resolve({ hits: [] }),
    ]);
    setSources(data.sources);
    setSearchHits(hitData.hits);
    setSelectedId(current => {
      if (current && data.sources.some(s => s.id === current)) return current;
      return current && query.trim() ? current : (data.sources[0]?.id ?? null);
    });
  }, [connected, kindFilter, query, token]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadSources(); }, 100);
    return () => clearTimeout(timer);
  }, [loadSources]);

  async function importByPath(event: FormEvent) {
    event.preventDefault();
    setImportError('');
    const target = importPath.trim();
    const endpoint = /\.pdf$/i.test(target) ? '/v1/local/pdf' : '/v1/local/markdown';
    try {
      const { source } = await api<{ source: Source }>(endpoint, token, { path: target });
      setImportPath('');
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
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
      if (!/\.(md|markdown|txt)$/i.test(file.name)) throw new Error('仅支持导入 .pdf、.md、.markdown 或 .txt 文件');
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
    if (selectedId === id) setSelectedId(null);
    await loadSources();
  }

  const activeSource = sources.find(s => s.id === selectedId) ?? null;

  if (!connected) {
    return <div className="auth-page">
      <section className="modal-card stack auth-card">
        <div className="brand"><span className="brand-mark" /> Pellucid</div>
        {desktopBridge ? (
          <button className="primary" onClick={() => void connect(token)}>重连本地核心</button>
        ) : <>
          <p className="muted">输入 `.pellucid/pairing-token` 中的 48 位配对令牌连接本地阅读核心。</p>
          <form className="stack" onSubmit={e => { e.preventDefault(); void connect(tokenInput.trim(), true); }}>
            <label htmlFor="tok">配对令牌</label>
            <input id="tok" type="password" autoComplete="off" value={tokenInput} onChange={e => setTokenInput(e.target.value)} />
            <div className="actions">
              <button className="primary" disabled={!tokenInput.trim()}>连接核心服务</button>
            </div>
          </form>
        </>}
        {authError && <p className="error" role="alert">{authError}</p>}
      </section>
    </div>;
  }

  return <div
    className={`app-shell${dragging ? ' dragging' : ''}${desktopBridge ? ' is-electron' : ''}`}
    onDragOver={e => { e.preventDefault(); setDragging(true); }}
    onDragLeave={e => { if (e.currentTarget === e.target) setDragging(false); }}
    onDrop={e => {
      e.preventDefault();
      setDragging(false);
      const file = e.dataTransfer.files?.[0];
      if (file) void importRawFile(file);
    }}
  >
    <header className="titlebar">
      <div className="titlebar-left no-drag">
        <div className="brand"><span className="brand-mark" /> Pellucid</div>
        <span className="titlebar-sep" />
        <button className="icon-btn sm" aria-pressed={showLeft} title="切换资料库侧栏 (Ctrl+B)" onClick={() => setShowLeft(v => !v)}>
          <PanelLeft size={16} strokeWidth={1.8} />
        </button>
        <button className="tool-btn" title="导入本地 PDF 或 Markdown" onClick={() => { setShowImport(true); setImportError(''); }}>
          <Plus size={14} strokeWidth={2} /> 导入
        </button>
      </div>

      <div className="titlebar-center">
        {activeSource ? <>
          <span className="doc-kind-chip mono">
            {activeSource.kind === 'pdf' ? 'PDF' : activeSource.kind === 'markdown' ? 'MD' : 'WEB'}
          </span>
          <span className="titlebar-doc-title">{activeSource.title}</span>
        </> : <span className="muted">本地阅读与知识提炼工作台</span>}
      </div>

      <div className="titlebar-right no-drag">
        <button className="icon-btn sm" aria-pressed={showRight} title="切换右侧精读栏 (Ctrl+\)" onClick={() => setShowRight(v => !v)}>
          <PanelRight size={16} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title="偏好设置与连接状态" onClick={() => setShowSettings(true)}>
          <Settings2 size={16} strokeWidth={1.8} />
        </button>
      </div>
    </header>

    <div className="app-body">
      {showLeft && (
        <aside className="sidebar" aria-label="本地资料库">
          <div className="sidebar-controls">
            <div className="search-field">
              <Search size={14} strokeWidth={1.8} />
              <input type="search" placeholder="检索标题、正文或批注…" value={query} onChange={e => setQuery(e.target.value)} />
            </div>
            <div className="filter-pills">
              {([['all', '全部'], ['pdf', 'PDF'], ['markdown', 'MD'], ['web', '网页']] as const).map(([key, label]) => (
                <button key={key} aria-pressed={kindFilter === key} onClick={() => setKindFilter(key)}>{label}</button>
              ))}
            </div>
          </div>

          <div className="source-list">
            {sources.length === 0 && !searchHits.length && (
              <div className="empty-pad stack">
                <p className="muted">暂无资料</p>
                <button className="tool-btn" onClick={() => setShowImport(true)}><Upload size={14} /> 导入 PDF / Markdown</button>
              </div>
            )}
            {sources.map(item => {
              const subtitle = item.kind === 'web'
                ? (() => { try { return new URL(item.url).hostname; } catch { return item.url; } })()
                : item.url.startsWith('file://') ? decodeURIComponent(item.url.split('/').pop() || item.kind) : (item.kind === 'pdf' ? '本地 PDF' : '本地文档');
              return <div key={item.id} className={selectedId === item.id ? 'source-item active' : 'source-item'} onClick={() => setSelectedId(item.id)}>
                <div className="source-item-head">
                  <span className={`kind-icon kind-${item.kind}`}>{kindIcon(item.kind)}</span>
                  <span className="source-item-title">{item.title}</span>
                  <button className="icon-btn xs danger small-del" title="删除资料" aria-label="删除资料"
                    onClick={e => { e.stopPropagation(); void removeSource(item.id); }}>
                    <Trash2 size={13} strokeWidth={1.8} />
                  </button>
                </div>
                <div className="source-item-meta">
                  <span className="mono meta-sub">{subtitle}</span>
                  <span className="mono tabular">{item.annotationCount} 批注</span>
                </div>
              </div>;
            })}
            {searchHits.length > 0 && <div className="search-hits">
              <div className="search-hits-title mono muted">全文与批注命中 · {searchHits.length}</div>
              {searchHits.map((hit, idx) => (
                <button key={`${hit.sourceId}-${hit.hitKind}-${idx}`} className="search-hit-item" onClick={() => setSelectedId(hit.sourceId)}>
                  <div className="search-hit-head">
                    <span className="search-hit-title">{hit.title}</span>
                    <span className="mono muted">{hit.hitKind === 'annotation' ? '批注' : hit.hitKind === 'note' ? '笔记' : '正文'}</span>
                  </div>
                  <p className="search-hit-snippet">{hit.snippet}</p>
                </button>
              ))}
            </div>}
          </div>
        </aside>
      )}

      {selectedId ? (
        <DocumentWorkspace
          key={selectedId}
          sourceId={selectedId}
          token={token}
          ai={ai}
          notion={notion}
          showRight={showRight}
          onOpenRight={() => setShowRight(true)}
          onChanged={() => void loadSources()}
        />
      ) : (
        <main className="empty-workspace">
          <div className="empty-hero">
            <Highlighter size={28} strokeWidth={1.6} />
            <h2>打开一篇文档开始精读</h2>
            <p className="muted">支持本地 PDF 论文与书籍、双向同步 Markdown 以及 Chrome 扩展归档的网页。直接把文件拖进窗口即可导入。</p>
            <div className="actions">
              {desktopBridge ? <>
                <button className="primary" onClick={() => void pickNativePdf()}><BookOpen size={15} /> 打开本地 PDF</button>
                <button onClick={() => void pickNativeMarkdown()}><FileText size={15} /> 打开本地 Markdown</button>
              </> : (
                <button className="primary" onClick={() => setShowImport(true)}><Upload size={15} /> 导入本地文档</button>
              )}
            </div>
          </div>
        </main>
      )}
    </div>

    {showImport && (
      <div className="modal-backdrop" onClick={() => setShowImport(false)}>
        <section className="modal-card stack" onClick={e => e.stopPropagation()} role="dialog" aria-label="导入本地文档">
          <div className="section-head">
            <h2>导入本地文档</h2>
            <button className="icon-btn sm" onClick={() => setShowImport(false)} aria-label="关闭"><X size={16} /></button>
          </div>
          {desktopBridge ? (
            <div className="import-grid">
              <button className="import-tile" type="button" onClick={() => void pickNativePdf()}>
                <BookOpen size={20} strokeWidth={1.7} />
                <strong>本地 PDF</strong>
                <span className="muted">支持目录、划词与框选截图</span>
              </button>
              <button className="import-tile" type="button" onClick={() => void pickNativeMarkdown()}>
                <FileText size={20} strokeWidth={1.7} />
                <strong>本地 Markdown</strong>
                <span className="muted">编辑与原文件双向同步</span>
              </button>
            </div>
          ) : (
            <label className="upload-btn">
              <Upload size={15} strokeWidth={1.8} /> 选择本地 .pdf / .md 文件
              <input type="file" accept=".pdf,.md,.markdown,.txt" hidden onChange={e => void importByFile(e)} />
            </label>
          )}
          <form className="stack" onSubmit={e => void importByPath(e)}>
            <label htmlFor="imp-path" className="muted">或按绝对路径导入</label>
            <div className="inline-form">
              <input id="imp-path" placeholder="例如 C:\Papers\paper.pdf 或 D:\Notes\note.md" value={importPath} onChange={e => setImportPath(e.target.value)} />
              <button className="primary" disabled={!importPath.trim()}>导入</button>
            </div>
          </form>
          {importError && <p className="error">{importError}</p>}
        </section>
      </div>
    )}

    {showSettings && (
      <div className="modal-backdrop" onClick={() => setShowSettings(false)}>
        <section className="modal-card stack settings-modal" onClick={e => e.stopPropagation()} role="dialog" aria-label="偏好设置">
          <div className="section-head">
            <h2>偏好设置</h2>
            <button className="icon-btn sm" onClick={() => setShowSettings(false)} aria-label="关闭"><X size={16} /></button>
          </div>

          <div className="settings-group stack">
            <div className="setting-row">
              <span>外观主题</span>
              <div className="seg-group">
                {([['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] as const).map(([key, label]) => (
                  <button key={key} className="seg-btn" aria-pressed={theme === key} onClick={() => setTheme(key)}>{label}</button>
                ))}
              </div>
            </div>

            <div className="setting-slider">
              <div className="section-head">
                <span>液态玻璃透明度</span>
                <span className="mono tabular muted">{Math.round(glassAlpha * 100)}%</span>
              </div>
              <input type="range" min={0.25} max={0.9} step={0.01} value={glassAlpha}
                onChange={e => setGlassAlpha(Number(e.target.value))} />
            </div>

            <div className="setting-slider">
              <div className="section-head">
                <span>液态玻璃模糊度</span>
                <span className="mono tabular muted">{glassBlur}px</span>
              </div>
              <input type="range" min={4} max={32} step={1} value={glassBlur}
                onChange={e => setGlassBlur(Number(e.target.value))} />
            </div>
          </div>

          <div className="settings-group stack">
            <div className="section-head">
              <span>本地核心服务</span>
              <span className="status-pill"><span className="dot online" /> 已连接</span>
            </div>
            <div className="service-badges">
              <span className="mono">AI 问答：{ai ? '已启用' : '待配置 .env'}</span>
              <span className="mono">Notion 同步：{notion ? '已启用' : '未配置'}</span>
            </div>
            <div className="inline-form">
              {!desktopBridge && <input type="password" value={tokenInput} onChange={e => setTokenInput(e.target.value)} aria-label="配对令牌" />}
              {desktopBridge && (
                <button type="button" onClick={() => {
                  void desktopBridge.copyToken().then(ok => {
                    if (ok) { setCopiedToken(true); setTimeout(() => setCopiedToken(false), 1600); }
                  });
                }}>
                  {copiedToken ? <><Check size={14} /> 已复制</> : <><Copy size={14} /> 复制令牌</>}
                </button>
              )}
              <button type="button" onClick={() => void connect(desktopBridge ? token : tokenInput.trim(), true)}>重连</button>
            </div>
            {authError && <p className="error">{authError}</p>}
          </div>
        </section>
      </div>
    )}
  </div>;
}

function DocumentWorkspace({ sourceId, token, ai, notion, showRight, onOpenRight, onChanged }: {
  sourceId: string; token: string; ai: boolean; notion: boolean;
  showRight: boolean; onOpenRight: () => void; onChanged: () => void;
}) {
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

  const [section, setSection] = useState<Section>('annotations');
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [selection, setSelection] = useState<Anchor>();
  const [toolbar, setToolbar] = useState<FloatingToolbarState | null>(null);
  const [pdfLocate, setPdfLocate] = useState<{ page: number; seq: number }>();

  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [synthPreview, setSynthPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [partial, setPartial] = useState('');
  const [candidate, setCandidate] = useState('');
  const [buildingCandidate, setBuildingCandidate] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const articleRef = useRef<HTMLElement>(null);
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
  }, [path, token]);

  useEffect(() => {
    void load().catch(err => setError(err instanceof Error ? err.message : '加载失败'));
    return () => { pendingStream.current?.abort(); };
  }, [load]);

  const isPdf = reading?.source.kind === 'pdf';

  // Ctrl+F for Markdown/Web reader
  useEffect(() => {
    if (isPdf) return;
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
  }, [isPdf, showMdFind]);

  // Paint 4-color CSS Custom Highlights inside Markdown/Web reader
  useEffect(() => {
    if (isPdf || readerMode !== 'read' || !articleRef.current || !reading || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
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
  }, [isPdf, markdown, readerMode, reading]);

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
    catch (err) { setError(err instanceof Error ? err.message : '操作失败'); }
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

  function locateAnchor(anchor: Anchor) {
    if (reading?.source.kind === 'pdf') {
      if (anchor.page) setPdfLocate({ page: anchor.page, seq: Date.now() });
      return;
    }
    setReaderMode('read');
    requestAnimationFrame(() => {
      if (!articleRef.current) return;
      const range = locateInReader(anchor, articleRef.current);
      if (!range) { setNotice('正文中未找到该段定位（可能已编辑）'); return; }
      range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }

  function previewQuestion(event: FormEvent) {
    event.preventDefault();
    const input: Question = { id: crypto.randomUUID(), question: question.trim(), selection, mode: 'qa' };
    void perform(async () => {
      setPreview({ input, context: await api<ContextPreview>(`${path}/context`, token, input) });
    });
  }

  function ask() {
    if (!preview) return;
    void perform(async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      let finished = false;
      try {
        const res = await hubRequest(`${path}/ask`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...preview.input, contextHash: preview.context.hash }),
        });
        await consumeSSE<AnswerEvent>(res, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setPartial(t => t + event.text);
          if (event.type === 'done') {
            setReading(cur => cur && { ...cur, turns: [...cur.turns.filter(t => t.id !== event.turn.id), event.turn] });
            finished = true;
          }
        });
        if (!finished) throw new Error('连接中断，请重试');
        setPreview(undefined);
        setQuestion('');
        setSelection(undefined);
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        pendingStream.current = null;
        setPartial('');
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
        if (finished === undefined) throw new Error('整理中断，请重试');
        setCandidate(finished);
        setSynthPreview(undefined);
        setNotice('AI 候选稿已生成，可选中文字插入手写笔记');
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        pendingStream.current = null;
        setBuildingCandidate(undefined);
      }
    });
  }

  const isLocalFile = Boolean(reading?.source.kind === 'markdown' && reading.source.url.startsWith('file://'));

  return <>
    <main className="reader-pane">
      {isPdf && reading ? (
        <PdfViewer
          sourceId={sourceId}
          token={token}
          annotations={reading.annotations}
          needsIndex={markdown === '[PDF 正在建立全文索引]'}
          activeAnnotationId={toolbar?.mode === 'edit' ? toolbar.annotation.id : undefined}
          locateTarget={pdfLocate}
          onToolbar={setToolbar}
          onIndexed={async text => {
            await api(`${path}/archive`, token, { markdown: text }, 'PUT');
            setMarkdown(text);
          }}
          onError={setError}
        />
      ) : (
        <div className="md-shell">
          <div className="reader-subbar">
            <div className="subbar-group">
              {headings.length > 0 && (
                <button className="tool-btn" aria-pressed={showOutline} onClick={() => setShowOutline(v => !v)}>
                  <ListTree size={14} strokeWidth={1.8} /> 目录
                </button>
              )}
              {reading?.source.kind === 'markdown' && (
                <div className="seg-group">
                  <button className="seg-btn" aria-pressed={readerMode === 'read'} onClick={() => setReaderMode('read')}>
                    <Eye size={13} strokeWidth={1.8} /> 阅读
                  </button>
                  <button className="seg-btn" aria-pressed={readerMode === 'source'} onClick={() => { setToolbar(null); setReaderMode('source'); }}>
                    <Code2 size={13} strokeWidth={1.8} /> 源码
                  </button>
                </div>
              )}
              {isLocalFile && (
                <button className="icon-btn sm" title="从磁盘重新读取最新文件" disabled={busy}
                  onClick={() => void perform(async () => { await api(`${path}/reload`, token, {}); await load(); onChanged(); setNotice('已同步磁盘最新版本'); })}>
                  <RefreshCw size={14} strokeWidth={1.8} />
                </button>
              )}
            </div>
            <div className="subbar-group">
              <button className="icon-btn sm" title="缩小字号" onClick={() => setFontSize(s => Math.max(13, s - 1))}>
                <Minus size={14} strokeWidth={1.8} />
              </button>
              <span className="mono muted tabular">{fontSize}px</span>
              <button className="icon-btn sm" title="放大字号" onClick={() => setFontSize(s => Math.min(22, s + 1))}>
                <Plus size={14} strokeWidth={1.8} />
              </button>
              <button className="icon-btn sm" aria-pressed={showMdFind} title="文档内搜索 (Ctrl+F)"
                onClick={() => { setShowMdFind(v => !v); requestAnimationFrame(() => mdFindInputRef.current?.focus()); }}>
                <Search size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>

          <div className="md-body">
            {showOutline && headings.length > 0 && (
              <nav className="outline-drawer" aria-label="文档目录">
                <div className="drawer-label">文档目录</div>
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
                    placeholder="在正文中查找…"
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
                    {mdFindQuery.trim() ? (mdMatches.length ? `${mdMatchIdx + 1}/${mdMatches.length}` : '无匹配') : ''}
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
                    <DocumentMarkdown markdown={markdown} />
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
                      setNotice(isLocalFile ? '已保存并写回本地文件' : '已保存新版本');
                    })}><Save size={15} strokeWidth={1.8} /> 保存正文</button>
                    <button onClick={() => { setEditBody(markdown); setReaderMode('read'); }}>取消</button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </main>

    <FloatingToolbar
      state={toolbar}
      busy={busy}
      onHighlight={handleToolbarHighlight}
      onComment={handleToolbarComment}
      onAskAI={handleToolbarAskAI}
      onDelete={handleToolbarDelete}
      onClose={() => setToolbar(null)}
    />

    {showRight && (
      <aside className="inspector" aria-label="批注、问答与笔记">
        <nav className="tabs" aria-label="精读工作台">
          <span className="tab-pill" style={{ transform: `translateX(${SECTION_INDEX[section] * 100}%)` }} />
          <button aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}>
            批注 <span className="tab-count tabular">{reading?.annotations.length ?? 0}</span>
          </button>
          <button aria-pressed={section === 'questions'} onClick={() => setSection('questions')}>
            问答 <span className="tab-count tabular">{reading?.turns.length ?? 0}</span>
          </button>
          <button aria-pressed={section === 'note'} onClick={() => setSection('note')}>笔记</button>
        </nav>

        <div className="inspector-body">
          {error && <p className="error" role="alert">{error}</p>}
          {notice && <p className="notice" role="status">{notice}</p>}

          {reading && section === 'annotations' && <section className="stack">
            {reading.annotations.length === 0 && (
              <p className="muted empty-pad">在正文中划选文字（或框选 PDF 区域）即可高亮批注；点击已有高亮可随时换色或删除。</p>
            )}
            {reading.annotations.map(item => <AnnotationCard key={item.id} annotation={item} token={token} busy={busy}
              autoFocus={focusAnnotationId === item.id} locate={() => locateAnchor(item.anchor)}
              update={patch => void perform(async () => {
                const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, patch, 'PUT');
                setReading(cur => cur && { ...cur, annotations });
                onChanged();
                if (patch.comment !== undefined) setNotice('批注已保存');
              })}
              remove={() => void perform(async () => {
                const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
                setReading(cur => cur && { ...cur, annotations });
                onChanged();
              })} />)}
          </section>}

          {reading && section === 'questions' && <section className="stack">
            {reading.turns.map(turn => <AnswerCard key={turn.id} turn={turn} busy={busy} cite={setEvidence}
              save={text => void perform(async () => {
                setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text })).reading);
                onChanged();
                setNotice('已保存到精选问答');
              })} />)}
            {evidence && <section className="card stack">
              <div className="section-head">
                <h2>引用 {evidence.id} · {LABELS[evidence.kind]}</h2>
                <button className="icon-btn sm" onClick={() => setEvidence(undefined)} aria-label="关闭"><X size={15} /></button>
              </div>
              <pre>{evidence.text}</pre>
              {evidence.anchor && <div className="actions"><button onClick={() => locateAnchor(evidence.anchor!)}><MapPin size={14} /> 定位正文</button></div>}
            </section>}
            {partial && <article className="card stack"><h2>正在回答</h2><RichText text={partial} citations={[]} onCite={() => {}} /></article>}
            {!ai ? <p className="muted empty-pad">在 <code>.env</code> 配置 <code>PELLUCID_AI_MODEL</code> 并重启服务即可开启问答。</p> : <form className="card stack" onSubmit={previewQuestion}>
              {selection && <div className="selection">
                {selection.imageAsset && <AssetImage asset={selection.imageAsset} token={token} />}
                <blockquote>{selection.exact}</blockquote>
                <button type="button" className="ghost" onClick={() => { setSelection(undefined); setPreview(undefined); }}>清除选区</button>
              </div>}
              <label htmlFor="q">{selection ? '针对选区提问' : '针对全文提问'}</label>
              <textarea id="q" rows={3} placeholder="输入你的问题…" value={question} disabled={busy}
                onChange={e => { setQuestion(e.target.value); setPreview(undefined); }} />
              <div className="actions"><button className="primary" disabled={busy || !question.trim()}>预览发送内容</button></div>
            </form>}
            {preview && <PreviewCard key={preview.context.hash} preview={preview.context} token={token} busy={busy} label="发送给模型"
              onConfirm={ask} onCancel={() => busy ? pendingStream.current?.abort() : setPreview(undefined)} />}
          </section>}

          {reading && section === 'note' && <section className="stack">
            {reading.insights.length > 0 && <details className="card">
              <summary>精选问答 · <span className="mono tabular">{reading.insights.length}</span></summary>
              <div className="stack insight-list">
                {reading.insights.map(item => <div key={item.id} className="insight-row">
                  <blockquote>{item.text}</blockquote>
                  <button className="icon-btn sm danger" disabled={busy} aria-label="移除" onClick={() => void perform(async () => {
                    setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                    onChanged();
                  })}><Trash2 size={14} /></button>
                </div>)}
              </div>
            </details>}
            {synthPreview && <PreviewCard preview={synthPreview.context} token={token} busy={busy} label="生成候选稿"
              onConfirm={runSynthesize} onCancel={() => busy ? pendingStream.current?.abort() : setSynthPreview(undefined)} />}
            <div className="card stack">
              <div className="section-head">
                <label htmlFor="note">手写笔记</label>
                <div className="actions">
                  {ai && <button disabled={busy} onClick={previewSynthesize}><PenLine size={14} /> AI 整理</button>}
                  <button disabled={busy || !canEditNote} onClick={() => void perform(async () => { noteEditor.edit(updateExcerpt(note, reading)); })}>
                    {note.includes(EXCERPT_START) ? '更新摘记' : '插入摘记'}
                  </button>
                </div>
              </div>
              <textarea id="note" ref={noteField} rows={13} maxLength={MAX_NOTE_CHARS}
                disabled={!canEditNote} placeholder="记录你的思考"
                value={note} onChange={event => noteEditor.edit(event.target.value)} />
              <p className="muted" role="status">
                {{ loading: '正在加载笔记', unavailable: '笔记暂不可编辑', saved: '已保存', editing: '等待自动保存', saving: '正在保存',
                  failed: '自动保存失败，可重试', conflict: '有来自另一个窗口的修改' }[noteView.status]}
              </p>
              {noteView.message && <p className="error" role="alert">{noteView.message}</p>}
              {noteView.conflict && <div className="stack">
                <label htmlFor="note-conflict">另一窗口已保存的版本</label>
                <textarea id="note-conflict" rows={5} value={noteView.conflict.body} readOnly />
                <p className="muted">对照两个版本，在手写区合并后保存。</p>
                <button type="button" disabled={busy} onClick={() => void perform(() => noteEditor.saveMerged())}>已核对，保存手写区</button>
              </div>}
              <div className="actions">
                <button disabled={busy || !['editing', 'failed'].includes(noteView.status)}
      onClick={() => void perform(() => noteEditor.save())}>立即保存</button>
                <button className="primary" disabled={busy || !canEditNote || !!noteView.conflict || !note.trim()} onClick={() => void perform(async () => {
                  const res = await api<{ path: string }>(`${path}/export`, token, { revision: await noteEditor.publicationRevision() });
                  setNotice(`已导出到 ${res.path}`);
                })}><ArrowUpRight size={14} /> 导出 Markdown</button>
                {notion && <button disabled={busy || !canEditNote || !!noteView.conflict || !note.trim()} onClick={() => void perform(async () => {
                  const res = await api<NotionExportResult>(`${path}/export/notion`, token, { revision: await noteEditor.publicationRevision() });
                  setNotice(res.updated ? `已同步到 Notion：${res.url}` : 'Notion 已是最新版本');
                })}><ArrowUpRight size={14} /> 同步 Notion</button>}
              </div>
            </div>
            {(candidate || buildingCandidate !== undefined) && <div className="card stack">
              <label htmlFor="note-candidate">AI 候选稿</label>
              <textarea id="note-candidate" ref={candidateField} rows={8} readOnly
                value={buildingCandidate ?? candidate} placeholder="正在生成候选稿…" />
              <p className="muted">选中要采纳的文字，插入手写笔记的光标处。</p>
              <div className="actions">
                <button type="button" disabled={busy || !canEditNote || !candidate} onClick={() => void perform(async () => {
                  if (noteField.current && candidateField.current) insertCandidateSelection(noteField.current, candidateField.current, noteEditor.edit);
                })}>插入选中文字</button>
                <button type="button" disabled={busy} onClick={() => setCandidate('')}>丢弃候选稿</button>
              </div>
            </div>}
          </section>}
        </div>
      </aside>
    )}
  </>;
}

function DocumentMarkdown({ markdown }: { markdown: string }) {
  const blocks: ReactNode[] = [];
  const lines = markdown.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim().startsWith('```')) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith('```')) { code.push(lines[i]!); i++; }
      i++;
      blocks.push(<pre key={`code-${i}`}>{code.join('\n')}</pre>);
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInlinePlain(heading[2]!);
      if (level === 1) blocks.push(<h1 key={`h-${i}`} id={`h-${i}`}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={`h-${i}`} id={`h-${i}`}>{content}</h2>);
      else blocks.push(<h3 key={`h-${i}`} id={`h-${i}`}>{content}</h3>);
      i++;
      continue;
    }
    if (/^[-*_]{3,}\s*$/.test(line.trim())) { blocks.push(<hr key={`hr-${i}`} />); i++; continue; }
    if (line.trim().startsWith('> ')) {
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith('> ')) { quote.push(lines[i]!.trim().slice(2)); i++; }
      blocks.push(<blockquote key={`q-${i}`}>{renderInlinePlain(quote.join(' '))}</blockquote>);
      continue;
    }
    if (/^(?:[-*]|\d+\.)\s+/.test(line.trim())) {
      const items: ReactNode[] = [];
      while (i < lines.length && /^(?:[-*]|\d+\.)\s+/.test(lines[i]!.trim())) {
        items.push(<li key={`li-${i}`}>{renderInlinePlain(lines[i]!.trim().replace(/^(?:[-*]|\d+\.)\s+/, ''))}</li>);
        i++;
      }
      blocks.push(<ul key={`ul-${i}`}>{items}</ul>);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i]!.trim() && !/^(#{1,3}\s+|```|>\s+|[-*]\s+|\d+\.\s+|[-*_]{3,}\s*$)/.test(lines[i]!.trim())) {
      para.push(lines[i]!);
      i++;
    }
    blocks.push(<p key={`p-${i}`}>{renderInlinePlain(para.join(' '))}</p>);
  }
  return <>{blocks}</>;
}

function renderInlinePlain(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, idx) => {
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={idx}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={idx}>{part.slice(2, -2)}</strong>;
    return part;
  });
}

function RichText({ text, citations, onCite }: { text: string; citations: Citation[]; onCite: (c: Citation) => void }) {
  return <div className="markdown">{text.split(/\r?\n\r?\n/).map((para, pIdx) => (
    <p key={pIdx}>{para.split(/(\[E\d+\]|`[^`]+`|\*\*[^*]+\*\*)/g).map((part, idx) => {
      if (part.startsWith('[E') && part.endsWith(']')) {
        const c = citations.find(item => `[${item.id}]` === part);
        return c ? <button key={idx} className="reference" onClick={() => onCite(c)}>{c.id}</button> : part;
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={idx}>{part.slice(1, -1)}</code>;
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={idx}>{part.slice(2, -2)}</strong>;
      return part;
    })}</p>
  ))}</div>;
}

function AnnotationCard({ annotation, token, busy, autoFocus, update, remove, locate }: {
  annotation: Annotation; token: string; busy: boolean; autoFocus: boolean;
  update: (patch: { comment?: string; color?: HighlightColor }) => void; remove: () => void; locate: () => void;
}) {
  const [comment, setComment] = useState(annotation.comment);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setComment(annotation.comment); }, [annotation.comment]);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const activeColor = annotation.color || 'amber';
  return <article className="card stack">
    {annotation.anchor.imageAsset && <AssetImage asset={annotation.anchor.imageAsset} token={token} />}
    <blockquote className={`quote-${activeColor}`}>
      {annotation.anchor.page && <span className="mono muted">p.{annotation.anchor.page} · </span>}
      {annotation.anchor.exact}
    </blockquote>
    <textarea ref={ref} rows={2} placeholder="写下你的批注…" value={comment} onChange={e => setComment(e.target.value)} />
    <div className="card-footer">
      <div className="swatches">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={COLOR_NAMES[color]} aria-pressed={activeColor === color} disabled={busy} onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        <button className="icon-btn sm" title="定位正文" onClick={locate}><MapPin size={14} /></button>
        <button className="icon-btn sm danger" title="删除高亮" onClick={remove}><Trash2 size={14} /></button>
        <button disabled={busy || comment === annotation.comment} onClick={() => update({ comment })}>保存</button>
      </div>
    </div>
  </article>;
}

function AnswerCard({ turn, busy, cite, save }: { turn: Turn; busy: boolean; cite: (c: Citation) => void; save: (t: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  return <article className="card stack">
    <h2>{turn.question}</h2>
    <div ref={ref}><RichText text={turn.answer} citations={turn.citations} onCite={cite} /></div>
    <div className="actions">
      <button disabled={busy} onMouseDown={e => e.preventDefault()} onClick={() => {
        const sel = window.getSelection();
        const part = sel?.anchorNode && sel.focusNode && ref.current?.contains(sel.anchorNode) && ref.current.contains(sel.focusNode) ? sel.toString().trim() : '';
        save(part || turn.answer);
      }}><Bookmark size={14} /> 收藏回答或选区</button>
    </div>
  </article>;
}

function PreviewCard({ preview, token, busy, label, onConfirm, onCancel }: {
  preview: ContextPreview; token: string; busy: boolean; label: string; onConfirm: () => void; onCancel: () => void;
}) {
  const [loadedImages, setLoadedImages] = useState<string[]>([]);
  return <section className="card stack">
    <h2>发送给模型的内容</h2>
    <p className="muted">{preview.title} · <span className="mono tabular">{preview.citations.length}</span> 段证据</p>
    {preview.citations.map(c => <details key={c.id}><summary><span className="mono">{c.id}</span> · {LABELS[c.kind]}</summary><pre>{c.text}</pre></details>)}
    {preview.history.length > 0 && <details>
      <summary>最近 {preview.history.length} 轮对话</summary>
      {preview.history.map(({ question, answer }, i) => <pre key={i}>{question}{'\n\n'}{answer}</pre>)}
    </details>}
    {preview.imageAssets.length > 0 && <details open>
      <summary>随请求发送的 {preview.imageAssets.length} 张截图</summary>
      {preview.imageAssets.map(asset =>
        <AssetImage key={asset} asset={asset} token={token} onLoad={() => setLoadedImages(images => [...images, asset])} />)}
    </details>}
    <div className="actions">
      <button className="primary" disabled={busy || !preview.imageAssets.every(asset => loadedImages.includes(asset))} onClick={onConfirm}>{label}</button>
      <button onClick={onCancel}>{busy ? '停止' : '取消'}</button>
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
  if (reading.insights.length) blocks.push('## 精选问答', ...reading.insights.map(item => {
    const turn = reading.turns.find(t => t.id === item.turnId);
    return turn ? `**${turn.question}**\n\n${item.text}` : item.text;
  }));
  if (!blocks.length) throw new Error('保存批注或收藏回答后即可整理摘记');
  const generated = `${EXCERPT_START}\n${blocks.join('\n\n')}\n${EXCERPT_END}`;
  const start = note.indexOf(EXCERPT_START);
  const end = note.indexOf(EXCERPT_END);
  if (start === -1 && end === -1) return `${note.trim() ? note.trimEnd() : `# ${reading.source.title}`}\n\n${generated}`;
  if (start === -1 || end < start) throw new Error('阅读摘记的起止标记不完整');
  return note.slice(0, start) + generated + note.slice(end + EXCERPT_END.length);
}

createRoot(document.getElementById('root')!).render(<App />);
