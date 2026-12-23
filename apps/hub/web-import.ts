import { MAX_ARCHIVE_CHARS, sourceUrl } from '../../shared/protocol.ts';
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { HttpError } from './store.ts';
import { fetchViaHttpProxy, smartFetch } from './ai.ts';
import { resolveLiveProxyUrl } from './proxy.ts';

const MAX_HTML_BYTES = 6 * 1024 * 1024;
const MAX_PDF_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TITLE_SAMPLE_BYTES = 65_536;
const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(network, prefix);
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(network, prefix, 'ipv6');
}

function getHtmlAttr(tag: string, name: string): string {
  const re = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const m = re.exec(tag);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
}

function pickImageSrc(tag: string): string {
  const attrs = ['data-original', 'data-src', 'data-lazy-src', 'data-actualsrc', 'src'];
  for (const attr of attrs) {
    const val = decodeHtmlEntities(getHtmlAttr(tag, attr));
    if (!val || /^javascript:/i.test(val)) continue;
    if (/^data:image\//i.test(val)) {
      if (val.length > 160 && !val.includes('R0lGODlhAQAB')) return val;
      continue;
    }
    if (!/^data:/i.test(val)) return val;
  }
  const srcset = decodeHtmlEntities(getHtmlAttr(tag, 'data-srcset') || getHtmlAttr(tag, 'srcset'));
  if (srcset) {
    const first = srcset.split(',')[0]?.trim().split(/\s+/)[0] || '';
    if (first && !/^data:/i.test(first)) return first;
  }
  return '';
}

function fallbackTitleFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const segs = u.pathname.split('/').filter(Boolean);
    const last = segs.pop();
    if (last) return `${decodeURIComponent(last)} · ${u.hostname}`;
    return u.hostname;
  } catch {
    return '网页资料';
  }
}

const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

function detectImageMime(bytes: Uint8Array, contentType: string, rawUrl = ''): string {
  const ct = contentType.split(';')[0]?.trim().toLowerCase() || '';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (ct === 'image/svg+xml' || ct.startsWith('image/')) return ct;
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 512))).replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  if ((!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream') && rawUrl) {
    try {
      const pathname = new URL(rawUrl).pathname.toLowerCase();
      for (const [ext, mime] of Object.entries(IMAGE_EXT_MIME)) {
        if (pathname.endsWith(ext)) return mime;
      }
    } catch { /* ignore */ }
  }
  return '';
}

function isPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (isIP(h) === 4) return blocked.check(h);
  if (isIP(h) === 6) return !globalIPv6.check(h, 'ipv6') || blocked.check(h, 'ipv6');
  return false;
}

function validatePublicUrl(raw: string): URL {
  let normalized: string;
  try {
    const original = new URL(raw.trim());
    if (original.username || original.password) throw new Error('embedded credentials');
    normalized = sourceUrl(raw.trim());
  } catch {
    throw new HttpError(400, '请输入有效的 http:// 或 https:// 网页链接');
  }
  const u = new URL(normalized);
  if (isPrivateHost(u.hostname)) {
    throw new HttpError(400, '出于安全限制，不支持直接抓取局域网或本机地址');
  }
  return u;
}

