// Build the same bounded evidence plan for previews and live requests.
// No model clients, tool execution or network access belong in this layer.
import { FALLBACK_CONTEXT_CHARS, initialEvidenceBudget, metadataChars, textOnlyAnchor } from './context-budget.ts';
import { planChatHistory } from './chat-history.ts';
import { chapterSections, draftChapters, hasChapterBody, MissingChaptersError, pdfChapterRanges, requestedChapters } from './note-chapters.ts';
import { documentKey, queryTerms, splitIntoCiteChunks, trimToSentenceEnd } from './evidence-text.ts';
import { attachments, matchesSelectionPage, MAX_CHAT_IMAGES } from '../../shared/chat-attachments.ts';
import { previousPassage, selectedSection } from '../../shared/heading-context.ts';
import type { ResearchMode } from '../../shared/collection-research.ts';
import { selectionOnly } from '../../shared/note-assist.ts';
import {
  MAX_QUOTE_CHARS, MAX_CARD_TURNS, insightMarkdown, WEB_LIVE_ARCHIVE, PDF_PENDING_ARCHIVE,
  chatVersion, isStandaloneNote, type ContextPreview, type Question, type Reading,
} from '../../shared/protocol.ts';
import { webPolicy } from './web-policy.ts';
import { questionTopic } from './answer-instructions.ts';
import { sceneTopicExcerpt } from '../../shared/chat-recovery.ts';
import { locateTextMark, noteAnchor } from '../../shared/note-anchor.ts';
import { hash, HttpError, type Evidence, type Store } from './store.ts';
import { topIndices } from './passage-ranking.ts';
import {
  indexNote, makeDocCiteAnchor, parsePageNumber, passageSearch, pdfPagePassages, rankPdfPassages, readDocumentPageRange,
  prepareDocumentSearch, samplePositions, sampleWebChapter, sourceChunks, supportedOrder, type SourceSnapshot,
} from './document-search.ts';
import type { WebSearchResult } from './web-search.ts';

export type AnswerContext = ContextPreview & { sourceId: string; versionId: string; research?:ResearchMode; chapterDraft?: { numbers: number[]; note: string } };

function requestedPdfPages(question: string) {
  const pages = new Set<number>();
  for (const match of question.matchAll(/(?:第\s*(\d{1,5})(?:\s*[-–—到至]\s*(\d{1,5}))?\s*页|\b(?:pages?|pp?\.)\s*(\d{1,5})(?:\s*[-–—]\s*(\d{1,5}))?\b)/giu)) {
    const start = Number(match[1] ?? match[3]);
    const end = Number(match[2] ?? match[4] ?? start);
    for (let page = start; page <= Math.min(end, start + 2); page++) if (page > 0) pages.add(page);
  }
  return [...pages].slice(0, 6);
}

