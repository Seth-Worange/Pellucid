export const HUB_URL = 'http://127.0.0.1:37741';
export const MAX_ARCHIVE_CHARS = 400_000;
export const MAX_QUOTE_CHARS = 3_000;

export interface Anchor {
  exact: string;
  prefix: string;
  suffix: string;
  start: number;
  pageHash: string;
}

export interface Annotation {
  id: string;
  versionId: string;
  anchor: Anchor;
  comment: string;
}

export interface Source {
  id: string;
  versionId: string;
  url: string;
  title: string;
}

export interface Capture {
  url: string;
  title: string;
  markdown: string;
  annotation?: { id: string; anchor: Anchor };
}

export interface Citation {
  id: string;
  versionId: string;
  kind: 'selection' | 'document' | 'annotation';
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
}

export interface Question {
  id: string;
  question: string;
  selection?: Anchor;
}

export interface ContextPreview {
  hash: string;
  title: string;
  citations: Citation[];
  history: Pick<Turn, 'question' | 'answer'>[];
}

export type AnswerEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; turn: Turn }
  | { type: 'error'; message: string };

export type ReaderRequest =
  | { type: 'reader:status' }
  | { type: 'reader:capture' }
  | { type: 'reader:refresh' }
  | { type: 'reader:locate'; anchor: Anchor };

export type BackgroundRequest =
  | { type: 'page:annotations' }
  | { type: 'page:capture'; capture: Capture; selection?: Anchor }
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
