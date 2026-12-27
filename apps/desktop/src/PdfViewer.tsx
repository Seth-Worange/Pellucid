import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Circle, Crop, Eraser, Hand, ListTree,
  Maximize2, Minimize2, MousePointer2, MoveUpRight, PenTool, Redo2, RotateCw, Search,
  Square as SquareIcon, Strikethrough, Trash2, Type as TypeIcon, Underline, Undo2, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { selectionLayer } from './pdf-selection.ts';
import { createPageRetirementQueue, sharePageReads } from './pdf-resources.ts';
import { TextLayerBuilder } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { blobToUploadableDataUrl, uploadImageAsset } from './imageUtils.ts';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { MAX_QUOTE_CHARS, PDF_INDEX_BATCH, anchorPageHash, annotationDrawing } from '../../../shared/protocol.ts';
import type { Anchor, Annotation, PageDrawing, PdfIndexStatus, PdfRect } from '../../../shared/protocol.ts';
import { nearestPdfPage, pdfRasterPlan, pdfRectStyle, rotatePdfPoint, rotatePdfRect, stepZoom } from '../../../shared/pdf-geometry.ts';
import { locateFuzzyTextInRoot } from '../../../shared/text-anchor.ts';
import { readerScrollBehavior } from '../../../shared/motion.tsx';
import { pageLinks, resolvePdfDestination, type PdfLink } from './pdf-links.ts';
import { defaultNoteStyle, NoteControls, PdfNoteTag } from './PdfNoteTag.tsx';
import { wholeNoteStyle, type NoteFormatting, type NoteStyle, type TextFormat } from './pdf-note-text.ts';
import { useUpdateGuard } from './Updates.tsx';
import { usePdfDrawings } from './pdf-drawings.ts';
import type { FloatingToolbarState } from './FloatingToolbar.tsx';
import { L, t, type Locale } from './i18n.ts';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
const retirePage = createPageRetirementQueue();

// Text indexing shares PDF.js page objects with the viewer. A mounted page
// is retired by the raster queue, not by a background search.
const displayedPages = new WeakSet<PDFPageProxy>();
async function pdfPageText(doc: PDFDocumentProxy, pageNumber: number) {
  const page = await doc.getPage(pageNumber);
  try {
    const content = await page.getTextContent();
    return content.items.map(item => ('str' in item ? item.str : '')).join(' ').replace(/\s+/g, ' ').trim();
  } finally {
    if (!displayedPages.has(page)) page.cleanup();
  }
}

async function readPdfTitle(doc: PDFDocumentProxy) {
  const { info, metadata } = await doc.getMetadata();
  let xmp = metadata?.get('dc:title');
  // PDF.js flattens localized XMP alternatives into one string.
  if (xmp && metadata.getRaw()) {
    const xml = new DOMParser().parseFromString(metadata.getRaw(), 'application/xml');
    const title = xml.getElementsByTagNameNS('http://purl.org/dc/elements/1.1/', 'title')[0];
    const alternatives = Array.from(title?.getElementsByTagNameNS('http://www.w3.org/1999/02/22-rdf-syntax-ns#', 'li') ?? []);
    xmp = (alternatives.find(node => node.getAttribute('xml:lang') === 'x-default') ?? alternatives[0])?.textContent ?? xmp;
  }
  for (const value of [xmp, (info as { Title?: unknown }).Title]) {
    if (typeof value !== 'string') continue;
    const title = value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
    if (title && title.length <= 400 && !/^(?:about:blank|untitled(?: document)?|unknown|无标题|未命名(?:文档)?|Microsoft Word|\S+\.(?:docx?|tex|dvi|pdf))$/i.test(title)) return title;
  }
  return '';
}

