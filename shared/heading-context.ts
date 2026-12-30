import { mapOutsideFences } from './markdown-utils.ts';
import { locateTextMark } from './note-anchor.ts';
import type { Anchor, Question, Turn } from './protocol.ts';

// An uncited "I can't see the text" still has a subject: the last user
// selection. Use it only for an immediate request to recover that passage.
export function previousPassage(input: Question, turns: Turn[]) {
  if (input.selection || input.includeHistory === false || input.excludeCitationIds?.length ||
      input.noteContext || input.noteDraft || input.ephemeral || (input.mode ?? 'qa') !== 'qa' ||
      !/(?:找|看|读|获取|提供|定位|提取|查|没有|缺少|哪|在)[^，。？\n]{0,6}正文|^正文|这(?:一|个)?(?:部分|节|段)|该(?:节|段)|\b(?:this (?:section|passage)|the (?:full|original) text)\b/i.test(input.question) ||
      /第\s*[\d一二三四五六七八九十]+\s*[章节]|\d+\.\d+|\b(?:section|chapter)\s+\d/i.test(input.question)) return;
  const end = input.replaceTurnId ? turns.findIndex(t => t.id === input.replaceTurnId) : turns.length;
  for (let i = end - 1; i >= 0; i--) {
    const turn = turns[i]!;
    if (turn.sessionId !== input.sessionId) continue;
    const a = turn.selection;
    return a && !a.note && !a.chat && !a.imageAsset && !a.additional?.length ? a : undefined;
  }
}

function label(text: string) {
  return text.replace(/\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/[*\x60\u200b\ufeff]/g, '')
    .replace(/\s*#+\s*$/, '').trim().replace(/\s+/g, ' ');
}

// A DOM quote may omit the section number, markup and heading permalink.
// A table-of-contents link or a heading inside a code example is not a section.
export function selectedSection(text: string, anchor: Anchor) {
  if (!anchor.exact || anchor.exact.length > 240 || /[\r\n]/.test(anchor.exact) ||
      anchor.imageAsset || anchor.note || anchor.chat) return;
  const wanted = label(anchor.exact);
  if (!wanted) return;
  const heads: { start: number; level: number; end: number; matches: boolean }[] = [];
  mapOutsideFences(text, (prose, offset) => {
    for (const m of prose.matchAll(/^ {0,3}(#{1,6})[ \t]+([^\r\n]+)/gm)) {
      const title = label(m[2]!);
      const matches = title === wanted || title.replace(/^(?:\d+(?:\.\d+)*[.、]?|第[\d一二三四五六七八九十百]+[章节])\s*/, '') === wanted;
      heads.push({start:offset + m.index, end:offset + m.index + m[0].length, level:m[1]!.length, matches});
    }
    return prose;
  });
  const candidates = heads.filter(h => h.matches);
  if (!candidates.length) return;
  const where = locateTextMark(text,anchor);
  const head = where ? candidates.find(h => h.start <= where.from && h.end >= where.to)
    : candidates.length === 1 ? candidates[0] : undefined;
  if (!head) return;
  const end = heads.find(h => h.start > head.start && h.level <= head.level)?.start ?? text.length;
  if (!text.slice(head.end,end).trim()) return;
  return { start:head.start, end };
}
