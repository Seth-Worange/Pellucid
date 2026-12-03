import { cleanNoteReferences } from './note-sections.ts';
import { drawNoteFlows } from './note-flow.ts';
import type { ContextPreview, NoteVersion, Question, ReadingOrganizer, SynthesizeEvent } from './protocol.ts';

type Api = <T>(path: string, token: string, body?: unknown, method?: string) => Promise<T>;
type Proposal = NonNullable<ReadingOrganizer['proposal']>;

export async function generateReadingNote(path: string, token: string, input: Question, signal: AbortSignal,
  api: Api, request: (path: string, token: string, init: RequestInit) => Promise<Response>,
  consume: (response: Response, receive: (event: SynthesizeEvent) => void) => Promise<void>,
  onStatus?: (text: string) => void) {
  const context = await api<ContextPreview>(path + '/context', token, input);
  signal.throwIfAborted();
  const response = await request(path + '/synthesize', token, {
    method: 'POST', signal, body: JSON.stringify({ ...input, contextHash: context.hash }),
  });
  let proposal: Proposal | undefined;
  await consume(response, event => {
    if (event.type === 'error') throw new Error(event.message);
    if (event.type === 'done') proposal = event.proposal;
    if (event.type === 'status') onStatus?.(event.text);
  });
  signal.throwIfAborted();
  if (!proposal) throw new Error('笔记生成中断，请重试');
  return proposal;
}

export async function refineChatExcerpt(path: string, token: string, text: string, locale: 'zh' | 'en', signal: AbortSignal,
  request: (path: string, token: string, init: RequestInit) => Promise<Response>,
  consume: (response: Response, receive: (event: SynthesizeEvent) => void) => Promise<void>) {
  const response = await request(path + '/note/excerpt', token, { method: 'POST', signal, body: JSON.stringify({ text, locale }) });
  let result = '';
  await consume(response, event => {
    if (event.type === 'error') throw new Error(event.message);
    if (event.type === 'done') result = cleanNoteReferences(event.note).trim();
  });
  signal.throwIfAborted();
  if (!result) throw new Error('选段整理未完成，请重试');
  return result;
}

export async function acceptNoteUpdate(path: string, token: string, proposal: Proposal, api: Api, selected?: string[]) {
  const after = proposal.changes?.filter(change => !selected || selected.includes(change.heading)).map(c => c.after).join('\n\n') ?? '';
  const diagrams = await drawNoteFlows(after, async dataUrl => (await api<{ asset: string }>('/v1/assets', token, { dataUrl })).asset);
  const result = await api<{ note: NoteVersion }>(path + '/organizer/apply', token, { proposalId: proposal.id, selected, diagrams });
  return result.note;
}
