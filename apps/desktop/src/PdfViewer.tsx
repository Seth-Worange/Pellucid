import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Crop, MousePointer2, ZoomIn, ZoomOut } from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { MAX_ARCHIVE_CHARS, MAX_QUOTE_CHARS } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, PdfRect } from '../../../shared/protocol.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const assetUrlCache = new Map<string, string>();

export function AssetImage({ asset, token, alt = 'PDF 区域截图' }: { asset: string; token: string; alt?: string }) {
  const [src, setSrc] = useState(() => assetUrlCache.get(asset) || '');
  useEffect(() => {
    const cached = assetUrlCache.get(asset);
    if (cached) { setSrc(cached); return; }
    let active = true;
    fetch(`/v1/assets/${asset}`, { headers: { Authorization: `Bearer ${token}` } })
      .then(res => (res.ok ? res.blob() : Promise.reject(new Error('load failed'))))
      .then(blob => {
        const url = URL.createObjectURL(blob);
        assetUrlCache.set(asset, url);
        if (active) setSrc(url);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [asset, token]);
  if (!src) return <div className="asset-placeholder muted">加载截图中…</div>;
  return <img className="asset-thumb" src={src} alt={alt} />;
}

function quickHash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
}

interface PdfViewerProps {
  sourceId: string;
  token: string;
  annotations: Annotation[];
  needsIndex: boolean;
  locateTarget?: { page: number; seq: number };
  onSelect: (bar: { left: number; top: number; anchor: Anchor } | null) => void;
  onIndexed: (markdown: string) => Promise<void>;
  onError: (message: string) => void;
}

export function PdfViewer({
  sourceId, token, annotations, needsIndex, locateTarget, onSelect, onIndexed, onError,
}: PdfViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [scale, setScale] = useState(1.25);
  const [tool, setTool] = useState<'text' | 'area'>('text');
  const [loading, setLoading] = useState(true);
  const [indexing, setIndexing] = useState(false);
  const indexedRef = useRef(false);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
    setLoading(true);
    setDoc(null);
    indexedRef.current = false;

    fetch(`/v1/sources/${sourceId}/pdf`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.message || `无法读取 PDF（HTTP ${res.status}）`);
        }
        return res.arrayBuffer();
      })
      .then(buf => {
        if (cancelled) return null;
        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        return loadingTask.promise;
      })
      .then(pdf => {
        if (!pdf || cancelled) return;
        setDoc(pdf);
        setNumPages(pdf.numPages);
        setLoading(false);
      })
      .catch(err => {
        if (!cancelled) {
          setLoading(false);
          onError(err instanceof Error ? err.message : 'PDF 加载失败');
        }
      });

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [onError, sourceId, token]);

  // Extract full text once in the background so FTS5 and AI full-context Q&A work immediately
  useEffect(() => {
    if (!doc || !needsIndex || indexedRef.current) return;
    indexedRef.current = true;
    let cancelled = false;
    setIndexing(true);
    (async () => {
      try {
        const parts: string[] = [];
        let total = 0;
        for (let p = 1; p <= doc.numPages && total < MAX_ARCHIVE_CHARS; p++) {
          const page = await doc.getPage(p);
          const content = await page.getTextContent();
          const text = content.items
            .map(item => ('str' in item ? item.str : ''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) {
            const block = `## 第 ${p} 页\n\n${text}`;
            parts.push(block);
            total += block.length;
          }
        }
        if (!cancelled && parts.length) {
          await onIndexed(parts.join('\n\n').slice(0, MAX_ARCHIVE_CHARS));
        }
      } catch {
        // ponytail: PDF may be scanned images without embedded text; keep placeholder quietly
      } finally {
        if (!cancelled) setIndexing(false);
      }
    })();
    return () => { cancelled = true; };
  }, [doc, needsIndex, onIndexed]);

  useEffect(() => {
    if (!locateTarget) return;
    pageRefs.current.get(locateTarget.page)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [locateTarget]);

  const byPage = new Map<number, Annotation[]>();
  for (const ann of annotations) {
    const p = ann.anchor.page;
    if (!p) continue;
    const list = byPage.get(p) ?? [];
    list.push(ann);
    byPage.set(p, list);
  }

  return <div className="pdf-shell">
    <div className="pdf-toolbar">
      <div className="actions">
        <button aria-pressed={tool === 'text'} onClick={() => { setTool('text'); onSelect(null); }}>
          <MousePointer2 size={14} strokeWidth={1.8} /> 划词
        </button>
        <button aria-pressed={tool === 'area'} onClick={() => { setTool('area'); onSelect(null); }}>
          <Crop size={14} strokeWidth={1.8} /> 框选截图
        </button>
      </div>
      <div className="actions">
        <span className="mono muted tabular">{numPages ? `共 ${numPages} 页` : '加载中…'}{indexing ? ' · 正在索引正文' : ''}</span>
        <button className="icon-btn" title="缩小" aria-label="缩小" onClick={() => setScale(s => Math.max(0.75, +(s - 0.15).toFixed(2)))}>
          <ZoomOut size={15} strokeWidth={1.8} />
        </button>
        <span className="mono tabular">{Math.round(scale * 100)}%</span>
        <button className="icon-btn" title="放大" aria-label="放大" onClick={() => setScale(s => Math.min(2.5, +(s + 0.15).toFixed(2)))}>
          <ZoomIn size={15} strokeWidth={1.8} />
        </button>
      </div>
    </div>

    <div className="pdf-pages" onScroll={() => onSelect(null)}>
      {loading && <p className="muted empty-pad">正在渲染 PDF 文档…</p>}
      {doc && Array.from({ length: numPages }, (_, i) => i + 1).map(pageNum => (
        <PdfPageView
          key={pageNum}
          doc={doc}
          pageNum={pageNum}
          scale={scale}
          tool={tool}
          token={token}
          annotations={byPage.get(pageNum) ?? []}
          registerRef={el => { if (el) pageRefs.current.set(pageNum, el); else pageRefs.current.delete(pageNum); }}
          onSelect={onSelect}
          onError={onError}
        />
      ))}
    </div>
  </div>;
}

function PdfPageView({
  doc, pageNum, scale, tool, token, annotations, registerRef, onSelect, onError,
}: {
  doc: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  tool: 'text' | 'area';
  token: string;
  annotations: Annotation[];
  registerRef: (el: HTMLDivElement | null) => void;
  onSelect: (bar: { left: number; top: number; anchor: Anchor } | null) => void;
  onError: (message: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 680, height: 900 });
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    registerRef(wrapRef.current);
    return () => registerRef(null);
  }, [registerRef]);

  useEffect(() => {
    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy['render']> | null = null;
    let textLayer: pdfjsLib.TextLayer | null = null;

    (async () => {
      try {
        const page = await doc.getPage(pageNum);
        if (cancelled) return;
        const viewport = page.getViewport({ scale });
        setSize({ width: viewport.width, height: viewport.height });

        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        renderTask = page.render({ canvas, canvasContext: ctx, viewport });
        await renderTask.promise;
        if (cancelled) return;

        const layerEl = textLayerRef.current;
        if (layerEl) {
          layerEl.replaceChildren();
          layerEl.style.setProperty('--scale-factor', String(viewport.scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;
          textLayer = new pdfjsLib.TextLayer({ textContentSource: textContent, container: layerEl, viewport });
          await textLayer.render();
        }
      } catch (err) {
        if (!cancelled && err instanceof Error && err.name !== 'RenderingCancelledException') {
          onError(`第 ${pageNum} 页渲染失败：${err.message}`);
        }
      }
    })();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [doc, onError, pageNum, scale]);

  function handleTextMouseUp() {
    if (tool !== 'text' || !wrapRef.current || !textLayerRef.current) return;
    const sel = window.getSelection();
    const range = sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    if (!range || !textLayerRef.current.contains(range.startContainer) || !textLayerRef.current.contains(range.endContainer)) {
      return;
    }
    const exact = range.toString().replace(/\s+/g, ' ').trim();
    if (!exact || exact.length > MAX_QUOTE_CHARS) { onSelect(null); return; }
    const box = wrapRef.current.getBoundingClientRect();
    const rects: PdfRect[] = [];
    for (const r of Array.from(range.getClientRects())) {
      if (r.width < 2 || r.height < 2) continue;
      rects.push({
        x: Math.max(0, Math.min(1, (r.left - box.left) / box.width)),
        y: Math.max(0, Math.min(1, (r.top - box.top) / box.height)),
        w: Math.max(0, Math.min(1, r.width / box.width)),
        h: Math.max(0, Math.min(1, r.height / box.height)),
      });
    }
    const anchorRect = range.getBoundingClientRect();
    const pageText = textLayerRef.current.textContent || exact;
    onSelect({
      left: Math.max(12, Math.min(anchorRect.left + anchorRect.width / 2 - 96, window.innerWidth - 220)),
      top: Math.max(12, anchorRect.top > 56 ? anchorRect.top - 50 : anchorRect.bottom + 8),
      anchor: {
        exact,
        prefix: '',
        suffix: '',
        start: Math.max(0, pageText.indexOf(exact)),
        pageHash: quickHash(`pdf-${pageNum}-${pageText.length}`),
        page: pageNum,
        rects: rects.slice(0, 120),
      },
    });
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (tool !== 'area' && !event.altKey) return;
    if (!wrapRef.current) return;
    event.preventDefault();
    onSelect(null);
    const box = wrapRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(box.width, event.clientX - box.left));
    const y = Math.max(0, Math.min(box.height, event.clientY - box.top));
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ x0: x, y0: y, x1: x, y1: y });
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag || !wrapRef.current) return;
    const box = wrapRef.current.getBoundingClientRect();
    setDrag(cur => cur && {
      ...cur,
      x1: Math.max(0, Math.min(box.width, event.clientX - box.left)),
      y1: Math.max(0, Math.min(box.height, event.clientY - box.top)),
    });
  }

  async function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (!drag || !wrapRef.current || !canvasRef.current) return;
    const box = wrapRef.current.getBoundingClientRect();
    const left = Math.min(drag.x0, drag.x1);
    const top = Math.min(drag.y0, drag.y1);
    const width = Math.abs(drag.x1 - drag.x0);
    const height = Math.abs(drag.y1 - drag.y0);
    setDrag(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (width < 16 || height < 16) return;

    const norm: PdfRect = {
      x: left / box.width,
      y: top / box.height,
      w: width / box.width,
      h: height / box.height,
    };

    try {
      const src = canvasRef.current;
      const sx = Math.floor(norm.x * src.width);
      const sy = Math.floor(norm.y * src.height);
      const sw = Math.max(1, Math.floor(norm.w * src.width));
      const sh = Math.max(1, Math.floor(norm.h * src.height));
      const crop = document.createElement('canvas');
      crop.width = sw;
      crop.height = sh;
      crop.getContext('2d')?.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
      const dataUrl = crop.toDataURL('image/png');
      const res = await fetch('/v1/assets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl }),
      });
      if (!res.ok) throw new Error('保存区域截图失败');
      const { asset } = await res.json() as { asset: string };
      onSelect({
        left: Math.max(12, Math.min(box.left + left + width / 2 - 96, window.innerWidth - 220)),
        top: Math.max(12, box.top + top > 56 ? box.top + top - 50 : box.top + top + height + 8),
        anchor: {
          exact: `[PDF 第 ${pageNum} 页区域截图]`,
          prefix: '',
          suffix: '',
          start: pageNum,
          pageHash: quickHash(`pdf-area-${pageNum}-${asset}`),
          page: pageNum,
          rects: [norm],
          imageAsset: asset,
        },
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : '区域截图失败');
    }
  }

  return <div
    ref={wrapRef}
    className={tool === 'area' ? 'pdf-page area-mode' : 'pdf-page'}
    style={{ width: size.width, height: size.height }}
    onMouseUp={handleTextMouseUp}
    onPointerDown={handlePointerDown}
    onPointerMove={handlePointerMove}
    onPointerUp={e => void handlePointerUp(e)}
  >
    <canvas ref={canvasRef} />
    <div ref={textLayerRef} className="textLayer" />
    <div className="pdf-overlay" aria-hidden="true">
      {annotations.map(ann => (ann.anchor.rects ?? []).map((rect, idx) => (
        <div
          key={`${ann.id}-${idx}`}
          className={`pdf-mark mark-${ann.color || 'amber'}${ann.anchor.imageAsset ? ' is-area' : ''}`}
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
        />
      )))}
      {drag && <div className="pdf-drag-box" style={{
        left: Math.min(drag.x0, drag.x1),
        top: Math.min(drag.y0, drag.y1),
        width: Math.abs(drag.x1 - drag.x0),
        height: Math.abs(drag.y1 - drag.y0),
      }} />}
    </div>
    <span className="pdf-page-num mono tabular">{pageNum}</span>
  </div>;
}
