import { useRef, useState, type PointerEvent } from 'react';
import { rotatePdfPoint } from '../../../shared/pdf-geometry.ts';
import type { PageDrawing } from '../../../shared/protocol.ts';
import { Square } from 'lucide-react';
import { L, type Locale } from './i18n.ts';

export type NoteStyle = Pick<PageDrawing, 'textColor' | 'framed' | 'fontSize'>;
export const defaultNoteStyle: NoteStyle = { fontSize: 14, textColor: '#20242c', framed: true };

export function NoteControls({ locale, value, change }: {
  locale: Locale; value: NoteStyle; change: (patch: NoteStyle) => void;
}) {
  const size = L(locale, '字号', 'Font size');
  const color = L(locale, '文字颜色', 'Text color');
  const frame = L(locale, '文字外框', 'Text frame');
  return <div className="pdf-note-controls">
    <select title={size} aria-label={size} value={value.fontSize ?? 12}
      onChange={e => change({ fontSize: Number(e.target.value) })}>
      {[8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 48].map(n => <option key={n} value={n}>{n} px</option>)}
    </select>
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

type Point = { x: number; y: number };
type Grip = { pointer: number; x: number; y: number; dx: number; dy: number; moved: boolean; rotation: number };

export function PdfNoteTag({ note, width, height, rotation, selected, erasing, hint, onSelect, onMove, onEdit }: {
  note: PageDrawing; width: number; height: number; rotation: number;
  selected: boolean; erasing: boolean; hint: string;
  onSelect: () => void; onMove: (pos: Point) => void; onEdit: () => void;
}) {
  const grip = useRef<Grip | null>(null);
  const [preview, setPreview] = useState<Point | null>(null);
  const pos = preview ?? rotatePdfPoint(note.pos!, rotation);

  function position(element: HTMLButtonElement, left: number, top: number) {
    const box = element.parentElement!.getBoundingClientRect();
    const tag = element.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(box.width - tag.width, left - box.left)) / box.width,
      y: Math.max(0, Math.min(box.height - tag.height, top - box.top)) / box.height,
    };
  }

  function cancel() {
    grip.current = null;
    setPreview(null);
  }

  function move(event: PointerEvent<HTMLButtonElement>, finish = false) {
    const g = grip.current;
    if (!g || event.pointerId !== g.pointer) return;
    event.stopPropagation();
    if (rotation !== g.rotation || erasing) { cancel(); return; }
    g.moved ||= Math.hypot(event.clientX - g.x, event.clientY - g.y) >= 3;
    if (g.moved) {
      const p = position(event.currentTarget, event.clientX - g.dx, event.clientY - g.dy);
      if (finish) onMove(rotatePdfPoint(p, -rotation));
      else setPreview(p);
    }
    if (finish) { cancel(); onSelect(); }
  }

  // Text stays upright and legible at every zoom. Keep even an old corner
  // anchor visible without rewriting its document coordinates during layout.
  return <button type="button" data-pdf-note={note.id} title={hint}
    className={`pdf-note-tag${selected || preview ? ' selected' : ''}`}
    data-framed={note.framed !== false}
    style={{ left: pos.x * width, top: pos.y * height,
      borderColor: note.framed === false ? 'transparent' : note.textColor ? 'color-mix(in srgb, currentColor 48%, transparent)' : note.color,
      fontSize: note.fontSize, color: note.textColor ?? (note.framed === false ? '#20242c' : undefined),
      background: note.framed === false ? 'transparent' : notePaper(note.textColor),
      translate: `min(0px, calc(${(1 - pos.x) * width}px - 100%)) min(0px, calc(${(1 - pos.y) * height}px - 100%))` }}
    onPointerDown={event => {
      if (erasing || event.altKey || event.button !== 0 || !event.isPrimary) return;
      event.stopPropagation();
      const tag = event.currentTarget.getBoundingClientRect();
      grip.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY,
        dx: event.clientX - tag.left, dy: event.clientY - tag.top, moved: false, rotation };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={moveEvent => move(moveEvent)}
    onPointerUp={event => move(event, true)}
    onLostPointerCapture={cancel} onPointerCancel={cancel}
    onMouseUp={event => event.stopPropagation()}
    onClick={event => { event.stopPropagation(); if (!event.detail && !erasing) onEdit(); }}
    onDoubleClick={event => { event.stopPropagation(); if (!erasing) onEdit(); }}
    onKeyDown={event => {
      if (event.key === 'Escape' && grip.current) { event.stopPropagation(); cancel(); }
      if (erasing || !selected || !event.key.startsWith('Arrow')) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.shiftKey ? 10 : 1;
      const box = event.currentTarget.getBoundingClientRect();
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      onMove(rotatePdfPoint(position(event.currentTarget, box.left + dx, box.top + dy), -rotation));
    }}
  >{note.text}</button>;
}
