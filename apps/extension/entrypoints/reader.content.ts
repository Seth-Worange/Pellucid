import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { sourceUrl } from '../../../shared/protocol.ts';
import type { Annotation, BackgroundRequest, ReaderRequest, RequestResult } from '../../../shared/protocol.ts';
import { anchorFor, locator, textIndex } from '../lib/anchors';
import { capturePage } from '../lib/capture';
import { errorMessage, respond, unwrap } from '../lib/api';

export default defineContentScript({
  // Each enabled site is registered by the side panel after the browser grants access.
  matches: [],
  registration: 'runtime',
  main(ctx) {
    if (!document.body || document.querySelector('pellucid-tools')) return;
    const element = document.createElement('pellucid-tools');
    const shadow = element.attachShadow({ mode: 'closed' });
    const toolbar = document.createElement('div');
    toolbar.hidden = true;
    const highlight = document.createElement('button');
    highlight.textContent = '高亮';
    const ask = document.createElement('button');
    ask.textContent = '问 AI';
    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    toolbar.append(highlight, ask, status);
    shadow.append(toolbar);
    document.body.append(element);

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(`
      div { position: fixed; z-index: 2147483647; padding: 5px; border-radius: 9px; background: #18271f;
        color: #fff; box-shadow: 0 5px 24px #13231855; font: 13px/1.4 system-ui, sans-serif; display: flex; gap: 3px; align-items: center; }
      div[hidden] { display: none; }
      button { border: 0; border-radius: 6px; padding: 6px 9px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
      button:hover, button:focus-visible { background: #34473b; }
      button:disabled { opacity: .55; }
      span:not(:empty) { padding: 0 6px; max-width: 150px; }
    `);
    shadow.adoptedStyleSheets = [sheet];
    const highlightSheet = new CSSStyleSheet();
    highlightSheet.replaceSync('::highlight(pellucid) { background-color: #ffdf7b; color: #252019; }');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, highlightSheet];
    const ranges = new Highlight();
    CSS.highlights.set('pellucid', ranges);

    let selected: Range | null = null;
    let entries: Annotation[] = [];
    let page = sourceUrl(location.href);
    let requestNumber = 0;
    let busy = false;
    let redrawTimer: number | undefined;
    let statusTimer: number | undefined;
    function redraw() {
      ranges.clear();
      if (!entries.length) return;
      const locate = locator(textIndex());
      for (const entry of entries) {
        const range = locate(entry.anchor);
        if (range) ranges.add(range);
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
        ranges.clear();
        toolbar.hidden = true;
      }
      const annotations = await message<Annotation[]>({ type: 'page:annotations' }).catch(() => null);
      if (annotations && number === requestNumber && sourceUrl(location.href) === url && !ctx.isInvalid) {
        entries = annotations;
        redraw();
      }
    }

    function showSelection() {
      if (busy) return;
      const selection = window.getSelection();
      const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      if (!range || !range.toString().trim()) {
        selected = null;
        toolbar.hidden = true;
        return;
      }
      selected = range.cloneRange();
      const rect = range.getBoundingClientRect();
      if (!rect.width || rect.bottom < 0 || rect.top >= innerHeight) { toolbar.hidden = true; return; }
      clearTimeout(statusTimer);
      status.textContent = '';
      toolbar.hidden = false;
      toolbar.style.left = `${Math.max(6, Math.min(rect.left, innerWidth - 120))}px`;
      toolbar.style.top = `${Math.max(6, rect.top > 52 ? rect.top - 45 : rect.bottom + 8)}px`;
    }

    async function save(question: boolean) {
      if (!selected || busy) return;
      busy = highlight.disabled = ask.disabled = true;
      status.textContent = '保存中…';
      try {
        const anchor = anchorFor(selected, textIndex());
        if (!anchor) throw new Error('请选择不超过 3,000 字的网页正文');
        const capture = capturePage(anchor.exact);
        const id = question ? undefined : cryptoId();
        if (id) capture.annotation = { id, anchor };
        const result = await message<{ queued: boolean }>({ type: 'page:capture', capture, selection: question ? anchor : undefined });
        if (selected && id) {
          requestNumber++;
          entries.push({ id, anchor, comment: '', versionId: '' });
          redraw();
        }
        status.textContent = result.queued ? '已保存，等待同步' : question ? '已发送到侧边栏' : '已保存';
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        busy = highlight.disabled = ask.disabled = false;
        statusTimer = window.setTimeout(() => { toolbar.hidden = true; }, 2_600);
      }
    }

    highlight.addEventListener('mousedown', event => event.preventDefault());
    ask.addEventListener('mousedown', event => event.preventDefault());
    highlight.addEventListener('click', () => { void save(false); });
    ask.addEventListener('click', () => { void save(true); });
    document.addEventListener('selectionchange', showSelection);
    window.addEventListener('scroll', showSelection, { passive: true });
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
        const range = locator(textIndex())(value.anchor);
        if (!range) return false;
        range.startContainer.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        ranges.add(range);
        return true;
      }
      return respond(handle(), sendResponse);
    };
    browser.runtime.onMessage.addListener(listener);
    ctx.onInvalidated(() => {
      browser.runtime.onMessage.removeListener(listener);
      document.removeEventListener('selectionchange', showSelection);
      window.removeEventListener('scroll', showSelection);
      observer.disconnect();
      clearTimeout(redrawTimer);
      clearTimeout(statusTimer);
      element.remove();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(value => value !== highlightSheet);
      CSS.highlights.delete('pellucid');
    });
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
