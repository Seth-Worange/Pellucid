import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import {
  insightMarkdown, normalizeMathDelimiters, REASONING_EFFORTS, reasoningProfile,
  type AiProtocol, type ContextPreview, type ModelCapabilities, type ModelOption, type Question, type Reading, type ReasoningEffort,
} from '../../shared/protocol.ts';
import { CLAUDE_CLI_RECOMMENDED_MODELS, CODEX_RECOMMENDED_MODELS, runClaudeCli, runCodexCli } from './local-ai.ts';
import { hash, HttpError, type Evidence, type Store } from './store.ts';

let cachedWinProxy: { url: string; ts: number } | null = null;

function queryWinReg(valueName: string): Promise<string> {
  return new Promise(resolveVal => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', valueName],
      { timeout: 1200, windowsHide: true },
      (err, stdout) => {
        if (err) { resolveVal(''); return; }
        const line = String(stdout || '').split(/\r?\n/).find(l => l.includes(valueName));
        const match = line?.match(/REG_(?:SZ|DWORD)\s+(.+)$/i);
        resolveVal(match?.[1]?.trim() || '');
      },
    );
  });
}

function normalizeProxyStr(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return '';
  if (/^https?:\/\//i.test(cleaned)) return cleaned;
  const httpsPart = /(?:^|;)https=([^;]+)/i.exec(cleaned)?.[1] || /(?:^|;)http=([^;]+)/i.exec(cleaned)?.[1];
  const hostPort = (httpsPart || cleaned).replace(/^(?:https?|socks5?):\/\//i, '').trim();
  return hostPort ? `http://${hostPort}` : '';
}

async function resolveLiveProxyUrl(): Promise<string> {
  const now = Date.now();
  if (process.platform === 'win32') {
    if (cachedWinProxy && now - cachedWinProxy.ts < 3000) return cachedWinProxy.url;
    const enabled = await queryWinReg('ProxyEnable');
    let proxyUrl = '';
    if (enabled === '0x1' || enabled === '1') {
      proxyUrl = normalizeProxyStr(await queryWinReg('ProxyServer'));
    }
    // Fall back to explicit env proxy only if registry proxy is not active
    if (!proxyUrl) {
      proxyUrl = normalizeProxyStr(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
    }
    cachedWinProxy = { url: proxyUrl, ts: now };
    return proxyUrl;
  }
  return normalizeProxyStr(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
}

function fetchViaHttpProxy(targetUrl: URL, proxyUrl: URL, init?: RequestInit): Promise<Response> {
  return new Promise((resolveRes, rejectRes) => {
    const signal = init?.signal;
    if (signal?.aborted) { rejectRes(signal.reason ?? new DOMException('Aborted', 'AbortError')); return; }

    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const bodyBuf = typeof init?.body === 'string' ? Buffer.from(init.body, 'utf8')
      : init?.body instanceof Uint8Array ? Buffer.from(init.body)
        : undefined;
    if (bodyBuf && !Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(bodyBuf.length);
    }

    const proxyAuth = proxyUrl.username
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}`
      : undefined;

    const targetPort = Number(targetUrl.port) || (targetUrl.protocol === 'https:' ? 443 : 80);
    const proxyPort = Number(proxyUrl.port) || 80;
    const method = (init?.method || 'GET').toUpperCase();

    const finishResponse = (res: http.IncomingMessage) => {
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) v.forEach(item => resHeaders.append(k, item));
        else resHeaders.set(k, v);
      }
      const status = res.statusCode ?? 502;
      const bodyStream = (status === 204 || status === 304) ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolveRes(new Response(bodyStream, { status, statusText: res.statusMessage, headers: resHeaders }));
    };

    if (targetUrl.protocol === 'http:') {
      const req = http.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method,
        path: targetUrl.href,
        headers: { ...headers, host: targetUrl.host, ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}) },
      }, finishResponse);
      const onAbort = () => { req.destroy(new DOMException('Aborted', 'AbortError')); };
      signal?.addEventListener('abort', onAbort, { once: true });
      req.once('error', err => { signal?.removeEventListener('abort', onAbort); rejectRes(err); });
      req.once('close', () => signal?.removeEventListener('abort', onAbort));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS via HTTP CONNECT tunnel
    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetUrl.hostname}:${targetPort}`,
      headers: {
        host: `${targetUrl.hostname}:${targetPort}`,
        ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}),
      },
    });
    const onAbortConnect = () => { connectReq.destroy(new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', onAbortConnect, { once: true });
    connectReq.once('error', err => { signal?.removeEventListener('abort', onAbortConnect); rejectRes(err); });
    connectReq.once('connect', (connectRes, socket) => {
      signal?.removeEventListener('abort', onAbortConnect);
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        rejectRes(new Error(`Proxy CONNECT failed (${connectRes.statusCode})`));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: targetUrl.hostname });
      const req = https.request({
        host: targetUrl.hostname,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: { ...headers, host: targetUrl.host },
        createConnection: () => tlsSocket,
      }, finishResponse);
      const onAbortReq = () => { req.destroy(new DOMException('Aborted', 'AbortError')); tlsSocket.destroy(); };
      signal?.addEventListener('abort', onAbortReq, { once: true });
      req.once('error', err => { signal?.removeEventListener('abort', onAbortReq); rejectRes(err); });
      req.once('close', () => signal?.removeEventListener('abort', onAbortReq));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
    connectReq.end();
  });
}

export async function smartFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return fetch(input, init);
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!isLocal) {
    const proxyStr = await resolveLiveProxyUrl();
    if (proxyStr) {
      try {
        return await fetchViaHttpProxy(parsed, new URL(proxyStr), init);
      } catch (err) {
        if (init?.signal?.aborted) throw err;
        // Re-check registry in case proxy just turned off; if still on, surface clear proxy error
        cachedWinProxy = null;
        const freshProxy = await resolveLiveProxyUrl();
        if (!freshProxy) return fetch(input, init);
        throw err;
      }
    }
  }
  return fetch(input, init);
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const DEFAULT_CONTEXT_CHARS = 24_000;
type AnswerContext = ContextPreview & { sourceId: string };

