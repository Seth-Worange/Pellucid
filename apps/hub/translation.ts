import { HttpError } from './store.ts';
import { createCipheriv, createHash, createHmac, randomUUID } from 'node:crypto';
import { isWebTranslator, type TranslationIssue, type TranslationResult, type TranslatorProvider, type WebTranslator } from '../../shared/protocol.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { translatesToEnglish } from '../../shared/translation-web.ts';
import { stripTags } from './web-import.ts';

interface TranslationConfig { provider: TranslatorProvider; key: string; region?: string; secretId?: string }
const transmartClient = 'Pellucid-' + randomUUID();

function tencentHeaders(body: string, config: TranslationConfig) {
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const host = 'tmt.tencentcloudapi.com';
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const sign = (key: string | Buffer, s: string) => createHmac('sha256', key).update(s).digest();
  const signed = 'content-type;host';
  const canonical = ['POST', '/', '', 'content-type:application/json\nhost:' + host + '\n', signed, hash(body)].join('\n');
  const scope = date + '/tmt/tc3_request';
  const signingKey = sign(sign(sign('TC3' + config.key, date), 'tmt'), 'tc3_request');
  const signature = sign(signingKey, ['TC3-HMAC-SHA256', timestamp, scope, hash(canonical)].join('\n')).toString('hex');
  return { Authorization: 'TC3-HMAC-SHA256 Credential=' + config.secretId + '/' + scope + ', SignedHeaders=' + signed + ', Signature=' + signature,
    'X-TC-Action': 'TextTranslate', 'X-TC-Version': '2018-03-21', 'X-TC-Timestamp': String(timestamp), 'X-TC-Region': 'ap-guangzhou' };
}

async function cloudTranslation(request: typeof fetch, config: TranslationConfig, text: string, chinese: boolean, signal: AbortSignal) {
  let url: string;
  let body: string;
  let headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const target = chinese ? 'en' : 'zh';
  switch (config.provider) {
    case 'microsoft':
      url = 'https://api.cognitive.microsofttranslator.com/translate?api-version=3.0&to=' + (chinese ? 'en' : 'zh-Hans');
      headers['Ocp-Apim-Subscription-Key'] = config.key;
      if (config.region) headers['Ocp-Apim-Subscription-Region'] = config.region;
      body = JSON.stringify([{ Text: text }]);
      break;
    case 'deepl':
      url = config.key.endsWith(':fx') ? 'https://api-free.deepl.com/v2/translate' : 'https://api.deepl.com/v2/translate';
      headers.Authorization = 'DeepL-Auth-Key ' + config.key;
      body = JSON.stringify({ text: [text], target_lang: chinese ? 'EN-US' : 'ZH-HANS' });
      break;
    case 'google':
      url = 'https://translation.googleapis.com/language/translate/v2';
      headers['X-Goog-Api-Key'] = config.key;
      body = JSON.stringify({ q: text, target: chinese ? 'en' : 'zh-CN', format: 'text' });
      break;
    case 'tencent':
      url = 'https://tmt.tencentcloudapi.com/';
      body = JSON.stringify({ SourceText: text, Source: 'auto', Target: target, ProjectId: 0 });
      headers = { ...headers, ...tencentHeaders(body, config) };
      break;
    default: throw new HttpError(400, '未知翻译服务');
  }
  try {
    const res = await request(url, { method: 'POST', body, headers, redirect: 'error', signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      if ([429,456].includes(res.status)) throw new HttpError(429, '翻译请求受限，请检查服务商额度或稍后重试');
      if ([401,403].includes(res.status)) throw new HttpError(403, '翻译服务未授权，请检查密钥、区域和服务开通状态');
      throw new Error();
    }
    const data = await res.json();
    if (data.Response?.Error) throw new HttpError(502, '腾讯翻译返回错误：' + String(data.Response.Error.Code).slice(0,100));
    const result = config.provider === 'google' ? data.data?.translations?.[0]?.translatedText
      : config.provider === 'microsoft' ? data[0]?.translations?.[0]?.text
      : config.provider === 'deepl' ? data.translations?.[0]?.text : data.Response?.TargetText;
    if (typeof result !== 'string' || !result.trim()) throw new Error();
    return result;
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, '翻译服务暂时不可用，请稍后重试');
  }
}

// MyMemory accepts at most 500 UTF-8 bytes per segment.
function segments(text: string) {
  const parts: string[] = [];
  let part = '';
  for (const word of text.match(/\S+\s*/gu) ?? []) {
    if (part && Buffer.byteLength(part + word) > 500) { parts.push(part.trim()); part = ''; }
    for (const char of word) {
      if (Buffer.byteLength(part + char) > 500) { parts.push(part.trim()); part = ''; }
      part += char;
    }
  }
  if (part.trim()) parts.push(part.trim());
  return parts;
}

