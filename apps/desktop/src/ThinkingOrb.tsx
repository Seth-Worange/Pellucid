import { useEffect, useRef } from 'react';

export type OrbState = 'thinking' | 'searching' | 'streaming';

interface ThinkingOrbProps {
  state?: OrbState;
  size?: number;
  className?: string;
}

/**
 * Lightweight 2D Canvas dotted orb inspired by Libraries.dev Thinking Orbs.
 * Adapts automatically to the active theme's CSS color tokens, pauses when offscreen,
 * and respects prefers-reduced-motion.
 */
export function ThinkingOrb({ state = 'thinking', size = 16, className = '' }: ThinkingOrbProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(size * dpr);
    canvas.height = Math.round(size * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    let visible = true;
    let rafId = 0;

    const resolveAccent = () => {
      const style = getComputedStyle(canvas);
      return style.getPropertyValue('--sky').trim() || '#2b88eb';
    };

    let accent = resolveAccent();
    let lastColorCheck = performance.now();

    const dotCount = state === 'searching' ? 10 : 8;
    const center = size / 2;
    const baseRadius = size * 0.34;

    const draw = (now: number) => {
      if (now - lastColorCheck > 600) {
        accent = resolveAccent();
        lastColorCheck = now;
      }

      const t = reducedMotion ? 0.6 : now * 0.001;
      ctx.clearRect(0, 0, size, size);

      // Subtle core halo
      const corePulse = reducedMotion ? 1 : 0.85 + 0.15 * Math.sin(t * 3.1);
      ctx.save();
      ctx.globalAlpha = 0.22 * corePulse;
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.arc(center, center, size * 0.16 * corePulse, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      const speed = state === 'searching' ? 2.6 : state === 'streaming' ? 2.1 : 1.5;

      for (let i = 0; i < dotCount; i++) {
        const phase = (i / dotCount) * Math.PI * 2;
        const angle = phase + t * speed;
        const wobble = state === 'searching'
          ? 0.8 + 0.28 * Math.sin(t * 4.2 - phase * 2)
          : state === 'streaming'
            ? 0.92 + 0.12 * Math.sin(t * 3.4 + phase)
            : 0.84 + 0.22 * Math.sin(t * 2.4 + phase * 1.5);

        const r = baseRadius * wobble;
        const x = center + Math.cos(angle) * r;
        const y = center + Math.sin(angle) * r;

        const wave = 0.5 + 0.5 * Math.sin(angle - t * 1.8);
        const dotR = Math.max(0.95, size * (0.068 + 0.042 * wave));

        ctx.save();
        ctx.globalAlpha = 0.32 + 0.68 * wave;
        ctx.fillStyle = accent;
        ctx.beginPath();
        ctx.arc(x, y, dotR, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    };

    if (reducedMotion) {
      draw(0);
      return;
    }

    const tick = (now: number) => {
      if (visible) draw(now);
      rafId = requestAnimationFrame(tick);
    };

    const observer = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(entries => {
          visible = entries[0]?.isIntersecting ?? true;
        })
      : null;
    observer?.observe(canvas);

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      observer?.disconnect();
    };
  }, [size, state]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`thinking-orb${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
    />
  );
}
