import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { HIGHLIGHT_COLORS } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, HighlightColor } from '../../../shared/protocol.ts';

export type FloatingToolbarState =
  | { mode: 'create'; rect: { left: number; right: number; top: number; bottom: number }; anchor: Anchor }
  | { mode: 'edit'; rect: { left: number; right: number; top: number; bottom: number }; annotation: Annotation };

const SWATCH_META: Record<HighlightColor, { label: string; dot: string; ring: string }> = {
  amber: { label: '琥珀黄高亮', dot: '#f0b429', ring: 'rgba(240, 180, 41, 0.34)' },
  sage: { label: '苔藓绿高亮', dot: '#28a96e', ring: 'rgba(40, 169, 110, 0.34)' },
  sky: { label: '晴空蓝高亮', dot: '#2b88eb', ring: 'rgba(43, 136, 235, 0.34)' },
  rose: { label: '珊瑚红高亮', dot: '#e45c70', ring: 'rgba(228, 92, 112, 0.34)' },
};

interface Props {
  state: FloatingToolbarState | null;
  busy: boolean;
  onHighlight: (color: HighlightColor) => void;
  onComment: () => void;
  onAskAI: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function FloatingToolbar({ state, busy, onHighlight, onComment, onAskAI, onDelete, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });

  useLayoutEffect(() => {
    if (!state || !ref.current) return;
    const width = ref.current.offsetWidth || 206;
    const height = ref.current.offsetHeight || 42;
    const center = (state.rect.left + state.rect.right) / 2;
    const left = Math.max(10, Math.min(center - width / 2, window.innerWidth - width - 10));
    // Place snugly above selection (gap 10px); flip below if near the top window bar
    const preferTop = state.rect.top - height - 10;
    const top = preferTop >= 48 ? preferTop : Math.min(window.innerHeight - height - 10, state.rect.bottom + 10);
    setPos({ left, top });
  }, [state]);

  useEffect(() => {
    if (!state) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [onClose, state]);

  if (!state) return null;
  const activeColor = state.mode === 'edit' ? (state.annotation.color || 'amber') : null;

  // Render in document.body so no ancestor backdrop-filter/transform can offset position: fixed
  return createPortal(
    <div
      ref={ref}
      className="glass-toolbar"
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}
      role="toolbar"
      aria-label="高亮与批注工具栏"
    >
      <div className="glass-swatches">
        {HIGHLIGHT_COLORS.map(color => (
          <button
            key={color}
            type="button"
            className="glass-swatch"
            disabled={busy}
            title={SWATCH_META[color].label}
            aria-label={SWATCH_META[color].label}
            aria-pressed={activeColor === color}
            style={{
              ['--dot' as string]: SWATCH_META[color].dot,
              ['--ring' as string]: SWATCH_META[color].ring,
            }}
            onClick={() => onHighlight(color)}
          />
        ))}
      </div>
      <span className="glass-divider" />
      <button
        type="button"
        className="glass-action comment"
        disabled={busy}
        title={state.mode === 'edit' ? '编辑批注' : '添加批注'}
        aria-label={state.mode === 'edit' ? '编辑批注' : '添加批注'}
        onClick={onComment}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          <path d="M8 10h8" />
          <path d="M8 14h5" />
        </svg>
      </button>
      {state.mode === 'create' ? (
        <button
          type="button"
          className="glass-action ai"
          disabled={busy}
          title="向 AI 提问"
          aria-label="向 AI 提问"
          onClick={onAskAI}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3.2c1.15 4.55 4.25 7.65 8.8 8.8-4.55 1.15-7.65 4.25-8.8 8.8-1.15-4.55-4.25-7.65-8.8-8.8 4.55-1.15 7.65-4.25 8.8-8.8Z" />
            <circle cx="12" cy="12" r="1.45" fill="currentColor" stroke="none" />
          </svg>
        </button>
      ) : (
        <button
          type="button"
          className="glass-action danger"
          disabled={busy}
          title="删除高亮"
          aria-label="删除高亮"
          onClick={onDelete}
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h18" />
            <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
            <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
          </svg>
        </button>
      )}
    </div>,
    document.body,
  );
}
