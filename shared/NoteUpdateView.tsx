import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Check, Eye, GitCompareArrows } from 'lucide-react';
import type { Citation, NoteChange } from './protocol.ts';
import { defaultOmissions } from './note-sections.ts';
import { parseChatFlow } from './chat-flow.ts';
import { ChatFlowView } from './ChatFlowView.tsx';
import { NoteSources } from './NoteSources.tsx';
import {
  buildNoteDocumentSlots,
  diffMarkdownBlocks,
  parseMarkdownBlocks,
  summarizeNoteChanges,
  tokenizeFormattedInline,
  type InlineDiffOp,
  type InlineToken,
  type ListItemDiff,
  type MarkdownBlock,
  type RenderedBlockDiff,
} from './rendered-note-diff.ts';
import './note-diff.css';

export interface NoteUpdateRenderers {
  renderMath?: (expr: string, display: boolean) => ReactNode;
  renderImage?: (src: string, alt: string, href?: string) => ReactNode;
  renderCitation?: (id: string) => ReactNode;
  onOpenLink?: (href: string) => void;
}

function wrapStyle(node: ReactNode, token: InlineToken, key: string): ReactNode {
  let out = node;
  if (token.style?.italic) out = <em key={`${key}-em`}>{out}</em>;
  if (token.style?.bold) out = <strong key={`${key}-b`}>{out}</strong>;
  return out;
}

function renderToken(token: InlineToken, key: string, renderers: NoteUpdateRenderers): ReactNode {
  let inner: ReactNode;
  switch (token.kind) {
    case 'text':
      inner = token.text;
      break;
    case 'code':
      inner = <code key={key}>{token.text}</code>;
      break;
    case 'math':
      inner = renderers.renderMath
        ? <Fragment key={key}>{renderers.renderMath(token.expr, false)}</Fragment>
        : <code key={key} className="nd-math-fallback">{token.expr}</code>;
      break;
    case 'cite':
      inner = renderers.renderCitation
        ? <Fragment key={key}>{renderers.renderCitation(token.id)}</Fragment>
        : `[${token.id}]`;
      break;
    case 'image':
      inner = renderers.renderImage
        ? <Fragment key={key}>{renderers.renderImage(token.src, token.alt)}</Fragment>
        : <span key={key} className="muted">[{token.alt || 'image'}]</span>;
      break;
    case 'link':
      inner = (
        <a
          key={key}
          href={token.href}
          className="md-link"
          title={token.href}
          target="_blank"
          rel="noopener noreferrer"
          onClick={renderers.onOpenLink ? e => {
            e.preventDefault();
            renderers.onOpenLink!(token.href);
          } : undefined}
        >
          {token.label}
        </a>
      );
      break;
  }
  return wrapStyle(inner, token, key);
}

function renderPlainInline(raw: string, renderers: NoteUpdateRenderers): ReactNode {
  const tokens = tokenizeFormattedInline(raw);
  return tokens.map((token, idx) => <Fragment key={idx}>{renderToken(token, `t-${idx}`, renderers)}</Fragment>);
}

function renderInlineOps(ops: InlineDiffOp[], renderers: NoteUpdateRenderers): ReactNode {
  return ops.map((op, opIdx) => {
    const content = op.tokens.map((token, tIdx) => (
      <Fragment key={tIdx}>{renderToken(token, `${opIdx}-${tIdx}`, renderers)}</Fragment>
    ));
    if (op.kind === 'added') return <ins key={opIdx} className="nd-ins">{content}</ins>;
    if (op.kind === 'removed') return <del key={opIdx} className="nd-del">{content}</del>;
    return <Fragment key={opIdx}>{content}</Fragment>;
  });
}

function renderHeadingTag(level: 1 | 2 | 3 | 4 | 5 | 6, content: ReactNode, className?: string) {
  if (level === 1) return <h1 className={className}>{content}</h1>;
  if (level === 2) return <h2 className={className}>{content}</h2>;
  if (level === 3) return <h3 className={className}>{content}</h3>;
  if (level === 4) return <h4 className={className}>{content}</h4>;
  if (level === 5) return <h5 className={className}>{content}</h5>;
  return <h6 className={className}>{content}</h6>;
}