function extractContinuousRects(range: Range, root: HTMLElement, box: DOMRect, rotation: number) {
  const raw: Array<{ left: number; top: number; right: number; bottom: number }> = [];
  const pageWidth = rotation % 180 ? box.height : box.width;
  const pageHeight = rotation % 180 ? box.width : box.height;
  const pushFromNode = (node: Text, start: number, end: number) => {
    if (end <= start || !node.data.slice(start, end).trim()) return;
    const sub = document.createRange();
    sub.setStart(node, start);
    sub.setEnd(node, end);
    for (const r of Array.from(sub.getClientRects())) {
      if (r.width < 1.5 || r.height < 1.5) continue;
      const rect = rotatePdfRect({
        x: (r.left - box.left) / box.width, y: (r.top - box.top) / box.height,
        w: r.width / box.width, h: r.height / box.height,
      }, -rotation);
      raw.push({ left: rect.x * pageWidth, top: rect.y * pageHeight,
        right: (rect.x + rect.w) * pageWidth, bottom: (rect.y + rect.h) * pageHeight });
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

  const rects = merged.slice(0, 120).map(r => ({
    x: Math.max(0, Math.min(1, r.left / pageWidth)),
    y: Math.max(0, Math.min(1, r.top / pageHeight)),
    w: Math.max(0, Math.min(1, (r.right - r.left) / pageWidth)),
    h: Math.max(0, Math.min(1, (r.bottom - r.top) / pageHeight)),
  }));
  return { rects, bounds: normToScreenRect(box, rects, rotation) };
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

function normToScreenRect(box: DOMRect, rects: PdfRect[], rotation = 0) {
  const b = rectsNormBounds(rotation ? rects.map(r => rotatePdfRect(r, rotation)) : rects);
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
  resolveImage?: () => Promise<Anchor>;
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

type PdfTool = 'pan' | 'text' | 'underline' | 'strike' | 'rect' | 'ellipse' | 'arrow' | 'draw' | 'note' | 'eraser' | 'area';
const MARKUP_TOOLS = [
  { id: 'underline', icon: Underline, label: ['下划线', 'Underline'], hint: ['下划线 (U)', 'Underline (U)'] },
  { id: 'strike', icon: Strikethrough, label: ['删除线', 'Strikethrough'] },
  { id: 'rect', icon: SquareIcon, label: ['矩形', 'Rectangle'], hint: ['矩形画框', 'Rectangle'] },
  { id: 'ellipse', icon: Circle, label: ['椭圆', 'Ellipse'] },
  { id: 'arrow', icon: MoveUpRight, label: ['箭头', 'Arrow'] },
  { id: 'draw', icon: PenTool, label: ['画笔', 'Freehand'] },
  { id: 'note', icon: TypeIcon, label: ['文字', 'Text note'], hint: ['拖出文本框，双击可编辑', 'Drag a text box, double-click to edit'] },
  { id: 'eraser', icon: Eraser, label: ['橡皮擦', 'Eraser'], hint: ['橡皮擦 (E) · 点击或划过标注即可擦除', 'Eraser (E) · Click or drag over markup to remove it'] },
  { id: 'area', icon: Crop, label: ['截图', 'Snapshot'], hint: ['截图到剪贴板（Alt + 拖选）', 'Copy region to clipboard (Alt + drag)'] },
] as const;

const DRAW_COLORS = ['#f0b429', '#e45c70', '#2b88eb', '#28a96e', '#8b5cf6'] as const;
const DRAW_COLOR_NAMES: Record<string, [string, string]> = {
  '#20242c': ['墨黑', 'Ink'],
  '#f0b429': ['琥珀黄', 'Amber'],
  '#e45c70': ['珊瑚红', 'Rose'],
  '#2b88eb': ['晴空蓝', 'Blue'],
  '#28a96e': ['苔藓绿', 'Green'],
  '#8b5cf6': ['紫罗兰', 'Violet'],
};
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

  return false;
}

interface PdfViewerProps {
  locale: Locale;
  visible?: boolean;
  sideBySide?: boolean;
  stacked?: boolean;
  active?: boolean;
  sourceId: string;
  token: string;
  annotations: Annotation[];
  activeAnnotationId?: string;
  toolbarOpen?: boolean;
  citeFlash?: PdfCiteFlash | null;
  onToolbar: (state: FloatingToolbarState | null) => void;
  onOpenAnnotation: (id: string) => void;
  onDrawingsSaved: (annotations: Annotation[]) => void;
  onIndexStatus: (index: PdfIndexStatus | null) => void;
  onOpenExternal: (url: string) => void;
  onMetadataTitle: (title: string) => Promise<void>;
  onNotice?: (message: string) => void;
  onError: (message: string) => void;
}

const EMPTY_ANNOTATIONS: Annotation[] = [];
const EMPTY_DRAWINGS: PageDrawing[] = [];

export const PdfViewer = memo(function PdfViewer({
  locale, active = true, visible = active, sideBySide, stacked, sourceId, token, annotations,
  activeAnnotationId, toolbarOpen, citeFlash, onToolbar: showToolbar, onOpenAnnotation, onIndexStatus, onMetadataTitle, onDrawingsSaved, onOpenExternal, onNotice, onError,
}: PdfViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const readText = useMemo(() => doc && sharePageReads(page => pdfPageText(doc, page)), [doc]);
  const [numPages, setNumPages] = useState(0);
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({ width: 612, height: 792 });
  const [scale, setScale] = useState(1);
  const [zoomDraft, setZoomDraft] = useState<string | null>(null);
  const [rotation, setRotation] = useState(0);
  const [tool, setTool] = useState<PdfTool>('pan');
  const [drawColor, setDrawColor] = useState<string>(DRAW_COLORS[1]);
  const [editingNote, setEditingNote] = useState<PageDrawing | null>(null);
  const [noteStyle, setNoteStyle] = useState(defaultNoteStyle);
  const [rangeStyle, setRangeStyle] = useState<TextFormat>();
  const noteFormatting = useMemo<NoteFormatting>(() => ({ selection: setRangeStyle }), []);
  useUpdateGuard(() => !!editingNote);
  const [strokeWidth, setStrokeWidth] = useState<number>(STROKE_WIDTHS[1]);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [spacePan, setSpacePan] = useState(false);
  const [shiftSelect, setShiftSelect] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [autoScroll, setAutoScroll] = useState<{ x: number; y: number; clientY: number } | null>(null);
  const [armedTextPage, setArmedTextPage] = useState<number>();
  const { drawings, current: drawingsRef, replace: replaceDrawings } = usePdfDrawings(sourceId, token, onError, onDrawingsSaved);
  const pendingShape = useRef<{ id: string; rect: FloatingToolbarState['rect'] } | null>(null);
  const drawingsByPage = useMemo(() => {
    const pages = new Map<number, PageDrawing[]>();
    function add(item: PageDrawing) {
      const page = pages.get(item.page);
      if (page) page.push(item);
      else pages.set(item.page, [item]);
    }
    for (const d of drawings) if (!d.rect || (d.kind !== 'rect' && d.kind !== 'ellipse')) add(d);
    for (const ann of annotations) {
      const shape = annotationDrawing(ann);
      if (shape) add(shape);
    }
    return pages;
  }, [drawings, annotations]);
  useEffect(() => {
    if (!active) return;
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

  const updateDrawing = useCallback((id: string, patch: NoteStyle & Partial<Pick<PageDrawing, 'rect' | 'pos' | 'text' | 'strokeWidth' | 'color'>>) => {
    commitDrawings(prev => {
      const old = prev.find(d => d.id === id);
      if (!old || Object.entries(patch).every(([key, value]) => old[key as keyof PageDrawing] === value)) return prev;
      return prev.map(d => d === old ? { ...d, ...patch } : d);
    });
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
  const [index, setIndex] = useState<PdfIndexStatus | null>(null);
  const [indexError, setIndexError] = useState('');
  const [retryIndex, setRetryIndex] = useState(0);
  const [indexSource, setIndexSource] = useState<{ doc: PDFDocumentProxy; digest: string; headings: OutlineItem[] } | null>(null);
  const [draftSelection, setDraftSelection] = useState<DraftSelection | null>(null);
  const [activeCite, setActiveCite] = useState<{ page: number; rects?: PdfRect[]; text?: string; seq: number } | null>(null);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = toolsRef.current;
    if (sideBySide || !bar) return;
    const shell = bar.parentElement!;
    const update = () => {
      const height = bar.offsetHeight;
      if (height) shell.style.setProperty('--pdf-bar-height', height + 'px');
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    return () => { observer.disconnect(); shell.style.removeProperty('--pdf-bar-height'); };
  }, [sideBySide]);
  const autoScrollRegionRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setAutoScroll(null); }, [active, sourceId]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    const region = autoScrollRegionRef.current;
    if (!active || !scroller || !region || !autoScroll) return;
    const listeners = new AbortController();
    const { signal } = listeners;
    let velocity = 0;
    let frame = 0;
    let lastTime = 0;
    let remainder = 0;

    const scroll = (now: number) => {
      frame = 0;
      const elapsed = Math.min(now - lastTime, 32);
      const distance = velocity * elapsed + remainder;
      const pixels = Math.trunc(distance);
      remainder = distance - pixels;
      lastTime = now;
      if (pixels) scroller.scrollTop += pixels;
      const canContinue = velocity > 0
        ? scroller.scrollTop < scroller.scrollHeight - scroller.clientHeight - 1
        : velocity < 0 && scroller.scrollTop > 0;
      if (canContinue) frame = requestAnimationFrame(scroll);
    };

    function stop() {
      cancelAnimationFrame(frame);
      listeners.abort();
      setAutoScroll(null);
    }

    window.addEventListener('pointermove', event => {
      const offset = event.clientY - autoScroll.clientY;
      const speed = Math.min(3.2, Math.max(0, Math.abs(offset) - 8) * .018);
      velocity = Math.sign(offset) * speed;
      const direction = velocity > 0 ? 'down' : velocity < 0 ? 'up' : 'still';
      if (region.dataset.direction !== direction) region.dataset.direction = direction;
      if (velocity && !frame) {
        lastTime = performance.now();
        frame = requestAnimationFrame(scroll);
      }
    }, { signal, passive: true });
    window.addEventListener('pointerdown', event => {
      if (event.target instanceof Element && event.target.closest('.pdf-autoscroll-region')) {
        event.preventDefault();
        event.stopPropagation();
      }
      stop();
    }, { signal, capture: true });
    window.addEventListener('blur', stop, { signal });
    window.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      stop();
    }, { signal, capture: true });

    return () => {
      cancelAnimationFrame(frame);
      listeners.abort();
    };
  }, [active, autoScroll]);

  const markupMenuId = useId();
  const markupTrigger = useRef<HTMLButtonElement>(null);
  const markupMenu = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const [linkTarget, setLinkTarget] = useState<{ page: number; x: number; y: number; seq: number }>();
  const linkSeq = useRef(0);
  const restoredPageRef = useRef(false);
  const progress = useMemo(() => {
    const key = `pellucid-pdf-page:${sourceId}`;
    let timer = 0;
    let tail = Promise.resolve();
    const state = {
      page: 0, digest: '',
      save(page: number) {
        if (!state.digest) return;
        localStorage.setItem(key, JSON.stringify({ page, digest: state.digest }));
        window.clearTimeout(timer);
        timer = window.setTimeout(state.flush, 500);
      },
      flush() {
        if (!timer) return;
        window.clearTimeout(timer);
        timer = 0;
        const body = localStorage.getItem(key);
        if (!body) return;
        tail = tail.then(async () => {
          const response = await fetch(`/v1/sources/${sourceId}/progress`, {
            method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body, keepalive: true,
          });
          if (response.ok && localStorage.getItem(key) === body) localStorage.removeItem(key);
        }).catch(() => { /* retry from the pending position on the next open */ });
      },
      restore() {
        try {
          const old = JSON.parse(localStorage.getItem(key) || 'null');
          const pending = typeof old === 'number' ? (!state.page && old) : old?.digest === state.digest && old.page;
          if (Number.isInteger(pending) && pending > 0) {
            state.save(pending);
            return pending;
          }
        } catch { /* ignore an invalid legacy position */ }
        return state.page;
      },
    };
    return state;
  }, [sourceId, token]);
  useEffect(() => {
    window.addEventListener('pagehide', progress.flush);
    return () => { window.removeEventListener('pagehide', progress.flush); progress.flush(); };
  }, [progress]);
  const zoomAnchorRef = useRef<{ scale: number; page: number; nx: number; ny: number; viewX: number; viewY: number } | null>(null);
  const suppressScrollRef = useRef(false);
  const suppressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const trigger = markupTrigger.current;
    if (!trigger) return;
    const observer = new ResizeObserver(() => {
      if (!trigger.getClientRects().length && markupMenu.current?.matches(':popover-open')) {
        markupMenu.current.hidePopover();
      }
    });
    observer.observe(trigger);
    return () => observer.disconnect();
  }, []);

  // Sync draftSelection cleanup when FloatingToolbar closes externally (highlight created/deleted/clicked away)
  useEffect(() => {
    if (toolbarOpen === false) setDraftSelection(null);
  }, [toolbarOpen]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
    linkSeq.current++;
    setLinkTarget(undefined);
    setLoading(true);
    zoomAnchorRef.current = null;
    setDoc(null);
    setOutline([]);
    setPageTexts([]);
    setIndexSource(null);
    setIndex(null);
    onIndexStatus(null);
    setIndexError('');
    setDraftSelection(null);
    restoredPageRef.current = false;

    const download = new AbortController();
    let digest = '';
    fetch(`/v1/sources/${sourceId}/pdf`, { signal: download.signal, headers: { Authorization: `Bearer ${token}` } })
      .then(async res => {
        if (!res.ok) {
          const err = await res.json().catch(() => null);
          throw new Error(err?.message || L(locale, `无法读取 PDF（HTTP ${res.status}）`, `Unable to load PDF (HTTP ${res.status})`));
        }
        digest = res.headers.get('X-Pellucid-Pdf-Hash') ?? '';
        if (!cancelled) {
          progress.digest = digest;
          progress.page = Number(res.headers.get('X-Pellucid-Pdf-Page'));
        }
        return res.arrayBuffer();
      })
      .then(buf => {
        if (cancelled) return null;
        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf), fontExtraProperties: true });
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

        const flat: OutlineItem[] = [];
        try {
          const rawOutline = await pdf.getOutline();
          if (rawOutline?.length && !cancelled) {
            const walk = async (items: typeof rawOutline, level: number) => {
              for (const item of items) {
                if (cancelled || flat.length >= 200) break;
                let page = 1;
                try {
                  const dest = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest;
                  if (Array.isArray(dest) && dest[0] != null) {
                    page = (Number.isInteger(dest[0]) ? dest[0] : await pdf.getPageIndex(dest[0])) + 1;
                  }
                } catch { /* ignore unresolvable outline destination */ }
                flat.push({ title: item.title.trim().slice(0, 400) || L(locale, '未命名章节', 'Untitled section'), page, level });
                if (item.items?.length) await walk(item.items, Math.min(level + 1, 3));
              }
            };
            await walk(rawOutline, 1);
            if (!cancelled && flat.length) setOutline(flat);
          }
        } catch { /* PDF may not have outline */ }
        if (!cancelled && digest) setIndexSource({ doc: pdf, digest, headings: flat });
      })
      .catch(err => {
        if (!cancelled) {
          setLoading(false);
          onError(err instanceof Error ? err.message : L(locale, 'PDF 加载失败', 'Failed to load PDF'));
        }
      });

    return () => {
      cancelled = true;
      download.abort();
      linkSeq.current++;
      if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
      suppressScrollRef.current = false;
      scrollerRef.current?.style.removeProperty('overflow-anchor');
      void loadingTask?.destroy();
    };
  }, [onError, onIndexStatus, sourceId, token]);

  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    void readPdfTitle(doc).then(title => {
      if (!cancelled) return onMetadataTitle(title);
    }).catch(() => { /* Optional metadata must not prevent reading. Retry on next open. */ });
    return () => { cancelled = true; };
  }, [doc, onMetadataTitle]);

  // Finish an in-flight index batch, then wait without polling or aborting a write.
  // A visible split pane and the current tab can both need text for AI questions.
  const indexGate = useRef<Promise<void> | null>(null);
  useLayoutEffect(() => {
    if (active || visible) return;
    let resume: () => void;
    indexGate.current = new Promise<void>(resolve => { resume = resolve; });
    return () => {
      indexGate.current = null;
      resume();
    };
  }, [active, visible, doc]);

  useEffect(() => {
    if (!indexSource || indexSource.doc !== doc || !readText) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { digest, headings } = indexSource;
    const totalPages = doc.numPages;
    const path = `/v1/sources/${sourceId}/pdf-index`;
    const requestIndex = async (body?: object) => {
      const response = await fetch(path, {
        signal, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { method: 'PUT', body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new Error(error?.message ?? `HTTP ${response.status}`);
      }
      return await response.json() as PdfIndexStatus;
    };
    setIndexError('');
    void (async () => {
      try {
        let status = await requestIndex();
        signal.throwIfAborted();
        const previousDigest = status.digest;
        let done = status.digest === digest ? status.indexedPages : 0;
        if (status.digest === digest) { setIndex(status); onIndexStatus(status); }
        setIndexing(done < totalPages);
        while (done < totalPages) {
          if (indexGate.current) await indexGate.current;
          signal.throwIfAborted();
          const startPage = done + 1;
          const pages: string[] = [];
          for (let p = startPage; p <= Math.min(totalPages, done + PDF_INDEX_BATCH); p++) {
            signal.throwIfAborted();
            pages.push(await readText(p));
          }
          signal.throwIfAborted();
          status = await requestIndex({
            versionId: status.versionId, digest, totalPages, startPage, pages,
            ...(startPage === 1 ? { previousDigest, headings: headings.filter(heading => heading.page <= totalPages) } : {}),
          });
          signal.throwIfAborted();
          done = status.indexedPages;
          setIndex(status);
          onIndexStatus(status);
        }
      } catch (error) {
        if (!signal.aborted) setIndexError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!signal.aborted) setIndexing(false);
      }
    })();
    return () => controller.abort();
  }, [doc, indexSource, onIndexStatus, retryIndex, sourceId, token, readText]);

  // Local Find still works while indexing or when the Hub index is unavailable.
  const needsPageTexts = Boolean(showFind && findQuery.trim()) ||
    Boolean(citeFlash?.text && !citeFlash.page && handledCiteSeqRef.current !== citeFlash.seq);
  useEffect(() => {
    if (!needsPageTexts) {
      if (pageTexts.length) setPageTexts([]);
      return;
    }
    if (!visible || !doc || !readText || pageTexts.length) return;
    let cancelled = false;
    void (async () => {
      const texts: string[] = [];
      for (let p = 1; p <= doc.numPages; p++) {
        if (cancelled) return;
        texts.push((await readText(p).catch(() => '')).toLowerCase());
      }
      if (!cancelled) setPageTexts(texts);
    })();
    return () => { cancelled = true; };
  }, [doc, readText, visible, needsPageTexts, pageTexts.length]);

  const measurePage = useCallback((page: number) => pageRefs.current.get(page)?.getBoundingClientRect(), []);
  const captureZoomAnchor = useCallback((pointer?: { x: number; y: number }) => {
    const scroller = scrollerRef.current;
    if (!scroller) return null;
    const view = scroller.getBoundingClientRect();
    if (!pointer && draftSelection?.rects.length) {
      const page = pageRefs.current.get(draftSelection.page);
      if (page) {
        const box = page.getBoundingClientRect();
        const bounds = rectsNormBounds(draftSelection.rects.map(r => rotatePdfRect(r, Number(page.dataset.pdfRotation))));
        const viewX = box.left + bounds.cx * box.width - view.left;
        const viewY = box.top + bounds.cy * box.height - view.top;
        if (viewX >= 0 && viewX <= scroller.clientWidth && viewY >= 0 && viewY <= scroller.clientHeight) {
          return { page: draftSelection.page, nx: bounds.cx, ny: bounds.cy, viewX, viewY };
        }
      }
    }
    const x = pointer?.x ?? view.left + scroller.clientWidth / 2;
    const y = pointer?.y ?? view.top + scroller.clientHeight / 2;
    const nearest = nearestPdfPage(numPages, y, 'bounds', measurePage);
    if (!nearest?.box.width) return null;
    const { page, box } = nearest;
    const px = Math.max(box.left, Math.min(box.right, x));
    const py = Math.max(box.top, Math.min(box.bottom, y));
    return { page, nx: (px - box.left) / box.width, ny: (py - box.top) / box.height,
      viewX: px - view.left, viewY: py - view.top };
  }, [draftSelection, measurePage, numPages]);

  const zoomTo = useCallback((nextScale: number | ((prev: number) => number), pointer?: { x: number; y: number }) => {
    setZoomDraft(null);
    const prev = zoomAnchorRef.current?.scale ?? scale;
    const raw = typeof nextScale === 'function' ? nextScale(prev) : nextScale;
    const next = Math.max(0.25, Math.min(64, +raw.toFixed(2)));
    if (next === prev) return;
    const anchor = captureZoomAnchor(pointer);
    zoomAnchorRef.current = anchor && next !== scale ? { ...anchor, scale: next } : null;
    const scroller = scrollerRef.current;
    scroller?.style.setProperty('overflow-anchor', 'none');
    suppressScrollRef.current = true;
    if (suppressTimerRef.current) clearTimeout(suppressTimerRef.current);
    setScale(next);
    suppressTimerRef.current = setTimeout(() => {
      suppressScrollRef.current = false;
      scroller?.style.removeProperty('overflow-anchor');
    }, 160);
  }, [captureZoomAnchor, scale]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !active) return;
    const wheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      zoomTo(s => stepZoom(s, event.deltaY < 0 ? 1 : -1), { x: event.clientX, y: event.clientY });
    };
    scroller.addEventListener('wheel', wheel, { passive: false });
    return () => scroller.removeEventListener('wheel', wheel);
  }, [active, zoomTo]);

  // Restore scroll focus synchronously after layout updates with new scale
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const scroller = scrollerRef.current;
    if (!anchor || anchor.scale !== scale || !scroller) return;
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
        const rect = normToScreenRect(el.getBoundingClientRect(), draftSelection.rects, Number(el.dataset.pdfRotation));
        if (draftSelection.mode === 'create' && draftSelection.anchor) {
          onToolbar({ mode: 'create', rect, anchor: draftSelection.anchor, resolveImage: draftSelection.resolveImage });
        } else if (draftSelection.mode === 'edit' && draftSelection.annotation) {
          onToolbar({ mode: 'edit', rect, annotation: draftSelection.annotation });
        }
      });
    }
  }, [draftSelection, onToolbar, rotation, scale]);

  const jumpToPage = useCallback((target: number, smooth = true) => {
    const clamped = Math.max(1, Math.min(numPages || 1, target));
    if (numPages && clamped !== currentPageRef.current && restoredPageRef.current) progress.save(clamped);
    currentPageRef.current = clamped;
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    pageRefs.current.get(clamped)?.scrollIntoView({ behavior: smooth ? readerScrollBehavior() : 'instant', block: 'start' });
  }, [numPages, progress]);

  const followLink = useCallback(async (link: PdfLink) => {
    const seq = ++linkSeq.current;
    if (link.url) { onOpenExternal(link.url); return; }
    if (!doc || !link.dest) return;
    try {
      const target = await resolvePdfDestination(doc, link.dest);
      if (seq !== linkSeq.current) return;
      if (!target) throw new Error('destination');
      jumpToPage(target.page, false);
      setLinkTarget({ ...target, seq });
    } catch {
      if (seq === linkSeq.current) onNotice?.(L(locale, '无法找到这个链接指向的位置', 'The link destination could not be found'));
    }
  }, [doc, jumpToPage, locale, onNotice, onOpenExternal]);

  useEffect(() => {
    if (!active || !doc || !numPages || restoredPageRef.current) return;
    const saved = progress.restore();
    // Page refs are registered by the children's effects before this one.
    if (saved > 1 && saved <= numPages) jumpToPage(saved, false);
    restoredPageRef.current = true;
  }, [active, doc, jumpToPage, numPages, progress]);

  // Jump ONCE per citeFlash.seq — never include currentPage in deps so user scrolling is NEVER locked!
  useEffect(() => {
    if (!citeFlash || !numPages) return;
    if (handledCiteSeqRef.current === citeFlash.seq) return;
    let targetPage = citeFlash.page;
    const rawText = (citeFlash.text ?? '').trim();
    if (!targetPage && rawText) {
      const m = rawText.match(/^##\s*第\s*(\d+)\s*页/);
      if (m) targetPage = Number(m[1]);
    }
    const cleanText = rawText.replace(/^##\s*第\s*\d+\s*页\s*\n+/, '').replace(/\s+/g, ' ').trim();
    if (!targetPage && cleanText && !pageTexts.length) return;
    handledCiteSeqRef.current = citeFlash.seq;
    if (!targetPage && cleanText && pageTexts.length) {
      const compactClean = cleanText.replace(/\s+/g, '').toLowerCase();
      const midStart = Math.max(0, Math.floor(compactClean.length * 0.35));
      const probes = [
        compactClean.slice(0, 64),
        compactClean.slice(0, 32),
        compactClean.slice(midStart, midStart + 32),
      ].filter(s => s.length >= 8);
      for (const probe of probes) {
        const found = pageTexts.findIndex(pt => pt.replace(/\s+/g, '').includes(probe));
        if (found >= 0) { targetPage = found + 1; break; }
      }
    }
    if (!targetPage) targetPage = currentPageRef.current;
    const clamped = Math.max(1, Math.min(numPages, targetPage));
    setActiveCite({ page: clamped, rects: citeFlash.rects, text: cleanText, seq: citeFlash.seq });
    jumpToPage(clamped, false);
  }, [citeFlash, jumpToPage, numPages, pageTexts]);

  useEffect(() => {
    if (!activeCite) return;
    const timer = setTimeout(() => setActiveCite(null), 4500);
    return () => clearTimeout(timer);
  }, [activeCite]);

  const fitWidth = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    zoomTo((el.clientWidth - 48) / w);
  }, [baseSize.height, baseSize.width, rotation, zoomTo]);

  // Fit the narrower track once, without fighting the user's zoom or pane resizing.
  const pairedZoom = useRef<{ previous: number; fitted: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!doc || !el || el.clientWidth < 240) return;
    if (sideBySide && !pairedZoom.current) {
      const width = rotation % 180 ? baseSize.height : baseSize.width;
      const fitted = Math.min(scale, Math.max(.25, Math.floor((el.clientWidth - 48) / width * 100) / 100));
      pairedZoom.current = { previous: scale, fitted };
      if (fitted < scale) zoomTo(fitted);
    } else if (!sideBySide && pairedZoom.current) {
      const { previous, fitted } = pairedZoom.current;
      pairedZoom.current = null;
      if (scale === fitted && previous !== fitted) zoomTo(previous);
    }
  }, [active, sideBySide, doc, baseSize, rotation, scale, zoomTo]);

  const fitPage = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    const h = rotation % 180 === 0 ? baseSize.height : baseSize.width;
    zoomTo(Math.min((el.clientWidth - 48) / w, (el.clientHeight - parseFloat(getComputedStyle(el).paddingTop) - 20) / h));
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
      if (markupMenu.current?.matches(':popover-open') || (e.code === 'Space' && target?.closest('button'))) return;
      const inInput = Boolean(target && (target.matches('input, textarea, select') || target.isContentEditable));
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

  const scrollFrameRef = useRef(0);
  useEffect(() => () => {
    cancelAnimationFrame(scrollFrameRef.current);
    scrollFrameRef.current = 0;
  }, [active]);
  const handleScroll = useCallback(() => {
    if (!active) return;
    if (!suppressScrollRef.current) {
      onToolbar(null);
      setDraftSelection(null);
    }
    if (scrollFrameRef.current) return;
    scrollFrameRef.current = requestAnimationFrame(() => {
      scrollFrameRef.current = 0;
      const scroller = scrollerRef.current;
      if (!scroller || !numPages || !scroller.clientHeight) return;
      const mid = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.35;
      const best = nearestPdfPage(numPages, mid, 'center', measurePage)?.page;
      if (best && best !== currentPageRef.current) {
        currentPageRef.current = best;
        setCurrentPage(best);
        setPageInput(String(best));
        if (restoredPageRef.current) progress.save(best);
      }
    });
  }, [active, measurePage, numPages, onToolbar, progress]);

  const matches = useMemo(() => {
    const q = findQuery.trim().toLowerCase();
    if (!q || !pageTexts.length) return [] as number[];
    const list: number[] = [];
    pageTexts.forEach((text, i) => {
      if (text.includes(q)) list.push(i + 1);
    });
    return list;
  }, [findQuery, pageTexts]);

  const matchSet = useMemo(() => new Set(matches), [matches]);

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

  const handleShapeStarted = useCallback((id: string, rect: FloatingToolbarState['rect']) => {
    pendingShape.current = { id, rect };
  }, []);

  const pageVisCallbacksRef = useRef(new Map<Element, (visible: boolean) => void>());
  const pageObserverRef = useRef<IntersectionObserver | null>(null);
  useEffect(() => {
    if (!visible) {
      for (const notify of pageVisCallbacksRef.current.values()) notify(false);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (pageObserverRef.current !== observer) return;
      const map = pageVisCallbacksRef.current;
      for (const entry of entries) map.get(entry.target)?.(entry.isIntersecting);
    }, { root: scrollerRef.current, rootMargin: '600px 0px' });
    pageObserverRef.current = observer;
    for (const el of pageVisCallbacksRef.current.keys()) observer.observe(el);
    return () => {
      observer.disconnect();
      if (pageObserverRef.current === observer) pageObserverRef.current = null;
    };
  }, [doc, visible]);

  const observePageVisibility = useCallback((el: HTMLElement, onChange: (visible: boolean) => void) => {
    pageVisCallbacksRef.current.set(el, onChange);
    pageObserverRef.current?.observe(el);
    return () => {
      pageVisCallbacksRef.current.delete(el);
      pageObserverRef.current?.unobserve(el);
    };
  }, []);

  const registerPage = useCallback((page: number, el: HTMLDivElement | null) => {
    if (el) pageRefs.current.set(page, el);
    else pageRefs.current.delete(page);
  }, []);

  const estWidth = Math.round((rotation % 180 === 0 ? baseSize.width : baseSize.height) * scale);
  const estHeight = Math.round((rotation % 180 === 0 ? baseSize.height : baseSize.width) * scale);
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
    const target = e.target as Element;
    if (target.closest('button, input, textarea, .pdf-note-tag')) return;
    if (e.button === 1 && scroller.parentElement && scroller.scrollHeight > scroller.clientHeight) {
      const bounds = scroller.parentElement.getBoundingClientRect();
      e.preventDefault();
      setAutoScroll({ x: e.clientX - bounds.left, y: e.clientY - bounds.top, clientY: e.clientY });
      return;
    }
    if (!panActive || e.button !== 0) return;
    const span = target.closest('.textLayer span');
    const page = Number(span?.closest('[data-pdf-page]')?.getAttribute('data-pdf-page'));
    const textPage = e.pointerType === 'mouse' && !spacePan && span?.textContent?.trim() && page > 0 ? page : undefined;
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

  const activeMarkup = MARKUP_TOOLS.find(item => item.id === tool);
  const MarkupIcon = activeMarkup?.icon ?? PenTool;
  function markupButtons(inMenu: boolean) {
    return MARKUP_TOOLS.map(item => {
      const Icon = item.icon;
      const label = L(locale, item.label[0], item.label[1]);
      const hint = 'hint' in item ? L(locale, item.hint[0], item.hint[1]) : label;
      return <button key={item.id} type="button" className="seg-btn" title={hint} aria-label={label} aria-pressed={tool === item.id}
        onClick={() => {
          switchTool(item.id);
          if (inMenu) {
            markupMenu.current?.hidePopover();
            markupTrigger.current?.focus({ preventScroll: true });
          }
        }}>
        <Icon size={15.5} strokeWidth={1.85} />{inMenu && <span>{label}</span>}
      </button>;
    });
  }

  const selectedDrawing = selectedDrawingId ? drawings.find(d => d.id === selectedDrawingId) : undefined;
  const stylingNote = !!editingNote || (selectedDrawing?.kind ?? tool) === 'note';
  const activeNoteStyle = editingNote ? {
    ...editingNote, bold: rangeStyle?.bold ?? editingNote.bold,
    fontSize: rangeStyle?.fontSize ?? editingNote.fontSize, textColor: rangeStyle?.textColor ?? editingNote.textColor,
  } : selectedDrawing ?? noteStyle;
  function changeNoteStyle(patch: NoteStyle) {
    if (editingNote) {
      if (!noteFormatting.apply?.(patch)) setEditingNote(cur => cur && { ...cur, ...patch });
    } else if (selectedDrawing) updateDrawing(selectedDrawing.id, wholeNoteStyle(selectedDrawing, patch));
    else setNoteStyle(current => ({ ...current, ...patch }));
  }
  const activeWidth = selectedDrawing ? selectedDrawing.strokeWidth ?? 2.5 : strokeWidth;
  const showStyleBar = ['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw', 'note'].includes(tool);
  return <div className="pdf-shell" data-pdf-toolbar={sideBySide ? 'inline' : stacked ? 'stack' : 'single'}>
    <div ref={toolsRef} className="reader-subbar" data-liquid-glass={sideBySide ? 'navigation' : 'control'}>
      <div className="subbar-group">
        {outline.length > 0 && (
          <button className="tool-btn pdf-mode-btn" aria-label={t(locale, 'pdf.outline')} aria-pressed={showOutline} title={L(locale, 'PDF 目录', 'PDF Outline')} onClick={() => setShowOutline(v => !v)}>
            <ListTree size={16} strokeWidth={1.8} />
          </button>
        )}
        <div className="seg-group" role="group" aria-label={L(locale, 'PDF 工具', 'PDF tools')}>
          <button className="seg-btn pdf-mode-btn" aria-label={t(locale, 'pdf.pan')} aria-pressed={tool === 'pan'} title={L(locale, '拖曳平移 (H) · 双击文字切换为划词光标', 'Pan (H) · Double-click text to switch to Select')}
            onClick={() => switchTool('pan')}>
            <Hand size={16} strokeWidth={1.85} />
          </button>
          <button className="seg-btn pdf-mode-btn" aria-label={t(locale, 'pdf.text')} aria-pressed={tool === 'text'} title={L(locale, '划词高亮与批注 (S) · 按住空格可临时拖曳', 'Select & highlight text (S) · Hold Space to pan')}
            onClick={() => switchTool('text')}>
            <MousePointer2 size={16} strokeWidth={1.85} />
          </button>
        </div>

        <div className="seg-group pdf-edit-tools" role="group" aria-label={L(locale, '标注工具', 'Annotation tools')}>
          {markupButtons(false)}
        </div>
        <button type="button" ref={markupTrigger} popoverTarget={markupMenuId} className="tool-btn pdf-markup-trigger"
          data-active={Boolean(activeMarkup)} aria-label={activeMarkup ? L(locale, activeMarkup.label[0], activeMarkup.label[1]) : L(locale, '标注', 'Annotate')} title={L(locale, '选择标注工具', 'Choose annotation tool')}>
          <MarkupIcon size={16} /><ChevronDown size={12} />
        </button>
        <div ref={markupMenu} id={markupMenuId} popover="auto" data-liquid-glass="popover" className="pdf-markup-menu" role="group" aria-label={L(locale, '标注工具', 'Annotation tools')}>
          {markupButtons(true)}
        </div>

        <button className="icon-btn sm" disabled={historyPast.length === 0} title={L(locale, '撤销 (Ctrl+Z)', 'Undo (Ctrl+Z)')} onClick={undoDrawing}>
          <Undo2 size={15.5} strokeWidth={1.85} />
        </button>
        <button className="icon-btn sm" disabled={historyFuture.length === 0} title={L(locale, '重做 (Ctrl+Y)', 'Redo (Ctrl+Y)')} onClick={redoDrawing}>
          <Redo2 size={15.5} strokeWidth={1.85} />
        </button>
      </div>

      <div className="pdf-view-controls">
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

        <div className="subbar-group pdf-scale-controls" data-keep-selection="true" onMouseDown={e => {
          if (!(e.target instanceof HTMLInputElement) && !e.currentTarget.matches(':focus-within')) e.preventDefault();
        }}>
          <button className="icon-btn sm" title={L(locale, '缩小 (Ctrl+-)', 'Zoom out (Ctrl+-)')} disabled={!doc || scale <= 0.25} onClick={() => zoomTo(s => stepZoom(s, -1))}>
            <ZoomOut size={15} strokeWidth={1.8} />
          </button>
          <input className="mono tabular zoom-readout" inputMode="numeric" disabled={!doc}
            aria-label={L(locale, '缩放百分比', 'Zoom percentage')} title={L(locale, '输入缩放比例（25%–6400%）', 'Enter zoom (25%–6400%)')}
            value={zoomDraft ?? Math.round(scale * 100) + '%'}
            onMouseDown={e => {
              if (e.button === 0 && document.activeElement !== e.currentTarget) {
                e.preventDefault();
                e.currentTarget.focus();
                e.currentTarget.select();
              }
            }}
            onFocus={e => e.currentTarget.select()}
            onChange={e => setZoomDraft(e.target.value)}
            onBlur={e => {
              const value = e.currentTarget.value.trim().replace(/[%％]$/, '').trim();
              setZoomDraft(null);
              if (/^\d+$/.test(value)) zoomTo(Number(value) / 100);
            }}
            onKeyDown={e => {
              if (e.key !== 'Enter' && e.key !== 'Escape') return;
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') e.currentTarget.value = String(Math.round(scale * 100));
              e.currentTarget.blur();
            }}
          />
          <button className="icon-btn sm" title={L(locale, '放大 (Ctrl++)', 'Zoom in (Ctrl++)')} disabled={!doc || scale >= 64} onClick={() => zoomTo(s => stepZoom(s, 1))}>
            <ZoomIn size={15} strokeWidth={1.8} />
          </button>
        </div>
        <div className="subbar-group pdf-view-tools" data-keep-selection="true" onMouseDown={e => e.preventDefault()}>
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
    </div>

    {(editingNote || selectedDrawing || showStyleBar) && (
      <div data-liquid-glass={sideBySide && showStyleBar ? 'navigation' : 'control'}
        onMouseDown={e => { if ((e.target as HTMLElement).closest("button")) e.preventDefault(); }}
        className={`pdf-annot-bar${showStyleBar ? '' : ' floating'}`} role="toolbar" aria-label={L(locale, '标注属性', 'Annotation style')}>
        <div className="annot-colors">
          {(stylingNote ? ['#20242c', ...DRAW_COLORS] : DRAW_COLORS).map(c => {
            const active = (stylingNote ? activeNoteStyle.textColor : selectedDrawing?.color ?? drawColor) === c;
            const colorName = DRAW_COLOR_NAMES[c] ? L(locale, DRAW_COLOR_NAMES[c]![0], DRAW_COLOR_NAMES[c]![1]) : c;
            return (
              <button
                key={c}
                type="button"
                className="glass-swatch"
                style={{ '--dot': c, '--ring': c + '55' } as CSSProperties}
                aria-label={colorName}
                aria-pressed={active}
                title={colorName}
                onClick={() => {
                  if (stylingNote) return changeNoteStyle({ textColor: c });
                  setDrawColor(c);
                  if (selectedDrawingId) updateDrawing(selectedDrawingId, { color: c });
                }}
              />
            );
          })}
        </div>
        {stylingNote && <NoteControls locale={locale} value={activeNoteStyle} change={changeNoteStyle} />}
        {!stylingNote && ['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw'].includes(selectedDrawing?.kind ?? tool) && (
          <div className="annot-widths">
            {STROKE_WIDTHS.map(w => (
              <button
                key={w}
                type="button"
                className={`annot-width-btn${activeWidth === w ? ' active' : ''}`}
                onClick={() => { setStrokeWidth(w); if (selectedDrawing) updateDrawing(selectedDrawing.id, { strokeWidth: w }); }}
                title={L(locale, `线宽 ${w}`, `Stroke ${w}`)}
                aria-label={L(locale, `线宽 ${w}`, `Stroke ${w}`)}
                aria-pressed={activeWidth === w}
              >
                <span style={{ height: Math.max(2, Math.round(w * 1.4)) }} />
              </button>
            ))}
          </div>
        )}
        {selectedDrawingId && (
          <button type="button" className="icon-btn sm danger" onClick={() => deleteDrawing(selectedDrawingId)}
            title={L(locale, '删除标注 (Delete)', 'Delete annotation (Del)')} aria-label={L(locale, '删除标注', 'Delete annotation')}>
            <Trash2 size={14} />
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
          <div data-liquid-glass="popover" className="find-bar">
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

        {indexError
          ? <button type="button" data-liquid-glass="chip" className="indexing-badge" title={indexError} onClick={() => setRetryIndex(value => value + 1)}>
              {L(locale, '索引中断 · 重试', 'Indexing interrupted · Retry')}
            </button>
          : indexing
            ? <div data-liquid-glass="chip" className="indexing-badge" role="status">{L(locale, '正在索引', 'Indexing')} <span className="mono tabular">{index?.indexedPages ?? 0} / {numPages}</span></div>
            : index && !index.textPages && index.indexedPages === index.totalPages
              ? <div data-liquid-glass="chip" className="indexing-badge" role="status">{L(locale, '无可检索文字，可截图提问', 'No searchable text · Ask with a screenshot')}</div>
              : null}

        <div
          ref={scrollerRef}
          className={`pdf-pages${panActive ? ' pan-mode' : ''}${isPanning ? ' panning' : ''}`}
          onScroll={handleScroll}
          onPointerDown={beginPan}
          onMouseDownCapture={event => { if (panOriginRef.current) event.preventDefault(); }}
          onPointerMove={movePan}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onPointerLeave={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) endPan(event); }}
        >
          {loading && <div className="empty-pad muted">{L(locale, '正在打开 PDF 文档…', 'Opening PDF document…')}</div>}
          {doc && Array.from({ length: numPages }, (_, i) => {
            const pageNum = i + 1;
            return <PdfPageView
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
              noteStyle={noteStyle} noteFormatting={noteFormatting}
              noteDraft={editingNote?.page === pageNum ? editingNote : null} setNoteDraft={setEditingNote}
              strokeWidth={strokeWidth}
              selectedDrawingId={selectedDrawingId}
              onSelectDrawing={setSelectedDrawingId}
              onDeleteDrawing={deleteDrawing}
              onUpdateDrawing={updateDrawing}
              didPanRef={didPanRef}
              scrollerRef={scrollerRef}
              token={token}
              annotations={byPage.get(pageNum) ?? EMPTY_ANNOTATIONS}
              drawings={drawingsByPage.get(pageNum) ?? EMPTY_DRAWINGS}
              onAddDrawings={addDrawings}
              activeAnnotationId={activeAnnotationId}
              draftRects={draftSelection?.mode === 'create' && draftSelection.page === pageNum ? draftSelection.rects : undefined}
              snapshot={!!draftSelection?.resolveImage && draftSelection.page === pageNum}
              citeHighlight={activeCite?.page === pageNum ? activeCite : null}
              isSearchHit={matchSet.has(pageNum)}
              linkTarget={linkTarget?.page === pageNum ? linkTarget : undefined}
              onLink={followLink}
              registerRef={registerPage}
              observeVisibility={observePageVisibility}
              onShapeStarted={handleShapeStarted}
              onSelect={handlePageSelect}
              onOpenAnnotation={onOpenAnnotation}
              onNotice={onNotice}
              onError={onError}
            />;
          })}
        </div>
        {autoScroll && (
          <div ref={autoScrollRegionRef} className="pdf-autoscroll-region" aria-hidden="true">
            <span className="pdf-autoscroll-origin" style={{ left: autoScroll.x, top: autoScroll.y }}>
              <ChevronUp size={10} strokeWidth={2.2} />
              <span className="scroll-axis-point" />
              <ChevronDown size={10} strokeWidth={2.2} />
            </span>
          </div>
        )}
      </div>
    </div>
  </div>;
});

