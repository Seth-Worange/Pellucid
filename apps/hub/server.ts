import { chatSubject, hasChatContent, matchesSelectionPage, MAX_CHAT_IMAGES } from '../../shared/chat-attachments.ts';
import { CHAT_EXCERPT, EXCHANGE_OVERHEAD, fitsHistoryRequest, MAX_WIRE_EXCHANGES } from '../../shared/history-window.ts';
import { collectionId, prepareResearch, researchRequest } from './collection-research.ts';
import { collectionPathLimit, membershipLimit, validPath } from '../../shared/collections.ts';
import { EXTENSION_ID } from '../../shared/extension-identity.ts';
import { profileBodyLimit } from '../../shared/account.ts';
import { stripTableLayouts } from '../../shared/note-table.ts';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import cors from '@fastify/cors';
import Fastify, { type FastifyReply } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { anchor, chatSelectionSchema, drawing } from './annotation-schema.ts';
import { ASSET_NAME } from './asset-cleanup.ts';
import { openCodePlan } from '../../shared/opencode.ts';
import { TRANSLATORS, AI_PROTOCOLS, HIGHLIGHT_COLORS, HUB_URL, PREVIEW_HUB_URL, MAX_ARCHIVE_CHARS, MAX_CARD_TURNS, MAX_NOTE_CHARS, MAX_PDF_INDEX_PAGES, MAX_QUOTE_CHARS, NOTE_DESTINATIONS, PDF_INDEX_BATCH, PDF_PENDING_ARCHIVE, REASONING_EFFORTS, WEB_LIVE_ARCHIVE, isCliProtocol, isWebTranslator, normalizeMathDelimiters, sourceUrl } from '../../shared/protocol.ts';
import type { AnswerEvent, CatalogResult, Citation, Question, Reading, SynthesizeEvent, Turn } from '../../shared/protocol.ts';
import { requestsNoteAddition, selectionOnly } from '../../shared/note-assist.ts';
import { conversationPage } from './evidence-text.ts';
import { conversationAccess } from './conversation-window.ts';
import { allowEvidenceSupport, prepareContext, readingNoteFocus } from './answer-context.ts';
import { bindReferences } from './answer-references.ts';
import { fetchOpenCodeCatalog, listAvailableModels, refineCitationsForAnswer, trimToSentenceEnd, type AgentTools, type Answer, type AnswerChunk, type OcrFormula } from './ai.ts';
import { indexNote, sourceChunks, extractDocumentOutline, prepareDocumentSearch, readDocumentPageRange, type SourceSnapshot } from './document-search.ts';
import { agentLibrary } from './agent-library.ts';
import { createHybridScorer, PdfVectorCache } from './hybrid-retrieval.ts';
import { localEmbeddings } from './local-embeddings.ts';
import { exportMarkdown } from './export.ts';
import { openCodex, readCodexQuota, scanLocalAiProviders } from './local-ai.ts';
import { createUsageReader } from './cli-usage.ts';
import { exportNotion, previewNotionTarget, type NotionConfig } from './notion.ts';
import { addReadingMaterial, claimAutoNote, draftReadingNote, organizerContext, readingNoteBasis, readingNoteContext, saveNoteUpdate, readOrganizer, saveOrganizerProposal } from './organizer.ts';
import { citationChars, imageCount, materialBudget, sentSelection } from './context-budget.ts';
import { MissingChaptersError } from './note-chapters.ts';
import { pdfNoteBudget, writeWholePdfNote } from './pdf-note.ts';
import { createRuntimeConfig } from './settings.ts';
import { cardRevisionKey, cleanChatTitle, decodeImageAsset, hash, HttpError, openStore, validNoteName } from './store.ts';
import { cacheMarkdownImages, fetchWebImage, fetchWebMetadata, fetchWebSource } from './web-import.ts';
import { searchWeb } from './web-search.ts';
import { readZotero } from './zotero.ts';
import { createCloud } from './sync/cloud.ts';
import type { OpenOAuth } from './sync/oauth.ts';
import { CloudOffline, SignInError } from './sync/session.ts';
import type { Credentials } from './sync/session.ts';
import { createSelectionTranslator } from './translation.ts';

const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/;
const uuid = z.uuid();
const MAX_REPLY_CHARS = 256_000;
const MAX_PARSER_RESPONSE_BYTES = 4 * 1024 * 1024;
const color = z.enum(HIGHLIGHT_COLORS);
const url = z.string().max(8_192).refine(value => {
  try { sourceUrl(value); return true; } catch { return false; }
});
const capture = z.object({
  url, title: z.string().trim().min(1).max(400), markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS),
  annotation: z.object({ id: uuid, anchor, color: color.optional() }).optional(),
});
const localMarkdown = z.object({
  plainText: z.boolean().optional(),
  path: z.string().trim().min(1).max(2_048).optional(),
  title: z.string().trim().min(1).max(400).optional(),
  markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS).optional(),
});
const localPdf = z.object({
  origin: z.literal('zotero').optional(),
  path: z.string().trim().min(1).max(2_048).optional(),
  title: z.string().trim().min(1).max(400).optional(),
  base64: z.string().min(1).max(28 * 1024 * 1024).optional(),
});
const pdfDigest = z.string().regex(/^[a-f0-9]{64}$/);
const pdfIndexBatch = z.object({
  versionId: uuid, digest: pdfDigest, previousDigest: pdfDigest.nullable().optional(),
  totalPages: z.number().int().min(1).max(MAX_PDF_INDEX_PAGES),
  startPage: z.number().int().min(1).max(MAX_PDF_INDEX_PAGES),
  pages: z.array(z.string().trim()).min(1).max(PDF_INDEX_BATCH),
  headings: z.array(z.object({
    title: z.string().trim().min(1).max(400),
    page: z.number().int().min(1).max(MAX_PDF_INDEX_PAGES),
    level: z.number().int().min(1).max(3),
  })).max(200).optional(),
});
const createAnnotation = z.object({
  id: uuid, anchor, color: color.optional(), comment: z.string().max(8_000).optional(),
});
const reasoningEffort = z.enum(REASONING_EFFORTS);
const livePageSchema = z.object({
  url: url.pipe(z.string().max(2_048)),
  title: z.string().max(400).optional(),
  text: z.string().max(160_000),
});
const questionFields = z.object({
  id: uuid, question: z.string().trim().max(4_000).default(''),
  attachmentLocale: z.enum(['zh', 'en']).optional(),
  sessionId: uuid.optional(),
  organizer: z.object({ materialIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(100)
    .refine(ids => new Set(ids).size === ids.length), baseRevision: z.number().int().nonnegative(), readingNote: z.boolean().optional(), autoBasisKey: z.string().regex(/^[a-f0-9]{64}$/).optional(), wholePdf: z.boolean().optional(), excludeMaterials: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(1000).optional(), locale: z.enum(['zh', 'en']).optional() }).optional(),
  selection: chatSelectionSchema(anchor).optional(),
  livePage: livePageSchema.optional(),
  excludeCitationIds: z.array(z.string().regex(/^[EW][1-9]\d*$/)).max(100).optional(),
  includeHistory: z.boolean().optional(),
  includeImages: z.boolean().optional(),
  includeDocument: z.boolean().optional(),
  noteContext: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
  includeLibrary: z.boolean().optional(),
  webSearch: z.boolean().optional(),
  cliUsage: z.boolean().optional(),
  mode: z.enum(['qa', 'synthesize', 'distill']).optional(),
  presentation: z.literal('scene').optional(),
  interactiveVisuals: z.boolean().optional(),
  sceneSource: z.object({ version: z.string().regex(/^[a-f\d]{1,8}-\d{1,10}$/), temporaryExcerpt: z.string().max(1_200).optional() }).optional(),
  model: z.string().trim().max(160).optional(),
  reasoningEffort: reasoningEffort.optional(),
  ephemeral: z.boolean().optional(),
  temporaryHistory: z.array(z.object({
    question: z.string().max(CHAT_EXCERPT.question), answer: z.string().max(CHAT_EXCERPT.answer), hasSelection: z.boolean().optional(),
  })).max(MAX_WIRE_EXCHANGES).refine(fitsHistoryRequest).optional(),
  replaceTurnId: uuid.optional(),
});
const collectionQuestion = researchRequest.safeExtend(questionFields.pick({
  model: true, reasoningEffort: true, cliUsage: true,
}).shape);

function resolveQuestion<T extends Question>(input: T): T {
  // Editing the note alone does not request its source text or a live tab.
  if (input.noteDraft && input.includeDocument !== true) input={...input,includeDocument:false,livePage:undefined};
  if (input.question) return input;
  if ((input.mode ?? 'qa') === 'qa' && !input.noteDraft && !input.generateImage &&
      hasChatContent('', sentSelection(input))) return input;
  throw new HttpError(400, '请输入问题或附带内容');
}

