import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Circle, Crop, Eraser, Hand, ListTree,
  Maximize2, Minimize2, MousePointer2, MoveUpRight, PenTool, Redo2, RotateCw, Search,
  Square as SquareIcon, Strikethrough, Trash2, Type as TypeIcon, Underline, Undo2, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { TextLayerBuilder } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { blobToUploadableDataUrl, uploadImageAsset } from './imageUtils.ts';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { MAX_ARCHIVE_CHARS, MAX_QUOTE_CHARS, annotationDrawing } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, PageDrawing, PdfRect } from '../../../shared/protocol.ts';
import { usePdfDrawings } from './pdf-drawings.ts';
import type { FloatingToolbarState } from './FloatingToolbar.tsx';
import { L, t, type Locale } from './i18n.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const assetUrlCache = new Map<string, string>();

export function AssetImage({ asset, token, locale = 'zh', alt, onLoad }: {
  asset: string; token: string; locale?: Locale; alt?: string; onLoad?: () => void;
}) {
  const [src, setSrc] = useState(() => assetUrlCache.get(asset) || '');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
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
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [asset, token]);
  if (failed || !src) {
    return (
      <div className="asset-placeholder muted">
        {failed ? L(locale, '截图加载失败，请重新预览', 'Failed to load snapshot') : L(locale, '加载截图中…', 'Loading snapshot…')}
      </div>
    );
  }
  return <img className="asset-thumb" src={src} alt={alt || L(locale, 'PDF 区域截图', 'PDF region snapshot')} onLoad={onLoad} onError={() => setFailed(true)} />;
}

function quickHash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
}

function extractContinuousRects(range: Range, root: HTMLElement, box: DOMRect) {
  const raw: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  const pushFromNode = (node: Text, start: number, end: number) => {
    if (end <= start || !node.data.slice(start, end).trim()) return;
    const sub = document.createRange();
    sub.setStart(node, start);
    sub.setEnd(node, end);
    for (const r of Array.from(sub.getClientRects())) {
      if (r.width < 1.5 || r.height < 1.5) continue;
      raw.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
    }
  };

  if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
    pushFromNode(range.startContainer as Text, range.startOffset, range.endOffset);
  } else {
    const ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : root;
    const walker = document.createTreeWalker(ancestor, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      if (!range.intersectsNode(n)) continue;
      const start = n === range.startContainer ? range.startOffset : 0;
      const end = n === range.endContainer ? range.endOffset : n.data.length;
      pushFromNode(n, start, end);
    }
  }

  if (!raw.length) return null;

  raw.sort((a, b) => {
    const lineTol = Math.min(a.bottom - a.top, b.bottom - b.top) * 0.5;
    if (Math.abs(a.top - b.top) > lineTol) return a.top - b.top;
    return a.left - b.left;
  });

  const merged: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  for (const curr of raw) {
    const prev = merged[merged.length - 1];
    const prevH = prev ? prev.bottom - prev.top : 0;
    const currH = curr.bottom - curr.top;
    const maxH = Math.max(prevH, currH);
    const sameLine = prev
      && Math.abs((prev.top + prev.bottom) / 2 - (curr.top + curr.bottom) / 2) <= maxH * 0.55;
    const closeHorizontally = prev && curr.left <= prev.right + Math.max(maxH * 0.85, 8);
    if (sameLine && closeHorizontally) {
      prev.left = Math.min(prev.left, curr.left);
      prev.top = Math.min(prev.top, curr.top);
      prev.right = Math.max(prev.right, curr.right);
      prev.bottom = Math.max(prev.bottom, curr.bottom);
    } else {
      merged.push({ ...curr });
    }
  }

  let minL = Infinity; let minT = Infinity; let maxR = -Infinity; let maxB = -Infinity;
  const rects: PdfRect[] = [];
  for (const r of merged) {
    minL = Math.min(minL, r.left);
    minT = Math.min(minT, r.top);
    maxR = Math.max(maxR, r.right);
    maxB = Math.max(maxB, r.bottom);
    rects.push({
      x: Math.max(0, Math.min(1, (r.left - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (r.top - box.top) / box.height)),
      w: Math.max(0, Math.min(1, (r.right - r.left) / box.width)),
      h: Math.max(0, Math.min(1, (r.bottom - r.top) / box.height)),
    });
  }
  return { rects: rects.slice(0, 120), bounds: { left: minL, right: maxR, top: minT, bottom: maxB } };
}

function rectsNormBounds(rects: PdfRect[]) {
  let minX = 1; let minY = 1; let maxX = 0; let maxY = 0;
  for (const r of rects) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return { minX, minY, maxX, maxY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

function normToScreenRect(box: DOMRect, rects: PdfRect[]) {
  const b = rectsNormBounds(rects);
  return {
    left: box.left + b.minX * box.width,
    right: box.left + b.maxX * box.width,
    top: box.top + b.minY * box.height,
    bottom: box.top + b.maxY * box.height,
  };
}

interface DraftSelection {
  page: number;
  rects: PdfRect[];
  mode: 'create' | 'edit';
  anchor?: Anchor;
  annotation?: Annotation;
}

interface OutlineItem {
  title: string;
  page: number;
  level: number;
}

export interface PdfCiteFlash {
  page?: number;
  rects?: PdfRect[];
  text?: string;
  seq: number;
}

const ZOOM_STOPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5, 6, 8, 12, 16, 24, 32, 48, 64] as const;

function stepZoom(current: number, dir: 1 | -1): number {
  if (dir > 0) {
    const next = ZOOM_STOPS.find(s => s > current + 0.005);
    return next ?? ZOOM_STOPS[ZOOM_STOPS.length - 1]!;
  }
  for (let i = ZOOM_STOPS.length - 1; i >= 0; i--) {
    if (ZOOM_STOPS[i]! < current - 0.005) return ZOOM_STOPS[i]!;
  }
  return ZOOM_STOPS[0]!;
}

type PdfTool = 'pan' | 'text' | 'underline' | 'strike' | 'rect' | 'ellipse' | 'arrow' | 'draw' | 'note' | 'eraser' | 'area';
const DRAW_COLORS = ['#f0b429', '#e45c70', '#2b88eb', '#28a96e', '#8b5cf6'] as const;
const STROKE_WIDTHS = [1.5, 2.5, 4.5] as const;
type DrawingHistory = { before: PageDrawing[]; after: PageDrawing[] };

function applyDrawingHistory(current: PageDrawing[], from: PageDrawing[], to: PageDrawing[]) {
  const previous = new Map(from.map(item => [item.id, item]));
  const replacement = new Map(to.map(item => [item.id, item]));
  const items = new Map(current.map(item => [item.id, item]));
  for (const id of previous.keys()) if (!replacement.has(id)) items.delete(id);
  for (const item of to) if (previous.get(item.id) !== item) items.set(item.id, item);
  return [...items.values()];
}

function pointToSegDist(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-9) return Math.hypot(px - x0, py - y0);
  const t = Math.max(0, Math.min(1, ((px - x0) * dx + (py - y0) * dy) / len2));
  return Math.hypot(px - (x0 + t * dx), py - (y0 + t * dy));
}

function hitTestDrawing(d: PageDrawing, nx: number, ny: number, tol = 0.014): boolean {
  if ((d.kind === 'underline' || d.kind === 'strike') && d.rect) {
    return nx >= d.rect.x - tol && nx <= d.rect.x + d.rect.w + tol
      && ny >= d.rect.y - tol && ny <= d.rect.y + d.rect.h + tol;
  }
  if (d.kind === 'rect' && d.rect) {
    const { x, y, w, h } = d.rect;
    const nearLeft = Math.abs(nx - x) <= tol && ny >= y - tol && ny <= y + h + tol;
    const nearRight = Math.abs(nx - (x + w)) <= tol && ny >= y - tol && ny <= y + h + tol;
    const nearTop = Math.abs(ny - y) <= tol && nx >= x - tol && nx <= x + w + tol;
    const nearBottom = Math.abs(ny - (y + h)) <= tol && nx >= x - tol && nx <= x + w + tol;
    return nearLeft || nearRight || nearTop || nearBottom;
  }
  if (d.kind === 'ellipse' && d.rect) {
    const cx = d.rect.x + d.rect.w / 2;
    const cy = d.rect.y + d.rect.h / 2;
    const rx = Math.max(0.004, d.rect.w / 2);
    const ry = Math.max(0.004, d.rect.h / 2);
    const normDist = Math.hypot((nx - cx) / rx, (ny - cy) / ry);
    return Math.abs(normDist - 1) <= Math.max(0.14, tol / Math.min(rx, ry));
  }
  if (d.kind === 'arrow' && d.line) {
    return pointToSegDist(nx, ny, d.line.x0, d.line.y0, d.line.x1, d.line.y1) <= tol;
  }
  if (d.kind === 'draw' && d.points && d.points.length >= 2) {
    for (let i = 1; i < d.points.length; i++) {
      const a = d.points[i - 1]!;
      const b = d.points[i]!;
      if (pointToSegDist(nx, ny, a.x, a.y, b.x, b.y) <= tol) return true;
    }
    return false;
  }
  if (d.kind === 'note' && d.pos) {
    return nx >= d.pos.x - 0.01 && nx <= d.pos.x + 0.18 && ny >= d.pos.y - 0.01 && ny <= d.pos.y + 0.05;
  }
  return false;
}

interface PdfViewerProps {
  locale: Locale;
  active?: boolean;
  sourceId: string;
  token: string;
  annotations: Annotation[];
  needsIndex: boolean;
  activeAnnotationId?: string;
  toolbarOpen?: boolean;
  locateTarget?: { page: number; seq: number };
  citeFlash?: PdfCiteFlash | null;
  onToolbar: (state: FloatingToolbarState | null) => void;
  onOpenAnnotation: (id: string) => void;
  onDrawingsSaved: (annotations: Annotation[]) => void;
  onIndexed: (markdown: string) => Promise<void>;
  onNotice?: (message: string) => void;
  onError: (message: string) => void;
}

