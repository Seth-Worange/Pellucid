import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown } from 'lucide-react';
import { usePresence } from './motion.tsx';

export interface SelectOption {
  value: string;
  label: string;
}

interface CustomSelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  size?: 'sm' | 'md';
  variant?: 'default' | 'ghost';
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
  assigned = false,
  className = '',
  disabled = false,
}: CustomSelectProps) {
  const [open, setOpen] = useState(false);
  const menuView = usePresence(open ? true : null, 140);
  const [activeIdx, setActiveIdx] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; minWidth: number }>({
    left: -9999,
    top: -9999,
    minWidth: 120,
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
  }, [open, options, value]);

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
    const onKeyDown = (e: KeyboardEvent) => {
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
  }, [onChange, open, options]);

  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !menuRef.current) return;
    const tr = triggerRef.current.getBoundingClientRect();
    const mb = menuRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const minWidth = Math.max(tr.width, 132);
    const width = Math.max(mb.width, minWidth);

    let left = tr.left;
    if (left + width > vw - 8) left = Math.max(8, vw - width - 8);
    if (left < 8) left = 8;

    let top = tr.bottom + 4;
    if (top + mb.height > vh - 8 && tr.top - 4 - mb.height >= 8) {
      top = tr.top - 4 - mb.height;
    }
    setPos({ left: Math.round(left), top: Math.round(top), minWidth: Math.round(minWidth) });
  }, [open, options.length]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        disabled={disabled}
        className={`custom-select-trigger size-${size} variant-${variant}${assigned ? ' assigned' : ''}${open ? ' open' : ''}${className ? ` ${className}` : ''}`}
        onClick={() => setOpen(v => !v)}
      >
        <span className="custom-select-label">{selected?.label ?? value}</span>
        <ChevronDown size={size === 'sm' ? 13 : 14} className="custom-select-chevron" />
      </button>

      {menuView.value !== null && createPortal(
        <div
          ref={menuRef}
          role="listbox"
          aria-label={ariaLabel}
          data-liquid-glass="popover" className="custom-select-menu"
          data-state={menuView.closing ? 'closed' : 'open'}
          style={{ left: pos.left, top: pos.top, minWidth: pos.minWidth }}
        >
          {options.map((opt, idx) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`custom-select-option${isSelected ? ' selected' : ''}${idx === activeIdx ? ' focused' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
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
