import { LIBRARY_SOURCE } from './library-drop.ts';
import { useEffect, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import { Columns2, GripVertical, Rows2, X } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import type { Pane } from './PaneLayout.tsx';
import { comparisonDrop, placeReader, splitPercent, type Side } from './comparison.ts';

type Pair = { ids: [string, string]; stacked?: boolean };
type Drag = { id: string; note?: boolean; library?: { id: string; x: number; y: number } };
const mime = 'application/x-pellucid-reader';
const slot = (e: DragEvent) => (e.target as Element).closest<HTMLElement>('.reader-pane');

// Resize the grid itself so pointer moves don't re-render the open documents.
function ComparisonDivider({ stacked, locale }: { stacked: boolean; locale: Locale }) {
  const drag = useRef<{ pointer: number; start: number; size: number; value: number }>(undefined);
  const handle = useRef<HTMLDivElement>(null);
  const title = stacked ? L(locale, '拖动调整高度，双击均分', 'Drag to adjust height, double-click to split evenly')
    : L(locale, '拖动调整宽度，双击均分', 'Drag to adjust width, double-click to split evenly');
  const dimensions = () => {
    const el = handle.current!;
    const region = el.parentElement!.getBoundingClientRect();
    const grip = el.getBoundingClientRect();
    const size = stacked ? region.height : region.width;
    const pos = stacked ? grip.bottom - 2 - region.top : grip.right - 4 - region.left;
    return { size, value: pos * 100 / Math.max(1, size) };
  };
  useEffect(() => {
    const el = handle.current!;
    const observer = new ResizeObserver(() => {
      const { value, size } = dimensions();
      el.setAttribute('aria-valuenow', String(Math.round(value)));
      el.setAttribute('aria-valuemin', String(Math.round(splitPercent(0, size, stacked))));
      el.setAttribute('aria-valuemax', String(Math.round(splitPercent(100, size, stacked))));
    });
    observer.observe(el.parentElement!);
    observer.observe(el);
    return () => observer.disconnect();
  }, [stacked]);
  function resize(value: number, size: number) {
    const el = handle.current!;
    const style = el.parentElement!.parentElement!.style;
    const next = splitPercent(value, size, stacked);
    style.setProperty(stacked ? '--split-top' : '--split-left', next + 'fr');
    style.setProperty(stacked ? '--split-bottom' : '--split-right', (100 - next) + 'fr');
    el.setAttribute('aria-valuenow', String(Math.round(next)));
  }
  return <div className="compare-region">
    <div className="compare-divider" ref={handle} role="separator" tabIndex={0}
      aria-label={title} title={title} aria-orientation={stacked ? 'horizontal' : 'vertical'}
      onDoubleClick={() => resize(50, dimensions().size)}
      onKeyDown={e => {
        const { size, value } = dimensions();
        const positions: Record<string, number> = { Home: 0, End: 100, Enter: 50,
          [stacked ? 'ArrowUp' : 'ArrowLeft']: value - 1600 / size,
          [stacked ? 'ArrowDown' : 'ArrowRight']: value + 1600 / size };
        if (Object.hasOwn(positions, e.key)) { e.preventDefault(); resize(positions[e.key]!, size); }
      }}
      onPointerDown={e => {
        if (e.button !== 0 || drag.current) return;
        e.preventDefault();
        drag.current = { pointer: e.pointerId, start: stacked ? e.clientY : e.clientX, ...dimensions() };
        e.currentTarget.setPointerCapture(e.pointerId);
        e.currentTarget.dataset.dragging = 'true';
      }}
      onPointerMove={e => {
        const d = drag.current;
        if (!d || d.pointer !== e.pointerId) return;
        resize(d.value + ((stacked ? e.clientY : e.clientX) - d.start) * 100 / d.size, d.size);
      }}
      onLostPointerCapture={e => {
        if (drag.current?.pointer !== e.pointerId) return;
        drag.current = undefined;
        delete e.currentTarget.dataset.dragging;
      }} />
  </div>;
}

export function useReadingSplit(opts: {
  selected: string | null; tabs: string[]; locale: Locale; space: number; order: Pane[];
  activate: (id: string | null) => void; open: (id: string, note?: boolean) => void;
}) {
  const { selected, tabs, locale, space, order, activate, open } = opts;
  const [pair, setPair] = useState<Pair>();
  const [drag, setDrag] = useState<Drag>();
  const [target, setTarget] = useState<{ id: string; side: Side }>();
  const ids = pair && selected && pair.ids.includes(selected) && pair.ids.every(id => tabs.includes(id)) ? pair.ids : undefined;
  const canUseColumns = space >= 572;
  const stacked = !canUseColumns || (pair?.stacked ?? space < 960);
  const placing = !!ids && target && target.side !== 'swap' && target.side !== 'replace' ? target.side : undefined;
  useEffect(() => { if (pair && !ids) setPair(undefined); }, [pair, ids]);
  function clear() { setDrag(undefined); setTarget(undefined); }
  useEffect(() => {
    window.addEventListener('dragend', clear);
    window.addEventListener('drop', clear);
    return () => { window.removeEventListener('dragend', clear); window.removeEventListener('drop', clear); };
  }, []);
  function begin(e: DragEvent, id: string, note?: boolean) {
    e.dataTransfer.setData(mime, id);
    e.dataTransfer.effectAllowed = 'copyMove';
    const library = e.dataTransfer.types.includes(LIBRARY_SOURCE) ? { id, x: e.clientX, y: e.clientY } : undefined;
    setDrag({id, note, library});
  }
  function destination(e: DragEvent) {
    const el = slot(e);
    const id = el?.closest<HTMLElement>('[data-source-panel]')?.dataset.sourcePanel;
    if (!drag || !el || !id || !e.dataTransfer.types.includes(mime)) return;
    if (ids && !ids.includes(drag.id)) return { id, side: 'replace' as const };
    const rect = el.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width, y = (e.clientY - rect.top) / rect.height;
    if (ids) {
      const side = comparisonDrop(stacked, canUseColumns, drag.id === id, x, y);
      return side && { id, side };
    }
    if (drag.id === id) return;
    const side: Side = space < 960 ? (y < .42 ? 'top' : 'bottom')
      : y < .21 ? 'top' : y > .79 ? 'bottom' : x < .38 ? 'left' : 'right';
    return {id, side};
  }
  function preview(e: DragEvent) {
    const dest = destination(e);
    if (!dest) { if (target) setTarget(undefined); return; }
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = ids && drag && ids.includes(drag.id) ? 'move' : 'copy';
    if (target?.id !== dest.id || target.side !== dest.side) setTarget(dest);
  }
  function leave(id: string) {
    setPair(undefined);
    activate(ids?.find(item => item !== id) ?? null);
  }
  // The two workspaces remain in their normal tab positions. Only their reader
  // surfaces share the middle track. There is still one visible inspector.
  const columns = order.flatMap(name => name === 'reader' ? stacked ? ['first'] : ['first', 'second']
    : name === 'studio' ? ['studio'] : order.indexOf('library') < order.indexOf('reader')
      ? ['library','divider'] : ['divider','library']);
  const grid: CSSProperties = ids ? {
    gridTemplateColumns: columns.map(col => col === 'first' ? stacked ? 'minmax(0,1fr)' : 'minmax(284px,var(--split-left,1fr))'
      : col === 'second' ? 'minmax(284px,var(--split-right,1fr))' : col === 'divider' ? '0px' : 'auto').join(' '),
    gridTemplateRows: stacked ? 'minmax(min(180px,50%),var(--split-top,1fr)) minmax(min(180px,50%),var(--split-bottom,1fr))' : 'minmax(0,1fr)',
    gridTemplateAreas: '"' + columns.join(' ') + '"' + (stacked ? ' "' + columns.join(' ').replace('first','second') + '"' : ''),
  } : {};
  return {
    ids, grid, begin, clear, leave, reset: () => setPair(undefined),
    compare(source:string,note:string) {
      if (source===note) return;
      open(source,false);
      open(note,true);
      setPair({ids:[source,note]});
    },
    libraryDrag: drag?.library,
    divider: ids && <ComparisonDivider key={String(stacked)} locale={locale} stacked={stacked}/>,
    preview: placing && <div className="compare-preview" data-placement={placing}>
      <div><span>{({ left: L(locale, '放在左侧', 'Move left'), right: L(locale, '放在右侧', 'Move right'),
        top: L(locale, '放在上方', 'Move above'), bottom: L(locale, '放在下方', 'Move below') })[placing]}</span></div>
    </div>,
    capture: {
      'data-comparing': ids ? stacked ? 'stack' : 'side' : undefined,
      'data-source-drag': drag ? 'true' : undefined,
      onDragLeaveCapture(e: DragEvent) {
        if (target && !e.currentTarget.contains(e.relatedTarget as Node | null)) setTarget(undefined);
      },
      onDragEnterCapture: preview,
      onDragOverCapture: preview,
      onDropCapture(e: DragEvent) {
        const dest = destination(e);
        if (!dest || !drag || e.dataTransfer.getData(mime) !== drag.id) return;
        e.preventDefault(); e.stopPropagation();
        const {id,side} = dest;
        if (pair && ids) {
          if (side === 'replace') open(drag.id, drag.note);
          else activate(drag.id);
          setPair(placeReader(pair, drag.id, id, side));
        } else {
          open(drag.id, drag.note);
          setPair({ ids: side === 'left' || side === 'top' ? [drag.id,id] : [id,drag.id],
            stacked: space < 960 ? undefined : side === 'top' || side === 'bottom' });
        }
        clear();
      },
    },
    panel: (id: string) => ({
      'data-source-panel': id,
      'data-slot': ids?.[0] === id ? 'first' : ids?.[1] === id ? 'second' : undefined,
      'data-split-target': !placing && target?.id === id ? target.side : undefined,
      'data-drop-message': !placing && target?.id === id && ids ? true : undefined,
      style: target?.id === id && ids ? { '--drop-message': JSON.stringify(target.side === 'swap'
        ? L(locale, '交换位置', 'Swap views') : L(locale, '替换此栏', 'Replace this view')) } as CSSProperties : undefined,
      'data-current': selected === id,
      onDragStartCapture: (e: DragEvent) => {
        if (ids?.includes(id) && (e.target as Element).matches('.reader-pane .organizer-header :is(.pane-grip,.note-name)')) {
          e.stopPropagation();
          begin(e, id);
        }
      },
      onPointerDownCapture: () => { if (ids?.includes(id) && id !== selected) activate(id); },
      onFocusCapture: () => { if (ids?.includes(id) && id !== selected) activate(id); },
    }),
    header(id: string, label: string) {
      if (!pair || !ids?.includes(id)) return null;
      const flip = stacked ? L(locale, '左右对照', 'Side by side') : L(locale, '上下对照', 'Stack vertically');
      const close = L(locale, '收起此视图，保留标签页', 'Hide this view and keep the tab');
      return <div className="split-reader-head" draggable onDragStart={e => begin(e, id)}>
        <span className="pane-grip" title={L(locale, '拖到边缘调整对照方向', 'Drag to an edge to rearrange')}><GripVertical size={14}/></span>
        <span data-copy-title={label} title={label}>{label}</span>
        {canUseColumns && <button className="icon-btn sm" type="button" aria-label={flip} title={flip}
          onClick={() => setPair({...pair, stacked: !stacked})}>{stacked ? <Columns2 size={14}/> : <Rows2 size={14}/>}</button>}
        <button className="icon-btn sm" type="button" aria-label={close} title={close} onClick={() => leave(id)}><X size={14}/></button>
      </div>;
    },
  };
}
