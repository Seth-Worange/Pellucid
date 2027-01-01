import { createChatPreview, type ChatPreview } from '../../../shared/chat-preview.ts';
import type { CardProvenance, ContextPreview, Question, SynthesizeEvent } from '../../../shared/protocol.ts';
import { api, consumeSSE, hubRequest } from './hub-client.ts';

// A status belongs to the live reply, including when regenerating an old turn.
// Keep it out of the workspace and the memoized list of historical turns.
export function createDocumentPreview() {
  const preview = createChatPreview();
  const listeners = new Set<() => void>();
  const empty = { status: '', steps: [] as string[] };
  let progress = empty;
  function update(next: typeof progress) {
    if (progress.status === next.status && progress.steps === next.steps) return;
    progress = next;
    listeners.forEach(listener => listener());
  }
  function status(text: string, record = true) {
    const { steps } = progress;
    const add = record && text && text !== '正在结合检索结果生成回答…' && steps.at(-1) !== text;
    update({ status: text, steps: add ? [...steps, text].slice(-8) : steps });
  }
  return {
    ...preview,
    status,
    getProgress: () => progress,
    subscribeProgress(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    append(kind: 'thinking' | 'delta', text: string) {
      if (progress.status) status('');
      preview.append(kind, text);
    },
    finish(keepText = false) {
      update(empty);
      preview.finish(keepText);
    },
  };
}

export type DocumentPreview = ReturnType<typeof createDocumentPreview>;

// Only a completed card with provenance may be persisted. Preview deltas are
// independently throttled and can be discarded as soon as the card is saved.
export async function streamKnowledgeCard(
  path: string, token: string, input: Question, preview: ChatPreview, signal: AbortSignal,
) {
  const context = await api<ContextPreview>(path + '/context', token, input, 'POST', signal);
  signal.throwIfAborted();
  const res = await hubRequest(`${path}/synthesize`, token, {
    method: 'POST', signal, body: JSON.stringify({ ...input, contextHash: context.hash }),
  });
  let finished: { text: string; provenance: CardProvenance } | undefined;
  await consumeSSE<SynthesizeEvent>(res, event => {
    signal.throwIfAborted();
    if (event.type === 'error') throw new Error(event.message);
    if (event.type === 'delta') preview.append('delta', event.text);
    if (event.type === 'done') {
      if (event.provenance) finished = { text: event.note, provenance: event.provenance };
      return false;
    }
  });
  signal.throwIfAborted();
  return finished;
}
