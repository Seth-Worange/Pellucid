import { CollectionResearchIcon } from '../../../shared/action-icons.ts';
import { ReplyDuration } from '../../../shared/TurnContext.tsx';
import { StreamingReplyBody, ThinkingBlock } from './LiveReply.tsx';
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { BookOpen, FilePenLine, Folder, Info, X } from 'lucide-react';
import { isStandaloneNote, type Citation, type HubStatus, type Reading, type SourceSummary } from '../../../shared/protocol.ts';
import { researchLimit } from '../../../shared/collection-research.ts';
import { sourceCollections, within } from '../../../shared/collections.ts';
import { useChatScroll } from '../../../shared/use-chat-scroll.ts';
import { ChatComposer } from './ChatComposer.tsx';
import { ChatCopyButton, ChatStage, ChatWelcome } from './ChatStage.tsx';
import { StepTurn } from '../../../shared/step-disclosure.tsx';
import { useChatModel } from './useChatModel.ts';
import { useCollectionResearch, type ResearchResult } from './useCollectionResearch.ts';
import { ResearchSources } from './ResearchSources.tsx';
import { L, type Locale } from './i18n.ts';
import { RichText } from './MarkdownView.tsx';
import './collection-research.css';

type Props = {
  collectionId: string; path: string; items: SourceSummary[]; locale: Locale; token: string; status: HubStatus;
  close: () => void; configure: () => void; settingsOpen: boolean; onStatusChange: (status: HubStatus) => void;
  open: (id: string, note: boolean, reading?: Reading, reveal?: {citation: Citation}) => void;
};