class WebTranslationError extends Error {
  reason: TranslationIssue;
  constructor(reason: TranslationIssue) { super(reason); this.reason = reason; }
}

// Keep sentence boundaries where possible. Preserve whitespace for joining translated paragraphs.
function splitPassage(text: string, limit: number) {
  const parts: string[] = [];
  while (text.length > limit) {
    const window = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
    const sentences = window.match(/^[\s\S]*(?:\n|[。！？]|[.!?]\s)/u)?.[0];
    const words = window.match(/^[\s\S]*\s/u)?.[0];
    const part = sentences && sentences.length >= limit / 2 ? sentences
      : words && words.length >= limit / 2 ? words : window;
    parts.push(part);
    text = text.slice(part.length);
  }
  if (text) parts.push(text);
  return parts;
}

async function translateWeb(request: typeof fetch, provider: WebTranslator, text: string, chinese: boolean, signal: AbortSignal): Promise<string | undefined> {
  const from = chinese ? 'zh' : 'en';
  const to = chinese ? 'en' : 'zh';
  const query = encodeURIComponent(text);
  const get = async (url: string, init?: RequestInit) => {
    const response = await request(url, { ...init, signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 429) throw new WebTranslationError('limited');
      if (response.status >= 500) throw new TypeError('Translation service unavailable');
      if (provider === 'haici' && response.status === 404) throw new WebTranslationError('no-entry');
      throw new WebTranslationError('unavailable');
    }
    return response;
  };
  const postJson = async (url: string, body: unknown) => (await get(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  switch (provider) {
    case 'google-web': {
      const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&dt=t&tl=' + (chinese ? 'en' : 'zh-CN');
      const data = await (await get(url, { method: 'POST', body: new URLSearchParams({ q: text }) })).json();
      return data[0]?.map((part: unknown[]) => typeof part[0] === 'string' ? part[0] : '').join('');
    }
    case 'bing': {
      const url = 'https://edge.microsoft.com/translate/translatetext?from=' + from + '&to=' + (chinese ? 'en' : 'zh-Hans') + '&isEnterpriseClient=false';
      const data = await postJson(url, [text]);
      return data[0]?.translations?.[0]?.text;
    }
    case 'youdao': {
      const body = new URLSearchParams({ q: text, from: chinese ? 'zh-CHS' : 'en', to: chinese ? 'en' : 'zh-CHS' });
      const data = await (await get('https://aidemo.youdao.com/trans', { method: 'POST', body })).json();
      if ([411, 412].includes(Number(data.errorCode))) throw new WebTranslationError('limited');
      return Number(data.errorCode ?? 0) === 0 ? data.translation?.join('\n') : undefined;
    }
    case 'volcengine': {
      const data = await postJson('https://translate.volcengine.com/crx/translate/v1/', { source_language: from, target_language: to, text });
      return data.base_resp?.status_code === 0 ? data.translation : undefined;
    }
    case 'transmart': {
      const data = await postJson('https://transmart.qq.com/api/imt', {
        header: { fn: 'auto_translation', client_key: transmartClient }, type: 'plain', model_category: 'normal',
        source: { lang: from, text_list: [text] }, target: { lang: to },
      });
      return data.auto_translation?.join('\n');
    }
    case 'haici': {
      // Only return the exact dictionary entry, never examples for a similar phrase.
      if (text.length > 180 || /^[.]{1,2}$/.test(text)) return;
      const html = await (await get('https://dict.cn/' + query)).text();
      const list = html.match(/<ul\b[^>]*class="dict-basic-ul"[^>]*>([\s\S]*?)<\/ul>/i)?.[1];
      return list && Array.from(list.matchAll(/<strong\b[^>]*>([\s\S]*?)<\/strong>/gi), m => stripTags(m[1]!)).join('\n');
    }
    case 'iciba': {
      const html = await (await get('https://www.iciba.com/word?w=' + query)).text();
      const json = html.match(/<script\b[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)?.[1];
      if (!json) return;
      const entry = JSON.parse(json).props?.pageProps?.initialReduxState?.word?.wordInfo?.baesInfo;
      return entry?.translate_result || entry?.symbols?.[0]?.parts?.map((part: { part?: string; means: string[] }) =>
        [part.part, part.means.filter(meaning => typeof meaning === 'string').join('；')].filter(Boolean).join(' ')).join('\n');
    }
    case 'cnki': {
      const base = 'https://dict.cnki.net/fyzs-front-api/';
      const guest = await (await get(base + 'getToken')).json();
      if (guest.code !== 200 || typeof guest.data !== 'string' || !guest.data) return;
      // CNKI's web client encodes the selection as URL-safe AES-ECB ciphertext.
      const encoder = createCipheriv('aes-128-ecb', Buffer.from('4e87183cfd3a45fe'), null);
      const words = Buffer.concat([encoder.update(text, 'utf8'), encoder.final()]).toString('base64').replaceAll('/', '_').replaceAll('+', '-');
      const data = await (await get(base + 'translate/literaltranslation', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Token: guest.data },
        body: JSON.stringify({ words, translateType: null }),
      })).json();
      if (data.data?.isInputVerificationCode) throw new WebTranslationError('verification');
      if (data.code !== 200 || typeof data.data?.mResult !== 'string') return;
      return stripTags(data.data.mResult);
    }
  }
}

export function createSelectionTranslator(request: typeof fetch = fetch) {
  const cache = new Map<string, string>();
  function remember(key: string, value: string) {
    if (!cache.has(key) && cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
  }
  // The public demo rate-limits bursts, including consecutive parts of the same selection.
  let nextYoudaoRequest = 0;
  const pacedYoudao: typeof fetch = async (url, init) => {
    const now = Date.now();
    const slot = Math.max(now, nextYoudaoRequest);
    nextYoudaoRequest = slot + 1_500;
    if (slot > now) await delay(slot - now, undefined, { signal: init?.signal ?? undefined });
    init?.signal?.throwIfAborted();
    return request(url, init);
  };
  return async (text: string, signal: AbortSignal, config: TranslationConfig): Promise<TranslationResult> => {
    const cacheKey = 'selection:' + config.provider + ':' + text;
    const cached = cache.get(cacheKey);
    if (cached) return { translation: cached };
    const chinese = translatesToEnglish(text);
    const translated: string[] = [];
    if (isWebTranslator(config.provider)) {
      const provider = config.provider;
      const fetchWeb = provider === 'youdao' ? pacedYoudao : request;
      try {
        const limit = provider === 'youdao' ? 1_000 : provider === 'iciba' && encodeURIComponent(text).length > 6_000 ? 600 : text.length;
        const parts = splitPassage(text, Math.max(1, limit));
        let previous = '';
        for (const part of parts) {
          if (!part.trim()) continue;
          signal.throwIfAborted();
          const partKey = provider + (chinese ? ':en:' : ':zh:') + part.trim();
          let value = parts.length > 1 ? cache.get(partKey) : undefined;
          if (!value) {
            try {
              value = await translateWeb(fetchWeb, provider, part.trim(), chinese, signal);
            } catch (error) {
              if (!(error instanceof TypeError) || signal.aborted) throw error;
              await delay(350, undefined, { signal });
              value = await translateWeb(fetchWeb, provider, part.trim(), chinese, signal);
            }
            if (typeof value !== 'string' || !value.trim()) throw new WebTranslationError(provider === 'haici' ? 'no-entry' : 'unavailable');
            if (parts.length > 1) remember(partKey, value.trim());
          }
          const boundary = (previous.match(/\s*$/u)?.[0] ?? '') + (part.match(/^\s*/u)?.[0] ?? '');
          const separator = boundary.includes('\n') ? boundary.replace(/[^\n]/g, '') : chinese ? ' ' : '';
          translated.push((previous ? separator : '') + value.trim());
          previous = part;
        }
      } catch (error) {
        if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw error;
        const reason = signal.aborted ? 'timeout' : error instanceof WebTranslationError ? error.reason : 'unavailable';
        if (provider === 'youdao' && reason === 'limited') nextYoudaoRequest = Date.now() + 10_000;
        return { lookup: provider, reason };
      }
    } else if (config.provider !== 'mymemory') translated.push(await cloudTranslation(request, config, text, chinese, signal));
    else for (const part of segments(text)) {
      const url = new URL('https://api.mymemory.translated.net/get');
      url.searchParams.set('langpair', chinese ? 'zh-CN|en' : 'en|zh-CN');
      url.searchParams.set('q', part);
      try {
        const response = await request(url, { signal, redirect: 'error' });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 429) throw new HttpError(429, '免费翻译额度已用完，请稍后再试');
          throw new Error();
        }
        const data = await response.json();
        if (data.quotaFinished || Number(data.responseStatus) === 429) throw new HttpError(429, '免费翻译额度已用完，请稍后再试');
        const value = data.responseData?.translatedText;
        if (Number(data.responseStatus) !== 200 || typeof value !== 'string' || !value.trim()) throw new Error();
        translated.push(value.trim());
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, '翻译服务暂时不可用，请稍后重试');
      }
    }
    const result = translated.join(config.provider === 'mymemory' && chinese ? ' ' : '');
    remember(cacheKey, result);
    return { translation: result };
  };
}
