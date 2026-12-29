import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Info } from 'lucide-react';

export function InfoTip({ text, label }: { text: string; label?: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const tip = ref.current;
    if (!open || !tip) return;
    const reposition = () => {
      const pos = tip.parentElement!.getBoundingClientRect();
      const x = pos.left + (pos.width - tip.offsetWidth) / 2;
      const y = pos.top - tip.offsetHeight - 6;
      tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, x)) + 'px';
      tip.style.top = (y >= 8 ? y : pos.bottom + 6) + 'px';
    };
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    tip.showPopover();
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('keydown', dismiss, true);
    return () => {
      tip.hidePopover();
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('keydown', dismiss, true);
    };
  }, [open, text]);

  return <span className="info-tip" onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
    <button type="button" className="icon-btn xs" aria-label={label ?? text} aria-describedby={label ? id : undefined}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}>
      <Info size={15} aria-hidden="true" />
    </button>
    <span ref={ref} className="app-tooltip" data-liquid-glass="chip" role="tooltip" id={id} popover="manual">{text}</span>
  </span>;
}
