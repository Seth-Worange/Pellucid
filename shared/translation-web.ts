import type { TranslationIssue, WebTranslator } from './protocol.ts';

const lookupMessages: Record<TranslationIssue, [string, string]> = {
  limited: ['服务商请求受限，请稍后再试', 'Rate limit reached. Try again later.'],
  timeout: ['翻译超时', 'Translation timed out'],
  unavailable: ['暂时无法取得译文', 'Translation temporarily unavailable'],
  'no-entry': ['未查到对应词条', 'No matching dictionary entry'],
  verification: ['服务商要求在网页完成验证', 'The provider requires verification on its website'],
};

export function lookupMessage(reason: TranslationIssue = 'unavailable', en = false) {
  return lookupMessages[reason][en ? 1 : 0];
}

export const WEB_TRANSLATOR_NAMES: Record<WebTranslator, [string, string]> = {
  'google-web': ['Google Translate', 'Google Translate'],
  cnki: ['知网翻译助手', 'CNKI'],
  haici: ['海词', 'Haici'],
  youdao: ['有道翻译', 'Youdao Translate'],
  iciba: ['爱词霸', 'iCIBA'],
  bing: ['必应翻译', 'Bing'],
  volcengine: ['火山翻译', 'Volcengine Web'],
  transmart: ['腾讯交互翻译', 'Tencent TranSmart'],
};

export function translatesToEnglish(text: string) {
  const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
  return han > 0 && han * 3 >= (text.match(/[a-z]/gi)?.length ?? 0);
}

export function translationLookup(provider: WebTranslator, text: string, en: boolean) {
  const query = encodeURIComponent(text);
  const target = translatesToEnglish(text) ? 'en' : 'zh';
  let url: string;
  let copy = false;
  switch (provider) {
    case 'google-web': url = 'https://translate.google.com/?sl=auto&tl=' + (target === 'en' ? 'en' : 'zh-CN') + '&op=translate&text=' + query; break;
    case 'bing': url = 'https://www.bing.com/translator?from=auto-detect&to=' + (target === 'en' ? 'en' : 'zh-Hans') + '&text=' + query; break;
    case 'haici': url = 'https://dict.cn/search?q=' + query; break;
    case 'iciba': url = 'https://www.iciba.com/word?w=' + query; break;
    case 'cnki': url = 'https://dict.cnki.net/'; copy = true; break;
    case 'youdao': url = 'https://fanyi.youdao.com/'; copy = true; break;
    case 'volcengine': url = 'https://translate.volcengine.com/'; copy = true; break;
    case 'transmart': url = 'https://transmart.qq.com/'; copy = true; break;
  }
  const name = WEB_TRANSLATOR_NAMES[provider][en ? 1 : 0];
  const label = en ? (copy ? 'Copy and open ' : 'Open in ') + name
    : copy ? '复制并打开' + name : '在' + name + '中查看';
  return { url, copy, label };
}
