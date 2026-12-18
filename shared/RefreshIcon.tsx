import { useLayoutEffect, useRef } from 'react';
import { RefreshCw } from 'lucide-react';

// Let fast local reads complete immediately, but always finish one visible turn.
export function RefreshIcon({ busy = false, size = 14 }: { busy?: boolean; size?: number }) {
  const svg = useRef<SVGSVGElement>(null);
  const running = useRef(busy);
  const animate = useRef<() => void>(undefined);
  useLayoutEffect(() => {
    const node = svg.current!;
    const button = node.closest('button');
    let animation: Animation | undefined;
    function turn() {
      if (animation?.playState === 'running') return;
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      animation = node.animate(still ? [{ opacity: .35 }, { opacity: 1 }]
        : [{ transform: 'rotate(0)' }, { transform: 'rotate(360deg)' }],
        { duration: still ? 320 : 600, easing: still ? 'ease-out' : 'cubic-bezier(.35,.1,.25,1)' });
      animation.onfinish = () => { if (running.current && !still) turn(); };
    }
    animate.current = turn;
    button?.addEventListener('click', turn);
    return () => {
      button?.removeEventListener('click', turn);
      animate.current = undefined;
      animation?.cancel();
    };
  }, []);
  useLayoutEffect(() => {
    running.current = busy;
    if (busy) animate.current?.();
  }, [busy]);
  return <RefreshCw ref={svg} size={size} strokeWidth={1.8} aria-hidden="true"/>;
}
