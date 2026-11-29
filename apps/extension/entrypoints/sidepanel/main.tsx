import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeft, ArrowUpRight, Bookmark, FileText, Highlighter, Library,
  MapPin, MessageSquare, PenLine, RefreshCw, Search, Settings2, Trash2, X,
} from 'lucide-react';
import { browser } from 'wxt/browser';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, MAX_NOTE_CHARS, insightMarkdown, sourceUrl } from '../../../../shared/protocol.ts';
import { createNoteEditor, insertCandidateSelection } from '../../../../shared/note-editor.ts';
import type {
  Anchor, Annotation, AnswerEvent, AppearanceSettings, Capture, Citation, ContextPreview,
  HighlightColor, NoteSaveResult, Question, ReaderRequest, Reading, RequestResult, SourceSummary, SynthesizeEvent, Turn,
} from '../../../../shared/protocol.ts';
import { api, errorMessage, request, storedToken, unwrap } from '../../lib/api';
import './panel.css';

type ActivePage = { id: number; url: string };
type Section = 'annotations' | 'questions' | 'note';
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, note: 2 };

const COLOR_NAMES: Record<HighlightColor, string> = { amber: '琥珀黄', sage: '苔藓绿', sky: '晴空蓝', rose: '珊瑚红' };
const LABELS: Record<Citation['kind'], string> = { selection: '选区原文', document: '归档正文', annotation: '我的批注', insight: '精选问答', web: '联网搜索' };

async function reader<T>(tabId: number, message: ReaderRequest): Promise<T> {
  return unwrap(await browser.tabs.sendMessage(tabId, message) as RequestResult<T>);
}

async function enableReader(page: ActivePage) {
  const url = new URL(page.url);
  const site = `${url.protocol}//${url.hostname}/*`;
  if (!await browser.permissions.request({ origins: [site] })) throw new Error('需要站点权限才能启用划词');
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(site));
  const id = `reader-${Array.from(new Uint8Array(bytes).slice(0, 12), byte => byte.toString(16).padStart(2, '0')).join('')}`;
  const script = '/content-scripts/reader.js';
  if (!(await browser.scripting.getRegisteredContentScripts({ ids: [id] })).length) {
    await browser.scripting.registerContentScripts([{ id, matches: [site], js: [script.slice(1)], runAt: 'document_idle' }]);
  }
  await browser.scripting.executeScript({ target: { tabId: page.id }, files: [script] });
  if (!await reader<boolean>(page.id, { type: 'reader:status' }).catch(() => false)) {
    throw new Error('划词工具未加载，请刷新网页后重试');
  }
}

async function consumeSSE<T>(response: Response, onEvent: (event: T) => void) {
  if (!response.body) throw new Error('模型响应无法读取');
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  const events = stream.getReader();
  try {
    while (true) {
      const { value, done } = await events.read();
      if (done) break;
      onEvent(JSON.parse(value.data) as T);
    }
  } finally {
    await events.cancel().catch(() => {});
  }
}

