import { useEffect, useState, type CSSProperties, type DragEvent } from 'react';
import { Columns2, Rows2, X } from 'lucide-react';
import { L, type Locale } from './i18n.ts';
import { PaneGrip, type Pane } from './PaneLayout.tsx';

type Pair = { ids: [string, string]; stacked: boolean };
type Drag = { id: string; note?: boolean };
type Side = 'left' | 'right' | 'top' | 'bottom';
const mime = 'application/x-pellucid-reader';
const slot = (e: DragEvent) => (e.target as Element).closest<HTMLElement>('.reader-pane');

export function useReadingSplit(opts: {
  selected: string | null; tabs: string[]; locale: Locale; space: number; order: Pane[];
  activate: (id: string | null) => void; open: (id: string, note?: boolean) => void;
}) {
  const { selected, tabs, locale, space, order, activate, open } = opts;
  const [pair, setPair] = useState<Pair>();
  const [drag, setDrag] = useState<Drag>();
  const [target, setTarget] = useState<{ id: string; side: Side }>();
  const ids = pair && selected && pair.ids.includes(selected) && pair.ids.every(id => tabs.includes(id)) ? pair.ids : undefined;
  const stacked = space < 960 || !!pair?.stacked;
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
    setDrag({id, note});
  }
  function destination(e: DragEvent) {
    const el = slot(e);
    const id = el?.closest<HTMLElement>('[data-source-panel]')?.dataset.sourcePanel;
    if (!drag || !el || !id || drag.id === id || !e.dataTransfer.types.includes(mime)) return;
    const rect = el.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width, y = (e.clientY - rect.top) / rect.height;
    const side: Side = space < 960 ? (y < .42 ? 'top' : 'bottom')
      : y < .21 ? 'top' : y > .79 ? 'bottom' : x < .38 ? 'left' : 'right';
    return {id, side};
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
    gridTemplateColumns: columns.map(col => ['first','second'].includes(col) ? 'minmax(0,1fr)' : col === 'divider' ? '0px' : 'auto').join(' '),
    gridTemplateRows: stacked ? 'repeat(2,minmax(0,1fr))' : 'minmax(0,1fr)',
    gridTemplateAreas: '"' + columns.join(' ') + '"' + (stacked ? ' "' + columns.join(' ').replace('first','second') + '"' : ''),
  } : {};
  return {
    ids, grid, begin, clear, leave, reset: () => setPair(undefined),
    capture: {
      'data-comparing': ids ? stacked ? 'stack' : 'side' : undefined,
      'data-source-drag': drag ? 'true' : undefined,
      onDragOverCapture(e: DragEvent) {
        const dest = destination(e);
        if (!dest) { if (target) setTarget(undefined); return; }
        e.preventDefault(); e.stopPropagation();
        e.dataTransfer.dropEffect = 'copy';
        if (target?.id !== dest.id || target.side !== dest.side) setTarget(dest);
      },
      onDropCapture(e: DragEvent) {
        const dest = destination(e);
        if (!dest || !drag || e.dataTransfer.getData(mime) !== drag.id) return;
        e.preventDefault(); e.stopPropagation();
        const {id,side} = dest;
        open(drag.id, drag.note);
        setPair({ ids: side === 'left' || side === 'top' ? [drag.id,id] : [id,drag.id],
          stacked: space >= 960 && (side === 'top' || side === 'bottom') });
        clear();
      },
    },
    panel: (id: string) => ({
      'data-source-panel': id,
      'data-slot': ids?.[0] === id ? 'first' : ids?.[1] === id ? 'second' : undefined,
      'data-split-target': target?.id === id ? target.side : undefined,
      'data-current': selected === id,
      onPointerDownCapture: () => { if (ids?.includes(id) && id !== selected) activate(id); },
      onFocusCapture: () => { if (ids?.includes(id) && id !== selected) activate(id); },
    }),
    header(id: string, label: string) {
      if (!pair || !ids?.includes(id)) return null;
      const flip = stacked ? L(locale, '左右对照', 'Side by side') : L(locale, '上下对照', 'Stack vertically');
      const close = L(locale, '收起此视图，保留标签页', 'Hide this view and keep the tab');
      return <div className="split-reader-head">
        <PaneGrip pane="reader" title={L(locale, '拖动阅读栏', 'Move reader pane')}/>
        <span title={label}>{label}</span>
        {space >= 960 && <button className="icon-btn sm" type="button" aria-label={flip} title={flip}
          onClick={() => setPair({...pair, stacked: !stacked})}>{stacked ? <Columns2 size={14}/> : <Rows2 size={14}/>}</button>}
        <button className="icon-btn sm" type="button" aria-label={close} title={close} onClick={() => leave(id)}><X size={14}/></button>
      </div>;
    },
  };
}
