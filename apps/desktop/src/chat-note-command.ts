import { isStandaloneNote, type Question, type Reading, type SourceSummary } from '../../../shared/protocol.ts';
import { noteRenameClause, namedNoteDestination, requestedCurrentNoteDraft, requestedDraft, startsNoteBodyEdit, type DraftMode } from '../../../shared/note-assist.ts';
import { api } from './hub-client.ts';
import { L, type Locale } from './i18n.ts';

type Draft = {mode:'append'|'replace';question:string};
export type ChatNoteCommand = {kind:'create'|'edit';title:string;draft?:Draft};
export type ChatNoteResult = {reading:Reading;draft?:Draft & {revision:number}};

// A note beside a source still needs an explicit edit request. Regenerating
// an existing preview keeps its original scope, even if the layout changed.
export function supportsNoteDraft(input:Question) {
  return !input.generateImage && !input.presentation && !input.excludeCitationIds?.length &&
    input.includeNotes!==false && (input.mode ?? 'qa')==='qa' && !input.selection?.additional?.length && !input.selection?.imageAsset;
}

export function currentNoteEdit(input:Question, empty=false, retryDraft?:DraftMode): DraftMode | undefined {
  const {question,selection}=input;
  if (!supportsNoteDraft(input)) return;
  if (input.replaceTurnId && retryDraft) return retryDraft;
  return input.noteContext ? requestedDraft(question,selection,empty) : requestedCurrentNoteDraft(question,selection);
}

export function editNeedsSource(input:Question) {
  if (input.includeDocument === false) return false;
  const anchor = input.selection;
  if (anchor?.exact && !anchor.note && !anchor.chat && !anchor.imageAsset) return true;
  return /原文|文章|论文|这份资料|资料中|网页|章节|[零一二三四五六七八九十百\d]\s*[章节]|(?:article|paper|document|chapters?|web\s?page)\b/i.test(input.question);
}

const quotes: Record<string,string> = {'「':'」','『':'』','《':'》','【':'】','“':'”','‘':'’','"':'"',"'":"'"};
const chineseNote = /^(?:的|[这那][篇份个])?(?:独立|阅读)?笔记(?:本)?/;
const englishNote = /^(?:(?:a|an|the|my|new|blank|standalone|reading)\s+)*note\b/i;