function Panel() {
  const [appearance, setAppearance] = useState<AppearanceSettings>(DEFAULT_APPEARANCE);
  const [token, setToken] = useState('');
  const [input, setInput] = useState('');
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(false);
  const [ai, setAI] = useState(false);
  const [view, setView] = useState<'page' | 'library' | 'settings'>('page');
  const [pinnedSourceId, setPinnedSourceId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [page, setPage] = useState<ActivePage | null>(null);
  const tabRead = useRef(0);

  useEffect(() => {
    document.documentElement.style.setProperty('--glass-alpha', String(appearance.opacity));
    document.documentElement.style.setProperty('--glass-blur', `${appearance.blur}px`);
  }, [appearance]);

  function updateAppearance(patch: Partial<AppearanceSettings>) {
    const next = { ...appearance, ...patch };
    setAppearance(next);
    void browser.storage.local.set({ appearance: next });
  }

  const readTab = useCallback(async () => {
    const read = ++tabRead.current;
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (read !== tabRead.current) return;
    try {
      setPage(tab?.id !== undefined && tab.url ? { id: tab.id, url: sourceUrl(tab.url) } : null);
    } catch { setPage(null); }
  }, []);

  async function connect(value: string, save = false) {
    setError('');
    try {
      const { aiEnabled } = await api<{ aiEnabled: boolean }>('/v1/status', value);
      if (save) await browser.storage.local.set({ token: value });
      setToken(value);
      setConnected(true);
      setAI(aiEnabled);
      setView('page');
      void readTab();
    } catch (failure) {
      setError(errorMessage(failure));
      setConnected(false);
    }
  }

  useEffect(() => {
    void browser.storage.local.get('appearance').then(({ appearance: saved }) => {
      if (saved && typeof saved === 'object') setAppearance({ ...DEFAULT_APPEARANCE, ...(saved as Partial<AppearanceSettings>) });
    }).catch(() => {});
    void storedToken().then(async value => {
      setInput(value);
      if (value) await connect(value);
    }).catch(failure => setError(errorMessage(failure))).finally(() => setReady(true));

    const updated: Parameters<typeof browser.tabs.onUpdated.addListener>[0] = (_id, change, tab) => {
      if (tab.active && (change.status === 'complete' || change.url)) void readTab();
    };
    const activated = () => { void readTab(); };
    const invoked: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'session' && Object.keys(changes).some(key => key.startsWith('invoked:'))) void readTab();
      if (area === 'local' && changes.appearance?.newValue) {
        setAppearance({ ...DEFAULT_APPEARANCE, ...(changes.appearance.newValue as Partial<AppearanceSettings>) });
      }
    };
    void readTab();
    browser.tabs.onActivated.addListener(activated);
    browser.tabs.onUpdated.addListener(updated);
    browser.storage.onChanged.addListener(invoked);
    return () => {
      browser.tabs.onActivated.removeListener(activated);
      browser.tabs.onUpdated.removeListener(updated);
      browser.storage.onChanged.removeListener(invoked);
    };
  }, [readTab]);

  function pair(event: FormEvent) {
    event.preventDefault();
    void connect(input.trim(), true);
  }

  const showSettings = ready && (!connected || view === 'settings');
  return <div className="shell">
    <header className="masthead">
      <div className="brand">
        <img className="brand-symbol" src="/assets/pellucid-mark.svg" alt="" />
        <img className="brand-wordmark" src="/assets/pellucid-wordmark.png" alt="Pellucid" />
      </div>
      <div className="masthead-actions">
        {connected && <button className="icon-btn" title="资料库" aria-label="资料库" aria-pressed={view === 'library'}
          onClick={() => setView(v => v === 'library' ? 'page' : 'library')}>
          <Library size={16} strokeWidth={1.8} aria-hidden />
        </button>}
        <button className="icon-btn" title={connected ? '本地服务已连接 · 设置' : '本地服务未连接 · 设置'} aria-label="设置"
          aria-expanded={showSettings} onClick={() => setView(v => v === 'settings' ? 'page' : 'settings')}>
          <span className={connected ? 'dot online' : 'dot'} />
          <Settings2 size={16} strokeWidth={1.8} aria-hidden />
        </button>
      </div>
    </header>

    {!ready && <div className="body"><p className="muted">正在连接本地服务…</p></div>}

    {showSettings && <div className="body fade-in">
      <section className="card stack">
        <div className="section-head">
          <h2>外观与显示</h2>
          {(appearance.opacity !== DEFAULT_APPEARANCE.opacity || appearance.blur !== DEFAULT_APPEARANCE.blur) && (
            <button className="ghost" onClick={() => updateAppearance({ opacity: DEFAULT_APPEARANCE.opacity, blur: DEFAULT_APPEARANCE.blur })}>恢复默认</button>
          )}
        </div>
        <div className="setting-row">
          <div className="section-head">
            <label htmlFor="glass-opacity">玻璃不透明度</label>
            <span className="mono muted tabular">{Math.round(appearance.opacity * 100)}%</span>
          </div>
          <input id="glass-opacity" type="range" min={0.28} max={0.92} step={0.02} value={appearance.opacity}
            onChange={event => updateAppearance({ opacity: Number(event.target.value) })} />
        </div>
        <div className="setting-row">
          <div className="section-head">
            <label htmlFor="glass-blur">背景模糊度</label>
            <span className="mono muted tabular">{appearance.blur}px</span>
          </div>
          <input id="glass-blur" type="range" min={6} max={28} step={1} value={appearance.blur}
            onChange={event => updateAppearance({ blur: Number(event.target.value) })} />
        </div>
      </section>

      <section className="card stack">
        <h2>连接本地服务</h2>
        <p className="muted">在项目根目录运行 <code>node --env-file-if-exists=.env apps/hub/main.ts</code>，将 <code>pairing-token</code> 粘贴到下方。</p>
        <form className="stack" onSubmit={pair}>
          <label htmlFor="token">配对令牌</label>
          <input id="token" type="password" autoComplete="off" value={input} onChange={event => setInput(event.target.value)} />
          <div className="actions"><button className="primary" disabled={!input.trim()}>连接</button></div>
        </form>
        {error && <p role="alert" className="error">{error}</p>}
      </section>
    </div>}

    {connected && view === 'library' && <div className="body fade-in">
      <LibraryView token={token} onSelect={id => { setPinnedSourceId(id); setView('page'); }} />
    </div>}

    {connected && view === 'page' && (pinnedSourceId ? (
      <ReadingPanel key={`source:${pinnedSourceId}`} sourceId={pinnedSourceId} page={page} token={token} ai={ai} onBack={() => setPinnedSourceId(null)} />
    ) : page ? (
      <ReadingPanel key={`${page.id}:${page.url}`} page={page} token={token} ai={ai} />
    ) : (
      <div className="body fade-in">
        <section className="card stack empty-state">
          <Highlighter size={22} strokeWidth={1.6} aria-hidden />
          <h2>在普通网页上开始阅读</h2>
          <div className="actions">
            <button onClick={() => void readTab()}><RefreshCw size={15} strokeWidth={1.8} /> 重新识别</button>
            <button className="primary" onClick={() => setView('library')}><Library size={15} strokeWidth={1.8} /> 打开资料库</button>
          </div>
        </section>
      </div>
    ))}
  </div>;
}

