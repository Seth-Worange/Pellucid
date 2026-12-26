import type { Anchor, Question } from './protocol.ts';

export type DraftMode = 'append' | 'replace' | 'selection';

// A title after "to the note" changes the destination. Even a client that
// cannot open it must never turn this into a write to the current article.
export function namedNoteDestination(text: string) {
  const zh = /(?:到|进|至|入)\s*(?:我的|当前|这篇|这份)?((?:独立|阅读)?笔记(?:本)?(?=\s*[,，:：]?\s*(?:标题|名为|名字|命名为|叫|[「『《【“‘"']))[^\n]*)/u.exec(text);
  if (zh) return { text: zh[1], english: false };
  const en = /\b(?:in|into|to)\s+(?:(?:my|the|this|current)\s+)*((?:reading\s+|standalone\s+)?note\b(?=\s*[,：:]?\s*(?:named\b|called\b|titled\b|with (?:the )?title\b|[“‘"']))[^\n]*)/i.exec(text);
  if (en) return { text: en[1], english: true };
}

// This is a write permission boundary, not a relevance classifier. Only the
// current user's explicit instruction can make the append tool available.
export function requestsNoteAddition(question: string) {
  if (namedNoteDestination(question)) return false;
  if (/不要|不用|无需|不需要|(?<![区區分差性特])[別别]|禁止|不许|不必|暂不|先不|能否|可以吗|是否|删除|替换|覆盖|[?？]|\b(?:not|never|without|whether|can i|should i|replace|delete|don['’]t)\b/i.test(question)) return false;
  const first = question.trim().split(/[。！!\n]/, 1)[0]?.trim() ?? '';
  const request = first.replace(/^(?:(?:请|帮我|给我|麻烦你?|直接|你|为我)\s*)+/, '');
  return /^(?:(?:把|将).{1,120}?(?:整理|精炼|归纳|总结|提炼|记|写|添加|放|补充|保存|加|追加|收录|插|记录|附)(?:一下)?|(?:整理|归纳|总结|提炼|精炼|记录|保存|写|添加|追加|收录|插|放|加|补充|记).{0,90}?)(?:到|进入|进|至|入)(?:我的|当前|这篇|这份)?(?:阅读)?[笔筆][记記](?:本|里|中|里面)?(?:$|[，,、：:；;！!\s])/.test(request)
    || /^(?:(?:please|can you|could you)\s+)*(?:add|append|write|save|put|summari[sz]e)\b.{1,140}\b(?:to|into|in)\s+(?:(?:my|the|this|current|reading) )*notes?\b/i.test(first);
}

// This only chooses a preview. A model response can never authorize a write.
export function requestedDraft(question:string, selection?:Anchor, empty=false): DraftMode | undefined {
  const input=question.trim();
  if (namedNoteDestination(input)) return;
  if (/^(?:如何|怎么|为什么)|不要|别写|无需|禁止|不用|能否|是否|[?？]$|\b(?:never|without|do not|don’t|don't|how to|can i)\b/i.test(input)) return;
  if (requestsNoteAddition(input)) return 'append';
  const first=input.split(/[\n。！!]/,1)[0]!.slice(0,180);
  const revise=/润色|修改|改写|改短|改长|改一下|重写|修订|修正|优化|校对|精简|翻译|改成|改为|替换|扩写|整理|\b(?:edit|rewrite|revise|improve|replace|polish|proofread|translate|shorten)\b/i.test(first);
  if (selection?.note && !selection.imageAsset && revise) return 'selection';
  if (/写了什么|写的什么|怎么写|如何写|如何修改|怎么修改|什么是|如何整理|解释一下|是什么|有哪些|分析一下|总结一下|\b(?:how (?:can|do|would)|what|explain)\b/i.test(first)) return;
  if (revise && !selection && !/原文|文章|论文|article|paper/i.test(first) &&
      /(?:第[一二三四五六七八九十\d]+段|正文|this (?:paragraph|draft))/i.test(first)) return 'replace';
  if (empty && /^(?:请|麻烦|帮我|给我|请帮我|请给我)?(?:写|起草|生成)(?:一|几|个|点)|^(?:please )?(?:write|draft) (?:an? |some )/i.test(first)) return 'append';
  if (!/笔记|筆記|\bnotes?\b/i.test(first)) return;
  if (revise && !/追加|加入|写入|添加到|附到|\bappend\b/i.test(first)) return 'replace';
  if (/写|添加|追加|加入|插入|记入|补充|生成|填入|放入|记录到|创作|\b(?:add|write|append|create|draft|insert|put|save|generate)\b/i.test(first)) return 'append';
}

export type NoteSuggestion = { mode:DraftMode; revision:number; before:string; from:number; to:number; insert:string };
export function noteSuggestion(mode:DraftMode, revision:number, body:string, reply:string, selection?:Anchor): NoteSuggestion|undefined {
  const clean=reply.trim().replace(/^\x60{3}(?:markdown|md)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i,'$1').replace(/\r\n?/g,'\n');
  if (!clean.trim()) return;
  const from=mode==='selection' ? selection?.start : mode==='append' ? body.length : 0;
  if (from===undefined || from<0 || from>body.length) return;
  const to=mode==='selection' ? from+(selection?.exact.length ?? 0) : body.length;
  if (mode==='selection' && (!selection?.note || !selection.exact || body.slice(from,to)!==selection.exact)) return;
  const insert=mode==='append' && body ? '\n\n'+clean : clean;
  if (insert===body.slice(from,to)) return;
  return {mode,revision,before:body,from,to,insert};
}

export function selectionOnly(input:Question) {
  return !!input.selection?.exact && !input.selection.additional?.length && !input.selection.imageAsset && !input.presentation && !input.replaceTurnId &&
    (input.mode??'qa')==='qa' && !input.noteDraft && !input.webSearch && !input.includeLibrary &&
    !input.includeNotes && input.includeDocument===undefined && !input.excludeCitationIds?.length &&
    /^(?:(?:请|帮我|请帮我)\s*)?(?:翻译|译成|润色|改写|校对|精简|translate|rephrase|proofread|polish)(?:这段话|这段|选中内容|选区|为|成|成了|到|一下|中文|英文|汉语|英语|this|the selection|into|to|english|chinese|[。！.!，,\s])*$/iu.test(input.question.trim());
}
// Only explicit drawing requests activate the image tool. Unclear descriptions
// stay in chat unless the user selects the wand.
export function imageIntent(question:string) {
  const first=question.trim().slice(0,240);
  if (/不要|不用|不必|如何|怎么|为何|为什么|能否|可以吗|是否|原理|提示词|功能|报错|教程|流程图|架构图|思维导图|图表|示意图|时序图|[?？]|\b(?:how|why|explain|prompt|diagram|chart|mermaid|without|don't|do not|avoid)\b/i.test(first)) return false;
  return /^(?:(?:请|帮我|为我|给我|麻烦|现在|直接|用\s*codex)\s*)*(?:画(?:一[个幅张只棵座条匹面]|个|幅|张|出|下|一画)|绘制(?:一[幅张]|图片)|生图|(?:我想要|我需要|生成|创作|制作|设计|做)(?:一[张幅个]|个|张|幅)?[^。！？\n]{0,36}(?:图片|插画|插图|配图|海报|头像|壁纸|照片|图像|绘画|封面|图标|风景画|logo|图(?:$|[ ，,:：。])))/iu.test(first) ||
    /^(?:(?:please|can you|could you)\s+)?(?:draw|paint|illustrate|(?:create|make|design|generate|render)\s+(?:me\s+)?(?:an?\s+)?(?:[\w-]+\s+){0,4}(?:image|photo|picture|poster|illustration|logo|avatar|wallpaper|portrait))\b/i.test(first);
}

export function generatedAsset(answer:string) {
  return /^!\[Pellucid\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))\)$/.exec(answer)?.[1];
}
