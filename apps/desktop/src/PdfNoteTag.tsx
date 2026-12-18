import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { rotatePdfRect, rotatePdfPoint } from '../../../shared/pdf-geometry.ts';
import type { PageDrawing, PdfRect } from '../../../shared/protocol.ts';
import { bindNoteText, noteParts, runStyle, type NoteFormatting, type NoteStyle } from './pdf-note-text.ts';
import { CustomSelect } from '../../../shared/CustomSelect.tsx';
import { Bold, ChevronDown, ChevronUp, Square } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

export const defaultNoteStyle: NoteStyle = { fontSize: 14, textColor: '#20242c', framed: false };

const sizes = [8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48].map(n => ({ value: String(n), label: n + ' px' }));
export function NoteControls({ locale, value, change }: {
  locale: Locale; value: NoteStyle; change: (patch: NoteStyle) => void;
}) {
  const size = L(locale, '字号', 'Font size');
  const px = value.fontSize ?? 12;
  const choices = sizes.some(s => s.value === String(px)) ? sizes :
    [...sizes, { value: String(px), label: px + ' px' }].sort((a, b) => Number(a.value) - Number(b.value));
  const color = L(locale, '文字颜色', 'Text color');
  const frame = L(locale, '文字外框', 'Text frame');
  return <div className="pdf-note-controls">
    <CustomSelect size="sm" ariaLabel={size} value={String(px)}
      options={choices} onChange={n => change({ fontSize: Number(n) })} />
    <div className="pdf-size-stepper">
      {([1, -1] as const).map(delta => {
        const Icon = delta > 0 ? ChevronUp : ChevronDown;
        const label = delta > 0 ? L(locale,'增大字号','Increase font size') : L(locale,'减小字号','Decrease font size');
        return <button type="button" key={delta} aria-label={label} title={label}
          disabled={px + delta < 8 || px + delta > 48} onMouseDown={e => e.preventDefault()}
          onClick={() => change({ fontSize: px + delta })}><Icon size={13} /></button>;
      })}
    </div>
    <button type="button" className="icon-btn sm" aria-label={L(locale, '加粗', 'Bold')} title={L(locale, '加粗', 'Bold')}
      aria-pressed={!!value.bold} onClick={() => change({ bold: !value.bold })}><Bold size={15} /></button>
    <label title={color} className="pdf-note-ink">A
      <span style={{ background: value.textColor ?? 'currentColor' }} />
      <input type="color" aria-label={color} value={value.textColor ?? '#20242c'}
        onChange={e => change({ textColor: e.target.value })} />
    </label>
    <button type="button" className="icon-btn sm" aria-pressed={value.framed !== false}
      title={value.framed === false ? L(locale, '显示外框', 'Show frame') : L(locale, '隐藏外框', 'Hide frame')}
      aria-label={frame} onClick={() => change({ framed: value.framed === false })}>
      <Square size={15} />
    </button>
  </div>;
}

// Keep an explicit ink color readable when switching the app theme.
export function notePaper(color?: string) {
  if (!color) return undefined;
  const rgb = parseInt(color.slice(1), 16);
  const luma = (rgb >> 16) * .299 + ((rgb >> 8) & 255) * .587 + (rgb & 255) * .114;
  return luma < 148 ? '#fff' : '#17191f';
}


