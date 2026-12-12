import { splitAnswerFigures } from './answer-figures.ts';
import { readChatWidget } from './chat-widget.ts';
import { readChatLab } from './chat-lab.ts';
import { auditChatUiQuality, readChatUi } from './chat-ui.ts';

export function requestsImplementation(question: string): boolean {
  // “别给我 HTML 代码” asks for the opposite of “给我 HTML 代码”.
  const request = question.replace(/(?:不要|不用|别|无需|不需要|不想|不是(?:要)?)(?:再|只)?(?:给我|给|提供|输出|展示|返回|写|看)?(?:一段|示例)?\s*(?:html|react|jsx|javascript|代码|源码|源代码)(?:\s*(?:源代码|代码|源码))?|(?:no|without|instead of|do not (?:give|show) me) (?:any |the )?(?:html|react|source code|code)(?: code)?/giu, '');
  return /源码|源代码|示例代码|代码示例|(?:给|写|提供|生成|输出|看|修改|解释|调试|实现).{0,12}代码/iu.test(request)
    || /(?:用|使用)\s*(?:html|react|jsx|vue|javascript)\s*(?:写|实现|开发)|(?:给我|只要|输出|提供)\s*html|\bhtml\s*(?:文件|代码)/iu.test(request)
    || /\b(?:source code|code (?:example|sample)|(?:write|show|give|provide|generate|debug)(?: me)? (?:the |some |an? )?(?:(?:react|html|javascript) )?(?:code|html)|html please|implement .* in (?:html|react))\b/iu.test(request);
}

export function declinesInteractiveScene(request: string): boolean {
  return /(?:不用|不要|不需要|别)(?:再)?(?:生成|做|用|画)?(?:一个)?(?:交互|图解|演示)|只(?:用|要)(?:文字|文本)|(?:no|without) (?:an? )?interactive|text only/iu.test(request);
}

/** Explicit requests for an in-chat illustration, shared with recovery of old replies. */
export function wantsInteractiveScene(request: string): boolean {
  if (requestsImplementation(request) || declinesInteractiveScene(request)) return false;
  if (/什么是(?:一个)?交互|交互(?:组件|演示|图解)(?:是什么|是什么意思)|what is an? interactive/iu.test(request)) return false;
  return /(?:交互|互动)(?:式)?(?:的)?\s*(?:可视化|组件|图|演示|示意|示例|模型|动画|模拟|方式|形式)|(?:交互|互动)(?:地|来)?(?:讲解|解释|展示)/u.test(request)
    || /(?:形象化|可视化)(?:的)?(?:方式|形式)?(?:来)?(?:讲解|解释|展示|演示)|(?:能|可(?:以)?)(?:操作|点(?:击|选)?|拖动|切换)的?(?:图解|演示|图|组件)|在图(?:上|中|里)(?:自己|直接)?(?:点选|点击|切换|拖动)/u.test(request)
    || /\binteractive (?:ui|visual(?:ization)?|illustration|component|widget|demo(?:nstration)?|diagram|simulation|explanation|chart|graph)|\bintelligent ui\b|\b(?:explain|show|illustrate)\b.{0,60}\binteractively\b/iu.test(request);
}

/**
 * When default interactive explanations are enabled, almost every reading/explanation turn
 * triggers Intelligence UI unless the user asks for source code, plain text, or a simple utility action.
 */
