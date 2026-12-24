import { createContext } from 'react';
import { hasNoteRecovery, type createNoteEditor } from '../../../shared/note-editor.ts';
import type { SourceSummary } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

export type NoteRequest = {id:string; copy?:boolean; annotationId?:string; comment?:string};
export type NoteEditors = Map<string,ReturnType<typeof createNoteEditor>>;
export const NoteLibrary = createContext<{
  editors:NoteEditors;
  show:(request:NoteRequest)=>void;
  follow:(key:string)=>boolean;
} | null>(null);

// A mounted editor owns its pending save. A closed tab may also have an
// unsaved recovery draft. Never bypass either with a second writer.
export async function savedRevision(item:SourceSummary, editors:NoteEditors, locale:Locale) {
  const editor=editors.get(item.id);
  if (editor) {
    const saved=await editor.save();
    if (editor.getSnapshot().status==='saved') return saved.revision;
    throw Error(L(locale,'请先保存笔记再试。','Save your changes first.'));
  }
  if (hasNoteRecovery(item.id,localStorage))
    throw Error(L(locale,'请打开笔记处理未保存的草稿。','Open the note to review the unsaved draft.'));
  if (item.noteRevision===undefined) throw Error(L(locale,'请刷新资料库后重试。','Refresh the library and try again.'));
  return item.noteRevision;
}
