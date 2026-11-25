import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowUpRight, BookOpen, Bookmark, FileText, Highlighter, MessageCircle, RefreshCw, Settings2 } from 'lucide-react';
import { browser } from 'wxt/browser';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { sourceUrl } from '../../../../shared/protocol.ts';
import type {
  Anchor, Annotation, AnswerEvent, Capture, Citation, ContextPreview, Question, ReaderRequest, Reading, RequestResult, Turn,
} from '../../../../shared/protocol.ts';
import { api, errorMessage, request, storedToken, unwrap } from '../../lib/api';
import './panel.css';

type ActivePage = { id: number; url: string };
type Section = 'annotations' | 'questions' | 'note';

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

function Panel() {
  const [token, setToken] = useState('');
  const [input, setInput] = useState('');
  const [ready, setReady] = useState(false);
  const [connected, setConnected] = useState(false);
  const [ai, setAI] = useState(false);
  const [settings, setSettings] = useState(false);
  const [error, setError] = useState('');
  const [page, setPage] = useState<ActivePage | null>(null);
  const tabRead = useRef(0);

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
      setSettings(false);
      void readTab();
    } catch (failure) {
      setError(errorMessage(failure));
      setConnected(false);
    }
  }

  useEffect(() => {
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

  return <>
    <header className="masthead">
      <div className="brand"><BookOpen size={19} strokeWidth={1.8} aria-hidden /> Pellucid</div>
      <button className="connection" onClick={() => setSettings(value => !value)} aria-label="本地服务设置" aria-expanded={settings}>
        <span className={connected ? 'dot online' : 'dot'} />{connected ? '本地已连接' : '本地未连接'}<Settings2 size={14} aria-hidden />
      </button>
    </header>
    <main>
      {!ready ? <p className="muted">正在连接本地服务…</p> : null}
      {ready && (!connected || settings) ? <section className="surface setup">
        <h1>连接本地服务</h1>
        <p>在项目根目录运行 <code>node --env-file-if-exists=.env apps/hub/main.ts</code>，将终端提示的 <code>pairing-token</code> 文件内容粘贴到下方。</p>
        <form onSubmit={pair}>
          <label htmlFor="token">配对令牌</label>
          <input id="token" type="password" autoComplete="off" value={input} onChange={event => setInput(event.target.value)} />
          <button className="primary" disabled={!input.trim()}>连接</button>
        </form>
        {error && <p role="alert" className="error">{error}</p>}
      </section> : null}
      {connected && !settings && (page ? <ReadingPanel key={`${page.id}:${page.url}`} page={page} token={token} ai={ai} /> :
        <section className="surface setup"><h1>在当前网页启用划词</h1>
          <p>切到一篇普通网页，点击 Chrome 工具栏上的 Pellucid 图标，再在这里选择「在此网站启用」。</p>
          <button onClick={() => void readTab()}><RefreshCw size={15} /> 重新识别当前网页</button>
        </section>)}
    </main>
  </>;
}

function ReadingPanel({ page, token, ai }: { page: ActivePage; token: string; ai: boolean }) {
  const [reading, setReading] = useState<Reading | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [section, setSection] = useState<Section>('annotations');
  const [selection, setSelection] = useState<Anchor>();
  const [question, setQuestion] = useState('');
  const [preview, setPreview] = useState<{ input: Question; context: ContextPreview }>();
  const [partial, setPartial] = useState('');
  const [draft, setDraft] = useState<string>();
  const [archive, setArchive] = useState<string>();
  const [evidence, setEvidence] = useState<Citation>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const pendingAnswer = useRef<AbortController | null>(null);
  const latestLoad = useRef(0);
  const selectionKey = `selection:${page.id}`;
  const path = `/v1/sources/${reading?.source.id}`;

  const load = useCallback(async () => {
    const loadId = ++latestLoad.current;
    void reader<boolean>(page.id, { type: 'reader:status' }).then(value => setEnabled(value), () => setEnabled(false));
    await browser.runtime.sendMessage({ type: 'panel:sync' }).then(result => unwrap(result as RequestResult<unknown>));
    const value = await api<{ reading: Reading | null }>(`/v1/page?url=${encodeURIComponent(page.url)}`, token);
    if (loadId === latestLoad.current) setReading(value.reading);
  }, [page.id, page.url, token]);

  useEffect(() => {
    function refresh() { void load().catch(failure => setError(errorMessage(failure))); }
    function acceptSelection(value: { url: string; anchor: Anchor } | undefined) {
      if (value?.url === page.url) {
        setSelection(value.anchor);
        setPreview(undefined);
        setSection('questions');
      } else setSelection(undefined);
    }
    const changed: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area === 'session' && changes[selectionKey]) acceptSelection(changes[selectionKey].newValue as Parameters<typeof acceptSelection>[0]);
      if (area === 'session' && changes[`page:${page.id}`]) refresh();
    };
    browser.storage.onChanged.addListener(changed);
    void browser.storage.session.get(selectionKey).then(value => acceptSelection(value[selectionKey] as Parameters<typeof acceptSelection>[0]));
    refresh();
    return () => {
      browser.storage.onChanged.removeListener(changed);
      pendingAnswer.current?.abort();
    };
  }, [load, page.id, page.url, selectionKey]);

  async function perform(action: () => Promise<unknown>) {
    setError('');
    setNotice('');
    setBusy(true);
    try { await action(); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }

  function openArchive(versionId?: string) {
    void perform(async () => {
      const suffix = versionId ? `?version=${encodeURIComponent(versionId)}` : '';
      setArchive((await api<{ markdown: string }>(`${path}/archive${suffix}`, token)).markdown);
    });
  }

  function locate(anchor: Anchor) {
    void perform(async () => {
      if (!await reader<boolean>(page.id, { type: 'reader:locate', anchor }).catch(() => false)) {
        setNotice('原页未找到唯一匹配，可查看引用摘录或归档。');
      }
    });
  }

  function previewQuestion(event: FormEvent) {
    event.preventDefault();
    const input = { id: crypto.randomUUID(), question: question.trim(), selection };
    void perform(async () => {
      setPreview({ input, context: await api<ContextPreview>(`${path}/context`, token, input) });
    });
  }

  function ask() {
    if (!preview) return;
    void perform(async () => {
      const controller = new AbortController();
      pendingAnswer.current = controller;
      let finished = false;
      try {
        const response = await request(`${path}/ask`, token, {
          method: 'POST', signal: controller.signal, body: JSON.stringify({ ...preview.input, contextHash: preview.context.hash }),
        });
        if (!response.body) throw new Error('模型响应无法读取');
        const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
        const events = stream.getReader();
        try {
          while (true) {
            const { value, done } = await events.read();
            if (done) break;
            const event = JSON.parse(value.data) as AnswerEvent;
            if (event.type === 'error') throw new Error(event.message);
            if (event.type === 'delta') setPartial(text => text + event.text);
            if (event.type === 'done') {
              setReading(current => current && { ...current, turns: [...current.turns.filter(turn => turn.id !== event.turn.id), event.turn] });
              finished = true;
            }
          }
        } finally {
          await events.cancel().catch(() => {});
        }
        if (!finished) throw new Error('连接中断，请重试发送');
        setPreview(undefined);
        setQuestion('');
        await browser.storage.session.remove(selectionKey);
      } catch (failure) {
        if (!controller.signal.aborted) throw failure;
      } finally {
        pendingAnswer.current = null;
        setPartial('');
      }
    });
  }

  function saveInsight(turn: Turn, text: string) {
    void perform(async () => {
      setReading((await api<{ reading: Reading }>(`${path}/insights`, token, { turnId: turn.id, text })).reading);
      setNotice('已保存到笔记选摘');
    });
  }

  const note = draft ?? reading?.note ?? '';
  const hostname = new URL(page.url).hostname;
  return <>
    <section className="source">
      <p className="domain">{hostname}</p>
      <h1>{reading?.source.title || '当前网页'}</h1>
      <div className="actions muted">
        {reading && <button onClick={() => openArchive()} disabled={busy}><FileText size={15} /> 查看归档</button>}
        <button onClick={() => void perform(async () => { await load(); if (enabled) await reader(page.id, { type: 'reader:refresh' }); })} disabled={busy} aria-label="刷新当前来源"><RefreshCw size={15} /> 刷新</button>
      </div>
    </section>

    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice}</p>}
    {!enabled && <section className="surface setup"><h2>启用原页划词</h2><p>仅为 {hostname} 授权。重新打开此网站时会自动恢复高亮。</p>
      <button className="primary" disabled={busy} onClick={() => void perform(async () => { await enableReader(page); setEnabled(true); })}>在此网站启用</button>
    </section>}

    {!reading && enabled && <section className="surface setup"><Highlighter size={23} aria-hidden /><h2>选中文字开始精读</h2><p>点击网页上的「高亮」或「问 AI」。首次操作会把正文归档到本机。</p>
      <button disabled={busy} onClick={() => void perform(async () => {
        const capture = await reader<Capture>(page.id, { type: 'reader:capture' });
        await api('/v1/captures', token, capture);
        await load();
      })}>归档全文</button>
    </section>}

    {archive !== undefined && <section className="surface archive"><div className="section-head"><h2>归档正文</h2><button onClick={() => setArchive(undefined)}>关闭</button></div><pre>{archive}</pre></section>}

    {reading && <>
      <nav className="sections" aria-label="阅读工作台">
        <button aria-pressed={section === 'annotations'} onClick={() => setSection('annotations')}><Highlighter size={16} /> 批注 <span>{reading.annotations.length}</span></button>
        <button aria-pressed={section === 'questions'} onClick={() => setSection('questions')}><MessageCircle size={16} /> 问答</button>
        <button aria-pressed={section === 'note'} onClick={() => setSection('note')}><Bookmark size={16} /> 笔记</button>
      </nav>

      {section === 'annotations' && <section className="stack" aria-label="批注">
        {reading.annotations.length === 0 && <p className="muted">在网页中选中文字并点击「高亮」，即可在这里写批注。</p>}
        {reading.annotations.map(item => <AnnotationCard key={item.id} annotation={item} busy={busy} locate={() => locate(item.anchor)}
          save={comment => void perform(async () => {
            const value = await api<{ annotations: Annotation[] }>(`${path}/annotations/${item.id}`, token, { comment }, 'PUT');
            setReading(current => current && { ...current, annotations: value.annotations });
            setNotice('批注已保存');
          })} />)}
      </section>}

      {section === 'questions' && <section className="stack" aria-label="问答">
        {reading.turns.map(turn => <AnswerCard key={turn.id} turn={turn} busy={busy} cite={setEvidence} save={text => saveInsight(turn, text)} />)}
        {evidence && <section className="surface citation"><div className="section-head"><h2>引用 {evidence.id}</h2><button onClick={() => setEvidence(undefined)}>关闭</button></div>
          <pre>{evidence.text}</pre><div className="actions">
            {evidence.anchor && <button disabled={busy} onClick={() => locate(evidence.anchor!)}>在原页定位</button>}
            <button disabled={busy} onClick={() => openArchive(evidence.versionId)}>查看归档版本</button>
          </div>
        </section>}
        {partial && <article className="surface answer" aria-live="off"><h2>正在回答</h2><p className="preserve">{partial}</p></article>}
        {!ai ? <p className="muted">设置 <code>PELLUCID_AI_MODEL</code> 并重启本地服务，再在设置中重新连接。</p> : <form className="surface composer" onSubmit={previewQuestion}>
          {selection && <div className="selection"><blockquote>{selection.exact}</blockquote><button type="button" disabled={busy} onClick={() => {
            setSelection(undefined); setPreview(undefined); void browser.storage.session.remove(selectionKey);
          }}>清除选区</button></div>}
          <label htmlFor="question">{selection ? '针对选区提问' : '针对全文提问'}</label>
          <textarea id="question" placeholder="你想进一步理解什么？" rows={3} maxLength={4000} value={question} disabled={busy}
            onChange={event => { setQuestion(event.target.value); setPreview(undefined); }} />
          <button className="primary" disabled={busy || !question.trim()}>预览发送内容</button>
        </form>}
        {preview && <section className="surface stack preview" aria-label="发送前预览">
          <h2>发送给模型的内容</h2>
          <p className="muted">{preview.context.title} · {preview.context.citations.length} 段证据</p>
          {preview.context.citations.map(citation => <details key={citation.id}><summary>{citation.id} · {labels[citation.kind]}</summary><pre>{citation.text}</pre></details>)}
          {preview.context.history.length > 0 && <details><summary>最近 {preview.context.history.length} 轮对话摘录</summary>
            {preview.context.history.map(({ question, answer }, index) => <pre key={index}>{question}{'\n\n'}{answer}</pre>)}</details>}
          <div className="actions"><button className="primary" disabled={busy} onClick={ask}>发送给模型</button>
            <button onClick={() => busy ? pendingAnswer.current?.abort() : setPreview(undefined)}>{busy ? '停止回答' : '取消'}</button></div>
        </section>}
      </section>}

      {section === 'note' && <section className="stack" aria-label="笔记">
        {reading.insights.length > 0 && <details className="surface"><summary>精选问答 · {reading.insights.length} 条</summary>
          {reading.insights.map(item => <blockquote key={item.id}>{item.text}</blockquote>)}
        </details>}
        <div className="surface composer">
          <div className="section-head"><label htmlFor="note">研究笔记</label><button disabled={busy} onClick={() => void perform(async () => {
            setDraft(updateExcerpt(note, reading));
          })}>{note.includes(EXCERPT_START) ? '更新阅读摘记' : '插入阅读摘记'}</button></div>
          <textarea id="note" placeholder="在这里写下你的理解，或插入批注和精选问答。" rows={9} maxLength={60_000} value={note} onChange={event => setDraft(event.target.value)} />
          <div className="actions"><button disabled={busy} onClick={() => void perform(async () => {
            await api(`${path}/note`, token, { body: note }, 'PUT');
            setNotice('草稿已保存到本机');
          })}>保存草稿</button>
          <button className="primary" disabled={busy || !note.trim()} onClick={() => void perform(async () => {
            const result = await api<{ path: string }>(`${path}/export`, token, { body: note });
            setNotice(`已导出到 ${result.path}`);
          })}><ArrowUpRight size={15} /> 导出 Markdown</button></div>
        </div>
      </section>}
    </>}
  </>;
}

