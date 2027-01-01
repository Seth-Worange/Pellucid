import { AgentReads, readFailure } from './agent-reads.ts';
import { randomUUID } from 'node:crypto';
import { tool } from 'ai';
import { z } from 'zod';
import type { Citation, ContextPreview, Question, Source } from '../../shared/protocol.ts';
import { evaluateMathExpression } from './agent-calculator.ts';
import { documentKey, readEnd, searchPages, trimToSentenceEnd, type DocumentHit } from './evidence-text.ts';
import { HttpError } from './store.ts';
import { publicQuery, userProvidedLink, webPolicy } from './web-policy.ts';
import type { WebSearchResult } from './web-search.ts';

export interface AgentRuntimeMeta {
  kind: Source['kind'];
  title: string;
  charCount: number;
  pageCount?: number;
  indexedPages?: number;
  textPages?: number;
  annotationCount?: number;
  hasNote?: boolean;
  libraryCount?: number;
}

export interface AgentTools {
  runtimeMeta?: AgentRuntimeMeta;
  stageNote?: (markdown: string) => void;
  readConversation?: (turnsBack: number, offset: number) => { question: string; text: string; more: boolean; nextOffset?: number } | undefined;
  getOutline?: () => Promise<{
    headings: Array<{ level: number; text: string; page?: number }>;
    pages: Array<{ page: number; heading?: string; preview: string }>;
    totalPages: number;
    indexedPages?: number;
    textPages?: number;
  }>;
  searchDocument: (query: string, page?: number, endPage?: number, seen?: (hit: DocumentHit) => boolean) => Promise<DocumentHit[]>;
  readPageRange: (startPage: number, endPage?: number) => Promise<DocumentHit[]>;
  getNotesAndAnnotations: () => Promise<{
    annotations: Array<{ color: string; exact: string; comment: string; page?: number }>;
    note: string;
    insightCount: number;
  }>;
  searchLibrary: (query: string) => Promise<Array<{ sourceId: string; title: string; kind: string; hitKind: string; excerpt: string }>>;
  readLibrarySource?: (sourceId: string, query?: string, startPage?: number) => Promise<{
    sourceId: string;
    versionId: string;
    title: string;
    kind: Source['kind'];
    passages: DocumentHit[];
  }>;
  searchWeb: (query: string, signal: AbortSignal) => Promise<WebSearchResult[]>;
  fetchWebpage: (url: string, signal: AbortSignal) => Promise<{ title: string; url: string; excerpt: string } | null>;
}

// Page over one stable snapshot. Count the serialized rows so quote-heavy
// comments don't blow the budget, but always allow one complete row.
function pageEnd(start: number, count: number, row: (i: number) => unknown, budget = 5600) {
  let end = start;
  while (end < count) {
    budget -= JSON.stringify(row(end)).length + 1;
    if (budget < 0 && end > start) break;
    end++;
  }
  return end;
}

type Notes = Awaited<ReturnType<AgentTools['getNotesAndAnnotations']>>;
function notePage(snapshot: Notes, offset: number) {
  const { annotations, insightCount } = snapshot;
  const note = offset ? '' : snapshot.note;
  const end = pageEnd(offset, annotations.length, i => annotations[i], 5600 - JSON.stringify(note).length);
  return { annotations: annotations.slice(offset, end), note, insightCount,
    ...(end < annotations.length ? { nextOffset: end } : {}) };
}

type Outline = Awaited<ReturnType<NonNullable<AgentTools['getOutline']>>>;
function outlinePage({ headings, pages, ...meta }: Outline, offset: number) {
  const n = headings.length;
  const count = n + pages.length;
  const end = pageEnd(offset, count, i => i < n ? headings[i] : pages[i - n]);
  return { ...meta, headings: headings.slice(offset, end),
    pages: pages.slice(Math.max(0, offset - n), Math.max(0, end - n)),
    ...(end < count ? { nextOffset: end } : {}) };
}

