import { createElement, forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, BookmarkCheck, Crop, Download, ExternalLink, FileText, Globe, Loader2, RefreshCw } from 'lucide-react';
import { RefreshIcon } from '../../../shared/RefreshIcon.tsx';
import { CopyLinkButton } from './CopyLinkButton.tsx';
import type { Anchor, Annotation, Reading } from '../../../shared/protocol.ts';
import type { FloatingToolbarState } from './FloatingToolbar.tsx';
import { L, type Locale } from './i18n.ts';
import { PaneGrip } from './PaneLayout.tsx';
import { setInternalDragActive, setWebviewImageDrag, type DraggedImagePayload } from './imageUtils.ts';
import { RegionCaptureOverlay, type CaptureViewportRect } from './RegionCaptureOverlay.tsx';

export interface LivePageSnapshot {
  url: string;
  title: string;
  text: string;
  markdown: string;
}

export interface WebLiveViewerHandle {
  extractPage: (locatingSelection?: boolean) => Promise<LivePageSnapshot | null>;
  locate: (target: { anchor?: Anchor; text?: string }) => void;
  clearNativeSelection: () => void;
  navigate: (url: string) => void;
  currentUrl: () => string;
}

interface WebviewElement extends HTMLElement {
  src: string;
  getURL: () => string;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stop: () => void;
  loadURL: (url: string) => Promise<void>;
  send: (channel: string, ...args: unknown[]) => void;
}

interface Props {
  locale: Locale;
  initialUrl: string;
  rootUrl: string;
  annotations: Annotation[];
  hasOfflineArchive: boolean;
  savingSnapshot: boolean;
  onOpenAnnotation: (id: string) => void;
  onToolbar: (state: FloatingToolbarState | null) => void;
  onSaveSnapshot: (snapshot: LivePageSnapshot) => void;
  onSwitchToArchive: () => void;
  onRestoreOffline?: () => void;
  onOpenExternal?: (url: string) => void;
  onNotice?: (msg: string) => void;
  onAskImage?: (payload: DraggedImagePayload) => void;
  canCaptureRect?: boolean;
  onCaptureRect?: (rect: CaptureViewportRect, pageUrl: string) => void;
}

function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!u.hash.startsWith('#/') && !u.hash.startsWith('#!')) u.hash = '';
    return u.href;
  } catch {
    return raw;
  }
}

export function lastSavedPageVersion(reading: Reading): string | undefined {
  const root = normalizeUrl(reading.source.url);
  for (let i = reading.turns.length - 1; i >= 0; i--) {
    const turn = reading.turns[i]!;
    for (const answer of [turn, ...(turn.revisions ?? []).slice().reverse()]) {
      const citation = answer.citations.find(c => (c.kind === 'document' || c.kind === 'selection')
        && c.versionId !== reading.source.versionId && c.anchor?.pageUrl && normalizeUrl(c.anchor.pageUrl) === root);
      if (citation) return citation.versionId;
    }
  }
}