function LibraryView({ token, onSelect }: { token: string; onSelect: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError('');
      const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
      void api<{ sources: SourceSummary[] }>(`/v1/sources${qs}`, token)
        .then(data => setSources(data.sources), failure => setError(errorMessage(failure)))
        .finally(() => setLoading(false));
    }, 150);
    return () => clearTimeout(timer);
  }, [query, token]);

  return <section className="stack" aria-label="本地资料库">
    <div className="section-head">
      <h2>本地资料库</h2>
      <span className="mono muted tabular">{sources.length} 篇</span>
    </div>
    <div className="search-field">
      <Search size={15} strokeWidth={1.8} aria-hidden />
      <input type="search" placeholder="搜索标题或网址" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    {error && <p className="error" role="alert">{error}</p>}
    {loading && <p className="muted">正在读取…</p>}
    {!loading && sources.length === 0 && <p className="muted">暂无归档记录</p>}
    {sources.map(item => {
      const host = (() => { try { return new URL(item.url).hostname; } catch { return item.url; } })();
      return <button key={item.id} className="card library-item" onClick={() => onSelect(item.id)}>
        <span className="library-title">{item.title}</span>
        <span className="library-meta">
          <span className="mono">{host}</span>
          <span className="mono tabular">{item.annotationCount} 批注 · {item.insightCount} 精选</span>
        </span>
      </button>;
    })}
  </section>;
}

