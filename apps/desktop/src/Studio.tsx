import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Columns2, GripVertical, Highlighter, MessageSquare, PanelLeftClose, PanelRightClose, PenLine } from 'lucide-react';
import { L, t, type Locale } from './i18n.ts';
import { PaneGrip } from './PaneLayout.tsx';
import { PaneResizer, MIN_INSPECTOR_WIDTH as min } from './WorkspaceControls.tsx';
import { splitSection, studioWidths, visibleSections, type Section, type StudioSelection } from './studio-layout.ts';
import './studio.css';

export type Inspector = {
  showRight: boolean; fillStudio: boolean; swapInspector: boolean; studioSpace: number;
  rightWidth: number; rightMax: number; rightDefault: number; onRightWidthChange: (width: number) => void;
};

export function useStudio(inspector: Inspector | undefined, centerNote: boolean, enabled: boolean, initial?: Section) {
  const [selection, select] = useState<StudioSelection>({ primary: initial ?? 'annotations' });
  const [totalWidth, resize] = useState<number>();
  const [primaryWidth, resizePrimary] = useState<number>();
  const widths = studioWidths(inspector?.studioSpace ?? 0, inspector?.rightWidth ?? min, min, totalWidth, primaryWidth);
  const canSplit = enabled && !inspector?.fillStudio && (!inspector || widths.canSplit);
  const { detached, section, tabs } = visibleSections(selection, centerNote, canSplit);
  // Navigation callbacks can outlive a drag. A target that is already visible
  // beside the reader must not replace the other selected tab.
  const visiblePin = useRef(detached);
  useLayoutEffect(() => { visiblePin.current = detached; }, [detached]);
  const setSection = useCallback((next: Section) => {
    if (next !== visiblePin.current) select(prev => prev.primary === next ? prev : { ...prev, primary: next });
  }, []);
  function toggleSplit(next: Section) {
    select(next === detached ? { primary: next } : splitSection(section, next, detached));
  }
  return { inspector, canSplit, widths, resize, resizePrimary, detached, section, tabs, setSection, toggleSplit };
}

const icons = { annotations: Highlighter, questions: MessageSquare, note: PenLine };
const mime = 'application/x-pellucid-studio-section';
type Target = { item: Section; left: number; top: number; width: number; height: number };

