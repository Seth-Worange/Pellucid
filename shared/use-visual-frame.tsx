import { useLayoutEffect, useRef, useState } from 'react';
import type { ChatLab } from './chat-lab.ts';
import type { ChatUi } from './chat-ui.ts';
import { loadKatexSandbox, readHostTheme } from './katex-sandbox.ts';

/** Keep the opaque-origin frame alive across unrelated streamed Markdown updates. */
export function useVisualFrame(visual: ChatUi | ChatLab, en: boolean, revision = 0) {
  const key = JSON.stringify([en, revision, visual]);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(200);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const send = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    const view = frame.current;
    if (!view) return;
    let loaded = false;
    let alive = true;
    setStatus('loading');
    let watchdog = 0;

    send.current = () => {
      if (loaded) return;
      loaded = true;
      watchdog = window.setTimeout(() => setStatus('error'), 5000);
      void loadKatexSandbox().then(katex => {
        if (!alive) return;
        const theme = readHostTheme(view);
        lastThemeSig = JSON.stringify(theme);
        view.contentWindow?.postMessage({
          ...('script' in visual ? { type: 'pellucid-lab-load', lab: visual } : { type: 'pellucid-ui-load', ui: visual }),
          ...theme, katex, en,
        }, '*');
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
        setHeight(Math.ceil(Math.max(44, Math.min('script' in visual ? 870 : 1600, event.data.height))));
        setStatus('ready');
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
  }, [key]);

  const preview = <iframe key={key} ref={frame} loading="lazy" src="/assets/reading-lab.html"
    sandbox="allow-scripts" aria-label={visual.title} referrerPolicy="no-referrer"
    onLoad={() => send.current()} style={{ height }} hidden={status === 'error'} />;
  return { preview, status, frame };
}
