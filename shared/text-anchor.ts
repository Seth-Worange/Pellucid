import { anchorPageHash, MAX_QUOTE_CHARS, type Anchor } from './protocol.ts';
export function buildTextIndex(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let text = '';
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data;
    if (!data) continue;
    const start = text.length;
    text += data;
    segments.push({ node, start, end: text.length });
  }
  return { text, segments };
}

export function makeAnchor(range: Range, root: HTMLElement): Anchor | null {
  if (!range.intersectsNode(root)) return null;
  const { text, segments } = buildTextIndex(root);
  let start = -1;
  let end = -1;
  for (const segment of segments) {
    const { node } = segment;
    if (range.comparePoint(node, node.length) < 0) continue;
    if (range.comparePoint(node, 0) > 0) break;
    const from = node === range.startContainer ? segment.start + range.startOffset : segment.start;
    const to = node === range.endContainer ? segment.start + range.endOffset : segment.end;
    if (from >= to) continue;
    if (start === -1) start = from;
    end = to;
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
    pageHash: anchorPageHash(text),
  };
}

export function createReaderLocator(root: HTMLElement) {
  let index: ReturnType<typeof buildTextIndex> | undefined;
  return (anchor: Anchor) => locateInReader(anchor, root, index ??= buildTextIndex(root));
}

export function locateInReader(anchor: Anchor, root: HTMLElement, index = buildTextIndex(root)): Range | null {
  const { text } = index;
  const pos = text.startsWith(anchor.exact, anchor.start) ? anchor.start : text.indexOf(anchor.exact);
  if (pos < 0 || !anchor.exact) return null;
  return textRange(index, pos, pos + anchor.exact.length);
}

type TextIndex = ReturnType<typeof buildTextIndex>;

export function findReaderMatches(index: TextIndex, query: string): Range[] {
  const term = query.trim();
  if (!term) return [];
  // Match against the original string. Case conversion can change UTF-16 offsets.
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const ranges: Range[] = [];
  for (const match of index.text.matchAll(pattern)) {
    const range = textRange(index, match.index, match.index + match[0].length);
    if (range) ranges.push(range);
    if (ranges.length === 200) break;
  }
  return ranges;
}

function textRange({ segments }: TextIndex, pos: number, end: number): Range | null {
  function segmentAt(offset: number) {
    let low = 0, high = segments.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (segments[mid]!.end <= offset) low = mid + 1;
      else high = mid;
    }
    return segments[low];
  }
  const first = segmentAt(pos);
  const last = segmentAt(end - 1);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, Math.max(0, pos - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
  return range;
}

export function stripMarkdownForMatch(raw: string): string {
  return raw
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

export function normalizeMatchChar(ch: string): string {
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

export function normalizeMatchText(s: string): string {
  let out = '';
  for (const ch of s) out += normalizeMatchChar(ch);
  return out;
}

/**
 * Fuzzily locates a markdown/citation passage inside a DOM subtree (Markdown reader
 * or PDF.js text layer) by matching normalized text with anchor-probe and sentence-union fallbacks.
 */
export function locateFuzzyTextInRoot(root: HTMLElement, rawText: string): Range | null {
  const cleaned = stripMarkdownForMatch(rawText);
  const needle = normalizeMatchText(cleaned);
  if (needle.length < 4) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const map: Array<{ node: Text; offset: number }> = [];
  let compact = '';
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const data = n.data;
    if (!data) continue;
    for (let i = 0; i < data.length; i++) {
      const nch = normalizeMatchChar(data[i]!);
      if (nch) {
        for (let k = 0; k < nch.length; k++) {
          compact += nch[k];
          map.push({ node: n, offset: i });
        }
      }
    }
  }
  if (!compact.length) return null;

  const makeSpan = (startIdx: number, endIdx: number): Range | null => {
    if (startIdx < 0 || endIdx <= startIdx || endIdx > map.length) return null;
    const first = map[startIdx]!;
    const last = map[endIdx - 1]!;
    try {
      const range = document.createRange();
      range.setStart(first.node, first.offset);
      range.setEnd(last.node, Math.min(last.node.data.length, last.offset + 1));
      return range;
    } catch {
      return null;
    }
  };

  // 1. Full normalized passage match
  const fullPos = compact.indexOf(needle);
  if (fullPos >= 0) return makeSpan(fullPos, fullPos + needle.length);

  // 2. Start-anchor + end-anchor full span match (with prefix/suffix tolerance)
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
    if (matchedEnd > startPos) return makeSpan(startPos, matchedEnd);
    return makeSpan(startPos, Math.min(compact.length, startPos + needle.length));
  }

  // 3. Multi-sentence union fallback
  const sentences = cleaned.split(/(?<=[.!?。！？])\s*/).map(s => s.trim()).filter(Boolean);
  const hits: Array<{ start: number; end: number; len: number }> = [];
  for (const sent of sentences) {
    const sNeedle = normalizeMatchText(sent);
    if (sNeedle.length < 8) continue;
    const pos = compact.indexOf(sNeedle);
    if (pos >= 0) hits.push({ start: pos, end: pos + sNeedle.length, len: sNeedle.length });
  }
  if (hits.length > 0) {
    hits.sort((a, b) => a.start - b.start);
    const maxSpan = Math.max(Math.round(needle.length * 1.6), needle.length + 220);
    const firstHit = hits[0]!;
    let mergedEnd = firstHit.end;
    for (let i = 1; i < hits.length; i++) {
      if (hits[i]!.end - firstHit.start <= maxSpan) mergedEnd = Math.max(mergedEnd, hits[i]!.end);
    }
    if (mergedEnd > firstHit.end) return makeSpan(firstHit.start, mergedEnd);
    const longest = hits.reduce((best, cur) => (cur.len > best.len ? cur : best));
    return makeSpan(longest.start, longest.end);
  }
  return null;
}