export function PdfViewer({
  locale, active = true, sourceId, token, annotations, needsIndex,
  activeAnnotationId, toolbarOpen, locateTarget, citeFlash, onToolbar: showToolbar, onOpenAnnotation, onIndexed, onDrawingsSaved, onNotice, onError,
}: PdfViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({ width: 612, height: 792 });
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [tool, setTool] = useState<PdfTool>('pan');
  const [drawColor, setDrawColor] = useState<string>(DRAW_COLORS[1]);
  const [strokeWidth, setStrokeWidth] = useState<number>(STROKE_WIDTHS[1]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [spacePan, setSpacePan] = useState(false);
  const [shiftSelect, setShiftSelect] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [armedTextPage, setArmedTextPage] = useState<number>();
  const { drawings, current: drawingsRef, replace: replaceDrawings } = usePdfDrawings(sourceId, token, onError, onDrawingsSaved);
  const pendingShape = useRef<{ id: string; rect: FloatingToolbarState['rect'] } | null>(null);
  const visibleDrawings = useMemo(() => [
    ...drawings.filter(d => !d.rect || (d.kind !== 'rect' && d.kind !== 'ellipse')),
    ...annotations.flatMap(a => annotationDrawing(a) ?? []),
  ], [drawings, annotations]);
  useEffect(() => {
    const cancel = () => { pendingShape.current = null; };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') cancel(); };
    window.addEventListener('pointerdown', cancel, true);
    window.addEventListener('scroll', cancel, true);
    window.addEventListener('keydown', escape);
    return () => {
      cancel();
      window.removeEventListener('pointerdown', cancel, true);
      window.removeEventListener('scroll', cancel, true);
      window.removeEventListener('keydown', escape);
    };
  }, [sourceId, active]);
  const [historyPast, setHistoryPast] = useState<DrawingHistory[]>([]);
  const [historyFuture, setHistoryFuture] = useState<DrawingHistory[]>([]);
  const panOriginRef = useRef<{ pointer: number; x: number; y: number; left: number; top: number; moved: boolean; textPage?: number } | null>(null);
  const didPanRef = useRef(false);
  const currentPageRef = useRef(1);
  const handledCiteSeqRef = useRef(0);
  const [viewWidth, setViewWidth] = useState(0);

  useEffect(() => {
    setHistoryPast([]);
    setHistoryFuture([]);
    setSelectedDrawingId(null);
  }, [sourceId]);

  const commitDrawings = useCallback((updater: (prev: PageDrawing[]) => PageDrawing[]) => {
    const prev = drawingsRef.current;
    const next = updater(prev);
    if (next === prev) return;
    const retained = new Set(next.map(d => d.id));
    const before = prev.map(d => {
      if (retained.has(d.id) || (d.kind !== 'rect' && d.kind !== 'ellipse')) return d;
      const annotation = annotations.find(a => a.id === d.id);
      return (annotation && annotationDrawing(annotation)) || d;
    });
    setHistoryPast(past => [...past.slice(-59), { before, after: next }]);
    setHistoryFuture([]);
    replaceDrawings(next);
  }, [annotations, drawingsRef, replaceDrawings]);

  const addDrawings = useCallback((items: PageDrawing[]) => {
    if (!items.length) return;
    commitDrawings(prev => [...prev, ...items]);
  }, [commitDrawings]);

  const deleteDrawing = useCallback((id: string) => {
    commitDrawings(prev => {
      if (!prev.some(d => d.id === id)) return prev;
      return prev.filter(d => d.id !== id);
    });
    setSelectedDrawingId(cur => (cur === id ? null : cur));
  }, [commitDrawings]);

  const onToolbar = useCallback((state: FloatingToolbarState | null) => {
    if (state?.mode === 'edit' && state.annotation.anchor.shape) {
      showToolbar({ ...state, removeDrawing: () => deleteDrawing(state.annotation.id) });
    } else showToolbar(state);
  }, [deleteDrawing, showToolbar]);
  useEffect(() => {
    const pending = pendingShape.current;
    if (!pending || !active) return;
    const annotation = annotations.find(a => a.id === pending.id);
    if (annotation) {
      pendingShape.current = null;
      onToolbar({ mode: 'edit', rect: pending.rect, annotation });
    }
  }, [annotations, onToolbar, active]);

  const updateDrawingColor = useCallback((id: string, color: string) => {
    commitDrawings(prev => prev.map(d => (d.id === id ? { ...d, color } : d)));
  }, [commitDrawings]);

  const undoDrawing = useCallback(() => {
    const previous = historyPast.at(-1);
    if (!previous) return;
    setHistoryFuture(fut => [previous, ...fut.slice(0, 59)]);
    showToolbar(null);
    replaceDrawings(applyDrawingHistory(drawingsRef.current, previous.after, previous.before));
    setSelectedDrawingId(null);
    setHistoryPast(past => past.slice(0, -1));
  }, [drawingsRef, historyPast, replaceDrawings, showToolbar]);

  const redoDrawing = useCallback(() => {
    const next = historyFuture[0];
    if (!next) return;
    setHistoryPast(past => [...past.slice(-59), next]);
    showToolbar(null);
    replaceDrawings(applyDrawingHistory(drawingsRef.current, next.before, next.after));
    setSelectedDrawingId(null);
    setHistoryFuture(fut => fut.slice(1));
  }, [drawingsRef, historyFuture, replaceDrawings, showToolbar]);

  // Keep PDF horizontally centered when window resizes
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    let prevW = el.clientWidth;
    setViewWidth(prevW);
    const ro = new ResizeObserver(() => {
      const nextW = el.clientWidth;
      setViewWidth(nextW);
      if (nextW > 0 && prevW > 0 && nextW !== prevW) {
        if (el.scrollWidth <= nextW + 4) {
          el.scrollLeft = 0;
        } else {
          const centerRatio = (el.scrollLeft + prevW / 2) / Math.max(1, el.scrollWidth);
          el.scrollLeft = Math.max(0, centerRatio * el.scrollWidth - nextW / 2);
        }
      }
      prevW = nextW;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc]);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const [showOutline, setShowOutline] = useState(false);

  const [showFind, setShowFind] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [pageTexts, setPageTexts] = useState<string[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);

  const [loading, setLoading] = useState(true);
  const [indexing, setIndexing] = useState(false);
  const [draftSelection, setDraftSelection] = useState<DraftSelection | null>(null);
  const [activeCite, setActiveCite] = useState<{ page: number; rects?: PdfRect[]; text?: string; seq: number } | null>(null);

  const indexedRef = useRef(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const restoredPageRef = useRef(false);
  const zoomAnchorRef = useRef<{ page: number; nx: number; ny: number; viewX: number; viewY: number } | null>(null);
  const suppressScrollRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync draftSelection cleanup when FloatingToolbar closes externally (highlight created/deleted/clicked away)
  useEffect(() => {
    if (toolbarOpen === false) setDraftSelection(null);
  }, [toolbarOpen]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
    setLoading(true);
    setDoc(null);
    setOutline([]);
    setPageTexts([]);
    setDraftSelection(null);
    indexedRef.current = false;
    restoredPageRef.current = false;

    fetch(`/v1/sources/${sourceId}/pdf`, { headers: { Authorization: `Bearer ${token}` } })
      .then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.message || L(locale, `无法读取 PDF（HTTP ${res.status}）`, `Unable to load PDF (HTTP ${res.status})`));
        }
        return res.arrayBuffer();
      })
      .then(buf => {
        if (cancelled) return null;
        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        return loadingTask.promise;
      })
      .then(async pdf => {
        if (!pdf || cancelled) return;
        const firstPage = await pdf.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        if (cancelled) return;
        setBaseSize({ width: vp.width, height: vp.height });
        setDoc(pdf);
        setNumPages(pdf.numPages);
        setLoading(false);

        const avail = scrollerRef.current ? scrollerRef.current.clientWidth - 48 : 820;
        if (avail > 240 && vp.width > 0) {
          setScale(Math.max(0.8, Math.min(1.65, +(avail / vp.width).toFixed(2))));
        }

        try {
          const rawOutline = await pdf.getOutline();
          if (rawOutline?.length && !cancelled) {
            const flat: OutlineItem[] = [];
            const walk = async (items: typeof rawOutline, level: number) => {
              for (const item of items) {
                if (flat.length >= 200) break;
                let page = 1;
                try {
                  const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
                  if (Array.isArray(dest) && dest[0]) {
                    page = (await pdf.getPageIndex(dest[0])) + 1;
                  }
                } catch { /* ignore unresolvable outline destination */ }
                flat.push({ title: item.title.trim() || L(locale, '未命名章节', 'Untitled section'), page, level });
                if (item.items?.length) await walk(item.items, Math.min(level + 1, 3));
              }
            };
            await walk(rawOutline, 1);
            if (!cancelled && flat.length) setOutline(flat);
          }
        } catch { /* PDF may not have outline */ }
      })
      .catch(err => {
        if (!cancelled) {
          setLoading(false);
          onError(err instanceof Error ? err.message : L(locale, 'PDF 加载失败', 'Failed to load PDF'));
        }
      });

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [onError, sourceId, token]);

  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    const shouldIndexHub = needsIndex && !indexedRef.current;
    setIndexing(shouldIndexHub);
    (async () => {
      try {
        const texts: string[] = [];
        const parts: string[] = [];
        let total = 0;
        for (let p = 1; p <= doc.numPages; p++) {
          if (cancelled) return;
          const page = await doc.getPage(p);
          const content = await page.getTextContent();
          const text = content.items
            .map(item => ('str' in item ? item.str : ''))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
          texts.push(text);
          if (shouldIndexHub && text && total < MAX_ARCHIVE_CHARS) {
            const block = `## 第 ${p} 页\n\n${text}`;
            parts.push(block);
            total += block.length;
          }
        }
        if (!cancelled) {
          setPageTexts(texts);
          if (shouldIndexHub && parts.length) {
            await onIndexed(parts.join('\n\n').slice(0, MAX_ARCHIVE_CHARS));
            if (!cancelled) indexedRef.current = true;
          }
        }
      } catch {
        // scanned image PDFs have no embedded text
      } finally {
        if (!cancelled && shouldIndexHub) setIndexing(false);
      }
    })();
    return () => { cancelled = true; };
  }, [doc, needsIndex, onIndexed]);

  // Capture zoom focus point (priority: active draft selection -> pointer -> viewport center)
  // When zooming in on a selection, gradually pull it toward viewport center for comfortable reading.
  const captureZoomAnchor = useCallback((clientPoint?: { x: number; y: number }, zoomingIn = false) => {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    const sRect = scroller.getBoundingClientRect();

    // 1. Focus on selected text/area if present
    if (draftSelection && draftSelection.rects.length > 0) {
      const pageEl = pageRefs.current.get(draftSelection.page);
      if (pageEl) {
        const pRect = pageEl.getBoundingClientRect();
        const b = rectsNormBounds(draftSelection.rects);
        const selScreenX = pRect.left + b.cx * pRect.width;
        const selScreenY = pRect.top + b.cy * pRect.height;
        const inView = selScreenY >= sRect.top + 20 && selScreenY <= sRect.bottom - 20
          && selScreenX >= sRect.left + 20 && selScreenX <= sRect.right - 20;
        const curViewX = selScreenX - sRect.left;
        const curViewY = selScreenY - sRect.top;
        const centerX = scroller.clientWidth / 2;
        const centerY = scroller.clientHeight * 0.46;
        const pull = zoomingIn ? 0.45 : 0;
        return {
          page: draftSelection.page,
          nx: b.cx,
          ny: b.cy,
          viewX: inView ? curViewX + (centerX - curViewX) * pull : centerX,
          viewY: inView ? curViewY + (centerY - curViewY) * pull : centerY,
        };
      }
    }

    // 2. Focus on pointer (Ctrl+Wheel) or viewport center
    const targetX = clientPoint ? clientPoint.x : sRect.left + sRect.width / 2;
    const targetY = clientPoint ? clientPoint.y : sRect.top + sRect.height / 2;
    let chosenPage = currentPage;
    let chosenEl = pageRefs.current.get(currentPage);
    let bestDist = Infinity;
    for (const [p, el] of pageRefs.current) {
      const r = el.getBoundingClientRect();
      if (targetY >= r.top && targetY <= r.bottom) {
        chosenPage = p;
        chosenEl = el;
        break;
      }
      const dist = Math.abs((r.top + r.bottom) / 2 - targetY);
      if (dist < bestDist) { bestDist = dist; chosenPage = p; chosenEl = el; }
    }
    if (!chosenEl) return null;
    const pRect = chosenEl.getBoundingClientRect();
    if (pRect.width <= 0 || pRect.height <= 0) return null;
    return {
      page: chosenPage,
      nx: Math.max(0, Math.min(1, (targetX - pRect.left) / pRect.width)),
      ny: Math.max(0, Math.min(1, (targetY - pRect.top) / pRect.height)),
      viewX: targetX - sRect.left,
      viewY: targetY - sRect.top,
    };
  }, [currentPage, draftSelection]);

  const zoomTo = useCallback((nextScale: number | ((prev: number) => number), clientPoint?: { x: number; y: number }) => {
    suppressScrollRef.current = true;
    if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    setScale(prev => {
      const raw = typeof nextScale === 'function' ? nextScale(prev) : nextScale;
      const clamped = Math.max(0.25, Math.min(64, +raw.toFixed(2)));
      const anchor = captureZoomAnchor(clientPoint, clamped > prev);
      if (anchor) zoomAnchorRef.current = anchor;
      return clamped;
    });
    suppressTimerRef.current = setTimeout(() => { suppressScrollRef.current = false; }, 160);
  }, [captureZoomAnchor]);

  // Restore scroll focus synchronously after layout updates with new scale
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const scroller = scrollerRef.current;
    if (!anchor || !scroller) return;
    zoomAnchorRef.current = null;
    const pageEl = pageRefs.current.get(anchor.page);
    if (!pageEl) return;
    const sRect = scroller.getBoundingClientRect();
    const pRect = pageEl.getBoundingClientRect();
    const pageContentLeft = pRect.left - sRect.left + scroller.scrollLeft;
    const pageContentTop = pRect.top - sRect.top + scroller.scrollTop;
    const targetLeft = pageContentLeft + anchor.nx * pRect.width - anchor.viewX;
    const targetTop = pageContentTop + anchor.ny * pRect.height - anchor.viewY;
    scroller.scrollLeft = Math.max(0, targetLeft);
    scroller.scrollTop = Math.max(0, targetTop);

    // Reposition FloatingToolbar smoothly to stay anchored to the zoomed selection
    if (draftSelection && draftSelection.rects.length > 0) {
      requestAnimationFrame(() => {
        const el = pageRefs.current.get(draftSelection.page);
        if (!el) return;
        const rect = normToScreenRect(el.getBoundingClientRect(), draftSelection.rects);
        if (draftSelection.mode === 'create' && draftSelection.anchor) {
          onToolbar({ mode: 'create', rect, anchor: draftSelection.anchor });
        } else if (draftSelection.mode === 'edit' && draftSelection.annotation) {
          onToolbar({ mode: 'edit', rect, annotation: draftSelection.annotation });
        }
      });
    }
  }, [draftSelection, onToolbar, rotation, scale]);

  const jumpToPage = useCallback((target: number, smooth = true) => {
    const clamped = Math.max(1, Math.min(numPages || 1, target));
    currentPageRef.current = clamped;
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    pageRefs.current.get(clamped)?.scrollIntoView({ behavior: smooth ? 'smooth' : 'instant', block: 'start' });
  }, [numPages]);

  useEffect(() => {
    if (!numPages || restoredPageRef.current) return;
    restoredPageRef.current = true;
    const saved = Number(localStorage.getItem(`pellucid-pdf-page:${sourceId}`));
    if (saved > 1 && saved <= numPages) {
      requestAnimationFrame(() => jumpToPage(saved, false));
    }
  }, [jumpToPage, numPages, sourceId]);

  useEffect(() => {
    if (!locateTarget) return;
    jumpToPage(locateTarget.page, false);
  }, [jumpToPage, locateTarget]);

  // Jump ONCE per citeFlash.seq — never include currentPage in deps so user scrolling is NEVER locked!
  useEffect(() => {
    if (!citeFlash || !numPages) return;
    if (handledCiteSeqRef.current === citeFlash.seq) return;
    handledCiteSeqRef.current = citeFlash.seq;
    let targetPage = citeFlash.page;
    const rawText = (citeFlash.text ?? '').trim();
    if (!targetPage && rawText) {
      const m = rawText.match(/^##\s*第\s*(\d+)\s*页/);
      if (m) targetPage = Number(m[1]);
    }
    const cleanText = rawText.replace(/^##\s*第\s*\d+\s*页\s*\n+/, '').replace(/\s+/g, ' ').trim();
    if (!targetPage && cleanText && pageTexts.length) {
      const compactClean = cleanText.replace(/\s+/g, '').toLowerCase();
      const midStart = Math.max(0, Math.floor(compactClean.length * 0.35));
      const probes = [
        compactClean.slice(0, 64),
        compactClean.slice(0, 32),
        compactClean.slice(midStart, midStart + 32),
      ].filter(s => s.length >= 8);
      for (const probe of probes) {
        const found = pageTexts.findIndex(pt => pt.replace(/\s+/g, '').toLowerCase().includes(probe));
        if (found >= 0) { targetPage = found + 1; break; }
      }
    }
    if (!targetPage) targetPage = currentPageRef.current;
    const clamped = Math.max(1, Math.min(numPages, targetPage));
    setActiveCite({ page: clamped, rects: citeFlash.rects, text: cleanText, seq: citeFlash.seq });
    jumpToPage(clamped, false);
    const first = citeFlash.rects?.[0], page = pageRefs.current.get(clamped), scroller = scrollerRef.current;
    if (first && page && scroller) {
      const p = page.getBoundingClientRect(), s = scroller.getBoundingClientRect();
      scroller.scrollBy({ top: p.top + (first.y + first.h / 2) * p.height - s.top - s.height / 2,
        left: p.left + (first.x + first.w / 2) * p.width - s.left - s.width / 2, behavior: 'instant' });
    }
    const timer = setTimeout(() => {
      setActiveCite(cur => (cur?.seq === citeFlash.seq ? null : cur));
    }, 4500);
    return () => clearTimeout(timer);
  }, [citeFlash, jumpToPage, numPages, pageTexts]);

  const fitWidth = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    zoomTo((el.clientWidth - 48) / w);
  }, [baseSize.height, baseSize.width, rotation, zoomTo]);

  const fitPage = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    const h = rotation % 180 === 0 ? baseSize.height : baseSize.width;
    zoomTo(Math.min((el.clientWidth - 48) / w, (el.clientHeight - 40) / h));
  }, [baseSize.height, baseSize.width, rotation, zoomTo]);

  useEffect(() => {
    if (!active) return;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePan(false);
      if (e.key === 'Shift') setShiftSelect(false);
    };
    const onBlur = () => {
      setSpacePan(false);
      setShiftSelect(false);
      setArmedTextPage(undefined);
      panOriginRef.current = null;
      setIsPanning(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable));
      if (e.key === 'Shift' && !inInput) setShiftSelect(true);
      if (e.code === 'Space' && !inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setSpacePan(true);
        return;
      }
      if (!inInput && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redoDrawing();
        else undoDrawing();
        return;
      }
      if (!inInput && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redoDrawing();
        return;
      }
      const selected = selectedDrawingId || annotations.find(a => a.id === activeAnnotationId && a.anchor.shape)?.id;
      if (!inInput && (e.key === 'Delete' || e.key === 'Backspace') && selected) {
        e.preventDefault();
        showToolbar(null);
        deleteDrawing(selected);
        return;
      }
      if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 'h') { switchTool('pan'); return; }
        if (k === 's') { switchTool('text'); return; }
        if (k === 'u') { switchTool('underline'); return; }
        if (k === 'e') { switchTool('eraser'); return; }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowFind(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomTo(s => stepZoom(s, 1));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        zoomTo(s => stepZoom(s, -1));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        fitWidth();
      } else if (e.key === 'Escape') {
        if (showFind) {
          setShowFind(false);
          setFindQuery('');
        } else if (selectedDrawingId) {
          setSelectedDrawingId(null);
        } else if (tool !== 'pan') {
          switchTool('pan');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [active, activeAnnotationId, annotations, deleteDrawing, fitWidth, redoDrawing, selectedDrawingId, showFind, showToolbar, tool, undoDrawing, zoomTo]);

  const handleScroll = useCallback(() => {
    if (!suppressScrollRef.current) {
      onToolbar(null);
      setDraftSelection(null);
    }
    const scroller = scrollerRef.current;
    if (!scroller || !numPages) return;
    const mid = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.35;
    let best = currentPageRef.current;
    let bestDist = Infinity;
    for (const [p, el] of pageRefs.current) {
      const r = el.getBoundingClientRect();
      const dist = Math.abs((r.top + r.bottom) / 2 - mid);
      if (dist < bestDist) { bestDist = dist; best = p; }
    }
    if (best !== currentPageRef.current) {
      currentPageRef.current = best;
      setCurrentPage(best);
      setPageInput(String(best));
      localStorage.setItem(`pellucid-pdf-page:${sourceId}`, String(best));
    }
  }, [numPages, onToolbar, sourceId]);

  const matches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !pageTexts.length) return [] as number[];
    const list: number[] = [];
    pageTexts.forEach((text, i) => {
      if (text.toLowerCase().includes(q)) list.push(i + 1);
    });
    return list;
  }, [findQuery, pageTexts]);

  useEffect(() => {
    setMatchIndex(0);
    if (matches.length) jumpToPage(matches[0]!, true);
  }, [jumpToPage, matches]);

  const byPage = useMemo(() => {
    const map = new Map<number, Annotation[]>();
    for (const ann of annotations) {
      const p = ann.anchor.page;
      if (!p) continue;
      const list = map.get(p) ?? [];
      list.push(ann);
      map.set(p, list);
    }
    return map;
  }, [annotations]);

  const handlePageSelect = useCallback((state: FloatingToolbarState | null, draft: DraftSelection | null) => {
    setDraftSelection(draft);
    onToolbar(state);
  }, [onToolbar]);

  const estWidth = Math.round((rotation % 180 === 0 ? baseSize.width : baseSize.height) * scale);
  const estHeight = Math.round((rotation % 180 === 0 ? baseSize.height : baseSize.width) * scale);
  const viewW = viewWidth || scrollerRef.current?.clientWidth || 0;
  // Only add horizontal overscroll padding when page actually exceeds viewport width so narrow pages stay dead-center
  const padX = viewW > 0 && estWidth > viewW ? Math.round(viewW * 0.32) : 24;
  const panActive = (tool === 'pan' && !shiftSelect) || spacePan;

  const switchTool = (next: PdfTool) => {
    panOriginRef.current = null;
    didPanRef.current = false;
    setIsPanning(false);
    setArmedTextPage(undefined);
    setTool(next);
    setSelectedDrawingId(null);
    setDraftSelection(null);
    onToolbar(null);
    window.getSelection()?.removeAllRanges();
  };

  const beginPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if ((!panActive && e.button !== 1) || (e.button !== 0 && e.button !== 1)) return;
    const target = e.target as Element;
    if (target.closest('button, input, textarea, .pdf-note-editor')) return;
    const span = target.closest('.textLayer span');
    const page = Number(span?.closest('[data-pdf-page]')?.getAttribute('data-pdf-page'));
    const textPage = e.button === 0 && e.pointerType === 'mouse' && !spacePan && span?.textContent?.trim() && page > 0 ? page : undefined;
    didPanRef.current = false;
    if (textPage && textPage === armedTextPage) return;
    if (!textPage) setArmedTextPage(undefined);
    window.getSelection()?.removeAllRanges();
    panOriginRef.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, left: scroller.scrollLeft, top: scroller.scrollTop, moved: false, textPage };
  };

  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const origin = panOriginRef.current;
    const scroller = scrollerRef.current;
    if (!origin || origin.pointer !== e.pointerId || !scroller) return;
    const dx = e.clientX - origin.x;
    const dy = e.clientY - origin.y;
    if (!origin.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      origin.moved = true;
      didPanRef.current = true;
      window.getSelection()?.removeAllRanges();
      setIsPanning(true);
      setArmedTextPage(undefined);
      onToolbar(null);
      setDraftSelection(null);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    scroller.scrollLeft = origin.left - dx;
    scroller.scrollTop = origin.top - dy;
  };

  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const origin = panOriginRef.current;
    if (!origin || origin.pointer !== e.pointerId) return;
    panOriginRef.current = null;
    setIsPanning(false);
    if (origin.moved) {
      window.getSelection()?.removeAllRanges();
      requestAnimationFrame(() => { didPanRef.current = false; });
    }
    if (!origin.moved && e.type === 'pointerup') setArmedTextPage(origin.textPage);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  return <div className="pdf-shell">
    <div className="reader-subbar">
      <div className="subbar-group">
        {outline.length > 0 && (
          <button className="tool-btn" aria-pressed={showOutline} title={L(locale, 'PDF 目录', 'PDF Outline')} onClick={() => setShowOutline(v => !v)}>
            <ListTree size={14} strokeWidth={1.8} /> {t(locale, 'pdf.outline')}
          </button>
        )}
        <div className="seg-group" role="group" aria-label={L(locale, 'PDF 工具', 'PDF tools')}>
          <button className="seg-btn" aria-pressed={tool === 'pan'} title={L(locale, '拖曳平移 (H) · 双击文字切换为划词光标', 'Pan (H) · Double-click text to switch to Select')}
            onClick={() => switchTool('pan')}>
            <Hand size={14.5} strokeWidth={1.85} /> {t(locale, 'pdf.pan')}
          </button>
          <button className="seg-btn" aria-pressed={tool === 'text'} title={L(locale, '划词高亮与批注 (S) · 按住空格可临时拖曳', 'Select & highlight text (S) · Hold Space to pan')}
            onClick={() => switchTool('text')}>
            <MousePointer2 size={14.5} strokeWidth={1.85} /> {t(locale, 'pdf.text')}
          </button>
        </div>

        <div className="seg-group pdf-edit-tools" role="group" aria-label={L(locale, '标注工具', 'Annotation tools')}>
          <button className="seg-btn" aria-pressed={tool === 'underline'} title={L(locale, '下划线 (U)', 'Underline (U)')}
            onClick={() => switchTool('underline')}>
            <Underline size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'strike'} title={L(locale, '删除线', 'Strikethrough')}
            onClick={() => switchTool('strike')}>
            <Strikethrough size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'rect'} title={L(locale, '矩形画框', 'Rectangle')}
            onClick={() => switchTool('rect')}>
            <SquareIcon size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'ellipse'} title={L(locale, '椭圆画圈', 'Ellipse')}
            onClick={() => switchTool('ellipse')}>
            <Circle size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'arrow'} title={L(locale, '指向箭头', 'Arrow')}
            onClick={() => switchTool('arrow')}>
            <MoveUpRight size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'draw'} title={L(locale, '自由手写画笔', 'Freehand ink')}
            onClick={() => switchTool('draw')}>
            <PenTool size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'note'} title={L(locale, '点击页面添加自由文字标注', 'Click page to add text note')}
            onClick={() => switchTool('note')}>
            <TypeIcon size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'eraser'} title={L(locale, '橡皮擦 (E) · 点击或划过任意标注即可擦除', 'Eraser (E) · Click or drag over any markup to remove')}
            onClick={() => switchTool('eraser')}>
            <Eraser size={15.5} strokeWidth={1.85} />
          </button>
          <button className="seg-btn" aria-pressed={tool === 'area'} title={L(locale, '截图到剪贴板（Alt + 拖选）', 'Copy region to clipboard (Alt + drag)')}
            onClick={() => switchTool('area')}>
            <Crop size={15.5} strokeWidth={1.85} />
          </button>
        </div>

        <button className="icon-btn sm" disabled={historyPast.length === 0} title={L(locale, '撤销 (Ctrl+Z)', 'Undo (Ctrl+Z)')} onClick={undoDrawing}>
          <Undo2 size={15.5} strokeWidth={1.85} />
        </button>
        <button className="icon-btn sm" disabled={historyFuture.length === 0} title={L(locale, '重做 (Ctrl+Y)', 'Redo (Ctrl+Y)')} onClick={redoDrawing}>
          <Redo2 size={15.5} strokeWidth={1.85} />
        </button>
      </div>

      <div className="subbar-group page-nav">
        <button className="icon-btn sm" disabled={currentPage <= 1} title={L(locale, '上一页', 'Previous page')} onClick={() => jumpToPage(currentPage - 1)}>
          <ChevronLeft size={15} strokeWidth={1.8} />
        </button>
        <form className="page-jump" onSubmit={e => { e.preventDefault(); const n = Number(pageInput); if (n) jumpToPage(n); }}>
          <input
            aria-label={L(locale, '当前页码', 'Current page')}
            className="page-input mono tabular"
            value={pageInput}
            onChange={e => setPageInput(e.target.value.replace(/[^\d]/g, ''))}
            onBlur={() => setPageInput(String(currentPage))}
          />
          <span className="mono muted tabular">/ {numPages || '–'}</span>
        </form>
        <button className="icon-btn sm" disabled={!numPages || currentPage >= numPages} title={L(locale, '下一页', 'Next page')} onClick={() => jumpToPage(currentPage + 1)}>
          <ChevronRight size={15} strokeWidth={1.8} />
        </button>
      </div>

      <div className="subbar-group" data-keep-selection="true" onMouseDown={e => e.preventDefault()}>
        <button className="icon-btn sm" title={L(locale, '缩小 (Ctrl+-)', 'Zoom out (Ctrl+-)')} onClick={() => zoomTo(s => stepZoom(s, -1))}>
          <ZoomOut size={15} strokeWidth={1.8} />
        </button>
        <button className="tool-btn mono tabular zoom-readout" title={L(locale, '重置为 100%', 'Reset to 100%')} onClick={() => zoomTo(1)}>
          {Math.round(scale * 100)}%
        </button>
        <button className="icon-btn sm" title={L(locale, '放大 (Ctrl++)', 'Zoom in (Ctrl++)')} onClick={() => zoomTo(s => stepZoom(s, 1))}>
          <ZoomIn size={15} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title={L(locale, '适应宽度 (Ctrl+0)', 'Fit width (Ctrl+0)')} onClick={fitWidth}>
          <Maximize2 size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title={L(locale, '适应整页', 'Fit page')} onClick={fitPage}>
          <Minimize2 size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title={L(locale, '旋转 90°', 'Rotate 90°')} onClick={() => setRotation(r => (r + 90) % 360)}>
          <RotateCw size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" aria-pressed={showFind} title={L(locale, '文档内搜索 (Ctrl+F)', 'Find in PDF (Ctrl+F)')}
          onClick={() => { setShowFind(v => !v); requestAnimationFrame(() => findInputRef.current?.focus()); }}>
          <Search size={14} strokeWidth={1.8} />
        </button>
      </div>
    </div>

    {(selectedDrawingId || ['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw', 'note', 'eraser'].includes(tool)) && (
      <div className="pdf-annot-bar" role="toolbar" aria-label={L(locale, '标注属性', 'Annotation style')}>
        <div className="annot-colors">
          {DRAW_COLORS.map(c => {
            const active = selectedDrawingId
              ? drawings.find(d => d.id === selectedDrawingId)?.color === c
              : drawColor === c;
            return (
              <button
                key={c}
                type="button"
                className={`annot-color-dot${active ? ' active' : ''}`}
                style={{ background: c }}
                aria-label={c}
                onClick={() => {
                  setDrawColor(c);
                  if (selectedDrawingId) updateDrawingColor(selectedDrawingId, c);
                }}
              />
            );
          })}
        </div>
        {['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw'].includes(tool) && (
          <div className="annot-widths">
            {STROKE_WIDTHS.map(w => (
              <button
                key={w}
                type="button"
                className={`annot-width-btn${strokeWidth === w ? ' active' : ''}`}
                onClick={() => setStrokeWidth(w)}
                title={L(locale, `线宽 ${w}`, `Stroke ${w}`)}
              >
                <span style={{ height: Math.max(2, Math.round(w * 1.4)) }} />
              </button>
            ))}
          </div>
        )}
        {selectedDrawingId && (
          <button type="button" className="tool-btn danger" onClick={() => deleteDrawing(selectedDrawingId)}>
            <Trash2 size={13} /> {L(locale, '删除选中标注 (Delete)', 'Delete Selected (Del)')}
          </button>
        )}
      </div>
    )}

    <div className="pdf-body">
      {showOutline && outline.length > 0 && (
        <nav className="outline-drawer" aria-label={L(locale, 'PDF 目录', 'PDF Outline')}>
          <div className="drawer-label">{L(locale, '文档目录', 'Outline')}</div>
          {outline.map((item, idx) => (
            <button key={idx} className={`outline-item level-${item.level}${currentPage === item.page ? ' current' : ''}`}
              onClick={() => jumpToPage(item.page)}>
              <span className="outline-text">{item.title}</span>
              <span className="mono muted tabular">{item.page}</span>
            </button>
          ))}
        </nav>
      )}

      <div className="pdf-stage">
        {showFind && (
          <div className="find-bar">
            <Search size={14} strokeWidth={1.8} />
            <input
              ref={findInputRef}
              placeholder={L(locale, '在 PDF 中查找…', 'Find in PDF…')}
              value={findQuery}
              onChange={e => setFindQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && matches.length) {
                  const next = (matchIndex + (e.shiftKey ? -1 : 1) + matches.length) % matches.length;
                  setMatchIndex(next);
                  jumpToPage(matches[next]!);
                }
              }}
            />
            <span className="mono muted tabular">
              {findQuery.trim()
                ? (matches.length ? L(locale, `${matchIndex + 1}/${matches.length} 页`, `${matchIndex + 1}/${matches.length} p`) : L(locale, '无匹配', 'No match'))
                : ''}
            </span>
            <button className="icon-btn sm" disabled={!matches.length} title={L(locale, '上一处', 'Previous match')} onClick={() => {
              const next = (matchIndex - 1 + matches.length) % matches.length;
              setMatchIndex(next);
              jumpToPage(matches[next]!);
            }}><ChevronUp size={14} /></button>
            <button className="icon-btn sm" disabled={!matches.length} title={L(locale, '下一处', 'Next match')} onClick={() => {
              const next = (matchIndex + 1) % matches.length;
              setMatchIndex(next);
              jumpToPage(matches[next]!);
            }}><ChevronDown size={14} /></button>
            <button className="icon-btn sm" title={L(locale, '关闭', 'Close')} onClick={() => { setShowFind(false); setFindQuery(''); }}>
              <X size={14} />
            </button>
          </div>
        )}

        {indexing && <div className="indexing-badge mono">{L(locale, '正在后台建立 PDF 全文索引…', 'Indexing PDF text in background…')}</div>}

        <div
          ref={scrollerRef}
          className={`pdf-pages${panActive ? ' pan-mode' : ''}${isPanning ? ' panning' : ''}`}
          style={{ paddingLeft: padX, paddingRight: padX }}
          onScroll={handleScroll}
          onPointerDown={beginPan}
          onMouseDownCapture={event => { if (panOriginRef.current) event.preventDefault(); }}
          onPointerMove={movePan}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onPointerLeave={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) endPan(event); }}
          onWheel={e => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              zoomTo(s => stepZoom(s, e.deltaY < 0 ? 1 : -1), { x: e.clientX, y: e.clientY });
            }
          }}
        >
          {loading && <div className="empty-pad muted">{L(locale, '正在打开 PDF 文档…', 'Opening PDF document…')}</div>}
          {doc && Array.from({ length: numPages }, (_, i) => i + 1).map(pageNum => (
            <PdfPageView
              key={pageNum}
              locale={locale}
              doc={doc}
              pageNum={pageNum}
              scale={scale}
              rotation={rotation}
              estWidth={estWidth}
              estHeight={estHeight}
              tool={spacePan ? 'pan' : (tool === 'pan' && shiftSelect ? 'text' : tool)}
              textArmed={!spacePan && armedTextPage === pageNum}
              drawColor={drawColor}
              strokeWidth={strokeWidth}
              selectedDrawingId={selectedDrawingId}
              onSelectDrawing={setSelectedDrawingId}
              onDeleteDrawing={deleteDrawing}
              didPanRef={didPanRef}
              scrollerRef={scrollerRef}
              token={token}
              annotations={byPage.get(pageNum) ?? []}
              drawings={visibleDrawings.filter(d => d.page === pageNum)}
              onAddDrawings={addDrawings}
              activeAnnotationId={activeAnnotationId}
              draftRects={draftSelection?.mode === 'create' && draftSelection.page === pageNum ? draftSelection.rects : undefined}
              citeHighlight={activeCite?.page === pageNum ? activeCite : null}
              isSearchHit={matches.includes(pageNum)}
              registerRef={el => { if (el) pageRefs.current.set(pageNum, el); else pageRefs.current.delete(pageNum); }}
              onShapeStarted={(id, rect) => { pendingShape.current = { id, rect }; }}
              onSelect={handlePageSelect}
              onOpenAnnotation={onOpenAnnotation}
              onNotice={onNotice}
              onError={onError}
            />
          ))}
        </div>
      </div>
    </div>
  </div>;
}

