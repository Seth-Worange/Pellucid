import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

function firstVisibleRow(body: Element, top: number) {
  const rows = body.children;
  let low = 0, high = rows.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (rows[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  return rows[low];
}

// A single observer per conversation. Only historical, non-interactive turns
// participate. Retain their last measured heights when unloading rich content.
export function createTurnObserver() {
  const listeners = new Map<Element, (entry: IntersectionObserverEntry) => void>();
  let observer: IntersectionObserver | undefined;
  return (element: HTMLElement, notify: (entry: IntersectionObserverEntry) => void) => {
    const view = element.closest('.chat-stream');
    const body = element.parentElement;
    observer ??= new IntersectionObserver((entries, source) => {
      if (observer !== source || !view?.clientHeight || !body) return;
      // A newly rendered answer above the viewport can be much taller than
      // its placeholder. Measure once per batch and compensate before paint.
      const anchor = firstVisibleRow(body, view.getBoundingClientRect().top);
      const before = anchor?.getBoundingClientRect().top;
      flushSync(() => {
        for (const entry of entries) listeners.get(entry.target)?.(entry);
      });
      if (before !== undefined && anchor?.isConnected) {
        const shift = anchor.getBoundingClientRect().top - before;
        if (Math.abs(shift) > 0.5) view.scrollTop += shift;
      }
    }, { root: view, rootMargin: '900px 0px' });
    listeners.set(element, notify);
    observer.observe(element);
    return () => {
      listeners.delete(element);
      observer?.unobserve(element);
      if (!listeners.size) {
        observer?.disconnect();
        observer = undefined;
      }
    };
  };
}

export function ChatTurnSlot({ observe, defer, question, children }: {
  observe: ReturnType<typeof createTurnObserver>;
  defer: boolean;
  question: string;
  children: ReactNode;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(!defer);
  const [retained, setRetained] = useState(false);
  const height = useRef(180);
  const deferred = defer && !retained;
  useLayoutEffect(() => {
    const el = slot.current;
    if (!el || !deferred) return;
    return observe(el, entry => {
      // Hidden tab geometry cannot be used to estimate the restored scroll position.
      if (!entry.boundingClientRect.height || !entry.rootBounds?.width) return;
      if (!entry.isIntersecting) {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(el, true)) return;
        height.current = entry.boundingClientRect.height;
      }
      setNear(entry.isIntersecting);
    });
  }, [deferred, observe]);

  const mounted = !deferred || near;
  // Preserve local editor, disclosure and widget state after interaction.
  return <div className="chat-turn-slot" ref={slot} data-windowed={defer || undefined}
    onFocusCapture={() => setRetained(true)}
    onClickCapture={e => {
      if ((e.target as Element).closest('button,summary,.chat-widget,[data-scene-panel]')) setRetained(true);
    }}
    tabIndex={mounted ? undefined : 0}
    aria-label={mounted ? undefined : question}
    style={mounted ? undefined : { height: height.current }}>
    {mounted && children}
  </div>;
}
