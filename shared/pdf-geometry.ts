import type { PdfRect } from './protocol.ts';

// Stored coordinates use the unrotated page, with the origin at its top left.
export function rotatePdfPoint(point: { x: number; y: number }, degrees: number) {
  const { x, y } = point;
  switch ((degrees % 360 + 360) % 360) {
    case 90: return { x: 1 - y, y: x };
    case 180: return { x: 1 - x, y: 1 - y };
    case 270: return { x: y, y: 1 - x };
    default: return point;
  }
}

export function rotatePdfRect(rect: PdfRect, degrees: number): PdfRect {
  const { x, y, w, h } = rect;
  switch ((degrees % 360 + 360) % 360) {
    case 90: return { x: Math.max(0, 1 - y - h), y: x, w: h, h: w };
    case 180: return { x: Math.max(0, 1 - x - w), y: Math.max(0, 1 - y - h), w, h };
    case 270: return { x: y, y: Math.max(0, 1 - x - w), w: h, h: w };
    default: return rect;
  }
}

export function stepZoom(current: number, direction: 1 | -1): number {
  const percent = Math.round(current * 100);
  return Math.max(25, Math.min(6400, percent + direction * 20)) / 100;
}

// The reader stacks pages vertically, including placeholders for unloaded pages.
// Measure only the candidates on the search path, even with mixed page sizes.
export function nearestPdfPage<T extends { top: number; bottom: number }>(
  count: number, y: number, mode: 'center' | 'bounds', measure: (page: number) => T | undefined,
) {
  let low = 1, high = count;
  let nearest: { page: number; box: T } | undefined;
  let distance = Infinity;
  while (low <= high) {
    const page = Math.floor((low + high) / 2);
    const box = measure(page);
    if (!box || box.bottom <= box.top) return undefined;
    const point = mode === 'center' ? (box.top + box.bottom) / 2 : Math.max(box.top, Math.min(y, box.bottom));
    const delta = Math.abs(point - y);
    if (delta < distance || (delta === distance && nearest && page < nearest.page)) {
      nearest = { page, box };
      distance = delta;
    }
    if (point === y) break;
    if (point < y) low = page + 1;
    else high = page - 1;
  }
  return nearest;
}

// Express a painted region in page coordinates so its bitmap tracks the page between raster passes.
export function pdfRectStyle({ x, y, w, h }: PdfRect) {
  return { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' };
}

export function pdfRasterPlan(longSide: number, zoom: number, devicePixelRatio: number) {
  const fullScale = zoom * Math.max(devicePixelRatio, zoom <= 1.25 ? 2.5 : 2);
  const tiled = longSide * fullScale > 3600;
  return { tiled, previewScale: tiled ? 1600 / longSide : fullScale };
}
