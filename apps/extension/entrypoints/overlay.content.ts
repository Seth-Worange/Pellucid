import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { DEFAULT_APPEARANCE, type ThemeMode } from '../../../shared/protocol.ts';
import {
  clampOverlayWidth,
  DEFAULT_OVERLAY_WIDTH,
  MAX_OVERLAY_WIDTH,
  MIN_OVERLAY_WIDTH,
  normalizeThemeMode,
  type OverlayTabMessage,
  type OverlayWidthMessage,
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
        /* Stay outside the page's layout and any transformed scrolling body. */
        all: initial !important;
        display: block !important;
        position: fixed !important;
        inset: 0 !important;
        z-index: 2147483646 !important;
        pointer-events: none !important;
        overflow: clip !important;
      }
      @keyframes tipIn {
        from { opacity: 0; transform: translate(4px, -50%); }
        to { opacity: 1; transform: translate(0, -50%); }
      }
      .drawer {
        --panel-w: ${DEFAULT_OVERLAY_WIDTH}px;
        position: absolute;
        top: 12px;
        right: 12px;
        bottom: 12px;
        width: min(var(--panel-w), calc(100% - 24px));
        z-index: 2147483646;
        display: flex;
        border-radius: 21px;
        --panel-paper: #f7f8fa;
        --panel-blur: 2px;
        --panel-tint: 64%;
        color-scheme: light dark;
        background: linear-gradient(transparent 90px, var(--panel-paper) 128px);
        box-shadow:
          0 0 0 0.5px rgba(15, 23, 42, 0.10),
          0 12px 32px -4px rgba(15, 23, 42, 0.18),
          0 28px 68px -12px rgba(15, 23, 42, 0.24);
        transform: translate3d(calc(100% + 28px), 0, 0);
        opacity: 0;
        pointer-events: none;
        visibility: hidden;
        transition:
          transform 260ms cubic-bezier(0.22, 1, 0.36, 1),
          opacity 200ms cubic-bezier(0.22, 1, 0.36, 1),
          visibility 0s linear 260ms;
      }
      .drawer[data-open='true'] {
        /* Keep the same compositing boundary when the slide ends. */
        transform: translate3d(0, 0, 0);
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
      .drawer.is-resizing .panel-glass {
        backdrop-filter: none;
        background: var(--panel-paper);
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
        background: linear-gradient(transparent 34%, var(--panel-paper) 93%),
          color-mix(in srgb, var(--panel-paper) var(--panel-tint), transparent);
        /* Do not resample a displacement map over a moving page. */
        backdrop-filter: blur(var(--panel-blur)) saturate(135%);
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
      .resize-handle:focus-visible { outline: 2px solid Highlight; outline-offset:-2px; }
      .resize-handle:hover::after,
      .drawer.is-resizing .resize-handle::after {
        opacity: 1;
        background: #2b88eb;
      }
      .drawer[data-theme='light'] { color-scheme: light; }
      .drawer[data-theme='dark'] { color-scheme: dark; }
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
        background: linear-gradient(to bottom, light-dark(#fff9, #fff2), transparent 48%),
          color-mix(in srgb, var(--panel-paper) max(82%, var(--panel-tint)), transparent);
        backdrop-filter: blur(min(12px, var(--panel-blur) * 4)) saturate(135%);
        color: light-dark(#111827, #f3f4f6);
        box-shadow:
          0 0 0 .6px light-dark(#0f172a21, #ffffff24),
          0 5px 16px -5px light-dark(#0f172a38, #0009),
          inset 0 1px 1px light-dark(#fffe, #fff3);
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
    document.documentElement.append(host);

    const applyGlass = ({ blur = DEFAULT_APPEARANCE.blur, opacity = DEFAULT_APPEARANCE.opacity }: typeof DEFAULT_APPEARANCE) => {
      drawer.style.setProperty('--panel-blur', `${blur}px`);
      drawer.style.setProperty('--panel-tint', `${Math.min(100, 50 + opacity * 100)}%`);
    };
    let width = DEFAULT_OVERLAY_WIDTH;
    let open = false;
    let lastActivity = Date.now();
    const activity = () => { lastActivity = Date.now(); };
    const activityEvents = ['pointerdown', 'keydown', 'input', 'scroll', 'wheel'];
    function trackActivity(next: boolean) {
      activity();
      for (const event of activityEvents) {
        if (next) window.addEventListener(event, activity, { capture: true, passive: true });
        else window.removeEventListener(event, activity, true);
      }
    }
    let loadedTabId: number | null = null;
    let tipTimer: number | undefined;

    const applyTheme = (mode?: ThemeMode) => {
      const normalized = normalizeThemeMode(mode);
      if (normalized === 'system') drawer.removeAttribute('data-theme');
      else drawer.dataset.theme = normalized;
    };

    const applyWidth = (next: unknown) => {
      width = clampOverlayWidth(next);
      drawer.style.setProperty('--panel-w', `${width}px`);
      handle.setAttribute('aria-valuenow', String(width));
    };

    // A newly navigated frame still belongs to the host page. Persist in
    // the extension worker even if the panel has not finished loading yet.
    const persistWidth = () => {
      const message: OverlayWidthMessage = { type: 'overlay:save-width', width };
      void browser.runtime.sendMessage(message).catch(() => {});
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

    let opening: Promise<boolean> | undefined;
    const ensureFrame = async (tabId: number) => {
      if (loadedTabId === tabId) return true;
      const data = await browser.runtime.sendMessage({type:'overlay:ticket'}).catch(()=>null);
      if (data?.tabId !== tabId || !data.ticket || !host.isConnected) return false;
      loadedTabId = tabId;
      iframe.src = browser.runtime.getURL(`/sidepanel.html?mode=floating&tabId=${tabId}#${data.ticket}`);
      return true;
    };

    const setOpen = (next: boolean, tabId?: number, theme?: ThemeMode, savedWidth?: number) => {
      if (theme !== undefined) applyTheme(theme);
      if (next && !open && savedWidth !== undefined) applyWidth(savedWidth);
      if (next && tabId !== undefined) opening ??= ensureFrame(tabId).finally(() => { opening = undefined; });
      if (open !== next) trackActivity(next);
      open = next;
      if (!next) hideTip();
      drawer.dataset.open = next ? 'true' : 'false';
    };

    handle.addEventListener('dblclick', () => {
      applyWidth(DEFAULT_OVERLAY_WIDTH);
      persistWidth();
    });

    handle.addEventListener('keydown', event => {
      let next: number | null = null;
      if (event.key === 'ArrowLeft') next = width + 24;
      else if (event.key === 'ArrowRight') next = width - 24;
      else if (event.key === 'Home') next = MAX_OVERLAY_WIDTH;
      else if (event.key === 'End') next = MIN_OVERLAY_WIDTH;
      if (next === null) return;
      event.preventDefault();
      applyWidth(next);
      persistWidth();
    });

    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      const startX = event.clientX;
      const startW = width;
      handle.setPointerCapture(event.pointerId);
      drawer.classList.add('is-resizing');
      const onMove = (ev: PointerEvent) => {
        applyWidth(startW + startX - ev.clientX);
      };
      const onUp = () => {
        drawer.classList.remove('is-resizing');
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
        handle.removeEventListener('pointercancel', onUp);
        handle.removeEventListener('lostpointercapture', onUp);
        if (width !== startW) persistWidth();
      };
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
      handle.addEventListener('pointercancel', onUp);
      handle.addEventListener('lostpointercapture', onUp);
    });


    const onRuntimeMessage: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (msg: OverlayTabMessage, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'overlay:ping') {
        sendResponse({ ok: true, open, lastActivity });
        return true;
      }
      if (msg.type === 'overlay:theme' || msg.type === 'overlay:open' || msg.type === 'overlay:toggle') {
        applyGlass(msg);
      }
      if (msg.type === 'overlay:theme') {
        applyTheme(msg.theme);
        sendResponse({ ok: true, open });
        return true;
      }
      if (msg.type === 'overlay:open' || msg.type === 'overlay:toggle') {
        setOpen(msg.type === 'overlay:open' || !open, msg.tabId, msg.theme, msg.width);
        if (open && opening) {
          const finish = (ok: boolean) => {
            if (!ok) setOpen(false);
            sendResponse({ ok, open });
          };
          void opening.then(finish, () => finish(false));
        } else sendResponse({ok:true, open});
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
      trackActivity(false);
      hideTip();
      browser.runtime.onMessage.removeListener(onRuntimeMessage);
      host.remove();
    });
  },
});
