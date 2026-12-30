const { ipcRenderer } = require('electron');

const MAX_QUOTE_CHARS = 3000;
const HIGHLIGHT_COLORS = ['amber', 'sage', 'sky', 'rose'];

let currentAnnotations = [];
let citeTimer = null;

function normalizePageUrl(raw) {
  try {
    const u = new URL(raw || location.href);
    // Keep hash only for hash-routed SPAs (e.g. Docsify #/chapter1)
    if (!u.hash.startsWith('#/') && !u.hash.startsWith('#!')) u.hash = '';
    return u.href;
  } catch {
    return raw || location.href;
  }
}

function ensureStyle() {
  if (document.getElementById('pellucid-web-highlights-style')) return;
  const style = document.createElement('style');
  style.id = 'pellucid-web-highlights-style';
  style.textContent = `
    ::highlight(pellucid-amber) { background: rgba(245, 192, 66, 0.38); color: inherit; }
    ::highlight(pellucid-sage) { background: rgba(52, 186, 126, 0.32); color: inherit; }
    ::highlight(pellucid-sky) { background: rgba(66, 152, 245, 0.32); color: inherit; }
    ::highlight(pellucid-rose) { background: rgba(235, 92, 118, 0.32); color: inherit; }
    ::highlight(pellucid-cite) { background: rgba(43, 136, 235, 0.44); color: inherit; }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function buildTextIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return NodeFilter.FILTER_REJECT;
      if (parent.id === 'pellucid-img-ask-btn' || parent.closest?.('[data-pellucid-ui]')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const segments = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const data = node.data;
    if (!data) continue;
    const start = text.length;
    text += data;
    segments.push({ node, start, end: text.length });
  }
  return { text, segments };
}

function makeAnchor(range) {
  if (!document.body) return null;
  const { text, segments } = buildTextIndex(document.body);
  let start = -1;
  let end = -1;
  for (const seg of segments) {
    if (seg.node === range.startContainer) start = seg.start + range.startOffset;
    if (seg.node === range.endContainer) end = seg.start + range.endOffset;
  }
  // Support Element-boundary ranges (e.g. triple-click selecting a whole paragraph)
  if (start < 0 || end < 0) {
    for (const seg of segments) {
      if (!range.intersectsNode(seg.node)) continue;
      const segStart = seg.node === range.startContainer ? seg.start + range.startOffset : seg.start;
      const segEnd = seg.node === range.endContainer ? seg.start + range.endOffset : seg.end;
      if (start < 0) start = segStart;
      end = segEnd;
    }
  }
  if (start < 0 || end <= start) return null;
  const raw = text.slice(start, end);
  const exact = raw.trim();
  if (!exact || exact.length > MAX_QUOTE_CHARS) return null;
  const trimStart = start + raw.length - raw.trimStart().length;
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  const pageHash = (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
  return {
    exact,
    start: trimStart,
    prefix: text.slice(Math.max(0, trimStart - 48), trimStart),
    suffix: text.slice(trimStart + exact.length, trimStart + exact.length + 48),
    pageHash,
    pageUrl: normalizePageUrl(location.href),
  };
}

function stripMarkdownText(raw) {
  return String(raw || '')
    .replace(/^##\s*第\s*\d+\s*页\s*\n+/, '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMatchChar(ch) {
  if (!ch || /\s/.test(ch) || ch === '\u00ad' || ch === '\u200b' || ch === '\u200c' || ch === '\u200d' || ch === '\ufeff') return '';
  switch (ch) {
    case '\u2018':
    case '\u2019':
      return "'";
    case '\u201c':
    case '\u201d':
      return '"';
    case '\u2013':
    case '\u2014':
    case '\u2212':
      return '-';
    case '\uff0c':
      return ',';
    case '\uff1a':
      return ':';
    case '\uff1b':
      return ';';
    case '\uff08':
      return '(';
    case '\uff09':
      return ')';
    case '\u3002':
      return '.';
    case '\uff1f':
      return '?';
    case '\uff01':
      return '!';
    default:
      return ch.toLowerCase();
  }
}

function normalizeMatchText(s) {
  let out = '';
  for (const ch of String(s || '')) out += normalizeMatchChar(ch);
  return out;
}

function buildCompactIndex(segments) {
  let compact = '';
  const map = [];
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const data = segments[sIdx].node.data;
    for (let i = 0; i < data.length; i++) {
      const nch = normalizeMatchChar(data[i]);
      if (nch) {
        for (let k = 0; k < nch.length; k++) {
          compact += nch[k];
          map.push({ sIdx, offset: i });
        }
      }
    }
  }
  return { compact, map };
}

function rangeFromCompactSpan(segments, map, startIdx, endIdx) {
  if (startIdx < 0 || endIdx <= startIdx || endIdx > map.length) return null;
  const first = map[startIdx];
  const last = map[endIdx - 1];
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(segments[first.sIdx].node, first.offset);
  range.setEnd(segments[last.sIdx].node, Math.min(segments[last.sIdx].node.data.length, last.offset + 1));
  return range;
}

function locateInPage(anchor, fallbackText, batch = {}) {
  if (!document.body) return null;
  const { text, segments } = batch.index ??= buildTextIndex(document.body);
  // 1. Exact annotation anchor fast-path
  if (anchor && anchor.exact) {
    let pos = -1;
    if (anchor.start >= 0 && text.startsWith(anchor.exact, anchor.start)) pos = anchor.start;
    else pos = text.indexOf(anchor.exact);
    if (pos >= 0) {
      const end = pos + anchor.exact.length;
      const first = segments.find(s => s.end > pos);
      const last = segments.find(s => s.end >= end) || segments[segments.length - 1];
      if (first && last) {
        const range = document.createRange();
        range.setStart(first.node, Math.max(0, pos - first.start));
        range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
        return range;
      }
    }
  }

  // 2. Whitespace- & Markdown-tolerant full-passage matching
  const rawSource = (fallbackText && String(fallbackText).trim()) || (anchor && anchor.exact) || '';
  const cleaned = stripMarkdownText(rawSource);
  const needle = normalizeMatchText(cleaned);
  if (needle.length < 4) return null;

  const { compact, map } = batch.compact ??= buildCompactIndex(segments);
  const fullPos = compact.indexOf(needle);
  if (fullPos >= 0) return rangeFromCompactSpan(segments, map, fullPos, fullPos + needle.length);

  // 3. Start-anchor to End-anchor span match (supports minor prefix/suffix diffs without mid-cut)
  for (const probeLen of [32, 22, 14]) {
    if (needle.length < probeLen) continue;
    let startPos = -1;
    for (const headSkip of [0, 8, 16]) {
      if (headSkip + probeLen > needle.length) break;
      const head = needle.slice(headSkip, headSkip + probeLen);
      const pos = compact.indexOf(head);
      if (pos >= 0) { startPos = pos; break; }
    }
    if (startPos < 0) continue;

    const minTailStart = startPos + Math.min(probeLen, Math.floor(needle.length * 0.3));
    const maxEnd = Math.min(compact.length, startPos + Math.max(Math.round(needle.length * 1.45), needle.length + 180));
    let matchedEnd = -1;
    for (const tailBack of [0, 8, 16, 28]) {
      const endSlice = needle.length - tailBack;
      if (endSlice < probeLen) break;
      const tail = needle.slice(endSlice - probeLen, endSlice);
      const tailPos = compact.indexOf(tail, minTailStart);
      if (tailPos >= 0 && tailPos + tail.length <= maxEnd) {
        matchedEnd = tailPos + tail.length;
        break;
      }
    }
    if (matchedEnd > startPos) return rangeFromCompactSpan(segments, map, startPos, matchedEnd);
    return rangeFromCompactSpan(segments, map, startPos, Math.min(compact.length, startPos + needle.length));
  }

  // 4. Multi-sentence union fallback
  const sentences = cleaned.split(/(?<=[.!?。！？])\s*/).map(s => s.trim()).filter(Boolean);
  const hits = [];
  for (const sent of sentences) {
    const sNeedle = normalizeMatchText(sent);
    if (sNeedle.length < 8) continue;
    const pos = compact.indexOf(sNeedle);
    if (pos >= 0) hits.push({ start: pos, end: pos + sNeedle.length, len: sNeedle.length });
  }
  if (hits.length > 0) {
    hits.sort((a, b) => a.start - b.start);
    const maxSpan = Math.max(Math.round(needle.length * 1.6), needle.length + 220);
    const firstHit = hits[0];
    let mergedEnd = firstHit.end;
    for (let i = 1; i < hits.length; i++) {
      if (hits[i].end - firstHit.start <= maxSpan) mergedEnd = Math.max(mergedEnd, hits[i].end);
    }
    if (mergedEnd > firstHit.end) return rangeFromCompactSpan(segments, map, firstHit.start, mergedEnd);
    const longest = hits.reduce((best, cur) => (cur.len > best.len ? cur : best));
    return rangeFromCompactSpan(segments, map, longest.start, longest.end);
  }
  return null;
}

function tightRect(range) {
  const list = Array.from(range.getClientRects()).filter(r => r.width >= 2 && r.height >= 2);
  if (!list.length) {
    const r = range.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  }
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const r of list) {
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return { left, right, top, bottom };
}

function matchesCurrentPage(ann, rootUrl) {
  if (ann.anchor.chat) return false;
  const here = normalizePageUrl(location.href);
  if (ann.anchor && ann.anchor.pageUrl) return normalizePageUrl(ann.anchor.pageUrl) === here;
  if (rootUrl) return normalizePageUrl(rootUrl) === here;
  return true;
}

let currentRootUrl = '';
let cachedHighlightRanges = [];

function paintHighlights() {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || !document.body) return;
  ensureStyle();
  const sets = new Map();
  for (const color of HIGHLIGHT_COLORS) {
    const set = new Highlight();
    CSS.highlights.set(`pellucid-${color}`, set);
    sets.set(color, set);
  }
  const nextCached = [];
  const batch = {};
  for (const ann of currentAnnotations) {
    if (!matchesCurrentPage(ann, currentRootUrl)) continue;
    const range = locateInPage(ann.anchor, undefined, batch);
    if (range) {
      nextCached.push({ id: ann.id, range });
      const target = sets.get(ann.color || 'amber');
      if (target) target.add(range);
    }
  }
  cachedHighlightRanges = nextCached;
}

function nodeToMarkdown(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.nodeValue || '').replace(/\s+/g, ' ');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node;
  const tag = el.tagName.toLowerCase();
  if (['script', 'style', 'noscript', 'template', 'nav', 'footer', 'aside', 'iframe', 'svg', 'button', 'form'].includes(tag)) {
    return '';
  }
  if (el.getAttribute('aria-hidden') === 'true' || el.hidden || el.matches('a.header-anchor')) return '';

  // KaTeX includes several representations of one formula. Retain the
  // source once, including fractions which innerText would flatten.
  if (el.classList.contains('katex')) {
    const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) {
      const fence = el.closest('.katex-display') ? '$$' : '$';
      return fence + tex + fence;
    }
  }

  if (tag === 'pre') {
    const codeEl = el.querySelector('code');
    const cls = (codeEl && codeEl.className) || el.className || '';
    const langMatch = /(?:language-|lang-)([a-z0-9_+-]+)/i.exec(cls);
    const lang = langMatch ? langMatch[1] : '';
    const code = (codeEl ? codeEl.innerText : el.innerText || '').replace(/^\n+|\n+$/g, '');
    return code ? `\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n` : '';
  }
  if (tag === 'img') {
    const raw = (el.currentSrc && !el.currentSrc.startsWith('data:') ? el.currentSrc : '')
      || el.getAttribute('data-original')
      || el.getAttribute('data-src')
      || el.getAttribute('data-lazy-src')
      || el.getAttribute('src')
      || '';
    if (!raw || (raw.startsWith('data:') && raw.length <= 160)) return '';
    try {
      const href = raw.startsWith('data:image/')
        ? raw
        : new URL(raw, location.href).href.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
      const alt = (el.getAttribute('alt') || 'image').replace(/[\[\]\n]/g, ' ').trim() || 'image';
      return `\n\n![${alt}](${href})\n\n`;
    } catch {
      return '';
    }
  }
  if (tag === 'br') return '\n';
  if (tag === 'hr') return '\n\n---\n\n';
  if (tag === 'table') {
    const rows = Array.from(el.querySelectorAll('tr')).map(tr =>
      Array.from(tr.querySelectorAll('th, td')).map(c => (c.innerText || '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()),
    ).filter(r => r.length > 0);
    if (!rows.length) return '';
    const cols = Math.max(...rows.map(r => r.length));
    const pad = r => `| ${Array.from({ length: cols }, (_, i) => r[i] || '').join(' | ')} |`;
    const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`;
    return `\n\n${pad(rows[0])}\n${sep}\n${rows.slice(1).map(pad).join('\n')}\n\n`;
  }

  const children = Array.from(el.childNodes).map(nodeToMarkdown).join('');
  if (/^h[1-6]$/.test(tag)) {
    const lvl = Math.min(4, Number(tag[1]));
    const clean = children.trim();
    return clean ? `\n\n${'#'.repeat(lvl)} ${clean}\n\n` : '';
  }
  if (tag === 'blockquote') {
    const clean = children.trim();
    return clean ? `\n\n> ${clean.replace(/\n+/g, '\n> ')}\n\n` : '';
  }
  if (tag === 'code') {
    const clean = (el.innerText || '').trim().replace(/`/g, "'");
    return clean ? `\`${clean}\`` : '';
  }
  if (tag === 'strong' || tag === 'b') {
    const clean = children.trim();
    return clean ? `**${clean}**` : '';
  }
  if (tag === 'em' || tag === 'i') {
    const clean = children.trim();
    return clean ? `*${clean}*` : '';
  }
  if (tag === 'a') {
    const clean = children.trim();
    if (!clean) return '';
    if (/^!\[[^\]]*\]\([^)]+\)$/.test(clean)) return `\n\n${clean}\n\n`;
    const href = el.getAttribute('href') || '';
    try {
      const resolved = new URL(href, location.href);
      if (resolved.protocol === 'http:' || resolved.protocol === 'https:') {
        return `[${clean}](${resolved.href})`;
      }
    } catch { /* ignore */ }
    return clean;
  }
  if (tag === 'li') {
    const clean = children.trim().replace(/\n+/g, ' ');
    return clean ? `\n- ${clean}` : '';
  }
  if (['p', 'div', 'section', 'article', 'figure', 'figcaption', 'ul', 'ol'].includes(tag)) {
    return `\n\n${children.trim()}\n\n`;
  }
  return children;
}