function ReadingPanel({ page, sourceId, token, ai, onBack }: {
  page: ActivePage | null; sourceId?: string; token: string; ai: boolean; onBack?: () => void;
}) {
  const [reading, setReading] = useState<Reading | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [section, setSection] = useState<Section>('annotations');
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [selection, setSelection] = useState<Anchor>();
  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [synthPreview, setSynthPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [partial, setPartial] = useState('');
  const [candidate, setCandidate] = useState('');
  const [buildingCandidate, setBuildingCandidate] = useState<string>();
  const [archive, setArchive] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingStream = useRef<AbortController | null>(null);
  const latestLoad = useRef(0);

  const isLiveTab = Boolean(!sourceId && page);
  const matchesActiveTab = Boolean(page && (!sourceId || reading?.source.url === page.url));
  const selectionKey = page ? `selection:${page.id}` : '';
  const focusKey = page ? `focus:${page.id}` : '';
  const path = `/v1/sources/${reading?.source.id}`;
  const noteField = useRef<HTMLTextAreaElement>(null);
  const candidateField = useRef<HTMLTextAreaElement>(null);
  const noteSourceId = reading?.source.id ?? '';
  const noteEditor = useMemo(() => createNoteEditor(noteSourceId, localStorage, async draft => {
    const res = await request(`${path}/note`, token, { method: 'PUT', body: JSON.stringify(draft) }, true);
    return res.json() as Promise<NoteSaveResult>;
  }), [noteSourceId, path, token]);
  const noteView = useSyncExternalStore(noteEditor.subscribe, noteEditor.getSnapshot);
  const note = noteView.body;
  const canEditNote = noteView.status !== 'loading' && noteView.status !== 'unavailable';

  useEffect(() => noteEditor.activate(), [noteEditor]);
  useEffect(() => {
    if (reading) noteEditor.load({ body: reading.note ?? '', revision: reading.noteRevision });
  }, [noteEditor, reading]);

  const load = useCallback(async () => {
    const loadId = ++latestLoad.current;
    if (sourceId) {
      const value = await api<{ reading: Reading }>(`/v1/sources/${sourceId}`, token);
      if (loadId === latestLoad.current) setReading(value.reading);
      return;
    }
    if (!page) return;
    void reader<boolean>(page.id, { type: 'reader:status' }).then(value => setEnabled(value), () => setEnabled(false));
    await browser.runtime.sendMessage({ type: 'panel:sync' }).then(result => unwrap(result as RequestResult<unknown>));
    const value = await api<{ reading: Reading | null }>(`/v1/page?url=${encodeURIComponent(page.url)}`, token);
    if (loadId === latestLoad.current) setReading(value.reading);
  }, [page, sourceId, token]);

  useEffect(() => {
    function refresh() { void load().catch(failure => setError(errorMessage(failure))); }
    function acceptSelection(value: { url: string; anchor: Anchor } | undefined) {
      if (page && value?.url === page.url) {
        setSelection(value.anchor);
        setPreview(undefined);
        setSection('questions');
      } else setSelection(undefined);
    }
    function acceptFocus(value: { url: string; annotationId: string } | undefined) {
      if (page && value?.url === page.url) {
        setFocusAnnotationId(value.annotationId);
        setSection('annotations');
        void browser.storage.session.remove(focusKey);
      }
    }

    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'session' || !isLiveTab || !page) return;
      if (changes[selectionKey]) acceptSelection(changes[selectionKey].newValue as Parameters<typeof acceptSelection>[0]);
      if (changes[focusKey]) acceptFocus(changes[focusKey].newValue as Parameters<typeof acceptFocus>[0]);
      if (changes[`page:${page.id}`]) refresh();
    };
    browser.storage.onChanged.addListener(changed);
    if (isLiveTab && page) {
      void browser.storage.session.get([selectionKey, focusKey]).then(values => {
        acceptSelection(values[selectionKey] as Parameters<typeof acceptSelection>[0]);
        acceptFocus(values[focusKey] as Parameters<typeof acceptFocus>[0]);
      });
    }
    refresh();
    return () => {
      browser.storage.onChanged.removeListener(changed);
      pendingStream.current?.abort();
    };
  }, [focusKey, isLiveTab, load, page, selectionKey]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  function syncTabHighlights() {
    if (matchesActiveTab && page) void reader(page.id, { type: 'reader:refresh' }).catch(() => {});
  }

  function openArchive(versionId?: string) {
    void perform(async () => {
      const suffix = versionId ? `?version=${encodeURIComponent(versionId)}` : '';
      setArchive((await api<{ markdown: string }>(`${path}/archive${suffix}`, token)).markdown);
    });
  }

  function locate(anchor: Anchor) {
    if (!matchesActiveTab || !page) { setNotice('当前正在查看其他归档，请打开对应网页定位'); return; }
    void perform(async () => {
      if (!await reader<boolean>(page.id, { type: 'reader:locate', anchor }).catch(() => false)) {
        setNotice('原页未找到唯一匹配，可查看引用摘录或归档');
      }
    });
  }

  function previewQuestion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const input: Question = {
      id: crypto.randomUUID(), question: question.trim(), selection, mode: 'qa',
      includeDocument: form.has('includeDocument'), includeNotes: form.has('includeNotes'),
      includeLibrary: form.has('includeLibrary'), webSearch: form.has('webSearch'),
    };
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
        const response = await request(`${path}/ask`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...preview.input, contextHash: preview.context.hash }),
        });
        await consumeSSE<AnswerEvent>(response, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setPartial(text => text + event.text);
          if (event.type === 'done') {
            setReading(current => current && { ...current, turns: [...current.turns.filter(turn => turn.id !== event.turn.id), event.turn] });
            finished = true;
          }
        });
        if (!finished) throw new Error('连接中断，请重试发送');
        setPreview(undefined);
        setQuestion('');
        if (selectionKey) await browser.storage.session.remove(selectionKey);
      } catch (failure) {
        if (!controller.signal.aborted) throw failure;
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
        const response = await request(`${path}/synthesize`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...synthPreview.input, contextHash: synthPreview.context.hash }),
        });
        await consumeSSE<SynthesizeEvent>(response, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'delta') setBuildingCandidate(current => (current ?? '') + event.text);
          if (event.type === 'done') finished = event.note;
        });
        if (controller.signal.aborted) return;
        if (finished === undefined) throw new Error('整理中断，请重试');
        setCandidate(finished);
        setSynthPreview(undefined);
        setNotice('AI 候选稿已生成，可选中文字插入手写笔记');
      } catch (failure) {
        if (!controller.signal.aborted) throw failure;
      } finally {
        pendingStream.current = null;
        setBuildingCandidate(undefined);
      }
    });
  }

  function saveInsight(turn: Turn, text: string) {
    void perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text })).reading);
      setNotice('已保存到精选问答');
    });
  }

  const activeUrl = reading?.source.url ?? page?.url ?? '';
  const hostname = (() => { try { return new URL(activeUrl).hostname; } catch { return activeUrl; } })();

  return <>
    {reading && <nav className="tabs" aria-label="阅读工作台">
      <span className="tab-pill" style={{ transform: `translateX(${SECTION_INDEX[section] * 100}%)` }} aria-hidden="true" />
      <button aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}>
        批注 <span className="tab-count tabular">{reading.annotations.length}</span>
      </button>
      <button aria-pressed={section === 'questions'} onClick={() => setSection('questions')}>
        问答 <span className="tab-count tabular">{reading.turns.filter(turn => !turn.sessionId).length}</span>
      </button>
      <button aria-pressed={section === 'note'} onClick={() => setSection('note')}>
        笔记
      </button>
    </nav>}

    <div className="body">
      {onBack && <button className="ghost back-link" onClick={onBack}><ArrowLeft size={15} strokeWidth={1.8} /> 返回当前网页</button>}

      <section className="source">
        <h1>{reading?.source.title || '当前网页'}</h1>
        <p className="mono muted">{hostname}</p>
      </section>

      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="notice" role="status">{notice}</p>}

      {isLiveTab && page && !reading && enabled && <section className="card stack empty-state fade-in">
        <Highlighter size={22} strokeWidth={1.6} aria-hidden />
        <h2>划选正文开始精读</h2>
        <div className="actions">
          <button disabled={busy} onClick={() => void perform(async () => {
            const capture = await reader<Capture>(page.id, { type: 'reader:capture' });
            await api('/v1/captures', token, capture);
            await load();
          })}>立即归档全文</button>
        </div>
      </section>}

      {isLiveTab && page && !enabled && !reading && <section className="card stack empty-state fade-in">
        <Highlighter size={22} strokeWidth={1.6} aria-hidden />
        <h2>在此网站启用划词</h2>
        <p className="muted">仅授权 {hostname}</p>
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => void perform(async () => { await enableReader(page); setEnabled(true); })}>在此网站启用</button>
        </div>
      </section>}

      {archive !== undefined && <section className="card stack fade-in">
        <div className="section-head">
          <h2>归档正文</h2>
          <button className="icon-btn" onClick={() => setArchive(undefined)} aria-label="关闭归档"><X size={15} strokeWidth={1.8} /></button>
        </div>
        <pre>{archive}</pre>
      </section>}

      {reading && section === 'annotations' && <section className="stack fade-in" aria-label="批注">
        {reading.annotations.length === 0 && <div className="empty-inline">
          <Highlighter size={20} strokeWidth={1.6} aria-hidden />
          <p className="muted">暂无批注，在网页中划选文字即可添加</p>
        </div>}
        {reading.annotations.map(item => <AnnotationCard
          key={item.id}
          annotation={item}
          busy={busy}
          autoFocus={focusAnnotationId === item.id}
          canLocate={matchesActiveTab}
          locate={() => locate(item.anchor)}
          update={patch => void perform(async () => {
            const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, patch, 'PUT');
            setReading(current => current && { ...current, annotations: value.annotations });
            if (patch.color) syncTabHighlights();
            if (patch.comment !== undefined) setNotice('批注已保存');
          })}
          remove={() => void perform(async () => {
            const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
            setReading(current => current && { ...current, annotations: value.annotations });
            syncTabHighlights();
          })}
        />)}
      </section>}

      {reading && section === 'questions' && <section className="stack fade-in" aria-label="问答">
        {reading.turns.filter(turn => !turn.sessionId).map(turn => <AnswerCard key={turn.id} turn={turn} busy={busy} cite={setEvidence} save={text => saveInsight(turn, text)} />)}
        {evidence && <section className="card stack fade-in">
          <div className="section-head">
            <h2>引用 {evidence.id} · {LABELS[evidence.kind]}</h2>
            <button className="icon-btn" onClick={() => setEvidence(undefined)} aria-label="关闭引用"><X size={15} strokeWidth={1.8} /></button>
          </div>
          <pre>{evidence.text}</pre>
          <div className="actions">
            {evidence.anchor && matchesActiveTab && <button disabled={busy} onClick={() => locate(evidence.anchor!)}><MapPin size={15} strokeWidth={1.8} /> 定位原文</button>}
            {evidence.kind === 'web' && evidence.url && /^https?:\/\//i.test(evidence.url)
              ? <a href={evidence.url} target="_blank" rel="noreferrer">打开网页来源</a>
              : <button disabled={busy} onClick={() => openArchive(evidence.versionId)}><FileText size={15} strokeWidth={1.8} /> 查看归档</button>}
          </div>
        </section>}
        {partial && <article className="card stack" aria-live="off"><h2>正在回答</h2><MarkdownText text={partial} citations={[]} onCite={() => {}} /></article>}
        {!ai ? <p className="muted">在 <code>.env</code> 配置 <code>PELLUCID_AI_MODEL</code> 并重启本地服务即可开启问答。</p> : <form className="card stack" onSubmit={previewQuestion}>
          {selection && <div className="selection">
            <blockquote>{selection.exact}</blockquote>
            <button type="button" className="ghost" disabled={busy} onClick={() => {
              setSelection(undefined); setPreview(undefined); if (selectionKey) void browser.storage.session.remove(selectionKey);
            }}>清除选区</button>
          </div>}
          <label htmlFor="question">{selection ? '针对选区提问' : '针对全文提问'}</label>
          <textarea id="question" placeholder="输入你的问题…" rows={3} maxLength={4000} value={question} disabled={busy}
            onChange={event => { setQuestion(event.target.value); setPreview(undefined); }} />
          <details onChange={() => setPreview(undefined)}>
            <summary>模型可检索的资料</summary>
            <div className="stack">
              <label><input type="checkbox" name="includeDocument" defaultChecked disabled={busy} /> 当前资料全文</label>
              <label><input type="checkbox" name="includeNotes" disabled={busy} /> 手写笔记和更多批注</label>
              <label><input type="checkbox" name="includeLibrary" disabled={busy} /> 资料库中的其他资料</label>
              <label><input type="checkbox" name="webSearch" disabled={busy} /> 向外部服务发送搜索词及读取网页</label>
            </div>
          </details>
          <div className="actions"><button className="primary" disabled={busy || !question.trim()}><MessageSquare size={15} strokeWidth={1.8} /> 预览发送内容</button></div>
        </form>}
        {preview && <ContextPreviewCard key={preview.context.hash} preview={preview.context} token={token} busy={busy} confirmLabel="发送给模型"
          onConfirm={ask} onCancel={() => busy ? pendingStream.current?.abort() : setPreview(undefined)} />}
      </section>}

      {reading && section === 'note' && <section className="stack fade-in" aria-label="笔记">
        {reading.insights.length > 0 && <details className="card">
          <summary>精选问答 · <span className="mono tabular">{reading.insights.length}</span></summary>
          <div className="stack insight-list">
            {reading.insights.map(item => <div key={item.id} className="insight-row">
              {item.provenance ? <MarkdownText text={item.text} citations={item.provenance.citations} onCite={citation => {
                setEvidence(citation);
                setSection('questions');
              }} /> : <blockquote>{item.text}</blockquote>}
              <button className="icon-btn danger" disabled={busy} aria-label="移除精选" onClick={() => void perform(async () => {
                setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
              })}><Trash2 size={15} strokeWidth={1.8} /></button>
            </div>)}
          </div>
        </details>}

        {synthPreview && <ContextPreviewCard preview={synthPreview.context} token={token} busy={busy} confirmLabel="生成候选稿"
          onConfirm={runSynthesize} onCancel={() => busy ? pendingStream.current?.abort() : setSynthPreview(undefined)} />}

        <div className="card stack">
          <div className="section-head">
            <label htmlFor="note">手写笔记</label>
            <div className="actions">
              {ai && <button disabled={busy} onClick={previewSynthesize}><PenLine size={15} strokeWidth={1.8} /> AI 整理笔记</button>}
              <button disabled={busy || !canEditNote} onClick={() => void perform(async () => { noteEditor.edit(updateExcerpt(note, reading)); })}>
                {note.includes(EXCERPT_START) ? '更新摘记' : '插入摘记'}
              </button>
            </div>
          </div>
          <textarea id="note" ref={noteField} rows={10} maxLength={MAX_NOTE_CHARS}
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
              const result = await api<{ path: string }>(`${path}/export`, token, { revision: await noteEditor.publicationRevision() });
              setNotice(`已导出到 ${result.path}`);
            })}><ArrowUpRight size={15} strokeWidth={1.8} /> 导出 Markdown</button>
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

    <footer className="footer">
      <div className="footer-status">
        {isLiveTab && page && !enabled ? (
          <button className="enable-pill" disabled={busy} onClick={() => void perform(async () => { await enableReader(page); setEnabled(true); })}>
            <span className="switch-dot" /> 启用 · {hostname}
          </button>
        ) : (
          <span className="site-state">
            <span className={matchesActiveTab && enabled ? 'dot online' : 'dot'} />
            <span className="mono">{hostname}</span>
          </span>
        )}
      </div>
      <div className="footer-actions">
        {reading && <button className="icon-btn" title="查看归档正文" aria-label="查看归档正文" disabled={busy} onClick={() => openArchive()}>
          <FileText size={15} strokeWidth={1.8} />
        </button>}
        <button className="icon-btn" title="刷新同步" aria-label="刷新同步" disabled={busy}
          onClick={() => void perform(async () => { await load(); syncTabHighlights(); })}>
          <RefreshCw size={15} strokeWidth={1.8} />
        </button>
      </div>
    </footer>
  </>;
}

