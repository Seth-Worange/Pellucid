import { anchorPageHash, PDF_PENDING_ARCHIVE, WEB_LIVE_ARCHIVE, type Anchor, type PdfIndexStatus, type Source } from '../../shared/protocol.ts';
import { noteAnchor } from '../../shared/note-anchor.ts';
import type { Store } from './store.ts';
import { queryTerms, readEnd, searchPages, splitIntoCiteChunks, trimToSentenceEnd, type DocumentHit } from './evidence-text.ts';
import { createPassageIndex, topIndices } from './passage-ranking.ts';
import { MAX_CANDIDATES, referenceKeys, supportingPassages, SUPPORT_LIMIT } from './evidence-support.ts';

export function parsePageNumber(text: string): number | undefined {
  const m = text.match(/^##\s*第\s*(\d+)\s*页/);
  return m ? Number(m[1]) : undefined;
}

function stripMarkdownForAnchor(md: string): string {
  return md
    .replace(/^##\s*第\s*\d+\s*页\s*\n+/, '')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|\n)\s*#{1,6}\s+/g, '$1')
    .replace(/(^|\n)\s*>\s?/g, '$1')
    .replace(/(^|\n)\s*[-*+]\s+/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function makeDocCiteAnchor(text: string, page?: number, pageUrl?: string) {
  const clean = stripMarkdownForAnchor(text);
  if (!clean) return undefined;
  const exact = trimToSentenceEnd(clean, 1_600);
  return {
    exact,
    prefix: '',
    suffix: '',
    start: 0,
    pageHash: anchorPageHash(clean),
    ...(page ? { page } : {}),
    ...(pageUrl ? { pageUrl } : {}),
  };
}

export type SourceSnapshot = {
  archive: () => string;
  index?: PdfIndexStatus;
  pdf?: { version: string; index: PdfIndexStatus; units: ReturnType<typeof pdfSearchUnits> };
  note?: () => ReturnType<typeof indexNote>;
  chunks?: (text:string)=>ReturnType<typeof splitIntoCiteChunks>;
  lexical?: { chunks: Passage[]; texts: string[]; score: ReturnType<typeof createPassageIndex> };
};

// Only one immutable source per question. Never retain page text across chats.
export function sourceChunks() {
  let previous:string|undefined, chunks:ReturnType<typeof splitIntoCiteChunks>;
  return (text:string)=>{
    if (previous!==text) {
      chunks=splitIntoCiteChunks(text,360);
      previous=text;
    }
    return chunks;
  };
}

const CHUNKS_PER_PAGE = 4;

// Keep the original offsets. Markdown normalization or PDF page splitting here
// would prevent a citation from selecting the exact range in the editor.
export function indexNote(body:string) {
  const chunks:string[]=[], offsets:number[]=[];
  let score: ReturnType<typeof createPassageIndex> | undefined;
  for (let start=0;start<body.length;) {
    let end=Math.min(start+720,body.length);
    if (end<body.length) {
      const boundary=start+body.slice(start,end).lastIndexOf('\n');
      if (boundary>start+300) end=boundary+1;
      else if (/[\uD800-\uDBFF]/.test(body[end-1]!)) end--;
    }
    const text=body.slice(start,end);
    if (text.trim()) {
      chunks.push(text);
      offsets.push(start);
    }
    start=end;
  }
  const hash=anchorPageHash(body);
  const hit=(i:number)=>{
    const from=offsets[i]!;
    const anchor=noteAnchor(body,from,from+chunks[i]!.length,hash)!;
    return {text:anchor.exact,anchor};
  };
  return {
    sample:(count:number)=>samplePositions(chunks.length,count).map(hit),
    search(query: string, options: {budget?: number; page?: number; endPage?: number; support?:boolean; seen?:(hit: DocumentHit)=>boolean} = {}) {
      const {budget = 0} = options;
      const {page = 1, endPage} = searchPages(options.page, options.endPage);
      const first = (page - 1) * CHUNKS_PER_PAGE;
      const last = endPage === undefined ? chunks.length : Math.min(chunks.length, endPage * CHUNKS_PER_PAGE);
      if (last <= first) return [];
      let ranked: number[] = [];
      if (body.length > budget && query.trim()) {
        const scope = first === 0 && last === chunks.length ? chunks : chunks.slice(first,last);
        const rank = scope === chunks
          ? (score ??= createPassageIndex(chunks, 'document', true))
          : createPassageIndex(scope, 'document');
        const terms = queryTerms(query);
        const scores = rank(terms, query);
        const candidates = options.support && scope.length <= MAX_CANDIDATES ? scope.map(text=>({text})) : undefined;
        if (!budget) {
          const cite = (i:number) => hit(first+i);
          return evidenceWindow(scores,cite,options.seen,candidates ? direct =>
            supportingPassages(candidates,direct,scores,terms,query,true).map(row=>cite(row.index)) : undefined);
        }
        ranked = candidates ? supportedOrder(candidates,scores,terms,query,18) : topIndices(scores,18);
        if (first) ranked = ranked.map(i=>first+i);
      }
      if (!budget) return ranked.map(hit);
      const selected=new Set(ranked);
      for (let i=first;i<last && selected.size<32;i++) selected.add(i);
      return Array.from(selected,hit);
    },
    read(start=1,end=start) {
      const first=(start-1)*CHUNKS_PER_PAGE;
      const last=Math.min(chunks.length,readEnd(start,end)*CHUNKS_PER_PAGE);
      return Array.from({length:last-first},(_,i)=>hit(first+i));
    },
  };
}

export function pdfPagePassages(rows: Array<{ page: number; text: string }>) {
  return rows.flatMap(({ page, text }) => splitIntoCiteChunks(text, 620)
    .map(chunk => ({ page, text: `## 第 ${page} 页\n\n${chunk.text}`, anchor: makeDocCiteAnchor(chunk.text, page) })));
}

export function rankPdfPassages(candidates:ReturnType<typeof pdfPagePassages>,terms:string[],query:string) {
  const {score}=passageSearch(candidates);
  return topIndices(score(terms,query),5).map(i=>candidates[i]!);
}

export function pdfSearchUnits(rows: Array<{page: number; text: string}>) {
  return rows.flatMap(({page, text}) => {
    if (text.length <= 1_040) return text.trim() ? [{page, text:text.trim()}] : [];
    return splitIntoCiteChunks(text, 620).map(chunk => ({page, text:chunk.text}));
  });
}

type Passage = {text: string; page?: number};
const MAX_HITS = 5;

// Long notes and live pages already have a larger preview. Place evidence
// after the direct results, without increasing the number of preview slots.
export function supportedOrder(chunks: Passage[], scores: Float64Array, terms: string[], query: string, limit:number) {
  const ranked = topIndices(scores,limit);
  const direct = ranked.slice(0,MAX_HITS);
  if (direct.length >= limit) return ranked;
  const links = supportingPassages(chunks,direct,scores,terms,query,true);
  if (!links.length) return ranked;
  return [...new Set([...direct,...links.map(link=>link.index),...ranked])].slice(0,limit);
}

// The snapshot owns immutable page units / Markdown chunks for one turn.
// Ranges and FTS shortlists are query-specific and never evict the full index.
export function passageSearch(chunks: Passage[], snapshot?: SourceSnapshot) {
  if (snapshot?.lexical?.chunks === chunks) return snapshot.lexical;
  const texts = chunks.map(c => c.text);
  const index = {chunks, texts, score: createPassageIndex(texts, 'document', !!snapshot)};
  if (snapshot) snapshot.lexical = index;
  return index;
}

// Unpaginated documents use the same virtual pages for reading and search.
function inRange(chunks: Passage[], pdf: boolean, start: number, end: number) {
  if (pdf || chunks.some(c => c.page !== undefined)) {
    return chunks.filter(c => c.page !== undefined && c.page >= start && c.page <= end);
  }
  return chunks.slice((start-1)*CHUNKS_PER_PAGE, end*CHUNKS_PER_PAGE);
}

// A section heading is often an excellent match but contains no answer.
// Let matching passages in the same neighbourhood reinforce one another.
// Never give an unmatched passage a score, or mix non-contiguous FTS hits.
function contextualScores(chunks: Passage[], scores: Float64Array, query: string) {
  if (chunks.length <= MAX_HITS || !chunks.some(c => c.text.length >= 160)) return scores;
  const normalized = query.toLowerCase();
  const weighted = scores.map((score, i) => {
    if (!score) return 0;
    const text = chunks[i]!.text;
    if (text.length >= 160 || text.toLowerCase().includes(normalized)) return score;
    const length = /\p{Script=Han}/u.test(text) ? 2 * text.length : text.length;
    return score * (0.5 + 0.5 * Math.min(1, length / 160));
  });
  function neighbour(i: number, j: number) {
    const page = chunks[i]!.page;
    const other = chunks[j];
    if (!other || (page === undefined) !== (other.page === undefined)) return 0;
    if (page !== undefined && Math.abs(page - other.page!) > Math.abs(i - j)) return 0;
    return weighted[j]!;
  }
  return weighted.map((score, i) => {
    if (!score) return 0;
    const support = neighbour(i,i-1) + neighbour(i,i+1) + 0.5 * (neighbour(i,i-2) + neighbour(i,i+2));
    return score + 0.15 * support;
  });
}

// Splitting a long PDF page creates several chances to take a top slot.
// Keep its strongest passage intact and let a second passage through when
// it substantially outranks the alternatives. Never limit a single-page read.
function pageDiverseScores(chunks: Passage[], scores: Float64Array) {
  if (chunks.length <= MAX_HITS || !chunks.some((c,i) => i && c.page === chunks[i-1]!.page)) return scores;
  const best = new Map<number,number>();
  let matches = 0;
  for (let i=0; i<chunks.length; i++) {
    const page = chunks[i]!.page;
    if (page === undefined || !scores[i]) continue;
    matches++;
    const prior = best.get(page);
    if (prior === undefined || scores[i]! > scores[prior]!) best.set(page,i);
  }
  if (matches <= MAX_HITS || best.size < 2 || best.size === matches) return scores;
  return scores.map((score,i) => {
    const page = chunks[i]!.page;
    return page === undefined || best.get(page) === i ? score : score * 0.6;
  });
}

// A model asking for more evidence should not spend all five slots on
// references it already has. Keep their IDs, but only extend a dense head.
function evidenceWindow<T extends DocumentHit>(scores: Float64Array, hit: (index: number) => T, seen?: (hit: DocumentHit) => boolean,
  supplement?: (ids: number[]) => T[]) {
  const ids = topIndices(scores, seen ? MAX_HITS * 2 : MAX_HITS);
  const result: T[] = [];
  let fresh = 0;
  const direct = ids.slice(0,MAX_HITS);
  for (const i of direct) {
    const passage = hit(i);
    result.push(passage);
    if (!seen?.(passage)) fresh++;
  }
  // The preview keeps its direct hits. Tools share their existing five-new-
  // passage allowance between missing links and the dense tail.
  const extra = new Set<string>();
  if (supplement && direct.length && (!seen || fresh < MAX_HITS)) {
    let remaining = 1_500;
    for (const passage of supplement(direct)) {
      if (remaining < passage.text.length || seen?.(passage)) continue;
      extra.add(passage.text);
      remaining -= passage.text.length;
      result.push(passage);
      if (++fresh >= MAX_HITS && seen) break;
    }
  }
  for (let rank = MAX_HITS; rank < ids.length && fresh < MAX_HITS; rank++) {
    const i = ids[rank]!;
    if (scores[i]! < 0.38 * scores[ids[0]!]! || scores[i]! < 0.6 * scores[ids[rank-1]!]!) break;
    const passage = hit(i);
    if (extra.has(passage.text) || seen?.(passage)) continue;
    result.push(passage);
    fresh++;
  }
  return result;
}

// A search keeps original positions until final selection. Building citation
// anchors (including Markdown cleanup and hashing) for every candidate used
// to be more expensive than ranking the passages on long documents.
export function prepareDocumentSearch(
  store: Store,
  source: Source,
  liveMarkdown: string | undefined,
  livePageUrl: string | undefined,
  query: string,
  page?: number,
  endPage?: number,
  archive?: () => string,
  snapshot?: SourceSnapshot,
) {
  const cleanQ = query.trim();
  const terms = queryTerms(cleanQ);
  function prepare(chunks: Passage[], options: { indexed?:boolean; pageUrl?:string; ordered?:boolean; reusable?:boolean;
    lookup?: (keys:string[])=>Passage[] } = {}) {
    const {indexed, pageUrl, ordered=true, reusable, lookup} = options;
    const {texts, score} = passageSearch(chunks, reusable ? snapshot : undefined);
    const scores = score(terms, cleanQ);
    function cite({text,page}: Passage): DocumentHit {
      const hitPage = page ?? parsePageNumber(text);
      return {
        text: indexed ? `## 第 ${page} 页\n\n${text}` : trimToSentenceEnd(text, 1_100),
        page: hitPage,
        anchor: makeDocCiteAnchor(text, hitPage, pageUrl),
      };
    }
    const hit = (i: number) => cite(chunks[i]!);
    const contextual = (base: Float64Array) => ordered && terms.length > 1 ? contextualScores(chunks, base, cleanQ) : base;
    const rank = (base: Float64Array) => indexed ? pageDiverseScores(chunks, contextual(base)) : contextual(base);
    return {
      texts, scores, hit, contextual, rank,
      results(base: Float64Array = scores, seen?: (hit: DocumentHit) => boolean) {
        return evidenceWindow(rank(base), hit, seen);
      },
      supported(base: Float64Array = scores, seen?: (hit: DocumentHit) => boolean) {
        const ranked = rank(base);
        return evidenceWindow(ranked, hit, seen, direct => {
          const local = supportingPassages(chunks,direct,ranked,terms,cleanQ,ordered);
          if (!lookup || chunks.length >= MAX_CANDIDATES || local.some(row => row.reason === 'reference')) return local.map(row=>hit(row.index));
          // Long PDFs have only a query-specific FTS shortlist. One additional
          // indexed read can resolve explicit IDs absent from that shortlist.
          const keys = referenceKeys(chunks[direct[0]!]!.text,cleanQ).slice(0,SUPPORT_LIMIT);
          if (!keys.length) return local.map(row=>hit(row.index));
          const extra = lookup(keys);
          if (!extra.length) return local.map(row=>hit(row.index));
          const pool = [...chunks,...extra.slice(0,MAX_CANDIDATES-chunks.length)];
          return supportingPassages(pool,direct,ranked,terms,cleanQ,false).map(row=>cite(pool[row.index]!));
        });
      },
    };
  }
  if (!cleanQ) return prepare([]);
  const scope = searchPages(page,endPage);
  let indexedCandidate: ReturnType<typeof prepare> | undefined;
  const pdfIndex = source.kind === 'pdf' ? snapshot?.index ?? store.pdfIndex(source.versionId) : undefined;
  if (pdfIndex?.indexedPages) {
    const start = scope.page ?? 1;
    const end = Math.min(pdfIndex.indexedPages, scope.endPage ?? pdfIndex.indexedPages);
    // Keep full-document IDF for article-sized PDFs. Truncating to the
    // first FTS hits biases term frequencies and hides paraphrases.
    const compact = pdfIndex.textChars <= 96_000 && pdfIndex.indexedPages <= 256;
    const ordered = start === end || compact;
    const full = compact && start === 1 && end === pdfIndex.indexedPages;
    const cached = full && snapshot?.pdf;
    const candidates = cached && cached.version === source.versionId && cached.index === pdfIndex
      ? cached.units
      : pdfSearchUnits(ordered ? store.pdfPages(source.versionId, start, end)
        : store.findPdfPages(source.versionId, terms, start, end));
    if (full && snapshot) snapshot.pdf = { version: source.versionId, index: pdfIndex, units: candidates };
    const search = prepare(candidates, {
      indexed: true, ordered, reusable: full,
      lookup: ordered ? undefined : keys => {
        const pages = new Set(candidates.map(c=>c.page));
        return pdfSearchUnits(store.findPdfPages(source.versionId,keys,start,end)
          .filter(row=>!pages.has(row.page)).slice(0,6));
      },
    });
    if (search.scores.some(s => s > 0) || source.parseStatus !== 'parsed') return search;
    // Even a complete page index may contain blank pages. Try the parsed
    // archive before falling back to semantic search on the indexed text.
    if (candidates.length) indexedCandidate = search;
  }
  const useLive = source.kind === 'web' && Boolean(liveMarkdown?.trim());
  const markdown = useLive ? liveMarkdown!.trim() : archive?.() ?? store.archive(source.id, source.versionId);
  if (source.kind === 'pdf' && markdown === PDF_PENDING_ARCHIVE) return indexedCandidate ?? prepare([]);
  const allChunks = snapshot?.chunks?.(markdown) ?? splitIntoCiteChunks(markdown, 360);
  const candidateChunks = scope.endPage === undefined
    ? allChunks : inRange(allChunks, source.kind === 'pdf', scope.page ?? 1, scope.endPage);
  const archived = prepare(candidateChunks, {pageUrl:useLive ? livePageUrl : undefined,reusable:candidateChunks === allChunks});
  return indexedCandidate && !archived.scores.some(s => s > 0) ? indexedCandidate : archived;
}

export function searchDocumentPassages(...args: Parameters<typeof prepareDocumentSearch>) {
  return prepareDocumentSearch(...args).results();
}

export function readDocumentPageRange(
  store: Store,
  source: Source,
  liveMarkdown: string | undefined,
  livePageUrl: string | undefined,
  startPage: number,
  endPage?: number,
  archive?: () => string,
  snapshot?: SourceSnapshot,
): Array<{ text: string; page?: number; anchor?: Anchor }> {
  const start = Math.max(1, Math.floor(startPage));
  const end = readEnd(start, Math.floor(endPage ?? start));
  if (source.kind === 'pdf' && (snapshot?.index ?? store.pdfIndex(source.versionId)).indexedPages) {
    const rows = store.pdfPages(source.versionId, start, end);
    const hits = rows.flatMap(row => pdfPagePassages([row]).slice(0, 4));
    if (hits.length || source.parseStatus !== 'parsed') return hits;
  }
  const useLive = source.kind === 'web' && Boolean(liveMarkdown?.trim());
  const markdown = useLive ? liveMarkdown!.trim() : archive?.() ?? store.archive(source.id, source.versionId);
  if (source.kind === 'pdf' && markdown === PDF_PENDING_ARCHIVE) return [];
  const allChunks = snapshot?.chunks?.(markdown) ?? splitIntoCiteChunks(markdown, 360);
  const selected = inRange(allChunks, source.kind === 'pdf', start, end);
  return selected.slice(0, 12).map(chunk => ({
    text: trimToSentenceEnd(chunk.text, 1_100),
    page: chunk.page,
    anchor: makeDocCiteAnchor(chunk.text, chunk.page, useLive ? livePageUrl : undefined),
  }));
}

export function extractDocumentOutline(markdown: string): {
  headings: Array<{ level: number; text: string; page?: number }>;
  pages: Array<{ page: number; heading?: string; preview: string }>;
  totalPages: number;
} {
  const headings: Array<{ level: number; text: string; page?: number }> = [];
  const pageMap = new Map<number, { heading?: string; preview: string }>();
  let inFence = false;
  let currentPage: number | undefined;
  let maxPage = 0;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) { inFence = !inFence; continue; }
    if (inFence || !trimmed) continue;

    const pageMatch = trimmed.match(/^##\s*第\s*(\d+)\s*页$/);
    if (pageMatch) {
      currentPage = Number(pageMatch[1]);
      maxPage = Math.max(maxPage, currentPage);
      if (!pageMap.has(currentPage)) pageMap.set(currentPage, { preview: '' });
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim().slice(0, 120);
      if (headings.length < 60) headings.push({ level, text, ...(currentPage ? { page: currentPage } : {}) });
      if (currentPage) {
        const entry = pageMap.get(currentPage);
        if (entry && !entry.heading) entry.heading = text;
      }
      continue;
    }

    if (currentPage) {
      const entry = pageMap.get(currentPage);
      if (entry && !entry.preview) {
        entry.preview = stripMarkdownForAnchor(trimmed).slice(0, 48);
      }
    }
  }

  const pages = [...pageMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 40)
    .map(([page, info]) => ({ page, ...(info.heading ? { heading: info.heading } : {}), preview: info.preview }));

  return { headings, pages, totalPages: maxPage };
}

// Even coverage for a document overview. Sample
// indexed pages directly instead of loading an entire PDF into the Hub.
export function samplePositions(length:number,count:number) {
  const size=Math.min(length,count);
  return Array.from({length:size},(_,i)=>Math.round(i*(length-1)/Math.max(size-1,1)));
}

// A single web chapter can span many screens. Spread its budget across
// the whole text to retain later sections when the prompt cannot fit it all.
export function sampleWebChapter(text: string, budget: number, titleSize = 0) {
  const count = Math.min(5, Math.floor(budget / (600 + titleSize)));
  if (text.length + titleSize <= budget || count < 2) return [text];
  // Account for each title before positioning the last sample at the end.
  const width = Math.floor(budget / count) - titleSize;
  return samplePositions(text.length - width + 1, count).map(start => {
    if (/[\uDC00-\uDFFF]/.test(text[start]!)) start++;
    return trimToSentenceEnd(text.slice(start, start + width + 1), width);
  });
}

export function sampleDocumentPassages(store:Store,source:Source,count:number,snapshot?:SourceSnapshot) {
  if (source.kind==='pdf') {
    const index=snapshot?.index ?? store.pdfIndex(source.versionId);
    if (index.indexedPages) {
      return samplePositions(index.indexedPages,count).flatMap(i=>
        readDocumentPageRange(store,source,undefined,undefined,i+1,i+1,snapshot?.archive,snapshot ?? {index,archive:()=>''}).slice(0,1));
    }
  }
  const body=snapshot?.archive() ?? store.archive(source.id,source.versionId);
  if (body===PDF_PENDING_ARCHIVE || body===WEB_LIVE_ARCHIVE) return [];
  const chunks=snapshot?.chunks?.(body) ?? splitIntoCiteChunks(body);
  return samplePositions(chunks.length,count).map(i=>{
    const {text,page}=chunks[i]!;
    const excerpt=trimToSentenceEnd(text,900);
    return {text:excerpt,anchor:makeDocCiteAnchor(excerpt,page)};
  });
}

export function readLibrarySourcePassages(
  store: Store,
  target: Source,
  query?: string,
  startPage?: number,
  snapshot?: SourceSnapshot,
): Array<{ text: string; page?: number; anchor?: Anchor }> {
  if (target.kind === 'pdf' && (snapshot?.index ?? store.pdfIndex(target.versionId)).indexedPages) {
    return query?.trim() ? searchDocumentPassages(store, target, undefined, undefined, query, undefined, undefined, snapshot?.archive, snapshot).slice(0, 4)
      : readDocumentPageRange(store, target, undefined, undefined, startPage ?? 1, undefined, snapshot?.archive, snapshot).slice(0, 4);
  }
  const markdown = snapshot?.archive() ?? store.archive(target.id, target.versionId);
  const chunks = snapshot?.chunks?.(markdown) ?? splitIntoCiteChunks(markdown, 360);
  if (!chunks.length) return [];
  const cleanQ = query?.trim() ?? '';
  if (cleanQ) {
    const {score} = passageSearch(chunks,snapshot);
    return topIndices(score(queryTerms(cleanQ),cleanQ),4).map(i => {
      const chunk = chunks[i]!;
      const text = trimToSentenceEnd(chunk.text, 900);
      const page = chunk.page ?? parsePageNumber(chunk.text);
      return { text, page, anchor: makeDocCiteAnchor(text, page) };
    });
  }
  const page = typeof startPage === 'number' && startPage > 0 ? Math.floor(startPage) : 1;
  const chosen = inRange(chunks, false, page, page).slice(0, 4);
  return chosen.map(chunk => ({ text: trimToSentenceEnd(chunk.text, 900), page: chunk.page, anchor: makeDocCiteAnchor(chunk.text, chunk.page) }));
}
