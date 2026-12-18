import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus, RotateCcw, Table2, Trash2 } from 'lucide-react';
import { changeGrid, limitSize, parseTable, serializeTable, type TableAxis } from '../../../shared/note-table.ts';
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
  return <span className="note-image" data-note-object="" ref={box} style={{ width: value ? value + '%' : undefined }}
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
    <span role="button" data-note-object="" aria-label={L(locale,'编辑公式','Edit formula')} tabIndex={disabled ? -1 : 0}
      title={L(locale,'选中后再次点击以编辑','Click again to edit')}
      onMouseDown={e => e.preventDefault()}
      onClick={e => {
        if (disabled) return;
        if (document.activeElement === e.currentTarget) setEditing(true);
        else e.currentTarget.focus({preventScroll:true});
      }}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !disabled) { e.preventDefault(); setEditing(true); } }}>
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

type Drag = {
  axis: TableAxis; index: number; origin: number; value: number; initial: number[];
  table: HTMLTableElement; target: HTMLElement; oldSize: string; oldTotal: string;
};
type GridPart = TableAxis | 'table';
export function NoteTable({ text, locale, token, disabled, replace, mount, focusEditor }: Block & { mount: CellEditor; focusEditor: () => void }) {
  const [active, activate] = useState<number | null>(null);
  const [part, pick] = useState<{axis: GridPart; index: number} | null>(null);
  const [confirm, ask] = useState<GridPart | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const grid = useMemo(()=>parseTable(text),[text]);
  const { rows, align, size } = grid;
  const cols = rows[0].length;
  const count = rows.length * cols;
  const r = part?.axis === 'heights' ? part.index : Math.floor((active ?? count-1)/cols);
  const c = part?.axis === 'widths' ? part.index : (active ?? count-1)%cols;
  const marked = confirm ?? part?.axis;
  const tr = (zh: string, en: string) => L(locale,zh,en);
  const total = size.widths.some(Boolean) ? size.widths.reduce((sum,w)=>sum+(w || 120),0) : 0;
  function select(value: number | null) { ask(null); pick(null); activate(value); }
  function choose(axis: GridPart, index = 0) {
    root.current?.focus({preventScroll:true});
    select(null);
    pick({axis,index});
  }
  function requestDelete(axis: GridPart) {
    if (disabled || (axis !== 'table' && size[axis].length <= 1)) return;
    choose(axis, axis === 'heights' ? r : c);
    ask(axis);
  }
  function handle(axis: TableAxis, index: number) {
    const label = axis === 'heights' ? tr('选中第 '+(index+1)+' 行','Select row '+(index+1))
      : tr('选中第 '+(index+1)+' 列','Select column '+(index+1));
    return <button type="button" className="grid-handle" data-handle={axis} title={label} aria-label={label}
      aria-pressed={part?.axis === axis && part.index === index}
      onKeyDown={e => e.stopPropagation()} onMouseDown={e => e.preventDefault()}
      onClick={e => {e.stopPropagation(); choose(axis,index);}}/>;
  }
  function write(row: number, col: number, next: string) {
    const copy = rows.slice();
    const cells = copy[row].slice();
    while (cells.length < cols) cells.push('');
    cells[col] = next;
    copy[row] = cells;
    return replace(serializeTable({...grid,rows:copy}));
  }
  function change(axis: TableAxis, index: number, remove = false) {
    const next = changeGrid(grid,axis,index,remove);
    if (next !== grid && replace(serializeTable(next))) {
      // The same coordinates now belong to a different cell. Discard the old input.
      if (remove) { select(null); focusEditor(); return; }
      const last = next.size[axis].length - 1;
      select(axis === 'heights' ? Math.min(index,last)*cols + (active === null ? 0 : c)
        : (active === null ? 0 : r)*(last+1)+Math.min(index,last));
    }
  }
  function start(e: React.PointerEvent<HTMLTableElement>) {
    const axis = (e.target as HTMLElement).dataset.axis as TableAxis | undefined;
    if (!axis || disabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const table = e.currentTarget;
    const cell = (e.target as HTMLElement).closest('td,th') as HTMLTableCellElement;
    const horizontal = axis === 'widths';
    const index = horizontal ? cell.cellIndex : (cell.parentElement as HTMLTableRowElement).rowIndex;
    const target = horizontal ? table.querySelectorAll('col')[index] : table.rows[index];
    const initial = horizontal ? Array.from(table.rows[0].cells, e=>e.offsetWidth) : size.heights.slice();
    if (!horizontal) initial[index] = target.offsetHeight;
    drag.current = { axis,index,origin:horizontal?e.clientX:e.clientY,value:initial[index],initial,table,target,
      oldSize: target.style.cssText, oldTotal: table.style.width };
    table.setPointerCapture(e.pointerId);
    table.dataset.drag = axis;
  }
  function move(e: React.PointerEvent<HTMLTableElement>) {
    const d = drag.current;
    if (!d || !d.table.hasPointerCapture(e.pointerId)) return;
    const horizontal = d.axis === 'widths';
    const delta = (horizontal ? e.clientX : e.clientY)-d.origin;
    d.value = limitSize(d.axis,d.initial[d.index]+delta);
    if (horizontal) {
      d.table.style.width = (d.initial.reduce((a,b)=>a+b,0)+d.value-d.initial[d.index])+'px';
      d.target.style.width = d.value+'px';
    } else d.target.style.height = d.value+'px';
  }
  function finish(commit: boolean) {
    const d = drag.current;
    if (!d) return;
    drag.current=null;
    delete d.table.dataset.drag;
    d.table.style.width=d.oldTotal;
    d.target.style.cssText=d.oldSize;
    if (!commit || disabled || d.value === d.initial[d.index]) return;
    const values = d.initial.slice();
    values[d.index]=d.value;
    replace(serializeTable({...grid,size:{...size,[d.axis]:values}}));
  }
  function renderRow(row: string[], rowIndex: number) {
    const Cell = rowIndex ? 'td' : 'th';
    return <tr key={rowIndex} style={{height:size.heights[rowIndex] || undefined}}>{Array.from({length:cols},(_,col)=>{
      const index = rowIndex*cols+col, value = row[col] ?? '';
      const label = tr('第 ' + (rowIndex+1) + ' 行，第 ' + (col+1) + ' 列', 'Row ' + (rowIndex+1) + ', column ' + (col+1));
      const alignment = align[col] ?? '';
      return <Cell key={col} tabIndex={disabled || index===active ? -1 : 0} aria-label={label}
        data-picked={marked==='table' || (marked==='heights' && rowIndex===r) || (marked==='widths' && col===c) || undefined}
        style={{textAlign: alignment.endsWith(':') ? (alignment.startsWith(':')?'center':'right'):'start'}}
        onClick={e=>{if(!disabled && !(e.target as HTMLElement).dataset.axis)select(index)}}
        onKeyDown={e=>{
          if (disabled || e.nativeEvent.isComposing) return;
          if (e.key==='Escape') { e.stopPropagation(); select(null); e.currentTarget.focus(); }
          if (e.key==='Enter' || (index===active && e.key==='Tab')) {
            const step=e.key==='Tab'?1:cols;
            const next=index!==active ? index : index+(e.shiftKey?-step:step);
            if (next<0) return;
            e.preventDefault();e.stopPropagation();
            if (next>=count) {
              const updated=changeGrid(grid,'heights',rows.length,false);
              if(replace(serializeTable(updated)))select(next);
            } else select(next);
          }
        }}>
        {index===active && !disabled ? <CellInput key={index} mount={mount} label={label} text={value}
          change={next=>write(rowIndex,col,next)}/> : renderInline(value,{token,locale,allowRemoteImages:false})}
        {!disabled && <>
        {col===0 && handle('heights',rowIndex)}
        {rowIndex===0 && handle('widths',col)}
        <span data-axis="widths" title={tr('拖动调整列宽','Drag to resize column')}/>
        <span data-axis="heights" title={tr('拖动调整行高','Drag to resize row')}/></>}
      </Cell>;
    })}</tr>;
  }
  const removeText = confirm==='table' ? tr('删除整张表格及内容？','Delete the table and its contents?')
    : confirm==='heights' ? tr('删除第 '+(r+1)+' 行及内容？','Delete row '+(r+1)+' and its contents?')
    : tr('删除第 '+(c+1)+' 列及内容？','Delete column '+(c+1)+' and its contents?');
  function actions(axis: TableAxis) {
    const row = axis === 'heights';
    const pos = row ? r : c;
    const selected = part?.axis === axis;
    if (part && !selected && part.axis !== 'table') return null;
    const before = row ? tr('上方插行','Row above') : tr('左侧插列','Column left');
    const after = row ? tr('下方插行','Row below') : tr('右侧插列','Column right');
    const add = row ? tr('添加行','Add row') : tr('添加列','Add column');
    const del = row ? tr('删除行','Delete row') : tr('删除列','Delete column');
    const label = selected || active !== null ? after : add;
    return <span className="grid-action-pair">
      {selected && <button type="button" aria-label={before} onClick={() => change(axis,pos)}><Plus size={13}/>{before}</button>}
      <button type="button" title={label} aria-label={label} onClick={() => change(axis,pos+1)}>
        <Plus size={13}/>{selected ? after : row ? tr('行','Row') : tr('列','Column')}
      </button>
      <button type="button" disabled={size[axis].length===1} title={del} aria-label={del}
        onClick={() => requestDelete(axis)}><Minus size={13}/>{selected && del}</button>
    </span>;
  }
  const tableLabel = tr('选中表格','Select table');
  const trashLabel = tr('删除表格','Delete table');
  return <div className="note-grid" ref={root} tabIndex={-1} data-removing={!!confirm || undefined}
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))select(null)}}
    onKeyDown={e=>{
      if (disabled || e.nativeEvent.isComposing) return;
      if (e.key==='Escape' && (confirm || part)) {
        e.stopPropagation(); select(null); focusEditor();
      } else if (part && e.target===root.current && (e.key==='Delete' || e.key==='Backspace')) {
        e.preventDefault(); e.stopPropagation(); requestDelete(part.axis);
      }
    }}>
    {!disabled && <div className="grid-actions" onMouseDown={e=>e.preventDefault()}>
      {confirm ? <>
        <span role="alert">{removeText}</span>
        <button type="button" onClick={()=>ask(null)}>{tr('取消','Cancel')}</button>
        <button type="button" className="remove" onClick={()=>{
          if(confirm==='table')replace('');
          else change(confirm,confirm==='heights'?r:c,true);
        }}>{tr('删除','Delete')}</button>
      </> : <>
        <button type="button" aria-label={tableLabel} title={tableLabel} aria-pressed={part?.axis==='table'}
          onClick={()=>part?.axis === 'table' ? select(null) : choose('table')}><Table2 size={14}/></button>
        {actions('heights')}
        {actions('widths')}
        {(!part || part.axis==='table') && <>
          {text.includes('<!--pellucid-table:') && <button type="button" title={tr('重置尺寸','Reset size')} aria-label={tr('重置尺寸','Reset size')}
            onClick={()=>replace(serializeTable({...grid,size:{widths:[],heights:[]}}))}><RotateCcw size={13}/></button>}
          <button type="button" aria-label={trashLabel} title={trashLabel} onClick={()=>requestDelete('table')}><Trash2 size={13}/></button>
        </>}
      </>}
    </div>}
    <div className="note-grid-scroll">
      <table onPointerDown={start} onPointerMove={move} onPointerUp={()=>finish(true)} onLostPointerCapture={()=>finish(false)}
        style={{ width:total?total:undefined,minWidth:total?undefined:cols*96 }}>
        <colgroup>{size.widths.map((width,i)=><col key={i} style={{width:width || undefined}}/>)}</colgroup>
        <thead>{renderRow(rows[0],0)}</thead>
        <tbody>{rows.slice(1).map((row,i)=>renderRow(row,i+1))}</tbody>
      </table>
    </div>
  </div>;
}
