import { UsageBar } from './CliUsage.tsx';
import type { CliUsage } from '../../../shared/protocol.ts';
import type { ChatPreview } from '../../../shared/chat-preview.ts';
import { ChatTurnSlot, createTurnObserver } from './ChatTurnSlot.tsx';
import { canRecoverChatScene } from '../../../shared/chat-recovery.ts';
import { ChatRecoveryAction } from '../../../shared/ChatRecoveryAction.tsx';
import { useChatScroll } from '../../../shared/use-chat-scroll.ts';
import { ChatPassage } from '../../../shared/chat-passage.tsx';
import { PaneGrip, startPaneDrag } from './PaneLayout.tsx';
import { writeClipboardText } from '../../../shared/clipboard.ts';
import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import {
  AlertCircle, ArrowDown, ArrowUp, ArrowUpRight, Bookmark, Brain, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink,
  History, WandSparkles, Image as ImageIcon, Layers, ListPlus, MapPin, MessageSquareDashed, PenLine, Plus, RefreshCw, RotateCcw, Settings2, Square, Trash2, X,
} from 'lucide-react';
import type {
  AiProtocol, Anchor, CardEvidence, CardProvenance, Citation, HubStatus, Insight,
  ModelCapabilities, ModelOption, Question, ReasoningEffort, SourceKind, Turn,
} from '../../../shared/protocol.ts';
import { insightMarkdown, REASONING_LABELS, reasoningProfile } from '../../../shared/protocol.ts';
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

function protocolBadge(locale: Locale, protocol: AiProtocol): string {
  const map: Record<AiProtocol, [string, string]> = {
    openai: ['OpenAI', 'OpenAI'],
    'openai-responses': ['Responses', 'Responses'],
    anthropic: ['Anthropic', 'Anthropic'],
    gemini: ['Gemini', 'Gemini'],
    'codex-cli': ['Codex 登录态', 'Codex CLI'],
    'claude-cli': ['Claude CLI', 'Claude CLI'],
    'codebuddy-cli': ['WorkBuddy Code', 'WorkBuddy Code'],
    'dsh-cli': ['DeepSeek Harness', 'DeepSeek Harness'],
    'doubao-cli': ['豆包工作', 'Doubao Work'],
  };
  return locale === 'en' ? map[protocol][1] : map[protocol][0];
}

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

const EFFORT_SHORT: Record<ReasoningEffort, [string, string]> = {
  auto: ['默认', 'Auto'],
  off: ['关', 'Off'],
  minimal: ['极低', 'Min'],
  low: ['低', 'Low'],
  medium: ['中', 'Med'],
  high: ['高', 'High'],
  xhigh: ['极高', 'XHigh'],
  max: ['Max', 'Max'],
};

const EFFORT_FULL_EN: Record<ReasoningEffort, string> = {
  auto: 'Auto', off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max',
};