function extractCurrentPage(locatingSelection) {
  const limit = locatingSelection ? 400000 : 140000;
  const root = document.querySelector('.vp-doc, article, main, [role="main"], .markdown-body, .prose') || document.body;
  const rawMd = root ? nodeToMarkdown(root) : '';
  const markdown = rawMd
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, limit);
  const text = markdown || (root ? root.innerText : document.body?.innerText || '').trim().slice(0, limit);
  const h1 = document.querySelector('h1')?.innerText?.trim();
  const title = (h1 || document.title || location.hostname).trim().slice(0, 400);
  return {
    url: normalizePageUrl(location.href),
    title,
    ...(locatingSelection ? {} : { markdown: text }),
    text,
  };
}

let mouseUpTimer = null;
let hasActiveSelection = false;

window.addEventListener('mouseup', event => {
  if (!event.isTrusted) return;
  if (event.button !== 0) return;
  if (mouseUpTimer) clearTimeout(mouseUpTimer);
  mouseUpTimer = setTimeout(() => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    if (range && event.detail < 2) {
      const anchor = makeAnchor(range);
      if (anchor) {
        hasActiveSelection = true;
        ipcRenderer.sendToHost('pellucid:selection', { anchor, rect: tightRect(range) });
        return;
      }
    }
    if (cachedHighlightRanges.length > 0) {
      const { clientX, clientY } = event;
      for (const entry of cachedHighlightRanges) {
        const located = entry.range;
        if (!located.startContainer?.isConnected || !located.endContainer?.isConnected) continue;
        const box = located.getBoundingClientRect();
        if (clientX < box.left - 2 || clientX > box.right + 2 || clientY < box.top - 2 || clientY > box.bottom + 2) continue;
        const hit = Array.from(located.getClientRects()).some(
          r => clientX >= r.left - 2 && clientX <= r.right + 2 && clientY >= r.top - 2 && clientY <= r.bottom + 2,
        );
        if (hit) {
          hasActiveSelection = true;
          ipcRenderer.sendToHost('pellucid:edit-highlight', { annotationId: entry.id, rect: tightRect(located), open: event.detail >= 2 });
          return;
        }
      }
    }
    if (range && event.detail >= 2) {
      const anchor = makeAnchor(range);
      if (anchor) {
        hasActiveSelection = true;
        ipcRenderer.sendToHost('pellucid:selection', { anchor, rect: tightRect(range) });
        return;
      }
    }
    if (hasActiveSelection) {
      hasActiveSelection = false;
      ipcRenderer.sendToHost('pellucid:clear-selection');
    }
  }, 15);
}, true);

