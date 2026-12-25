import type { WebSearchProvider } from '../../shared/protocol.ts';
import { smartFetch } from './ai.ts';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchConfig {
  provider?: WebSearchProvider;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

function decodeHtml(str: string): string {
  const named: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", nbsp: ' ',
  };
  return str.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) => {
    const low = e.toLowerCase();
    if (low in named) return named[low]!;
    if (low.startsWith('#x')) {
      const n = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    if (low.startsWith('#')) {
      const n = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return m;
  });
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

export function buildSearchQuery(question: string, sourceTitle?: string, selection?: string): string {
  const cleanQ = question.replace(/\s+/g, ' ').trim();
  const hasDeictic = /(?:^|[\s，。？！,.?!])(?:这|此|本文|上文|该|它|文中|这里|this|that|it|above|paper|article|doc)/i.test(cleanQ);
  const parts = [cleanQ];
  if (hasDeictic || cleanQ.length < 18) {
    const sel = selection?.replace(/\s+/g, ' ').trim().slice(0, 60);
    const title = sourceTitle?.replace(/\s+/g, ' ').trim().slice(0, 60);
    if (sel && !cleanQ.includes(sel)) parts.push(sel);
    else if (title && !cleanQ.includes(title)) parts.push(title);
  }
  return parts.join(' ').slice(0, 180).trim();
}

function normalizeResultUrl(rawHref: string): string {
  const decoded = decodeHtml(rawHref.trim());
  try {
    const full = decoded.startsWith('//') ? `https:${decoded}` : decoded;
    const u = new URL(full, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) {
      const inner = new URL(uddg);
      if (inner.protocol === 'http:' || inner.protocol === 'https:') return inner.href;
    }
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (u.hostname.endsWith('duckduckgo.com') && u.pathname === '/l/') return '';
      return u.href;
    }
  } catch { /* ignore */ }
  return '';
}

function dedupeResults(items: WebSearchResult[], limit = 5): WebSearchResult[] {
  const seen = new Set<string>();
  const out: WebSearchResult[] = [];
  for (const item of items) {
    if (!item.url || !item.title) continue;
    const key = item.url.replace(/#.*$/, '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title: item.title.slice(0, 200),
      url: item.url,
      snippet: item.snippet.slice(0, 500),
    });
    if (out.length >= limit) break;
  }
  return out;
}

export function parseDuckDuckGoHtml(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const blockRe = /<div\b[^>]*class=["'][^"']*\bresult\b[^"']*["'][^>]*>([\s\S]*?)(?=<div\b[^>]*class=["'][^"']*\bresult\b|\s*$)/gi;
  const anchorRe = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i;
  const snippetRe = /<(?:a|div|span)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i;

  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(html))) {
    const chunk = m[1]!;
    const am = anchorRe.exec(chunk);
    if (!am) continue;
    const url = normalizeResultUrl(am[1]!);
    const title = stripTags(am[2]!);
    if (!url || !title) continue;
    const sm = snippetRe.exec(chunk);
    const snippet = sm ? stripTags(sm[1]!) : '';
    results.push({ title, url, snippet });
  }

  // Fallback flat scan if markup omits nested result wrapper
  if (!results.length) {
    const flatAnchorRe = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    while ((m = flatAnchorRe.exec(html))) {
      const url = normalizeResultUrl(m[1]!);
      const title = stripTags(m[2]!);
      if (url && title) results.push({ title, url, snippet: '' });
    }
  }
  return dedupeResults(results);
}

export function parseBingHtml(html: string): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const algoRe = /<li\b[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = algoRe.exec(html))) {
    const block = m[1]!;
    const hm = /<h2\b[^>]*>[\s\S]*?<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/h2>/i.exec(block);
    if (!hm) continue;
    const url = normalizeResultUrl(hm[1]!);
    const title = stripTags(hm[2]!);
    if (!url || !title) continue;
    const sm = /<div\b[^>]*class=["'][^"']*b_caption[^"']*["'][^>]*>[\s\S]*?<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      || /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = sm ? stripTags(sm[1]!) : '';
    results.push({ title, url, snippet });
  }
  return dedupeResults(results);
}

export async function searchWeb(
  query: string,
  config: WebSearchConfig = {},
  outerSignal?: AbortSignal,
): Promise<WebSearchResult[]> {
  const clean = query.trim().slice(0, 180);
  if (!clean) return [];
  const fetcher = config.fetchImpl ?? smartFetch;
  const deadline = AbortSignal.timeout(12_000);
  function attemptSignal(ms = 4_000) {
    const timeout = AbortSignal.timeout(ms);
    return AbortSignal.any(outerSignal ? [outerSignal, timeout, deadline] : [timeout, deadline]);
  }
  const provider = config.provider ?? 'auto';
  const apiKey = config.apiKey?.trim() || '';

  try {
    if (provider === 'tavily' && apiKey) {
      const res = await fetcher('https://api.tavily.com/search', {
        method: 'POST',
        signal: attemptSignal(8_000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: apiKey, query: clean, max_results: 5, search_depth: 'basic' }),
      });
      if (res.ok) {
        const json = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string }> };
        const items = (json.results ?? [])
          .filter(r => r.url && r.title)
          .map(r => ({ title: String(r.title), url: String(r.url), snippet: String(r.content || '') }));
        const deduped = dedupeResults(items);
        if (deduped.length) return deduped;
      }
    }

    if (provider === 'brave' && apiKey) {
      const res = await fetcher(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(clean)}&count=5`, {
        method: 'GET',
        signal: attemptSignal(8_000),
        headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
      });
      if (res.ok) {
        const json = await res.json() as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
        const items = (json.web?.results ?? [])
          .filter(r => r.url && r.title)
          .map(r => ({ title: String(r.title), url: String(r.url), snippet: String(r.description || '') }));
        const deduped = dedupeResults(items);
        if (deduped.length) return deduped;
      }
    }

    // Each provider gets its own deadline so a stalled search cannot cancel the fallback.
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    };
    try {
      const ddg = await fetcher(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(clean)}`, { method: 'GET', signal: attemptSignal(4_000), headers });
      if (ddg.ok) {
        const parsed = parseDuckDuckGoHtml(await ddg.text());
        if (parsed.length) return parsed;
      }
    } catch {
      if (outerSignal?.aborted || deadline.aborted) return [];
    }

    try {
      const bing = await fetcher(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(clean)}`, { method: 'GET', signal: attemptSignal(), headers });
      if (bing.ok) {
        const body = await bing.text();
        const parsed = /<rss\b/i.test(body) ? dedupeResults(Array.from(body.matchAll(/<item>([\s\S]*?)<\/item>/gi), ([, item]) => ({
          title: stripTags(/<title>([\s\S]*?)<\/title>/i.exec(item!)?.[1] ?? ''),
          url: decodeHtml(/<link>(https?:\/\/[^<]+)<\/link>/i.exec(item!)?.[1] ?? ''),
          snippet: stripTags(/<description>([\s\S]*?)<\/description>/i.exec(item!)?.[1] ?? ''),
        }))) : parseBingHtml(body);
        if (parsed.length) return parsed;
      }
    } catch {
      if (outerSignal?.aborted || deadline.aborted) return [];
    }

    try {
      const cnBing = await fetcher(`https://cn.bing.com/search?q=${encodeURIComponent(clean)}&setlang=zh-hans`, { method: 'GET', signal: attemptSignal(), headers });
      if (cnBing.ok) {
        return parseBingHtml(await cnBing.text());
      }
    } catch {
      return [];
    }
  } catch {
    return [];
  }
  return [];
}
