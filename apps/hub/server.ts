import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import cors from '@fastify/cors';
import Fastify, { type FastifyReply } from 'fastify';
import { z } from 'zod';
import { HIGHLIGHT_COLORS, HUB_URL, MAX_ARCHIVE_CHARS, MAX_NOTE_CHARS, MAX_QUOTE_CHARS, sourceUrl } from '../../shared/protocol.ts';
import type { AnswerEvent, SynthesizeEvent, Turn } from '../../shared/protocol.ts';
import { prepareContext, type Answer } from './ai.ts';
import { exportMarkdown } from './export.ts';
import { exportNotion, type NotionConfig } from './notion.ts';
import { HttpError, openStore } from './store.ts';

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
const question = z.object({
  id: uuid, question: z.string().trim().min(1).max(4_000),
  selection: anchor.optional(), mode: z.enum(['qa', 'synthesize']).optional(),
});
const ask = question.extend({ contextHash: z.string().regex(/^[a-f0-9]{64}$/) });
const note = z.object({ body: z.string().max(MAX_NOTE_CHARS), baseRevision: z.number().int().nonnegative() });
const publishNote = z.object({ revision: z.number().int().positive() });

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
};

export interface HubOptions {
  token: string;
  dataDir: string;
  vault?: string;
  answer?: Answer;
  maxContextChars?: number;
  workbenchDir?: string;
  notion?: NotionConfig;
}

const sse = (value: AnswerEvent | SynthesizeEvent) => `data: ${JSON.stringify(value)}\n\n`;
const eventType = 'text/event-stream; charset=utf-8';

export function createHub(options: HubOptions) {
  const app = Fastify({ bodyLimit: 30 * 1024 * 1024 });
  const store = openStore(options.dataDir);
  const token = Buffer.from(`Bearer ${options.token}`);
  const running = new Set<string>();
  const notionExports = new Set<string>();
  const workbenchDir = options.workbenchDir ? resolve(options.workbenchDir) : undefined;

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
    return reply.header('X-Pellucid-Proof', proof).code(204).send();
  });
  app.get('/assets/:file', (request, reply) => {
    const { file } = z.object({ file: z.string().regex(/^[a-zA-Z0-9._-]+$/) }).parse(request.params);
    return sendWorkbenchFile(reply, join('assets', file));
  });

  function streamAI(
    reply: FastifyReply, sourceId: string,
    run: (signal: AbortSignal) => AsyncIterable<string>,
    finish: (full: string) => AnswerEvent | SynthesizeEvent,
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
      try {
        for await (const chunk of run(signal)) {
          signal.throwIfAborted();
          const text = chunk.slice(0, 32_000 - full.length);
          full += text;
          if (text) yield sse({ type: 'delta', text });
          if (full.length >= 32_000) break;
        }
        signal.throwIfAborted();
        if (!full.trim()) throw new HttpError(502, '模型没有返回文字');
        yield sse(finish(full));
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
    api.get('/status', () => ({ aiEnabled: Boolean(options.answer), notionEnabled: Boolean(options.notion) }));
    api.get('/sources', request => {
      const { q, kind } = z.object({ q: z.string().max(200).optional(), kind: z.string().max(20).optional() }).parse(request.query);
      return { sources: store.listSources(q, kind) };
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
    api.post('/captures', request => ({ source: store.capture(capture.parse(request.body)) }));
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
      api.get('/pdf', (request, reply) => reply.type('application/pdf').send(store.readPdfBinary(id(request))));
      api.delete('/', request => {
        const sourceId = id(request);
        if (notionExports.has(sourceId)) throw new HttpError(409, '请等待 Notion 同步完成');
        store.deleteSource(sourceId);
        return { deleted: true };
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
        return { source: store.updateArchive(id(request), markdown, baseVersion) };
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
      api.delete('/insights/:insightId', request => {
        const { insightId } = z.object({ insightId: uuid }).parse(request.params);
        return { reading: store.deleteInsight(id(request), insightId) };
      });
      api.put('/note', (request, reply) => {
        const { body, baseRevision } = note.parse(request.body);
        const result = store.saveNote(id(request), body, baseRevision);
        if (!result.saved) return reply.code(409).send({ ...result, message: '笔记已在另一个窗口更新' });
        return result;
      });
      api.post('/export', request => {
        const { revision } = publishNote.parse(request.body);
        const source = store.source(id(request));
        return exportMarkdown(store, source, store.noteForPublication(source.id, revision), options.dataDir, options.vault);
      });
      api.post('/export/notion', async request => {
        if (!options.notion) throw new HttpError(503, '请先在 .env 配置 PELLUCID_NOTION_TOKEN 与 PELLUCID_NOTION_PARENT_ID');
        const { revision } = publishNote.parse(request.body);
        const sourceId = id(request);
        if (notionExports.has(sourceId)) throw new HttpError(409, '此笔记正在同步到 Notion');
        notionExports.add(sourceId);
        try {
          return await exportNotion(store, store.source(sourceId), store.noteForPublication(sourceId, revision), options.notion);
        } finally {
          notionExports.delete(sourceId);
        }
      });
      api.post('/context', request => {
        if (!options.answer) throw new HttpError(503, '请先配置模型并重启 Pellucid');
        return prepareContext(store, store.reading(id(request)), question.parse(request.body), options.maxContextChars);
      });
      api.post('/ask', (request, reply) => {
        const answer = options.answer;
        if (!answer) throw new HttpError(503, '请先配置模型并重启 Pellucid');
        const input = ask.parse(request.body);
        const sourceId = id(request);
        const reading = store.reading(sourceId);
        const existing = reading.turns.find(turn => turn.id === input.id);
        if (existing?.question === input.question) return reply.type(eventType).send(sse({ type: 'done', turn: existing }));
        if (existing || store.hasTurn(input.id)) throw new HttpError(409, '该问答标识已被使用');
        const context = prepareContext(store, reading, input, options.maxContextChars);
        if (context.hash !== input.contextHash) throw new HttpError(409, '上下文已更新，请重新预览');
        const images = context.imageAssets.map(name => {
          const image = store.readAssetDataUrl(name);
          if (!image) throw new HttpError(409, '截图已变更，请重新预览');
          return image;
        });
        return streamAI(reply, sourceId, signal => answer(input, context, signal, images), full => {
          const turn: Turn = {
            id: input.id, question: input.question, answer: full,
            citations: context.citations.filter(citation => full.includes(`[${citation.id}]`)),
          };
          store.saveTurn(sourceId, turn);
          return { type: 'done', turn };
        });
      });
      api.post('/synthesize', (request, reply) => {
        const answer = options.answer;
        if (!answer) throw new HttpError(503, '请先配置模型并重启 Pellucid');
        const input = { ...ask.parse(request.body), mode: 'synthesize' as const };
        const sourceId = id(request);
        const reading = store.reading(sourceId);
        const context = prepareContext(store, reading, input, options.maxContextChars);
        if (context.hash !== input.contextHash) throw new HttpError(409, '上下文已更新，请重新预览');
        return streamAI(reply, sourceId, signal => answer(input, context, signal), full => ({ type: 'done', note: full }));
      });
      done();
    }, { prefix: '/sources/:id' });
  }, { prefix: '/v1' });
  return app;
}
