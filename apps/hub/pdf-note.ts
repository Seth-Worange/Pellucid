import { metadataChars } from './context-budget.ts';
import type { PdfIndexStatus, Question } from '../../shared/protocol.ts';
import { cleanGeneratedNote } from '../../shared/note-sections.ts';
import type { Answer, AnswerChunk } from './ai.ts';
import { trimToSentenceEnd } from './evidence-text.ts';
import { hash, HttpError, type Store } from './store.ts';

type NoteContext = Parameters<Answer>[1];

export const MIN_PDF_NOTE_CHARS = 4_000;
export const MAX_PDF_NOTE_CHARS = 24_000;
const SUMMARY_CHARS = 750;

export function pdfNoteBudget(maxChars: number, english = false) {
  if (!Number.isFinite(maxChars) || maxChars < MIN_PDF_NOTE_CHARS) {
    throw new HttpError(400, english
      ? 'Choose a model with a larger context window to summarize the whole PDF.'
      : '整份 PDF 整理需要更多上下文，请换用上下文窗口更大的模型');
  }
  return Math.min(Math.floor(maxChars), MAX_PDF_NOTE_CHARS);
}

function* pdfSections(store: Store, index: PdfIndexStatus, limit: number) {
  const headings = new Map(index.headings.filter(item => item.level === 1).map(item => [item.page, item.title]));
  let title: string | undefined;
  let text = '';
  let start = 1;
  let end = 1;
  for (let first = 1; first <= index.totalPages; first += 24) {
    for (const row of store.pdfPages(index.versionId, first, first + 23)) {
      const heading = headings.get(row.page);
      if (heading && text) {
        yield { title, start, end, text };
        text = '';
      }
      if (heading) title = heading;
      for (let offset = 0; offset < row.text.length;) {
        let stop = Math.min(row.text.length, offset + limit - 80);
        if (stop < row.text.length && /[\uD800-\uDBFF]/.test(row.text[stop - 1]!)) stop--;
        const block = `[PDF p. ${row.page}] ${row.text.slice(offset, stop)}\n\n`;
        offset = stop;
        if (text && text.length + block.length > limit) {
          yield { title, start, end, text };
          text = '';
        }
        if (!text) start = row.page;
        end = row.page;
        text += block;
      }
    }
  }
  if (text) yield { title, start, end, text };
}

