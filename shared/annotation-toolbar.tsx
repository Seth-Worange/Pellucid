import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ListPlus, MessageSquareText, NotebookPen, PenLine, Sparkle, Trash2, type LucideIcon } from 'lucide-react';
import { HIGHLIGHT_COLORS, SHAPE_COLORS, type HighlightColor } from './protocol.ts';
import './annotation-toolbar.css';

export type ToolbarBounds = Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>;
const colorNames = { amber: ['琥珀黄', 'Amber'], sage: ['苔藓绿', 'Sage'], sky: ['晴空蓝', 'Sky'], rose: ['珊瑚红', 'Rose'] };

interface Props {
  translation?: React.ReactNode;
  rect: ToolbarBounds;
  en: boolean;
  busy?: boolean;
  closing?: boolean;
  activeColor?: HighlightColor;
  onHighlight?: (color: HighlightColor) => void;
  onComment?: () => void;
  commentLabel?: string;
  onAsk?: () => void;
  onCollect?: () => void;
  onInsert?: () => void;
  onRewrite?: () => void;
  insertLabel?: string;
  onDelete?: () => void;
  onClose: () => void;
  dismissOnScroll?: boolean;
}

export function AnnotationToolbar({ rect, en, busy, closing, activeColor, onHighlight, onComment, commentLabel,
  onAsk, onCollect, onInsert, onRewrite, insertLabel, onDelete, onClose, dismissOnScroll, translation }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: -9999, top: -9999 });
  useLayoutEffect(() => {
    if (!ref.current) return;
    const place = () => {
      if (!ref.current) return;
      const { offsetWidth: width, offsetHeight: height } = ref.current;
      const left = Math.max(6, Math.min((rect.left + rect.right - width) / 2, window.innerWidth - width - 6));
      const above = rect.top - height - 8;
      const top = above >= 6 ? above : Math.max(6, Math.min(rect.bottom + 8, window.innerHeight - height - 6));
      setPos({ left, top });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(ref.current);
    window.addEventListener('resize', place);
    return () => { observer.disconnect(); window.removeEventListener('resize', place); };
  }, [rect]);
  useEffect(() => {
    if (closing) return;
    const outside = (e: Event) => {
      const el = e.target as Element;
      if (!ref.current?.contains(el) && !el.closest?.('[data-keep-selection="true"]')) onClose();
    };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('keydown', key);
    if (dismissOnScroll) window.addEventListener('scroll', onClose, true);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('keydown', key);
      if (dismissOnScroll) window.removeEventListener('scroll', onClose, true);
    };
  }, [onClose, closing, dismissOnScroll]);

  function action(label: string, Icon: LucideIcon, click: (() => void) | undefined, style = '', caption?: string) {
    return click && <button type="button" className={'glass-action ' + style} disabled={busy || closing}
      title={label} aria-label={label} onClick={click}><Icon size={16} strokeWidth={1.8} />{caption}</button>;
  }
  return createPortal(<div ref={ref} data-liquid-glass="toolbar" className={'glass-toolbar' + (translation ? ' has-translation' : '')} role="toolbar" aria-label={en ? 'Highlight and annotation toolbar' : '高亮与批注工具栏'}
    data-state={closing ? 'closed' : 'open'} style={pos}
    onMouseDown={e => { e.preventDefault(); e.stopPropagation(); }} onMouseUp={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
    {onHighlight && <><div className="glass-swatches">{HIGHLIGHT_COLORS.map(color => {
      const label = en ? colorNames[color][1] + ' highlight' : colorNames[color][0] + '高亮';
      return <button key={color} type="button" className="glass-swatch" disabled={busy || closing} title={label}
        aria-label={label} aria-pressed={activeColor === color}
        style={{ ['--dot' as string]: SHAPE_COLORS[color], ['--ring' as string]: SHAPE_COLORS[color] + '55' }}
        onClick={() => onHighlight(color)} />;
    })}</div><span className="glass-divider" /></>}
    {action(en ? 'Add to materials' : '加入整理', ListPlus, onCollect)}
    {action(commentLabel ?? (activeColor ? (en ? 'Edit note' : '编辑批注') : (en ? 'Add note' : '添加批注')), MessageSquareText, onComment, 'comment')}
    {action(en ? 'Ask AI' : '向 AI 提问', Sparkle, onAsk, 'ai')}
    {action(en ? 'Edit selection with AI' : 'AI 修改选文', PenLine, onRewrite, 'rewrite', en ? 'Edit with AI' : 'AI 修改')}
    {action(insertLabel ?? (en ? 'Add to note' : '加入笔记'), NotebookPen, onInsert)}
    {action(en ? 'Delete annotation' : '删除标注', Trash2, onDelete, 'danger')}
    {translation && <div className="selection-translation" role="status">{translation}</div>}
  </div>, document.body);
}
