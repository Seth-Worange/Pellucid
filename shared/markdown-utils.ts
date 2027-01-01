// Only a matching marker at least as long as the opener closes a fence.
// An incomplete stream can end inside a code sample.
type MarkdownTransform = (text: string, offset: number) => string;
export function mapOutsideFences(text: string, transform: MarkdownTransform, closedFence?: MarkdownTransform): string {
  const lines = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)/gm;
  let start = 0, fence = '', result = '';
  for (const match of text.matchAll(lines)) {
    const marker = match[1]!, suffix = match[2]!;
    if (!fence) {
      if (marker[0] === '\x60' && suffix.includes('\x60')) continue;
      result += transform(text.slice(start, match.index), start);
      start = match.index;
      fence = marker;
    } else if (marker.startsWith(fence) && !suffix.trim()) {
      const end = match.index + match[0].length;
      const block = text.slice(start, end);
      result += closedFence ? closedFence(block, start) : block;
      start = end;
      fence = '';
    }
  }
  return result + (fence ? text.slice(start) : transform(text.slice(start), start));
}

// A literal (escaped) pipe in prose doesn't make it a table row.
export function hasTablePipe(line: string, from = 0) {
  for (let i=from; i<line.length; i++) {
    if (line[i] === '|') return true;
    if (line[i] === '\\') i++;
  }
  return false;
}

export function isTableSeparator(line: string) {
  return line.includes('|') && splitMarkdownTableRow(line).every(cell => /^:?-+:?$/.test(cell));
}

/**
 * Splits a GFM table row into cells while preserving escaped pipes (`\|`).
 */
export function splitMarkdownTableRow(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !/(?:^|[^\\])(?:\\\\)*\\\|$/.test(s)) s = s.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '\\' && s[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}
