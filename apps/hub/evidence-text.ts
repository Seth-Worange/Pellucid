import type { TurnRevision } from '../../shared/protocol.ts';

export function trimToSentenceEnd(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  const end = /[\uD800-\uDBFF]/.test(clean[maxLen - 1] ?? '') ? maxLen - 1 : maxLen;
  const slice = clean.slice(0, end);
  const minKeep = Math.floor(maxLen * 0.55);
  let cut = -1;
  for (let i = slice.length - 1; i >= minKeep; i--) {
    const ch = slice[i]!;
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？'
      || ((ch === '.' || ch === '!' || ch === '?') && (i === slice.length - 1 || /\s/.test(slice[i + 1]!)))) {
      cut = i + 1;
      break;
    }
  }
  if (cut > 0) return slice.slice(0, cut).trim();
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > minKeep ? slice.slice(0, lastSpace) : slice).trim();
}

export const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

// Stop segmenting once all ranking slots are filled. A synthesis seed can
// contain the comments of an entire library item.
export function queryTerms(query: string, allowSingle = true) {
  const terms = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(query)) {
    if (!isWordLike || (!allowSingle && [...segment].length < 2)) continue;
    terms.add(segment.toLowerCase());
    if (terms.size === 20) return [...terms];
  }
  if (allowSingle) {
    for (const match of query.matchAll(/[a-z0-9][a-z0-9._-]{1,}/gi)) {
      terms.add(match[0].toLowerCase());
      if (terms.size === 20) break;
    }
  }
  return [...terms];
}

// Offsets refer to the stored answer, even when expanding a short marker
// into a long source URL. Keep both text and citation boundaries intact.
export function conversationPage({ answer, question, citations }: TurnRevision, offset: number) {
  const refs = new Map(citations.map(item => [item.id, item]));
  let cursor = offset;
  let text = '';
  const limit = 5000;
  let end = Math.min(answer.length, offset + limit);
  for (const match of answer.slice(offset, end + 20).matchAll(/\[([EW]\d+)\]/g)) {
    const at = offset + match.index;
    if (at >= end || text.length + at - cursor > limit) break;
    const citation = refs.get(match[1]!);
    const label = citation?.url ? ' (' + citation.url + ')' : citation?.anchor?.page ? '（第 ' + citation.anchor.page + ' 页）' : '';
    if (at > offset && text.length + at - cursor + label.length > limit) {
      end = at;
      break;
    }
    text += answer.slice(cursor, at) + label;
    cursor = at + match[0].length;
  }
  end = Math.max(cursor, Math.min(end, cursor + limit - text.length));
  if (end > cursor && /[\uD800-\uDBFF]/.test(answer[end - 1]!)) end--;
  text += answer.slice(cursor, end);
  const more = end < answer.length;
  return { question, text, more, ...(more ? { nextOffset: end } : {}) };
}