async function fetchPublicPage(url: URL, init: RequestInit): Promise<Response> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literal = isIP(hostname);
  let addresses = literal ? [{ address: hostname, family: literal }] : await lookup(hostname, { all: true });
  // Some desktop proxies answer every hostname with a synthetic benchmarking IP.
  // Resolve public names independently and still pin the validated address below.
  if (!literal && hostname.includes('.') && addresses.length && addresses.every(({ address }) => /^198\.(18|19)\./.test(address))) {
    const answer = await smartFetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(hostname), {
      signal: init.signal, redirect: 'error',
    });
    if (!answer.ok) throw new HttpError(502, '无法核对网页的公网地址');
    const dns = await answer.json() as { Answer?: Array<{ type: number; data: string }> };
    addresses = (dns.Answer ?? []).filter(record => record.type === 1 && isIP(record.data) === 4)
      .map(record => ({ address: record.data, family: 4 }));
  }
  init.signal?.throwIfAborted();
  if (addresses.some(({ address }) => isPrivateHost(address))) {
    throw new HttpError(400, '出于安全限制，不支持直接抓取局域网或本机地址');
  }
  const target = addresses.find(entry => entry.family === 4) ?? addresses[0];
  if (!target) throw new HttpError(502, '无法解析网页域名');

  // When a system HTTP/HTTPS proxy is active, route validated public URLs through it
  // instead of bypassing proxy rules with direct socket connections.
  const proxyStr = await resolveLiveProxyUrl();
  if (proxyStr) {
    try {
      return await fetchViaHttpProxy(url, new URL(proxyStr), {
        ...init,
        method: 'GET',
        headers: { ...Object.fromEntries(new Headers(init.headers)), 'accept-encoding': 'identity' },
      }, target.address);
    } catch (err) {
      if (init.signal?.aborted) throw err;
      // Fall through to direct pinned-IP fetch if local proxy transiently fails
    }
  }

  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  // Keep TLS/Host bound to the URL and connect only to the validated address.
  return new Promise((resolve, reject) => {
    const req = request(url, {
      agent: false, method: 'GET', signal: init.signal ?? undefined, family: target.family,
      headers: { ...Object.fromEntries(new Headers(init.headers)), 'accept-encoding': 'identity' },
      lookup: (_name, _options, callback) => callback(null, target.address, target.family),
    }, incoming => {
      const status = incoming.statusCode ?? 502;
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const hasBody = status !== 204 && status !== 205 && status !== 304;
      if (!hasBody) incoming.resume();
      const stream = hasBody ? Readable.toWeb(incoming, {
        strategy: { highWaterMark: 65_536, size: chunk => chunk.byteLength },
      }) as ReadableStream<Uint8Array> : null;
      resolve(new Response(stream, { status, headers }));
    });
    req.once('error', reject);
    req.end();
  });
}

function isPdf(bytes: Uint8Array, contentType: string) {
  return contentType.includes('application/pdf') || Buffer.from(bytes.subarray(0, 5)).toString('ascii') === '%PDF-';
}

function requestPage(url: URL, init: RequestInit, fetchImpl?: typeof fetch) {
  return fetchImpl ? fetchImpl(url.href, init) : fetchPublicPage(url, init);
}

async function readWebBody(res: Response, mode: 'archive' | 'metadata' | 'image'): Promise<Buffer> {
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const header = Buffer.alloc(5);
  let capped = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, bytes);
      if (bytes < header.length) header.set(value.subarray(0, header.length - bytes), bytes);
      const pdf = mode !== 'image' && isPdf(header, type);
      const limit = mode === 'image' ? MAX_IMAGE_BYTES : pdf ? MAX_PDF_BYTES : mode === 'metadata' ? TITLE_SAMPLE_BYTES : MAX_HTML_BYTES;
      if (bytes + value.length >= limit && mode === 'metadata' && !pdf) {
        chunks.push(value.subarray(0, limit - bytes));
        capped = true;
        return Buffer.concat(chunks, limit);
      }
      if (bytes + value.length > limit) {
        capped = true;
        throw new HttpError(400, mode === 'image' ? '远程图片超过 8 MB 限制' : pdf ? '远程 PDF 超过 20 MB 限制' : '网页体积过大（超过 6 MB）');
      }
      chunks.push(value);
      bytes += value.length;
    }
  } finally {
    if (capped) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function decodeHtmlEntities(str: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', middot: '·',
  };
  return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, entity: string) => {
    const low = entity.toLowerCase();
    if (low in named) return named[low]!;
    if (low.startsWith('#x')) {
      const code = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    if (low.startsWith('#')) {
      const code = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return m;
  });
}

function resolveUrl(href: string, base: string): string {
  try {
    const u = new URL(href.trim(), base);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
    }
  } catch { /* ignore */ }
  return '';
}

function decodeBuffer(bytes: Uint8Array, contentType: string): string {
  const ctMatch = /charset=([a-z0-9._-]+)/i.exec(contentType);
  let charset = ctMatch?.[1]?.toLowerCase() || '';
  if (!charset) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    const metaMatch = /<meta[^>]+charset=["']?\s*([a-z0-9._-]+)/i.exec(head)
      || /content=["'][^"']*charset=([a-z0-9._-]+)/i.exec(head);
    charset = metaMatch?.[1]?.toLowerCase() || 'utf-8';
  }
  if (charset === 'gb2312' || charset === 'gbk') charset = 'gb18030';
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function extractBalancedTag(html: string, tagRegex: RegExp): string | null {
  const openMatch = tagRegex.exec(html);
  if (!openMatch) return null;
  const tagName = openMatch[1]!.toLowerCase();
  const start = openMatch.index + openMatch[0].length;
  const tokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi');
  tokenRe.lastIndex = start;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html))) {
    if (m[1]) depth--;
    else if (!m[0].endsWith('/>')) depth++;
    if (depth === 0) return html.slice(start, m.index);
  }
  return html.slice(start);
}