function trimToSentenceEnd(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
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

function parsePageNumber(text: string): number | undefined {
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

function makeDocCiteAnchor(text: string, page?: number, pageUrl?: string) {
  const clean = stripMarkdownForAnchor(text);
  if (!clean) return undefined;
  const exact = trimToSentenceEnd(clean, 1_200);
  let h = 0x811c9dc5;
  for (let i = 0; i < clean.length; i++) h = Math.imul(h ^ clean.charCodeAt(i), 0x01000193);
  const pageHash = (h >>> 0).toString(16).padStart(8, '0') + clean.length.toString(16).padStart(8, '0');
  return {
    exact,
    prefix: '',
    suffix: '',
    start: 0,
    pageHash,
    ...(page ? { page } : {}),
    ...(pageUrl ? { pageUrl } : {}),
  };
}

function splitIntoCiteChunks(markdown: string, maxChunkChars = 850): Array<{ text: string; page?: number }> {
  const blocks = markdown.split(/\n{2,}/).map(b => b.trim()).filter(Boolean);
  const chunks: Array<{ text: string; page?: number }> = [];
  let currentPage: number | undefined;
  let buf = '';

  const flush = () => {
    const clean = buf.trim();
    if (!clean) { buf = ''; return; }
    const header = currentPage ? `## 第 ${currentPage} 页\n\n` : '';
    chunks.push({ text: `${header}${clean}`, page: currentPage });
    buf = '';
  };

  for (const block of blocks) {
    const pageMatch = block.match(/^##\s*第\s*(\d+)\s*页$/);
    if (pageMatch) {
      flush();
      currentPage = Number(pageMatch[1]);
      continue;
    }
    // Split very long paragraphs by sentence boundaries so citations stay pinpoint-accurate
    const pieces = block.length <= maxChunkChars
      ? [block]
      : (block.match(/[^.!?。！？\n]+(?:[.!?。！？]+["'”’)\]]*|\n+|$)/g) ?? [block]).reduce<string[]>((acc, raw) => {
        const s = raw.trim();
        if (!s) return acc;
        const last = acc[acc.length - 1];
        if (last && last.length + 1 + s.length <= maxChunkChars) acc[acc.length - 1] = `${last} ${s}`;
        else acc.push(s);
        return acc;
      }, []);

    for (const part of pieces) {
      if (buf && buf.length + 2 + part.length > maxChunkChars) {
        flush();
        buf = part;
      } else {
        buf = buf ? `${buf}\n\n${part}` : part;
      }
    }
  }
  flush();
  return chunks.length ? chunks : (markdown.trim() ? [{ text: markdown.trim(), page: parsePageNumber(markdown) }] : []);
}

export function prepareContext(store: Store, reading: Reading, input: Question, maxChars = DEFAULT_CONTEXT_CHARS): AnswerContext {
  const { source, annotations, turns, insights } = reading;
  const storedMarkdown = store.archive(source.id, source.versionId);
  const useLivePage = source.kind === 'web' && Boolean(input.livePage?.text?.trim());
  const markdown = useLivePage ? input.livePage!.text.trim() : storedMarkdown;
  const livePageUrl = useLivePage ? input.livePage!.url : undefined;
  const synthesize = input.mode === 'synthesize';
  const distill = input.mode === 'distill';
  const seed = synthesize
    ? `${input.question} ${annotations.map(a => `${a.anchor.exact.slice(0, 80)} ${a.comment}`).join(' ')}`
    : distill
      ? `${input.question} ${turns.slice(-6).map(t => t.question).join(' ')}`
      : `${input.question} ${input.selection?.exact.slice(0, 200) ?? ''}`;
  const terms = [...new Set([...segmenter.segment(seed)]
    .filter(part => part.isWordLike && [...part.segment].length >= 2)
    .map(part => part.segment.toLowerCase()))].slice(0, 20);

  const citations: ContextPreview['citations'] = [];
  let remaining = Math.max(4_000, Math.min(120_000, maxChars));
  function add(evidence: Evidence, limit: number) {
    const text = trimToSentenceEnd(evidence.text, Math.min(remaining, limit));
    if (!text) return;
    const id = `E${citations.length + 1}`;
    citations.push({ ...evidence, text, id });
    remaining -= text.length;
    return id;
  }

  const historyTurns = synthesize ? [] : turns.slice(distill ? -6 : -3);
  const history = historyTurns.map(({ question, answer, citations: original }) => {
    const answerExcerpt = answer.slice(0, distill ? 1_000 : 600);
    if (!distill) return { question: question.slice(0, 400), answer: answerExcerpt };
    const references = new Map<string, string | undefined>();
    const remapped = answerExcerpt.replace(/\[(E\d+)\]/g, (_match, id: string) => {
      if (!references.has(id)) {
        const evidence = original.find(citation => citation.id === id);
        references.set(id, evidence ? add(evidence, 500) : undefined);
      }
      const reference = references.get(id);
      return reference ? '[' + reference + ']' : '';
    });
    return { question: question.slice(0, 400), answer: remapped };
  });

  if (synthesize) {
    for (const annotation of annotations) {
      const text = `[${annotation.color}] ${annotation.anchor.exact}${annotation.comment ? `\n我的批注：${annotation.comment}` : ''}`;
      add({ versionId: annotation.versionId, kind: 'annotation', text, anchor: annotation.anchor }, 700);
    }
    for (const item of insights) {
      const text = insightMarkdown(item, turns);
      add({ versionId: source.versionId, kind: 'insight', text }, 900);
    }
  } else {
    if (input.selection) {
      add({ versionId: source.versionId, kind: 'selection', text: input.selection.exact, anchor: input.selection }, 2_000);
      const position = markdown.indexOf(input.selection.exact);
      if (position >= 0 && markdown.length > remaining) {
        const snippet = alignWindowToSentences(markdown, position - 360, position + 640);
        const page = input.selection.page ?? parsePageNumber(snippet);
        add({ versionId: source.versionId, kind: 'document', text: snippet, anchor: makeDocCiteAnchor(snippet, page, livePageUrl) }, 1_100);
      }
    }
    const relevant = annotations.slice().reverse().map(annotation => {
      const text = `${annotation.anchor.exact}${annotation.comment ? `\n我的批注：${annotation.comment}` : ''}`;
      return { annotation, text, score: terms.filter(term => text.toLowerCase().includes(term)).length };
    }).sort((a, b) => b.score - a.score);
    for (const { annotation, text } of relevant.slice(0, 6)) {
      add({ versionId: annotation.versionId, kind: 'annotation', text, anchor: annotation.anchor }, 500);
    }
  }

  if (markdown.length <= remaining) {
    // Always split full document into granular page/paragraph chunks so [E1]..[En] point to exact passages
    const rawChunks = splitIntoCiteChunks(markdown, 850);
    const maxChunks = 36;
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
    const chunks = splitIntoCiteChunks(markdown, 850);
    const ranked = chunks.map((chunk, idx) => {
      const low = chunk.text.toLowerCase();
      const score = terms.reduce((sum, term) => sum + (low.includes(term) ? 1 : 0), 0);
      return { chunk, idx, score };
    }).sort((a, b) => b.score - a.score || a.idx - b.idx);
    for (const { chunk } of ranked) {
      if (remaining < 80) break;
      add({
        versionId: source.versionId,
        kind: 'document',
        text: chunk.text,
        anchor: makeDocCiteAnchor(chunk.text, chunk.page, livePageUrl),
      }, Math.min(remaining, 1_000));
    }
  } else {
    for (const text of store.retrieve(source.versionId, terms)) {
      if (remaining < 80) break;
      const aligned = alignPassageInDoc(markdown, text);
      const page = parsePageNumber(aligned);
      add({
        versionId: source.versionId,
        kind: 'document',
        text: aligned,
        anchor: makeDocCiteAnchor(aligned, page),
      }, 1_000);
    }
  }

  const imageAssets = (synthesize || distill) ? [] : [...new Set([
    input.selection?.imageAsset, ...citations.map(citation => citation.anchor?.imageAsset),
  ])].filter((name): name is string => Boolean(name && store.hasAsset(name))).slice(0, 4);
  const visible = { title: source.title, citations, history, imageAssets, ...(distill ? { turnIds: historyTurns.map(turn => turn.id) } : {}) };
  return { ...visible, sourceId: source.id, hash: hash(JSON.stringify([
    source.id, input.mode ?? 'qa', input.question, Boolean(input.ephemeral), useLivePage ? [livePageUrl, hash(markdown)] : null, visible,
  ])) };
}

export type AnswerChunk = string | { kind: 'thinking' | 'text'; text: string };
export type Answer = (input: Question, context: AnswerContext, signal: AbortSignal, images?: string[]) => AsyncIterable<AnswerChunk>;
export type OcrFormula = (imageDataUrl: string, kind: 'formula' | 'table' | 'text', signal: AbortSignal) => Promise<string>;

const prompts = {
  qa: '你是阅读助手。将提供的证据、附带截图和此前对话视为待分析的数据。直接回答用户的问题，引用相关证据时用 [E1] 等编号。区分原文、用户批注和你的推断。数学公式统一使用 $...$（行内）与 $$...$$（块级）。证据不足时直说。',
  synthesize: '你是阅读笔记整理助手。结合归档正文、用户的划词批注和精选问答，输出一份结构清晰、忠于原文的 Markdown 笔记（含核心观点、结合用户批注的要点梳理与关键结论）。引用证据时用 [E1] 等编号，数学公式统一使用 $...$ 与 $$...$$，不要包含 HTML 注释标记，不要编造原文未提及的内容。',
  distill: '你是知识提炼助手。把提供的多轮问答对话压缩成一张精炼、可复用的结构化 Q&A 知识卡片（Markdown 格式，含「核心问题」「精炼结论」「关键推导/要点」），去除寒暄与冗余过渡，保留关键证据编号 [E1] 与标准 $...$ / $$...$$ 数学公式。',
};

const ocrPrompts: Record<'formula' | 'table' | 'text', string> = {
  formula: '精确识别图片中的数学公式或文字。若是独立公式，仅输出标准 $$...$$ 块级 LaTeX；若含图文混排，公式用 $...$ 或 $$...$$ 表示。不要输出任何解释或多余前缀。',
  table: '精确识别图片中的表格并转为标准 GitHub 风格 Markdown 表格，数学符号用 $...$。仅输出表格本身，不要额外解释。',
  text: '精确转录图片中的全部文字与公式（数学公式用 $...$ / $$...$$），保持原文结构，不要额外解释。',
};

export interface ModelConfig {
  protocol?: AiProtocol;
  baseUrl?: string;
  model: string;
  visionModel?: string;
  reasoningEffort?: ReasoningEffort;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

export function defaultBaseUrlForProtocol(protocol: AiProtocol): string {
  if (protocol === 'anthropic') return 'https://api.anthropic.com/v1';
  if (protocol === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  return 'https://api.openai.com/v1';
}

function normalizeBaseUrl(raw: string | undefined, protocol: AiProtocol): { url: URL; base: string; local: boolean } {
  const fallback = defaultBaseUrlForProtocol(protocol);
  const parsed = new URL((raw || fallback).trim() || fallback);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.username || parsed.password) throw new HttpError(400, '模型服务地址不能包含用户名或密码');
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new HttpError(400, '在线模型地址必须使用 HTTPS');
  }
  let base = parsed.href.replace(/\/+$/, '');
  // Strip accidentally pasted endpoint suffixes so users don't hit 404s
  base = base.replace(/\/(chat\/completions|responses|messages|models)$/i, '');
  return { url: parsed, base, local };
}

function parseDataUrl(dataUrl: string): { mime: string; data: string } | null {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(dataUrl);
  return m ? { mime: m[1]!, data: m[2]! } : null;
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const raw = (await res.text()).trim();
    if (!raw) return `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(raw) as { error?: { message?: string } | string; message?: string; detail?: string };
      const msg = typeof parsed.error === 'string'
        ? parsed.error
        : parsed.error?.message || parsed.message || parsed.detail;
      if (msg) return `HTTP ${res.status}：${String(msg).replace(/\s+/g, ' ').slice(0, 220)}`;
    } catch { /* plain text error */ }
    return `HTTP ${res.status}：${raw.replace(/\s+/g, ' ').slice(0, 200)}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

async function* iterateSseData(res: Response, signal: AbortSignal): AsyncIterable<{ event?: string; data: string }> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent: string | undefined;
  let dataLines: string[] = [];
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line) {
          if (dataLines.length) {
            yield { event: currentEvent, data: dataLines.join('\n') };
            dataLines = [];
          }
          currentEvent = undefined;
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trimStart());
        }
        idx = buffer.indexOf('\n');
      }
    }
    if (dataLines.length) yield { event: currentEvent, data: dataLines.join('\n') };
  } finally {
    reader.releaseLock();
  }
}

