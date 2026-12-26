import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import './chat-scroll.css';

/** A single owner for the scroll position, including while a reply grows mid-jump. */
export function useChatScroll(active: boolean, holdPosition = false) {
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const following = useRef(true);
  const navigate = useRef<((row?: HTMLElement) => void) | null>(null);
  const jumpRef = useRef<HTMLButtonElement>(null);
  const follow = useCallback(() => {
    following.current = true;
    setShowJump(false);
  }, []);
  const jump = useCallback(() => navigate.current?.(), []);
  const jumpToTurn = useCallback((row: HTMLElement) => navigate.current?.(row), []);

  useLayoutEffect(() => {
    const view = body?.parentElement;
    if (!active || !body || !view) return;
    let frame = 0;
    let previous = view.scrollTop;
    let anchor: HTMLElement | null = null;
    const end = () => Math.max(0, view.scrollHeight - view.clientHeight);
    function stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      if (jumpRef.current) jumpRef.current.dataset.scrolling = 'false';
    }
    function detach() {
      stop();
      anchor = null;
      following.current = false;
      setShowJump(end() - view!.scrollTop > 24);
    }
    function scroll() {
      const top = view!.scrollTop;
      if (!frame && top !== previous) {
        anchor = null;
        if (top < previous - 1) following.current = false;
        if (end() - top <= 2 || (top > previous && end() - top <= 24)) following.current = true;
        setShowJump(!following.current && end() - top > 24);
      }
      previous = top;
    }
    function resize() {
      if (frame) return;
      if (following.current || anchor?.parentElement !== body) anchor = null;
      if (anchor) {
        // content-visibility can replace several estimated row heights after
        // a long jump. Keep the question in place until the reader scrolls.
        const offset = anchor.getBoundingClientRect().top - view!.getBoundingClientRect().top - 12;
        if (Math.abs(offset) > 1) view!.scrollTop += offset;
        previous = view!.scrollTop;
      } else if (following.current && !holdPosition) {
        const target = end();
        if (Math.abs(view!.scrollTop - target) > 1) view!.scrollTop = target;
        previous = view!.scrollTop;
      }
      setShowJump(!following.current && end() - view!.scrollTop > 24);
    }
    navigate.current = row => {
      if (row) {
        if (row.parentElement !== body) return;
        // Jump directly over windowed answers. Scrolling through them would mount
        // intermediate rows and move the destination as their heights change.
        stop();
        following.current = false;
        anchor = row;
        resize();
        return;
      }
      stop();
      anchor = null;
      follow();
      const from = view.scrollTop, distance = end() - from;
      if (distance < 2 || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        view.scrollTop = end();
        previous = view.scrollTop;
        return;
      }
      const start = performance.now();
      const duration = Math.min(460, 220 + distance * 0.065);
      if (jumpRef.current) jumpRef.current.dataset.scrolling = 'true';
      function tick(now: number) {
        const t = Math.min(1, (now - start) / duration);
        view!.scrollTop = from + (end() - from) * (1 - (1 - t) ** 3);
        previous = view!.scrollTop;
        if (t < 1) frame = requestAnimationFrame(tick);
        else stop();
      }
      frame = requestAnimationFrame(tick);
    };
    const wheel = (e: WheelEvent) => { if (e.deltaY < 0 || frame || anchor) detach(); };
    const pointer = (e: PointerEvent) => {
      if (anchor || frame || e.pointerType === 'touch' || e.target === view || (e.target as Element).closest('summary,.chat-widget')) detach();
    };
    const key = (e: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(e.key) || frame || anchor) detach();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(body);
    observer.observe(view);
    view.addEventListener('scroll', scroll, { passive: true });
    view.addEventListener('wheel', wheel, { passive: true });
    view.addEventListener('pointerdown', pointer);
    view.addEventListener('keydown', key);
    // Native find-in-page may originate outside an embedded chat frame.
    view.addEventListener('beforematch', detach, true);
    resize();
    return () => {
      stop();
      navigate.current = null;
      observer.disconnect();
      view.removeEventListener('scroll', scroll);
      view.removeEventListener('wheel', wheel);
      view.removeEventListener('pointerdown', pointer);
      view.removeEventListener('keydown', key);
      view.removeEventListener('beforematch', detach, true);
    };
  }, [active, body, holdPosition, follow]);
  return { bodyRef: setBody, body: active ? body : null, jumpRef, showJump, jump, jumpToTurn, follow };
}
