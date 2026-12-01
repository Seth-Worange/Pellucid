import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ListPlus } from 'lucide-react';
import { HIGHLIGHT_COLORS } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, HighlightColor } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';
import { usePresence } from './motion.tsx';

export type FloatingToolbarState =
  | { mode: 'create'; rect: { left: number; right: number; top: number; bottom: number }; anchor: Anchor }
  | { mode: 'edit'; rect: { left: number; right: number; top: number; bottom: number }; annotation: Annotation };

const SWATCH_META: Record<HighlightColor, { zh: string; en: string; dot: string; ring: string }> = {
  amber: { zh: '琥珀黄高亮', en: 'Amber highlight', dot: '#f0b429', ring: 'rgba(240, 180, 41, 0.34)' },
  sage: { zh: '苔藓绿高亮', en: 'Sage highlight', dot: '#28a96e', ring: 'rgba(40, 169, 110, 0.34)' },
  sky: { zh: '晴空蓝高亮', en: 'Sky highlight', dot: '#2b88eb', ring: 'rgba(43, 136, 235, 0.34)' },
  rose: { zh: '珊瑚红高亮', en: 'Rose highlight', dot: '#e45c70', ring: 'rgba(228, 92, 112, 0.34)' },
};

interface Props {
  locale: Locale;
  state: FloatingToolbarState | null;
  busy: boolean;
  onHighlight: (color: HighlightColor) => void;
  onComment: () => void;
  onAskAI: () => void;
  onCollect?: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function FloatingToolbar({ locale, state: liveState, busy, onHighlight, onComment, onAskAI, onCollect, onDelete, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });
  const { value: state, closing } = usePresence(liveState, 130);

  useLayoutEffect(() => {
    if (!liveState || !ref.current) return;
    const width = ref.current.offsetWidth || 206;
    const height = ref.current.offsetHeight || 42;
    const center = (liveState.rect.left + liveState.rect.right) / 2;
    const left = Math.max(10, Math.min(center - width / 2, window.innerWidth - width - 10));
    const preferTop = liveState.rect.top - height - 10;
    const top = preferTop >= 48 ? preferTop : Math.min(window.innerHeight - height - 10, liveState.rect.bottom + 10);
    setPos({ left, top });
  }, [liveState]);

  useEffect(() => {
    if (!liveState) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (target?.closest?.('[data-keep-selection="true"]')) return;
      if (ref.current && !ref.current.contains(target)) onClose();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [onClose, liveState]);

  if (!state) return null;
  const activeColor = state.mode === 'edit' ? (state.annotation.color || 'amber') : null;
  const commentLabel = state.mode === 'edit'
    ? L(locale, '编辑批注', 'Edit note')
    : L(locale, '添加批注', 'Add note');

  return createPortal(
    <div
      ref={ref}
      className="glass-toolbar"
      data-state={closing ? 'closed' : 'open'}
      style={{ left: pos.left, top: pos.top }}
      onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }}
      role="toolbar"
      aria-label={L(locale, '高亮与批注工具栏', 'Highlight and annotation toolbar')}
    >
      <div className="glass-swatches">
        {HIGHLIGHT_COLORS.map(color => {
          const meta = SWATCH_META[color];
          const label = locale === 'en' ? meta.en : meta.zh;
          return (
            <button
              key={color}
              type="button"
              className="glass-swatch"
              disabled={busy}
              title={label}
              aria-label={label}
              aria-pressed={activeColor === color}
              style={{
                ['--dot' as string]: meta.dot,
                ['--ring' as string]: meta.ring,
              }}
              onClick={() => onHighlight(color)}
            />
          );
        })}
      </div>
      <span className="glass-divider" />
      {onCollect && <button type="button" className="glass-action" disabled={busy} onClick={onCollect}
        aria-label={L(locale, '加入整理', 'Add to materials')} title={L(locale, '加入整理', 'Add to materials')}>
        <ListPlus size={16} strokeWidth={1.8} />
      </button>}
      <button
        type="button"
        className="glass-action comment"
        disabled={busy}
        title={commentLabel}
        aria-label={commentLabel}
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
          title={L(locale, '向 AI 提问', 'Ask AI')}
          aria-label={L(locale, '向 AI 提问', 'Ask AI')}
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
          title={L(locale, '删除高亮', 'Delete highlight')}
          aria-label={L(locale, '删除高亮', 'Delete highlight')}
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
