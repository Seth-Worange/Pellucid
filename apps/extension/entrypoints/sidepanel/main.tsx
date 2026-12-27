import { PanelImages, usePanelImages } from '../../lib/panel-attachments';
import { createPanelDrafts } from '../../lib/panel-drafts';
import { AttachImages, ComposerAttachments, imageFiles } from '../../../../shared/ComposerAttachments.tsx';
import { useChatAttachments } from '../../../../shared/use-chat-attachments.ts';
import { attachmentKey, attachments, imageQuestion, matchesSelectionPage, temporaryHistory } from '../../../../shared/chat-attachments.ts';
import { allowAllSites, allowSite, attachReader, readerAccess } from '../../lib/reader-access';
import { ReasoningMenu } from '../../../../shared/ReasoningMenu.tsx';
import { chatModelOptions } from '../../../../shared/chat-model.ts';
import type { ChatSelection, ReasoningEffort } from '../../../../shared/protocol.ts';
import { QuestionSelection, ReplyDuration, WaitTime } from '../../../../shared/TurnContext.tsx';
import { CustomSelect } from '../../../../shared/CustomSelect.tsx';
import { GlassAdjustments } from '../../../../shared/GlassAdjustments.tsx';
import { createChatPreview, type ChatPreview } from '../../../../shared/chat-preview.ts';
import { canRecoverChatScene, sceneSource } from '../../../../shared/chat-recovery.ts';
import { ChatRecoveryAction } from '../../../../shared/ChatRecoveryAction.tsx';
import { useChatScroll } from '../../../../shared/use-chat-scroll.ts';
import { ChatStage } from '../../../../shared/ChatStage.tsx';
import { ChatTurnSlot, createTurnObserver } from '../../../../shared/chat-turn-slot.tsx';
import { parseChatFlow } from '../../../../shared/chat-flow.ts';
import { renderAnswerFigures } from '../../../../shared/AnswerFigures.tsx';
import { ChatFlowView } from '../../../../shared/ChatFlowView.tsx';
import { parseChatComparison } from '../../../../shared/chat-comparison.ts';
import { ChatComparisonView } from '../../../../shared/ChatComparisonView.tsx';
import { confirmPanel } from '../../../../shared/confirm-panel.ts';
import { ChatPassage, ChatPassages, saveChatAnnotation } from '../../../../shared/chat-passage.tsx';
import { cleanGeneratedNote, cleanNoteReferences, defaultOmissions, hasNoteSelection } from '../../../../shared/note-sections.ts';
import { NoteSources } from '../../../../shared/NoteSources.tsx';
import { NoteUpdateView } from '../../../../shared/NoteUpdateView.tsx';
import '../../../../shared/note-diff.css';
import { AutoNoteSettings } from '../../../../shared/AutoNoteSettings.tsx';
import { NOTE_IDLE_MS, useAutoNote } from '../../../../shared/use-auto-note.ts';
import { refineChatExcerpt, generateReadingNote, acceptNoteUpdate } from '../../../../shared/reading-note-client.ts';
import { lazy, memo, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeft, ArrowUp, ArrowUpRight, Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight, Copy,
  ExternalLink, Eye, FileText, Highlighter, Layers, Library, ListPlus, MapPin, MessageSquare,
  Monitor, Moon, PanelRight, Pencil, PenLine, RefreshCw, Search, Settings2, Sparkles, Square, Sun, Trash2, X,
} from 'lucide-react';
import { browser } from 'wxt/browser';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { LibraryTypes } from '../../../../shared/LibraryTypes.tsx';
import { libraryRows, type LibraryType } from '../../../../shared/library-view.ts';
import { EXTENSION_ID } from '../../../../shared/extension-identity.ts';
import { RefreshIcon } from '../../../../shared/RefreshIcon.tsx';
import { DEFAULT_APPEARANCE, HIGHLIGHT_COLORS, HUB_URL, MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, chatVersion, normalizeMathDelimiters, sourceUrl } from '../../../../shared/protocol.ts';
import { splitMarkdownTableRow } from '../../../../shared/markdown-utils.ts';
import { createAnnotationEdits, type AnnotationEdits } from '../../../../shared/annotation-edits.ts';
import { appendNoteText, hasNoteRecovery, createNoteEditor, insertNoteAnnotation } from '../../../../shared/note-editor.ts';
import { useNoteAccess } from '../../../../shared/NoteAccess.tsx';
import type {
  Anchor, Annotation, AnswerEvent, AppearanceSettings, Capture, Citation,
  HubStatus, HighlightColor, NoteDestination, NotionExportTarget, NoteSaveResult, Question, ReaderRequest, Reading, RequestResult, SourceSummary, ReadingOrganizer, ThemeMode, Turn,
} from '../../../../shared/protocol.ts';
import { api, ApiError, errorMessage, request, storedToken, unwrap } from '../../lib/api';
import { normalizePanelMode, normalizeThemeMode, PANEL_MODE_KEY, type PanelMode } from '../../lib/overlay';
import { TooltipLayer } from '../../../../shared/TooltipLayer.tsx';
import { LiquidGlassFilters } from '../../../../shared/LiquidGlassFilters.tsx';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './panel.css';
import '../../../../shared/glass-navigation.css';

type ActivePage = { id: number; url: string; windowId?: number };
type Section = 'annotations' | 'questions' | 'note';
const SECTION_INDEX: Record<Section, number> = { annotations: 0, questions: 1, note: 2 };

const COLOR_NAMES: Record<HighlightColor, string> = { amber: '琥珀黄', sage: '苔藓绿', sky: '晴空蓝', rose: '珊瑚红' };
const LABELS: Record<Citation['kind'], string> = { selection: '选区原文', document: '归档正文', annotation: '我的批注', insight: '精选问答', web: '联网搜索' };

const STARTER_PROMPTS = [
  '总结这篇文章的核心观点与结论',
  '分步讲解作者是怎样得出结论的',
  '这篇文章有哪些值得注意的细节或局限？',
];

const URL_PARAMS = new URLSearchParams(window.location.search);
const IS_FLOATING = URL_PARAMS.get('mode') === 'floating';
const BOUND_TAB_ID = (() => {
  const raw = URL_PARAMS.get('tabId');
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
})();

document.body.dataset.mode = IS_FLOATING ? 'floating' : 'docked';

function closeFloatingHost() {
  void browser.runtime.sendMessage({ type: 'panel:close-floating', tabId: BOUND_TAB_ID }).catch(() => {});
}

async function reader<T>(tabId: number, message: ReaderRequest): Promise<T> {
  return unwrap(await browser.tabs.sendMessage(tabId, message) as RequestResult<T>);
}

async function readCurrentPage(page: ActivePage, enabled: boolean): Promise<Capture> {
  // activeTab permits a one-off read without permanently registering a content script.
  let capture: Capture | undefined;
  if (enabled) capture = await reader<Capture>(page.id, { type: 'reader:capture' });
  else {
    const [entry] = await browser.scripting.executeScript({
      target: { tabId: page.id },
      args: [MAX_ARCHIVE_CHARS],
      func: (limit: number) => {
        const root = document.querySelector<HTMLElement>('article,main') ?? document.body;
        return { url: location.href, title: document.title.slice(0,400) || location.hostname,
          markdown: root.innerText.trim().slice(0, limit) };
      },
    }).catch(() => []);
    capture = entry?.result;
  }
  if (!capture?.markdown) throw new Error('无法读取网页。请启用划词，或关闭「当前网页」后直接提问。');
  if (sourceUrl(capture.url) !== page.url) throw new Error('网页已变化，请刷新后再试');
  return capture;
}

function SelectionAccess({page, onNotice}: {page: ActivePage | null; onNotice: (text: string) => void}) {
  const [access, setAccess] = useState<{all:boolean; here:boolean}>();
  const [changing, setChanging] = useState(false);
  useEffect(() => {
    let current = true;
    void readerAccess(page?.url).then(value => {if (current) setAccess(value);}).catch(() => onNotice('无法读取网站权限'));
    return () => {current=false;};
  }, [page,onNotice]);
  async function change(all: boolean) {
    if (!access || changing) return;
    setChanging(true);
    try {
      const enable = all ? !access.all : !access.here;
      const granted = all ? await allowAllSites(enable) : page && await allowSite(page.url, enable);
      if (!granted) return;
      setAccess(await readerAccess(page?.url));
      if (page && enable) await attachReader(page.id);
      await browser.storage.local.set({readerAccessChanged: Date.now()});
    } catch { onNotice('无法更新划词权限，请检查浏览器的网站访问设置'); }
    finally { setChanging(false); }
  }
  return <>
    <div className="section-head">
      <label htmlFor="all-site-selection" title="允许在普通网页自动加载划词工具并向本机查询批注">所有网站自动划词</label>
      <button id="all-site-selection" type="button" role="switch" className="toggle-switch"
        aria-checked={access?.all ?? false} disabled={!access || changing} onClick={()=>void change(true)}>
        <span className="toggle-knob"/>
      </button>
    </div>
    {page && access && !access.all && <div className="section-head">
      <label htmlFor="site-selection" title={new URL(page.url).hostname}>本站自动划词</label>
      <button id="site-selection" type="button" role="switch" className="toggle-switch"
        aria-checked={access.here} disabled={changing} onClick={()=>void change(false)}>
        <span className="toggle-knob"/>
      </button>
    </div>}
  </>;
}

async function consumeSSE<T>(response: Response, onEvent: (event: T) => void | false) {
  if (!response.body) throw new Error('模型响应无法读取');
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  const events = stream.getReader();
  try {
    while (true) {
      const { value, done } = await events.read();
      if (done) break;
      if (onEvent(JSON.parse(value.data) as T) === false) break;
    }
  } finally {
    await events.cancel().catch(() => {});
  }
}

