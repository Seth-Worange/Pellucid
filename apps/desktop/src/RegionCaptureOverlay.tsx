import { useEffect, useRef, useState } from 'react';
import { L, type Locale } from './i18n.ts';

export interface CaptureViewportRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface RegionCaptureOverlayProps {
  locale: Locale;
  active: boolean;
  onCancel: () => void;
  onCapture: (rect: CaptureViewportRect) => void;
}

/**
 * Translucent snip overlay mounted inside a reader stage (WebLiveViewer or Markdown reader).
 * Dragging draws a crisp selection frame; releasing hides the overlay and reports viewport coordinates
 * so Electron's webContents.capturePage can capture the exact clean pixels underneath.
 */
export function RegionCaptureOverlay({ locale, active, onCancel, onCapture }: RegionCaptureOverlayProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    if (!active) {
      setDrag(null);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDrag(null);
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, onCancel]);

  if (!active) return null;

  const box = drag
    ? {
        left: Math.min(drag.x0, drag.x1),
        top: Math.min(drag.y0, drag.y1),
        width: Math.abs(drag.x1 - drag.x0),
        height: Math.abs(drag.y1 - drag.y0),
      }
    : null;

  return (
    <div
      ref={hostRef}
      className="region-capture-overlay"
      role="application"
      aria-label={L(locale, '拖拽框选截图区域，按 Esc 取消', 'Drag to select capture area, press Esc to cancel')}
      onPointerDown={e => {
        if (e.button !== 0) return;
        const rect = hostRef.current?.getBoundingClientRect();
        if (!rect) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        setDrag({ x0: x, y0: y, x1: x, y1: y });
      }}
      onPointerMove={e => {
        if (!drag) return;
        const rect = hostRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
        const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
        setDrag(cur => (cur ? { ...cur, x1: x, y1: y } : null));
      }}
      onPointerUp={e => {
        if (!drag) return;
        const hostRect = hostRef.current?.getBoundingClientRect();
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        const left = Math.min(drag.x0, drag.x1);
        const top = Math.min(drag.y0, drag.y1);
        const width = Math.abs(drag.x1 - drag.x0);
        const height = Math.abs(drag.y1 - drag.y0);
        setDrag(null);
        if (!hostRect || width < 14 || height < 14) {
          onCancel();
          return;
        }
        onCapture({
          x: hostRect.left + left,
          y: hostRect.top + top,
          width,
          height,
        });
      }}
    >
      {box && box.width >= 4 && box.height >= 4 && (
        <div
          className="region-capture-box"
          style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
        >
          <span className="region-capture-size tabular">
            {Math.round(box.width)} × {Math.round(box.height)}
          </span>
        </div>
      )}
    </div>
  );
}
