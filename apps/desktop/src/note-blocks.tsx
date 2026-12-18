import { useLayoutEffect, useRef, useState } from 'react';
import { Columns2, Plus, RotateCcw } from 'lucide-react';
import { splitMarkdownTableRow } from '../../../shared/markdown-utils.ts';
import { AssetImage } from './AssetImage.tsx';
import { MathBlock, renderInline } from './MarkdownView.tsx';
import { L, type Locale } from './i18n.ts';

type Block = {
  text: string; locale: Locale; token: string; disabled: boolean;
  replace: (next: string) => boolean;
};
export const localImage = /^!\[([^\]]*)\]\(assets\/([a-f0-9]{64}\.(?:png|jpg|webp))(?: "width=(\d{1,3})%")?\)$/;

export function NoteImage({ text, token, locale, disabled, replace }: Block) {
  const [, alt, asset, saved] = text.match(localImage)!;
  const box = useRef<HTMLSpanElement>(null);
  const [draft, setDraft] = useState<number>();
  const start = useRef<{ x: number; width: number; available: number } | null>(null);
  const value = draft ?? (saved ? Number(saved) : undefined);
  const label = L(locale, '调整图片宽度', 'Resize image');
  const clamp = (n: number) => Math.max(15, Math.min(100, Math.round(n)));
  function commit(width?: number) {
    setDraft(undefined);
    const suffix = width ? ' "width=' + clamp(width) + '%"' : '';
    replace(text.replace(/(?: "width=\d+%")?\)$/, suffix + ')'));
  }
  const column = () => box.current!.closest<HTMLElement>('.cm-line')?.clientWidth || box.current!.offsetParent?.clientWidth || 1;
  const measured = () => box.current!.clientWidth * 100 / column();
  return <span className="note-image" ref={box} style={{ width: value ? value + '%' : undefined }}
    tabIndex={disabled ? -1 : 0} onClick={() => !disabled && box.current?.focus({preventScroll:true})}
    onKeyDown={e => {
      if (disabled) return;
      if (e.key === 'Escape') box.current?.blur();
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopPropagation();
        commit((value ?? measured()) + (e.key === 'ArrowRight' ? 5 : -5));
      }
    }}>
    <AssetImage asset={asset} alt={alt} token={token} locale={locale}/>
    {!disabled && <>
      <span className="image-grip" role="slider" tabIndex={0} title={label} aria-label={label}
        aria-valuemin={15} aria-valuemax={100} aria-valuenow={value ?? 100}
        onPointerDown={e => {
          if (e.button !== 0) return;
          e.preventDefault(); e.stopPropagation();
          box.current!.focus({preventScroll:true});
          const available = column();
          if (!available) return;
          start.current = { x: e.clientX, width: measured(), available };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={e => {
          const drag = start.current;
          if (drag && e.currentTarget.hasPointerCapture(e.pointerId)) {
            setDraft(clamp(drag.width + (e.clientX - drag.x) * 100 / drag.available));
          }
        }}
        onPointerUp={e => {
          const drag = start.current;
          start.current = null;
          if (drag && e.clientX !== drag.x) commit(drag.width + (e.clientX - drag.x) * 100 / drag.available);
          else setDraft(undefined);
        }}
        onLostPointerCapture={() => { start.current = null; setDraft(undefined); }} />
      <span className="image-sizes" onMouseDown={e => e.preventDefault()}>
        {[25, 50, 75, 100].map(n => <button key={n} type="button" aria-pressed={value === n} onClick={() => commit(n)}>{n}%</button>)}
        <button type="button" aria-label={L(locale, '恢复原尺寸', 'Reset size')} onClick={() => commit()}><RotateCcw size={13}/></button>
      </span>
    </>}
  </span>;
}

export function NoteMath({ text, locale, disabled, replace }: Block) {
  const [editing, setEditing] = useState(false);
  const display = text.startsWith('$$');
  const mark = display ? '$$' : '$';
  const expr = text.trimEnd().slice(mark.length, -mark.length);
  const Wrapper = display ? 'div' : 'span';
  return <Wrapper className="note-math">
    <span role="button" aria-label={L(locale,'编辑公式','Edit formula')} tabIndex={disabled ? -1 : 0}
      onClick={() => !disabled && setEditing(true)}
      onKeyDown={e => { if (e.key === 'Enter' && !disabled) setEditing(true); }}>
      <MathBlock expr={expr} display={display} />
    </span>
    {editing && !disabled && <textarea autoFocus rows={display ? 3 : 1} defaultValue={expr}
      aria-label={L(locale,'公式','Formula')} onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') { e.currentTarget.value = expr; e.currentTarget.blur(); }
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); }
      }}
      onBlur={e => {
        const next = e.target.value.trim();
        if (next && next !== expr.trim() && (display || !next.includes('\n'))) replace(mark + next + mark);
        setEditing(false);
      }}/>}
  </Wrapper>;
}