function Panel() {
  const [appearance, setAppearance] = useState<AppearanceSettings>(DEFAULT_APPEARANCE);
  const [panelMode, setPanelMode] = useState<PanelMode>('floating');
  const [sysDark, setSysDark] = useState(() => typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [token, setToken] = useState('');
  const [input, setInput] = useState('');
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(false);
  const [status, setStatus] = useState<HubStatus>();
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<ReasoningEffort>();
  const [quickRequest, setQuickRequest] = useState(0);
  const models = [...(status?.aiFavoriteModels ?? [])];
  if (status?.aiModel && !models.some(item => item.id === status.aiModel)) models.unshift({ id: status.aiModel });
  const selectedModel = models.some(item => item.id === model) ? model : '';
  const activeModel = selectedModel || status?.aiModel || '';
  const options = status && chatModelOptions(status, activeModel, effort ?? status.aiReasoningEffort ?? 'auto');
  const chatProps = {
    ai: !!status?.aiEnabled, model: selectedModel ? options?.requestModel ?? '' : '', quickRequest,
    reasoningEffort: options?.requestEffort,
    modelPicker: <><CustomSelect className="chat-model-select" ariaLabel="选择模型" size="sm" typeAhead
      value={selectedModel} onChange={setModel}
      options={[
        { value: '', label: models.find(item => item.id === status?.aiModel)?.label || status?.aiModel || '默认模型' },
        ...models.filter(item => item.id !== status?.aiModel).map(item => ({ value: item.id, label: item.label || item.id })),
      ]}/>
      {!!options?.effortLevels?.length && <ReasoningMenu key={activeModel} locale="zh" value={options.requestEffort}
        levels={options.effortLevels} modelLabel={models.find(m=>m.id === activeModel)?.label || activeModel || '默认模型'} onChange={setEffort}/>}
    </>,
  };
  useEffect(() => {
    if (!connected || !token) return;
    const controller = new AbortController();
    const refresh = () => void api<HubStatus>('/v1/status', token, undefined, 'GET', controller.signal)
      .then(value => { if (!controller.signal.aborted) setStatus(value); }).catch(() => {});
    window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener('focus', refresh); };
  }, [connected, token]);
  const [view, setView] = useState<'page' | 'library' | 'settings'>('page');
  const [pinned, setPinned] = useState<{id:string; note:boolean} | null>(null);
  const [libraryType,setLibraryType] = useState<LibraryType>('sources');
  const [error, setError] = useState('');
  const [modeNotice, setModeNotice] = useState('');
  const [page, setPage] = useState<ActivePage | null>(null);
  const tabRead = useRef(0);
  useEffect(() => {
    if (!page) return;
    const selected: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'session' || !changes['selection:' + page.id]?.newValue && !changes['focus:' + page.id]?.newValue) return;
      setView('page');
      setPinned(null);
    };
    browser.storage.onChanged.addListener(selected);
    return () => browser.storage.onChanged.removeListener(selected);
  }, [page]);

  const themeMode: ThemeMode = normalizeThemeMode(appearance.theme);
  const isDark = themeMode === 'dark' || (themeMode === 'system' && sysDark);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSysDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--glass-alpha', String(appearance.opacity));
    root.style.setProperty('--glass-blur', `${appearance.blur}px`);
    root.style.setProperty('--toolbar-glass-alpha', String(appearance.opacity));
    root.style.setProperty('--toolbar-glass-blur', `${appearance.blur}px`);
    if (themeMode === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', themeMode);
  }, [appearance.opacity, appearance.blur, themeMode]);

  useEffect(() => {
    if (!modeNotice) return;
    const timer = window.setTimeout(() => setModeNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [modeNotice]);

  useEffect(() => {
    if (!IS_FLOATING) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('dialog:modal')) return;
      const active = document.activeElement;
      if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
        (active as HTMLElement).blur();
        return;
      }
      closeFloatingHost();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function updateAppearance(patch: Partial<AppearanceSettings>) {
    const next = { ...appearance, ...patch };
    setAppearance(next);
    void browser.storage.local.set({ appearance: next });
  }

  function savePanelMode(next: PanelMode) {
    setPanelMode(next);
    void browser.storage.local.set({ [PANEL_MODE_KEY]: next });
  }

  const readTab = useCallback(async () => {
    const read = ++tabRead.current;
    try {
      const tab = BOUND_TAB_ID !== undefined
        ? await browser.tabs.get(BOUND_TAB_ID)
        : (await browser.tabs.query({ active: true, currentWindow: true }))[0];
      if (read !== tabRead.current) return;
      const next = tab?.id !== undefined && tab.url ? { id: tab.id, url: sourceUrl(tab.url), windowId: tab.windowId } : null;
      // Anchor changes, repeated panel invocations and load completion can all
      // refer to the same document. Keep its reading and chat effects mounted.
      setPage(prev => prev?.id === next?.id && prev?.url === next?.url && prev?.windowId === next?.windowId ? prev : next);
    } catch {
      if (read === tabRead.current) setPage(null);
    }
  }, []);

  const [reconnecting, setReconnecting] = useState(false);
  const [pairCode, setPairCode] = useState('');
  const pairing = useRef<AbortController | null>(null);
  useEffect(() => () => pairing.current?.abort(), []);

  async function requestPairing() {
    if (pairing.current) { pairing.current.abort(); return; }
    const controller = new AbortController();
    pairing.current = controller;
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0]! % 1000000).padStart(6, '0');
    setPairCode(code);
    setError('');
    try {
      const response = await fetch(HUB_URL + '/extension-pair', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }), redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(65000)]),
      });
      const data = await response.json();
      if (!response.ok || typeof data.token !== 'string' || !/^[a-f0-9]{48}$/.test(data.token)) {
        setError(response.status === 404 ? '请升级桌面端或使用手动配对' : data.message || '连接失败');
        return;
      }
      if (!controller.signal.aborted) await connect(data.token, true);
    } catch {
      if (!controller.signal.aborted) setError('请打开 Pellucid 桌面端后重试');
    } finally {
      pairing.current = null;
      setPairCode('');
    }
  }

  async function connect(value: string, save = false) {
    setError('');
    try {
      const nextStatus = await api<HubStatus>('/v1/status', value);
      if (save) await browser.storage.local.set({ token: value });
      setToken(value);
      setInput('');
      setConnected(true);
      setStatus(nextStatus);
      setView('page');
      void readTab();
    } catch (failure) {
      const offline = failure instanceof ApiError && failure.status === 0;
      setToken(offline && !save ? value : '');
      setError(offline ? '请打开 Pellucid 桌面端后重试' : errorMessage(failure));
      setConnected(false);
    }
  }

  useEffect(() => {
    void browser.storage.local.get(['appearance', PANEL_MODE_KEY]).then(saved => {
      if (saved.appearance && typeof saved.appearance === 'object') {
        const rawSaved = saved.appearance as Partial<AppearanceSettings>;
        const isLegacyDefault =
          (rawSaved.opacity === 0.64 && rawSaved.blur === 20)
          || (rawSaved.opacity === 0.38 && rawSaved.blur === 12);
        const merged = {
          ...DEFAULT_APPEARANCE,
          ...rawSaved,
          ...(isLegacyDefault ? { opacity: DEFAULT_APPEARANCE.opacity, blur: DEFAULT_APPEARANCE.blur } : {}),
        };
        setAppearance(merged);
      }
      setPanelMode(normalizePanelMode(saved[PANEL_MODE_KEY]));
    }).catch(() => {});

    void storedToken().then(async value => {
      if (value) await connect(value);
    }).catch(failure => setError(errorMessage(failure))).finally(() => setReady(true));

    const updated: Parameters<typeof browser.tabs.onUpdated.addListener>[0] = (id, change, tab) => {
      const relevant = BOUND_TAB_ID !== undefined ? id === BOUND_TAB_ID : tab.active;
      if (relevant && (change.status === 'complete' || change.url)) void readTab();
    };
    const activated = () => { if (BOUND_TAB_ID === undefined) void readTab(); };
    const invoked: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (BOUND_TAB_ID === undefined && area === 'session' && Object.keys(changes).some(key => key.startsWith('invoked:') || key.startsWith('selection:'))) void readTab();
      if (area === 'local') {
        if (changes.appearance?.newValue) {
          setAppearance({ ...DEFAULT_APPEARANCE, ...(changes.appearance.newValue as Partial<AppearanceSettings>) });
        }
        if (changes[PANEL_MODE_KEY]) {
          setPanelMode(normalizePanelMode(changes[PANEL_MODE_KEY].newValue));
        }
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

  function switchDisplayMode() {
    setModeNotice('');
    if (IS_FLOATING) {
      // Must call sidePanel.open synchronously inside click handler to preserve user gesture.
      const target = page?.windowId !== undefined
        ? { windowId: page.windowId }
        : BOUND_TAB_ID !== undefined
          ? { tabId: BOUND_TAB_ID }
          : undefined;
      savePanelMode('docked');
      if (target) {
        void browser.sidePanel.open(target).then(() => {
          closeFloatingHost();
        }).catch(() => {
          setModeNotice('已切换默认模式为分栏，请点击扩展图标打开');
        });
      } else {
        closeFloatingHost();
      }
      return;
    }

    // Currently docked in Chrome Side Panel -> open floating overlay on active tab and close docked panel.
    void browser.runtime.sendMessage({ type: 'panel:open-floating', tabId: page?.id })
      .then(result => unwrap(result as RequestResult<{ ok: boolean }>))
      .then(() => {
        savePanelMode('floating');
        window.close();
      })
      .catch(failure => {
        setModeNotice(errorMessage(failure));
      });
  }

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
      <div data-liquid-glass="navigation" className="masthead-actions">
        {connected && <button type="button" className="icon-btn" title="临时聊天" aria-label="临时聊天"
          onClick={() => { setPinned(null); setView('page'); setQuickRequest(v => v + 1); }}>
          <MessageSquare size={15} strokeWidth={1.8}/>
        </button>}
        {connected && (
          <button
            type="button"
            className="icon-btn"
            title="资料库"
            aria-label="资料库"
            aria-pressed={view === 'library'}
            onClick={() => setView(v => v === 'library' ? 'page' : 'library')}
          >
            <Library size={15} strokeWidth={1.8} aria-hidden />
          </button>
        )}
        <button
          type="button"
          className="icon-btn"
          title={isDark ? '切换为浅色模式' : '切换为深色模式'}
          aria-label={isDark ? '切换为浅色模式' : '切换为深色模式'}
          onClick={() => updateAppearance({ theme: isDark ? 'light' : 'dark' })}
        >
          {isDark ? <Sun size={15} strokeWidth={1.8} aria-hidden /> : <Moon size={15} strokeWidth={1.8} aria-hidden />}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={IS_FLOATING ? '切换为分栏模式' : '切换为侧边悬浮模式'}
          aria-label={IS_FLOATING ? '切换为分栏模式' : '切换为侧边悬浮模式'}
          onClick={switchDisplayMode}
        >
          {IS_FLOATING ? <PanelRight size={15} strokeWidth={1.8} aria-hidden /> : <Layers size={15} strokeWidth={1.8} aria-hidden />}
        </button>
        <button
          type="button"
          className="icon-btn icon-btn-status"
          title={connected ? '本地服务已连接 · 设置' : '本地服务未连接 · 设置'}
          aria-label="设置"
          aria-pressed={showSettings}
          onClick={() => setView(v => v === 'settings' ? 'page' : 'settings')}
        >
          <span className={connected ? 'dot online' : 'dot'} />
          <Settings2 size={15} strokeWidth={1.8} aria-hidden />
        </button>
        {IS_FLOATING && (
          <button
            type="button"
            className="icon-btn"
            title="收起 (Esc)"
            aria-label="收起悬浮窗"
            onClick={closeFloatingHost}
          >
            <X size={15} strokeWidth={1.8} aria-hidden />
          </button>
        )}
      </div>
    </header>

    {modeNotice && (
      <div className="inspector-banners">
        <div className="notice" role="status">
          <span>{modeNotice}</span>
          <button type="button" className="icon-btn xs" aria-label="关闭提示" onClick={() => setModeNotice('')}><X size={12} /></button>
        </div>
      </div>
    )}

    {!ready && <div className="body"><p className="muted">正在连接本地服务…</p></div>}

    {showSettings && <div className="body fade-in">
      <section className="card stack">
        <div className="section-head">
          <h2>打开方式</h2>
        </div>
        <div className="seg-control" role="group" aria-label="默认打开方式">
          <button
            type="button"
            className="seg-btn"
            aria-pressed={panelMode === 'floating'}
            onClick={() => savePanelMode('floating')}
          >
            <Layers size={13} /> 侧边悬浮
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={panelMode === 'docked'}
            onClick={() => savePanelMode('docked')}
          >
            <PanelRight size={13} /> 侧边分栏
          </button>
        </div>
        <SelectionAccess key={page?.url} page={page} onNotice={setModeNotice}/>
        <div className="section-head" style={{ paddingTop: 2 }}>
          <label htmlFor="translate-selection" title="使用桌面端「常规」中选定的翻译服务商">划词翻译 · 中英互译</label>
          <button
            id="translate-selection"
            type="button"
            role="switch"
            className="toggle-switch"
            aria-checked={!!appearance.translateSelection}
            onClick={() => updateAppearance({ translateSelection: !appearance.translateSelection })}
          >
            <span className="toggle-knob" />
          </button>
        </div>
        <div className="section-head" style={{ paddingTop: 2 }}>
          <label htmlFor="interactive-visuals" title="让模型按问题选择图解。关闭后仅在明确要求时使用。">交互图解讲解</label>
          <button
            id="interactive-visuals"
            type="button"
            role="switch"
            className="toggle-switch"
            aria-checked={appearance.interactiveVisuals !== false}
            onClick={() => updateAppearance({ interactiveVisuals: appearance.interactiveVisuals === false })}
          >
            <span className="toggle-knob" />
          </button>
        </div>
      </section>

      <section className="card stack">
        <div className="section-head">
          <h2>外观</h2>
          {(appearance.opacity !== DEFAULT_APPEARANCE.opacity || appearance.blur !== DEFAULT_APPEARANCE.blur) && (
            <button
              type="button"
              className="ghost"
              onClick={() => updateAppearance({ opacity: DEFAULT_APPEARANCE.opacity, blur: DEFAULT_APPEARANCE.blur })}
            >
              恢复默认
            </button>
          )}
        </div>
        <div className="setting-row">
          <span id="theme-label">主题模式</span>
          <div className="seg-control seg-3" role="group" aria-labelledby="theme-label">
            <button
              type="button"
              className="seg-btn"
              aria-pressed={themeMode === 'system'}
              onClick={() => updateAppearance({ theme: 'system' })}
            >
              <Monitor size={13} /> 自动
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={themeMode === 'light'}
              onClick={() => updateAppearance({ theme: 'light' })}
            >
              <Sun size={13} /> 浅色
            </button>
            <button
              type="button"
              className="seg-btn"
              aria-pressed={themeMode === 'dark'}
              onClick={() => updateAppearance({ theme: 'dark' })}
            >
              <Moon size={13} /> 深色
            </button>
          </div>
        </div>
        <GlassAdjustments opacity={appearance.opacity} blur={appearance.blur} maxOpacity={.92}
          opacityLabel="玻璃不透明度" blurLabel="玻璃模糊度"
          onOpacity={opacity => updateAppearance({ opacity })} onBlur={blur => updateAppearance({ blur })} />
      </section>

      <section className="card stack pairing-card">
        <h2>{connected ? '已连接桌面端' : '连接 Pellucid'}</h2>
        {!connected && token && <button type="button" className="primary" disabled={reconnecting} onClick={async () => {
          setReconnecting(true);
          try { await connect(token); } finally { setReconnecting(false); }
        }}>{reconnecting ? '正在连接…' : '重新连接'}</button>}
        {!connected && !token && browser.runtime.id === EXTENSION_ID && <>
          {pairCode && <div role="status" className="pairing-code">
            <strong>{pairCode.slice(0, 3)} {pairCode.slice(3)}</strong>
            <span>请在桌面端核对数字并允许连接</span>
          </div>}
          <button type="button" className={pairCode ? '' : 'primary'} onClick={() => void requestPairing()}>
            {pairCode ? '取消' : '连接桌面端'}
          </button>
        </>}
        {!pairCode && <details open={!connected && !token && browser.runtime.id !== EXTENSION_ID}>
          <summary>手动配对</summary>
          <form className="inline-form" onSubmit={pair}>
            <input aria-label="配对令牌" type="password" autoComplete="off"
              placeholder="粘贴桌面端「设置 → 连接」中的令牌"
              value={input} onChange={event => setInput(event.target.value)} />
            <button className="primary" disabled={!input.trim() || reconnecting}>连接</button>
          </form>
        </details>}
        {error && <p role="alert" className="error">{error}</p>}
      </section>
    </div>}

    {connected && view === 'library' && <div className="body fade-in">
      <LibraryView token={token} type={libraryType} onType={setLibraryType}
        onRemove={id => setPinned(old => old?.id === id ? null : old)}
        onSelect={(id,note) => { setPinned({id,note}); setView('page'); }} />
    </div>}

    {connected && <div style={{ display: view === 'page' ? 'contents' : 'none' }}><ReadingPanel key={pinned?.id || (page ? `${page.id}:${page.url}` : 'quick')}
      {...chatProps} visible={view === 'page'} onQuickOpen={() => setQuickRequest(0)} page={page} token={token} pinned={pinned}
      interactiveVisuals={appearance.interactiveVisuals !== false} onBack={pinned ? () => setPinned(null) : undefined} /></div>}
    <LiquidGlassFilters />
    <TooltipLayer />
  </div>;
}

function LibraryView({ token, type, onType, onSelect, onRemove }: {
  token:string; type:LibraryType; onType:(type:LibraryType)=>void;
  onSelect:(id:string,note:boolean)=>void; onRemove:(id:string)=>void;
}) {
  const [confirm, setConfirm] = useState('');
  const [keepNote,setKeepNote]=useState(false);
  const [removed, setRemoved] = useState('');
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  async function trash(id: string, restore = false) {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      if (restore) await api('/v1/trash/' + id + '/restore', token, {});
      else {
        const item=sources.find(row=>row.id===id);
        if (hasNoteRecovery(id,localStorage)) throw Error('请先保存笔记，或打开笔记处理未保存的草稿。');
        if (keepNote) {
          if (!item?.noteRevision) throw Error('请刷新资料库并核对笔记。');
          await api('/v1/sources/'+id+'/note/copy',token,{revision:item.noteRevision,trash:true});
        } else await api('/v1/sources/' + id + (item?.noteRevision===undefined ? '' : '?noteRevision='+item.noteRevision), token, undefined, 'DELETE');
        onRemove(id);
        setSources(old => old.filter(item => item.id !== id));
      }
      setRemoved(restore ? '' : id);
      setConfirm('');
      setRefresh(v => v + 1);
    } catch (failure) { setError(errorMessage(failure)); }
    finally { setSaving(false); }
  }
  const [query, setQuery] = useState('');
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void api<{ sources: SourceSummary[] }>('/v1/sources?full=1', token, undefined, 'GET', controller.signal)
      .then(data => { if (!controller.signal.aborted) setSources(data.sources); }, failure => {
        if (!controller.signal.aborted) setError(errorMessage(failure));
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [token, refresh]);
  const rows = useMemo(()=>libraryRows(sources, {scope:'all',collection:'all',type}, query),[sources,type,query]);

  return <section className="stack" aria-label="本地资料库">
    <div className="section-head">
      <h2>本地资料库</h2>
      <span className="mono muted tabular">{rows.length} 项</span>
    </div>
    <div className="search-field">
      <Search size={14} strokeWidth={1.8} aria-hidden />
      <input type="search" maxLength={200} aria-label="搜索本地资料库" placeholder="搜索标题或网址" value={query} onChange={event => setQuery(event.target.value)} />
    </div>
    <LibraryTypes value={type} onChange={next=>{setConfirm(''); onType(next);}}/>
    {error && <p className="error" role="alert">{error}</p>}
    {removed && <div className="section-head" role="status">已移至回收站<button className="ghost" type="button" disabled={saving} onClick={() => void trash(removed, true)}>撤销</button></div>}
    {loading && <p className="muted">正在读取…</p>}
    {!loading && !error && !rows.length && <p className="muted">没有匹配的内容</p>}
    {rows.map(({item,note,label,linked}) => {
      const kind = linked ? '阅读笔记' : note ? '笔记' : item.kind==='pdf' ? 'PDF' : item.kind==='web' ? '网页' : 'Markdown';
      const host = item.kind==='web' && !linked ? (()=>{try{return new URL(item.url).hostname;}catch{return '';}})() : '';
      const meta = [kind,linked ? item.title : host,item.collection,...item.extraCollections ?? []].filter(Boolean).join(' · ');
      return <div key={item.id} className="card library-entry">
        <button type="button" className="library-item" onClick={() => onSelect(item.id,note)}>
          <span className="library-title">{label}</span>
          <span className="library-meta" title={meta}>{meta}</span>
        </button>
        {!linked && <button type="button" className="icon-btn xs" disabled={saving} aria-label={'移至回收站 ' + label} title="移至回收站"
          onClick={() => {setKeepNote(false);setConfirm(confirm === item.id ? '' : item.id);}}><Trash2 size={14}/></button>}
        {!linked && confirm === item.id && <div className="library-confirm">
          <span>{note ? '将笔记移至回收站？' : item.noteTitle ? '将原文和阅读笔记一起移至回收站？' : '将资料移至回收站？'}</span>
          {!note && item.noteTitle && !!item.noteRevision && <label>
            <input type="checkbox" checked={keepNote} disabled={saving} onChange={e=>setKeepNote(e.target.checked)}/>
            另存一份独立笔记{item.zoteroLocal && '（副本可参与云同步）'}</label>}
          <button type="button" disabled={saving} onClick={() => setConfirm('')}>取消</button>
          <button type="button" className="danger" disabled={saving} onClick={() => void trash(item.id)}>移至回收站</button>
        </div>}
      </div>;
    })}
  </section>;
}

function ReadingPanel({ page, pinned, visible, token, ai, model, modelPicker, reasoningEffort, quickRequest, onQuickOpen, interactiveVisuals, onBack }: {
  visible: boolean; model: string; modelPicker: ReactNode; reasoningEffort?: ReasoningEffort; quickRequest: number; onQuickOpen: () => void;
  page: ActivePage | null; pinned:{id:string;note:boolean}|null; token: string; ai: boolean; interactiveVisuals: boolean; onBack?: () => void;
}) {
  const sourceId = pinned?.id;
  const [reading, setReading] = useState<Reading | null>(null);
  const [loaded, setLoaded] = useState(!sourceId && !page);
  const [temporary, setTemporary] = useState(false);
  const [temporaryTurns, setTemporaryTurns] = useState<Turn[]>([]);
  const [usePage, setUsePage] = useState(!!page && !sourceId);
  const quick = temporary || !reading;
  const [enabled, setEnabled] = useState<boolean>();
  const [section, setSection] = useState<Section>(pinned?.note ? 'note' : 'annotations');
  useEffect(()=>{
    if (pinned) {
      setTemporary(false);
      setSection(pinned.note ? 'note' : 'annotations');
    }
  },[pinned]);
  const excerptRequest = useRef<AbortController | null>(null);
  useEffect(() => () => excerptRequest.current?.abort(), [reading?.source.id]);
  const [chatTarget, setChatTarget] = useState<Anchor>();
  const [focusAnnotationId, setFocusAnnotationId] = useState<string>();
  const [drafts] = useState(createPanelDrafts);
  const [parkedSelections, setParkedSelections] = useState<(ChatSelection | undefined)[]>([]);
  const [question, displayQuestion] = useState('');
  const draftQuestion = useRef('');
  function setQuestion(text: string) {
    draftQuestion.current = text;
    displayQuestion(text);
  }
  const [pendingQuestion, setPendingQuestion] = useState('');
  const [replacingTurnId, setReplacingTurnId] = useState<string>();
  const [pendingSelection, setPendingSelection] = useState<ChatSelection>();
  const [askStatus, setAskStatus] = useState('');
  const [preview] = useState(createChatPreview);
  useEffect(() => { preview.finish(); }, [preview, reading?.source.id]);
  const [basis, setBasis] = useState<ReadingOrganizer>();
  const [destination, setDestination] = useState<NoteDestination>('local');
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [notePreview, setNotePreview] = useState(false);
  const [reviewingUpdate, setReviewingUpdate] = useState(false);
  const noteStream = useRef<AbortController | null>(null);
  useEffect(() => () => noteStream.current?.abort(), []);
  const [update, setUpdate] = useState<ReadingOrganizer['proposal']>();
  const [skipped, setSkipped] = useState(() => new Set<string>());
  const [generating, setGenerating] = useState(false);
  const [archive, setArchive] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const busyCountRef = useRef(0);
  const [busy, setBusy] = useState(false);
  const { selection, attach, removeAttachment, setSelection, attaching, hasAttachments, current: draftAttachments } = useChatAttachments(setError);
  const images = usePanelImages(token, selection, pendingSelection, temporaryTurns, attaching, parkedSelections);
  const addFile = (file: File) => {
    attach(() => images.preview(file));
    chatInputRef.current?.focus();
  };
  const canSend = !attaching && Boolean(question.trim() || imageQuestion(selection));
  const chatActive = visible && (quick || section === 'questions');
  const scroll = useChatScroll(chatActive, Boolean(replacingTurnId));

  const pendingStream = useRef<AbortController | null>(null);
  const latestLoad = useRef(0);
  const chatInputRef = useRef<HTMLTextAreaElement>(null);
  const isLiveTab = Boolean(!sourceId && page);
  const matchesActiveTab = Boolean(page && (!sourceId || reading?.source.url === page.url));
  const selectionKey = page ? `selection:${page.id}` : '';
  const deliveredAt = useRef<number>(undefined);
  const focusKey = page ? `focus:${page.id}` : '';
  const path = `/v1/sources/${reading?.source.id}`;
  const noteField = useRef<HTMLTextAreaElement>(null);
  const noteSourceId = reading?.source.id ?? '';
  const annotationEdits = useMemo(() => createAnnotationEdits(), [noteSourceId]);
  const noteEditor = useMemo(() => createNoteEditor(noteSourceId, localStorage, async draft => {
    const res = await request(`${path}/note`, token, { method: 'PUT', body: JSON.stringify(draft) }, true);
    return res.json() as Promise<NoteSaveResult>;
  }), [noteSourceId, path, token]);
  const noteView = useSyncExternalStore(noteEditor.subscribe, noteEditor.getSnapshot);
  const note = noteView.body;
  const noteAccess=useNoteAccess({editor:noteEditor,api,path,token,releaseOnBlur:true,visible:!!reading && visible && !temporary && section==='note'});
  const noteReady=noteView.status !== 'loading' && noteView.status !== 'unavailable';
  const canEditNote = noteReady && !noteAccess.readOnly;
  const streaming = Boolean(askStatus || pendingStream.current);
  const chatBusy = busy || streaming;
  useEffect(() => {
    if (!quickRequest) return;
    onQuickOpen();
    if (streaming) { setSection('questions'); return; }
    setTemporary(true);
    setSection('questions');
    setEvidence(undefined);
    requestAnimationFrame(() => chatInputRef.current?.focus());
  }, [quickRequest]);

  useEffect(() => noteEditor.activate(), [noteEditor]);
  useEffect(() => {
    if (reading) noteEditor.load({ body: reading.note ?? '', revision: reading.noteRevision });
  }, [noteEditor, reading?.note, reading?.noteRevision]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(''), 2800);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const load = useCallback(async () => {
    const loadId = ++latestLoad.current;
    if (sourceId) {
      const value = await api<{ reading: Reading }>(`/v1/sources/${sourceId}`, token);
      if (loadId === latestLoad.current) setReading(value.reading);
      return;
    }
    if (!page) return;
    await browser.runtime.sendMessage({ type: 'panel:sync' }).then(result => unwrap(result as RequestResult<unknown>));
    const value = await api<{ reading: Reading | null }>(`/v1/page?url=${encodeURIComponent(page.url)}`, token);
    if (loadId === latestLoad.current) setReading(value.reading);
  }, [page, sourceId, token]);

  useEffect(() => {
    if (!page || sourceId) return;
    // A real reload can replace the reader script without changing the URL.
    // Recheck just its presence, without resetting selections or pending streams.
    let request = 0;
    const check = async () => {
      const current = ++request;
      const active = await attachReader(page.id).catch(() => false);
      if (current === request) setEnabled(active);
    };
    const updated: Parameters<typeof browser.tabs.onUpdated.addListener>[0] = (id, change) => {
      if (id === page.id && change.status === 'complete') void check();
    };
    const accessChanged: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'local' && changes.readerAccessChanged) {
        const current = ++request;
        void reader<boolean>(page.id, {type:'reader:status'}).catch(()=>false)
          .then(active => { if (current === request) setEnabled(active); });
      }
    };
    void check();
    browser.tabs.onUpdated.addListener(updated);
    browser.storage.onChanged.addListener(accessChanged);
    return () => {
      request++;
      browser.tabs.onUpdated.removeListener(updated);
      browser.storage.onChanged.removeListener(accessChanged);
    };
  }, [page, sourceId]);

  useEffect(() => {
    function refresh() { void load().catch(failure => setError(errorMessage(failure))).finally(() => setLoaded(true)); }
    function acceptSelection(value: { url: string; anchor: Anchor; at?: number; truncated?: boolean } | undefined) {
      if (page && value?.url === page.url) {
        deliveredAt.current = value.at;
        attach(value.anchor);
        if (value.truncated) setNotice('已截取选文前 3,000 字');
        setSection('questions');
        requestAnimationFrame(() => chatInputRef.current?.focus());
      }
    }
    function acceptFocus(value: { url: string; annotationId: string } | undefined) {
      if (page && value?.url === page.url) {
        setTemporary(false);
        setFocusAnnotationId(value.annotationId);
        setSection('annotations');
        void browser.storage.session.remove(focusKey);
      }
    }

    let current = true, selectionChanged = false, focusChanged = false;
    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== 'session' || !isLiveTab || !page) return;
      if (changes[selectionKey]) selectionChanged = true;
      if (changes[focusKey]) focusChanged = true;
      if (changes[selectionKey]) acceptSelection(changes[selectionKey].newValue as Parameters<typeof acceptSelection>[0]);
      if (changes[focusKey]) acceptFocus(changes[focusKey].newValue as Parameters<typeof acceptFocus>[0]);
      if (changes[`page:${page.id}`]) refresh();
    };
    browser.storage.onChanged.addListener(changed);
    if (isLiveTab && page) {
      void browser.storage.session.get([selectionKey, focusKey]).then(values => {
        if (!current) return;
        if (!selectionChanged) acceptSelection(values[selectionKey] as Parameters<typeof acceptSelection>[0]);
        if (!focusChanged) acceptFocus(values[focusKey] as Parameters<typeof acceptFocus>[0]);
      });
    }
    refresh();
    return () => {
      current = false;
      browser.storage.onChanged.removeListener(changed);
      pendingStream.current?.abort();
    };
  }, [attach, focusKey, isLiveTab, load, page, selectionKey]);

  const wasVisible = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisible.current && !streaming) {
      void load().then(syncTabHighlights).catch(e => setError(errorMessage(e)));
    }
    wasVisible.current = visible;
  }, [visible, load, streaming]);

  const [confirmInsightId, setConfirmInsightId] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  const sessionGroups = useMemo(() => {
    const turns = reading?.turns ?? [];
    const order: string[] = [];
    const labels = new Map<string, string>();
    for (const turn of turns) {
      const sid = turn.sessionId ?? '';
      if (!labels.has(sid)) {
        order.push(sid);
        const snippet = turn.question.replace(/\s+/g, ' ').trim();
        labels.set(sid, snippet.length > 22 ? snippet.slice(0, 22) + '…' : snippet || (sid ? '新对话' : '默认对话'));
      }
    }
    return order.map((id, idx) => ({ id, label: labels.get(id) || `对话 ${idx + 1}` }));
  }, [reading?.turns]);

  const activeSessionId = selectedSessionId !== null && sessionGroups.some(group => group.id === selectedSessionId)
    ? selectedSessionId : reading?.turns.at(-1)?.sessionId ?? '';
  const visibleTurns = useMemo(() => quick ? temporaryTurns : (reading?.turns ?? []).filter(turn =>
    (turn.sessionId ?? '') === activeSessionId), [reading?.turns, activeSessionId, quick, temporaryTurns]);

  const draftScope = quick ? 'temporary' : reading.source.id + ':' + activeSessionId;
  const savedScopes = useMemo(() => new Set(noteSourceId
    ? [noteSourceId + ':', ...sessionGroups.map(group => noteSourceId + ':' + group.id)] : []), [sessionGroups, noteSourceId]);
  useLayoutEffect(() => {
    if (!loaded) return;
    const next = drafts.switchTo(draftScope, { question: draftQuestion.current, selection: draftAttachments.current });
    const removed = drafts.retainSaved(savedScopes);
    if (next || removed) setParkedSelections(Array.from(drafts.parked.values(), draft => draft.selection));
    if (!next) return;
    void forgetSelection(draftAttachments.current, deliveredAt.current);
    setQuestion(next.question);
    setSelection(next.selection);
    setEvidence(undefined);
    preview.finish();
  }, [draftScope, drafts, loaded, savedScopes, draftAttachments, setSelection, preview]);

  function selectSession(id: string, target?: Anchor) {
    setSelectedSessionId(id);
    setChatTarget(target);
    setEvidence(undefined);
  }

  const savedCountByTurnId = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of reading?.insights ?? []) {
      if (item.turnId) map.set(item.turnId, (map.get(item.turnId) ?? 0) + 1);
    }
    return map;
  }, [reading?.insights]);

  // Auto-resize chat textarea cleanly
  useEffect(() => {
    const el = chatInputRef.current;
    if (!el) return;
    if (!question) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [question]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    busyCountRef.current += 1;
    setBusy(true);
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally {
      busyCountRef.current = Math.max(0, busyCountRef.current - 1);
      if (busyCountRef.current === 0) setBusy(false);
    }
  }

  async function runAnnotationAction(action: () => Promise<unknown>) {
    setError('');
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
  }

  function syncTabHighlights() {
    if (matchesActiveTab && page) void reader(page.id, { type: 'reader:refresh' }).catch(() => {});
  }

  function openArchive(versionId?: string, citationSourceId?: string) {
    void perform(async () => {
      const suffix = versionId ? `?version=${encodeURIComponent(versionId)}` : '';
      const targetPath = citationSourceId ? `/v1/sources/${citationSourceId}` : path;
      setArchive((await api<{ markdown: string }>(`${targetPath}/archive${suffix}`, token)).markdown);
    });
  }

  function openCitationSource(citation: Citation) {
    if (citation.kind === 'web' && citation.url && /^https?:\/\//i.test(citation.url)) {
      void browser.tabs.create({ url: citation.url });
    } else {
      openArchive(citation.versionId, citation.sourceId);
    }
  }

  function locate(anchor: Anchor) {
    if (anchor.chat) {
      const { turnId, part, version } = anchor.chat;
      const turn = reading?.turns.find(t => t.id === turnId);
      const revision = turn?.revisions?.findIndex(r => chatVersion(r[part]) === version) ?? -1;
      if (!turn || (chatVersion(turn[part]) !== version && revision < 0)) { setNotice('原对话或版本已移除，摘录已保留'); return; }
      if (streaming && (turn.sessionId ?? '') !== activeSessionId) {
        setNotice('请等待当前回答完成后再切换会话');
        return;
      }
      selectSession(turn.sessionId ?? '', { ...anchor });
      setSection('questions');
      if (chatVersion(turn[part]) !== version) switchRevision(turnId, revision);
      return;
    }
    if (!matchesActiveTab || !page) { setNotice('当前正在查看其他归档，请打开对应网页定位'); return; }
    void perform(async () => {
      if (!await reader<boolean>(page.id, { type: 'reader:locate', anchor }).catch(() => false)) {
        setNotice('原页未找到唯一匹配，可查看引用摘录或归档');
      }
    });
  }

  function switchRevision(turnId: string, index: number) {
    if (chatBusy || pendingStream.current) return;
    void perform(async () => {
      const next = (await api<{ reading: Reading }>(path + '/turns/' + turnId + '/revision', token, { index }, 'PUT')).reading;
      setReading(current => current?.source.id === next.source.id ? next : current);
    });
  }

  function regenerate(turn: Turn, presentation?: Question['presentation']) {
    sendQuestion(turn.question, turn.selection ?? undefined, { replaceTurnId: turn.id, sessionId: turn.sessionId, presentation,
      ...(presentation === 'scene' ? { sceneSource: sceneSource(turn.answer) } : {}) });
  }

  async function forgetSelection(used: ChatSelection | undefined, at: number | undefined) {
    if (!isLiveTab || !used || !selectionKey) return;
    const values = await browser.storage.session.get(selectionKey).catch(() => null);
    const stored = values?.[selectionKey] as { url?: string; anchor?: Anchor; at?: number } | undefined;
    const anchor = stored?.anchor;
    if (anchor && stored.at === at && stored.url === page?.url && attachments(used).some(a => attachmentKey(a) === attachmentKey(anchor))) {
      await browser.storage.session.remove(selectionKey).catch(() => {});
    }
  }

  function sendQuestion(overrideText?: string, overrideSelection?: ChatSelection,
    revision?: Pick<Question, 'replaceTurnId' | 'sessionId' | 'presentation' | 'sceneSource'>) {
    const usedSelection = overrideText !== undefined ? overrideSelection : selection;
    const sentAt = deliveredAt.current;
    const clean = (overrideText ?? question).trim() || imageQuestion(usedSelection);
    const askedSourceId = reading?.source.id;
    if (attaching || chatBusy || pendingStream.current || !clean || !ai || (!quick && !askedSourceId)) return;
    if (quick) setTemporary(true);
    const input: Question = {
      id: crypto.randomUUID(),
      question: clean,
      selection: usedSelection,
      mode: 'qa',
      interactiveVisuals,
      model: model || undefined, reasoningEffort,
      ...(quick ? { ephemeral: true, temporaryHistory: temporaryHistory(temporaryTurns, revision?.replaceTurnId) }
        : activeSessionId ? { sessionId: activeSessionId } : {}),
      ...revision,
    };
    if (!revision) {
      scroll.follow();
      setQuestion('');
      setSelection(undefined);
    }
    setReplacingTurnId(revision?.replaceTurnId);
    setPendingQuestion(clean);
    setPendingSelection(usedSelection);
    setError('');
    setNotice('');
    void (async () => {
      const controller = new AbortController();
      pendingStream.current = controller;
      setAskStatus('正在思考…');
      preview.finish();
      let stage = 'waiting';
      let finished = false;
      try {
        if (!quick && reading?.source.kind === 'web' && !matchesSelectionPage(usedSelection, reading.source.url, reading.source.url)) {
          input.includeDocument = false;
        }
        if (quick && usePage && page && isLiveTab && matchesSelectionPage(usedSelection, page.url, page.url)) {
          const live = await readCurrentPage(page, !!enabled);
          controller.signal.throwIfAborted();
          input.livePage = { url: live.url, title: live.title, text: live.markdown.slice(0, 160000) };
        }
        const payload = { ...input, ...await images.prepare(usedSelection, quick, controller.signal) };
        const response = await request(quick ? '/v1/temporary/ask' : `${path}/ask`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify(payload),
        });
        await consumeSSE<AnswerEvent>(response, event => {
          controller.signal.throwIfAborted();
          if (event.type === 'error') throw new Error(event.message);
          if (event.type === 'status' && event.text) { stage = 'tool'; setAskStatus(event.text); }
          if (event.type === 'thinking') {
            if (stage !== 'thinking') { stage = 'thinking'; setAskStatus('正在处理…'); }
            preview.append('thinking', event.text);
          }
          if (event.type === 'delta') {
            if (stage !== 'answer') { stage = 'answer'; setAskStatus('正在回答…'); }
            preview.append('delta', event.text);
          }
          if (event.type === 'done') {
            if (quick) {
              setTemporaryTurns(turns => [...turns, event.turn]);
              finished = true;
              return false;
            }
            if (event.noteWriteDeferred) setNotice('回答已保存，未写入笔记。请核对后重试。');
            if (event.note) {
              const saved = event.note;
              noteEditor.load(saved);
              setReading(current => current && { ...current, note: saved.body, noteRevision: saved.revision });
              setNotice('已加入阅读笔记');
            }
            setReading(current => current && current.source.id === askedSourceId ? {
              ...current,
              turns: current.turns.some(turn => turn.id === event.turn.id)
                ? current.turns.map(turn => turn.id === event.turn.id ? event.turn : turn)
                : [...current.turns, event.turn],
            } : current);
            finished = true;
            return false;
          }
        });
        if (!finished) throw new Error('连接中断，请重试发送');
        if (!revision) await forgetSelection(usedSelection, sentAt);
      } catch (failure) {
        if (!revision && drafts.canRestore(draftScope, draftQuestion.current, hasAttachments())) {
          setQuestion(clean);
          setSelection(usedSelection);
        } else if (!revision) void forgetSelection(usedSelection, sentAt);
        if (!controller.signal.aborted) {
          setError(errorMessage(failure));
        }
      } finally {
        pendingStream.current = null;
        setAskStatus('');
        setPendingQuestion('');
        setReplacingTurnId(undefined);
        setPendingSelection(undefined);
        preview.finish(!finished && !controller.signal.aborted);
      }
    })();
  }

  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    sendQuestion();
  }

  useEffect(()=>{
    setUpdate(undefined);
    setReviewingUpdate(false);
  },[noteSourceId,token]);
  useEffect(() => {
    let current = true;
    if (noteSourceId) void Promise.all([api<ReadingOrganizer>(path + '/organizer/basis', token),
      api<{ noteDestination: NoteDestination }>('/v1/status', token)]).then(([value, status]) => {
      if (current) {
        setBasis(value);
        setDestination(status.noteDestination ?? 'local');
        setUpdate(value.proposal);

      }
    }).catch(err => { if (current) setError(errorMessage(err)); });
    return () => { current = false; };
  }, [noteSourceId, path, token, reading?.annotations, reading?.insights, reading?.turns, reading?.noteRevision, reading?.source.versionId]);

  useEffect(() => {
    setSkipped(defaultOmissions(update?.changes));
    if (!update) setReviewingUpdate(false);
  }, [update?.id]);
  async function applyUpdate(proposal: NonNullable<ReadingOrganizer['proposal']>, selected?: string[]) {
    await noteEditor.save();
    const saved = await acceptNoteUpdate(path, token, proposal, api, selected);
    noteEditor.load(saved);
    setReading(value => value?.source.id === noteSourceId ? { ...value, note: saved.body, noteRevision: saved.revision } : value);
    setUpdate(undefined);
    setReviewingUpdate(false);
    setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
  }

  function prepareNote(background?: ReadingOrganizer) {
    const run = async () => {
      if (noteStream.current) return;
      const controller = new AbortController();
      noteStream.current = controller;
      setGenerating(true);
      try {
        const base = background ? { body: note, revision: noteEditor.revision()! } : await noteEditor.save();
        const latestBasis = background ?? await api<ReadingOrganizer>(path + '/organizer/basis', token);
        const input: Question = {
          id: crypto.randomUUID(),
          question: latestBasis.purpose || '整理这篇文章的阅读笔记',
          mode: 'synthesize',
          model: model || undefined, reasoningEffort,
          organizer: { readingNote: true, materialIds: [], baseRevision: base.revision, locale: 'zh', autoBasisKey: background?.basisKey },
        };
        const proposal = await generateReadingNote(path, token, input, controller.signal, api, request, consumeSSE);
        if (!background && !base.body && !noteEditor.getSnapshot().body && proposal.changes?.length) {
          await applyUpdate(proposal);
        } else if (!proposal.changes?.length) {
          if (!background) await api(path + '/organizer/proposal/' + proposal.id, token, undefined, 'DELETE');
          setUpdate(undefined);
          setReviewingUpdate(false);
          setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
          if (!background) setNotice('没有可更新的章节，已保留现有笔记');
        } else {
          setUpdate(proposal);
          if (!background) setReviewingUpdate(true);
          setSkipped(defaultOmissions(proposal.changes));
        }
      } catch (err) { if (!controller.signal.aborted) throw err; }
      finally { noteStream.current = null; setGenerating(false); }
    };
    if (background) void run().catch(async () => {
      const current = await api<ReadingOrganizer>(path + '/organizer/basis', token).catch(() => background);
      setBasis(current);
      setUpdate(current.proposal);
    });
    else void perform(run);
  }

  useAutoNote({
    sourceId: noteSourceId, basis,
    enabled: !!noteSourceId && visible && !selection && !attaching && !quick && !update && !chatBusy && !generating && !!ai && canEditNote
      && !question.trim() && noteView.status === 'saved',
    pageIdle: IS_FLOATING ? async () => {
      if (BOUND_TAB_ID === undefined) return false;
      const state = await browser.tabs.sendMessage(BOUND_TAB_ID, { type: 'overlay:ping' }, { frameId: 0 });
      return !!state?.open && Date.now() - state.lastActivity >= NOTE_IDLE_MS;
    } : undefined,
    refresh: () => api<ReadingOrganizer>(path + '/organizer/basis', token),
    receive: fresh => { setBasis(fresh); setUpdate(fresh.proposal); },
    prepare: prepareNote,
  });

  const chatActions = {
    open: (id: string) => { setSection('annotations'); setFocusAnnotationId(id); },
    change: (change: Parameters<typeof saveChatAnnotation>[3]) => void runAnnotationAction(async () => {
      const { annotations } = await saveChatAnnotation(api, path, token, change);
      setReading(current => current && { ...current, annotations });
      if (change.action === 'create' && change.openComment) {
        setFocusAnnotationId(change.id);
        setSection('annotations');
      }
    }),
    ask: (anchor: Anchor) => {
      attach(anchor);
      setSection('questions');
      requestAnimationFrame(() => chatInputRef.current?.focus());
    },
    insert: (text: string, part: 'question' | 'answer') => void perform(async () => {
      if (excerptRequest.current || !text.trim()) return;
      const controller = new AbortController();
      excerptRequest.current = controller;
      try {
        if (ai && part === 'answer') setNotice('正在整理选段…');
        const passage = ai && part === 'answer' ? await refineChatExcerpt(path, token, text, 'zh', controller.signal, request, consumeSSE) : text;
        controller.signal.throwIfAborted();
        await appendNoteText(noteEditor, part === 'answer' ? cleanGeneratedNote(passage) : passage);
        setNotice('已加入阅读笔记');
      } finally { excerptRequest.current = null; }
      setSection('note');
      setReviewingUpdate(false);
    }),
    saveInsight: async (turn: Turn, text: string): Promise<boolean> => {
      let ok = false;
      await perform(async () => {
        setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text, createdAt: turn.createdAt })).reading);
        setNotice('已收藏到精选问答');
        ok = true;
      });
      return ok;
    },
    deleteTurn: (turnId: string) => void perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/turns/${turnId}`, token, undefined, 'DELETE')).reading);
    }),
    regenerate, switchRevision,
  };
  const chatActionRef = useRef(chatActions);
  chatActionRef.current = chatActions;

  const canInsertNote = Boolean(!busy && canEditNote && !noteView.conflict);
  const chatPassagesValue = useMemo(() => ({
    annotations: reading?.annotations ?? [],
    target: chatTarget,
    open: (id: string) => chatActionRef.current.open(id),
    change: busy ? undefined : (change: Parameters<typeof saveChatAnnotation>[3]) => chatActionRef.current.change(change),
    ask: ai && !busy ? (anchor: Anchor) => chatActionRef.current.ask(anchor) : undefined,
    refine: !!ai,
    insert: canInsertNote ? (text: string, part: 'question' | 'answer') => chatActionRef.current.insert(text, part) : undefined,
  }), [reading?.annotations, chatTarget, busy, ai, canInsertNote]);

  const stableCite = useCallback((c: Citation) => setEvidence(c), []);
  const stableSave = useCallback((turn: Turn, text: string) => chatActionRef.current.saveInsight(turn, text), []);
  const stableInsert = useCallback((text: string) => chatActionRef.current.insert(text, 'answer'), []);
  const stableDelete = useCallback((turnId: string) => chatActionRef.current.deleteTurn(turnId), []);
  const deleteTemporary = useCallback((id: string) => setTemporaryTurns(turns => turns.filter(turn => turn.id !== id)), []);
  const stableRegenerate = useCallback((turn: Turn, presentation?: Question['presentation']) => chatActionRef.current.regenerate(turn, presentation), []);
  const stableSwitchRevision = useCallback((turnId: string, index: number) => chatActionRef.current.switchRevision(turnId, index), []);

  // Typing and incoming tokens must not rebuild historical questions.
  const [observeTurn] = useState(createTurnObserver);
  const targetTurnId = chatTarget?.chat?.turnId;
  const replacementActive = !!replacingTurnId && chatActive;
  const replacementStatus = replacementActive ? askStatus : '';
  const replacementSelection = replacingTurnId ? pendingSelection : undefined;
  const history = useMemo(() => visibleTurns.map((turn, index) => {
    const replacing = replacingTurnId === turn.id;
    return <ChatTurnSlot key={turn.id} observe={observeTurn} question={turn.question} searchable={turn}
      defer={index < visibleTurns.length - 2 && !replacing && targetTurnId !== turn.id}>
      {replacing
        ? <PanelLiveReply active={replacementActive} preview={preview} streaming pendingQuestion={turn.question}
          pendingSelection={replacementSelection} askStatus={replacementStatus} token={token} onCite={stableCite} />
        : <ChatTurnCard turn={turn} token={token} savedCount={savedCountByTurnId.get(turn.id) ?? 0}
          busy={chatBusy} canInsert={!quick && canInsertNote} canRegenerate={!quick && ai} temporary={quick}
          onCite={stableCite} onSave={stableSave} onInsert={stableInsert} onRegenerate={stableRegenerate}
          onSwitchRevision={stableSwitchRevision} onDelete={quick ? deleteTemporary : stableDelete} />}
    </ChatTurnSlot>;
  }), [visibleTurns, observeTurn, targetTurnId, replacingTurnId, replacementActive, replacementStatus, replacementSelection,
    preview, token, savedCountByTurnId, chatBusy, canInsertNote, quick, ai, stableCite, stableSave, stableInsert,
    stableRegenerate, stableSwitchRevision, deleteTemporary, stableDelete]);

  const activeUrl = reading?.source.url ?? page?.url ?? '';
  const hostname = (() => { try { return new URL(activeUrl).hostname; } catch { return activeUrl; } })();
  const showUpdateTab = Boolean(update && !noteView.conflict);

  return <>
    <div className="source-strip">
      {onBack && (
        <button type="button" className="icon-btn xs" title="返回当前网页" aria-label="返回当前网页" onClick={onBack}>
          <ArrowLeft size={14} strokeWidth={1.8} />
        </button>
      )}
      <span className="source-strip-title" title={reading?.source.title || activeUrl}>
        {reading?.source.title || hostname || 'Pellucid'}
      </span>
      {quick && loaded && <span className="quick-label" title="不会保存到资料库或历史会话">临时聊天</span>}
      {reading && temporary && <button type="button" className="ghost" disabled={streaming || attaching}
        onClick={() => { setTemporary(false); setEvidence(undefined); setSection('questions'); }}>返回问答</button>}
      {!reading && loaded && page && isLiveTab && <button type="button" className="ghost" disabled={chatBusy}
        onClick={() => void perform(async () => {
          const capture = await readCurrentPage(page, !!enabled);
          await api('/v1/captures', token, capture);
          await load();
          setTemporary(false);
          setEvidence(undefined);
          setSection('questions');
        })}><Bookmark size={13}/> 归档网页</button>}
    </div>

    {reading && !temporary && (
      <nav data-liquid-glass="navigation" className="tabs" aria-label="阅读工作台">
        <span className="tab-pill" style={{ transform: `translateX(${SECTION_INDEX[section] * 100}%)` }} aria-hidden="true" />
        <button type="button" aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}>
          <Highlighter size={13} strokeWidth={1.8} />
          <span>批注</span>
        </button>
        <button type="button" aria-pressed={section === 'questions'} onClick={() => setSection('questions')}>
          <MessageSquare size={13} strokeWidth={1.8} />
          <span>问答</span>
        </button>
        <button type="button" aria-pressed={section === 'note'} onClick={() => setSection('note')}>
          <PenLine size={13} strokeWidth={1.8} />
          <span>笔记</span>
        </button>
      </nav>
    )}

    <div className="inspector-body">
      {(error || notice || archive !== undefined) && (
        <div className="inspector-banners">
          {error && (
            <div className="error" role="alert">
              <span>{error}</span>
              <button type="button" className="icon-btn xs" aria-label="关闭错误" onClick={() => setError('')}><X size={12} /></button>
            </div>
          )}
          {notice && (
            <div className="notice" role="status">
              <span>{notice}</span>
              <button type="button" className="icon-btn xs" aria-label="关闭提示" onClick={() => setNotice('')}><X size={12} /></button>
            </div>
          )}
          {archive !== undefined && (
            <section className="card stack archive-card fade-in">
              <div className="section-head">
                <h3>归档正文</h3>
                <button type="button" className="icon-btn xs" onClick={() => setArchive(undefined)} aria-label="关闭归档"><X size={14} /></button>
              </div>
              <pre>{archive}</pre>
            </section>
          )}
        </div>
      )}

      {!loaded ? <div className="body" role="status">正在读取…</div> : (
        <div className="inspector-panes">
          {/* 1. Annotations Pane */}
          {reading && !temporary && section === 'annotations' && (
            <div className="inspector-pane is-annotations fade-in">
              {reading.annotations.length === 0 ? (
                <div className="empty-inline">
                  <Highlighter size={19} strokeWidth={1.6} aria-hidden />
                  <p className="muted">在网页中划选正文以添加高亮</p>
                </div>
              ) : (
                <section className="stack" aria-label="批注">
                  {reading.annotations.map(item => (
                    <AnnotationCard
                      key={item.id}
                      edits={annotationEdits}
                      annotation={item}
                      busy={busy}
                      autoFocus={focusAnnotationId === item.id}
                      canAsk={ai}
                      onAsk={() => {
                        attach(item.anchor);
                        setSection('questions');
                        requestAnimationFrame(() => chatInputRef.current?.focus());
                      }}
                      insertNote={comment => void perform(async () => {
                        if (!canInsertNote) throw Error(noteAccess.message || (noteView.conflict ? '请先核对笔记冲突' : '笔记暂不可编辑，请稍后重试'));
                        await insertNoteAnnotation(noteEditor, item.anchor, comment);
                        setReviewingUpdate(false);
                        setNotice('已插入笔记');
                        setSection('note');
                      })}
                      canLocate={!item.anchor.note && (matchesActiveTab || !!item.anchor.chat)}
                      locate={() => locate(item.anchor)}
                      update={patch => void runAnnotationAction(() => annotationEdits.save(item.id, patch, async change => {
                        const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, change, 'PUT');
                        const saved = value.annotations.find(a => a.id === item.id);
                        if (!saved) throw new Error('批注已移除');
                        setReading(current => current && { ...current, annotations: current.annotations.map(a => a.id === saved.id ? saved : a) });
                        if (change.color) syncTabHighlights();
                        if (change.comment !== undefined) setNotice('批注已保存');
                      }))}
                      remove={() => void runAnnotationAction(async () => {
                        const comment=annotationEdits.draft(item.id) ?? item.comment;
                        if (!await confirmPanel(comment.trim() || item.comment.trim() ? '删除高亮和写下的批注？' : '删除这条高亮？','删除',true)) return;
                        const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, undefined, 'DELETE');
                        setReading(current => current && { ...current, annotations: value.annotations });
                        syncTabHighlights();
                      })}
                    />
                  ))}
                </section>
              )}
            </div>
          )}

          <PanelImages.Provider value={images.files}>
          <div
            className="inspector-pane is-chat"
            data-active={quick || section === 'questions'}
            aria-hidden={!quick && section !== 'questions'}
            inert={!quick && section !== 'questions'}
          >
            <div className="chat-shell">
              {evidence && (
                <div className="chat-evidence-float" role="region" aria-label="引用原文预览">
                  <div className="section-head">
                    <div className="chat-ref-head">
                      <span className="reference">{evidence.id}</span>
                      <strong>{LABELS[evidence.kind]}</strong>
                      {evidence.title && <span className="muted">{evidence.title}</span>}
                    </div>
                    <div className="actions">
                      {evidence.anchor && !evidence.sourceId && matchesActiveTab && (
                        <button type="button" className="chat-action-btn" disabled={busy} onClick={() => locate(evidence.anchor!)}>
                          <MapPin size={12} /> 定位
                        </button>
                      )}
                      {evidence.kind === 'web' && evidence.url && /^https?:\/\//i.test(evidence.url) ? (
                        <a className="chat-action-btn" href={evidence.url} target="_blank" rel="noreferrer">
                          <ExternalLink size={12} /> 打开
                        </a>
                      ) : !quick && (
                        <button type="button" className="chat-action-btn" disabled={busy} onClick={() => openCitationSource(evidence)}>
                          <FileText size={12} /> 归档
                        </button>
                      )}
                      <button type="button" className="icon-btn xs" onClick={() => setEvidence(undefined)} aria-label="关闭引用">
                        <X size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="evidence-body">{evidence.text}</div>
                </div>
              )}

              {!quick && sessionGroups.length > 1 && (
                <div className="chat-session-bar">
                  <CustomSelect ariaLabel="切换对话会话" size="sm" value={activeSessionId} disabled={chatBusy || attaching}
                    onChange={selectSession}
                    options={sessionGroups.map((group, idx) => ({ value: group.id, label: `${idx + 1}. ${group.label}` }))}/>
                </div>
              )}

              <ChatStage scroll={scroll} turns={visibleTurns} replacing={replacingTurnId}
                pending={streaming ? pendingQuestion : undefined}>
                  {!ai && (
                    <div className="empty-inline">
                      <Sparkles size={19} strokeWidth={1.6} aria-hidden />
                      <p className="muted">请在桌面端设置中配置 AI 模型以启用问答</p>
                    </div>
                  )}

                  {ai && visibleTurns.length === 0 && !streaming && (!quick || usePage) && (
                    <div className="chat-empty-state">
                      <div className="chat-starters">
                        {STARTER_PROMPTS.map(prompt => (
                          <button
                            key={prompt}
                            type="button"
                            className="chat-starter-chip"
                            disabled={chatBusy}
                            onClick={() => sendQuestion(prompt, selection)}
                          >
                            <span>{prompt}</span>
                            <ArrowUpRight size={14} className="starter-arrow" />
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <ChatPassages.Provider value={quick ? null : chatPassagesValue}>{history}</ChatPassages.Provider>

                  {!replacingTurnId && <PanelLiveReply active={chatActive} preview={preview} streaming={streaming} pendingQuestion={pendingQuestion}
                    pendingSelection={pendingSelection} askStatus={chatActive ? askStatus : ''} token={token} onCite={stableCite} />}
              </ChatStage>

              {ai && (
                <div className="chat-composer-wrap">
                  <form data-liquid-glass="navigation" className={`chat-composer${streaming ? ' is-streaming' : ''}`} onSubmit={ask}
                    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
                    onDrop={e => {
                      if (!e.dataTransfer.files.length) return;
                      e.preventDefault();
                      imageFiles(e.dataTransfer.files).forEach(addFile);
                    }}>
                    <ComposerAttachments selection={selection} attaching={attaching}
                      renderImage={asset => <PanelAssetImage asset={asset} token={token} alt="提问图片" />}
                      remove={index => {
                        void forgetSelection(attachments(selection)[index], deliveredAt.current);
                        removeAttachment(index);
                      }} />
                    <textarea
                      ref={chatInputRef}
                      onPaste={e => {
                        const files = imageFiles(e.clipboardData.files);
                        if (files.length && !e.clipboardData.getData('text/plain')) e.preventDefault();
                        files.forEach(addFile);
                      }}
                      id="question"
                      aria-label="提问输入框"
                      rows={1}
                      maxLength={4000}
                      placeholder={selection ? '围绕这些内容提问…' : quick ? '发送临时消息…' : '针对当前资料提问…'}
                      value={question}
                      disabled={busy && !streaming}
                      onChange={event => setQuestion(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          if (!streaming && canSend) sendQuestion();
                        }
                      }}
                    />
                    <div className="chat-composer-foot">
                      {modelPicker}
                      <AttachImages onFile={addFile} />
                      {quick && isLiveTab && <button className="chat-page-toggle" type="button" disabled={streaming} aria-pressed={usePage}
                        onClick={() => setUsePage(v => !v)} title="随消息发送当前网页正文">当前网页</button>}
                      {streaming ? (
                        <button
                          type="button"
                          className="chat-stop-btn"
                          onClick={() => pendingStream.current?.abort()}
                        >
                          <Square size={11} fill="currentColor" /> 停止
                        </button>
                      ) : (
                        <button
                          type="submit"
                          className="primary chat-send-btn"
                          disabled={chatBusy || !canSend}
                          aria-label="发送"
                        >
                          <ArrowUp size={15} />
                        </button>
                      )}
                    </div>
                  </form>
                </div>
              )}
            </div>
          </div>

          </PanelImages.Provider>

          {/* 3. Note Workbench Pane */}
          {reading && !temporary && section === 'note' && (
            <div className="inspector-pane is-note fade-in">
              <section className="organizer-workbench" aria-label="笔记工作台">
                <section className="organizer-materials">
                  <header className="organizer-header">
                    <button
                      type="button"
                      className="ghost organizer-material-toggle"
                      aria-expanded={materialsOpen}
                      onClick={() => setMaterialsOpen(v => !v)}
                    >
                      {materialsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span>笔记依据{reading.insights.length > 0 ? ` · ${reading.insights.length}` : ''}</span>
                    </button>
                    {generating ? (
                      <button type="button" className="tool-btn" onClick={() => noteStream.current?.abort()}>
                        <span className="ai-live-dot" aria-hidden="true" /> 取消整理
                      </button>
                    ) : ai ? (
                      <button
                        type="button"
                        className="tool-btn"
                        disabled={busy || !canEditNote || !!noteView.conflict}
                        onClick={() => prepareNote()}
                      >
                        <Sparkles size={13} /> {note.trim() ? '更新笔记' : '生成阅读笔记'}
                      </button>
                    ) : null}
                  </header>

                  {materialsOpen && (
                    <div className="organizer-material-body">
                      <AutoNoteSettings id="auto-note" basis={basis} busy={busy} change={autoPrepare => void perform(async () => {
                        const fresh = await api<ReadingOrganizer>(path + '/organizer/preferences', token, { autoPrepare }, 'PUT');
                        setBasis(fresh);
                        setUpdate(fresh.proposal);
                      })} />

                      {reading.insights.length > 0 && (
                        <div className="stack">
                          <span className="muted">精选问答</span>
                          {reading.insights.map(item => (
                            <div key={item.id} className="insight-row">
                              {item.provenance ? (
                                <MarkdownText
                                  text={item.text}
                                  citations={item.provenance.citations}
                                  onCite={citation => { setEvidence(citation); setSection('questions'); }}
                                />
                              ) : (
                                <blockquote>{item.text}</blockquote>
                              )}
                              <div className="actions">
                                {canInsertNote && (
                                  <button
                                    type="button"
                                    className="icon-btn xs"
                                    title="插入笔记"
                                    aria-label="插入笔记"
                                    disabled={busy}
                                    onClick={() => void perform(async () => {
                                      await appendNoteText(noteEditor, cleanGeneratedNote(item.text));
                                      setNotice('已插入阅读笔记');
                                    })}
                                  >
                                    <ListPlus size={13} />
                                  </button>
                                )}
                                {confirmInsightId === item.id ? (
                                  <>
                                    <button
                                      type="button"
                                      className="chat-action-btn danger"
                                      disabled={busy}
                                      onClick={() => {
                                        setConfirmInsightId(null);
                                        void perform(async () => {
                                          setReading((await api<{ reading: Reading }>(`${path}/insights/${item.id}`, token, undefined, 'DELETE')).reading);
                                        });
                                      }}
                                    >
                                      确认移除
                                    </button>
                                    <button type="button" className="chat-action-btn" onClick={() => setConfirmInsightId(null)}>取消</button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className="icon-btn xs danger"
                                    disabled={busy}
                                    title="移除精选"
                                    aria-label="移除精选"
                                    onClick={() => setConfirmInsightId(item.id)}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                <section className="organizer-draft" aria-label="阅读笔记">
                  <header className="organizer-header">
                    {showUpdateTab ? (
                      <div className="seg-control" role="group" aria-label="稿件视图">
                        <button type="button" className="seg-btn" aria-pressed={!reviewingUpdate} onClick={() => setReviewingUpdate(false)}>
                          阅读笔记
                        </button>
                        <button type="button" className="seg-btn" aria-pressed={reviewingUpdate} onClick={() => setReviewingUpdate(true)}>
                          查看更新
                        </button>
                      </div>
                    ) : (
                      <h2 style={{ paddingLeft: 4 }}>阅读笔记</h2>
                    )}
                    {noteAccess.control}
                    {canEditNote && !reviewingUpdate && !noteView.conflict && (note.trim() || notePreview) && (
                      <button
                        type="button"
                        className="tool-btn"
                        disabled={!canEditNote}
                        onClick={() => {
                          setNotePreview(v => !v);
                          if (notePreview) requestAnimationFrame(() => noteField.current?.focus());
                        }}
                      >
                        {notePreview ? <><Pencil size={13} /> 编辑</> : <><Eye size={13} /> 预览</>}
                      </button>
                    )}
                  </header>

                  <div className="organizer-draft-body">
                    {showUpdateTab && reviewingUpdate && update ? (
                      update.changes ? (
                        <NoteUpdateView
                          currentNote={note}
                          changes={update.changes}
                          citations={update.citations}
                          omitted={skipped}
                          onOmittedChange={setSkipped}
                          onCiteEvidence={openCitationSource}
                          renderers={{
                            renderMath: (expr, display) => <MathSpan expr={expr} display={display} />,
                            renderImage: (src, alt) => {
                              const assetMatch = src.match(/^assets\/([a-f0-9]{64}\.(?:png|jpe?g|webp))$/i);
                              if (assetMatch) return <PanelAssetImage asset={assetMatch[1]!} token={token} alt={alt} />;
                              return <span className="muted">[{alt || '图片'}]</span>;
                            },
                            renderCitation: () => null,
                          }}
                        />
                      ) : (
                        <div className="note-preview">
                          <MarkdownText
                            text={cleanNoteReferences(update.body, new Set((update.citations ?? []).map(c => c.id)))}
                            citations={update.citations ?? []}
                            token={token}
                            onCite={citation => { setEvidence(citation); setSection('questions'); }}
                          />
                        </div>
                      )
                    ) : (notePreview || noteAccess.readOnly) && !noteView.conflict ? (
                      <div className="note-preview">
                        <MarkdownText
                          text={cleanNoteReferences(note, new Set((basis?.citations ?? []).map(c => c.id)))}
                          citations={basis?.citations ?? []}
                          token={token}
                          onCite={citation => { setEvidence(citation); setSection('questions'); }}
                        />
                        <NoteSources citations={basis?.citations} onCite={openCitationSource} />
                      </div>
                    ) : (
                      <>
                        <textarea
                          id="note"
                          aria-label="阅读笔记内容"
                          ref={noteField}
                          className="note-paper"
                          maxLength={MAX_NOTE_CHARS}
                          disabled={!canEditNote}
                          placeholder="写下你的思考，或点击上方生成阅读笔记…"
                          value={note}
                          onChange={event => noteEditor.edit(event.target.value)}
                        />
                        {noteView.conflict && (
                          <div className="stack" style={{ padding: '0 12px 12px' }}>
                            <label htmlFor="note-conflict">另一窗口已保存的版本</label>
                            <textarea id="note-conflict" rows={4} value={noteView.conflict.body} readOnly />
                            <button type="button" disabled={busy || !canEditNote} onClick={() => void perform(() => noteEditor.saveMerged())}>
                              已核对，保存手写区
                            </button>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {showUpdateTab && reviewingUpdate && update ? (
                    <footer className="organizer-draft-footer">
                      <button
                        type="button"
                        className="icon-btn"
                        disabled={busy}
                        title="忽略更新"
                        aria-label="忽略更新"
                        onClick={() => void perform(async () => {
                            if (!await confirmPanel('忽略这次建议的更新？','忽略',true)) return;
                            await api(path + '/organizer/proposal/' + update.id, token, undefined, 'DELETE');
                            setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                            setUpdate(undefined);
                            setReviewingUpdate(false);
                          })}
                      >
                        <Trash2 size={14} />
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || !canEditNote || !!noteView.conflict || !hasNoteSelection(update.changes,skipped)}
                        onClick={() => void perform(() =>
                          applyUpdate(update, update.changes?.filter(c => !skipped.has(c.heading)).map(c => c.heading)))}
                      >
                        采用所选更新
                      </button>
                    </footer>
                  ) : (
                    <footer className="organizer-draft-footer">
                      <div className="note-status-inline" role="status">
                        <span>
                          {noteAccess.message ?? {
                            loading: '加载中…',
                            unavailable: '只读',
                            saved: '已保存',
                            editing: '待保存',
                            saving: '保存中…',
                            failed: '保存失败',
                            conflict: '有版本冲突',
                          }[noteView.status]}
                        </span>
                        {canEditNote && ['editing', 'failed'].includes(noteView.status) && (
                          <button type="button" className="chat-action-btn" disabled={busy} onClick={() => void perform(() => noteEditor.save())}>
                            立即保存
                          </button>
                        )}
                      </div>
                      <div className="actions">
                        {canEditNote && basis?.undoRevision !== undefined && basis.undoRevision === reading.noteRevision && noteView.status === 'saved' && (
                          <button
                            type="button"
                            className="ghost"
                            disabled={busy || generating}
                            onClick={() => void perform(async () => {
                              const { note: saved } = await api<NoteSaveResult>(path + '/organizer/undo', token, { revision: basis.undoRevision });
                              noteEditor.load(saved);
                              setReading(value => value && { ...value, note: saved.body, noteRevision: saved.revision });
                              setBasis(await api<ReadingOrganizer>(path + '/organizer/basis', token));
                              setUpdate(undefined);
                            })}
                          >
                            撤回
                          </button>
                        )}
                        <button
                          type="button"
                          className="primary"
                          disabled={busy || !noteReady || !!noteView.conflict || !note.trim()}
                          onClick={() => void perform(async () => {
                            const revision = await noteEditor.publicationRevision();
                            const status = await api<{ noteDestination: NoteDestination }>('/v1/status', token);
                            if (status.noteDestination !== destination) {
                              setDestination(status.noteDestination);
                              setNotice('导出目标已更新，请再次点击确认');
                              return;
                            }
                            if (destination === 'notion') {
                              const { target } = await api<{ target: NotionExportTarget }>(path + '/export/notion/target?revision=' + revision, token);
                              if (!await confirmPanel('将《' + target.noteTitle + '》同步到 ' + target.destinationTitle + '？','同步')) return;
                              await api(path + '/export/notion', token, { revision, confirmation: target.confirmation });
                              setNotice('已同步到 Notion');
                            } else {
                              const result = await api<{ path: string }>(path + '/export', token, { revision, destination });
                              setNotice('已导出到 ' + result.path);
                            }
                          })}
                        >
                          <ArrowUpRight size={14} strokeWidth={1.8} />
                          {{ notion: '同步 Notion', obsidian: '导出 Obsidian', typora: '导出 Typora', local: '导出' }[destination]}
                        </button>
                      </div>
                    </footer>
                  )}
                </section>
              </section>
            </div>
          )}
        </div>
      )}
    </div>

    <footer className="footer">
      <div className="footer-status">
        {isLiveTab && page && enabled === false ? (
          <button
            type="button"
            className="enable-pill"
            disabled={busy}
            onClick={() => void perform(async () => {
              if (!await allowSite(page.url)) return;
              if (!await attachReader(page.id)) throw Error('划词工具未加载，请刷新网页后重试');
              setEnabled(true);
            })}
          >
            <span className="switch-dot" /> 启用划词
          </button>
        ) : (
          <span className="site-state">
            <span className={matchesActiveTab && enabled ? 'dot online' : 'dot'} />
            <span className="mono">{hostname || 'Pellucid'}</span>
          </span>
        )}
      </div>
      <div className="footer-actions">
        {reading && (
          <button
            type="button"
            className="icon-btn xs"
            title="查看归档正文"
            aria-label="查看归档正文"
            disabled={busy}
            onClick={() => openArchive()}
          >
            <FileText size={14} strokeWidth={1.8} />
          </button>
        )}
        <button
          type="button"
          className="icon-btn xs"
          title="刷新同步"
          aria-label="刷新同步"
          disabled={busy}
          onClick={() => void perform(async () => { await load(); syncTabHighlights(); })}
        >
          <RefreshIcon busy={busy} />
        </button>
      </div>
    </footer>
  </>;
}

const AnnotationCard = memo(function AnnotationCard({
  edits, annotation, busy, autoFocus, canLocate, canAsk, onAsk, update, remove, locate, insertNote,
}: {
  edits: AnnotationEdits;
  annotation: Annotation;
  busy: boolean;
  autoFocus: boolean;
  canLocate: boolean;
  canAsk: boolean;
  onAsk: () => void;
  insertNote: (comment: string) => void;
  update: (patch: { comment?: string; color?: HighlightColor }) => void;
  remove: () => void;
  locate: () => void;
}) {
  const subscribe = useCallback((fn: () => void) => edits.subscribe(annotation.id, fn), [edits, annotation.id]);
  const draft = useSyncExternalStore(subscribe, () => edits.draft(annotation.id));
  const comment = draft ?? annotation.comment;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (autoFocus) {
      textareaRef.current?.focus();
      textareaRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [autoFocus]);

  const dirty = draft !== undefined;
  const activeColor = annotation.color || 'amber';

  return <article className="card stack annotation">
    <blockquote className={`quote-${activeColor}`}>{annotation.anchor.exact}</blockquote>
    <textarea
      ref={textareaRef}
      aria-label="批注内容"
      rows={2}
      maxLength={8000}
      placeholder="添加批注…"
      value={comment}
      onChange={event => edits.edit(annotation.id, event.target.value)}
      onBlur={() => { if (dirty) update({ comment }); }}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && dirty && !busy) {
          event.preventDefault();
          update({ comment });
        }
      }}
    />
    <div className="card-footer">
      <div className="swatches" role="group" aria-label="切换高亮颜色">
        {HIGHLIGHT_COLORS.map(color => (
          <button
            key={color}
            type="button"
            className={`swatch swatch-${color}`}
            aria-label={COLOR_NAMES[color]}
            aria-pressed={activeColor === color}
            disabled={busy}
            onClick={() => update({ color })}
          />
        ))}
      </div>
      <div className="actions">
        <button type="button" className="tool-btn" disabled={busy} onClick={() => insertNote(comment)}>
          <ListPlus size={13} /> 插入笔记
        </button>
        {canAsk && (
          <button type="button" className="icon-btn xs" disabled={busy} title="围绕此段问 AI" aria-label="围绕此段问 AI" onClick={onAsk}>
            <Sparkles size={13} strokeWidth={1.8} />
          </button>
        )}
        {canLocate && (
          <button type="button" className="icon-btn xs" disabled={busy} title="定位原文" aria-label="定位原文" onClick={locate}>
            <MapPin size={13} strokeWidth={1.8} />
          </button>
        )}
        <button type="button" className="icon-btn xs danger" disabled={busy} title="删除高亮" aria-label="删除高亮" onClick={remove}>
          <Trash2 size={13} strokeWidth={1.8} />
        </button>
        {dirty && (
          <button type="button" className="tool-btn" disabled={busy} onClick={() => update({ comment })}>
            保存
          </button>
        )}
      </div>
    </div>
  </article>;
});

const ChatTurnCard = memo(function ChatTurnCard({
  turn, token, savedCount, busy, temporary, canInsert, canRegenerate, onCite, onSave, onInsert, onRegenerate, onSwitchRevision, onDelete,
}: {
  turn: Turn;
  token: string;
  savedCount: number;
  busy: boolean;
  canInsert: boolean;
  canRegenerate: boolean;
  onCite: (item: Citation) => void;
  temporary: boolean;
  onSave: (turn: Turn, text: string) => Promise<boolean>;
  onInsert: (text: string) => void;
  onRegenerate: (turn: Turn, presentation?: Question['presentation']) => void;
  onSwitchRevision: (turnId: string, index: number) => void;
  onDelete: (turnId: string) => void;
}) {
  const answerRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [showRefs, setShowRefs] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const recoverScene = useMemo(() => canRecoverChatScene(turn.question, turn.answer), [turn.question, turn.answer]);
  const versions = turn.revisions?.length ?? 0;
  const activeVersion = turn.activeRevision ?? versions - 1;

  const selectedAnswerText = () => {
    const sel = window.getSelection();
    if (!sel?.anchorNode || !sel.focusNode || !answerRef.current) return '';
    if (!answerRef.current.contains(sel.anchorNode) || !answerRef.current.contains(sel.focusNode)) return '';
    return sel.toString().trim();
  };

  return <article className="chat-turn">
    <div className="chat-user-row">
      <div className="chat-user-stack">
        <QuestionSelection selection={turn.selection} renderImage={asset => <PanelAssetImage asset={asset} token={token} alt="提问图片"/>}/>
        <ChatPassage className="chat-user-bubble" turn={turn} part="question">{turn.question}</ChatPassage>
      </div>
    </div>

    <div className="chat-ai-row">
      <div className="chat-ai-body">
        <ReplyDuration ms={turn.durationMs}/>
        {turn.thinking?.trim() && (
          <details className="chat-thinking">
            <summary>处理过程</summary>
            <div className="chat-thinking-body">{turn.thinking}</div>
          </details>
        )}
        {canRegenerate && recoverScene && <ChatRecoveryAction busy={busy} onClick={() => onRegenerate(turn, 'scene')} />}
        <div ref={answerRef}>
          <ChatPassage turn={turn} part="answer">
            <MarkdownText text={turn.answer} citations={turn.citations} token={token} onCite={onCite} figures />
          </ChatPassage>
        </div>

        <div className="chat-ai-toolbar">
          {canInsert && (
            <button
              type="button"
              className="chat-action-btn"
              disabled={busy}
              onMouseDown={event => event.preventDefault()}
              title="加入笔记（可先划选片段）"
              onClick={() => onInsert(selectedAnswerText() || turn.answer)}
            >
              <ListPlus size={12} /> 加入笔记
            </button>
          )}
          <button
            type="button"
            className="chat-action-btn"
            onClick={() => {
              void navigator.clipboard?.writeText(turn.answer).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }).catch(() => {});
            }}
          >
            {copied ? <><Check size={12} /> 已复制</> : <><Copy size={12} /> 复制</>}
          </button>
          {canRegenerate && !recoverScene && (
            <button
              type="button"
              className="chat-action-btn"
              disabled={busy}
              title="重新回答"
              onClick={() => onRegenerate(turn)}
            >
              <RefreshCw size={12} /> 重答
            </button>
          )}
          {!temporary && <button
            type="button"
            className={`chat-action-btn${savedCount > 0 || justSaved ? ' is-saved' : ''}`}
            disabled={busy}
            onMouseDown={event => event.preventDefault()}
            title="收藏整条回答或划选片段"
            onClick={() => {
              void onSave(turn, selectedAnswerText() || turn.answer).then(saved => {
                if (!saved) return;
                setJustSaved(true);
                window.setTimeout(() => setJustSaved(false), 1500);
              });
            }}
          >
            <Bookmark size={12} fill={savedCount > 0 || justSaved ? 'currentColor' : 'none'} />
            {justSaved ? '已收藏' : savedCount > 0 ? `已藏 ${savedCount}` : '收藏'}
          </button>}
          {turn.citations.length > 0 && (
            <button type="button" className="chat-action-btn" onClick={() => setShowRefs(v => !v)}>
              {showRefs ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              引自 ({turn.citations.length})
            </button>
          )}
          {confirmDel ? (
            <>
              <button
                type="button"
                className="chat-action-btn danger"
                disabled={busy}
                onClick={() => { setConfirmDel(false); onDelete(turn.id); }}
              >
                确认删除
              </button>
              <button type="button" className="chat-action-btn" onClick={() => setConfirmDel(false)}>取消</button>
            </>
          ) : (
            <button
              type="button"
              className="chat-action-btn danger"
              disabled={busy}
              title="删除此轮对话"
              aria-label="删除此轮对话"
              onClick={() => setConfirmDel(true)}
            >
              <Trash2 size={12} />
            </button>
          )}
          {versions > 1 && <div className="turn-revision-control" role="group" aria-label="切换回答版本">
            <button type="button" className="chat-action-btn" disabled={busy || activeVersion <= 0}
              aria-label="上一次回答" onClick={() => onSwitchRevision(turn.id, activeVersion - 1)}><ChevronLeft size={12} /></button>
            <span>{activeVersion + 1} / {versions}</span>
            <button type="button" className="chat-action-btn" disabled={busy || activeVersion >= versions - 1}
              aria-label="下一次回答" onClick={() => onSwitchRevision(turn.id, activeVersion + 1)}><ChevronRight size={12} /></button>
          </div>}
        </div>

        {showRefs && turn.citations.length > 0 && (
          <div className="chat-refs-list">
            {turn.citations.map(c => (
              <div key={c.id} className="chat-ref-item">
                <div className="chat-ref-head">
                  <button type="button" className={`reference${c.id.startsWith('W') ? ' web-ref' : ''}`} onClick={() => onCite(c)}>{c.id}</button>
                  <span className="muted">{LABELS[c.kind]}</span>
                </div>
                <button type="button" className="chat-action-btn" onClick={() => onCite(c)}>查看</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  </article>;
});

const LazyPanelMath = lazy(() => import('./PanelMath.tsx'));

function MathSpan({ expr, display }: { expr: string; display: boolean }) {
  const fallback = display
    ? <div className="math-block"><code>{expr}</code></div>
    : <code className="math-inline">{expr}</code>;
  return <Suspense fallback={fallback}><LazyPanelMath expr={expr} display={display} /></Suspense>;
}

const panelAssetCache = new Map<string, Blob>();

function PanelAssetImage({ asset, token, alt }: { asset: string; token?: string; alt?: string }) {
  const inline = useContext(PanelImages)?.get(asset);
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (inline) { setSrc(inline); return; }
    setSrc('');
    if (!token) { setFailed(true); return; }
    const cached = panelAssetCache.get(asset);
    if (cached) {
      const url = URL.createObjectURL(cached);
      setSrc(url);
      return () => URL.revokeObjectURL(url);
    }
    const controller = new AbortController();
    let active = true;
    let objUrl = '';
    fetch(`${HUB_URL}/v1/assets/${asset}`, {
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(res => {
        if (!res.ok) throw new Error(String(res.status));
        return res.blob();
      })
      .then(blob => {
        if (!active) return;
        panelAssetCache.set(asset, blob);
        while (panelAssetCache.size > 48) {
          const oldest = panelAssetCache.keys().next().value;
          if (oldest) panelAssetCache.delete(oldest);
        }
        objUrl = URL.createObjectURL(blob);
        setSrc(objUrl);
      })
      .catch(() => { if (active && !controller.signal.aborted) setFailed(true); });
    return () => {
      active = false;
      controller.abort();
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [asset, token, inline]);

  if (failed) return <span className="muted">[{alt || '图片加载失败'}]</span>;
  if (!src) return <span className="muted">加载图片中…</span>;
  return <img className="asset-thumb" src={src} alt={alt || '笔记图片'} onError={() => setFailed(true)} />;
}

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-block">
      <button
        type="button"
        className="code-copy-btn"
        onClick={() => {
          void navigator.clipboard?.writeText(code).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }).catch(() => {});
        }}
      >
        {copied ? '已复制' : '复制'}
      </button>
      <pre>{code}</pre>
    </div>
  );
}

function renderInline(line: string, citations: Citation[], onCite: (item: Citation) => void, token?: string): ReactNode[] {
  return line.split(/(\$\$[^$\n]+?\$\$|\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)\$|!\[[^\]]*\]\([^)]+\)|\[[EW]\d+\]|`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g).map((part, index) => {
    if (!part) return null;
    if (part.startsWith('$$') && part.endsWith('$$') && part.length > 4) {
      return <MathSpan key={index} expr={part.slice(2, -2)} display />;
    }
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
      return <MathSpan key={index} expr={part.slice(1, -1)} display={false} />;
    }
    const imgMatch = part.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (imgMatch) {
      const assetMatch = imgMatch[2]!.replace(/ "(?:width=\d{1,3}%)?(?: ?align=(?:left|center|right))?"$/, '').match(/^assets\/([a-f0-9]{64}\.(?:png|jpe?g|webp))$/i);
      if (assetMatch) return <PanelAssetImage key={index} asset={assetMatch[1]!} token={token} alt={imgMatch[1]} />;
      return <span key={index} className="muted">[{imgMatch[1] || '图片'}]</span>;
    }
    if (/^\[[EW]\d+\]$/.test(part)) {
      const citation = citations.find(item => `[${item.id}]` === part);
      return citation ? (
        <button key={index} type="button" className={`reference${citation.id.startsWith('W') ? ' web-ref' : ''}`} onClick={() => onCite(citation)} aria-label={`查看引用 ${citation.id}`}>
          {citation.id}
        </button>
      ) : part;
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={index}>{part.slice(1, -1)}</em>;
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    return part;
  });
}