function normalizePdfMatchChar(ch: string): string {
  if (!ch || /\s/.test(ch) || ch === '\u00ad' || ch === '\u200b' || ch === '\u200c' || ch === '\u200d' || ch === '\ufeff') return '';
  switch (ch) {
    case '\u2018':
    case '\u2019':
      return "'";
    case '\u201c':
    case '\u201d':
      return '"';
    case '\u2013':
    case '\u2014':
    case '\u2212':
      return '-';
    case '\uff0c':
      return ',';
    case '\uff1a':
      return ':';
    case '\uff1b':
      return ';';
    case '\uff08':
      return '(';
    case '\uff09':
      return ')';
    case '\u3002':
      return '.';
    case '\uff1f':
      return '?';
    case '\uff01':
      return '!';
    default:
      return ch.toLowerCase();
  }
}

function normalizePdfMatchText(s: string): string {
  let out = '';
  for (const ch of s) out += normalizePdfMatchChar(ch);
  return out;
}

function stripMarkdownForCite(raw: string): string {
  return raw
    .replace(/^##\s*第\s*\d+\s*页\s*\n+/, '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function findTextRangeInLayer(root: HTMLElement, query: string): Range | null {
  const cleaned = stripMarkdownForCite(query);
  const needle = normalizePdfMatchText(cleaned);
  if (needle.length < 4) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const map: Array<{ node: Text; offset: number }> = [];
  let compact = '';
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const data = n.data;
    if (!data) continue;
    for (let i = 0; i < data.length; i++) {
      const nch = normalizePdfMatchChar(data[i]!);
      if (nch) {
        for (let k = 0; k < nch.length; k++) {
          compact += nch[k];
          map.push({ node: n, offset: i });
        }
      }
    }
  }
  if (!compact.length) return null;

  const makeSpan = (startIdx: number, endIdx: number): Range | null => {
    if (startIdx < 0 || endIdx <= startIdx || endIdx > map.length) return null;
    const first = map[startIdx]!;
    const last = map[endIdx - 1]!;
    try {
      const range = document.createRange();
      range.setStart(first.node, first.offset);
      range.setEnd(last.node, Math.min(last.node.data.length, last.offset + 1));
      return range;
    } catch {
      return null;
    }
  };

  // 1. Full normalized passage match
  const fullPos = compact.indexOf(needle);
  if (fullPos >= 0) return makeSpan(fullPos, fullPos + needle.length);

  // 2. Start-anchor + end-anchor full span match (with prefix/suffix tolerance)
  for (const probeLen of [32, 22, 14]) {
    if (needle.length < probeLen) continue;
    let startPos = -1;
    for (const headSkip of [0, 8, 16]) {
      if (headSkip + probeLen > needle.length) break;
      const head = needle.slice(headSkip, headSkip + probeLen);
      const pos = compact.indexOf(head);
      if (pos >= 0) { startPos = pos; break; }
    }
    if (startPos < 0) continue;

    const minTailStart = startPos + Math.min(probeLen, Math.floor(needle.length * 0.3));
    const maxEnd = Math.min(compact.length, startPos + Math.max(Math.round(needle.length * 1.45), needle.length + 180));
    let matchedEnd = -1;
    for (const tailBack of [0, 8, 16, 28]) {
      const endSlice = needle.length - tailBack;
      if (endSlice < probeLen) break;
      const tail = needle.slice(endSlice - probeLen, endSlice);
      const tailPos = compact.indexOf(tail, minTailStart);
      if (tailPos >= 0 && tailPos + tail.length <= maxEnd) {
        matchedEnd = tailPos + tail.length;
        break;
      }
    }
    if (matchedEnd > startPos) return makeSpan(startPos, matchedEnd);
    return makeSpan(startPos, Math.min(compact.length, startPos + needle.length));
  }

  // 3. Multi-sentence union fallback
  const sentences = cleaned.split(/(?<=[.!?。！？])\s*/).map(s => s.trim()).filter(Boolean);
  const hits: Array<{ start: number; end: number; len: number }> = [];
  for (const sent of sentences) {
    const sNeedle = normalizePdfMatchText(sent);
    if (sNeedle.length < 8) continue;
    const pos = compact.indexOf(sNeedle);
    if (pos >= 0) hits.push({ start: pos, end: pos + sNeedle.length, len: sNeedle.length });
  }
  if (hits.length > 0) {
    hits.sort((a, b) => a.start - b.start);
    const maxSpan = Math.max(Math.round(needle.length * 1.6), needle.length + 220);
    const firstHit = hits[0]!;
    let mergedEnd = firstHit.end;
    for (let i = 1; i < hits.length; i++) {
      if (hits[i]!.end - firstHit.start <= maxSpan) mergedEnd = Math.max(mergedEnd, hits[i]!.end);
    }
    if (mergedEnd > firstHit.end) return makeSpan(firstHit.start, mergedEnd);
    const longest = hits.reduce((best, cur) => (cur.len > best.len ? cur : best));
    return makeSpan(longest.start, longest.end);
  }
  return null;
}

