import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import cors from '@fastify/cors';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { AI_PROTOCOLS, HIGHLIGHT_COLORS, HUB_URL, MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, MAX_QUOTE_CHARS, PDF_PENDING_ARCHIVE, REASONING_EFFORTS, WEB_LIVE_ARCHIVE, normalizeMathDelimiters, sourceUrl } from '../../shared/protocol.ts';
import type { AnswerEvent, Citation, Question, Reading, SynthesizeEvent, Turn } from '../../shared/protocol.ts';
import { extractDocumentOutline, listAvailableModels, prepareContext, readDocumentPageRange, readLibrarySourcePassages, refineCitationsForAnswer, searchDocumentPassages, trimToSentenceEnd, type AgentTools, type Answer, type AnswerChunk, type OcrFormula } from './ai.ts';
import { exportMarkdown } from './export.ts';
import { scanLocalAiProviders } from './local-ai.ts';
import { exportNotion, previewNotionTarget, type NotionConfig } from './notion.ts';
import { createRuntimeConfig } from './settings.ts';
import { hash, HttpError, openStore } from './store.ts';
import { cacheMarkdownImages, fetchWebImage, fetchWebMetadata, fetchWebSource } from './web-import.ts';
import { searchWeb } from './web-search.ts';

const extensionOrigin = /^chrome-extension:\/\/[a-p]{32}$/;
const hub = new URL(HUB_URL);
const allowedOrigin = (origin?: string) => !origin || origin === hub.origin || extensionOrigin.test(origin);
const uuid = z.uuid();
const color = z.enum(HIGHLIGHT_COLORS);
const url = z.string().max(8_192).refine(value => {
  try { sourceUrl(value); return true; } catch { return false; }
});
const pdfRect = z.object({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  w: z.number().min(0).max(1), h: z.number().min(0).max(1),
});
const anchor = z.object({
  exact: z.string().min(1).max(MAX_QUOTE_CHARS), prefix: z.string().max(64), suffix: z.string().max(64),
  start: z.number().int().nonnegative(), pageHash: z.string().regex(/^[a-f0-9]{16}$/),
  page: z.number().int().positive().max(20_000).optional(),
  pageUrl: z.string().max(2_048).optional(),
  rects: z.array(pdfRect).max(200).optional(),
  imageAsset: z.string().regex(/^[a-f0-9]{64}\.(png|jpg|webp)$/).optional(),
});
const capture = z.object({
  url, title: z.string().trim().min(1).max(400), markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS),
  annotation: z.object({ id: uuid, anchor, color: color.optional() }).optional(),
});
const localMarkdown = z.object({
  path: z.string().trim().min(1).max(2_048).optional(),
  title: z.string().trim().min(1).max(400).optional(),
  markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS).optional(),
});
const localPdf = z.object({
  path: z.string().trim().min(1).max(2_048).optional(),
  title: z.string().trim().min(1).max(400).optional(),
  base64: z.string().min(1).max(28 * 1024 * 1024).optional(),
});
const createAnnotation = z.object({
  id: uuid, anchor, color: color.optional(), comment: z.string().max(8_000).optional(),
});
const reasoningEffort = z.enum(REASONING_EFFORTS);
const questionFields = z.object({
  id: uuid, question: z.string().trim().max(4_000).default(''),
  sessionId: uuid.optional(),
  selection: anchor.optional(),
  livePage: z.object({
    url: url.pipe(z.string().max(2_048)),
    title: z.string().max(400).optional(),
    text: z.string().max(160_000),
  }).optional(),
  excludeCitationIds: z.array(z.string().regex(/^[EW][1-9]\d*$/)).max(100).optional(),
  includeHistory: z.boolean().optional(),
  includeImages: z.boolean().optional(),
  includeDocument: z.boolean().optional(),
  includeNotes: z.boolean().optional(),
  includeLibrary: z.boolean().optional(),
  webSearch: z.boolean().optional(),
  mode: z.enum(['qa', 'synthesize', 'distill']).optional(),
  model: z.string().trim().max(160).optional(),
  reasoningEffort: reasoningEffort.optional(),
  ephemeral: z.boolean().optional(),
  replaceTurnId: uuid.optional(),
});
function resolveQuestion<T extends Question>(input: T): T {
  if (input.question) return input;
  if (input.selection?.imageAsset && input.includeImages !== false && !input.excludeCitationIds?.includes('E1') && (input.mode ?? 'qa') === 'qa') {
    return { ...input, question: '请解读这张图片的内容。' };
  }
  throw new HttpError(400, '请输入问题或附带图片');
}
const question = questionFields.transform(resolveQuestion);
const ask = questionFields.extend({ contextHash: z.string().regex(/^[a-f0-9]{64}$/) }).transform(resolveQuestion);
const note = z.object({ body: z.string().max(MAX_NOTE_CHARS), baseRevision: z.number().int().nonnegative() });
const drawingCoord = z.number().min(-100).max(100);
const drawingPoint = z.object({ x: drawingCoord, y: drawingCoord });
const drawing = z.object({
  id: uuid, page: z.number().int().positive().max(100_000),
  kind: z.enum(['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw', 'note']),
  color: z.string().regex(/^#[0-9a-f]{6}$/i), strokeWidth: z.number().positive().max(30).optional(),
  rect: drawingPoint.extend({ w: z.number().min(0).max(100), h: z.number().min(0).max(100) }).optional(),
  line: z.object({ x0: drawingCoord, y0: drawingCoord, x1: drawingCoord, y1: drawingCoord }).optional(),
  points: z.array(drawingPoint).max(50_000).optional(), pos: drawingPoint.optional(), text: z.string().max(32_000).optional(),
});
const drawingEdit = z.object({
  id: uuid, upsert: z.array(drawing).max(10_000), remove: z.array(uuid).max(10_000), legacy: z.array(drawing).max(10_000).optional(),
});
const publishNote = z.object({ revision: z.number().int().positive() });
const aiProtocol = z.enum(AI_PROTOCOLS);
const modelOptionSchema = z.object({
  id: z.string().trim().min(1).max(160),
  label: z.string().max(160).optional(),
  capabilities: z.object({
    reasoning: z.boolean().optional(),
    reasoningEfforts: z.array(reasoningEffort).optional(),
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    tools: z.boolean().optional(),
    text: z.boolean().optional(),
    contextWindow: z.number().int().positive().optional(),
  }).optional(),
});
const settingsPatch = z.object({
  aiProtocol: aiProtocol.optional(),
  aiBaseUrl: z.string().max(512).optional(),
  aiModel: z.string().max(160).optional(),
  aiVisionModel: z.string().max(160).optional(),
  aiFavoriteModels: z.array(modelOptionSchema).max(30).optional(),
  aiReasoningEffort: reasoningEffort.optional(),
  aiKey: z.string().max(512).optional(),
  aiContextChars: z.number().int().min(4_000).max(120_000).optional(),
  vault: z.string().max(2_048).optional(),
  notionToken: z.string().max(512).optional(),
  notionParentId: z.string().max(160).optional(),
  notionParentType: z.enum(['page', 'database']).optional(),
  parserUrl: z.string().max(512).optional(),
  searchProvider: z.enum(['auto', 'tavily', 'brave']).optional(),
  searchApiKey: z.string().max(512).optional(),
});
const modelListBody = z.object({
  aiProtocol: aiProtocol.default('openai'),
  aiBaseUrl: z.string().max(512).optional(),
  aiKey: z.string().max(512).optional(),
});
const ocrBody = z.object({
  asset: z.string().regex(/^[a-f0-9]{64}\.(png|jpg|webp)$/),
  kind: z.enum(['formula', 'table', 'text']).default('formula'),
});
const card = z.object({
  text: z.string().trim().min(1).max(32_000),
  provenance: z.object({
    turnIds: z.array(uuid).min(1).max(6),
    citations: z.array(z.object({
      id: z.string().regex(/^[EW][1-9]\d*$/), versionId: uuid,
      kind: z.enum(['selection', 'document', 'annotation', 'insight', 'web']),
      text: z.string().min(1).max(120_000), anchor: anchor.optional(),
      url: z.string().max(2_048).optional(),
      title: z.string().max(400).optional(),
    })).max(100),
  }),
});

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
};