function ContextPreviewCard({ preview, token, busy, confirmLabel, onConfirm, onCancel }: {
  preview: ContextPreview; token: string; busy: boolean; confirmLabel: string; onConfirm: () => void; onCancel: () => void;
}) {
  const [loadedImages, setLoadedImages] = useState<string[]>([]);
  return <section className="card stack preview fade-in" aria-label="发送前预览">
    <h2>发送给模型的内容</h2>
    <p className="muted">{preview.title} · <span className="mono tabular">{preview.citations.length}</span> 段证据</p>
    {preview.toolScope && <p className="muted">允许追加读取：{[
      preview.toolScope.document && '当前资料全文', preview.toolScope.notes && '手写笔记和更多批注',
      preview.toolScope.library && '资料库中的其他资料', preview.toolScope.web && '公开网页（搜索词将发送至外部服务）',
    ].filter(Boolean).join('、') || '无'}</p>}
    {preview.citations.map(citation => <details key={citation.id}>
      <summary><span className="mono">{citation.id}</span> · {LABELS[citation.kind]}</summary>
      <pre>{citation.text}</pre>
    </details>)}
    {preview.history.length > 0 && <details>
      <summary>最近 <span className="mono tabular">{preview.history.length}</span> 轮对话</summary>
      {preview.history.map(({ question, answer }, index) => <pre key={index}>{question}{'\n\n'}{answer}</pre>)}
    </details>}
    {preview.imageAssets.length > 0 && <details open>
      <summary>随请求发送的 {preview.imageAssets.length} 张截图</summary>
      {preview.imageAssets.map(asset =>
        <PreviewImage key={asset} asset={asset} token={token} onLoad={() => setLoadedImages(images => [...images, asset])} />)}
    </details>}
    <div className="actions">
      <button className="primary" disabled={busy || !preview.imageAssets.every(asset => loadedImages.includes(asset))} onClick={onConfirm}>{confirmLabel}</button>
      <button onClick={onCancel}>{busy ? '停止' : '取消'}</button>
    </div>
  </section>;
}

