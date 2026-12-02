import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type { PdfRect } from '../../../shared/protocol.ts';

export type PdfLink = { rect: PdfRect; url?: string; dest?: string | unknown[]; label?: string };

export async function pageLinks(page: PDFPageProxy): Promise<PdfLink[]> {
  const viewport = page.getViewport({ scale: 1, rotation: 0 });
  const links: PdfLink[] = [];
  for (const a of await page.getAnnotations({ intent: 'display' })) {
    if (a.subtype !== 'Link' || !Array.isArray(a.rect) || a.rect.length !== 4 || !a.rect.every(Number.isFinite)) continue;
    const url = typeof a.url === 'string' && /^https?:\/\//i.test(a.url) ? a.url : undefined;
    const dest = typeof a.dest === 'string' || Array.isArray(a.dest) ? a.dest : undefined;
    if (!url && !dest) continue;
    const [x1, y1] = viewport.convertToViewportPoint(a.rect[0], a.rect[1]) as [number, number];
    const [x2, y2] = viewport.convertToViewportPoint(a.rect[2], a.rect[3]) as [number, number];
    links.push({ url, dest, label: a.contentsObj?.str, rect: {
      x: Math.min(x1, x2) / viewport.width, y: Math.min(y1, y2) / viewport.height,
      w: Math.abs(x2 - x1) / viewport.width, h: Math.abs(y2 - y1) / viewport.height,
    } });
  }
  return links;
}

export async function resolvePdfDestination(doc: PDFDocumentProxy, destination: string | unknown[]) {
  const dest = typeof destination === 'string' ? await doc.getDestination(destination) : destination;
  if (!Array.isArray(dest)) return;
  const ref = dest[0];
  const index = Number.isInteger(ref) ? ref : ref && Number.isInteger(ref.num) ? await doc.getPageIndex(ref) : -1;
  if (index < 0 || index >= doc.numPages) return;
  const page = await doc.getPage(index + 1);
  const vp = page.getViewport({ scale: 1, rotation: 0 });
  const [left, , , top] = page.view;
  const kind = dest[1]?.name;
  const x = (['XYZ', 'FitR', 'FitV', 'FitBV'].includes(kind) && Number.isFinite(dest[2])) ? dest[2] : left;
  const yArg = kind === 'FitR' ? dest[5] : kind === 'XYZ' ? dest[3] : ['FitH', 'FitBH'].includes(kind) ? dest[2] : null;
  const [px, py] = vp.convertToViewportPoint(x, Number.isFinite(yArg) ? yArg : top);
  return { page: index + 1, x: px! / vp.width, y: py! / vp.height };
}
