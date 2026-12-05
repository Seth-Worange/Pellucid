import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { lookupMessage, translationLookup } from '../../../shared/translation-web.ts';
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
  // Each enabled site is registered by the side panel after the browser grants access.
  matches: [],
  registration: 'runtime',
  main(ctx) {
    if (!document.body || document.querySelector('pellucid-tools')) return;
    const element = document.createElement('pellucid-tools');
    const shadow = element.attachShadow({ mode: 'closed' });

    const toolbar = document.createElement('div');
    toolbar.className = 'bar';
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

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      :host {
        all: initial;
        --glass-alpha: 0.62;
        --glass-blur: 16px;
      }
      @keyframes popIn {
        from { opacity: 0; transform: translateY(4px) scale(0.96); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      @keyframes tipIn {
        from { opacity: 0; transform: translateY(3px); }
        to { opacity: 1; transform: none; }
      }
      .bar {
        position: fixed; z-index: 2147483647; display: flex; align-items: center; gap: 4px;
        padding: 6px 8px; border-radius: 999px;
        background: rgba(255, 255, 255, var(--glass-alpha));
        -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(190%);
        backdrop-filter: blur(var(--glass-blur)) saturate(190%);
        border: 1px solid rgba(255, 255, 255, 0.70);
        box-shadow:
          0 12px 30px rgba(15, 23, 42, 0.14),
          0 2px 6px rgba(15, 23, 42, 0.07),
          0 0 0 0.5px rgba(15, 23, 42, 0.08),
          inset 0 1px 0 rgba(255, 255, 255, 0.92),
          inset 0 -1px 1px rgba(15, 23, 42, 0.06);
        color: #111827;
        font: 500 13px/1.35 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        text-rendering: optimizeLegibility;
        font-feature-settings: 'cv11', 'ss03', 'calt';
        animation: popIn 150ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .bar::after {
        content: ''; position: absolute; left: 10px; right: 10px; top: 1px; height: 42%; border-radius: 999px; pointer-events: none;
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.45) 0%, rgba(255, 255, 255, 0) 100%);
      }
      .bar > * { position: relative; z-index: 1; }
      .bar[hidden], .action[hidden] { display: none; }
      .bar:has(.translation:not([hidden])) { box-sizing: border-box; width: min(350px, calc(100vw - 16px)); flex-wrap: wrap; border-radius: 14px; }
      .bar:has(.translation:not([hidden])) .swatches { margin-inline-end: auto; }
      .bar:has(.translation:not([hidden])) .divider, .status:empty { display: none; }
      .translation { flex: 0 0 100%; box-sizing: border-box; padding: 7px 4px 3px; border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); max-height: min(30vh, 12rem); overflow: auto; overflow-wrap: anywhere; white-space: pre-wrap; font-size: 14px; line-height: 1.55; }

      .swatches { display: flex; align-items: center; gap: 6px; padding: 0 4px; }
      .swatch {
        width: 18px; height: 18px; padding: 0; border: 0; border-radius: 50%; cursor: pointer;
        background: var(--dot);
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.55), 0 1px 2px rgba(15, 23, 42, 0.18);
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
        padding: 6px 10px;
        border-radius: 9px;
        background: #ffffff;
        color: #111827;
        border: 1px solid rgba(15, 23, 42, 0.10);
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
        font: 500 12px/1.4 'Segoe UI Variable Text', 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Microsoft YaHei UI', 'PingFang SC', system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
        white-space: nowrap;
        animation: tipIn 140ms cubic-bezier(0.22, 1, 0.36, 1);
      }
      .ext-tooltip[hidden] { display: none; }

      .bar[data-theme='dark'] {
        background: rgba(24, 27, 35, var(--glass-alpha));
        border-color: rgba(255, 255, 255, 0.15);
        box-shadow:
          0 14px 36px rgba(0, 0, 0, 0.50),
          0 0 0 0.5px rgba(255, 255, 255, 0.08),
          inset 0 1px 0 rgba(255, 255, 255, 0.22),
          inset 0 -1px 1px rgba(0, 0, 0, 0.30);
        color: #f1f5f9;
      }
      .bar[data-theme='dark']::after {
        background: linear-gradient(180deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0) 100%);
      }
      .bar[data-theme='dark'] .divider { background: rgba(255, 255, 255, 0.16); }
      .bar[data-theme='dark'] .swatch[aria-pressed='true'] {
        box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.55), 0 0 0 2px #181b22, 0 0 0 3.5px var(--dot);
      }
      .bar[data-theme='dark'] .action.comment:hover:not(:disabled) {
        background: rgba(240, 180, 41, 0.22);
        color: #fde08d;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(240, 180, 41, 0.40);
      }
      .bar[data-theme='dark'] .action.ai:hover:not(:disabled) {
        background: rgba(56, 161, 255, 0.22);
        color: #93d0ff;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(56, 161, 255, 0.40);
      }
      .bar[data-theme='dark'] .status { color: rgba(235, 240, 248, 0.76); }
      .ext-tooltip[data-theme='dark'] {
        background: #1a1a1a;
        color: #efefef;
        border-color: rgba(255, 255, 255, 0.11);
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
      }

      @media (prefers-color-scheme: dark) {
        .bar:not([data-theme='light']) {
          background: rgba(24, 27, 35, var(--glass-alpha));
          border-color: rgba(255, 255, 255, 0.15);
          box-shadow:
            0 14px 36px rgba(0, 0, 0, 0.50),
            0 0 0 0.5px rgba(255, 255, 255, 0.08),
            inset 0 1px 0 rgba(255, 255, 255, 0.22),
            inset 0 -1px 1px rgba(0, 0, 0, 0.30);
          color: #f1f5f9;
        }
        .bar:not([data-theme='light'])::after {
          background: linear-gradient(180deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0) 100%);
        }
        .bar:not([data-theme='light']) .divider { background: rgba(255, 255, 255, 0.16); }
        .bar:not([data-theme='light']) .swatch[aria-pressed='true'] {
          box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.55), 0 0 0 2px #181b22, 0 0 0 3.5px var(--dot);
        }
        .bar:not([data-theme='light']) .action.comment:hover:not(:disabled) {
          background: rgba(240, 180, 41, 0.22);
          color: #fde08d;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(240, 180, 41, 0.40);
        }
        .bar:not([data-theme='light']) .action.ai:hover:not(:disabled) {
          background: rgba(56, 161, 255, 0.22);
          color: #93d0ff;
          box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 0 1px rgba(56, 161, 255, 0.40);
        }
        .bar:not([data-theme='light']) .status { color: rgba(235, 240, 248, 0.76); }
        .ext-tooltip:not([data-theme='light']) {
          background: #1a1a1a;
          color: #efefef;
          border-color: rgba(255, 255, 255, 0.11);
          box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
        }
      }
    `);
    shadow.adoptedStyleSheets = [sheet];

    const highlightSheet = new CSSStyleSheet();
    highlightSheet.replaceSync(`
      ::highlight(pellucid-amber) { background-color: rgba(245, 200, 66, 0.42); color: inherit; }
      ::highlight(pellucid-sage)  { background-color: rgba(96, 194, 134, 0.36); color: inherit; }
      ::highlight(pellucid-sky)   { background-color: rgba(96, 174, 245, 0.36); color: inherit; }
      ::highlight(pellucid-rose)  { background-color: rgba(238, 126, 144, 0.36); color: inherit; }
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
    let statusTimer: number | undefined;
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
      if (next.theme === 'light' || next.theme === 'dark') {
        toolbar.dataset.theme = next.theme;
        tooltip.dataset.theme = next.theme;
      } else {
        toolbar.removeAttribute('data-theme');
        tooltip.removeAttribute('data-theme');
      }
    }

    function redraw() {
      for (const set of highlightSets.values()) set.clear();
      rendered = [];
      if (!entries.length) return;
      const locate = locator(textIndex());
      for (const entry of entries) {
        if (entry.anchor.chat) continue;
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

    function positionAt(rect: DOMRect) {
      hideTooltip();
      if (!rect.width || rect.bottom < 0 || rect.top >= innerHeight) {
        toolbar.hidden = true;
        return;
      }
      clearTimeout(statusTimer);
      status.textContent = '';
      toolbar.hidden = false;
      const width = toolbar.offsetWidth || 184;
      const left = Math.max(8, Math.min(rect.left + rect.width / 2 - width / 2, innerWidth - width - 8));
      const above = rect.top - toolbar.offsetHeight - 8;
      const top = above >= 8 ? above : Math.max(8, Math.min(rect.bottom + 8, innerHeight - toolbar.offsetHeight - 8));
      toolbar.style.left = `${left}px`;
      toolbar.style.top = `${top}px`;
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
      if (busy) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      if (!range || !range.toString().trim()) {
        updateTranslation('');
        selected = null;
        if (!activeEntry) toolbar.hidden = true;
        return;
      }
      setMode(null);
      selected = range.cloneRange();
      updateTranslation(!selectingWithPointer && translateSelection && !document.activeElement?.closest('input, textarea, [contenteditable="true"]') ? range.toString().trim() : '');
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
      status.textContent = '保存中…';
      try {
        const anchor = anchorFor(selected, textIndex());
        if (!anchor) throw new Error('请选择不超过 3,000 字的正文');
        const capture = capturePage(anchor.exact);
        const color = options.color ?? activeColor;
        const id = options.open === 'ask' ? undefined : cryptoId();
        if (id) {
          activeColor = color;
          capture.annotation = { id, anchor, color };
        }
        const result = await message<{ queued: boolean; sourceId?: string }>({
          type: 'page:capture', capture, selection: options.open === 'ask' ? anchor : undefined, open: options.open,
        });
        if (id) {
          requestNumber++;
          entries.push({ id, anchor, color, comment: '', versionId: '' });
          redraw();
          window.getSelection()?.removeAllRanges();
        }
        flashStatus(result.queued ? '待同步' : options.open === 'ask' ? '已发往问答' : options.open === 'comment' ? '已打开批注' : '已高亮');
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

    const onScroll = () => { if (selected) showSelection(); else if (activeEntry) toolbar.hidden = true; };
    document.addEventListener('selectionchange', showSelection);
    document.addEventListener('click', onDocumentClick);
    window.addEventListener('scroll', onScroll, { passive: true });
    ctx.addEventListener(window, 'wxt:locationchange', () => { void refresh(); });
    const observer = new MutationObserver(() => {
      if (sourceUrl(location.href) !== page) void refresh();
      if (!entries.length || redrawTimer !== undefined) return;
      redrawTimer = window.setTimeout(() => { redrawTimer = undefined; redraw(); }, 250);
    });
    observer.observe(document.body, { childList: true, characterData: true, subtree: true });

    const listener: Parameters<typeof browser.runtime.onMessage.addListener>[0] = (raw, sender, sendResponse) => {
      const value = raw as ReaderRequest;
      if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('')) || !value?.type?.startsWith('reader:')) return;
      async function handle() {
        if (value.type === 'reader:status') return true;
        if (value.type === 'reader:capture') return capturePage();
        if (value.type === 'reader:refresh') return refresh();
        if (value.type === 'reader:appearance') { applyAppearance(value.appearance); return true; }
        const range = locator(textIndex())(value.anchor);
        if (!range) return false;
        range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        highlightSets.get('amber')?.add(range);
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
      observer.disconnect();
      clearTimeout(redrawTimer);
      clearTimeout(statusTimer);
      element.remove();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(value => value !== highlightSheet);
      for (const color of HIGHLIGHT_COLORS) CSS.highlights.delete(`pellucid-${color}`);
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
