import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, RotateCcw, X } from 'lucide-react';
import type { ChatUi } from './chat-ui.ts';
import { loadKatexSandbox } from './katex-sandbox.ts';
import './chat-lab.css';

function contentKey(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return `${(h >>> 0).toString(16)}-${text.length}`;
}

function readHostTheme(view: HTMLElement) {
  const style = getComputedStyle(view);
  const rootStyle = getComputedStyle(document.documentElement);
  const keys = [
    'card-bg', 'subbar-bg', 'input-bg', 'ink', 'ink-secondary', 'ink-muted',
    'divider', 'track', 'hover', 'sky', 'primary', 'primary-ink', 'positive', 'amber', 'rose', 'sage', 'violet',
  ];
  const colors = Object.fromEntries(keys.map(key => [key, style.getPropertyValue('--' + key).trim()]));
  const font = rootStyle.fontFamily.trim();
  const mono = rootStyle.getPropertyValue('--ui-font-mono').trim();
  return { colors, font, mono };
}

function SandboxedUiFrame({
  ui,
  en,
  expanded,
  resetSignal,
  onStatus,
}: {
  ui: ChatUi;
  en: boolean;
  expanded: boolean;
  resetSignal: number;
  onStatus?: (status: 'loading' | 'ready' | 'error') => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(expanded ? 520 : 280);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const send = useRef<() => void>(() => {});
  const onStatusRef = useRef(onStatus);
  onStatusRef.current = onStatus;

  const updateStatus = (next: 'loading' | 'ready' | 'error') => {
    setStatus(next);
    onStatusRef.current?.(next);
  };

  useEffect(() => {
    const view = frame.current;
    if (!view) return;
    let loaded = false;
    let alive = true;
    updateStatus('loading');
    const watchdog = window.setTimeout(() => updateStatus('error'), 5000);

    send.current = () => {
      if (loaded) return;
      loaded = true;
      void loadKatexSandbox().then(katex => {
        if (!alive) return;
        const { colors, font, mono } = readHostTheme(view);
        view.contentWindow?.postMessage({
          type: 'pellucid-ui-load',
          ui,
          katex,
          colors,
          font,
          mono,
          en,
          expanded,
        }, '*');
      });
    };

    function message(event: MessageEvent) {
      if (event.source !== view!.contentWindow || event.origin !== 'null' || !event.data) return;
      if (event.data.type === 'pellucid-lab-ready' && !loaded) send.current();
      if (event.data.type === 'pellucid-lab-error') {
        clearTimeout(watchdog);
        updateStatus('error');
      }
      if (event.data.type === 'pellucid-lab-size' && Number.isFinite(event.data.height)) {
        clearTimeout(watchdog);
        const minH = expanded ? 320 : 96;
        const maxH = expanded ? 1400 : 1120;
        setHeight(Math.ceil(Math.max(minH, Math.min(maxH, event.data.height))));
        updateStatus('ready');
      }
    }

    let themeFrame = 0;
    let lastThemeSig = '';
    function flushTheme() {
      themeFrame = 0;
      if (!loaded || !alive) return;
      const payload = readHostTheme(view!);
      const sig = JSON.stringify(payload);
      if (sig === lastThemeSig) return;
      lastThemeSig = sig;
      view!.contentWindow?.postMessage({ type: 'pellucid-lab-theme', ...payload }, '*');
    }
    function theme() {
      if (!loaded || themeFrame) return;
      themeFrame = requestAnimationFrame(flushTheme);
    }

    window.addEventListener('message', message);
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'class', 'style'] });
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', theme);

    return () => {
      alive = false;
      clearTimeout(watchdog);
      cancelAnimationFrame(themeFrame);
      send.current = () => {};
      observer.disconnect();
      media.removeEventListener('change', theme);
      window.removeEventListener('message', message);
    };
  }, [ui.html, ui.title, en, expanded, resetSignal]);

  const frameKey = `${contentKey(ui.title + '\0' + ui.html)}:${en ? 'en' : 'zh'}:${resetSignal}:${expanded ? 'lg' : 'sm'}`;

  return (
    <>
      <iframe
        key={frameKey}
        ref={frame}
        src="/assets/reading-lab.html"
        sandbox="allow-scripts"
        aria-label={ui.title}
        referrerPolicy="no-referrer"
        onLoad={() => send.current()}
        style={{ height }}
        hidden={status === 'error'}
      />
      {status === 'error' && (
        <div className="chat-lab-fallback" role="status">
          <span>{en ? 'Interactive preview unavailable' : '交互图解暂不可用'}</span>
        </div>
      )}
    </>
  );
}

export function ChatUiSkeleton({ en }: { en: boolean }) {
  return (
    <figure className="chat-lab chat-ui is-streaming" data-status="loading" aria-busy="true" aria-label={en ? 'Building interactive visual' : '正在生成交互图解'}>
      <figcaption>
        <span className="chat-ui-streaming-title">
          <span className="chat-ui-dot" aria-hidden="true" />
          {en ? 'Crafting interactive diagram…' : '正在绘制交互图解…'}
        </span>
      </figcaption>
      <div className="chat-ui-skeleton-body" aria-hidden="true" />
    </figure>
  );
}

export function ChatUiView({ ui, en }: { ui: ChatUi; en: boolean }) {
  const id = useId();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [resetSignal, setResetSignal] = useState(0);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);

  return (
    <>
      <figure className="chat-lab chat-ui" data-status={status} aria-labelledby={id}>
        <figcaption id={id}>
          <span>{ui.title}</span>
          {status === 'ready' && (
            <span className="chat-lab-actions">
              <button
                type="button"
                aria-label={en ? 'Reset' : '重置'}
                title={en ? 'Reset' : '重置'}
                onClick={() => setResetSignal(n => n + 1)}
              >
                <RotateCcw size={13.5} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={en ? 'Expand' : '放大查看'}
                title={en ? 'Expand' : '放大查看'}
                onClick={() => setExpanded(true)}
              >
                <Maximize2 size={13.5} aria-hidden="true" />
              </button>
            </span>
          )}
        </figcaption>
        <SandboxedUiFrame ui={ui} en={en} expanded={false} resetSignal={resetSignal} onStatus={setStatus} />
      </figure>

      {expanded && createPortal(
        <div
          className="modal-backdrop chat-ui-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={ui.title}
          onClick={e => { if (e.target === e.currentTarget) setExpanded(false); }}
        >
          <div className="chat-ui-modal">
            <div className="chat-ui-modal-glass" data-liquid-glass="modal" data-glass-auto-ink="off" aria-hidden="true" />
            <header className="chat-ui-modal-head">
              <h3 className="glass-ink">{ui.title}</h3>
              <div className="chat-lab-actions">
                <button
                  type="button"
                  aria-label={en ? 'Reset' : '重置'}
                  title={en ? 'Reset' : '重置'}
                  onClick={() => setResetSignal(n => n + 1)}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label={en ? 'Close' : '关闭'}
                  title={en ? 'Close' : '关闭'}
                  onClick={() => setExpanded(false)}
                >
                  <X size={15} aria-hidden="true" />
                </button>
              </div>
            </header>
            <div className="chat-ui-modal-body">
              <SandboxedUiFrame ui={ui} en={en} expanded resetSignal={resetSignal} />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
