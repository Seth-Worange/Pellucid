import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { usePresence } from './motion.tsx';

export interface SelectOption {
  value: string;
  label: string;
  triggerLabel?: string;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  size?: 'sm' | 'md';
  variant?: 'default' | 'ghost';
  typeAhead?: boolean;
  assigned?: boolean;
  className?: string;
  disabled?: boolean;
}

export function CustomSelect({
  value,
  options,
  onChange,
  ariaLabel,
  size = 'md',
  variant = 'default',
  typeAhead = false,
  assigned = false,
  className = '',
  disabled = false,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const menuView = usePresence(open ? true : null, 140);
  const [activeIdx, setActiveIdx] = useState(0);
  const [pos, setPos] = useState({
    left: -9999,
    top: -9999,
    minWidth: 120,
    maxHeight: 260,
    above: false,
  });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  const selected = options.find(opt => opt.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const idx = options.findIndex(opt => opt.value === value);
    setActiveIdx(idx >= 0 ? idx : 0);
  }, [open, options.length, value]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onResizeOrScroll = (e: Event) => {
      if (e.target instanceof Node && menuRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    let search = '', lastKey = 0;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key === 'Tab') {
        setOpen(false);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx(i => (i + 1) % Math.max(1, options.length));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx(i => (i - 1 + Math.max(1, options.length)) % Math.max(1, options.length));
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const chosen = options[activeIdxRef.current];
        if (chosen) onChange(chosen.value);
        setOpen(false);
        triggerRef.current?.focus();
      } else if (typeAhead && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) {
        e.preventDefault();
        const key = e.key.toLowerCase();
        search = (e.timeStamp-lastKey < 700 ? search : '') + key;
        lastKey = e.timeStamp;
        const match = (s:string) => options.findIndex(o => o.label.toLowerCase().startsWith(s));
        let index = match(search);
        if (index < 0) { search = key; index = match(key); }
        if (index >= 0) setActiveIdx(index);
      }
    };

    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResizeOrScroll);
    document.addEventListener('scroll', onResizeOrScroll, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResizeOrScroll);
      document.removeEventListener('scroll', onResizeOrScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [onChange, open, options, typeAhead]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const tr = triggerRef.current.getBoundingClientRect();
    // Clear the entire floating toolbar. Measure before the opening scale
    // animation so a menu above its trigger keeps the same gap after settling.
    const anchor = triggerRef.current.closest('[role="toolbar"]')?.getBoundingClientRect() ?? tr;
    const menu = menuRef.current;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minWidth = Math.min(Math.max(tr.width, 132), vw - 16);
    const width = Math.min(vw - 16, Math.max(menu.offsetWidth, minWidth));

    let left = tr.left;
    if (left + width > vw - 8) left = Math.max(8, vw - width - 8);
    if (left < 8) left = 8;

    const gap = 6;
    const below = vh - anchor.bottom - gap - 8;
    const above = anchor.top - gap - 8;
    const height = Math.min(260, menu.scrollHeight);
    const flip = height > below && above > below;
    const maxHeight = Math.max(0, Math.floor(Math.min(260, flip ? above : below)));
    const top = flip ? anchor.top - gap - Math.min(height, maxHeight) : anchor.bottom + gap;
    setPos({ left: Math.round(left), top: Math.round(top), minWidth: Math.round(minWidth), maxHeight, above: flip });
  }, [open, options.length]);

  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const option = menu?.children[activeIdx] as HTMLElement | undefined;
    if (!menu || !option) return;
    if (option.offsetTop < menu.scrollTop) menu.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = option.offsetTop + option.offsetHeight - menu.clientHeight;
    }
  }, [open, activeIdx, pos.maxHeight]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? menuId : undefined}
        aria-activedescendant={open && options[activeIdx] ? `${menuId}-${activeIdx}` : undefined}
        aria-label={ariaLabel}
        title={selected?.label}
        disabled={disabled}
        className={`custom-select-trigger size-${size} variant-${variant}${assigned ? ' assigned' : ''}${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => setOpen(v => !v)}
      >
        <span className="custom-select-label">{selected?.triggerLabel ?? selected?.label ?? value}</span>
        <ChevronDown size={size === 'sm' ? 13 : 14} className="custom-select-chevron" />
      </button>

      {menuView.value !== null && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="listbox"
          inert={!open}
          aria-label={ariaLabel}
          data-liquid-glass="popover" className="custom-select-menu"
          data-state={menuView.closing ? 'closed' : 'open'}
          style={{ left: pos.left, top: pos.top, minWidth: pos.minWidth, maxHeight: pos.maxHeight,
            transformOrigin: pos.above ? 'bottom left' : 'top left' }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                id={`${menuId}-${idx}`}
                type="button"
                role="option"
                tabIndex={-1}
                title={opt.label}
                aria-selected={isSelected}
                className={`custom-select-option${isSelected ? ' selected' : ''}${idx === activeIdx ? ' focused' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                  triggerRef.current?.focus({ preventScroll: true });
                }}
              >
                <span className="custom-select-option-label">{opt.label}</span>
                {isSelected && <Check size={13} className="custom-select-check" />}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
    </>
  );
}
