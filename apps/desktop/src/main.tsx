import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowUpRight, Bookmark, Code2, Eye, FilePlus2, FileText, Globe, Highlighter,
  ListTree, MapPin, MessageSquare, PenLine, RefreshCw, Save, Search, Settings2, Trash2, Upload, X,
} from 'lucide-react';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { HIGHLIGHT_COLORS, MAX_QUOTE_CHARS } from '../../../shared/protocol.ts';
import type {
  Anchor, Annotation, AnswerEvent, Citation, ContextPreview, HighlightColor,
  Question, Reading, Source, SourceSummary, SynthesizeEvent, Turn,
} from '../../../shared/protocol.ts';
import { AssetImage, PdfViewer } from './PdfViewer.tsx';
import './desktop.css';

type Section = 'annotations' | 'questions' | 'note';
type FilterKind = 'all' | 'web' | 'pdf' | 'markdown';

interface DesktopBridge {
  getToken: () => Promise<string>;
  copyToken: () => Promise<boolean>;
  pickMarkdownFile: () => Promise<string | null>;
  pickPdfFile: () => Promise<string | null>;
  openExternal: (url: string) => Promise<void>;
}

const desktopBridge = (window as unknown as { pellucidDesktop?: DesktopBridge }).pellucidDesktop;
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, note: 2 };
const COLOR_NAMES: Record<HighlightColor, string> = { amber: '琥珀黄', sage: '苔藓绿', sky: '晴空蓝', rose: '珊瑚红' };
const LABELS: Record<Citation['kind'], string> = { selection: '选区原文', document: '归档正文', annotation: '我的批注', insight: '精选问答' };