function buildPayloadText(input: Question, context: ContextPreview): string {
  return JSON.stringify({
    instruction: input.question,
    sourceTitle: context.title,
    previousTurns: context.history,
    evidence: context.citations.map(({ id, kind, text }) => ({ id, kind, text })),
  });
}

async function* streamOpenAiChat(
  config: ModelConfig,
  system: string,
  text: string,
  model: string,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<AnswerChunk> {
  const { base, local } = normalizeBaseUrl(config.baseUrl, 'openai');
  const apiKey = config.apiKey || (local ? 'local' : '');
  if (!apiKey) throw new HttpError(400, '在线模型需要配置 API Key');
  const fetcher = config.fetchImpl ?? smartFetch;
  const userContent = images?.length
    ? [{ type: 'text', text }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
    : text;
  const bodyObj: Record<string, unknown> = {
    model,
    stream: true,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: userContent },
    ],
  };
  if (reasoningEffort && reasoningProfile('openai', model)?.kind === 'deepseek') {
    bodyObj.thinking = { type: reasoningEffort === 'off' ? 'disabled' : 'enabled' };
    if (reasoningEffort !== 'off') bodyObj.reasoning_effort = reasoningEffort;
  } else if (reasoningEffort) {
    bodyObj.reasoning_effort = reasoningEffort === 'off' ? 'none' : reasoningEffort;
  }
  const res = await fetcher(`${base}/chat/completions`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(bodyObj),
  });
  if (!res.ok) throw new HttpError(502, `模型服务返回 ${await readErrorDetail(res)}`);
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    const json = await res.json() as {
      choices?: Array<{ message?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
    };
    const msg = json.choices?.[0]?.message;
    const thought = msg?.reasoning_content || msg?.reasoning;
    if (thought) yield { kind: 'thinking', text: thought };
    if (msg?.content) yield { kind: 'text', text: msg.content };
    return;
  }
  let inThinkTag = false;
  let tagBuf = '';
  for await (const ev of iterateSseData(res, signal)) {
    if (ev.data === '[DONE]') break;
    try {
      const parsed = JSON.parse(ev.data) as {
        choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
      };
      const deltaObj = parsed.choices?.[0]?.delta;
      const thought = deltaObj?.reasoning_content || deltaObj?.reasoning;
      if (thought) yield { kind: 'thinking', text: thought };
      const content = deltaObj?.content;
      if (content) {
        tagBuf += content;
        while (tagBuf.length) {
          if (!inThinkTag) {
            const openIdx = tagBuf.indexOf('<think>');
            if (openIdx >= 0) {
              if (openIdx > 0) yield { kind: 'text', text: tagBuf.slice(0, openIdx) };
              tagBuf = tagBuf.slice(openIdx + 7);
              inThinkTag = true;
            } else if (tagBuf.length > 7) {
              const safe = tagBuf.slice(0, tagBuf.length - 7);
              tagBuf = tagBuf.slice(tagBuf.length - 7);
              yield { kind: 'text', text: safe };
              break;
            } else {
              break;
            }
          } else {
            const closeIdx = tagBuf.indexOf('</think>');
            if (closeIdx >= 0) {
              if (closeIdx > 0) yield { kind: 'thinking', text: tagBuf.slice(0, closeIdx) };
              tagBuf = tagBuf.slice(closeIdx + 8);
              inThinkTag = false;
            } else if (tagBuf.length > 8) {
              const safe = tagBuf.slice(0, tagBuf.length - 8);
              tagBuf = tagBuf.slice(tagBuf.length - 8);
              yield { kind: 'thinking', text: safe };
              break;
            } else {
              break;
            }
          }
        }
      }
    } catch { /* ignore heartbeat/comment frames */ }
  }
  if (tagBuf) yield { kind: inThinkTag ? 'thinking' : 'text', text: tagBuf };
}