function ReasoningMenu({
  locale, value, levels, modelLabel, onChange,
}: {
  locale: Locale;
  value: ReasoningEffort;
  levels: readonly ReasoningEffort[];
  modelLabel: string;
  onChange: (v: ReasoningEffort) => void;
}) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const scaleRef = useRef<HTMLDivElement>(null);
  const keyboardOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [previewStep, setPreviewStep] = useState<number | null>(null);
  const placePopover = useCallback(() => {
    const button = triggerRef.current;
    const panel = popoverRef.current;
    if (!button || !panel?.matches(':popover-open')) return;
    const anchor = button.getBoundingClientRect();
    const gap = 8;
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const viewport = document.documentElement;
    const center = anchor.left + anchor.width / 2;
    const left = Math.max(gap, Math.min(center - width / 2, viewport.clientWidth - width - gap));
    const above = anchor.top - height - gap;
    const below = anchor.bottom + gap;
    const useBelow = above < gap && below + height <= viewport.clientHeight - gap;
    const top = Math.max(gap, Math.min(useBelow ? below : above, viewport.clientHeight - height - gap));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.transformOrigin = `${Math.max(0, Math.min(width, center - left))}px ${useBelow ? 'top' : 'bottom'}`;
    panel.dataset.positioned = 'true';
  }, []);
  useEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const observer = new ResizeObserver(placePopover);
    observer.observe(triggerRef.current);
    observer.observe(popoverRef.current);
    const chat = triggerRef.current.closest('.chat-shell');
    if (chat) observer.observe(chat);
    window.addEventListener('resize', placePopover);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', placePopover);
    };
  }, [open, placePopover]);
  const steps: ReasoningEffort[] = ['auto', ...levels.filter(l => l !== 'auto')];
  const current: ReasoningEffort = steps.includes(value) ? value : 'auto';
  const idx = steps.indexOf(current);
  const lastStep = Math.max(1, steps.length - 1);
  const position = (index: number) => `${100 * index / lastStep}%`;
  const fullLabel = locale === 'en' ? EFFORT_FULL_EN[current] : REASONING_LABELS[current];
  const resetLabel = L(locale, '恢复默认思考强度', 'Restore default reasoning effort');
  const shortLabel = (level: ReasoningEffort) => (locale === 'en' ? EFFORT_SHORT[level][1] : EFFORT_SHORT[level][0]);

  return (
    <div className="effort-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`effort-trigger level-${current}`}
        popoverTarget={popoverId}
        aria-haspopup="dialog"
        aria-label={L(locale, `思考强度：${fullLabel}`, `Reasoning effort: ${fullLabel}`)}
        title={L(locale, `思考强度：${fullLabel}`, `Reasoning effort: ${fullLabel}`)}
        onClick={e => { keyboardOpen.current = e.detail === 0; }}
      >
        <Brain size={12} />
        <span>{shortLabel(current)}</span>
        <ChevronDown size={11} className="effort-chevron" />
      </button>

      <div ref={popoverRef} id={popoverId} popover="auto" data-liquid-glass="popover" className="effort-popover" data-effort={current}
        style={{ '--effort-steps': steps.length } as CSSProperties}
        role="dialog" aria-label={L(locale, '调整思考强度', 'Adjust reasoning effort')}
        onToggle={e => {
          const shown = e.currentTarget.matches(':popover-open');
          setOpen(shown);
          if (shown) {
            placePopover();
            if (keyboardOpen.current) e.currentTarget.querySelector('input')?.focus({ preventScroll: true });
          } else {
            delete e.currentTarget.dataset.positioned;
            setPreviewStep(null);
          }
        }}>
        <div className="effort-pop-head">
          <span className="effort-pop-title">{fullLabel}</span>
          <span className="effort-pop-model" title={modelLabel}>{modelLabel}</span>
          <button type="button" className="icon-btn effort-reset" aria-label={resetLabel} title={resetLabel}
            disabled={current === 'auto'} onClick={() => {
              onChange('auto');
              popoverRef.current?.querySelector('input')?.focus({ preventScroll: true });
            }}>
            <RotateCcw size={15} />
          </button>
        </div>
        <div className="effort-track-wrap" style={{ '--effort-progress': idx / lastStep } as CSSProperties}
          onPointerMove={e => {
            const scale = scaleRef.current?.getBoundingClientRect();
            if (!scale?.width || e.pointerType === 'touch') return;
            const nearest = Math.round((e.clientX - scale.left) / scale.width * lastStep);
            setPreviewStep(Math.max(0, Math.min(steps.length - 1, nearest)));
          }}
          onPointerLeave={() => setPreviewStep(null)}>
          <div ref={scaleRef} className="effort-scale" aria-hidden="true">
            <div className="effort-track"><div className="effort-fill" /></div>
            {steps.map((level, index) => (
              <span key={level} className={`effort-stop${index < idx ? ' passed' : ''}`} style={{ left: position(index) }}
                data-preview={previewStep === index || undefined} />
            ))}
            <div className="effort-knob" data-preview={previewStep === idx || undefined} />
          </div>
          <input type="range" className="effort-range-input" min={0} max={steps.length - 1} step={1} value={idx}
            aria-label={L(locale, '思考强度滑块', 'Reasoning effort slider')} aria-valuetext={fullLabel}
            onChange={e => {
              const next = steps[Number(e.target.value)];
              if (next) onChange(next);
            }} />
        </div>
        <div className="effort-ticks">
          {steps.map((level, index) => (
            <button key={level} type="button" aria-pressed={current === level}
              className={`effort-tick${current === level ? ' active' : ''}`} style={{ left: position(index) }}
              data-preview={previewStep === index || undefined}
              onPointerEnter={e => { if (e.pointerType !== 'touch') setPreviewStep(index); }}
              onPointerLeave={() => setPreviewStep(null)}
              onClick={() => onChange(level)}>
              {shortLabel(level)}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export interface QueuedQuestion {
  input: Question;
  retry?: boolean;
}

interface ChatPanelProps {
  usage?: CliUsage;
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
  activeModel: string;
  onSelectModel: (modelId: string) => void;
  reasoningEffort: ReasoningEffort;
  onChangeReasoningEffort: (effort: ReasoningEffort) => void;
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
  usage, onGenerateImage,
  active = true, targetTurnId,
  locale, sourceKind, hasAnnotations, turns, insights, hubStatus, token, busy,
  sessionTitle, onNewSession, onOpenHistory,
  ephemeralMode, onToggleEphemeral, streamStatus, streamSteps, focusComposerSeq, replacingTurnId,
  onEditTurn, onRegenerateTurn, onSwitchTurnRevision, onWithdrawPending, onDeleteTurn, onClearTurns,
  activeModel, onSelectModel, reasoningEffort, onChangeReasoningEffort,
  selection, question, setQuestion, streaming, pendingQuestion, pendingSelection,
  preview, queuedQuestions, onRemoveQueued, onStartQueued,
  distillCard, distillPartial, evidence, chatError, onRetryError, onDismissError,
  onSelectCitation, onCloseEvidence, onClearSelection, onSubmitQuestion,
  onStopStream, onSaveInsight, onCollectTurn, onCollectSelection, onInsertInsightToNote, onOpenSavedTab,
  onDistill, onCancelDistill,
  onDismissDistillCard, onLocateCitation, onOpenLibraryCitation, onOpenWebCitationUrl, onImportWebCitation, onAttachImage, onOpenModelSettings,
}: ChatPanelProps) {
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const { bodyRef, jumpRef, showJump, jump, follow } = useChatScroll(active, Boolean(streaming && replacingTurnId));
  const [copiedPending, setCopiedPending] = useState(false);
  const [imageDropActive, setImageDropActive] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const prevStreamingRef = useRef(streaming);

  useEffect(() => {
    if (!modelMenuOpen) return;
    if (!active) { setModelMenuOpen(false); return; }
    const initial = modelMenuRef.current?.querySelector<HTMLButtonElement>('.popover-model-item.active, .popover-model-item:only-child')
      ?? modelMenuRef.current?.querySelector<HTMLButtonElement>('.popover-model-item, .popover-footer-btn');
    initial?.focus({ preventScroll: true });
    initial?.scrollIntoView({ block: 'nearest' });
    const onDown = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [modelMenuOpen, active]);

  useEffect(() => {
    if (!focusComposerSeq) return;
    const el = inputRef.current;
    if (!el) return;
    const frame = requestAnimationFrame(() => {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusComposerSeq]);

  useEffect(() => {
    if (streaming && !prevStreamingRef.current && !replacingTurnId) {
      follow();
    }
    prevStreamingRef.current = streaming;
  }, [replacingTurnId, streaming, follow]);

  useEffect(() => {
    const el = inputRef.current;
    if (!active || !el) return;
    if (!question) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, [active, question]);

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
        defer={turns.length > 24 && index < turns.length - 6 && !isReplacing && targetTurnId !== turn.id}>
        <ChatTurnItem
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
  }), [turns, locale, savedCountByTurnId, busy, aiEnabled, ephemeralMode, canCollect, canOpenWebUrl,
    canOpenLibrary, targetTurnId, observeTurn, replacement, replacementQuestion, replacementStatus,
    replacementSteps, replacementActive, preview, stableCite, stableLocate, stableOpenLibrary, stableOpenWebUrl,
    stableSave, stableCollect, stableEdit, stableRegenerate, stableSwitchRevision, stableDelete, stableOpenSaved]);

  const favModels: ModelOption[] = (() => {
    const list = [...(hubStatus.aiFavoriteModels ?? [])];
    const currentId = activeModel || hubStatus.aiModel || '';
    if (currentId && !list.some(m => m.id === currentId)) {
      list.unshift({ id: currentId, capabilities: hubStatus.aiModelCapabilities });
    }
    return list;
  })();
  const currentOption = favModels.find(m => m.id === (activeModel || hubStatus.aiModel))
    ?? (hubStatus.aiModel ? { id: hubStatus.aiModel, capabilities: hubStatus.aiModelCapabilities } : undefined);
  const activeCaps: ModelCapabilities = currentOption?.capabilities ?? hubStatus.aiModelCapabilities ?? {};
  const effortLevels = activeCaps.reasoningEfforts
    ?? reasoningProfile(hubStatus.aiProtocol, activeModel || hubStatus.aiModel || '')?.levels;
  const modelLabel = currentOption?.label || currentOption?.id || L(locale, '未配置模型', 'No model');
  const protoLabel = hubStatus.aiProtocol ? protocolBadge(locale, hubStatus.aiProtocol) : '';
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
        <div className="chat-evidence-float" role="region" aria-label={L(locale, '引用原文预览', 'Citation excerpt preview')}>
          <div className="section-head">
            <div className="evidence-title">
              <span className={`reference active${evidence.id.startsWith('W') ? ' web-ref' : ''}`}>{evidence.id}</span>
              <strong>{evidenceLabel(locale, evidence.kind)}</strong>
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
                  title={L(locale, '在左侧原文中重新高亮定位', 'Highlight & scroll to source passage')}
                >
                  <MapPin size={12} /> {L(locale, '定位原文', 'Locate')}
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

      <div className="chat-stage">
        <div className="chat-stream"><div ref={bodyRef} className="chat-stream-content">
          {!aiEnabled && (
            <div className="chat-empty-state">
              <h3>{L(locale, '配置问答模型', 'Configure an AI Model')}</h3>
              <button type="button" className="primary" onClick={onOpenModelSettings}>
                <Settings2 size={14} /> {L(locale, '打开模型设置', 'Open Model Settings')}
              </button>
            </div>
          )}

          {aiEnabled && turns.length === 0 && !streaming && (
            <div className="chat-empty-state">
              <div className="chat-starters" role="group" aria-label={L(locale, '推荐问题', 'Suggested questions')}>
                {prompts.map(p => (
                  <button
                    key={p}
                    type="button"
                    className="chat-starter-chip"
                    disabled={busy}
                    onClick={() => triggerSend(p)}
                  >
                    <span>{p}</span>
                    <ArrowUpRight size={14} className="starter-arrow" />
                  </button>
                ))}
              </div>
            </div>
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
                      <button
                        type="button"
                        className="chat-action-btn"
                        onClick={() => {
                          void writeClipboardText(pendingQuestion).then(() => {
                            setCopiedPending(true);
                            setTimeout(() => setCopiedPending(false), 1500);
                          }).catch(() => {});
                        }}
                      >
                        {copiedPending ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
                      </button>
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
        </div></div>

          <button
            ref={jumpRef}
            type="button"
            data-liquid-glass="chip" className="chat-scroll-bottom-btn" data-visible={showJump} disabled={!showJump}
            onClick={jump}
            aria-label={L(locale, '回到底部', 'Jump to bottom')}
            title={L(locale, '回到底部继续跟随', 'Jump to bottom')}
          >
            <ArrowDown size={15.5} strokeWidth={2} aria-hidden="true" />
          </button>
      </div>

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

          {usage && <UsageBar usage={usage} locale={locale} />}
          <div data-liquid-glass="navigation" className={`chat-composer${streaming ? ' is-streaming' : ''}${imageDropActive ? ' is-drop-image' : ''}`}>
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

            <textarea
              ref={inputRef}
              className="composer-input"
              rows={1}
              placeholder={
                streaming
                  ? t(locale, 'chat.placeholderQueue')
                  : selection
                    ? t(locale, 'chat.placeholderSel')
                    : t(locale, 'chat.placeholder')
              }
              aria-label={L(locale, '问题', 'Question')}
              value={question}
              disabled={busy && !streaming}
              onChange={e => setQuestion(e.target.value)}
              onPaste={e => {
                if (!onAttachImage) return;
                const imgItem = Array.from(e.clipboardData?.items || []).find(item => item.type.startsWith('image/'));
                const file = imgItem?.getAsFile();
                if (file) {
                  e.preventDefault();
                  onAttachImage({ file, alt: file.name || L(locale, '粘贴图片', 'Pasted image') });
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  triggerSend();
                }
              }}
            />

            <div className="composer-bar">
              <div className="composer-left-tools">
                <div className="composer-model-wrap" ref={modelMenuRef}
                  onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setModelMenuOpen(false); }}
                  onKeyDown={e => {
                    if (e.key === 'Escape' && modelMenuOpen) {
                      e.stopPropagation(); setModelMenuOpen(false); modelTriggerRef.current?.focus();
                    }
                    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
                    e.preventDefault();
                    if (!modelMenuOpen) { setModelMenuOpen(true); return; }
                    const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.popover-model-item')];
                    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
                    if (rows.length) rows[(index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
                  }}>
                  <button
                    type="button"
                    ref={modelTriggerRef}
                    className={`composer-model-btn${modelMenuOpen ? ' open' : ''}`}
                    onClick={() => setModelMenuOpen(v => !v)}
                    title={L(locale, '快速切换常用对话模型', 'Switch favorite model')}
                    aria-expanded={modelMenuOpen}
                  >
                    <span className="composer-model-label">{modelLabel}</span>
                    <ChevronDown size={12} />
                  </button>
                  {modelMenuOpen && (
                    <div data-liquid-glass="popover" className="composer-model-popover" role="group" aria-label={L(locale, '切换常用模型', 'Switch favorite model')}>
                      <div className="popover-head">
                        <span>{L(locale, '对话模型', 'Chat model')}</span>
                        {protoLabel && <span className="muted" title={L(locale, '连接方式', 'Connection type')}>{protoLabel}</span>}
                      </div>
                      <div className="popover-list">
                        {favModels.map(m => {
                          const isSel = m.id === (activeModel || hubStatus.aiModel);
                          const name = m.label || m.id;
                          const duplicate = name !== m.id && favModels.some(other => other.id !== m.id && (other.label || other.id) === name);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              aria-pressed={isSel}
                              title={name === m.id ? name : name + '\n' + m.id}
                              className={`popover-model-item${isSel ? ' active' : ''}`}
                              onClick={() => {
                                onSelectModel(m.id);
                                setModelMenuOpen(false);
                                modelTriggerRef.current?.focus();
                              }}
                            >
                              <div className="popover-model-info">
                                <span className="popover-model-name">{name}</span>
                                {duplicate && <small className="popover-model-id">{m.id}</small>}
                              </div>
                              <div className="popover-model-badges">
                                {m.capabilities?.reasoning && <span className="model-reasoning" role="img" aria-label={L(locale, '支持思考', 'Supports reasoning')} title={L(locale, '支持思考', 'Supports reasoning')}><Brain size={13} /></span>}
                                {m.capabilities?.vision && <span className="model-vision" role="img" aria-label={L(locale, '支持图片', 'Supports images')} title={L(locale, '支持图片', 'Supports images')}><ImageIcon size={13} /></span>}
                              </div>
                              {isSel && <Check size={15} className="popover-check" aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                      {!activeCaps.vision && hubStatus.aiVisionModel && <p className="popover-vision-route" title={hubStatus.aiVisionModel}>
                        {L(locale, `图片使用 ${hubStatus.aiVisionModel}`, `Images use ${hubStatus.aiVisionModel}`)}</p>}
                      <button
                        type="button"
                        className="popover-footer-btn"
                        onClick={() => { setModelMenuOpen(false); onOpenModelSettings(); }}
                      >
                        <Settings2 size={14} /> {L(locale, '管理模型', 'Manage models')}
                      </button>
                    </div>
                  )}
                </div>

                {effortLevels && effortLevels.length > 0 && (
                  <ReasoningMenu locale={locale} key={activeModel || hubStatus.aiModel} value={reasoningEffort} levels={effortLevels} modelLabel={modelLabel} onChange={onChangeReasoningEffort} />
                )}

              </div>

              <div className="composer-right-btns">
                {onGenerateImage && !streaming && <button type="button" className="icon-btn sm"
                  aria-label={L(locale, '生成图片', 'Generate image')} title={L(locale, '生成图片', 'Generate image')}
                  onClick={onGenerateImage}><WandSparkles size={16}/></button>}
                {streaming && canSendInput && (
                  <button
                    type="button"
                    className="composer-queue-btn"
                    onClick={() => triggerSend()}
                    title={L(locale, '加入待发送队列', 'Queue follow-up')}
                  >
                    <ArrowUp size={13} /> {L(locale, '追加', 'Queue')}
                  </button>
                )}
                {streaming ? (
                  <button
                    type="button"
                    className="composer-send stop"
                    onClick={onStopStream}
                    title={L(locale, '停止生成', 'Stop generating')}
                    aria-label={L(locale, '停止生成', 'Stop generating')}
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="composer-send"
                    disabled={!canSendInput}
                    onClick={() => triggerSend()}
                    title={L(locale, '发送问题 (Enter)', 'Send (Enter)')}
                    aria-label={L(locale, '发送问题', 'Send')}
                  >
                    <ArrowUp size={15} strokeWidth={2.2} />
                  </button>
                )}
              </div>
            </div>
          </div>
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
  locale, turn, savedCount, busy, canRegenerate, ephemeral, canCollect, canOpenWebUrl,
  live, isReplacing, liveQuestion, streamStatus, streamSteps, preview,
  onCite, onLocate, onOpenLibrary, onOpenWebUrl, onSave, onCollect, onEdit, onRegenerate, onSwitchRevision, onDelete, onOpenSaved,
}: {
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
  const [copiedQuestion, setCopiedQuestion] = useState(false);
  const [copied, setCopied] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [showRefs, setShowRefs] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editing, setEditing] = useState(false);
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
                <button
                  type="button"
                  className="chat-action-btn"
                  onClick={() => {
                    void writeClipboardText(displayedQuestion).then(() => {
                      setCopiedQuestion(true);
                      setTimeout(() => setCopiedQuestion(false), 1500);
                    }).catch(() => {});
                  }}
                >
                  {copiedQuestion ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
                </button>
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
              <RichText locale={locale} text={turn.answer} citations={turn.citations} onCite={onCite} />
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
              <button
                type="button"
                className="chat-action-btn"
                onClick={() => {
                  void writeClipboardText(turn.answer).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }).catch(() => {});
                }}
              >
                {copied ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
              </button>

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
                        {evidenceLabel(locale, c.kind)}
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
                          <MapPin size={11} /> {L(locale, '定位原文', 'Locate')}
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
  const [copied, setCopied] = useState(false);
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
          <button
            type="button"
            className="chat-action-btn"
            onClick={() => {
              void writeClipboardText(insightMarkdown(item, turns)).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1400);
              }).catch(() => {});
            }}
          >
            {copied ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
          </button>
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
