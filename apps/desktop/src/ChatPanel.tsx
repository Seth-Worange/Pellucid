import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowDown, ArrowUp, ArrowUpRight, Bookmark, BookOpen, Brain, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, Eye,
  FileText, Globe, History, Image as ImageIcon, Layers, MapPin, MessageSquareDashed, PenLine, Plus, RefreshCw, RotateCcw, Settings2, Square, Trash2, X,
} from 'lucide-react';
import type {
  AiProtocol, Anchor, CardProvenance, Citation, ContextPreview, HubStatus, Insight,
  ModelCapabilities, ModelOption, Question, ReasoningEffort, SourceKind, SourceSummary, Turn,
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
import { AssetImage } from './PdfViewer.tsx';

function protocolBadge(locale: Locale, protocol: AiProtocol): string {
  const map: Record<AiProtocol, [string, string]> = {
    openai: ['OpenAI', 'OpenAI'],
    'openai-responses': ['Responses', 'Responses'],
    anthropic: ['Anthropic', 'Anthropic'],
    gemini: ['Gemini', 'Gemini'],
    'codex-cli': ['Codex 登录态', 'Codex CLI'],
    'claude-cli': ['Claude CLI', 'Claude CLI'],
  };
  return locale === 'en' ? map[protocol][1] : map[protocol][0];
}

function plainTextExcerpt(md: string): string {
  return md
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[[EW]\d+\]/g, '')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*(?:>\s?|[-*+]\s+|\d+\.\s+)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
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
      'Summarize the core problem, method, and key conclusions of this paper',
      'Explain the key equations, variables, and derivation logic',
      hasAnnotations ? 'Connect my highlights and notes into a structured thread' : 'List the main assumptions, limitations, and potential improvements',
    ] : [
      '梳理这篇论文的核心问题、方法与主要结论',
      '解释文中的核心公式、变量含义与推导逻辑',
      hasAnnotations ? '结合我已标注的重点，串联出关键脉络' : '列出本文的主要假设、实验局限与潜在改进点',
    ];
  }
  return locale === 'en' ? [
    'Distill the main thesis and key takeaways of this document',
    hasAnnotations ? 'Synthesize the most valuable insights from my highlights and notes' : 'Point out subtle details or hidden assumptions easy to miss',
    'Suggest structured follow-up questions worth exploring next',
  ] : [
    '提炼这篇文档的核心观点与关键结论',
    hasAnnotations ? '结合我的高亮和批注，总结最值得记住的洞察' : '指出文中容易忽略的关键细节或前提假设',
    '用结构化要点列出我可以进一步追问的问题',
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

const EFFORT_DESC: Record<ReasoningEffort, [string, string]> = {
  auto: ['交由模型自行决定思考深度', 'Let the model decide reasoning depth'],
  off: ['关闭推理链，响应最快', 'Disable reasoning for fastest responses'],
  minimal: ['极简思考，几乎无延迟', 'Minimal thinking with near-zero latency'],
  low: ['轻量思考，兼顾速度', 'Light reasoning balancing speed'],
  medium: ['标准思考，平衡速度与深度', 'Balanced reasoning speed and depth'],
  high: ['深度思考，充分推演复杂问题', 'Deep reasoning for complex questions'],
  xhigh: ['超高强度推理，深入剖析细节', 'Extra-high reasoning for deep analysis'],
  max: ['最大推理预算，全力攻克难题', 'Maximum reasoning budget for hard problems'],
};

function ReasoningMenu({
  locale, value, levels, onChange,
}: {
  locale: Locale;
  value: ReasoningEffort;
  levels: readonly ReasoningEffort[];
  onChange: (v: ReasoningEffort) => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const steps: ReasoningEffort[] = ['auto', ...levels.filter(l => l !== 'auto')];
  const current: ReasoningEffort = steps.includes(value) ? value : 'auto';
  const idx = Math.max(0, steps.indexOf(current));
  const pct = steps.length > 1 ? (idx / (steps.length - 1)) * 100 : 0;
  const isMaxish = current === 'max' || current === 'xhigh';
  const fullLabel = locale === 'en' ? EFFORT_FULL_EN[current] : REASONING_LABELS[current];
  const shortLabel = (level: ReasoningEffort) => (locale === 'en' ? EFFORT_SHORT[level][1] : EFFORT_SHORT[level][0]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  return (
    <div className="effort-wrap" ref={wrapRef} onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    }}>
      <button
        ref={triggerRef}
        type="button"
        className={`effort-trigger level-${current}${open ? ' open' : ''}`}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-label={L(locale, `思考强度：${fullLabel}`, `Reasoning effort: ${fullLabel}`)}
        title={L(locale, `思考强度：${fullLabel}`, `Reasoning effort: ${fullLabel}`)}
      >
        <Brain size={12} className={isMaxish ? 'effort-max-icon' : ''} />
        <span className={isMaxish ? 'effort-max-text' : ''}>{shortLabel(current)}</span>
        <ChevronDown size={11} className="effort-chevron" />
      </button>

      {open && (
        <div className={`effort-popover level-${current}`} role="dialog" aria-label={L(locale, '调整思考强度', 'Adjust reasoning effort')}>
          <div className="effort-pop-head">
            <span className="effort-pop-title">{L(locale, '思考强度', 'Reasoning')}</span>
            <span className={`effort-pop-badge level-${current}`}>{fullLabel}</span>
          </div>
          <div className="effort-track-wrap">
            <div className="effort-track">
              <div className="effort-fill" style={{ width: `calc(18px + (100% - 18px) * ${pct / 100})` }} />
              <div className="effort-knob" style={{ left: `calc(9px + (100% - 18px) * ${pct / 100})` }} />
            </div>
            <input
              type="range"
              className="effort-range-input"
              min={0}
              max={steps.length - 1}
              step={1}
              value={idx}
              aria-label={L(locale, '思考强度滑块', 'Reasoning effort slider')}
              onChange={e => {
                const next = steps[Number(e.target.value)];
                if (next) onChange(next);
              }}
            />
          </div>
          <div className="effort-ticks">
            {steps.map(level => (
              <button
                key={level}
                type="button"
                className={`effort-tick${current === level ? ' active' : ''}${level === 'max' || level === 'xhigh' ? ' is-max' : ''}`}
                onClick={() => onChange(level)}
              >
                {shortLabel(level)}
              </button>
            ))}
          </div>
          <div className="effort-pop-desc muted">{locale === 'en' ? EFFORT_DESC[current][1] : EFFORT_DESC[current][0]}</div>
        </div>
      )}
    </div>
  );
}

export interface QueuedQuestion {
  input: Question;
  autoSend: boolean;
  retry?: boolean;
}

interface ChatPanelProps {
  locale: Locale;
  sourceId: string;
  sourceKind: SourceKind;
  sourceTitle: string;
  hasAnnotations: boolean;
  turns: Turn[];
  insights: Insight[];
  chatSessions: SourceSummary[];
  documentSessions: { id?: string; title: string }[];
  currentSessionId?: string;
  onNewSession: () => void;
  onSwitchSession: (id?: string) => void;
  onDeleteSession: (id: string) => void;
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
  onRegenerateTurn: (turn: Turn) => void;
  onSwitchTurnRevision: (turnId: string, index: number) => void;
  onWithdrawPending?: () => void;
  onDeleteTurn: (turnId: string) => void;
  onClearTurns: () => void;
  onSwitchSourceToChat: (sourceId: string) => void;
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
  partialThinking: string;
  thinkingSeconds: number;
  partial: string;
  queuedQuestions: QueuedQuestion[];
  onRemoveQueued: (id: string) => void;
  onStartQueued: (item: QueuedQuestion) => void;
  preview?: { input: Question; context: ContextPreview };
  lastContext?: { input: Question; context: ContextPreview };
  distillPreview?: { input: Question; context: ContextPreview };
  distillCard?: { text: string; provenance: CardProvenance };
  distillPartial?: string;
  evidence?: Citation;
  chatError?: string;
  onRetryError?: () => void;
  onDismissError?: () => void;
  onSelectCitation: (c: Citation) => void;
  onCloseEvidence: () => void;
  onClearSelection: () => void;
  onSubmitQuestion: (text: string, autoSend: boolean) => void;
  onConfirmAsk: (edits: PreviewEdits) => void;
  onCancelAsk: () => void;
  onStopStream: () => void;
  onSaveInsight: (turnId: string, text: string) => void;
  onInsertInsightToNote: (markdown: string) => void;
  onOpenSavedTab: () => void;
  onPreviewDistill: () => void;
  onConfirmDistill: () => void;
  onCancelDistill: () => void;
  onDismissDistillCard: () => void;
  onLocateCitation: (citation: Citation) => void;
  onOpenWebCitationUrl?: (url: string) => void;
  onImportWebCitation?: (url: string) => void;
  onAttachImage?: (payload: DraggedImagePayload & { file?: File }) => void;
  onOpenModelSettings: () => void;
}

export type PreviewEdits = Pick<Question, 'question' | 'excludeCitationIds' | 'includeHistory' | 'includeImages' | 'includeDocument' | 'includeNotes' | 'includeLibrary' | 'webSearch'>;

export function ChatPanel({
  locale, sourceId, sourceKind, sourceTitle, hasAnnotations, turns, insights, chatSessions, hubStatus, token, busy,
  documentSessions, currentSessionId, onNewSession, onSwitchSession, onDeleteSession,
  ephemeralMode, onToggleEphemeral, streamStatus, streamSteps, focusComposerSeq, replacingTurnId,
  onEditTurn, onRegenerateTurn, onSwitchTurnRevision, onWithdrawPending, onDeleteTurn, onClearTurns, onSwitchSourceToChat,
  activeModel, onSelectModel, reasoningEffort, onChangeReasoningEffort,
  selection, question, setQuestion, streaming, pendingQuestion, pendingSelection,
  partialThinking, thinkingSeconds, partial, queuedQuestions, onRemoveQueued, onStartQueued,
  preview, lastContext, distillPreview, distillCard, distillPartial, evidence, chatError, onRetryError, onDismissError,
  onSelectCitation, onCloseEvidence, onClearSelection, onSubmitQuestion,
  onConfirmAsk, onCancelAsk, onStopStream, onSaveInsight, onInsertInsightToNote, onOpenSavedTab,
  onPreviewDistill, onConfirmDistill, onCancelDistill,
  onDismissDistillCard, onLocateCitation, onOpenWebCitationUrl, onImportWebCitation, onAttachImage, onOpenModelSettings,
}: ChatPanelProps) {
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [showLastContext, setShowLastContext] = useState(false);
  const [draftQuestion, setDraftQuestion] = useState('');
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [includeHistory, setIncludeHistory] = useState(true);
  const [includeImages, setIncludeImages] = useState(true);
  const [includeDocument, setIncludeDocument] = useState(true);
  const [includeNotes, setIncludeNotes] = useState(false);
  const [includeLibrary, setIncludeLibrary] = useState(false);
  const [webSearch, setWebSearch] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [copiedPending, setCopiedPending] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState('');
  const [hoveredRail, setHoveredRail] = useState<{ id: string; index: number; top: number } | null>(null);
  const [imageDropActive, setImageDropActive] = useState(false);
  const shownContext = preview ?? (showLastContext ? lastContext : undefined);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const turnRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const streamingTurnRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const programmaticScrollRef = useRef(false);
  const prevStreamingRef = useRef(streaming);

  useEffect(() => {
    if (!preview) return;
    setDraftQuestion(preview.input.question);
    setExcludedIds(new Set(preview.input.excludeCitationIds ?? []));
    setIncludeHistory(preview.input.includeHistory !== false);
    setIncludeImages(preview.input.includeImages !== false);
    setIncludeDocument(preview.input.includeDocument !== false);
    setIncludeNotes(preview.input.includeNotes === true);
    setIncludeLibrary(preview.input.includeLibrary === true);
    setWebSearch(preview.input.webSearch === true);
  }, [preview]);

  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (modelMenuRef.current && !modelMenuRef.current.contains(e.target as Node)) {
        setModelMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [modelMenuOpen]);

  useEffect(() => {
    if (!focusComposerSeq) return;
    const el = inputRef.current;
    if (!el) return;
    requestAnimationFrame(() => {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }, [focusComposerSeq]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedToBottomRef.current = true;
    setShowScrollBottom(false);
    programmaticScrollRef.current = true;
    if (smooth) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    else el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    window.setTimeout(() => { programmaticScrollRef.current = false; }, smooth ? 320 : 40);
  }, []);

  const handleStreamScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (!programmaticScrollRef.current) {
      if (el.scrollTop < lastScrollTopRef.current - 2) {
        pinnedToBottomRef.current = false;
      } else if (el.scrollHeight - el.scrollTop - el.clientHeight <= 24) {
        pinnedToBottomRef.current = true;
      }
    }
    lastScrollTopRef.current = el.scrollTop;
    setShowScrollBottom(!pinnedToBottomRef.current && el.scrollHeight - el.clientHeight > 80);

    const anchorY = el.getBoundingClientRect().top + el.clientHeight * 0.25;
    let bestId = '';
    let bestDist = Infinity;
    for (const turn of turns) {
      const node = turnRefs.current.get(turn.id);
      if (!node) continue;
      const dist = Math.abs(node.getBoundingClientRect().top - anchorY);
      if (dist < bestDist) { bestDist = dist; bestId = turn.id; }
    }
    if (!replacingTurnId && streaming && pendingQuestion && streamingTurnRef.current) {
      const dist = Math.abs(streamingTurnRef.current.getBoundingClientRect().top - anchorY);
      if (dist < bestDist) bestId = '__streaming__';
    }
    if (bestId) setActiveTurnId(bestId);
  }, [pendingQuestion, replacingTurnId, streaming, turns]);

  useEffect(() => {
    if (streaming && !prevStreamingRef.current && !replacingTurnId) {
      pinnedToBottomRef.current = true;
      setShowScrollBottom(false);
    }
    prevStreamingRef.current = streaming;
  }, [replacingTurnId, streaming]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || (replacingTurnId && streaming)) return;
    if (pinnedToBottomRef.current) {
      programmaticScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      requestAnimationFrame(() => { programmaticScrollRef.current = false; });
      setShowScrollBottom(false);
    } else {
      setShowScrollBottom(el.scrollHeight - el.clientHeight > 80);
    }
  }, [turns.length, partial, partialThinking, replacingTurnId, streaming, streamStatus, distillPartial, distillCard, preview, distillPreview, chatError]);

  const railItems = useMemo(() => {
    const items = turns.map((turn, idx) => {
      const isLive = Boolean(streaming && replacingTurnId === turn.id);
      return {
        id: turn.id,
        index: idx + 1,
        label: isLive && pendingQuestion ? pendingQuestion : turn.question,
        answer: plainTextExcerpt(isLive ? (partial || '') : turn.answer),
        createdAt: turn.createdAt,
        live: isLive,
      };
    });
    if (streaming && pendingQuestion && !replacingTurnId) {
      items.push({
        id: '__streaming__',
        index: turns.length + 1,
        label: pendingQuestion,
        answer: plainTextExcerpt(partial || ''),
        createdAt: undefined,
        live: true,
      });
    }
    return items;
  }, [partial, pendingQuestion, replacingTurnId, streaming, turns]);

  const currentRailId = (activeTurnId && railItems.some(i => i.id === activeTurnId))
    ? activeTurnId
    : (railItems.at(-1)?.id ?? '');
  const hoveredRailIdx = hoveredRail ? railItems.findIndex(i => i.id === hoveredRail.id) : -1;
  const hoveredRailItem = hoveredRailIdx >= 0 ? railItems[hoveredRailIdx] : undefined;

  const jumpToTurn = useCallback((id: string) => {
    const node = id === '__streaming__' ? streamingTurnRef.current : turnRefs.current.get(id);
    if (!node) return;
    pinnedToBottomRef.current = false;
    programmaticScrollRef.current = true;
    node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setActiveTurnId(id);
    window.setTimeout(() => { programmaticScrollRef.current = false; }, 350);
  }, []);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, [question]);

  const triggerSend = (overrideText?: string) => {
    const text = (overrideText ?? question).trim();
    if ((!text && !selection?.imageAsset) || !hubStatus.aiEnabled || preview || (busy && !streaming)) return;
    setShowLastContext(false);
    pinnedToBottomRef.current = true;
    setShowScrollBottom(false);
    onSubmitQuestion(text, true);
  };

  const aiEnabled = hubStatus.aiEnabled;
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
  const effortLevels = activeCaps.reasoningEfforts?.length
    ? activeCaps.reasoningEfforts
    : reasoningProfile(hubStatus.aiProtocol, activeModel || hubStatus.aiModel || '')?.levels;
  const modelLabel = currentOption?.label || currentOption?.id || L(locale, '未配置模型', 'No model');
  const protoLabel = hubStatus.aiProtocol ? protocolBadge(locale, hubStatus.aiProtocol) : '';
  const prompts = suggestedPrompts(locale, sourceKind, hasAnnotations);
  const canSendInput = (Boolean(question.trim()) || Boolean(selection?.imageAsset)) && !preview && (!busy || streaming);
  const sessionTitle = currentSessionId && !ephemeralMode
    ? documentSessions.find(item => item.id === currentSessionId)?.title
    : undefined;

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
      <div className="chat-header">
        <div className="chat-header-group">
          <button type="button" className="tool-btn" disabled={busy || streaming || ephemeralMode} onClick={onNewSession}>
            <Plus size={14} strokeWidth={1.7} />
            <span>{L(locale, '新会话', 'New chat')}</span>
          </button>
          <button
            type="button"
            className="tool-btn"
            aria-pressed={showHistory}
            onClick={() => setShowHistory(v => !v)}
            title={sessionTitle || t(locale, 'chat.history')}
            aria-label={sessionTitle ? L(locale, `会话历史，当前会话 ${sessionTitle}`, `Chat history, current conversation ${sessionTitle}`) : t(locale, 'chat.history')}
          >
            <History size={14} strokeWidth={1.7} />
            <span className="chat-header-session-title">{sessionTitle || t(locale, 'chat.history')}</span>
          </button>
          <button
            type="button"
            className={`tool-btn${ephemeralMode ? ' active-saved' : ''}`}
            aria-pressed={ephemeralMode}
            disabled={busy || streaming || Boolean(preview || distillPreview) || queuedQuestions.length > 0}
            onClick={onToggleEphemeral}
            title={t(locale, 'chat.tempHint')}
          >
            <MessageSquareDashed size={14} strokeWidth={1.7} /> {t(locale, 'chat.temp')}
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
              onClick={onPreviewDistill}
              title={L(locale, '将多轮对话提炼为结构化知识卡并自动收录', 'Distill conversation into a saved Knowledge Card')}
            >
              <Layers size={14} strokeWidth={1.7} /> {t(locale, 'chat.distill')}
            </button>
          )}
          {turns.length > 0 && (
            <button
              type="button"
              className={`icon-btn sm${confirmClear ? ' danger' : ''}`}
              disabled={busy}
              title={confirmClear ? t(locale, 'chat.clearConfirm') : t(locale, 'chat.clear')}
              aria-label={confirmClear ? t(locale, 'chat.clearConfirm') : t(locale, 'chat.clear')}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmClear(true);
                  setTimeout(() => setConfirmClear(false), 3000);
                } else {
                  setConfirmClear(false);
                  onClearTurns();
                }
              }}
            >
              <Trash2 size={14} strokeWidth={1.7} />
            </button>
          )}
        </div>
      </div>

      {ephemeralMode && (
        <div className="chat-temp-banner">
          <MessageSquareDashed size={13} />
          <span>{t(locale, 'chat.tempHint')}</span>
        </div>
      )}

      {showHistory && (
        <div className="chat-history-drawer" role="region" aria-label={L(locale, '历史聊天记录', 'Chat history')}>
          <div className="section-head">
            <strong>{L(locale, '历史聊天记录', 'Chat History')}</strong>
            <button type="button" className="icon-btn xs" onClick={() => setShowHistory(false)} aria-label={L(locale, '关闭历史', 'Close history')}>
              <X size={13} />
            </button>
          </div>
          <div className="history-group">
            <div className="history-group-label">{L(locale, '当前资料的会话', 'Conversations in this document')}</div>
            <div className="history-list">
              {documentSessions.map(item => (
                <div key={item.id ?? 'original'} className={`chat-session-item${item.id === currentSessionId ? ' active' : ''}`}>
                  <button
                    type="button"
                    className="chat-session-main"
                    disabled={busy || streaming || ephemeralMode}
                    aria-current={item.id === currentSessionId}
                    onClick={() => { setShowHistory(false); onSwitchSession(item.id); }}
                  >
                    <span className="chat-session-title">{item.title}</span>
                  </button>
                  {item.id && <button
                    type="button"
                    className="icon-btn xs danger"
                    disabled={busy || streaming || ephemeralMode}
                    aria-label={L(locale, `删除会话 ${item.title}`, `Delete conversation ${item.title}`)}
                    onClick={() => onDeleteSession(item.id!)}
                  ><Trash2 size={12} /></button>}
                </div>
              ))}
            </div>
          </div>
          {turns.length > 0 && !ephemeralMode && (
            <div className="history-group">
              <div className="history-group-label">{L(locale, '当前会话目录', 'Current conversation outline')}</div>
              <div className="history-list">
                {turns.map((turn, idx) => (
                  <button
                    key={turn.id}
                    type="button"
                    className="history-turn-jump"
                    onClick={() => {
                      setShowHistory(false);
                      jumpToTurn(turn.id);
                    }}
                  >
                    <span className="mono muted">#{idx + 1}</span>
                    <span className="history-turn-q">{turn.question}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {chatSessions.some(item => item.id !== sourceId) && (
            <div className="history-group">
              <div className="history-group-label">{L(locale, '其他资料', 'Other documents')}</div>
              <div className="history-list">
                {chatSessions.filter(item => item.id !== sourceId).map(item => (
                  <div key={item.id} className="chat-session-item">
                    <button
                      type="button"
                      className="chat-session-main"
                      onClick={() => { setShowHistory(false); onSwitchSourceToChat(item.id); }}
                    >
                      <span className={`kind-icon kind-${item.kind}`}>
                        {item.kind === 'pdf' ? <BookOpen size={12} /> : item.kind === 'web' ? <Globe size={12} /> : <FileText size={12} />}
                      </span>
                      <div className="chat-session-copy">
                        <span className="chat-session-title">{item.title}</span>
                        {item.lastQuestion && <span className="chat-session-last muted">{item.lastQuestion}</span>}
                      </div>
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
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
        <div ref={scrollRef} className={`chat-stream${railItems.length >= 2 ? ' has-rail' : ''}`} onScroll={handleStreamScroll}>
          {!aiEnabled && (
            <div className="chat-empty-state">
              <h3>{L(locale, '配置问答模型', 'Configure an AI Model')}</h3>
              <button type="button" className="primary" onClick={onOpenModelSettings}>
                <Settings2 size={14} /> {L(locale, '打开模型设置', 'Open Model Settings')}
              </button>
            </div>
          )}

          {aiEnabled && turns.length === 0 && !streaming && !preview && (
            <div className="chat-empty-state">
              <h3>{L(locale, 'How can I help you today?', 'How can I help you today?')}</h3>
              <div className="chat-starters">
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

          {turns.map(turn => {
            const isReplacing = Boolean(streaming && replacingTurnId === turn.id);
            return (
              <div
                key={turn.id}
                ref={el => { if (el) turnRefs.current.set(turn.id, el); else turnRefs.current.delete(turn.id); }}
              >
                <ChatTurnItem
                  locale={locale}
                  turn={turn}
                  savedCount={insights.filter(item => item.turnId === turn.id).length}
                  busy={busy}
                  ephemeral={ephemeralMode}
                  isReplacing={isReplacing}
                  liveQuestion={isReplacing ? pendingQuestion : undefined}
                  streamStatus={isReplacing ? streamStatus : undefined}
                  streamSteps={isReplacing ? streamSteps : undefined}
                  partialThinking={isReplacing ? partialThinking : undefined}
                  thinkingSeconds={isReplacing ? thinkingSeconds : undefined}
                  partial={isReplacing ? partial : undefined}
                  onCite={onSelectCitation}
                  onLocate={onLocateCitation}
                  onOpenWebUrl={onOpenWebCitationUrl}
                  onSave={text => onSaveInsight(turn.id, text)}
                  onEdit={nextQ => onEditTurn(turn, nextQ)}
                  onRegenerate={() => onRegenerateTurn(turn)}
                  onSwitchRevision={idx => onSwitchTurnRevision(turn.id, idx)}
                  onDelete={() => onDeleteTurn(turn.id)}
                  onOpenSaved={onOpenSavedTab}
                />
              </div>
            );
          })}

          {streaming && !replacingTurnId && (
            <div className="chat-turn" ref={streamingTurnRef}>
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
                          void navigator.clipboard?.writeText(pendingQuestion).then(() => {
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
                  locale={locale}
                  streamStatus={streamStatus}
                  streamSteps={streamSteps}
                  partialThinking={partialThinking}
                  thinkingSeconds={thinkingSeconds}
                  partial={partial}
                />
              </div>
            </div>
          )}

          {distillPreview && (
            <div className="chat-inline-card">
              <div className="section-head">
                <strong>{L(locale, '确认提炼知识卡上下文', 'Confirm Knowledge Card Context')}</strong>
                <span className="mono muted">
                  {L(locale, `${distillPreview.context.history.length} 轮问答 · ${distillPreview.context.citations.length} 段证据`, `${distillPreview.context.history.length} turns · ${distillPreview.context.citations.length} sources`)}
                </span>
              </div>
              <div className="actions">
                <button type="button" className="primary" disabled={busy} onClick={onConfirmDistill}>{L(locale, '开始提炼', 'Distill')}</button>
                <button type="button" onClick={onCancelDistill}>{busy ? L(locale, '停止', 'Stop') : L(locale, '取消', 'Cancel')}</button>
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
                <button type="button" className="icon-btn xs" disabled={busy} onClick={onDismissDistillCard} aria-label={L(locale, '关闭', 'Close')}>
                  <X size={13} />
                </button>
              </div>
              <RichText
                locale={locale}
                text={distillPartial ?? distillCard?.text ?? ''}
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
              {onRetryError && !busy && (
                <div className="actions">
                  <button type="button" className="chat-action-btn" onClick={onRetryError}>
                    <RotateCcw size={12} /> {t(locale, 'chat.retry')}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {railItems.length >= 2 && (
          <nav
            ref={railRef}
            className="chat-turn-rail"
            aria-label={L(locale, '对话节点索引', 'Conversation turn index')}
            onMouseLeave={() => setHoveredRail(null)}
            onBlur={e => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHoveredRail(null);
            }}
          >
            <div className="chat-turn-ticks">
              {railItems.map((item, idx) => {
                const isHovered = hoveredRailIdx === idx;
                const isNear = hoveredRailIdx >= 0 && Math.abs(hoveredRailIdx - idx) === 1;
                const updateHover = (target: HTMLButtonElement) => {
                  const railRect = railRef.current?.getBoundingClientRect();
                  const tickRect = target.getBoundingClientRect();
                  if (!railRect) return;
                  const rawTop = tickRect.top - railRect.top + tickRect.height / 2;
                  const pad = Math.min(64, railRect.height / 2);
                  const maxTop = Math.max(pad, railRect.height - pad);
                  setHoveredRail({
                    id: item.id,
                    index: item.index,
                    top: Math.max(pad, Math.min(maxTop, rawTop)),
                  });
                };
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`chat-turn-tick${item.id === currentRailId ? ' active' : ''}${item.live ? ' live' : ''}${isHovered ? ' hovered' : ''}${isNear ? ' near' : ''}`}
                    aria-label={`${item.index} of ${railItems.length}: ${item.label}`}
                    onMouseEnter={e => updateHover(e.currentTarget)}
                    onFocus={e => updateHover(e.currentTarget)}
                    onClick={() => jumpToTurn(item.id)}
                  >
                    <span className="chat-turn-bar" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
            {hoveredRailItem && hoveredRail && (() => {
              const excerpt = hoveredRailItem.answer
                || (hoveredRailItem.live ? L(locale, '正在生成回答…', 'Generating response…') : '');
              const timeLabel = hoveredRailItem.live
                ? L(locale, '生成中…', 'Live')
                : formatTurnTime(hoveredRailItem.createdAt, locale);
              return (
                <div
                  className={`chat-turn-tooltip${hoveredRailItem.id === currentRailId ? ' active' : ''}${hoveredRailItem.live ? ' live' : ''}`}
                  style={{ top: hoveredRail.top }}
                  role="tooltip"
                >
                  <div className="chat-turn-tooltip-title">{hoveredRailItem.label}</div>
                  {excerpt && <div className="chat-turn-tooltip-excerpt">{excerpt}</div>}
                  <div className="chat-turn-tooltip-foot">
                    <span className="tabular">{hoveredRailItem.index} of {railItems.length}</span>
                    {timeLabel && <span className="chat-turn-tooltip-time tabular">{timeLabel}</span>}
                  </div>
                </div>
              );
            })()}
          </nav>
        )}

        {showScrollBottom && (
          <button
            type="button"
            className="chat-scroll-bottom-btn"
            onClick={() => scrollToBottom(true)}
            title={L(locale, '回到底部继续跟随', 'Jump to bottom')}
          >
            <ArrowDown size={13} />
            <span>{L(locale, '回到底部', 'Latest')}</span>
          </button>
        )}
      </div>

      {aiEnabled && (
        <div className="chat-composer-wrap">
          {queuedQuestions.length > 0 && (
            <div className="queued-strip" aria-label={L(locale, '待发送问题队列', 'Queued follow-ups')}>
              {queuedQuestions.map(item => (
                <div key={item.input.id} className="queued-chip">
                  <span className="queued-badge">{item.retry ? L(locale, '待重试', 'Retry') : L(locale, '待发送', 'Queued')}</span>
                  <span className="queued-text" title={item.input.question}>{item.input.question}</span>
                  {!busy && !preview && <button type="button" className="chat-action-btn" onClick={() => onStartQueued(item)}>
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

          {shownContext && (
            <div className="chat-preview-popover">
              <div className="section-head">
                <strong>{preview ? L(locale, '审阅与微调发送内容', 'Review & Edit Before Sending') : L(locale, '上次发送的上下文', 'Last sent context')}</strong>
                <span className="mono muted">
                  {preview
                    ? L(locale, `${shownContext.context.citations.length - excludedIds.size}/${shownContext.context.citations.length} 证据`, `${shownContext.context.citations.length - excludedIds.size}/${shownContext.context.citations.length} excerpts`)
                    : L(locale, `${shownContext.context.citations.length} 证据 · ${shownContext.context.history.length} 历史`, `${shownContext.context.citations.length} excerpts · ${shownContext.context.history.length} turns`)}
                </span>
              </div>
              {shownContext.context.delivery?.label && <div className="muted">{L(locale, '接收方', 'Recipient')} · {shownContext.context.delivery.label}</div>}
              {shownContext.input.livePage && <div className="muted preview-question" title={shownContext.input.livePage.url}>
                {L(locale, '在线页面', 'Live page')} · {shownContext.input.livePage.title || shownContext.input.livePage.url}
              </div>}
              {preview ? (
                <textarea
                  className="preview-edit-input"
                  rows={2}
                  value={draftQuestion}
                  aria-label={L(locale, '编辑本次发送问题', 'Edit prompt before sending')}
                  onChange={e => setDraftQuestion(e.target.value)}
                />
              ) : (
                <p className="preview-question">{shownContext.input.question}</p>
              )}
              {shownContext.input.model && (
                <div className="muted">
                  {shownContext.input.model}
                  {shownContext.input.reasoningEffort && shownContext.input.reasoningEffort !== 'auto'
                    && ` · ${locale === 'en' ? EFFORT_FULL_EN[shownContext.input.reasoningEffort] : REASONING_LABELS[shownContext.input.reasoningEffort]}`}
                </div>
              )}
              {preview && (
                <div className="preview-opt-strip">
                  {shownContext.context.history.length > 0 && (
                    <label className="preview-check-row">
                      <input type="checkbox" checked={includeHistory} onChange={e => setIncludeHistory(e.target.checked)} />
                      <span>{L(locale, `附带最近 ${shownContext.context.history.length} 轮对话`, `Include ${shownContext.context.history.length} recent turns`)}</span>
                    </label>
                  )}
                  {shownContext.context.imageAssets.length > 0 && (
                    <label className="preview-check-row">
                      <input type="checkbox" checked={includeImages} onChange={e => setIncludeImages(e.target.checked)} />
                      <span>{L(locale, `附带 ${shownContext.context.imageAssets.length} 张截图`, `Include ${shownContext.context.imageAssets.length} images`)}</span>
                    </label>
                  )}
                  {shownContext.context.toolScope && <>
                    <label className="preview-check-row">
                      <input type="checkbox" checked={includeDocument && !excludedIds.size} disabled={excludedIds.size > 0} onChange={e => setIncludeDocument(e.target.checked)} />
                      <span>{L(locale, '允许继续检索当前资料全文', 'Allow searching the full current document')}</span>
                    </label>
                    <label className="preview-check-row">
                      <input type="checkbox" checked={includeNotes && !excludedIds.size} disabled={excludedIds.size > 0} onChange={e => setIncludeNotes(e.target.checked)} />
                      <span>{L(locale, '允许读取手写笔记和更多批注', 'Allow reading handwritten notes and more annotations')}</span>
                    </label>
                    <label className="preview-check-row">
                      <input type="checkbox" checked={includeLibrary && !excludedIds.size} disabled={excludedIds.size > 0} onChange={e => setIncludeLibrary(e.target.checked)} />
                      <span>{L(locale, '允许检索资料库中的其他资料', 'Allow searching other library documents')}</span>
                    </label>
                    <label className="preview-check-row">
                      <input type="checkbox" checked={webSearch} onChange={e => setWebSearch(e.target.checked)} />
                      <span>{L(locale, '允许向外部服务发送搜索词及读取网页', 'Allow sending queries to a search provider and fetching webpages')}</span>
                    </label>
                  </>}
                </div>
              )}
              <div className="preview-details-scroll">
                {shownContext.context.citations.map(c => {
                  const checked = !excludedIds.has(c.id);
                  return (
                    <div key={c.id} className="mini-detail-row">
                      {preview && (
                        <label className="mini-detail-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            aria-label={c.id}
                            onChange={e => {
                              setExcludedIds(prev => {
                                const next = new Set(prev);
                                if (e.target.checked) next.delete(c.id);
                                else next.add(c.id);
                                return next;
                              });
                            }}
                          />
                        </label>
                      )}
                      <details className="mini-detail">
                        <summary>
                          <span className={`mono${c.id.startsWith('W') ? ' web-ref' : ''}`}>{c.id}</span> · {evidenceLabel(locale, c.kind)}
                          {c.title ? ` · ${c.title}` : ''}
                        </summary>
                        <div className="evidence-body compact">{c.text}</div>
                      </details>
                    </div>
                  );
                })}
                {!preview && shownContext.context.history.length > 0 && (
                  <details className="mini-detail">
                    <summary>{L(locale, `最近 ${shownContext.context.history.length} 轮对话`, `Last ${shownContext.context.history.length} turns`)}</summary>
                    {shownContext.context.history.map(({ question, answer }, i) => <pre key={i}>{question}{'\n\n'}{answer}</pre>)}
                  </details>
                )}
                {shownContext.context.imageAssets.length > 0 && (!preview || includeImages) && (
                  <div className="preview-img-strip">
                    {shownContext.context.imageAssets.filter(asset => !preview || shownContext.context.citations.some(c => c.anchor?.imageAsset === asset && !excludedIds.has(c.id))).map(asset => (
                      <AssetImage key={asset} asset={asset} token={token} locale={locale} />
                    ))}
                  </div>
                )}
              </div>
              <div className="actions">
                {preview ? <>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !draftQuestion.trim()}
                    onClick={() => onConfirmAsk({
                      question: draftQuestion.trim(),
                      excludeCitationIds: [...excludedIds],
                      includeHistory,
                      includeImages,
                      includeDocument,
                      includeNotes,
                      includeLibrary,
                      webSearch,
                    })}
                  >
                    {draftQuestion.trim() !== preview.input.question ? L(locale, '更新预览', 'Update preview') : L(locale, '确认发送', 'Confirm Send')}
                  </button>
                  <button type="button" onClick={onCancelAsk}>{L(locale, '返回聊天框', 'Back')}</button>
                </> : <button type="button" onClick={() => setShowLastContext(false)}>{L(locale, '关闭', 'Close')}</button>}
              </div>
            </div>
          )}

          <div className={`chat-composer${streaming ? ' is-streaming' : ''}${imageDropActive ? ' is-drop-image' : ''}`}>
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
                <div className="composer-model-wrap" ref={modelMenuRef}>
                  <button
                    type="button"
                    className={`composer-model-btn${modelMenuOpen ? ' open' : ''}`}
                    onClick={() => setModelMenuOpen(v => !v)}
                    title={L(locale, '快速切换常用对话模型', 'Switch favorite model')}
                    aria-expanded={modelMenuOpen}
                  >
                    <span className="composer-model-label">{modelLabel}</span>
                    <ChevronDown size={12} />
                  </button>
                  {modelMenuOpen && (
                    <div className="composer-model-popover" role="group" aria-label={L(locale, '切换常用模型', 'Switch favorite model')}>
                      <div className="popover-head">
                        <span>{protoLabel || L(locale, '常用模型', 'Favorites')}</span>
                        <span className="muted">
                          {activeCaps.vision
                            ? L(locale, '视觉：当前模型', 'Vision: Active')
                            : hubStatus.aiVisionModel
                              ? L(locale, `视觉：${hubStatus.aiVisionModel}`, `Vision: ${hubStatus.aiVisionModel}`)
                              : L(locale, '无视觉模型', 'No vision model')}
                        </span>
                      </div>
                      <div className="popover-list">
                        {favModels.map(m => {
                          const isSel = m.id === (activeModel || hubStatus.aiModel);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              aria-pressed={isSel}
                              className={`popover-model-item${isSel ? ' active' : ''}`}
                              onClick={() => {
                                onSelectModel(m.id);
                                setModelMenuOpen(false);
                              }}
                            >
                              <div className="popover-model-info">
                                <span className="popover-model-name">{m.label || m.id}</span>
                                <span className="mono muted popover-model-id">{m.id}</span>
                              </div>
                              <div className="popover-model-badges">
                                {m.capabilities?.reasoning && <span className="mini-cap" title={L(locale, '支持深度思考', 'Supports reasoning')}><Brain size={11} /></span>}
                                {m.capabilities?.vision && <span className="mini-cap" title={L(locale, '支持多模态视觉', 'Supports vision')}><ImageIcon size={11} /></span>}
                                {isSel && <Check size={13} className="popover-check" />}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        className="popover-footer-btn"
                        onClick={() => { setModelMenuOpen(false); onOpenModelSettings(); }}
                      >
                        <Settings2 size={12} /> {L(locale, '在设置中管理常用模型…', 'Manage models in Settings…')}
                      </button>
                    </div>
                  )}
                </div>

                {effortLevels?.length && (
                  <ReasoningMenu locale={locale} key={activeModel || hubStatus.aiModel} value={reasoningEffort} levels={effortLevels} onChange={onChangeReasoningEffort} />
                )}

                <button
                  type="button"
                  className={`composer-toggle${shownContext ? ' active' : ''}`}
                  disabled={Boolean(preview) || (!lastContext && (!canSendInput || busy))}
                  onClick={() => {
                    if (canSendInput && !busy && !showLastContext) onSubmitQuestion(question, false);
                    else setShowLastContext(open => !open);
                  }}
                  title={L(locale, '查看发送给模型的内容', 'Inspect what is sent to the model')}
                  aria-expanded={Boolean(shownContext)}
                >
                  <Eye size={13} />
                  <span>{L(locale, '上下文', 'Context')}</span>
                </button>
              </div>

              <div className="composer-right-btns">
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
            ? L(locale, `正在推理${seconds ? ` · ${seconds} 秒` : '…'}`, `Thinking${seconds ? ` · ${seconds}s` : '…'}`)
            : L(locale, `推理过程${seconds ? ` · ${seconds} 秒` : ''}`, `Thought process${seconds ? ` · ${seconds}s` : ''}`)}
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && <div className="thinking-body">{text}</div>}
    </div>
  );
}

function StreamingReplyBody({
  locale, streamStatus, streamSteps, partialThinking, thinkingSeconds, partial,
}: {
  locale: Locale;
  streamStatus?: string;
  streamSteps?: string[];
  partialThinking?: string;
  thinkingSeconds?: number;
  partial?: string;
}) {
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
                  <span className={isActive ? 'ai-shimmer-text' : undefined}>{step}</span>
                </div>
              );
            })}
            {streamStatus && !streamSteps.includes(streamStatus) && (
              <div className="stream-step-item active">
                <span className="ai-live-dot" aria-hidden="true" />
                <span className="ai-shimmer-text">{streamStatus}</span>
              </div>
            )}
          </div>
        ) : streamStatus ? (
          <div className="stream-status-pill">
            <span className="ai-live-dot" aria-hidden="true" />
            <span className="ai-shimmer-text">{streamStatus}</span>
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
          <RichText locale={locale} text={partial} citations={[]} onCite={() => {}} />
          <span className="stream-cursor" aria-hidden="true" />
        </>
      ) : !partialThinking && !streamStatus ? (
        <span className="thinking-live-row" role="status">
          <span className="ai-pulse-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="ai-shimmer-text">{L(locale, '正在准备回答…', 'Preparing response…')}</span>
        </span>
      ) : null}
    </div>
  );
}

function ChatTurnItem({
  locale, turn, savedCount, busy, ephemeral,
  isReplacing, liveQuestion, streamStatus, streamSteps, partialThinking, thinkingSeconds, partial,
  onCite, onLocate, onOpenWebUrl, onSave, onEdit, onRegenerate, onSwitchRevision, onDelete, onOpenSaved,
}: {
  locale: Locale;
  turn: Turn;
  savedCount: number;
  busy: boolean;
  ephemeral?: boolean;
  isReplacing?: boolean;
  liveQuestion?: string;
  streamStatus?: string;
  streamSteps?: string[];
  partialThinking?: string;
  thinkingSeconds?: number;
  partial?: string;
  onCite: (c: Citation) => void;
  onLocate: (c: Citation) => void;
  onOpenWebUrl?: (url: string) => void;
  onSave: (text: string) => void;
  onEdit: (nextQuestion: string) => void;
  onRegenerate: () => void;
  onSwitchRevision: (index: number) => void;
  onDelete: () => void;
  onOpenSaved: () => void;
}) {
  const answerRef = useRef<HTMLDivElement>(null);
  const [copiedQuestion, setCopiedQuestion] = useState(false);
  const [copied, setCopied] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [showRefs, setShowRefs] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(turn.question);

  useEffect(() => {
    if (!editing) setEditDraft(turn.question);
  }, [editing, turn.question]);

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
    onEdit(clean);
  };

  return (
    <div className="chat-turn">
      <div className="chat-user-row">
        <div className="chat-user-stack">
          {editing ? (
            <div className="chat-user-edit-box">
              <textarea
                className="chat-user-edit-input"
                rows={2}
                autoFocus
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
                  className="chat-action-btn"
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
                  {L(locale, '发送', 'Send')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="chat-user-bubble">{displayedQuestion}</div>
              <div className="chat-user-toolbar">
                <button
                  type="button"
                  className="chat-action-btn"
                  onClick={() => {
                    void navigator.clipboard?.writeText(displayedQuestion).then(() => {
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
        {isReplacing ? (
          <StreamingReplyBody
            locale={locale}
            streamStatus={streamStatus}
            streamSteps={streamSteps}
            partialThinking={partialThinking}
            thinkingSeconds={thinkingSeconds}
            partial={partial}
          />
        ) : (
          <div className="chat-ai-body">
            {turn.thinking && <ThinkingBlock locale={locale} text={turn.thinking} />}
            <div ref={answerRef}>
              <RichText locale={locale} text={turn.answer} citations={turn.citations} onCite={onCite} />
            </div>

            <div className="chat-ai-toolbar">
              <button
                type="button"
                className="chat-action-btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(turn.answer).then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  }).catch(() => {});
                }}
              >
                {copied ? <><Check size={12} /> {L(locale, '已复制', 'Copied')}</> : <><Copy size={12} /> {L(locale, '复制', 'Copy')}</>}
              </button>

              <button
                type="button"
                className="chat-action-btn"
                disabled={busy}
                onClick={onRegenerate}
                title={L(locale, '使用当前模型重新生成此轮回答', 'Regenerate reply with current model')}
              >
                <RefreshCw size={12} /> {L(locale, '重新生成', 'Regenerate')}
              </button>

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
                  onSave(part || turn.answer);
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

              <button
                type="button"
                className="chat-action-btn"
                disabled={busy}
                onClick={onDelete}
                title={ephemeral ? L(locale, '移除此条临时对话', 'Remove temporary turn') : L(locale, '删除此轮对话', 'Delete turn')}
              >
                <Trash2 size={12} />
              </button>

              {(totalRevisions > 1 || compactTime) && (
                <div className="chat-ai-meta">
                  {totalRevisions > 1 && (
                    <div className="turn-rev-switcher" role="group" aria-label={L(locale, '切换回答版本', 'Switch response version')}>
                      <button
                        type="button"
                        className="turn-rev-btn"
                        disabled={busy || activeRevision <= 0}
                        onClick={() => onSwitchRevision(activeRevision - 1)}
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
                        onClick={() => onSwitchRevision(activeRevision + 1)}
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

            {showRefs && turn.citations.length > 0 && (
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
                        onOpenWebUrl && (
                          <button type="button" className="chat-action-btn" onClick={() => onOpenWebUrl(c.url!)}>
                            <ExternalLink size={11} /> {L(locale, '打开网页', 'Open')}
                          </button>
                        )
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
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function SavedInsightCard({
  locale, item, turns, busy, onCite, onInsert, onDelete,
}: {
  locale: Locale;
  item: Insight;
  turns: Turn[];
  busy: boolean;
  onCite: (c: Citation) => void;
  onInsert: () => void;
  onDelete: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const isCard = Boolean(item.provenance);
  const parentTurn = item.turnId ? turns.find(t => t.id === item.turnId) : undefined;
  const citations = item.provenance?.citations ?? parentTurn?.citations ?? [];

  return (
    <article className={`saved-card${isCard ? ' is-knowledge-card' : ''}`}>
      <div className="section-head">
        <span className="saved-card-badge">
          {isCard
            ? <><Layers size={12} /> {L(locale, `知识卡 · ${item.provenance!.turnIds.length} 轮提炼`, `Knowledge Card · ${item.provenance!.turnIds.length} turns`)}</>
            : <><Bookmark size={12} /> {L(locale, '问答收录', 'Saved Reply')}</>}
        </span>
        <div className="actions">
          <button
            type="button"
            className="chat-action-btn"
            onClick={() => {
              void navigator.clipboard?.writeText(insightMarkdown(item, turns)).then(() => {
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
          <button type="button" className="icon-btn xs danger" disabled={busy} aria-label={L(locale, '移除收录', 'Remove saved item')} onClick={onDelete}>
            <Trash2 size={12} />
          </button>
        </div>
      </div>

      {parentTurn && <div className="saved-card-q">{parentTurn.question}</div>}

      <RichText locale={locale} text={item.text} citations={citations} onCite={onCite} />

      {item.provenance && item.provenance.turnIds.length > 0 && (
        <details className="mini-detail">
          <summary>{L(locale, `查看依据的 ${item.provenance.turnIds.length} 轮问答`, `Source questions (${item.provenance.turnIds.length})`)}</summary>
          <ul className="saved-turn-list">
            {item.provenance.turnIds.map(id => {
              const q = turns.find(t => t.id === id)?.question;
              return q ? <li key={id}>{q}</li> : null;
            })}
          </ul>
        </details>
      )}
    </article>
  );
}
