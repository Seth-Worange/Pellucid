import { memo, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { EditorView } from '@codemirror/view';
import { L, type Locale } from './i18n.ts';
import { useOutlineSide } from './note-outline-side.ts';

export type NoteHeading = { at: number; level: number; title: string };

function sectionAt(items: NoteHeading[], pos: number) {
  let lo = 0, hi = items.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].at <= pos) lo = mid;
    else hi = mid;
  }
  return lo;
}

export const NoteOutline = memo(function NoteOutline({ editor, items, locale }: {
  editor: RefObject<EditorView | null>; items: NoteHeading[]; locale: Locale;
}) {
  const side = useOutlineSide();
  const id = useId();
  const container = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const timer = useRef<number>(0);
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(false);
  const [current, setCurrent] = useState(0);
  const [limit, setLimit] = useState(16);
  const label = L(locale, '笔记目录', 'Note outline');

  function toggle(next: boolean, delay = 0) {
    clearTimeout(timer.current);
    function change() {
      setOpen(next);
      if (next) setVisible(true);
      else timer.current = window.setTimeout(() => setVisible(false), 170);
    }
    if (!delay) change();
    else timer.current = window.setTimeout(change, delay);
  }
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  useLayoutEffect(() => {
    const view = editor.current;
    if (!view) return;
    const scroller = view.scrollDOM;
    let frame = 0;
    function measure() {
      frame = 0;
      const { scrollTop, clientHeight, scrollHeight } = scroller;
      if (!clientHeight) return;
      const top = Math.max(0, scrollTop - view!.documentPadding.top + 38);
      const atBottom = scrollTop > 1 && scrollTop + clientHeight >= scrollHeight - 2;
      setLimit(Math.max(2, Math.min(22, Math.floor((clientHeight - 52) / 11))));
      setCurrent(atBottom ? items.length - 1 : sectionAt(items, view!.lineBlockAtHeight(top).from));
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(measure); }
    const resize = new ResizeObserver(schedule);
    resize.observe(scroller);
    resize.observe(view.contentDOM);
    scroller.addEventListener('scroll', schedule, { passive: true });
    schedule();
    return () => {
      resize.disconnect();
      scroller.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
    };
  }, [editor, items]);
  useLayoutEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!container.current?.contains(e.target as Node)) toggle(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.stopPropagation();
      if (container.current?.contains(document.activeElement)) trigger.current?.focus();
      toggle(false);
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open) container.current?.querySelector<HTMLElement>('[aria-current]')?.scrollIntoView({ block:'nearest' });
  }, [open, current]);
  const active = Math.min(items.length - 1, current);
  const first = Math.max(0, Math.min(items.length - limit, active - Math.floor(limit / 2)));
  return <nav className="note-index" data-side={side} ref={container} aria-label={label}
    onPointerEnter={e => { if (e.pointerType === 'mouse') toggle(true, 90); }}
    onPointerLeave={() => { if (!container.current?.contains(document.activeElement)) toggle(false, 160); }}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) toggle(false); }}>
    <button type="button" ref={trigger} className="note-index-rail" aria-label={label}
      aria-expanded={open} aria-controls={id} onMouseDown={e => e.preventDefault()}
      onClick={e => {
        toggle(true);
        if (!e.detail) requestAnimationFrame(() => container.current?.querySelector<HTMLElement>('[aria-current]')?.focus());
      }}>
      {items.slice(first, first + limit).map((item, i) =>
        <i key={i} style={{ width: 23 - item.level * 3 }} data-current={first + i === active} />)}
    </button>
    <div className="note-index-panel" data-liquid-glass="popover" id={id} inert={!open}>
      {visible && <div className="note-index-links">{items.map((item, i) =>
        <button key={item.at} type="button" style={{paddingInlineStart:10+(item.level-1)*12}}
          title={item.title} aria-current={i===active?'location':undefined}
          onClick={() => {
            const view = editor.current;
            toggle(false);
            if (!view || item.at > view.state.doc.length) return;
            view.dispatch({selection:{anchor:view.state.doc.lineAt(item.at).to},
              effects:EditorView.scrollIntoView(item.at,{y:'start',yMargin:16})});
            setCurrent(i);
            view.focus();
          }}>{item.title}</button>)}</div>}
    </div>
  </nav>;
});