async function hubRequest(path: string, token: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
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

// Lightweight text-index anchoring inside the reader pane (mirrors extension's anchors.ts)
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

function App() {
  const [token, setToken] = useState(() => localStorage.getItem('pellucid-token') || '');
  const [tokenInput, setTokenInput] = useState(() => localStorage.getItem('pellucid-token') || '');
  const [connected, setConnected] = useState(false);
  const [ai, setAI] = useState(false);
  const [showAuth, setShowAuth] = useState(false);
  const [authError, setAuthError] = useState('');

  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [query, setQuery] = useState('');
  const [kindFilter, setKindFilter] = useState<FilterKind>('all');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showImport, setShowImport] = useState(false);
  const [importPath, setImportPath] = useState('');
  const [importError, setImportError] = useState('');

  const connect = useCallback(async (value: string, save = false) => {
    setAuthError('');
    try {
      const status = await api<{ aiEnabled: boolean }>('/v1/status', value);
      if (save) localStorage.setItem('pellucid-token', value);
      setToken(value);
      setConnected(true);
      setAI(status.aiEnabled);
      setShowAuth(false);
    } catch (err) {
      setConnected(false);
      setAuthError(err instanceof Error ? err.message : '连接失败');
    }
  }, []);

  useEffect(() => {
    if (token) { void connect(token); return; }
    if (desktopBridge) {
      void desktopBridge.getToken().then(autoToken => {
        if (autoToken) { setTokenInput(autoToken); void connect(autoToken, true); }
      });
    }
  }, [connect, token]);

  const loadSources = useCallback(async () => {
    if (!connected || !token) return;
    const params = new URLSearchParams();
    if (query.trim()) params.set('q', query.trim());
    if (kindFilter !== 'all') params.set('kind', kindFilter);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const data = await api<{ sources: SourceSummary[] }>(`/v1/sources${qs}`, token);
    setSources(data.sources);
    setSelectedId(current => current ?? data.sources[0]?.id ?? null);
  }, [connected, kindFilter, query, token]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadSources(); }, 120);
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

  async function importByFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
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
      const markdown = await file.text();
      const title = file.name.replace(/\.(md|markdown|txt)$/i, '');
      const { source } = await api<{ source: Source }>('/v1/local/markdown', token, { title, markdown });
      setShowImport(false);
      await loadSources();
      setSelectedId(source.id);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : '导入失败');
    }
  }

  async function removeSource(id: string) {
    await api(`/v1/sources/${id}`, token, undefined, 'DELETE');
    if (selectedId === id) setSelectedId(null);
    await loadSources();
  }

  if (!connected || showAuth) {
    return <div className="auth-page">
      <section className="card stack auth-card">
        <div className="brand"><span className="brand-mark" /> Pellucid 本地阅读工作台</div>
        <p className="muted">粘贴 `.pellucid/pairing-token` 文件中的 48 位配对令牌连接本地核心。</p>
        <form className="stack" onSubmit={e => { e.preventDefault(); void connect(tokenInput.trim(), true); }}>
          <label htmlFor="tok">配对令牌</label>
          <input id="tok" type="password" autoComplete="off" value={tokenInput} onChange={e => setTokenInput(e.target.value)} />
          <div className="actions">
            <button className="primary" disabled={!tokenInput.trim()}>连接工作台</button>
            {desktopBridge && <button type="button" onClick={() => void desktopBridge.copyToken()}>复制配对令牌</button>}
            {connected && <button type="button" onClick={() => setShowAuth(false)}>返回</button>}
          </div>
        </form>
        {authError && <p className="error" role="alert">{authError}</p>}
      </section>
    </div>;
  }

  return <div className="workbench">
    <aside className="sidebar">
      <header className="pane-header">
        <div className="brand"><span className="brand-mark" /> Pellucid</div>
        <div className="actions">
          <button className="icon-btn" title="导入本地 Markdown" aria-label="导入本地 Markdown" aria-pressed={showImport}
            onClick={() => { setShowImport(v => !v); setImportError(''); }}>
            <FilePlus2 size={16} strokeWidth={1.8} />
          </button>
          <button className="icon-btn" title="配对与连接设置" aria-label="设置" onClick={() => setShowAuth(true)}>
            <span className="dot online" />
            <Settings2 size={16} strokeWidth={1.8} />
          </button>
        </div>
      </header>

      <div className="sidebar-controls">
        <div className="search-field">
          <Search size={15} strokeWidth={1.8} />
          <input type="search" placeholder="搜索标题、网址或文件…" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
        <div className="filter-pills">
          {([['all', '全部'], ['web', '网页'], ['pdf', 'PDF'], ['markdown', 'Markdown']] as const).map(([key, label]) => (
            <button key={key} aria-pressed={kindFilter === key} onClick={() => setKindFilter(key)}>{label}</button>
          ))}
        </div>
      </div>

      {showImport && <section className="import-box stack">
        {desktopBridge ? <>
          <button className="upload-btn" type="button" onClick={() => void pickNativePdf()}>
            <Upload size={15} strokeWidth={1.8} /> 选择本地 .pdf 论文/书籍
          </button>
          <button className="upload-btn" type="button" onClick={() => void pickNativeMarkdown()}>
            <Upload size={15} strokeWidth={1.8} /> 选择本地 .md 文件（支持双向同步）
          </button>
        </> : (
          <label className="upload-btn">
            <Upload size={15} strokeWidth={1.8} /> 选择本地 .pdf 或 .md 文件
            <input type="file" accept=".pdf,.md,.markdown,.txt" hidden onChange={e => void importByFile(e)} />
          </label>
        )}
        <form className="stack" onSubmit={e => void importByPath(e)}>
          <input placeholder="或粘贴本地 .pdf / .md 绝对路径" value={importPath} onChange={e => setImportPath(e.target.value)} />
          <button className="primary" disabled={!importPath.trim()}>按路径导入</button>
        </form>
        {importError && <p className="error">{importError}</p>}
      </section>}

      <div className="source-list">
        {sources.length === 0 && <p className="muted empty-pad">暂无资料，点击上方导入 Markdown 或使用 Chrome 插件归档网页</p>}
        {sources.map(item => {
          const subtitle = item.kind === 'web'
            ? (() => { try { return new URL(item.url).hostname; } catch { return item.url; } })()
            : item.url.startsWith('file://') ? decodeURIComponent(item.url.split('/').pop() || 'Markdown') : 'Markdown';
          return <div key={item.id} className={selectedId === item.id ? 'source-item active' : 'source-item'} onClick={() => setSelectedId(item.id)}>
            <div className="source-item-head">
              {item.kind === 'web' ? <Globe size={14} strokeWidth={1.8} /> : <FileText size={14} strokeWidth={1.8} />}
              <span className="source-item-title">{item.title}</span>
              <button className="icon-btn danger small-del" title="删除资料" aria-label="删除资料"
                onClick={e => { e.stopPropagation(); void removeSource(item.id); }}>
                <Trash2 size={14} strokeWidth={1.8} />
              </button>
            </div>
            <div className="source-item-meta">
              <span className="mono">{subtitle}</span>
              <span className="mono tabular">{item.annotationCount} 批注 · {item.insightCount} 精选</span>
            </div>
          </div>;
        })}
      </div>
    </aside>

    {selectedId ? (
      <DocumentWorkspace key={selectedId} sourceId={selectedId} token={token} ai={ai} onChanged={() => void loadSources()} />
    ) : (
      <main className="empty-workspace">
        <Highlighter size={28} strokeWidth={1.5} />
        <h2>选择一篇文档开始精读</h2>
        <p className="muted">左侧统一管理 Chrome 网页归档与本地 Markdown，支持四色划词批注、上下文问答、AI 整理笔记与增量导出 Obsidian。</p>
      </main>
    )}
  </div>;
}

