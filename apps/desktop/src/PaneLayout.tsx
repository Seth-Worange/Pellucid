import { useEffect, useState, type DragEvent } from 'react';
import { GripVertical, X } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

export type Pane = 'library' | 'reader' | 'studio';
const classic: Pane[] = ['library', 'reader', 'studio'];
const swapped: Pane[] = ['library', 'studio', 'reader'];
const key = 'pellucid-pane-order';
const mime = 'application/x-pellucid-pane';

export function startPaneDrag(event: DragEvent, pane: Pane) {
  event.stopPropagation();
  event.dataTransfer.setData(mime, pane);
  event.dataTransfer.effectAllowed = 'move';
  window.dispatchEvent(new CustomEvent('pellucid-pane-drag', { detail: pane }));
}

export function PaneGrip({ pane, title }: { pane: Pane; title: string }) {
  return <span className="pane-grip" draggable title={title} onDragStart={e => startPaneDrag(e, pane)}>
    <GripVertical size={14} />
  </span>;
}

export function usePaneLayout(locale: Locale, onMove: () => void) {
  const [order, setOrder] = useState<Pane[]>(() => {
    const saved = localStorage.getItem(key)?.split(',') as Pane[] | undefined;
    if (saved?.length === 3 && classic.every(id => saved.includes(id))) return saved;
    return localStorage.getItem('pellucid-swap-inspector') === '1' ? swapped : classic;
  });
  const [target, setTarget] = useState<Pane>();
  const [drag, setDrag] = useState<Pane>();
  useEffect(() => {
    const begin = (event: Event) => setDrag((event as CustomEvent<Pane>).detail);
    const end = () => { setTarget(undefined); setDrag(undefined); };
    window.addEventListener('pellucid-pane-drag', begin);
    window.addEventListener('dragend', end);
    window.addEventListener('drop', end);
    return () => {
      window.removeEventListener('pellucid-pane-drag', begin);
      window.removeEventListener('dragend', end);
      window.removeEventListener('drop', end);
    };
  }, []);
  function save(next: Pane[]) {
    localStorage.setItem(key, next.join(','));
    setOrder(next);
  }
  function move(from: Pane, to?: Pane) {
    if (!to || from === to || !order.includes(from)) return;
    const next = order.filter(id => id !== from);
    next.splice(order.indexOf(to), 0, from);
    save(next);
    onMove();
  }
  function dropProps(to: Pane) {
    return {
      onDragOver(event: DragEvent) {
        if (!event.dataTransfer.types.includes(mime)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setTarget(to);
      },
      onDrop(event: DragEvent) {
        if (!event.dataTransfer.types.includes(mime)) return;
        event.preventDefault();
        event.stopPropagation();
        move(event.dataTransfer.getData(mime) as Pane, to);
        setTarget(undefined);
      },
    };
  }
  const hit = (event: DragEvent): Pane => (event.target as Element).closest('.sidebar-drawer') ? 'library'
    : (event.target as Element).closest('.inspector-group') ? 'studio' : 'reader';
  const labels = { library: L(locale,'资料','Library'), reader: L(locale,'阅读','Reader'), studio: L(locale,'工作台','Studio') };
  const library = order.indexOf('library'), reader = order.indexOf('reader'), studio = order.indexOf('studio');
  return {
    library, reader, studio, order, labels, reset: (swap: boolean) => save(swap ? swapped : classic),
    drag,
    closeZone: (close: (pane: Pane) => void) => drag && <div className="pane-close-zone">
      <div onDragOver={e => {
        if (!e.dataTransfer.types.includes(mime)) return;
        e.preventDefault(); e.dataTransfer.dropEffect = 'move';
        setTarget(undefined);
        e.currentTarget.dataset.over = 'true';
      }} onDragLeave={e => { delete e.currentTarget.dataset.over; }}
      onDrop={e => {
        if (e.dataTransfer.getData(mime) !== drag) return;
        e.preventDefault(); e.stopPropagation(); close(drag); setDrag(undefined); setTarget(undefined);
      }}><X size={16}/>{L(locale,'关闭' + labels[drag] + '栏','Close ' + labels[drag] + ' pane')}</div>
    </div>,
    bodyProps: {
      'data-pane-target': target,
      onDragOverCapture: (e: DragEvent) => dropProps(hit(e)).onDragOver(e),
      onDropCapture: (e: DragEvent) => dropProps(hit(e)).onDrop(e),
    },
    clear: () => setTarget(undefined),
    controls: <div className="pane-order" role="group" aria-label={L(locale, '拖动排列分栏','Drag to arrange panes')}>
      {order.map((pane, i) => <button key={pane} type="button" draggable {...dropProps(pane)}
        data-target={target === pane} onDragStart={e => startPaneDrag(e, pane)}
        aria-description={L(locale,'拖动或按左右键移动','Drag or use arrow keys')} aria-keyshortcuts="ArrowLeft ArrowRight"
        onKeyDown={e => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          move(pane, order[i + (e.key === 'ArrowLeft' ? -1 : 1)]);
        }}>
        <GripVertical size={12}/>{labels[pane]}
      </button>)}
    </div>,
  };
}
