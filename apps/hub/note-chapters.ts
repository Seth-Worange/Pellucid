import type { PdfIndexStatus, Question } from '../../shared/protocol.ts';
import { HttpError } from './store.ts';

export class MissingChaptersError extends HttpError {
  readonly missingChapters: number[];

  constructor(missing: number[]) {
    const label = '第 ' + missing.slice(0, 8).join('、') + (missing.length > 8 ? ' 章等缺失章节' : ' 章');
    super(400, '请先提供' + label + '的正文，或将其补入当前笔记。目录和章节链接不能代替正文，原笔记未修改。');
    this.missingChapters = missing;
  }
}

function numberOf(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = '零一二三四五六七八九';
  const [tens, ones] = value.split('十');
  return ones === undefined ? digits.indexOf(tens!) : (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
}

// Keep the unit attached to the list. A course number in a title, a section
// like 2.3, or a count such as "全书共 3 章" isn't a chapter reference.
const numeral = String.raw`(?:\d+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])`;
const list = String.raw`${numeral}(?:\s*(?:[,，、及和与到至–—~-]|and\b|to\b)\s*第?\s*${numeral})*`;
const request = new RegExp(String.raw`(?<![\d.])(第\s*)?(${list})\s*章|\bchapters?\s+(${list})\b(?!\.\d)`, 'giu');

const chapterLimit = 12;

export function requestedChapters(question: string, draft = false) {
  const chapters = new Set<number>();
  // Avoid expanding unbounded ranges. Ordinary QA can fall back to the
  // normal search, but a replacement must never silently omit chapters.
  const overflow = () => {
    if (draft) throw new HttpError(400, '章节范围过大或编号无效，请核对章号并分次整理，每次最多 ' + chapterLimit + ' 章。');
    return [];
  };
  // Normalise "第 2 章到第 4 章" to the same range as "第 2 到第 4 章".
  const source = question.replace(/章(?=\s*[到至–—~-]\s*第?\s*[\d一二三四五六七八九十]+\s*章)/g, '');
  for (const match of source.matchAll(request)) {
    const part = (match[2] ?? match[3])!;
    if (!draft && !match[1] && !match[3] && !/[,，、及和与到至–—~-]/.test(part)) continue;
    let previous = 0;
    for (const token of part.matchAll(/([到至–—~-]|to)?\s*第?\s*(\d+|[一二三四五六七八九十]+)/gi)) {
      const n = numberOf(token[2]!);
      if (!Number.isSafeInteger(n) || n < 1 || n > 9999) return overflow();
      if (token[1] && previous && (n < previous || n - previous >= chapterLimit)) return overflow();
      if (token[1] && previous && n > previous) {
        for (let i = previous + 1; i < n; i++) chapters.add(i);
      }
      chapters.add(n);
      if (chapters.size > chapterLimit) return overflow();
      previous = n;
    }
  }
  return [...chapters];
}

function chapterLabel(line: string) {
  const explicit = /^(?:第\s*([\d一二三四五六七八九十]+)\s*章|chapter\s+(\d+)\b(?!\.\d))/iu.exec(line);
  if (explicit) return numberOf((explicit[1] ?? explicit[2])!);
}

function pageChapter(title: string) {
  // The live reader can send the H1 separately or a browser title with
  // the site name prefixed. Do not infer a page number from a URL.
  const label = /(?:^|[\s|｜·–—:：])((?:第\s*[\d一二三四五六七八九十]+\s*章|chapter\s+\d+\b(?!\.\d)))/iu.exec(title);
  return label && chapterLabel(label[1]!);
}

export function pdfChapterRanges(numbers: number[], index: PdfIndexStatus) {
  if (!numbers.length) return [];
  const wanted = new Set(numbers);
  const chapters = index.headings.filter(h => h.level === 1).sort((a,b) => a.page - b.page);
  return chapters.flatMap(({ title, page }, i) => {
    // Only the top level of a PDF outline has a known structural role.
    // A bare number in a web or note heading usually names a subsection.
    const number = chapterLabel(title.trim()) ?? Number(/^(\d+)(?=\s|[.、:：](?!\d)|$)/.exec(title.trim())?.[1]);
    if (!number || !wanted.has(number)) return [];
    return [{ number, start: page, end: Math.max(page, (chapters[i+1]?.page ?? index.totalPages+1) - 1) }];
  });
}

function navigation(line: string) {
  const text = line.replace(/^(?:[-*+]|#{1,6})\s+/, '');
  return /^(?:\[[^\]]+\]\(.+\)|(?:上一|下一)[节页章].*|目录|目次|table of contents|next|previous|返回目录|编辑本页)$/i.test(text) ||
    /(?:\.{3,}|…{2,})\s*\d+\s*$/.test(text) ||
    /^\d+(?:\.\d+)+\s+[^。！？]{1,100}$/.test(line);
}

// A list of links, headings or page numbers is not evidence for a chapter.
export function hasChapterBody(text: string) {
  return text.split('\n').some(raw => {
    const line = raw.trim();
    return !/^#|^\d+$/.test(line) && !navigation(line) && (!chapterLabel(line) || /[。！？]/.test(line)) &&
      (/\p{L}{2}/u.test(line) || /^\|[^|]+\|.+\|$/.test(line));
  });
}

export function chapterSections(text: string, numbers: number[], pageTitle?: string) {
  const sections = new Map<number, string>();
  const wanted = new Set(numbers);
  let active: { number: number; level: number; heading: string } | undefined;
  let lines: string[] = [];
  const finish = () => {
    if (active && wanted.has(active.number)) {
      const body = lines.join('\n').trim();
      if (hasChapterBody(body)) sections.set(active.number, active.heading + '\n\n' + body);
    }
    lines = [];
  };
  let fence = '', sawLabel = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) fence = fence ? (line.startsWith(fence) ? '' : fence) : line.slice(0, 3);
    const level = fence ? 0 : /^(#{1,6})\s+/.exec(line)?.[1]?.length ?? 0;
    const heading = line.slice(level).trim().replace(/^\*\*(.+)\*\*$/, '$1');
    // The webview also serializes an H1 wrapped in a link as Markdown.
    const title = level === 1 ? heading.replace(/^\[([^\]]+)\]\(.+\)$/, '$1') : heading;
    const number = !fence && title.length <= 140 && !/[。！？]$/.test(title)
      ? (level === 1 ? pageChapter(title) : chapterLabel(title)) : undefined;
    if (!number && !fence && navigation(line)) continue;
    const subsection = /^\d+(?:\.\d+)*(?:\s|[.、:：])/.test(heading);
    if (number || (active && level && level <= active.level && !subsection && !/^第\s*\d+\s*页$/.test(heading))) {
      finish();
      if (number) sawLabel = true;
      active = number ? { number, level, heading: line } : undefined;
    } else if ((active && wanted.has(active.number)) || (!sawLabel && pageTitle)) lines.push(raw);
  }
  // Some web readers remove the title from the article. Accept a single
  // chapter in the page title only when no body heading contradicts it.
  if (!sawLabel && pageTitle) {
    const number = pageChapter(pageTitle);
    if (number) active = { number, level: 0, heading: pageTitle };
  }
  finish();
  return sections;
}

export function draftChapters(input: Question, note: string) {
  if (input.noteDraft?.mode !== 'replace') return;
  const scope = /[只仅](?:需要?|要|仅)?\s*(?:整理|总结|归纳|收录|保留|写|涵盖|聚焦|限于|针对|对|包括|包含|(?=第))|\b(?:only\s+(?:cover|summari[sz]e|keep|include)|keep only)\b/i.exec(input.question);
  if (!scope) return;
  const target = input.question.slice(scope.index + scope[0].length).split(/[,，;；。]\s*(?:不|删除|去掉|移除|忽略|省略|排除)/, 1)[0]!;
  const numbers = requestedChapters(target, true);
  if (!numbers.length) return;
  const notes = chapterSections(note, numbers);
  // Keeping already written chapters is a lossless editing operation. The
  // normal draft path must preserve the entire original Markdown verbatim.
  if (/保留|keep/i.test(scope[0]) && numbers.every(n => notes.has(n))) return;
  return { numbers, notes };
}
