import { splitMarkdownTableRow } from './markdown-utils.ts';

// Keep the table itself portable GFM. Only resized tables carry a private layout hint.
const layoutLine = /^<!--pellucid-table:(\d{1,3}(?:,\d{1,3})*)\/(\d{1,3}(?:,\d{1,3})*)-->$/;
export const hasTableLayout = (line: string) => line.startsWith('<!--pellucid-table:') && layoutLine.test(line);
export type TableSize = { widths: number[]; heights: number[] };
export const columnLimits = [64, 880] as const;
export const rowLimits = [32, 680] as const;
export type TableAxis = 'widths' | 'heights';
export const limitSize = (axis: TableAxis, px: number) => {
  const [min,max] = axis === 'widths' ? columnLimits : rowLimits;
  return Math.round(Math.min(max, Math.max(min, px)));
};

// Scale from the original measured sizes on every frame. Distribute rounding
// error and any space left by clamped cells without accumulating drag drift.
export function scaleTableAxis(axis: TableAxis, sizes: number[], delta: number) {
  const total = sizes.reduce((sum,n) => sum+n, 0);
  if (!total || !delta) return sizes;
  const [min,max] = axis === 'widths' ? columnLimits : rowLimits;
  const goal = Math.min(max*sizes.length, Math.max(min*sizes.length, Math.round(total+delta)));
  const next = sizes.map(n => limitSize(axis, n*goal/total));
  let remaining = goal - next.reduce((sum,n) => sum+n, 0);
  if (remaining) {
    const bound = remaining > 0 ? max : min;
    let room = bound*sizes.length - (goal-remaining);
    for (let i=0; i<next.length && remaining; i++) {
      const available = bound-next[i]!;
      const adjustment = Math.round(remaining*available/room);
      next[i]! += adjustment;
      room -= available;
      remaining -= adjustment;
    }
  }
  return next;
}
export function tableSize(line: string, cols: number, rows: number): TableSize {
  const match = layoutLine.exec(line);
  function sizes(axis: TableAxis, value: string | undefined, length: number) {
    const values = value?.split(',') ?? [];
    return Array.from({length}, (_, i) => Number(values[i]) ? limitSize(axis, Number(values[i])) : 0);
  }
  return { widths: sizes('widths', match?.[1], cols), heights: sizes('heights', match?.[2], rows) };
}
export function layoutSuffix({widths, heights}: TableSize) {
  if (!widths.some(Boolean) && !heights.some(Boolean)) return '';
  return '\n<!--pellucid-table:' + widths.join(',') + '/' + heights.join(',') + '-->';
}

// A geometry-only change must not reformat user-written Markdown.
export function withTableSize(text: string, size: TableSize) {
  const last = text.lastIndexOf('\n');
  const base = last >= 0 && hasTableLayout(text.slice(last+1)) ? text.slice(0,last) : text;
  return base + layoutSuffix(size);
}

export function parseTable(text: string) {
  const lines = text.split('\n');
  const meta = hasTableLayout(lines.at(-1)!) ? lines.pop()! : '';
  const align = splitMarkdownTableRow(lines.splice(1, 1)[0]!);
  const rows = lines.map(splitMarkdownTableRow);
  const cols = rows[0]!.length;
  return { rows, align, size: tableSize(meta, cols, rows.length) };
}
export type NoteGrid = ReturnType<typeof parseTable>;
export function serializeTable({rows,align,size}: NoteGrid) {
  const lines = rows.slice();
  lines.splice(1,0,align);
  return lines.map(row => '| ' + row.map(c => c.replaceAll('|', '\\|')).join(' | ') + ' |').join('\n') + layoutSuffix(size);
}
export function emptyTable(rows: number, cols: number) {
  return serializeTable({
    rows: Array.from({length:rows}, () => Array<string>(cols).fill('')),
    align: Array<string>(cols).fill('---'), size: tableSize('',cols,rows),
  });
}
export function changeGrid(grid: NoteGrid, axis: TableAxis, index: number, remove: boolean) {
  const { rows, align, size } = grid;
  const len = size[axis].length;
  if (index < 0 || index > len || (remove && (len === 1 || index === len))) return grid;
  const adjust = <T>(items: T[], fill: T) => {
    const result = items.slice();
    while (result.length < len) result.push(fill);
    if (remove) result.splice(index,1);
    else result.splice(index,0,fill);
    return result;
  };
  const next = { ...size, [axis]: adjust(size[axis], 0) };
  return axis === 'widths'
    ? { rows: rows.map(row => adjust(row,'')), align: adjust(align,'---'), size: next }
    : { rows: adjust(rows, Array<string>(align.length).fill('')), align, size: next };
}

// A model never has to reproduce dimensions. Keep the exact local snapshot for
// concurrency checks, and strip only recognized layout lines from outward text.
function mapLayouts(text: string, map: (table: string, suffix: string) => string) {
  const lines = text.split('\n');
  const output: string[] = [];
  let fence = '';
  for (let i=0; i<lines.length; i++) {
    const line = lines[i]!;
    const marker = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence=marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence='';
    }
    const separator = lines[i+1];
    if (fence || !line.includes('|') || !separator?.includes('|')
        || !splitMarkdownTableRow(separator).every(cell=>/^:?-+:?$/.test(cell))) {
      output.push(line);
      continue;
    }
    const start=i;
    i++;
    while (lines[i+1]?.includes('|')) i++;
    const table = lines.slice(start,i+1).join('\n');
    const suffix = hasTableLayout(lines[i+1] ?? '') ? lines[++i]! : '';
    output.push(table);
    const hint = map(table,suffix);
    if (hint) output.push(hint);
  }
  return output.join('\n');
}
export const stripTableLayouts = (text: string) =>
  text.includes('<!--pellucid-table:') ? mapLayouts(text, () => '') : text;
export function preserveTableLayouts(previous: string, next: string) {
  if (!previous.includes('<!--pellucid-table:')) return stripTableLayouts(next);
  const layouts = new Map<string,string>();
  mapLayouts(previous,(table,hint)=>{
    layouts.set(table,layouts.has(table) ? '' : hint);
    return '';
  });
  return mapLayouts(next,table=>layouts.get(table) ?? '');
}
