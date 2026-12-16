import { useEffect, useId, useRef, useState } from 'react';
import { ArrowUpRight, LoaderCircle } from 'lucide-react';
import type { NotionExportResult, NotionExportTarget } from '../../../shared/protocol.ts';
import { L, type Locale } from './i18n.ts';

type Review = { target: NotionExportTarget; revision: number };
type Publication =
  | { phase: 'preparing' }
  | { phase: 'ready'; review: Review }
  | { phase: 'publishing'; review: Review }
  | { phase: 'failed'; message: string; pageId?: string | null }
  | { phase: 'done'; result: NotionExportResult };

export function NotionPublishDialog({ locale, prepare, publish, onClose, onOpenPage }: {
  locale: Locale;
  prepare: () => Promise<Review>;
  publish: (review: Review) => Promise<NotionExportResult>;
  onClose: () => void;
  onOpenPage: (url: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [state, setState] = useState<Publication>({ phase: 'preparing' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { if (element?.open) element.close(); };
  }, []);

  useEffect(() => {
    let stale = false;
    void prepare().then(
      review => { if (!stale) setState({ phase: 'ready', review }); },
      error => {
        if (!stale) setState({ phase: 'failed', message: error instanceof Error ? error.message : L(locale, '无法准备发布', 'Could not prepare publication') });
      },
    );
    return () => { stale = true; };
  }, [attempt, locale, prepare]);

  async function confirm(review: Review) {
    setState({ phase: 'publishing', review });
    try {
      setState({ phase: 'done', result: await publish(review) });
    } catch (error) {
      setState({ phase: 'failed', pageId: review.target.pageId, message: error instanceof Error ? error.message : L(locale, '无法发布到 Notion', 'Could not publish to Notion') });
    }
  }

  const publishing = state.phase === 'publishing';
  const target = state.phase === 'ready' || state.phase === 'publishing' ? state.review.target : undefined;
  return (
    <dialog ref={dialog} data-liquid-glass="modal" className="modal-card notion-publish-dialog" aria-labelledby={titleId}
      onClick={event => { if (event.target === event.currentTarget && !publishing) onClose(); }}
      onCancel={event => {
        event.preventDefault();
        if (!publishing) onClose();
      }}>
      <h2 id={titleId}>{L(locale, '同步到 Notion', 'Sync to Notion')}</h2>
      {state.phase === 'preparing' && <p className="notion-publish-status" role="status">
        <LoaderCircle className="spin" size={15} aria-hidden="true" />
        {L(locale, '正在准备同步…', 'Preparing to sync…')}
      </p>}
      {target && <div className="notion-publish-target">
        <strong>{target.noteTitle || L(locale, '整理稿', 'Draft')}</strong>
        <small>{target.pageId
          ? L(locale, '将更新并覆盖已有页面：', 'Will update existing page in: ')
          : L(locale, '保存到：', 'Save to: ')}
          {target.destinationTitle || (target.parentType === 'database'
            ? L(locale, '未命名数据库', 'Untitled database') : L(locale, '未命名页面', 'Untitled page'))}</small>
      </div>}
      {publishing && <p className="notion-publish-status" role="status">
        <LoaderCircle className="spin" size={15} aria-hidden="true" />
        {L(locale, '正在同步到 Notion…', 'Syncing to Notion…')}
      </p>}
      {state.phase === 'failed' && <p className="error" role="alert">{state.message}</p>}
      {state.phase === 'done' && <p role="status">{state.result.updated
        ? L(locale, '已同步', 'Synced') : L(locale, '已经是最新内容', 'Already up to date')}</p>}
      <div className="actions">
        {!publishing && <button type="button" autoFocus onClick={onClose}>{state.phase === 'done'
          ? L(locale, '完成', 'Done') : L(locale, '取消', 'Cancel')}</button>}
        {state.phase === 'ready' && <button type="button" className="primary" onClick={() => void confirm(state.review)}>{L(locale, '同步', 'Sync')}</button>}
        {state.phase === 'failed' && state.pageId && <button type="button" onClick={() => onOpenPage('https://www.notion.so/' + state.pageId!.replaceAll('-', ''))}>
          {L(locale, '查看页面', 'View page')} <ArrowUpRight size={14} aria-hidden="true" />
        </button>}
        {state.phase === 'failed' && <button type="button" className="primary" onClick={() => {
          setState({ phase: 'preparing' });
          setAttempt(value => value + 1);
        }}>{L(locale, '重新检查', 'Check Again')}</button>}
        {state.phase === 'done' && <button type="button" className="primary" onClick={() => onOpenPage(state.result.url)}>
          {L(locale, '在 Notion 中打开', 'Open in Notion')} <ArrowUpRight size={14} aria-hidden="true" />
        </button>}
      </div>
    </dialog>
  );
}