export function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

function convertTableToMarkdown(tableHtml: string): string {
  const rows: string[][] = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let rm: RegExpExecArray | null;
  while ((rm = rowRe.exec(tableHtml))) {
    const cells: string[] = [];
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let cm: RegExpExecArray | null;
    while ((cm = cellRe.exec(rm[1]!))) {
      cells.push(stripTags(cm[1]!).replace(/\|/g, '\\|'));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return '';
  const colCount = Math.max(...rows.map(r => r.length));
  const padRow = (r: string[]) => `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`;
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
  return `\n\n${padRow(rows[0]!)}\n${sep}\n${rows.slice(1).map(padRow).join('\n')}\n\n`;
}

export function htmlToMarkdown(rawHtml: string, pageUrl: string): { title: string; markdown: string } {
  // 1. Extract title & optional <base href> before stripping head
  const baseHref = /<base\b[^>]*href=["']([^"']+)["']/i.exec(rawHtml)?.[1];
  const effectiveBase = (baseHref && resolveUrl(baseHref, pageUrl)) || pageUrl;
  const ogTitle = /<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i.exec(rawHtml)?.[1]
    || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:title|twitter:title)["']/i.exec(rawHtml)?.[1];
  const htmlTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawHtml)?.[1];
  const h1Title = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(rawHtml)?.[1];
  const rawTitle = decodeHtmlEntities((ogTitle || h1Title || htmlTitle || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

  // 2. Pick main article region if available
  const cleaned = rawHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe|canvas|form)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<(meta|link|base|input|button)\b[^>]*\/?>/gi, '');

  const candidatePatterns = [
    /<(article)\b[^>]*>/i,
    /<(main)\b[^>]*>/i,
    /<(div)\b[^>]*role=["']main["'][^>]*>/i,
    /<(div|section)\b[^>]*(?:class|id)=["'][^"']*(?:markdown-body|article-content|post-content|entry-content|rich_media_content|mw-parser-output|prose)[^"']*["'][^>]*>/i,
    /<(body)\b[^>]*>/i,
  ];
  let matchedBody: string | null = null;
  let fallbackBody: string | null = null;
  for (const pattern of candidatePatterns) {
    const extracted = extractBalancedTag(cleaned, pattern);
    if (!extracted) continue;
    if (pattern.source.includes('(body)')) fallbackBody = extracted;
    if (stripTags(extracted).length >= 120) {
      matchedBody = extracted;
      break;
    }
  }

  let body = matchedBody ?? fallbackBody ?? extractBalancedTag(cleaned, /<(body)\b[^>]*>/i) ?? cleaned;
  // Remove layout chrome inside body
  body = body.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, '');

  // 3. Preserve code blocks before inline transforms
  const codeBlocks: string[] = [];
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const langMatch = /class=["'][^"']*(?:language-|lang-)([a-z0-9_+-]+)/i.exec(inner);
    const lang = langMatch?.[1] || '';
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/^\n+|\n+$/g, '');
    const token = `@@CODEBLOCK_${codeBlocks.length}@@`;
    codeBlocks.push(`\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`);
    return token;
  });

  // 4. Tables
  body = body.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (_m, inner: string) => convertTableToMarkdown(inner));

  // 5. Block & inline elements
  body = body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n\n${'#'.repeat(Math.min(4, Number(lvl)))} ${text}\n\n` : '';
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
      const text = stripTags(inner);
      return text ? `\n\n> ${text.replace(/\n+/g, '\n> ')}\n\n` : '';
    })
    .replace(/<img\b[^>]*>/gi, tag => {
      const src = pickImageSrc(tag);
      if (!src) return '';
      const resolved = /^data:image\//i.test(src) ? src : resolveUrl(src, effectiveBase);
      if (!resolved) return '';
      const alt = decodeHtmlEntities(getHtmlAttr(tag, 'alt')).replace(/[\[\]\n]/g, ' ').trim();
      return `\n\n![${alt || 'image'}](${resolved})\n\n`;
    })
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const innerTrim = inner.trim();
      if (/^!\[[^\]]*\]\([^)]+\)$/.test(innerTrim)) return innerTrim;
      const text = stripTags(inner);
      if (!text) return '';
      const resolved = resolveUrl(href, effectiveBase);
      return resolved && !resolved.startsWith('javascript:') ? `[${text}](${resolved})` : text;
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const text = stripTags(inner).replace(/`/g, "'");
      return text ? `\`${text}\`` : '';
    })
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
      const text = stripTags(inner);
      return text ? `**${text}**` : '';
    })
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
      const text = stripTags(inner);
      return text ? `*${text}*` : '';
    })
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
      const text = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
      return text ? `\n- ${text}` : '';
    })
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|figure|figcaption|ul|ol|dl|dt|dd|tr)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  let md = decodeHtmlEntities(body)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // Restore code blocks
  md = md.replace(/@@CODEBLOCK_(\d+)@@/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '').replace(/\n{3,}/g, '\n\n').trim();

  const fallbackTitle = (() => {
    try {
      const u = new URL(pageUrl);
      return decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    } catch {
      return '网页归档';
    }
  })();

  const title = (rawTitle || fallbackTitle).slice(0, 400);
  return { title, markdown: md.slice(0, MAX_ARCHIVE_CHARS) };
}