function PdfPageView({
  locale, doc, pageNum, scale, rotation, estWidth, estHeight, tool, textArmed, drawColor, strokeWidth,
  selectedDrawingId, onSelectDrawing, onDeleteDrawing, didPanRef, scrollerRef, token,
  annotations, drawings, onAddDrawings, activeAnnotationId, draftRects, citeHighlight, isSearchHit, registerRef, onSelect, onOpenAnnotation, onShapeStarted, onNotice, onError,
}: {
  locale: Locale;
  doc: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  rotation: number;
  estWidth: number;
  estHeight: number;
  tool: PdfTool;
  textArmed: boolean;
  drawColor: string;
  strokeWidth: number;
  selectedDrawingId: string | null;
  onSelectDrawing: (id: string | null) => void;
  onDeleteDrawing: (id: string) => void;
  didPanRef: { current: boolean };
  scrollerRef: { current: HTMLDivElement | null };
  token: string;
  annotations: Annotation[];
  drawings: PageDrawing[];
  onAddDrawings: (items: PageDrawing[]) => void;
  activeAnnotationId?: string;
  draftRects?: PdfRect[];
  citeHighlight?: { page: number; rects?: PdfRect[]; text?: string; seq: number } | null;
  isSearchHit: boolean;
  registerRef: (el: HTMLDivElement | null) => void;
  onOpenAnnotation: (id: string) => void;
  onShapeStarted: (id: string, rect: FloatingToolbarState['rect']) => void;
  onSelect: (state: FloatingToolbarState | null, draft: DraftSelection | null) => void;
  onNotice?: (message: string) => void;
  onError: (message: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tileCanvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const hasRenderedOnceRef = useRef(false);
  const scrolledCiteSeqRef = useRef(0);
  const activeTaskRef = useRef<ReturnType<PDFPageProxy['render']> | null>(null);
  const renderedTileRef = useRef<{ scale: number; rotation: number; left: number; top: number; right: number; bottom: number } | null>(null);
  const erasingRef = useRef(false);
  const [unitSize, setUnitSize] = useState<{ width: number; height: number } | null>(null);
  const [visible, setVisible] = useState(pageNum <= 3);
  const [textLayerSeq, setTextLayerSeq] = useState(0);
  const [matchedCiteRects, setMatchedCiteRects] = useState<PdfRect[]>([]);
  const [drag, setDrag] = useState<{ kind: 'area' | 'rect' | 'ellipse' | 'arrow'; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [liveStroke, setLiveStroke] = useState<Array<{ x: number; y: number }> | null>(null);
  const [noteDraft, setNoteDraft] = useState<{ x: number; y: number; text: string } | null>(null);

  const width = unitSize ? Math.round((rotation % 180 === 0 ? unitSize.width : unitSize.height) * scale) : estWidth;
  const height = unitSize ? Math.round((rotation % 180 === 0 ? unitSize.height : unitSize.width) * scale) : estHeight;

  useEffect(() => {
    const el = wrapRef.current;
    registerRef(el);
    if (!el) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(e => e.isIntersecting)) setVisible(true);
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(el);
    return () => { observer.disconnect(); registerRef(null); };
  }, [registerRef]);

  // Unified, race-free renderer: serialized base preview + atomic synchronous viewport vector tile up to 6400%
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let textBuilder: TextLayerBuilder | null = null;
    let tileTimer: ReturnType<typeof setTimeout> | null = null;
    const ac = new AbortController();
    const scroller = scrollerRef.current;

    const renderTileNow = async (page: PDFPageProxy, viewport: ReturnType<PDFPageProxy['getViewport']>, force = false) => {
      if (cancelled) return;
      const wrap = wrapRef.current;
      const dst = tileCanvasRef.current;
      if (!scroller || !wrap || !dst) return;

      const sRect = scroller.getBoundingClientRect();
      const pRect = wrap.getBoundingClientRect();
      const pageW = pRect.width || viewport.width;
      const pageH = pRect.height || viewport.height;
      const visL = Math.max(0, sRect.left - pRect.left);
      const visT = Math.max(0, sRect.top - pRect.top);
      const visR = Math.min(pageW, sRect.right - pRect.left);
      const visB = Math.min(pageH, sRect.bottom - pRect.top);

      if (visR - visL < 2 || visB - visT < 2) {
        dst.style.display = 'none';
        renderedTileRef.current = null;
        return;
      }

      const prev = renderedTileRef.current;
      if (!force && prev && prev.scale === scale && prev.rotation === rotation
        && visL >= prev.left + 12 && visT >= prev.top + 12
        && visR <= prev.right - 12 && visB <= prev.bottom - 12) {
        return;
      }

      const pad = 180;
      const tileL = Math.max(0, Math.floor(visL - pad));
      const tileT = Math.max(0, Math.floor(visT - pad));
      const tileR = Math.min(Math.ceil(pageW), Math.ceil(visR + pad));
      const tileB = Math.min(Math.ceil(pageH), Math.ceil(visB + pad));
      const tileW = Math.max(1, tileR - tileL);
      const tileH = Math.max(1, tileB - tileT);

      const targetDpr = Math.max(window.devicePixelRatio || 1, 2);
      const tileDpr = Math.min(targetDpr, 4096 / Math.max(1, tileW, tileH));
      const pxW = Math.max(1, Math.floor(tileW * tileDpr));
      const pxH = Math.max(1, Math.floor(tileH * tileDpr));

      const buffer = document.createElement('canvas');
      buffer.width = pxW;
      buffer.height = pxH;
      const bCtx = buffer.getContext('2d');
      if (!bCtx) return;

      activeTaskRef.current?.cancel();
      const task = page.render({
        canvas: buffer,
        canvasContext: bCtx,
        viewport,
        transform: [tileDpr, 0, 0, tileDpr, -tileL * tileDpr, -tileT * tileDpr],
      });
      activeTaskRef.current = task;
      await task.promise;
      if (cancelled || activeTaskRef.current !== task) return;

      // Atomic DOM swap: position + dimensions + pixels update in one synchronous tick (zero blur/flash)
      dst.style.display = 'block';
      dst.style.left = `${tileL}px`;
      dst.style.top = `${tileT}px`;
      dst.style.width = `${tileW}px`;
      dst.style.height = `${tileH}px`;
      dst.width = pxW;
      dst.height = pxH;
      dst.getContext('2d')?.drawImage(buffer, 0, 0);
      renderedTileRef.current = { scale, rotation, left: tileL, top: tileT, right: tileR, bottom: tileB };
    };

    let cachedPage: PDFPageProxy | null = null;
    let cachedViewport: ReturnType<PDFPageProxy['getViewport']> | null = null;
    let tileMode = false;

    const delay = hasRenderedOnceRef.current ? 75 : 0;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const page = await doc.getPage(pageNum);
          if (cancelled) return;
          const unitVp = page.getViewport({ scale: 1 });
          setUnitSize(prev => (prev && prev.width === unitVp.width && prev.height === unitVp.height ? prev : { width: unitVp.width, height: unitVp.height }));
          const viewport = page.getViewport({ scale, rotation });
          cachedPage = page;
          cachedViewport = viewport;

          const canvas = canvasRef.current;
          if (!canvas) return;

          const fullDpr = scale <= 1.25 ? Math.max(window.devicePixelRatio || 1, 2.5) : Math.max(window.devicePixelRatio || 1, 2);
          tileMode = Math.max(viewport.width, viewport.height) * fullDpr > 3600;

          if (!tileMode && tileCanvasRef.current) {
            tileCanvasRef.current.style.display = 'none';
            renderedTileRef.current = null;
          }

          // Base whole-page canvas: full crisp DPR below threshold; fast preview above threshold (tile covers viewport at native 2x DPR)
          const baseMaxDim = tileMode ? 1600 : 3600;
          const baseDpr = Math.max(0.15, Math.min(fullDpr, baseMaxDim / Math.max(1, viewport.width, viewport.height)));
          const targetW = Math.max(1, Math.floor(viewport.width * baseDpr));
          const targetH = Math.max(1, Math.floor(viewport.height * baseDpr));

          const buffer = document.createElement('canvas');
          buffer.width = targetW;
          buffer.height = targetH;
          const bCtx = buffer.getContext('2d');
          if (!bCtx) return;
          bCtx.setTransform(baseDpr, 0, 0, baseDpr, 0, 0);

          activeTaskRef.current?.cancel();
          const baseTask = page.render({ canvas: buffer, canvasContext: bCtx, viewport });
          activeTaskRef.current = baseTask;
          await baseTask.promise;
          if (cancelled || activeTaskRef.current !== baseTask) return;

          canvas.width = targetW;
          canvas.height = targetH;
          canvas.getContext('2d')?.drawImage(buffer, 0, 0);
          hasRenderedOnceRef.current = true;

          // Immediately render hi-res viewport vector tile in sequence (zero concurrency race!)
          if (tileMode) {
            renderedTileRef.current = null;
            await renderTileNow(page, viewport, true);
          }

          const hostEl = textLayerRef.current;
          if (hostEl && !cancelled) {
            hostEl.replaceChildren();
            wrapRef.current?.style.setProperty('--total-scale-factor', String(viewport.scale));
            textBuilder = new TextLayerBuilder({ pdfPage: page, abortSignal: ac.signal });
            textBuilder.div.style.setProperty('--total-scale-factor', String(viewport.scale));
            textBuilder.div.style.setProperty('--scale-factor', String(viewport.scale));
            textBuilder.div.style.width = `${viewport.width}px`;
            textBuilder.div.style.height = `${viewport.height}px`;
            hostEl.append(textBuilder.div);
            await textBuilder.render({ viewport, images: null as never });
            if (!cancelled) setTextLayerSeq(n => n + 1);
          }
        } catch (err) {
          if (!cancelled && err instanceof Error && err.name !== 'RenderingCancelledException') {
            onError(L(locale, `第 ${pageNum} 页渲染失败：${err.message}`, `Failed to render page ${pageNum}: ${err.message}`));
          }
        }
      })();
    }, delay);

    const scheduleTileRefresh = () => {
      if (cancelled || !tileMode || !cachedPage || !cachedViewport) return;
      if (tileTimer) clearTimeout(tileTimer);
      tileTimer = setTimeout(() => {
        if (cancelled || !cachedPage || !cachedViewport) return;
        void renderTileNow(cachedPage, cachedViewport, false).catch(() => {});
      }, 45);
    };

    scroller?.addEventListener('scroll', scheduleTileRefresh, { passive: true });
    const ro = scroller ? new ResizeObserver(scheduleTileRefresh) : null;
    if (scroller && ro) ro.observe(scroller);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (tileTimer) clearTimeout(tileTimer);
      ac.abort();
      activeTaskRef.current?.cancel();
      textBuilder?.cancel();
      scroller?.removeEventListener('scroll', scheduleTileRefresh);
      ro?.disconnect();
    };
  }, [doc, locale, onError, pageNum, rotation, scale, scrollerRef, visible]);

  function handleMouseUp(event: React.MouseEvent<HTMLDivElement>) {
    if (!wrapRef.current || didPanRef.current || event.button !== 0 || !['pan', 'text', 'underline', 'strike'].includes(tool) || event.altKey) return;
    const sel = window.getSelection();
    const allowTextSelect = tool === 'text' || tool === 'pan' || tool === 'underline' || tool === 'strike';
    const range = allowTextSelect && sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    if (!range) {
      const box = wrapRef.current.getBoundingClientRect();
      selectAt(box, event.clientX, event.clientY);
      return;
    }

    if (!textLayerRef.current || !textLayerRef.current.contains(range.startContainer) || !textLayerRef.current.contains(range.endContainer)) {
      return;
    }
    const exact = range.toString().replace(/\s+/g, ' ').trim();
    if (!exact || exact.length > MAX_QUOTE_CHARS) { onSelect(null, null); return; }

    const box = wrapRef.current.getBoundingClientRect();
    const extracted = extractContinuousRects(range, textLayerRef.current, box);
    if (!extracted) return;

    if (tool === 'underline' || tool === 'strike') {
      onAddDrawings(extracted.rects.map(r => ({
        id: crypto.randomUUID(),
        page: pageNum,
        kind: tool,
        color: drawColor,
        strokeWidth,
        rect: r,
      })));
      sel?.removeAllRanges();
      return;
    }

    const pageText = textLayerRef.current.textContent || exact;
    const anchor: Anchor = {
      exact,
      prefix: '',
      suffix: '',
      start: Math.max(0, pageText.indexOf(exact)),
      pageHash: quickHash(`pdf-${pageNum}-${pageText.length}`),
      page: pageNum,
      rects: extracted.rects,
    };
    onSelect(
      { mode: 'create', rect: extracted.bounds, anchor },
      { page: pageNum, rects: extracted.rects, mode: 'create', anchor },
    );
  }

  function selectAt(box: DOMRect, x: number, y: number, open = false) {
    const nx = (x - box.left) / box.width, ny = (y - box.top) / box.height;
    const hit = [...annotations].reverse().find(a => a.anchor.rects?.some(r => {
      if (a.anchor.shape?.kind === 'ellipse') {
        return Math.hypot((nx - r.x - r.w / 2) / (r.w / 2 + 3 / box.width),
          (ny - r.y - r.h / 2) / (r.h / 2 + 3 / box.height)) <= 1;
      }
      return nx >= r.x - 3 / box.width && nx <= r.x + r.w + 3 / box.width
        && ny >= r.y - 3 / box.height && ny <= r.y + r.h + 3 / box.height;
    }));
    if (hit?.anchor.rects) {
      if (open) { onOpenAnnotation(hit.id); return true; }
      onSelectDrawing(null);
      onSelect({ mode: 'edit', rect: normToScreenRect(box, hit.anchor.rects), annotation: hit },
        { page: pageNum, rects: hit.anchor.rects, mode: 'edit', annotation: hit });
    } else if (!open) {
      const drawing = [...drawings].reverse().find(d => hitTestDrawing(d, nx, ny));
      onSelectDrawing(drawing?.id ?? null);
      onSelect(null, null);
    }
    return !!hit;
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!wrapRef.current || event.button !== 0 || !event.isPrimary) return;
    if ((event.target as HTMLElement | null)?.closest('.pdf-note-editor')) return;
    const box = wrapRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(box.width, event.clientX - box.left));
    const y = Math.max(0, Math.min(box.height, event.clientY - box.top));
    const nx = x / box.width;
    const ny = y / box.height;

    if (tool === 'eraser') {
      event.preventDefault();
      event.stopPropagation();
      erasingRef.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      const hit = [...drawings].reverse().find(d => hitTestDrawing(d, nx, ny, 0.018));
      if (hit) onDeleteDrawing(hit.id);
      return;
    }

    if (tool === 'note' && !event.altKey) {
      if (selectAt(box, event.clientX, event.clientY)) return;
      event.preventDefault();
      event.stopPropagation();
      setNoteDraft({ x: Math.min(0.82, nx), y: Math.min(0.92, ny), text: '' });
      return;
    }

    const boxKind = event.altKey ? 'area' : tool === 'area' || tool === 'rect' || tool === 'ellipse' || tool === 'arrow' ? tool : null;
    const isDrawTool = tool === 'draw' && !boxKind;
    if (!boxKind && !isDrawTool) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect(null, null);
    onSelectDrawing(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    if (isDrawTool) {
      setLiveStroke([{ x: nx, y: ny }]);
    } else if (boxKind) {
      setDrag({ kind: boxKind, x0: x, y0: y, x1: x, y1: y });
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!wrapRef.current) return;
    const box = wrapRef.current.getBoundingClientRect();
    if (erasingRef.current && tool === 'eraser') {
      const nx = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      const ny = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height));
      const hit = [...drawings].reverse().find(d => hitTestDrawing(d, nx, ny, 0.018));
      if (hit) onDeleteDrawing(hit.id);
      return;
    }
    if (liveStroke) {
      const nx = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      const ny = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height));
      setLiveStroke(cur => (cur ? [...cur, { x: nx, y: ny }] : null));
      return;
    }
    if (!drag) return;
    setDrag(cur => cur && {
      ...cur,
      x1: Math.max(0, Math.min(box.width, event.clientX - box.left)),
      y1: Math.max(0, Math.min(box.height, event.clientY - box.top)),
    });
  }

  async function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (erasingRef.current) {
      erasingRef.current = false;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      return;
    }
    if (liveStroke) {
      const stroke = liveStroke;
      setLiveStroke(null);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (stroke.length === 1 && wrapRef.current) {
        selectAt(wrapRef.current.getBoundingClientRect(), event.clientX, event.clientY);
      } else if (stroke.length >= 2) {
        onAddDrawings([{ id: crypto.randomUUID(), page: pageNum, kind: 'draw', color: drawColor, strokeWidth, points: stroke }]);
      }
      return;
    }
    if (!drag || !wrapRef.current || !canvasRef.current) return;
    const box = wrapRef.current.getBoundingClientRect();
    const rawDrag = { ...drag, x1: Math.max(0, Math.min(box.width, event.clientX - box.left)),
      y1: Math.max(0, Math.min(box.height, event.clientY - box.top)) };
    const left = Math.min(drag.x0, rawDrag.x1), top = Math.min(drag.y0, rawDrag.y1);
    const widthPx = Math.abs(rawDrag.x1 - drag.x0), heightPx = Math.abs(rawDrag.y1 - drag.y0);
    setDrag(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (widthPx < 5 && heightPx < 5) {
      selectAt(box, event.clientX, event.clientY);
      return;
    }
    if (drag.kind === 'arrow') {
      if (Math.hypot(rawDrag.x1 - rawDrag.x0, rawDrag.y1 - rawDrag.y0) < 10) return;
      onAddDrawings([{
        id: crypto.randomUUID(),
        page: pageNum,
        kind: 'arrow',
        color: drawColor,
        strokeWidth,
        line: {
          x0: rawDrag.x0 / box.width,
          y0: rawDrag.y0 / box.height,
          x1: rawDrag.x1 / box.width,
          y1: rawDrag.y1 / box.height,
        },
      }]);
      return;
    }

    if (widthPx < 10 || heightPx < 10) return;

    const norm: PdfRect = {
      x: left / box.width,
      y: top / box.height,
      w: widthPx / box.width,
      h: heightPx / box.height,
    };

    const bounds = normToScreenRect(box, [norm]);
    const shape: PageDrawing | undefined = drag.kind === 'rect' || drag.kind === 'ellipse' ? { id: crypto.randomUUID(), page: pageNum,
      kind: drag.kind, color: drawColor, strokeWidth, rect: norm } : undefined;
    if (shape) {
      onShapeStarted(shape.id, bounds);
      const words: string[] = [];
      for (const span of textLayerRef.current?.querySelectorAll('span[role="presentation"]') ?? []) {
        const r = span.getBoundingClientRect();
        if (r.right > bounds.left && r.left < bounds.right && r.bottom > bounds.top && r.top < bounds.bottom && span.textContent) words.push(span.textContent);
      }
      shape.text = words.join(' ').trim().slice(0, MAX_QUOTE_CHARS) || undefined;
    }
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
      const png = new Promise<Blob>((resolve, reject) => crop.toBlob(blob =>
        blob ? resolve(blob) : reject(new Error(L(locale, '无法读取框选区域', 'Could not read the selected region'))), 'image/png'));
      const upload = async () => uploadImageAsset(await blobToUploadableDataUrl(await png), token);
      if (shape) {
        shape.imageAsset = await upload();
        onAddDrawings([shape]);
        return;
      }
      const anchor: Anchor = { exact: L(locale, `第 ${pageNum} 页截图`, `Page ${pageNum} snapshot`),
        prefix: '', suffix: '', start: pageNum, page: pageNum, rects: [norm],
        pageHash: quickHash(`pdf-area-${pageNum}-${JSON.stringify(norm)}`) };
      onSelect({ mode: 'create', rect: bounds, anchor, resolveImage: async () => ({ ...anchor, imageAsset: await upload() }) }, null);
      const bridge = (window as unknown as { pellucidDesktop?: { copyImage?: (url: string) => Promise<boolean> } }).pellucidDesktop;
      if (bridge?.copyImage) {
        if (!await bridge.copyImage(await blobToUploadableDataUrl(await png))) throw new Error(L(locale, '未能复制截图', 'Could not copy the snapshot'));
      } else {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      }
      onNotice?.(L(locale, '截图已复制', 'Snapshot copied'));
    } catch (err) {
      if (shape) onAddDrawings([shape]);
      onError(err instanceof Error ? err.message : L(locale, '区域截图失败', 'Region capture failed'));
    }
  }

  useEffect(() => {
    if (!citeHighlight) { setMatchedCiteRects([]); return; }
    if (citeHighlight.rects?.length) {
      setMatchedCiteRects(citeHighlight.rects);
      return;
    }
    if (!citeHighlight.text || !textLayerRef.current || !wrapRef.current) {
      setMatchedCiteRects([]);
      return;
    }
    const range = findTextRangeInLayer(textLayerRef.current, citeHighlight.text);
    if (!range) { setMatchedCiteRects([]); return; }
    const box = wrapRef.current.getBoundingClientRect();
    const extracted = extractContinuousRects(range, textLayerRef.current, box);
    if (extracted?.rects.length) {
      setMatchedCiteRects(extracted.rects);
      if (scrolledCiteSeqRef.current !== citeHighlight.seq) {
        scrolledCiteSeqRef.current = citeHighlight.seq;
        range.startContainer.parentElement?.scrollIntoView({ behavior: 'instant', block: 'center' });
      }
    } else {
      setMatchedCiteRects([]);
    }
  }, [citeHighlight, textLayerSeq]);

  const isAreaCursor = tool === 'area' || tool === 'rect' || tool === 'ellipse' || tool === 'arrow' || tool === 'draw' || tool === 'note';
  const noteDrawings = drawings.filter(d => d.kind === 'note' && d.pos && d.text);

  return <div
    ref={wrapRef}
    data-pdf-page={pageNum}
    className={`pdf-page${textArmed ? ' text-armed' : ''}${isAreaCursor ? ' area-mode' : ''}${tool === 'eraser' ? ' eraser-mode' : ''}${isSearchHit ? ' search-hit' : ''}${citeHighlight ? ' cite-hit' : ''}`}
    style={{ width, height }}
    onMouseUp={handleMouseUp}
    onDoubleClick={e => { if (tool !== 'eraser') selectAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY, true); }}
    onPointerDown={handlePointerDown}
    onPointerMove={handlePointerMove}
    onPointerUp={e => void handlePointerUp(e)}
    onPointerCancel={() => { setDrag(null); setLiveStroke(null); erasingRef.current = false; }}
  >
    <canvas ref={canvasRef} className="pdf-base-canvas" />
    <canvas ref={tileCanvasRef} className="pdf-tile-canvas" style={{ display: 'none' }} />
    {(drawings.length > 0 || liveStroke || (drag && (tool === 'rect' || tool === 'ellipse' || tool === 'arrow'))) && (
      <svg className="pdf-draw-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          {DRAW_COLORS.map(c => (
            <marker key={c} id={`arrow-${c.slice(1)}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill={c} />
            </marker>
          ))}
        </defs>
        {drawings.map(item => {
          const sw = item.strokeWidth ?? 2.5;
          const isSel = selectedDrawingId === item.id || activeAnnotationId === item.id;
          const dash = isSel ? '6 4' : undefined;
          if (item.kind === 'rect' && item.rect) {
            return (
              <rect
                key={item.id}
                x={item.rect.x * 1000}
                y={item.rect.y * 1000}
                width={item.rect.w * 1000}
                height={item.rect.h * 1000}
                fill={isSel ? 'rgba(43, 136, 235, 0.08)' : 'none'}
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                vectorEffect="non-scaling-stroke"
              />
            );
          }
          if (item.kind === 'ellipse' && item.rect) {
            return (
              <ellipse
                key={item.id}
                cx={(item.rect.x + item.rect.w / 2) * 1000}
                cy={(item.rect.y + item.rect.h / 2) * 1000}
                rx={(item.rect.w / 2) * 1000}
                ry={(item.rect.h / 2) * 1000}
                fill={isSel ? 'rgba(43, 136, 235, 0.08)' : 'none'}
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                vectorEffect="non-scaling-stroke"
              />
            );
          }
          if (item.kind === 'arrow' && item.line) {
            const markerId = `url(#arrow-${item.color.replace('#', '')})`;
            return (
              <line
                key={item.id}
                x1={item.line.x0 * 1000}
                y1={item.line.y0 * 1000}
                x2={item.line.x1 * 1000}
                y2={item.line.y1 * 1000}
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                markerEnd={markerId}
                vectorEffect="non-scaling-stroke"
              />
            );
          }
          if (item.kind === 'underline' && item.rect) {
            const y = (item.rect.y + item.rect.h) * 1000;
            return (
              <line
                key={item.id}
                x1={item.rect.x * 1000}
                y1={y}
                x2={(item.rect.x + item.rect.w) * 1000}
                y2={y}
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                vectorEffect="non-scaling-stroke"
              />
            );
          }
          if (item.kind === 'strike' && item.rect) {
            const y = (item.rect.y + item.rect.h * 0.52) * 1000;
            return (
              <line
                key={item.id}
                x1={item.rect.x * 1000}
                y1={y}
                x2={(item.rect.x + item.rect.w) * 1000}
                y2={y}
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                vectorEffect="non-scaling-stroke"
              />
            );
          }
          if (item.kind === 'draw' && item.points?.length) {
            return (
              <polyline
                key={item.id}
                fill="none"
                stroke={item.color}
                strokeWidth={isSel ? sw + 1.5 : sw}
                strokeDasharray={dash}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
                points={item.points.map(p => `${p.x * 1000},${p.y * 1000}`).join(' ')}
              />
            );
          }
          return null;
        })}
        {drag && drag.kind === 'ellipse' && width > 0 && height > 0 && (
          <ellipse
            cx={((drag.x0 + drag.x1) / 2 / width) * 1000}
            cy={((drag.y0 + drag.y1) / 2 / height) * 1000}
            rx={(Math.abs(drag.x1 - drag.x0) / 2 / width) * 1000}
            ry={(Math.abs(drag.y1 - drag.y0) / 2 / height) * 1000}
            fill="none"
            stroke={drawColor}
            strokeWidth={strokeWidth}
            strokeDasharray="5 3"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {drag && drag.kind === 'arrow' && width > 0 && height > 0 && (
          <line
            x1={(drag.x0 / width) * 1000}
            y1={(drag.y0 / height) * 1000}
            x2={(drag.x1 / width) * 1000}
            y2={(drag.y1 / height) * 1000}
            stroke={drawColor}
            strokeWidth={strokeWidth}
            markerEnd={`url(#arrow-${drawColor.replace('#', '')})`}
            vectorEffect="non-scaling-stroke"
          />
        )}
        {liveStroke && liveStroke.length >= 2 && (
          <polyline
            fill="none"
            stroke={drawColor}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
            points={liveStroke.map(p => `${p.x * 1000},${p.y * 1000}`).join(' ')}
          />
        )}
      </svg>
    )}
    {noteDrawings.map(item => (
      <div
        key={item.id}
        className={`pdf-note-tag${selectedDrawingId === item.id ? ' selected' : ''}`}
        style={{ left: `${item.pos!.x * 100}%`, top: `${item.pos!.y * 100}%`, borderColor: item.color }}
        onClick={e => {
          e.stopPropagation();
          if (tool === 'eraser') onDeleteDrawing(item.id);
          else onSelectDrawing(item.id);
        }}
      >
        {item.text}
      </div>
    ))}
    {noteDraft && (
      <div
        className="pdf-note-editor"
        style={{ left: `${noteDraft.x * 100}%`, top: `${noteDraft.y * 100}%` }}
        onPointerDown={e => e.stopPropagation()}
        onMouseUp={e => e.stopPropagation()}
      >
        <textarea
          autoFocus
          rows={2}
          value={noteDraft.text}
          placeholder={L(locale, '输入文字标注…', 'Type note…')}
          onChange={e => setNoteDraft(cur => (cur ? { ...cur, text: e.target.value } : null))}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              if (noteDraft.text.trim()) {
                onAddDrawings([{
                  id: crypto.randomUUID(), page: pageNum, kind: 'note',
                  color: drawColor, pos: { x: noteDraft.x, y: noteDraft.y }, text: noteDraft.text.trim(),
                }]);
              }
              setNoteDraft(null);
            } else if (e.key === 'Escape') {
              setNoteDraft(null);
            }
          }}
        />
        <div className="actions">
          <button type="button" className="primary" onClick={() => {
            if (noteDraft.text.trim()) {
              onAddDrawings([{
                id: crypto.randomUUID(), page: pageNum, kind: 'note',
                color: drawColor, pos: { x: noteDraft.x, y: noteDraft.y }, text: noteDraft.text.trim(),
              }]);
            }
            setNoteDraft(null);
          }}>{L(locale, '添加', 'Add')}</button>
          <button type="button" onClick={() => setNoteDraft(null)}>{L(locale, '取消', 'Cancel')}</button>
        </div>
      </div>
    )}
    <div className="pdf-overlay" aria-hidden="true">
      {annotations.filter(ann => !ann.anchor.shape).map(ann => (ann.anchor.rects ?? []).map((rect, idx) => (
        <div
          key={`${ann.id}-${idx}`}
          className={`pdf-mark mark-${ann.color || 'amber'}${ann.anchor.imageAsset ? ' is-area' : ''}${activeAnnotationId === ann.id ? ' active' : ''}`}
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
        />
      )))}
      {citeHighlight && matchedCiteRects.map((rect, idx) => (
        <div
          key={`cite-${citeHighlight.seq}-${idx}`}
          className="pdf-cite-mark"
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
        />
      ))}
      {draftRects?.map((rect, idx) => (
        <div
          key={`draft-${idx}`}
          className="pdf-draft-mark"
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
        />
      ))}
      {drag && (drag.kind === 'area' || drag.kind === 'rect') && <div className="pdf-drag-box" style={{
        left: Math.min(drag.x0, drag.x1),
        top: Math.min(drag.y0, drag.y1),
        width: Math.abs(drag.x1 - drag.x0),
        height: Math.abs(drag.y1 - drag.y0),
      }} />}
    </div>
    <div ref={textLayerRef} className="textLayerHost" />
    <span className="pdf-page-num mono tabular">{pageNum}</span>
  </div>;
}