window.addEventListener('scroll', () => {
  if (!hasActiveSelection) return;
  hasActiveSelection = false;
  ipcRenderer.sendToHost('pellucid:clear-selection');
}, { passive: true, capture: true });

ipcRenderer.on('pellucid:render-highlights', (_event, payload) => {
  currentAnnotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
  currentRootUrl = payload?.rootUrl || '';
  paintHighlights();
});

ipcRenderer.on('pellucid:clear-native-selection', () => {
  hasActiveSelection = false;
  window.getSelection()?.removeAllRanges();
});

ipcRenderer.on('pellucid:locate', (_event, payload) => {
  const range = locateInPage(payload?.anchor, payload?.text);
  if (!range) {
    ipcRenderer.sendToHost('pellucid:locate-result', { found: false });
    return;
  }
  const el = range.startContainer.nodeType === Node.ELEMENT_NODE
    ? range.startContainer
    : range.startContainer.parentElement;
  if (el && el.scrollIntoView) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (typeof CSS !== 'undefined' && 'highlights' in CSS) {
    ensureStyle();
    CSS.highlights.set('pellucid-cite', new Highlight(range));
    if (citeTimer) clearTimeout(citeTimer);
    citeTimer = setTimeout(() => { CSS.highlights.delete('pellucid-cite'); }, 4200);
  }
  ipcRenderer.sendToHost('pellucid:locate-result', { found: true });
});