async function readParserResponse(response: Response) {
  const tooLarge = () => new HttpError(502, '外部解析服务返回的正文过大，请缩小解析范围');
  if (Number(response.headers.get('content-length')) > MAX_PARSER_RESPONSE_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_PARSER_RESPONSE_BYTES) throw tooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
const askRequest = questionFields.extend({
  generateImage:z.literal(true).optional(),
  noteDraft: z.strictObject({
    mode: z.enum(['append','replace','selection']),
    revision: z.int().nonnegative(),
    pages: z.array(livePageSchema.extend({ text: z.string().max(120_000).refine(text => !!text.trim()) })).min(1).max(3).optional(),
  }).optional(),
  contextHash: z.string().regex(/^[a-f0-9]{64}$/).optional() });
const temporaryAskRequest = askRequest.extend({
  temporaryImages: z.array(z.string().max(8 * 1024 * 1024)).max(MAX_CHAT_IMAGES).optional(),
});

// A new selection leaves prior answers out of the initial prompt. Comparisons
// in temporary chats can still use the text supplied by this request alone.
function temporaryReader(input: Question): AgentTools['readConversation'] {
  const prior = input.temporaryHistory;
  if (!input.ephemeral || !prior?.length || conversationAccess(input) !== 'session' || selectionOnly(input)) return;
  return (turnsBack, offset) => {
    const turn = prior.at(-turnsBack);
    if (turn) return conversationPage({ ...turn, citations: [] }, offset);
  };
}

function restoreTurnSelection<T extends Question>(input: T, reading: Reading): T {
  if (!input.replaceTurnId || input.selection || input.ephemeral) return input;
  const turns = reading.turns.filter(turn => turn.sessionId === input.sessionId);
  const turn = turns.find(t => t.id === input.replaceTurnId);
  if (!turn) return input;
  if (turn.selection === null) return input;
  if (turn.selection) return { ...input, selection: turn.selection };
  // Only the first turn in an older conversation cannot have inherited selection citations.
  const legacy = turns[0] === turn ? turn.citations.filter(c => c.kind === 'selection' && c.anchor) : [];
  if (legacy.length === 1) return { ...input, selection: legacy[0]!.anchor };
  if (['请解读这张图片的内容。', 'Explain this image.'].includes(turn.question)) {
    throw new HttpError(409, '这条旧问答没有保存原图，请重新附图提问');
  }
  return input;
}

function readingQuestion<T extends Question>(parsed: T, reading: Reading): T {
  const input = resolveQuestion(restoreTurnSelection(parsed, reading));
  if (reading.source.kind === 'web' && !readingNoteFocus(reading, input) &&
      !matchesSelectionPage(sentSelection(input), input.livePage?.text.trim() ? input.livePage.url : reading.source.url, reading.source.url)) {
    // The reader navigated away. Do not give tools access to a different
    // chapter or silently fall back to the saved homepage.
    return { ...input, livePage: undefined, includeDocument: false };
  }
  return input;
}
const ask = questionFields.extend({ contextHash: z.string().regex(/^[a-f0-9]{64}$/) }).transform(resolveQuestion);
const noteName = z.string().refine(validNoteName);
const note = z.object({
  body: z.string().max(MAX_NOTE_CHARS), baseRevision: z.number().int().nonnegative(), client: uuid.optional(),
  rename: z.strictObject({ from: noteName, to: noteName }).optional(),
});
const noteAccess = z.strictObject({action:z.enum(['status','start','renew','finish']),client:uuid});
const drawingEdit = z.object({
  id: uuid, upsert: z.array(drawing).max(10_000), remove: z.array(uuid).max(10_000), legacy: z.array(drawing).max(10_000).optional(),
});
const publishNote = z.object({ revision: z.number().int().positive() });
const aiProtocol = z.enum(AI_PROTOCOLS);
const modelReasoning = z.object({
  reasoningEfforts: z.array(reasoningEffort).max(REASONING_EFFORTS.length).optional(),
  compatibleReasoning: z.boolean().optional(),
});
const modelOptionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  label: z.string().max(160).optional(),
  capabilities: modelReasoning.extend({
    reasoning: z.boolean().optional(),
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    tools: z.boolean().optional(),
    text: z.boolean().optional(),
    contextWindow: z.number().int().positive().optional(),
  }).optional(),
});
const settingsPatch = z.object({
  autoSourceTitle: z.boolean().optional(),
  translator: z.enum(TRANSLATORS).optional(),
  translatorKey: z.string().trim().max(512).optional(),
  microsoftRegion: z.string().regex(/^[a-z0-9-]{0,64}$/).optional(),
  tencentId: z.string().trim().max(128).optional(),
  zoteroDirectory: z.string().trim().max(2048).optional(),
  aiProtocol: aiProtocol.optional(),
  aiBaseUrl: z.string().max(512).optional(),
  aiModel: z.string().max(160).optional(),
  aiVisionModel: z.string().max(160).optional(),
  aiFavoriteModels: z.array(modelOptionSchema).max(30).optional(),
  aiOpenCodeModels: z.array(modelOptionSchema.extend({
    protocol: z.enum(['openai', 'openai-responses', 'anthropic', 'gemini']),
  })).max(500).optional(),
  aiReasoningEffort: reasoningEffort.optional(),
  aiKey: z.string().max(512).optional(),
  aiModelContextWindow: z.number().int().positive().nullable().optional(),
  aiModelReasoning: modelReasoning.nullable().optional(),
  vault: z.string().max(2_048).optional(),
  typoraDirectory: z.string().max(2_048).optional(),
  noteDestination: z.enum(NOTE_DESTINATIONS).optional(),
  notionToken: z.string().max(512).optional(),
  notionParentId: z.string().max(160).optional(),
  notionParentType: z.enum(['page', 'database']).optional(),
  parserUrl: z.string().max(512).optional(),
  searchProvider: z.enum(['auto', 'tavily', 'brave']).optional(),
  searchApiKey: z.string().max(512).optional(),
  interactiveVisuals: z.boolean().optional(),
});
const modelListBody = z.object({
  aiProtocol: aiProtocol.default('openai'),
  aiBaseUrl: z.string().max(512).optional(),
  aiKey: z.string().max(512).optional(),
});
const ocrBody = z.object({
  asset: z.string().regex(ASSET_NAME),
  kind: z.enum(['formula', 'table', 'text']).default('formula'),
});
const card = z.object({
  text: z.string().trim().min(1).max(MAX_REPLY_CHARS),
  provenance: z.object({
    turnIds: z.array(uuid).min(1).max(MAX_CARD_TURNS),
    questions: z.array(z.string().max(4_000)).max(MAX_CARD_TURNS).optional(),
    revisionKeys: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(MAX_CARD_TURNS).optional(),
    citations: z.array(z.object({
      id: z.string().regex(/^[EW][1-9]\d*$/), versionId: uuid,
      kind: z.enum(['selection', 'document', 'annotation', 'insight', 'web']),
      text: z.string().min(1).max(120_000), anchor: anchor.optional(),
      url: z.string().max(2_048).optional(),
      title: z.string().max(400).optional(),
    })).max(100),
  }),
});
const readingMaterial = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('selection'), anchor }),
  z.object({ kind: z.literal('annotation'), annotationId: uuid }),
  z.object({ kind: z.literal('answer'), turnId: uuid, createdAt: z.string().max(64).optional(), excerpt: z.string().min(1).max(MAX_REPLY_CHARS).optional() }),
  z.object({ kind: z.literal('thought'), text: z.string().max(8_000).refine(text => Boolean(text.trim())) }),
]);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

export interface HubOptions {
  credentials?: Credentials;
  openOAuth?: OpenOAuth;
  cloudFetch?: typeof fetch;
  preview?: boolean;
  token: string;
  settingsToken?: string;
  confirmExtension?: (code: string, signal: AbortSignal) => Promise<boolean>;
  dataDir: string;
  vault?: string;
  answer?: Answer;
  ocr?: OcrFormula;
  workbenchDir?: string;
  notion?: NotionConfig;
  parserUrl?: string;
  parserFetch?: typeof fetch;
  aiFetch?: typeof fetch;
  readQuota?: typeof readCodexQuota;
  env?: NodeJS.ProcessEnv;
}

const sse = (value: AnswerEvent | SynthesizeEvent) => `data: ${JSON.stringify(value)}\n\n`;
const eventType = 'text/event-stream; charset=utf-8';
const STREAM_IDLE_MS = 5 * 60_000;

