import { ChatComposer } from './ChatComposer.tsx';
import { ChatCopyButton, ChatStage, ChatWelcome } from './ChatStage.tsx';
import type { ChatModel } from './useChatModel.ts';
import { generatedAsset } from '../../../shared/note-assist.ts';
import type { ChatPreview } from '../../../shared/chat-preview.ts';
import { ChatTurnSlot, createTurnObserver } from './ChatTurnSlot.tsx';
import { canRecoverChatScene } from '../../../shared/chat-recovery.ts';
import { ChatRecoveryAction } from '../../../shared/ChatRecoveryAction.tsx';
import { useChatScroll } from '../../../shared/use-chat-scroll.ts';
import { ChatPassage } from '../../../shared/chat-passage.tsx';
import { PaneGrip, startPaneDrag } from './PaneLayout.tsx';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertCircle, ArrowUp, Bookmark, Check, ChevronDown, ChevronLeft, ChevronRight, ExternalLink,
  History, Image as ImageIcon, Layers, ListPlus, MapPin, MessageSquareDashed, PenLine, Plus, RefreshCw, RotateCcw, Trash2, X,
} from 'lucide-react';
import type {
  Anchor, CardEvidence, CardProvenance, Citation, HubStatus, Insight,
  Question, SourceKind, Turn,
} from '../../../shared/protocol.ts';
import { insightMarkdown } from '../../../shared/protocol.ts';
import { L, t, type Locale } from './i18n.ts';
import {
  looksLikeImageDrag,
  parseImageDragData,
  setInternalDragActive,
  setWebviewImageDrag,
  type DraggedImagePayload,
} from './imageUtils.ts';
import { RichText } from './MarkdownView.tsx';
import { Presence } from '../../../shared/motion.tsx';
import { AssetImage } from './AssetImage.tsx';

function formatTurnTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  if (locale !== 'en') {
    const y = date.getFullYear();
    const m = date.getMonth() + 1;
    const d = date.getDate();
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    return `${y}年${m}月${d}日 ${hh}:${mm}`;
  }
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatCompactTurnTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  if (locale !== 'en') {
    return sameYear
      ? `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`
      : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  }
  const datePart = new Intl.DateTimeFormat('en-US', {
    ...(sameYear ? {} : { year: 'numeric' }),
    month: 'short',
    day: 'numeric',
  }).format(date);
  return `${datePart}, ${hh}:${mm}`;
}

function evidenceLabel(locale: Locale, kind: Citation['kind']): string {
  const map: Record<Citation['kind'], [string, string]> = {
    selection: ['引自选区', 'Selection'],
    document: ['引自', 'Quoted from'],
    annotation: ['引自批注', 'Note'],
    insight: ['引自收录', 'Saved Q&A'],
    web: ['联网检索', 'Web Search'],
  };
  return locale === 'en' ? map[kind][1] : map[kind][0];
}

function suggestedPrompts(locale: Locale, kind: SourceKind, hasAnnotations: boolean) {
  if (kind === 'pdf') {
    return locale === 'en' ? [
      'Walk me through the method. Which results support the conclusion?',
      'Explain the key equations, variables, and derivation logic',
      hasAnnotations ? 'Connect my highlights and notes into a structured thread' : 'List the main assumptions, limitations, and potential improvements',
    ] : [
      '分步讲解这篇论文的方法，哪些实验结果支持了结论？',
      '解释文中的核心公式、变量含义与推导逻辑',
      hasAnnotations ? '结合我已标注的重点，串联出关键脉络' : '列出本文的主要假设、实验局限与潜在改进点',
    ];
  }
  return locale === 'en' ? [
    'Distill the main thesis and key takeaways of this document',
    hasAnnotations ? 'Synthesize the most valuable insights from my highlights and notes' : 'Point out subtle details or hidden assumptions easy to miss',
    'Walk me through how the author reaches the conclusion',
  ] : [
    '提炼这篇文档的核心观点与关键结论',
    hasAnnotations ? '结合我的高亮和批注，总结最值得记住的洞察' : '指出文中容易忽略的关键细节或前提假设',
    '分步讲解作者是怎样得出结论的',
  ];
}

export interface QueuedQuestion {
  input: Question;
  retry?: boolean;
}

interface ChatPanelProps {
  noteContext?: boolean;
  models: ChatModel;
  imageMode?: boolean;
  onGenerateImage?: () => void;
  targetTurnId?: string;
  locale: Locale;
  sourceKind: SourceKind;
  hasAnnotations: boolean;
  turns: Turn[];
  insights: Insight[];
  sessionTitle?: string;
  onNewSession: () => void;
  onOpenHistory: () => void;
  hubStatus: HubStatus;
  token: string;
  busy: boolean;
  ephemeralMode: boolean;
  onToggleEphemeral: () => void;
  streamStatus?: string;
  streamSteps?: string[];
  focusComposerSeq?: number;
  replacingTurnId?: string;
  onEditTurn: (turn: Turn, nextQuestion: string) => void;
  onRegenerateTurn: (turn: Turn, presentation?: Question['presentation']) => void;
  onSwitchTurnRevision: (turnId: string, index: number) => void;
  onWithdrawPending?: () => void;
  onDeleteTurn: (turnId: string) => void;
  onClearTurns: () => void;
  selection?: Anchor;
  question: string;
  setQuestion: (v: string) => void;
  streaming: boolean;
  pendingQuestion?: string;
  pendingSelection?: Anchor;
  preview: ChatPreview;
  queuedQuestions: QueuedQuestion[];
  onRemoveQueued: (id: string) => void;
  onStartQueued: (item: QueuedQuestion) => void;
  distillCard?: { text: string; provenance: CardProvenance };
  distillPartial?: string;
  evidence?: Citation;
  chatError?: string;
  onRetryError?: () => void;
  onDismissError?: () => void;
  onSelectCitation: (c: Citation) => void;
  onCloseEvidence: () => void;
  onClearSelection: () => void;
  onSubmitQuestion: (text: string) => void;
  onStopStream: () => void;
  onSaveInsight: (turn: Turn, text: string) => void;
  onCollectTurn?: (turn: Turn, excerpt?: string) => void;
  onCollectSelection?: (anchor: Anchor) => void;
  onInsertInsightToNote: (markdown: string) => void;
  onOpenSavedTab: () => void;
  onDistill: () => void;
  onCancelDistill: () => void;
  onDismissDistillCard: () => void;
  onLocateCitation: (citation: Citation) => void;
  onOpenLibraryCitation?: (citation: Citation) => void;
  onOpenWebCitationUrl?: (url: string) => void;
  onImportWebCitation?: (url: string) => void;
  onAttachImage?: (payload: DraggedImagePayload & { file?: File }) => void;
  active?: boolean;
  onOpenModelSettings: () => void;
}