export const WebLiveViewer = forwardRef<WebLiveViewerHandle, Props>(function WebLiveViewer(
  {
    locale, initialUrl, rootUrl, annotations, hasOfflineArchive, savingSnapshot,
    onToolbar, onOpenAnnotation, onSaveSnapshot, onSwitchToArchive, onRestoreOffline, onOpenExternal, onNotice,
    onAskImage, canCaptureRect, onCaptureRect,
  },
  ref,
) {
  const webviewRef = useRef<WebviewElement | null>(null);
  const [url, setUrl] = useState(initialUrl);
  const [urlDraft, setUrlDraft] = useState(initialUrl);
  const [editingUrl, setEditingUrl] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failedUrl, setFailedUrl] = useState('');
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const [ready, setReady] = useState(false);
  const [captureMode, setCaptureMode] = useState(false);
  const onAskImageRef = useRef(onAskImage);
  onAskImageRef.current = onAskImage;

  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const rootUrlRef = useRef(rootUrl);
  rootUrlRef.current = rootUrl;
  const urlRef = useRef(url);
  urlRef.current = url;
  const readyRef = useRef(false);

  const pendingExtractRef = useRef<Map<string, (val: LivePageSnapshot | null) => void>>(new Map());
  const pendingLocateRef = useRef<{ anchor?: Anchor; text?: string } | null>(null);

  const pushHighlights = useCallback(() => {
    const wv = webviewRef.current;
    if (!wv) return;
    try {
      wv.send('pellucid:render-highlights', {
        annotations: annotationsRef.current,
        rootUrl: rootUrlRef.current,
      });
    } catch { /* webview not attached yet */ }
  }, []);

  const extractPage = useCallback((locatingSelection = false): Promise<LivePageSnapshot | null> => {
    const wv = webviewRef.current;
    if (!wv) return Promise.resolve(null);
    return new Promise(resolve => {
      const reqId = crypto.randomUUID();
      const timer = window.setTimeout(() => {
        pendingExtractRef.current.delete(reqId);
        resolve(null);
      }, 4500);
      pendingExtractRef.current.set(reqId, result => {
        window.clearTimeout(timer);
        resolve(result);
      });
      try {
        wv.send('pellucid:extract-page', { reqId, locatingSelection });
      } catch {
        window.clearTimeout(timer);
        pendingExtractRef.current.delete(reqId);
        resolve(null);
      }
    });
  }, []);

  const navigate = useCallback((targetUrl: string) => {
    const wv = webviewRef.current;
    if (!wv || !/^https?:\/\//i.test(targetUrl)) return;
    onToolbar(null);
    setUrl(targetUrl);
    try {
      // did-fail-load handles navigation failures, including redirects.
      void wv.loadURL(targetUrl).catch(() => {});
    } catch {
      wv.src = targetUrl;
    }
  }, [onToolbar]);

  const locate = useCallback((target: { anchor?: Anchor; text?: string }) => {
    const wv = webviewRef.current;
    if (!wv) {
      pendingLocateRef.current = target;
      return;
    }
    const targetPage = target.anchor?.pageUrl;
    if (targetPage && normalizeUrl(targetPage) !== normalizeUrl(urlRef.current)) {
      pendingLocateRef.current = target;
      readyRef.current = false;
      navigate(targetPage);
      return;
    }
    if (!readyRef.current) {
      pendingLocateRef.current = target;
      return;
    }
    try {
      wv.send('pellucid:locate', target);
    } catch { /* ignore */ }
  }, [navigate]);

  useImperativeHandle(ref, () => ({
    extractPage,
    locate,
    clearNativeSelection: () => {
      try { webviewRef.current?.send('pellucid:clear-native-selection'); } catch { /* ignore */ }
    },
    navigate,
    currentUrl: () => urlRef.current,
  }), [extractPage, locate, navigate]);

  useEffect(() => {
    if (ready) pushHighlights();
  }, [annotations, pushHighlights, ready]);

  useEffect(() => {
    const wv = webviewRef.current;
    if (!wv) return;

    const syncNav = () => {
      try {
        setCanBack(wv.canGoBack());
        setCanForward(wv.canGoForward());
        const current = wv.getURL();
        if (current && /^https?:\/\//i.test(current)) setUrl(current);
      } catch { /* ignore */ }
    };

    let locateTimer: number | undefined;
    let navHighlightTimer: number | undefined;
    const flushPendingLocate = (delayMs: number) => {
      if (!pendingLocateRef.current) return;
      const queued = pendingLocateRef.current;
      pendingLocateRef.current = null;
      if (locateTimer !== undefined) window.clearTimeout(locateTimer);
      locateTimer = window.setTimeout(() => {
        locateTimer = undefined;
        try { wv.send('pellucid:locate', queued); } catch { /* ignore */ }
      }, delayMs);
    };
    const onStartLoading = () => { setLoading(true); readyRef.current = false; };
    const onStopLoading = () => {
      setLoading(false);
      readyRef.current = true;
      syncNav();
      pushHighlights();
      flushPendingLocate(240);
    };
    const onDomReady = () => {
      readyRef.current = true;
      setReady(true);
      syncNav();
      pushHighlights();
      flushPendingLocate(160);
    };
    const onFail = (event: Event) => {
      const { isMainFrame, errorCode, validatedURL } = event as Event & { isMainFrame: boolean; errorCode: number; validatedURL: string };
      if (!isMainFrame || errorCode === -3) return;
      const failed = /^https?:\/\//i.test(validatedURL) ? validatedURL : urlRef.current;
      setFailedUrl(failed);
      setUrl(failed);
      setLoading(false);
      readyRef.current = false;
      setReady(false);
    };
    const onNavigate = (e: Event & { url?: string; httpResponseCode?: number; isMainFrame?: boolean }) => {
      if (e.isMainFrame === false) return;
      if (e.url && /^https?:\/\//i.test(e.url)) {
        setUrl(e.url);
        if (e.type === 'did-navigate' && (e.httpResponseCode ?? 0) > 0) setFailedUrl('');
      }
      onToolbar(null);
      syncNav();
      if (navHighlightTimer !== undefined) window.clearTimeout(navHighlightTimer);
      navHighlightTimer = window.setTimeout(() => {
        navHighlightTimer = undefined;
        pushHighlights();
      }, 160);
    };

    const onIpc = (e: Event & { channel?: string; args?: unknown[] }) => {
      const channel = e.channel;
      const payload = (e.args?.[0] ?? {}) as Record<string, unknown>;
      if (channel === 'pellucid:selection') {
        const anchor = payload.anchor as Anchor | undefined;
        const rect = payload.rect as { left: number; right: number; top: number; bottom: number } | undefined;
        if (!anchor || !rect) return;
        const box = wv.getBoundingClientRect();
        onToolbar({
          mode: 'create',
          anchor,
          rect: {
            left: box.left + rect.left,
            right: box.left + rect.right,
            top: box.top + rect.top,
            bottom: box.top + rect.bottom,
          },
        });
      } else if (channel === 'pellucid:edit-highlight') {
        const annotationId = String(payload.annotationId || '');
        const rect = payload.rect as { left: number; right: number; top: number; bottom: number } | undefined;
        const annotation = annotationsRef.current.find(a => a.id === annotationId);
        if (!annotation || !rect) return;
        if (payload.open) { onOpenAnnotation(annotation.id); return; }
        const box = wv.getBoundingClientRect();
        onToolbar({
          mode: 'edit',
          annotation,
          rect: {
            left: box.left + rect.left,
            right: box.left + rect.right,
            top: box.top + rect.top,
            bottom: box.top + rect.bottom,
          },
        });
      } else if (channel === 'pellucid:clear-selection') {
        onToolbar(null);
      } else if (channel === 'pellucid:url-changed') {
        const nextUrl = String(payload.url || '');
        if (nextUrl && /^https?:\/\//i.test(nextUrl)) setUrl(nextUrl);
        syncNav();
      } else if (channel === 'pellucid:locate-result') {
        if (payload.found === false) {
          onNotice?.(L(locale, '当前页面未找到该段定位（可能原网页内容已变动）', 'Passage not found on this page (content may have changed)'));
        }
      } else if (channel === 'pellucid:page-content') {
        const reqId = String(payload.reqId || '');
        const resolver = pendingExtractRef.current.get(reqId);
        if (resolver) {
          pendingExtractRef.current.delete(reqId);
          resolver({
            url: String(payload.url || urlRef.current),
            title: String(payload.title || ''),
            text: String(payload.text || ''),
            markdown: String(payload.markdown || payload.text || ''),
          });
        }
      } else if (channel === 'pellucid:drag-state') {
        const active = Boolean(payload.active);
        const image = (payload.image && typeof payload.image === 'object') ? payload.image as DraggedImagePayload : null;
        setInternalDragActive(active);
        setWebviewImageDrag(active ? image : null);
      } else if (channel === 'pellucid:ask-image') {
        const imgPayload: DraggedImagePayload = {
          src: typeof payload.src === 'string' ? payload.src : undefined,
          dataUrl: typeof payload.dataUrl === 'string' ? payload.dataUrl : undefined,
          alt: typeof payload.alt === 'string' ? payload.alt : undefined,
          referer: typeof payload.referer === 'string' ? payload.referer : urlRef.current,
        };
        onAskImageRef.current?.(imgPayload);
      }
    };

    wv.addEventListener('did-start-loading', onStartLoading);
    wv.addEventListener('did-stop-loading', onStopLoading);
    wv.addEventListener('did-fail-load', onFail);
    wv.addEventListener('dom-ready', onDomReady);
    wv.addEventListener('did-navigate', onNavigate as EventListener);
    wv.addEventListener('did-navigate-in-page', onNavigate as EventListener);
    wv.addEventListener('ipc-message', onIpc as EventListener);
    return () => {
      if (locateTimer !== undefined) window.clearTimeout(locateTimer);
      if (navHighlightTimer !== undefined) window.clearTimeout(navHighlightTimer);
      for (const resolvePending of pendingExtractRef.current.values()) resolvePending(null);
      pendingExtractRef.current.clear();
      setInternalDragActive(false);
      setWebviewImageDrag(null);
      wv.removeEventListener('did-start-loading', onStartLoading);
      wv.removeEventListener('did-stop-loading', onStopLoading);
      wv.removeEventListener('did-fail-load', onFail);
      wv.removeEventListener('dom-ready', onDomReady);
      wv.removeEventListener('did-navigate', onNavigate as EventListener);
      wv.removeEventListener('did-navigate-in-page', onNavigate as EventListener);
      wv.removeEventListener('ipc-message', onIpc as EventListener);
    };
  }, [locale, onNotice, onToolbar, onOpenAnnotation, pushHighlights]);

  const handleSaveCurrent = async () => {
    const snap = await extractPage();
    if (!snap || snap.markdown.length < 10) {
      onNotice?.(L(locale, '未能从当前网页提取到正文，请等待页面加载完成后重试', 'Could not extract content yet — wait for page load and retry'));
      return;
    }
    onSaveSnapshot(snap);
  };

  useEffect(() => {
    if (!editingUrl) setUrlDraft(url);
  }, [editingUrl, url]);

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    let next = urlDraft.trim();
    if (!next) { setUrlDraft(url); setEditingUrl(false); return; }
    if (!/^https?:\/\//i.test(next)) next = `https://${next}`;
    try {
      const parsed = new URL(next);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        setEditingUrl(false);
        navigate(parsed.href);
        return;
      }
    } catch { /* ignore invalid URL */ }
    onNotice?.(L(locale, '请输入有效的 http:// 或 https:// 网址', 'Enter a valid http:// or https:// URL'));
  };

  const canBackHome = canBack || normalizeUrl(url) !== normalizeUrl(rootUrl);

  const updatingArchive = hasOfflineArchive && normalizeUrl(url) === normalizeUrl(rootUrl);
  const archiveLabel = savingSnapshot ? L(locale,'保存中…','Saving…') : updatingArchive
    ? L(locale,'更新离线快照','Update offline snapshot') : L(locale,'存当前页到本地','Save current page offline');
  return (
    <div className="web-live-shell">
      <div className="reader-subbar web-live-bar" data-liquid-glass="navigation">
        <div className="subbar-group web-nav-group">
          <PaneGrip pane="reader" title={L(locale,'拖动阅读栏','Move reader pane')}/>
          <button type="button" className="icon-btn sm" disabled={!canBackHome}
            title={canBack ? L(locale, '后退', 'Back') : canBackHome ? L(locale, '回到收录页', 'Return to root page') : L(locale, '后退', 'Back')}
            onClick={() => {
              try {
                if (webviewRef.current?.canGoBack()) webviewRef.current.goBack();
                else navigate(rootUrl);
              } catch {
                navigate(rootUrl);
              }
            }}>
            <ArrowLeft size={14} strokeWidth={1.8} />
          </button>
          <button type="button" className="icon-btn sm" disabled={!canForward} title={L(locale, '前进', 'Forward')}
            onClick={() => { try { webviewRef.current?.goForward(); } catch { /* ignore */ } }}>
            <ArrowRight size={14} strokeWidth={1.8} />
          </button>
          <button type="button" className="icon-btn sm" title={loading ? L(locale, '停止加载', 'Stop') : L(locale, '刷新网页', 'Reload')}
            onClick={() => { try { loading ? webviewRef.current?.stop() : webviewRef.current?.reload(); } catch { /* ignore */ } }}>
            <RefreshIcon busy={loading}/>
          </button>
          <form className={`web-url-bar${editingUrl ? ' editing' : ''}`} onSubmit={handleUrlSubmit}>
            <Globe size={12} strokeWidth={1.8} className="web-url-icon" />
            <input
              type="text"
              className="web-url-input mono"
              value={urlDraft}
              title={url}
              aria-label={L(locale, '当前网页地址（可编辑后回车跳转）', 'Current URL (edit and press Enter to navigate)')}
              onFocus={e => { setEditingUrl(true); e.currentTarget.select(); }}
              onBlur={() => { setEditingUrl(false); setUrlDraft(url); }}
              onChange={e => setUrlDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape') {
                  setEditingUrl(false);
                  setUrlDraft(url);
                  e.currentTarget.blur();
                }
              }}
            />
            <CopyLinkButton url={url} locale={locale} className="icon-btn xs" iconOnly />
          </form>
        </div>
        <div className="subbar-group">
          {onRestoreOffline && normalizeUrl(failedUrl || url) === normalizeUrl(rootUrl) && (
            <button type="button" className="tool-btn reader-icon" disabled={savingSnapshot} onClick={onRestoreOffline}
              aria-label={L(locale, '恢复离线正文', 'Restore offline text')}
              title={L(locale, '将收录页上次问答时保存的正文恢复为离线归档', 'Restore the saved text of the original page for offline reading')}>
              <FileText size={16} />
            </button>
          )}
          {hasOfflineArchive && (
            <div className="seg-group">
              <button type="button" className="seg-btn reader-icon" aria-pressed="true" aria-label={L(locale, '在线', 'Live')} title={L(locale, '在线', 'Live')}>
                <Globe size={16} strokeWidth={1.8} />
              </button>
              <button type="button" className="seg-btn reader-icon" aria-pressed="false" aria-label={L(locale, '离线', 'Offline')} title={L(locale, '离线', 'Offline')} onClick={onSwitchToArchive}>
                <FileText size={16} strokeWidth={1.8} />
              </button>
            </div>
          )}
          {canCaptureRect && onCaptureRect && (
            <button
              type="button"
              className="tool-btn reader-icon"
              aria-pressed={captureMode} aria-label={L(locale, '区域截图', 'Snip')}
              title={L(locale, '框选网页区域截图以向 AI 提问 (Esc 取消)', 'Snip a region of this page to ask AI (Esc to cancel)')}
              onClick={() => {
                onToolbar(null);
                setCaptureMode(v => !v);
              }}
            >
              <Crop size={16} strokeWidth={1.8} />
            </button>
          )}
          <button
            type="button"
            className="tool-btn reader-icon"
            disabled={savingSnapshot || !!failedUrl || !ready}
            title={archiveLabel} aria-label={archiveLabel} aria-busy={savingSnapshot}
            onClick={() => void handleSaveCurrent()}
          >
            {savingSnapshot
              ? <Loader2 size={16} className="spin" />
              : updatingArchive
                ? <BookmarkCheck size={16} strokeWidth={1.8} />
                : <Download size={16} strokeWidth={1.8} />}
          </button>
          {onOpenExternal && (
            <button type="button" className="icon-btn sm" title={L(locale, '在系统浏览器中打开', 'Open in default browser')}
              onClick={() => onOpenExternal(url)}>
              <ExternalLink size={14} strokeWidth={1.8} />
            </button>
          )}
        </div>
      </div>
      <div className="web-live-stage">
        {createElement('webview', {
          ref: (el: unknown) => { webviewRef.current = el as WebviewElement | null; },
          className: 'web-live-frame',
          src: initialUrl,
          partition: 'persist:pellucid-web',
        })}
        {failedUrl && (
          <div className="reader-load-message web-load-message" role="status">
            <span>{L(locale, '原网页暂时无法加载', 'The original page could not be loaded')}</span>
            <button type="button" className="tool-btn" onClick={() => navigate(failedUrl)}>
              <RefreshCw size={14} /> {L(locale, '重试', 'Retry')}
            </button>
          </div>
        )}
        <RegionCaptureOverlay
          locale={locale}
          active={captureMode}
          onCancel={() => setCaptureMode(false)}
          onCapture={rect => {
            setCaptureMode(false);
            if (!onCaptureRect) return;
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                onCaptureRect(rect, urlRef.current);
              });
            });
          }}
        />
      </div>
    </div>
  );
});