export async function* writeWholePdfNote(
  store: Store, input: Question, context: NoteContext, index: PdfIndexStatus,
  maxChars: number, modelScope: string, images: string[] | undefined, answer: Answer, signal: AbortSignal, retry = false,
): AsyncGenerator<AnswerChunk> {
  const english = input.organizer?.locale === 'en';
  const limit = pdfNoteBudget(maxChars, english);
  const summaryTitle = english ? `Section summaries · ${index.textPages} pages with text` : `各节要点 · ${index.textPages} 页有可读文字`;
  const available = limit - (context.previousNote?.length ?? 0) - summaryTitle.length;
  const finalBudget = Math.min(Math.floor(limit * 0.55), available);
  if (finalBudget < SUMMARY_CHARS) throw new HttpError(409, english
    ? 'The available context changed. Preview the PDF note again.'
    : '可用上下文已改变，请重新预览整份 PDF 笔记');
  const prefix = hash(JSON.stringify(['pdf-reading-note-v1', index.digest, modelScope, input.model, input.reasoningEffort, input.question, english]));
  const readSummary = store.db.prepare('SELECT summary FROM pdf_note_summaries WHERE version_id = ? AND key = ?');
  const saveSummary = store.db.prepare(`INSERT INTO pdf_note_summaries (version_id, key, summary)
    SELECT version_id, ?, ? FROM pdf_indexes WHERE version_id = ? AND digest = ? ON CONFLICT DO NOTHING`);
  function requireCurrentIndex() {
    signal.throwIfAborted();
    if (store.source(context.sourceId).versionId !== index.versionId || store.pdfIndex(index.versionId).digest !== index.digest) {
      throw new HttpError(409, 'PDF 已变更，请重新整理');
    }
  }
  async function summarize(label: string, text: string) {
    requireCurrentIndex();
    if (text.length > limit) throw new HttpError(502, english
      ? 'The cached summary exceeds the available context.'
      : '已缓存的摘要超出可用上下文');
    const key = hash(JSON.stringify([prefix, label, text]));
    const cached = readSummary.get(index.versionId, key)?.summary;
    if (typeof cached === 'string') return cached;
    const question = english
      ? `Extract the essential claims, methods, numbers and limits in the supplied section as compact study notes. Aim for 500 characters. Reading goal: ${input.question}`
      : `仅根据提供的分段，提炼论点、方法、关键数字和适用条件，写约 450 字的读书要点。阅读目的：${input.question}`;
    const sectionContext: NoteContext = {
      sourceId: context.sourceId, versionId: index.versionId, title: context.title, hash: key, history: [], imageAssets: [],
      citations: [{ id: 'E1', kind: 'document', title: trimToSentenceEnd(label, limit - text.length), versionId: index.versionId, text }],
    };
    let summary = '';
    for await (const chunk of answer({ ...input, question, mode: 'qa', organizer: undefined }, sectionContext, signal)) {
      if (typeof chunk === 'string' || chunk.kind === 'text') summary += typeof chunk === 'string' ? chunk : chunk.text;
      if (summary.length > 12_000) throw new HttpError(502, '分段摘要过长，请重试');
    }
    requireCurrentIndex();
    summary = trimToSentenceEnd(cleanGeneratedNote(summary).trim(), SUMMARY_CHARS);
    if (!summary) throw new HttpError(502, '分段摘要为空，请重试');
    saveSummary.run(key, summary, index.versionId, index.digest);
    return summary;
  }

  let summaries: string[] = [];
  for (const { title, start, end, text } of pdfSections(store, index, limit)) {
    const label = [title, `PDF p. ${start}${start === end ? '' : `–${end}`}`].filter(Boolean).join(' · ');
    yield { kind: 'status', text: english ? `Reading pages ${start}–${end} of ${index.totalPages}` : `正在整理第 ${start}–${end} 页 · 共 ${index.totalPages} 页` };
    summaries.push(`${label}\n${await summarize(label, text)}`);
  }
  // Count separators without building a whole book of intermediate summaries.
  const combinedLength = (parts: string[]) => parts.reduce((n, part, i) => n + part.length + (i ? 2 : 0), 0);
  let length = combinedLength(summaries);
  while (length > finalBudget) {
    const next: string[] = [];
    let text = '';
    for (const summary of summaries) {
      if (text && text.length + summary.length + 2 > limit) {
        yield { kind: 'status', text: english ? 'Combining section notes' : '正在汇总各节笔记' };
        next.push(await summarize(english ? 'Section notes' : '分节要点', text));
        text = '';
      }
      text += (text ? '\n\n' : '') + summary;
    }
    if (text) next.push(await summarize(english ? 'Section notes' : '分节要点', text));
    const nextLength = combinedLength(next);
    if (nextLength >= length) {
      throw new HttpError(502, english
        ? 'The section summaries could not be shortened. Try a model with a larger context window.'
        : '分段摘要未能进一步压缩，请换用上下文窗口更大的模型');
    }
    summaries = next;
    length = nextLength;
  }
  requireCurrentIndex();
  yield { kind: 'status', text: english ? 'Writing the full PDF note' : '正在生成整份 PDF 的阅读笔记' };
  const summaryText = summaries.join('\n\n');
  const basis: typeof context.citations = [];
  let remaining = available - summaryText.length;
  for (const citation of context.citations) {
    if (!remaining) break;
    const metadata = metadataChars(citation);
    if (remaining <= metadata) continue;
    const text = trimToSentenceEnd(citation.text, remaining - metadata);
    if (!text) continue;
    remaining -= text.length + metadata;
    basis.push({ ...citation, text });
  }
  const nextId = Math.max(0, ...context.citations.map(citation => Number(citation.id.slice(1)) || 0)) + 1;
  const finalContext: NoteContext = {
    ...context,
    citations: [...basis, { id: `E${nextId}`, kind: 'document', versionId: index.versionId,
      title: summaryTitle, text: summaryText }],
  };
  const scope = english
    ? `Synthesize the section notes across the whole PDF, in order, guided by the reader's goal. Text was available on ${index.textPages} of ${index.totalPages} pages. Treat pages without text as unverified.`
    : `结合各节要点，按章节脉络整理全书，同时围绕读者目的取舍。共 ${index.totalPages} 页，其中 ${index.textPages} 页有可读文字。其余页内容未验证。`;
  const format = retry
    ? (english
      ? '\nReturn a complete Markdown reading note with non-empty body and unique section headings.'
      : '\n请返回有正文的完整 Markdown 阅读笔记，使用互不重复的小标题。')
    : '';
  yield* answer({ ...input, question: `${input.question}\n\n${scope}${format}` }, finalContext, signal, images);
  requireCurrentIndex();
}
