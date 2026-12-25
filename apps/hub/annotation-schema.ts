import { MAX_ATTACHMENTS, MAX_CHAT_IMAGES, attachments } from '../../shared/chat-attachments.ts';
import { z } from 'zod';
import { MAX_QUOTE_CHARS } from '../../shared/protocol.ts';

const uuid = z.uuid();
const pdfRect = z.object({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  w: z.number().min(0).max(1), h: z.number().min(0).max(1),
});
export const anchor = z.object({
  note: z.literal(true).optional(),
  chat: z.object({ turnId: uuid, part: z.enum(['question', 'answer']), version: z.string().regex(/^[a-f0-9]{1,8}-\d+$/) }).optional(),
  exact: z.string().min(1).max(MAX_QUOTE_CHARS), prefix: z.string().max(64), suffix: z.string().max(64),
  start: z.number().int().nonnegative(), pageHash: z.string().regex(/^[a-f0-9]{16}$/),
  page: z.number().int().positive().max(20_000).optional(),
  pageUrl: z.string().max(2_048).optional(),
  shape: z.object({ kind: z.enum(['rect', 'ellipse']), stroke: z.string().regex(/^#[0-9a-f]{6}$/i), width: z.number().positive().max(30).optional() }).optional(),
  rects: z.array(pdfRect).max(200).optional(),
  imageAsset: z.string().regex(/^[a-f0-9]{64}\.(png|jpg|webp)$/).optional(),
});

export function chatSelectionSchema(item: typeof anchor) {
  return item.extend({ additional: z.array(item).min(1).max(MAX_ATTACHMENTS - 1).optional() })
    .refine(value => attachments(value).filter(a => a.imageAsset).length <= MAX_CHAT_IMAGES,
      'Too many images in one message');
}

const drawingCoord = z.number().min(-100).max(100);
const drawingPoint = z.object({ x: drawingCoord, y: drawingCoord });
const textRun = z.object({
  start: z.number().int().min(0).max(32000), end: z.number().int().min(1).max(32000),
  textColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), bold: z.boolean().optional(),
  fontSize: z.number().int().min(8).max(48).optional(),
});
export const drawing = z.object({
  id: uuid, page: z.number().int().positive().max(100_000),
  kind: z.enum(['underline', 'strike', 'rect', 'ellipse', 'arrow', 'draw', 'note']),
  color: z.string().regex(/^#[0-9a-f]{6}$/i), strokeWidth: z.number().positive().max(30).optional(),
  fontSize: z.number().int().min(8).max(48).optional(),
  textColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), framed: z.boolean().optional(), bold: z.boolean().optional(),
  runs: z.array(textRun).max(32000).optional(),
  rect: drawingPoint.extend({ w: z.number().min(0).max(100), h: z.number().min(0).max(100) }).optional(),
  line: z.object({ x0: drawingCoord, y0: drawingCoord, x1: drawingCoord, y1: drawingCoord }).optional(),
  imageAsset: anchor.shape.imageAsset, comment: z.string().max(8000).optional(),
  points: z.array(drawingPoint).max(50_000).optional(), pos: drawingPoint.optional(), text: z.string().max(32_000).optional(),
}).refine(d => !d.runs || (d.kind === 'note' && d.runs.every((r, i, runs) =>
  r.start < r.end && r.end <= (d.text?.length ?? 0) && r.start >= (runs[i - 1]?.end ?? 0)
)), '文字样式范围无效');