export function shouldUseDefaultInteractiveVisual(request: string): boolean {
  const q = request.trim();
  if (!q || requestsImplementation(q) || declinesInteractiveScene(q)) return false;
  if (/^(?:你好|您好|嗨|哈喽|谢谢|感谢|好的|明白|收到|ok|thanks?|hi|hello|hey)[！!。.？?\s]*$/iu.test(q)) return false;
  if (/^(?:请(?:帮我|你)?|帮我)?\s*(?:(?:把|将).{0,90}?(?:到|进|至|入)(?:我的)?(?:阅读)?[笔筆][记記]|(?:加入|追加|写入|记入|保存到)(?:我的)?(?:阅读)?[笔筆][记記])/u.test(q)) return false;
  if (/^(?:请(?:帮我)?|帮我)?\s*(?:翻译(?:一下|成|为)?|逐句翻译|translate\b)/iu.test(q)) return false;
  if (/^(?:现在几点|今天几号|今天星期几|现在是什么时间|what time is it|what(?:'s| is) the date)[？?\s]*$/iu.test(q)) return false;
  if (/^(?:这篇(?:文章|论文|文档)?(?:的)?(?:作者|发表(?:年份|时间)|标题|页数|字数)是谁?是什么?多少?|(?:一共有|共)多少页)[？?\s]*$/iu.test(q)) return false;
  return true;
}

export function hasImplementationMarkup(text: string) {
  return /^\s*(?:`{3,}|~{3,})\s*(?:html?|jsx?|tsx?|react|javascript|typescript|svg|css|vue|xml)\b/im.test(text)
    || /<(?:!doctype\s+html|html|head|body|div|style|script|svg|canvas|button|iframe|input)\b/i.test(text);
}

/** A native visual must survive the same validators used by the two renderers. */
export function hasInteractiveAnswer(answer: string): boolean {
  const blocks = splitAnswerFigures(answer);
  return blocks.some(block => block.kind === 'ui' || block.kind === 'lab' || block.kind === 'widget' || block.kind === 'metrics' || block.kind === 'scene'
      || (block.kind === 'comparison' && block.comparison.criteria.length > 1))
    && !blocks.some(block => block.kind === 'prose' && hasImplementationMarkup(block.text));
}

/** Normalize provider JSON and report a concrete repair hint for the next model turn. */
export function validateWidgetAnswer(answer: string): { answer: string } | { error: string } {
  const blocks = splitAnswerFigures(answer);
  const uiBlock = blocks.find(block => block.kind === 'ui');
  if (uiBlock && uiBlock.kind === 'ui') {
    const qualityError = auditChatUiQuality(uiBlock.ui);
    if (qualityError) return { error: qualityError };
  }
  if (blocks.some(block => block.kind === 'ui' || block.kind === 'lab' || block.kind === 'widget')
    && !blocks.some(block => block.kind === 'prose' && hasImplementationMarkup(block.text))) return { answer };
  const bare = answer.trim();
  const uiFence = /^ {0,3}(`{3,}|~{3,})reading-ui[ \t]*\r?\n([\s\S]*?)\r?\n {0,3}\1[ \t]*$/mi.exec(bare);
  if (uiFence) {
    const result = readChatUi(uiFence[2]!);
    if ('ui' in result) {
      const qualityError = auditChatUiQuality(result.ui);
      if (qualityError) return { error: qualityError };
      return { answer: ['```reading-ui', `<!-- title: ${result.ui.title} -->`, result.ui.html, '```'].join('\n') };
    }
    return { error: result.error };
  }
  const candidates = [{ value: bare, language: undefined }, ...Array.from(bare.matchAll(/^ {0,3}(`{3,}|~{3,})(reading-widget|reading-lab|json)?[ \t]*\r?\n(\s*\{[\s\S]*?)\r?\n {0,3}\1[ \t]*$/gmi),
    match => ({ value: match[3]!, language: match[2]?.toLowerCase() }))];
  let error = '缺少 reading-ui、reading-lab 或 reading-widget。请交付精致的自包含交互图解视图，让控件与视觉变化直接联动';
  for (const { value, language } of candidates) {
    if (!value.startsWith('{') && !/^\s*\{/.test(value)) continue;
    if (language === 'reading-lab' || (language !== 'reading-widget' && /"html"\s*:/.test(value))) {
      const result = readChatLab(value);
      if ('lab' in result) return { answer: ['```reading-lab', JSON.stringify(result.lab), '```'].join('\n') };
      error = result.error;
      continue;
    }
    const result = readChatWidget(value);
    if ('widget' in result) return { answer: ['```reading-widget', JSON.stringify(result.widget), '```'].join('\n') };
    error = result.error;
  }
  return { error };
}

