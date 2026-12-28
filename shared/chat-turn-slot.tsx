import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { firstVisibleTurn } from './chat-navigation.ts';
import type { Turn } from './protocol.ts';
import { StepTurn } from './step-disclosure.tsx';
import { chatSubject } from './chat-attachments.ts';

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
      const anchor = body.children[firstVisibleTurn(body.children, view.getBoundingClientRect().top)];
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

export function ChatTurnSlot({ observe, defer, turn, searchable, children }: {
  observe: ReturnType<typeof createTurnObserver>;
  turn: Pick<Turn, 'id' | 'question' | 'selection'>;
  defer: boolean;
  searchable?: Pick<Turn, 'answer' | 'thinking'>;
  children: ReactNode;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(!defer);
  const [matching, setMatching] = useState(false);
  const [retained, setRetained] = useState(false);
  const height = useRef(180);
  const deferred = defer && !retained;
  const mounted = !deferred || (near && !matching);
  const canSearch = !!searchable;
  // Replacing the native find result makes "Find next" repeat the same answer.
  // Keep the text node until the user returns to the panel or scrolls away.
  const makeFindable = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    node.setAttribute('hidden', 'until-found'); // React treats hidden as a boolean.
    node.onbeforematch = () => setMatching(true);
    return () => { node.onbeforematch = null; };
  }, []);
  useLayoutEffect(() => {
    if (!matching) return;
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true, passive: true };
    const resume = () => setMatching(false);
    for (const type of ['focus', 'pointerdown', 'keydown', 'wheel']) window.addEventListener(type, resume, options);
    return () => controller.abort();
  }, [matching]);

  useLayoutEffect(() => {
    const el = slot.current;
    if (!el || !deferred) return;
    return observe(el, entry => {
      // Hidden tab geometry cannot be used to estimate the restored scroll position.
      if (!entry.boundingClientRect.height || !entry.rootBounds?.width) return;
      if (!entry.isIntersecting) {
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed && selection.containsNode(el, true)) return;
        if (canSearch) setMatching(false);
        height.current = entry.boundingClientRect.height;
      }
      setNear(entry.isIntersecting);
    });
  }, [deferred, observe, canSearch]);

  // Preserve local editor, disclosure and widget state after interaction.
  return <div className="chat-turn-slot" ref={slot} data-windowed={defer || undefined}
    onFocusCapture={() => setRetained(true)}
    onClickCapture={e => {
      if ((e.target as Element).closest('button,summary,.chat-widget,[data-scene-panel]')) setRetained(true);
    }}
    tabIndex={mounted ? undefined : 0}
    aria-label={mounted ? undefined : chatSubject(turn)}
    style={mounted || matching ? undefined : { height: height.current }}>
    {mounted ? <StepTurn.Provider value={turn.id}>{children}</StepTurn.Provider> : searchable && <div className="chat-turn-find" hidden={!matching} ref={matching ? undefined : makeFindable}>
      {chatSubject(turn)}{'\n'}{searchable.thinking}{'\n'}{searchable.answer}
    </div>}
  </div>;
}
