import { stripTableLayouts } from './note-table.ts';
import { normalizeMathDelimiters, type NoteChange } from './protocol.ts';
import { splitMarkdownTableRow } from './markdown-utils.ts';
import { noteSections, splitNoteTitle } from './note-sections.ts';

export type InlineStyle = { bold?: boolean; italic?: boolean };

export type InlineToken =
  | { kind: 'text'; text: string; style?: InlineStyle; matchKey: string; weight: number }
  | { kind: 'code'; text: string; style?: InlineStyle; matchKey: string; weight: number }
  | { kind: 'math'; expr: string; style?: InlineStyle; matchKey: string; weight: number }
  | { kind: 'link'; label: string; href: string; style?: InlineStyle; matchKey: string; weight: number }
  | { kind: 'cite'; id: string; style?: InlineStyle; matchKey: string; weight: number }
  | { kind: 'image'; alt: string; src: string; style?: InlineStyle; matchKey: string; weight: number };

export type InlineDiffOp = {
  kind: 'same' | 'added' | 'removed';
  tokens: InlineToken[];
};

export interface MarkdownListItem {
  text: string;
  checked?: boolean;
  depth?: number;
  raw: string;
}

export type MarkdownBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string; raw: string }
  | { kind: 'paragraph'; text: string; raw: string }
  | { kind: 'blockquote'; text: string; raw: string }
  | { kind: 'list'; ordered: boolean; items: MarkdownListItem[]; raw: string }
  | { kind: 'table'; headers: string[]; rows: string[][]; raw: string }
  | { kind: 'code'; lang: string; code: string; raw: string }
  | { kind: 'math'; expr: string; raw: string }
  | { kind: 'image'; alt: string; src: string; href?: string; raw: string }
  | { kind: 'hr'; raw: string };

export type ListItemDiff =
  | { kind: 'same'; item: MarkdownListItem }
  | { kind: 'added'; item: MarkdownListItem }
  | { kind: 'removed'; item: MarkdownListItem }
  | { kind: 'modified'; before: MarkdownListItem; after: MarkdownListItem; inline: InlineDiffOp[] };

export type TableRowDiff =
  | { kind: 'same'; cells: string[] }
  | { kind: 'added'; cells: string[] }
  | { kind: 'removed'; cells: string[] }
  | { kind: 'modified'; cells: Array<{ kind: 'same' | 'modified'; text: string; inline?: InlineDiffOp[] }> };

export type RenderedBlockDiff =
  | { kind: 'same'; block: MarkdownBlock }
  | { kind: 'added'; block: MarkdownBlock }
  | { kind: 'removed'; block: MarkdownBlock }
  | { kind: 'modified-heading'; level: 1 | 2 | 3 | 4 | 5 | 6; inline: InlineDiffOp[] }
  | { kind: 'modified-paragraph'; inline: InlineDiffOp[] }
  | { kind: 'modified-blockquote'; inline: InlineDiffOp[] }
  | { kind: 'modified-list'; ordered: boolean; items: ListItemDiff[] }
  | { kind: 'modified-table'; headers: string[]; headerDiff?: InlineDiffOp[][]; rows: TableRowDiff[] };

export type NoteDocumentSlot =
  | { kind: 'unchanged'; key: string; heading: string; markdown: string; isTitle?: boolean }
  | { kind: 'change'; key: string; change: NoteChange };

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

