import { deliverSelection } from '../lib/selection-delivery';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { lookupMessage, translationLookup } from '../../../shared/translation-web.ts';
import { LiquidGlassController } from '../../../shared/liquid-glass-engine.ts';
import highlights from '../../../shared/glass-highlights.css?inline';
import type { TranslationResult } from '../../../shared/protocol.ts';
import { HIGHLIGHT_COLORS, MAX_QUOTE_CHARS, sourceUrl } from '../../../shared/protocol.ts';
import type { Annotation, AppearanceSettings, BackgroundRequest, HighlightColor, ReaderRequest, RequestResult } from '../../../shared/protocol.ts';
import { anchorFor, locator, textIndex } from '../lib/anchors';
import { capturePage } from '../lib/capture';
import { errorMessage, respond, unwrap } from '../lib/api';

const SWATCHES: Record<HighlightColor, { label: string; dot: string; ring: string }> = {
  amber: { label: '琥珀黄高亮', dot: '#f0b429', ring: 'rgba(240, 180, 41, 0.34)' },
  sage: { label: '苔藓绿高亮', dot: '#28a96e', ring: 'rgba(40, 169, 110, 0.34)' },
  sky: { label: '晴空蓝高亮', dot: '#2b88eb', ring: 'rgba(43, 136, 235, 0.34)' },
  rose: { label: '珊瑚红高亮', dot: '#e45c70', ring: 'rgba(228, 92, 112, 0.34)' },
};

const ICON_COMMENT = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 10h8"/><path d="M8 14h5"/></svg>';
const ICON_AI = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2c1.15 4.55 4.25 7.65 8.8 8.8-4.55 1.15-7.65 4.25-8.8 8.8-1.15-4.55-4.25-7.65-8.8-8.8 4.55-1.15 7.65-4.25 8.8-8.8Z"/><circle cx="12" cy="12" r="1.45" fill="currentColor" stroke="none"/></svg>';

