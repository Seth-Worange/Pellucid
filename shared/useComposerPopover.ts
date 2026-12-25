import { useCallback, useEffect, useId, useRef, useState } from 'react';

// Anchor the panel to its trigger, clamp it to the app and reposition on resize.
export function useComposerPopover(offset?:number) {
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const fixed=useRef<{left:number;width:number;x:number} | null>(null);
  const [open, setOpen] = useState(false);
  const placePopover = useCallback(() => {
    const button = triggerRef.current;
    const panel = popoverRef.current;
    if (!button || !panel?.matches(':popover-open')) return;
    const anchor = button.getBoundingClientRect();
    const gap = 8;
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const viewport = document.documentElement;
    let center = anchor.left + (offset ?? anchor.width / 2);
    // On a narrow pane a longer effort label can also shrink the model
    // button beside it. Only reposition if the pane itself moves or resizes.
    if (offset!==undefined) {
      const bar=button.closest('.composer-bar,.chat-composer-foot')?.getBoundingClientRect();
      if (bar) {
        if (fixed.current?.left===bar.left && fixed.current.width===bar.width) center=fixed.current.x;
        else fixed.current={left:bar.left,width:bar.width,x:center};
      }
    }
    const left = Math.max(gap, Math.min(center - width / 2, viewport.clientWidth - width - gap));
    const above = anchor.top - height - gap;
    const below = anchor.bottom + gap;
    const useBelow = above < gap && below + height <= viewport.clientHeight - gap;
    const top = Math.max(gap, Math.min(useBelow ? below : above, viewport.clientHeight - height - gap));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.transformOrigin = `${Math.max(0, Math.min(width, center - left))}px ${useBelow ? 'top' : 'bottom'}`;
    panel.dataset.positioned = 'true';
  }, [offset]);
  useEffect(() => {
    if (!open || !triggerRef.current || !popoverRef.current) return;
    const observer = new ResizeObserver(placePopover);
    observer.observe(triggerRef.current);
    observer.observe(popoverRef.current);
    const chat = triggerRef.current.closest('.chat-shell');
    if (chat) observer.observe(chat);
    window.addEventListener('resize', placePopover);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', placePopover);
    };
  }, [open, placePopover]);
  function togglePopover() {
    const panel=popoverRef.current;
    const shown=!!panel?.matches(':popover-open');
    setOpen(shown);
    if (shown) placePopover();
    else {
      fixed.current=null;
      if (panel) delete panel.dataset.positioned;
    }
    return shown;
  }
  return {popoverId,triggerRef,popoverRef,togglePopover,open};
}
