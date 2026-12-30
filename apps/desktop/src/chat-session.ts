import { matchesSelectionPage } from '../../../shared/chat-attachments.ts';
import { selectedSection } from '../../../shared/heading-context.ts';
import { locateTextMark } from '../../../shared/note-anchor.ts';
import { sourceUrl, type Question, type Reading } from '../../../shared/protocol.ts';
import type { WebLiveViewerHandle } from './WebLiveViewer.tsx';

type ChatHistory = Pick<Reading, 'turns' | 'chatSessionIds'>;

// A missing preference means this device has not chosen a conversation.
// An empty string explicitly selects the original (sessionless) conversation.
export function preferredChatSession(history: ChatHistory, preference: string | null) {
  if (preference === '') return undefined;
  if (preference && history.chatSessionIds?.includes(preference)) return preference;
  // The Hub returns all turns in conversation order, including after a sync.
  return history.turns.at(-1)?.sessionId;
}

export function visibleChatTurns(turns: Reading['turns'] | undefined, id: string | undefined, temporary?: Reading['turns']) {
  return temporary ?? turns?.filter(turn => turn.sessionId === id) ?? [];
}

export function chatRequestOptions(id: string | undefined, temporary: boolean, local: Pick<Question, 'model' | 'reasoningEffort'>) {
  return { ...local, ...(temporary ? { ephemeral: true } : id ? { sessionId: id } : {}) };
}

// Retry reuses the original request, including the decision to generate an image.
export function matchesRetryDraft(input: Question, draft: Pick<Question, 'question' | 'selection'>, imageMode: boolean) {
  return input.question === draft.question && input.selection === draft.selection && !!input.generateImage === imageMode;
}

// A queued question can outlive the page in its webview. Keep its attachments
// usable without silently including a different page or the archive homepage.
export async function chatPageContext(
  selection: Question['selection'], archiveUrl: string, liveUrl: string | undefined,
  viewer: Pick<WebLiveViewerHandle, 'currentUrl' | 'extractPage'> | null,
): Promise<Pick<Question, 'livePage' | 'includeDocument'> | null> {
  if (!matchesSelectionPage(selection, liveUrl ?? archiveUrl, archiveUrl)) return { includeDocument: false };
  if (!liveUrl) return {};
  const unavailable = selection ? { includeDocument: false } : null;
  const samePage = (url: string) => {
    try { return sourceUrl(liveUrl) === sourceUrl(url); } catch { return false; }
  };
  if (!viewer || !samePage(viewer.currentUrl())) return unavailable;
  const snap = await viewer.extractPage(!!selection);
  if (snap && !samePage(snap.url)) return unavailable;
  if (!snap?.text.trim()) return samePage(archiveUrl) ? {} : unavailable;
  const size = 120_000;
  const position = selection && snap.text.length > size && !selection.imageAsset && !selection.chat && !selection.note
    ? selectedSection(snap.text, selection)?.start ?? locateTextMark(snap.text, selection)?.from : undefined;
  const start = position === undefined ? 0 : Math.max(0, Math.min(position - 12_000, snap.text.length - size));
  return { livePage: { url: snap.url, title: snap.title, text: snap.text.slice(start, start + size) } };
}

// The history dialog can see a newer Hub snapshot than an open (or hidden)
// tab. A catalog click needs at most one extra read, even after a deletion.
export async function readChatTarget(
  history: ChatHistory, id: string | undefined, updatedAt: string | undefined,
  read: () => Promise<Reading>,
) {
  const last = history.turns.findLast(turn => turn.sessionId === id);
  if (last && (!id || history.chatSessionIds?.includes(id)) && (!updatedAt || last.createdAt === updatedAt)) {
    return undefined;
  }
  const fresh = await read();
  if (id && !fresh.chatSessionIds?.includes(id)) return null;
  return fresh;
}

export function withChatHistory(reading: Reading, fresh: Reading): Reading {
  return { ...reading, turns: fresh.turns, chatSessionIds: fresh.chatSessionIds, insights: fresh.insights };
}
