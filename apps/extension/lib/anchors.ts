import { MAX_QUOTE_CHARS, type Anchor } from '../../../shared/protocol.ts';

const exclude = 'script, style, noscript, template, textarea, input, select, [hidden], [aria-hidden="true"], [contenteditable="true"]';
const blocks = 'article, section, div, p, li, td, th, pre, blockquote, h1, h2, h3, h4, h5, h6, dt, dd, figcaption';
const CONTEXT = 48;
const MAX_INDEX = 750_000;

interface Segment {
  node: Text;
  sourceStart: number;
  sourceEnd: number;
  start: number;
  end: number;
}

export function textIndex() {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode: node => node.parentElement?.closest(exclude) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const segments: Segment[] = [];
  const pieces: string[] = [];
  let length = 0;
  let blank = true;
  let previous: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node && length < MAX_INDEX; node = walker.nextNode() as Text | null) {
    const block = node.parentElement?.closest(blocks) ?? null;
    if (previous !== block && !blank) {
      pieces.push(' ');
      length++;
      blank = true;
    }
    previous = block;
    for (const match of node.data.matchAll(/\s+|\S+/g)) {
      const isBlank = /^\s/.test(match[0]);
      if (isBlank && blank) continue;
      const piece = (isBlank ? ' ' : match[0]).slice(0, MAX_INDEX - length);
      if (!piece) break;
      pieces.push(piece);
      segments.push({ node, sourceStart: match.index, sourceEnd: match.index + (isBlank ? match[0].length : piece.length), start: length, end: length + piece.length });
      length += piece.length;
      blank = isBlank;
    }
  }
  return { text: pieces.join(''), segments };
}

function signature(text: string) {
  let value = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 0x01000193);
  return (value >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
}

type TextIndex = ReturnType<typeof textIndex>;

export function anchorFor(range: Range, { text, segments }: TextIndex): Anchor | null {
  let first = -1;
  let last = -1;
  for (const segment of segments) {
    if (!range.intersectsNode(segment.node)) continue;
    const from = range.startContainer === segment.node ? Math.max(range.startOffset, segment.sourceStart) : segment.sourceStart;
    const to = range.endContainer === segment.node ? Math.min(range.endOffset, segment.sourceEnd) : segment.sourceEnd;
    if (from >= to) continue;
    const width = segment.end - segment.start;
    const collapsedSpace = width !== segment.sourceEnd - segment.sourceStart;
    if (first < 0) first = collapsedSpace ? segment.start : segment.start + from - segment.sourceStart;
    last = collapsedSpace ? segment.end : segment.start + to - segment.sourceStart;
  }
  if (first < 0) return null;
  const selected = text.slice(first, last);
  const exact = selected.trim();
  if (!exact || exact.length > MAX_QUOTE_CHARS) return null;
  const start = first + selected.length - selected.trimStart().length;
  const end = start + exact.length;
  return { exact, start, prefix: text.slice(Math.max(0, start - CONTEXT), start), suffix: text.slice(end, end + CONTEXT), pageHash: signature(text) };
}

function overlap(a: string, b: string, reverse: boolean) {
  let count = 0;
  while (count < a.length && count < b.length && a[reverse ? a.length - count - 1 : count] === b[reverse ? b.length - count - 1 : count]) count++;
  return count;
}

export function locator({ text, segments }: TextIndex) {
  const pageHash = signature(text);

  return (anchor: Anchor): Range | null => {
    const { exact, start, prefix, suffix } = anchor;
    let match = start;
    if (anchor.pageHash !== pageHash || !text.startsWith(exact, start)) {
      const candidates = [];
      for (let i = text.indexOf(exact); i >= 0; i = text.indexOf(exact, i + 1)) {
        if (candidates.length >= 128) return null;
        candidates.push({ start: i, score: overlap(prefix, text.slice(Math.max(0, i - prefix.length), i), true)
          + overlap(suffix, text.slice(i + exact.length, i + exact.length + suffix.length), false) });
      }
      candidates.sort((a, b) => b.score - a.score);
      const [best, next] = candidates;
      if (!best || (next && (best.score < 8 || best.score - next.score < 4))) return null;
      match = best.start;
    }

    const end = match + exact.length;
    const first = segments.find(part => part.end > match);
    const last = segments.find(part => part.end >= end);
    if (!first || !last) return null;
    const range = document.createRange();
    range.setStart(first.node, first.sourceStart + Math.max(0, match - first.start));
    range.setEnd(last.node, end === last.end ? last.sourceEnd : last.sourceStart + end - last.start);
    return range;
  };
}
