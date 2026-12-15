import { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, ChevronRight, FileText, Globe, MessageSquare, Pencil, RotateCcw, Search, Sparkles, Trash2, X } from 'lucide-react';
import type { ChatConversation, ChatProject } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

export type ChatTitleTarget = { kind: 'project'; sourceId: string } | { kind: 'conversation'; sourceId: string; sessionId?: string };

interface Props {
  locale: Locale;
  projects?: ChatProject[];
  activeSourceId?: string;
  activeSessionId?: string;
  error?: string;
  aiEnabled: boolean;
  onClose: () => void;
  onOpen: (sourceId: string, sessionId?: string) => void;
  onRename: (target: ChatTitleTarget, title: string) => Promise<void>;
  onSuggest: (target: ChatTitleTarget) => Promise<string>;
  onDelete: (sourceId: string, sessionId?: string) => Promise<void>;
}

export function ChatCatalog({ locale, projects, activeSourceId, activeSessionId, error, aiEnabled, onClose, onOpen, onRename, onSuggest, onDelete }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => new Map<string, boolean>());
  const [editing, setEditing] = useState<{ target: ChatTitleTarget; original: string; value: string }>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [removing, setRemoving] = useState<{ sourceId: string; sessionId?: string; title: string }>();
  const confirmation = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!removing) return;
    const element = confirmation.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, [removing]);
  function cancelRemoval() {
    confirmation.current?.close();
    setRemoving(undefined);
    setFeedback('');
  }
  const term = query.trim().toLocaleLowerCase();
  const conversationName = (conversation: ChatConversation) => conversation.title || (conversation.id
    ? L(locale, '新会话', 'New chat') : L(locale, '原始会话', 'Original chat'));
  const visible = (projects ?? []).flatMap(project => {
    if (!term || [project.title, project.sourceTitle].some(title => title.toLocaleLowerCase().includes(term))) return [project];
    const conversations = project.conversations.filter(conversation => conversationName(conversation).toLocaleLowerCase().includes(term));
    return conversations.length ? [{ ...project, conversations }] : [];
  });

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setFeedback('');
    try { await action(); }
    catch (err) { setFeedback(err instanceof Error ? err.message : L(locale, '操作失败', 'Action failed')); }
    finally { setBusy(false); }
  }

  const matchEdit = (target: ChatTitleTarget) => editing?.target.sourceId === target.sourceId && editing.target.kind === target.kind
    && (target.kind === 'project' || (editing.target.kind === 'conversation' && editing.target.sessionId === target.sessionId));

  function editTitle(target: ChatTitleTarget, title: string) {
    setFeedback('');
    setEditing({ target, original: title, value: title });
  }

  function renameForm(canSuggest: boolean) {
    const edit = editing!;
    const label = edit.target.kind === 'project' ? L(locale, '项目标题', 'Project title') : L(locale, '会话标题', 'Conversation title');
    return <form className="chat-catalog-rename" onSubmit={event => {
      event.preventDefault();
      void act(async () => { await onRename(edit.target, edit.value); setEditing(undefined); });
    }}>
      <input key={`${edit.target.sourceId}:${edit.target.kind === 'conversation' ? edit.target.sessionId ?? 'original' : 'project'}`}
        autoFocus aria-label={label} placeholder={label} value={edit.value} maxLength={120} disabled={busy}
        onChange={event => setEditing({ ...edit, value: event.target.value })} />
      {aiEnabled && canSuggest && <button type="button" className="icon-btn sm" disabled={busy}
        aria-label={L(locale, '用 AI 概括标题', 'Suggest a title with AI')}
        title={edit.target.kind === 'project'
          ? L(locale, '将资料标题和正文开头交给模型概括', 'Send the document title and opening to the model')
          : L(locale, '将前几条提问交给模型概括', 'Send the opening questions to the model')}
        onClick={() => void act(async () => { setEditing({ ...edit, value: await onSuggest(edit.target) }); })}><Sparkles size={15} /></button>}
      <button type="button" className="icon-btn sm" disabled={busy} title={L(locale, '恢复自动标题', 'Restore automatic title')}
        aria-label={L(locale, '恢复自动标题', 'Restore automatic title')}
        onClick={() => void act(async () => { await onRename(edit.target, ''); setEditing(undefined); })}><RotateCcw size={14} /></button>
      <button type="submit" className="icon-btn sm" disabled={busy || edit.value.trim() === edit.original.trim() || !edit.value.trim()}
        aria-label={L(locale, '保存标题', 'Save title')} title={L(locale, '保存标题', 'Save title')}><Check size={16} /></button>
      <button type="button" className="icon-btn sm" disabled={busy} onClick={() => setEditing(undefined)}
        aria-label={L(locale, '取消编辑', 'Cancel editing')} title={L(locale, '取消编辑', 'Cancel editing')}><X size={15} /></button>
    </form>;
  }

  return <dialog ref={dialog} data-liquid-glass="modal" className="chat-catalog" aria-labelledby="chat-catalog-title"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <header className="chat-catalog-header">
      <h2 id="chat-catalog-title">{L(locale, '历史会话', 'Conversations')}</h2>
      <button type="button" className="icon-btn sm" aria-label={L(locale, '关闭', 'Close')} title={L(locale, '关闭', 'Close')} onClick={onClose}><X size={17} /></button>
    </header>
    <label className="chat-catalog-search">
      <Search size={16} aria-hidden="true" />
      <input ref={search} type="search" autoFocus aria-label={L(locale, '搜索项目或会话', 'Search projects or conversations')}
        placeholder={L(locale, '搜索项目或会话', 'Search projects or conversations')}
        value={query} onChange={event => { setQuery(event.target.value); setEditing(undefined); setFeedback(''); }} />
    </label>
    {!removing && (error || feedback) && <p className="error" role="alert">{feedback || error}</p>}
    {busy && !removing && <p className="chat-catalog-status muted" role="status">{L(locale, '处理中…', 'Working…')}</p>}
    <div className="chat-catalog-list">
      {!projects && !error && <p className="muted" role="status">{L(locale, '正在加载会话…', 'Loading conversations…')}</p>}
      {projects && !visible.length && <p className="muted">{term ? L(locale, '没有匹配的会话', 'No matches') : L(locale, '还没有历史会话', 'No conversations yet')}</p>}
      {visible.map((project, index) => {
        const open = Boolean(term) || (expanded.get(project.sourceId) ?? (activeSourceId ? activeSourceId === project.sourceId : index === 0));
        const target = { kind: 'project', sourceId: project.sourceId } as const;
        const Icon = project.kind === 'pdf' ? BookOpen : project.kind === 'web' ? Globe : FileText;
        return <section className="chat-project-group" key={project.sourceId}>
          <div className="chat-project-head">
            {matchEdit(target) ? renameForm(true) : <>
              <button className="chat-project-toggle" type="button" aria-expanded={open}
                onClick={() => setExpanded(previous => new Map(previous).set(project.sourceId, !open))}>
                <ChevronRight size={14} className="chat-project-chevron" aria-hidden="true" />
                <Icon size={16} aria-hidden="true" />
                <span title={project.title}>{project.title}</span>
              </button>
              <button type="button" className="icon-btn sm" title={L(locale, '修改项目标题', 'Rename project')}
                aria-label={L(locale, `修改项目标题 ${project.title}`, `Rename project ${project.title}`)}
                disabled={busy} onClick={() => editTitle(target, project.title)}><Pencil size={14} /></button>
            </>}
          </div>
          {open && <div className="chat-project-conversations">
            {project.conversations.map(conversation => {
              const title = conversationName(conversation);
              const session = { kind: 'conversation', sourceId: project.sourceId, sessionId: conversation.id } as const;
              const isCurrent = project.sourceId === activeSourceId && conversation.id === activeSessionId;
              return <div key={conversation.id ?? 'original'} className={`chat-project-conversation${isCurrent ? ' is-current' : ''}`}>
                {matchEdit(session) ? renameForm(Boolean(conversation.title)) : <>
                  <button type="button" className="chat-project-open" aria-current={isCurrent} title={title} disabled={busy}
                    onClick={() => onOpen(project.sourceId, conversation.id)}><MessageSquare size={14} aria-hidden="true" /><span>{title}</span></button>
                  <button type="button" className="icon-btn xs" disabled={busy} title={L(locale, '修改会话标题', 'Rename conversation')}
                    aria-label={L(locale, `修改会话标题 ${title}`, `Rename conversation ${title}`)}
                    onClick={() => editTitle(session, conversation.title)}><Pencil size={13} /></button>
                  <button type="button" className="icon-btn xs danger" disabled={busy}
                    title={L(locale, '删除会话', 'Delete conversation')} aria-label={L(locale, `删除会话 ${title}`, `Delete conversation ${title}`)}
                    onClick={() => { setFeedback(''); setRemoving({ sourceId: project.sourceId, sessionId: conversation.id, title }); }}><Trash2 size={13} /></button>
                </>}
              </div>;
            })}
          </div>}
        </section>;
      })}
    </div>
    {removing && <dialog ref={confirmation} data-liquid-glass="modal" className="modal-card chat-delete-dialog" aria-labelledby="chat-delete-title" aria-describedby="chat-delete-body"
      onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) cancelRemoval(); }}>
      <h2 id="chat-delete-title">{L(locale, '删除会话？', 'Delete conversation?')}</h2>
      <p id="chat-delete-body">{L(locale,
        `「${removing.title}」中的问答和收录的回答将永久删除。`,
        `The messages and saved replies in “${removing.title}” will be permanently deleted.`)}</p>
      {feedback && <p className="error" role="alert">{feedback}</p>}
      <div className="actions">
        <button type="button" autoFocus disabled={busy} onClick={cancelRemoval}>{L(locale, '取消', 'Cancel')}</button>
        <button type="button" className="danger chat-delete-confirm" disabled={busy} onClick={() => void act(async () => {
          await onDelete(removing.sourceId, removing.sessionId);
          confirmation.current?.close();
          setRemoving(undefined);
          search.current?.focus();
        })}>{busy ? L(locale, '正在删除…', 'Deleting…') : L(locale, '删除会话', 'Delete conversation')}</button>
      </div>
    </dialog>}
  </dialog>;
}
