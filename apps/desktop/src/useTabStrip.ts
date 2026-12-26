import { useLayoutEffect, useRef } from 'react';

const minTabWidth = 140;
const grow = { duration: 220, easing: 'cubic-bezier(.22,.72,.24,1)' };

// All edges interpolate between the same two layouts. In particular, closing
// a tab must not distribute the old bar width over the smaller set of tabs.
function resizeTabs(strip: HTMLElement, before: Element[], oldWidth: number, newWidth: number) {
  const bar = strip.parentElement!;
  const padding = bar.getBoundingClientRect().width - newWidth;
  const previousSlot = (oldWidth + 2) / before.length;
  const finalSlot = (newWidth + 2) / strip.childElementCount;
  const animations = Array.from(strip.children, (tab, i) => {
    const from = before.indexOf(tab);
    return tab.animate([from < 0 ? { flexBasis: '0px', opacity: 0 } : {
      flexBasis: (previousSlot - 2) + 'px', translate: ((from - i) * previousSlot) + 'px',
    }, { flexBasis: finalSlot - 2 + 'px', translate: '0px', opacity: 1 }], grow);
  });
  const width = bar.animate([{ width: oldWidth + padding + 'px' }, { width: newWidth + padding + 'px' }], grow);
  strip.toggleAttribute('data-sizing', true);
  const finish = () => strip.removeAttribute('data-sizing');
  width.onfinish = finish;
  return () => {
    width.onfinish = null;
    width.cancel();
    for (const animation of animations) animation.cancel();
    finish();
  };
}

// Keep the strip attached across document changes, including switching between
// a web page and its note. They share a workspace but occupy different slots.
export function useTabStrip(connected: boolean, count: number, index: number) {
  const ref = useRef<HTMLDivElement>(null);
  const update = useRef<(size: number, active: number) => void>(undefined);
  const mounted = connected && count > 0;

  useLayoutEffect(() => {
    const strip = ref.current;
    const bar = strip?.parentElement;
    const container = bar?.parentElement;
    if (!strip || !bar || !container) return;
    const [back, forward] = bar.querySelectorAll<HTMLButtonElement>('.tab-scroll');
    let size = 0, active = -1, width = 0, slots = 0;
    let oldTabs: Element[] = [], oldWidth = 0;
    let stopSizing: (() => void) | undefined;
    let reveal: Animation | undefined;
    const syncArrows = () => {
      back.disabled = strip.scrollLeft <= 1;
      forward.disabled = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1;
    };
    const layout = (nextSize: number, next: number) => {
      // Measure the stable grid column, not the pill growing inside it.
      const available = container.clientWidth;
      const resized = width !== available;
      if (!resized && size === nextSize && active === next) return;
      const overflow = nextSize > Math.max(1, Math.floor((available - 4) / minTabWidth));
      const motion = !matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (resized || size !== nextSize) {
        stopSizing?.();
        stopSizing = undefined;
        bar.toggleAttribute('data-overflow', overflow);
        slots = overflow ? Math.max(1, Math.floor((strip.clientWidth + 2) / minTabWidth)) : nextSize;
        strip.style.setProperty('--slots', String(slots));
        const newWidth = strip.getBoundingClientRect().width;
        if (motion && !resized && !overflow && oldTabs.length) {
          stopSizing = resizeTabs(strip, oldTabs, oldWidth, newWidth);
        }
        oldWidth = newWidth;
        oldTabs = overflow ? [] : Array.from(strip.children);
      }
      const switching = !resized && size === nextSize && active >= 0 && next >= 0;
      const appended = size > 0 && nextSize === size + 1 && next === size;
      const slide = switching && !strip.hasAttribute('data-sizing') && Math.abs(next - active) < slots;
      strip.toggleAttribute('data-slide', slide);
      strip.style.setProperty('--tab-index', String(Math.max(next, 0)));
      reveal?.cancel();
      if (next >= 0 && overflow) {
        strip.children[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      if (motion && overflow && (appended || (switching && !slide))) {
        reveal = strip.animate([{ opacity: 0 }, { opacity: 1 }], { ...grow, pseudoElement: '::before' });
      }
      width = available;
      size = nextSize;
      active = next;
      if (overflow) syncArrows();
    };
    update.current = layout;
    const observer = new ResizeObserver(() => layout(size, active));
    observer.observe(container);
    strip.addEventListener('scroll', syncArrows, { passive: true });
    return () => {
      observer.disconnect();
      stopSizing?.();
      strip.removeEventListener('scroll', syncArrows);
      reveal?.cancel();
      update.current = undefined;
    };
  }, [mounted]);

  useLayoutEffect(() => update.current?.(count, index), [mounted, count, index]);
  return ref;
}