type Gesture = { id: number; x: number; y: number; rect: PdfRect; handle: string; rotation: number };
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function PdfNoteTag({ note, width, height, rotation, selected, editing, formatting, erasing, hint, onSelect, onMove, onEdit, finish }: {
  note: PageDrawing; width: number; height: number; rotation: number;
  selected: boolean; editing?: boolean; formatting?: NoteFormatting; erasing: boolean; hint: string;
  onSelect: () => void; onMove: (rect: PdfRect) => void; onEdit: () => void; finish?: (text?: string, runs?: PageDrawing['runs']) => void;
}) {
  const grip = useRef<Gesture | null>(null);
  const [preview, setPreview] = useState<PdfRect>();
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLDivElement>(null);
  const editor = useRef<ReturnType<typeof bindNoteText> | null>(null);
  function commit() {
    const value = editor.current?.read();
    if (value) save.current?.(value.text, value.runs.length ? value.runs : undefined);
  }
  const save = useRef(finish);
  save.current = finish;
  useLayoutEffect(() => {
    if (!editing || !formatting || !input.current) return;
    editor.current = bindNoteText(input.current, note, formatting);
    const outside = (e: globalThis.PointerEvent) => {
      const target = e.target as HTMLElement;
      if (box.current?.contains(target) || target.closest('.pdf-annot-bar, .custom-select-menu')) return;
      commit();
    };
    document.addEventListener('pointerdown', outside, true);
    input.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      editor.current?.dispose();
    };
  }, [editing, formatting]);
  const rect = preview ?? (note.rect && rotatePdfRect(note.rect, rotation));
  const pos = rect ?? rotatePdfPoint(note.pos!, rotation);
  function cancel() { grip.current = null; setPreview(undefined); }
  function bounds() {
    const page = box.current!.parentElement!.getBoundingClientRect();
    const tag = box.current!.getBoundingClientRect();
    return { x: (tag.left-page.left)/page.width, y: (tag.top-page.top)/page.height, w: tag.width/page.width, h: tag.height/page.height };
  }
  function move(event: PointerEvent<HTMLDivElement>, done = false) {
    const g = grip.current;
    if (!g || event.pointerId !== g.id) return;
    event.stopPropagation();
    if (rotation !== g.rotation || erasing) { cancel(); return; }
    const dx = (event.clientX-g.x)/width, dy = (event.clientY-g.y)/height;
    const { x, y, w, h } = g.rect;
    if (Math.hypot(dx*width, dy*height) >= 2) {
      let next: PdfRect;
      if (g.handle) {
        const west = g.handle.includes('w'), north = g.handle.includes('n');
        const left = west ? clamp(x+dx, 0, x+w-48/width) : x;
        const top = north ? clamp(y+dy, 0, y+h-24/height) : y;
        const right = west ? x+w : clamp(x+w+dx, Math.min(1,x+48/width), 1);
        const bottom = north ? y+h : clamp(y+h+dy, Math.min(1,y+24/height), 1);
        next = { x:left, y:top, w:right-left, h:bottom-top };
      } else next = { x:clamp(x+dx,0,1-w), y:clamp(y+dy,0,1-h), w, h };
      if (done) onMove(rotatePdfRect(next, -rotation));
      else setPreview(next);
    }
    if (done) { cancel(); if (!editing) onSelect(); }
  }
  return <div ref={box} data-pdf-note={note.id} title={editing ? undefined : hint}
    tabIndex={editing ? -1 : 0} role={editing ? 'group' : 'button'}
    className={'pdf-note-tag' + (selected || editing || preview ? ' selected' : '') + (editing ? ' editing' : '')}
    data-framed={note.framed !== false}
    style={{ left: pos.x * width, top: pos.y * height,
      width: rect ? rect.w * width : undefined, height: rect ? rect.h * height : undefined,
      fontWeight: note.bold ? 700 : 400, fontSize: note.fontSize,
      color: note.textColor ?? (note.framed === false ? '#20242c' : undefined),
      borderColor: note.framed === false ? 'transparent' : note.textColor ? 'color-mix(in srgb, currentColor 45%, transparent)' : note.color,
      background: note.framed === false ? 'transparent' : notePaper(note.textColor),
      translate: rect ? undefined : 'min(0px, calc(' + ((1-pos.x)*width) + 'px - 100%)) min(0px, calc(' + ((1-pos.y)*height) + 'px - 100%))' }}
    onPointerDown={event => {
      if (erasing || event.altKey || event.button !== 0 || !event.isPrimary) return;
      event.stopPropagation();
      if (input.current?.contains(event.target as Node)) return;
      if (editing) event.preventDefault();
      grip.current = {id:event.pointerId, x:event.clientX, y:event.clientY, rect:bounds(), rotation,
        handle:(event.target as HTMLElement).dataset.handle ?? ''};
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={e => move(e)} onPointerUp={e => move(e,true)}
    onLostPointerCapture={cancel} onPointerCancel={cancel}
    onMouseUp={e => e.stopPropagation()}
    onDoubleClick={event => { event.stopPropagation(); if (!editing && !erasing) onEdit(); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && grip.current) { event.stopPropagation(); cancel(); return; }
      if (erasing || editing) return;
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onEdit(); return; }
      if (!selected || !event.key.startsWith('Arrow')) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 10 : 1;
      const { x, y, w, h } = bounds();
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      onMove(rotatePdfRect({ x:clamp(x+dx/width,0,1-w), y:clamp(y+dy/height,0,1-h), w,h }, -rotation));
    }}>
    {editing ? <div ref={input} aria-label={hint} className="pdf-note-input" contentEditable="plaintext-only"
      role="textbox" aria-multiline="true" spellCheck={false}
      onBeforeInput={e => {
        const added = e.data || '\n';
        const size = e.currentTarget.textContent?.length ?? 0;
        if (size + added.length - (window.getSelection()?.toString().length ?? 0) > 32000) e.preventDefault();
      }}
      onPaste={e => {
        e.preventDefault();
        const free = 32000 - e.currentTarget.textContent.length + (window.getSelection()?.toString().length ?? 0);
        document.execCommand('insertText', false, e.clipboardData.getData('text/plain').slice(0, Math.max(free, 0)));
      }}
      onKeyDown={e => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') finish?.();
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); }
      }} /> : <span className="pdf-note-copy">{note.runs?.length ? noteParts(note.text ?? '', note.runs)
        .map((part,i) => <span key={i} style={runStyle(part)}>{part.text}</span>) : note.text}</span>}
    {(selected || editing) && ['nw','ne','sw','se'].map(h => <i key={h} data-handle={h} />)}
  </div>;
}
