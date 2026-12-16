import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { DEFAULT_APPEARANCE, type ThemeMode } from '../../../shared/protocol.ts';
import { LiquidGlassController } from '../../../shared/liquid-glass-engine.ts';
import {
  clampOverlayWidth,
  DEFAULT_OVERLAY_WIDTH,
  MAX_OVERLAY_WIDTH,
  MIN_OVERLAY_WIDTH,
  normalizeThemeMode,
  type OverlayTabMessage,
} from '../lib/overlay';

export default defineContentScript({
  matches: [],
  registration: 'runtime',
  main(ctx) {
    if (!document.documentElement || document.querySelector('pellucid-overlay')) return;

    const host = document.createElement('pellucid-overlay');
    const shadow = host.attachShadow({ mode: 'closed' });

    const drawer = document.createElement('div');
    drawer.className = 'drawer';
    drawer.setAttribute('role', 'complementary');
    drawer.setAttribute('aria-label', 'Pellucid 侧边浮窗');
    drawer.dataset.open = 'false';

    const handle = document.createElement('div');
    handle.className = 'resize-handle';
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-valuemin', String(MIN_OVERLAY_WIDTH));
    handle.setAttribute('aria-valuemax', String(MAX_OVERLAY_WIDTH));
    handle.setAttribute('aria-valuenow', String(DEFAULT_OVERLAY_WIDTH));
    handle.tabIndex = 0;
    handle.setAttribute('aria-label', '拖动调整宽度，双击恢复默认');
    handle.dataset.tooltip = '拖动调整宽度 · 双击恢复默认';

    const handleTip = document.createElement('div');
    handleTip.className = 'ext-tooltip';
    handleTip.setAttribute('role', 'tooltip');
    handleTip.hidden = true;

    const frameWrap = document.createElement('div');
    frameWrap.className = 'frame-wrap';

    // Only the host can sample the web page behind the extension iframe.
    // Keep the filter bounded to the navigation area, even on tall screens.
    const glass = document.createElement('div');
    glass.className = 'panel-glass';
    glass.setAttribute('aria-hidden', 'true');

    const iframe = document.createElement('iframe');
    iframe.className = 'panel-frame';
    iframe.allow = 'clipboard-read; clipboard-write';
    frameWrap.append(iframe);
    drawer.append(glass, handle, frameWrap, handleTip);
    shadow.append(drawer);

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host {
        all: initial;
      }
      @keyframes tipIn {
        from { opacity: 0; transform: translate(4px, -50%); }
        to { opacity: 1; transform: translate(0, -50%); }
      }
      .drawer {
        --panel-w: ${DEFAULT_OVERLAY_WIDTH}px;
        position: fixed;
        top: 12px;
        right: 12px;
        bottom: 12px;
        width: min(var(--panel-w), calc(100vw - 24px));
        z-index: 2147483646;
        display: flex;
        border-radius: 21px;
        --panel-paper: #f7f8fa;
        background: linear-gradient(transparent 90px, var(--panel-paper) 128px);
        box-shadow:
          0 0 0 0.5px rgba(15, 23, 42, 0.10),
          0 12px 32px -4px rgba(15, 23, 42, 0.18),
          0 28px 68px -12px rgba(15, 23, 42, 0.24);
        transform: translateX(calc(100% + 28px));
        opacity: 0;
        pointer-events: none;
        visibility: hidden;
        transition:
          transform 260ms cubic-bezier(0.22, 1, 0.36, 1),
          opacity 200ms cubic-bezier(0.22, 1, 0.36, 1),
          visibility 0s linear 260ms;
      }
      .drawer[data-open='true'] {
        /* transform: none avoids keeping the iframe on a transformed GPU layer, preserving crisp text */
        transform: none;
        opacity: 1;
        pointer-events: auto;
        visibility: visible;
        transition:
          transform 280ms cubic-bezier(0.22, 1, 0.36, 1),
          opacity 200ms cubic-bezier(0.22, 1, 0.36, 1),
          visibility 0s linear 0s;
      }
      .drawer.is-resizing {
        transition: none !important;
      }
      .drawer.is-resizing .panel-frame {
        pointer-events: none;
      }
      .panel-glass {
        position: absolute;
        inset: 0 0 auto;
        height: min(140px, 100%);
        border-radius: inherit;
        pointer-events: none;
        --glass-lens: initial;
        --lg-scatter: 7px;
        --panel-blur: 2px;
        --panel-tint: 64%;
        background: linear-gradient(transparent 34%, var(--panel-paper) 93%),
          color-mix(in srgb, var(--panel-paper) var(--panel-tint), transparent);
        backdrop-filter: blur(var(--panel-blur)) saturate(135%) var(--glass-lens, blur(var(--lg-scatter)));
      }
      .frame-wrap {
        position: relative;
        flex: 1;
        min-width: 0;
        height: 100%;
        border-radius: inherit;
        overflow: hidden;
      }
      .drawer::before {
        content: '';
        position: absolute;
        inset: 0;
        border-radius: inherit;
        padding: 1px;
        background: linear-gradient(135deg, rgba(255, 255, 255, 0.96) 0%, rgba(255, 255, 255, 0.45) 26%, rgba(15, 23, 42, 0.08) 54%, rgba(255, 255, 255, 0.65) 100%);
        -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
        mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
        -webkit-mask-composite: xor;
        mask-composite: exclude;
        pointer-events: none;
        z-index: 6;
      }
      .panel-frame {
        width: 100%;
        height: 100%;
        border: 0;
        display: block;
        background: transparent;
      }
      .resize-handle {
        position: absolute;
        top: 14px;
        bottom: 14px;
        left: -5px;
        width: 10px;
        cursor: ew-resize;
        touch-action: none;
        z-index: 4;
      }
      .resize-handle::after {
        content: '';
        position: absolute;
        top: 50%;
        left: 3px;
        width: 3px;
        height: 44px;
        transform: translateY(-50%);
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.22);
        opacity: 0;
        transition: opacity 150ms cubic-bezier(0.22, 1, 0.36, 1), background-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .resize-handle:hover::after,
      .drawer.is-resizing .resize-handle::after {
        opacity: 1;
        background: #2b88eb;
      }
      .ext-tooltip {
        position: absolute;
        top: 50%;
        right: calc(100% + 10px);
        transform: translateY(-50%);
        pointer-events: none;
        white-space: nowrap;
        padding: 6px 11px;
        border-radius: 10px;
        border: 0;
        background:
          linear-gradient(152deg, rgba(255, 255, 255, 0.44) 0%, rgba(255, 255, 255, 0.12) 100%),
          rgba(255, 255, 255, 0.78);
        -webkit-backdrop-filter: blur(18px) saturate(190%);
        backdrop-filter: blur(18px) saturate(190%);
        color: #111827;
        box-shadow:
          0 0 0 0.5px rgba(15, 23, 42, 0.09),
          0 8px 24px rgba(15, 23, 42, 0.14),
          inset 0 1px 1px rgba(255, 255, 255, 0.88);
        font: 500 12px/1.4 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        animation: tipIn 140ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ext-tooltip[hidden] {
        display: none;
      }
      .drawer[data-theme='dark'] {
        --panel-paper: #111111;
        box-shadow:
          0 0 0 0.5px rgba(0, 0, 0, 0.62),
          0 14px 36px -4px rgba(0, 0, 0, 0.54),
          0 32px 76px -12px rgba(0, 0, 0, 0.68);
      }
      .drawer[data-theme='dark']::before {
        background: linear-gradient(135deg, rgba(255, 255, 255, 0.40) 0%, rgba(255, 255, 255, 0.14) 26%, rgba(255, 255, 255, 0.03) 54%, rgba(255, 255, 255, 0.24) 100%);
      }
      .drawer[data-theme='dark'] .resize-handle::after {
        background: rgba(255, 255, 255, 0.24);
      }
      .drawer[data-theme='dark'] .ext-tooltip {
        background:
          linear-gradient(152deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.03) 100%),
          rgba(26, 28, 34, 0.84);
        -webkit-backdrop-filter: blur(18px) saturate(160%);
        backdrop-filter: blur(18px) saturate(160%);
        color: #f3f4f6;
        box-shadow:
          0 0 0 0.5px rgba(255, 255, 255, 0.14),
          0 10px 28px rgba(0, 0, 0, 0.52),
          inset 0 1px 0 rgba(255, 255, 255, 0.16);
      }
      @media (prefers-color-scheme: dark) {
        .drawer:not([data-theme='light']) {
          --panel-paper: #111111;
          box-shadow:
            0 0 0 0.5px rgba(0, 0, 0, 0.62),
            0 14px 36px -4px rgba(0, 0, 0, 0.54),
            0 32px 76px -12px rgba(0, 0, 0, 0.68);
        }
        .drawer:not([data-theme='light'])::before {
          background: linear-gradient(135deg, rgba(255, 255, 255, 0.40) 0%, rgba(255, 255, 255, 0.14) 26%, rgba(255, 255, 255, 0.03) 54%, rgba(255, 255, 255, 0.24) 100%);
        }
        .drawer:not([data-theme='light']) .resize-handle::after {
          background: rgba(255, 255, 255, 0.24);
        }
        .drawer:not([data-theme='light']) .ext-tooltip {
          background:
            linear-gradient(152deg, rgba(255, 255, 255, 0.12) 0%, rgba(255, 255, 255, 0.03) 100%),
            rgba(26, 28, 34, 0.84);
          -webkit-backdrop-filter: blur(18px) saturate(160%);
          backdrop-filter: blur(18px) saturate(160%);
          color: #f3f4f6;
          box-shadow:
            0 0 0 0.5px rgba(255, 255, 255, 0.14),
            0 10px 28px rgba(0, 0, 0, 0.52),
            inset 0 1px 0 rgba(255, 255, 255, 0.16);
        }
      }
      @media (prefers-reduced-transparency: reduce), (forced-colors: active) {
        .panel-glass, .ext-tooltip { backdrop-filter: none; background: var(--panel-paper); }
      }
      @media (prefers-reduced-motion: reduce) {
        .drawer, .ext-tooltip {
          transition: none !important;
          animation: none !important;
        }
      }
    `);
    shadow.adoptedStyleSheets = [sheet];
    (document.body ?? document.documentElement).append(host);

    const materials = new LiquidGlassController(shadow, 'panel-lg', false);
    const applyGlass = ({ blur = DEFAULT_APPEARANCE.blur, opacity = DEFAULT_APPEARANCE.opacity }: typeof DEFAULT_APPEARANCE) => {
      glass.style.setProperty('--panel-blur', `${blur}px`);
      glass.style.setProperty('--lg-scatter', `${Math.min(7, blur * 3.5)}px`);
      glass.style.setProperty('--panel-tint', `${Math.min(100, 50 + opacity * 100)}%`);
    };
    let width = DEFAULT_OVERLAY_WIDTH;
    let open = false;
    let loadedTabId: number | null = null;
    let tipTimer: number | undefined;
    const extOrigin = new URL(browser.runtime.getURL('/')).origin;

    const applyTheme = (mode?: ThemeMode) => {
      const normalized = normalizeThemeMode(mode);
      if (normalized === 'system') drawer.removeAttribute('data-theme');
      else drawer.dataset.theme = normalized;
    };

    const applyWidth = (next: unknown) => {
      width = clampOverlayWidth(next);
      drawer.style.setProperty('--panel-w', `${width}px`);
    };

    const persistWidth = (next: number) => {
      if (iframe.contentWindow) {
        iframe.contentWindow.postMessage({ type: 'pellucid:overlay:width', width: next }, extOrigin);
      }
    };

    const hideTip = () => {
      if (tipTimer !== undefined) {
        window.clearTimeout(tipTimer);
        tipTimer = undefined;
      }
      handleTip.hidden = true;
    };

    handle.addEventListener('pointerenter', () => {
      if (drawer.classList.contains('is-resizing')) return;
      hideTip();
      tipTimer = window.setTimeout(() => {
        if (drawer.classList.contains('is-resizing')) return;
        handleTip.textContent = handle.dataset.tooltip || '';
        handleTip.hidden = false;
      }, 260);
    });
    handle.addEventListener('pointerleave', hideTip);
    handle.addEventListener('pointerdown', hideTip);

    const ensureFrame = (tabId: number) => {
      if (loadedTabId === tabId && iframe.src) return;
      loadedTabId = tabId;
      iframe.src = browser.runtime.getURL(`/sidepanel.html?mode=floating&tabId=${tabId}`);
    };

    const setOpen = (next: boolean, tabId?: number, theme?: ThemeMode, savedWidth?: number) => {
      if (theme !== undefined) applyTheme(theme);
      if (savedWidth !== undefined) applyWidth(savedWidth);
      if (next && tabId !== undefined) ensureFrame(tabId);
      open = next;
      if (!next) hideTip();
      drawer.dataset.open = next ? 'true' : 'false';
      if (next) {
        materials.attach(glass, 'control');
      } else {
        materials.detach(glass);
      }
      if (iframe.contentWindow) {
        iframe.contentWindow.postMessage({ type: 'pellucid:overlay:state', open: next }, extOrigin);
      }
    };

    handle.addEventListener('dblclick', () => {
      applyWidth(DEFAULT_OVERLAY_WIDTH);
      handle.setAttribute('aria-valuenow', String(DEFAULT_OVERLAY_WIDTH));
      persistWidth(DEFAULT_OVERLAY_WIDTH);
    });

    handle.addEventListener('keydown', event => {
      let next: number | null = null;
      if (event.key === 'ArrowLeft') next = width + 24;
      else if (event.key === 'ArrowRight') next = width - 24;
      else if (event.key === 'Home') next = MAX_OVERLAY_WIDTH;
      else if (event.key === 'End') next = MIN_OVERLAY_WIDTH;
      if (next === null) return;
      event.preventDefault();
      const clamped = clampOverlayWidth(next);
      applyWidth(clamped);
      handle.setAttribute('aria-valuenow', String(clamped));
      persistWidth(clamped);
    });

    handle.addEventListener('pointerdown', event => {
      event.preventDefault();
      const startX = event.clientX;
      const startW = width;
      handle.setPointerCapture(event.pointerId);
      drawer.classList.add('is-resizing');
      const onMove = (ev: PointerEvent) => {
        const next = Math.max(MIN_OVERLAY_WIDTH, Math.min(MAX_OVERLAY_WIDTH, Math.round(startW + (startX - ev.clientX))));
        applyWidth(next);
      };
      const onUp = () => {
        drawer.classList.remove('is-resizing');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        persistWidth(width);
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
    });

    const onWindowMessage = (event: MessageEvent) => {
      if (event.origin !== extOrigin || event.source !== iframe.contentWindow) return;
      if (!event.data || typeof event.data !== 'object') return;
      if (event.data.type === 'pellucid:overlay:close') {
        setOpen(false);
      } else if (event.data.type === 'pellucid:overlay:sync') {
        if (event.data.theme !== undefined) applyTheme(event.data.theme as ThemeMode);
        if (event.data.width !== undefined) applyWidth(event.data.width);
      }
    };
    window.addEventListener('message', onWindowMessage);

    const onRuntimeMessage: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (msg: OverlayTabMessage, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'overlay:ping') {
        sendResponse({ ok: true, open });
        return true;
      }
      if (msg.type === 'overlay:theme' || msg.type === 'overlay:open' || msg.type === 'overlay:toggle') {
        applyGlass(msg);
      }
      if (msg.type === 'overlay:theme') {
        applyTheme(msg.theme);
        if (open) materials.refreshAll();
        sendResponse({ ok: true, open });
        return true;
      }
      if (msg.type === 'overlay:open') {
        setOpen(true, msg.tabId, msg.theme, msg.width);
        sendResponse({ ok: true, open: true });
        return true;
      }
      if (msg.type === 'overlay:toggle') {
        setOpen(!open, msg.tabId, msg.theme, msg.width);
        sendResponse({ ok: true, open });
        return true;
      }
      if (msg.type === 'overlay:close') {
        setOpen(false);
        sendResponse({ ok: true, open: false });
        return true;
      }
    };
    browser.runtime.onMessage.addListener(onRuntimeMessage);

    ctx.onInvalidated(() => {
      hideTip();
      materials.dispose();
      window.removeEventListener('message', onWindowMessage);
      browser.runtime.onMessage.removeListener(onRuntimeMessage);
      host.remove();
    });
  },
});
