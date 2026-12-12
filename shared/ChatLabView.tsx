import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ChatLab } from './chat-lab.ts';
import { loadKatexSandbox } from './katex-sandbox.ts';
import './chat-lab.css';

export function ChatLabView({ lab, inline, en }: { lab: ChatLab; inline: (text: string) => ReactNode; en: boolean }) {
  const id = useId();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(240);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const send = useRef<() => void>(() => {});
  const { title, summary, html, css, script } = lab;

  useEffect(() => {
    const view = frame.current;
    if (!view) return;
    let loaded = false;
    let alive = true;
    const watchdog = window.setTimeout(() => setStatus('error'), 4200);
    const palette = () => {
      const style = getComputedStyle(view);
      const rootStyle = getComputedStyle(document.documentElement);
      const keys = [
        'card-bg', 'subbar-bg', 'input-bg', 'ink', 'ink-secondary', 'ink-muted',
        'divider', 'track', 'hover', 'sky', 'primary', 'primary-ink', 'positive', 'amber', 'rose', 'sage',
      ];
      const colors = Object.fromEntries(keys.map(key => [key, style.getPropertyValue('--' + key).trim()]));
      const font = rootStyle.fontFamily.trim();
      const mono = rootStyle.getPropertyValue('--ui-font-mono').trim();
      return { colors, font, mono };
    };
    send.current = () => {
      if (loaded) return;
      loaded = true;
      void loadKatexSandbox().then(katex => {
        if (!alive) return;
        const { colors, font, mono } = palette();
        view.contentWindow?.postMessage({ type: 'pellucid-lab-load', lab: { title, summary, html, css, script }, katex, colors, font, mono, en }, '*');
      });
    };
    function message(event: MessageEvent) {
      if (event.source !== view!.contentWindow || event.origin !== 'null' || !event.data) return;
      if (event.data.type === 'pellucid-lab-ready' && !loaded) send.current();
      if (event.data.type === 'pellucid-lab-error') {
        clearTimeout(watchdog);
        setStatus('error');
      }
      if (event.data.type === 'pellucid-lab-size' && Number.isFinite(event.data.height)) {
        clearTimeout(watchdog);
        setHeight(Math.ceil(Math.max(66, Math.min(870, event.data.height))));
        setStatus('ready');
      }
    }
    let themeFrame = 0;
    let lastThemeSig = '';
    function flushTheme() {
      themeFrame = 0;
      if (!loaded || !alive) return;
      const payload = palette();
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
  }, [title, summary, html, css, script, en]);

  const reset = () => {
    frame.current?.contentWindow?.postMessage({ type: 'pellucid-lab-reset' }, '*');
  };
  return <figure className="chat-lab" data-status={status} aria-labelledby={id}>
    <figcaption id={id}>
      <span>{lab.title}</span>
      {status === 'ready' && <button type="button" aria-label={en ? 'Reset inputs' : '重置参数'}
        title={en ? 'Reset inputs' : '重置参数'} onClick={reset}><RotateCcw size={14} aria-hidden="true" /></button>}
    </figcaption>
    <iframe key={`${title}:${html}:${css ?? ''}:${script}:${en ? 'en' : 'zh'}`} ref={frame} src="/assets/reading-lab.html" sandbox="allow-scripts" aria-label={lab.title}
      referrerPolicy="no-referrer" onLoad={() => send.current()} style={{ height }}
      hidden={status === 'error'} />
    {status === 'error' && <div className="chat-lab-fallback" role="status">
      <span>{en ? 'Preview unavailable' : '交互预览暂不可用'}</span>
      <div>{lab.summary.split(/(\[[EW]\d+\])/g).map((part, i) =>
        /^\[[EW]\d+\]$/.test(part) ? <span key={i}>{inline(part)}</span> : part)}</div>
    </div>}
  </figure>;
}