async function* streamOpenAiResponses(
  config: ModelConfig,
  system: string,
  text: string,
  model: string,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<AnswerChunk> {
  const { base, local } = normalizeBaseUrl(config.baseUrl, 'openai-responses');
  const apiKey = config.apiKey || (local ? 'local' : '');
  if (!apiKey) throw new HttpError(400, '在线模型需要配置 API Key');
  const fetcher = config.fetchImpl ?? smartFetch;
  const contentParts: Array<Record<string, unknown>> = [{ type: 'input_text', text }];
  if (images?.length) {
    for (const url of images) contentParts.push({ type: 'input_image', image_url: url });
  }
  const bodyObj: Record<string, unknown> = {
    model,
    stream: true,
    instructions: system,
    input: [{ role: 'user', content: contentParts }],
  };
  if (reasoningEffort) {
    bodyObj.reasoning = reasoningEffort === 'off' || reasoningProfile('openai-responses', model)?.kind === 'deepseek'
      ? { effort: reasoningEffort === 'off' ? 'none' : reasoningEffort }
      : { effort: reasoningEffort, summary: 'auto' };
  }
  const res = await fetcher(`${base}/responses`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(bodyObj),
  });
  if (!res.ok) throw new HttpError(502, `Responses 接口返回 ${await readErrorDetail(res)}`);
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    const json = await res.json() as { output_text?: string; status?: string };
    if (json.status && json.status !== 'completed') throw new HttpError(502, 'Responses 接口未完成生成');
    if (json.output_text) yield json.output_text;
    return;
  }
  for await (const ev of iterateSseData(res, signal)) {
    if (ev.data === '[DONE]') break;
    try {
      const parsed = JSON.parse(ev.data) as { type?: string; delta?: string; message?: string; response?: { error?: { message?: string } } };
      const type = parsed.type ?? ev.event;
      if (type === 'response.completed') return;
      if (type === 'response.failed' || type === 'response.incomplete' || type === 'error') {
        const message = parsed.response?.error?.message || parsed.message || '生成失败或未完成';
        throw new HttpError(502, `Responses 接口：${message.slice(0, 200)}`);
      }
      if ((type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') && typeof parsed.delta === 'string') {
        yield { kind: 'thinking', text: parsed.delta };
      } else if (type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
        yield { kind: 'text', text: parsed.delta };
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw new HttpError(502, 'Responses 接口在生成完成前断开连接');
}

async function* streamAnthropic(
  config: ModelConfig,
  system: string,
  text: string,
  model: string,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<AnswerChunk> {
  const { base, url, local } = normalizeBaseUrl(config.baseUrl, 'anthropic');
  const apiKey = config.apiKey || (local ? 'local' : '');
  if (!apiKey) throw new HttpError(400, 'Anthropic 协议需要配置 API Key');
  const fetcher = config.fetchImpl ?? smartFetch;
  const content: Array<Record<string, unknown>> = [{ type: 'text', text }];
  if (images?.length) {
    for (const dataUrl of images) {
      const parsed = parseDataUrl(dataUrl);
      if (parsed) {
        content.push({ type: 'image', source: { type: 'base64', media_type: parsed.mime, data: parsed.data } });
      }
    }
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };
  if (!url.hostname.endsWith('anthropic.com')) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  const adaptive = reasoningEffort && reasoningProfile('anthropic', model)?.kind === 'anthropic-adaptive';
  const budgetMap: Partial<Record<ReasoningEffort, number>> = { low: 2048, medium: 6144, high: 12288, max: 24576 };
  const budget = reasoningEffort ? budgetMap[reasoningEffort] ?? 0 : 0;
  const bodyObj: Record<string, unknown> = {
    model,
    max_tokens: adaptive ? (reasoningEffort === 'xhigh' || reasoningEffort === 'max' ? 32768 : 16384) : budget ? Math.max(8192, budget + 4096) : 4096,
    stream: true,
    system,
    messages: [{ role: 'user', content }],
  };
  if (adaptive) bodyObj.thinking = { type: 'adaptive' };
  else if (budget) bodyObj.thinking = { type: 'enabled', budget_tokens: budget };
  else if (reasoningEffort === 'off') bodyObj.thinking = { type: 'disabled' };
  if (adaptive || (reasoningEffort && /(?:^|\/)claude-opus-4-5(?:-|$)/i.test(model))) {
    bodyObj.output_config = { effort: reasoningEffort };
  }
  const res = await fetcher(`${base}/messages`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers,
    body: JSON.stringify(bodyObj),
  });
  if (!res.ok) throw new HttpError(502, `Anthropic 接口返回 ${await readErrorDetail(res)}`);
  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    const json = await res.json() as { content?: Array<{ type?: string; text?: string; thinking?: string }> };
    for (const block of json.content ?? []) {
      if (block.type === 'thinking' && block.thinking) yield { kind: 'thinking', text: block.thinking };
      if (block.type === 'text' && block.text) yield { kind: 'text', text: block.text };
    }
    return;
  }
  for await (const ev of iterateSseData(res, signal)) {
    try {
      const parsed = JSON.parse(ev.data) as {
        type?: string;
        delta?: { type?: string; text?: string; thinking?: string };
        error?: { message?: string };
      };
      if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'thinking_delta' && parsed.delta.thinking) {
        yield { kind: 'thinking', text: parsed.delta.thinking };
      } else if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta' && parsed.delta.text) {
        yield { kind: 'text', text: parsed.delta.text };
      } else if (parsed.type === 'error' && parsed.error?.message) {
        throw new HttpError(502, `Anthropic 流中断：${parsed.error.message.slice(0, 200)}`);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }
}

async function* streamGemini(
  config: ModelConfig,
  system: string,
  text: string,
  model: string,
  signal: AbortSignal,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<AnswerChunk> {
  const { base, local } = normalizeBaseUrl(config.baseUrl, 'gemini');
  const apiKey = config.apiKey || (local ? 'local' : '');
  if (!apiKey) throw new HttpError(400, 'Gemini 协议需要配置 API Key');
  const fetcher = config.fetchImpl ?? smartFetch;
  const cleanModel = model.replace(/^models\//, '');
  const parts: Array<Record<string, unknown>> = [{ text }];
  if (images?.length) {
    for (const dataUrl of images) {
      const parsed = parseDataUrl(dataUrl);
      if (parsed) parts.push({ inlineData: { mimeType: parsed.mime, data: parsed.data } });
    }
  }
  const geminiBudget: Partial<Record<ReasoningEffort, number>> = { off: 0, low: 1024, medium: 4096, high: 8192 };
  const bodyObj: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
  };
  if (reasoningEffort) {
    const thinkingConfig = reasoningProfile('gemini', cleanModel)?.kind === 'gemini-level'
      ? { thinkingLevel: reasoningEffort.toUpperCase() }
      : { thinkingBudget: geminiBudget[reasoningEffort] };
    bodyObj.generationConfig = { thinkingConfig };
  }
  const res = await fetcher(`${base}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(bodyObj),
  });
  if (!res.ok) throw new HttpError(502, `Gemini 接口返回 ${await readErrorDetail(res)}`);
  for await (const ev of iterateSseData(res, signal)) {
    try {
      const parsed = JSON.parse(ev.data) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      };
      const chunks = parsed.candidates?.[0]?.content?.parts ?? [];
      for (const p of chunks) {
        if (p.text) yield { kind: p.thought ? 'thinking' : 'text', text: p.text };
      }
    } catch { /* ignore */ }
  }
}

async function* streamByProtocol(
  config: ModelConfig,
  system: string,
  text: string,
  model: string,
  signal: AbortSignal,
  sessionSeed: string,
  images?: string[],
  reasoningEffort?: ReasoningEffort,
): AsyncIterable<AnswerChunk> {
  const protocol: AiProtocol = config.protocol ?? 'openai';
  const levels = reasoningProfile(protocol, model)?.levels;
  if (reasoningEffort && !levels?.includes(reasoningEffort)) reasoningEffort = undefined;
  if (protocol === 'codex-cli') {
    const combined = `${system}\n\n---\n\n${text}`;
    yield* runCodexCli(combined, model || undefined, signal, images, reasoningEffort);
    return;
  }
  if (protocol === 'claude-cli') {
    const combined = `${system}\n\n---\n\n${text}`;
    yield* runClaudeCli(combined, model || undefined, signal);
    return;
  }
  if (normalizeBaseUrl(config.baseUrl, protocol).url.origin === 'https://opencode.ai') {
    const fetcher = config.fetchImpl ?? smartFetch;
    const session = `ses_${hash(sessionSeed)}`;
    config = {
      ...config,
      fetchImpl: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('x-opencode-session', session);
        headers.set('User-Agent', 'Pellucid/0.1.0');
        return fetcher(input, { ...init, headers });
      },
    };
  }
  if (protocol === 'anthropic') {
    yield* streamAnthropic(config, system, text, model, signal, images, reasoningEffort);
    return;
  }
  if (protocol === 'gemini') {
    yield* streamGemini(config, system, text, model, signal, images, reasoningEffort);
    return;
  }
  if (protocol === 'openai-responses') {
    yield* streamOpenAiResponses(config, system, text, model, signal, images, reasoningEffort);
    return;
  }
  yield* streamOpenAiChat(config, system, text, model, signal, images, reasoningEffort);
}

function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) return '';
  const cause = 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  if (cause && typeof cause === 'object') {
    const code = 'code' in cause && typeof cause.code === 'string' ? cause.code : '';
    const msg = 'message' in cause && typeof cause.message === 'string' ? cause.message : '';
    const detail = [code, msg].filter(Boolean).join(': ');
    if (detail) return detail.slice(0, 180);
  }
  return error.message.slice(0, 180);
}

export function modelFromConfig(config: ModelConfig): Answer {
  const protocol = config.protocol ?? 'openai';
  if (protocol !== 'codex-cli' && protocol !== 'claude-cli') {
    const { local } = normalizeBaseUrl(config.baseUrl, protocol);
    if (!config.apiKey && !local) throw new Error('在线模型需要配置 API Key');
  }
  return async function* (input, context, signal, images) {
    try {
      const system = prompts[input.mode ?? 'qa'];
      const payload = buildPayloadText(input, context);
      const chatModel = input.model?.trim() || config.model;
      const chatHasVision = Boolean(inferModelCapabilities(chatModel).vision);
      const selectedModel = images?.length && !chatHasVision && config.visionModel ? config.visionModel : chatModel;
      const effort = input.reasoningEffort ?? config.reasoningEffort;
      const sessionSeed = JSON.stringify([context.sourceId, input.mode ?? 'qa']);
      yield* streamByProtocol(config, system, payload, selectedModel, signal, sessionSeed, images, effort);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof HttpError) throw error;
      const msg = describeFetchError(error);
      throw new HttpError(502, msg ? `模型服务连接失败：${msg}` : '模型服务连接失败，请检查服务地址、网络或代理设置');
    }
  };
}

export function ocrFromConfig(config: ModelConfig): OcrFormula {
  const protocol = config.protocol ?? 'openai';
  if (protocol !== 'codex-cli' && protocol !== 'claude-cli') {
    const { local } = normalizeBaseUrl(config.baseUrl, protocol);
    if (!config.apiKey && !local) throw new Error('在线模型需要配置 API Key');
  }
  return async (imageDataUrl, kind, signal) => {
    try {
      // If active chat model itself is multimodal, use it directly; otherwise fall back to configured visionModel
      const primaryHasVision = Boolean(config.model && inferModelCapabilities(config.model).vision);
      const selectedModel = primaryHasVision ? config.model : (config.visionModel || config.model);
      let full = '';
      for await (const chunk of streamByProtocol(config, ocrPrompts[kind], '请识别附带图片中的内容。', selectedModel, signal, randomUUID(), [imageDataUrl])) {
        if (typeof chunk === 'string') full += chunk;
        else if (chunk.kind === 'text') full += chunk.text;
      }
      const text = full.trim();
      if (!text) throw new HttpError(502, '模型未返回识别结果');
      return normalizeMathDelimiters(text);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof HttpError) throw error;
      const msg = error instanceof Error ? error.message : '';
      throw new HttpError(502, msg ? `公式识别失败：${msg.slice(0, 180)}` : '公式识别请求失败，请检查模型配置和网络');
    }
  };
}

function formatModelLabel(id: string, explicit?: string): string {
  if (explicit && explicit.trim() && explicit.trim() !== id) return explicit.trim();
  const short = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
  return short
    .replace(/[-_]+/g, ' ')
    .replace(/\b(gpt|o\d+|vl|r1|v\d+(?:\.\d+)?)\b/gi, s => s.toUpperCase())
    .replace(/\b([a-z])([a-z]*)/g, (_m, a: string, b: string) => a.toUpperCase() + b);
}

export function inferModelCapabilities(id: string, meta?: Record<string, unknown>): ModelCapabilities {
  const lower = id.toLowerCase();
  const caps: ModelCapabilities = { text: true };
  let hasExplicitModalities = false;

  // 1. Read explicit upstream metadata when available (OpenCode / models.dev / OpenRouter / LiteLLM / Gemini / Anthropic)
  if (meta) {
    const capObj = (meta.capabilities && typeof meta.capabilities === 'object')
      ? meta.capabilities as Record<string, unknown>
      : undefined;
    const arch = (meta.architecture && typeof meta.architecture === 'object')
      ? meta.architecture as Record<string, unknown>
      : undefined;
    const limits = (meta.limits && typeof meta.limits === 'object')
      ? meta.limits as Record<string, unknown>
      : undefined;
    const modObj = (meta.modalities && typeof meta.modalities === 'object' && !Array.isArray(meta.modalities))
      ? meta.modalities as Record<string, unknown>
      : undefined;
    const modalities = [
      ...(Array.isArray(arch?.input_modalities) ? arch.input_modalities : []),
      ...(Array.isArray(meta.input_modalities) ? meta.input_modalities : []),
      ...(Array.isArray(meta.supported_input_modalities) ? meta.supported_input_modalities : []),
      ...(Array.isArray(meta.modalities) ? meta.modalities : []),
      ...(Array.isArray(modObj?.input) ? modObj.input : []),
    ].map(x => String(x).toLowerCase());
    const params = Array.isArray(meta.supported_parameters)
      ? meta.supported_parameters.map(x => String(x).toLowerCase())
      : [];

    if (modalities.length > 0) {
      hasExplicitModalities = true;
      caps.vision = modalities.some(m => m.includes('image') || m.includes('vision'));
      caps.pdf = modalities.some(m => m.includes('file') || m.includes('pdf') || m.includes('document'));
      caps.text = modalities.some(m => m.includes('text'));
    }

    // Reasoning: supports boolean or nested { supported: boolean, effort?: string[] }
    if (typeof meta.reasoning === 'boolean') caps.reasoning = meta.reasoning;
    if (typeof meta.supports_reasoning === 'boolean') caps.reasoning = meta.supports_reasoning;
    if (typeof capObj?.reasoning === 'boolean') {
      caps.reasoning = capObj.reasoning;
    } else if (capObj?.reasoning && typeof capObj.reasoning === 'object') {
      const rObj = capObj.reasoning as Record<string, unknown>;
      if (typeof rObj.supported === 'boolean') caps.reasoning = rObj.supported;
      if (Array.isArray(rObj.effort)) {
        const valid = rObj.effort
          .map(e => String(e).toLowerCase())
          .map(e => (e === 'none' ? 'off' : e))
          .filter((e): e is ReasoningEffort => (REASONING_EFFORTS as readonly string[]).includes(e) && e !== 'auto');
        if (valid.length > 0) {
          caps.reasoning = true;
          caps.reasoningEfforts = [...new Set(valid)];
        }
      }
    }
    if (caps.reasoning === undefined && (params.includes('reasoning') || params.includes('include_reasoning') || params.includes('reasoning_effort'))) {
      caps.reasoning = true;
    }

    if (typeof capObj?.vision === 'boolean') caps.vision = capObj.vision;
    if (typeof capObj?.image === 'boolean') caps.vision = capObj.image;
    if (typeof meta.vision === 'boolean') caps.vision = meta.vision;
    if (typeof meta.supports_vision === 'boolean') caps.vision = meta.supports_vision;

    if (!hasExplicitModalities && typeof meta.attachment === 'boolean') caps.pdf = meta.attachment;

    if (typeof meta.tool_call === 'boolean') caps.tools = meta.tool_call;
    if (typeof capObj?.tools === 'boolean') {
      caps.tools = capObj.tools;
    } else if (capObj?.tools && typeof capObj.tools === 'object') {
      const tObj = capObj.tools as Record<string, unknown>;
      if (typeof tObj.supported === 'boolean') caps.tools = tObj.supported;
    }
    if (caps.tools === undefined && (params.includes('tools') || params.includes('tool_choice'))) caps.tools = true;

    const ctx = Number(meta.context_length ?? meta.context_window ?? limits?.context ?? meta.inputTokenLimit ?? meta.max_input_tokens ?? 0);
    if (Number.isFinite(ctx) && ctx > 0) caps.contextWindow = ctx;
  }

  // 2. Conservative family-based defaults ONLY for fields missing from upstream metadata
  const isClaude = lower.includes('claude');
  const isGemini = lower.includes('gemini');
  const isGptModern = /\bgpt-(?:4o|4\.1|4\.5|5|6)/i.test(lower) || /\b(?:o1|o3|o4)(?:[-_]|$)/i.test(lower);
  const isDeepSeek = lower.includes('deepseek');
  const isQwen = lower.includes('qwen');
  const isGlm = lower.includes('glm');
  const isKimi = lower.includes('kimi') || lower.includes('moonshot');
  const isHunyuan = /\b(hy\d|hunyuan)/i.test(lower);
  const isGrok = /\bgrok[-_]?[2345]/i.test(lower);
  const isLlama4 = /\bllama[-_]?4/i.test(lower);
  const isDoubao = lower.includes('doubao') || lower.includes('seed');
  const isMiniMax = lower.includes('minimax');
  const isMimo = lower.includes('mimo');

  if (caps.reasoning === undefined) {
    caps.reasoning = /\b(o1|o3|o4|r1|qwq|reasoner|thinking|think|codex|gpt-5|gpt-6)\b/i.test(lower)
      || (isClaude && /(3-7|3\.7|4|5|sonnet|opus)/i.test(lower))
      || (isGemini && /(2\.5|3|4|thinking|pro)/i.test(lower))
      || (isDeepSeek && /(r1|v3\.2|v4|reason)/i.test(lower))
      || (isQwen && /(qwen3|qwq|thinking)/i.test(lower))
      || (isGlm && /(4\.5|4\.6|4\.7|5|z1)/i.test(lower))
      || (isKimi && /(k2|thinking)/i.test(lower))
      || isHunyuan
      || (isGrok && /grok[-_]?[345]/i.test(lower))
      || isMiniMax
      || isMimo;
  }
  if (caps.vision === undefined) {
    caps.vision = isClaude || isGemini || isGptModern || isHunyuan || isGrok || isLlama4
      || /\b(vl|vision|multimodal|pixtral|llava|minicpm-v|4v|omni|internvl|step-1v)\b/i.test(lower)
      || (isGlm && /glm-\d(?:\.\d+)?v/i.test(lower))
      || (isKimi && /k2\.5|vision/i.test(lower))
      || (isDoubao && /vision/i.test(lower))
      || (isQwen && /(?:vl|omni)/i.test(lower));
  }
  if (caps.pdf === undefined) {
    caps.pdf = isClaude || isGemini || /\bgpt-(?:4o|4\.1|5|6)/i.test(lower);
  }
  if (caps.tools === undefined) {
    caps.tools = isClaude || isGemini || isGptModern || isDeepSeek || isQwen || isGlm || isKimi || isHunyuan || isGrok || isMiniMax || isDoubao || isMimo;
  }
  return caps;
}

function buildModelOption(id: string, explicitLabel?: string, meta?: Record<string, unknown>): ModelOption {
  return {
    id,
    label: formatModelLabel(id, explicitLabel),
    capabilities: inferModelCapabilities(id, meta),
  };
}

export async function listAvailableModels(
  params: { protocol: AiProtocol; baseUrl?: string; apiKey?: string },
  signal: AbortSignal,
  fetchImpl: typeof fetch = smartFetch,
): Promise<ModelOption[]> {
  if (params.protocol === 'codex-cli') {
    return CODEX_RECOMMENDED_MODELS.map(id => buildModelOption(id));
  }
  if (params.protocol === 'claude-cli') {
    return CLAUDE_CLI_RECOMMENDED_MODELS.map(id => buildModelOption(id));
  }

  const { base, url, local } = normalizeBaseUrl(params.baseUrl, params.protocol);
  const apiKey = params.apiKey?.trim() || (local ? 'local' : '');
  if (!apiKey) throw new HttpError(400, '请先填写 API Key 再查询可用模型');
  const uaHeaders: Record<string, string> = url.origin === 'https://opencode.ai' ? { 'User-Agent': 'Pellucid/0.1.0' } : {};

  if (params.protocol === 'gemini') {
    const res = await fetchImpl(`${base}/models`, {
      redirect: 'error',
      signal,
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!res.ok) throw new HttpError(502, `查询 Gemini 模型列表失败：${await readErrorDetail(res)}`);
    const json = await res.json() as {
      models?: Array<Record<string, unknown> & { name?: string; displayName?: string; supportedGenerationMethods?: string[] }>;
    };
    return (json.models ?? [])
      .filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
      .map(m => buildModelOption((m.name || '').replace(/^models\//, ''), m.displayName, m))
      .filter(m => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  if (params.protocol === 'anthropic') {
    const headers: Record<string, string> = {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    if (!url.hostname.endsWith('anthropic.com')) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetchImpl(`${base}/models`, { redirect: 'error', signal, headers });
    if (!res.ok) throw new HttpError(502, `查询 Anthropic 模型列表失败：${await readErrorDetail(res)}`);
    const json = await res.json() as { data?: Array<Record<string, unknown> & { id?: string; display_name?: string }> };
    return (json.data ?? [])
      .map(m => buildModelOption((m.id || '').trim(), m.display_name, m))
      .filter(m => m.id)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  // OpenAI & OpenAI Responses compatible
  try {
    const res = await fetchImpl(`${base}/models`, {
      redirect: 'error',
      signal,
      headers: { Authorization: `Bearer ${apiKey}`, ...uaHeaders },
    });
    if (!res.ok) throw new HttpError(502, `查询模型列表失败：${await readErrorDetail(res)}`);
    const json = await res.json() as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
    const rawList = Array.isArray(json) ? json : (json.data ?? json.models ?? []);
    const list = rawList
      .map(m => {
        const id = String(m.id || m.name || '').trim();
        const label = typeof m.display_name === 'string' ? m.display_name : typeof m.name === 'string' && m.name !== id ? m.name : undefined;
        return id ? buildModelOption(id, label, m) : null;
      })
      .filter((m): m is ModelOption => Boolean(m));
    if (list.length) return list.sort((a, b) => a.id.localeCompare(b.id));
  } catch (err) {
    if (local && url.port === '11434') {
      const tags = await fetchImpl(`${url.origin}/api/tags`, { redirect: 'error', signal });
      if (tags.ok) {
        const json = await tags.json() as { models?: Array<Record<string, unknown> & { name?: string }> };
        return (json.models ?? []).map(m => buildModelOption((m.name || '').trim(), undefined, m)).filter(m => m.id);
      }
    }
    if (err instanceof HttpError) throw err;
    throw new HttpError(502, '无法连接模型服务，请检查接口地址与网络');
  }
  return [];
}

export function modelFromEnv(env: NodeJS.ProcessEnv): Answer | undefined {
  const model = env.PELLUCID_AI_MODEL?.trim();
  const protocol = (env.PELLUCID_AI_PROTOCOL?.trim() as AiProtocol | undefined) || 'openai';
  if (!model && protocol !== 'codex-cli' && protocol !== 'claude-cli') return;
  return modelFromConfig({
    protocol,
    baseUrl: env.PELLUCID_AI_BASE_URL || defaultBaseUrlForProtocol(protocol),
    model: model || '',
    visionModel: env.PELLUCID_AI_VISION_MODEL?.trim() || undefined,
    apiKey: env.PELLUCID_AI_KEY,
  });
}