export default defineContentScript({
  // Injected for the current tab or registered for sites the user approved.
  matches: [],
  registration: 'runtime',
  main(ctx) {
    if (!document.body || document.querySelector('pellucid-tools')) return;
    const element = document.createElement('pellucid-tools');
    const shadow = element.attachShadow({ mode: 'closed' });

    const toolbar = document.createElement('div');
    toolbar.className = 'bar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', '批注工具栏');
    toolbar.hidden = true;

    const swatches = document.createElement('div');
    swatches.className = 'swatches';
    const colorButtons = new Map<HighlightColor, HTMLButtonElement>();
    for (const color of HIGHLIGHT_COLORS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch';
      btn.dataset.color = color;
      btn.setAttribute('aria-label', SWATCHES[color].label);
      btn.dataset.tooltip = SWATCHES[color].label;
      btn.style.setProperty('--dot', SWATCHES[color].dot);
      btn.style.setProperty('--ring', SWATCHES[color].ring);
      swatches.append(btn);
      colorButtons.set(color, btn);
    }

    const divider = document.createElement('span');
    divider.className = 'divider';

    const commentBtn = document.createElement('button');
    commentBtn.type = 'button';
    commentBtn.className = 'action comment';
    commentBtn.dataset.tooltip = '添加批注';
    commentBtn.setAttribute('aria-label', '添加批注');
    commentBtn.innerHTML = ICON_COMMENT;

    const askBtn = document.createElement('button');
    askBtn.type = 'button';
    askBtn.className = 'action ai';
    askBtn.dataset.tooltip = '向 AI 提问';
    askBtn.setAttribute('aria-label', '向 AI 提问');
    askBtn.innerHTML = ICON_AI;

    const status = document.createElement('span');
    status.className = 'status';
    status.setAttribute('role', 'status');

    const translation = document.createElement('div');
    translation.className = 'translation';
    translation.hidden = true;
    translation.setAttribute('role', 'status');
    toolbar.append(swatches, divider, commentBtn, askBtn, status, translation);

    const tooltip = document.createElement('div');
    tooltip.className = 'ext-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;

    shadow.append(toolbar, tooltip);
    document.body.append(element);

    const lgController = new LiquidGlassController(shadow, 'ext-lg', false);
    lgController.attach(toolbar, 'toolbar');
    lgController.attach(tooltip, 'chip');

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host {
        all: initial;
        --glass-lens: initial;
        --lg-scatter: 4px;
        --glass-alpha: 0.14;
        --glass-blur: 2px;
        --toolbar-glass-blur: 2px;
      }
      @keyframes popIn {
        from { opacity: 0; transform: translateY(5px) scale(0.95); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes tipIn {
        from { opacity: 0; transform: translateY(3px); }
        to { opacity: 1; transform: none; }
      }
      .bar,
      .ext-tooltip {
        --lg-tint-color: #ffffff;
        --lg-thin: 0.06;
        --lg-dense: 0.22;
        --lg-sat: 1.8;
        --lg-bri: 0.99;
        --lg-ink: rgba(0, 0, 0, 0.86);
        --lg-blend: multiply;
        --lg-rim-top-a: 1;
        --lg-rim-bot-a: 0.6;
        --lg-rim-hair-a: 0.30;
        --lg-rim-off: 1.5px;
        --lg-rim-blur: 1px;
        --lg-rim-spread: -1px;
        --lg-out-hair-a: 0.12;
        --lg-out-glow-a: 0.12;
        --lg-out-deep-a: 0.14;
        --lg-key-a: 0.46;
        --lg-fill-a: 0.23;
        --lg-k: calc(var(--glass-alpha, 0.14) / 0.14);
        --lg-veil-k: min(1, var(--lg-k));
        --lg-tint-a: min(
          0.94,
          max(
            calc(var(--lg-floor, 0) * var(--lg-veil-k) * 0.65),
            calc((var(--lg-thin) + (var(--lg-dense) - var(--lg-thin)) * var(--lg-density, 0.5)) * var(--lg-k))
          )
        );
        --lg-base-filter:
          blur(var(--glass-blur, 2px))
          saturate(var(--lg-sat))
          brightness(calc(1 + (var(--lg-bri) - 1) * var(--lg-veil-k)))
          saturate(var(--lg-keep, 1));
        isolation: isolate;
        background: color-mix(in srgb, var(--lg-tint-color) calc(var(--lg-tint-a) * 100%), transparent);
        -webkit-backdrop-filter: var(--lg-base-filter);
        backdrop-filter: var(--lg-base-filter) var(--glass-lens, blur(var(--lg-scatter)));
        box-shadow:
          inset var(--lg-rim-off) var(--lg-rim-off) var(--lg-rim-blur) var(--lg-rim-spread) rgb(255 255 255 / var(--lg-rim-top-a)),
          inset calc(-1 * var(--lg-rim-off)) calc(-1 * var(--lg-rim-off)) var(--lg-rim-blur) var(--lg-rim-spread) rgb(255 255 255 / var(--lg-rim-bot-a)),
          inset 0 0 0 0.5px rgb(255 255 255 / var(--lg-rim-hair-a)),
          0 0 0 0.5px rgb(0 0 0 / var(--lg-out-hair-a)),
          0 4px 16px rgb(0 0 0 / var(--lg-out-glow-a)),
          0 16px 38px -8px rgb(0 0 0 / var(--lg-out-deep-a)),
          inset 2px 3px 5px -2px rgb(250 252 255 / calc(var(--lg-key-a) * var(--lg-veil-k))),
          inset -2px -3px 5px -2px rgb(218 237 255 / calc(var(--lg-fill-a) * var(--lg-veil-k)));
        color: var(--lg-ink);
      }
      .bar {
        position: fixed; z-index: 2147483647; display: flex; align-items: center; gap: 4px;
        padding: 6px 8px; border-radius: 999px; border: 0;
        font: 500 13px/1.35 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
        font-feature-settings: 'cv11', 'ss03', 'calt';
        animation: popIn 160ms cubic-bezier(0.22, 1.28, 0.36, 1);
      }
      ${highlights}
      .bar > * { position: relative; z-index: 1; }
      .bar .action svg { mix-blend-mode: var(--lg-blend); }
      .bar[hidden], .action[hidden] { display: none; }
      .bar:has(.translation:not([hidden])) { box-sizing: border-box; width: min(350px, calc(100vw - 16px)); flex-wrap: wrap; border-radius: 18px; padding: 7px 10px; }
      .bar:has(.translation:not([hidden])) .swatches { margin-inline-end: auto; }
      .bar:has(.translation:not([hidden])) .divider, .status:empty { display: none; }
      .translation { flex: 0 0 100%; box-sizing: border-box; padding: 7px 4px 3px; border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); max-height: min(30vh, 12rem); overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; font-size: 14px; line-height: 1.55; }

      .swatches { display: flex; align-items: center; gap: 6px; padding: 0 4px; }
      .swatch {
        width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; cursor: pointer;
        background: radial-gradient(circle at 32% 28%, color-mix(in srgb, #fff 42%, var(--dot)) 0%, var(--dot) 58%, color-mix(in srgb, var(--dot) 84%, #000) 100%);
        box-shadow: inset 0 1px 1.5px rgba(255, 255, 255, 0.65), 0 1px 2px rgba(15, 23, 42, 0.22);
        transition: transform 150ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .swatch:hover:not(:disabled) {
        transform: scale(1.18);
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.70), 0 0 0 3.5px var(--ring);
      }
      .swatch:active:not(:disabled) { transform: scale(0.94); }
      .swatch[aria-pressed='true'] {
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.65), 0 0 0 2px #fff, 0 0 0 3.5px var(--dot);
      }

      .divider { width: 1px; height: 16px; margin: 0 2px; background: rgba(15, 23, 42, 0.12); flex-shrink: 0; }

      .action {
        display: inline-flex; align-items: center; justify-content: center;
        width: 30px; height: 30px; padding: 0; border: 0; border-radius: 50%;
        background: transparent; color: inherit; cursor: pointer;
        transition:
          background-color 150ms cubic-bezier(0.22, 1, 0.36, 1),
          color 150ms cubic-bezier(0.22, 1, 0.36, 1),
          box-shadow 150ms cubic-bezier(0.22, 1, 0.36, 1),
          transform 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .action.comment:hover:not(:disabled) {
        transform: scale(1.12);
        background: rgba(240, 180, 41, 0.20);
        color: #9a5b00;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 0 0 1px rgba(240, 180, 41, 0.35);
      }
      .action.ai:hover:not(:disabled) {
        transform: scale(1.12);
        background: rgba(43, 136, 235, 0.18);
        color: #0b5ec9;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.8), 0 0 0 1px rgba(43, 136, 235, 0.35);
      }
      .action:active:not(:disabled) { transform: scale(0.93); }
      button:disabled { opacity: 0.44; cursor: default; }
      button:focus-visible { outline: 2px solid #2b88eb; outline-offset: 2px; }
      .status:not(:empty) { padding: 0 6px 0 4px; font-size: 12px; font-weight: 500; color: rgba(15, 23, 42, 0.68); max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

      .ext-tooltip {
        position: fixed;
        z-index: 2147483647;
        pointer-events: none;
        padding: 6px 11px;
        border-radius: 10px;
        border: 0;
        font: 500 12px/1.4 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        white-space: nowrap;
        animation: tipIn 140ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ext-tooltip[hidden] { display: none; }

      .bar[data-theme='dark'],
      .bar[data-glass-kind='dark'],
      .ext-tooltip[data-theme='dark'],
      .ext-tooltip[data-glass-kind='dark'] {
        --lg-tint-color: rgb(20 20 24);
        --lg-thin: 0.16;
        --lg-dense: 0.38;
        --lg-sat: 1.6;
        --lg-bri: 0.8;
        --lg-ink: rgba(255, 255, 255, 0.94);
        --lg-blend: plus-lighter;
        --lg-rim-top-a: 0.46;
        --lg-rim-bot-a: 0.18;
        --lg-rim-hair-a: 0.08;
        --lg-rim-off: 1px;
        --lg-rim-blur: 0.5px;
        --lg-rim-spread: -0.5px;
        --lg-out-hair-a: 0.28;
        --lg-out-glow-a: 0.26;
        --lg-out-deep-a: 0.48;
        --lg-key-a: 0.29;
        --lg-fill-a: 0.17;
      }
      .bar[data-glass-kind='light'],
      .ext-tooltip[data-glass-kind='light'] {
        --lg-tint-color: #ffffff;
        --lg-thin: 0.06;
        --lg-dense: 0.22;
        --lg-sat: 1.8;
        --lg-bri: 0.99;
        --lg-ink: rgba(0, 0, 0, 0.86);
        --lg-blend: multiply;
        --lg-rim-top-a: 1;
        --lg-rim-bot-a: 0.6;
        --lg-rim-hair-a: 0.30;
        --lg-rim-off: 1.5px;
        --lg-rim-blur: 1px;
        --lg-rim-spread: -1px;
        --lg-out-hair-a: 0.12;
        --lg-out-glow-a: 0.12;
        --lg-out-deep-a: 0.14;
        --lg-key-a: 0.46;
        --lg-fill-a: 0.23;
      }
      .bar[data-theme='dark'] .divider,
      .bar[data-glass-kind='dark'] .divider { background: linear-gradient(180deg, transparent, rgba(255, 255, 255, 0.20) 25%, rgba(255, 255, 255, 0.20) 75%, transparent); }
      .bar[data-theme='dark'] .swatch[aria-pressed='true'],
      .bar[data-glass-kind='dark'] .swatch[aria-pressed='true'] {
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.55), 0 0 0 2px #181b22, 0 0 0 3.5px var(--dot);
      }
      .bar[data-theme='dark'] .action.comment:hover:not(:disabled),
      .bar[data-glass-kind='dark'] .action.comment:hover:not(:disabled) {
        background: rgba(240, 180, 41, 0.24);
        color: #fde08d;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(240, 180, 41, 0.42);
      }
      .bar[data-theme='dark'] .action.ai:hover:not(:disabled),
      .bar[data-glass-kind='dark'] .action.ai:hover:not(:disabled) {
        background: rgba(56, 161, 255, 0.24);
        color: #93d0ff;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(56, 161, 255, 0.42);
      }
      .bar[data-theme='dark'] .status,
      .bar[data-glass-kind='dark'] .status { color: rgba(235, 240, 248, 0.76); }

      @media (prefers-color-scheme: dark) {
        .bar:not([data-theme='light']):not([data-glass-kind='light']),
        .ext-tooltip:not([data-theme='light']):not([data-glass-kind='light']) {
          --lg-tint-color: rgb(20 20 24);
          --lg-thin: 0.16;
          --lg-dense: 0.38;
          --lg-sat: 1.6;
          --lg-bri: 0.8;
          --lg-ink: rgba(255, 255, 255, 0.94);
          --lg-blend: plus-lighter;
          --lg-rim-top-a: 0.46;
          --lg-rim-bot-a: 0.18;
          --lg-rim-hair-a: 0.08;
          --lg-rim-off: 1px;
          --lg-rim-blur: 0.5px;
          --lg-rim-spread: -0.5px;
          --lg-out-hair-a: 0.28;
          --lg-out-glow-a: 0.26;
          --lg-out-deep-a: 0.48;
          --lg-key-a: 0.29;
          --lg-fill-a: 0.17;
        }
        .bar:not([data-theme='light']):not([data-glass-kind='light']) .divider { background: rgba(255, 255, 255, 0.18); }
        .bar:not([data-theme='light']):not([data-glass-kind='light']) .swatch[aria-pressed='true'] {
          box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.55), 0 0 0 2px #181b22, 0 0 0 3.5px var(--dot);
        }
        .bar:not([data-theme='light']):not([data-glass-kind='light']) .action.comment:hover:not(:disabled) {
          background: rgba(240, 180, 41, 0.24);
          color: #fde08d;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(240, 180, 41, 0.42);
        }
        .bar:not([data-theme='light']):not([data-glass-kind='light']) .action.ai:hover:not(:disabled) {
          background: rgba(56, 161, 255, 0.24);
          color: #93d0ff;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(56, 161, 255, 0.42);
        }
        .bar:not([data-theme='light']):not([data-glass-kind='light']) .status { color: rgba(235, 240, 248, 0.76); }
      }
      @media (prefers-reduced-transparency: reduce), (forced-colors: active) {
        .bar, .ext-tooltip {
          background: var(--lg-tint-color);
          backdrop-filter: none;
          box-shadow: inset 0 0 0 1px color-mix(in srgb, currentColor 22%, transparent);
        }
        .bar .action svg { mix-blend-mode: normal; }
      }
      @media (prefers-reduced-motion: reduce) {
        .bar, .ext-tooltip, .bar * { animation: none; transition: none; }
      }
    `);
    shadow.adoptedStyleSheets = [sheet];

    const highlightSheet = new CSSStyleSheet();
    highlightSheet.replaceSync(`
      ::highlight(pellucid-amber) { background-color: rgba(245, 200, 66, 0.42); color: inherit; }
      ::highlight(pellucid-sage)  { background-color: rgba(96, 194, 134, 0.36); color: inherit; }
      ::highlight(pellucid-sky)   { background-color: rgba(96, 174, 245, 0.36); color: inherit; }
      ::highlight(pellucid-rose)  { background-color: rgba(238, 126, 144, 0.36); color: inherit; }
      ::highlight(pellucid-cite)  { background-color: rgba(43, 136, 235, 0.40); color: inherit; }
    `);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, highlightSheet];

    const highlightSets = new Map<HighlightColor, Highlight>();
    for (const color of HIGHLIGHT_COLORS) {
      const set = new Highlight();
      CSS.highlights.set(`pellucid-${color}`, set);
      highlightSets.set(color, set);
    }

    let selected: Range | null = null;
    let activeEntry: Annotation | null = null;
    let activeColor: HighlightColor = 'amber';
    let entries: Annotation[] = [];
    let rendered: Array<{ entry: Annotation; range: Range }> = [];
    let page = sourceUrl(location.href);
    let requestNumber = 0;
    let busy = false;
    let redrawTimer: number | undefined;
    let retryDelay = 600;
    let statusTimer: number | undefined;
    let locateTimer: number | undefined;
    let scrollFrame = 0;
    let lastHref = location.href;
    let translateSelection = false;
    let translationText = '';
    let translationTimer: number | undefined;
    let translationVersion = 0;

    function updateTranslation(text: string, retry = false) {
      if (!retry && text === translationText) return;
      translationText = text;
      const version = ++translationVersion;
      clearTimeout(translationTimer);
      translation.hidden = !text;
      if (!text) return;
      if (text.length > MAX_QUOTE_CHARS) { translation.textContent = '请选择不超过 3,000 字的正文'; return; }
      translation.textContent = '翻译中…';
      translationTimer = window.setTimeout(async () => {
        try {
          const data = await message<TranslationResult>({ type: 'page:translate', text });
          if (version !== translationVersion) return;
          if ('translation' in data) translation.textContent = data.translation;
          else {
            const lookup = translationLookup(data.lookup, text, false);
            const link = document.createElement('a');
            link.href = lookup.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
            link.textContent = lookup.label + ' ↗';
            link.style.color = 'inherit';
            link.addEventListener('mousedown', event => event.preventDefault());
            if (lookup.copy) link.addEventListener('click', async event => {
              event.preventDefault();
              try { await navigator.clipboard.writeText(text); }
              catch { link.textContent = '无法复制 · 打开网页 ↗'; return; }
              window.open(lookup.url, '_blank', 'noopener,noreferrer');
            }, { once: true });
            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;align-items:baseline;gap:10px';
            if (data.reason !== 'no-entry' && data.reason !== 'verification') {
              const retry = document.createElement('button');
              retry.type = 'button'; retry.textContent = '重试';
              retry.style.cssText = 'border:0;background:transparent;color:inherit;font:inherit;text-decoration:underline;padding:0;cursor:pointer';
              retry.addEventListener('mousedown', e => e.preventDefault());
              retry.addEventListener('click', e => { if (e.isTrusted) updateTranslation(text,true); });
              actions.append(retry);
            }
            actions.append(link);
            translation.replaceChildren(lookupMessage(data.reason), actions);
          }
        } catch (err) {
          if (version !== translationVersion) return;
          translation.textContent = errorMessage(err);
        }
        if (selected && !toolbar.hidden) positionAt(selected.getBoundingClientRect());
      }, 350);
    }

    let tipTimer: number | undefined;
    let tipTarget: HTMLElement | null = null;
    const hideTooltip = () => {
      clearTimeout(tipTimer);
      tipTimer = undefined;
      tipTarget = null;
      tooltip.hidden = true;
    };
    const showTooltip = (target: HTMLElement) => {
      const text = target.dataset.tooltip?.trim();
      if (!text) return;
      clearTimeout(tipTimer);
      tipTarget = target;
      tipTimer = window.setTimeout(() => {
        if (tipTarget !== target || toolbar.hidden) return;
        tooltip.textContent = text;
        tooltip.hidden = false;
        const rect = target.getBoundingClientRect();
        const box = tooltip.getBoundingClientRect();
        const left = Math.max(8, Math.min(innerWidth - box.width - 8, Math.round(rect.left + rect.width / 2 - box.width / 2)));
        const above = rect.top - box.height - 8;
        const top = above >= 8 ? Math.round(above) : Math.round(Math.min(innerHeight - box.height - 8, rect.bottom + 8));
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
        lgController.updateSurface(tooltip);
      }, 180);
    };
    toolbar.addEventListener('pointerover', event => {
      const target = (event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tooltip]') : null);
      if (!target) { hideTooltip(); return; }
      if (target !== tipTarget) showTooltip(target);
    });
    toolbar.addEventListener('pointerout', event => {
      if (!tipTarget) return;
      const next = event.relatedTarget;
      if (next instanceof Node && tipTarget.contains(next)) return;
      hideTooltip();
    });
    toolbar.addEventListener('pointerdown', hideTooltip);

    function applyAppearance(next: AppearanceSettings) {
      translateSelection = next.translateSelection === true;
      if (!translateSelection) updateTranslation('');
      element.style.setProperty('--glass-alpha', String(next.opacity));
      element.style.setProperty('--glass-blur', `${next.blur}px`);
      // The shadow tree does not inherit the desktop sheet's @property registration.
      element.style.setProperty('--lg-scatter', `${Math.min(4, next.blur * 2)}px`);
      element.style.setProperty('--toolbar-glass-blur', `${next.blur}px`);
      if (next.theme === 'light' || next.theme === 'dark') {
        toolbar.dataset.theme = next.theme;
        tooltip.dataset.theme = next.theme;
      } else {
        toolbar.removeAttribute('data-theme');
        tooltip.removeAttribute('data-theme');
      }
      lgController.refreshAll();
    }

    function redraw() {
      for (const set of highlightSets.values()) set.clear();
      rendered = [];
      if (!entries.length) return;
      const locate = locator(textIndex());
      for (const entry of entries) {
        if (entry.anchor.chat || entry.anchor.note) continue;
        const range = locate(entry.anchor);
        if (!range) continue;
        highlightSets.get(entry.color || 'amber')?.add(range);
        rendered.push({ entry, range });
      }
    }

    async function message<T>(data: BackgroundRequest) {
      return unwrap(await browser.runtime.sendMessage(data) as RequestResult<T>);
    }

    async function refresh() {
      retryDelay = 600;
      const number = ++requestNumber;
      const url = sourceUrl(location.href);
      if (url !== page) {
        page = url;
        entries = [];
        activeEntry = null;
        for (const set of highlightSets.values()) set.clear();
        rendered = [];
        toolbar.hidden = true;
      }
      const data = await message<{ sourceId: string | null; annotations: Annotation[] }>({ type: 'page:annotations' }).catch(() => null);
      if (data && number === requestNumber && sourceUrl(location.href) === url && !ctx.isInvalid) {
        entries = data.annotations;
        redraw();
      }
    }

    function positionAt(rect: DOMRect, refreshGlass = true) {
      hideTooltip();
      if (!rect.width || rect.bottom < 0 || rect.top >= innerHeight) {
        toolbar.hidden = true;
        return;
      }
      if (refreshGlass) { clearTimeout(statusTimer); status.textContent = ''; }
      toolbar.hidden = false;
      const width = toolbar.offsetWidth || 184;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, innerWidth - width - 8));
      const above = rect.top - toolbar.offsetHeight - 8;
      const top = above >= 8 ? above : Math.max(8, Math.min(rect.bottom + 8, innerHeight - toolbar.offsetHeight - 8));
      toolbar.style.left = `${left}px`;
      toolbar.style.top = `${top}px`;
      if (refreshGlass) lgController.updateSurface(toolbar);
    }

    function setMode(entry: Annotation | null) {
      if (entry) updateTranslation('');
      activeEntry = entry;
      askBtn.hidden = Boolean(entry);
      for (const [color, btn] of colorButtons) {
        btn.setAttribute('aria-pressed', String(entry ? (entry.color || 'amber') === color : false));
      }
    }

    function setDisabled(disabled: boolean) {
      busy = disabled;
      commentBtn.disabled = askBtn.disabled = disabled;
      for (const btn of colorButtons.values()) btn.disabled = disabled;
    }

    let selectingWithPointer = false;
    ctx.addEventListener(window, 'pointerdown', event => {
      if (!(event instanceof PointerEvent) || event.button !== 0 || event.composedPath().includes(element)) return;
      selectingWithPointer = true;
      if (!busy) toolbar.hidden = true;
      updateTranslation('');
    }, true);
    const finishSelection = () => {
      if (!selectingWithPointer) return;
      selectingWithPointer = false;
      showSelection();
    };
    ctx.addEventListener(window, 'pointerup', finishSelection, true);
    ctx.addEventListener(window, 'pointercancel', finishSelection, true);
    ctx.addEventListener(window, 'blur', () => { selectingWithPointer = false; });
    function showSelection() {
      if (busy || selectingWithPointer) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      if (!range || document.activeElement?.closest('input, textarea, [contenteditable]:not([contenteditable=false])') || !range.toString().trim()) {
        updateTranslation('');
        selected = null;
        if (!activeEntry) toolbar.hidden = true;
        return;
      }
      setMode(null);
      selected = range.cloneRange();
      updateTranslation(!selectingWithPointer && translateSelection ? range.toString().trim() : '');
      positionAt(range.getBoundingClientRect());
    }

    function flashStatus(text: string, hideDelay = 1_400) {
      status.textContent = text;
      clearTimeout(statusTimer);
      statusTimer = window.setTimeout(() => { toolbar.hidden = true; activeEntry = null; }, hideDelay);
    }

    async function saveNew(options: { color?: HighlightColor; open?: 'comment' | 'ask' }) {
      if (!selected || busy) return;
      setDisabled(true);
      status.textContent = options.open === 'ask' ? '正在打开问答…' : '保存中…';
      try {
        const anchor = anchorFor(selected, textIndex());
        if (!anchor) throw new Error('请选择不超过 3,000 字的正文');
        if (options.open === 'ask') {
          const request: BackgroundRequest = { type: 'page:ask', url: location.href, selection: anchor };
          await deliverSelection(() => browser.runtime.sendMessage(request) as Promise<RequestResult<unknown> | undefined>);
          flashStatus('已发往问答');
          return;
        }
        const capture = capturePage(anchor.exact);
        const color = options.color ?? activeColor;
        const id = cryptoId();
        activeColor = color;
        capture.annotation = { id, anchor, color };
        const result = await message<{ queued: boolean }>({ type: 'page:capture', capture, open: options.open });
        requestNumber++;
        entries.push({ id, anchor, color, comment: '', versionId: '' });
        redraw();
        window.getSelection()?.removeAllRanges();
        flashStatus(result.queued ? '待同步' : options.open === 'comment' ? '已打开批注' : '已高亮');
      } catch (error) {
        flashStatus(errorMessage(error), 2_600);
      } finally {
        setDisabled(false);
      }
    }

    async function editExisting(action: 'color' | 'comment', color?: HighlightColor) {
      if (!activeEntry || busy) return;
      const target = activeEntry;
      setDisabled(true);
      try {
        await message({ type: 'page:annotation-action', annotationId: target.id, action, color });
        if (action === 'color' && color) {
          activeColor = color;
          entries = entries.map(item => item.id === target.id ? { ...item, color } : item);
          redraw();
          flashStatus('已换色', 1_000);
        } else {
          toolbar.hidden = true;
          activeEntry = null;
        }
      } catch (error) {
        flashStatus(errorMessage(error), 2_600);
      } finally {
        setDisabled(false);
      }
    }

    function onDocumentClick(event: MouseEvent) {
      if (!event.isTrusted || busy || event.composedPath().includes(element)) return;
      const selection = window.getSelection();
      if (event.detail < 2 && selection && !selection.isCollapsed && selection.toString().trim()) return;
      const hit = rendered.find(({ range }) => {
        for (const rect of range.getClientRects()) {
          if (event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
            return true;
          }
        }
        return false;
      });
      if (hit) {
        selected = null;
        setMode(hit.entry);
        if (event.detail >= 2) { selection?.removeAllRanges(); void editExisting('comment'); return; }
        positionAt(hit.range.getBoundingClientRect());
      } else if (activeEntry) {
        activeEntry = null;
        toolbar.hidden = true;
      }
    }

    for (const [color, btn] of colorButtons) {
      btn.addEventListener('mousedown', event => event.preventDefault());
      btn.addEventListener('click', event => {
        if (!event.isTrusted) return;
        if (activeEntry) void editExisting('color', color);
        else void saveNew({ color });
      });
    }
    for (const btn of [commentBtn, askBtn]) {
      btn.addEventListener('mousedown', event => event.preventDefault());
    }
    commentBtn.addEventListener('click', event => {
      if (!event.isTrusted) return;
      if (activeEntry) void editExisting('comment');
      else void saveNew({ color: activeColor, open: 'comment' });
    });
    askBtn.addEventListener('click', event => { if (event.isTrusted) void saveNew({ open: 'ask' }); });

    const onScroll = () => {
      if (activeEntry) { toolbar.hidden = true; return; }
      if (!selected || scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (!selected || busy) return;
        const selection = window.getSelection();
        const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
        if (!range) { selected = null; toolbar.hidden = true; return; }
        positionAt(range.getBoundingClientRect(), false);
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !toolbar.hidden) {
        toolbar.hidden = true;
        selected = null;
        activeEntry = null;
        hideTooltip();
      }
    };
    document.addEventListener('selectionchange', showSelection);
    document.addEventListener('click', onDocumentClick);
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    ctx.addEventListener(window, 'wxt:locationchange', () => { lastHref = location.href; void refresh(); });
    const observer = new MutationObserver(mutations => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        if (sourceUrl(lastHref) !== page) { void refresh(); return; }
      }
      if (!entries.length || redrawTimer !== undefined) return;
      // Avoid rescanning the full DOM on live timers/streams when all existing highlight ranges are still connected
      const pageEntriesCount = entries.filter(e => !e.anchor.chat && !e.anchor.note).length;
      const missingOrDetached = rendered.length < pageEntriesCount
        || rendered.some(r => !r.range.startContainer.isConnected || !r.range.endContainer.isConnected);
      if (!missingOrDetached) return;
      const relevant = mutations.some(m => m.target !== element && !element.contains(m.target));
      if (!relevant) return;
      redrawTimer = window.setTimeout(() => {
        redrawTimer = undefined;
        const previous = rendered.length;
        redraw();
        retryDelay = rendered.length > previous ? 600 : Math.min(30000,retryDelay*2);
      }, retryDelay);
    });
    observer.observe(document.body, { childList: true, subtree: true });

    const listener: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (raw, sender, sendResponse) => {
      const value = raw as ReaderRequest;
      if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('')) || !value?.type?.startsWith('reader:')) return;
      async function handle() {
        if (value.type === 'reader:status') return true;
        if (value.type === 'reader:detach') { ctx.notifyInvalidated(); return true; }
        if (value.type === 'reader:capture') return capturePage();
        if (value.type === 'reader:refresh') return refresh();
        if (value.type === 'reader:appearance') { applyAppearance(value.appearance); return true; }
        const range = locator(textIndex())(value.anchor);
        if (!range) return false;
        range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        CSS.highlights.set('pellucid-cite', new Highlight(range));
        clearTimeout(locateTimer);
        locateTimer = window.setTimeout(() => { CSS.highlights.delete('pellucid-cite'); }, 4200);
        return true;
      }
      return respond(handle(), sendResponse);
    };
    browser.runtime.onMessage.addListener(listener);
    ctx.onInvalidated(() => {
      hideTooltip();
      updateTranslation('');
      browser.runtime.onMessage.removeListener(listener);
      document.removeEventListener('selectionchange', showSelection);
      document.removeEventListener('click', onDocumentClick);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKeyDown);
      observer.disconnect();
      cancelAnimationFrame(scrollFrame);
      clearTimeout(redrawTimer);
      clearTimeout(statusTimer);
      clearTimeout(locateTimer);
      lgController.dispose();
      element.remove();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(value => value !== highlightSheet);
      for (const color of HIGHLIGHT_COLORS) CSS.highlights.delete(`pellucid-${color}`);
      CSS.highlights.delete('pellucid-cite');
    });
    void message<AppearanceSettings>({ type: 'page:appearance' }).then(applyAppearance).catch(() => {});
    void refresh();
  },
});

function cryptoId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const value = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}