export interface HubOptions {
  token: string;
  settingsToken?: string;
  dataDir: string;
  vault?: string;
  answer?: Answer;
  ocr?: OcrFormula;
  maxContextChars?: number;
  workbenchDir?: string;
  notion?: NotionConfig;
  parserUrl?: string;
  parserFetch?: typeof fetch;
  aiFetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

const sse = (value: AnswerEvent | SynthesizeEvent) => `data: ${JSON.stringify(value)}\n\n`;
const eventType = 'text/event-stream; charset=utf-8';

export function createHub(options: HubOptions) {
  const app = Fastify({ bodyLimit: 30 * 1024 * 1024 });
  const store = openStore(options.dataDir);
  const runtime = createRuntimeConfig(options);
  const token = Buffer.from(`Bearer ${options.token}`);
  const running = new Set<string>();
  const parsing = new Set<string>();
  const notionExports = new Set<string>();
  const workbenchDir = options.workbenchDir ? resolve(options.workbenchDir) : undefined;

  function aiContext(reading: Reading, input: Question) {
    if (input.sessionId) store.requireChatSession(reading.source.id, input.sessionId);
    const context = prepareContext(store, reading, input, runtime.maxContextChars);
    const { key, ...delivery } = runtime.delivery;
    const livePageKey = reading.source.kind === 'web' && input.livePage?.text.trim() ? hash(sourceUrl(input.livePage.url)) : undefined;
    return {
      ...context, delivery: { ...delivery, key: hash(key), livePageKey },
      hash: hash(JSON.stringify([context.hash, runtime.modelScope, input.model, input.reasoningEffort])),
    };
  }

  app.addHook('onClose', () => store.db.close());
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
    if (!target.startsWith(workbenchDir) || !existsSync(target)) {
      return reply.code(404).type('text/plain; charset=utf-8').send('Not Found');
    }
    return reply.type(MIME[extname(target)] || 'application/octet-stream').send(readFileSync(target));
  }

