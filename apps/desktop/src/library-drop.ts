import { useLayoutEffect, useRef, type DragEvent } from 'react';

export const LIBRARY_SOURCE = 'application/x-pellucid-source';

// Track feedback locally so crossing collections doesn't re-render the entire reader.
export function useLibraryDrop(origin: { id: string; x: number; y: number } | undefined) {
  const current = useRef<HTMLElement | null>(null);
  function highlight(element: HTMLElement | null) {
    if (current.current === element) return;
    if (current.current) delete current.current.dataset.sourceOver;
    if (element) element.dataset.sourceOver = '';
    current.current = element;
  }
  useLayoutEffect(() => () => highlight(null), [origin]);

  // The overlay can appear directly under the last row. A tiny slip must not trash it.
  function canDrop(event: DragEvent<HTMLElement>) {
    return origin && event.dataTransfer.types.includes(LIBRARY_SOURCE) &&
      Math.hypot(event.clientX - origin.x, event.clientY - origin.y) >= 18;
  }

  return (move: (id: string) => void) => ({
    onDragOver(event: DragEvent<HTMLElement>) {
      if (!canDrop(event)) return highlight(null);
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      highlight(event.currentTarget);
    },
    onDragLeave(event: DragEvent<HTMLElement>) {
      if (current.current !== event.currentTarget) return;
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      highlight(null);
    },
    onDrop(event: DragEvent<HTMLElement>) {
      highlight(null);
      if (!origin || !canDrop(event) || event.dataTransfer.getData(LIBRARY_SOURCE) !== origin.id) return;
      event.preventDefault();
      move(origin.id);
    },
  });
}
