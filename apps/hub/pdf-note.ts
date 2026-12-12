import type { PdfIndexStatus, Question } from '../../shared/protocol.ts';
import { cleanNoteReferences } from '../../shared/note-sections.ts';
import { trimToSentenceEnd, type Answer, type AnswerChunk } from './ai.ts';
import { hash, HttpError, type Store } from './store.ts';

type NoteContext = Parameters<Answer>[1];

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
      for (let offset = 0; offset < row.text.length; offset += limit - 80) {
        const block = `[PDF p. ${row.page}] ${row.text.slice(offset, offset + limit - 80)}\n\n`;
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
  const limit = Math.min(maxChars, 24_000);
  const finalBudget = Math.floor(limit * 0.55);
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
    const key = hash(JSON.stringify([prefix, label, text]));
    const cached = readSummary.get(index.versionId, key)?.summary;
    if (typeof cached === 'string') return cached;
    const question = english
      ? `Extract the essential claims, methods, numbers and limits in the supplied section as compact study notes. Aim for 500 characters. Reading goal: ${input.question}`
      : `仅根据提供的分段，提炼论点、方法、关键数字和适用条件，写约 450 字的读书要点。阅读目的：${input.question}`;
    const sectionContext: NoteContext = {
      sourceId: context.sourceId, versionId: index.versionId, title: context.title, hash: key, history: [], imageAssets: [],
      citations: [{ id: 'E1', kind: 'document', title: label, versionId: index.versionId, text }],
    };
    let summary = '';
    for await (const chunk of answer({ ...input, question, mode: 'qa', organizer: undefined }, sectionContext, signal)) {
      if (typeof chunk === 'string' || chunk.kind === 'text') summary += typeof chunk === 'string' ? chunk : chunk.text;
      if (summary.length > 12_000) throw new HttpError(502, '分段摘要过长，请重试');
    }
    requireCurrentIndex();
    summary = trimToSentenceEnd(cleanNoteReferences(summary).trim(), 750);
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
  while (summaries.join('\n\n').length > finalBudget) {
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
    summaries = next;
  }
  requireCurrentIndex();
  yield { kind: 'status', text: english ? 'Writing the full PDF note' : '正在生成整份 PDF 的阅读笔记' };
  const summaryText = summaries.join('\n\n');
  const basis: typeof context.citations = [];
  let remaining = Math.max(0, limit - summaryText.length - (context.previousNote?.length ?? 0));
  for (const citation of context.citations) {
    if (!remaining) break;
    const text = trimToSentenceEnd(citation.text, remaining);
    if (!text) continue;
    remaining -= text.length;
    basis.push({ ...citation, text });
  }
  const nextId = Math.max(0, ...context.citations.map(citation => Number(citation.id.slice(1)) || 0)) + 1;
  const finalContext: NoteContext = {
    ...context,
    citations: [...basis, { id: `E${nextId}`, kind: 'document', versionId: index.versionId,
      title: english ? `Section summaries · ${index.textPages} pages with text` : `各节要点 · ${index.textPages} 页有可读文字`,
      text: summaryText }],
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