  app.get('/', (_request, reply) => {
    reply.header('Content-Security-Policy', "frame-ancestors 'none'");
    return sendWorkbenchFile(reply, 'index.html');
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
    return sendWorkbenchFile(reply, join('assets', file));
  });

  function streamAI(
    reply: FastifyReply, sourceId: string,
    run: (signal: AbortSignal) => AsyncIterable<AnswerChunk>,
    finish: (full: string, thinking: string, extraCitations: Citation[]) => AnswerEvent | SynthesizeEvent,
    emitThinking = true,
  ) {
    if (running.has(sourceId)) throw new HttpError(409, '此来源还有 AI 任务正在进行');
    running.add(sourceId);
    const connection = new AbortController();
    const timeout = AbortSignal.timeout(120_000);
    const signal = AbortSignal.any([connection.signal, timeout]);
    const disconnect = () => connection.abort();
    reply.raw.once('close', disconnect);

    async function* chunks() {
      let full = '';
      let thinking = '';
      const extraCitations: Citation[] = [];
      const seenCiteIds = new Set<string>();
      try {
        for await (const rawChunk of run(signal)) {
          signal.throwIfAborted();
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
            const slice = piece.slice(0, 24_000 - thinking.length);
            thinking += slice;
            if (slice && emitThinking) yield sse({ type: 'thinking', text: slice });
            continue;
          }
          const text = piece.slice(0, 32_000 - full.length);
          full += text;
          if (text) yield sse({ type: 'delta', text });
        }
        signal.throwIfAborted();
        if (!full.trim()) throw new HttpError(502, '模型没有返回文字');
        yield sse(finish(full, thinking.trim(), extraCitations));
      } catch (error) {
        if (!connection.signal.aborted) {
          const message = timeout.aborted ? '模型响应超时' : error instanceof HttpError ? error.message : '请求中断，请重试';
          yield sse({ type: 'error', message });
        }
      } finally {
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
    api.get('/status', () => runtime.status());
    api.get('/settings', () => ({ settings: runtime.view() }));
    api.put('/settings', request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      return runtime.update(settingsPatch.parse(request.body));
    });
    api.post('/models/list', async request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const body = modelListBody.parse(request.body ?? {});
      const apiKey = body.aiKey?.trim() || runtime.resolveKeyForEndpoint(body.aiBaseUrl);
      const models = await listAvailableModels(
        { protocol: body.aiProtocol, baseUrl: body.aiBaseUrl, apiKey },
        AbortSignal.timeout(15_000),
        options.aiFetch,
      );
      return { models };
    });
    api.get('/ai/local-scan', async request => {
      requireSettingsToken(request.headers['x-pellucid-settings-token']);
      const providers = await scanLocalAiProviders(options.aiFetch);
      return { providers };
    });
    api.post('/ocr/formula', async request => {
      const ocr = runtime.ocr;
      if (!ocr) throw new HttpError(503, '请先在设置中配置支持视觉输入的模型');
      const { asset, kind } = ocrBody.parse(request.body);
      const image = store.readAssetDataUrl(asset);
      if (!image) throw new HttpError(404, '找不到该截图资源');
      const text = await ocr(image, kind, AbortSignal.timeout(60_000));
      return { text: normalizeMathDelimiters(text) };
    });
    api.get('/sources', request => {
      const { q, kind } = z.object({ q: z.string().max(200).optional(), kind: z.string().max(20).optional() }).parse(request.query);
      return { sources: store.listSources(q, kind) };
    });
    api.get('/trash', () => ({ sources: store.listTrash() }));
    api.post('/trash/:id/restore', request => {
      const { id: sourceId } = z.object({ id: uuid }).parse(request.params);
      return { source: store.restoreSource(sourceId) };
    });
    api.delete('/trash/:id', request => {
      const { id: sourceId } = z.object({ id: uuid }).parse(request.params);
      store.purgeSource(sourceId);
      return { deleted: true };
    });
    api.delete('/trash', () => ({ purged: store.emptyTrash() }));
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
    api.post('/captures', request => ({ source: store.capture(capture.parse(request.body)) }));
    api.post('/web/import', async request => {
      const body = z.object({
        url: z.string().trim().min(1).max(8_192),
        mode: z.enum(['link', 'archive']).default('archive'),
        cacheImages: z.boolean().optional(),
        title: z.string().trim().max(400).optional(),
        markdown: z.string().trim().max(MAX_ARCHIVE_CHARS).optional(),
      }).parse(request.body);

      if (body.mode === 'link') {
        let knownId: string | undefined;
        try { knownId = store.idForUrl(body.url); } catch { /* handled by web URL validation */ }
        if (knownId) return { source: store.source(knownId) };
        const meta = await fetchWebMetadata(body.url, options.aiFetch);
        if (meta.kind === 'pdf') {
          return { source: store.importPdf({ title: meta.title, base64: meta.base64 }) };
        }
        return {
          source: store.capture({
            url: meta.url,
            title: body.title || meta.title,
            markdown: WEB_LIVE_ARCHIVE,
          }),
        };
      }

      if (body.markdown && body.markdown.length >= 20) {
        const normalizedUrl = sourceUrl(body.url);
        let md = body.markdown;
        if (body.cacheImages) {
          md = await cacheMarkdownImages(md, normalizedUrl, dataUrl => store.saveAsset(dataUrl), options.aiFetch);
        }
        return {
          source: store.capture({
            url: normalizedUrl,
            title: body.title || normalizedUrl,
            markdown: md,
          }),
        };
      }

      const fetched = await fetchWebSource(body.url, options.aiFetch);
      if (fetched.kind === 'pdf') {
        return { source: store.importPdf({ title: fetched.title, base64: fetched.base64 }) };
      }
      const markdown = body.cacheImages
        ? await cacheMarkdownImages(fetched.markdown, fetched.url, dataUrl => store.saveAsset(dataUrl), options.aiFetch)
        : fetched.markdown;
      return { source: store.capture({ url: fetched.url, title: body.title || fetched.title, markdown }) };
    });
    api.get('/web/image', async (request, reply) => {
      const { url: imgUrl, referer } = z.object({
        url: z.string().trim().min(1).max(4_096),
        referer: z.string().max(2_048).optional(),
      }).parse(request.query);
      const { buffer, mime } = await fetchWebImage(imgUrl, referer, options.aiFetch);
      return reply.header('Cache-Control', 'private, max-age=3600').type(mime).send(buffer);
    });
    api.post('/local/markdown', request => ({ source: store.importMarkdown(localMarkdown.parse(request.body)) }));
    api.post('/local/pdf', request => ({ source: store.importPdf(localPdf.parse(request.body)) }));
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
      api.put('/', request => {
        const patch = z.object({
          title: z.string().trim().min(1).max(400).optional(),
          url: url.optional(),
          pinned: z.boolean().optional(),
          collection: z.string().max(60).optional(),
        }).parse(request.body);
        return { source: store.updateSource(id(request), patch) };
      });
      api.get('/pdf', (request, reply) => reply.type('application/pdf').send(store.readPdfBinary(id(request))));
      api.get('/pdf-drawings', request => ({ drawings: store.pdfDrawings(id(request)) }));
      api.put('/pdf-drawings', request => ({ drawings: store.editPdfDrawings(id(request), drawingEdit.parse(request.body)) }));
      api.delete('/', request => {
        const sourceId = id(request);
        if (notionExports.has(sourceId)) throw new HttpError(409, '请等待 Notion 同步完成');
        if (parsing.has(sourceId)) throw new HttpError(409, '请等待 PDF 深度解析完成');
        const { permanent } = z.object({ permanent: z.string().optional() }).parse(request.query);
        if (permanent === '1' || permanent === 'true') {
          store.purgeSource(sourceId);
          return { deleted: true, trashed: false };
        }
        store.trashSource(sourceId);
        return { deleted: true, trashed: true };
      });
      api.post('/reload', request => ({ source: store.reloadLocal(id(request)) }));
      api.get('/archive', request => {
        const { version } = z.object({ version: uuid.optional() }).parse(request.query);
        const source = store.source(id(request));
        return { markdown: store.archive(source.id, version ?? source.versionId) };
      });
      api.put('/archive', request => {
        const { markdown, baseVersion } = z.object({
          markdown: z.string().trim().min(1).max(MAX_ARCHIVE_CHARS), baseVersion: uuid.optional(),
        }).parse(request.body);
        const source = store.source(id(request));
        if (source.kind === 'pdf' && (
          parsing.has(source.id) || baseVersion !== source.versionId ||
          source.parseStatus === 'parsed' || store.archive(source.id, source.versionId) !== PDF_PENDING_ARCHIVE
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
        const { turnId, text } = z.object({ turnId: uuid, text: z.string().trim().min(1).max(32_000) }).parse(request.body);
        return { reading: store.insight(id(request), turnId, text) };
      });
      api.post('/knowledge-cards', request => {
        const { text, provenance } = card.parse(request.body);
        return { reading: store.saveKnowledgeCard(id(request), text, provenance) };
      });
      api.delete('/insights/:insightId', request => {
        const { insightId } = z.object({ insightId: uuid }).parse(request.params);
        return { reading: store.deleteInsight(id(request), insightId) };
      });
      api.put('/turns/:turnId/revision', request => {
        const { turnId } = z.object({ turnId: uuid }).parse(request.params);
        const { index } = z.object({ index: z.number().int().nonnegative() }).parse(request.body);
        return { reading: store.selectTurnRevision(id(request), turnId, index) };
      });
      api.delete('/turns/:turnId', request => {
        const { turnId } = z.object({ turnId: uuid }).parse(request.params);
        return { reading: store.deleteTurn(id(request), turnId) };
      });
      api.post('/chat-sessions', request => ({ sessionId: store.createChatSession(id(request)) }));
      api.delete('/chat-sessions/:sessionId', request => {
        const sourceId = id(request);
        const { sessionId } = z.object({ sessionId: uuid }).parse(request.params);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前问答完成');
        return { reading: store.clearTurns(sourceId, sessionId, true) };
      });
      api.delete('/turns', request => {
        const sourceId = id(request);
        const { sessionId } = z.object({ sessionId: z.union([uuid, z.literal('original')]).optional() }).parse(request.query);
        if (running.has(sourceId)) throw new HttpError(409, '请等待当前问答完成');
        return { reading: store.clearTurns(sourceId, sessionId === 'original' ? null : sessionId) };
      });
      api.put('/note', (request, reply) => {
        const { body, baseRevision } = note.parse(request.body);
        const result = store.saveNote(id(request), body, baseRevision);
        if (!result.saved) return reply.code(409).send({ ...result, message: '笔记已在另一个窗口更新' });
        return result;
      });
      api.post('/parse', async request => {
        const parserUrl = runtime.parserUrl;
        if (!parserUrl) throw new HttpError(503, '请先在设置中配置外部深度解析服务（如 MinerU / Docling HTTP 接口）');
        const sourceId = id(request);
        if (parsing.has(sourceId)) throw new HttpError(409, '此 PDF 正在深度解析');
        const current = store.source(sourceId);
        if (current.kind !== 'pdf') throw new HttpError(400, '仅支持深度解析 PDF 文档');
        const pdf = store.readPdfBinary(sourceId);
        store.setParseStatus(sourceId, 'parsing');
        parsing.add(sourceId);
        try {
          const fetcher = options.parserFetch ?? fetch;
          const res = await fetcher(parserUrl, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(180_000),
            headers: {
              'Content-Type': 'application/pdf',
              'X-Filename': encodeURIComponent(`${current.title}.pdf`),
            },
            body: new Uint8Array(pdf),
          });
          if (!res.ok) throw new HttpError(502, `外部解析服务返回 HTTP ${res.status}`);
          const ctype = res.headers.get('content-type') || '';
          const raw: unknown = ctype.includes('application/json')
            ? ((await res.json()) as { markdown?: unknown } | null)?.markdown
            : /^text\/(?:markdown|plain)(?:;|$)/i.test(ctype) ? await res.text() : null;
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
          parsing.delete(sourceId);
        }
      });
      api.post('/export', request => {
        const { revision } = publishNote.parse(request.body);
        const source = store.source(id(request));
        return exportMarkdown(store, source, store.noteForPublication(source.id, revision), options.dataDir, runtime.vault);
      });
      api.get('/export/notion/target', async request => {
        const notion = runtime.notion;
        if (!notion) throw new HttpError(503, '请先配置 Notion 发布目标');
        const source = store.source(id(request));
        return { target: await previewNotionTarget(store, source.id, notion) };
      });
      api.post('/export/notion', async request => {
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
        const reading = store.reading(sourceId);
        const parsed = question.parse(request.body);
        return aiContext(reading, parsed);
      });
      api.post('/ask', (request, reply) => {
        const answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先在设置中配置模型');
        const input = ask.parse(request.body);
        const sourceId = id(request);
        const reading = store.reading(sourceId);
        if (input.sessionId) store.requireChatSession(sourceId, input.sessionId);
        const sessionTurns = reading.turns.filter(turn => turn.sessionId === input.sessionId);
        const existing = sessionTurns.find(turn => turn.id === input.id);
        if (existing?.question === input.question && !input.replaceTurnId) return reply.type(eventType).send(sse({ type: 'done', turn: existing }));
        if (existing || store.hasTurn(input.id)) throw new HttpError(409, '该问答标识已被使用');
        if (input.replaceTurnId && !input.ephemeral && !sessionTurns.some(turn => turn.id === input.replaceTurnId)) {
          throw new HttpError(404, '找不到要更新的问答记录');
        }
        const context = aiContext(reading, input);
        if (context.hash !== input.contextHash) throw new HttpError(409, '上下文已更新，请重新预览');
        const images = context.imageAssets.map(name => {
          const image = store.readAssetDataUrl(name);
          if (!image) throw new HttpError(409, '截图已变更，请重新预览');
          return image;
        });
        const livePageUrl = reading.source.kind === 'web' && input.livePage?.text.trim() ? input.livePage.url : undefined;
        const scope = context.toolScope;
        const activeMarkdown = scope?.document
          ? (livePageUrl ? input.livePage!.text.trim() : store.archive(sourceId, reading.source.versionId))
          : '';
        const pageNumbers = [...activeMarkdown.matchAll(/^##\s*第\s*(\d+)\s*页$/gm)].map(m => Number(m[1]));
        const maxPage = pageNumbers.length ? Math.max(...pageNumbers) : undefined;
        const agentTools: AgentTools = {
          runtimeMeta: {
            kind: reading.source.kind,
            title: reading.source.title,
            charCount: activeMarkdown.length,
            ...(maxPage ? { pageCount: maxPage } : {}),
            ...(scope?.notes ? { annotationCount: reading.annotations.length, hasNote: Boolean(reading.note?.trim()) } : {}),
            ...(scope?.library ? { libraryCount: store.listSources().length } : {}),
          },
          getOutline: async () => extractDocumentOutline(activeMarkdown),
          searchDocument: async (q, page) => searchDocumentPassages(store, reading.source, input.livePage?.text, livePageUrl, q, page),
          readPageRange: async (startPage, endPage) => readDocumentPageRange(store, reading.source, input.livePage?.text, livePageUrl, startPage, endPage),
          getNotesAndAnnotations: async () => ({
            annotations: reading.annotations.slice(0, 30).map(a => ({
              color: a.color,
              exact: a.anchor.exact.slice(0, 400),
              comment: a.comment,
              ...(a.anchor.page ? { page: a.anchor.page } : {}),
            })),
            note: (reading.note ?? '').slice(0, 4_000),
            insightCount: reading.insights.length,
          }),
          searchLibrary: async q => store.searchAll(q)
            .filter(hit => hit.sourceId !== sourceId)
            .slice(0, 6)
            .map(hit => ({
              sourceId: hit.sourceId,
              title: hit.title,
              kind: hit.kind,
              hitKind: hit.hitKind,
              excerpt: hit.snippet,
            })),
          readLibrarySource: async (targetId, query, startPage) => {
            if (targetId === sourceId) {
              throw new HttpError(400, '当前正在阅读此文档，请改用 search_document 或 read_document_page');
            }
            const target = store.source(targetId);
            return {
              sourceId: target.id,
              title: target.title,
              kind: target.kind,
              passages: readLibrarySourcePassages(store, target, query, startPage),
            };
          },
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
        return streamAI(reply, sourceId, signal => answer(input, context, signal, images, agentTools), (full, thinking, extraCitations) => {
          const normalized = normalizeMathDelimiters(full);
          const allCitations = [...context.citations, ...extraCitations];
          const usedCitations = refineCitationsForAnswer(
            normalized,
            allCitations.filter(citation => normalized.includes(`[${citation.id}]`)),
          );
          const nextThinking = thinking ? normalizeMathDelimiters(thinking) : undefined;
          const createdAt = new Date().toISOString();
          if (input.replaceTurnId) {
            const nextRevision = {
              question: input.question,
              answer: normalized,
              ...(nextThinking ? { thinking: nextThinking } : {}),
              citations: usedCitations,
              createdAt,
            };
            const revisedTurn = input.ephemeral
              ? { id: input.replaceTurnId, ...nextRevision }
              : store.reviseTurn(sourceId, input.replaceTurnId, nextRevision, reading.source.kind === 'web' ? input.livePage : undefined);
            return { type: 'done', turn: revisedTurn };
          }
          const turn: Turn = {
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            id: input.id, question: input.question, answer: normalized,
            ...(nextThinking ? { thinking: nextThinking } : {}),
            citations: usedCitations,
            createdAt,
          };
          const savedTurn = input.ephemeral ? turn : store.saveTurn(sourceId, turn, reading.source.kind === 'web' ? input.livePage : undefined);
          return { type: 'done', turn: savedTurn };
        }, true);
      });
      api.post('/synthesize', (request, reply) => {
        const answer = runtime.answer;
        if (!answer) throw new HttpError(503, '请先在设置中配置模型');
        const parsed = ask.parse(request.body);
        const mode = parsed.mode === 'distill' ? 'distill' as const : 'synthesize' as const;
        const input = { ...parsed, mode };
        const sourceId = id(request);
        const reading = store.reading(sourceId);
        const context = aiContext(reading, input);
        if (mode === 'distill' && !context.turnIds?.length) throw new HttpError(400, '请先完成问答再提炼知识卡');
        if (context.hash !== input.contextHash) throw new HttpError(409, '上下文已更新，请重新预览');
        return streamAI(reply, sourceId, signal => answer(input, context, signal), full => {
          const text = normalizeMathDelimiters(full);
          const provenance = context.turnIds ? {
            turnIds: context.turnIds,
            citations: context.citations.filter(citation => text.includes('[' + citation.id + ']')),
          } : undefined;
          return { type: 'done', note: text, provenance };
        }, false);
      });
      done();
    }, { prefix: '/sources/:id' });
  }, { prefix: '/v1' });
  return app;
}