function DocumentWorkspace({ sourceId, token, ai, onChanged }: {
  sourceId: string; token: string; ai: boolean; onChanged: () => void;
}) {
  const [reading, setReading] = useState<Reading | null>(null);
  const [markdown, setMarkdown] = useState('');
  const [editBody, setEditBody] = useState('');
  const [readerMode, setReaderMode] = useState<'read' | 'source'>('read');
  const [showOutline, setShowOutline] = useState(false);

  const [section, setSection] = useState<Section>('annotations');
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [selection, setSelection] = useState<Anchor>();
  const [floatingBar, setFloatingBar] = useState<{ left: number; top: number; anchor: Anchor } | null>(null);
  const [pdfLocate, setPdfLocate] = useState<{ page: number; seq: number }>();

  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [synthPreview, setSynthPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [partial, setPartial] = useState('');
  const [draft, setDraft] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const articleRef = useRef<HTMLElement>(null);
  const pendingStream = useRef<AbortController | null>(null);
  const path = `/v1/sources/${sourceId}`;

  const load = useCallback(async () => {
    const [{ reading: r }, { markdown: md }] = await Promise.all([
      api<{ reading: Reading }>(path, token),
      api<{ markdown: string }>(`${path}/archive`, token),
    ]);
    setReading(r);
    setMarkdown(md);
    setEditBody(md);
  }, [path, token]);

  useEffect(() => {
    void load().catch(err => setError(err instanceof Error ? err.message : '加载失败'));
    return () => { pendingStream.current?.abort(); };
  }, [load]);

  // Paint 4-color CSS Custom Highlights inside the reader pane
  useEffect(() => {
    if (readerMode !== 'read' || !articleRef.current || !reading || typeof CSS === 'undefined' || !('highlights' in CSS)) return;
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
  }, [markdown, readerMode, reading]);

  const headings = useMemo(() => extractHeadings(markdown), [markdown]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : '操作失败'); }
    finally { setBusy(false); }
  }

  function handleSelection() {
    if (readerMode !== 'read' || !articleRef.current) { setFloatingBar(null); return; }
    const sel = window.getSelection();
    const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    if (!range) { setFloatingBar(null); return; }
    const anchor = makeAnchor(range, articleRef.current);
    if (!anchor) { setFloatingBar(null); return; }
    const rect = range.getBoundingClientRect();
    setFloatingBar({
      left: Math.max(12, Math.min(rect.left + rect.width / 2 - 96, window.innerWidth - 220)),
      top: Math.max(12, rect.top > 56 ? rect.top - 50 : rect.bottom + 8),
      anchor,
    });
  }

  function createHighlight(color: HighlightColor, openComment = false) {
    if (!floatingBar) return;
    const { anchor } = floatingBar;
    const id = crypto.randomUUID();
    setFloatingBar(null);
    window.getSelection()?.removeAllRanges();
    void perform(async () => {
      const { annotations } = await api<{ annotations: Annotation[] }>(`${path}/annotations`, token, { id, anchor, color });
      setReading(cur => cur && { ...cur, annotations });
      onChanged();
      if (openComment) { setFocusAnnotationId(id); setSection('annotations'); }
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
      let built = '';
      let finished = false;
      try {
        const res = await hubRequest(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...synthPreview.input, contextHash: synthPreview.context.hash }),
        });
        await consumeSSE<SynthesizeEvent>(res, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') { built += event.text; setDraft(built); }
          if (event.type === 'done') { setDraft(event.note); finished = true; }
        });
        if (!finished) throw new Error('整理中断，请重试');
        setSynthPreview(undefined);
        setNotice('已生成笔记草稿，审阅后可导出');
      } catch (err) {
        if (!controller.signal.aborted) throw err;
      } finally {
        pendingStream.current = null;
      }
    });
  }

  const note = draft ?? reading?.note ?? '';
  const isLocalFile = Boolean(reading?.source.kind === 'markdown' && reading.source.url.startsWith('file://'));
  const isPdf = reading?.source.kind === 'pdf';
  const kindLabel = isPdf ? 'PDF' : reading?.source.kind === 'markdown' ? 'Markdown' : '网页快照';

  return <>
    <main className="reader-pane">
      <header className="pane-header reader-header">
        <div className="reader-title-group">
          <h1>{reading?.source.title || '加载中…'}</h1>
          <span className="mono muted">{kindLabel}</span>
        </div>
        <div className="actions">
          {!isPdf && headings.length > 0 && <button className="icon-btn" title="大纲目录" aria-label="大纲目录" aria-pressed={showOutline} onClick={() => setShowOutline(v => !v)}>
            <ListTree size={16} strokeWidth={1.8} />
          </button>}
          {reading?.source.kind === 'markdown' && <button className="ghost" onClick={() => setReaderMode(m => m === 'read' ? 'source' : 'read')}>
            {readerMode === 'read' ? <><Code2 size={15} strokeWidth={1.8} /> 源码</> : <><Eye size={15} strokeWidth={1.8} /> 精读</>}
          </button>}
          {isLocalFile && <button className="icon-btn" title="从磁盘重新读取最新文件" aria-label="同步原文件" disabled={busy}
            onClick={() => void perform(async () => { await api(`${path}/reload`, token, {}); await load(); onChanged(); setNotice('已同步磁盘最新版本'); })}>
            <RefreshCw size={15} strokeWidth={1.8} />
          </button>}
        </div>
      </header>

      <div className="reader-body">
        {isPdf ? (
          <PdfViewer
            sourceId={sourceId}
            token={token}
            annotations={reading.annotations}
            needsIndex={markdown === '[PDF 正在建立全文索引]'}
            locateTarget={pdfLocate}
            onSelect={setFloatingBar}
            onIndexed={async text => {
              await api(`${path}/archive`, token, { markdown: text }, 'PUT');
              setMarkdown(text);
            }}
            onError={setError}
          />
        ) : <>
          {showOutline && headings.length > 0 && <nav className="outline-drawer" aria-label="文档大纲">
            {headings.map(item => <button key={item.id} className={`outline-item level-${item.level}`}
              onClick={() => document.getElementById(item.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
              {item.text}
            </button>)}
          </nav>}

          {readerMode === 'read' ? (
            <article ref={articleRef} className="prose" onMouseUp={handleSelection}>
              <DocumentMarkdown markdown={markdown} />
            </article>
          ) : (
            <div className="source-editor">
              <textarea value={editBody} onChange={e => setEditBody(e.target.value)} />
              <div className="actions">
                <button className="primary" disabled={busy || editBody === markdown} onClick={() => void perform(async () => {
                  await api(`${path}/archive`, token, { markdown: editBody }, 'PUT');
                  await load();
                  onChanged();
                  setReaderMode('read');
                  setNotice(isLocalFile ? '已保存并写回本地文件' : '已保存新版本');
                })}><Save size={15} strokeWidth={1.8} /> 保存正文</button>
                <button onClick={() => { setEditBody(markdown); setReaderMode('read'); }}>取消</button>
              </div>
            </div>
          )}
        </>}
      </div>

      {floatingBar && <div className="float-bar" style={{ left: floatingBar.left, top: floatingBar.top }} onMouseDown={e => e.preventDefault()}>
        <div className="swatches">
          {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
            aria-label={COLOR_NAMES[color]} onClick={() => createHighlight(color)} />)}
        </div>
        <span className="bar-divider" />
        <button className="bar-action comment" title="添加批注" aria-label="添加批注" onClick={() => createHighlight('amber', true)}>
          <MessageSquare size={15} strokeWidth={1.8} />
        </button>
        <button className="bar-action ai" title="向 AI 提问" aria-label="向 AI 提问" onClick={() => {
          setSelection(floatingBar.anchor);
          setFloatingBar(null);
          setSection('questions');
        }}>
          <PenLine size={15} strokeWidth={1.8} />
        </button>
      </div>}
    </main>

    <aside className="inspector">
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
          {reading.annotations.length === 0 && <p className="muted empty-pad">在中间正文划选文字，即可添加四色高亮与批注</p>}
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
              <button className="icon-btn" onClick={() => setEvidence(undefined)} aria-label="关闭"><X size={15} /></button>
            </div>
            <pre>{evidence.text}</pre>
            {evidence.anchor && <div className="actions"><button onClick={() => locateAnchor(evidence.anchor!)}><MapPin size={15} /> 定位正文</button></div>}
          </section>}
          {partial && <article className="card stack"><h2>正在回答</h2><RichText text={partial} citations={[]} onCite={() => {}} /></article>}
          {!ai ? <p className="muted">在 <code>.env</code> 配置 <code>PELLUCID_AI_MODEL</code> 并重启服务即可开启问答。</p> : <form className="card stack" onSubmit={previewQuestion}>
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
          {preview && <PreviewCard preview={preview.context} busy={busy} label="发送给模型"
            onConfirm={ask} onCancel={() => busy ? pendingStream.current?.abort() : setPreview(undefined)} />}
        </section>}

        {reading && section === 'note' && <section className="stack">
          {reading.insights.length > 0 && <details className="card">
            <summary>精选问答 · <span className="mono tabular">{reading.insights.length}</span></summary>
            <div className="stack insight-list">
              {reading.insights.map(item => <div key={item.id} className="insight-row">
                <blockquote>{item.text}</blockquote>
                <button className="icon-btn danger" disabled={busy} aria-label="移除" onClick={() => void perform(async () => {
                  setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                  onChanged();
                })}><Trash2 size={15} /></button>
              </div>)}
            </div>
          </details>}
          {synthPreview && <PreviewCard preview={synthPreview.context} busy={busy} label="开始整理笔记"
            onConfirm={runSynthesize} onCancel={() => busy ? pendingStream.current?.abort() : setSynthPreview(undefined)} />}
          <div className="card stack">
            <div className="section-head">
              <label htmlFor="note">研究笔记</label>
              <div className="actions">
                {ai && <button disabled={busy} onClick={previewSynthesize}><PenLine size={15} /> AI 整理笔记</button>}
                <button disabled={busy} onClick={() => void perform(async () => { setDraft(updateExcerpt(note, reading)); })}>
                  {note.includes(EXCERPT_START) ? '更新摘记' : '插入摘记'}
                </button>
              </div>
            </div>
            <textarea id="note" rows={12} placeholder="记录你的思考，或让 AI 结合全文与批注整理草稿" value={note} onChange={e => setDraft(e.target.value)} />
            <div className="actions">
              <button disabled={busy} onClick={() => void perform(async () => { await api(`${path}/note`, token, { body: note }, 'PUT'); setNotice('草稿已保存'); })}>保存草稿</button>
              <button className="primary" disabled={busy || !note.trim()} onClick={() => void perform(async () => {
                const res = await api<{ path: string }>(`${path}/export`, token, { body: note });
                setNotice(`已导出到 ${res.path}`);
              })}><ArrowUpRight size={15} /> 导出 Markdown</button>
            </div>
          </div>
        </section>}
      </div>
    </aside>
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
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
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
    const para: string[] = [];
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
        <button className="icon-btn" title="定位正文" onClick={locate}><MapPin size={15} /></button>
        <button className="icon-btn danger" title="删除高亮" onClick={remove}><Trash2 size={15} /></button>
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
      }}><Bookmark size={15} /> 收藏回答或选区</button>
    </div>
  </article>;
}

