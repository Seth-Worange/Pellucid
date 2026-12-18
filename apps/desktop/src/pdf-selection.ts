import type { PDFPageProxy } from 'pdfjs-dist';
import { recoverPdfMath, type PdfRun } from '../../../shared/pdf-math.ts';

function fontName(page: PDFPageProxy, id: string) {
  const fonts = page.commonObjs;
  return fonts.has(id) ? (fonts.get(id) as { name?: string } | null)?.name ?? '' : '';
}

// Tap the same stream consumed by TextLayerBuilder. No second page parse,
// offscreen canvases or extra operator lists to obtain font information.
export function selectionLayer(page: PDFPageProxy, host: HTMLElement, signal: AbortSignal) {
  const items: PdfRun[] = [];
  const streamTextContent: PDFPageProxy['streamTextContent'] = params =>
    page.streamTextContent(params).pipeThrough(new TransformStream({
      transform(chunk, controller) {
        for (const item of chunk.items) if (item.str) items.push(item);
        controller.enqueue(chunk);
      },
    }));
  const proxy: PDFPageProxy = Object.create(page, { streamTextContent: { value: streamTextContent } });
  let spans: HTMLSpanElement[] | undefined;
  function selected(range: Range) {
    if (!items.length || !host.contains(range.startContainer) || !host.contains(range.endContainer)) return null;
    spans ??= Array.from(host.querySelectorAll<HTMLSpanElement>('span[role="presentation"]'));
    if (spans.length !== items.length) { spans = undefined; return null; }
    const runs: PdfRun[] = [];
    const first = range.startContainer.parentElement, last = range.endContainer.parentElement;
    const start = spans.indexOf(first as HTMLSpanElement);
    const end = spans.indexOf(last as HTMLSpanElement);
    for (let i = Math.max(0, start); i <= (end < 0 ? items.length - 1 : end); i++) {
      const span = spans[i]!, item = items[i]!;
      if ((start < 0 || end < 0) && !range.intersectsNode(span)) continue;
      if (span.textContent !== item.str) return null;
      const str = item.str.slice(first === span ? range.startOffset : 0, last === span ? range.endOffset : undefined);
      if (str) runs.push(str === item.str ? item : { ...item, str });
    }
    return recoverPdfMath(runs, id => fontName(page, id));
  }
  host.addEventListener('copy', event => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData) return;
    const text = selected(selection.getRangeAt(0));
    if (!text) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true, signal });
  return { proxy, selected };
}
