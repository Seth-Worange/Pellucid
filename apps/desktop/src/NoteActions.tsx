import { useId, useRef } from 'react';
import { Download, Ellipsis, FileText, FileType, Trash2 } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

export function NoteActions({ locale, disabled, saveFile, destination, publish, children, remove, title: noteTitle }: {
  locale: Locale; disabled: boolean; saveFile: (format: 'md' | 'pdf') => void;
  destination?: string; publish: () => void;
  children?: React.ReactNode; remove?: () => void; title: string;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const confirm = useRef(remove);
  const id = useId();
  const title = L(locale, '笔记选项与导出', 'Note options and export');
  return <>
    <button type="button" className="icon-btn sm" aria-label={title} title={title} ref={trigger} popoverTarget={id}>
      <Ellipsis size={18}/>
    </button>
    <div className="note-export-menu" data-liquid-glass="popover" id={id} popover="auto" role="group" aria-label={title}
      onBeforeToggle={e => {
        if (e.newState !== 'open' || !trigger.current) return;
        const box = trigger.current.getBoundingClientRect();
        e.currentTarget.style.top = Math.max(8, Math.min(box.bottom + 6, innerHeight - 260)) + 'px';
        e.currentTarget.style.left = Math.max(8, Math.min(box.right - 208, innerWidth - 216)) + 'px';
      }}
      onClick={e => { if ((e.target as Element).closest('button')) e.currentTarget.hidePopover(); }}>
      {children}
      <button disabled={disabled} onClick={() => saveFile('md')}><FileText size={15}/>{L(locale, '导出 Markdown', 'Export Markdown')}</button>
      <button disabled={disabled} onClick={() => saveFile('pdf')}><FileType size={15}/>{L(locale, '导出 PDF', 'Export PDF')}</button>
      {destination && <><hr/><button disabled={disabled} onClick={publish}><Download size={15}/>{destination}</button></>}
      {remove && <><hr/><button className="danger" disabled={disabled} onClick={() => {
        confirm.current = remove;
        dialog.current?.showModal();
      }}><Trash2 size={15}/>{L(locale,'删除阅读笔记','Delete reading note')}</button></>}
    </div>
    {remove && <dialog ref={dialog} data-liquid-glass="modal" className="modal-card chat-delete-dialog"
      aria-labelledby={id + '-title'} aria-describedby={id + '-body'} onCancel={e => e.stopPropagation()}>
      <h2 id={id + '-title'}>{L(locale, '删除阅读笔记？', 'Delete reading note?')}</h2>
      <p id={id + '-body'}>{L(locale, '将删除「' + noteTitle + '」的本地笔记全文（包括手写内容）和待采纳建议。原资料、批注、问答和已导出的文件会保留。',
        'Delete the local note “' + noteTitle + '”, including your edits and pending suggestions. The source, annotations, chats and exports will remain.')}</p>
      <div className="actions">
        <button type="button" autoFocus onClick={() => dialog.current?.close()}>{L(locale,'取消','Cancel')}</button>
        <button type="button" disabled={disabled} className="danger chat-delete-confirm" onClick={() => {
          dialog.current?.close();
          confirm.current?.();
        }}>{L(locale,'删除笔记','Delete note')}</button>
      </div>
    </dialog>}
  </>;
}
