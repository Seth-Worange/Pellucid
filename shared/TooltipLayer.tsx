import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface TooltipState {
  text: string;
  rect: DOMRect;
}

/**
 * Global unified rounded tooltip layer shared by desktop and browser extension.
 * Intercepts native HTML `title` attributes across the app, migrates them to
 * `data-tooltip`, and renders consistent rounded, high-contrast tooltips instead
 * of sharp rectangular OS/Chromium tooltips.
 */
export function TooltipLayer() {
  const [tip, setTip] = useState<TooltipState | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; placement: 'top' | 'bottom' }>({
    left: -9999,
    top: -9999,
    placement: 'top',
  });
  const tipRef = useRef<HTMLDivElement>(null);
  const activeElRef = useRef<HTMLElement | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const lastClosedRef = useRef(0);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== undefined) {
        window.clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };

    const readTooltipText = (el: HTMLElement): string => {
      const liveTitle = el.getAttribute('title');
      if (liveTitle && liveTitle.trim()) {
        const clean = liveTitle.trim();
        el.setAttribute('data-tooltip', clean);
        // Preserve accessible name for icon-only controls when stripping native `title`.
        if (!el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby') && !el.textContent?.trim()) {
          el.setAttribute('aria-label', clean);
        }
        el.removeAttribute('title');
        return clean;
      }
      if (liveTitle === '') el.removeAttribute('title');
      return el.getAttribute('data-tooltip')?.trim() || '';
    };

    const hide = () => {
      clearTimer();
      activeElRef.current = null;
      lastClosedRef.current = Date.now();
      setTip(null);
    };

    const scheduleShow = (el: HTMLElement, immediate = false) => {
      clearTimer();
      const text = readTooltipText(el);
      if (!text) {
        setTip(null);
        return;
      }
      activeElRef.current = el;
      const warm = Date.now() - lastClosedRef.current < 280;
      const delay = immediate ? 80 : warm ? 40 : 220;
      timerRef.current = window.setTimeout(() => {
        if (activeElRef.current !== el || !el.isConnected) return;
        const freshText = readTooltipText(el);
        if (!freshText) return;
        setTip({ text: freshText, rect: el.getBoundingClientRect() });
      }, delay);
    };

    const onPointerOver = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>('[title], [data-tooltip]');
      if (!trigger || trigger.tagName === 'IFRAME') {
        if (activeElRef.current) hide();
        return;
      }
      if (trigger === activeElRef.current) return;
      scheduleShow(trigger);
    };

    const onPointerOut = (e: PointerEvent) => {
      const current = activeElRef.current;
      if (!current) return;
      const next = e.relatedTarget;
      if (next instanceof Node && current.contains(next)) return;
      hide();
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const trigger = target.closest<HTMLElement>('[title], [data-tooltip]');
      if (!trigger || trigger.tagName === 'IFRAME') return;
      // Avoid popping tooltips simply from mouse clicks
      if (typeof trigger.matches === 'function' && !trigger.matches(':focus-visible')) return;
      scheduleShow(trigger, true);
    };

    const onFocusOut = () => hide();
    const onPointerDown = () => hide();
    const onScroll = () => hide();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };

    document.addEventListener('pointerover', onPointerOver, true);
    document.addEventListener('pointerout', onPointerOut, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('focusout', onFocusOut, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      clearTimer();
      document.removeEventListener('pointerover', onPointerOver, true);
      document.removeEventListener('pointerout', onPointerOut, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('focusout', onFocusOut, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!tip || !el) return;
    if (typeof el.showPopover === 'function') {
      try {
        if (!el.matches(':popover-open')) el.showPopover();
      } catch { /* ignore unsupported popover environments */ }
    }
    const box = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 8;

    let left = tip.rect.left + tip.rect.width / 2 - box.width / 2;
    left = Math.max(8, Math.min(vw - box.width - 8, left));

    let placement: 'top' | 'bottom' = 'top';
    let top = tip.rect.top - box.height - gap;
    if (top < 8 && tip.rect.bottom + gap + box.height <= vh - 8) {
      placement = 'bottom';
      top = tip.rect.bottom + gap;
    } else if (top < 8) {
      top = Math.max(8, vh - box.height - 8);
    }

    setPos({ left: Math.round(left), top: Math.round(top), placement });
    return () => {
      if (typeof el.hidePopover === 'function') {
        try {
          if (el.matches(':popover-open')) el.hidePopover();
        } catch { /* ignore */ }
      }
    };
  }, [tip]);

  if (!tip) return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      popover="manual"
      data-liquid-glass="chip" className={`app-tooltip placement-${pos.placement}`}
      style={{ left: pos.left, top: pos.top }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