type CellEditor = (parent: HTMLElement, text: string, label: string, change: (next: string) => boolean) => () => void;
function CellInput({ mount, text, label, change }: { mount: CellEditor; text: string; label: string; change: (text: string) => boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const write = useRef(change);
  useLayoutEffect(() => { write.current = change; });
  useLayoutEffect(() => mount(host.current!, text, label, value => write.current(value)), []);
  return <div className="cell-editor" ref={host}/>;
}

const rowText = (cells: string[]) => '| ' + cells.map(c => c.replaceAll('|', '\\|')).join(' | ') + ' |';
export function NoteTable({ text, locale, token, disabled, replace, mount }: Block & { mount: CellEditor }) {
  const [active, activate] = useState<number | null>(null);
  const lines = text.split('\n');
  const rows = lines.filter((_, i) => i !== 1).map(splitMarkdownTableRow);
  const cols = rows[0].length;
  const count = rows.length * cols;
  function write(r: number, c: number, next: string) {
    const updated = lines.slice();
    const cells = rows[r].slice();
    while (cells.length < cols) cells.push('');
    cells[c] = next;
    updated[r ? r + 1 : r] = rowText(cells);
    return replace(updated.join('\n'));
  }
  function addRow() {
    if (replace(text + '\n' + rowText(Array(cols).fill('')))) activate(count);
  }
  function addColumn() {
    if (replace(lines.map((line, i) => {
      const cells = splitMarkdownTableRow(line);
      while (cells.length < cols) cells.push('');
      cells.splice(cols, 0, i === 1 ? '---' : '');
      return rowText(cells);
    }).join('\n'))) activate(cols);
  }
  const renderRow = (row: string[], r: number) => {
    const Cell = r ? 'td' : 'th';
    return <tr key={r}>{Array.from({ length: cols }, (_, c) => {
      const index = r * cols + c;
      const value = row[c] ?? '';
      const label = L(locale, '第 ' + (r+1) + ' 行，第 ' + (c+1) + ' 列', 'Row ' + (r+1) + ', column ' + (c+1));
      return <Cell key={c} tabIndex={disabled || index === active ? -1 : 0} aria-label={label}
        onClick={() => !disabled && activate(index)}
        onKeyDown={e => {
          if (disabled || e.nativeEvent.isComposing) return;
          if (e.key === 'Escape') { e.stopPropagation(); activate(null); e.currentTarget.focus(); }
          if (e.key === 'Enter' || (index === active && e.key === 'Tab')) {
            const step = e.key === 'Tab' ? 1 : cols;
            const next = index !== active ? index : index + (e.shiftKey ? -step : step);
            if (next < 0) return;
            e.preventDefault(); e.stopPropagation();
            if (next >= count) addRow();
            else activate(next);
          }
        }}>
        {index === active && !disabled ? <CellInput key={index} mount={mount} label={label} text={value}
          change={next => write(r,c,next)} /> : renderInline(value, { token, locale, allowRemoteImages: false })}
      </Cell>;
    })}</tr>;
  };
  return <div className="note-grid" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) activate(null);
  }}>
    <div className="note-grid-scroll">
      <table><thead>{renderRow(rows[0],0)}</thead>
        <tbody>{rows.slice(1).map((row,i) => renderRow(row,i+1))}</tbody></table>
    </div>
    {!disabled && <div className="grid-actions">
      <button type="button" onClick={addRow}><Plus size={13}/>{L(locale,'添加行','Add row')}</button>
      <button type="button" onClick={addColumn}><Columns2 size={13}/>{L(locale,'添加列','Add column')}</button>
    </div>}
  </div>;
}
