import { declinesInteractiveScene, hasInteractiveAnswer, requestsImplementation, wantsInteractiveScene } from './interactive-intent.ts';
import { chatVersion } from './protocol.ts';

/** Carry topic clues, never the old implementation or its evidence numbering. */
export function sceneTopicExcerpt(answer: string): string {
  const visibleLabels = (code: string) => {
    const markup = code.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '');
    const nodes = Array.from(markup.matchAll(/>([^<>{}]+)</g), match => match[1]!.trim()).filter(Boolean);
    const labels = Array.from(code.matchAll(/(?:^|[,{]\s*)["']?(?:title|label|detail|description|caption)["']?\s*:\s*["']([^"'\r\n]{1,300})["']/gm), match => match[1]!);
    return [...new Set([...nodes, ...labels])].join(' · ');
  };
  let text = answer.slice(0, 120_000).replace(/^ {0,3}(`{3,}|~{3,})[^\r\n]*\r?\n([\s\S]*?)(?:^ {0,3}\1[ \t]*\r?$|(?![\s\S]))/gm,
    (_block, _fence: string, code: string) => visibleLabels(code));
  const markup = /<!doctype\s+html\b|<html\b|<body\b|<(?:div|svg|button)\b[^>]*>/i.exec(text);
  if (markup) text = text.slice(0, markup.index) + ' ' + visibleLabels(text.slice(markup.index));
  return text.replace(/\[[EW]\d+\]/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ').trim().slice(0, 1_200);
}

export function sceneSource(answer: string, temporary = false) {
  return { version: chatVersion(answer), ...(temporary ? { temporaryExcerpt: sceneTopicExcerpt(answer) } : {}) };
}

/** Reuse the regenerate action when a previous visual explanation missed its requested form. */
export function canRecoverChatScene(question: string, answer: string): boolean {
  if (wantsInteractiveScene(question)) return !hasInteractiveAnswer(answer);
  if (!/讲解|解释|原理|演示|illustrate|explain|demonstrate/i.test(question)
    || /代码|源码|\b(?:html|jsx|tsx|react|javascript|code)\b/i.test(question)
    || declinesInteractiveScene(question) || requestsImplementation(question)) return false;
  const demo = /<!doctype\s+html\b|<html[\s>]/i.test(answer)
    || /(?:^`{3,}(?:jsx|tsx|html)\s*$)[\s\S]*?(?:<button\b|<input\b|\bonClick=|\bonChange=)/im.test(answer);
  return demo && !hasInteractiveAnswer(answer);
}
