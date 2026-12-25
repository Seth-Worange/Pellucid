import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ListPlus, LoaderCircle, Paperclip, Quote, X } from 'lucide-react';
import { attachmentKey, attachments } from './chat-attachments.ts';
import type { Anchor, ChatSelection } from './protocol.ts';
import './turn-context.css';

export function imageFiles(files: FileList) {
  return Array.from(files).filter(file => file.type.startsWith('image/'));
}

export function AttachImages({ english, onFile }: { english?: boolean; onFile: (file: File) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const label = english ? 'Attach images' : '添加图片';
  return <>
    <input hidden ref={picker} type="file" multiple accept="image/*" aria-label={label}
      onChange={event => {
        if (event.target.files) imageFiles(event.target.files).forEach(onFile);
        event.target.value = '';
      }} />
    <button type="button" className="icon-btn sm attach-images" title={label} aria-label={label}
      onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
  </>;
}

export function ComposerAttachments({ selection, attaching, english, renderImage, remove, collect }: {
  selection?: ChatSelection;
  attaching: boolean;
  english?: boolean;
  renderImage: (asset: string) => ReactNode;
  remove: (index: number) => void;
  collect?: (item: Anchor) => void;
}) {
  const row = useRef<HTMLDivElement>(null);
  const items = attachments(selection);
  const count = useRef(0);
  useLayoutEffect(() => {
    if (row.current && items.length > count.current) row.current.scrollTop = row.current.scrollHeight;
    count.current = items.length;
  }, [items.length]);
  if (!items.length && !attaching) return null;
  const save = english ? 'Add to materials' : '加入整理';
  return <div className="chat-attachments" ref={row} role="list" aria-label={english ? 'Attachments' : '附件'}>
    {items.map((a, index) => {
      const label = (english ? 'Remove attachment ' : '移除附件 ') + (index + 1);
      return <div key={attachmentKey(a)} role="listitem" className="chat-chip" data-image={!!a.imageAsset}
        title={a.exact}>
        {a.imageAsset ? renderImage(a.imageAsset) : <>
          {a.page ? <span className="chat-chip-page">p. {a.page}</span> : <Quote size={13} />}
          <span className="chat-chip-text">{a.exact}</span>
        </>}
        {collect && <button type="button" className="icon-btn xs" title={save} aria-label={save}
          onClick={() => collect(a)}><ListPlus size={14} /></button>}
        <button type="button" className="icon-btn xs" title={label} aria-label={label}
          onClick={() => remove(index)}><X size={13} /></button>
      </div>;
    })}
    {attaching && <span role="status" aria-label={english ? 'Attaching' : '添加中'}><LoaderCircle size={15} /></span>}
  </div>;
}