const liveCitations: Citation[] = [];
const pausedSubscription = () => () => {};

// Preserve the row height and the reader's scroll position while another tab is active.
const PanelLiveReply = memo(function PanelLiveReply({ active, preview, streaming, pendingQuestion, pendingSelection, askStatus, token, onCite }: {
  active: boolean; preview: ChatPreview; streaming: boolean; pendingQuestion: string; pendingSelection?: Anchor;
  askStatus: string; token: string; onCite: (item: Citation) => void;
}) {
  const { text: partial, thinking: partialThinking } = useSyncExternalStore(active ? preview.subscribe : pausedSubscription, preview.getSnapshot);
  if (!streaming && !partial && !partialThinking) return null;
  return <div className="chat-turn">
    {pendingQuestion && (
      <div className="chat-user-row">
        <div className="chat-user-stack">
          <QuestionSelection selection={pendingSelection} renderImage={asset => <PanelAssetImage asset={asset} token={token} alt="提问图片"/>}/>
          <div className="chat-user-bubble">{pendingQuestion}</div>
        </div>
      </div>
    )}
    <div className="chat-ai-row">
      {askStatus && (
        <div className="chat-live-status" role="status">
          <span className="ai-live-dot" aria-hidden="true" />
          <span className="ai-shimmer-text">{askStatus}<WaitTime locale="zh"/></span>
        </div>
      )}
      {partialThinking && (
        <details className="chat-thinking" open={!partial}>
          <summary>处理过程</summary>
          <div className="chat-thinking-body">{partialThinking}</div>
        </details>
      )}
      {partial && <MarkdownText text={partial} citations={liveCitations} token={token} onCite={onCite} figures streaming />}
    </div>
  </div>;
});