/** Parse note Markdown into clean structural blocks for rendered WYSIWYG diffing. */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const normalized = normalizeMathDelimiters(stripTableLayouts(markdown));
  const lines = normalized.split(/\r?\n/);
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) { i++; continue; }

    // Fenced code / reading-flow block
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const lang = fenceMatch[2]!.trim().split(/\s+/)[0] || '';
      const close = new RegExp(`^${marker[0]}{${marker.length},}\\s*$`);
      const start = i;
      const code: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i]!.trim())) {
        code.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      const joined = code.join('\n');
      blocks.push({ kind: 'code', lang, code: joined, raw: lines.slice(start, i).join('\n') });
      continue;
    }

    // Display math block $$...$$
    if (trimmed.startsWith('$$')) {
      const start = i;
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push({ kind: 'math', expr: trimmed.slice(2, -2).trim(), raw: trimmed });
        i++;
        continue;
      }
      const expr: string[] = [trimmed.slice(2)];
      i++;
      while (i < lines.length && !lines[i]!.trim().endsWith('$$')) {
        expr.push(lines[i]!);
        i++;
      }
      if (i < lines.length) {
        const last = lines[i]!.trim();
        if (last.length > 2) expr.push(last.slice(0, -2));
        i++;
      }
      blocks.push({ kind: 'math', expr: expr.join('\n').trim(), raw: lines.slice(start, i).join('\n') });
      continue;
    }

    // Standalone image or linked image
    const linkedImg = /^\[!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\]\((https?:\/\/[^)\s]+)\)$/.exec(trimmed);
    const plainImg = linkedImg ? null : /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(trimmed);
    if (linkedImg || plainImg) {
      const match = (linkedImg ?? plainImg)!;
      blocks.push({
        kind: 'image',
        alt: match[1] ?? '',
        src: match[2]!,
        ...(linkedImg ? { href: linkedImg[3]! } : {}),
        raw: trimmed,
      });
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const start = i;
      const headers = splitMarkdownTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|') && lines[i]!.trim()) {
        rows.push(splitMarkdownTableRow(lines[i]!));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows, raw: lines.slice(start, i).join('\n') });
      continue;
    }

    // Heading H1-H6
    const heading = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const text = heading[2]!.replace(/\s+#+\s*$/, '').trim();
      blocks.push({ kind: 'heading', level, text, raw: `${'#'.repeat(level)} ${text}` });
      i++;
      continue;
    }

    // Horizontal rule
    if (/^[-*_]{3,}\s*$/.test(trimmed)) {
      blocks.push({ kind: 'hr', raw: '---' });
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('> ') || trimmed === '>') {
      const start = i;
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i]!.trim().startsWith('> ') || lines[i]!.trim() === '>')) {
        const q = lines[i]!.trim();
        quoteLines.push(q === '>' ? '' : q.slice(2));
        i++;
      }
      const text = quoteLines.join('\n').trim();
      blocks.push({ kind: 'blockquote', text, raw: lines.slice(start, i).join('\n') });
      continue;
    }

    // Bullet / Task / Ordered list
    if (/^(?:[-*+]\s+|\d+\.\s+)/.test(trimmed)) {
      const start = i;
      const ordered = /^\d+\.\s+/.test(trimmed);
      const items: MarkdownListItem[] = [];
      while (i < lines.length) {
        const rawLine = lines[i]!;
        const t = rawLine.trim();
        const isBullet = /^[-*+]\s+/.test(t);
        const isNum = /^\d+\.\s+/.test(t);
        if (!isBullet && !isNum) break;
        const indentSpaces = (rawLine.match(/^(\s*)/)?.[1] ?? '').replace(/\t/g, '  ').length;
        const depth = Math.min(2, Math.floor(indentSpaces / 2));
        if (depth === 0 && (ordered ? !isNum : !isBullet)) break;
        const body = t.replace(/^(?:[-*+]|\d+\.)\s+/, '');
        const task = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        if (task) {
          items.push({ text: task[2]!, checked: task[1]!.toLowerCase() === 'x', ...(depth ? { depth } : {}), raw: rawLine });
        } else {
          items.push({ text: body, ...(depth ? { depth } : {}), raw: rawLine });
        }
        i++;
      }
      blocks.push({ kind: 'list', ordered, items, raw: lines.slice(start, i).join('\n') });
      continue;
    }

    // Paragraph
    const start = i;
    const para = [trimmed];
    i++;
    while (
      i < lines.length
      && lines[i]!.trim()
      && !/^(#{1,6}\s+|`{3,}|~{3,}|\$\$|>\s|>$|[-*+]\s+|\d+\.\s+|[-*_]{3,}\s*$)/.test(lines[i]!.trim())
      && !(lines[i]!.trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
      && !/^!?\[[^\]]*\]\([^)\s]+/.test(lines[i]!.trim())
    ) {
      para.push(lines[i]!.trim());
      i++;
    }
    const text = para.join(' ');
    blocks.push({ kind: 'paragraph', text, raw: lines.slice(start, i).join('\n') });
  }

  return blocks;
}

