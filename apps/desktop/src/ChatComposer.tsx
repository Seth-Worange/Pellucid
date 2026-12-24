import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowUp, Brain, Check, ChevronDown, Image as ImageIcon, RotateCcw, Settings2, Square, WandSparkles } from 'lucide-react';
import { REASONING_LABELS, type AiProtocol, type ModelCapabilities, type ModelOption, type ReasoningEffort } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import type { DraggedImagePayload } from './imageUtils.ts';
import type { ChatModel } from './useChatModel.ts';
import { useComposerPopover } from './useComposerPopover.ts';
import { CliUsageButton } from './CliUsage.tsx';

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
  const {popoverId,triggerRef,popoverRef,togglePopover}=useComposerPopover(38);
  const scaleRef = useRef<HTMLDivElement>(null);
  const keyboardOpen = useRef(false);
  const [previewStep, setPreviewStep] = useState<number | null>(null);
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
          if (togglePopover()) {
            if (keyboardOpen.current) e.currentTarget.querySelector('input')?.focus({ preventScroll: true });
          } else {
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

type Props = {
  locale: Locale;
  models: ChatModel;
  active: boolean;
  busy: boolean;
  streaming: boolean;
  question: string;
  setQuestion: (value: string) => void;
  placeholder: string;
  maxLength?: number;
  canSendInput: boolean;
  triggerSend: () => void;
  onStopStream: () => void;
  onOpenModelSettings: () => void;
  focusComposerSeq?: number;
  imageDropActive?: boolean;
  imageMode?: boolean;
  onGenerateImage?: () => void;
  onAttachImage?: (payload: DraggedImagePayload & { file?: File }) => void;
  children?: ReactNode;
};

export function ChatComposer({
  locale, models, active, busy, streaming, question, setQuestion, placeholder, maxLength,
  canSendInput, triggerSend, onStopStream, onOpenModelSettings, focusComposerSeq,
  imageDropActive, imageMode, onGenerateImage, onAttachImage, children,
}: Props) {
  const { hubStatus, activeModel, onSelectModel, reasoningEffort, onChangeReasoningEffort, effortLevels, usage } = models;
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const modelMenuRef = useRef<HTMLDivElement>(null);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);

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
    const el = inputRef.current;
    if (!active || !el) return;
    if (!question) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, [active, question]);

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
  const modelLabel = currentOption?.label || currentOption?.id || L(locale, '未配置模型', 'No model');
  const protoLabel = hubStatus.aiProtocol ? protocolBadge(locale, hubStatus.aiProtocol) : '';
  return (
    <div data-liquid-glass="navigation" className={`chat-composer${streaming ? ' is-streaming' : ''}${imageDropActive ? ' is-drop-image' : ''}`}>
      {children}
      <textarea
        ref={inputRef}
        className="composer-input"
        rows={1}
        placeholder={placeholder}
        maxLength={maxLength}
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
            if (canSendInput) triggerSend();
          }
        }}
      />

      <div className="composer-bar">
        <div className="composer-left-tools">
          <div className="composer-model-wrap" ref={modelMenuRef}
            onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setModelMenuOpen(false); }}
            onKeyDown={e => {
              if (e.key === 'Escape' && modelMenuOpen) {
                e.preventDefault(); e.stopPropagation(); setModelMenuOpen(false); modelTriggerRef.current?.focus();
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
          {onGenerateImage && <button type="button" className="icon-btn sm composer-image"
            aria-pressed={imageMode} aria-label={L(locale, '生成图片', 'Generate image')}
            title={L(locale,'生成图片 · 使用模型额度','Generate image · Uses model quota')}
            onClick={onGenerateImage}><WandSparkles size={16}/></button>}
          {usage!==undefined && <CliUsageButton usage={usage} locale={locale} streaming={streaming} model={modelLabel}/>}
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
  );
}
