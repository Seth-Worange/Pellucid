import { RECENT_CHAT_TURNS, sourceUrl, type Anchor, type ChatSelection, type Turn } from './protocol.ts';

export const MAX_ATTACHMENTS = 8;
export const MAX_CHAT_IMAGES = 4;

// Keep the subject boundary for follow-ups without uploading earlier attachments.
// Regeneration can only look back at exchanges preceding the replaced answer.
export function temporaryHistory(turns: readonly Turn[], replaceTurnId?: string) {
  const index = replaceTurnId ? turns.findIndex(turn => turn.id === replaceTurnId) : -1;
  const end = index < 0 ? turns.length : index;
  return turns.slice(Math.max(0, end - RECENT_CHAT_TURNS), end).map(turn => ({
    question: turn.question.slice(0, 500),
    answer: turn.answer.slice(0, 1_200),
    ...(turn.selection && { hasSelection: true }),
  }));
}

// Keep a single attachment identical to a legacy chat selection. Only the
// message carries siblings, never an individual citation or annotation.
export function attachments(selection?: ChatSelection | null): Anchor[] {
  if (!selection) return [];
  if (!selection.additional) return [selection];
  const { additional, ...first } = selection;
  return [first, ...additional];
}

export function packAttachments(items: Anchor[]): ChatSelection | undefined {
  const [first, ...additional] = items;
  return first && additional.length ? { ...first, additional } : first;
}

// A reader tab can change chapters while a question is waiting to be sent.
// Local files, notes and chat excerpts need not belong to the live webpage.
export function matchesSelectionPage(selection: ChatSelection | undefined, pageUrl: string, sourceUrlFallback?: string) {
  if (!selection) return true;
  try {
    const current = sourceUrl(pageUrl);
    return attachments(selection).every(a => {
      const origin = a.pageUrl ?? (!a.imageAsset && !a.note && !a.chat ? sourceUrlFallback : undefined);
      return !origin || sourceUrl(origin) === current;
    });
  } catch {
    return false;
  }
}

export function attachmentKey(a: Anchor) {
  return a.imageAsset || JSON.stringify([a.pageHash, a.pageUrl, a.page, a.note, a.chat?.turnId,
    a.chat?.part, a.chat?.version, a.start, a.exact]);
}

export function attachmentLimit(items: Anchor[], image: boolean, english = false) {
  if (items.length >= MAX_ATTACHMENTS) return english
    ? `Attach up to ${MAX_ATTACHMENTS} items per message.` : `每条消息最多附带 ${MAX_ATTACHMENTS} 项内容`;
  if (image && items.filter(a => a.imageAsset).length >= MAX_CHAT_IMAGES) return english
    ? `Attach up to ${MAX_CHAT_IMAGES} images per message.` : `每条消息最多附带 ${MAX_CHAT_IMAGES} 张图片`;
}

export function addAttachment(current: ChatSelection | undefined, item: Anchor, english = false) {
  const items = attachments(current);
  if (items.some(a => attachmentKey(a) === attachmentKey(item))) return current;
  const issue = attachmentLimit(items, !!item.imageAsset, english);
  if (issue) throw new Error(issue);
  return packAttachments([...items, item]);
}

// The question is the user's own text. In particular, keep it empty across
// queueing, retries, editing and sync when the user sends only attachments.
export function hasChatContent(question: string, selection?: ChatSelection | null) {
  return !!question.trim() || attachments(selection).some(a => a.imageAsset || a.exact.trim());
}

// A compact label for navigation and queues, never an instruction to the model.
export function chatSubject({ question, selection }: { question: string; selection?: ChatSelection | null }) {
  return question || selection?.exact.trim().slice(0, 160).replace(/\s+/g, ' ').replace(/[\uD800-\uDBFF]$/, '') || '';
}