ipcRenderer.on('pellucid:extract-page', (_event, payload) => {
  const data = extractCurrentPage(payload?.locatingSelection === true);
  ipcRenderer.sendToHost('pellucid:page-content', { reqId: payload?.reqId, ...data });
});

// Notify host on SPA route changes (VitePress / Docsify / Next.js client-side navigation)
let lastReportedUrl = '';
function reportLocationIfChanged() {
  const now = normalizePageUrl(location.href);
  if (now !== lastReportedUrl) {
    lastReportedUrl = now;
    ipcRenderer.sendToHost('pellucid:url-changed', { url: now, title: document.title });
    setTimeout(paintHighlights, 120);
  }
}

window.addEventListener('popstate', reportLocationIfChanged);
window.addEventListener('hashchange', reportLocationIfChanged);
window.addEventListener('DOMContentLoaded', () => {
  reportLocationIfChanged();
  paintHighlights();
});
window.addEventListener('load', () => {
  reportLocationIfChanged();
  paintHighlights();
});

// Track drag events inside webview so the Electron host never mistakes in-page drags for external file imports,
// and forward dragged image metadata so dropping onto the AI chat composer attaches the image cleanly.
function findDraggedImage(target) {
  if (!target) return null;
  if (target.tagName === 'IMG') return target;
  if (target.closest) {
    const img = target.closest('img');
    if (img) return img;
  }
  if (target.querySelector) {
    const img = target.querySelector('img');
    if (img) return img;
  }
  return null;
}

