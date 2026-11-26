export const HUB_URL = 'http://127.0.0.1:37741';
export const MAX_ARCHIVE_CHARS = 400_000;
export const MAX_NOTE_CHARS = 60_000;
export const MAX_QUOTE_CHARS = 3_000;
export const HIGHLIGHT_COLORS = ['amber', 'sage', 'sky', 'rose'] as const;

export type HighlightColor = (typeof HIGHLIGHT_COLORS)[number];
export type SourceKind = 'web' | 'pdf' | 'markdown';

export interface AppearanceSettings {
  opacity: number;
  blur: number;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  opacity: 0.62,
  blur: 16,
};

export interface PdfRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Anchor {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  pageHash: string;
  page?: number;
  rects?: PdfRect[];
  imageAsset?: string;
}

export interface Annotation {
  id: string;
  versionId: string;
  anchor: Anchor;
  color: HighlightColor;
  comment: string;
}

export interface Source {
  id: string;
  kind: SourceKind;
  versionId: string;
  url: string;
  title: string;
}

export interface SourceSummary extends Source {
  annotationCount: number;
  insightCount: number;
  updatedAt: string;
}

export interface LocalMarkdownImport {
  path?: string;
  title?: string;
  markdown?: string;
}

export interface LocalPdfImport {
  path?: string;
  title?: string;
  base64?: string;
}

export interface SearchHit {
  sourceId: string;
  title: string;
  kind: SourceKind;
  hitKind: 'document' | 'annotation' | 'note';
  snippet: string;
  annotationId?: string;
  anchor?: Anchor;
}

export interface NotionExportResult {
  pageId: string;
  url: string;
  updated: boolean;
}

export interface CreateAnnotation {
  id: string;
  anchor: Anchor;
  color?: HighlightColor;
  comment?: string;
}

export interface Capture {
  url: string;
  title: string;
  markdown: string;
  annotation?: { id: string; anchor: Anchor; color?: HighlightColor };
}

export interface Citation {
  id: string;
  versionId: string;
  kind: 'selection' | 'document' | 'annotation' | 'insight';
  text: string;
  anchor?: Anchor;
}

export interface Turn {
  id: string;
  question: string;
  answer: string;
  citations: Citation[];
}

export interface Insight {
  id: string;
  turnId: string;
  text: string;
}

export interface Reading {
  source: Source;
  annotations: Annotation[];
  turns: Turn[];
  insights: Insight[];
  note: string | null;
  noteRevision: number;
}

export interface NoteVersion {
  body: string;
  revision: number;
}

export interface NoteSaveResult {
  saved: boolean;
  note: NoteVersion;
}

export interface Question {
  id: string;
  question: string;
  selection?: Anchor;
  mode?: 'qa' | 'synthesize';
}

export interface ContextPreview {
  hash: string;
  title: string;
  citations: Citation[];
  history: Pick<Turn, 'question' | 'answer'>[];
  imageAssets: string[];
}

export type AnswerEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; turn: Turn }
  | { type: 'error'; message: string };

export type SynthesizeEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; note: string }
  | { type: 'error'; message: string };

export type ReaderRequest =
  | { type: 'reader:status' }
  | { type: 'reader:capture' }
  | { type: 'reader:refresh' }
  | { type: 'reader:locate'; anchor: Anchor }
  | { type: 'reader:appearance'; appearance: AppearanceSettings };

export type BackgroundRequest =
  | { type: 'page:annotations' }
  | { type: 'page:appearance' }
  | { type: 'page:capture'; capture: Capture; selection?: Anchor; open?: 'comment' | 'ask' }
  | { type: 'page:annotation-action'; annotationId: string; action: 'color' | 'comment'; color?: HighlightColor }
  | { type: 'panel:sync' };

export type RequestResult<T> = { ok: true; data: T } | { ok: false; message: string };

export function sourceUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('只支持 HTTP 或 HTTPS 网页');
  }
  if (!/^#!?\//.test(url.hash)) url.hash = '';
  return url.href;
}