export function webToolUrl(url: string) {
  return url.trim().replace(/#.*$/, '');
}

// The library searches all pages for a keyword, otherwise it reads a page.
export function libraryReadScope(query?: string, startPage?: number) {
  const clean = query?.trim();
  return clean ? { query: clean } : { startPage: startPage ?? 1 };
}

const refreshLibrary = { error: '资料已变更。请重新调用 search_library，仅使用这次找到的来源。', recovery: 'refresh_library' };

export class AgentSession {
  private nextDocIdx: number;
  private nextWebIdx: number;
  private documentIds = new Map<string, string>();
  private libraryMatches = new Set<string>();
  private libraryRevision = 0;
  private readonly reads = new AgentReads();
  private webCitations = new Map<string, { url: string; title?: string; excerpt?: string; clipped?: boolean }>();
  readonly tools: AgentTools;
  readonly versionId: string;
  readonly scope: ContextPreview['toolScope'];

  firstLookup?: 'web_search' | 'fetch_webpage';
  private readonly question: string;
  private readonly appendReady: boolean;

  get firstTool() {
    return this.firstLookup ?? (this.appendReady ? 'append_reading_note' as const : undefined);
  }

  constructor(context: ContextPreview & { versionId: string }, tools: AgentTools, input: Question) {
    this.question = input.question;
    // A permission comes from the host. Direct selections need no extra retrieval turn.
    this.appendReady = !!(tools.stageNote && context.toolScope?.notes && input.selection?.exact);
    const policy = context.toolScope?.web ? webPolicy(input) : 'off';
    if (policy === 'web_search' || policy === 'fetch_webpage') this.firstLookup = policy;
    this.tools = tools;
    this.versionId = context.versionId;
    this.scope = context.toolScope && { ...context.toolScope, web: policy !== 'off' };
    let maxE = 0;
    let maxW = 0;
    for (const c of context.citations) {
      if (c.id.startsWith('E')) maxE = Math.max(maxE, Number(c.id.slice(1)) || 0);
      if (c.id.startsWith('W')) {
        maxW = Math.max(maxW, Number(c.id.slice(1)) || 0);
        // A historical link permits a fresh lookup, but is not a result of it.
        if (c.url) this.webCitations.set(c.id, { url: webToolUrl(c.url) });
      }
      if (c.kind === 'document') this.documentIds.set(documentKey(c), c.id);
    }
    this.nextDocIdx = maxE + 1;
    this.nextWebIdx = maxW + 1;
  }

  async lookup(args: { query: string } | { url: string }, signal: AbortSignal) {
    const citations: Citation[] = [];
    const tools = this.buildSdkTools(citations, signal, false);
    const options = { toolCallId: randomUUID(), messages: [], abortSignal: signal, context: {} };
    signal.throwIfAborted();
    if ('query' in args) await tools.web_search!.execute!(args, options);
    else await tools.fetch_webpage!.execute!(args, options);
    signal.throwIfAborted();
    this.firstLookup = undefined;
    // A direct lookup sends only the citation preview to the model. Let an
    // explicit tool read return the full cached text once if it was clipped.
    for (const citation of citations) {
      const record = this.webCitations.get(citation.id);
      if (record?.excerpt && !citation.text.includes(record.excerpt)) record.clipped = true;
    }
    return citations;
  }

  describe(name: string, input: unknown): string {
    const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (name === 'append_reading_note') return '正在整理到阅读笔记…';
    if (name === 'read_conversation') return '正在回看当前会话…';
    if (name === 'get_document_outline') {
      return '正在查看文档目录结构…';
    }
    if (name === 'web_search') {
      const q = publicQuery(String(args.query || '')).slice(0, 36);
      return q ? `正在联网检索「${q}」…` : '正在联网检索公开资料…';
    }
    if (name === 'fetch_webpage') {
      const rawUrl = String(args.url || '').trim();
      let host = rawUrl.slice(0, 36);
      try { host = new URL(rawUrl).hostname; } catch { /* ignore */ }
      return host ? `正在阅读网页「${host}」…` : '正在读取参考网页…';
    }
    if (name === 'read_document_page') {
      const sp = Number(args.startPage) || 1;
      const ep = Number(args.endPage);
      return ep && ep > sp ? `正在精读第 ${sp}–${ep} 页原文…` : `正在精读第 ${sp} 页原文…`;
    }
    if (name === 'get_annotations_and_notes') {
      return '正在读取你的划词批注与笔记…';
    }
    if (name === 'search_library') {
      const q = String(args.query || '').trim().slice(0, 32);
      return q ? `正在跨资料库检索「${q}」…` : '正在检索资料库关联文献…';
    }
    if (name === 'read_library_source') {
      return '正在精读资料库关联文献…';
    }
    if (name === 'calculate') {
      const expr = String(args.expression || '').trim().slice(0, 28);
      return expr ? `正在计算「${expr}」…` : '正在进行数值验算…';
    }
    const q = String(args.query || '').trim().slice(0, 32);
    return q ? `正在检索当前文档「${q}」…` : '正在检索当前文档更多片段…';
  }

  private passage(hit: DocumentHit, source?: Pick<Citation, 'sourceId' | 'versionId'>) {
    const text = trimToSentenceEnd(hit.text, 1_100);
    const key = documentKey({ ...hit, text, versionId: source?.versionId ?? this.versionId, sourceId: source?.sourceId });
    return { key, text, existing: this.documentIds.get(key) };
  }

  private registerDocPassages(hits: DocumentHit[], pendingCitations: Citation[],
    source?: { sourceId: string; versionId: string; title: string }) {
    return hits.map(hit => {
      const { key, text: cleanText, existing } = this.passage(hit, source);
      if (existing) return { id: existing, page: hit.page, alreadyProvided: true };
      const id = `E${this.nextDocIdx++}`;
      this.documentIds.set(key, id);
      const citation: Citation = {
        id,
        versionId: this.versionId,
        ...(source ? { sourceId: source.sourceId, versionId: source.versionId, title: source.title } : {}),
        kind: 'document',
        text: cleanText,
        ...(hit.anchor ? { anchor: hit.anchor } : {}),
      };
      pendingCitations.push(citation);
      return { id, page: hit.page, text: cleanText };
    });
  }

  private registerWebCitation({ title, url }: { title: string; url: string }, excerpt: string, limit: number, pending: Citation[]) {
    const normalized = webToolUrl(url);
    // A search snippet and a subsequent page read can support different claims.
    for (const [id, prior] of this.webCitations) {
      if (prior.url !== normalized || prior.title !== title || prior.excerpt !== excerpt) continue;
      if (!prior.clipped) return { id, alreadyProvided: true };
      prior.clipped = false;
      return { id };
    }
    const id = `W${this.nextWebIdx++}`;
    this.webCitations.set(id, { url: normalized, title, excerpt });
    const text = trimToSentenceEnd(`${title}\n${excerpt}\nURL: ${url}`, limit);
    pending.push({ id, versionId: this.versionId, kind: 'web', title, url, text });
    return { id };
  }

  // Text tools run serially. Only the current, unreported batch can be
  // rolled back. Keep earlier citations and the underlying retrieval cache.
  discardUnsentCitations(pending: Citation[]) {
    const unsent = new Set(pending.map(c => c.id));
    for (const [key,id] of this.documentIds) if (unsent.has(id)) {
      this.documentIds.delete(key);
      this.nextDocIdx--;
    }
    for (const id of unsent) if (this.webCitations.delete(id)) this.nextWebIdx--;
    pending.length = 0;
  }

  buildSdkTools(pendingCitations: Citation[], fallbackSignal: AbortSignal, allowNoteWrite = true) {
    const activeSignal = (call?: AbortSignal) => {
      const signal = call && call !== fallbackSignal ? AbortSignal.any([fallbackSignal, call]) : fallbackSignal;
      signal.throwIfAborted();
      return signal;
    };
    return {
      ...(allowNoteWrite && this.scope?.notes && this.tools.stageNote ? {
        append_reading_note: tool({
          description: 'Add one concise Markdown passage to the current reading note only at the user’s explicit request. Preserve existing writing. Omit internal source IDs and citation markers. Submit the complete addition once.',
          inputSchema: z.object({ markdown: z.string().trim().min(1).max(16000) }),
          execute: async ({ markdown }, { abortSignal }) => {
            activeSignal(abortSignal);
            this.tools.stageNote!(markdown);
            return { status: 'ready_to_save_with_reply' };
          },
        }),
      } : {}),
      ...(this.tools.readConversation ? {
        read_conversation: tool({
          description: 'Read more of an earlier reply in this conversation. turnsBack=1 reads the previous reply. Pass nextOffset as offset to continue.',
          inputSchema: z.object({ turnsBack: z.number().int().min(1), offset: z.number().int().nonnegative().default(0) }),
          execute: async ({ turnsBack, offset }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            return this.reads.retrieve('read_conversation', [turnsBack, offset], signal,
              async () => this.tools.readConversation!(turnsBack, offset) ?? { error: '没有这轮对话' })
              .catch(err => readFailure(err, '读取会话失败', signal));
          },
        }),
      } : {}),
      ...(this.scope?.document && this.tools.getOutline ? {
        get_document_outline: tool({
          description: 'Read headings and page previews. Pass nextOffset as offset for the next page if needed.',
          inputSchema: z.object({ offset: z.number().int().nonnegative().default(0) }),
          execute: async ({ offset }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            return this.reads.retrieve('get_document_outline', [], signal, () => this.tools.getOutline!())
              .then(snapshot => outlinePage(snapshot, offset), err => readFailure(err, '读取目录失败', signal));
          },
        }),
      } : {}),
      ...(this.scope?.document ? {
        search_document: tool({
          description: 'Search the full text of the current reading document (PDF, Markdown, or webpage) for additional relevant passages when existing excerpts are insufficient.',
          inputSchema: z.object({
            query: z.string().max(300).describe('Keywords or short phrase in the language of the source.'),
            page: z.number().int().positive().optional().describe('Optional first page. Without endPage, only this page is searched.'),
            endPage: z.number().int().positive().optional().describe('Optional last page for chapter-scoped search.'),
          }),
          execute: async ({ query, page, endPage }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            const clean = query.trim();
            if (!clean) return { error: '缺少检索关键词 query' };
            try {
              // A cached call always replays the same window. Only a new search
              // can use already delivered passages to make room for new evidence.
              const scope = searchPages(page, endPage);
              const hits = await this.reads.retrieve('search_document', [clean, scope.page, scope.endPage], signal, () =>
                this.tools.searchDocument(clean, scope.page, scope.endPage, hit => this.passage(hit).existing !== undefined));
              return { passages: this.registerDocPassages(hits, pendingCitations) };
            } catch (err) {
              return readFailure(err, '文档检索失败', signal);
            }
          },
        }),
        read_document_page: tool({
          description: 'Read a contiguous page range (up to 3 pages) from the current PDF or long document directly.',
          inputSchema: z.object({
            startPage: z.number().int().positive().describe('Starting 1-based page number.'),
            endPage: z.number().int().positive().optional().describe('Optional ending page number (max 3 pages per call).'),
          }),
          execute: async ({ startPage, endPage }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            try {
              const end = readEnd(startPage, endPage);
              const hits = await this.reads.retrieve('read_document_page', [startPage, end], signal, () => this.tools.readPageRange(startPage, end));
              return { passages: this.registerDocPassages(hits, pendingCitations) };
            } catch (err) {
              return readFailure(err, '读取页码失败', signal);
            }
          },
        }),
      } : {}),
      ...(this.scope?.notes ? {
        get_annotations_and_notes: tool({
          description: 'Read the draft note and recent annotations. Pass nextOffset as offset only if more annotations are needed. The draft is included on the first page.',
          inputSchema: z.object({ offset: z.number().int().nonnegative().default(0) }),
          execute: async ({ offset }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            return this.reads.retrieve('get_annotations_and_notes', [], signal, () => this.tools.getNotesAndAnnotations())
              .then(snapshot => notePage(snapshot, offset), err => readFailure(err, '读取批注和笔记失败', signal));
          },
        }),
      } : {}),
      ...(this.scope?.library ? {
        search_library: tool({
          description: 'Search across other documents in the user local library to find related background, definitions, or notes.',
          inputSchema: z.object({
            query: z.string().max(300).describe('Keywords to search across the user library.'),
          }),
          execute: async ({ query }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            const clean = query.trim();
            if (!clean) return { error: '缺少检索词 query' };
            try {
              const revision = this.libraryRevision;
              const items = await this.reads.retrieve('search_library', [revision, clean], signal, () => this.tools.searchLibrary(clean));
              if (revision !== this.libraryRevision) return refreshLibrary;
              for (const item of items) this.libraryMatches.add(item.sourceId);
              return { items };
            } catch (err) {
              return readFailure(err, '资料库检索失败', signal);
            }
          },
        }),
      } : {}),
      ...(this.scope?.library && this.tools.readLibrarySource ? {
        read_library_source: tool({
          description: 'Read a sourceId from search_library. Use query to search all pages or startPage to read a page.',
          inputSchema: z.object({
            sourceId: z.uuid().describe('Target document sourceId returned by search_library.'),
            query: z.string().max(300).optional().describe('Optional keywords to locate the most relevant passages inside that document.'),
            startPage: z.number().int().positive().optional().describe('Starting page (default 1) when query is omitted.'),
          }),
          execute: async ({ sourceId, query, startPage }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            if (!this.libraryMatches.has(sourceId)) return { error: '请先通过 search_library 找到这份资料', recovery: 'search_library' };
            const revision = this.libraryRevision;
            const scope = libraryReadScope(query, startPage);
            try {
              const source = await this.reads.retrieve('read_library_source', [revision, sourceId, scope], signal,
                () => this.tools.readLibrarySource!(sourceId, scope.query, scope.startPage));
              if (revision !== this.libraryRevision) return refreshLibrary;
              return { sourceId, title: source.title, kind: source.kind, passages: this.registerDocPassages(source.passages, pendingCitations, source) };
            } catch (err) {
              if (!signal.aborted && err instanceof HttpError && err.status === 409) {
                this.libraryMatches.delete(sourceId);
                if (revision === this.libraryRevision) this.libraryRevision++;
                return refreshLibrary;
              }
              return readFailure(err, '无法读取该资料内容', signal);
            }
          },
        }),
      } : {}),
      calculate: tool({
        description: 'Safely evaluate arithmetic or scientific math expressions (supports + - * / % ^ **, parentheses, pi, e, sqrt, abs, log, ln, log2, exp, sin, cos, tan, pow, min, max, round, floor, ceil).',
        inputSchema: z.object({
          expression: z.string().describe('Mathematical expression to evaluate, e.g. "(84.2 - 76.5) / 76.5 * 100" or "sqrt(2) * log2(8)".'),
        }),
        execute: async ({ expression }, { abortSignal }) => {
          activeSignal(abortSignal);
          try {
            return evaluateMathExpression(expression);
          } catch (err) {
            return { error: err instanceof Error ? err.message : '计算失败' };
          }
        },
      }),
      ...(this.scope?.web ? {
        web_search: tool({
          description: 'Search the public web for recent facts, papers, definitions, benchmarks, or external background not present in the current document.',
          inputSchema: z.object({
            query: z.string().max(240).describe('Short public topic keywords only. Never send private text, paths, contact details or credentials.'),
          }),
          execute: async ({ query }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            const clean = publicQuery(query);
            if (!clean) return { error: '请只使用简短公开关键词，去除个人信息、凭据、路径、网址和原文。' };
            let results: WebSearchResult[];
            try {
              results = await this.reads.retrieve('web_search', [clean.toLowerCase()], signal, shared => this.tools.searchWeb(clean, shared));
            } catch (err) {
              return readFailure(err, '联网检索失败', signal);
            }
            if (!results.length) {
              return {
                results: [],
                hint: this.reads.limit('web_search') ?? '未检索到公开结果，可更换或简化关键词重试一次。',
              };
            }
            const formatted = results.slice(0, 5).map(r => {
              const citation = this.registerWebCitation(r, r.snippet, 700, pendingCitations);
              return { ...citation, title: r.title, url: r.url, ...(!citation.alreadyProvided && { snippet: r.snippet }) };
            });
            return { results: formatted };
          },
        }),
        fetch_webpage: tool({
          description: 'Fetch and read the main text of a specific http/https URL (for instance, a referenced link or search result URL).',
          inputSchema: z.object({
            url: z.string().max(2_048).describe('Full http:// or https:// webpage URL to read.'),
          }),
          execute: async ({ url: rawUrl }, { abortSignal }) => {
            const signal = activeSignal(abortSignal);
            const url = webToolUrl(rawUrl);
            if (![...this.webCitations.values()].some(c => c.url === url) && !userProvidedLink(this.question, url)) {
              return { error: '请先搜索公开网页，或使用用户本轮提供的网址。', recovery: 'web_search' };
            }
            let page: Awaited<ReturnType<AgentTools['fetchWebpage']>>;
            try {
              page = await this.reads.retrieve('fetch_webpage', [url], signal, shared => this.tools.fetchWebpage(url, shared));
            } catch (err) {
              return readFailure(err, '无法读取该网页的正文内容', signal);
            }
            if (!page) return { error: '无法读取该网页的正文内容' };
            const citation = this.registerWebCitation(page, page.excerpt, 900, pendingCitations);
            return { ...citation, title: page.title, url: page.url, ...(!citation.alreadyProvided && { excerpt: page.excerpt }) };
          },
        }),
      } : {}),
    };
  }
}