function tryImageToDataUrl(img) {
  try {
    if (!img || !img.complete || !img.naturalWidth || !img.naturalHeight) return undefined;
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, w, h);
    return canvas.toDataURL('image/png');
  } catch {
    return undefined;
  }
}

window.addEventListener('dragstart', event => {
  if (!event.isTrusted) return;
  const img = findDraggedImage(event.target);
  const src = img?.currentSrc || img?.src || '';
  const image = src ? { src, alt: img?.alt || '', referer: location.href } : null;
  ipcRenderer.sendToHost('pellucid:drag-state', { active: true, image });
}, true);

window.addEventListener('dragend', event => {
  if (!event.isTrusted) return;
  ipcRenderer.sendToHost('pellucid:drag-state', { active: false, image: null });
}, true);

// Subtle floating "Ask AI" pill on hover over content images (>= 64x64) inside live web pages.
let imgHoverBtn = null;
let imgHoverTarget = null;
let imgHideTimer = null;

function ensureImgHoverBtn() {
  if (imgHoverBtn && imgHoverBtn.isConnected) return imgHoverBtn;
  const btn = document.createElement('button');
  btn.id = 'pellucid-img-ask-btn';
  btn.dataset.pellucidUi = '1';
  btn.type = 'button';
  btn.textContent = '问 AI';
  btn.title = '附带此图片向 AI 提问（也可直接拖入右侧聊天框）';
  Object.assign(btn.style, {
    position: 'fixed',
    zIndex: '2147483646',
    display: 'none',
    alignItems: 'center',
    gap: '4px',
    height: '26px',
    padding: '0 10px',
    borderRadius: '999px',
    border: '1px solid rgba(255, 255, 255, 0.28)',
    background: 'rgba(18, 22, 30, 0.78)',
    backdropFilter: 'blur(12px)',
    WebkitBackdropFilter: 'blur(12px)',
    color: '#ffffff',
    fontSize: '12px',
    fontWeight: '600',
    fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif',
    cursor: 'pointer',
    boxShadow: '0 4px 14px rgba(0, 0, 0, 0.24)',
    transition: 'opacity 140ms ease, transform 140ms ease',
    lineHeight: '1',
  });
  btn.addEventListener('mouseenter', () => {
    if (imgHideTimer) { clearTimeout(imgHideTimer); imgHideTimer = null; }
  });
  btn.addEventListener('mouseleave', () => {
    scheduleHideImgBtn();
  });
  btn.addEventListener('mousedown', e => {
    e.preventDefault();
    e.stopPropagation();
  });
  btn.addEventListener('click', e => {
    if (!e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    const img = imgHoverTarget;
    if (!img) return;
    const src = img.currentSrc || img.src || '';
    const dataUrl = tryImageToDataUrl(img);
    if (!src && !dataUrl) return;
    ipcRenderer.sendToHost('pellucid:ask-image', {
      src: src || undefined,
      dataUrl,
      alt: img.alt || '',
      referer: location.href,
    });
    hideImgBtn();
  });
  const host = document.createElement('div');
  host.dataset.pellucidUi = '1';
  host.style.cssText = 'all:initial!important;display:contents!important';
  host.attachShadow({ mode: 'closed' }).append(btn);
  (document.body || document.documentElement).appendChild(host);
  imgHoverBtn = btn;
  return btn;
}

function hideImgBtn() {
  imgHoverTarget = null;
  if (imgHoverBtn) imgHoverBtn.style.display = 'none';
}

function scheduleHideImgBtn() {
  if (imgHideTimer) clearTimeout(imgHideTimer);
  imgHideTimer = setTimeout(hideImgBtn, 220);
}

function showImgBtnFor(img) {
  const rect = img.getBoundingClientRect();
  if (rect.width < 64 || rect.height < 64) return;
  if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) return;
  const btn = ensureImgHoverBtn();
  imgHoverTarget = img;
  if (imgHideTimer) { clearTimeout(imgHideTimer); imgHideTimer = null; }
  btn.style.display = 'inline-flex';
  const top = Math.max(6, Math.min(window.innerHeight - 34, rect.top + 8));
  const left = Math.max(6, Math.min(window.innerWidth - 68, rect.right - 64));
  btn.style.top = `${Math.round(top)}px`;
  btn.style.left = `${Math.round(left)}px`;
}