export function createHub(options: HubOptions) {
  const hub = new URL(options.preview ? PREVIEW_HUB_URL : HUB_URL);
  const allowedOrigin = (origin?: string) => !origin || origin === hub.origin || extensionOrigin.test(origin);
  const app = Fastify({ bodyLimit: 30 * 1024 * 1024 });
  const runtime = createRuntimeConfig(options);
  const embed = localEmbeddings(options.env ?? {});
  const pdfVectors = embed && new PdfVectorCache();
  const cliUsage = createUsageReader(options.readQuota ?? readCodexQuota);
  const store = openStore(options.dataDir, runtime.autoTitle, runtime.zoteroDirectory);
  const translate = createSelectionTranslator(options.aiFetch);
  const token = Buffer.from(`Bearer ${options.token}`);
  const running = new Set<string>();
  const parsing = new Set<string>();
  const notionExports = new Set<string>();
  const recordingTitles = new Set<string>();
  const cloud = createCloud(store,options,id=>hasActiveAiTask(id) || parsing.has(id) || notionExports.has(id));
  const workbenchDir = options.workbenchDir ? resolve(options.workbenchDir) : undefined;

  function aiContext(reading: Reading, input: Question, document?: SourceSnapshot, hasImage?: (name: string) => boolean) {
    if (input.sessionId) store.requireChatSession(reading.source.id, input.sessionId);
    const pdf = input.organizer?.wholePdf && reading.source.kind === 'pdf' ? store.pdfIndex(reading.source.versionId) : undefined;
    if (input.organizer?.wholePdf && (!input.organizer.readingNote || input.mode !== 'synthesize'
      || !pdf?.textPages || pdf.indexedPages !== pdf.totalPages)) {
      throw new HttpError(409, '整份整理需要等待 PDF 索引完成，且至少有一页可检索文字');
    }
    const draft = input.noteDraft;
    const note = reading.note ?? '';
    const reserve = draft?.mode === 'replace' ? note.length : draft?.mode === 'append' ? Math.min(2500, note.length) : 0;
    function budget(images: number) {
      const capacity = materialBudget(runtime.contextWindow(input.model, images > 0), input.question, images);
      if (draft?.mode === 'replace' && reserve > capacity)
        throw new HttpError(400, '笔记较长，请选中要修改的部分再发送');
      return pdf ? pdfNoteBudget(capacity, input.organizer?.locale === 'en') : capacity;
    }
    function plan(maxChars: number) {
      if (input.mode === 'synthesize' && input.organizer && !input.organizer.readingNote) {
        return { ...organizerContext(store, reading, input, maxChars), maxChars };
      }
      const context = input.mode === 'synthesize' && input.organizer?.readingNote
        ? readingNoteContext(store, reading, input, maxChars, !isCliProtocol(runtime.protocol) || runtime.protocol === 'codex-cli')
        : prepareContext(store, reading, input, Math.max(0, maxChars - reserve), undefined, document, hasImage);
      return { context, maxChars, materials: undefined };
    }
    const images = imageCount(input);
    let result = plan(budget(images));
    // History and organizer materials can supply implicit images. Only rebuild
    // when that changes the available capacity and the current plan won't fit.
    if (result.context.imageAssets.length > images) {
      const reduced = budget(result.context.imageAssets.length);
      const { citations, history, previousNote, earlierExcerpts } = result.context;
      const used = reserve + (previousNote?.length ?? 0) + citations.reduce((n, c) => n + citationChars(c), 0)
        + [...history,...(earlierExcerpts ?? [])].reduce((n, h) => n + EXCHANGE_OVERHEAD + h.question.length + h.answer.length, 0);
      if (reduced < result.maxChars && (used > reduced || pdf)) result = plan(reduced);
    }
    const { context, materials, maxChars } = result;
    if (draft && draft.mode !== 'selection') context.previousNote = draft.mode === 'replace' ? note : note.slice(-Math.min(2500, maxChars));
    const { key, ...delivery } = runtime.delivery;
    const livePageKey = !readingNoteFocus(reading,input) && input.includeDocument !== false && reading.source.kind === 'web' && input.livePage?.text.trim() ? hash(sourceUrl(input.livePage.url)) : undefined;
    return { materials, maxChars, pdf, context: {
      ...context, delivery: { ...delivery, key: hash(key), livePageKey },
      hash: hash(JSON.stringify([context.hash, runtime.modelScope, input.model, input.reasoningEffort, pdf?.digest])),
    } };
  }

  app.addHook('onClose', async () => {
    pdfVectors?.clear();
    await embed?.close();
    await cloud.close();
    store.db.close();
  });
  app.addHook('onRequest', async (request, reply) => {
    const { origin, host } = request.headers;
    if (host !== hub.host || !allowedOrigin(origin)) {
      return reply.code(403).send({ message: '该请求来源无权访问本地服务' });
    }
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
  });
  app.register(cors, {
    origin: (origin, cb) => cb(null, allowedOrigin(origin)),
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type'],
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof MissingChaptersError)
      return reply.code(error.status).send({ message: error.message, missingChapters: error.missingChapters });
    if (error instanceof HttpError) return reply.code(error.status).send({ message: error.message });
    if (error instanceof z.ZodError) return reply.code(400).send({ message: `请求数据无效（${error.issues[0]?.path.join('.') || 'body'}）` });
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: '无法读取请求' });
    }
    request.log.error({ err: error });
    return reply.code(500).send({ message: '本地服务无法完成请求' });
  });

  function sendWorkbenchFile(reply: FastifyReply, relPath: string) {
    if (!workbenchDir) return reply.code(404).type('text/plain; charset=utf-8').send('Pellucid 本地工作台尚未构建');
    const target = resolve(workbenchDir, relPath);
    const rel = relative(workbenchDir, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(target) || !statSync(target).isFile()) {
      return reply.code(404).type('text/plain; charset=utf-8').send('Not Found');
    }
    return reply.type(MIME[extname(target)] || 'application/octet-stream').send(readFileSync(target));
  }

  const webTools: Pick<AgentTools, 'searchWeb' | 'fetchWebpage'> = {
    searchWeb: (q, sig) => searchWeb(q, runtime.webSearchConfig, sig),
    fetchWebpage: async (rawUrl, signal) => {
      const fetched = await fetchWebSource(rawUrl, options.aiFetch, signal);
      if (fetched.kind === 'pdf') return null;
      return {
        title: fetched.title,
        url: fetched.url,
        excerpt: trimToSentenceEnd(fetched.markdown, 2_400),
      };
    },
  };

  function hasActiveAiTask(sourceId: string) {
    return running.has(sourceId) || running.has(`${sourceId}:reading-note`) || running.has(`${sourceId}:note-excerpt`) || running.has(sourceId+':note-ai');
  }

  function requestAbortSignal(reply: FastifyReply, timeoutMs?: number) {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    reply.raw.once('close', onClose);
    const signal = timeoutMs ? AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]) : controller.signal;
    return { signal, cleanup: () => reply.raw.off('close', onClose) };
  }

  app.get('/', (_request, reply) => {
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
    return sendWorkbenchFile(reply, 'index.html');
  });
  // Only the bundled extension may request a connection. The desktop user
  // authorizes this exact live request, never a future request with the same code.
  let pairing = false;
  app.post('/extension-pair', { bodyLimit: 128 }, async (request, reply) => {
    if (request.headers.origin !== 'chrome-extension://' + EXTENSION_ID) throw new HttpError(403, '请使用随安装包提供的扩展');
    if (!options.confirmExtension) throw new HttpError(409, '请使用桌面端启动本地核心，或手动配对');
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).strict().parse(request.body);
    if (pairing) throw new HttpError(409, '已有待确认的连接');
    const { signal, cleanup } = requestAbortSignal(reply, 60_000);
    pairing = true;
    try {
      const approved = await options.confirmExtension(code, signal);
      if (signal.aborted || !approved) throw new HttpError(403, signal.aborted ? '连接请求已过期' : '桌面端未授权连接');
      return { token: options.token };
    } finally {
      pairing = false;
      cleanup();
    }
  });
  app.get('/health', (request, reply) => {
    const { nonce } = z.object({ nonce: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.query);
    const proof = createHmac('sha256', options.token).update(`pellucid-hub:${nonce}`).digest('hex');
    if (options.settingsToken) {
      reply.header('X-Pellucid-Settings-Proof', createHmac('sha256', options.settingsToken).update(`pellucid-settings:${nonce}`).digest('hex'));
    }
    return reply.header('X-Pellucid-Proof', proof).code(204).send();
  });
  app.get('/assets/:file', (request, reply) => {
    const { file } = z.object({ file: z.string().regex(/^[a-zA-Z0-9._-]+$/) }).parse(request.params);
    if (file === '.' || file === '..') return reply.code(404).type('text/plain; charset=utf-8').send('Not Found');
    if (file === 'reading-lab.html') reply.header('Content-Security-Policy', "sandbox allow-scripts; frame-ancestors 'self'");
    return sendWorkbenchFile(reply, join('assets', file));
  });

  async function* renderImage(prompt:string, model:string|undefined, signal:AbortSignal, usage?:Question['cliUsage']) {
    if (!runtime.answer || runtime.protocol!=='codex-cli') throw new HttpError(400,'请先连接支持生成图片的 Codex CLI');
    const session=await openCodex(model || runtime.configuredModel,signal,undefined,undefined,usage,true);
    if (!session) throw new HttpError(400,'Codex 生图不可用');
    try {
      let image='';
      for await (const part of session.run('Generate one PNG image with the image generation tool. Prompt: '+JSON.stringify(prompt))) {
        if (part.kind==='text') image=part.text;
        if (part.kind==='usage') yield part;
      }
      signal.throwIfAborted();
      if (!image) throw new HttpError(502,'Codex 没有返回图片');
      yield {kind:'text' as const,text:store.saveAsset(image)};
    } finally { session.close(); }
  }

  function streamAI(
    reply: FastifyReply, sourceId: string,
    run: (signal: AbortSignal) => AsyncIterable<AnswerChunk>,
    finish: (full: string, thinking: string, extraCitations: Citation[], durationMs: number) => AnswerEvent | SynthesizeEvent | Promise<AnswerEvent>,
    emitThinking = true, emitText = true,
  ) {
    if (running.has(sourceId)) throw new HttpError(409, '此来源还有 AI 任务正在进行');
    running.add(sourceId);
    const startedAt = performance.now();
    const scope = runtime.modelScope;
    const sampleId = isCliProtocol(runtime.protocol) && (reply.request.body as Question | undefined)?.cliUsage === true
      ? randomUUID() : undefined;
    const connection = new AbortController();
    const idle = new AbortController();
    const signal = AbortSignal.any([connection.signal, idle.signal]);
    const disconnect = () => connection.abort();
    reply.raw.once('close', disconnect);

    async function* chunks() {
      const expire = () => idle.abort();
      let timer = setTimeout(expire, STREAM_IDLE_MS);
      let full = '';
      let thinking = '';
      const extraCitations: Citation[] = [];
      const seenCiteIds = new Set<string>();
      try {
        for await (const rawChunk of run(signal)) {
          signal.throwIfAborted();
          clearTimeout(timer);
          timer = setTimeout(expire, STREAM_IDLE_MS);
          if (typeof rawChunk !== 'string' && rawChunk.kind === 'usage') {
            if (sampleId) runtime.observeWindow(scope, (reply.request.body as Question).model, rawChunk.usage.context?.limit);
            const usage = sampleId ? cliUsage.record(sampleId, scope, rawChunk.usage) : rawChunk.usage;
            yield sse({ type: 'usage', usage });
            continue;
          }
          if (typeof rawChunk !== 'string' && rawChunk.kind === 'status') {
            if (rawChunk.text) yield sse({ type: 'status', text: rawChunk.text });
            continue;
          }
          if (typeof rawChunk !== 'string' && rawChunk.kind === 'citation') {
            if (!seenCiteIds.has(rawChunk.citation.id)) {
              seenCiteIds.add(rawChunk.citation.id);
              extraCitations.push(rawChunk.citation);
            }
            continue;
          }
          const kind = typeof rawChunk === 'string' ? 'text' : rawChunk.kind;
          const piece = typeof rawChunk === 'string' ? rawChunk : rawChunk.text;
          if (!piece) continue;
          if (kind === 'thinking') {
            if (!emitThinking) continue;
            if (thinking.length + piece.length > MAX_REPLY_CHARS) throw new HttpError(502, '本次推理已达到长度上限，可以降低思考强度后重试');
            thinking += piece;
            yield sse({ type: 'thinking', text: piece });
            continue;
          }
          if (full.length + piece.length > MAX_REPLY_CHARS) throw new HttpError(502, '本次回复已达到长度上限，可以分章节提问');
          full += piece;
          if (emitText) yield sse({ type: 'delta', text: piece });
        }
        signal.throwIfAborted();
        if (!full.trim()) throw new HttpError(502, '模型没有返回文字');
        yield sse(await finish(full, thinking.trim(), extraCitations, Math.round(performance.now() - startedAt)));
      } catch (error) {
        if (!connection.signal.aborted) {
          const message = idle.signal.aborted ? '模型连续 5 分钟没有返回进展，请重试' : error instanceof HttpError ? error.message : '请求中断，请重试';
          yield sse({ type: 'error', message });
        }
      } finally {
        clearTimeout(timer);
        connection.abort();
        reply.raw.off('close', disconnect);
        running.delete(sourceId);
      }
    }
    return reply.type(eventType).send(Readable.from(chunks()));
  }

  app.register(async api => {
    api.addHook('onRequest', async (request, reply) => {
      const received = Buffer.from(request.headers.authorization ?? '');
      if (received.length !== token.length || !timingSafeEqual(received, token)) {
        return reply.code(401).send({ message: '请检查 Pellucid 配对令牌' });
      }
    });
    const requireSettingsToken = (header: string | string[] | undefined) => {
      const expected = Buffer.from(options.settingsToken ?? '');
      const provided = Buffer.from(typeof header === 'string' ? header : '');
      if (!expected.length || provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
        throw new HttpError(403, '请在已连接的 Pellucid 桌面应用中执行此设置操作');
      }
    };
    api.post('/storage/attachments', {bodyLimit:384*1024}, (request,reply) => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      reply.header('Cache-Control','no-store');
      const input=z.strictObject({
        action:z.enum(['inspect','maintain','clean']),
        protected:z.array(z.string().regex(ASSET_NAME)).max(4096),
        stamp:z.string().regex(/^[a-f0-9]{64}$/).optional(),
      }).refine(value=>(value.action==='clean')===!!value.stamp).parse(request.body);
      if (input.action!=='inspect' && (running.size || parsing.size || notionExports.size || cloud.status().syncing)) {
        return reply.code(409).send({message:'请等待当前任务完成',attachmentBusy:true});
      }
      try { return store.sweepAttachments(input); }
      catch (error) {
        if (error instanceof Error && error.cause==='attachmentIncomplete') {
          return reply.code(409).send({message:'归档不完整，无法安全清理图片',attachmentIncomplete:true});
        }
        throw error;
      }
    });
    api.get('/zotero', async request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      if (!runtime.zoteroDirectory) throw new HttpError(400, '请先连接 Zotero 数据目录');
      const root = runtime.zoteroDirectory;
      const catalog = await readZotero(root, store.localPdfActivity());
      if (root === runtime.zoteroDirectory) store.matchZoteroCatalog(catalog);
      return catalog;
    });
    api.get('/status', () => ({...runtime.status(),...(cloud.configured && {cloudConfigured:true})}));
    api.get('/cloud/compare', request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      return cloud.compare(z.object({key:z.string().max(60)}).parse(request.query).key);
    });
    api.get('/cloud/status', (request,reply) => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      reply.header('Cache-Control','no-store');
      const {startup}=request.query as {startup?:string};
      if (startup==='local' || startup==='login') return cloud.startupStatus(startup==='login');
      return cloud.status();
    });
    api.post('/cloud/profile',{bodyLimit:profileBodyLimit},async (request,reply)=>{
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      reply.header('Cache-Control','no-store');
      try { return await cloud.profile(request.body); }
      catch (error) {
        if (error instanceof CloudOffline) return reply.code(503).send({message:'请检查网络或代理设置',profileError:503});
        if (error instanceof HttpError) return reply.code(error.status).send({message:error.message,profileError:error.status});
        if (error instanceof z.ZodError) throw error;
        throw new HttpError(502,'暂时无法访问个人资料');
      }
    });
    api.post('/cloud/action', {bodyLimit:4096}, async (request,reply) => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      reply.header('Cache-Control','no-store');
      try { return await cloud.act(request.body); }
      catch (error) {
        if (error instanceof SignInError) return reply.code(error.status).send({message:error.message,signInError:error.reason});
        if (error instanceof HttpError || error instanceof z.ZodError) throw error;
        throw new HttpError(502,'无法连接云端，请检查网络和服务配置');
      }
    });
    api.post('/translate', async (request, reply) => {
      const { text } = z.object({ text: z.string().trim().min(1).max(MAX_QUOTE_CHARS) }).parse(request.body);
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      reply.raw.once('close', disconnect);
      try {
        const config = runtime.translation;
        const timeout = AbortSignal.timeout(isWebTranslator(config.provider) ? 25_000 : 20_000);
        return await translate(text, AbortSignal.any([controller.signal, timeout]), config);
      } finally { reply.raw.off('close', disconnect); }
    });
    api.get('/settings', request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      return { settings: runtime.view() };
    });
    api.put('/settings', request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const previous = runtime.zoteroDirectory;
      const result = runtime.update(settingsPatch.parse(request.body));
      if (previous !== runtime.zoteroDirectory) store.configureZotero(runtime.zoteroDirectory);
      return result;
    });
    api.post('/models/list', async (request, reply) => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const body = modelListBody.parse(request.body ?? {});
      const apiKey = body.aiKey?.trim() || runtime.resolveKeyForEndpoint(body.aiBaseUrl);
      const { signal, cleanup } = requestAbortSignal(reply, 15_000);
      try {
        const plan = !isCliProtocol(body.aiProtocol) && openCodePlan(body.aiBaseUrl);
        if (plan) {
          const openCode = await fetchOpenCodeCatalog(apiKey, signal, options.aiFetch);
          return { models: openCode[plan], openCode };
        }
        const models = await listAvailableModels(
          { protocol: body.aiProtocol, baseUrl: body.aiBaseUrl, apiKey },
          signal,
          options.aiFetch,
        );
        return { models };
      } finally { cleanup(); }
    });
    api.get('/ai/cli-usage', async (request,reply) => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const {protocol, sampleId} = z.object({protocol:z.enum(AI_PROTOCOLS), sampleId:uuid.optional()}).parse(request.query);
      if (!runtime.answer || !isCliProtocol(protocol) || protocol !== runtime.protocol) throw new HttpError(409,'请选择当前本机 CLI');
      reply.header('Cache-Control','no-store');
      return cliUsage.read(protocol, runtime.modelScope, sampleId);
    });
    api.get('/ai/local-scan', async request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const providers = await scanLocalAiProviders(options.aiFetch);
      return { providers };
    });
    api.post('/ocr/formula', async (request, reply) => {
      const ocr = runtime.ocr;
      if (!ocr) throw new HttpError(503, '请先在设置中配置支持视觉输入的模型');
      const { asset, kind } = ocrBody.parse(request.body);
      const image = store.readAssetDataUrl(asset);
      if (!image) throw new HttpError(404, '找不到该截图资源');
      const { signal, cleanup } = requestAbortSignal(reply, 60_000);
      try {
        const text = await ocr(image, kind, signal);
        return { text: normalizeMathDelimiters(text) };
      } finally { cleanup(); }
    });
    api.get('/catalog', (request,reply): CatalogResult => {
      reply.header('Cache-Control','no-store');
      const {q,revision:known,...filter} = z.object({
        q:z.string().max(200).default(''),revision:z.string().max(100).optional(),
        type:z.enum(['sources','notes']).optional(),scope:z.enum(['pinned','unfiled']).optional(),
        collection:z.string().trim().min(1).max(collectionPathLimit).optional(),
      }).parse(request.query);
      const revision = store.library.revision();
      const hits = store.searchAll(q,filter);
      if (known===revision) return {revision,hits};
      const nodes=store.library.nodes();
      return {revision,hits,snapshot:{
        sources:store.listSources(undefined,undefined,true),collections:nodes.map(n=>n.path),
        collectionIds:Object.fromEntries(nodes.map(n=>[n.path,n.id])),
        trash:store.listTrash(), trashSummary:store.trashSummary(),
      }};
    });
    api.get('/sources', request => {
      const { q, kind, full } = z.object({ q: z.string().max(200).optional(), kind: z.string().max(20).optional(), full: z.literal('1').optional() }).parse(request.query);
      return { sources: store.listSources(q, kind, full === '1'), ...(full && !q ? { collections: store.library.collections() } : {}) };
    });
    const collectionName = z.string().trim().min(1).max(collectionPathLimit).refine(validPath);
    const locations = z.array(collectionName).max(membershipLimit)
      .refine(paths=>new Set(paths).size===paths.length);
    api.post('/collections', request => {
      store.library.addCollections(z.array(collectionName).max(10000).parse(request.body));
      return { ok: true };
    });
    api.put('/collections', request => {
      const { name, next, id } = z.object({ name: collectionName, next: collectionName.nullable(), id:z.string().regex(/^[a-f0-9]{32}$/).optional() }).parse(request.body);
      const error=store.library.changeCollection(name, next, id);
      if (error) throw new HttpError(409, '合集路径不可用，请刷新或更换名称');
      return { ok: true };
    });
    api.post('/collections/research',async (request,reply)=>{
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const answer=runtime.answer;
      if (!answer) throw new HttpError(503,'请先配置模型');
      const task=collectionQuestion.parse(request.body);
      const {signal,cleanup}=requestAbortSignal(reply);
      try {
        const {input,context,evidence}=await prepareResearch(store,task,materialBudget(runtime.contextWindow(task.model),task.question),signal);
        return streamAI(reply,context.sourceId,signal=>answer(input,context,signal),
          (full,_thinking,_extra,durationMs)=>({type:'done',note:bindReferences(full.trim(),evidence.citations).answer,evidence,durationMs}));
      } finally { cleanup(); }
    });
    api.get('/chat-projects', () => ({ projects: store.listChatProjects() }));
    api.put('/collections/sources', request => {
      const { ids, collection, add } = z.object({ ids: z.array(uuid).min(1), collection: collectionName, add:z.boolean().optional() }).parse(request.body);
      store.moveToCollection([...new Set(ids)], collection, add);
      return { ok: true };
    });
    api.get('/trash', () => ({ sources: store.listTrash(), ...store.trashSummary() }));
    api.post('/trash/:id/restore', request => {
      const { id: sourceId } = z.object({ id: uuid }).parse(request.params);
      return { source: store.restoreSource(sourceId) };
    });
    api.delete('/trash/:id', request => {
      const { id: sourceId } = z.object({ id: uuid }).parse(request.params);
      store.purgeSource(sourceId,true);
      return { deleted: true };
    });
    api.delete('/trash', request => {
      const {stamp}=z.object({stamp:z.string().regex(/^[a-f0-9]{64}$/)}).parse(request.query);
      return { purged: store.emptyTrash(stamp) };
    });
    api.get('/search', request => {
      const { q } = z.object({ q: z.string().max(200).default('') }).parse(request.query);
      return { hits: store.searchAll(q) };
    });
    api.get('/page', request => {
      const id = store.idForUrl(z.object({ url }).parse(request.query).url);
      return { reading: id ? store.reading(id) : null };
    });
    api.get('/annotations', request => {
      const id = store.idForUrl(z.object({ url }).parse(request.query).url);
      return { sourceId: id ?? null, annotations: id ? store.annotations(id) : [] };
    });
    api.post('/captures', request => {
      const data = capture.parse(request.body);
      return { source: store.capture(runtime.autoTitle() ? data : { ...data, title: data.url.slice(0, 400) }) };
    });
    api.post('/web/import', async (request, reply) => {
      const body = z.object({
        url: z.string().trim().min(1).max(8_192),
        mode: z.enum(['link', 'archive']).default('archive'),
        cacheImages: z.boolean().optional(),
        title: z.string().trim().max(400).optional(),
        markdown: z.string().trim().max(MAX_ARCHIVE_CHARS).optional(),
      }).parse(request.body);
      const { signal, cleanup } = requestAbortSignal(reply);
      try {
        if (body.mode === 'link') {
          let knownId: string | undefined;
          try { knownId = store.idForUrl(body.url); } catch { /* handled by web URL validation */ }
          if (knownId) return { source: store.source(knownId) };
          const meta = await fetchWebMetadata(body.url, options.aiFetch, signal);
          if (meta.kind === 'pdf') {
            return { source: store.importPdf({ title: meta.title, base64: meta.base64 }) };
          }
          return {
            source: store.capture({
              url: meta.url,
              title: body.title || (runtime.autoTitle() ? meta.title : body.url),
              markdown: WEB_LIVE_ARCHIVE,
            }),
          };
        }

        if (body.markdown && body.markdown.length >= 20) {
          const normalizedUrl = sourceUrl(body.url);
          let md = body.markdown;
          if (body.cacheImages) {
            md = await cacheMarkdownImages(md, normalizedUrl, dataUrl => store.saveAsset(dataUrl), options.aiFetch, 40, signal);
          }
          return {
            source: store.capture({
              url: normalizedUrl,
              title: body.title || normalizedUrl,
              markdown: md,
            }),
          };
        }

        const fetched = await fetchWebSource(body.url, options.aiFetch, signal);
        if (fetched.kind === 'pdf') {
          return { source: store.importPdf({ title: fetched.title, base64: fetched.base64 }) };
        }
        const markdown = body.cacheImages
          ? await cacheMarkdownImages(fetched.markdown, fetched.url, dataUrl => store.saveAsset(dataUrl), options.aiFetch, 40, signal)
          : fetched.markdown;
        return { source: store.capture({ url: fetched.url, title: body.title || (runtime.autoTitle() ? fetched.title : fetched.url), markdown }) };
      } finally { cleanup(); }
    });
    api.get('/web/image', async (request, reply) => {
      const { url: imgUrl, referer } = z.object({
        url: z.string().trim().min(1).max(4_096),
        referer: z.string().max(2_048).optional(),
      }).parse(request.query);
      const { signal, cleanup } = requestAbortSignal(reply);
      try {
        const { buffer, mime } = await fetchWebImage(imgUrl, referer, options.aiFetch, signal);
        return reply.header('Cache-Control', 'private, max-age=3600').type(mime).send(buffer);
      } finally { cleanup(); }
    });
    api.post('/notes', request => {
      const {title,collection,initial}=z.object({
        title:z.string().trim().min(1).max(120), collection:collectionName.optional(),
        initial:z.strictObject({collectionId,body:z.string().trim().min(1).max(MAX_NOTE_CHARS)}).optional(),
      }).parse(request.body);
      if (initial) {
        requireSettingsToken(request.headers['x-pellucid-settings-token']);
        if (!collection || !store.library.nodes().some(n=>n.id===initial.collectionId && n.path===collection))
          throw new HttpError(409,'合集已变更，请重新选择');
        if (/[a-f0-9]{64}\.(?:png|jpg|webp)/i.test(initial.body)) throw new HttpError(400,'请移除生成内容中的本机附件引用');
      }
      const source=store.createNote(title,collection,initial?.body);
      return { source, reading:store.reading(source.id) };
    });
    // No source, archive, saved turns, or local tools are created for side-panel chats.
    api.post('/temporary/ask', (request, reply) => {
      const answer = runtime.answer;
      if (!answer) throw new HttpError(503, '请先在设置中配置模型');
      const parsed = temporaryAskRequest.parse(request.body);
      if (parsed.noteDraft?.pages) throw new HttpError(400, '临时网页不支持补入笔记章节');
      // A temporary page cannot name a file on disk. Only bytes explicitly
      // supplied with this request are eligible and they never enter the store.
      const supplied = new Map((parsed.temporaryImages ?? []).map(data => [decodeImageAsset(data).name, data]));
      const livePage = parsed.livePage?.text.trim() && parsed.includeDocument !== false &&
        matchesSelectionPage(sentSelection(parsed), parsed.livePage.url) ? parsed.livePage : undefined;
      const input = resolveQuestion<Question>({
        id: parsed.id, question: parsed.question, model: parsed.model, reasoningEffort: parsed.reasoningEffort, mode: 'qa', ephemeral: true,
        includeDocument: !!livePage, livePage, includeLibrary: false, includeNotes: false,
        includeImages: parsed.includeImages, excludeCitationIds: parsed.excludeCitationIds,
        includeHistory: parsed.excludeCitationIds?.length ? false : parsed.includeHistory,
        temporaryHistory: parsed.temporaryHistory, interactiveVisuals: parsed.interactiveVisuals,
        webSearch: parsed.excludeCitationIds?.length ? false : parsed.webSearch,
        selection: parsed.selection, attachmentLocale: parsed.attachmentLocale,
      });
      const source = { id: randomUUID(), kind: 'web' as const, title: livePage?.title || 'Temporary chat',
        url: livePage?.url || 'about:blank', versionId: randomUUID() };
      const { context } = aiContext({ source, annotations: [], insights: [], turns: [], note: null, noteRevision: 0 }, input, undefined, name => supplied.has(name));
      const web = !!context.toolScope?.web;
      context.toolScope = { web, document: false, library: false, notes: false };
      const readConversation = temporaryReader(input);
      const tools: AgentTools | undefined = web || readConversation ? {
        ...webTools, readConversation, searchDocument: async () => [], readPageRange: async () => [], searchLibrary: async () => [],
        getNotesAndAnnotations: async () => ({ annotations: [], note: '', insightCount: 0 }),
      } : undefined;
      return streamAI(reply, 'temporary:' + input.id, signal => answer(input, context, signal, context.imageAssets.map(name => supplied.get(name)!), tools), (full, thinking, extra, durationMs) => ({
        type: 'done', turn: { id: input.id, durationMs, question: input.question,
          createdAt: new Date().toISOString(), selection: sentSelection(input) ?? null, thinking: thinking || undefined,
          ...bindReferences(normalizeMathDelimiters(full), [...context.citations, ...extra]) },
      }));
    });
    api.post('/local/welcome', request => {
      const input = z.object({ english: z.boolean(), firstRun: z.boolean() }).parse(request.body);
      return { source: store.openWelcome(input.english, input.firstRun) };
    });
    api.post('/local/markdown', request => {
      const input = localMarkdown.parse(request.body);
      if (input.path) requireSettingsToken(request.headers['x-pellucid-settings-token']);
      return { source: store.importMarkdown(input) };
    });
    api.post('/local/pdf', request => {
      const input = localPdf.parse(request.body);
      if (input.path) requireSettingsToken(request.headers['x-pellucid-settings-token']);
      return { source: store.importPdf(input) };
    });
    api.post('/assets', request => {
      const { dataUrl } = z.object({ dataUrl: z.string().min(1).max(8 * 1024 * 1024) }).parse(request.body);
      return { asset: store.saveAsset(dataUrl) };
    });
    api.get('/assets/:name', (request, reply) => {
      const { name } = z.object({ name: z.string().regex(/^[a-f0-9]{64}\.(png|jpg|webp)$/) }).parse(request.params);
      const { buffer, mime } = store.readAsset(name);
      return reply.type(mime).send(buffer);
    });

    api.register((api, _options, done) => {
      const id = (request: { params: unknown }) => z.object({ id: uuid }).parse(request.params).id;
      api.get('/', request => ({ reading: store.reading(id(request)) }));
      api.get('/organizer/basis', request => readingNoteBasis(store, store.reading(id(request))));
      api.get('/organizer', request => readOrganizer(store, id(request)));
      api.put('/organizer/preferences', request => {
        const sourceId = id(request);
        const reading = store.reading(sourceId);
        const { autoPrepare, excluded } = z.object({
          autoPrepare: z.boolean().optional(), excluded: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(1000).optional(),
        }).parse(request.body);
        if (autoPrepare !== undefined) store.db.prepare(`INSERT INTO source_note_preferences (source_id, auto_prepare) VALUES (?, ?)
          ON CONFLICT(source_id) DO UPDATE SET auto_prepare = excluded.auto_prepare`).run(sourceId, autoPrepare ? 1 : 0);
        if (excluded) store.db.prepare(`INSERT INTO reading_organizers (source_id, excluded) VALUES (?, ?)
          ON CONFLICT(source_id) DO UPDATE SET excluded = excluded.excluded`).run(sourceId, JSON.stringify(excluded));
        return readingNoteBasis(store, reading);
      });
      api.put('/organizer/purpose', request => {
        const sourceId = id(request);
        store.source(sourceId);
        const { purpose } = z.object({ purpose: z.string().max(1_000) }).parse(request.body);
        store.db.prepare(`INSERT INTO reading_organizers (source_id, purpose) VALUES (?, ?)
          ON CONFLICT(source_id) DO UPDATE SET purpose = excluded.purpose`).run(sourceId, purpose);
        return { purpose };
      });
      api.post('/organizer/materials', request => addReadingMaterial(store, store.reading(id(request)), readingMaterial.parse(request.body)));
      api.delete('/organizer/materials/:materialId', request => {
        const sourceId = id(request);
        store.source(sourceId);
        const { materialId } = z.object({ materialId: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.params);
        store.db.prepare('DELETE FROM reading_materials WHERE source_id = ? AND id = ?').run(sourceId, materialId);
        return readOrganizer(store, sourceId);
      });
      api.post('/organizer/undo', request => {
        const key=id(request), {revision}=publishNote.parse(request.body);
        return cloud.notes.change(key,()=>({note:store.undoReadingUpdate(key,revision)}));
      });
      api.post('/organizer/apply', request => {
        const { proposalId, selected, diagrams } = z.object({ proposalId: uuid, selected: z.array(z.string().max(2000)).max(200).optional(), diagrams: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}\.png$/)).optional() }).parse(request.body);
        const key=id(request);
        return cloud.notes.change(key,()=>({note:store.applyReadingProposal(key,proposalId,selected,diagrams)}));
      });
      api.delete('/organizer/proposal/:proposalId', request => {
        const sourceId = id(request);
        store.source(sourceId);
        const { proposalId } = z.object({ proposalId: uuid }).parse(request.params);
        store.db.prepare("UPDATE reading_organizers SET proposal = NULL WHERE source_id = ? AND json_extract(proposal, '$.id') = ?").run(sourceId, proposalId);
        return readOrganizer(store, sourceId);
      });
      api.put('/', request => {
        const patch = z.object({
          title: z.string().trim().min(1).max(400).optional(),
          noteTitle: z.string().trim().min(1).max(400).regex(/^[^\r\n]+$/).optional(),
          url: url.optional(),
          pinned: z.boolean().optional(),
          collection: z.union([z.literal(''),collectionName]).optional(),
          memberships: z.object({before:locations,after:locations}).optional(),
        }).refine(p=>!p.memberships || p.collection===undefined).parse(request.body);
        const key=id(request);
        const save=()=>({source:store.updateSource(key,patch)});
        return patch.noteTitle || (patch.title && store.source(key).url.startsWith('local://note/'))
          ? cloud.notes.change(key,save) : save();
      });
      api.get('/pdf', async (request, reply) => {
        const sourceId = id(request);
        await cloud.ensurePdf(sourceId);
        const bytes = store.readPdfBinary(sourceId);
        const digest = hash(bytes);
        return reply.header('X-Pellucid-Pdf-Hash', digest)
          .header('X-Pellucid-Pdf-Page', String(store.library.progress(sourceId, digest))).type('application/pdf').send(bytes);
      });
      api.put('/progress', request => {
        const current = store.source(id(request));
        if (current.kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
        const { page, digest } = z.object({ page: z.number().int().positive().max(1000000), digest: z.string().regex(/^[0-9a-f]{64}$/) }).parse(request.body);
        store.library.saveProgress(current.id, page, digest);
        return { ok: true };
      });
      api.get('/pdf-index', request => {
        const source = store.source(id(request));
        if (source.kind !== 'pdf') throw new HttpError(400, '此资料不是 PDF');
        return store.pdfIndex(source.versionId);
      });
      api.put('/pdf-index', request => {
        const input = pdfIndexBatch.parse(request.body);
        const sourceId = id(request);
        const index = store.pdfIndex(store.source(sourceId).versionId);
        if (input.digest !== index.digest && hash(store.readPdfBinary(sourceId)) !== input.digest) {
          throw new HttpError(409, 'PDF 文件已变更，请重新打开资料');
        }
        return store.savePdfPages(sourceId, input);
      });
      api.put('/pdf-title', request => {
        const { title, automatic } = z.object({ title: z.string().trim().max(400), automatic: z.boolean() }).parse(request.body);
        return store.recordPdfTitle(id(request), title, automatic);
      });
      api.get('/pdf-drawings', request => ({ drawings: store.pdfDrawings(id(request)) }));
      api.put('/pdf-drawings', request => {
        const sourceId = id(request);
        return { drawings: store.editPdfDrawings(sourceId, drawingEdit.parse(request.body)), annotations: store.annotations(sourceId) };
      });
      function checkCanTrash(sourceId:string) {
        if (hasActiveAiTask(sourceId)) throw new HttpError(409, '请等待当前 AI 生成完成');
        if (notionExports.has(sourceId)) throw new HttpError(409, '请等待 Notion 同步完成');
        if (parsing.has(sourceId)) throw new HttpError(409, '请等待 PDF 深度解析完成');
      }
      api.post('/note/copy', request=>{
        const sourceId=id(request);
        const {revision,trash,title}=z.strictObject({revision:z.int().positive(),trash:z.boolean(),title:z.string().trim().min(1).max(400).regex(/^[^\r\n]+$/).optional()}).parse(request.body);
        const copy=()=>{
          if (trash) checkCanTrash(sourceId);
          const source=store.copyReadingNote(sourceId,revision,trash,title);
          return {source,reading:store.reading(source.id)};
        };
        return trash ? cloud.notes.change(sourceId,copy) : copy();
      });
      api.get('/note/links', request=>({ids:store.noteLinks(id(request))}));
      api.post('/note/reference', request=>{
        const sourceId=id(request);
        const input=z.strictObject({noteId:uuid.optional(),revision:z.int().nonnegative(),annotationId:uuid.optional(),
          comment:z.string().max(8000).optional(),english:z.boolean().optional()}).parse(request.body);
        const append=()=>{
          const result=store.citeSource(sourceId,input);
          return input.noteId ? result : {...result,reading:store.reading(result.source.id)};
        };
        return input.noteId ? cloud.notes.change(input.noteId,append) : append();
      });
      api.delete('/', request => {
        const sourceId = id(request);
        checkCanTrash(sourceId);
        const { permanent, noteRevision } = z.object({ permanent: z.string().optional(), noteRevision:z.coerce.number().int().nonnegative().optional() }).parse(request.query);
        if (permanent === '1' || permanent === 'true') {
          store.purgeSource(sourceId);
          return { deleted: true, trashed: false };
        }
        store.trashSource(sourceId,noteRevision);
        return { deleted: true, trashed: true };
      });
      api.post('/reload', request => {
        requireSettingsToken(request.headers['x-pellucid-settings-token']);
        return { source: store.reloadLocal(id(request)) };
      });
      api.get('/archive', request => {
        const { version } = z.object({ version: uuid.optional() }).parse(request.query);
        const source = store.source(id(request));
        const versionId = version ?? source.versionId;
        const markdown = store.archive(source.id, versionId);
        const index = source.kind === 'pdf' && markdown === PDF_PENDING_ARCHIVE ? store.pdfIndex(versionId) : undefined;
        if (!index?.textPages) return { markdown };
        const preview: string[] = [];
        let size = 0;
        for (let start = 1; start <= index.indexedPages && size < MAX_ARCHIVE_CHARS; start += 24) {
          for (const row of store.pdfPages(versionId, start, start + 23)) {
            if (!row.text || size >= MAX_ARCHIVE_CHARS) continue;
            const block = `## 第 ${row.page} 页\n\n${row.text}\n\n`;
            preview.push(block.slice(0, MAX_ARCHIVE_CHARS - size));
            size += block.length;
          }
        }
        return { markdown: preview.join('').trimEnd() };
      });
      api.put('/archive', request => {
        requireSettingsToken(request.headers['x-pellucid-settings-token']);
        const { markdown, baseVersion } = z.object({
          markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS), baseVersion: uuid.optional(),
        }).parse(request.body);
        const source = store.source(id(request));
        if (source.kind === 'pdf' && (
          parsing.has(source.id) || baseVersion !== source.versionId ||
          source.parseStatus === 'parsed' || store.pdfIndex(source.versionId).indexedPages ||
          store.archive(source.id, source.versionId) !== PDF_PENDING_ARCHIVE
        )) throw new HttpError(409, 'PDF 索引已经更新或正在深度解析');
        return { source: store.updateArchive(source.id, markdown, baseVersion) };
      });
      api.post('/annotations', request => ({ annotations: store.addAnnotation(id(request), createAnnotation.parse(request.body)) }));
      api.put('/annotations/:annotationId', request => {
        const { annotationId } = z.object({ annotationId: uuid }).parse(request.params);
        const patch = z.object({ comment: z.string().max(8_000).optional(), color: color.optional() }).parse(request.body);
        return { annotations: store.updateAnnotation(id(request), annotationId, patch) };
      });
      api.delete('/annotations/:annotationId', request => {
        const { annotationId } = z.object({ annotationId: uuid }).parse(request.params);
        return { annotations: store.deleteAnnotation(id(request), annotationId) };
      });
      api.post('/insights', request => {
        const { turnId, text, createdAt } = z.object({ turnId: uuid, text: z.string().trim().min(1).max(MAX_REPLY_CHARS), createdAt: z.string().max(40).optional() }).parse(request.body);
        return { reading: store.insight(id(request), turnId, text, createdAt) };
      });
      api.post('/knowledge-cards', request => {
        const { text, provenance } = card.parse(request.body);
        return { reading: store.saveKnowledgeCard(id(request), text, provenance) };
      });
      api.get('/knowledge-cards/:cardId/evidence', request => {
        const { cardId } = z.object({ cardId: uuid }).parse(request.params);
        return store.knowledgeCardEvidence(id(request), cardId);
      });
      api.delete('/insights/:insightId', request => {
        const { insightId } = z.object({ insightId: uuid }).parse(request.params);
        return { reading: store.deleteInsight(id(request), insightId) };
      });
      api.put('/turns/:turnId/revision', request => {
        const sourceId = id(request);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前对话完成');
        const { turnId } = z.object({ turnId: uuid }).parse(request.params);
        const { index } = z.object({ index: z.number().int().nonnegative() }).parse(request.body);
        return { reading: store.selectTurnRevision(sourceId, turnId, index) };
      });
      api.delete('/turns/:turnId', request => {
        const sourceId = id(request);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前对话完成');
        const { turnId } = z.object({ turnId: uuid }).parse(request.params);
        return { reading: store.deleteTurn(sourceId, turnId) };
      });
      api.post('/chat-sessions', request => ({ sessionId: store.createChatSession(id(request)) }));
      api.put('/chat-project/title', request => {
        const { title } = z.object({ title: z.string().max(240) }).parse(request.body);
        store.renameChatProject(id(request), cleanChatTitle(title));
        return { project: store.listChatProjects(id(request))[0] };
      });
      api.put('/chat-sessions/:sessionId/title', request => {
        const { sessionId } = z.object({ sessionId: z.union([uuid, z.literal('original')]) }).parse(request.params);
        const { title } = z.object({ title: z.string().max(240) }).parse(request.body);
        store.renameChatSession(id(request), sessionId === 'original' ? undefined : sessionId, cleanChatTitle(title));
        return { project: store.listChatProjects(id(request))[0] };
      });
      api.post('/chat-title', async request => {
        const sourceId = id(request);
        const input = z.object({
          kind: z.enum(['project', 'conversation']), sessionId: uuid.optional(),
          automaticFor: uuid.optional(), deliveryKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          model: z.string().max(160).optional(),
        }).parse(request.body);
        const source = store.source(sourceId);
        const conversation = input.kind === 'conversation';
        if (input.sessionId) store.requireChatSession(sourceId, input.sessionId);
        const automatic = Boolean(input.automaticFor);
        const matchingTurns = () => store.chatTitleTurns(sourceId, conversation ? input.sessionId ?? null : undefined, automatic ? 1 : 4);
        const turns = automatic || conversation ? matchingTurns() : [];
        const first = turns[0];
        if (automatic && (first?.id !== input.automaticFor || input.deliveryKey !== hash(runtime.delivery.key)
          || !(conversation ? store.needsAutomaticChatTitle(sourceId, input.sessionId) : store.needsAutomaticProjectTitle(sourceId)))) return {};
        if (conversation && !first) throw new HttpError(400, '发送一个问题后即可概括会话标题');
        const answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先在设置中配置模型');
        const key = JSON.stringify([sourceId, input.kind, input.sessionId]);
        if (recordingTitles.has(key)) {
          if (automatic) return {};
          throw new HttpError(409, '标题正在生成，请稍后再试');
        }
        const text = conversation
          ? turns.slice(0, automatic ? 1 : 4).map(turn => chatSubject(turn).slice(0, 600)).join('\n')
          : [source.title, automatic
              ? first?.citations.filter(c => c.kind === 'document' || c.kind === 'selection').map(c => c.text).join('\n').slice(0, 2_400)
              : store.archive(sourceId, source.versionId).slice(0, 2_400),
            ].filter(Boolean).join('\n\n');
        const signal = AbortSignal.timeout(12_000);
        recordingTitles.add(key);
        try {
          let result = '';
          for await (const chunk of answer({ id: randomUUID(), question: text, model: input.model },
            { sourceId, versionId: source.versionId, hash: '', title: '', citations: [], history: [], imageAssets: [] },
            signal, undefined, undefined, input.kind)) {
            signal.throwIfAborted();
            if (typeof chunk === 'string' || chunk.kind === 'text') {
              result += typeof chunk === 'string' ? chunk : chunk.text;
              if (result.length > 360) break;
            }
          }
          const title = cleanChatTitle(result.trim().split(/\r?\n/)[0]?.replace(/^\s*(?:#{1,6}\s+|标题[:：]\s*)/, '')
            .replace(/^["“「\x60]+|["”」\x60]+$/g, '') ?? '');
          if (!title) throw new HttpError(502, '模型未返回标题');
          if (automatic) {
            store.source(sourceId);
            const currentFirst = matchingTurns()[0];
            if (!currentFirst || currentFirst.id !== first?.id || chatSubject(currentFirst) !== chatSubject(first)) return {};
            if (conversation) store.saveAutomaticChatTitle(sourceId, input.sessionId, title);
            else store.saveAutomaticProjectTitle(sourceId, title);
          }
          return { title };
        } catch (error) {
          if (automatic) return {};
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, '暂时无法生成标题');
        } finally {
          recordingTitles.delete(key);
        }
      });
      api.delete('/chat-sessions/:sessionId', request => {
        const sourceId = id(request);
        const { sessionId } = z.object({ sessionId: z.union([uuid, z.literal('original')]) }).parse(request.params);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前问答完成');
        return { reading: store.clearTurns(sourceId, sessionId === 'original' ? null : sessionId, true) };
      });
      api.delete('/turns', request => {
        const sourceId = id(request);
        const { sessionId } = z.object({ sessionId: z.union([uuid, z.literal('original')]).optional() }).parse(request.query);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前问答完成');
        return { reading: store.clearTurns(sourceId, sessionId === 'original' ? null : sessionId) };
      });
      api.post('/note/edit',{bodyLimit:512},(request,reply)=>{
        const key=id(request),command=noteAccess.parse(request.body);
        if (command.action!=='finish') store.source(key);
        reply.header('Cache-Control','no-store');
        return cloud.notes.command(key,command);
      });
      api.delete('/note', request => {
        const sourceId = id(request);
        const { revision } = publishNote.parse(request.body);
        return cloud.notes.change(sourceId,()=>{
          const basis = readingNoteBasis(store, store.reading(sourceId));
          return { note: store.deleteReadingNote(sourceId, revision, basis.basisKey!) };
        });
      });
      api.put('/note', async (request, reply) => {
        const { body, baseRevision, client, rename } = note.parse(request.body);
        const key=id(request);
        const result = await cloud.notes.change(key,()=>store.saveNote(key, body, baseRevision, rename),client);
        if (!result.saved) return reply.code(409).send({ ...result, message: '笔记已在另一个窗口更新' });
        return result;
      });
      api.post('/parse', async (request,reply) => {
        const parserUrl = runtime.parserUrl;
        if (!parserUrl) throw new HttpError(503, '请先在设置中配置外部深度解析服务（如 MinerU / Docling HTTP 接口）');
        const sourceId = id(request);
        if (parsing.has(sourceId)) throw new HttpError(409, '此 PDF 正在深度解析');
        const current = store.source(sourceId);
        if (current.kind !== 'pdf') throw new HttpError(400, '仅支持深度解析 PDF 文档');
        const pdf = store.readPdfBinary(sourceId);
        store.setParseStatus(sourceId, 'parsing');
        parsing.add(sourceId);
        const {signal,cleanup}=requestAbortSignal(reply,180_000);
        try {
          const fetcher = options.parserFetch ?? fetch;
          const res = await fetcher(parserUrl, {
            method: 'POST',
            redirect: 'error',
            signal,
            headers: {
              'Content-Type': 'application/pdf',
              'X-Filename': encodeURIComponent(`${current.title}.pdf`),
            },
            body: new Uint8Array(pdf),
          });
          if (!res.ok) {
            void res.body?.cancel().catch(()=>{});
            throw new HttpError(502, '外部解析服务返回 HTTP '+res.status);
          }
          const ctype = res.headers.get('content-type') || '';
          const json = /^application\/json(?:;|$)/i.test(ctype);
          if (!json && !/^text\/(?:markdown|plain)(?:;|$)/i.test(ctype)) {
            void res.body?.cancel().catch(() => {});
            throw new HttpError(502, '外部解析服务须返回 Markdown 文本');
          }
          const body = await readParserResponse(res);
          const raw: unknown = json ? (JSON.parse(body) as { markdown?: unknown } | null)?.markdown : body;
          if (typeof raw !== 'string') throw new HttpError(502, '外部解析服务须返回 Markdown 文本');
          const normalized = normalizeMathDelimiters(raw).trim();
          if (!normalized) throw new HttpError(502, '外部解析服务未返回有效正文');
          if (hash(store.readPdfBinary(sourceId)) !== hash(pdf)) throw new HttpError(409, 'PDF 文件已改变，请重新解析');
          return { source: store.updateArchive(sourceId, normalized, current.versionId, 'parsed') };
        } catch (error) {
          store.setParseStatus(sourceId, current.parseStatus === 'parsed' ? 'parsed' : 'failed');
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, '外部解析服务连接失败，请检查设置中的解析地址');
        } finally {
          cleanup();
          parsing.delete(sourceId);
        }
      });
      api.post('/export', request => {
        const { revision, destination: requested } = publishNote.extend({ destination: z.enum(NOTE_DESTINATIONS).optional() }).parse(request.body);
        const destination = runtime.noteDestination;
        if (destination === 'notion' || (requested && requested !== destination)) {
          throw new HttpError(409, '当前导出目的地已变更，请重新选择导出操作');
        }
        const source = store.source(id(request));
        const directory = destination === 'obsidian' ? runtime.vault : runtime.typoraDirectory;
        if (destination !== 'local' && !directory) throw new HttpError(400, '请先选择导出目录');
        return exportMarkdown(store, source, store.noteForPublication(source.id, revision), options.dataDir,
          destination === 'local' || !directory ? undefined : { destination, directory });
      });
      api.get('/export/notion/target', async request => {
        if (runtime.noteDestination !== 'notion') throw new HttpError(409, '请在导出设置中选择 Notion');
        const notion = runtime.notion;
        if (!notion) throw new HttpError(503, '请先配置 Notion 发布目标');
        const source = store.source(id(request));
        const { revision } = z.object({ revision: z.coerce.number().int().positive().optional() }).parse(request.query);
        const note = revision === undefined ? store.noteVersion(source.id) : store.noteForPublication(source.id, revision);
        return { target: await previewNotionTarget(store, source, notion, note) };
      });
      api.post('/export/notion', async request => {
        if (runtime.noteDestination !== 'notion') throw new HttpError(409, '请在导出设置中选择 Notion');
        const notion = runtime.notion;
        if (!notion) throw new HttpError(503, '请先在设置中配置 Notion Token 与目标页面 ID');
        const { revision, confirmation } = publishNote.extend({ confirmation: z.string().regex(/^[a-f0-9]{64}$/) }).parse(request.body);
        const sourceId = id(request);
        if (notionExports.has(sourceId)) throw new HttpError(409, '此笔记正在同步到 Notion');
        notionExports.add(sourceId);
        try {
          return await exportNotion(store, store.source(sourceId), store.noteForPublication(sourceId, revision), notion, confirmation);
        } finally {
          notionExports.delete(sourceId);
        }
      });
      api.post('/context', request => {
        if (!runtime.answer) throw new HttpError(503, '请先在设置中配置模型');
        const sourceId = id(request);
        const parsed = questionFields.parse(request.body);
        const reading = store.readingForQuestion(sourceId, parsed);
        return aiContext(reading, readingQuestion(parsed, reading)).context;
      });
      api.post('/ask', (request, reply) => {
        const answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先在设置中配置模型');
        const parsed = askRequest.parse(request.body);
        if (parsed.cliUsage || parsed.noteDraft || parsed.generateImage) requireSettingsToken(request.headers['x-pellucid-settings-token']);
        const sourceId = id(request);
        const reading = store.readingForQuestion(sourceId, parsed);
        const input = readingQuestion(parsed, reading);
        if (input.sessionId) store.requireChatSession(sourceId, input.sessionId);
        // Retries can return an existing turn. Check the draft's target even
        // on that path so an old answer cannot be offered for a newer note.
        const draft=input.noteDraft;
        if (draft) {
          const selection=input.selection;
          if (draft.pages) {
            if (reading.source.kind !== 'web' || draft.mode !== 'replace' || selection ||
                input.includeDocument !== true || !input.livePage?.text.trim())
              throw new HttpError(400, '仅在按章节整理网页阅读笔记时可补入页面');
            const origin = new URL(input.livePage.url).origin;
            if (draft.pages.some(page => new URL(page.url).origin !== origin))
              throw new HttpError(400, '只能补入与当前网页同源的页面');
          }
          if (input.includeNotes===false || input.excludeCitationIds?.length || (input.mode??'qa')!=='qa' ||
              input.generateImage || input.presentation || selection?.imageAsset || selection?.additional?.length)
            throw new HttpError(400,'当前范围不支持修改笔记');
          if (reading.noteRevision!==draft.revision) throw new HttpError(409,'笔记已更改，请重新发送');
          // Regeneration can restore an anchor from a previous revision.
          if ((draft.mode==='selection' || selection?.note) && (!selection?.note || selection.chat || !selection.exact.trim() ||
            reading.note?.slice(selection.start,selection.start+selection.exact.length)!==selection.exact))
            throw new HttpError(409,'选区已更改，请重新选择');
        }
        const sessionTurns = reading.turns.filter(turn => turn.sessionId === input.sessionId);
        const selection = sentSelection(input) ?? null;
        const existing = store.existingTurn(sourceId, input);
        if (existing?.question === input.question && !input.replaceTurnId &&
            isDeepStrictEqual(existing.selection ?? null, selection)) {
          return reply.type(eventType).send(sse({ type: 'done', turn: existing }));
        }
        if (existing) throw new HttpError(409, '该问答标识已被使用');
        if (input.replaceTurnId && !input.ephemeral && !sessionTurns.some(turn => turn.id === input.replaceTurnId)) {
          throw new HttpError(404, '找不到要更新的问答记录');
        }
        if (input.generateImage) {
          if (input.noteDraft || input.selection || input.presentation || (input.mode??'qa')!=='qa' ||
              input.contextHash || input.excludeCitationIds?.length || input.question.length>4000)
            throw new HttpError(400,'请仅使用 4000 字以内的图片描述');
          // This route receives only the typed prompt. No library, tools, history or implicit attachment.
          return streamAI(reply,sourceId,signal=>renderImage(input.question,input.model,signal,input.cliUsage),(asset,_thinking,_extra,durationMs)=>{
            const result={question:input.question,durationMs,answer:'![Pellucid](assets/'+asset+')',createdAt:new Date().toISOString(),
              selection:null,citations:[]};
            const turn={...result,id:input.replaceTurnId ?? input.id,sessionId:input.sessionId};
            return {type:'done',turn:input.ephemeral ? turn : input.replaceTurnId ?
              store.reviseTurn(sourceId,input.replaceTurnId,result) : store.saveTurn(sourceId,turn)};
          });
        }
        // Share the current immutable version between evidence selection and agent metadata.
        const noteFocus=readingNoteFocus(reading,input);
        let noteIndex:ReturnType<typeof indexNote> | undefined;
        let archive: string | undefined;
        const document = {
          chunks: sourceChunks(),
          note: () => noteIndex ??= indexNote(reading.note ?? ''),
          archive: () => archive ??= noteFocus ? reading.note ?? '' : store.archive(sourceId, reading.source.versionId),
          index: !noteFocus && !selectionOnly(input) && input.includeDocument !== false && reading.source.kind === 'pdf' ? store.pdfIndex(reading.source.versionId) : undefined,
        };
        const { context } = aiContext(reading, input, document);
        if (input.contextHash && context.hash !== input.contextHash) throw new HttpError(409, '资料已更新，请重新发送');
        const images = context.imageAssets.map(name => {
          const image = store.readAssetDataUrl(name);
          if (!image) throw new HttpError(409, '截图已变更，请重新预览');
          return image;
        });
        const livePage = !noteFocus && input.includeDocument !== false && reading.source.kind === 'web' ? input.livePage : undefined;
        const livePageUrl = livePage?.text.trim() ? livePage.url : undefined;
        const scope = context.toolScope;
        const pdfIndex = scope?.document ? document.index : undefined;
        const activeMarkdown = scope?.document && !pdfIndex?.digest
          ? (livePageUrl ? input.livePage!.text.trim() : document.archive())
          : '';
        let maxPage=0;
        if (!noteFocus && activeMarkdown.includes('##')) for (const match of activeMarkdown.matchAll(/^##\s*第\s*(\d+)\s*页$/gm)) maxPage=Math.max(maxPage,Number(match[1]));
        let noteAddition: string | undefined;
        const priorTurns = input.replaceTurnId ? sessionTurns.slice(0, sessionTurns.findIndex(t => t.id === input.replaceTurnId)) : sessionTurns;
        const access = !input.ephemeral && !selectionOnly(input) && conversationAccess(input);
        const previous = access && priorTurns.length
          ? store.conversationReader(sourceId, input.sessionId, priorTurns, access) : undefined;
        let hybridScores: ReturnType<typeof createHybridScorer> | undefined;
        const agentTools: AgentTools = {
          ...(!draft && !input.ephemeral && !input.replaceTurnId && scope?.notes && requestsNoteAddition(input.question) ? {
            stageNote(markdown: string) { noteAddition ??= markdown; },
          } : {}),
          readConversation: previous ? (turnsBack, offset) => {
            const turn = previous(turnsBack);
            if (turn) return conversationPage(turn, offset);
          } : temporaryReader(input),
          runtimeMeta: {
            kind: noteFocus ? 'markdown' : reading.source.kind,
            title: context.title,
            charCount: pdfIndex?.digest ? pdfIndex.textChars : activeMarkdown.length,
            ...(pdfIndex?.digest
              ? { pageCount: pdfIndex.totalPages, indexedPages: pdfIndex.indexedPages, textPages: pdfIndex.textPages }
              : maxPage ? { pageCount: maxPage } : {}),
            ...(scope?.notes ? { annotationCount: reading.annotations.length, hasNote: Boolean(reading.note?.trim()) } : {}),
            ...(scope?.library ? { libraryCount: store.sourceCount() } : {}),
          },
          getOutline: async () => {
            const index = pdfIndex?.digest ? pdfIndex : undefined;
            if (!index) return extractDocumentOutline(activeMarkdown);
            const headings = index.headings.map(({ title, page, level }) => ({ text: title, page, level }));
            const samples = [...new Set(headings.length ? headings.map(item => item.page)
              : [1, Math.ceil(index.totalPages / 4), Math.ceil(index.totalPages / 2), Math.ceil(index.totalPages * 3 / 4), index.totalPages])].slice(0, 24);
            const pages = store.pdfSamples(reading.source.versionId,samples);
            return { headings, pages, totalPages: index.totalPages, indexedPages: index.indexedPages, textPages: index.textPages };
          },
          searchDocument: async (q, page, endPage, seen) => {
            if (!scope?.document) return [];
            const support = allowEvidenceSupport(input);
            if (noteFocus) return document.note().search(q, {page, endPage, support, seen});
            const search = prepareDocumentSearch(store, reading.source, livePage?.text, livePageUrl, q, page, endPage, document.archive, document);
            const scores = await hybridScores?.(search.texts, search.scores, q);
            return support ? search.supported(scores, seen) : search.results(scores, seen);
          },
          readPageRange: async (startPage, endPage) => noteFocus ? (scope?.document ? document.note().read(startPage,endPage) : []) : readDocumentPageRange(store, reading.source, input.livePage?.text, livePageUrl, startPage, endPage, document.archive, document),
          getNotesAndAnnotations: async () => {
            if (noteFocus) return {annotations:[],note:activeMarkdown.slice(0,4000),insightCount:0};
            const latest = store.noteSummary(sourceId);
            return {
              annotations: latest.annotations.map(a => ({
                color: a.color,
                exact: a.anchor.exact.slice(0, 400),
                comment: a.comment,
                ...(a.anchor.page ? { page: a.anchor.page } : {}),
              })),
              note: stripTableLayouts(latest.note ?? '').slice(0, 4_000),
              insightCount: latest.insightCount,
            };
          },
          ...agentLibrary(store, sourceId, scope),
          ...webTools,
        };
        return streamAI(reply, sourceId, signal => {
          // Optional semantic search is confined to explicit reads of this
          // document. Preview, history, notes and temporary chats stay local.
          if (embed && scope?.document && !noteFocus && !input.ephemeral && !draft && !input.excludeCitationIds?.length) {
            const vectors = pdfIndex?.digest ? pdfVectors?.forPdf(reading.source.versionId, pdfIndex.digest) : undefined;
            hybridScores = createHybridScorer(embed, signal, vectors);
          }
          return answer(input, context, signal, images, agentTools);
        }, async (full, thinking, extraCitations, durationMs) => {
          // The streamed text stays available to copy on failure. Never replace
          // a prior turn with a draft based on an obsolete note.
          if (draft) {
            const current = store.noteVersion(sourceId);
            if (current.revision !== draft.revision || current.body !== (reading.note ?? ''))
              throw new HttpError(409, '笔记已更改，未应用修改。请复制修改稿或重新发送');
          }
          // Preserve untouched Markdown. Existing [E1] markers refer to the
          // note's own evidence, not a newly supplied page with the same ID.
          const allCitations = [...context.citations, ...extraCitations];
          const { answer: normalized, citations } = draft ? { answer: full, citations: [] }
            : bindReferences(normalizeMathDelimiters(full), allCitations);
          const usedCitations = refineCitationsForAnswer(normalized, citations);
          const nextThinking = thinking ? normalizeMathDelimiters(thinking) : undefined;
          const createdAt = new Date().toISOString();
          if (input.replaceTurnId) {
            const nextRevision = {
              durationMs,
              selection,
              question: input.question,
              answer: normalized,
              ...(nextThinking ? { thinking: nextThinking } : {}),
              citations: usedCitations,
              createdAt,
            };
            const revisedTurn = input.ephemeral
              ? { id: input.replaceTurnId, ...nextRevision }
              : store.reviseTurn(sourceId, input.replaceTurnId, nextRevision, livePage);
            return { type: 'done', turn: revisedTurn };
          }
          const turn: Turn = {
            durationMs,
            selection,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            id: input.id, question: input.question, answer: normalized,
            ...(nextThinking ? { thinking: nextThinking } : {}),
            citations: usedCitations,
            createdAt,
          };
          const addition = noteAddition?.replace(/\{\{image:(E\d+)\}\}/g, (_match, key: string) => {
            const asset = allCitations.find(c => c.id === key)?.anchor?.imageAsset;
            return asset && context.imageAssets.includes(asset) ? '![阅读配图](assets/' + asset + ')' : '';
          }).trim();
          const deliveryKey=context.delivery.key;
          if (agentTools.stageNote && !addition) {
            return { type:'done', turn:store.saveTurn(sourceId,turn,livePage), deliveryKey, noteWriteDeferred:true };
          }
          if (addition && !input.ephemeral) {
            try {
              const saved=await cloud.notes.change(sourceId, () => {
                if (store.noteVersion(sourceId).revision !== reading.noteRevision) throw new HttpError(409, '笔记已更改');
                return store.saveTurn(sourceId,turn,livePage,{markdown:addition,citations:allCitations});
              });
              return {type:'done',turn:saved,deliveryKey,note:store.noteVersion(sourceId)};
            } catch (error) {
              if (!(error instanceof HttpError && [400,409,412,423].includes(error.status))) throw error;
              // Preserve the answer. Do not silently append it later.
              return {type:'done',turn:store.saveTurn(sourceId,turn,livePage),deliveryKey,noteWriteDeferred:true};
            }
          }
          return { type: 'done', turn: input.ephemeral ? turn : store.saveTurn(sourceId,turn,livePage), deliveryKey };
        }, true);
      });
      // Generate a preview only. The editor applies it through the usual
      // versioned save after the user accepts the exact replacement.
      api.post('/note/rewrite', (request, reply) => {
        requireSettingsToken(request.headers['x-pellucid-settings-token']);
        const {text,instruction,model,reasoningEffort}=z.strictObject({
          text:z.string().min(1).max(MAX_QUOTE_CHARS),
          instruction:z.string().trim().min(1).max(1000),
          model:questionFields.shape.model, reasoningEffort:questionFields.shape.reasoningEffort,
        }).parse(request.body);
        const source=store.source(id(request)), answer=runtime.answer;
        if (!answer) throw new HttpError(503,'请先配置模型');
        if (text.length > materialBudget(runtime.contextWindow(model), instruction))
          throw new HttpError(400, '选文超出当前模型的上下文容量，请缩短选文或切换模型');
        const input:Question={id:randomUUID(),question:instruction,model,reasoningEffort,
          selection:{exact:text,start:0,prefix:'',suffix:'',pageHash:'0000000000000000',note:true}};
        return streamAI(reply,source.id+':note-ai',signal=>answer(input,{
          sourceId:source.id,versionId:source.versionId,title:'',hash:'',history:[],citations:[],imageAssets:[],
        },signal,undefined,undefined,'rewrite'),full=>({type:'done',note:full.trim()}),false);
      });
      api.post('/note/image', async (request,reply)=>{
        requireSettingsToken(request.headers['x-pellucid-settings-token']);
        const {prompt,model}=z.strictObject({prompt:z.string().trim().min(1).max(4000),model:questionFields.shape.model}).parse(request.body);
        const key=store.source(id(request)).id+':note-ai';
        if (running.has(key)) throw new HttpError(409,'请等待上一次生成结束');
        running.add(key);
        const {signal,cleanup}=requestAbortSignal(reply,300_000);
        try {
          for await (const part of renderImage(prompt,model,signal)) if (part.kind==='text') return {asset:part.text};
        } finally { cleanup(); running.delete(key); }
      });
      api.post('/note/excerpt', (request, reply) => {
        const { text, locale } = z.object({ text: z.string().trim().min(1).max(MAX_QUOTE_CHARS), locale: z.enum(['zh', 'en']) }).parse(request.body);
        const source = store.source(id(request)), answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先配置模型');
        const input: Question = { id: randomUUID(), mode: 'synthesize', question: locale === 'en'
          ? 'Condense only the supplied chat excerpt into a short standalone note in English. Preserve useful details. Omit a title, preamble and citation markers.'
          : '把这段聊天选文整理成可直接插入笔记的一小段。保留关键判断、数字和条件，不扩写整篇文章，省去标题、开场白和引用位置。' };
        if (text.length > materialBudget(runtime.contextWindow(), input.question))
          throw new HttpError(400, '选文超出当前模型的上下文容量，请缩短选文或切换模型');
        return streamAI(reply, source.id + ':note-excerpt', signal => answer(input, {
          sourceId: source.id, versionId: source.versionId, title: source.title, hash: '', history: [], imageAssets: [],
          citations: [{ id: 'E1', kind: 'selection', versionId: source.versionId, text }],
        }, signal), full => ({ type: 'done', note: normalizeMathDelimiters(full) }), false);
      });
      api.post('/synthesize', (request, reply) => {
        const answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先在设置中配置模型');
        const parsed = ask.parse(request.body);
        const mode = parsed.mode === 'distill' ? 'distill' as const : 'synthesize' as const;
        const input = { ...parsed, mode };
        const sourceId = id(request);
        const reading = store.readingForQuestion(sourceId, input);
        const { context, maxChars, materials: selected, pdf: wholePdf } = aiContext(reading, input);
        if (mode === 'distill' && !context.turnIds?.length) throw new HttpError(400, '请先完成问答再提炼知识卡');
        if (context.hash !== input.contextHash) throw new HttpError(409, '上下文已更新，请重新预览');
        const images = selected || input.organizer?.readingNote ? context.imageAssets.map(asset => {
          const data = store.readAssetDataUrl(asset);
          if (!data) throw new HttpError(409, '找不到所选图片，请重新选择素材');
          return data;
        }) : undefined;
        const isReadingNote = mode === 'synthesize' && input.organizer?.readingNote;
        const modelScope = runtime.modelScope;
        return streamAI(reply, isReadingNote ? sourceId + ':reading-note' : sourceId, signal => {
          if (!isReadingNote) return answer(input, context, signal, images);
          if (input.organizer?.autoBasisKey) claimAutoNote(store, store.reading(sourceId), input);
          return draftReadingNote(retry => {
            const next = retry ? { ...input, question: input.question + (input.organizer?.locale === 'en'
              ? '\nReturn a complete Markdown note with usable body text and unique section headings.'
              : '\n请返回有正文的完整 Markdown 阅读笔记，使用互不重复的小标题。') } : input;
            return wholePdf ? writeWholePdfNote(store, input, context, wholePdf, maxChars, modelScope, images, answer, signal, retry)
              : answer(next, context, signal, images);
          }, signal, !input.organizer?.autoBasisKey);
        }, full => {
          const text = normalizeMathDelimiters(full);
          if (isReadingNote) {
            const proposal = saveNoteUpdate(store, reading, input, context, text);
            return { type: 'done', note: proposal.body, proposal };
          }
          if (selected) {
            const proposal = saveOrganizerProposal(store, reading, input, selected, text);
            return { type: 'done', note: proposal.body, proposal };
          }
          const sourceTurns = context.turnIds?.map(id => reading.turns.find(turn => turn.id === id)!);
          const provenance = sourceTurns ? {
            turnIds: sourceTurns.map(turn => turn.id),
            questions: sourceTurns.map(turn => turn.question),
            revisionKeys: sourceTurns.map(cardRevisionKey),
            citations: context.citations.filter(citation => text.includes('[' + citation.id + ']')),
          } : undefined;
          return { type: 'done', note: text, provenance };
        }, false, !input.organizer?.autoBasisKey);
      });
      done();
    }, { prefix: '/sources/:id' });
  }, { prefix: '/v1' });
  return app;
}
