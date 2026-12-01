import { MAX_QUOTE_CHARS, type Anchor } from './protocol.ts';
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
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  const pageHash = (h >>> 0).toString(16).padStart(8, '0') + text.length.toString(16).padStart(8, '0');
  return { text, segments, pageHash };
}

export function makeAnchor(range: Range, root: HTMLElement): Anchor | null {
  if (!range.intersectsNode(root)) return null;
  const { text, segments, pageHash } = buildTextIndex(root);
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
    pageHash,
  };
}

export function locateInReader(anchor: Anchor, root: HTMLElement): Range | null {
  const { text, segments } = buildTextIndex(root);
  let pos = text.startsWith(anchor.exact, anchor.start) ? anchor.start : text.indexOf(anchor.exact);
  if (pos < 0) return null;
  const end = pos + anchor.exact.length;
  const first = segments.find(s => s.end > pos);
  const last = segments.find(s => s.end >= end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, Math.max(0, pos - first.start));
  range.setEnd(last.node, Math.min(last.node.data.length, end - last.start));
  return range;
}