function renderBlockContent(block: MarkdownBlock, renderers: NoteUpdateRenderers, en: boolean): ReactNode {
  switch (block.kind) {
    case 'heading':
      return renderHeadingTag(block.level, renderPlainInline(block.text, renderers));
    case 'paragraph':
      return <p>{renderPlainInline(block.text, renderers)}</p>;
    case 'blockquote':
      return <blockquote>{renderPlainInline(block.text, renderers)}</blockquote>;
    case 'hr':
      return <hr />;
    case 'math':
      return renderers.renderMath
        ? <>{renderers.renderMath(block.expr, true)}</>
        : <pre className="nd-math-block">{block.expr}</pre>;
    case 'image':
      return (
        <figure className="md-figure">
          {renderers.renderImage
            ? renderers.renderImage(block.src, block.alt, block.href)
            : <span className="muted">[{block.alt || block.src}]</span>}
        </figure>
      );
    case 'code': {
      const flow = parseChatFlow(block.lang, block.code);
      if (flow) {
        return (
          <ChatFlowView
            stages={flow}
            code={block.code}
            inline={value => renderPlainInline(value, renderers)}
            en={en}
          />
        );
      }
      return (
        <div className="code-block">
          <pre><code>{block.code}</code></pre>
        </div>
      );
    }
    case 'list': {
      const items = block.items.map((item, idx) => {
        const nest = item.depth ? `md-nested-${item.depth}` : '';
        return item.checked !== undefined ? (
          <li key={idx} className={`md-task${nest ? ` ${nest}` : ''}`}>
            <input type="checkbox" readOnly checked={item.checked} aria-label={item.checked ? (en ? 'Completed' : '已完成') : (en ? 'Incomplete' : '未完成')} />
            <span>{renderPlainInline(item.text, renderers)}</span>
          </li>
        ) : (
          <li key={idx} className={nest || undefined}>{renderPlainInline(item.text, renderers)}</li>
        );
      });
      return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
    }
    case 'table':
      return (
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>{block.headers.map((h, i) => <th key={i}>{renderPlainInline(h, renderers)}</th>)}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {block.headers.map((_, cIdx) => <td key={cIdx}>{renderPlainInline(row[cIdx] ?? '', renderers)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderListItemDiff(entry: ListItemDiff, idx: number, renderers: NoteUpdateRenderers, en: boolean) {
  const nestClass = (depth?: number) => (depth ? ` md-nested-${depth}` : '');
  if (entry.kind === 'same') {
    const item = entry.item;
    const cls = `${item.checked !== undefined ? 'md-task' : ''}${nestClass(item.depth)}`.trim() || undefined;
    return item.checked !== undefined ? (
      <li key={idx} className={cls}>
        <input type="checkbox" readOnly checked={item.checked} aria-label={item.checked ? (en ? 'Completed' : '已完成') : (en ? 'Incomplete' : '未完成')} />
        <span>{renderPlainInline(item.text, renderers)}</span>
      </li>
    ) : (
      <li key={idx} className={cls}>{renderPlainInline(item.text, renderers)}</li>
    );
  }
  if (entry.kind === 'added') {
    const item = entry.item;
    return (
      <li key={idx} className={`nd-li is-added${item.checked !== undefined ? ' md-task' : ''}${nestClass(item.depth)}`}>
        {item.checked !== undefined && <input type="checkbox" readOnly checked={item.checked} aria-label={item.checked ? (en ? 'Completed' : '已完成') : (en ? 'Incomplete' : '未完成')} />}
        <span>{renderPlainInline(item.text, renderers)}</span>
      </li>
    );
  }
  if (entry.kind === 'removed') {
    const item = entry.item;
    return (
      <li key={idx} className={`nd-li is-removed${item.checked !== undefined ? ' md-task' : ''}${nestClass(item.depth)}`}>
        {item.checked !== undefined && <input type="checkbox" readOnly checked={item.checked} aria-label={item.checked ? (en ? 'Completed' : '已完成') : (en ? 'Incomplete' : '未完成')} />}
        <span>{renderPlainInline(item.text, renderers)}</span>
      </li>
    );
  }
  const item = entry.after;
  return (
    <li key={idx} className={`nd-li is-modified${item.checked !== undefined ? ' md-task' : ''}${nestClass(item.depth)}`}>
      {item.checked !== undefined && <input type="checkbox" readOnly checked={item.checked} aria-label={item.checked ? (en ? 'Completed' : '已完成') : (en ? 'Incomplete' : '未完成')} />}
      <span>{renderInlineOps(entry.inline, renderers)}</span>
    </li>
  );
}

function renderDiffEntry(entry: RenderedBlockDiff, idx: number, renderers: NoteUpdateRenderers, en: boolean): ReactNode {
  switch (entry.kind) {
    case 'same':
      return <Fragment key={idx}>{renderBlockContent(entry.block, renderers, en)}</Fragment>;
    case 'added':
      return (
        <div key={idx} className={`nd-block is-added${entry.block.kind === 'heading' ? ' is-heading' : ''}`}>
          {renderBlockContent(entry.block, renderers, en)}
        </div>
      );
    case 'removed':
      return (
        <div key={idx} className={`nd-block is-removed${entry.block.kind === 'heading' ? ' is-heading' : ''}`}>
          {renderBlockContent(entry.block, renderers, en)}
        </div>
      );
    case 'modified-heading':
      return (
        <div key={idx} className="nd-block is-modified is-heading">
          {renderHeadingTag(entry.level, renderInlineOps(entry.inline, renderers))}
        </div>
      );
    case 'modified-paragraph':
      return (
        <div key={idx} className="nd-block is-modified">
          <p>{renderInlineOps(entry.inline, renderers)}</p>
        </div>
      );
    case 'modified-blockquote':
      return (
        <div key={idx} className="nd-block is-modified">
          <blockquote>{renderInlineOps(entry.inline, renderers)}</blockquote>
        </div>
      );
    case 'modified-list': {
      const children = entry.items.map((item, i) => renderListItemDiff(item, i, renderers, en));
      return entry.ordered
        ? <ol key={idx} className="nd-list">{children}</ol>
        : <ul key={idx} className="nd-list">{children}</ul>;
    }
    case 'modified-table':
      return (
        <div key={idx} className="md-table-wrap nd-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {entry.headers.map((header, i) => (
                  <th key={i}>
                    {entry.headerDiff ? renderInlineOps(entry.headerDiff[i]!, renderers) : renderPlainInline(header, renderers)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {entry.rows.map((row, rIdx) => (
                <tr key={rIdx} className={row.kind !== 'same' ? `nd-tr is-${row.kind}` : undefined}>
                  {row.kind === 'modified'
                    ? row.cells.map((cell, cIdx) => (
                      <td key={cIdx}>
                        {cell.kind === 'modified' && cell.inline
                          ? renderInlineOps(cell.inline, renderers)
                          : renderPlainInline(cell.text, renderers)}
                      </td>
                    ))
                    : row.cells.map((cell, cIdx) => <td key={cIdx}>{renderPlainInline(cell, renderers)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderMarkdownBlocks(markdown: string, renderers: NoteUpdateRenderers, en: boolean) {
  const blocks = parseMarkdownBlocks(markdown);
  return blocks.map((block, idx) => <Fragment key={idx}>{renderBlockContent(block, renderers, en)}</Fragment>);
}

/** Review a single chat edit using the same block rendering as organized notes. */
export function NoteTextReview({ before, after, compare, renderers, en }: {
  before:string; after:string; compare:boolean; renderers:NoteUpdateRenderers; en:boolean;
}) {
  const diffs = useMemo(() => compare ? diffMarkdownBlocks(before, after) : [], [before, after, compare]);
  return <div className="nd-document">
    <article className="nd-article"><div className="nd-section-body">
      {compare ? diffs.map((entry, idx) => renderDiffEntry(entry, idx, renderers, en))
        : renderMarkdownBlocks(after, renderers, en)}
    </div></article>
  </div>;
}

function ChangeSection({
  change,
  selected,
  onToggle,
  viewMode,
  citations,
  onCiteEvidence,
  renderers,
  en,
}: {
  change: NoteChange;
  selected: boolean;
  onToggle: (checked: boolean) => void;
  viewMode: 'diff' | 'final';
  citations?: Citation[];
  onCiteEvidence: (citation: Citation) => void;
  renderers: NoteUpdateRenderers;
  en: boolean;
}) {
  const kind: 'added' | 'removed' | 'revised' = !change.after ? 'removed' : !change.before ? 'added' : 'revised';
  const diffs = useMemo(
    () => (viewMode === 'diff' && selected ? diffMarkdownBlocks(change.before, change.after) : []),
    [viewMode, selected, change.before, change.after],
  );
  const evidence = useMemo(
    () => citations?.filter(c => change.evidenceIds?.includes(c.id)) ?? [],
    [citations, change.evidenceIds],
  );

  // In "Final" preview mode, render the exact resulting article cleanly without diff chrome
  if (viewMode === 'final') {
    const resultingMarkdown = selected ? change.after : change.before;
    if (!resultingMarkdown.trim()) return null;
    return (
      <div className={`nd-final-section${change.isTitle ? ' is-title' : ''}`}>
        {renderMarkdownBlocks(resultingMarkdown, renderers, en)}
      </div>
    );
  }

  // Title change: render cleanly as finished H1 with accurate change kind accent
  if (change.isTitle) {
    return (
      <div className={`nd-section is-title is-${kind}`}>
        <div className="nd-section-body">
          {diffs.map((entry, idx) => renderDiffEntry(entry, idx, renderers, en))}
        </div>
      </div>
    );
  }

  const badgeText = kind === 'removed'
    ? (en ? 'Removed' : '移除')
    : change.protected
      ? (en ? 'Edited by you' : '含手写')
      : kind === 'added'
        ? (en ? 'Added' : '新增')
        : (en ? 'Revised' : '修订');

  return (
    <section
      className={`nd-section is-${kind}${change.protected ? ' is-protected' : ''}${selected ? '' : ' is-skipped'}`}
      aria-label={change.heading || (en ? 'Opening' : '开篇')}
    >
      <div className="nd-section-bar">
        <label className="nd-section-toggle">
          <input
            type="checkbox"
            checked={selected}
            onChange={e => onToggle(e.target.checked)}
          />
          <span className="nd-check-box" aria-hidden="true">
            {selected && <Check size={11} strokeWidth={2.6} />}
          </span>
          <span className={`nd-badge is-${kind}${change.protected ? ' is-protected' : ''}`}>
            {badgeText}
          </span>
          {!selected && (
            <span className="nd-skipped-tag">{en ? 'Skipped' : '保持原样'}</span>
          )}
        </label>
      </div>
      <div className="nd-section-body">
        {selected
          ? diffs.map((entry, idx) => renderDiffEntry(entry, idx, renderers, en))
          : (change.before.trim()
            ? renderMarkdownBlocks(change.before, renderers, en)
            : <div className="nd-skipped-preview">{renderMarkdownBlocks(change.after, renderers, en)}</div>)}
      </div>
      {selected && evidence.length > 0 && (
        <div className="nd-section-evidence">
          <NoteSources citations={evidence} onCite={onCiteEvidence} en={en} />
        </div>
      )}
    </section>
  );
}

export function NoteUpdateView({
  currentNote,
  changes,
  citations,
  omitted,
  onOmittedChange,
  onCiteEvidence,
  renderers = {},
  en = false,
  className = '',
}: {
  currentNote: string;
  changes: NoteChange[];
  citations?: Citation[];
  omitted: ReadonlySet<string>;
  onOmittedChange: (next: Set<string>) => void;
  onCiteEvidence: (citation: Citation) => void;
  renderers?: NoteUpdateRenderers;
  en?: boolean;
  className?: string;
}) {
  const [viewMode, setViewMode] = useState<'diff' | 'final'>('diff');
  const slots = useMemo(() => buildNoteDocumentSlots(currentNote, changes), [currentNote, changes]);
  const summary = useMemo(() => summarizeNoteChanges(changes), [changes]);
  const isSelected = (heading: string) => !omitted.has(heading);
  const bodyChanges = changes.filter(c => !c.isTitle);
  const individual = defaultOmissions(changes);
  const bulk = bodyChanges.filter(c => !individual.has(c.heading));
  const clearAll = bulk.every(c => isSelected(c.heading));
  const toggle = (items: NoteChange[], checked: boolean) => {
    const next = new Set(omitted);
    for (const { heading } of items) {
      if (checked) next.delete(heading);
      else next.add(heading);
    }
    onOmittedChange(next);
  };

  return (
    <div className={`nd-document${viewMode === 'final' ? ' is-final' : ''}${className ? ` ${className}` : ''}`}>
      <div data-liquid-glass="control" className="nd-toolbar">
        <div className="nd-summary" aria-label={en ? 'Change summary' : '改动摘要'}>
          {summary.added > 0 && (
            <span className="nd-stat is-added">
              +{summary.added} {en ? 'added' : '新增'}
            </span>
          )}
          {summary.revised > 0 && (
            <span className="nd-stat is-revised">
              ~{summary.revised} {en ? 'revised' : '修订'}
            </span>
          )}
          {summary.removed > 0 && (
            <span className="nd-stat is-removed">
              −{summary.removed} {en ? 'removed' : '移除'}
            </span>
          )}
          {summary.total === 0 && (
            <span className="nd-stat is-added">{en ? 'Title updated' : '标题更新'}</span>
          )}
          {bodyChanges.length > 1 && bulk.length > 0 && (
            <button
              type="button"
              className="nd-select-all-btn"
              title={en ? 'Select edits to personal text and deletions individually' : '手写内容和删除项需单独勾选'}
              onClick={() => toggle(clearAll ? bodyChanges : bulk, !clearAll)}
            >
              {clearAll ? (en ? 'Clear selection' : '取消全选') : (en ? 'Select all' : '全选')}
            </button>
          )}
        </div>
        <div className="nd-mode-switch" role="group" aria-label={en ? 'Preview mode' : '预览模式'}>
          <button
            type="button"
            className="nd-mode-btn"
            aria-pressed={viewMode === 'diff'}
            onClick={() => setViewMode('diff')}
          >
            <GitCompareArrows size={12} aria-hidden="true" />
            <span>{en ? 'Changes' : '标注改动'}</span>
          </button>
          <button
            type="button"
            className="nd-mode-btn"
            aria-pressed={viewMode === 'final'}
            onClick={() => setViewMode('final')}
          >
            <Eye size={12} aria-hidden="true" />
            <span>{en ? 'Final' : '最终效果'}</span>
          </button>
        </div>
      </div>

      <article className="nd-article">
        {slots.map(slot => {
          if (slot.kind === 'unchanged') {
            return (
              <div
                key={slot.key}
                className={`nd-unchanged${slot.isTitle ? ' is-title' : ''}`}
              >
                {renderMarkdownBlocks(slot.markdown, renderers, en)}
              </div>
            );
          }
          const change = slot.change;
          return (
            <ChangeSection
              key={slot.key}
              change={change}
              selected={change.isTitle ? true : isSelected(change.heading)}
              onToggle={checked => toggle([change], checked)}
              viewMode={viewMode}
              citations={citations}
              onCiteEvidence={onCiteEvidence}
              renderers={renderers}
              en={en}
            />
          );
        })}
      </article>
    </div>
  );
}
