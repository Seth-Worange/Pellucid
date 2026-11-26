import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Crop, ListTree,
  Maximize2, Minimize2, MousePointer2, RotateCw, Search, X, ZoomIn, ZoomOut,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { TextLayerBuilder } from 'pdfjs-dist/web/pdf_viewer.mjs';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { MAX_ARCHIVE_CHARS, MAX_QUOTE_CHARS } from '../../../shared/protocol.ts';
import type { Annotation, PdfRect } from '../../../shared/protocol.ts';
import type { FloatingToolbarState } from './FloatingToolbar.tsx';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const assetUrlCache = new Map<string, string>();

export function AssetImage({ asset, token, alt = 'PDF 区域截图', onLoad }: {
  asset: string; token: string; alt?: string; onLoad?: () => void;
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
  if (failed || !src) return <div className="asset-placeholder muted">{failed ? '截图加载失败，请重新预览' : '加载截图中…'}</div>;
  return <img className="asset-thumb" src={src} alt={alt} onLoad={onLoad} onError={() => setFailed(true)} />;
}

function quickHash(text: string) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
}

// Migrated from react-pdf-highlighter's optimizeClientRects:
// 1) Collect rects only from leaf Text nodes in the Range (no duplicate parent-span or <br> slivers)
// 2) Merge adjacent same-line rects into one continuous bar while preserving multi-column gutters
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
    // Allow normal word spacing to bridge, but stop before two-column gutters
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

interface OutlineItem {
  title: string;
  page: number;
  level: number;
}

interface PdfViewerProps {
  sourceId: string;
  token: string;
  annotations: Annotation[];
  needsIndex: boolean;
  activeAnnotationId?: string;
  locateTarget?: { page: number; seq: number };
  onToolbar: (state: FloatingToolbarState | null) => void;
  onIndexed: (markdown: string) => Promise<void>;
  onError: (message: string) => void;
}