type PdfViewport = ReturnType<PDFPageProxy['getViewport']>;

function renderPdfRegion(page: PDFPageProxy, viewport: PdfViewport, rect: PdfRect) {
  const w = rect.w * viewport.width, h = rect.h * viewport.height;
  const dpr = Math.min(Math.max(2, window.devicePixelRatio), 4096 / Math.max(1, w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(4096, Math.max(1, Math.ceil(w * dpr)));
  canvas.height = Math.min(4096, Math.max(1, Math.ceil(h * dpr)));
  const sx = canvas.width / w, sy = canvas.height / h;
  const task = page.render({ canvas, viewport,
    transform: [sx, 0, 0, sy, -rect.x * viewport.width * sx, -rect.y * viewport.height * sy] });
  return { canvas, task };
}


const PdfPageView = memo(function PdfPageView({
  locale, doc, pageNum, scale, rotation: viewRotation, estWidth, estHeight, tool, textArmed, drawColor, strokeWidth, noteStyle, noteFormatting, noteDraft, setNoteDraft,
  selectedDrawingId, onSelectDrawing, onDeleteDrawing, onUpdateDrawing, didPanRef, scrollerRef, token,
  annotations, drawings, onAddDrawings, activeAnnotationId, draftRects, snapshot, citeHighlight, isSearchHit, registerRef, observeVisibility, linkTarget, onLink, onSelect, onOpenAnnotation, onShapeStarted, onNotice, onError,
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
  noteStyle: NoteStyle; noteFormatting: NoteFormatting;
  noteDraft: PageDrawing | null; setNoteDraft: (value: PageDrawing | null) => void;
  strokeWidth: number;
  selectedDrawingId: string | null;
  onSelectDrawing: (id: string | null) => void;
  onDeleteDrawing: (id: string) => void;
  onUpdateDrawing: (id: string, patch: Pick<PageDrawing, 'pos' | 'rect' | 'text'> & NoteStyle) => void;
  didPanRef: { current: boolean };
  scrollerRef: { current: HTMLDivElement | null };
  token: string;
  annotations: Annotation[];
  drawings: PageDrawing[];
  onAddDrawings: (items: PageDrawing[]) => void;
  activeAnnotationId?: string;
  draftRects?: PdfRect[];
  snapshot?: boolean;
  citeHighlight?: { page: number; rects?: PdfRect[]; text?: string; seq: number } | null;
  isSearchHit: boolean;
  linkTarget?: { x: number; y: number; seq: number };
  onLink: (link: PdfLink) => void;
  registerRef: (page: number, el: HTMLDivElement | null) => void;
  observeVisibility: (el: HTMLElement, onChange: (visible: boolean) => void) => () => void;
  onOpenAnnotation: (id: string) => void;
  onShapeStarted: (id: string, rect: FloatingToolbarState['rect']) => void;
  onSelect: (state: FloatingToolbarState | null, draft: DraftSelection | null) => void;
  onNotice?: (message: string) => void;
  onError: (message: string) => void;
}) {
  const markerPrefix = useId().replace(/:/g, '');
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tileCanvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const selectionRef = useRef<ReturnType<typeof selectionLayer> | null>(null);
  const lastPreview = useRef<{ page: PDFPageProxy; rotation: number; scale: number } | null>(null);
  const [links, setLinks] = useState<PdfLink[]>([]);
  const linkPress = useRef<{ x: number; y: number } | null>(null);
  const followedSeq = useRef(0);
  const scrolledCiteSeqRef = useRef(0);
  const erasingRef = useRef(false);
  const [pdfPage, setPdfPage] = useState<PDFPageProxy | null>(null);
  useLayoutEffect(() => {
    if (!pdfPage) return;
    displayedPages.add(pdfPage);
    return () => { displayedPages.delete(pdfPage); };
  }, [pdfPage]);
  // Keep the measured page box even when offscreen rendering resources are released.
  const [baseViewport, setBaseViewport] = useState<ReturnType<PDFPageProxy['getViewport']>>();
  const [visible, setVisible] = useState(false);
  const [textLayerSeq, setTextLayerSeq] = useState(0);
  const [matchedCiteRects, setMatchedCiteRects] = useState<PdfRect[]>([]);
  const [drag, setDrag] = useState<{ kind: 'area' | 'rect' | 'ellipse' | 'arrow' | 'note'; x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [liveStroke, setLiveStroke] = useState<Array<{ x: number; y: number }> | null>(null);

  const rotation = ((baseViewport?.rotation ?? 0) + viewRotation) % 360;
  const unit = useMemo(() => baseViewport?.clone({ rotation }), [baseViewport, rotation]);
  const viewport = useMemo(() => unit?.clone({ scale }), [unit, scale]);
  const width = viewport ? Math.round(viewport.width) : estWidth;
  const height = viewport ? Math.round(viewport.height) : estHeight;
  const { tiled, previewScale } = pdfRasterPlan(Math.max(unit?.width ?? 0, unit?.height ?? 0), scale, window.devicePixelRatio);

  const renderError = useCallback((error: unknown) => {
    if (error instanceof Error && error.name !== 'RenderingCancelledException') {
      onError(L(locale, '第 ' + pageNum + ' 页渲染失败', 'Failed to render page ' + pageNum) + ' · ' + error.message);
    }
  }, [locale, onError, pageNum]);

  useEffect(() => {
    const el = wrapRef.current;
    registerRef(pageNum, el);
    if (!el) return;
    const unobserve = observeVisibility(el, setVisible);
    return () => { unobserve(); registerRef(pageNum, null); };
  }, [registerRef, observeVisibility, pageNum]);

  useEffect(() => {
    if (!visible || pdfPage) return;
    let active = true;
    doc.getPage(pageNum).then(page => {
      if (!active) return;
      setBaseViewport(page.getViewport({ scale: 1 }));
      setPdfPage(page);
    })
      .catch(error => { if (active) renderError(error); });
    return () => { active = false; };
  }, [doc, pageNum, visible, pdfPage, renderError]);

  useEffect(() => {
    if (!pdfPage) return;
    let active = true;
    pageLinks(pdfPage).then(items => { if (active) setLinks(items); })
      .catch(() => { if (active) setLinks([]); });
    return () => { active = false; };
  }, [pdfPage]);

  useLayoutEffect(() => {
    if (!linkTarget || !pdfPage || followedSeq.current === linkTarget.seq) return;
    const scroller = scrollerRef.current;
    const box = wrapRef.current?.getBoundingClientRect();
    if (!scroller || !box) return;
    followedSeq.current = linkTarget.seq;
    const view = scroller.getBoundingClientRect();
    const point = rotatePdfPoint(linkTarget, rotation);
    const left = box.left + box.width * point.x - view.left;
    const top = box.top + box.height * point.y - view.top;
    scroller.scrollTop += top - 16 - (parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0);
    if (left < 0 || left > scroller.clientWidth - 20) scroller.scrollLeft += left - 16;
  }, [linkTarget, pdfPage, rotation, scrollerRef]);

  // PDF.js positions text with --total-scale-factor. Keep the same DOM ranges across zoom steps.
  useEffect(() => {
    const host = textLayerRef.current;
    if (!pdfPage || !unit || !host) return;
    const controller = new AbortController();
    const layer = selectionLayer(pdfPage, host, controller.signal);
    selectionRef.current = layer;
    const builder = new TextLayerBuilder({ pdfPage: layer.proxy, abortSignal: controller.signal });
    host.replaceChildren(builder.div);
    builder.render({ viewport: unit, images: null as never }).then(() => {
      if (!controller.signal.aborted) setTextLayerSeq(n => n + 1);
    }).catch(error => { if (!controller.signal.aborted) renderError(error); });
    return () => { selectionRef.current = null; controller.abort(); builder.cancel(); };
  }, [pdfPage, unit, renderError]);

  // Keep page dimensions stable when dropping the raster, links and selection DOM.
  const pinned = !!(citeHighlight || noteDraft || drag || liveStroke || draftRects);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (visible || pinned || !pdfPage || !canvas) return;
    return retirePage(canvas.width * canvas.height * 4, () => {
      canvas.width = canvas.height = 0;
      lastPreview.current = null;
      setLinks([]);
      setPdfPage(null);
      pdfPage.cleanup();
    });
  }, [visible, pinned, pdfPage]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!visible || !canvas || !pdfPage || !unit) return;
    const hideTileIfReady = () => {
      const tile = tileCanvasRef.current;
      if (!tiled && tile) {
        tile.style.display = 'none';
        if (tile.width || tile.height) tile.width = tile.height = 0;
      }
    };
    const previous = lastPreview.current;
    if (previous?.page === pdfPage && previous.rotation === rotation && previous.scale === previewScale) {
      hideTileIfReady();
      return;
    }
    let cancelled = false;
    let task: ReturnType<PDFPageProxy['render']> | undefined;
    const timer = window.setTimeout(async () => {
      const buffer = document.createElement('canvas');
      try {
        const preview = unit.clone({ scale: previewScale });
        buffer.width = Math.max(1, Math.round(preview.width));
        buffer.height = Math.max(1, Math.round(preview.height));
        task = pdfPage.render({ canvas: buffer, viewport: preview });
        await task.promise;
        if (cancelled) return;
        canvas.width = buffer.width;
        canvas.height = buffer.height;
        canvas.getContext('2d')?.drawImage(buffer, 0, 0);
        lastPreview.current = { page: pdfPage, rotation, scale: previewScale };
        hideTileIfReady();
      } catch (error) { if (!cancelled) renderError(error); }
      finally { buffer.width = buffer.height = 0; }
    }, previous ? 65 : 0);
    return () => { cancelled = true; clearTimeout(timer); task?.cancel(); };
  }, [pdfPage, unit, rotation, visible, tiled, previewScale, renderError]);

  useEffect(() => {
    const tile = tileCanvasRef.current, wrap = wrapRef.current, scroller = scrollerRef.current;
    if (!tile || !wrap || !scroller || !pdfPage || !viewport) return;
    if (!visible) {
      tile.style.display = 'none';
      if (tile.width || tile.height) tile.width = tile.height = 0;
      return;
    }
    if (!tiled) return;
    let cancelled = false;
    let task: ReturnType<PDFPageProxy['render']> | undefined;
    let coverage: { left: number; top: number; right: number; bottom: number } | undefined;
    let timer: number | undefined;
    const paint = async () => {
      timer = undefined;
      const view = scroller.getBoundingClientRect(), box = wrap.getBoundingClientRect();
      const left = Math.max(0, view.left - box.left), top = Math.max(0, view.top - box.top);
      const right = Math.min(box.width, view.left + scroller.clientWidth - box.left);
      const bottom = Math.min(box.height, view.top + scroller.clientHeight - box.top);
      if (right - left < 1 || bottom - top < 1) return;
      if (coverage && left >= coverage.left && top >= coverage.top && right <= coverage.right && bottom <= coverage.bottom) return;
      task?.cancel();
      const pad = 180;
      const bounds = { left: Math.max(0, left - pad), top: Math.max(0, top - pad),
        right: Math.min(box.width, right + pad), bottom: Math.min(box.height, bottom + pad) };
      coverage = bounds;
      const rect = { x: bounds.left / box.width, y: bounds.top / box.height,
        w: (bounds.right - bounds.left) / box.width, h: (bounds.bottom - bounds.top) / box.height };
      let buffer: HTMLCanvasElement | undefined;
      try {
        const region = renderPdfRegion(pdfPage, viewport, rect);
        buffer = region.canvas;
        task = region.task;
        await task.promise;
        if (cancelled || task !== region.task) return;
        tile.width = region.canvas.width;
        tile.height = region.canvas.height;
        tile.getContext('2d')?.drawImage(region.canvas, 0, 0);
        Object.assign(tile.style, pdfRectStyle(rect), { display: 'block' });
      } catch (error) {
        if (!cancelled && coverage === bounds) { coverage = undefined; renderError(error); }
      } finally {
        if (buffer) buffer.width = buffer.height = 0;
      }
    };
    const schedule = () => { timer ??= window.setTimeout(paint, 45); };
    schedule();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      task?.cancel();
      scroller.removeEventListener('scroll', schedule);
      observer.disconnect();
    };
  }, [pdfPage, viewport, visible, tiled, scrollerRef, renderError]);

  function linkAt(box: DOMRect, clientX: number, clientY: number) {
    const { x, y } = rotatePdfPoint({ x: (clientX - box.left) / box.width, y: (clientY - box.top) / box.height }, -rotation);
    return links.find(({ rect: r }) => x >= r.x && y >= r.y && x <= r.x + r.w && y <= r.y + r.h);
  }

  function handleMouseUp(event: React.MouseEvent<HTMLDivElement>) {
    if (noteDraft || !wrapRef.current || didPanRef.current || event.button !== 0 || !['pan', 'text', 'underline', 'strike'].includes(tool) || event.altKey) return;
    const sel = window.getSelection();
    const allowTextSelect = tool === 'text' || tool === 'pan' || tool === 'underline' || tool === 'strike';
    const range = allowTextSelect && sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    if (!range) {
      const box = wrapRef.current.getBoundingClientRect();
      const press = linkPress.current;
      linkPress.current = null;
      if (selectAt(box, event.clientX, event.clientY)) return;
      if ((tool === 'text' || tool === 'pan') && press && Math.hypot(event.clientX - press.x, event.clientY - press.y) < 4) {
        const link = linkAt(box, event.clientX, event.clientY);
        if (link && link === linkAt(box, press.x, press.y)) onLink(link);
      }
      return;
    }

    if (!textLayerRef.current || !textLayerRef.current.contains(range.startContainer) || !textLayerRef.current.contains(range.endContainer)) {
      return;
    }
    const raw = range.toString();
    if (raw.length > MAX_QUOTE_CHARS * 2) { onSelect(null, null); return; }
    const exact = selectionRef.current?.selected(range) ?? raw.replace(/\s+/g, ' ').trim();
    if (!exact || exact.length > MAX_QUOTE_CHARS) { onSelect(null, null); return; }

    const box = wrapRef.current.getBoundingClientRect();
    const extracted = extractContinuousRects(range, textLayerRef.current, box, rotation);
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
      start: Math.max(0, pageText.indexOf(raw)),
      pageHash: anchorPageHash(`pdf-${pageNum}-${pageText.length}`),
      page: pageNum,
      rects: extracted.rects,
    };
    onSelect(
      { mode: 'create', rect: extracted.bounds, anchor },
      { page: pageNum, rects: extracted.rects, mode: 'create', anchor },
    );
  }

  function drawingAt(screenX: number, screenY: number, tolerance?: number) {
    const point = rotatePdfPoint({ x: screenX, y: screenY }, -rotation);
    return drawings.findLast(d => d.kind !== 'note' && hitTestDrawing(d, point.x, point.y, tolerance));
  }

  function selectAt(box: DOMRect, x: number, y: number, open = false) {
    const screenX = (x - box.left) / box.width, screenY = (y - box.top) / box.height;
    const point = rotatePdfPoint({ x: screenX, y: screenY }, -rotation);
    const dx = 3 / (rotation % 180 ? box.height : box.width);
    const dy = 3 / (rotation % 180 ? box.width : box.height);
    const hit = annotations.findLast(a => a.anchor.rects?.some(r => {
      if (a.anchor.shape?.kind === 'ellipse') {
        return Math.hypot((point.x - r.x - r.w / 2) / (r.w / 2 + dx),
          (point.y - r.y - r.h / 2) / (r.h / 2 + dy)) <= 1;
      }
      return point.x >= r.x - dx && point.x <= r.x + r.w + dx
        && point.y >= r.y - dy && point.y <= r.y + r.h + dy;
    }));
    if (hit?.anchor.rects) {
      if (open) { onOpenAnnotation(hit.id); return true; }
      onSelectDrawing(null);
      onSelect({ mode: 'edit', rect: normToScreenRect(box, hit.anchor.rects, rotation), annotation: hit },
        { page: pageNum, rects: hit.anchor.rects, mode: 'edit', annotation: hit });
    } else if (!open) {
      onSelectDrawing(drawingAt(screenX, screenY)?.id ?? null);
      onSelect(null, null);
    }
    return !!hit;
  }

  function eraseAt(event: ReactPointerEvent<HTMLDivElement>, nx: number, ny: number) {
    const tag = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-pdf-note]');
    const id = tag && wrapRef.current?.contains(tag) ? tag.dataset.pdfNote : drawingAt(nx, ny, 0.018)?.id;
    if (id) onDeleteDrawing(id);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (!wrapRef.current || event.button !== 0 || !event.isPrimary) return;
    linkPress.current = !event.altKey ? { x: event.clientX, y: event.clientY } : null;
    if (noteDraft) return;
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
      eraseAt(event, nx, ny);
      return;
    }

    if (tool === 'note' && !event.altKey) {
      if (selectAt(box, event.clientX, event.clientY)) return;
      event.preventDefault();
      event.stopPropagation();
      onSelectDrawing(null);
      event.currentTarget.setPointerCapture(event.pointerId);
      setDrag({ kind: 'note', x0: x, y0: y, x1: x, y1: y });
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
    if ((!erasingRef.current || tool !== 'eraser') && !liveStroke && !drag) return;
    if (!wrapRef.current) return;
    const box = wrapRef.current.getBoundingClientRect();
    if (erasingRef.current && tool === 'eraser') {
      const nx = Math.max(0, Math.min(1, (event.clientX - box.left) / box.width));
      const ny = Math.max(0, Math.min(1, (event.clientY - box.top) / box.height));
      eraseAt(event, nx, ny);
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
        onAddDrawings([{ id: crypto.randomUUID(), page: pageNum, kind: 'draw', color: drawColor, strokeWidth, points: rotation ? stroke.map(p => rotatePdfPoint(p, -rotation)) : stroke }]);
      }
      return;
    }
    if (!drag || !wrapRef.current || !pdfPage || !viewport) return;
    const box = wrapRef.current.getBoundingClientRect();
    const rawDrag = { ...drag, x1: Math.max(0, Math.min(box.width, event.clientX - box.left)),
      y1: Math.max(0, Math.min(box.height, event.clientY - box.top)) };
    const left = Math.min(drag.x0, rawDrag.x1), top = Math.min(drag.y0, rawDrag.y1);
    const widthPx = Math.abs(rawDrag.x1 - drag.x0), heightPx = Math.abs(rawDrag.y1 - drag.y0);
    setDrag(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (drag.kind === 'note') {
      const w = Math.min(box.width, widthPx < 5 ? 200 : Math.max(54, widthPx));
      const h = Math.min(box.height, heightPx < 5 ? 52 : Math.max(30, heightPx));
      const rect = rotatePdfRect({ x: Math.min(left, box.width - w) / box.width,
        y: Math.min(top, box.height - h) / box.height, w: w / box.width, h: h / box.height }, -rotation);
      setNoteDraft({ id: crypto.randomUUID(), page: pageNum, kind: 'note', rect, pos: { x: rect.x, y: rect.y },
        text: '', color: noteStyle.textColor ?? drawColor, ...noteStyle });
      return;
    }
    if (widthPx < 5 && heightPx < 5) {
      selectAt(box, event.clientX, event.clientY);
      return;
    }
    if (drag.kind === 'arrow') {
      if (Math.hypot(rawDrag.x1 - rawDrag.x0, rawDrag.y1 - rawDrag.y0) < 10) return;
      const from = rotatePdfPoint({ x: rawDrag.x0 / box.width, y: rawDrag.y0 / box.height }, -rotation);
      const to = rotatePdfPoint({ x: rawDrag.x1 / box.width, y: rawDrag.y1 / box.height }, -rotation);
      onAddDrawings([{
        id: crypto.randomUUID(),
        page: pageNum,
        kind: 'arrow',
        color: drawColor,
        strokeWidth,
        line: { x0: from.x, y0: from.y, x1: to.x, y1: to.y },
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
    const pageRect = rotatePdfRect(norm, -rotation);
    const shape: PageDrawing | undefined = drag.kind === 'rect' || drag.kind === 'ellipse' ? { id: crypto.randomUUID(), page: pageNum,
      kind: drag.kind, color: drawColor, strokeWidth, rect: pageRect } : undefined;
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
      const { canvas: crop, task } = renderPdfRegion(pdfPage, viewport, norm);
      const png = task.promise.then(() => new Promise<Blob>((resolve, reject) => crop.toBlob(blob =>
        blob ? resolve(blob) : reject(new Error(L(locale, '无法读取框选区域', 'Could not read the selected region'))), 'image/png')))
        .finally(() => { crop.width = crop.height = 0; });
      const upload = async () => uploadImageAsset(await blobToUploadableDataUrl(await png), token);
      if (shape) {
        shape.imageAsset = await upload();
        onAddDrawings([shape]);
        return;
      }
      const anchor: Anchor = { exact: L(locale, `第 ${pageNum} 页截图`, `Page ${pageNum} snapshot`),
        prefix: '', suffix: '', start: pageNum, page: pageNum, rects: [pageRect],
        pageHash: anchorPageHash(`pdf-area-${pageNum}-${JSON.stringify(pageRect)}`) };
      const resolveImage = async () => ({ ...anchor, imageAsset: await upload() });
      onSelect({ mode: 'create', rect: bounds, anchor, resolveImage },
        { mode: 'create', page: pageNum, rects: [pageRect], anchor, resolveImage });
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
      const page = wrapRef.current, scroller = scrollerRef.current;
      if (pdfPage && page && scroller && scrolledCiteSeqRef.current !== citeHighlight.seq) {
        scrolledCiteSeqRef.current = citeHighlight.seq;
        const rect = normToScreenRect(page.getBoundingClientRect(), [citeHighlight.rects[0]!], rotation);
        const viewport = scroller.getBoundingClientRect();
        const inset = parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
        scroller.scrollBy({ top: (rect.top + rect.bottom - viewport.top - viewport.bottom - inset) / 2,
          left: (rect.left + rect.right - viewport.left - viewport.right) / 2, behavior: 'instant' });
      }
      return;
    }
    if (!citeHighlight.text || !textLayerRef.current || !wrapRef.current) {
      setMatchedCiteRects([]);
      return;
    }
    const range = locateFuzzyTextInRoot(textLayerRef.current, citeHighlight.text);
    if (!range) { setMatchedCiteRects([]); return; }
    const box = wrapRef.current.getBoundingClientRect();
    const extracted = extractContinuousRects(range, textLayerRef.current, box, rotation);
    if (extracted?.rects.length) {
      setMatchedCiteRects(extracted.rects);
      if (scrolledCiteSeqRef.current !== citeHighlight.seq) {
        scrolledCiteSeqRef.current = citeHighlight.seq;
        range.startContainer.parentElement?.scrollIntoView({ behavior: 'instant', block: 'center' });
      }
    } else {
      setMatchedCiteRects([]);
    }
  }, [citeHighlight, textLayerSeq, rotation, pdfPage, scrollerRef]);

  const isAreaCursor = tool === 'area' || tool === 'rect' || tool === 'ellipse' || tool === 'arrow' || tool === 'draw' || tool === 'note';
  function finishNote(value?: string, runs?: PageDrawing['runs']) {
    if (!noteDraft) return;
    setNoteDraft(null);
    if (!value?.trim()) return;
    const saved = { ...noteDraft, text: value, runs };
    if (noteDraft.text) onUpdateDrawing(saved.id, saved);
    else onAddDrawings([saved]);
    onSelectDrawing(saved.id);
  }

  function overlayStyle(rect: PdfRect) {
    return pdfRectStyle(rotatePdfRect(rect, rotation));
  }

  if (!visible && !pdfPage && !pinned) {
    return <div ref={wrapRef} data-pdf-page={pageNum} data-pdf-rotation={rotation}
      className="pdf-page" style={{ width, height }} />;
  }

  return <div
    ref={wrapRef}
    data-pdf-page={pageNum}
    data-pdf-rotation={rotation}
    className={`pdf-page${textArmed ? ' text-armed' : ''}${isAreaCursor ? ' area-mode' : ''}${tool === 'eraser' ? ' eraser-mode' : ''}${isSearchHit ? ' search-hit' : ''}${citeHighlight ? ' cite-hit' : ''}`}
    style={{ width, height, '--total-scale-factor': scale * (baseViewport?.userUnit ?? 1) } as CSSProperties}
    onMouseUp={handleMouseUp}
    onDoubleClick={e => { if (tool !== 'eraser' && !noteDraft) selectAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY, true); }}
    onPointerDown={handlePointerDown}
    onPointerMove={handlePointerMove}
    onPointerUp={e => void handlePointerUp(e)}
    onPointerCancel={() => { setDrag(null); setLiveStroke(null); erasingRef.current = false; }}
  >
    {(tool === 'pan' || tool === 'text') && links.map((link, index) => {
      const label = link.url || link.label || L(locale, '跳转到文内引用', 'Go to referenced passage');
      return <a className="pdf-link" key={index} role="link" tabIndex={0} aria-label={label} title={label}
        href={link.url || '#'} draggable={false} style={overlayStyle(link.rect)}
        onClick={event => { event.preventDefault(); if (event.detail === 0) onLink(link); }} />;
    })}
    <canvas ref={canvasRef} className="pdf-base-canvas" />
    <canvas key={rotation} ref={tileCanvasRef} className="pdf-tile-canvas" style={{ display: 'none' }} />
    {(drawings.length > 0 || liveStroke || (drag && (tool === 'rect' || tool === 'ellipse' || tool === 'arrow'))) && (
      <svg className="pdf-draw-svg" viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          {DRAW_COLORS.map(c => (
            <marker key={c} id={`${markerPrefix}-arrow-${c.slice(1)}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M 0 1 L 10 5 L 0 9 z" fill={c} />
            </marker>
          ))}
        </defs>
        <g transform={rotation ? `rotate(${rotation} 500 500)` : undefined}>{drawings.map(item => {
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
            const markerId = `url(#${markerPrefix}-arrow-${item.color.replace('#', '')})`;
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
          if ((item.kind === 'underline' || item.kind === 'strike') && item.rect) {
            const y = (item.rect.y + item.rect.h * (item.kind === 'underline' ? 1 : 0.52)) * 1000;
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
        })}</g>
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
            markerEnd={`url(#${markerPrefix}-arrow-${drawColor.replace('#', '')})`}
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
    {drawings.map(item => item.kind === 'note' && item.pos && item.text && item.id !== noteDraft?.id && (
      <PdfNoteTag key={item.id} note={item} width={width} height={height} rotation={rotation}
        selected={selectedDrawingId === item.id} erasing={tool === 'eraser'}
        hint={L(locale, '拖动移动，双击编辑', 'Drag to move, double-click to edit')}
        onSelect={() => { onSelect(null, null); onSelectDrawing(item.id); }}
        onMove={rect => onUpdateDrawing(item.id, { rect, pos: { x:rect.x, y:rect.y } })}
        onEdit={() => {
          onSelect(null, null);
          onSelectDrawing(null);
          setNoteDraft(item);
        }} />
    ))}
    {noteDraft && <PdfNoteTag key={'edit-' + noteDraft.id} note={noteDraft} width={width} height={height} rotation={rotation}
      selected editing formatting={noteFormatting} erasing={false} hint={L(locale, '编辑文字批注', 'Edit text note')}
      onMove={rect => setNoteDraft({ ...noteDraft, rect, pos: { x:rect.x, y:rect.y } })}
      onSelect={() => {}} onEdit={() => {}} finish={finishNote} />}
    <div className="pdf-overlay" aria-hidden="true">
      {annotations.filter(ann => !ann.anchor.shape).map(ann => (ann.anchor.rects ?? []).map((rect, idx) => (
        <div
          key={`${ann.id}-${idx}`}
          className={`pdf-mark mark-${ann.color || 'amber'}${ann.anchor.imageAsset ? ' is-area' : ''}${activeAnnotationId === ann.id ? ' active' : ''}`}
          style={overlayStyle(rect)}
        />
      )))}
      {citeHighlight && matchedCiteRects.map((rect, idx) => (
        <div
          key={`cite-${citeHighlight.seq}-${idx}`}
          className="pdf-cite-mark"
          style={overlayStyle(rect)}
        />
      ))}
      {draftRects?.map((rect, idx) => (
        <div
          key={`draft-${idx}`}
          className={snapshot ? 'pdf-snapshot-outline' : 'pdf-draft-mark'}
          style={overlayStyle(rect)}
        />
      ))}
      {drag && (drag.kind === 'note' || drag.kind === 'area' || drag.kind === 'rect') && <div className="pdf-drag-box" style={{
        left: Math.min(drag.x0, drag.x1),
        top: Math.min(drag.y0, drag.y1),
        width: Math.abs(drag.x1 - drag.x0),
        height: Math.abs(drag.y1 - drag.y0),
      }} />}
    </div>
    <div ref={textLayerRef} className="textLayerHost" />
    <span className="pdf-page-num mono tabular">{pageNum}</span>
  </div>;
});