const MarkdownText = memo(function MarkdownText({ text, citations, token, onCite, figures = false, streaming = false }: {
  text: string;
  citations: Citation[];
  token?: string;
  onCite: (item: Citation) => void;
  figures?: boolean;
  streaming?: boolean;
}) {
  const onCiteRef = useRef(onCite);
  onCiteRef.current = onCite;

  const blocks = useMemo(() => {
    const cite = (c: Citation) => onCiteRef.current(c);
    const prose = (value: string) => renderPanelMarkdown(value, citations, cite, token);
    return figures ? renderAnswerFigures(text, prose, value => renderInline(normalizeMathDelimiters(value), citations, cite, token), false, streaming) : prose(text);
  }, [text, citations, token, figures, streaming]);

  return <div className="markdown">{blocks}</div>;
});

function renderPanelMarkdown(text: string, citations: Citation[], cite: (item: Citation) => void, token?: string) {
    const out: ReactNode[] = [];
    const normalized = normalizeMathDelimiters(text);
    const parts = normalized.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g);
    const isTableSep = (row: string) => row.includes('|') && /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(row.trim());
    parts.forEach((segment, segIdx) => {
      if ((segment.startsWith('```') && segment.endsWith('```')) || (segment.startsWith('~~~') && segment.endsWith('~~~'))) {
        const fence = segment.slice(0, 3);
        const code = segment.replace(new RegExp(`^${fence}[^\\n]*\\n?`), '').replace(new RegExp(`\\n?${fence}$`), '');
        const language = segment.slice(3).split(/\s|`|~/)[0] ?? '';
        const comparison = parseChatComparison(language, code);
        if (comparison) { out.push(<ChatComparisonView key={segIdx} comparison={comparison} inline={value => renderInline(value, citations, cite, token)} />); return; }
        const flow = parseChatFlow(language, code);
        if (flow) { out.push(<ChatFlowView key={segIdx} stages={flow} code={code} inline={value => renderInline(value, citations, cite, token)} />); return; }
        out.push(<CodeBlock key={`c-${segIdx}`} code={code} />);
        return;
      }
      const lines = segment.split(/\r?\n/);
      let listItems: ReactNode[] = [];
      let ordered = false;
      const flushList = (key: string) => {
        if (!listItems.length) return;
        out.push(ordered ? <ol key={key}>{listItems}</ol> : <ul key={key}>{listItems}</ul>);
        listItems = [];
      };
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx]!;
        const key = `${segIdx}-${lineIdx}`;
        const trimmed = line.trim();
        if (!trimmed) { flushList(`list-${key}`); continue; }
        if (/^[-*_]{3,}$/.test(trimmed)) { flushList(`list-${key}`); out.push(<hr key={key} />); continue; }

        // Display math block $$ ... $$
        if (trimmed.startsWith('$$')) {
          flushList(`list-${key}`);
          if (trimmed.length > 4 && trimmed.endsWith('$$')) {
            out.push(<MathSpan key={`math-${key}`} expr={trimmed.slice(2, -2)} display />);
            continue;
          }
          const mathLines: string[] = [trimmed.slice(2)];
          let closed = false;
          let end = lineIdx;
          while (end + 1 < lines.length) {
            const cur = lines[++end]!;
            const closeIdx = cur.indexOf('$$');
            if (closeIdx >= 0) {
              mathLines.push(cur.slice(0, closeIdx));
              closed = true;
              break;
            }
            mathLines.push(cur);
          }
          const expr = mathLines.join('\n').trim();
          if (closed && expr) {
            lineIdx=end;
            out.push(<MathSpan key={`math-${key}`} expr={expr} display />);
            continue;
          }
        }

        // GFM Table
        if (trimmed.includes('|') && lineIdx + 1 < lines.length && isTableSep(lines[lineIdx + 1]!)) {
          flushList(`list-${key}`);
          const headers = splitMarkdownTableRow(line);
          lineIdx += 2;
          const rows: string[][] = [];
          while (lineIdx < lines.length && lines[lineIdx]!.trim().includes('|') && lines[lineIdx]!.trim()) {
            rows.push(splitMarkdownTableRow(lines[lineIdx]!));
            lineIdx++;
          }
          lineIdx--;
          out.push(
            <div key={`tbl-${key}`} className="md-table-wrap">
              <table className="md-table">
                <thead>
                  <tr>{headers.map((h, i) => <th key={i}>{renderInline(h, citations, cite, token)}</th>)}</tr>
                </thead>
                <tbody>
                  {rows.map((row, rIdx) => (
                    <tr key={rIdx}>{headers.map((_, cIdx) => <td key={cIdx}>{renderInline(row[cIdx] ?? '', citations, cite, token)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>,
          );
          continue;
        }

        const ulMatch = trimmed.match(/^[-*+]\s+(.+)$/);
        const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
        if (ulMatch || olMatch) {
          const indentSpaces = (line.match(/^(\s*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
          const depth = Math.min(2, Math.floor(indentSpaces / 2));
          const depthClass = depth > 0 ? `md-nested-${depth}` : '';
          const isOl = Boolean(olMatch);
          if (depth === 0 && listItems.length && ordered !== isOl) flushList(`list-sw-${key}`);
          if (depth === 0) ordered = isOl;
          const body = (ulMatch ?? olMatch)![1]!;
          const task = body.match(/^\[( |x|X)\]\s+(.*)$/);
          if (task) {
            const checked = task[1]!.toLowerCase() === 'x';
            listItems.push(
              <li key={key} className={`md-task${depthClass ? ` ${depthClass}` : ''}`}>
                <input type="checkbox" readOnly checked={checked} aria-label={checked ? '已完成' : '未完成'} />
                <span>{renderInline(task[2]!, citations, cite, token)}</span>
              </li>,
            );
          } else {
            listItems.push(<li key={key} className={depthClass || undefined}>{renderInline(body, citations, cite, token)}</li>);
          }
          continue;
        }
        flushList(`list-${key}`);
        const headMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
        if (headMatch) {
          const level = headMatch[1]!.length;
          const content = renderInline(headMatch[2]!, citations, cite, token);
          if (level === 1) out.push(<h1 key={key}>{content}</h1>);
          else if (level === 2) out.push(<h2 key={key}>{content}</h2>);
          else if (level === 3) out.push(<h3 key={key}>{content}</h3>);
          else if (level === 4) out.push(<h4 key={key}>{content}</h4>);
          else if (level === 5) out.push(<h5 key={key}>{content}</h5>);
          else out.push(<h6 key={key}>{content}</h6>);
          continue;
        }
        if (trimmed.startsWith('> ')) {
          const quote: string[] = [];
          while (lineIdx < lines.length && lines[lineIdx]!.trim().startsWith('> ')) {
            quote.push(lines[lineIdx]!.trim().slice(2));
            lineIdx++;
          }
          lineIdx--;
          out.push(<blockquote key={key}>{renderInline(quote.join(' '), citations, cite, token)}</blockquote>);
          continue;
        }
        out.push(<p key={key}>{renderInline(line, citations, cite, token)}</p>);
      }
      flushList(`list-end-${segIdx}`);
    });
    return out;
}

async function mountPanel() {
  if (window.top !== window) {
    if (!IS_FLOATING || BOUND_TAB_ID === undefined || !location.hash) return;
    const valid=await browser.runtime.sendMessage({type:'panel:authorize',tabId:BOUND_TAB_ID,ticket:location.hash.slice(1)});
    if (valid!==true) return;
    history.replaceState(null,'',location.pathname+location.search);
  } else if (IS_FLOATING || BOUND_TAB_ID!==undefined) return;
  createRoot(document.getElementById('root')!).render(<Panel />);
}
void mountPanel().catch(()=>{});