export function PdfViewer({
  sourceId, token, annotations, needsIndex, activeAnnotationId, locateTarget, onToolbar, onIndexed, onError,
}: PdfViewerProps) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({ width: 612, height: 792 });
  const [scale, setScale] = useState(1.2);
  const [rotation, setRotation] = useState(0);
  const [tool, setTool] = useState<'text' | 'area'>('text');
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
  const indexedRef = useRef(false);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const restoredPageRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;
    setLoading(true);
    setDoc(null);
    setOutline([]);
    setPageTexts([]);
    indexedRef.current = false;
    restoredPageRef.current = false;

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
      .then(async pdf => {
        if (!pdf || cancelled) return;
        const firstPage = await pdf.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        if (cancelled) return;
        setBaseSize({ width: vp.width, height: vp.height });
        setDoc(pdf);
        setNumPages(pdf.numPages);
        setLoading(false);

        // Auto fit width nicely inside center pane
        const avail = scrollerRef.current ? scrollerRef.current.clientWidth - 48 : 820;
        if (avail > 240 && vp.width > 0) {
          setScale(Math.max(0.8, Math.min(1.65, +(avail / vp.width).toFixed(2))));
        }

        // Load real PDF outline/bookmarks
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
                flat.push({ title: item.title.trim() || '未命名章节', page, level });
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
          onError(err instanceof Error ? err.message : 'PDF 加载失败');
        }
      });

    return () => {
      cancelled = true;
      void loadingTask?.destroy();
    };
  }, [onError, sourceId, token]);

  // Extract full text once in background (for FTS5 indexing AND instant Ctrl+F in-doc search)
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    const shouldIndexHub = needsIndex && !indexedRef.current;
    if (shouldIndexHub) {
      indexedRef.current = true;
      setIndexing(true);
    }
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
          }
        }
      } catch {
        // ponytail: scanned image PDFs have no embedded text; fail silently
      } finally {
        if (!cancelled && shouldIndexHub) setIndexing(false);
      }
    })();
    return () => { cancelled = true; };
  }, [doc, needsIndex, onIndexed]);

  const jumpToPage = useCallback((target: number, smooth = true) => {
    const clamped = Math.max(1, Math.min(numPages || 1, target));
    setCurrentPage(clamped);
    setPageInput(String(clamped));
    pageRefs.current.get(clamped)?.scrollIntoView({ behavior: smooth ? 'smooth' : 'instant', block: 'start' });
  }, [numPages]);

  // Restore last read page once after pages mount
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
    jumpToPage(locateTarget.page, true);
  }, [jumpToPage, locateTarget]);

  const fitWidth = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    setScale(Math.max(0.5, Math.min(3, +((el.clientWidth - 48) / w).toFixed(2))));
  }, [baseSize.height, baseSize.width, rotation]);

  const fitPage = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const w = rotation % 180 === 0 ? baseSize.width : baseSize.height;
    const h = rotation % 180 === 0 ? baseSize.height : baseSize.width;
    const next = Math.min((el.clientWidth - 48) / w, (el.clientHeight - 40) / h);
    setScale(Math.max(0.5, Math.min(3, +next.toFixed(2))));
  }, [baseSize.height, baseSize.width, rotation]);

  // Reader keyboard shortcuts: Ctrl+F, Ctrl+=, Ctrl+-, Ctrl+0
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowFind(true);
        requestAnimationFrame(() => findInputRef.current?.focus());
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        setScale(s => Math.min(3, +(s + 0.15).toFixed(2)));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        e.preventDefault();
        setScale(s => Math.max(0.5, +(s - 0.15).toFixed(2)));
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        e.preventDefault();
        fitWidth();
      } else if (e.key === 'Escape' && showFind) {
        setShowFind(false);
        setFindQuery('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fitWidth, showFind]);

  // Track current visible page on scroll
  const handleScroll = useCallback(() => {
    onToolbar(null);
    const scroller = scrollerRef.current;
    if (!scroller || !numPages) return;
    const mid = scroller.getBoundingClientRect().top + scroller.clientHeight * 0.35;
    let best = currentPage;
    let bestDist = Infinity;
    for (const [p, el] of pageRefs.current) {
      const r = el.getBoundingClientRect();
      const dist = Math.abs((r.top + r.bottom) / 2 - mid);
      if (dist < bestDist) { bestDist = dist; best = p; }
    }
    if (best !== currentPage) {
      setCurrentPage(best);
      setPageInput(String(best));
      localStorage.setItem(`pellucid-pdf-page:${sourceId}`, String(best));
    }
  }, [currentPage, numPages, onToolbar, sourceId]);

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

  const estWidth = Math.round((rotation % 180 === 0 ? baseSize.width : baseSize.height) * scale);
  const estHeight = Math.round((rotation % 180 === 0 ? baseSize.height : baseSize.width) * scale);

  return <div className="pdf-shell">
    <div className="reader-subbar">
      <div className="subbar-group">
        {outline.length > 0 && (
          <button className="tool-btn" aria-pressed={showOutline} title="PDF 目录" onClick={() => setShowOutline(v => !v)}>
            <ListTree size={14} strokeWidth={1.8} /> 目录
          </button>
        )}
        <div className="seg-group" role="group" aria-label="选择工具">
          <button className="seg-btn" aria-pressed={tool === 'text'} title="划词高亮与批注"
            onClick={() => { setTool('text'); onToolbar(null); }}>
            <MousePointer2 size={13} strokeWidth={1.8} /> 划词
          </button>
          <button className="seg-btn" aria-pressed={tool === 'area'} title="框选区域截图（也可按住 Alt 拖选）"
            onClick={() => { setTool('area'); onToolbar(null); }}>
            <Crop size={13} strokeWidth={1.8} /> 框选截图
          </button>
        </div>
      </div>

      <div className="subbar-group page-nav">
        <button className="icon-btn sm" disabled={currentPage <= 1} title="上一页" onClick={() => jumpToPage(currentPage - 1)}>
          <ChevronLeft size={15} strokeWidth={1.8} />
        </button>
        <form className="page-jump" onSubmit={e => { e.preventDefault(); const n = Number(pageInput); if (n) jumpToPage(n); }}>
          <input
            aria-label="当前页码"
            className="page-input mono tabular"
            value={pageInput}
            onChange={e => setPageInput(e.target.value.replace(/[^\d]/g, ''))}
            onBlur={() => setPageInput(String(currentPage))}
          />
          <span className="mono muted tabular">/ {numPages || '–'}</span>
        </form>
        <button className="icon-btn sm" disabled={!numPages || currentPage >= numPages} title="下一页" onClick={() => jumpToPage(currentPage + 1)}>
          <ChevronRight size={15} strokeWidth={1.8} />
        </button>
      </div>

      <div className="subbar-group">
        <button className="icon-btn sm" title="缩小 (Ctrl+-)" onClick={() => setScale(s => Math.max(0.5, +(s - 0.15).toFixed(2)))}>
          <ZoomOut size={15} strokeWidth={1.8} />
        </button>
        <button className="tool-btn mono tabular zoom-readout" title="重置为 100%" onClick={() => setScale(1)}>
          {Math.round(scale * 100)}%
        </button>
        <button className="icon-btn sm" title="放大 (Ctrl++)" onClick={() => setScale(s => Math.min(3, +(s + 0.15).toFixed(2)))}>
          <ZoomIn size={15} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title="适应宽度 (Ctrl+0)" onClick={fitWidth}>
          <Maximize2 size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title="适应整页" onClick={fitPage}>
          <Minimize2 size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" title="旋转 90°" onClick={() => setRotation(r => (r + 90) % 360)}>
          <RotateCw size={14} strokeWidth={1.8} />
        </button>
        <button className="icon-btn sm" aria-pressed={showFind} title="文档内搜索 (Ctrl+F)"
          onClick={() => { setShowFind(v => !v); requestAnimationFrame(() => findInputRef.current?.focus()); }}>
          <Search size={14} strokeWidth={1.8} />
        </button>
      </div>
    </div>

    <div className="pdf-body">
      {showOutline && outline.length > 0 && (
        <nav className="outline-drawer" aria-label="PDF 目录">
          <div className="drawer-label">文档目录</div>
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
              placeholder="在 PDF 中查找…"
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
              {findQuery.trim() ? (matches.length ? `${matchIndex + 1}/${matches.length} 页` : '无匹配') : ''}
            </span>
            <button className="icon-btn sm" disabled={!matches.length} title="上一处" onClick={() => {
              const next = (matchIndex - 1 + matches.length) % matches.length;
              setMatchIndex(next);
              jumpToPage(matches[next]!);
            }}><ChevronUp size={14} /></button>
            <button className="icon-btn sm" disabled={!matches.length} title="下一处" onClick={() => {
              const next = (matchIndex + 1) % matches.length;
              setMatchIndex(next);
              jumpToPage(matches[next]!);
            }}><ChevronDown size={14} /></button>
            <button className="icon-btn sm" title="关闭" onClick={() => { setShowFind(false); setFindQuery(''); }}>
              <X size={14} />
            </button>
          </div>
        )}

        {indexing && <div className="indexing-badge mono">正在后台建立 PDF 全文索引…</div>}

        <div
          ref={scrollerRef}
          className="pdf-pages"
          onScroll={handleScroll}
          onWheel={e => {
            if (e.ctrlKey || e.metaKey) {
              e.preventDefault();
              setScale(s => Math.max(0.5, Math.min(3, +(s + (e.deltaY < 0 ? 0.1 : -0.1)).toFixed(2))));
            }
          }}
        >
          {loading && <div className="empty-pad muted">正在打开 PDF 文档…</div>}
          {doc && Array.from({ length: numPages }, (_, i) => i + 1).map(pageNum => (
            <PdfPageView
              key={pageNum}
              doc={doc}
              pageNum={pageNum}
              scale={scale}
              rotation={rotation}
              estWidth={estWidth}
              estHeight={estHeight}
              tool={tool}
              token={token}
              annotations={byPage.get(pageNum) ?? []}
              activeAnnotationId={activeAnnotationId}
              isSearchHit={matches.includes(pageNum)}
              registerRef={el => { if (el) pageRefs.current.set(pageNum, el); else pageRefs.current.delete(pageNum); }}
              onToolbar={onToolbar}
              onError={onError}
            />
          ))}
        </div>
      </div>
    </div>
  </div>;
}

function PdfPageView({
  doc, pageNum, scale, rotation, estWidth, estHeight, tool, token,
  annotations, activeAnnotationId, isSearchHit, registerRef, onToolbar, onError,
}: {
  doc: PDFDocumentProxy;
  pageNum: number;
  scale: number;
  rotation: number;
  estWidth: number;
  estHeight: number;
  tool: 'text' | 'area';
  token: string;
  annotations: Annotation[];
  activeAnnotationId?: string;
  isSearchHit: boolean;
  registerRef: (el: HTMLDivElement | null) => void;
  onToolbar: (state: FloatingToolbarState | null) => void;
  onError: (message: string) => void;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: estWidth, height: estHeight });
  const [visible, setVisible] = useState(pageNum <= 3);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);

  useEffect(() => {
    setSize({ width: estWidth, height: estHeight });
  }, [estHeight, estWidth]);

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

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let renderTask: ReturnType<PDFPageProxy['render']> | null = null;
    let textBuilder: TextLayerBuilder | null = null;
    const ac = new AbortController();

    (async () => {
      try {
        const page = await doc.getPage(pageNum);
        if (cancelled) return;
        const viewport = page.getViewport({ scale, rotation });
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

        const hostEl = textLayerRef.current;
        if (hostEl) {
          hostEl.replaceChildren();
          wrapRef.current?.style.setProperty('--total-scale-factor', String(viewport.scale));
          // Use official PDF.js TextLayerBuilder (includes endOfContent + selectionchange guard against selection jumps)
          textBuilder = new TextLayerBuilder({ pdfPage: page, abortSignal: ac.signal });
          textBuilder.div.style.setProperty('--total-scale-factor', String(viewport.scale));
          textBuilder.div.style.setProperty('--scale-factor', String(viewport.scale));
          textBuilder.div.style.width = `${viewport.width}px`;
          textBuilder.div.style.height = `${viewport.height}px`;
          hostEl.append(textBuilder.div);
          await textBuilder.render({ viewport, images: null as never });
        }
      } catch (err) {
        if (!cancelled && err instanceof Error && err.name !== 'RenderingCancelledException') {
          onError(`第 ${pageNum} 页渲染失败：${err.message}`);
        }
      }
    })();

    return () => {
      cancelled = true;
      ac.abort();
      renderTask?.cancel();
      textBuilder?.cancel();
    };
  }, [doc, onError, pageNum, rotation, scale, visible]);

  function handleMouseUp(event: React.MouseEvent<HTMLDivElement>) {
    if (!wrapRef.current) return;
    const sel = window.getSelection();
    const range = tool === 'text' && sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;

    // 1. Clean click (no text selection): hit-test existing PDF highlights so user can recolor/comment/delete in any mode
    if (!range) {
      const box = wrapRef.current.getBoundingClientRect();
      const nx = (event.clientX - box.left) / box.width;
      const ny = (event.clientY - box.top) / box.height;
      const pad = 0.004;
      const hit = annotations.find(ann =>
        (ann.anchor.rects ?? []).some(r => nx >= r.x - pad && nx <= r.x + r.w + pad && ny >= r.y - pad && ny <= r.y + r.h + pad),
      );
      if (hit && hit.anchor.rects?.length) {
        let minX = 1; let minY = 1; let maxX = 0; let maxY = 0;
        for (const r of hit.anchor.rects) {
          minX = Math.min(minX, r.x);
          minY = Math.min(minY, r.y);
          maxX = Math.max(maxX, r.x + r.w);
          maxY = Math.max(maxY, r.y + r.h);
        }
        onToolbar({
          mode: 'edit',
          rect: {
            left: box.left + minX * box.width,
            right: box.left + maxX * box.width,
            top: box.top + minY * box.height,
            bottom: box.top + maxY * box.height,
          },
          annotation: hit,
        });
      }
      return;
    }

    // 2. Dragged text selection inside this page's text layer
    if (!textLayerRef.current || !textLayerRef.current.contains(range.startContainer) || !textLayerRef.current.contains(range.endContainer)) {
      return;
    }
    const exact = range.toString().replace(/\s+/g, ' ').trim();
    if (!exact || exact.length > MAX_QUOTE_CHARS) { onToolbar(null); return; }

    const box = wrapRef.current.getBoundingClientRect();
    const extracted = extractContinuousRects(range, textLayerRef.current, box);
    if (!extracted) return;

    const pageText = textLayerRef.current.textContent || exact;
    onToolbar({
      mode: 'create',
      rect: extracted.bounds,
      anchor: {
        exact,
        prefix: '',
        suffix: '',
        start: Math.max(0, pageText.indexOf(exact)),
        pageHash: quickHash(`pdf-${pageNum}-${pageText.length}`),
        page: pageNum,
        rects: extracted.rects,
      },
    });
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (tool !== 'area' && !event.altKey) return;
    if (!wrapRef.current) return;
    event.preventDefault();
    onToolbar(null);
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
      onToolbar({
        mode: 'create',
        rect: {
          left: box.left + left,
          right: box.left + left + width,
          top: box.top + top,
          bottom: box.top + top + height,
        },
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
    className={`pdf-page${tool === 'area' ? ' area-mode' : ''}${isSearchHit ? ' search-hit' : ''}`}
    style={{ width: size.width, height: size.height }}
    onMouseUp={handleMouseUp}
    onPointerDown={handlePointerDown}
    onPointerMove={handlePointerMove}
    onPointerUp={e => void handlePointerUp(e)}
  >
    <canvas ref={canvasRef} />
    <div className="pdf-overlay" aria-hidden="true">
      {annotations.map(ann => (ann.anchor.rects ?? []).map((rect, idx) => (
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
      {drag && <div className="pdf-drag-box" style={{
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
