import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BookPlus, MessageSquare, PenLine, Sigma, Trash2 } from 'lucide-react';
import { HIGHLIGHT_COLORS } from '../../../shared/protocol.ts';
import type { AnnotationEdits } from '../../../shared/annotation-edits.ts';
import type { Annotation, HighlightColor } from '../../../shared/protocol.ts';
import { RichText } from './MarkdownView.tsx';
import { AssetImage } from './AssetImage.tsx';
import { L, type Locale } from './i18n.ts';

const COLOR_NAMES: Record<HighlightColor, [string, string]> = {
  amber: ['琥珀黄', 'Amber'],
  sage: ['苔藓绿', 'Sage'],
  sky: ['晴空蓝', 'Sky'],
  rose: ['珊瑚红', 'Rose'],
};

export function AnnotationCard({ edits, locale, annotation, token, busy, ocrEnabled, autoFocus, update, remove, locate, askAbout, ocrAsset, insertNote, insertElsewhere }: {
  edits: AnnotationEdits; locale: Locale; annotation: Annotation; token: string; busy: boolean; ocrEnabled: boolean; autoFocus: boolean;
  update: (patch: { comment?: string; color?: HighlightColor }) => void; remove: () => void;
  insertNote: (comment: string) => void;
  insertElsewhere?: (comment:string)=>void;
  locate: () => void; askAbout: () => void; ocrAsset: (asset: string) => Promise<string>;
}) {
  const subscribe = useCallback((fn: () => void) => edits.subscribe(annotation.id, fn), [edits, annotation.id]);
  const draft = useSyncExternalStore(subscribe, () => edits.draft(annotation.id));
  const comment = draft ?? annotation.comment;
  const [ocring, setOcring] = useState(false);
  const [ocrErr, setOcrErr] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (autoFocus) ref.current?.focus(); }, [autoFocus]);
  const activeColor = annotation.color || 'amber';
  const dirty = draft !== undefined;
  const hasComment = Boolean(annotation.comment.trim() || comment.trim());
  const saveIfDirty = () => {
    if (dirty) update({ comment });
  };
  return <article id={'annotation-' + annotation.id} className={'card stack' + (autoFocus ? ' annotation-current' : '')}>
    {annotation.anchor.imageAsset && <button className="annotation-jump" onClick={locate} aria-label={L(locale, '定位框选区域', 'Locate marked region')}><AssetImage asset={annotation.anchor.imageAsset} token={token} locale={locale} /></button>}
    <blockquote className={`quote-${activeColor}`}>
      <button className="annotation-jump" type="button" onClick={locate} title={L(locale, '定位来源', 'Locate source')}>
      {annotation.anchor.note && <span className="muted">{L(locale, '笔记', 'Note')} · </span>}
      {annotation.anchor.chat && <span className="muted">{L(locale, '对话', 'Chat')} · </span>}
      {annotation.anchor.page && <span className="mono muted">p.{annotation.anchor.page} · </span>}
      {annotation.anchor.pageUrl && (
        <span className="ann-page-url mono muted" title={annotation.anchor.pageUrl}>
          {(() => { try { const u = new URL(annotation.anchor.pageUrl); return decodeURIComponent(u.pathname).replace(/^\/|\/$/g, '') || u.hostname; } catch { return annotation.anchor.pageUrl; } })()} ·{' '}
        </span>
      )}
      {annotation.anchor.exact}</button>
    </blockquote>
    {comment.includes('$') && (
      <div className="comment-math-preview">
        <RichText locale={locale} text={comment} citations={[]} onCite={() => {}} />
      </div>
    )}
    <textarea
      ref={ref}
      rows={2}
      aria-label={L(locale, '批注内容', 'Annotation note')}
      placeholder={L(locale, '添加批注…', 'Add a note…')}
      value={comment}
      onChange={e => edits.edit(annotation.id, e.target.value)}
      onBlur={saveIfDirty}
      onKeyDown={e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          saveIfDirty();
        }
      }}
    />
    {ocrErr && <p className="error">{ocrErr}</p>}
    <div className="card-footer">
      <div className="swatches">
        {HIGHLIGHT_COLORS.map(color => <button key={color} type="button" className={`swatch swatch-${color}`}
          aria-label={locale === 'en' ? COLOR_NAMES[color][1] : COLOR_NAMES[color][0]} aria-pressed={activeColor === color} disabled={busy} onClick={() => update({ color })} />)}
      </div>
      <div className="actions">
        <button type="button" className="tool-btn" disabled={busy} onClick={() => insertNote(comment)}
          data-tooltip={busy ? L(locale,'请等待当前操作完成','Wait for the current action to finish') : undefined}>
          <PenLine size={14} />{L(locale, '插入笔记', 'Insert into note')}
        </button>
        {insertElsewhere && <button type="button" className="icon-btn sm" disabled={busy} onClick={()=>insertElsewhere(comment)}
          title={L(locale,'插入独立笔记','Add to standalone note')} aria-label={L(locale,'插入独立笔记','Add to standalone note')}>
          <BookPlus size={15}/></button>}
        {annotation.anchor.imageAsset && ocrEnabled && (
          <button type="button" className="icon-btn sm" disabled={busy || ocring} title={L(locale, '识别截图中的公式 / 文字为 LaTeX', 'Recognize formula / text as LaTeX')} aria-label={L(locale, '公式识别', 'Recognize formula')}
            onClick={() => {
              setOcrErr('');
              setOcring(true);
              void ocrAsset(annotation.anchor.imageAsset!)
                .then(text => {
                  const cur = edits.draft(annotation.id) ?? comment;
                  edits.edit(annotation.id, cur.trim() ? `${cur.trimEnd()}\n\n${text}` : text);
                })
                .catch(err => setOcrErr(err instanceof Error ? err.message : L(locale, '公式识别失败', 'Formula OCR failed')))
                .finally(() => setOcring(false));
            }}>
            <Sigma size={14} />
          </button>
        )}
        <button type="button" className="icon-btn sm" title={L(locale, '围绕此批注追问 AI', 'Ask AI about this highlight')} aria-label={L(locale, '围绕此批注追问 AI', 'Ask AI about this highlight')} onClick={askAbout}><MessageSquare size={14} /></button>

        {confirmDelete ? (
          <>
            <button type="button" className="chat-action-btn danger" disabled={busy} onClick={() => { setConfirmDelete(false); remove(); }}>
              {L(locale, '确认删除', 'Delete')}
            </button>
            <button type="button" className="chat-action-btn" onClick={() => setConfirmDelete(false)}>
              {L(locale, '取消', 'Cancel')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="icon-btn sm danger"
            title={L(locale, '删除高亮', 'Delete highlight')}
            aria-label={L(locale, '删除高亮', 'Delete highlight')}
            onClick={() => { if (hasComment) setConfirmDelete(true); else remove(); }}
          >
            <Trash2 size={14} />
          </button>
        )}
        {dirty && <button type="button" disabled={busy} onClick={saveIfDirty}>{L(locale, '保存', 'Save')}</button>}
      </div>
    </div>
  </article>;
}
