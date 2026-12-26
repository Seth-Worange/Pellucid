import type { Question, Reading } from '../../../shared/protocol.ts';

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