export default function CollectionResearch({
  collectionId, path, items, locale, token, status, close, configure, settingsOpen, onStatusChange, open,
}: Props) {
  const tr = (zh: string, en: string) => L(locale, zh, en);
  const sources = useMemo(() => items.filter(row =>
    !row.zoteroLocal && sourceCollections(row).some(p => within(p, path))), [items, path]);
  const [selected, setSelected] = useState(() => new Set(sources.length <= researchLimit ? sources.map(s => s.id) : []));
  const ids = useMemo(() => sources.filter(s => selected.has(s.id)).map(s => s.id), [sources, selected]);
  const models = useChatModel(status, token, onStatusChange);
  const research = useCollectionResearch({token, collectionId, path, locale}, ids, models);
  const { question, setQuestion, turns, pending, error, preview, streamStatus, running, saving, busy, canAsk, clearError } = research;
  const [citation, setCitation] = useState<Citation>();
  const excerpt = citation && turns.some(turn => turn.citations.includes(citation)) ? citation : undefined;
  const inspect = useCallback((c: Citation) => setCitation(old => old === c ? undefined : c), []);
  const changeSelection = useCallback((next: Set<string>) => {
    setSelected(next);
    setCitation(undefined);
    clearError();
  }, [clearError]);
  const [hidden, setHidden] = useState(false);
  const visible = !hidden && !settingsOpen;
  const dialog = useRef<HTMLDialogElement>(null);
  const scroll = useChatScroll(visible);
  useLayoutEffect(() => {
    const element = dialog.current!;
    if (visible) element.showModal();
    return () => element.close();
  }, [visible]);

  function send(text?: string) {
    setCitation(undefined);
    scroll.follow();
    void research.submit(text);
  }
  async function save(turn: ResearchResult) {
    const reading = await research.save(turn);
    if (reading) { setHidden(true); open(reading.source.id, true, reading); }
  }

  const title = tr('合集研究', 'Collection research');
  const closeLabel = tr('关闭', 'Close');
  const modelHint = tr('模型会收到所选资料的摘录和最近两轮问答。', 'The model receives selected excerpts and up to two recent exchanges.');
  const prompts = [
    tr('这些资料的核心观点是什么？', 'What are the key points?'),
    ids.length > 1 ? tr('用表格对比研究方法和结论', 'Compare methods and findings in a table')
      : tr('有哪些证据支持这些结论？', 'What evidence supports these findings?'),
    tr('按主题整理一份综述', 'Write a review organized by theme'),
  ];
  return <>
    {hidden && !settingsOpen && <button className="research-return primary" onClick={() => setHidden(false)}>
      <CollectionResearchIcon size={16} strokeWidth={1.85} />{tr('返回合集研究', 'Back to research')}</button>}
    <dialog ref={dialog} className="chat-catalog collection-picker research" data-liquid-glass="modal" aria-labelledby="research-title"
      onCancel={e => { e.preventDefault(); if (!saving) close(); }}>
      <header className="chat-catalog-header">
        <div className="collection-picker-heading"><h2 id="research-title">{title}</h2>
          <span className="collection-picker-destination"><Folder size={14}/><span title={path}>{path}</span></span>
          <span className="research-info" title={modelHint} aria-label={modelHint} tabIndex={0} role="img"><Info size={14}/></span>
        </div>
        <button aria-label={closeLabel} className="icon-btn sm" onClick={close} disabled={saving}><X size={16}/></button>
      </header>
      <div className="research-grid">
        <ResearchSources sources={sources} ids={ids} locale={locale} disabled={busy} onChange={changeSelection}/>
        <section className="chat-shell research-work" aria-label={title}>
          <ChatStage locale={locale} scroll={scroll} turns={turns} pending={pending}>
            {!running && (!turns.length || !status.aiEnabled) && (
              <ChatWelcome locale={locale} aiEnabled={status.aiEnabled} onOpenModelSettings={configure}
                prompts={prompts} busy={!canAsk} triggerSend={send}/>
            )}
            {turns.map(turn => <div key={turn.id} className="chat-turn">
              <QuestionBubble locale={locale} text={turn.question}/>
              <div className="chat-ai-row"><div className="chat-ai-body">
                <StepTurn.Provider value={turn.id}>
                  <ResearchAnswer turn={turn} locale={locale} inspect={inspect} sources={sources}
                    excerpt={excerpt && turn.citations.includes(excerpt) ? excerpt : undefined}/>
                </StepTurn.Provider>
                <div className="chat-ai-toolbar">
                  <ChatCopyButton text={turn.answer} locale={locale}/>
                  <button type="button" className="chat-action-btn" disabled={busy} onClick={() => void save(turn)}>
                    <FilePenLine size={13}/>{tr('保存为笔记', 'Save as note')}
                  </button>
                </div>
              </div></div>
            </div>)}
            {pending && <div className="chat-turn">
              <QuestionBubble locale={locale} text={pending.question}/>
              <div className="chat-ai-row">
                <StreamingReplyBody active={visible} locale={locale} preview={preview} streamStatus={streamStatus}/>
              </div>
            </div>}
          </ChatStage>
          {excerpt && <div className="research-excerpt">
            <button className="tool-btn" title={tr('定位到原文', 'Show in source')+' · '+excerpt.title} onClick={() => {
              const item = sources.find(s => s.id === excerpt.sourceId);
              if (item) { setHidden(true); open(item.id, isStandaloneNote(item), undefined, {citation: excerpt}); }
            }}><BookOpen size={14}/><span>{excerpt.id} · {excerpt.title}</span></button>
            <button className="icon-btn sm" aria-label={closeLabel} onClick={() => setCitation(undefined)}><X size={14}/></button>
            <p>{excerpt.text}</p>
          </div>}
          {error && <span className="error" role="alert">{error}</span>}
          {status.aiEnabled && <div className="chat-composer-wrap">
            <ChatComposer locale={locale} models={models} active={visible} busy={busy} streaming={running}
              question={question} setQuestion={setQuestion} maxLength={4000} canSendInput={canAsk && !!question.trim()}
              triggerSend={send} onStopStream={research.stop} onOpenModelSettings={configure}
              placeholder={!ids.length ? tr('请先选择资料', 'Select items first') : turns.length
                ? tr('继续提问…', 'Ask a follow-up…') : tr('向所选资料提问…', 'Ask about selected items…')}/>
          </div>}
        </section>
      </div>
    </dialog>
  </>;
}

function QuestionBubble({text, locale}: {text: string; locale: Locale}) {
  return <div className="chat-user-row"><div className="chat-user-stack">
    <div className="chat-user-bubble">{text}</div>
    <div className="chat-user-toolbar"><ChatCopyButton text={text} locale={locale}/></div>
  </div></div>;
}

const ResearchAnswer = memo(function ResearchAnswer({turn, locale, sources, excerpt, inspect}: {
  turn: ResearchResult; locale: Locale; sources: SourceSummary[]; excerpt?: Citation; inspect: (c: Citation) => void;
}) {
  return <>
    <ReplyDuration ms={turn.durationMs} english={locale==='en'}/>
    {turn.thinking && <ThinkingBlock locale={locale} text={turn.thinking}/>}
    <RichText text={turn.answer} citations={turn.citations} locale={locale} onCite={inspect}/>
    {!!turn.skipped.length && <p className="muted">{L(locale, '无可用正文，已跳过', 'Skipped without text')} · {
      sources.filter(s => turn.skipped.includes(s.id)).map(s => s.title).join('、')}</p>}
    <details className="research-refs">
      <summary>{L(locale, '来源摘录', 'Source excerpts')} · {turn.citations.length}</summary>
      <div>{turn.citations.map(c => <button key={c.id} className="tool-btn" aria-pressed={excerpt === c}
        title={c.title} onClick={() => inspect(c)}>{c.id} · {c.title?.slice(0,20)}{c.anchor?.page ? ' · p. '+c.anchor.page : ''}</button>)}</div>
    </details>
  </>;
});
