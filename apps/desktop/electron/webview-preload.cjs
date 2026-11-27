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
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  const pageHash = (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
  return { text, segments, pageHash };
}

function makeAnchor(range) {
  if (!document.body) return null;
  const { text, segments, pageHash } = buildTextIndex(document.body);
  let start = -1;
  let end = -1;
  for (const seg of segments) {
    if (seg.node === range.startContainer) start = seg.start + range.startOffset;
    if (seg.node === range.endContainer) end = seg.start + range.endOffset;
  }
  if (start < 0 || end <= start) return null;
  const raw = text.slice(start, end);
  const exact = raw.trim();
  if (!exact || exact.length > MAX_QUOTE_CHARS) return null;
  const trimStart = start + raw.length - raw.trimStart().length;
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

function buildCompactIndex(segments) {
  let compact = '';
  const map = [];
  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const data = segments[sIdx].node.data;
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (!/\s/.test(ch)) {
        compact += ch.toLowerCase();
        map.push({ sIdx, offset: i });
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

function locateInPage(anchor, fallbackText) {
  if (!document.body) return null;
  const { text, segments } = buildTextIndex(document.body);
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
  const needle = cleaned.replace(/\s+/g, '').toLowerCase();
  if (needle.length < 4) return null;

  const { compact, map } = buildCompactIndex(segments);
  const fullPos = compact.indexOf(needle);
  if (fullPos >= 0) return rangeFromCompactSpan(segments, map, fullPos, fullPos + needle.length);

  // 3. Start-anchor to End-anchor span match (highlights full passage even if middle has minor formatting diff)
  for (const probeLen of [44, 28, 18]) {
    if (needle.length < probeLen) continue;
    const head = needle.slice(0, probeLen);
    const startPos = compact.indexOf(head);
    if (startPos < 0) continue;
    const tail = needle.slice(-probeLen);
    const maxEnd = Math.min(compact.length, startPos + Math.max(Math.round(needle.length * 1.5), needle.length + 240));
    const tailPos = compact.indexOf(tail, startPos + Math.min(probeLen, Math.floor(needle.length * 0.4)));
    if (tailPos >= 0 && tailPos + tail.length <= maxEnd) {
      return rangeFromCompactSpan(segments, map, startPos, tailPos + tail.length);
    }
    return rangeFromCompactSpan(segments, map, startPos, Math.min(compact.length, startPos + needle.length));
  }

  // 4. Sentence-level match (prefer longest complete sentence over tiny chopped fragment)
  const sentences = cleaned.split(/(?<=[.!?。！？])\s+/).map(s => s.trim()).filter(s => s.length >= 12);
  for (const sent of sentences) {
    const sNeedle = sent.replace(/\s+/g, '').toLowerCase();
    const pos = compact.indexOf(sNeedle);
    if (pos >= 0) return rangeFromCompactSpan(segments, map, pos, pos + sNeedle.length);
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
  const here = normalizePageUrl(location.href);
  if (ann.anchor && ann.anchor.pageUrl) return normalizePageUrl(ann.anchor.pageUrl) === here;
  if (rootUrl) return normalizePageUrl(rootUrl) === here;
  return true;
}

let currentRootUrl = '';

function paintHighlights() {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || !document.body) return;
  ensureStyle();
  const sets = new Map();
  for (const color of HIGHLIGHT_COLORS) {
    const set = new Highlight();
    CSS.highlights.set(`pellucid-${color}`, set);
    sets.set(color, set);
  }
  for (const ann of currentAnnotations) {
    if (!matchesCurrentPage(ann, currentRootUrl)) continue;
    const range = locateInPage(ann.anchor);
    if (range) {
      const target = sets.get(ann.color || 'amber');
      if (target) target.add(range);
    }
  }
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
  if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return '';

  if (tag === 'pre') {
    const codeEl = el.querySelector('code');
    const cls = (codeEl && codeEl.className) || el.className || '';
    const langMatch = /(?:language-|lang-)([a-z0-9_+-]+)/i.exec(cls);
    const lang = langMatch ? langMatch[1] : '';
    const code = (codeEl ? codeEl.innerText : el.innerText || '').replace(/^\n+|\n+$/g, '');
    return code ? `\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n` : '';
  }
  if (tag === 'img') {
    const raw = el.getAttribute('data-original') || el.getAttribute('data-src') || el.getAttribute('src') || '';
    if (!raw || raw.startsWith('data:')) return '';
    try {
      const resolved = new URL(raw, location.href).href;
      const alt = (el.getAttribute('alt') || 'image').replace(/[\[\]\n]/g, ' ').trim() || 'image';
      return `\n\n![${alt}](${resolved})\n\n`;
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
    const href = el.getAttribute('href') || '';
    if (!clean) return '';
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

function extractCurrentPage() {
  const root = document.querySelector('.vp-doc, article, main, [role="main"], .markdown-body, .prose') || document.body;
  const rawMd = root ? nodeToMarkdown(root) : '';
  const markdown = rawMd
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 140000);
  const text = (root ? root.innerText : document.body?.innerText || '').trim().slice(0, 140000);
  const h1 = document.querySelector('h1')?.innerText?.trim();
  const title = (h1 || document.title || location.hostname).trim().slice(0, 400);
  return {
    url: normalizePageUrl(location.href),
    title,
    markdown: markdown || text,
    text: markdown || text,
  };
}

let mouseUpTimer = null;

window.addEventListener('mouseup', event => {
  if (event.button !== 0) return;
  if (mouseUpTimer) clearTimeout(mouseUpTimer);
  mouseUpTimer = setTimeout(() => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0) : null;
    if (range) {
      const anchor = makeAnchor(range);
      if (anchor) {
        ipcRenderer.sendToHost('pellucid:selection', { anchor, rect: tightRect(range) });
        return;
      }
    }
    const { clientX, clientY } = event;
    for (const ann of currentAnnotations) {
      if (!matchesCurrentPage(ann, currentRootUrl)) continue;
      const located = locateInPage(ann.anchor);
      if (!located) continue;
      const hit = Array.from(located.getClientRects()).some(
        r => clientX >= r.left - 2 && clientX <= r.right + 2 && clientY >= r.top - 2 && clientY <= r.bottom + 2,
      );
      if (hit) {
        ipcRenderer.sendToHost('pellucid:edit-highlight', { annotationId: ann.id, rect: tightRect(located) });
        return;
      }
    }
    ipcRenderer.sendToHost('pellucid:clear-selection');
  }, 15);
}, true);

window.addEventListener('scroll', () => {
  ipcRenderer.sendToHost('pellucid:clear-selection');
}, { passive: true, capture: true });

ipcRenderer.on('pellucid:render-highlights', (_event, payload) => {
  currentAnnotations = Array.isArray(payload?.annotations) ? payload.annotations : [];
  currentRootUrl = payload?.rootUrl || '';
  paintHighlights();
});

ipcRenderer.on('pellucid:clear-native-selection', () => {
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
  const data = extractCurrentPage();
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

const origPush = history.pushState;
history.pushState = function (...args) {
  const ret = origPush.apply(this, args);
  reportLocationIfChanged();
  return ret;
};
const origReplace = history.replaceState;
history.replaceState = function (...args) {
  const ret = origReplace.apply(this, args);
  reportLocationIfChanged();
  return ret;
};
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
