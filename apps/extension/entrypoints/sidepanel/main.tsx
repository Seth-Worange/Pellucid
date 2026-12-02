import { parseChatFlow } from '../../../../shared/chat-flow.ts';
import { ChatFlowView } from '../../../../shared/ChatFlowView.tsx';
import { ChatPassage, ChatPassages, confirmChatAnnotationRemoval, saveChatAnnotation } from '../../../../shared/chat-passage.tsx';
import { cleanNoteReferences, noteDiff } from '../../../../shared/note-sections.ts';
import '../../../../shared/note-diff.css';
import { refineChatExcerpt, generateReadingNote, acceptNoteUpdate } from '../../../../shared/reading-note-client.ts';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeft, ArrowUpRight, Bookmark, FileText, Highlighter, Library,
  MapPin, MessageSquare, PenLine, RefreshCw, Search, Settings2, Trash2, X,
} from 'lucide-react';
import { browser } from 'wxt/browser';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, MAX_NOTE_CHARS, chatVersion, sourceUrl } from '../../../../shared/protocol.ts';
import { appendNoteText, createNoteEditor, insertNoteImage } from '../../../../shared/note-editor.ts';
import type {
  Anchor, Annotation, AnswerEvent, AppearanceSettings, Capture, Citation,
  HighlightColor, NoteDestination, NotionExportTarget, NoteSaveResult, Question, ReaderRequest, Reading, RequestResult, SourceSummary, ReadingOrganizer, Turn,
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
      <section className="card stack"><h2>常规</h2>
        <div className="section-head">
          <label htmlFor="translate-selection" title="使用桌面端「常规」中选定的翻译服务商">划词翻译 · 中英互译</label>
          <button id="translate-selection" type="button" role="switch" className="toggle-switch" aria-checked={!!appearance.translateSelection}
            onClick={() => updateAppearance({ translateSelection: !appearance.translateSelection })}><span className="toggle-knob" /></button>
        </div>
      </section>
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
  const excerptRequest = useRef<AbortController | null>(null);
  useEffect(() => () => excerptRequest.current?.abort(), [reading?.source.id]);
  const [chatTarget, setChatTarget] = useState<Anchor>();
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [selection, setSelection] = useState<Anchor>();
  const [question, setQuestion] = useState('');
  const [askStatus, setAskStatus] = useState('');
  const [partial, setPartial] = useState('');
  useEffect(() => setPartial(''), [reading?.source.id]);
  const [basis, setBasis] = useState<ReadingOrganizer>();
  const [destination, setDestination] = useState<NoteDestination>('local');
  const autoAttempt = useRef('');
  const noteStream = useRef<AbortController | null>(null);
  useEffect(() => () => noteStream.current?.abort(), []);
  const [update, setUpdate] = useState<ReadingOrganizer['proposal']>();
  const [skipped, setSkipped] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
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
    if (anchor.chat) {
      const { turnId, part, version } = anchor.chat;
      const turn = reading?.turns.find(t => t.id === turnId);
      const revision = turn?.revisions?.findIndex(r => chatVersion(r[part]) === version) ?? -1;
      if (!turn || (chatVersion(turn[part]) !== version && revision < 0)) { setNotice('原对话或版本已移除，摘录已保留'); return; }
      setChatTarget({ ...anchor }); setSection('questions');
      if (chatVersion(turn[part]) !== version) void perform(async () => {
        setReading((await api<{ reading: Reading }>(path + '/turns/' + turnId + '/revision', token, { index: revision }, 'PUT')).reading);
      });
      return;
    }
    if (!matchesActiveTab || !page) { setNotice('当前正在查看其他归档，请打开对应网页定位'); return; }
    void perform(async () => {
      if (!await reader<boolean>(page.id, { type: 'reader:locate', anchor }).catch(() => false)) {
        setNotice('原页未找到唯一匹配，可查看引用摘录或归档');
      }
    });
  }

  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !question.trim()) return;
    const input: Question = { id: crypto.randomUUID(), question: question.trim(), selection, mode: 'qa' };
    void perform(async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      setAskStatus('正在回答');
      setPartial('');
      let finished = false;
      try {
        const response = await request(`${path}/ask`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify(input),
        });
        await consumeSSE<AnswerEvent>(response, event => {
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'status') setAskStatus(event.text);
          if (event.type === 'delta') { setAskStatus('正在回答'); setPartial(text => text + event.text); }
          if (event.type === 'done') {
            if (event.note) {
              const saved = event.note;
              noteEditor.load(saved);
              setReading(current => current && { ...current, note: saved.body, noteRevision: saved.revision });
              setNotice('已加入阅读笔记');
            }
            setReading(current => current && { ...current, turns: [...current.turns.filter(turn => turn.id !== event.turn.id), event.turn] });
            finished = true;
          }
        });
        if (!finished) throw new Error('连接中断，请重试发送');
        setQuestion('');
        if (selectionKey) await browser.storage.session.remove(selectionKey);
      } catch (failure) {
        if (!controller.signal.aborted) throw failure;
      } finally {
        pendingStream.current = null;
        setAskStatus('');
        if (finished || controller.signal.aborted) setPartial('');
      }
    });
  }

  useEffect(() => {
    let current = true;
    setUpdate(undefined);
    if (noteSourceId) void Promise.all([api<ReadingOrganizer>(path + '/organizer/basis', token),
      api<{ noteDestination: NoteDestination }>('/v1/status', token)]).then(([value, status]) => {
      if (current) {
        setBasis(value); setDestination(status.noteDestination ?? 'local');
        setUpdate(value.proposal); setSkipped(value.proposal?.changes?.filter(c => c.protected || !c.after).map(c => c.heading) ?? []);
      }
    }).catch(error => { if (current) setError(errorMessage(error)); });
    return () => { current = false; };
  }, [noteSourceId, path, token, reading?.annotations, reading?.insights, reading?.noteRevision]);

  async function applyUpdate(proposal: NonNullable<ReadingOrganizer['proposal']>, selected?: string[]) {
    await noteEditor.save();
    const saved = await acceptNoteUpdate(path, token, proposal, api, selected);
    noteEditor.load(saved);
    setReading(value => value?.source.id === noteSourceId ? { ...value, note: saved.body, noteRevision: saved.revision } : value);
    setUpdate(undefined);
    setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
  }

  function prepareNote(background = false) {
    const run = async () => {
      if (noteStream.current) return;
      const controller = new AbortController();
      noteStream.current = controller;
      setGenerating(true);
      try {
        const base = await noteEditor.save();
        const basis = await api<ReadingOrganizer>(path + '/organizer/basis', token);
        if (background && (!basis.autoPrepare || basis.preparedKey === basis.basisKey || basis.proposal)) return;
        const input: Question = { id: crypto.randomUUID(), question: basis.purpose || '整理这篇文章的阅读笔记',
          mode: 'synthesize', organizer: { readingNote: true, materialIds: [], baseRevision: base.revision, locale: 'zh' } };
        const proposal = await generateReadingNote(path, token, input, controller.signal, api, request, consumeSSE);
        if (!base.body && !noteEditor.getSnapshot().body && proposal.changes?.length) await applyUpdate(proposal);
        else if (!proposal.changes?.length) {
          await api(path + '/organizer/proposal/' + proposal.id, token, undefined, 'DELETE');
          setUpdate(undefined);
          setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
          if (!background) setNotice('没有可更新的章节，已保留现有笔记');
        } else { setUpdate(proposal); setSkipped(proposal.changes.filter(c => c.protected || !c.after).map(c => c.heading)); }
      } catch (error) { if (!controller.signal.aborted) throw error; }
      finally { noteStream.current = null; setGenerating(false); }
    };
    if (background) void run().catch(error => setError(errorMessage(error)));
    else void perform(run);
  }
  const prepareRef = useRef(prepareNote);
  prepareRef.current = prepareNote;
  useEffect(() => {
    if (!basis?.autoPrepare || !basis.materials.length || !basis.basisKey || basis.preparedKey === basis.basisKey || update || busy || generating || !ai || !canEditNote || noteView.conflict) return;
    const key = basis.basisKey;
    const timer = window.setTimeout(() => {
      if (autoAttempt.current === key) return;
      autoAttempt.current = key;
      prepareRef.current(true);
    }, 25_000);
    return () => window.clearTimeout(timer);
  }, [basis, update, busy, generating, ai, canEditNote, noteView.conflict]);

  function saveInsight(turn: Turn, text: string) {
    void perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text, createdAt: turn.createdAt })).reading);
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
          insertImage={item.anchor.imageAsset && canEditNote && !noteView.conflict ? () => void perform(async () => {
            await insertNoteImage(noteEditor, item.anchor.imageAsset!, item.anchor.page ? '第 ' + item.anchor.page + ' 页截图' : '阅读截图', item.comment);
            setSection('note');
          }) : undefined}
          canLocate={matchesActiveTab || !!item.anchor.chat}
          locate={() => locate(item.anchor)}
          update={patch => void perform(async () => {
            const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, patch, 'PUT');
            setReading(current => current && { ...current, annotations: value.annotations });
            if (patch.color) syncTabHighlights();
            if (patch.comment !== undefined) setNotice('批注已保存');
          })}
          remove={() => void perform(async () => {
            if (item.anchor.chat && !confirmChatAnnotationRemoval(item)) return;
            const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
            setReading(current => current && { ...current, annotations: value.annotations });
            syncTabHighlights();
          })}
        />)}
      </section>}

      {reading && section === 'questions' && <section className="stack fade-in" aria-label="问答">
        <ChatPassages.Provider value={{ annotations: reading.annotations, target: chatTarget,
          open: id => { setSection('annotations'); setFocusAnnotationId(id); },
          change: busy ? undefined : change => void perform(async () => {
            const { annotations } = await saveChatAnnotation(api, path, token, change);
            setReading(current => current && { ...current, annotations });
            if (change.action === 'create' && change.openComment) {
              setFocusAnnotationId(change.id); setSection('annotations');
            }
          }),
          ask: ai && !busy ? anchor => { setSelection(anchor); document.getElementById('question')?.focus(); } : undefined,
            refine: !!ai,
            insert: !busy && canEditNote && !noteView.conflict ? (text, part) => void perform(async () => {
            if (excerptRequest.current || !text.trim()) return;
                const controller = new AbortController();
                excerptRequest.current = controller;
                try {
                  if (ai && part === 'answer') setNotice('正在整理选段…');
                  const passage = ai && part === 'answer' ? await refineChatExcerpt(path, token, text, 'zh', controller.signal, request, consumeSSE) : text;
                  controller.signal.throwIfAborted();
                  await appendNoteText(noteEditor, passage);
                  setNotice('选段已加入笔记');
                } finally { excerptRequest.current = null; } setSection('note');
          }) : undefined }}>
        {reading.turns.filter(turn => !turn.sessionId || turn.id === chatTarget?.chat?.turnId).map(turn => <AnswerCard key={turn.id} turn={turn} busy={busy} cite={setEvidence} save={text => saveInsight(turn, text)} />)}
        </ChatPassages.Provider>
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
        {partial && <article className="card stack" aria-live="off"><h2>{pendingStream.current ? '正在回答' : '已收到的回复'}</h2><MarkdownText text={partial} citations={[]} onCite={() => {}} /></article>}
        {!ai ? <p className="muted">在 <code>.env</code> 配置 <code>PELLUCID_AI_MODEL</code> 并重启本地服务即可开启问答。</p> : <form className="card stack" onSubmit={ask}>
          {selection && <div className="selection">
            <blockquote>{selection.exact}</blockquote>
            <button type="button" className="ghost" disabled={busy} onClick={() => {
              setSelection(undefined); if (selectionKey) void browser.storage.session.remove(selectionKey);
            }}>清除选区</button>
          </div>}
          <label htmlFor="question">{selection ? '针对选区提问' : '针对全文提问'}</label>
          <textarea id="question" placeholder="输入你的问题…" rows={3} maxLength={4000} value={question} disabled={busy}
            onChange={event => { setQuestion(event.target.value); }} />
          <div className="actions">
            {askStatus ? <button type="button" onClick={() => pendingStream.current?.abort()}>停止</button>
              : <button className="primary" disabled={busy || !question.trim()}><MessageSquare size={15} />发送</button>}
            {askStatus && <span role="status" className="muted">{askStatus}</span>}
          </div>
        </form>}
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

        <div className="card stack">
          <div className="section-head">
            <label htmlFor="note">阅读笔记</label>
            {generating ? <button onClick={() => noteStream.current?.abort()}>正在整理 · 取消</button> :
              ai && <button disabled={busy || !canEditNote || !!noteView.conflict} onClick={() => prepareNote()}><PenLine size={15} /> {note.trim() ? '更新笔记' : '生成阅读笔记'}</button>}
          </div>
          <details><summary>笔记依据</summary>
            <div className="note-preparation-row">
              <label htmlFor="auto-note">阅读时自动整理</label>
              <button id="auto-note" type="button" role="switch" className="toggle-switch" aria-checked={!!basis?.autoPrepare}
                disabled={!basis || busy} onClick={() => void perform(async () =>
                  setBasis(await api<ReadingOrganizer>(path + '/organizer/preferences', token, { autoPrepare: !basis?.autoPrepare }, 'PUT')))}>
                <span className="toggle-knob" />
              </button>
            </div>
          </details>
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
            {basis?.undoRevision !== undefined && basis.undoRevision === reading.noteRevision && noteView.status === 'saved' &&
              <button disabled={busy || generating} onClick={() => void perform(async () => {
                const { note: saved } = await api<NoteSaveResult>(path + '/organizer/undo', token, { revision: basis.undoRevision });
                noteEditor.load(saved); setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
                setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token)); setUpdate(undefined);
              })}>撤回更新</button>}
            <button disabled={busy || !['editing', 'failed'].includes(noteView.status)}
      onClick={() => void perform(() => noteEditor.save())}>立即保存</button>
            <button className="primary" disabled={busy || !canEditNote || !!noteView.conflict || !note.trim()} onClick={() => void perform(async () => {
              const revision = await noteEditor.publicationRevision();
              const status = await api<{ noteDestination: NoteDestination }>('/v1/status', token);
              if (status.noteDestination !== destination) { setDestination(status.noteDestination); setNotice('导出位置已更新'); return; }
              if (destination === 'notion') {
                const { target } = await api<{ target: NotionExportTarget }>(path + '/export/notion/target?revision=' + revision, token);
                if (!window.confirm('将《' + target.noteTitle + '》同步到 ' + target.destinationTitle + '？')) return;
                await api(path + '/export/notion', token, { revision, confirmation: target.confirmation });
                setNotice('已同步到 Notion');
              } else {
                const result = await api<{ path: string }>(path + '/export', token, { revision, destination });
                setNotice('已导出到 ' + result.path);
              }
            })}><ArrowUpRight size={15} strokeWidth={1.8} /> {{ notion: '同步到 Notion', obsidian: '导出到 Obsidian', typora: '导出到 Typora', local: '导出 Markdown' }[destination]}</button>
          </div>
        </div>
        {update && <div className="card stack">
          <strong>查看更新</strong>
          {update.changes ? update.changes.map(change => <div key={change.heading}>
            <label><input type="checkbox" disabled={change.isTitle} checked={!skipped.includes(change.heading)} onChange={event =>
              setSkipped(event.target.checked ? skipped.filter(key => key !== change.heading) : [...skipped, change.heading])} />{change.heading || '开篇'}{!change.after ? ' · 移除此节' : change.protected ? ' · 涉及手写内容' : ''}</label>
            <div className="note-diff">{noteDiff(change.before, change.after).map((run, i) =>
                <div key={i} className={run.kind}><span aria-hidden="true">{run.kind === 'added' ? '+' : run.kind === 'removed' ? '−' : ''}</span>
                  {run.kind === 'added' ? <ins>{run.text.trimEnd()}</ins> : run.kind === 'removed' ? <del>{run.text.trimEnd()}</del> : <span>{run.text.trimEnd()}</span>}</div>
              )}</div>
              {change.after && <details><summary>效果预览</summary><MarkdownText text={change.after} citations={update.citations ?? []} onCite={item => { setEvidence(item); setSection('questions'); }} /></details>}
          </div>) : <p style={{ whiteSpace: 'pre-wrap' }}>{update.body}</p>}
          <div className="actions">
            <button disabled={busy || !canEditNote || !!noteView.conflict || update.changes?.every(c => skipped.includes(c.heading))} onClick={() => void perform(() =>
              applyUpdate(update, update.changes?.filter(c => !skipped.includes(c.heading)).map(c => c.heading)))}>采用所选更新</button>
            <button disabled={busy} onClick={() => void perform(async () => {
              await api(path + '/organizer/proposal/' + update.id, token, undefined, 'DELETE'); setUpdate(undefined);
            })}>忽略更新</button>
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

function AnnotationCard({ annotation, busy, autoFocus, canLocate, update, remove, locate, insertImage }: {
  annotation: Annotation; busy: boolean; autoFocus: boolean; canLocate: boolean; insertImage?: () => void;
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
    {annotation.anchor.imageAsset && <button type="button" disabled={busy || !insertImage} onClick={insertImage}>插入笔记</button>}
    <div className="card-footer">
      <div className="swatches" role="group" aria-label="切换高亮颜色">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={COLOR_NAMES[color]} aria-pressed={activeColor === color} disabled={busy}
          onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        {canLocate && <button className="icon-btn" disabled={busy} title="定位来源" aria-label="定位来源" onClick={locate}><MapPin size={15} strokeWidth={1.8} /></button>}
        <button className="icon-btn danger" disabled={busy} title="删除高亮" aria-label="删除高亮" onClick={remove}><Trash2 size={15} strokeWidth={1.8} /></button>
        <button disabled={busy || comment === annotation.comment} onClick={() => update({ comment })}>保存</button>
      </div>
    </div>
  </article>;
}

function AnswerCard({ turn, busy, cite, save }: { turn: Turn; busy: boolean; cite: (item: Citation) => void; save: (text: string) => void }) {
  const container = useRef<HTMLDivElement>(null);
  return <article className="card stack answer">
    <ChatPassage turn={turn} part="question"><h2>{turn.question}</h2></ChatPassage>
    <div ref={container}><ChatPassage turn={turn} part="answer"><MarkdownText text={turn.answer} citations={turn.citations} onCite={cite} /></ChatPassage></div>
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
      const flow = parseChatFlow(segment.slice(3).split(/\s|`/)[0] ?? '', code);
      if (flow) { blocks.push(<ChatFlowView key={segIdx} stages={flow} code={code} />); return; }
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

createRoot(document.getElementById('root')!).render(<Panel />);
