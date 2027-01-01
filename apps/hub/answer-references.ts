import { mapOutsideFences } from '../../shared/markdown-utils.ts';
import type { Citation } from '../../shared/protocol.ts';

// IDs belong to one answer. Inline code, links, escaped brackets and code
// samples can contain identical text without referring to any evidence.
const marker = /(?<!\x60)(\x60+)(?!\x60)[\s\S]*?(?<!\x60)\1(?!\x60)|(?<![!\\\[])\[[EW]\d+(?:[ \t]*[,，、][ \t]*[EW]\d+)*\](?![\](:]|\[(?![EW]\d+[,，、\]]))/g;
const visual = /^ {0,3}(?:\x60{3,}|~{3,})[ \t]*reading-(?:widget|lab|compare|flow|scene|ui)[ \t]*[\r\n]+/i;

export function referenceSpans(answer: string, from = 0, to = answer.length) {
  const spans: { start: number; end: number; ids: string[] }[] = [];
  if (!/\[[EW]\d/.test(answer)) return spans;
  function scan(prose: string, offset: number) {
    if (offset >= to || offset + prose.length <= from) return '';
    for (const match of prose.matchAll(marker)) {
      const start = offset + match.index;
      if (start >= to) break;
      if (match[1] || start < from) continue;
      spans.push({ start, end: start + match[0].length, ids: match[0].match(/[EW]\d+/g)! });
    }
    return '';
  }
  mapOutsideFences(answer, scan, (block, offset) => {
    // Don't let the inline-code matcher swallow a whole interactive card.
    const header = visual.exec(block)?.[0];
    if (!header) return '';
    const end = Math.max(block.lastIndexOf('\n'), block.lastIndexOf('\r'));
    return scan(block.slice(header.length, end), offset + header.length);
  });
  return spans;
}

export function mapReferences(answer: string, resolve: (id: string) => string | undefined) {
  let cursor = 0, text = '';
  for (const { start, end, ids } of referenceSpans(answer)) {
    const replacement = ids.map(id => {
      const next = resolve(id);
      return next ? '[' + next + ']' : '';
    }).join('');
    const trim = !replacement && start > cursor && /[ \t]/.test(answer[start - 1]!);
    text += answer.slice(cursor, trim ? start - 1 : start) + replacement;
    cursor = end;
  }
  return text + answer.slice(cursor);
}

export const citedIds = (answer: string) => new Set(referenceSpans(answer).flatMap(s => s.ids));

// Normalize grouped evidence for the existing E/W buttons on both clients.
// Unknown markers carry no authority to access a document or an image.
export function bindReferences(answer: string, available: Citation[]) {
  const ids = new Set<string>();
  const text = mapReferences(answer, id => { ids.add(id); return id; });
  return { answer: text, citations: available.filter(c => ids.has(c.id)) };
}