function PreviewCard({ preview, busy, label, onConfirm, onCancel }: {
  preview: ContextPreview; busy: boolean; label: string; onConfirm: () => void; onCancel: () => void;
}) {
  return <section className="card stack">
    <h2>发送给模型的内容</h2>
    <p className="muted">{preview.title} · <span className="mono tabular">{preview.citations.length}</span> 段证据</p>
    {preview.citations.map(c => <details key={c.id}><summary><span className="mono">{c.id}</span> · {LABELS[c.kind]}</summary><pre>{c.text}</pre></details>)}
    <div className="actions">
      <button className="primary" disabled={busy} onClick={onConfirm}>{label}</button>
      <button onClick={onCancel}>{busy ? '停止' : '取消'}</button>
    </div>
  </section>;
}

const EXCERPT_START = '<!-- PELLUCID:EXCERPTS -->';
const EXCERPT_END = '<!-- PELLUCID:END-EXCERPTS -->';

function updateExcerpt(note: string, reading: Reading) {
  const blocks = [];
  if (reading.annotations.length) blocks.push('## 阅读批注', ...reading.annotations.map(item =>
    `${item.anchor.exact.split(/\r?\n/).map(l => `> ${l}`).join('\n')}${item.comment ? `\n\n${item.comment}` : ''}`));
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
