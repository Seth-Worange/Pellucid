import { attachments, packAttachments } from '../../shared/chat-attachments.ts';
import { RECENT_CHAT_TURNS, type Anchor, type Citation, type Question } from '../../shared/protocol.ts';
import { HttpError } from './store.ts';

// The provider window is in tokens. This is an evidence budget in UTF-16
// units, not a tokenizer or an assertion that one character costs one token.
// Leave room for instructions, tool rounds and response generation.
export const FALLBACK_CONTEXT_CHARS = 24_000;
const MAX_CONTEXT_CHARS = 120_000;

export function materialBudget(window: number | undefined, question: string, images = 0) {
  const available = window && Number.isSafeInteger(window) && window > 0
    ? Math.floor(window / 2) : FALLBACK_CONTEXT_CHARS;
  const budget = Math.min(MAX_CONTEXT_CHARS, available - question.length - 1024 * images);
  if (budget < 1) throw new HttpError(400, '当前模型的上下文不足，请缩短问题、减少附图或切换模型');
  return budget;
}

export function textOnlyAnchor(anchor: Anchor): Anchor {
  const { imageAsset, ...text } = anchor;
  return text;
}

// Keep original E numbers while planning. Only the approved subset may
// survive on the turn, where a later retry no longer has the exclusion list.
export function sentSelection(input: Question) {
  if (!input.selection || (!input.excludeCitationIds?.length && input.includeImages !== false)) return input.selection;
  return packAttachments(attachments(input.selection)
    .filter((_, i) => !input.excludeCitationIds?.includes('E' + (i + 1)))
    .map(a => input.includeImages === false && a.imageAsset ? textOnlyAnchor(a) : a));
}

export function imageCount(input: Question) {
  if (input.includeImages === false || input.mode === 'distill' || input.mode === 'synthesize') return 0;
  return attachments(sentSelection(input)).filter(a => a.imageAsset).length;
}

// Retrieval can fetch more on demand. Large windows need not be filled on
// each short question. Never silently cut an explicit selection to this target.
export function initialEvidenceBudget(input: Question, available: number, selected: number) {
  if ((input.mode ?? 'qa') !== 'qa' || input.includeDocument === false) return available;
  const focused = input.selection?.exact && /翻译|润色|改写|translate|rephrase|proofread/iu.test(input.question);
  const target = focused ? 6_000 : Math.min(24_000, Math.max(6_000, Math.floor(available / 2)));
  return Math.min(available, Math.max(target, selected));
}

// Keep only complete recent exchanges. Explicit material has priority.
export function recentHistory<T extends { question: string; answer: string }>(turns: T[], capacity: number) {
  let start = turns.length;
  let used = 0;
  while (start && turns.length - start < RECENT_CHAT_TURNS) {
    const turn = turns[start - 1]!;
    const size = Math.min(500, turn.question.length) + Math.min(1200, turn.answer.length);
    if (used + size > capacity) break;
    used += size;
    start--;
  }
  return { turns: turns.slice(start), used };
}

export function metadataChars(citation?: Citation) {
  return (citation?.title?.length ?? 0) + (citation?.url?.length ?? 0);
}

export function citationChars(citation: Citation) {
  return citation.text.length + metadataChars(citation);
}
