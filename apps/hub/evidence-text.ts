import type { Anchor, Citation, TurnRevision } from '../../shared/protocol.ts';
import { referenceSpans } from './answer-references.ts';

export type DocumentHit = { text: string; page?: number; anchor?: Anchor };

// Tool dispatch, loop detection and both kinds of text index share these
// bounds. Searches may span a chapter. Direct reads cover at most three pages.
export function searchPages(page?: number, endPage?: number) {
  if (page === undefined && endPage === undefined) return {};
  return {page: page ?? 1, endPage: endPage ?? page};
}

export function readEnd(start: number, end = start) {
  return Math.min(start + 2, Math.max(start, end));
}

// Use the text actually delivered, not the unsliced passage. A different
// location, version or excerpt must keep its own citation even on a hit.
export function documentKey(hit: DocumentHit & Pick<Citation, 'sourceId' | 'versionId'>) {
  return JSON.stringify([hit.sourceId, hit.versionId, hit.page ?? hit.anchor?.page, hit.anchor, hit.text]);
}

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

// The archive index, live pages and tool reads must agree on passage boundaries.
// Split long OCR runs as well as normal paragraphs. Keep punctuation and offsets
// intact inside each excerpt, including decimals, code and URLs.
export function splitIntoCiteChunks(markdown: string, width = 360) {
  if (!Number.isSafeInteger(width) || width < 2) throw new RangeError('Invalid passage width');
  const chunks: {text:string; page?:number}[] = [];
  let page: number | undefined;
  let buffer = '';
  const flush = () => {
    if (!buffer) return;
    chunks.push({text:(page ? '## 第 ' + page + ' 页\n\n' : '') + buffer, page});
    buffer = '';
  };
  for (const part of markdown.split(/\n{2,}/)) {
    const block = part.trim();
    if (!block) continue;
    const header = /^##\s*第\s*(\d+)\s*页$/.exec(block);
    if (header) {
      flush();
      page = Number(header[1]);
      continue;
    }
    if (buffer && buffer.length + block.length + 2 > width) flush();
    let start = 0;
    while (block.length - start > width) {
      const end = start + width;
      const floor = start + Math.floor(width / 2);
      let sentence = 0, space = 0;
      for (let i = end; i >= floor; i--) {
        const prev = block[i-1]!;
        if (/[。！？\n]/.test(prev) || (/[.!?]/.test(prev) && /\s/.test(block[i]!))) {
          sentence = i;
          break;
        }
        if (!space && /\s/.test(prev)) space = i;
      }
      let cut = sentence || space || end;
      if (/[\uD800-\uDBFF]/.test(block[cut-1]!)) cut--;
      buffer = block.slice(start, cut).trim();
      flush();
      start = cut;
    }
    const tail = block.slice(start).trim();
    if (tail) buffer = buffer ? buffer + '\n\n' + tail : tail;
  }
  flush();
  return chunks;
}

export const stopWords = new Set([
  '的','了','在','是','和','与','这','那','及','对','于','中','为','有','也','都','而','被','将','把','从','向','到','等','可','能','会','要','就','并','或','以','其',
  '什么','哪些','如何','怎么','为什么','请问','是否','这个','这份','哪个','多少','可以',
  'a','i','my','the','and','for','that','with','this','from','are','was','were','is','in','on','to','of','as','by','an','be','it','or','at',
  'what','how','why','which','where','when','does','did','do','can','would','could','should','has','have','had',
]);

// Reserve slots for content words before single characters. Segmenting an
// entire synthesis seed would include unrelated notes and stall the Hub.
export function queryTerms(query: string, allowSingle = true) {
  const keywords = new Set<string>(), singles = new Set<string>(), fallback = new Set<string>();
  const pairs = new Set<string>();
  let previous = '', end = -1, scanned = 0;
  for (const { segment, isWordLike, index } of segmenter.segment(query)) {
    if (!isWordLike) continue;
    const word = segment.toLowerCase();
    const single = [...word].length === 1;
    if (!single || allowSingle) {
      fallback.add(word);
      if (!stopWords.has(word)) (single ? singles : keywords).add(word);
    }
    // ICU often splits Chinese technical terms into two adjacent singletons.
    const han = single && /^\p{Script=Han}$/u.test(word) && !stopWords.has(word);
    if (end === index && previous && han) pairs.add(previous + word);
    previous = han ? word : '';
    end = index + segment.length;
    if (keywords.size === 20 || ++scanned === 64) break;
  }
  if (allowSingle && keywords.size < 20) {
    for (const match of query.slice(0, 2048).matchAll(/[a-z0-9][a-z0-9._-]*[a-z0-9]/gi)) {
      if (/[._-]/.test(match[0])) keywords.add(match[0].toLowerCase());
      if (keywords.size === 20) break;
    }
  }
  for (const pair of pairs) if (keywords.size < 20 && !stopWords.has(pair)) keywords.add(pair);
  for (const word of singles) if (keywords.size < 20) keywords.add(word);
  return keywords.size ? [...keywords] : [...fallback].slice(0,20);
}

// Offsets refer to the stored answer, even when expanding a short marker
// into a long source URL. Keep both text and citation boundaries intact.
export function conversationPage({ answer, question, citations }: TurnRevision, offset: number) {
  const refs = new Map(citations.map(item => [item.id, item]));
  let cursor = offset;
  let text = '';
  const limit = 5000;
  let end = Math.min(answer.length, offset + limit);
  for (const { start: at, end: after, ids } of referenceSpans(answer, offset, end)) {
    if (text.length + at - cursor > limit) break;
    let label = '';
    for (const id of ids) {
      const citation = refs.get(id);
      const part = citation?.url ? ' (' + citation.url + ')' : citation?.anchor?.page ? '（第 ' + citation.anchor.page + ' 页）' : '';
      if (label.length + part.length > limit) break;
      label += part;
    }
    if (at > offset && text.length + at - cursor + label.length > limit) {
      end = at;
      break;
    }
    text += answer.slice(cursor, at) + label;
    cursor = after;
  }
  end = Math.max(cursor, Math.min(end, cursor + limit - text.length));
  if (end > cursor && /[\uD800-\uDBFF]/.test(answer[end - 1]!)) end--;
  text += answer.slice(cursor, end);
  const more = end < answer.length;
  return { question, text, more, ...(more ? { nextOffset: end } : {}) };
}