document.addEventListener('mouseover', event => {
  if (!event.isTrusted) return;
  const target = event.target;
  if (target === imgHoverBtn) return;
  if (target && target.tagName === 'IMG') {
    showImgBtnFor(target);
  }
}, true);

document.addEventListener('mouseout', event => {
  if (!event.isTrusted) return;
  const target = event.target;
  if (target && target === imgHoverTarget) {
    const related = event.relatedTarget;
    if (related !== imgHoverBtn) scheduleHideImgBtn();
  }
}, true);

window.addEventListener('scroll', hideImgBtn, { passive: true, capture: true });

// Keep webpage images inside their original, sandboxed web contents.
let selectedPicture;
window.addEventListener('click', e=>{
  if (!e.isTrusted) return;
  selectedPicture=e.target instanceof HTMLImageElement && !e.target.closest('a,button,[contenteditable]') ? new WeakRef(e.target) : null;
},true);
window.addEventListener('keydown', e=>{
  const picture=selectedPicture?.deref();
  if (!e.isTrusted || !picture?.isConnected || !(e.ctrlKey || e.metaKey) ||
      e.key.toLowerCase()!=='c' || e.shiftKey || e.altKey ||
      e.target.closest?.('input,textarea,[contenteditable]') || !getSelection()?.isCollapsed) return;
  const selection=getSelection();
  const range=document.createRange();
  range.selectNode(picture);
  selection.removeAllRanges();
  selection.addRange(range);
  setTimeout(()=>{if (selection.rangeCount && selection.getRangeAt(0)===range) selection.removeAllRanges();},0);
},true);
window.addEventListener('dblclick', e=>{
  const image=e.target;
  if (!e.isTrusted || !(image instanceof HTMLImageElement) || !image.currentSrc || !image.naturalWidth || !image.naturalHeight || image.closest('a,button,[contenteditable]')) return;
  e.preventDefault();
  const host=document.createElement('div');
  host.dataset.pellucidUi='1';
  const root=host.attachShadow({mode:'closed'});
  const panel=document.createElement('dialog');
  const large=document.createElement('img');
  large.alt=image.alt;
  large.referrerPolicy='no-referrer';
  large.src=image.currentSrc;
  panel.style.cssText='width:100vw;height:100vh;max-width:none;max-height:none;padding:0;inset:0;border:none;background:#101318d9;overflow:hidden';
  const stage=document.createElement('div');
  stage.style.cssText='display:flex;overflow:auto;height:calc(100% - 84px);cursor:zoom-out';
  large.style.cssText='display:block;margin:auto;flex:none;cursor:default';
  stage.append(large);
  const bar=document.createElement('div');
  bar.style.cssText='display:flex;width:fit-content;margin:12px auto;background:#f8f9fbea;padding:5px;border-radius:24px;gap:4px';
  const zh=navigator.language.startsWith('zh');
  function button(name,label,click) {
    const btn=document.createElement('button');
    btn.style.cssText='min-width:34px;height:34px;border:none;background:none;cursor:pointer;font:15px system-ui;color:#202327';
    btn.textContent=name;
    btn.title=label;
    btn.setAttribute('aria-label',label);
    btn.onclick=click;
    bar.append(btn);
    return btn;
  }
  let zoom=100;
  function adjust(delta) {
    zoom=delta?Math.max(25,Math.min(500,zoom+delta)):100;
    reset.textContent=zoom+'%';
    large.style.width='min('+zoom*.72+'vw,'+zoom*9.6+'px,'+image.naturalWidth*zoom/100+'px,'+
      (zoom*.65*image.naturalWidth/Math.max(1,image.naturalHeight))+'vh)';
    stage.scrollLeft=(stage.scrollWidth-stage.clientWidth)/2;
    stage.scrollTop=(stage.scrollHeight-stage.clientHeight)/2;
  }
  button('−',zh?'缩小':'Zoom out',()=>adjust(-25));
  const reset=button('100%',zh?'重置缩放':'Reset zoom',()=>adjust(0));
  button('+',zh?'放大':'Zoom in',()=>adjust(25));
  button('×',zh?'关闭':'Close',()=>panel.close());
  panel.append(stage,bar);
  root.append(panel);
  document.body.append(host);
  stage.onclick=event=>{if(event.target===stage)panel.close();};
  stage.addEventListener('wheel',event=>{
    if(!event.ctrlKey || !event.deltaY)return;
    event.preventDefault();
    adjust(event.deltaY>0?-25:25);
  },{passive:false});
  panel.onclose=()=>{selectedPicture=null;host.remove();};
  panel.showModal();
  adjust(0);
},true);