function PreviewImage({ asset, token, onLoad }: { asset: string; token: string; onLoad: () => void }) {
  const [src, setSrc] = useState('');
  const [failure, setFailure] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    void request(`/v1/assets/${asset}`, token, { signal: controller.signal }).then(res => res.blob()).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(error => { if (!controller.signal.aborted) setFailure(errorMessage(error)); });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [asset, token]);
  if (failure || !src) return <p>{failure || '正在加载截图…'}</p>;
  return <img src={src} alt="PDF 区域截图" style={{ maxWidth: '100%' }} onLoad={onLoad} onError={() => setFailure('截图加载失败，请重新预览')} />;
}

function AnnotationCard({ annotation, busy, autoFocus, canLocate, update, remove, locate }: {
  annotation: Annotation; busy: boolean; autoFocus: boolean; canLocate: boolean;
  update: (patch: { comment?: string; color?: HighlightColor }) => void; remove: () => void; locate: () => void;
}) {
  const [comment, setComment] = useState(annotation.comment);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setComment(annotation.comment); }, [annotation.comment]);
  useEffect(() => {
    if (autoFocus) {
      textareaRef.current?.focus();
      textareaRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [autoFocus]);

  const activeColor = annotation.color || 'amber';
  return <article className="card stack annotation">
    <blockquote className={`quote-${activeColor}`}>{annotation.anchor.exact}</blockquote>
    <textarea ref={textareaRef} aria-label="批注内容" rows={2} maxLength={8000} placeholder="写下你的批注…"
      value={comment} onChange={event => setComment(event.target.value)} />
    <div className="card-footer">
      <div className="swatches" role="group" aria-label="切换高亮颜色">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={COLOR_NAMES[color]} aria-pressed={activeColor === color} disabled={busy}
          onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        {canLocate && <button className="icon-btn" disabled={busy} title="定位原文" aria-label="定位原文" onClick={locate}><MapPin size={15} strokeWidth={1.8} /></button>}
        <button className="icon-btn danger" disabled={busy} title="删除高亮" aria-label="删除高亮" onClick={remove}><Trash2 size={15} strokeWidth={1.8} /></button>
        <button disabled={busy || comment === annotation.comment} onClick={() => update({ comment })}>保存</button>
      </div>
    </div>
  </article>;
}

function AnswerCard({ turn, busy, cite, save }: { turn: Turn; busy: boolean; cite: (item: Citation) => void; save: (text: string) => void }) {
  const container = useRef<HTMLDivElement>(null);
  return <article className="card stack answer">
    <h2>{turn.question}</h2>
    <div ref={container}><MarkdownText text={turn.answer} citations={turn.citations} onCite={cite} /></div>
    <div className="actions">
      <button disabled={busy} onMouseDown={event => event.preventDefault()} onClick={() => {
        const selected = window.getSelection();
        const part = selected?.anchorNode && selected.focusNode && container.current?.contains(selected.anchorNode) && container.current.contains(selected.focusNode)
          ? selected.toString().trim() : '';
        save(part || turn.answer);
      }}><Bookmark size={15} strokeWidth={1.8} /> 收藏回答或选区</button>
    </div>
  </article>;
}

// ponytail: zero-dep inline markdown renderer; swap to remark/katex when full math/table rendering is needed.
function renderInline(line: string, citations: Citation[], onCite: (item: Citation) => void): ReactNode[] {
  return line.split(/(\[[EW]\d+\]|`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => {
    if (/^\[[EW]\d+\]$/.test(part)) {
      const citation = citations.find(item => `[${item.id}]` === part);
      return citation ? <button key={index} className="reference" onClick={() => onCite(citation)} aria-label={`查看引用 ${citation.id}`}>{citation.id}</button> : part;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
    return part;
  });
}

function MarkdownText({ text, citations, onCite }: { text: string; citations: Citation[]; onCite: (item: Citation) => void }) {
  const blocks: ReactNode[] = [];
  const parts = text.split(/(```[\s\S]*?```)/g);
  parts.forEach((segment, segIdx) => {
    if (segment.startsWith('```') && segment.endsWith('```')) {
      const code = segment.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '');
      blocks.push(<pre key={`c-${segIdx}`}>{code}</pre>);
      return;
    }
    const lines = segment.split(/\r?\n/);
    let listItems: ReactNode[] = [];
    const flushList = (key: string) => {
      if (listItems.length) { blocks.push(<ul key={key}>{listItems}</ul>); listItems = []; }
    };
    lines.forEach((line, lineIdx) => {
      const key = `${segIdx}-${lineIdx}`;
      const trimmed = line.trim();
      if (!trimmed) { flushList(`ul-${key}`); return; }
      const listMatch = trimmed.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
      if (listMatch) { listItems.push(<li key={key}>{renderInline(listMatch[1]!, citations, onCite)}</li>); return; }
      flushList(`ul-${key}`);
      const headMatch = trimmed.match(/^#{1,3}\s+(.+)$/);
      if (headMatch) { blocks.push(<h3 key={key}>{renderInline(headMatch[1]!, citations, onCite)}</h3>); return; }
      if (trimmed.startsWith('> ')) { blocks.push(<blockquote key={key}>{renderInline(trimmed.slice(2), citations, onCite)}</blockquote>); return; }
      blocks.push(<p key={key}>{renderInline(line, citations, onCite)}</p>);
    });
    flushList(`ul-end-${segIdx}`);
  });
  return <div className="markdown">{blocks}</div>;
}

const EXCERPT_START = '<!-- PELLUCID:EXCERPTS -->';
const EXCERPT_END = '<!-- PELLUCID:END-EXCERPTS -->';

function updateExcerpt(note: string, reading: Reading) {
  const blocks = [];
  if (reading.annotations.length) blocks.push('## 阅读批注', ...reading.annotations.map(item =>
    `${item.anchor.exact.split(/\r?\n/).map(line => `> ${line}`).join('\n')}${item.comment ? `\n\n${item.comment}` : ''}`));
  if (reading.insights.length) blocks.push('## 精选问答', ...reading.insights.map(item => {
    if (item.provenance) return insightMarkdown(item, reading.turns);
    const turn = reading.turns.find(turn => turn.id === item.turnId);
    const text = turn ? `**${turn.question}**\n\n${item.text}` : item.text;
    const citations = turn?.citations.filter(citation => item.text.includes(`[${citation.id}]`));
    return citations?.length ? `${text}\n\n${citations.map(citation => `- [${citation.id}] ${LABELS[citation.kind]} · ${citation.text.slice(0, 180).replace(/\s+/g, ' ')}`).join('\n')}` : text;
  }));
  if (!blocks.length) throw new Error('保存批注或收藏回答后即可整理摘记');
  const generated = `${EXCERPT_START}\n${blocks.join('\n\n')}\n${EXCERPT_END}`;
  const start = note.indexOf(EXCERPT_START);
  const end = note.indexOf(EXCERPT_END);
  const firstDraft = start === -1 && end === -1;
  if (!firstDraft && (start === -1 || end < start || note.lastIndexOf(EXCERPT_START) !== start || note.lastIndexOf(EXCERPT_END) !== end)) {
    throw new Error('阅读摘记的起止标记不完整，请修正后重试');
  }
  const title = `# ${reading.source.title.replace(/\s+/g, ' ').trim()}`;
  const updated = firstDraft ? `${note.trim() ? note.trimEnd() : title}\n\n${generated}`
    : note.slice(0, start) + generated + note.slice(end + EXCERPT_END.length);
  if (updated.length > 60_000) throw new Error('笔记超过 60,000 字，请精简选摘后再更新');
  return updated;
}

createRoot(document.getElementById('root')!).render(<Panel />);
