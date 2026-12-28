import { ReasoningIcon } from './action-icons.ts';
import { useRef, useState, type CSSProperties } from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import { REASONING_LABELS, type ReasoningEffort } from './protocol.ts';
import { useComposerPopover } from './useComposerPopover.ts';
import './reasoning-menu.css';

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

export function ReasoningMenu({
  locale, value, levels, modelLabel, onChange,
}: {
  locale: 'zh' | 'en';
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
  const resetLabel = locale === 'en' ? 'Restore default reasoning effort' : '恢复默认思考强度';
  const title = (locale === 'en' ? 'Reasoning effort: ' : '思考强度：') + fullLabel;
  const shortLabel = (level: ReasoningEffort) => (locale === 'en' ? EFFORT_SHORT[level][1] : EFFORT_SHORT[level][0]);

  return (
    <div className="effort-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`effort-trigger level-${current}`}
        popoverTarget={popoverId}
        aria-haspopup="dialog"
        aria-label={title}
        title={title}
        onClick={e => { keyboardOpen.current = e.detail === 0; }}
      >
        <ReasoningIcon size={15} strokeWidth={1.9} />
        <span>{shortLabel(current)}</span>
        <ChevronDown size={11} className="effort-chevron" />
      </button>

      <div ref={popoverRef} id={popoverId} popover="auto" data-liquid-glass="popover" className="effort-popover" data-effort={current}
        style={{ '--effort-steps': steps.length } as CSSProperties}
        role="dialog" aria-label={locale === 'en' ? 'Adjust reasoning effort' : '调整思考强度'}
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
            aria-label={locale === 'en' ? 'Reasoning effort slider' : '思考强度滑块'} aria-valuetext={fullLabel}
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
