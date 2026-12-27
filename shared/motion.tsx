import { useEffect, useRef, useState, type ReactNode } from 'react';

function reducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function readerScrollBehavior(): ScrollBehavior {
  return reducedMotion() ? 'instant' : 'smooth';
}

/**
 * Keeps the last non-empty value mounted for `ms` after it becomes empty, so a surface can play its exit animation
 * instead of vanishing. Re-showing during the exit swaps straight back in (interruptible).
 */
export function usePresence<T>(value: T | null | undefined | false, ms = 160): { value: T | null; closing: boolean } {
  const live = value === null || value === undefined || value === false ? null : (value as T);
  const [retained, setRetained] = useState<T | null>(live);
  const closing = live === null && retained !== null && ms > 0 && !reducedMotion();

  useEffect(() => {
    if (!closing) {
      setRetained(live);
      return;
    }
    const timer = window.setTimeout(() => setRetained(null), ms);
    return () => window.clearTimeout(timer);
  }, [live, closing, ms]);

  // While showing, always render the freshest value (no one-frame lag).
  return { value: closing ? retained : live, closing };
}

/**
 * Wraps a conditionally rendered subtree. While closing it keeps the last rendered children and marks the wrapper
 * `data-state="closed"`; CSS (`.presence[data-state='closed'] > *`) plays one shared exit animation.
 * Closing content must immediately stop accepting keyboard and pointer input.
 */
export function Presence({ show, ms = 160, children }: { show: boolean; ms?: number; children: ReactNode }) {
  const lastRef = useRef<ReactNode>(null);
  if (show) lastRef.current = children;
  const { value, closing } = usePresence(show ? true : null, ms);
  if (!value) return null;
  return (
    <div className="presence" data-state={closing ? 'closed' : 'open'} inert={closing}>
      {show ? children : lastRef.current}
    </div>
  );
}

/**
 * A number that ticks into place when it changes: it rolls up when it grows and down when it shrinks,
 * so a count never silently jumps.
 */
export function AnimatedNumber({ value, className = '' }: { value: number | string; className?: string }) {
  const prev = useRef(value);
  const dir = useRef<'up' | 'down'>('up');
  const changed = useRef(false);
  if (prev.current !== value) {
    const a = Number(prev.current);
    const b = Number(value);
    dir.current = Number.isFinite(a) && Number.isFinite(b) && b < a ? 'down' : 'up';
    prev.current = value;
    changed.current = true;
  }
  return (
    <span
      key={String(value)}
      className={`num-tick${className ? ` ${className}` : ''}`}
      data-dir={dir.current}
      data-tick={changed.current ? 'on' : 'off'}
    >
      {value}
    </span>
  );
}
