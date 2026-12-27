import { namedNoteDestination, noteSuggestion, type DraftMode, type NoteSuggestion } from '../../../shared/note-assist.ts';
import { splitNoteTitle } from '../../../shared/note-sections.ts';
import { sourceUrl, type NoteVersion, type Question, type Turn } from '../../../shared/protocol.ts';
import { currentNoteEdit, editNeedsSource, parseChatNoteCommand, requestedNoteRename, supportsNoteDraft } from './chat-note-command.ts';

export type NotePlan = {mode:DraftMode; title?:string; titleOnly?:boolean};
type LivePage = NonNullable<Question['livePage']>;
export type ChapterRetry = { pages:LivePage[]; missing:number[]; revision:number };

// Only keep pages that filled a gap. Back/forward navigation and opening the
// wrong page must not crowd out the pages the reader already supplied.
export function chapterRetry(input:Question, missing:number[], previous?:ChapterRetry):ChapterRetry | undefined {
  const {noteDraft,livePage}=input;
  if (noteDraft?.mode!=='replace' || !livePage || input.selection || input.replaceTurnId) return;
  if (previous && missing.every(n=>previous.missing.includes(n)) && missing.length===previous.missing.length) return previous;
  const pages=[...(noteDraft.pages ?? []),livePage];
  if (pages.length>3) return;
  return {pages,missing,revision:noteDraft.revision};
}

export function canUseChapterPage(retry:ChapterRetry, url:string | undefined) {
  try {
    return !!url && new URL(sourceUrl(url)).origin===new URL(sourceUrl(retry.pages[0]!.url)).origin;
  } catch { return false; }
}
export type NoteTarget = NoteVersion & {name:string; title?:string};
export type ChatNoteReview = NoteSuggestion & {
  name:string;
  edited?:string;
  rename?:{from:string;to:string};
  titleOnly?:boolean;
  turnId?:string;
  answer?:string;
};

export function editedReview(review?:ChatNoteReview) {
  return review?.edited!==undefined && review.edited!==review.insert;
}

// A restored draft belongs to one chat and one answer. Keep hand edits
// available to copy if a different answer revision is now selected.
export function reviewStatus(review:ChatNoteReview | undefined, turns:Turn[] | undefined, sessionId?:string) {
  if (!review?.turnId) return 'current';
  const turn=turns?.find(t=>t.id===review.turnId && t.sessionId===sessionId);
  if (!turn) return 'missing';
  if (turn.answer===review.answer) return 'current';
  return editedReview(review) ? 'stale' : 'missing';
}

// The hint and the actual request must resolve to the same destination.
// A named note is resolved separately and may open a different workspace.
export function planNote(input:Question, empty:boolean, choice?:boolean, retry?:DraftMode):NotePlan | undefined {
  if (choice===false || !supportsNoteDraft(input) || namedNoteDestination(input.question) ||
      (!input.replaceTurnId && parseChatNoteCommand(input.question))) return;
  const selected=input.selection?.note && input.selection.exact;
  const mode=currentNoteEdit(input,empty,retry) ?? (choice ? (selected ? 'selection' : 'replace') : undefined);
  if (!mode) return;
  const rename=mode==='replace' ? requestedNoteRename(input.question) : undefined;
  return {mode, title:rename?.title, titleOnly:rename?.only};
}

export function draftQuestion(input:Question, mode:DraftMode, revision:number, standalone:boolean):Question {
  return {...input,noteContext:true,noteDraft:{mode,revision},includeDocument:!standalone && editNeedsSource(input),
    includeNotes:true,includeLibrary:false,webSearch:false};
}

function retitle(body:string, title:string, addHeading:boolean) {
  const {prefix,content}=splitNoteTitle(body);
  if (!prefix) return addHeading ? '# '+title+'\n\n'+body : body;
  return prefix.replace(/^( {0,3}#[ \t]+)[^\r\n]+/m,(_,start)=>start+title)+content;
}

// The model can propose Markdown, but only an explicit user instruction
// can change the name stored by the library.
export function reviewNote(target:NoteTarget, mode:DraftMode,
    turn?:{id:string;answer:string;selection?:Question['selection']}):ChatNoteReview | undefined {
  const {name,title,revision,body}=target;
  const rename=title && mode==='replace' && title!==name ? {from:name,to:title} : undefined;
  if (!turn || (title && turn.answer===body)) {
    if (!title || mode!=='replace') return;
    const insert=retitle(body,title,false);
    if (!rename && insert===body) return;
    return {name,rename,titleOnly:true,mode,revision,before:body,from:0,to:body.length,insert,
      turnId:turn?.id,answer:turn?.answer};
  }
  const preview=noteSuggestion(mode,revision,body,turn.answer,turn.selection);
  if (!preview) return;
  if (title && mode==='replace') preview.insert=retitle(preview.insert,title,true);
  if (!rename && preview.insert===body.slice(preview.from,preview.to)) return;
  return {...preview,name,rename,turnId:turn.id,answer:turn.answer};
}

export function reviewedBody(review:NoteSuggestion, insert=review.insert) {
  return review.before.slice(0,review.from)+insert+review.before.slice(review.to);
}
