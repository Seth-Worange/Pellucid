import { useRef, useState, type PointerEvent } from 'react';
import { rotatePdfPoint } from '../../../shared/pdf-geometry.ts';
import type { PageDrawing } from '../../../shared/protocol.ts';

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
    style={{ left: pos.x * width, top: pos.y * height, borderColor: note.color,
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
