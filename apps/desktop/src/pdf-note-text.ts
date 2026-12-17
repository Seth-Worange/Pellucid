import type { PageDrawing, PdfTextRun } from '../../../shared/protocol.ts';

export type NoteStyle = Pick<PageDrawing, 'textColor' | 'framed' | 'fontSize' | 'bold'>;
export type TextFormat = Omit<NoteStyle, 'framed'>;
export type NoteFormatting = {
  apply?: (patch: NoteStyle) => boolean;
  selection: (style?: TextFormat) => void;
};
type Part = TextFormat & { text: string };

export function noteParts(text: string, runs?: PdfTextRun[]) {
  const parts: Part[] = [];
  let offset = 0;
  for (const { start, end, ...style } of runs ?? []) {
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    parts.push({ text: text.slice(start, end), ...style });
    offset = end;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}

export function runStyle(style: TextFormat) {
  return { color: style.textColor, fontSize: style.fontSize, fontWeight: style.bold == null ? undefined : style.bold ? 700 : 400 };
}

// A whole-box change replaces just the corresponding attribute in existing runs.
export function wholeNoteStyle(note: PageDrawing, patch: NoteStyle) {
  if (!note.runs?.length || patch.framed !== undefined) return patch;
  const runs = note.runs.map(run => ({ ...run,
    ...(patch.bold !== undefined && { bold: undefined }),
    ...(patch.textColor && { textColor: undefined }),
    ...(patch.fontSize && { fontSize: undefined }),
  })).filter(run => run.bold !== undefined || run.textColor || run.fontSize);
  return { ...patch, runs };
}

// The editable DOM contains plain text and spans we create ourselves. Never save or load HTML.
export function bindNoteText(root: HTMLElement, note: PageDrawing, formatting: NoteFormatting) {
  let range: [number, number] | undefined;
  function paint(parts: Part[]) {
    root.replaceChildren(...parts.map(part => {
      const span = document.createElement('span');
      span.textContent = part.text;
      if (part.textColor) { span.style.color = part.textColor; span.dataset.ink = part.textColor; }
      if (part.bold != null) span.style.fontWeight = part.bold ? '700' : '400';
      if (part.fontSize) span.style.fontSize = part.fontSize + 'px';
      return span;
    }));
  }
  function read() {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const runs: PdfTextRun[] = [];
    let text = '';
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const span = node.parentElement!;
      const start = text.length;
      text += node.nodeValue;
      if (span === root || text.length === start) continue;
      const textColor = span.dataset.ink;
      const bold = span.style.fontWeight ? span.style.fontWeight === '700' : undefined;
      const fontSize = parseInt(span.style.fontSize) || undefined;
      if (!textColor && bold == null && !fontSize) continue;
      const last = runs.at(-1);
      if (last && last.end === start && last.textColor === textColor && last.bold === bold && last.fontSize === fontSize) {
        last.end = text.length;
      } else runs.push({ start, end: text.length, textColor, bold, fontSize });
    }
    return { text, runs };
  }
  function track() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const r = selection.getRangeAt(0);
    if (!root.contains(r.commonAncestorContainer)) return;
    if (r.collapsed) {
      if (range) formatting.selection();
      range = undefined;
      return;
    }
    const before = document.createRange();
    before.selectNodeContents(root);
    before.setEnd(r.startContainer, r.startOffset);
    const start = before.toString().length;
    range = [start, start + r.toString().length];
    const run = read().runs.find(item => item.start <= start && item.end > start);
    formatting.selection(run);
  }
  function apply(patch: NoteStyle) {
    if (patch.framed !== undefined) return false;
    const { text, runs } = read();
    const [start, end] = range ?? [0, text.length];
    const partial = end > start && (start > 0 || end < text.length);
    if (!partial && !runs.length) return false;
    const parts: Part[] = [];
    let offset = 0;
    for (const { text: value, ...style } of noteParts(text, runs)) {
      const stop = offset + value.length;
      const a = Math.max(start, offset), b = Math.min(end, stop);
      if (a >= b) parts.push({ text: value, ...style });
      else {
        if (a > offset) parts.push({ text: value.slice(0, a - offset), ...style });
        parts.push({ text: value.slice(a - offset, b - offset), ...style, ...patch });
        if (b < stop) parts.push({ text: value.slice(b - offset), ...style });
      }
      offset = stop;
    }
    const y = root.scrollTop;
    paint(parts);
    root.focus({ preventScroll: true });
    if (range) {
      const nodes = Array.from(root.childNodes);
      const point = (i: number) => {
        for (const node of nodes) {
          const length = node.textContent?.length ?? 0;
          if (i <= length) return [node.firstChild!, i] as const;
          i -= length;
        }
        return [root, nodes.length] as const;
      };
      window.getSelection()?.setBaseAndExtent(...point(start), ...point(end));
      track();
    }
    root.scrollTop = y;
    return partial;
  }
  paint(noteParts(note.text ?? '', note.runs));
  formatting.apply = apply;
  document.addEventListener('selectionchange', track);
  return { read, dispose() {
    document.removeEventListener('selectionchange', track);
    if (formatting.apply === apply) { formatting.apply = undefined; formatting.selection(); }
  } };
}