function AnnotationCard({ annotation, busy, save, locate }: { annotation: Annotation; busy: boolean; save: (text: string) => void; locate: () => void }) {
  const [comment, setComment] = useState(annotation.comment);
  return <article className="surface annotation">
    <blockquote>{annotation.anchor.exact}</blockquote>
    <textarea aria-label="批注内容" rows={2} maxLength={8000} placeholder="写下你的想法" value={comment} onChange={event => setComment(event.target.value)} />
    <div className="actions"><button disabled={busy} onClick={locate}>原页定位</button><button disabled={busy || comment === annotation.comment} onClick={() => save(comment)}>保存批注</button></div>
  </article>;
}

const labels = { selection: '选区原文', document: '归档正文', annotation: '我的批注' };

function AnswerCard({ turn, busy, cite, save }: { turn: Turn; busy: boolean; cite: (item: Citation) => void; save: (text: string) => void }) {
  const answer = useRef<HTMLParagraphElement>(null);
  return <article className="surface answer"><h2>{turn.question}</h2>
    <p className="preserve" ref={answer}>{turn.answer.split(/(\[E\d+\])/g).map((part, index) => {
      const citation = turn.citations.find(item => part === `[${item.id}]`);
      return citation ? <button key={index} className="reference" onClick={() => cite(citation)} aria-label={`查看引用 ${citation.id}`}>{citation.id}</button> : part;
    })}</p>
    <button disabled={busy} onMouseDown={event => event.preventDefault()} onClick={() => {
      const selected = window.getSelection();
      const part = selected?.anchorNode && selected.focusNode && answer.current?.contains(selected.anchorNode) && answer.current.contains(selected.focusNode)
        ? selected.toString().trim() : '';
      save(part || turn.answer);
    }}><Bookmark size={15} /> 收藏回答或选区</button>
  </article>;
}

const EXCERPT_START = '<!-- PELLUCID:EXCERPTS -->';
const EXCERPT_END = '<!-- PELLUCID:END-EXCERPTS -->';

function updateExcerpt(note: string, reading: Reading) {
  const blocks = [];
  if (reading.annotations.length) blocks.push('## 阅读批注', ...reading.annotations.map(item =>
    `${item.anchor.exact.split(/\r?\n/).map(line => `> ${line}`).join('\n')}${item.comment ? `\n\n${item.comment}` : ''}`));
  if (reading.insights.length) blocks.push('## 精选问答', ...reading.insights.map(item => {
    const turn = reading.turns.find(turn => turn.id === item.turnId);
    const text = turn ? `**${turn.question}**\n\n${item.text}` : item.text;
    const citations = turn?.citations.filter(citation => item.text.includes(`[${citation.id}]`));
    return citations?.length ? `${text}\n\n${citations.map(citation => `- [${citation.id}] ${labels[citation.kind]} · ${citation.text.slice(0, 180).replace(/\s+/g, ' ')}`).join('\n')}` : text;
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