// The editor can preview an open-ended title change. Renaming the library
// entry additionally requires an explicit, unambiguous title in the request.
export function requestedNoteRename(question:string): {title:string; only:boolean} | undefined {
  const clause=noteRenameClause(question);
  if (!clause || requestedCurrentNoteDraft(question)!=='replace') return;
  const value=clause.replace(/[。！!.]$/, '').trim();
  const close=quotes[value[0]];
  let title:string, rest:string;
  if (close) {
    const end=value.indexOf(close,1);
    if (end<1) return;
    title=value.slice(1,end).trim();
    rest=value.slice(end+1).trim();
  } else {
    const end=value.search(/[，,；;。！!\r\n]|\.\s|然后|同时|并且?|(?:[之以]?后)?(?:再|重新|[只仅])(?=整理|保留)|\s+(?=整理|保留|(?:and|then|but|or)\b)/i);
    title=(end<0 ? value : value.slice(0,end)).trim();
    rest=end<0 ? '' : value.slice(end).trim();
    if (/[「」『』《》【】“”‘’"'、或]|还是|改为|改成|作为示例|(?:的|另[一外])笔记|^(?:一[个份]|更|了|something\b)|\b(?:instead|maybe|if)\b/i.test(title)) return;
    // Without a clear separator a chapter or body request could become part
    // of the name. A quoted title can contain those words unambiguously.
    if (/笔记的?内容|正文|第\s*[\d一二三四五六七八九十]+\s*[章段节]|\b(?:chapters?\s+\d|with\b|using\b|an?\s+.*(?:title|name)\b)/i.test(title)) return;
  }
  if (!title || title.length>400 || /[\u0000-\u001f]/.test(title)) return;
  if (!rest) return {title,only:true};
  // A conjunction can belong to the title. Only split off a recognizable
  // request about the body, never a second destination or a second title.
  const detail=rest.replace(/^(?:[，,；;。！!.\s]|然后|同时|并且?|[之以]?后|再|and\b|then\b)+/i,'');
  if (/标题|重命名|改名|另[外一]|笔记\s*[《「【“"]|\b(?:rename|title|another|other|named|called|titled)\b/i.test(detail)) return;
  if (startsNoteBodyEdit(detail)) return {title,only:false};
}

// A bare name needs an explicit title marker. In particular, "修改笔记第一段"
// and "edit this note" belong to the ordinary current-note editor.
function namedNote(text:string, english:boolean) {
  const noun = english ? englishNote : chineseNote;
  const prefix = noun.exec(text);
  let rest = text.slice(prefix?.[0].length ?? 0).trimStart();
  if (prefix) rest = rest.replace(/^[,，:：]\s*/, '');
  const label = (english ? /^(?:named|called|titled|with (?:the )?title)\s+/i
    : /^(?:标题(?:为|是|叫做?)|名为|名字(?:为|是|叫做?)|命名为|叫做?)\s*[:：]?\s*/).exec(rest);
  if (label) rest = rest.slice(label[0].length);
  const close = quotes[rest[0]];
  let title: string;
  if (close) {
    const end = rest.indexOf(close,1);
    if (end<1) return;
    title = rest.slice(1,end);
    rest = rest.slice(end+1).trimStart();
  } else {
    if (!label || (english && !prefix)) return;
    const split = !prefix ? /的(?:独立|阅读)?笔记/ : english
      ? /[,;:]|\s+(?:and|to|by|then|or|with)\s+/i
      : /[，,:：。；;]|并(?:且)?(?:写|添加|补充|追加|生成|起草|修改|润色)/;
    const end = rest.search(split);
    title = end<0 ? rest : rest.slice(0,end);
    if (/[「」『』《》“”‘’"]/.test(title)) return;
    rest = end<0 ? '' : rest.slice(end).trimStart();
  }
  if (!prefix) {
    const suffix = noun.exec(rest);
    if (!suffix) return;
    rest = rest.slice(suffix[0].length).trimStart();
  }
  return {title:title.trim(),detail:rest.replace(/^(?:里面|中|里)?\s*[,，:：。；;]?\s*/, '')};
}

// Parse only the user's entire command. Never infer permission from a quoted
// instruction, a model reply, selected text or the active conversation.
export function parseChatNoteCommand(question:string):ChatNoteCommand | undefined {
  const raw = question.trim();
  if (!raw || /[\r\n?？]|是否|能否|可否|能不能|可不可以|行不行|(?:如何|怎样|怎么)(?:做|操作|实现|创建|新建|修改)|(?:可以不|[吗呢么])[。！!]*$/i.test(raw)) return;
  if (/不要|不用|无需|不必|禁止|不需要|暂时?不|先不|不(?:执行|创建|新建|保存)|别(?:给|帮|创建|新建|执行|保存|修改)|先别|\b(?:not|never|don't|don’t|without|whether|instead of)\b/i.test(raw)) return;
  const input = raw.replace(/[。！!.]$/, '').trim();
  const destination = namedNoteDestination(input);
  if (destination) {
    const append = destination.english
      ? /^(?:please\s+)?(?:add|append|write|save|put)\s+/i
      : /^(?:(?:请|帮我|给我|麻烦你?|直接|为我)\s*)*(?:把|将|添加|追加|写|记录|保存|补充|整理|放)/;
    const target = namedNote(destination.text, destination.english);
    if (!target || target.detail || !append.test(input)) return;
    return {kind:'edit', title:target.title, draft:{mode:'append', question:raw}};
  }
  const zh = /^(?:(?:请|帮我|给我|为我|麻烦你?|直接)\s*)*(新建|创建|建立|修改|编辑|更新|改写|重写|润色|优化|精简|扩写|在|向|给|把|将)\s*(?:一下\s*)?(?:我的\s*)?(?:一[份篇个本]\s*)?(?:新的?|空白的?)?/.exec(input);
  const en = !zh && /^(?:please\s+)?(create|make|edit|modify|update|rewrite|revise|polish|improve|shorten)\s+/i.exec(input);
  const action = zh || en;
  if (!action) return;
  if (zh && noteRenameClause(input)) return;
  const target = namedNote(input.slice(action[0].length).trim(), !!en);
  if (!target) return;
  const {title,detail} = target;
  if (/^(?:[、和及或与]|以及|(?:and|or)\s+(?:(?:the|a)\s+)?(?:note\b|["“'‘]))/i.test(detail)) return;
  const verb = action[1];
  const create = /^(?:新建|创建|建立|create|make)$/i.test(verb);
  const extra = detail.replace(/^(?:并且?|然后|再|and\s+|then\s+|to\s+)/i,'').trim();
  if (create) {
    if (detail && !/^(?:写|起草|添加|追加|补充|生成|填入|记录|插入|(?:正文|内容)(?:是|为|写|[：:])|write\b|draft\b|add\b|append\b|insert\b)/i.test(extra)) return;
    return {kind:'create',title,...(extra && {draft:{mode:'append' as const,question:extra}})};
  }
  if (/^(?:在|向|给|把|将)$/.test(verb) && !/追加|添加|补充|插入|加入|写入|修改|改成|改为|改写|重写|润色|优化|替换|精简|扩写/.test(detail)) return;
  if (!detail && /^(?:修改|编辑|更新|edit|modify|update)$/i.test(verb)) return {kind:'edit',title};
  const append = /^(?:在末尾|在最后|末尾)?(?:追加|添加|补充|加入|写入|append\b|add\b)/i.test(extra);
  return {kind:'edit',title,draft:{mode:append?'append':'replace',question:raw}};
}

const creating = new Set<string>();

export async function runChatNoteCommand(command:ChatNoteCommand, options:{
  token:string;locale:Locale;ephemeral:boolean;signal?:AbortSignal;
}):Promise<ChatNoteResult> {
  const {token,locale,ephemeral,signal}=options;
  const {title,kind,draft}=command;
  if (ephemeral) throw Error(L(locale,'请退出临时对话后再操作其他笔记。','Leave temporary chat to work with another note.'));
  const limit=kind==='create' ? 120 : 400;
  if (!title || title.length>limit || /[\u0000-\u001f]/.test(title)) {
    throw Error(L(locale,'请使用 1 至 '+limit+' 个字符的单行笔记标题。','Use a single-line note title of 1 to '+limit+' characters.'));
  }
  signal?.throwIfAborted();
  const key=title.normalize();
  // Search hits are partial and omit inferred reading-note titles.
  async function matches() {
    const {sources}=await api<{sources:SourceSummary[]}>('/v1/sources?full=1',token,undefined,'GET',signal);
    signal?.throwIfAborted();
    return sources.filter(source=>{
      const name=isStandaloneNote(source) ? source.title : source.noteTitle;
      return !source.deletedAt && name?.trim().normalize()===key;
    });
  }
  if (kind==='create') {
    if (creating.has(key)) throw Error(L(locale,'正在创建同名笔记。','A note with this title is already being created.'));
    creating.add(key);
    try {
      if ((await matches()).length) throw Error(L(locale,'已有同名笔记，请换个标题。','A note already has this title. Choose a different title.'));
      const {reading}=await api<{reading:Reading}>('/v1/notes',token,{title},'POST',signal);
      return {reading,...(draft && {draft:{...draft,revision:reading.noteRevision}})};
    } finally { creating.delete(key); }
  }
  const found=await matches();
  if (!found.length) throw Error(L(locale,'没有找到标题完全相同的笔记。','No note matches that exact title.'));
  if (found.length>1) throw Error(L(locale,'有多篇同名笔记，请打开要修改的那一篇。','Several notes share this title. Open the one you want to edit.'));
  const [item]=found;
  const {reading}=await api<{reading:Reading}>('/v1/sources/'+item.id,token,undefined,'GET',signal);
  if (reading.source.id!==item.id || reading.source.title!==item.title || reading.source.noteTitleOverride!==item.noteTitleOverride ||
    reading.noteRevision!==item.noteRevision) {
    throw Error(L(locale,'笔记已变更，请核对后重试。','The note changed. Review it and try again.'));
  }
  return {reading,...(draft && {draft:{...draft,revision:reading.noteRevision}})};
}