export function Studio({ locale, standalone, layout, children }: {
  locale: Locale; standalone: boolean; layout: ReturnType<typeof useStudio>; children: ReactNode;
}) {
  const { inspector, canSplit, widths, resize, resizePrimary, detached, section, tabs, setSection, toggleSplit } = layout;
  const group = useRef<HTMLDivElement>(null);
  const keyboardTarget = useRef<Section>(undefined);
  const [target, setTarget] = useState<Target>();
  const open = !!inspector?.showRight;
  const swapped = inspector?.swapInspector;
  const width = detached ? widths.total : inspector?.rightWidth ?? min;
  const side = swapped ? 'left' : 'right';
  const labels = { annotations: t(locale, 'tab.annotations'), questions: t(locale, 'tab.questions'), note: L(locale, '笔记', 'Note') };
  const join = L(locale, '合回工作台', 'Return to studio');
  const split = L(locale, '拖出分栏', 'Drag to split');
  const PinnedIcon = detached && icons[detached];
  const ReturnIcon = swapped ? PanelLeftClose : PanelRightClose;

  useLayoutEffect(() => {
    const item = keyboardTarget.current;
    if (!item) return;
    keyboardTarget.current = undefined;
    const selector = detached === item ? '.studio-return' : 'button[data-section="' + item + '"]';
    group.current?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
  }, [detached]);

  useEffect(() => {
    if (!target) return;
    const cancel = () => setTarget(undefined);
    if (!open || !canSplit) cancel();
    window.addEventListener('dragend', cancel);
    window.addEventListener('drop', cancel);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('dragend', cancel);
      window.removeEventListener('drop', cancel);
      window.removeEventListener('blur', cancel);
    };
  }, [target, open, canSplit]);

  function startDrag(event: DragEvent, item: Section) {
    if (!canSplit || !group.current) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(mime, item);
    const box = group.current.getBoundingClientRect();
    const returning = item === detached;
    // Include the current divider in the drop area even if the new two-pane
    // layout will give the main pane more room.
    const offset = returning ? 0 : Math.min(box.width, widths.main);
    const span = returning ? widths.main : Math.max(widths.total, box.width) - offset;
    const left = swapped ? box.left + offset : box.right - offset - span;
    setTarget({ item, left: left - 10, top: box.top + 2, width: span + 20, height: box.height - 10 });
  }

  const primaryColumn = 'calc(' + widths.main + 'px - var(--pane-space))';
  const columns = ['minmax(0, 1fr)', 'var(--pane-space)', primaryColumn];
  return <div ref={group} className={'inspector-group' + (swapped ? ' is-swapped' : '') + (open ? ' is-open' : ' is-closed')}>
    {inspector?.showRight && !inspector.fillStudio && (
      <PaneResizer locale={locale} side={side} value={width} min={detached ? 2 * min : min}
        max={detached ? widths.max : inspector.rightMax}
        defaultValue={detached ? widths.defaultWidth : inspector.rightDefault}
        onChange={detached ? resize : inspector.onRightWidthChange} />
    )}
    <div className="inspector-drawer" data-open={open} style={{ width: open ? width : 0 }} aria-hidden={!open} inert={!open}>
      <aside className="inspector" data-standalone={standalone || undefined} data-split={detached}
        style={{ width: 'calc(' + width + 'px - 2 * var(--pane-gutter))',
          gridTemplateColumns: detached ? (swapped ? columns.reverse() : columns).join(' ') : undefined }}
        aria-label={L(locale, '批注、问答、收录与笔记', 'Notes, Chat, Saved & Draft')}>
        {detached && PinnedIcon && <header className="studio-pinned" draggable onDragStart={e => startDrag(e, detached)}
          onDragEnd={() => setTarget(undefined)} title={L(locale, '拖回工作台', 'Drag back to studio')}>
          <GripVertical className="pane-grip" size={14} />
          <PinnedIcon size={15} strokeWidth={1.7} /><strong>{labels[detached]}</strong>
          <button className="icon-btn sm studio-return" aria-label={join} title={join} onClick={e => {
            if (!e.detail) keyboardTarget.current = detached;
            toggleSplit(detached);
          }}>
            <ReturnIcon size={16} />
          </button>
        </header>}
        {detached && <PaneResizer label={L(locale, '调整分栏宽度', 'Resize studio split')} locale={locale} side={side}
          value={widths.main} min={min} max={widths.total - min} defaultValue={widths.defaultPrimary} onChange={resizePrimary} />}
        <header className="studio-header">
          <PaneGrip pane="studio" title={L(locale, '拖动工作台', 'Move studio pane')} />
          <nav data-liquid-glass="navigation" className="tabs" aria-label={L(locale, '精读工作台', 'Reading Studio')}
            style={{ gridTemplateColumns: 'repeat(' + tabs.length + ', minmax(0, 1fr))' }}>
            <span className="tab-pill" style={{ transform: 'translateX(' + tabs.indexOf(section) * 100 + '%)', width: 'calc((100% - 4px) / ' + tabs.length + ')' }} />
            {tabs.map(item => {
              const Icon = icons[item];
              return <button key={item} data-section={item} draggable={canSplit} aria-pressed={section === item}
                title={canSplit ? labels[item] + ' · ' + split + ' (Alt+Enter)' : labels[item]}
                aria-keyshortcuts={canSplit ? 'Alt+Enter' : undefined}
                onKeyDown={e => {
                  if (canSplit && e.altKey && e.key === 'Enter') {
                    e.preventDefault();
                    keyboardTarget.current = item;
                    toggleSplit(item);
                  }
                }}
                onDragStart={e => startDrag(e, item)} onDragEnd={() => setTarget(undefined)}
                onClick={() => setSection(item)}>
                <Icon size={14} strokeWidth={1.7} /><span>{labels[item]}</span>
              </button>;
            })}
          </nav>
        </header>
        {children}
      </aside>
    </div>
    {target && createPortal(<div className="studio-drop-target"
      style={{ top: target.top, left: target.left, width: target.width, height: target.height }}
      onDragOver={e => {
        if (!e.dataTransfer.types.includes(mime)) return;
        e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move';
        e.currentTarget.dataset.over = 'true';
      }}
      onDragLeave={e => { delete e.currentTarget.dataset.over; }}
      onDrop={e => {
        e.preventDefault(); e.stopPropagation();
        if (e.dataTransfer.getData(mime) === target.item) toggleSplit(target.item);
        setTarget(undefined);
      }}>
      <span><Columns2 size={16} />{target.item === detached ? join : labels[target.item]}</span>
    </div>, document.body)}
  </div>;
}