function alignWindowToSentences(doc: string, rawStart: number, rawEnd: number): string {
  let start = Math.max(0, rawStart);
  let end = Math.min(doc.length, rawEnd);

  // Snap start backward (up to 240 chars) or forward (up to 200 chars) to a sentence/paragraph start
  if (start > 0) {
    const backLimit = Math.max(0, start - 240);
    let snapped = -1;
    for (let i = start; i > backLimit; i--) {
      const prev = doc[i - 1]!;
      const cur = doc[i]!;
      if (prev === '\n' && (i === 1 || doc[i - 2] === '\n')) { snapped = i; break; }
      if ((prev === '。' || prev === '！' || prev === '？') && cur !== '\n') { snapped = i; break; }
      if ((prev === '.' || prev === '!' || prev === '?') && /\s/.test(cur)) { snapped = i + 1; break; }
    }
    if (snapped < 0) {
      const fwdLimit = Math.min(end - 80, start + 200);
      for (let i = start; i < fwdLimit; i++) {
        const ch = doc[i]!;
        if (ch === '\n' && doc[i + 1] === '\n') { snapped = i + 2; break; }
        if (ch === '。' || ch === '！' || ch === '？') { snapped = i + 1; break; }
        if ((ch === '.' || ch === '!' || ch === '?') && /\s/.test(doc[i + 1] ?? '')) { snapped = i + 2; break; }
      }
    }
    if (snapped >= 0) start = snapped;
  }

  // Snap end forward (up to 260 chars) to a sentence/paragraph end
  if (end < doc.length) {
    const fwdLimit = Math.min(doc.length, end + 260);
    let snapped = -1;
    for (let i = end; i < fwdLimit; i++) {
      const ch = doc[i]!;
      if (ch === '\n' && doc[i + 1] === '\n') { snapped = i; break; }
      if (ch === '。' || ch === '！' || ch === '？') { snapped = i + 1; break; }
      if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === doc.length || /\s/.test(doc[i + 1]!))) {
        snapped = i + 1;
        break;
      }
    }
    if (snapped > 0) end = snapped;
  }

  const snippet = doc.slice(start, end).trim();
  if (/^##\s*第\s*\d+\s*页/.test(snippet)) return snippet;
  const before = doc.slice(0, start);
  const pageMatches = [...before.matchAll(/^##\s*第\s*\d+\s*页$/gm)];
  const pageHeader = pageMatches.at(-1)?.[0];
  return pageHeader ? `${pageHeader}\n\n${snippet}` : snippet;
}

function alignPassageInDoc(doc: string, passage: string): string {
  const clean = passage.trim();
  if (!clean) return clean;
  const stripped = clean.replace(/^##\s*第\s*\d+\s*页\s*\n+/, '');
  const idx = doc.indexOf(stripped.slice(0, 120));
  if (idx < 0) return clean;
  return alignWindowToSentences(doc, idx, idx + stripped.length);
}

const notesIntent = /笔记|筆記|批注|批註|标注|標註|高亮|\b(?:notes?|annotations?|highlights?)\b/i;
const libraryIntent = /资料库|資料庫|文献库|文獻庫|\b(?:my|the|local|our) library\b/i;
const blocksLibrary = /(?:不要|不用|无需|禁止|不必|别|別)[^，。！？\n]{0,12}(?:资料库|資料庫|文献库|文獻庫)|\b(?:do not|don't|never|without)\b[^,.!?\n]{0,30}\blibrary\b/i;
const blocksNotes = /(?:不要|不用|无需|禁止|不必|(?<![区區分差性特])[别別])[^，。！？\n]{0,12}(?:笔记|筆記|批注|批註|标注|標註|高亮)|\b(?:do not|don't|never|without)\b[^,.!?\n]{0,30}\b(?:notes?|annotations?|highlights?)\b/i;

export function readingNoteFocus(reading:Reading,input:Question) {
  return (input.mode ?? 'qa')==='qa' && !input.noteDraft &&
    (isStandaloneNote(reading.source) || (input.noteContext ?? !!input.selection?.note));
}

// Keep edits, attachments and explicitly reduced context free of inferred links
// in both the initial context and any subsequent tool searches.
export function allowEvidenceSupport(input: Question) {
  return (input.mode ?? 'qa') === 'qa' && !input.selection && !input.noteDraft &&
    !input.excludeCitationIds?.length && !input.sceneSource;
}

export function prepareContext(store: Store, reading: Reading, input: Question, maxChars = FALLBACK_CONTEXT_CHARS, webResults?: WebSearchResult[],
  document?: SourceSnapshot, hasImage: (asset: string) => boolean = name => store.hasAsset(name)): AnswerContext {
  const { source, annotations, turns, insights } = reading;
  const lean=selectionOnly(input);
  const noteFocus=readingNoteFocus(reading,input);
  const allowNotes=input.includeNotes ?? !blocksNotes.test(input.question);
  const includeDocument = !lean && input.includeDocument !== false && (!noteFocus || allowNotes);
  const includeNotes = !noteFocus && !lean && !input.noteDraft && allowNotes;
  const useLivePage = !noteFocus && includeDocument && source.kind === 'web' && Boolean(input.livePage?.text?.trim());
  const livePageUrl = useLivePage ? input.livePage!.url : undefined;
  const pdfIndex = !noteFocus && includeDocument && source.kind === 'pdf' ? document?.index ?? store.pdfIndex(source.versionId) : undefined;
  const markdown = !includeDocument || (pdfIndex?.indexedPages && (!input.selection?.exact || input.selection.page || input.selection.note || input.selection.chat)) ? ''
    : noteFocus ? reading.note ?? '' : useLivePage ? input.livePage!.text.trim() : document?.archive() ?? store.archive(source.id, source.versionId);
  const synthesize = input.mode === 'synthesize';
  const attached = synthesize ? [] : attachments(input.selection);
  const distill = input.mode === 'distill';
  const sessionTurns = input.ephemeral || lean ? [] : turns.filter(turn => turn.sessionId === input.sessionId);
  const replaceIdx = input.replaceTurnId ? sessionTurns.findIndex(t => t.id === input.replaceTurnId) : -1;
  const scopedTurns = replaceIdx >= 0 ? sessionTurns.slice(0, replaceIdx) : sessionTurns;
  let sceneExcerpt: string | undefined;
  if (!synthesize && !distill && input.replaceTurnId && input.presentation === 'scene'
    && input.includeHistory !== false && !input.excludeCitationIds?.length) {
    if (input.ephemeral) {
      sceneExcerpt = input.sceneSource?.temporaryExcerpt;
    } else {
      const turn = sessionTurns[replaceIdx];
      if (turn) {
        const version = input.sceneSource?.version;
        const revision = !version || chatVersion(turn.answer) === version ? turn
          : turn.revisions?.find(item => chatVersion(item.answer) === version);
        if (!revision) throw new HttpError(409, '原回答版本已变更，请重新打开这轮问答');
        sceneExcerpt = sceneTopicExcerpt(revision.answer);
      }
    }
  }
  const topic = input.noteDraft || synthesize || distill ? input.question : questionTopic(input.question);
  const previous = !lean && !noteFocus && includeDocument ? previousPassage(input,sessionTurns) : undefined;
  const passage = input.selection ?? (previous && (source.kind !== 'web' ||
    matchesSelectionPage(previous,livePageUrl ?? source.url,source.url)) ? previous : undefined);
  const subjects = attached.length ? attached : passage ? [passage] : [];
  let searchText: string | undefined;
  const seed = () => searchText ??= synthesize
    ? `${input.question} ${includeNotes ? annotations.map(a => `${a.anchor.exact.slice(0, 80)} ${a.comment ?? ''}`).join(' ') : ''}`
    : distill
      ? `${input.question} ${scopedTurns.slice(-MAX_CARD_TURNS).map(t => t.question).join(' ')}`
      : `${topic} ${subjects.map(a => a.exact.slice(0, 200)).join(' ')} ${sceneExcerpt ?? ''}`;
  let terms: string[] | undefined;
  const rankingTerms = () => terms ??= queryTerms(seed(), false);

  const citations: ContextPreview['citations'] = [];
  let documentIndex = 0;
  let webIndex = 0;
  const selected = attached.reduce((size, a) => size + a.exact.length, 0);
  const requestedNotes = input.includeNotes === true || notesIntent.test(input.question);
  const available = maxChars - (sceneExcerpt?.length ?? 0);
  const chapters = draftChapters(input, reading.note ?? '');
  if (input.noteDraft?.pages && !chapters) throw new HttpError(400, '仅在按章节整理网页阅读笔记时可补入页面');
  // A chapter synthesis can use the underlying cited pages, not prior chats
  // as a substitute for the requested source text.
  const sourceDraft = input.noteDraft && input.selection && !input.selection.note && !input.selection.chat;
  const historyInput = chapters || (sourceDraft && input.includeHistory !== true) ? { ...input, includeHistory: false } : input;
  const historyPlan = planChatHistory(historyInput, scopedTurns, Math.max(0, available - selected), {
    selectionOnly: lean, noteFocus, includeDocument, includeNotes,
    selectionBefore: beforeId => store.selectionBefore(source.id, input.sessionId, beforeId),
    historyBefore: beforeId => store.historyBefore(source.id, input.sessionId, beforeId),
  });
  let remaining = initialEvidenceBudget(input, available - historyPlan.used, selected);
  const support = allowEvidenceSupport(input);
  const passages=new Map<string,string>();
  function add(evidence: Evidence, limit: number) {
    if (remaining<=0) return;
    // Explicit selections already fit the budget. Preserve code indentation
    // and Markdown replacement boundaries, including trailing line breaks.
    const metadata = metadataChars(evidence);
    const size = Math.min(remaining - metadata, limit);
    if (size <= 0) return;
    const text = evidence.kind === 'selection' && evidence.text.length <= size
      ? evidence.text : trimToSentenceEnd(evidence.text, size);
    if (!text.trim()) return;
    // Historical citations and the current lookup can point at the exact
    // same passage. Never collapse distinct versions or anchor locations.
    // Knowledge cards retain a separate citation for each contributing turn.
    const key=!distill && !synthesize && evidence.kind==='document'
      ? documentKey({ ...evidence, text }) : undefined;
    if (key && passages.has(key)) return passages.get(key);
    const id = evidence.kind === 'web' ? `W${++webIndex}` : `E${++documentIndex}`;
    if (key) passages.set(key,id);
    citations.push({ ...evidence, text, id });
    remaining -= text.length + metadata;
    return id;
  }

  // Reserve the current selection before historical evidence can fill the budget.
  if (selected > remaining)
    throw new HttpError(400, '选文超出本次上下文容量，请缩短选文或分次提问');
  const selectionIds = attached.map(anchor => {
    const id = add({ versionId: source.versionId, kind: 'selection', text: anchor.exact, anchor }, MAX_QUOTE_CHARS);
    if (!id) throw new HttpError(400, '请移除空白选区');
    return id;
  });
  const history = historyPlan.render(add);
  let sectionIncluded = false;

  if (synthesize) {
    for (const annotation of includeNotes ? annotations : []) {
      if (remaining <= 0) break;
      const text = `[${annotation.color}] ${annotation.anchor.exact}${annotation.comment ? `\n我的批注：${annotation.comment}` : ''}`;
      add({ versionId: annotation.versionId, kind: 'annotation', text, anchor: annotation.anchor }, 700);
    }
    for (const item of includeNotes ? insights : []) {
      if (remaining <= 0) break;
      const text = insightMarkdown(item, turns);
      add({ versionId: source.versionId, kind: 'insight', text }, 900);
    }
  } else {
    if (!chapters && !noteFocus && includeDocument && passage?.exact && !passage.note && !passage.chat) {
      const selectedPage = passage.page;
      const nearby = pdfIndex?.indexedPages && selectedPage
        ? store.pdfPages(source.versionId, selectedPage, selectedPage)[0]?.text
          ?? (source.parseStatus === 'parsed' ? (document?.archive() ?? store.archive(source.id, source.versionId)) : '')
        : markdown;
      // Resolve a selected heading before keyword ranking. Its body can be
      // several chunks away, with no shared terms (equations, tables, code).
      const section = !distill && !passage.additional?.length && source.kind !== 'pdf'
        ? selectedSection(nearby,passage) : undefined;
      if (section) {
        const text = trimToSentenceEnd(nearby.slice(section.start,section.end), Math.min(remaining, 6_000));
        sectionIncluded = !!add({versionId:source.versionId, kind:'document',text,
          anchor:makeDocCiteAnchor(text,undefined,livePageUrl)},6_000);
      }
      const position = !sectionIncluded && (nearby !== markdown || markdown.length > remaining)
        ? locateTextMark(nearby, passage)?.from : undefined;
      if (position !== undefined) {
        const snippet = alignWindowToSentences(nearby, position - 360, position + 640);
        const page = passage.page ?? parsePageNumber(snippet);
        add({ versionId: source.versionId, kind: 'document', text: snippet, anchor: makeDocCiteAnchor(snippet, page, livePageUrl) }, 1_100);
      }
    }
    const relevant: { annotation: Reading['annotations'][number]; text: string; score: number }[] = [];
    // Stable top six. Scan newest first so equally relevant highlights
    // keep their previous order without sorting the entire collection.
    const useAnnotations = includeNotes && (!historyPlan.focused || requestedNotes);
    for (let i = annotations.length - 1; useAnnotations && remaining > 0 && i >= 0; i--) {
      const annotation = annotations[i]!;
      if (annotation.anchor.imageAsset && !requestedNotes && !distill) continue;
      const text = `${annotation.anchor.exact}${annotation.comment ? `\n我的批注：${annotation.comment}` : ''}`;
      const lower = text.toLowerCase();
      let score = 0;
      for (const term of rankingTerms()) if (lower.includes(term)) score++;
      if (!score && !requestedNotes && !distill) continue;
      if (relevant.length === 6 && score <= relevant[5]!.score) continue;
      const at = relevant.findIndex(hit => hit.score < score);
      relevant.splice(at < 0 ? relevant.length : at, 0, { annotation, text, score });
      if (relevant.length > 6) relevant.pop();
      if (relevant.length === 6 && relevant[5]!.score === rankingTerms().length) break;
    }
    for (const { annotation, text } of relevant) {
      add({ versionId: annotation.versionId, kind: 'annotation', text, anchor: annotation.anchor }, 500);
    }
  }

  let chapterDraft: AnswerContext['chapterDraft'];
  if (chapters) {
    const { numbers, notes } = chapters;
    const sections = new Map<number, { text: string; page?: number; versionId?: string; pageUrl?: string }[]>();
    if (pdfIndex?.indexedPages) {
      const pagesPerChapter = Math.min(6, Math.max(1, Math.floor(remaining / numbers.length / 600)));
      for (const { number, start, end } of pdfChapterRanges(numbers, pdfIndex)) {
        const length = Math.min(end, pdfIndex.indexedPages) - start + 1;
        if (length <= 0) continue;
        // Cover long chapters even when the request contains only chapter
        // numbers and none of the words in the actual PDF.
        const pages = samplePositions(length, pagesPerChapter).flatMap(i => store.pdfPages(source.versionId, start + i, start + i))
          .filter(row => hasChapterBody(row.text));
        if (pages.length) sections.set(number, pages);
      }
    } else if (includeDocument && markdown !== PDF_PENDING_ARCHIVE && markdown !== WEB_LIVE_ARCHIVE) {
      const title = source.kind === 'web' ? (useLivePage ? input.livePage?.title : source.title) : undefined;
      for (const [number, text] of chapterSections(markdown, numbers, title)) sections.set(number, [{ text, pageUrl: livePageUrl }]);
    }
    // These pages are request-local evidence, never archived as turn citations.
    // The current page wins, followed by the most recent explicitly added page.
    for (const page of input.noteDraft?.pages?.toReversed() ?? []) {
      if (sections.size === numbers.length) break;
      const wanted = numbers.filter(n => !sections.has(n));
      for (const [number, text] of chapterSections(page.text, wanted, page.title))
        sections.set(number, [{ text, pageUrl: page.url }]);
    }
    // Only fill gaps from pages previously cited in this same web chat.
    // Never open chapter links or treat the old answer itself as a source.
    if (source.kind === 'web' && includeDocument && !input.ephemeral && input.includeHistory !== false &&
        sections.size < numbers.length) {
      const origin = new URL(livePageUrl ?? source.url).origin;
      for (const [versionId, pageUrl] of store.citedPageVersions(source.id, origin, input.sessionId, input.replaceTurnId)) {
        let saved: string;
        try { saved = store.archive(source.id, versionId); }
        catch (error) {
          if ((error instanceof HttpError && error.status === 404) || (error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          throw error;
        }
        for (const [number, text] of chapterSections(saved, numbers)) {
          if (!sections.has(number)) sections.set(number, [{ text, versionId, pageUrl }]);
        }
        if (sections.size === numbers.length) break;
      }
    }
    const missing = numbers.filter(n => !sections.has(n) && !notes.has(n));
    if (missing.length) throw new MissingChaptersError(missing);
    const perChapter = Math.floor(remaining / Math.max(1, sections.size));
    for (const number of numbers) {
      const rows = sections.get(number);
      if (!rows) continue;
      const title = '第 ' + number + ' 章';
      const pageBudget = Math.floor(perChapter / rows.length);
      const perPage = pageBudget - title.length;
      if (rows.some(row => row.text.length > perPage && perPage < 200))
        throw new HttpError(400, '当前模型的上下文不足以容纳指定章节，请减少章节或切换模型。');
      for (const { text, page, versionId, pageUrl } of rows) {
        const excerpts = source.kind === 'web' ? sampleWebChapter(text, pageBudget, title.length) : [text];
        for (const excerpt of excerpts) {
          add({ versionId: versionId ?? source.versionId, kind: 'document', title,
            text: excerpt, anchor: makeDocCiteAnchor(excerpt, page, pageUrl) }, perPage);
        }
      }
    }
    // The editing route keeps the complete note for version checks. Send
    // only the requested sections that lack stronger evidence in the source.
    const retained = numbers.flatMap(n => sections.has(n) ? [] : notes.get(n) ?? []);
    if (!/标题|改名|名称|title|rename/i.test(input.question)) {
      const heading = /^#[ \t]+(.+)/.exec(reading.note?.trimStart() ?? '')?.[0];
      if (heading && !/^#\s*(?:第.{1,6}章|chapter\s*\d|\d+\b)/i.test(heading)) retained.unshift(heading);
    }
    chapterDraft = { numbers, note: retained.join('\n\n') };
  } else if (sectionIncluded || remaining <= 0 || !includeDocument || markdown === PDF_PENDING_ARCHIVE && !pdfIndex?.indexedPages) {
    // Selections and annotations have their own scope.
  } else if (noteFocus) {
    const note=document?.note?.() ?? indexNote(markdown);
    for (const hit of note.search(seed(), {budget: remaining, support})) {
      if (remaining<80) break;
      const text=trimToSentenceEnd(hit.text,remaining);
      const anchor=text===hit.text ? hit.anchor : noteAnchor(markdown,hit.anchor.start,hit.anchor.start+text.length,hit.anchor.pageHash);
      add({versionId:source.versionId,kind:'document',text,anchor},remaining);
    }
  } else if (pdfIndex?.indexedPages) {
    const snapshot = document ?? {
      index: pdfIndex, archive: () => store.archive(source.id, source.versionId), chunks: sourceChunks(),
    };
    const search = (page?: number, end?: number) => {
      const prepared = prepareDocumentSearch(store, source, undefined, undefined, seed(), page, end, snapshot.archive, snapshot);
      return support && page === undefined ? prepared.supported() : prepared.results();
    };
    const read = (page: number) =>
      readDocumentPageRange(store, source, undefined, undefined, page, undefined, snapshot.archive, snapshot);
    const requested = !synthesize && !distill ? requestedPdfPages(input.question) : [];
    const pageTerms = requested.length ? queryTerms(seed().trim()) : [];
    const byPage = requested.map(page => {
      const passages=page<=pdfIndex.indexedPages ? pdfPagePassages(store.pdfPages(source.versionId,page,page)) : [];
      const ranked=rankPdfPassages(passages,pageTerms,seed().trim());
      // A page without indexed text may still exist in a parsed archive.
      const parsed=source.parseStatus==='parsed';
      const direct = !passages.length && parsed ? read(page) : passages.slice(0,4);
      const matches = !ranked.length && parsed ? search(page) : ranked;
      return [...new Map([...matches, ...direct].map(hit => [hit.text, hit])).values()].slice(0, 4);
    });
    const direct = Array.from({ length: 4 }, (_, offset) => byPage.flatMap(hits => hits[offset] ?? [])).flat();
    const chapterRanges = !requested.length && !synthesize && !distill ? pdfChapterRanges(requestedChapters(input.question), pdfIndex).slice(0, 6) : [];
    const byChapter = chapterRanges.map(({ start, end }) => {
      const matches = search(start, end);
      return matches.length ? matches.slice(0, 3) : read(start).slice(0, 2);
    });
    const chapters = Array.from({ length: 3 }, (_, offset) => byChapter.flatMap(hits => hits[offset] ?? [])).flat();
    const readWhole = !input.organizer?.wholePdf && !requested.length && !chapterRanges.length &&
      pdfIndex.indexedPages === pdfIndex.totalPages && pdfIndex.totalPages <= 60 && pdfIndex.textChars + pdfIndex.totalPages * 20 <= remaining;
    const full = readWhole ? store.pdfPages(source.versionId, 1, pdfIndex.totalPages).filter(row => row.text)
      .map(({ page, text }) => ({ text: `## 第 ${page} 页\n\n${text}`, anchor: makeDocCiteAnchor(text, page) })) : [];
    const hits = requested.length ? direct : chapterRanges.length ? chapters : readWhole ? full : search();
    const sections = !requested.length && !chapterRanges.length && !hits.length && pdfIndex.textPages
      ? (pdfIndex.headings.some(heading => heading.level === 1)
          ? [1, ...pdfIndex.headings.filter(heading => heading.level === 1).map(heading => heading.page)]
          : [1, Math.ceil(pdfIndex.indexedPages / 3), Math.ceil(pdfIndex.indexedPages * 2 / 3), pdfIndex.indexedPages])
      : [];
    const overview = [...new Set(sections)].slice(0, 12)
      .flatMap(page => read(page)[0] ?? []);
    for (const hit of [...hits, ...overview]) {
      add({ versionId: source.versionId, kind: 'document', text: hit.text, anchor: hit.anchor }, readWhole ? hit.text.length : 1_100);
    }
  } else if (markdown.length <= remaining) {
    // Always split full document into granular page/paragraph chunks so [E1]..[En] point to exact passages
    const rawChunks = document?.chunks?.(markdown) ?? splitIntoCiteChunks(markdown, 360);
    const maxChunks = 64;
    const chunks = rawChunks.length <= maxChunks
      ? rawChunks
      : splitIntoCiteChunks(markdown, Math.ceil(markdown.length / maxChunks));
    for (const chunk of chunks) {
      if (remaining < 60) break;
      add({
        versionId: source.versionId,
        kind: 'document',
        text: chunk.text,
        anchor: makeDocCiteAnchor(chunk.text, chunk.page, livePageUrl),
      }, Math.min(remaining, Math.max(1_000, chunk.text.length)));
    }
  } else if (useLivePage) {
    // In-memory relevance scoring for long live web pages without saving body to disk
    const chunks = document?.chunks?.(markdown) ?? splitIntoCiteChunks(markdown, 360);
    const keywords = rankingTerms();
    const {score} = passageSearch(chunks,document);
    const terms = keywords.length ? keywords : queryTerms(seed());
    const scores = score(terms, seed());
    let ranked = support ? supportedOrder(chunks,scores,terms,seed(),18) : topIndices(scores,18);
    // A general question may share no words with the page. Give the first
    // turn bounded coverage without passing samples off as tool search hits.
    if (!ranked.length && !attached.length && !citations.length) {
      const count = Math.min(4, Math.max(1, Math.floor(remaining / 360)));
      ranked = samplePositions(chunks.length, count);
    }
    for (const i of ranked) {
      if (remaining < 80) break;
      const {text, page} = chunks[i]!;
      add({
        versionId: source.versionId,
        kind: 'document',
        text,
        anchor: makeDocCiteAnchor(text, page, livePageUrl),
      }, Math.min(remaining, 1_000));
    }
  } else {
    const prepared = prepareDocumentSearch(store, source, undefined, undefined, seed(), undefined, undefined, () => markdown, document);
    const fineHits = support ? prepared.supported() : prepared.results();
    const seen = new Set<string>();
    for (const hit of fineHits) {
      if (remaining < 80) break;
      seen.add(hit.text.slice(0, 80));
      add({ versionId: source.versionId, kind: 'document', text: hit.text, anchor: hit.anchor }, 1_000);
    }
    for (const text of remaining >= 80 ? store.retrieve(source.versionId, rankingTerms(), seed()) : []) {
      if (remaining < 80) break;
      const aligned = alignPassageInDoc(markdown, text);
      if (seen.has(aligned.slice(0, 80))) continue;
      seen.add(aligned.slice(0, 80));
      const page = parsePageNumber(aligned);
      add({
        versionId: source.versionId,
        kind: 'document',
        text: aligned,
        anchor: makeDocCiteAnchor(aligned, page),
      }, 1_000);
    }
  }

  if (webResults?.length && !synthesize && !distill && !chapters) {
    for (const r of webResults.slice(0, 5)) {
      if (remaining <= 0) break;
      add({
        versionId: source.versionId,
        kind: 'web',
        title: r.title,
        url: r.url,
        text: `${r.title}\n${r.snippet}\nURL: ${r.url}`,
      }, 700);
    }
  }

  const excludedSet = input.excludeCitationIds?.length ? new Set(input.excludeCitationIds) : null;
  const visibleCitations = excludedSet ? citations.filter(c => !excludedSet.has(c.id)) : citations;
  const filteredCitations = input.includeImages === false
    ? visibleCitations.map(c => c.anchor?.imageAsset ? { ...c, anchor: textOnlyAnchor(c.anchor) } : c)
    : visibleCitations;

  const withImages = !synthesize && !distill && input.includeImages !== false;
  if (withImages && attached.some((a, i) => a.imageAsset && !excludedSet?.has(selectionIds[i]!) && !hasImage(a.imageAsset))) {
    throw new HttpError(409, '找不到这次提问的图片，请重新附图');
  }
  // An explicit attachment list is authoritative, including a text-only list.
  const imageAssets = withImages ? [...new Set(filteredCitations
    .filter(c => !attached.length || selectionIds.includes(c.id))
    .map(c => c.anchor?.imageAsset))]
    .filter((name): name is string => Boolean(name && hasImage(name))).slice(0, MAX_CHAT_IMAGES) : [];
  // Full-text tools can return a larger passage containing an excluded excerpt.
  const allowLocalRetrieval = !excludedSet && !lean && !input.noteDraft;
  const toolScope = synthesize || distill ? undefined : {
    document: allowLocalRetrieval && includeDocument,
    notes: allowLocalRetrieval && includeNotes && requestedNotes,
    library: allowLocalRetrieval && (input.includeLibrary ?? (libraryIntent.test(input.question) && !blocksLibrary.test(input.question))),
    web: !lean && !input.noteDraft && (!!input.question || input.webSearch === true) && webPolicy(input) !== 'off',
  };
  const title=noteFocus ? '当前笔记 · '+(source.noteTitleOverride || source.title) : source.title;
  const visible = { title, citations: filteredCitations, history: excludedSet && !distill ? [] : history, imageAssets, toolScope,
    ...(!excludedSet && historyPlan.earlierExcerpts ? { earlierExcerpts: historyPlan.earlierExcerpts } : {}),
    ...(chapterDraft ? { chapterDraft } : {}),
    ...(sceneExcerpt ? { sceneExcerpt } : {}),
    ...(distill ? { turnIds: scopedTurns.slice(scopedTurns.length - historyPlan.count).map(turn => turn.id) } : {}) };
  return { ...visible, sourceId: source.id, versionId: source.versionId, hash: hash(JSON.stringify([
    source.id, source.versionId, input.sessionId ?? null, input.mode ?? 'qa', input.question, input.replaceTurnId ?? null, Boolean(input.ephemeral), useLivePage ? [livePageUrl, hash(markdown)] : null, visible,
  ])) };
}
