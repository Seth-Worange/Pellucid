import { setTimeout as delay } from 'node:timers/promises';
import type { AnswerChunk } from './ai.ts';

// Stream JSON providers can emit text deltas and then repeat them in a
// cumulative assistant message. Ignore tools and non-public content blocks.
export function cliTextDelta(event: Record<string, unknown>, sent: string): string {
  if (event.type === 'stream_event') {
    const block = event.event as {type?: string; delta?: {type?: string; text?: unknown}} | undefined;
    return block?.type === 'content_block_delta' && block.delta?.type === 'text_delta' &&
      typeof block.delta.text === 'string' ? block.delta.text : '';
  }
  if (event.type !== 'assistant') return '';
  const content = (event.message as {content?: unknown} | undefined)?.content;
  if (!Array.isArray(content)) return '';
  const snapshot = content.map(part => part?.type === 'text' && typeof part.text === 'string' ? part.text : '').join('');
  return snapshot.startsWith(sent) ? snapshot.slice(sent.length) : '';
}

// Some compatibility CLIs only return a final snapshot. Smooth the first
// large burst after tool parsing, never pace a sequence of token deltas.
export async function* cliBursts(source: AsyncIterable<AnswerChunk>, signal: AbortSignal): AsyncIterable<AnswerChunk> {
  let started = false;
  for await (const part of source) {
    signal.throwIfAborted();
    const text = typeof part === 'string' ? part : part.kind === 'text' ? part.text : '';
    if (started || !text) { yield part; continue; }
    started = true;
    if (text.length < 160) { yield part; continue; }
    const chars = Array.from(text);
    const step = Math.max(80, Math.ceil(chars.length / 5));
    for (let i = 0; i < chars.length; i += step) {
      if (i) await delay(60, undefined, { signal });
      yield chars.slice(i, i + step).join('');
    }
  }
}