export type WebImportResult =
  | { kind: 'web'; url: string; title: string; markdown: string }
  | { kind: 'pdf'; url: string; title: string; base64: string };

export async function fetchWebSource(rawUrl: string, fetchImpl?: typeof fetch, parentSignal?: AbortSignal): Promise<WebImportResult> {
  let current = validatePublicUrl(rawUrl);
  let res: Response | null = null;
  const timeout = AbortSignal.timeout(20_000);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    signal.throwIfAborted();
    try {
      res = await requestPage(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/pdf,text/markdown,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      }, fetchImpl);
    } catch (err) {
      parentSignal?.throwIfAborted();
      if (err instanceof HttpError) throw err;
      const msg = err instanceof Error ? err.message : '网络请求失败';
      throw new HttpError(502, `无法访问该网页：${msg}`);
    }

    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const loc = res.headers.get('location');
      if (!loc) break;
      current = validatePublicUrl(new URL(loc, current).href);
      continue;
    }
    break;
  }

  if (!res) throw new HttpError(502, '无法获取网页响应');
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new HttpError(502, `网页返回 HTTP ${res.status}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const buf = await readWebBody(res, 'archive');
  signal.throwIfAborted();

  // Auto-detect PDF URLs (e.g. arXiv PDF links)
  if (isPdf(buf, contentType)) {
    const name = decodeURIComponent(current.pathname.split('/').filter(Boolean).pop() || current.hostname).replace(/\.pdf$/i, '');
    return { kind: 'pdf', url: current.href, title: (name || 'Web PDF').slice(0, 400), base64: Buffer.from(buf).toString('base64') };
  }

  const decoded = decodeBuffer(buf, contentType);

  if (contentType.includes('text/markdown') || contentType.includes('text/plain')) {
    const markdown = decoded.trim().slice(0, MAX_ARCHIVE_CHARS);
    if (!markdown) throw new HttpError(422, '目标链接内容为空');
    const firstHeading = markdown.match(/^\s*#\s+(.+)$/m)?.[1]?.trim();
    const fallback = decodeURIComponent(current.pathname.split('/').filter(Boolean).pop() || current.hostname);
    return { kind: 'web', url: current.href, title: (firstHeading || fallback).slice(0, 400), markdown };
  }

  const { title, markdown } = htmlToMarkdown(decoded, current.href);
  if (markdown.length < 40) {
    throw new HttpError(422, '未能提取到网页正文（可能是需登录或纯前端渲染页面，可切换「仅收录链接」在线直读）');
  }
  return { kind: 'web', url: current.href, title, markdown };
}

export type WebMetadataResult =
  | { kind: 'link'; url: string; title: string }
  | { kind: 'pdf'; url: string; title: string; base64: string };

export async function fetchWebMetadata(rawUrl: string, fetchImpl?: typeof fetch, parentSignal?: AbortSignal): Promise<WebMetadataResult> {
  let current = validatePublicUrl(rawUrl);
  let res: Response | null = null;
  const signal = parentSignal ? AbortSignal.any([parentSignal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await requestPage(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      }, fetchImpl);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const loc = res.headers.get('location');
        if (!loc) break;
        current = validatePublicUrl(new URL(loc, current).href);
        continue;
      }
      break;
    }
    if (!res || !res.ok) {
      await res?.body?.cancel().catch(() => {});
      return { kind: 'link', url: current.href, title: fallbackTitleFromUrl(current.href) };
    }
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    const buf = await readWebBody(res, 'metadata');
    if (isPdf(buf, contentType)) {
      const name = decodeURIComponent(current.pathname.split('/').filter(Boolean).pop() || current.hostname).replace(/\.pdf$/i, '');
      return { kind: 'pdf', url: current.href, title: (name || 'Web PDF').slice(0, 400), base64: Buffer.from(buf).toString('base64') };
    }
    const sample = decodeBuffer(buf, contentType);
    const ogTitle = /<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i.exec(sample)?.[1]
      || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:title|twitter:title)["']/i.exec(sample)?.[1];
    const htmlTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(sample)?.[1];
    const h1Title = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(sample)?.[1];
    const title = decodeHtmlEntities((ogTitle || htmlTitle || h1Title || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    return { kind: 'link', url: current.href, title: (title || fallbackTitleFromUrl(current.href)).slice(0, 400) };
  } catch (err) {
    parentSignal?.throwIfAborted();
    if (err instanceof HttpError && err.status === 400) throw err;
    return { kind: 'link', url: current.href, title: fallbackTitleFromUrl(current.href) };
  }
}

export async function fetchWebImage(rawUrl: string, referer?: string, fetchImpl?: typeof fetch, parentSignal?: AbortSignal): Promise<{ buffer: Buffer; mime: string }> {
  const signal = parentSignal ? AbortSignal.any([parentSignal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
  const doFetch = async (sendReferer: boolean) => {
    let current = validatePublicUrl(rawUrl);
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers: Record<string, string> = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      };
      if (sendReferer) {
        try {
          headers.Referer = referer ? new URL(referer).origin + '/' : `${current.origin}/`;
        } catch {
          headers.Referer = `${current.origin}/`;
        }
      }
      res = await requestPage(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers,
      }, fetchImpl);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel().catch(() => {});
        const loc = res.headers.get('location');
        if (!loc) break;
        current = validatePublicUrl(new URL(loc, current).href);
        continue;
      }
      break;
    }
    return { res, finalUrl: res?.url || current.href };
  };

  let res: Response | null;
  let finalUrl = rawUrl;
  try {
    let fetched = await doFetch(true);
    res = fetched.res;
    finalUrl = fetched.finalUrl;
    if (res && (res.status === 401 || res.status === 403 || res.status === 404)) {
      await res.body?.cancel().catch(() => {});
      fetched = await doFetch(false);
      res = fetched.res;
      finalUrl = fetched.finalUrl;
    }
  } catch (err) {
    parentSignal?.throwIfAborted();
    if (err instanceof HttpError) throw err;
    const msg = err instanceof Error ? err.message : '图片请求失败';
    throw new HttpError(502, `无法获取远程图片：${msg}`);
  }
  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => {});
    throw new HttpError(502, `远程图片返回 HTTP ${res?.status ?? 502}`);
  }
  const bytes = await readWebBody(res, 'image');
  if (!bytes.length) throw new HttpError(502, '远程图片为空');
  const mime = detectImageMime(bytes, res.headers.get('content-type') || '', finalUrl);
  if (!mime) throw new HttpError(415, '目标链接不是受支持的图片格式');
  return { buffer: Buffer.from(bytes), mime };
}

export async function cacheMarkdownImages(
  markdown: string,
  pageUrl: string,
  saveAsset: (dataUrl: string) => string,
  fetchImpl?: typeof fetch,
  maxImages = 40,
  parentSignal?: AbortSignal,
): Promise<string> {
  const imgPattern = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)(?:\s+"[^"]*")?\)/g;
  const matches = [...markdown.matchAll(imgPattern)];
  if (!matches.length) return markdown;
  const uniqueUrls = [...new Set(matches.map(m => m[2]!))].slice(0, maxImages);
  const replaced = new Map<string, string>();
  const batchSize = 5;
  for (let i = 0; i < uniqueUrls.length; i += batchSize) {
    parentSignal?.throwIfAborted();
    await Promise.all(uniqueUrls.slice(i, i + batchSize).map(async imgUrl => {
      try {
        const { buffer, mime } = await fetchWebImage(imgUrl, pageUrl, fetchImpl, parentSignal);
        if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp') return;
        const assetName = saveAsset(`data:${mime};base64,${buffer.toString('base64')}`);
        replaced.set(imgUrl, `assets/${assetName}`);
      } catch {
        // Keep remote URL as fallback (still loads through /v1/web/image proxy)
      }
    }));
  }
  if (!replaced.size) return markdown;
  return markdown.replace(imgPattern, (full, alt: string, imgUrl: string) => {
    const local = replaced.get(imgUrl);
    return local ? `![${alt}](${local})` : full;
  });
}
