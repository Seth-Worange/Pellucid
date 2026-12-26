import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useUpdateGuard } from './Updates.tsx';
import { L, type Locale } from './i18n.ts';

export const MIN_INSPECTOR_WIDTH = 224;

export function NoteNameInput({ value, locale, save, close }: {
  value: string; locale: Locale; save: (title: string) => Promise<void>; close: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const initial = useRef(value).current;
  const [error, setError] = useState('');
  useUpdateGuard(() => true);
  useLayoutEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  async function finish(cancel = false) {
    const field = input.current;
    if (!field || done.current) return;
    done.current = true;
    const name = field.value.trim();
    if (!cancel && name && name !== initial) {
      field.readOnly = true;
      try { await save(name); }
      catch (err) {
        field.readOnly = false;
        done.current = false;
        setError(err instanceof Error ? err.message : String(err));
        field.focus();
        return;
      }
    }
    close();
  }
  return <input ref={input} className="note-name-input" maxLength={400} defaultValue={initial}
    aria-label={L(locale, '笔记标题', 'Note title')} aria-invalid={!!error} title={error || undefined}
    onDragStart={e => e.stopPropagation()} onBlur={() => void finish()} onKeyDown={e => {
      e.stopPropagation();
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); void finish(e.key === 'Escape'); }
    }} />;
}

export function PaneResizer({ locale, side, value, min, max, defaultValue, onChange, label }: {
  locale: Locale;
  label?: string;
  side: 'left' | 'right';
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange: (next: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const cleanupDragRef = useRef<(() => void) | null>(null);
  useEffect(() => () => { cleanupDragRef.current?.(); }, []);
  const clamp = (width: number) => Math.max(min, Math.min(max, width));
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-orientation="vertical"
      aria-label={label ?? (side === 'left' ? L(locale, '调整左侧栏宽度（双击重置）', 'Resize left sidebar (double-click to reset)') : L(locale, '调整右侧栏宽度（双击重置）', 'Resize right pane (double-click to reset)'))}
      title={L(locale, '拖动调整宽度，双击恢复默认', 'Drag to resize, double-click to reset')}
      className={`pane-resizer is-${side}${dragging ? ' dragging' : ''}`}
      onDoubleClick={() => onChange(clamp(defaultValue))}
      onKeyDown={e => {
        const direction = side === 'left' ? 1 : -1;
        const widths: Record<string, number> = { ArrowLeft: value - direction * 16, ArrowRight: value + direction * 16, Home: min, End: max };
        if (!(e.key in widths)) return;
        e.preventDefault();
        onChange(clamp(widths[e.key]!));
      }}
      onPointerDown={e => {
        if (e.button !== 0 || cleanupDragRef.current) return;
        e.preventDefault();
        const startX = e.clientX;
        const startW = value;
        const el = e.currentTarget;
        const pointer = e.pointerId;
        el.setPointerCapture(pointer);
        setDragging(true);
        document.body.classList.add('is-resizing-pane');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        let frame = 0;
        let pending = startW;
        let applied = startW;
        const apply = () => {
          frame = 0;
          if (applied === pending) return;
          applied = pending;
          onChange(applied);
        };
        const onMove = (ev: PointerEvent) => {
          if (ev.pointerId !== pointer) return;
          const delta = side === 'left' ? ev.clientX - startX : startX - ev.clientX;
          pending = clamp(Math.round(startW + delta));
          if (!frame) frame = requestAnimationFrame(apply);
        };
        const onUp = (ev?: PointerEvent) => {
          if (ev && ev.pointerId !== pointer) return;
          cancelAnimationFrame(frame);
          cleanupDragRef.current = null;
          document.body.classList.remove('is-resizing-pane');
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          el.removeEventListener('pointermove', onMove);
          el.removeEventListener('pointerup', onUp);
          el.removeEventListener('pointercancel', onUp);
          el.removeEventListener('lostpointercapture', onUp);
          if (ev) {
            apply();
            setDragging(false);
          }
        };
        cleanupDragRef.current = onUp;
        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onUp);
        el.addEventListener('lostpointercapture', onUp);
      }}
    />
  );
}