export function ChatPanel({
  noteContext, models, imageMode, onGenerateImage,
  active = true, targetTurnId,
  locale, sourceKind, hasAnnotations, turns, insights, hubStatus, token, busy,
  sessionTitle, onNewSession, onOpenHistory,
  ephemeralMode, onToggleEphemeral, streamStatus, streamSteps, focusComposerSeq, replacingTurnId,
  onEditTurn, onRegenerateTurn, onSwitchTurnRevision, onWithdrawPending, onDeleteTurn, onClearTurns,
  selection, question, setQuestion, streaming, pendingQuestion, pendingSelection,
  preview, queuedQuestions, onRemoveQueued, onStartQueued,
  distillCard, distillPartial, evidence, chatError, onRetryError, onDismissError,
  onSelectCitation, onCloseEvidence, onClearSelection, onSubmitQuestion,
  onStopStream, onSaveInsight, onCollectTurn, onCollectSelection, onInsertInsightToNote, onOpenSavedTab,
  onDistill, onCancelDistill,
  onDismissDistillCard, onLocateCitation, onOpenLibraryCitation, onOpenWebCitationUrl, onImportWebCitation, onAttachImage, onOpenModelSettings,
}: ChatPanelProps) {
  const [confirmClear, setConfirmClear] = useState(false);
  const scroll = useChatScroll(active, Boolean(streaming && replacingTurnId));
  const { follow } = scroll;
  const [imageDropActive, setImageDropActive] = useState(false);
  const prevStreamingRef = useRef(streaming);

  useEffect(() => {
    if (streaming && !prevStreamingRef.current && !replacingTurnId) {
      follow();
    }
    prevStreamingRef.current = streaming;
  }, [replacingTurnId, streaming, follow]);

  const turnActionsRef = useRef({
    onSelectCitation,
    onLocateCitation,
    onOpenWebCitationUrl,
    onSaveInsight,
    onCollectTurn,
    onEditTurn,
    onRegenerateTurn,
    onSwitchTurnRevision,
    onDeleteTurn,
    onOpenSavedTab,
    onOpenLibraryCitation,
  });
  turnActionsRef.current = {
    onSelectCitation,
    onLocateCitation,
    onOpenWebCitationUrl,
    onSaveInsight,
    onCollectTurn,
    onEditTurn,
    onRegenerateTurn,
    onSwitchTurnRevision,
    onDeleteTurn,
    onOpenSavedTab,
    onOpenLibraryCitation,
  };

  const savedCountByTurnId = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of insights) {
      if (item.turnId) map.set(item.turnId, (map.get(item.turnId) ?? 0) + 1);
    }
    return map;
  }, [insights]);

  const stableCite = useCallback((c: Citation) => turnActionsRef.current.onSelectCitation(c), []);
  const stableLocate = useCallback((c: Citation) => turnActionsRef.current.onLocateCitation(c), []);
  const stableOpenLibrary = useCallback((c: Citation) => turnActionsRef.current.onOpenLibraryCitation?.(c), []);
  const stableOpenWebUrl = useCallback((url: string) => turnActionsRef.current.onOpenWebCitationUrl?.(url), []);
  const stableSave = useCallback((turn: Turn, text: string) => turnActionsRef.current.onSaveInsight(turn, text), []);
  const stableCollect = useCallback((turn: Turn, excerpt?: string) => turnActionsRef.current.onCollectTurn?.(turn, excerpt), []);
  const stableEdit = useCallback((turn: Turn, nextQ: string) => turnActionsRef.current.onEditTurn(turn, nextQ), []);
  const stableRegenerate = useCallback((turn: Turn, presentation?: Question['presentation']) => turnActionsRef.current.onRegenerateTurn(turn, presentation), []);
  const stableSwitchRevision = useCallback((turnId: string, idx: number) => turnActionsRef.current.onSwitchTurnRevision(turnId, idx), []);
  const stableDelete = useCallback((turnId: string) => turnActionsRef.current.onDeleteTurn(turnId), []);
  const stableOpenSaved = useCallback(() => turnActionsRef.current.onOpenSavedTab(), []);

  const triggerSend = (overrideText?: string) => {
    const text = (overrideText ?? question).trim();
    if ((!text && !selection?.imageAsset) || !hubStatus.aiEnabled || (busy && !streaming)) return;
    follow();
    onSubmitQuestion(text);
  };

  const aiEnabled = hubStatus.aiEnabled;
  const [observeTurn] = useState(createTurnObserver);
  const canCollect = !ephemeralMode && Boolean(onCollectTurn);
  const canOpenWebUrl = Boolean(onOpenWebCitationUrl);
  const canOpenLibrary = Boolean(onOpenLibraryCitation);
  // Appending a reply or typing in the composer does not change earlier turns.
  const replacement = streaming ? replacingTurnId : undefined;
  const replacementQuestion = replacement ? pendingQuestion : undefined;
  const replacementStatus = replacement ? streamStatus : undefined;
  const replacementSteps = replacement ? streamSteps : undefined;
  const replacementActive = !!replacement && active;
  const history = useMemo(() => turns.map((turn, index) => {
    const isReplacing = replacement === turn.id;
    return (
      <ChatTurnSlot key={turn.id} observe={observeTurn} question={turn.question}
        defer={index < turns.length - 2 && !isReplacing && targetTurnId !== turn.id}>
        <ChatTurnItem token={token}
          locale={locale}
          turn={turn}
          savedCount={savedCountByTurnId.get(turn.id) ?? 0}
          busy={busy}
          canRegenerate={aiEnabled}
          ephemeral={ephemeralMode}
          canCollect={canCollect}
          canOpenWebUrl={canOpenWebUrl}
          isReplacing={isReplacing}
          live={isReplacing && replacementActive}
          liveQuestion={isReplacing ? replacementQuestion : undefined}
          streamStatus={isReplacing ? replacementStatus : undefined}
          streamSteps={isReplacing ? replacementSteps : undefined}
          preview={isReplacing ? preview : undefined}
          onCite={stableCite}
          onLocate={stableLocate}
          onOpenLibrary={canOpenLibrary ? stableOpenLibrary : undefined}
          onOpenWebUrl={stableOpenWebUrl}
          onSave={stableSave}
          onCollect={stableCollect}
          onEdit={stableEdit}
          onRegenerate={stableRegenerate}
          onSwitchRevision={stableSwitchRevision}
          onDelete={stableDelete}
          onOpenSaved={stableOpenSaved}
        />
      </ChatTurnSlot>
    );
  }), [turns, token, locale, savedCountByTurnId, busy, aiEnabled, ephemeralMode, canCollect, canOpenWebUrl,
    canOpenLibrary, targetTurnId, observeTurn, replacement, replacementQuestion, replacementStatus,
    replacementSteps, replacementActive, preview, stableCite, stableLocate, stableOpenLibrary, stableOpenWebUrl,
    stableSave, stableCollect, stableEdit, stableRegenerate, stableSwitchRevision, stableDelete, stableOpenSaved]);

  const prompts = suggestedPrompts(locale, sourceKind, hasAnnotations);
  const canSendInput = (Boolean(question.trim()) || Boolean(selection?.imageAsset)) && (!busy || streaming);
  const displayedTitle = ephemeralMode ? undefined : sessionTitle;

  return (
    <div
      className="chat-shell"
      onDragOver={e => {
        if (!onAttachImage) return;
        if (looksLikeImageDrag(e.dataTransfer) || e.dataTransfer.types.includes('text/html') || e.dataTransfer.types.includes('text/uri-list')) {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
          setImageDropActive(true);
        }
      }}
      onDragLeave={e => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        setImageDropActive(false);
      }}
      onDrop={e => {
        if (!onAttachImage) return;
        const imgFile = Array.from(e.dataTransfer.files || []).find(f => f.type.startsWith('image/'));
        const parsed = parseImageDragData(e.dataTransfer);
        setImageDropActive(false);
        setInternalDragActive(false);
        setWebviewImageDrag(null);
        if (imgFile) {
          e.preventDefault();
          e.stopPropagation();
          onAttachImage({ file: imgFile, alt: imgFile.name });
          return;
        }
        if (parsed) {
          e.preventDefault();
          e.stopPropagation();
          onAttachImage(parsed);
        }
      }}
    >
      <div className="chat-header" draggable onDragStart={e => startPaneDrag(e, 'studio')}>
        <div className="chat-header-group">
          <PaneGrip pane="studio" title={L(locale, '拖动问答栏', 'Move chat pane')} />
          <button type="button" className="tool-btn" disabled={busy || streaming || ephemeralMode} onClick={onNewSession}
            title={L(locale, '新会话', 'New chat')} aria-label={L(locale, '新会话', 'New chat')}>
            <Plus size={14} strokeWidth={1.7} />
            <span className="chat-command-text">{L(locale, '新会话', 'New chat')}</span>
          </button>
          <button
            type="button"
            className="tool-btn chat-history-trigger"
            aria-haspopup="dialog"
            onClick={onOpenHistory}
            title={displayedTitle || t(locale, 'chat.history')}
            aria-label={displayedTitle ? L(locale, `历史会话，当前会话 ${displayedTitle}`, `Conversations, current chat ${displayedTitle}`) : t(locale, 'chat.history')}
          >
            <History size={14} strokeWidth={1.7} />
            <span className="chat-header-session-title">{displayedTitle || t(locale, 'chat.history')}</span>
          </button>
          <button
            type="button"
            className={`tool-btn${ephemeralMode ? ' active-saved' : ''}`}
            aria-pressed={ephemeralMode}
            disabled={busy || streaming || queuedQuestions.length > 0}
            onClick={onToggleEphemeral}
            title={t(locale, 'chat.tempHint')}
            aria-label={t(locale, 'chat.tempHint')}
          >
            <MessageSquareDashed size={14} strokeWidth={1.7} /> <span className="chat-command-text">{t(locale, 'chat.temp')}</span>
          </button>
        </div>

        <div className="chat-header-actions">
          {insights.length > 0 && (
            <button
              type="button"
              className="tool-btn"
              onClick={onOpenSavedTab}
              title={L(locale, '查看当前文档已收录的回答与知识卡', 'Open saved replies & knowledge cards')}
            >
              <Bookmark size={14} strokeWidth={1.7} />
              <span className="tabular">{insights.length}</span>
            </button>
          )}
          {turns.length > 0 && aiEnabled && !ephemeralMode && (
            <button
              type="button"
              className="tool-btn"
              disabled={busy}
              onClick={onDistill}
              title={L(locale, '将多轮对话提炼为结构化知识卡并自动收录', 'Distill conversation into a saved Knowledge Card')}
              aria-label={t(locale, 'chat.distill')}
            >
              <Layers size={14} strokeWidth={1.7} /> <span className="chat-command-text">{t(locale, 'chat.distill')}</span>
            </button>
          )}
          {turns.length > 0 && (
            confirmClear ? (
              <>
                <button
                  type="button"
                  className="tool-btn danger"
                  disabled={busy}
                  onClick={() => {
                    setConfirmClear(false);
                    onClearTurns();
                  }}
                >
                  <Trash2 size={13} strokeWidth={1.8} /> {t(locale, 'chat.clearConfirm')}
                </button>
                <button type="button" className="icon-btn xs" aria-label={L(locale, '取消', 'Cancel')} onClick={() => setConfirmClear(false)}>
                  <X size={13} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="icon-btn sm"
                disabled={busy}
                title={t(locale, 'chat.clear')}
                aria-label={t(locale, 'chat.clear')}
                onClick={() => setConfirmClear(true)}
              >
                <Trash2 size={14} strokeWidth={1.7} />
              </button>
            )
          )}
        </div>
      </div>

      {ephemeralMode && (
        <div className="chat-temp-banner">
          <MessageSquareDashed size={13} />
          <span>{t(locale, 'chat.tempHint')}</span>
        </div>
      )}

      {evidence && (
        <div className="chat-evidence-float" role="region" aria-label={L(locale, '引用预览', 'Citation excerpt preview')}>
          <div className="section-head">
            <div className="evidence-title">
              <span className={`reference active${evidence.id.startsWith('W') ? ' web-ref' : ''}`}>{evidence.id}</span>
              <strong>{evidence.anchor?.note ? L(locale,'笔记','Note') : evidenceLabel(locale, evidence.kind)}</strong>
              {evidence.anchor?.page && <span className="mono muted">p.{evidence.anchor.page}</span>}
              {evidence.title && <span className="muted" title={evidence.title}>· {evidence.title}</span>}
            </div>
            <div className="actions">
              {evidence.kind === 'web' && evidence.url ? (
                <>
                  {onOpenWebCitationUrl && (
                    <button
                      type="button"
                      className="chat-action-btn"
                      onClick={() => onOpenWebCitationUrl(evidence.url!)}
                      title={L(locale, '在系统浏览器中打开参考网页', 'Open source webpage in browser')}
                    >
                      <ExternalLink size={12} /> {L(locale, '浏览器打开', 'Open')}
                    </button>
                  )}
                  {onImportWebCitation && (
                    <button
                      type="button"
                      className="chat-action-btn"
                      onClick={() => onImportWebCitation(evidence.url!)}
                      title={L(locale, '将此参考网页收录到资料库', 'Add this webpage to Library')}
                    >
                      <Plus size={12} /> {L(locale, '收录网页', 'Add to Library')}
                    </button>
                  )}
                </>
              ) : evidence.sourceId ? (
                <button type="button" className="chat-action-btn" disabled={busy} onClick={() => onOpenLibraryCitation?.(evidence)}>
                  <ExternalLink size={12} /> {L(locale, '打开资料', 'Open source')}
                </button>
              ) : (
                <button
                  type="button"
                  className="chat-action-btn"
                  onClick={() => onLocateCitation(evidence)}
                  title={evidence.anchor?.note ? L(locale,'定位笔记','Locate in note') : L(locale, '在左侧原文中重新高亮定位', 'Highlight & scroll to source passage')}
                >
                  <MapPin size={12} /> {evidence.anchor?.note ? L(locale,'定位笔记','Locate in note') : L(locale, '定位原文', 'Locate')}
                </button>
              )}
              <button type="button" className="icon-btn xs" onClick={onCloseEvidence} aria-label={L(locale, '关闭引用预览', 'Close citation preview')}>
                <X size={13} />
              </button>
            </div>
          </div>
          {evidence.url && <div className="evidence-url-row mono" title={evidence.url}>{evidence.url}</div>}
          <div className="evidence-body">
            {evidence.text.replace(/^##\s*第\s*\d+\s*页\s*\n+/, '')}
          </div>
        </div>
      )}

      <ChatStage locale={locale} scroll={scroll}>
          {(!aiEnabled || (turns.length === 0 && !streaming)) && (
            <ChatWelcome locale={locale} aiEnabled={aiEnabled} onOpenModelSettings={onOpenModelSettings}
              prompts={prompts} busy={busy} triggerSend={triggerSend} />
          )}

          {history}

          {streaming && !replacingTurnId && (
            <div className="chat-turn">
              {pendingQuestion && (
                <div className="chat-user-row">
                  <div className="chat-user-stack">
                    {pendingSelection && (
                      <div className="chat-user-quote">
                        {pendingSelection.page ? `p.${pendingSelection.page} · ` : ''}
                        {pendingSelection.exact.slice(0, 96)}{pendingSelection.exact.length > 96 ? '…' : ''}
                      </div>
                    )}
                    <div className="chat-user-bubble">{pendingQuestion}</div>
                    <div className="chat-user-toolbar">
                      <ChatCopyButton text={pendingQuestion} locale={locale}/>
                      {onWithdrawPending && (
                        <button
                          type="button"
                          className="chat-action-btn"
                          onClick={onWithdrawPending}
                          title={L(locale, '停止生成并编辑问题', 'Stop and edit question')}
                        >
                          <PenLine size={12} /> {L(locale, '编辑', 'Edit')}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
              <div className="chat-ai-row">
                <StreamingReplyBody
                  active={active}
                  locale={locale}
                  streamStatus={streamStatus}
                  streamSteps={streamSteps}
                  preview={preview}
                />
              </div>
            </div>
          )}

          {(distillCard || distillPartial !== undefined) && (
            <div className="chat-inline-card distill-card">
              <div className="section-head">
                <strong>
                  <Layers size={14} />{' '}
                  {distillPartial !== undefined
                    ? L(locale, '正在提炼知识卡…', 'Distilling Knowledge Card…')
                    : L(locale, '知识卡已自动收录', 'Knowledge Card Saved')}
                </strong>
                {distillPartial !== undefined && <button type="button" className="tool-btn" onClick={onCancelDistill}>{L(locale, '停止', 'Stop')}</button>}
                <button type="button" className="icon-btn xs" disabled={busy} onClick={onDismissDistillCard} aria-label={L(locale, '关闭', 'Close')}>
                  <X size={13} />
                </button>
              </div>
              <RichText
                locale={locale}
                text={distillPartial ?? distillCard?.text ?? ''}
                streaming={distillPartial !== undefined}
                citations={distillPartial === undefined ? distillCard?.provenance.citations ?? [] : []}
                onCite={onSelectCitation}
              />
              {distillCard && distillPartial === undefined && (
                <div className="actions">
                  <button type="button" className="primary" onClick={() => { onDismissDistillCard(); onOpenSavedTab(); }}>
                    <Bookmark size={13} /> {L(locale, '在收录中查看', 'View in Saved')}
                  </button>
                  <button type="button" onClick={() => onInsertInsightToNote(distillCard.text)}>
                    <PenLine size={13} /> {L(locale, '插入笔记', 'Insert to Draft')}
                  </button>
                </div>
              )}
            </div>
          )}

          {chatError && (
            <div className="chat-error-msg" role="alert">
              <div className="chat-error-head">
                <AlertCircle size={14} />
                <strong>{t(locale, 'chat.errTitle')}</strong>
                {onDismissError && (
                  <button type="button" className="icon-btn xs" onClick={onDismissError} aria-label={L(locale, '关闭错误提示', 'Dismiss error')}>
                    <X size={12} />
                  </button>
                )}
              </div>
              <p className="chat-error-text">{chatError}</p>
              {!streaming && <InterruptedReply preview={preview} locale={locale} />}
              {onRetryError && !busy && (
                <div className="actions">
                  <button type="button" className="chat-action-btn" onClick={onRetryError}>
                    <RotateCcw size={12} /> {t(locale, 'chat.retry')}
                  </button>
                </div>
              )}
            </div>
          )}
      </ChatStage>

      {aiEnabled && (
        <div className="chat-composer-wrap">
          {queuedQuestions.length > 0 && (
            <div className="queued-strip" aria-label={L(locale, '待发送问题队列', 'Queued follow-ups')}>
              {queuedQuestions.map(item => (
                <div key={item.input.id} className="queued-chip">
                  <span className="queued-badge">{item.retry ? L(locale, '待重试', 'Retry') : L(locale, '待发送', 'Queued')}</span>
                  <span className="queued-text" title={item.input.question}>{item.input.question}</span>
                  {!busy && <button type="button" className="chat-action-btn" onClick={() => onStartQueued(item)}>
                    {item.retry ? t(locale, 'chat.retry') : L(locale, '继续', 'Send')}
                  </button>}
                  <button
                    type="button"
                    className="icon-btn xs"
                    onClick={() => onRemoveQueued(item.input.id)}
                    aria-label={L(locale, '移除这条待发送问题', 'Remove queued question')}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <ChatComposer locale={locale} models={models} active={active} busy={busy} streaming={streaming}
            question={question} setQuestion={setQuestion} canSendInput={canSendInput} triggerSend={triggerSend}
            onStopStream={onStopStream} onOpenModelSettings={onOpenModelSettings} focusComposerSeq={focusComposerSeq}
            imageDropActive={imageDropActive} imageMode={imageMode} onGenerateImage={onGenerateImage} onAttachImage={onAttachImage}
            placeholder={
              imageMode ? L(locale,'描述要生成的图片…','Describe an image…') : streaming
                ? t(locale, 'chat.placeholderQueue')
                : selection
                  ? t(locale, 'chat.placeholderSel')
                  : noteContext ? L(locale,'围绕当前笔记提问…','Ask about this note…') : t(locale, 'chat.placeholder')
            }>
            {imageDropActive && (
              <div className="composer-drop-hint" aria-hidden="true">
                <ImageIcon size={15} />
                <span>{L(locale, '松开以附带图片提问', 'Drop image to attach')}</span>
              </div>
            )}
            {selection && (
              <div className="composer-attachment">
                {selection.imageAsset && (
                  <div className="attachment-thumb">
                    <AssetImage asset={selection.imageAsset} token={token} locale={locale} />
                  </div>
                )}
                <div className="attachment-copy">
                  <span className="attachment-label">
                    {selection.page
                      ? L(locale, `第 ${selection.page} 页选区`, `Page ${selection.page} selection`)
                      : selection.imageAsset
                        ? L(locale, '已附带图片', 'Attached image')
                        : L(locale, '已附带选区', 'Attached selection')}
                  </span>
                  <span className="attachment-text">{selection.exact}</span>
                </div>
                {onCollectSelection && <button type="button" className="icon-btn xs" disabled={busy}
                  title={L(locale, '加入整理', 'Add to materials')} aria-label={L(locale, '加入整理', 'Add to materials')}
                  onClick={() => onCollectSelection(selection)}><ListPlus size={14} /></button>}
                <button
                  type="button"
                  className="icon-btn xs"
                  onClick={onClearSelection}
                  title={L(locale, '移除附带选区', 'Remove selection')}
                  aria-label={L(locale, '移除附带选区', 'Remove selection')}
                >
                  <X size={13} />
                </button>
              </div>
            )}
          </ChatComposer>
        </div>
      )}
    </div>
  );
}

// Keep ticking even when a local CLI buffers its next message. Only this span repaints.
function WaitTime({ locale, since }: { locale: Locale; since?: number }) {
  const [start] = useState(() => since ?? performance.now());
  const [seconds, setSeconds] = useState(() => Math.floor((performance.now() - start) / 1000));
  useEffect(() => {
    const tick = () => setSeconds(Math.floor((performance.now() - start) / 1000));
    const timer = window.setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [start]);
  return seconds > 0 ? <span className="tabular" aria-hidden="true"> · {seconds}{L(locale,' 秒','s')}</span> : null;
}

function ThinkingBlock({ locale, text, live, seconds }: { locale: Locale; text: string; live?: boolean; seconds?: number }) {
  const [open, setOpen] = useState(Boolean(live));
  const userToggledRef = useRef(false);

  useEffect(() => {
    if (!userToggledRef.current) setOpen(Boolean(live));
  }, [live]);

  return (
    <div className={`thinking-card${live ? ' is-live' : ''}`}>
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={open}
        onClick={() => { userToggledRef.current = true; setOpen(v => !v); }}
      >
        {live && <span className="ai-live-dot" aria-hidden="true" />}
        <span className={live ? 'ai-shimmer-text' : undefined}>
          {live
            ? <>{L(locale, '正在推理', 'Thinking')}<WaitTime locale={locale} /></>
            : L(locale, `推理过程${seconds ? ` · ${seconds} 秒` : ''}`, `Thought process${seconds ? ` · ${seconds}s` : ''}`)}
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      <div className="collapse" data-open={open}>
        <div className="collapse-inner">
          <div className="thinking-body">{text}</div>
        </div>
      </div>
    </div>
  );
}

const liveCitations: Citation[] = [];
const ignoreCitation = () => {};

function InterruptedReply({ preview, locale }: { preview: ChatPreview; locale: Locale }) {
  const { text } = useSyncExternalStore(preview.subscribe, preview.getSnapshot);
  return text && <details className="chat-interrupted-answer" open>
    <summary>{L(locale, '已收到的回复', 'Partial reply')}</summary>
    <RichText locale={locale} text={text} citations={liveCitations} onCite={ignoreCitation} streaming />
  </details>;
}

const pausedSubscription = () => () => {};

function StreamingReplyBody({
  active, locale, streamStatus, streamSteps, preview,
}: {
  active: boolean;
  locale: Locale;
  streamStatus?: string;
  streamSteps?: string[];
  preview: ChatPreview;
}) {
  const { text: partial, thinking: partialThinking, seconds: thinkingSeconds } = useSyncExternalStore(active ? preview.subscribe : pausedSubscription, preview.getSnapshot);
  const [started] = useState(() => performance.now());
  if (!active) return null;
  const waiting = (!partialThinking || !!partial) && <WaitTime locale={locale} since={started} />;
  return (
    <div className="chat-ai-body">
      {(streamSteps?.length || streamStatus) ? (
        (streamSteps && streamSteps.length > 1) || (streamSteps && streamSteps.length > 0 && !streamStatus) ? (
          <div className="stream-steps-card" aria-label={L(locale, 'Agent 执行步骤', 'Agent execution steps')}>
            {streamSteps.map((step, i) => {
              const isActive = Boolean(streamStatus) && i === streamSteps.length - 1 && step === streamStatus;
              return (
                <div key={`${i}-${step}`} className={`stream-step-item${isActive ? ' active' : ''}`}>
                  {isActive ? <span className="ai-live-dot" aria-hidden="true" /> : <Check size={12} />}
                  <span className={isActive ? 'ai-shimmer-text' : undefined}>{step}{isActive && waiting}</span>
                </div>
              );
            })}
            {streamStatus && !streamSteps.includes(streamStatus) && (
              <div className="stream-step-item active">
                <span className="ai-live-dot" aria-hidden="true" />
                <span className="ai-shimmer-text">{streamStatus}{waiting}</span>
              </div>
            )}
          </div>
        ) : streamStatus ? (
          <div className="stream-status-pill">
            <span className="ai-live-dot" aria-hidden="true" />
            <span className="ai-shimmer-text">{streamStatus}{waiting}</span>
          </div>
        ) : null
      ) : null}
      {partialThinking && (
        <ThinkingBlock
          locale={locale}
          text={partialThinking}
          live={!partial}
          seconds={thinkingSeconds}
        />
      )}
      {partial ? (
        <>
          <RichText locale={locale} text={partial} citations={liveCitations} onCite={ignoreCitation} streaming />
          <span className="stream-cursor" aria-hidden="true" />
        </>
      ) : !partialThinking && !streamStatus ? (
        <span className="thinking-live-row" role="status">
          <span className="ai-pulse-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="ai-shimmer-text">{L(locale, '正在准备回答…', 'Preparing response…')}{waiting}</span>
        </span>
      ) : null}
    </div>
  );
}

const ChatTurnItem = memo(function ChatTurnItem({
  token, locale, turn, savedCount, busy, canRegenerate, ephemeral, canCollect, canOpenWebUrl,
  live, isReplacing, liveQuestion, streamStatus, streamSteps, preview,
  onCite, onLocate, onOpenLibrary, onOpenWebUrl, onSave, onCollect, onEdit, onRegenerate, onSwitchRevision, onDelete, onOpenSaved,
}: {
  token: string;
  locale: Locale;
  turn: Turn;
  savedCount: number;
  busy: boolean;
  canRegenerate: boolean;
  ephemeral?: boolean;
  canCollect?: boolean;
  canOpenWebUrl?: boolean;
  live: boolean;
  isReplacing?: boolean;
  liveQuestion?: string;
  streamStatus?: string;
  streamSteps?: string[];
  preview?: ChatPreview;
  onCite: (c: Citation) => void;
  onLocate: (c: Citation) => void;
  onOpenLibrary?: (c: Citation) => void;
  onOpenWebUrl: (url: string) => void;
  onSave: (turn: Turn, text: string) => void;
  onCollect: (turn: Turn, excerpt?: string) => void;
  onEdit: (turn: Turn, nextQuestion: string) => void;
  onRegenerate: (turn: Turn, presentation?: Question['presentation']) => void;
  onSwitchRevision: (turnId: string, index: number) => void;
  onDelete: (turnId: string) => void;
  onOpenSaved: () => void;
}) {
  const answerRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLTextAreaElement>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [showRefs, setShowRefs] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
  const generated=generatedAsset(turn.answer);
  const [editDraft, setEditDraft] = useState(turn.question);
  const recoverScene = useMemo(() => canRecoverChatScene(turn.question, turn.answer), [turn.question, turn.answer]);

  useEffect(() => {
    if (!editing) {
      setEditDraft(turn.question);
      return;
    }
    const el = editInputRef.current;
    if (!el) return;
    el.focus();
    const len = el.value.length;
    el.setSelectionRange(len, len);
  }, [editing, turn.question]);

  useEffect(() => {
    if (!editing) return;
    const el = editInputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.max(36, Math.min(200, el.scrollHeight))}px`;
  }, [editing, editDraft]);

  const totalRevisions = turn.revisions?.length ?? 0;
  const activeRevision = totalRevisions > 1
    ? Math.max(0, Math.min(totalRevisions - 1, turn.activeRevision ?? totalRevisions - 1))
    : 0;
  const displayedQuestion = isReplacing && liveQuestion ? liveQuestion : turn.question;
  const compactTime = formatCompactTurnTime(turn.createdAt, locale);
  const fullTime = formatTurnTime(turn.createdAt, locale);

  const submitEdit = () => {
    const clean = editDraft.trim();
    if (!clean || busy) return;
    setEditing(false);
    onEdit(turn, clean);
  };

  return (
    <div className="chat-turn">
      <div className="chat-user-row">
        <div className={`chat-user-stack${editing ? ' is-editing' : ''}`}>
          {editing ? (
            <div className="chat-user-edit-box">
              <textarea
                ref={editInputRef}
                className="chat-user-edit-input"
                rows={1}
                value={editDraft}
                aria-label={L(locale, '编辑问题', 'Edit question')}
                onChange={e => setEditDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setEditing(false);
                    setEditDraft(turn.question);
                  } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    submitEdit();
                  }
                }}
              />
              <div className="chat-user-edit-actions">
                <button
                  type="button"
                  className="chat-user-edit-cancel"
                  onClick={() => {
                    setEditing(false);
                    setEditDraft(turn.question);
                  }}
                >
                  {L(locale, '取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  className="primary chat-user-edit-send"
                  disabled={busy || !editDraft.trim()}
                  onClick={submitEdit}
                >
                  <ArrowUp size={13} strokeWidth={2.2} aria-hidden="true" />
                  <span>{L(locale, '发送', 'Send')}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              <ChatPassage className="chat-user-bubble" turn={turn} part="question">{displayedQuestion}</ChatPassage>
              <div className="chat-user-toolbar">
                <ChatCopyButton text={displayedQuestion} locale={locale}/>
                {!isReplacing && (
                  <button
                    type="button"
                    className="chat-action-btn"
                    disabled={busy}
                    onClick={() => {
                      setEditDraft(turn.question);
                      setEditing(true);
                    }}
                    title={L(locale, '编辑问题并重新生成回答', 'Edit question and regenerate')}
                  >
                    <PenLine size={12} /> {L(locale, '编辑', 'Edit')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="chat-ai-row">
        {isReplacing && preview ? (
          <StreamingReplyBody
            active={live}
            locale={locale}
            streamStatus={streamStatus}
            streamSteps={streamSteps}
            preview={preview}
          />
        ) : (
          <div className="chat-ai-body">
            {turn.thinking && <ThinkingBlock locale={locale} text={turn.thinking} />}
            {canRegenerate && recoverScene && <ChatRecoveryAction busy={busy} en={locale === 'en'} onClick={() => onRegenerate(turn, 'scene')} />}
            <div ref={answerRef}><ChatPassage turn={turn} part="answer">
              {generated ? <AssetImage asset={generated} token={token} locale={locale} alt={L(locale,'生成的图片','Generated image')}/>
                : <RichText locale={locale} text={turn.answer} citations={turn.citations} onCite={onCite} />}
            </ChatPassage></div>

            <div className="chat-ai-toolbar">
              {canCollect && <button type="button" className="chat-action-btn" disabled={busy} onMouseDown={event => event.preventDefault()}
                title={L(locale, '加入整理，可先划选回答片段', 'Add to materials. Select an excerpt to add just that part.')}
                onClick={() => {
                  const selection = window.getSelection();
                  const part = selection?.anchorNode && selection.focusNode && answerRef.current?.contains(selection.anchorNode)
                    && answerRef.current.contains(selection.focusNode) ? selection.toString().trim() : '';
                  onCollect(turn, part || undefined);
                }}><ListPlus size={12} /> {L(locale, '加入整理', 'Add to materials')}</button>}
              <ChatCopyButton text={turn.answer} locale={locale}/>

              {canRegenerate && !recoverScene && <button
                type="button"
                className="chat-action-btn"
                disabled={busy}
                onClick={() => onRegenerate(turn)}
                title={L(locale, '使用当前模型重新生成此轮回答', 'Regenerate reply with current model')}
              >
                <RefreshCw size={12} /> {L(locale, '重新生成', 'Regenerate')}
              </button>}

              <button
                type="button"
                className={`chat-action-btn${savedCount > 0 || justSaved ? ' is-saved' : ''}`}
                disabled={busy}
                onMouseDown={e => e.preventDefault()}
                title={L(locale, '直接点击收录整条回答，或先划选部分文字再点收录', 'Save entire reply, or select a snippet first to save only that part')}
                onClick={() => {
                  const sel = window.getSelection();
                  const part = sel?.anchorNode && sel.focusNode
                    && answerRef.current?.contains(sel.anchorNode)
                    && answerRef.current.contains(sel.focusNode)
                    ? sel.toString().trim()
                    : '';
                  if (!part && savedCount > 0) {
                    onOpenSaved();
                    return;
                  }
                  onSave(turn, part || turn.answer);
                  setJustSaved(true);
                  setTimeout(() => setJustSaved(false), 1600);
                }}
              >
                <Bookmark size={12} fill={savedCount > 0 || justSaved ? 'currentColor' : 'none'} />
                {justSaved
                  ? L(locale, '已收录', 'Saved')
                  : savedCount > 0
                    ? L(locale, `已收录 (${savedCount})`, `Saved (${savedCount})`)
                    : L(locale, '收录', 'Save')}
              </button>

              {turn.citations.length > 0 && (
                <button
                  type="button"
                  className="chat-action-btn"
                  onClick={() => setShowRefs(v => !v)}
                >
                  {showRefs ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  <span>{L(locale, `引自 (${turn.citations.length})`, `Sources (${turn.citations.length})`)}</span>
                </button>
              )}

              {confirmDelete ? (
                <>
                  <button
                    type="button"
                    className="chat-action-btn danger"
                    disabled={busy}
                    onClick={() => { setConfirmDelete(false); onDelete(turn.id); }}
                  >
                    {L(locale, '确认删除', 'Delete')}
                  </button>
                  <button type="button" className="chat-action-btn" onClick={() => setConfirmDelete(false)}>
                    {L(locale, '取消', 'Cancel')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="chat-action-btn"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                  title={ephemeral ? L(locale, '移除此条临时对话', 'Remove temporary turn') : L(locale, '删除此轮对话', 'Delete turn')}
                  aria-label={ephemeral ? L(locale, '移除此条临时对话', 'Remove temporary turn') : L(locale, '删除此轮对话', 'Delete turn')}
                >
                  <Trash2 size={12} />
                </button>
              )}

              {(totalRevisions > 1 || compactTime) && (
                <div className="chat-ai-meta">
                  {totalRevisions > 1 && (
                    <div className="turn-rev-switcher" role="group" aria-label={L(locale, '切换回答版本', 'Switch response version')}>
                      <button
                        type="button"
                        className="turn-rev-btn"
                        disabled={busy || activeRevision <= 0}
                        onClick={() => onSwitchRevision(turn.id, activeRevision - 1)}
                        title={L(locale, '上一次回答', 'Previous response')}
                        aria-label={L(locale, '上一次回答', 'Previous response')}
                      >
                        <ChevronLeft size={12} />
                      </button>
                      <span className="turn-rev-count mono tabular">{activeRevision + 1} / {totalRevisions}</span>
                      <button
                        type="button"
                        className="turn-rev-btn"
                        disabled={busy || activeRevision >= totalRevisions - 1}
                        onClick={() => onSwitchRevision(turn.id, activeRevision + 1)}
                        title={L(locale, '下一次回答', 'Next response')}
                        aria-label={L(locale, '下一次回答', 'Next response')}
                      >
                        <ChevronRight size={12} />
                      </button>
                    </div>
                  )}
                  {compactTime && (
                    <time className="chat-turn-time tabular" dateTime={turn.createdAt} title={fullTime}>
                      {compactTime}
                    </time>
                  )}
                </div>
              )}
            </div>

            <Presence show={showRefs && turn.citations.length > 0}>{showRefs && turn.citations.length > 0 && (
              <div className="chat-refs-list">
                {turn.citations.map(c => (
                  <div key={c.id} className="chat-ref-item">
                    <div className="section-head">
                      <button type="button" className={`reference${c.id.startsWith('W') ? ' web-ref' : ''}`} onClick={() => onCite(c)}>{c.id}</button>
                      <span className="muted">
                        {c.anchor?.note ? L(locale,'笔记','Note') : evidenceLabel(locale, c.kind)}
                        {c.anchor?.page ? ` · p.${c.anchor.page}` : ''}
                        {c.title ? ` · ${c.title}` : ''}
                      </span>
                      {c.kind === 'web' && c.url ? (
                        canOpenWebUrl && (
                          <button type="button" className="chat-action-btn" onClick={() => onOpenWebUrl(c.url!)}>
                            <ExternalLink size={11} /> {L(locale, '打开网页', 'Open')}
                          </button>
                        )
                      ) : c.sourceId && onOpenLibrary ? (
                        <button type="button" className="chat-action-btn" disabled={busy} onClick={() => onOpenLibrary(c)}>
                          <ExternalLink size={11} /> {L(locale, '打开资料', 'Open source')}
                        </button>
                      ) : (
                        <button type="button" className="chat-action-btn" onClick={() => onLocate(c)}>
                          <MapPin size={11} /> {c.anchor?.note ? L(locale,'定位笔记','Locate in note') : L(locale, '定位原文', 'Locate')}
                        </button>
                      )}
                    </div>
                    <p className="chat-ref-excerpt">{c.text.replace(/^##\s*第\s*\d+\s*页\s*\n+/, '').slice(0, 180)}{c.text.length > 180 ? '…' : ''}</p>
                  </div>
                ))}
              </div>
            )}</Presence>
          </div>
        )}
      </div>
    </div>
  );
});

function SavedEvidenceTurn({ locale, entry, index, onCite }: {
  locale: Locale; entry: CardEvidence; index: number; onCite: (citation: Citation) => void;
}) {
  const [open, setOpen] = useState(index === 0);
  return <details className="saved-evidence-turn" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><ChevronRight size={13} />{entry.question || L(locale, `第 ${index + 1} 轮问答`, `Question ${index + 1}`)}</summary>
    {open && (entry.answer !== undefined
      ? <RichText locale={locale} text={entry.answer} citations={entry.citations} onCite={onCite} />
      : <p className="muted">{L(locale, '这张旧卡没有保留可核对的回答版本。', 'The original reply is unavailable for this older card.')}</p>)}
  </details>;
}

export function SavedInsightCard({
  locale, item, turns, busy, onCite, onInsert, onDelete, readEvidence,
}: {
  locale: Locale;
  item: Insight;
  turns: Turn[];
  busy: boolean;
  onCite: (c: Citation) => void;
  onInsert: () => void;
  onDelete: () => void;
  readEvidence: () => Promise<CardEvidence[]>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [evidence, setEvidence] = useState<CardEvidence[]>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [removing, setRemoving] = useState(false);
  const id = useId();
  const card = item.provenance;
  const parentTurn = item.answerSnapshot;
  const citations = item.provenance?.citations ?? parentTurn?.citations ?? [];
  const heading = card && /^\s*#{1,6}[ \t]+([^\r\n]+)(?:\r?\n|$)/.exec(item.text);
  const body = heading ? item.text.slice(heading[0].length).trimStart() : item.text;

  async function loadEvidence() {
    if (loading || evidence) return;
    setLoading(true);
    setFailed(false);
    try { setEvidence(await readEvidence()); }
    catch { setFailed(true); }
    finally { setLoading(false); }
  }

  return (
    <article className={`saved-card${card ? ' is-knowledge-card' : ''}`}>
      {card ? <>
        <button className="saved-card-overview" type="button" aria-expanded={expanded} aria-controls={id + '-body'} onClick={() => setExpanded(v => !v)}>
          <span className="saved-card-label"><Layers size={14} />{L(locale, '知识卡', 'Knowledge card')}<ChevronDown size={15} /></span>
          {heading && <strong>{heading[1]!.replace(/^\*\*(.+)\*\*$/, '$1')}</strong>}
          {!expanded && body && <span className="saved-card-excerpt">{body.slice(0, 260).replace(/^#{1,6}\s+/gm, '').replace(/\*\*([^*]+)\*\*/g, '$1')}</span>}
        </button>
        <div id={id + '-body'} hidden={!expanded}>
          {expanded && <RichText locale={locale} text={body} citations={citations} onCite={onCite} />}
        </div>
        <button type="button" className="saved-evidence-toggle" aria-expanded={sourcesOpen} aria-controls={id + '-evidence'}
          onClick={() => { setSourcesOpen(!sourcesOpen); if (!sourcesOpen) void loadEvidence(); }}>
          <ChevronRight size={14} />{L(locale, `查看依据 · ${card.turnIds.length} 轮问答`, `Sources · ${card.turnIds.length} Q&A`)}
        </button>
        <div className="saved-evidence" id={id + '-evidence'} hidden={!sourcesOpen} aria-busy={loading}>
          {loading && <span role="status">{L(locale, '正在读取问答…', 'Loading replies…')}</span>}
          {failed && <div role="status">{L(locale, '读取问答失败', 'Could not load replies')} <button type="button" onClick={() => void loadEvidence()}>{L(locale, '重试', 'Retry')}</button></div>}
          {sourcesOpen && evidence?.map((entry, index) => <SavedEvidenceTurn key={entry.turnId} locale={locale} entry={entry} index={index} onCite={onCite} />)}
        </div>
      </> : <>
        <span className="saved-card-badge"><Bookmark size={12} />{L(locale, '问答收录', 'Saved Reply')}</span>
        {parentTurn && <div className="saved-card-q">{parentTurn.question}</div>}
        <RichText locale={locale} text={item.text} citations={citations} onCite={onCite} />
      </>}
      <div className="saved-card-tools">
        {removing ? <>
          <span>{L(locale, '从收录中移除？', 'Remove this saved item?')}</span>
          <button type="button" className="chat-action-btn" onClick={() => setRemoving(false)}>{L(locale, '取消', 'Cancel')}</button>
          <button type="button" className="chat-action-btn danger" disabled={busy} onClick={onDelete}>{L(locale, '移除', 'Remove')}</button>
        </> : <>
          <ChatCopyButton text={() => insightMarkdown(item, turns)} locale={locale}/>
          <button type="button" className="chat-action-btn" disabled={busy} onClick={onInsert}>
            <PenLine size={12} /> {L(locale, '插入笔记', 'Insert to Draft')}
          </button>
          <button type="button" className="icon-btn xs danger" disabled={busy} aria-label={L(locale, '移除收录', 'Remove saved item')} onClick={() => setRemoving(true)}>
            <Trash2 size={12} />
          </button>
        </>}
      </div>
    </article>
  );
}
