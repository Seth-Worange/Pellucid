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

const revision = /^(?:润色|修改|编辑|更新|改写|改短|改长|改一下|重写|修订|修正|优化|校对|精简|翻译|改成|改为|更改|改|替换|扩写|重整|整理|组织|重排|调整|重构|重组|重命名|只保留|仅保留|(?:edit|modify|update|rewrite|revise|improve|replace|polish|proofread|translate|shorten|reorgani[sz]e|restructure|rename|change)\b)/i;
const addition = /^(?:增加|新增|添加|追加|加入|补充|插入|写入|写|生成|填入|续写|[加补](?=一|几|个|点)|(?:add|write|append|draft|insert|extend)\b)/i;
const noteObject = /^(?:当前的?|我的)?(?:这[篇份个本条](?:新建的)?|本篇|该)?(?:(?:文章|网页|资料|文档|论文)(?:所?对应的?|的))?(?:阅读|独立)?[笔筆][记記](?:本)?/;
const requestPrefix = /^(?:(?:请|你|帮我|给我(?!的)|为我|麻烦你?|我(?:现在)?希望你能?|现在|直接|重新|再|please\b)\s*)+/i;
const sourcePrefix = /^(?:按照?|结合|参考|根据|对照)(?:这篇|当前)?(?:原文|文章|网页|论文|资料|文档)的?(?:内容|章节|结构|顺序|大纲)*来?[,，\s]*/;
const notePart = /^(?:里面|[中里])?的?(?:标题|名字|名称|目录|正文|全文|内容|结构|末尾|最后|开头|第[一二三四五六七八九十\d]+[段章节]|(?=选区|选文|选中|所选|这段))/;
const selectionObject = /^(?:选区|选文|选中|所选|这段|这一段|this (?:passage|selection|paragraph)|the select(?:ion|ed))/i;
// Match the current note before looking for its new name. In “修改标题为 X
// 的笔记”, X identifies another note. The returned text may still contain
// further instructions and is never itself a title to apply.
export function noteRenameClause(question:string): string | undefined {
  const text=question.trim().replace(requestPrefix,'').replace(/^(?:[只仅]|(?:just|only)\s+)/i,'');
  const en=/^(rename|change|set|update)\s+((?:the )?title of )?(?:(?:the|my|this|current|reading|standalone) )*note\b(?: (?:for|linked to) (?:this|the current) (?:source|document|article|paper))?(['’]s title| title)?\s+to\s+/i.exec(text);
  if (en) return en[2] || en[3] || /^rename$/i.test(en[1]!) ? text.slice(en[0].length) : undefined;
  const action=/^(把|将|给|修改|更改|改写|改|设置|重命名)(?:一下)?\s*/.exec(text);
  const object=text.slice(action?.[0].length ?? 0);
  const note=noteObject.exec(object);
  if (!note) return;
  const rest=object.slice(note[0].length).trimStart();
  const heading=/^的?(?:标题|名称|名字)\s*/.exec(rest);
  const tail=rest.slice(heading?.[0].length ?? 0);
  const verb=/^(?:重命名|改名|更名)(?:为|成|叫)/.exec(tail)
    ?? (heading && /^(?:修改|更改|改写|改|设置?|换)(?:为|成)/.exec(tail));
  const direct=heading ? /^(?:修改|更改|改写|改|设置)$/.test(action?.[1] ?? '') : action?.[1]==='重命名';
  const assignment=verb ?? (direct && /^为/.exec(tail));
  if (assignment) return tail.slice(assignment[0].length).trimStart().replace(/^[:：]\s*/, '');
}

// A trailing instruction has already named the note. Reuse the same edit
// verbs after stripping optional references to the body (“笔记内容目前只…”).
export function startsNoteBodyEdit(text:string) {
  const action=text.replace(/^(?:(?:把|将|请|笔记|的|正文|内容|目前|重新|[只仅](?:需要?|要|仅)?)\s*|only\s+)+/i,'');
  return revision.test(action) || addition.test(action) ||
    /^(?:保留|删除|按|根据|(?:针对|对|聚焦|限于|包含|包括)?\s*第\s*[\d一二三四五六七八九十]|(?:keep|retain|include|summari[sz]e|organi[sz]e|remove|limit|cover)\b)/i.test(action);
}
function reviseSelection(text:string) {
  return selectionObject.test(text) && revision.test(text.replace(selectionObject,'').replace(/^的?(?:内容|文字|段落)?[,，\s]*/,''));
}

// Match an imperative and its object, not a pair of words somewhere in a
// question, example, quoted instruction or description of another note.
function previewMode(question:string, selection:Anchor|undefined, editor:boolean, empty=false): DraftMode | undefined {
  const input=question.trim();
  if (!input || namedNoteDestination(input) || selection?.imageAsset) return;
  if (/不要|不用|无需|不必|不需要|不想|不许|不执行|不保存|请勿|禁止|暂时?不|先不|先别|(?<![区區分差性特])[別别](?:帮|给|动|改|写|编辑|整理|更新|操作|添加|替换|重命名)|\b(?:not|never|without|don['’]t|whether)\b/i.test(input)) return;
  if (/[?？]|[吗呢][。！!]*$|能否|是否|可否|([\u4e00-\u9fff])不\1|如何|怎[么样]|什么|哪些|几次|(?:修改|编辑|整理|笔记)的?(?:方法|建议|步骤|教程|记录|示例)|\b(?:how to|can i)\b/i.test(input)) return;
  if (noteRenameClause(input)) return 'replace';
  // "This section belongs in my notes" is a proposal, not permission to
  // replace the whole reading note. Source selections keep their own scope.
  if (selection && !selection.note && !selection.chat &&
      /^(?:(?:这个|这一|该|这)(?:部分|段落?|小?节|一段|块)|选中(?:的)?(?:内容|部分))\s*(?:也|还)?(?:需要|要|请|帮我|应该)?\s*(?:整理|总结|归纳|补充|写|记|加|放|保存|收录)(?:一下)?(?:进|到|入|至)(?:我的|当前)?(?:阅读)?笔记(?:里|中|里面)?[。！!]*$/u.test(input)) return 'append';
  if (requestsNoteAddition(input)) {
    // Keep the article's ordinary "save this passage to notes" tool path.
    if (editor || /(?:当前|这[篇份个本条])(?:的)?(?:阅读)?笔记|\b(?:current|this) (?:reading )?note\b/i.test(input)) return 'append';
    return;
  }
  const first=input.split(/[\n。！!]/,1)[0]!.slice(0,360)
    .replace(requestPrefix,'')
    .replace(sourcePrefix,'').replace(/^(?:重新|直接|帮我)/,'');
  const action=revision.exec(first) ?? addition.exec(first);
  const object=first.slice(action?.[0].length ?? 0).replace(/^(?:一下)?\s*(?:把|将|给|向|对|在|为)?\s*/,'');
  const mode=revision.test(first) ? 'replace' : action ? 'append' : undefined;
  const selected=selection?.note && !!selection.exact?.trim();
  if (selected && mode==='replace' && (!object || selectionObject.test(object) || /^(?:成|为|得)/.test(object))) return 'selection';
  if (reviseSelection(object)) return selected ? 'selection' : undefined;
  const note=noteObject.exec(object);
  if (note) {
    const rest=object.slice(note[0].length);
    if (/^(?:[，,：:\s]*)(?:[「『《【“‘"']|(?:标题|名字|名称)(?:为|是|叫)|命名为|名为|叫|和|以及|、)/.test(rest)) return;
    const tail=rest.replace(notePart,'').replace(/^[,，：:\s]*/,'').replace(sourcePrefix,'').replace(/^(?:重新|直接|进行|帮我|再)/,'');
    if (selectionObject.test(tail)) return selected && (mode==='replace' || reviseSelection(tail)) ? 'selection' : undefined;
    if (/^(?:编辑器|(?:修改|编辑|写|新增|更新|增加|补充|添加|追加|整理)(?:了|过|得|的|情况|时间|历史))/.test(tail)) return;
    if (mode && (!tail || /^[，,：:\s]/.test(rest) || notePart.test(rest) || revision.test(tail))) return mode;
    if (revision.test(tail)) return 'replace';
    if (addition.test(tail)) return 'append';
    return;
  }
  if (mode && /^(?:(?:the )?title of )?(?:(?:my|the|this|current|reading) )*notes?\b(?!\s*(?:named\b|called\b|titled\b|with (?:the )?title\b|for (?:that|another|the other)\b|[“‘"']))/i.test(object)) return mode;
  if (!editor) return;
  if (!selection && mode==='replace' && /^(?:第[一二三四五六七八九十\d]+段|正文|this (?:paragraph|draft)\b)/i.test(object)) return 'replace';
  if (empty && /^(?:(?:写|起草|生成)(?:一|几|个|点)|(?:write|draft) (?:an? |some ))/i.test(first)) return 'append';
}

// Article views need an explicit note target even when its pane is hidden.
export function requestedCurrentNoteDraft(question:string, selection?:Anchor): DraftMode | undefined {
  return previewMode(question,selection,false);
}

// Inside an editor the user can also refer directly to a paragraph or start
// writing into an empty note. Both paths produce a preview only.
export function requestedDraft(question:string, selection?:Anchor, empty=false): DraftMode | undefined {
  return previewMode(question,selection,true,empty);
}

export type NoteSuggestion = { mode:DraftMode; revision:number; before:string; from:number; to:number; insert:string };
// Keep refusals visible in chat without offering them as replacement text.
function unusableReply(text:string) {
  if (!text.replace(/[\s\u200b-\u200d\ufeff`]/g,'')) return true;
  // Some assistants first describe the draft and only then disclaim access.
  // Inspect the preamble, not a discussion of access inside a Markdown section.
  const opening=text.trimStart().slice(0,480).split(/\n#{1,6}\s/,1)[0]!.replace(/^[*_>\s]+/,'');
  if (/^(?:请(?:你|您)?先(?:提供|选择|打开|粘贴|发送|上传)|(?:你|您)(?:还|尚)?没(?:有)?提供|(?:笔记)?(?:修改|编辑|写入|更新)失败)/.test(opening)) return true;
  if (/^(?:我|很?抱歉|对不起|不好意思|很遗憾|作为|由于|当前|目前|现在|暂时|系统|助手|无法|不能|没有权限)/.test(opening)
      && /无法|不能|不支持|没(?:有)?(?:[^。，\n]{0,25}权限|能力|办法|收到|看到|找到|获取|读取|访问)|未(?:能|收到|找到|获取)|不具备|无权|未被覆盖/.test(opening)) return true;
  return /\b(?:i|we|this (?:assistant|chat|session))\s*(?:(?:currently|still|unfortunately)\s+)*(?:can(?:not|['’]t| not)|(?:am |['’]m |are )?unable|do not have|don['’]t have|have no|won['’]t)\b/i.test(opening);
}
export function noteSuggestion(mode:DraftMode, revision:number, body:string, reply:string, selection?:Anchor): NoteSuggestion|undefined {
  // Trim only the outer wrapper. Indent and hard line breaks are Markdown.
  const raw=reply.replace(/\r\n?/g,'\n');
  const wrapped=/^\x60{3}(?:markdown|md)?[ \t]*\n(?:([\s\S]*?)\n)?\x60{3}$/i.exec(raw.trim());
  const clean=wrapped ? wrapped[1] ?? '' : raw;
  if (unusableReply(clean)) return;
  const from=mode==='selection' ? selection?.start : mode==='append' ? body.length : 0;
  if (from===undefined || from<0 || from>body.length) return;
  const to=mode==='selection' ? from+(selection?.exact.length ?? 0) : body.length;
  if (mode==='selection' && (!selection?.note || !selection.exact || body.slice(from,to)!==selection.exact)) return;
  let insert=mode==='append' && body ? '\n\n'+clean : clean;
  if (mode==='selection' && selection) {
    // A selection may include indentation and the newline before the next
    // paragraph. Models often omit those boundaries when returning a phrase.
    if (!/^\s/.test(insert)) insert=(selection.exact.match(/^\s+/)?.[0] ?? '')+insert;
    if (!/\s$/.test(insert)) insert+=selection.exact.match(/\s+$/)?.[0] ?? '';
  }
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