const INLINE_PATTERN = /(\[(?:E|W)\d+\]|!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|`[^`\n]+`|\$\$[^$\n]+?\$\$|\$(?!\s)(?:\\.|[^$\n])+?(?<!\s)\$|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;
const TEXT_SEGMENT_PATTERN = /([A-Za-z0-9]+(?:[._/%+-][A-Za-z0-9]+)*%?|\s+|[\u4e00-\u9fff]|[^\sA-Za-z0-9\u4e00-\u9fff])/g;

function pushPlainTextTokens(target: InlineToken[], text: string, style?: InlineStyle) {
  const parts = text.match(TEXT_SEGMENT_PATTERN);
  if (!parts) return;
  for (const seg of parts) {
    target.push({
      kind: 'text',
      text: seg,
      ...(style ? { style } : {}),
      matchKey: `t:${seg}`,
      weight: seg.trim() ? seg.length : 0.2,
    });
  }
}

/** Tokenize inline Markdown while preserving bold/italic/code/math/link structure. */
export function tokenizeFormattedInline(raw: string, style?: InlineStyle): InlineToken[] {
  const normalized = normalizeMathDelimiters(raw);
  const tokens: InlineToken[] = [];
  for (const part of normalized.split(INLINE_PATTERN)) {
    if (!part) continue;
    if (/^\[(?:E|W)\d+\]$/.test(part)) {
      const id = part.slice(1, -1);
      tokens.push({ kind: 'cite', id, ...(style ? { style } : {}), matchKey: `e:${id}`, weight: 1 });
      continue;
    }
    if (part.startsWith('![')) {
      const m = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(part);
      if (m) {
        tokens.push({ kind: 'image', alt: m[1] ?? '', src: m[2]!, ...(style ? { style } : {}), matchKey: `i:${m[2]}`, weight: 4 });
        continue;
      }
    }
    if (part.startsWith('[') && part.includes('](') && part.endsWith(')')) {
      const m = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part);
      if (m) {
        tokens.push({ kind: 'link', label: m[1]!, href: m[2]!, ...(style ? { style } : {}), matchKey: `l:${m[1]}|${m[2]}`, weight: m[1]!.length });
        continue;
      }
    }
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
      const code = part.slice(1, -1);
      tokens.push({ kind: 'code', text: code, ...(style ? { style } : {}), matchKey: `c:${code}`, weight: Math.max(2, code.length) });
      continue;
    }
    if (part.startsWith('$$') && part.endsWith('$$') && part.length > 4) {
      const expr = part.slice(2, -2);
      tokens.push({ kind: 'math', expr, ...(style ? { style } : {}), matchKey: `m:${expr}`, weight: Math.max(3, expr.length) });
      continue;
    }
    if (part.startsWith('$') && part.endsWith('$') && part.length > 2) {
      const expr = part.slice(1, -1);
      tokens.push({ kind: 'math', expr, ...(style ? { style } : {}), matchKey: `m:${expr}`, weight: Math.max(2, expr.length) });
      continue;
    }
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      tokens.push(...tokenizeFormattedInline(part.slice(2, -2), { ...style, bold: true }));
      continue;
    }
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) {
      tokens.push(...tokenizeFormattedInline(part.slice(1, -1), { ...style, italic: true }));
      continue;
    }
    pushPlainTextTokens(tokens, part, style);
  }
  return tokens;
}

function lcsAlign<T>(a: T[], b: T[], equal: (x: T, y: T) => boolean, maxCells = 180_000): Array<{ kind: 'same' | 'removed' | 'added'; value: T }> {
  let i = 0;
  let j = 0;
  let endA = a.length;
  let endB = b.length;
  const prefix: Array<{ kind: 'same' | 'removed' | 'added'; value: T }> = [];
  const suffix: Array<{ kind: 'same' | 'removed' | 'added'; value: T }> = [];

  while (i < endA && j < endB && equal(a[i]!, b[j]!)) {
    prefix.push({ kind: 'same', value: b[j]! });
    i++;
    j++;
  }
  while (endA > i && endB > j && equal(a[endA - 1]!, b[endB - 1]!)) {
    suffix.push({ kind: 'same', value: b[endB - 1]! });
    endA--;
    endB--;
  }
  suffix.reverse();

  const mid: Array<{ kind: 'same' | 'removed' | 'added'; value: T }> = [];
  const rows = endA - i;
  const cols = endB - j;
  if (rows === 0) {
    for (let k = j; k < endB; k++) mid.push({ kind: 'added', value: b[k]! });
  } else if (cols === 0) {
    for (let k = i; k < endA; k++) mid.push({ kind: 'removed', value: a[k]! });
  } else if ((rows + 1) * (cols + 1) <= maxCells) {
    const width = cols + 1;
    const dp = new Uint32Array((rows + 1) * width);
    for (let r = rows - 1; r >= 0; r--) {
      for (let c = cols - 1; c >= 0; c--) {
        const idx = r * width + c;
        dp[idx] = equal(a[i + r]!, b[j + c]!)
          ? 1 + dp[idx + width + 1]!
          : Math.max(dp[idx + width]!, dp[idx + 1]!);
      }
    }
    let r = 0;
    let c = 0;
    while (r < rows && c < cols) {
      const idx = r * width + c;
      if (equal(a[i + r]!, b[j + c]!)) {
        mid.push({ kind: 'same', value: b[j + c]! });
        r++;
        c++;
      } else if (dp[idx + width]! >= dp[idx + 1]!) {
        mid.push({ kind: 'removed', value: a[i + r]! });
        r++;
      } else {
        mid.push({ kind: 'added', value: b[j + c]! });
        c++;
      }
    }
    while (r < rows) mid.push({ kind: 'removed', value: a[i + (r++)]! });
    while (c < cols) mid.push({ kind: 'added', value: b[j + (c++)]! });
  } else {
    for (let k = i; k < endA; k++) mid.push({ kind: 'removed', value: a[k]! });
    for (let k = j; k < endB; k++) mid.push({ kind: 'added', value: b[k]! });
  }

  return [...prefix, ...mid, ...suffix];
}

function sameStyle(a?: InlineStyle, b?: InlineStyle): boolean {
  return Boolean(a?.bold) === Boolean(b?.bold) && Boolean(a?.italic) === Boolean(b?.italic);
}

function compactInlineOps(entries: Array<{ kind: 'same' | 'removed' | 'added'; value: InlineToken }>): InlineDiffOp[] {
  const ops: InlineDiffOp[] = [];
  for (const entry of entries) {
    const last = ops.at(-1);
    if (last && last.kind === entry.kind) {
      const prev = last.tokens.at(-1);
      if (prev && prev.kind === 'text' && entry.value.kind === 'text' && sameStyle(prev.style, entry.value.style)) {
        prev.text += entry.value.text;
        prev.weight += entry.value.weight;
      } else {
        last.tokens.push(entry.value.kind === 'text' ? { ...entry.value } : entry.value);
      }
    } else {
      ops.push({ kind: entry.kind, tokens: [entry.value.kind === 'text' ? { ...entry.value } : entry.value] });
    }
  }
  return ops;
}

/**
 * Compute inline rich-text diff between two Markdown inline strings.
 * Returns similarity ratio so callers can fall back to whole-block replacement when rewritten heavily.
 */
export function diffFormattedInline(before: string, after: string): { ops: InlineDiffOp[]; similarity: number } {
  const a = tokenizeFormattedInline(before);
  const b = tokenizeFormattedInline(after);
  if (!a.length && !b.length) return { ops: [], similarity: 1 };
  const aligned = lcsAlign(a, b, (x, y) => x.matchKey === y.matchKey);
  const totalA = a.reduce((sum, t) => sum + t.weight, 0);
  const totalB = b.reduce((sum, t) => sum + t.weight, 0);
  const sameWeight = aligned.reduce((sum, entry) => sum + (entry.kind === 'same' ? entry.value.weight : 0), 0);
  const denom = Math.max(totalA, totalB, 1);
  return {
    ops: compactInlineOps(aligned),
    similarity: sameWeight / denom,
  };
}

function diffListItems(beforeItems: MarkdownListItem[], afterItems: MarkdownListItem[]): ListItemDiff[] {
  const aligned = lcsAlign(
    beforeItems,
    afterItems,
    (a, b) => a.text === b.text && a.checked === b.checked,
  );
  const out: ListItemDiff[] = [];
  let idx = 0;
  while (idx < aligned.length) {
    if (aligned[idx]!.kind === 'same') {
      out.push({ kind: 'same', item: aligned[idx]!.value });
      idx++;
      continue;
    }
    const removed: MarkdownListItem[] = [];
    const added: MarkdownListItem[] = [];
    while (idx < aligned.length && aligned[idx]!.kind !== 'same') {
      if (aligned[idx]!.kind === 'removed') removed.push(aligned[idx]!.value);
      else added.push(aligned[idx]!.value);
      idx++;
    }
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      const bItem = removed[k]!;
      const aItem = added[k]!;
      const { ops, similarity } = diffFormattedInline(bItem.text, aItem.text);
      if (similarity >= 0.28 || (similarity > 0 && Math.max(bItem.text.length, aItem.text.length) <= 24)) {
        out.push({ kind: 'modified', before: bItem, after: aItem, inline: ops });
      } else {
        out.push({ kind: 'removed', item: bItem });
        out.push({ kind: 'added', item: aItem });
      }
    }
    for (let k = paired; k < removed.length; k++) out.push({ kind: 'removed', item: removed[k]! });
    for (let k = paired; k < added.length; k++) out.push({ kind: 'added', item: added[k]! });
  }
  return out;
}

function diffTables(
  before: Extract<MarkdownBlock, { kind: 'table' }>,
  after: Extract<MarkdownBlock, { kind: 'table' }>,
): RenderedBlockDiff[] {
  if (before.headers.length !== after.headers.length) {
    return [{ kind: 'removed', block: before }, { kind: 'added', block: after }];
  }
  const headersChanged = before.headers.some((h, i) => h !== after.headers[i]);
  const headerDiff = headersChanged
    ? after.headers.map((h, i) => diffFormattedInline(before.headers[i] ?? '', h).ops)
    : undefined;
  const key = (row: string[]) => row.join('\u0000');
  const aligned = lcsAlign(before.rows, after.rows, (a, b) => key(a) === key(b));
  const rows: TableRowDiff[] = [];
  let idx = 0;
  while (idx < aligned.length) {
    if (aligned[idx]!.kind === 'same') {
      rows.push({ kind: 'same', cells: aligned[idx]!.value });
      idx++;
      continue;
    }
    const removed: string[][] = [];
    const added: string[][] = [];
    while (idx < aligned.length && aligned[idx]!.kind !== 'same') {
      if (aligned[idx]!.kind === 'removed') removed.push(aligned[idx]!.value);
      else added.push(aligned[idx]!.value);
      idx++;
    }
    const paired = Math.min(removed.length, added.length);
    for (let k = 0; k < paired; k++) {
      const bRow = removed[k]!;
      const aRow = added[k]!;
      // Pair row if first column matches or at least half the cells share content
      const firstMatch = (bRow[0] ?? '') === (aRow[0] ?? '');
      const shared = after.headers.filter((_, c) => (bRow[c] ?? '') === (aRow[c] ?? '')).length;
      if (firstMatch || shared >= Math.ceil(after.headers.length / 2)) {
        rows.push({
          kind: 'modified',
          cells: after.headers.map((_, c) => {
            const bCell = bRow[c] ?? '';
            const aCell = aRow[c] ?? '';
            if (bCell === aCell) return { kind: 'same', text: aCell };
            return { kind: 'modified', text: aCell, inline: diffFormattedInline(bCell, aCell).ops };
          }),
        });
      } else {
        rows.push({ kind: 'removed', cells: bRow });
        rows.push({ kind: 'added', cells: aRow });
      }
    }
    for (let k = paired; k < removed.length; k++) rows.push({ kind: 'removed', cells: removed[k]! });
    for (let k = paired; k < added.length; k++) rows.push({ kind: 'added', cells: added[k]! });
  }
  return [{ kind: 'modified-table', headers: after.headers, ...(headerDiff ? { headerDiff } : {}), rows }];
}

function pairBlockChange(before: MarkdownBlock, after: MarkdownBlock): RenderedBlockDiff[] {
  if (before.kind === 'heading' && after.kind === 'heading') {
    const { ops, similarity } = diffFormattedInline(before.text, after.text);
    if (similarity >= 0.25 || (similarity > 0 && Math.max(before.text.length, after.text.length) <= 28)) {
      return [{ kind: 'modified-heading', level: after.level, inline: ops }];
    }
  }
  if (before.kind === 'paragraph' && after.kind === 'paragraph') {
    const { ops, similarity } = diffFormattedInline(before.text, after.text);
    if (similarity >= 0.28 || (similarity > 0 && Math.max(before.text.length, after.text.length) <= 32)) {
      return [{ kind: 'modified-paragraph', inline: ops }];
    }
  }
  if (before.kind === 'blockquote' && after.kind === 'blockquote') {
    const { ops, similarity } = diffFormattedInline(before.text, after.text);
    if (similarity >= 0.28) {
      return [{ kind: 'modified-blockquote', inline: ops }];
    }
  }
  if (before.kind === 'list' && after.kind === 'list') {
    return [{ kind: 'modified-list', ordered: after.ordered, items: diffListItems(before.items, after.items) }];
  }
  if (before.kind === 'table' && after.kind === 'table') {
    return diffTables(before, after);
  }
  return [{ kind: 'removed', block: before }, { kind: 'added', block: after }];
}

/** Compute structural + rich inline block diffs between two Markdown section texts. */
export function diffMarkdownBlocks(before: string, after: string): RenderedBlockDiff[] {
  const beforeBlocks = before.trim() ? parseMarkdownBlocks(before) : [];
  const afterBlocks = after.trim() ? parseMarkdownBlocks(after) : [];
  if (!beforeBlocks.length) return afterBlocks.map(block => ({ kind: 'added', block }));
  if (!afterBlocks.length) return beforeBlocks.map(block => ({ kind: 'removed', block }));

  const aligned = lcsAlign(beforeBlocks, afterBlocks, (a, b) => a.kind === b.kind && a.raw === b.raw);
  const result: RenderedBlockDiff[] = [];
  let idx = 0;

  while (idx < aligned.length) {
    if (aligned[idx]!.kind === 'same') {
      result.push({ kind: 'same', block: aligned[idx]!.value });
      idx++;
      continue;
    }
    const removed: MarkdownBlock[] = [];
    const added: MarkdownBlock[] = [];
    while (idx < aligned.length && aligned[idx]!.kind !== 'same') {
      if (aligned[idx]!.kind === 'removed') removed.push(aligned[idx]!.value);
      else added.push(aligned[idx]!.value);
      idx++;
    }
    // Pair matching block kinds greedily while preserving order
    const usedAdded = new Set<number>();
    const pending: Array<{ afterIdx: number; diffs: RenderedBlockDiff[] }> = [];
    for (const rem of removed) {
      let matchIdx = -1;
      for (let aIdx = 0; aIdx < added.length; aIdx++) {
        if (usedAdded.has(aIdx)) continue;
        if (added[aIdx]!.kind === rem.kind) {
          matchIdx = aIdx;
          break;
        }
      }
      if (matchIdx >= 0) {
        usedAdded.add(matchIdx);
        pending.push({ afterIdx: matchIdx, diffs: pairBlockChange(rem, added[matchIdx]!) });
      } else {
        result.push({ kind: 'removed', block: rem });
      }
    }
    // Interleave paired diffs and remaining added blocks in target order
    const pairedMap = new Map(pending.map(p => [p.afterIdx, p.diffs]));
    for (let aIdx = 0; aIdx < added.length; aIdx++) {
      const paired = pairedMap.get(aIdx);
      if (paired) result.push(...paired);
      else result.push({ kind: 'added', block: added[aIdx]! });
    }
  }

  return result;
}

/**
 * Assemble a complete, reading-order document mixing untouched sections and proposed changes
 * so users review updates directly on a finished-looking article page.
 */
export function buildNoteDocumentSlots(currentNote: string, changes: NoteChange[]): NoteDocumentSlot[] {
  const slots: NoteDocumentSlot[] = [];
  const current = splitNoteTitle(currentNote ?? '');
  const titleChange = changes.find(c => c.isTitle);
  const sectionChanges = changes.filter(c => !c.isTitle);

  if (titleChange) {
    slots.push({ kind: 'change', key: `title:${titleChange.heading}`, change: titleChange });
  } else if (current.title) {
    slots.push({ kind: 'unchanged', key: `title:${current.title}`, heading: '# ' + current.title, markdown: '# ' + current.title, isTitle: true });
  }

  const currentSections = noteSections(current.content);
  const byHeading = new Map<string, NoteChange>();
  const insertedBefore = new Map<string, NoteChange[]>();
  const appended: NoteChange[] = [];

  for (const change of sectionChanges) {
    if (change.before || currentSections.some(sec => sec.heading === change.heading)) {
      byHeading.set(change.heading, change);
    } else if (change.insertBefore && currentSections.some(sec => sec.heading === change.insertBefore)) {
      const list = insertedBefore.get(change.insertBefore) ?? [];
      list.push(change);
      insertedBefore.set(change.insertBefore, list);
    } else {
      appended.push(change);
    }
  }

  const placedHeadings = new Set<string>();
  for (const sec of currentSections) {
    const beforeHere = insertedBefore.get(sec.heading);
    if (beforeHere) {
      for (const add of beforeHere) {
        slots.push({ kind: 'change', key: `add:${add.heading}`, change: add });
        placedHeadings.add(add.heading);
      }
    }
    const matched = !placedHeadings.has(sec.heading) && byHeading.get(sec.heading);
    if (matched) {
      slots.push({ kind: 'change', key: `chg:${matched.heading}`, change: matched });
      placedHeadings.add(matched.heading);
    } else {
      slots.push({ kind: 'unchanged', key: `keep:${sec.heading}:${sec.start}`, heading: sec.heading, markdown: sec.text });
    }
  }

  for (const change of sectionChanges) {
    if (!placedHeadings.has(change.heading) && !appended.includes(change)) {
      slots.push({ kind: 'change', key: `chg:${change.heading}`, change });
      placedHeadings.add(change.heading);
    }
  }
  for (const add of appended) {
    if (!placedHeadings.has(add.heading)) {
      slots.push({ kind: 'change', key: `add:${add.heading}`, change: add });
      placedHeadings.add(add.heading);
    }
  }

  return slots;
}

export function summarizeNoteChanges(changes: NoteChange[]) {
  let added = 0;
  let revised = 0;
  let removed = 0;
  for (const change of changes) {
    if (change.isTitle) continue;
    if (!change.after) removed++;
    else if (!change.before) added++;
    else revised++;
  }
  return { added, revised, removed, total: added + revised + removed };
}
